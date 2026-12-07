import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getWhatsAppConfigByPhoneNumberId } from "@/lib/settings/whatsappConfig";
import { verifyAppSecretSignature } from "@/lib/whatsapp/metaGraphApi";

// GET + POST /api/notifications/webhook/meta — ONE shared endpoint for every
// tenant (unlike Gupshup's per-tenant URL path, Meta's model has no such
// scheme: the App-level webhook fires for every WABA subscribed to it, and
// an inbound event is correlated to a tenant by its `phone_number_id`, not
// by the URL). Configure this exact URL + META_WHATSAPP_WEBHOOK_VERIFY_TOKEN
// as the Callback URL/Verify Token in the Meta App dashboard, then subscribe
// the WABA to the `messages` webhook field — see the deployment checklist.
//
// No session — Meta's own servers call this.

const STATUS_RANK: Record<string, number> = { Pending: 0, Processing: 0, RetryScheduled: 0, Submitted: 1, Sent: 2, Delivered: 3, Read: 4, Failed: 4, Cancelled: 4 };
// Meta's own status vocabulary (sent/delivered/read/failed) already matches
// our DB's Capitalized form 1:1 — no translation table needed.
const toDbStatus: Record<string, string> = { sent: "Sent", delivered: "Delivered", read: "Read", failed: "Failed" };

function safeParse(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return { _unparsed: raw.slice(0, 2000) }; }
}

interface MetaStatusEntry { id?: string; status?: string; errors?: { code?: number; title?: string }[] }
interface MetaChangeValue { metadata?: { phone_number_id?: string }; statuses?: MetaStatusEntry[] }
interface MetaWebhookBody { entry?: { id?: string; changes?: { value?: MetaChangeValue; field?: string }[] }[] }

// GET — Meta's subscription verification challenge (configured once per App
// in the Meta dashboard, and whenever the Callback URL/field subscriptions
// are changed there).
export async function GET(req: Request) {
  const url = new URL(req.url);
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");

  if (mode === "subscribe" && token && token === process.env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN && challenge) {
    return new NextResponse(challenge, { status: 200, headers: { "Content-Type": "text/plain" } });
  }
  return NextResponse.json({ ok: false, message: "Verification failed." }, { status: 403 });
}

export async function POST(req: Request) {
  // Raw text FIRST — signature verification needs the exact bytes Meta
  // signed, before any JSON.parse normalizes whitespace/key order.
  const rawBody = await req.text();
  const appSecret = process.env.META_WHATSAPP_APP_SECRET ?? "";
  const valid = verifyAppSecretSignature(appSecret, rawBody, req.headers.get("x-hub-signature-256"));

  const parsed = safeParse(rawBody) as MetaWebhookBody;
  const firstStatus = parsed.entry?.[0]?.changes?.[0]?.value?.statuses?.[0];
  const phoneNumberId = parsed.entry?.[0]?.changes?.[0]?.value?.metadata?.phone_number_id ?? null;

  // Logged BEFORE (and regardless of) verification — a forged/invalid call
  // is still visible for investigation.
  const logRow = await prisma.notificationWebhookEvent.create({
    data: { provider: "meta", providerMessageId: firstStatus?.id, eventType: firstStatus?.status, rawPayloadJson: parsed as object, signatureValid: valid },
  });

  if (!valid) {
    await prisma.notificationWebhookEvent.update({ where: { id: logRow.id }, data: { processedAt: new Date() } });
    return NextResponse.json({ ok: false, message: "Invalid webhook signature." }, { status: 403 });
  }

  let tenantId: number | null = null;
  for (const entry of parsed.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      const pnId = value?.metadata?.phone_number_id;
      if (!pnId) continue;
      const resolved = await getWhatsAppConfigByPhoneNumberId(pnId);
      if (!resolved) continue; // unknown phone_number_id — nothing to correlate against, but already logged
      tenantId = resolved.scope.tenantId;
      // wabaId/phoneNumberId are real columns, not part of the JSON blob —
      // strip them back out before writing so they're never duplicated
      // inside `config` (mergeWhatsAppConfig folds them in for callers'
      // convenience, but that shape is read-only/derived).
      const { wabaId: _wabaId, phoneNumberId: _phoneNumberId, ...configOnly } = resolved.cfg;
      await prisma.whatsAppConfiguration.updateMany({ where: { phoneNumberId: pnId }, data: { config: { ...configOnly, lastWebhookEventAt: new Date().toISOString() } } });

      for (const s of value?.statuses ?? []) {
        const newStatus = s.status ? toDbStatus[s.status] : undefined;
        if (!s.id || !newStatus) continue;
        const outboxRow = await prisma.notificationOutbox.findFirst({ where: { tenantId: resolved.scope.tenantId, providerMessageId: s.id } });
        if (!outboxRow) continue;
        if ((STATUS_RANK[newStatus] ?? 0) < (STATUS_RANK[outboxRow.status] ?? 0)) continue; // never regress a newer status to an older one
        const errorMessage = s.errors?.[0]?.title;
        await prisma.notificationOutbox.update({
          where: { id: outboxRow.id },
          data: {
            status: newStatus,
            lastError: newStatus === "Failed" ? (errorMessage?.slice(0, 500) ?? outboxRow.lastError) : outboxRow.lastError,
            sentAt: newStatus === "Sent" ? new Date() : outboxRow.sentAt,
            deliveredAt: newStatus === "Delivered" ? new Date() : outboxRow.deliveredAt,
            readAt: newStatus === "Read" ? new Date() : outboxRow.readAt,
          },
        });
      }
    }
  }

  await prisma.notificationWebhookEvent.update({ where: { id: logRow.id }, data: { processedAt: new Date(), tenantId: tenantId ?? undefined } });
  // Always acknowledge quickly — Meta disables a webhook that times out or
  // errors repeatedly.
  return NextResponse.json({ ok: true });
}

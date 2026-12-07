import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getWhatsAppConfigForScope, resolveApiKey } from "@/lib/settings/whatsappConfig";
import { getProvider } from "@/lib/whatsapp/provider";
import { getSmsConfigForScope, resolveSmsApiKey } from "@/lib/settings/smsConfig";
import { sendSms } from "@/lib/notifications/sms/sms.service";
import { sendPushToUser } from "@/lib/push/webpush";

const BATCH_SIZE = 20;

function backoffMinutes(attempts: number): number {
  return Math.min(60, 2 ** attempts); // 2, 4, 8, 16, 32, capped at 60 min
}

// POST /api/notifications/process-outbox — drains due NotificationOutbox
// rows. NOT a user-session route — an external scheduler calls this (AWS
// EventBridge Scheduler / a GitHub Actions cron / cron-job.org — see the
// deployment checklist), because this app has no in-process background
// worker (serverless SSR on Amplify/Lambda). Protected by a shared secret,
// not a login, since there's no human at the other end.
export async function POST(req: Request) {
  const key = req.headers.get("x-outbox-key");
  if (!key || key !== process.env.WHATSAPP_OUTBOX_KEY) {
    return NextResponse.json({ ok: false, message: "Unauthorized." }, { status: 401 });
  }

  const now = new Date();
  const candidates = await prisma.notificationOutbox.findMany({
    where: { status: { in: ["Pending", "RetryScheduled"] }, OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }] },
    orderBy: { nextAttemptAt: "asc" }, take: BATCH_SIZE,
  });
  if (!candidates.length) return NextResponse.json({ ok: true, processed: 0, sent: 0, failed: 0, retried: 0 });

  // Best-effort claim — re-checks status in the WHERE so a row another
  // concurrent run already grabbed between the SELECT above and this UPDATE
  // is silently excluded, not double-processed. Sufficient for a low-
  // frequency external-scheduler cadence; not a hard distributed lock.
  const claimed = await prisma.notificationOutbox.updateMany({ where: { id: { in: candidates.map((c) => c.id) }, status: { in: ["Pending", "RetryScheduled"] } }, data: { status: "Processing" } });
  if (claimed.count === 0) return NextResponse.json({ ok: true, processed: 0, sent: 0, failed: 0, retried: 0 });
  const rows = await prisma.notificationOutbox.findMany({ where: { id: { in: candidates.map((c) => c.id) }, status: "Processing" } });

  let sent = 0, failed = 0, retried = 0;
  // Config is per (tenant, business, branch, channel) — cache it across rows
  // in this batch instead of re-fetching per row when several share the
  // same scope.
  const waCfgCache = new Map<string, Awaited<ReturnType<typeof getWhatsAppConfigForScope>>>();
  async function waCfgFor(tenantId: number, businessId: number | null, branchId: number | null) {
    const k = `${tenantId}:${businessId}:${branchId}`;
    if (!waCfgCache.has(k)) waCfgCache.set(k, await getWhatsAppConfigForScope({ tenantId, businessId, branchId }));
    return waCfgCache.get(k)!;
  }
  const smsCfgCache = new Map<string, Awaited<ReturnType<typeof getSmsConfigForScope>>>();
  async function smsCfgFor(tenantId: number, businessId: number | null, branchId: number | null) {
    const k = `${tenantId}:${businessId}:${branchId}`;
    if (!smsCfgCache.has(k)) smsCfgCache.set(k, await getSmsConfigForScope({ tenantId, businessId, branchId }));
    return smsCfgCache.get(k)!;
  }

  for (const row of rows) {
    try {
      if (row.channel === "push") {
        // No per-tenant config lookup here — unlike WhatsApp/SMS, push has
        // no provider credentials to resolve (VAPID is app-wide); the
        // PushSubscription rows themselves are the only per-tenant state,
        // and sendPushToUser() already looks those up by (tenantId, userId).
        if (!row.targetUserId) throw new Error("No target user on this push outbox row.");
        const vars = row.variablesJson as Record<string, unknown>;
        const title = typeof vars._title === "string" ? vars._title : "Notification";
        const body = typeof vars._renderedBody === "string" ? vars._renderedBody : "";
        const results = await sendPushToUser(row.tenantId, row.targetUserId, { title, body, url: `/notifications/${row.id}` });
        const okCount = results.filter((r) => r.ok).length;
        if (!okCount) throw new Error(results[0]?.error ?? "No registered device accepted the push.");
        await prisma.notificationOutbox.update({ where: { id: row.id }, data: { status: "Submitted", submittedAt: new Date(), lastError: null } });
        sent += 1;
        continue;
      }

      if (row.channel === "sms") {
        const cfg = await smsCfgFor(row.tenantId, row.businessId, row.branchId);
        const apiKey = resolveSmsApiKey(cfg);
        if (!cfg.enabled || !apiKey) throw new Error("SMS Integration is disabled or missing credentials.");
        const vars = row.variablesJson as Record<string, unknown>;
        const body = typeof vars._renderedBody === "string" ? vars._renderedBody : "";
        if (!body) throw new Error("No rendered message body on this outbox row.");

        const result = await sendSms(cfg, apiKey, { to: row.recipientPhone, body });
        await prisma.notificationOutbox.update({ where: { id: row.id }, data: { status: "Submitted", providerMessageId: result.providerMessageId, submittedAt: new Date(), lastError: null } });
        sent += 1;
        continue;
      }

      const cfg = await waCfgFor(row.tenantId, row.businessId, row.branchId);
      const apiKey = resolveApiKey(cfg);
      if (!cfg.enabled || !apiKey) throw new Error("WhatsApp Integration is disabled or missing credentials.");
      const vars = row.variablesJson as Record<string, unknown>;
      const templateRef = typeof vars._templateRef === "string" ? vars._templateRef : "";
      const languageCode = typeof vars._languageCode === "string" ? vars._languageCode : "en_US";
      const bodyParams = Array.isArray(vars._templateParams) ? (vars._templateParams as string[]) : [];
      if (!templateRef) throw new Error("No provider template reference on this outbox row.");

      const result = await getProvider(cfg.provider).sendMessage(cfg, apiKey, { to: row.recipientPhone, templateRef, languageCode, bodyParams });
      await prisma.notificationOutbox.update({ where: { id: row.id }, data: { status: "Submitted", providerMessageId: result.providerMessageId, submittedAt: new Date(), lastError: null } });
      sent += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unknown send error.";
      // metaGraphApi's send functions throw with an explicit `retryable`
      // flag (from normalizeMetaError); an error thrown locally in this
      // route (missing credentials, no template name) has no such flag and
      // defaults to retryable — it might resolve itself shortly (e.g. an
      // admin enabling the integration) rather than being permanently dead.
      const retryable = (err as { retryable?: boolean } | null)?.retryable !== false;
      const attempts = row.attempts + 1;
      if (!retryable || attempts >= row.maxAttempts) {
        await prisma.notificationOutbox.update({ where: { id: row.id }, data: { status: "Failed", attempts, lastError: message.slice(0, 500) } });
        failed += 1;
      } else {
        const next = new Date(Date.now() + backoffMinutes(attempts) * 60_000);
        await prisma.notificationOutbox.update({ where: { id: row.id }, data: { status: "RetryScheduled", attempts, nextAttemptAt: next, lastError: message.slice(0, 500) } });
        retried += 1;
      }
    }
  }

  return NextResponse.json({ ok: true, processed: rows.length, sent, failed, retried });
}

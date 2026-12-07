import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getWhatsAppConfigForScope, resolveApiKey } from "@/lib/settings/whatsappConfig";
import { getSmsConfigForScope, resolveSmsApiKey } from "@/lib/settings/smsConfig";
import { verifyTwilioSignature } from "@/lib/whatsapp/twilioApi";

// POST /api/notifications/webhook/twilio — ONE shared endpoint for every
// tenant AND for both channels (WhatsApp-via-Twilio and plain SMS) — a
// Twilio status-callback payload is identical in shape for both products
// (MessageSid/MessageStatus/To/ErrorCode, same signature algorithm), so one
// route handles both rather than duplicating this logic. Unlike Meta (one
// shared App secret for the whole platform), Twilio's signature is keyed on
// EACH TENANT's own Auth Token, and Twilio has no dashboard subscription
// step — the StatusCallback URL is supplied per-send (see
// src/lib/whatsapp/providers/twilio.ts / src/lib/notifications/sms/
// sms.service.ts — both compute the exact same callback URL). That means
// this route can't know which tenant's (or which channel's) Auth Token to
// verify against until it has already identified the message — so it
// correlates by `MessageSid` FIRST (globally unique across Twilio, no
// tenant/channel filter needed), THEN verifies the signature using that
// row's own tenant+channel's Auth Token.
//
// No session — Twilio's own servers call this.

const STATUS_RANK: Record<string, number> = { Pending: 0, Processing: 0, RetryScheduled: 0, Submitted: 1, Sent: 2, Delivered: 3, Read: 4, Failed: 4, Cancelled: 4 };
// Twilio's MessageStatus vocabulary: queued/sending/sent/delivered/read/failed/undelivered.
const toDbStatus: Record<string, string> = { queued: "Submitted", sending: "Submitted", sent: "Sent", delivered: "Delivered", read: "Read", failed: "Failed", undelivered: "Failed" };

// The exact URL Twilio signed against is whatever we told it to call back
// (APP_PUBLIC_URL + this path) — NOT necessarily req.url, which can differ
// behind a proxy/load balancer (different host/protocol/port). Reconstructing
// from the same source we used to build the StatusCallback keeps this correct
// regardless of proxying.
function canonicalWebhookUrl(): string {
  const base = process.env.APP_PUBLIC_URL?.trim().replace(/\/$/, "") ?? "";
  return `${base}/api/notifications/webhook/twilio`;
}

export async function POST(req: Request) {
  // Raw text FIRST — signature verification needs the exact form-encoded
  // bytes Twilio signed, and the body is form-encoded, never JSON.
  const rawBody = await req.text();
  const params = Object.fromEntries(new URLSearchParams(rawBody));
  const messageSid = typeof params.MessageSid === "string" ? params.MessageSid : null;
  const messageStatus = typeof params.MessageStatus === "string" ? params.MessageStatus.toLowerCase() : null;
  const errorMessage = typeof params.ErrorMessage === "string" ? params.ErrorMessage : (typeof params.ErrorCode === "string" ? `Twilio error ${params.ErrorCode}` : undefined);

  // Logged BEFORE verification (signatureValid starts false) — a forged/
  // invalid call is still visible for investigation.
  const logRow = await prisma.notificationWebhookEvent.create({
    data: { provider: "twilio", providerMessageId: messageSid ?? undefined, eventType: messageStatus ?? undefined, rawPayloadJson: params, signatureValid: false },
  });

  if (!messageSid) {
    await prisma.notificationWebhookEvent.update({ where: { id: logRow.id }, data: { processedAt: new Date() } });
    return NextResponse.json({ ok: true }); // nothing to correlate against; already logged
  }

  const outboxRow = await prisma.notificationOutbox.findFirst({ where: { providerMessageId: messageSid } });
  if (!outboxRow) {
    await prisma.notificationWebhookEvent.update({ where: { id: logRow.id }, data: { processedAt: new Date() } });
    return NextResponse.json({ ok: true }); // unknown message — logged, nothing to update
  }

  const scope = { tenantId: outboxRow.tenantId, businessId: outboxRow.businessId, branchId: outboxRow.branchId };
  const isSms = outboxRow.channel === "sms";
  const authToken = isSms ? resolveSmsApiKey(await getSmsConfigForScope(scope)) : resolveApiKey(await getWhatsAppConfigForScope(scope));
  const valid = verifyTwilioSignature(authToken, canonicalWebhookUrl(), params, req.headers.get("x-twilio-signature"));

  await prisma.notificationWebhookEvent.update({ where: { id: logRow.id }, data: { signatureValid: valid, processedAt: new Date(), tenantId: outboxRow.tenantId } });
  if (!valid) return NextResponse.json({ ok: false, message: "Invalid webhook signature." }, { status: 403 });

  const newStatus = messageStatus ? toDbStatus[messageStatus] : undefined;
  if (newStatus && (STATUS_RANK[newStatus] ?? 0) >= (STATUS_RANK[outboxRow.status] ?? 0)) {
    // Never regress a newer status to an older one (e.g. a stale "sent"
    // replay arriving after "delivered" is ignored).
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

  if (isSms) {
    const smsCfg = await getSmsConfigForScope(scope);
    await prisma.smsConfiguration.updateMany({ where: { tenantId: outboxRow.tenantId, businessId: outboxRow.businessId, branchId: outboxRow.branchId }, data: { config: { ...smsCfg, lastWebhookEventAt: new Date().toISOString() } } });
  } else {
    const waCfg = await getWhatsAppConfigForScope(scope);
    const { wabaId: _w, phoneNumberId: _p, ...configOnly } = waCfg;
    await prisma.whatsAppConfiguration.updateMany({ where: { tenantId: outboxRow.tenantId, businessId: outboxRow.businessId, branchId: outboxRow.branchId }, data: { config: { ...configOnly, lastWebhookEventAt: new Date().toISOString() } } });
  }

  return NextResponse.json({ ok: true });
}

import * as webpushNs from "web-push";
import { prisma } from "@/lib/db/prisma";
import { VAPID_PUBLIC_KEY_DEFAULT, VAPID_SUBJECT_DEFAULT } from "@/lib/push/vapidConfig";

// Web Push sender (PWA Phase 1) — wraps the `web-push` package, the
// standard implementation of RFC 8291 (Message Encryption) + VAPID
// (RFC 8292) signing. Configured once at module load from the 3 required
// env vars; every call site (currently: Send Test Push) goes through
// sendPushToUser so nothing outside this file touches `web-push` directly,
// mirroring how WhatsApp/SMS routes only ever go through their own
// provider services (see src/lib/whatsapp/provider.ts,
// src/lib/notifications/sms/sms.service.ts).
//
// A namespace import (not `import webpush from "web-push"`) — `web-push`
// is a plain CommonJS module with no `__esModule` marker, and depending on
// how Next's server bundler happens to treat it (bundled vs. externalized
// at any given time), a default import can silently resolve to `undefined`
// instead of the module's exports. Falling back to the namespace object
// itself when `.default` isn't there works correctly either way.
const webpush = (webpushNs as unknown as { default?: typeof webpushNs }).default ?? webpushNs;
// Only VAPID_PRIVATE_KEY has no committed default — it's the one real
// secret here (see vapidConfig.ts's doc comment for why the other two are
// safe to commit).
const vapidPublicKey = process.env.VAPID_PUBLIC_KEY || VAPID_PUBLIC_KEY_DEFAULT;
const vapidPrivateKey = process.env.VAPID_PRIVATE_KEY ?? "";
const vapidSubject = process.env.VAPID_SUBJECT || VAPID_SUBJECT_DEFAULT;
if (vapidPublicKey && vapidPrivateKey && vapidSubject) {
  webpush.setVapidDetails(vapidSubject, vapidPublicKey, vapidPrivateKey);
}

export interface PushPayload { title: string; body: string; url: string }
export interface PushSendResult { endpoint: string; ok: boolean; removed: boolean; error?: string }

/** Sends to every enabled subscription this user has (one signed-in person
 * can have several devices/browsers registered). A 404/410 response means
 * the browser itself revoked/expired that registration — Web Push's own
 * documented signal that there is nothing to retry, so that row is deleted
 * rather than just marked disabled (no amount of retrying brings back a
 * registration the browser already discarded). Never throws — a bad/
 * missing VAPID config or a provider-side failure is reported per-
 * subscription in the returned array, exactly like Send Test SMS/WhatsApp
 * report per-attempt failures without crashing the whole request. */
export async function sendPushToUser(tenantId: number, userId: number, payload: PushPayload): Promise<PushSendResult[]> {
  if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
    throw new Error("VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT are not all set on the server.");
  }
  const subs = await prisma.pushSubscription.findMany({ where: { tenantId, userId, enabled: true } });
  const results: PushSendResult[] = [];
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.authKey } },
        JSON.stringify(payload),
      );
      await prisma.pushSubscription.update({ where: { id: sub.id }, data: { lastUsedAt: new Date() } });
      results.push({ endpoint: sub.endpoint, ok: true, removed: false });
    } catch (err) {
      const statusCode = (err as { statusCode?: number } | null)?.statusCode;
      const gone = statusCode === 404 || statusCode === 410;
      if (gone) await prisma.pushSubscription.delete({ where: { id: sub.id } }).catch(() => {});
      results.push({ endpoint: sub.endpoint, ok: false, removed: gone, error: err instanceof Error ? err.message : "Push send failed." });
    }
  }
  return results;
}

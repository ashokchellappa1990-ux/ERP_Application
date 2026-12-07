import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";
import { sendPushToUser } from "@/lib/push/webpush";

const PERM = "settings.push-notifications";

// Canned, realistic-looking content for the two quick "Sample" test
// modes — not tied to any real document, so there's nothing to look up and
// nothing to deep-link to (url points at the Notification Logs list
// instead of a specific /notifications/{id}). Lets an admin confirm
// delivery + content formatting immediately without first finding or
// creating a real Sales/Purchase document, mirroring the predefined
// "Test Message" SMS template's same bootstrapping role.
const SAMPLES: Record<"sales" | "purchase", { title: string; body: string }> = {
  sales: { title: "Sales Invoice Posted", body: "Hi Customer, your invoice INV-SAMPLE-001 dated today for ₹12,450.00 has been generated. Outstanding: ₹2,450.00." },
  purchase: { title: "Purchase Bill Posted", body: "Bill PB-SAMPLE-001 dated today for ₹8,200.00 has been recorded. Outstanding: ₹8,200.00." },
};

// POST /api/settings/push-notifications/test — { userId, notificationId? }
// or { userId, sample: "sales" | "purchase" } — sends ONE real push to
// every device the target user has registered. `notificationId` (an
// existing NotificationOutbox row, picked from Notification Logs — mirrors
// the SMS "From Invoice" test pattern) makes the push deep-link to that
// notification's real detail page (/notifications/{id}); `sample` sends a
// canned Sales/Purchase-style test payload instead, for a quick
// confirmation that delivery works without needing a real document to
// pick from; omit both for a generic test payload with no deep link.
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "Setting" });
  if (denied) return denied;

  let body: { userId?: number; notificationId?: number; sample?: "sales" | "purchase" };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  if (!body.userId) return NextResponse.json({ ok: false, message: "Select a target user." }, { status: 422 });

  const target = await prisma.user.findFirst({ where: { id: body.userId, tenantId: user.tenantId } });
  if (!target) return NextResponse.json({ ok: false, message: "User not found." }, { status: 404 });

  const hasSubscription = await prisma.pushSubscription.count({ where: { userId: target.id, enabled: true } });
  if (!hasSubscription) return NextResponse.json({ ok: false, message: `${target.fullName} hasn't enabled push on any device yet.` }, { status: 422 });

  let title = "Test Push Notification";
  let notifBody = "This is a test push from Notification Settings.";
  let url = "/settings/push-notifications";
  if (body.sample && SAMPLES[body.sample]) {
    title = SAMPLES[body.sample].title;
    notifBody = SAMPLES[body.sample].body;
    url = "/settings/notification-logs";
  } else if (body.notificationId) {
    const n = await prisma.notificationOutbox.findFirst({ where: { id: body.notificationId, tenantId: user.tenantId } });
    if (!n) return NextResponse.json({ ok: false, message: "That notification was not found." }, { status: 404 });
    title = `${n.event.replace(/_/g, " ")}`;
    notifBody = `${n.documentType} #${n.documentId} — ${n.status}`;
    url = `/notifications/${n.id}`;
  }

  try {
    const results = await sendPushToUser(user.tenantId, target.id, { title, body: notifBody, url });
    const sent = results.filter((r) => r.ok).length;
    const sc = await settingScope(user);
    await writeAudit(prisma, user, { action: "settings.push-notifications.test", entity: "Setting", entityId: "push-notifications", summary: `Sent a test push to ${target.fullName} (${sent}/${results.length} device(s))`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
    if (!sent) return NextResponse.json({ ok: false, message: "Push failed on every device — " + (results[0]?.error ?? "unknown error") }, { status: 502 });
    return NextResponse.json({ ok: true, message: `Test push sent to ${sent}/${results.length} device(s).`, results });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not send the test push.";
    return NextResponse.json({ ok: false, message }, { status: 500 });
  }
}

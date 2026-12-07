import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";

// POST /api/notifications/logs/[id]/retry — manually re-queue a terminal
// Failed row as Pending (picked up on the next outbox processor run).
// Permission-gated; only a genuinely Failed row is eligible — a Sent/
// Delivered/Read message doesn't need (and shouldn't get) a resend.
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, "settings.notification-logs", { req, entity: "NotificationOutbox", entityId: Number(params.id) });
  if (denied) return denied;

  const sw = scopeWhere(await getActiveScope(user), { branch: true });
  const row = await prisma.notificationOutbox.findFirst({ where: { id: Number(params.id), ...sw } });
  if (!row) return NextResponse.json({ ok: false, message: "Notification not found." }, { status: 404 });
  if (row.status !== "Failed") return NextResponse.json({ ok: false, message: "Only a failed notification can be retried." }, { status: 422 });

  await prisma.notificationOutbox.update({ where: { id: row.id }, data: { status: "Pending", nextAttemptAt: new Date(), lastError: null } });
  await writeAudit(prisma, user, {
    action: "notification.retry", entity: "NotificationOutbox", entityId: row.id,
    summary: `Manually retried a failed WhatsApp notification (${row.event}) to ${row.recipientName ?? row.recipientType}`,
    businessId: row.businessId, branchId: row.branchId, ip: requestMeta(req).ip,
  });
  return NextResponse.json({ ok: true, message: "Queued for retry." });
}

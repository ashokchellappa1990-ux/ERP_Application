import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { mapNotificationOutboxRow } from "@/lib/notifications/logRow";

// GET /api/notifications/mine — the signed-in user's own push notifications
// (channel "push", targetUserId = me) for the top-bar bell dropdown.
// Deliberately self-service (no requirePermission) — "show me what was
// pushed to me" isn't a feature-visibility gate, same reasoning as
// src/app/api/push/subscribe/route.ts.
export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });

  const [rows, unread] = await Promise.all([
    prisma.notificationOutbox.findMany({ where: { tenantId: user.tenantId, channel: "push", targetUserId: user.id }, orderBy: { createdAt: "desc" }, take: 30 }),
    prisma.notificationOutbox.count({ where: { tenantId: user.tenantId, channel: "push", targetUserId: user.id, viewedAt: null } }),
  ]);
  return NextResponse.json({ ok: true, rows: rows.map(mapNotificationOutboxRow), unread });
}

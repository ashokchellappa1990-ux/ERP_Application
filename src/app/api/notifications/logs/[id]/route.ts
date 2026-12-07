import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { requirePermission } from "@/lib/auth/guard";
import { mapNotificationOutboxRow } from "@/lib/notifications/logRow";

const PERM = "settings.notification-logs";

// GET /api/notifications/logs/[id] — single-row fetch, same scope/
// permission boundary as the list route (src/app/api/notifications/
// logs/route.ts) and the same row shape, via the shared
// mapNotificationOutboxRow(). This is what the push notification detail
// page (src/app/(app)/notifications/[id]/page.tsx) and
// NotificationLogsScreen.tsx's detail modal both read from — one source
// of truth for "what a notification's details are."
export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  const sw = scopeWhere(await getActiveScope(user), { branch: true });
  const row = await prisma.notificationOutbox.findFirst({ where: { id: Number(params.id), ...sw } });
  if (!row) return NextResponse.json({ ok: false, message: "Notification not found." }, { status: 404 });
  return NextResponse.json({ ok: true, row: mapNotificationOutboxRow(row) });
}

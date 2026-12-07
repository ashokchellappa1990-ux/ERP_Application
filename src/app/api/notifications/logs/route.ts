import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { requirePermission } from "@/lib/auth/guard";
import { mapNotificationOutboxRow } from "@/lib/notifications/logRow";

const PERM = "settings.notification-logs";

// GET /api/notifications/logs — searchable Notification Logs (spec §11).
// NotificationOutbox doubles as the log — no separate log table.
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  const url = new URL(req.url);
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const module_ = url.searchParams.get("module");
  const event = url.searchParams.get("event");
  const status = url.searchParams.get("status");
  const channel = url.searchParams.get("channel");
  const recipient = (url.searchParams.get("recipient") ?? "").trim();
  const documentNo = (url.searchParams.get("documentNo") ?? "").trim();

  const sw = scopeWhere(await getActiveScope(user), { branch: true });
  const where: Prisma.NotificationOutboxWhereInput = { ...sw };
  if (from || to) where.createdAt = { ...(from ? { gte: new Date(`${from}T00:00:00`) } : {}), ...(to ? { lte: new Date(`${to}T23:59:59`) } : {}) };
  if (module_) where.module = module_;
  if (event) where.event = event;
  if (status) where.status = status;
  if (channel) where.channel = channel;
  if (recipient) where.recipientName = { contains: recipient };
  if (documentNo) {
    where.OR = [
      { recipientName: { contains: documentNo } },
      { variablesJson: { path: "invoiceNo", string_contains: documentNo } },
    ];
  }

  const rows = await prisma.notificationOutbox.findMany({ where, orderBy: { createdAt: "desc" }, take: 500 });
  return NextResponse.json({ ok: true, rows: rows.map(mapNotificationOutboxRow) });
}

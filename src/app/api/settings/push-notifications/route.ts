import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";

const PERM = "settings.push-notifications";

// GET /api/settings/push-notifications — the signed-in user's own
// registered devices (for "manage your devices"), plus the tenant's user
// list (for the Send Test Push target picker). Scoped to this one
// permission rather than reusing "organization.user-roles" (the real user-
// management permission) — this just needs names for a dropdown, not
// user-management access.
export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  const [subscriptions, users] = await Promise.all([
    prisma.pushSubscription.findMany({ where: { userId: user.id, enabled: true }, orderBy: { createdAt: "desc" } }),
    prisma.user.findMany({ where: { tenantId: user.tenantId, isActive: true }, orderBy: { fullName: "asc" }, select: { id: true, fullName: true, email: true } }),
  ]);

  return NextResponse.json({
    ok: true,
    subscriptions: subscriptions.map((s) => ({ id: s.id, endpoint: s.endpoint, userAgent: s.userAgent, createdAt: s.createdAt.toISOString(), lastUsedAt: s.lastUsedAt?.toISOString() ?? null })),
    users,
  });
}

import { notFound, redirect } from "next/navigation";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { getUserPermissions } from "@/lib/auth/rbac";
import { mapNotificationOutboxRow } from "@/lib/notifications/logRow";
import { NotificationDetailPageClient } from "@/components/notifications/NotificationDetailPageClient";

export const dynamic = "force-dynamic";
export const metadata = { title: "Notification" };

// The deep-link target a push notification's "notificationclick" opens
// (see public/sw.js) AND the bell dropdown's own links
// (src/components/layout/NotificationBell.tsx). The (app) layout itself
// does NOT gate on sign-in (confirmed — it's enforced per-route), so this
// follows the same explicit redirect-to-login pattern already used by
// warehouse/transfer/request/[id]/page.tsx — matters here more than most
// pages, since a push notification can be tapped long after a session
// expired.
//
// Two ways in: (1) it's YOUR OWN push notification (targetUserId === you)
// — self-service, no permission needed, same reasoning as
// /api/notifications/mine; this is what makes push-to-arbitrary-staff
// actually usable (Phase 1 originally gated this page on
// settings.notification-logs alone, which only Business Owner/Admin have
// by default — that would make a push sent to a non-admin staff member
// undeliverable-in-practice, since they could never open its detail). Or
// (2) you're an admin viewing it via settings.notification-logs, same
// boundary (and branch-scoping) as the Notification Logs list.
export default async function Page({ params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) redirect(`/login?next=/notifications/${params.id}`);

  const id = Number(params.id);
  const row = await prisma.notificationOutbox.findFirst({ where: { id, tenantId: user.tenantId } });
  if (!row) notFound();

  const isMine = row.targetUserId === user.id;
  if (!isMine) {
    const perms = await getUserPermissions(user);
    if (!perms.includes("settings.notification-logs")) notFound();
    const sw = scopeWhere(await getActiveScope(user), { branch: true });
    const inScope = await prisma.notificationOutbox.findFirst({ where: { id, ...sw }, select: { id: true } });
    if (!inScope) notFound();
  }

  if (isMine && !row.viewedAt) {
    row.viewedAt = new Date();
    await prisma.notificationOutbox.update({ where: { id }, data: { viewedAt: row.viewedAt } });
  }

  return <NotificationDetailPageClient detail={mapNotificationOutboxRow(row)} />;
}

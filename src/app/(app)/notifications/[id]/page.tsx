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
// (see public/sw.js). The (app) layout itself does NOT gate on sign-in
// (confirmed — it's enforced per-route), so this follows the same
// explicit redirect-to-login pattern already used by
// warehouse/transfer/request/[id]/page.tsx, which matters here more than
// most pages: a push notification can be tapped long after a session
// expired. Gated on settings.notification-logs — same boundary as the
// Notification Logs list (see src/lib/whatsapp/events.ts's doc comment on
// why this is deliberately Phase 1's boundary, not a per-recipient one).
export default async function Page({ params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) redirect(`/login?next=/notifications/${params.id}`);

  const perms = await getUserPermissions(user);
  if (!perms.includes("settings.notification-logs")) notFound();

  const sw = scopeWhere(await getActiveScope(user), { branch: true });
  const row = await prisma.notificationOutbox.findFirst({ where: { id: Number(params.id), ...sw } });
  if (!row) notFound();

  return <NotificationDetailPageClient detail={mapNotificationOutboxRow(row)} />;
}

import type { NotificationOutbox } from "@prisma/client";

// Shared row-shaping for Notification Logs — used by the list route
// (src/app/api/notifications/logs/route.ts), the single-row route
// (src/app/api/notifications/logs/[id]/route.ts, which the push
// notification detail page/PWA deep-links to), and
// NotificationLogsScreen.tsx's detail modal, so all three always agree on
// exactly what "a notification's details" means.
export const maskPhone = (p: string): string => (p.length <= 4 ? "••••" : `${"•".repeat(Math.max(0, p.length - 4))}${p.slice(-4)}`);

export function mapNotificationOutboxRow(r: NotificationOutbox) {
  return {
    id: r.id, createdAt: r.createdAt.toISOString(), module: r.module, event: r.event,
    documentType: r.documentType, documentId: r.documentId,
    documentNo: (r.variablesJson as { invoiceNo?: string } | null)?.invoiceNo ?? null,
    recipientType: r.recipientType, recipientName: r.recipientName, recipientPhoneMasked: maskPhone(r.recipientPhone),
    templateId: r.templateId, channel: r.channel, provider: r.provider, providerMessageId: r.providerMessageId,
    status: r.status, attempts: r.attempts, maxAttempts: r.maxAttempts, lastError: r.lastError,
    submittedAt: r.submittedAt?.toISOString() ?? null, sentAt: r.sentAt?.toISOString() ?? null,
    deliveredAt: r.deliveredAt?.toISOString() ?? null, readAt: r.readAt?.toISOString() ?? null,
  };
}
export type NotificationLogRow = ReturnType<typeof mapNotificationOutboxRow>;

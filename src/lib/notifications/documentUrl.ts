/**
 * Maps a NotificationOutbox row's (documentType, documentId) — see the
 * `enqueueNotificationEvent` call sites for the exact values each event
 * writes — to the actual business record's own view page. Used so tapping a
 * push notification (or its entry in the bell/notification list) lands the
 * recipient on their dispatch/invoice itself, not a generic notification
 * status page. Returns null for a documentType with no browsable view page
 * (e.g. a Settings test message) or a placeholder documentId (0).
 */
export function resolveDocumentUrl(documentType: string, documentId: number): string | null {
  if (!documentId || documentId <= 0) return null;
  switch (documentType) {
    case "LoadDispatch": return `/warehouse/transfer/load-dispatch/${documentId}`;
    case "Sale": return `/sales/invoice/${documentId}`;
    case "PurchaseInvoice": return `/purchase/invoice/${documentId}`;
    default: return null;
  }
}

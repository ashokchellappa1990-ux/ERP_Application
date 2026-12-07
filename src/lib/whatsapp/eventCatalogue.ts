/** Every event Notification Rules can be configured for (spec §7's
 * "Supported initial events" list). `wired: true` = this pass's event
 * enqueue hook actually fires it (see src/lib/whatsapp/events.ts's callers:
 * src/app/api/sales/route.ts, src/lib/transport/loadDispatch.ts,
 * src/app/api/purchase/invoice/route.ts + its approve route). The rest are
 * fully configurable here (rule + template) but have no trigger call-site
 * yet — the UI shows them with a "not yet wired" badge rather than
 * implying they already fire. Adding one later is a few lines next to an
 * existing writeAudit() call, following the exact pattern the wired two
 * already establish. */
export interface NotificationEventDef { key: string; module: string; label: string; wired: boolean }

export const NOTIFICATION_RULE_EVENTS: NotificationEventDef[] = [
  { key: "sales_invoice_posted", module: "Sales", label: "Sales Invoice Posted", wired: true },
  { key: "sales_order_confirmed", module: "Sales", label: "Sales Order Confirmed", wired: false },
  { key: "payment_receipt_posted", module: "Sales", label: "Payment Receipt Posted", wired: false },
  { key: "payment_reminder", module: "Sales", label: "Outstanding Payment Reminder", wired: false },
  { key: "purchase_bill_posted", module: "Purchase", label: "Purchase Bill Posted", wired: true },
  { key: "purchase_order_approved", module: "Purchase", label: "Purchase Order Approved", wired: false },
  { key: "supplier_payment_posted", module: "Purchase", label: "Supplier Payment Posted", wired: false },
  { key: "dispatch_confirmed", module: "Dispatch", label: "Dispatch Confirmed", wired: false },
  { key: "delivery_status_updated", module: "Dispatch", label: "Delivery Status Updated", wired: false },
  { key: "low_stock_alert", module: "Inventory", label: "Low Stock Alert", wired: false },
  { key: "approval_request", module: "Workflow", label: "Approval Request", wired: false },
];

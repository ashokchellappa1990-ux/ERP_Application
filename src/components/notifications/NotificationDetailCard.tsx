import { Loader2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { NOTIFICATION_RULE_EVENTS } from "@/lib/whatsapp/eventCatalogue";
import type { NotificationLogRow } from "@/lib/notifications/logRow";

export const STATUS_TONE: Record<string, "neutral" | "warning" | "success" | "danger" | "info"> = {
  Pending: "neutral", Processing: "info", Submitted: "info", Sent: "success", Delivered: "success",
  Read: "success", Failed: "danger", RetryScheduled: "warning", Cancelled: "neutral",
};

/** One notification's details — shared by NotificationLogsScreen.tsx's
 * detail modal and the standalone push-notification deep-link target
 * (src/app/(app)/notifications/[id]/page.tsx), so both always show
 * identical content from the same row shape (mapNotificationOutboxRow). */
export function NotificationDetailCard({ detail, retrying, onRetry }: { detail: NotificationLogRow; retrying?: boolean; onRetry?: () => void }) {
  const channelLabel = detail.channel === "sms" ? "SMS" : detail.channel === "push" ? "Push" : "WhatsApp";
  return (
    <>
      <div className="space-y-3 p-5 text-sm">
        {(detail.title || detail.body) && (
          <div className="rounded-lg border border-border bg-surface-2 p-3">
            {detail.title && <p className="font-bold text-foreground">{detail.title}</p>}
            {detail.body && <p className="mt-0.5 whitespace-pre-wrap text-xs text-muted">{detail.body}</p>}
          </div>
        )}
        <Row label="Status"><Badge tone={STATUS_TONE[detail.status] ?? "neutral"}>{detail.status}</Badge></Row>
        <Row label="Event">{NOTIFICATION_RULE_EVENTS.find((e) => e.key === detail.event)?.label ?? detail.event}</Row>
        <Row label="Document">{detail.documentNo ?? `${detail.documentType} #${detail.documentId}`}</Row>
        <Row label="Recipient">{detail.recipientName ?? detail.recipientType} ({detail.recipientPhoneMasked})</Row>
        <Row label="Channel">{channelLabel}</Row>
        <Row label="Provider">{detail.provider}{detail.providerMessageId ? ` · ${detail.providerMessageId}` : ""}</Row>
        <Row label="Attempts">{detail.attempts} / {detail.maxAttempts}</Row>
        <div className="grid grid-cols-2 gap-2 text-2xs text-muted">
          <span>Submitted: {detail.submittedAt ? new Date(detail.submittedAt).toLocaleString() : "—"}</span>
          <span>Sent: {detail.sentAt ? new Date(detail.sentAt).toLocaleString() : "—"}</span>
          <span>Delivered: {detail.deliveredAt ? new Date(detail.deliveredAt).toLocaleString() : "—"}</span>
          <span>Read: {detail.readAt ? new Date(detail.readAt).toLocaleString() : "—"}</span>
        </div>
        {detail.lastError && <div className="rounded-lg bg-danger-subtle p-3 text-xs text-danger"><strong>Last error:</strong> {detail.lastError}</div>}
      </div>
      {detail.status === "Failed" && onRetry && (
        <div className="flex items-center justify-end border-t border-border bg-surface-2 px-5 py-3.5">
          <Button size="md" disabled={retrying} onClick={onRetry}>
            {retrying ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />} Retry Now
          </Button>
        </div>
      )}
    </>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="flex items-start justify-between gap-3"><span className="shrink-0 text-2xs font-semibold text-muted">{label}</span><span className="text-right text-foreground">{children}</span></div>;
}

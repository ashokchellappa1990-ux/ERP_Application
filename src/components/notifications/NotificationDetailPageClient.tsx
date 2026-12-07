"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, Bell } from "lucide-react";
import { useToast } from "@/components/ui/Toast";
import { NotificationDetailCard } from "@/components/notifications/NotificationDetailCard";
import type { NotificationLogRow } from "@/lib/notifications/logRow";

/** Standalone page body for /notifications/[id] — the push notification
 * deep-link target. Thin client wrapper around the same
 * NotificationDetailCard the Notification Logs modal uses, plus its own
 * retry wiring (retry is a POST action, so needs a client component). */
export function NotificationDetailPageClient({ detail: initial }: { detail: NotificationLogRow }) {
  const toast = useToast();
  const router = useRouter();
  const [detail, setDetail] = useState(initial);
  const [retrying, setRetrying] = useState(false);

  async function retry() {
    setRetrying(true);
    try {
      const j = await fetch(`/api/notifications/logs/${detail.id}/retry`, { method: "POST" }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) { toast.success(j.message || "Queued for retry."); router.refresh(); }
      else toast.error(j.message || "Could not retry.");
    } finally { setRetrying(false); }
  }

  return (
    <div className="mx-auto max-w-lg space-y-4 p-4">
      <Link href="/settings/notification-logs" className="inline-flex items-center gap-1.5 text-xs font-semibold text-primary hover:underline">
        <ArrowLeft className="h-3.5 w-3.5" /> All Notification Logs
      </Link>
      <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border bg-primary-subtle/30 px-5 py-3.5 text-sm font-bold text-foreground">
          <Bell className="h-4 w-4 text-primary" /> Notification #{detail.id}
        </div>
        <NotificationDetailCard detail={detail} retrying={retrying} onRetry={retry} />
      </div>
    </div>
  );
}

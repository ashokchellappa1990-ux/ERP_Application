"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Bell, ListChecks } from "lucide-react";
import { cn } from "@/lib/cn";

interface BellRow { id: number; title: string | null; body: string | null; event: string; createdAt: string; viewedAt: string | null }

/** The top-bar bell — was a dead placeholder before (no data, a hardcoded
 * badge dot). Backed by the signed-in user's own push notifications
 * (channel "push", targetUserId = me — see src/app/api/notifications/mine/
 * route.ts), the same NotificationOutbox rows/detail page built for WhatsApp/
 * SMS, not a new/separate feed. Polls every 60s — simple and sufficient for
 * Phase 2; no WebSocket/SSE infra exists in this app to push an update
 * instantly instead. */
export function NotificationBell() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<BellRow[]>([]);
  const [unread, setUnread] = useState(0);

  const load = async () => {
    const j = await fetch("/api/notifications/mine", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
    if (j.ok) { setRows(j.rows); setUnread(j.unread); }
  };
  useEffect(() => {
    // TEMPORARILY DISABLED for a production DB-load diagnostic test — was
    // polling /api/notifications/mine every 60s for every signed-in tab,
    // all day, regardless of user action. Re-enable by restoring the two
    // lines below once the test is done.
    // load();
    // const t = setInterval(load, 60_000);
    // return () => clearInterval(t);
  }, []);

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="touch-target relative grid place-items-center rounded-md border border-border bg-surface text-muted transition hover:bg-surface-2 hover:text-foreground"
        aria-label="Notifications"
      >
        <Bell className="h-[18px] w-[18px]" />
        {unread > 0 && (
          <span className="absolute right-1 top-1 grid h-4 min-w-[16px] place-items-center rounded-full bg-danger px-1 text-[10px] font-bold leading-none text-white ring-2 ring-surface">
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-50 mt-2 w-80 animate-fade-in rounded-lg border border-border bg-card shadow-lg">
            <div className="flex items-center justify-between border-b border-border px-3 py-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-subtle">Notifications</p>
              <Link href="/settings/notification-logs" onClick={() => setOpen(false)} className="flex items-center gap-1 text-2xs font-semibold text-primary hover:underline"><ListChecks className="h-3 w-3" /> View all</Link>
            </div>
            <div className="max-h-96 overflow-y-auto">
              {!rows.length && <p className="px-3 py-6 text-center text-2xs text-subtle">No push notifications yet.</p>}
              {rows.map((r) => (
                <Link
                  key={r.id}
                  href={`/notifications/${r.id}`}
                  onClick={() => setOpen(false)}
                  className={cn("block border-b border-border px-3 py-2.5 text-xs last:border-0 hover:bg-primary-subtle/20", !r.viewedAt && "bg-primary-subtle/10")}
                >
                  <p className="font-semibold text-foreground">{r.title || r.event.replace(/_/g, " ")}</p>
                  {r.body && <p className="mt-0.5 line-clamp-2 text-2xs text-muted">{r.body}</p>}
                  <p className="mt-0.5 text-[10px] text-subtle">{new Date(r.createdAt).toLocaleString()}</p>
                </Link>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

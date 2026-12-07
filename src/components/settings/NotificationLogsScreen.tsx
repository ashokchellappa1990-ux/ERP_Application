"use client";

import { useEffect, useState } from "react";
import { ListChecks, Search, RotateCcw, X, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { AppLoader } from "@/components/ui/AppLoader";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import { NOTIFICATION_RULE_EVENTS } from "@/lib/whatsapp/eventCatalogue";
import { NotificationDetailCard, STATUS_TONE } from "@/components/notifications/NotificationDetailCard";
import type { NotificationLogRow } from "@/lib/notifications/logRow";

type LogRow = NotificationLogRow;
const inp = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-sm text-foreground placeholder:text-subtle focus:border-primary focus:outline-none";

export function NotificationLogsScreen() {
  const toast = useToast();
  const [rows, setRows] = useState<LogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [detail, setDetail] = useState<LogRow | null>(null);
  const [filters, setFilters] = useState({ from: "", to: "", module: "", event: "", status: "", channel: "", recipient: "", documentNo: "" });
  const [retrying, setRetrying] = useState<number | null>(null);

  async function load() {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      Object.entries(filters).forEach(([k, v]) => { if (v) params.set(k, v); });
      const j = await fetch(`/api/notifications/logs?${params}`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) setRows(j.rows);
    } finally { setLoading(false); }
  }
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [filters]);

  async function retry(id: number) {
    setRetrying(id);
    try {
      const j = await fetch(`/api/notifications/logs/${id}/retry`, { method: "POST" }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) { toast.success(j.message || "Queued for retry."); setDetail(null); load(); } else toast.error(j.message || "Could not retry.");
    } finally { setRetrying(null); }
  }

  const set = (k: keyof typeof filters) => (v: string) => setFilters((f) => ({ ...f, [k]: v }));

  return (
    <div className="space-y-5">
      <div>
        <div className="mb-1 flex items-center gap-2 text-xs text-muted"><span>Settings</span><span className="text-subtle">/</span><span className="font-medium text-foreground">Notification Logs</span></div>
        <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight text-foreground"><ListChecks className="h-5 w-5 text-primary" /> Notification Logs</h1>
        <p className="mt-0.5 text-sm text-muted">Every WhatsApp message attempt — queued, sent, delivered, read or failed.</p>
      </div>

      <div className="grid gap-2 rounded-2xl border border-border bg-card p-3 shadow-sm sm:grid-cols-3 lg:grid-cols-7">
        <input type="date" className={inp} value={filters.from} onChange={(e) => set("from")(e.target.value)} />
        <input type="date" className={inp} value={filters.to} onChange={(e) => set("to")(e.target.value)} />
        <select className={inp} value={filters.module} onChange={(e) => set("module")(e.target.value)}>
          <option value="">All Modules</option>{Array.from(new Set(NOTIFICATION_RULE_EVENTS.map((e) => e.module))).map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <select className={inp} value={filters.event} onChange={(e) => set("event")(e.target.value)}>
          <option value="">All Events</option>{NOTIFICATION_RULE_EVENTS.map((e) => <option key={e.key} value={e.key}>{e.label}</option>)}
        </select>
        <select className={inp} value={filters.status} onChange={(e) => set("status")(e.target.value)}>
          <option value="">All Statuses</option>{Object.keys(STATUS_TONE).map((s) => <option key={s}>{s}</option>)}
        </select>
        <select className={inp} value={filters.channel} onChange={(e) => set("channel")(e.target.value)}>
          <option value="">All Channels</option><option value="whatsapp">WhatsApp</option><option value="sms">SMS</option><option value="push">Push</option>
        </select>
        <div className="relative"><Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" /><input className={cn(inp, "pl-7")} placeholder="Recipient" value={filters.recipient} onChange={(e) => set("recipient")(e.target.value)} /></div>
        <input className={inp} placeholder="Document No." value={filters.documentNo} onChange={(e) => set("documentNo")(e.target.value)} />
      </div>

      <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <table className="w-full text-sm">
          <thead><tr className="border-b border-border bg-surface-2 text-left text-2xs font-semibold uppercase tracking-wider text-subtle">
            <th className="px-4 py-3">Date</th><th className="px-4 py-3">Event</th><th className="px-4 py-3">Document</th>
            <th className="px-4 py-3">Recipient</th><th className="px-4 py-3 text-center">Channel</th><th className="px-4 py-3 text-center">Attempts</th><th className="px-4 py-3 text-center">Status</th><th className="px-4 py-3" />
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="cursor-pointer border-b border-border last:border-0 hover:bg-primary-subtle/20" onClick={() => setDetail(r)}>
                <td className="px-4 py-3 text-2xs text-muted">{new Date(r.createdAt).toLocaleString()}</td>
                <td className="px-4 py-3 text-xs text-foreground">{NOTIFICATION_RULE_EVENTS.find((e) => e.key === r.event)?.label ?? r.event}</td>
                <td className="px-4 py-3 text-2xs text-muted">{r.documentNo ?? `${r.documentType} #${r.documentId}`}</td>
                <td className="px-4 py-3"><p className="text-xs text-foreground">{r.recipientName ?? r.recipientType}</p><p className="font-mono text-2xs text-subtle">{r.recipientPhoneMasked}</p></td>
                <td className="px-4 py-3 text-center"><Badge tone="neutral">{r.channel === "sms" ? "SMS" : r.channel === "push" ? "Push" : "WhatsApp"}</Badge></td>
                <td className="px-4 py-3 text-center text-2xs text-muted">{r.attempts}/{r.maxAttempts}</td>
                <td className="px-4 py-3 text-center"><Badge tone={STATUS_TONE[r.status] ?? "neutral"}>{r.status}</Badge></td>
                <td className="px-4 py-3 text-right">
                  {r.status === "Failed" && (
                    <Button size="sm" variant="outline" disabled={retrying === r.id} onClick={(e) => { e.stopPropagation(); retry(r.id); }}>
                      {retrying === r.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />} Retry
                    </Button>
                  )}
                </td>
              </tr>
            ))}
            {loading && <tr><td colSpan={8} className="px-4 py-8"><AppLoader label="Loading logs…" size="sm" /></td></tr>}
            {!loading && rows.length === 0 && <tr><td colSpan={8} className="px-4 py-10 text-center text-sm text-muted">No notifications match these filters.</td></tr>}
          </tbody>
        </table>
      </div>

      {detail && (
        <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/40 p-4" onClick={() => setDetail(null)}>
          <div className="w-full max-w-lg overflow-y-auto rounded-2xl border border-border bg-card shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-border bg-surface-2 px-5 py-3.5">
              <h2 className="text-sm font-bold text-foreground">Notification #{detail.id}</h2>
              <button onClick={() => setDetail(null)} className="grid h-8 w-8 place-items-center rounded-md text-muted hover:bg-surface hover:text-foreground"><X className="h-4 w-4" /></button>
            </div>
            <NotificationDetailCard detail={detail} retrying={retrying === detail.id} onRetry={() => retry(detail.id)} />
          </div>
        </div>
      )}
    </div>
  );
}

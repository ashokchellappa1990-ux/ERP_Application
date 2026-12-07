"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Bell, Send, Loader2, Smartphone, Trash2, Search, Download, CheckCircle2, FileText, ListChecks } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Switch";
import { Badge } from "@/components/ui/Badge";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import { pushSupported, subscribeToPush } from "@/lib/push/pushClient";
import { useInstallPrompt } from "@/lib/push/useInstallPrompt";
import { NOTIFICATION_RULE_EVENTS } from "@/lib/whatsapp/eventCatalogue";

interface DeviceRow { id: number; endpoint: string; userAgent: string | null; createdAt: string; lastUsedAt: string | null }
interface UserOpt { id: number; fullName: string; email: string }
interface NotificationOpt { id: number; event: string; documentType: string; documentId: number; status: string; createdAt: string }
interface PushTemplateOpt { id: number; name: string; event: string; approvalStatus: string; active: boolean }
interface RuleRow {
  event: string; module: string; label: string; wired: boolean;
  rule: { id: number; enabled: boolean; pushTemplateId: number | null; additionalRecipientsJson: { userId?: number }[] | null } | null;
}

const inp = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-sm text-foreground placeholder:text-subtle focus:border-primary focus:outline-none";
const Fld = ({ label, children }: { label: string; children: React.ReactNode }) => <div><label className="mb-1 block text-2xs font-semibold text-muted">{label}</label>{children}</div>;

/** Settings → Push Notifications — "enable on this device" + manage your
 * own devices + Send Test Push + real Notification Rules (Phase 2: push
 * is now wired into real business events, e.g. Dispatch Confirmed — see
 * src/lib/transport/loadDispatch.ts). Recipients for this channel are
 * always an explicit staff picker (additionalRecipientsJson) — no Owner/
 * Customer/Supplier concept, see src/lib/whatsapp/recipients.ts's push
 * branch for why. */
export function PushNotificationsPanel() {
  const toast = useToast();
  const { canInstall, isStandalone, promptInstall } = useInstallPrompt();
  const [installing, setInstalling] = useState(false);
  const [loading, setLoading] = useState(true);
  const [enabling, setEnabling] = useState(false);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [users, setUsers] = useState<UserOpt[]>([]);
  const [removing, setRemoving] = useState<number | null>(null);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [templates, setTemplates] = useState<PushTemplateOpt[]>([]);

  const [targetUserId, setTargetUserId] = useState<number | "">("");
  const [testMode, setTestMode] = useState<"sample-sales" | "sample-purchase" | "existing">("sample-sales");
  const [notifQuery, setNotifQuery] = useState("");
  const [notifResults, setNotifResults] = useState<NotificationOpt[]>([]);
  const [selectedNotif, setSelectedNotif] = useState<NotificationOpt | null>(null);
  const [sendingTest, setSendingTest] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const [j, rj, tj] = await Promise.all([
        fetch("/api/settings/push-notifications", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        fetch("/api/settings/notification-rules?channel=push", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        fetch("/api/settings/push-templates", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
      ]);
      if (j.ok) { setDevices(j.subscriptions); setUsers(j.users); }
      if (rj.ok) setRules(rj.rows);
      if (tj.ok) setTemplates(tj.rows);
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  useEffect(() => {
    const t = setTimeout(() => {
      fetch(`/api/notifications/logs?documentNo=${encodeURIComponent(notifQuery)}`, { cache: "no-store" }).then((r) => r.json()).then((j) => {
        if (j.ok) setNotifResults(j.rows.slice(0, 8));
      }).catch(() => {});
    }, 250);
    return () => clearTimeout(t);
  }, [notifQuery]);

  async function enable() {
    setEnabling(true);
    try {
      const r = await subscribeToPush();
      if (r.ok) { toast.success(r.message); load(); } else toast.error(r.message);
    } finally { setEnabling(false); }
  }

  async function install() {
    setInstalling(true);
    try {
      const outcome = await promptInstall();
      if (outcome === "accepted") toast.success("App installed.");
      else if (outcome === "dismissed") toast.error("Install dismissed.");
    } finally { setInstalling(false); }
  }

  async function removeDevice(d: DeviceRow) {
    setRemoving(d.id);
    try {
      const j = await fetch("/api/push/unsubscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: d.endpoint }) }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) { toast.success("Removed."); load(); } else toast.error(j.message || "Could not remove.");
    } finally { setRemoving(null); }
  }

  async function saveRule(row: RuleRow, patchData: Partial<NonNullable<RuleRow["rule"]>>) {
    const next = { enabled: false, pushTemplateId: null, additionalRecipientsJson: [] as { userId?: number }[], ...row.rule, ...patchData };
    setRules((rs) => rs.map((r) => (r.event === row.event ? { ...r, rule: { id: r.rule?.id ?? 0, ...next } } : r)));
    const j = await fetch("/api/settings/notification-rules", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: row.event, channel: "push", ...next }) }).then((r) => r.json()).catch(() => ({ ok: false }));
    if (!j.ok) { toast.error(j.message || "Could not save the rule."); load(); }
  }

  function toggleRecipient(row: RuleRow, userId: number) {
    const current = row.rule?.additionalRecipientsJson ?? [];
    const has = current.some((r) => r.userId === userId);
    const next = has ? current.filter((r) => r.userId !== userId) : [...current, { userId }];
    saveRule(row, { additionalRecipientsJson: next });
  }

  async function sendTestPush() {
    if (!targetUserId) { toast.error("Select a target user."); return; }
    if (testMode === "existing" && !selectedNotif) { toast.error("Select a notification, or switch to a Sample test."); return; }
    setSendingTest(true);
    try {
      const payload = testMode === "existing"
        ? { userId: targetUserId, notificationId: selectedNotif!.id }
        : { userId: targetUserId, sample: testMode === "sample-sales" ? "sales" : "purchase" };
      const j = await fetch("/api/settings/push-notifications/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) toast.success(j.message || "Test push sent."); else toast.error(j.message || "Could not send test push.");
    } finally { setSendingTest(false); }
  }

  if (loading) return <div className="flex items-center justify-center p-10 text-sm text-muted"><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading push notification settings…</div>;

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border bg-primary-subtle/30 px-5 py-3 text-sm font-semibold text-foreground"><Download className="h-4 w-4 text-primary" /> Install as an App</div>
        <div className="space-y-3 p-5">
          {isStandalone ? (
            <p className="flex items-center gap-1.5 text-xs text-success"><CheckCircle2 className="h-3.5 w-3.5" /> Already installed on this device.</p>
          ) : canInstall ? (
            <>
              <p className="text-xs text-muted">Install this app so it gets its own icon on your home screen / app list and opens in its own window, like a native app.</p>
              <Button size="sm" onClick={install} disabled={installing}>{installing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />} Install App</Button>
            </>
          ) : (
            <p className="text-xs text-muted">
              This browser doesn't support one-click install. On <strong>iPhone/iPad (Safari)</strong>: tap the Share icon, then "Add to Home Screen" — this is also required before push notifications work on iOS. On <strong>Android/desktop Chrome or Edge</strong> that didn't show a button here yet, use the browser's own menu (⋮) → "Install app" / "Add to Home screen".
            </p>
          )}
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border bg-primary-subtle/30 px-5 py-3 text-sm font-semibold text-foreground"><Bell className="h-4 w-4 text-primary" /> Push Notifications (PWA — Phase 1)</div>
        <div className="space-y-3 p-5">
          <p className="text-xs text-muted">Enable push on this device to receive a real browser/OS notification when something happens, and tap it to jump straight to the detail. On iPhone, Safari requires "Add to Home Screen" first — just visiting the site isn't enough for push to work there.</p>
          <Button size="sm" onClick={enable} disabled={enabling || !pushSupported()}>{enabling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Bell className="h-3.5 w-3.5" />} Enable push on this device</Button>
          {!pushSupported() && <p className="text-2xs text-warning">This browser doesn't support push notifications.</p>}
        </div>
        <div className="border-t border-border px-5 py-3">
          <p className="mb-2 text-2xs font-semibold text-muted">Your registered devices</p>
          {!devices.length && <p className="text-2xs text-subtle">No devices registered yet.</p>}
          <div className="space-y-1.5">
            {devices.map((d) => (
              <div key={d.id} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-2 px-3 py-2 text-xs">
                <span className="flex items-center gap-1.5 text-foreground"><Smartphone className="h-3.5 w-3.5 text-subtle" /> {d.userAgent ? d.userAgent.slice(0, 60) : "Unknown device"}</span>
                <button type="button" className="text-subtle hover:text-danger" onClick={() => removeDevice(d)} disabled={removing === d.id}>{removing === d.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}</button>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border bg-primary-subtle/30 px-5 py-3 text-sm font-semibold text-foreground"><Send className="h-4 w-4 text-primary" /> Send Test Push</div>
        <div className="flex gap-1 px-5 pt-4">
          <button type="button" className={cn("rounded-md px-3 py-1.5 text-xs font-semibold", testMode === "sample-sales" ? "bg-primary text-primary-foreground" : "bg-surface-2 text-muted")} onClick={() => setTestMode("sample-sales")}>Sample: Sales Invoice</button>
          <button type="button" className={cn("rounded-md px-3 py-1.5 text-xs font-semibold", testMode === "sample-purchase" ? "bg-primary text-primary-foreground" : "bg-surface-2 text-muted")} onClick={() => setTestMode("sample-purchase")}>Sample: Purchase Bill</button>
          <button type="button" className={cn("rounded-md px-3 py-1.5 text-xs font-semibold", testMode === "existing" ? "bg-primary text-primary-foreground" : "bg-surface-2 text-muted")} onClick={() => setTestMode("existing")}>Existing Notification</button>
        </div>
        <div className="grid gap-3 p-5 sm:grid-cols-2">
          <Fld label="Target User">
            <select className={inp} value={targetUserId} onChange={(e) => setTargetUserId(e.target.value ? Number(e.target.value) : "")}>
              <option value="">— Select a user —</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.fullName} ({u.email})</option>)}
            </select>
          </Fld>
          {testMode === "existing" && (
            <Fld label="Search notification">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
                <input className={cn(inp, "pl-7")} value={notifQuery} onChange={(e) => { setNotifQuery(e.target.value); setSelectedNotif(null); }} placeholder="Search by document no…" />
              </div>
            </Fld>
          )}
        </div>
        {testMode === "existing" && !selectedNotif && !!notifResults.length && (
          <div className="mx-5 mb-3 max-h-40 overflow-y-auto rounded-lg border border-border">
            {notifResults.map((n) => (
              <button key={n.id} type="button" onClick={() => setSelectedNotif(n)} className="flex w-full items-center justify-between gap-2 border-b border-border px-3 py-2 text-left text-xs last:border-0 hover:bg-primary-subtle/30">
                <span>{n.event.replace(/_/g, " ")} — {n.documentType} #{n.documentId}</span>
                <Badge tone="neutral">{n.status}</Badge>
              </button>
            ))}
          </div>
        )}
        {testMode === "existing" && selectedNotif && (
          <div className="mx-5 mb-3 flex items-center justify-between gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs">
            <span>{selectedNotif.event.replace(/_/g, " ")} — {selectedNotif.documentType} #{selectedNotif.documentId}</span>
            <button type="button" className="text-subtle hover:text-danger" onClick={() => { setSelectedNotif(null); setNotifQuery(""); }}>Change</button>
          </div>
        )}
        {testMode !== "existing" && (
          <p className="px-5 pb-3 text-2xs text-subtle">Sends a canned {testMode === "sample-sales" ? "Sales Invoice Posted" : "Purchase Bill Posted"}-style notification — not tied to any real document, just to confirm delivery + content formatting quickly.</p>
        )}
        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-2 px-5 py-3">
          <Button size="sm" onClick={sendTestPush} disabled={sendingTest}>{sendingTest ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} Send</Button>
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center justify-between border-b border-border bg-primary-subtle/30 px-5 py-3">
          <span className="text-sm font-semibold text-foreground">Notification Rules</span>
          <div className="flex items-center gap-3 text-2xs">
            <Link href="/settings/push-templates" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline"><FileText className="h-3.5 w-3.5" /> Manage Templates</Link>
            <Link href="/settings/notification-logs" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline"><ListChecks className="h-3.5 w-3.5" /> View Logs</Link>
          </div>
        </div>
        <div className="divide-y divide-border">
          {NOTIFICATION_RULE_EVENTS.map((def) => {
            const row = rules.find((r) => r.event === def.key) ?? { event: def.key, module: def.module, label: def.label, wired: def.wired, rule: null };
            const r = row.rule;
            const eligibleTemplates = templates.filter((t) => t.event === def.key && t.active);
            const recipientIds = new Set((r?.additionalRecipientsJson ?? []).map((x) => x.userId));
            return (
              <div key={def.key} className="flex flex-wrap items-start gap-3 px-5 py-3">
                <div className="min-w-[160px] flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">{def.label}{!def.wired && <Badge tone="neutral">Not yet wired</Badge>}</span>
                  <span className="text-2xs text-subtle">{def.module}</span>
                </div>
                <select className={cn(inp, "w-56")} value={r?.pushTemplateId ?? ""} onChange={(e) => saveRule(row, { pushTemplateId: e.target.value ? Number(e.target.value) : null })} disabled={!r?.enabled}>
                  <option value="">— Select template —</option>
                  {eligibleTemplates.map((t) => <option key={t.id} value={t.id}>{t.name}{t.approvalStatus !== "Approved" ? ` (${t.approvalStatus})` : ""}</option>)}
                </select>
                <div className="flex min-w-[200px] max-w-xs flex-1 flex-wrap gap-1.5">
                  {users.map((u) => (
                    <button key={u.id} type="button" disabled={!r?.enabled} onClick={() => toggleRecipient(row, u.id)}
                      className={cn("rounded-full border px-2 py-0.5 text-2xs", recipientIds.has(u.id) ? "border-primary bg-primary-subtle/40 text-primary" : "border-border text-muted")}>
                      {u.fullName}
                    </button>
                  ))}
                  {!users.length && <span className="text-2xs text-subtle">No staff users found.</span>}
                </div>
                <Switch checked={r?.enabled ?? false} onChange={(v) => saveRule(row, { enabled: v })} aria-label={`Enable ${def.label}`} />
              </div>
            );
          })}
        </div>
        <p className="border-t border-border bg-info-subtle/40 px-5 py-2.5 text-2xs text-info">A rule only fires once its template is Active, Approved, and at least one recipient (click their name above to toggle) has enabled push on a device. Unlike WhatsApp/SMS, push has no Owner/Customer/Supplier — pick the specific staff members who should be notified.</p>
      </div>
    </div>
  );
}

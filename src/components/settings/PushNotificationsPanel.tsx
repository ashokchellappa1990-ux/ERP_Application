"use client";

import { useEffect, useState } from "react";
import { Bell, Send, Loader2, Smartphone, Trash2, Search, Download, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import { pushSupported, subscribeToPush } from "@/lib/push/pushClient";
import { useInstallPrompt } from "@/lib/push/useInstallPrompt";

interface DeviceRow { id: number; endpoint: string; userAgent: string | null; createdAt: string; lastUsedAt: string | null }
interface UserOpt { id: number; fullName: string; email: string }
interface NotificationOpt { id: number; event: string; documentType: string; documentId: number; status: string; createdAt: string }

const inp = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-sm text-foreground placeholder:text-subtle focus:border-primary focus:outline-none";
const Fld = ({ label, children }: { label: string; children: React.ReactNode }) => <div><label className="mb-1 block text-2xs font-semibold text-muted">{label}</label>{children}</div>;

/** Settings → Push Notifications (PWA Phase 1) — "enable on this device" +
 * manage your own devices + Send Test Push. Deliberately NOT wired into
 * the real Sales/Purchase notification engine yet — see
 * src/lib/whatsapp/events.ts's doc comment; this proves the pipeline
 * (subscribe → push → tap → view detail) works, same bootstrapping role
 * Send Test SMS/Message played before their real rules were enabled. */
export function PushNotificationsPanel() {
  const toast = useToast();
  const { canInstall, isStandalone, promptInstall } = useInstallPrompt();
  const [installing, setInstalling] = useState(false);
  const [loading, setLoading] = useState(true);
  const [enabling, setEnabling] = useState(false);
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [users, setUsers] = useState<UserOpt[]>([]);
  const [removing, setRemoving] = useState<number | null>(null);

  const [targetUserId, setTargetUserId] = useState<number | "">("");
  const [testMode, setTestMode] = useState<"sample-sales" | "sample-purchase" | "existing">("sample-sales");
  const [notifQuery, setNotifQuery] = useState("");
  const [notifResults, setNotifResults] = useState<NotificationOpt[]>([]);
  const [selectedNotif, setSelectedNotif] = useState<NotificationOpt | null>(null);
  const [sendingTest, setSendingTest] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const j = await fetch("/api/settings/push-notifications", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) { setDevices(j.subscriptions); setUsers(j.users); }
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
    </div>
  );
}

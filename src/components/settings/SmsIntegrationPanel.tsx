"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Send, CheckCircle2, XCircle, Loader2, FileText, ListChecks, ShieldAlert, PowerOff, Webhook, Copy, Search, Receipt } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Switch";
import { Badge } from "@/components/ui/Badge";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import { NOTIFICATION_RULE_EVENTS } from "@/lib/whatsapp/eventCatalogue";

interface SmsConfig {
  twilioAccountSid: string; senderNumber: string; dltEntityId: string;
  credentialsSet: boolean; defaultCountryCode: string; ownerNotifyNumber: string; environment: "sandbox" | "production"; enabled: boolean;
  lastConnectionCheckAt: string | null; lastConnectionOk: boolean | null; lastConnectionDetail: string | null; lastWebhookEventAt: string | null;
}
interface TemplateOpt { id: number; name: string; event: string; approvalStatus: string; active: boolean; variablesJson: { index: number; label: string; sourceField: string }[] | null }
interface RuleRow {
  event: string; module: string; label: string; wired: boolean;
  rule: { id: number; enabled: boolean; smsTemplateId: number | null; notifyOwner: boolean; notifyCustomer: boolean; notifySupplier: boolean } | null;
}
interface ConnectionResult { ok: boolean; message: string; senderNumber?: string; verifiedName?: string; errorCode?: string; testedAt?: string }
interface SaleOpt { id: number; invoiceNo: string; customerName: string; customerPhone: string; total: number; saleDate: string }

const inp = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-sm text-foreground placeholder:text-subtle focus:border-primary focus:outline-none";
const Fld = ({ label, children }: { label: string; children: React.ReactNode }) => <div><label className="mb-1 block text-2xs font-semibold text-muted">{label}</label>{children}</div>;

/** Settings → Notification → Message (SMS) tab's content — the SMS
 * counterpart of WhatsAppIntegrationPanel.tsx, DB-backed (tenant/business/
 * branch-scoped). Only Twilio is supported (no provider selector — see
 * src/lib/notifications/sms/sms.service.ts's doc comment). */
export function SmsIntegrationPanel() {
  const toast = useToast();
  const [cfg, setCfg] = useState<SmsConfig | null>(null);
  const [authTokenInput, setAuthTokenInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<ConnectionResult | null>(null);
  const [webhookUrl, setWebhookUrl] = useState("");

  const [testTo, setTestTo] = useState("");
  const [testTemplateId, setTestTemplateId] = useState<number | "">("");
  const [testVars, setTestVars] = useState<Record<string, string>>({});
  const [sendingTest, setSendingTest] = useState(false);
  const [testSource, setTestSource] = useState<"manual" | "invoice">("manual");
  const [invoiceQuery, setInvoiceQuery] = useState("");
  const [invoiceResults, setInvoiceResults] = useState<SaleOpt[]>([]);
  const [searchingInvoices, setSearchingInvoices] = useState(false);
  const [selectedSale, setSelectedSale] = useState<SaleOpt | null>(null);

  const [rules, setRules] = useState<RuleRow[]>([]);
  const [templates, setTemplates] = useState<TemplateOpt[]>([]);

  const load = async () => {
    setLoading(true);
    try {
      const [cj, rj, tj] = await Promise.all([
        fetch("/api/settings/sms-config", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        fetch("/api/settings/notification-rules?channel=sms", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        fetch("/api/settings/sms-templates", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
      ]);
      if (cj.ok) { setCfg(cj.config); setWebhookUrl(cj.webhookUrl || ""); }
      if (rj.ok) setRules(rj.rows);
      if (tj.ok) setTemplates(tj.rows);
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  // "From Invoice" mode — searches real, already-posted Sale invoices via
  // the existing /api/sales list route (no new endpoint needed) so a test
  // send can prove genuine data+API integration instead of hand-typed
  // sample values.
  useEffect(() => {
    if (testSource !== "invoice") return;
    setSearchingInvoices(true);
    const t = setTimeout(() => {
      fetch(`/api/sales?q=${encodeURIComponent(invoiceQuery)}`, { cache: "no-store" }).then((r) => r.json()).then((j) => {
        if (j.ok) setInvoiceResults(j.rows.slice(0, 8));
      }).catch(() => {}).finally(() => setSearchingInvoices(false));
    }, 250);
    return () => clearTimeout(t);
  }, [testSource, invoiceQuery]);

  function pickInvoice(s: SaleOpt) {
    setSelectedSale(s);
    if (!testTo.trim() && s.customerPhone) setTestTo(s.customerPhone);
  }

  const patch = (p: Partial<SmsConfig>) => setCfg((c) => (c ? { ...c, ...p } : c));

  async function save(overrides?: Partial<SmsConfig>) {
    if (!cfg) return;
    setSaving(true);
    try {
      const payload = { ...cfg, ...overrides, twilioAuthToken: authTokenInput || undefined };
      const res = await fetch("/api/settings/sms-config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok) { toast.success(j.message || "Saved."); setCfg(j.config); setAuthTokenInput(""); }
      else toast.error(j.message || "Could not save.");
    } catch { toast.error("Network error."); } finally { setSaving(false); }
  }

  async function testConnection() {
    setTestingConn(true);
    try {
      const j: ConnectionResult = await fetch("/api/settings/sms-config/test-connection", { method: "POST" }).then((r) => r.json()).catch(() => ({ ok: false, message: "Network error." }));
      setConnResult(j);
      if (j.ok) toast.success(j.message || "Connection OK."); else toast.error(j.message || "Connection failed.");
      load();
    } finally { setTestingConn(false); }
  }

  const testTemplate = templates.find((t) => t.id === testTemplateId);
  async function sendTestSms() {
    if (!testTo.trim()) { toast.error("Enter a phone number."); return; }
    if (!testTemplateId) { toast.error("Select an approved template."); return; }
    if (testSource === "invoice" && !selectedSale) { toast.error("Select an invoice."); return; }
    setSendingTest(true);
    try {
      const payload = testSource === "invoice"
        ? { to: testTo.trim(), templateId: testTemplateId, saleId: selectedSale!.id }
        : { to: testTo.trim(), templateId: testTemplateId, variables: testVars };
      const j = await fetch("/api/settings/sms-config/test-message", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) toast.success(j.message || "Test SMS accepted."); else toast.error(j.message || "Could not send test SMS.");
    } finally { setSendingTest(false); }
  }

  async function saveRule(row: RuleRow, patchData: Partial<NonNullable<RuleRow["rule"]>>) {
    const next = { enabled: false, smsTemplateId: null, notifyOwner: true, notifyCustomer: false, notifySupplier: false, ...row.rule, ...patchData };
    setRules((rs) => rs.map((r) => (r.event === row.event ? { ...r, rule: { id: r.rule?.id ?? 0, ...next } } : r)));
    const j = await fetch("/api/settings/notification-rules", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: row.event, channel: "sms", ...next }) }).then((r) => r.json()).catch(() => ({ ok: false }));
    if (!j.ok) { toast.error(j.message || "Could not save the rule."); load(); }
  }

  function copyWebhookUrl() {
    navigator.clipboard?.writeText(webhookUrl).then(() => toast.success("Callback URL copied.")).catch(() => {});
  }

  if (loading || !cfg) return <div className="flex items-center justify-center p-10 text-sm text-muted"><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading SMS settings…</div>;

  const eligibleTestTemplates = templates.filter((t) => t.active && t.approvalStatus === "Approved");

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center justify-between border-b border-border bg-primary-subtle/30 px-5 py-3">
          <span className="text-sm font-semibold text-foreground">SMS Integration (Twilio)</span>
          <div className="flex items-center gap-2">
            <Switch checked={cfg.enabled} onChange={(v) => patch({ enabled: v })} aria-label="Enable SMS Integration" />
            <Button size="sm" variant="danger" onClick={() => save({ enabled: false })} disabled={saving || !cfg.enabled}><PowerOff className="h-3.5 w-3.5" /> Disable Integration</Button>
          </div>
        </div>
        <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
          <Fld label="Environment">
            <select className={inp} value={cfg.environment} onChange={(e) => patch({ environment: e.target.value as "sandbox" | "production" })}>
              <option value="sandbox">Sandbox / Test</option>
              <option value="production">Production</option>
            </select>
          </Fld>
          <Fld label="Default Country Code"><input className={inp} value={cfg.defaultCountryCode} onChange={(e) => patch({ defaultCountryCode: e.target.value.replace(/[^0-9]/g, "") })} placeholder="91" /></Fld>
          <Fld label="Account SID"><input className={inp} value={cfg.twilioAccountSid} onChange={(e) => patch({ twilioAccountSid: e.target.value })} placeholder="ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" /></Fld>
          <Fld label="Sender Number"><input className={inp} value={cfg.senderNumber} onChange={(e) => patch({ senderNumber: e.target.value })} placeholder="+14155238886" /></Fld>
          <Fld label={`Auth Token${cfg.credentialsSet ? " (set — leave blank to keep it)" : ""}`}>
            <input type="password" className={inp} value={authTokenInput} onChange={(e) => setAuthTokenInput(e.target.value)} placeholder={cfg.credentialsSet ? "Leave blank to keep the current token" : "Paste your Twilio Auth Token"} />
          </Fld>
          <Fld label="DLT Entity ID"><input className={inp} value={cfg.dltEntityId} onChange={(e) => patch({ dltEntityId: e.target.value })} placeholder="Principal Entity ID registered with your DLT platform" /></Fld>
          <Fld label="Business Owner Notification Number"><input className={inp} value={cfg.ownerNotifyNumber} onChange={(e) => patch({ ownerNotifyNumber: e.target.value })} placeholder="Business owner's mobile number" /></Fld>
        </div>
        <p className="px-5 pb-3 text-2xs text-warning">Twilio does not register or verify India DLT (telecom regulator) compliance. Delivering transactional/promotional SMS to Indian numbers requires separately registering a Principal Entity ID + Sender ID + exact message template with a DLT platform, then linking that Entity ID to this Twilio account via a Twilio support ticket.</p>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-surface-2 px-5 py-3">
          <div className="text-2xs text-muted">
            {cfg.lastConnectionCheckAt ? (
              <span className="inline-flex items-center gap-1">
                {cfg.lastConnectionOk ? <CheckCircle2 className="h-3.5 w-3.5 text-success" /> : <XCircle className="h-3.5 w-3.5 text-danger" />}
                Last checked {new Date(cfg.lastConnectionCheckAt).toLocaleString()}{cfg.lastConnectionDetail ? ` — ${cfg.lastConnectionDetail}` : ""}
              </span>
            ) : "Not tested yet."}
            {cfg.lastWebhookEventAt && <span className="ml-3">Last webhook event: {new Date(cfg.lastWebhookEventAt).toLocaleString()}</span>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="outline" onClick={testConnection} disabled={testingConn}>{testingConn ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldAlert className="h-3.5 w-3.5" />} Test Connection</Button>
            <Button size="sm" onClick={() => save()} disabled={saving}>{saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />} Save Configuration</Button>
          </div>
        </div>
        {connResult && (
          <div className={cn("border-t border-border px-5 py-3 text-xs", connResult.ok ? "bg-success/10 text-success" : "bg-danger/10 text-danger")}>
            <p className="font-semibold">{connResult.ok ? "Connected" : "Connection failed"} — {connResult.message}</p>
            {connResult.ok && <p className="mt-1 text-foreground/80">Sender: {connResult.senderNumber || "—"}{connResult.verifiedName ? ` · Verified as "${connResult.verifiedName}"` : ""}</p>}
            {!connResult.ok && connResult.errorCode && <p className="mt-1 font-mono text-2xs opacity-80">error code: {connResult.errorCode}</p>}
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border bg-primary-subtle/30 px-5 py-3 text-sm font-semibold text-foreground"><Webhook className="h-4 w-4 text-primary" /> Configure Webhook</div>
        <div className="space-y-3 p-5 text-sm">
          <p className="text-2xs text-muted">Twilio needs no dashboard subscription step — this URL is sent automatically as the StatusCallback on every message, verified per-message using your own Account's Auth Token above. It's the same shared endpoint the WhatsApp Integration's Twilio provider uses — Twilio's SMS and WhatsApp delivery-status payloads are identical in shape. It only works once this server's <code className="rounded bg-surface-2 px-1">APP_PUBLIC_URL</code> environment variable is set to this app's real public address.</p>
          <div className="flex items-center gap-2">
            <input className={cn(inp, "font-mono text-xs")} value={webhookUrl} readOnly />
            <Button size="sm" variant="outline" onClick={copyWebhookUrl}><Copy className="h-3.5 w-3.5" /> Copy</Button>
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border bg-primary-subtle/30 px-5 py-3 text-sm font-semibold text-foreground"><Send className="h-4 w-4 text-primary" /> Send Test SMS</div>
        <div className="flex gap-1 px-5 pt-4">
          <button type="button" className={cn("rounded-md px-3 py-1.5 text-xs font-semibold", testSource === "manual" ? "bg-primary text-primary-foreground" : "bg-surface-2 text-muted")} onClick={() => setTestSource("manual")}>Manual Values</button>
          <button type="button" className={cn("rounded-md px-3 py-1.5 text-xs font-semibold", testSource === "invoice" ? "bg-primary text-primary-foreground" : "bg-surface-2 text-muted")} onClick={() => setTestSource("invoice")}>From Invoice</button>
        </div>
        <div className="grid gap-3 p-5 sm:grid-cols-2">
          <Fld label="Recipient Phone Number"><input className={inp} value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="10-digit mobile, or with country code" /></Fld>
          <Fld label="Approved Template">
            <select className={inp} value={testTemplateId} onChange={(e) => { setTestTemplateId(e.target.value ? Number(e.target.value) : ""); setTestVars({}); }}>
              <option value="">— Select an approved template —</option>
              {eligibleTestTemplates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
            {!eligibleTestTemplates.length && <p className="mt-1 text-2xs text-warning">No template is both Active and Approved yet — see Manage SMS Templates.</p>}
          </Fld>
        </div>
        {testSource === "manual" && !!testTemplate?.variablesJson?.length && (
          <div className="grid gap-2 px-5 pb-3 sm:grid-cols-2">
            {testTemplate.variablesJson.map((v) => (
              <Fld key={v.index} label={`{{${v.index}}} ${v.label}`}>
                <input className={cn(inp, "h-8 text-xs")} value={testVars[v.sourceField] ?? ""} onChange={(e) => setTestVars((s) => ({ ...s, [v.sourceField]: e.target.value }))} />
              </Fld>
            ))}
          </div>
        )}
        {testSource === "invoice" && (
          <div className="space-y-2 px-5 pb-3">
            <Fld label="Search Sales Invoice (by invoice no. or customer name)">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-subtle" />
                <input className={cn(inp, "pl-7")} value={invoiceQuery} onChange={(e) => { setInvoiceQuery(e.target.value); setSelectedSale(null); }} placeholder="Type to search recent invoices…" />
              </div>
            </Fld>
            {searchingInvoices && <p className="text-2xs text-muted">Searching…</p>}
            {!selectedSale && !!invoiceResults.length && (
              <div className="max-h-48 overflow-y-auto rounded-lg border border-border">
                {invoiceResults.map((s) => (
                  <button key={s.id} type="button" onClick={() => pickInvoice(s)} className="flex w-full items-center justify-between gap-2 border-b border-border px-3 py-2 text-left text-xs last:border-0 hover:bg-primary-subtle/30">
                    <span><span className="font-semibold text-foreground">{s.invoiceNo}</span> — {s.customerName}</span>
                    <span className="text-subtle">₹{s.total.toFixed(2)} · {s.saleDate}</span>
                  </button>
                ))}
              </div>
            )}
            {selectedSale && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-success/40 bg-success/10 px-3 py-2 text-xs">
                <span className="flex items-center gap-1.5 text-foreground"><Receipt className="h-3.5 w-3.5 text-success" /> <strong>{selectedSale.invoiceNo}</strong> — {selectedSale.customerName} — ₹{selectedSale.total.toFixed(2)}</span>
                <button type="button" className="text-subtle hover:text-danger" onClick={() => { setSelectedSale(null); setInvoiceQuery(""); }}>Change</button>
              </div>
            )}
            <p className="text-2xs text-subtle">Sends the SMS using this invoice's real customer name, invoice number, date, total, outstanding and due date — the exact same field values the real "Sales Invoice Posted" flow would use.</p>
          </div>
        )}
        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-2 px-5 py-3">
          <Button size="sm" onClick={sendTestSms} disabled={sendingTest || !cfg.enabled}>{sendingTest ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} Send</Button>
        </div>
        {!cfg.enabled && <p className="px-5 pb-3 text-2xs text-warning">Enable SMS Integration above first.</p>}
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center justify-between border-b border-border bg-primary-subtle/30 px-5 py-3">
          <span className="text-sm font-semibold text-foreground">Notification Rules</span>
          <div className="flex items-center gap-3 text-2xs">
            <Link href="/settings/sms-templates" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline"><FileText className="h-3.5 w-3.5" /> Manage Templates</Link>
            <Link href="/settings/notification-logs" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline"><ListChecks className="h-3.5 w-3.5" /> View Logs</Link>
          </div>
        </div>
        <div className="divide-y divide-border">
          {NOTIFICATION_RULE_EVENTS.map((def) => {
            const row = rules.find((r) => r.event === def.key) ?? { event: def.key, module: def.module, label: def.label, wired: def.wired, rule: null };
            const r = row.rule;
            const eligibleTemplates = templates.filter((t) => t.event === def.key && t.active);
            return (
              <div key={def.key} className="flex flex-wrap items-center gap-3 px-5 py-3">
                <div className="min-w-[180px] flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">{def.label}{!def.wired && <Badge tone="neutral">Not yet wired</Badge>}</span>
                  <span className="text-2xs text-subtle">{def.module}</span>
                </div>
                <select className={cn(inp, "w-56")} value={r?.smsTemplateId ?? ""} onChange={(e) => saveRule(row, { smsTemplateId: e.target.value ? Number(e.target.value) : null })} disabled={!r?.enabled}>
                  <option value="">— Select template —</option>
                  {eligibleTemplates.map((t) => <option key={t.id} value={t.id}>{t.name}{t.approvalStatus !== "Approved" ? ` (${t.approvalStatus})` : ""}</option>)}
                </select>
                <label className="flex items-center gap-1.5 text-2xs text-muted"><input type="checkbox" checked={r?.notifyOwner ?? true} onChange={(e) => saveRule(row, { notifyOwner: e.target.checked })} /> Owner</label>
                <label className="flex items-center gap-1.5 text-2xs text-muted"><input type="checkbox" checked={r?.notifyCustomer ?? false} onChange={(e) => saveRule(row, { notifyCustomer: e.target.checked })} /> Customer</label>
                <label className="flex items-center gap-1.5 text-2xs text-muted"><input type="checkbox" checked={r?.notifySupplier ?? false} onChange={(e) => saveRule(row, { notifySupplier: e.target.checked })} /> Supplier</label>
                <Switch checked={r?.enabled ?? false} onChange={(v) => saveRule(row, { enabled: v })} aria-label={`Enable ${def.label}`} />
              </div>
            );
          })}
        </div>
        <p className="border-t border-border bg-info-subtle/40 px-5 py-2.5 text-2xs text-info">A rule only fires once its template is Active and Approved — see Manage Templates. "Not yet wired" events are configurable here but have no trigger in the app yet. Recording a purchase bill does not always mean the supplier should be messaged — the Supplier checkbox is off by default.</p>
      </div>
    </div>
  );
}

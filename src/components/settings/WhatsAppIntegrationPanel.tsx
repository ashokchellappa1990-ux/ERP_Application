"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Send, CheckCircle2, XCircle, Loader2, FileText, ListChecks, ShieldAlert, PowerOff, Webhook, Copy } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Switch";
import { Badge } from "@/components/ui/Badge";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import { NOTIFICATION_RULE_EVENTS } from "@/lib/whatsapp/eventCatalogue";

interface WhatsAppConfig {
  provider: "meta" | "twilio"; environment: "sandbox" | "production"; wabaId: string; phoneNumberId: string; businessPhoneNumber: string; appId: string;
  twilioAccountSid: string; twilioWhatsAppFrom: string;
  credentialsSet: boolean; defaultCountryCode: string; ownerNotifyNumber: string; enabled: boolean;
  lastConnectionCheckAt: string | null; lastConnectionOk: boolean | null; lastConnectionDetail: string | null; lastWebhookEventAt: string | null;
}
interface TemplateOpt { id: number; name: string; event: string; approvalStatus: string; active: boolean; metaTemplateName: string | null; providerTemplateId: string | null; languageCode: string; variablesJson: { index: number; label: string; sourceField: string }[] | null }
interface RuleRow {
  event: string; module: string; label: string; wired: boolean;
  rule: { id: number; enabled: boolean; templateId: number | null; notifyOwner: boolean; notifyCustomer: boolean; notifySupplier: boolean } | null;
}
interface ConnectionResult { ok: boolean; message: string; senderNumber?: string; phoneNumberId?: string; verifiedName?: string; qualityRating?: string; errorCode?: string; testedAt?: string }

const inp = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-sm text-foreground placeholder:text-subtle focus:border-primary focus:outline-none";
const Fld = ({ label, children }: { label: string; children: React.ReactNode }) => <div><label className="mb-1 block text-2xs font-semibold text-muted">{label}</label>{children}</div>;

/** Settings → Notification → WhatsApp tab's "Provider & Sender" + rules
 * content, DB-backed (unlike Email/SMS/Push, which stay on the original
 * in-memory notificationConfig.ts — out of scope for this feature).
 * Provider: Meta WhatsApp Cloud API — one shared Meta Developer App for the
 * whole platform (App ID/App Secret/Webhook Verify Token are server env
 * vars); everything on this page is the per-tenant WABA/phone number/token. */
export function WhatsAppIntegrationPanel() {
  const toast = useToast();
  const [cfg, setCfg] = useState<WhatsAppConfig | null>(null);
  const [accessTokenInput, setAccessTokenInput] = useState("");
  const [twilioAuthTokenInput, setTwilioAuthTokenInput] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<ConnectionResult | null>(null);
  const [appWebhookConfigured, setAppWebhookConfigured] = useState(false);
  const [webhookUrl, setWebhookUrl] = useState("");

  const [testTo, setTestTo] = useState("");
  const [testMode, setTestMode] = useState<"template" | "text">("template");
  const [testTemplateId, setTestTemplateId] = useState<number | "">("");
  const [testVars, setTestVars] = useState<Record<string, string>>({});
  const [testBody, setTestBody] = useState("");
  const [sendingTest, setSendingTest] = useState(false);

  const [rules, setRules] = useState<RuleRow[]>([]);
  const [templates, setTemplates] = useState<TemplateOpt[]>([]);

  const load = async () => {
    setLoading(true);
    try {
      const [cj, rj, tj] = await Promise.all([
        fetch("/api/settings/whatsapp-config", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        fetch("/api/settings/notification-rules", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
        fetch("/api/settings/notification-templates", { cache: "no-store" }).then((r) => r.json()).catch(() => ({})),
      ]);
      if (cj.ok) { setCfg(cj.config); setAppWebhookConfigured(!!cj.appWebhookConfigured); setWebhookUrl(cj.webhookUrl || ""); }
      if (rj.ok) setRules(rj.rows);
      if (tj.ok) setTemplates(tj.rows);
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const patch = (p: Partial<WhatsAppConfig>) => setCfg((c) => (c ? { ...c, ...p } : c));

  async function save(overrides?: Partial<WhatsAppConfig>) {
    if (!cfg) return;
    setSaving(true);
    try {
      const payload = { ...cfg, ...overrides, accessToken: accessTokenInput || undefined, twilioAuthToken: twilioAuthTokenInput || undefined };
      const res = await fetch("/api/settings/whatsapp-config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok) { toast.success(j.message || "Saved."); setCfg(j.config); setAccessTokenInput(""); setTwilioAuthTokenInput(""); }
      else toast.error(j.message || "Could not save.");
    } catch { toast.error("Network error."); } finally { setSaving(false); }
  }

  async function testConnection() {
    setTestingConn(true);
    try {
      const j: ConnectionResult = await fetch("/api/settings/whatsapp-config/test-connection", { method: "POST" }).then((r) => r.json()).catch(() => ({ ok: false, message: "Network error." }));
      setConnResult(j);
      if (j.ok) toast.success(j.message || "Connection OK."); else toast.error(j.message || "Connection failed.");
      load();
    } finally { setTestingConn(false); }
  }

  const testTemplate = templates.find((t) => t.id === testTemplateId);
  async function sendTestMessage() {
    if (!testTo.trim()) { toast.error("Enter a phone number."); return; }
    if (testMode === "template" && !testTemplateId) { toast.error("Select an approved template."); return; }
    if (testMode === "text" && !testBody.trim()) { toast.error("Enter a message."); return; }
    setSendingTest(true);
    try {
      const payload = testMode === "text" ? { to: testTo.trim(), mode: "text", body: testBody.trim() } : { to: testTo.trim(), mode: "template", templateId: testTemplateId, variables: testVars };
      const j = await fetch("/api/settings/whatsapp-config/test-message", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) toast.success(j.message || "Test message accepted."); else toast.error(j.message || "Could not send test message.");
    } finally { setSendingTest(false); }
  }

  async function saveRule(row: RuleRow, patchData: Partial<NonNullable<RuleRow["rule"]>>) {
    const next = { enabled: false, templateId: null, notifyOwner: true, notifyCustomer: false, notifySupplier: false, ...row.rule, ...patchData };
    setRules((rs) => rs.map((r) => (r.event === row.event ? { ...r, rule: { id: r.rule?.id ?? 0, ...next } } : r)));
    const j = await fetch("/api/settings/notification-rules", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ event: row.event, ...next }) }).then((r) => r.json()).catch(() => ({ ok: false }));
    if (!j.ok) { toast.error(j.message || "Could not save the rule."); load(); }
  }

  function copyWebhookUrl() {
    navigator.clipboard?.writeText(webhookUrl).then(() => toast.success("Callback URL copied.")).catch(() => {});
  }

  if (loading || !cfg) return <div className="flex items-center justify-center p-10 text-sm text-muted"><Loader2 className="mr-2 h-4 w-4 animate-spin" /> Loading WhatsApp settings…</div>;

  const eligibleTestTemplates = templates.filter((t) => t.active && t.approvalStatus === "Approved" && (cfg.provider === "twilio" ? t.providerTemplateId : t.metaTemplateName));

  return (
    <div className="space-y-5">
      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center justify-between border-b border-border bg-primary-subtle/30 px-5 py-3">
          <span className="text-sm font-semibold text-foreground">WhatsApp Integration</span>
          <div className="flex items-center gap-2">
            <Switch checked={cfg.enabled} onChange={(v) => patch({ enabled: v })} aria-label="Enable WhatsApp Integration" />
            <Button size="sm" variant="danger" onClick={() => save({ enabled: false })} disabled={saving || !cfg.enabled}><PowerOff className="h-3.5 w-3.5" /> Disable Integration</Button>
          </div>
        </div>
        <div className="grid gap-4 p-5 sm:grid-cols-2 lg:grid-cols-3">
          <Fld label="Provider">
            <select className={inp} value={cfg.provider} onChange={(e) => { setConnResult(null); patch({ provider: e.target.value as "meta" | "twilio" }); }}>
              <option value="meta">Meta WhatsApp Cloud API</option>
              <option value="twilio">Twilio</option>
            </select>
          </Fld>
          <Fld label="Environment">
            <select className={inp} value={cfg.environment} onChange={(e) => patch({ environment: e.target.value as "sandbox" | "production" })}>
              <option value="sandbox">Sandbox / Test</option>
              <option value="production">Production</option>
            </select>
          </Fld>
          <Fld label="Default Country Code"><input className={inp} value={cfg.defaultCountryCode} onChange={(e) => patch({ defaultCountryCode: e.target.value.replace(/[^0-9]/g, "") })} placeholder="91" /></Fld>

          {cfg.provider === "meta" ? (
            <>
              <Fld label="WABA ID"><input className={inp} value={cfg.wabaId} onChange={(e) => patch({ wabaId: e.target.value })} placeholder="WhatsApp Business Account ID" /></Fld>
              <Fld label="Phone Number ID"><input className={inp} value={cfg.phoneNumberId} onChange={(e) => patch({ phoneNumberId: e.target.value })} placeholder="Numeric Phone Number ID (not the phone number itself)" /></Fld>
              <Fld label="Registered Business Phone Number"><input className={inp} value={cfg.businessPhoneNumber} onChange={(e) => patch({ businessPhoneNumber: e.target.value })} placeholder="+91 90000 00000" /></Fld>
              <Fld label="Meta App ID"><input className={cn(inp, "bg-surface-2")} value={cfg.appId} disabled placeholder="Set via META_WHATSAPP_APP_ID on the server" /></Fld>
              <Fld label={`Access Token${cfg.credentialsSet ? " (set — leave blank to keep it)" : ""}`}>
                <input type="password" className={inp} value={accessTokenInput} onChange={(e) => setAccessTokenInput(e.target.value)} placeholder={cfg.credentialsSet ? "Leave blank to keep the current token" : "Paste the WABA's permanent/system-user access token"} />
              </Fld>
            </>
          ) : (
            <>
              <Fld label="Account SID"><input className={inp} value={cfg.twilioAccountSid} onChange={(e) => patch({ twilioAccountSid: e.target.value })} placeholder="ACxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" /></Fld>
              <Fld label="WhatsApp Sender Number"><input className={inp} value={cfg.twilioWhatsAppFrom} onChange={(e) => patch({ twilioWhatsAppFrom: e.target.value })} placeholder="whatsapp:+14155238886" /></Fld>
              <Fld label={`Auth Token${cfg.credentialsSet ? " (set — leave blank to keep it)" : ""}`}>
                <input type="password" className={inp} value={twilioAuthTokenInput} onChange={(e) => setTwilioAuthTokenInput(e.target.value)} placeholder={cfg.credentialsSet ? "Leave blank to keep the current token" : "Paste your Twilio Auth Token"} />
              </Fld>
            </>
          )}
          <Fld label="Business Owner Notification Number"><input className={inp} value={cfg.ownerNotifyNumber} onChange={(e) => patch({ ownerNotifyNumber: e.target.value })} placeholder="Business owner's WhatsApp number" /></Fld>
        </div>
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
            {connResult.ok && <p className="mt-1 text-foreground/80">Sender: {connResult.senderNumber || "—"} · Phone Number ID: {connResult.phoneNumberId || "—"} · Quality: {connResult.qualityRating || "—"}{connResult.verifiedName ? ` · Verified as "${connResult.verifiedName}"` : ""}</p>}
            {!connResult.ok && connResult.errorCode && <p className="mt-1 font-mono text-2xs opacity-80">error code: {connResult.errorCode}</p>}
          </div>
        )}
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border bg-primary-subtle/30 px-5 py-3 text-sm font-semibold text-foreground"><Webhook className="h-4 w-4 text-primary" /> Configure Webhook</div>
        <div className="space-y-3 p-5 text-sm">
          {cfg.provider === "meta" ? (
            <p className="text-2xs text-muted">Paste this Callback URL into your Meta App's WhatsApp → Configuration → Webhook settings, along with the Verify Token from this server's <code className="rounded bg-surface-2 px-1">META_WHATSAPP_WEBHOOK_VERIFY_TOKEN</code> environment variable (not shown here — this app never displays app-level secrets in the browser). Then subscribe the WABA to the <code className="rounded bg-surface-2 px-1">messages</code> webhook field.</p>
          ) : (
            <p className="text-2xs text-muted">Twilio needs no dashboard subscription step — this URL is sent automatically as the StatusCallback on every message, verified per-message using your own Account's Auth Token above. It only works once this server's <code className="rounded bg-surface-2 px-1">APP_PUBLIC_URL</code> environment variable is set to this app's real public address.</p>
          )}
          <div className="flex items-center gap-2">
            <input className={cn(inp, "font-mono text-xs")} value={webhookUrl} readOnly />
            <Button size="sm" variant="outline" onClick={copyWebhookUrl}><Copy className="h-3.5 w-3.5" /> Copy</Button>
          </div>
          {cfg.provider === "meta" && <Badge tone={appWebhookConfigured ? "success" : "warning"}>{appWebhookConfigured ? "Server-side App Secret & Verify Token are configured" : "META_WHATSAPP_APP_SECRET / META_WHATSAPP_WEBHOOK_VERIFY_TOKEN not set on the server yet"}</Badge>}
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 border-b border-border bg-primary-subtle/30 px-5 py-3 text-sm font-semibold text-foreground"><Send className="h-4 w-4 text-primary" /> Send Test Message</div>
        <div className="flex gap-1 px-5 pt-4">
          <button type="button" className={cn("rounded-md px-3 py-1.5 text-xs font-semibold", testMode === "template" ? "bg-primary text-primary-foreground" : "bg-surface-2 text-muted")} onClick={() => setTestMode("template")}>Template</button>
          <button type="button" className={cn("rounded-md px-3 py-1.5 text-xs font-semibold", testMode === "text" ? "bg-primary text-primary-foreground" : "bg-surface-2 text-muted")} onClick={() => setTestMode("text")}>Free Text</button>
        </div>
        <div className="grid gap-3 p-5 sm:grid-cols-2">
          <Fld label="Recipient Phone Number"><input className={inp} value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="10-digit mobile, or with country code" /></Fld>
          {testMode === "template" ? (
            <Fld label="Approved Template">
              <select className={inp} value={testTemplateId} onChange={(e) => { setTestTemplateId(e.target.value ? Number(e.target.value) : ""); setTestVars({}); }}>
                <option value="">— Select an approved template —</option>
                {eligibleTestTemplates.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.languageCode})</option>)}
              </select>
              {!eligibleTestTemplates.length && <p className="mt-1 text-2xs text-warning">No template is both Active and Approved with a {cfg.provider === "twilio" ? "Content SID" : "Meta Template Name"} yet — see Manage Templates.</p>}
            </Fld>
          ) : (
            <Fld label="Message">
              <textarea className={cn(inp, "h-20 resize-none py-1.5")} value={testBody} onChange={(e) => setTestBody(e.target.value)} maxLength={1000} placeholder="Plain text — no template needed" />
            </Fld>
          )}
        </div>
        {testMode === "template" && !!testTemplate?.variablesJson?.length && (
          <div className="grid gap-2 px-5 pb-3 sm:grid-cols-2">
            {testTemplate.variablesJson.map((v) => (
              <Fld key={v.index} label={`{{${v.index}}} ${v.label}`}>
                <input className={cn(inp, "h-8 text-xs")} value={testVars[v.sourceField] ?? ""} onChange={(e) => setTestVars((s) => ({ ...s, [v.sourceField]: e.target.value }))} />
              </Fld>
            ))}
          </div>
        )}
        {testMode === "text" && <p className="px-5 pb-3 text-2xs text-muted">Only delivers if the recipient messaged your WhatsApp number in the last 24 hours (e.g. just joined the Twilio Sandbox) — otherwise the provider rejects it. Use Template mode for business-style sends outside that window.</p>}
        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-2 px-5 py-3">
          <Button size="sm" onClick={sendTestMessage} disabled={sendingTest || !cfg.enabled}>{sendingTest ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />} Send</Button>
        </div>
        {!cfg.enabled && <p className="px-5 pb-3 text-2xs text-warning">Enable WhatsApp Integration above first.</p>}
      </div>

      <div className="rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center justify-between border-b border-border bg-primary-subtle/30 px-5 py-3">
          <span className="text-sm font-semibold text-foreground">Notification Rules</span>
          <div className="flex items-center gap-3 text-2xs">
            <Link href="/settings/notification-templates" className="inline-flex items-center gap-1 font-semibold text-primary hover:underline"><FileText className="h-3.5 w-3.5" /> Manage Templates</Link>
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
                <select className={cn(inp, "w-56")} value={r?.templateId ?? ""} onChange={(e) => saveRule(row, { templateId: e.target.value ? Number(e.target.value) : null })} disabled={!r?.enabled}>
                  <option value="">— Select template —</option>
                  {eligibleTemplates.map((t) => {
                    const ref = cfg.provider === "twilio" ? t.providerTemplateId : t.metaTemplateName;
                    const refLabel = cfg.provider === "twilio" ? "no Content SID" : "no Meta name";
                    return <option key={t.id} value={t.id}>{t.name}{t.approvalStatus !== "Approved" || !ref ? ` (${!ref ? refLabel : t.approvalStatus})` : ""}</option>;
                  })}
                </select>
                <label className="flex items-center gap-1.5 text-2xs text-muted"><input type="checkbox" checked={r?.notifyOwner ?? true} onChange={(e) => saveRule(row, { notifyOwner: e.target.checked })} /> Owner</label>
                <label className="flex items-center gap-1.5 text-2xs text-muted"><input type="checkbox" checked={r?.notifyCustomer ?? false} onChange={(e) => saveRule(row, { notifyCustomer: e.target.checked })} /> Customer</label>
                <label className="flex items-center gap-1.5 text-2xs text-muted"><input type="checkbox" checked={r?.notifySupplier ?? false} onChange={(e) => saveRule(row, { notifySupplier: e.target.checked })} /> Supplier</label>
                <Switch checked={r?.enabled ?? false} onChange={(v) => saveRule(row, { enabled: v })} aria-label={`Enable ${def.label}`} />
              </div>
            );
          })}
        </div>
        <p className="border-t border-border bg-info-subtle/40 px-5 py-2.5 text-2xs text-info">A rule only fires once its template is Active, Approved, and has a {cfg.provider === "twilio" ? "Twilio Content SID" : "Meta Template Name"} — see Manage Templates. "Not yet wired" events are configurable here but have no trigger in the app yet. Recording a purchase bill does not always mean the supplier should be messaged — the Supplier checkbox is off by default.</p>
      </div>
    </div>
  );
}

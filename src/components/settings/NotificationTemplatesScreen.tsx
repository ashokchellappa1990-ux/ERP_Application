"use client";

import { useEffect, useMemo, useState } from "react";
import { MessageCircle, Plus, Search, Copy, Pencil, X, Save, Loader2, Eye, UploadCloud, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { AppLoader } from "@/components/ui/AppLoader";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import { NOTIFICATION_RULE_EVENTS } from "@/lib/whatsapp/eventCatalogue";

interface Variable { index: number; label: string; sourceField: string }
interface Template {
  id: number; code: string; name: string; module: string; event: string; category: string; language: string;
  metaTemplateName: string | null; languageCode: string;
  headerText: string | null; bodyText: string; footerText: string | null; variablesJson: Variable[] | null;
  providerTemplateId: string | null; approvalStatus: string; rejectionReason: string | null; version: number; active: boolean;
}
const APPROVAL_TONE: Record<string, "neutral" | "warning" | "success" | "danger"> = { Draft: "neutral", Pending: "warning", Approved: "success", Rejected: "danger", Paused: "warning", Disabled: "danger" };
const inp = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-sm text-foreground placeholder:text-subtle focus:border-primary focus:outline-none";
const Fld = ({ label, children }: { label: string; children: React.ReactNode }) => <div><label className="mb-1 block text-2xs font-semibold text-muted">{label}</label>{children}</div>;

export function NotificationTemplatesScreen() {
  const toast = useToast();
  const [rows, setRows] = useState<Template[]>([]);
  const [provider, setProvider] = useState<"meta" | "twilio">("meta");
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [moduleFilter, setModuleFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [editing, setEditing] = useState<Template | "new" | null>(null);

  useEffect(() => {
    fetch("/api/settings/whatsapp-config", { cache: "no-store" }).then((r) => r.json()).then((j) => { if (j.ok) setProvider(j.config.provider); }).catch(() => {});
  }, []);

  const load = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (moduleFilter) params.set("module", moduleFilter);
      if (statusFilter) params.set("status", statusFilter);
      const j = await fetch(`/api/settings/notification-templates?${params}`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) setRows(j.rows);
    } finally { setLoading(false); }
  };
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [q, moduleFilter, statusFilter]);

  const modules = useMemo(() => Array.from(new Set(NOTIFICATION_RULE_EVENTS.map((e) => e.module))), []);

  async function duplicate(id: number) {
    const j = await fetch(`/api/settings/notification-templates/${id}/duplicate`, { method: "POST" }).then((r) => r.json()).catch(() => ({}));
    if (j.ok) { toast.success("Duplicated."); load(); } else toast.error(j.message || "Could not duplicate.");
  }
  async function toggleActive(t: Template) {
    const j = await fetch(`/api/settings/notification-templates/${t.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ active: !t.active }) }).then((r) => r.json()).catch(() => ({}));
    if (j.ok) { toast.success(t.active ? "Deactivated." : "Activated."); load(); } else toast.error(j.message || "Could not update.");
  }
  async function submitToMeta(id: number) {
    const j = await fetch(`/api/settings/notification-templates/${id}/submit`, { method: "POST" }).then((r) => r.json()).catch(() => ({}));
    if (j.ok) { toast.success(j.message || "Submitted."); load(); } else toast.error(j.message || "Could not submit to Meta.");
  }
  async function syncFromMeta(id: number) {
    const j = await fetch(`/api/settings/notification-templates/${id}/sync`, { method: "POST" }).then((r) => r.json()).catch(() => ({}));
    if (j.ok) { toast.success(j.message || "Synced."); load(); } else toast.error(j.message || "Could not sync from Meta.");
  }
  const refLabel = provider === "twilio" ? "Twilio Content SID" : "Meta Template";

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="mb-1 flex items-center gap-2 text-xs text-muted"><span>Settings</span><span className="text-subtle">/</span><span className="font-medium text-foreground">WhatsApp Templates</span></div>
          <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight text-foreground"><MessageCircle className="h-5 w-5 text-primary" /> WhatsApp Templates</h1>
          <p className="mt-0.5 text-sm text-muted">Message content &amp; variable mapping for each notification event.</p>
        </div>
        <Button size="md" onClick={() => setEditing("new")}><Plus className="h-4 w-4" /> New Template</Button>
      </div>

      <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-border bg-card p-3 shadow-sm">
        <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-subtle" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or code…" className="h-9 w-full rounded-md border border-border bg-surface-2 pl-9 pr-3 text-sm text-foreground placeholder:text-subtle focus:border-primary focus:bg-surface focus:outline-none" />
        </div>
        <select className={cn(inp, "w-44")} value={moduleFilter} onChange={(e) => setModuleFilter(e.target.value)}><option value="">All Modules</option>{modules.map((m) => <option key={m} value={m}>{m}</option>)}</select>
        <select className={cn(inp, "w-44")} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}><option value="">All Statuses</option><option>Draft</option><option>Pending</option><option>Approved</option><option>Rejected</option><option>Paused</option><option>Disabled</option></select>
      </div>

      <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <table className="w-full text-sm">
          <thead><tr className="border-b border-border bg-surface-2 text-left text-2xs font-semibold uppercase tracking-wider text-subtle">
            <th className="px-4 py-3">Name</th><th className="px-4 py-3">Event</th><th className="px-4 py-3">{refLabel}</th>
            <th className="px-4 py-3 text-center">Approval</th><th className="px-4 py-3 text-center">Version</th><th className="px-4 py-3 text-center">Active</th><th className="px-4 py-3 text-right">Actions</th>
          </tr></thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id} className="border-b border-border last:border-0 hover:bg-primary-subtle/20">
                <td className="px-4 py-3"><p className="font-semibold text-foreground">{t.name}</p><p className="font-mono text-2xs text-subtle">{t.code}</p></td>
                <td className="px-4 py-3 text-2xs text-muted">{NOTIFICATION_RULE_EVENTS.find((e) => e.key === t.event)?.label ?? t.event}</td>
                <td className="px-4 py-3 text-2xs text-muted">{(() => { const ref = provider === "twilio" ? t.providerTemplateId : t.metaTemplateName; return ref ? <span className="font-mono">{ref}</span> : <span className="text-subtle">— not set —</span>; })()}<br />{t.languageCode}</td>
                <td className="px-4 py-3 text-center"><Badge tone={APPROVAL_TONE[t.approvalStatus] ?? "neutral"}>{t.approvalStatus}</Badge>{t.approvalStatus === "Rejected" && t.rejectionReason && <p className="mt-1 text-2xs text-danger">{t.rejectionReason}</p>}</td>
                <td className="px-4 py-3 text-center text-2xs text-muted">v{t.version}</td>
                <td className="px-4 py-3 text-center">{t.active ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Inactive</Badge>}</td>
                <td className="px-4 py-3"><div className="flex flex-wrap items-center justify-end gap-1.5">
                  <Button size="sm" variant="secondary" onClick={() => setEditing(t)}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
                  <Button size="sm" variant="outline" onClick={() => duplicate(t.id)}><Copy className="h-3.5 w-3.5" /></Button>
                  {provider === "meta" && (
                    <>
                      <Button size="sm" variant="outline" onClick={() => submitToMeta(t.id)} disabled={!t.metaTemplateName} title={!t.metaTemplateName ? "Set a Meta Template Name first" : undefined}><UploadCloud className="h-3.5 w-3.5" /> Submit</Button>
                      <Button size="sm" variant="outline" onClick={() => syncFromMeta(t.id)} disabled={!t.metaTemplateName}><RefreshCw className="h-3.5 w-3.5" /> Sync</Button>
                    </>
                  )}
                  <Button size="sm" variant={t.active ? "danger" : "primary"} onClick={() => toggleActive(t)}>{t.active ? "Deactivate" : "Activate"}</Button>
                </div></td>
              </tr>
            ))}
            {loading && <tr><td colSpan={7} className="px-4 py-8"><AppLoader label="Loading templates…" size="sm" /></td></tr>}
            {!loading && rows.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-sm text-muted">No templates yet.</td></tr>}
          </tbody>
        </table>
      </div>

      {editing && <TemplateEditor value={editing === "new" ? null : editing} provider={provider} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function TemplateEditor({ value, provider, onClose, onSaved }: { value: Template | null; provider: "meta" | "twilio"; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [code, setCode] = useState(value?.code ?? "");
  const [name, setName] = useState(value?.name ?? "");
  const [module_, setModule] = useState(value?.module ?? NOTIFICATION_RULE_EVENTS[0].module);
  const [event, setEvent] = useState(value?.event ?? NOTIFICATION_RULE_EVENTS[0].key);
  const [category, setCategory] = useState(value?.category ?? "Utility");
  const [language, setLanguage] = useState(value?.language ?? "en");
  const [metaTemplateName, setMetaTemplateName] = useState(value?.metaTemplateName ?? "");
  const [languageCode, setLanguageCode] = useState(value?.languageCode ?? "en_US");
  const [headerText, setHeaderText] = useState(value?.headerText ?? "");
  const [bodyText, setBodyText] = useState(value?.bodyText ?? "");
  const [footerText, setFooterText] = useState(value?.footerText ?? "");
  const [variables, setVariables] = useState<Variable[]>(value?.variablesJson ?? []);
  const [providerTemplateId, setProviderTemplateId] = useState(value?.providerTemplateId ?? "");
  const [approvalStatus, setApprovalStatus] = useState(value?.approvalStatus ?? "Draft");
  const [rejectionReason, setRejectionReason] = useState(value?.rejectionReason ?? "");
  const [saving, setSaving] = useState(false);
  const [sample, setSample] = useState<Record<string, string>>({});

  const preview = bodyText.replace(/\{\{(\d+)\}\}/g, (_m, idx) => {
    const v = variables.find((x) => x.index === Number(idx));
    if (!v) return `{{${idx}}}`;
    return sample[v.sourceField] || `[${v.label}]`;
  });

  function addVariable() { setVariables((vs) => [...vs, { index: (vs.at(-1)?.index ?? 0) + 1, label: "", sourceField: "" }]); }
  function updVariable(i: number, patch: Partial<Variable>) { setVariables((vs) => vs.map((v, idx) => (idx === i ? { ...v, ...patch } : v))); }
  function removeVariable(i: number) { setVariables((vs) => vs.filter((_, idx) => idx !== i)); }

  async function save() {
    if (!name.trim() || !bodyText.trim() || (!value && !code.trim())) { toast.error("Name, code and message body are required."); return; }
    if (provider === "meta" && metaTemplateName && !/^[a-z0-9_]+$/.test(metaTemplateName)) { toast.error("Meta Template Name may only contain lowercase letters, numbers and underscores."); return; }
    setSaving(true);
    try {
      const payload = { code: code.trim(), name: name.trim(), module: module_, event, category, language, metaTemplateName: metaTemplateName.trim() || undefined, languageCode, headerText: headerText || undefined, bodyText, footerText: footerText || undefined, variablesJson: variables, providerTemplateId: providerTemplateId || undefined, approvalStatus, rejectionReason: rejectionReason || undefined };
      const res = value
        ? await fetch(`/api/settings/notification-templates/${value.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
        : await fetch("/api/settings/notification-templates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const j = await res.json().catch(() => ({}));
      if (res.ok && j.ok) { toast.success(j.message || "Saved."); onSaved(); } else toast.error(j.message || "Could not save.");
    } finally { setSaving(false); }
  }

  return (
    <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-2xl border border-border bg-card shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-border bg-surface-2 px-5 py-3.5">
          <h2 className="text-sm font-bold text-foreground">{value ? `Edit Template — ${value.name}` : "New Template"}</h2>
          <button onClick={onClose} className="grid h-8 w-8 place-items-center rounded-md text-muted hover:bg-surface hover:text-foreground"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-4 p-5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Fld label="Name *"><input className={inp} value={name} onChange={(e) => setName(e.target.value)} /></Fld>
            <Fld label="Code *"><input className={cn(inp, !!value && "bg-surface-2 opacity-70")} value={code} onChange={(e) => setCode(e.target.value)} disabled={!!value} placeholder="unique_code" /></Fld>
            <Fld label="Language"><input className={inp} value={language} onChange={(e) => setLanguage(e.target.value)} placeholder="en" /></Fld>
            <Fld label="Module">
              <select className={inp} value={module_} onChange={(e) => { setModule(e.target.value); const first = NOTIFICATION_RULE_EVENTS.find((x) => x.module === e.target.value); if (first) setEvent(first.key); }}>
                {Array.from(new Set(NOTIFICATION_RULE_EVENTS.map((x) => x.module))).map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </Fld>
            <Fld label="Event">
              <select className={inp} value={event} onChange={(e) => setEvent(e.target.value)}>
                {NOTIFICATION_RULE_EVENTS.filter((x) => x.module === module_).map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
              </select>
            </Fld>
            <Fld label="Category"><select className={inp} value={category} onChange={(e) => setCategory(e.target.value)}><option>Utility</option><option>Marketing</option><option>Authentication</option></select></Fld>
            {provider === "meta" ? (
              <>
                <Fld label="Meta Template Name"><input className={cn(inp, "font-mono")} value={metaTemplateName} onChange={(e) => setMetaTemplateName(e.target.value.toLowerCase())} placeholder="sales_invoice_posted" /></Fld>
                <Fld label="Language Code (Meta locale)"><input className={inp} value={languageCode} onChange={(e) => setLanguageCode(e.target.value)} placeholder="en_US" /></Fld>
              </>
            ) : (
              <>
                <Fld label="Twilio Content SID"><input className={cn(inp, "font-mono")} value={providerTemplateId} onChange={(e) => setProviderTemplateId(e.target.value)} placeholder="HXxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" /></Fld>
                <Fld label="Language Code"><input className={inp} value={languageCode} onChange={(e) => setLanguageCode(e.target.value)} placeholder="en" /></Fld>
              </>
            )}
          </div>
          {provider === "meta" ? (
            <p className="text-2xs text-subtle">Meta Template Name must be lowercase letters, numbers and underscores only — this is the exact name Meta will show in its own template library once submitted.</p>
          ) : (
            <p className="text-2xs text-subtle">Create the Content Template in the Twilio Console's Content Template Builder, get it approved for WhatsApp there, then paste its Content SID above — Twilio template submission isn't automated from this screen yet.</p>
          )}

          <Fld label="Header (optional)"><input className={inp} value={headerText} onChange={(e) => setHeaderText(e.target.value)} /></Fld>
          <Fld label="Message Body *"><textarea className={cn(inp, "h-32 py-2")} value={bodyText} onChange={(e) => setBodyText(e.target.value)} placeholder={"Hello {{1}},\n\nYour invoice {{2}}…"} /></Fld>
          <Fld label="Footer (optional)"><input className={inp} value={footerText} onChange={(e) => setFooterText(e.target.value)} /></Fld>

          <div>
            <div className="mb-1.5 flex items-center justify-between"><label className="text-2xs font-semibold text-muted">Variables</label><Button size="sm" variant="outline" onClick={addVariable}><Plus className="h-3.5 w-3.5" /> Add Variable</Button></div>
            <div className="space-y-2">
              {variables.map((v, i) => (
                <div key={i} className="grid grid-cols-[50px_1fr_1fr_auto] items-center gap-2">
                  <span className="text-center text-xs font-mono text-subtle">{"{{"}{v.index}{"}}"}</span>
                  <input className={inp} value={v.label} onChange={(e) => updVariable(i, { label: e.target.value })} placeholder="Label (e.g. Buyer Name)" />
                  <input className={inp} value={v.sourceField} onChange={(e) => updVariable(i, { sourceField: e.target.value })} placeholder="ERP field (e.g. customerName)" />
                  <button onClick={() => removeVariable(i)} className="text-subtle hover:text-danger"><X className="h-4 w-4" /></button>
                </div>
              ))}
              {!variables.length && <p className="text-2xs text-subtle">No variables yet — add one for each {"{{n}}"} placeholder used above.</p>}
            </div>
          </div>

          <div className="rounded-lg border border-border bg-surface-2 p-3">
            <p className="mb-2 flex items-center gap-1.5 text-2xs font-semibold text-muted"><Eye className="h-3.5 w-3.5" /> Sample Preview</p>
            <div className="mb-2 grid gap-1.5 sm:grid-cols-2">
              {variables.map((v) => (
                <input key={v.index} className={cn(inp, "h-8 text-xs")} value={sample[v.sourceField] ?? ""} onChange={(e) => setSample((s) => ({ ...s, [v.sourceField]: e.target.value }))} placeholder={`Sample ${v.label || v.sourceField}`} />
              ))}
            </div>
            <pre className="whitespace-pre-wrap rounded-md bg-card p-3 text-xs text-foreground">{preview || "(message body is empty)"}</pre>
          </div>

          <div className={cn("grid gap-3 rounded-lg border border-border p-3", provider === "meta" ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
            {provider === "meta" && <Fld label="Meta Template ID"><input className={cn(inp, "bg-surface-2")} value={providerTemplateId} disabled placeholder="Filled in automatically by Submit" /></Fld>}
            <Fld label="Approval Status"><select className={inp} value={approvalStatus} onChange={(e) => setApprovalStatus(e.target.value)}><option>Draft</option><option>Pending</option><option>Approved</option><option>Rejected</option><option>Paused</option><option>Disabled</option></select></Fld>
            <Fld label="Rejection Reason"><input className={inp} value={rejectionReason} onChange={(e) => setRejectionReason(e.target.value)} disabled={approvalStatus !== "Rejected"} /></Fld>
          </div>
          {provider === "meta" ? (
            <p className="text-2xs text-subtle">Save this template first, then use the Submit/Sync buttons on the list to send it to Meta for approval and pull back its live status — both are real Graph API calls, not simulated. You can still override the Approval Status/Rejection Reason here directly, e.g. to record something you confirmed manually in the Meta dashboard.</p>
          ) : (
            <p className="text-2xs text-subtle">Set Approval Status to "Approved" yourself once the Content Template above is approved in the Twilio Console — there's no automated sync for Twilio yet.</p>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-2 px-5 py-3.5">
          <Button variant="ghost" size="md" onClick={onClose}>Cancel</Button>
          <Button size="md" onClick={save} disabled={saving}>{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save Template</Button>
        </div>
      </div>
    </div>
  );
}

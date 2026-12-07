"use client";

import { useEffect, useMemo, useState } from "react";
import { MessageSquare, Plus, Search, Pencil, X, Save, Loader2, Eye } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { AppLoader } from "@/components/ui/AppLoader";
import { useToast } from "@/components/ui/Toast";
import { cn } from "@/lib/cn";
import { NOTIFICATION_RULE_EVENTS } from "@/lib/whatsapp/eventCatalogue";

interface Variable { index: number; label: string; sourceField: string }
interface Template {
  id: number; code: string; name: string; module: string; event: string; language: string;
  bodyText: string; variablesJson: Variable[] | null;
  dltTemplateId: string | null; senderId: string | null; approvalStatus: string; rejectionReason: string | null; version: number; active: boolean;
}
const APPROVAL_TONE: Record<string, "neutral" | "warning" | "success" | "danger"> = { Draft: "neutral", Pending: "warning", Approved: "success", Rejected: "danger", Paused: "warning", Disabled: "danger" };
const inp = "h-9 w-full rounded-md border border-border-strong bg-surface px-2.5 text-sm text-foreground placeholder:text-subtle focus:border-primary focus:outline-none";
const Fld = ({ label, children }: { label: string; children: React.ReactNode }) => <div><label className="mb-1 block text-2xs font-semibold text-muted">{label}</label>{children}</div>;

// Twilio auto-splits a message into multiple billed segments past this
// length — informational only (not enforced), so an admin can see the cost
// impact of a long template before saving it.
function segmentCount(text: string): number {
  const isUnicode = /[^\x00-\x7F]/.test(text);
  const limit = isUnicode ? 70 : 160;
  return Math.max(1, Math.ceil(text.length / limit));
}

export function SmsTemplatesScreen() {
  const toast = useToast();
  const [rows, setRows] = useState<Template[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [moduleFilter, setModuleFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [editing, setEditing] = useState<Template | "new" | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set("q", q.trim());
      if (moduleFilter) params.set("module", moduleFilter);
      if (statusFilter) params.set("status", statusFilter);
      const j = await fetch(`/api/settings/sms-templates?${params}`, { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
      if (j.ok) setRows(j.rows);
    } finally { setLoading(false); }
  };
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [q, moduleFilter, statusFilter]);

  const modules = useMemo(() => Array.from(new Set(NOTIFICATION_RULE_EVENTS.map((e) => e.module))), []);

  async function toggleActive(t: Template) {
    const j = await fetch(`/api/settings/sms-templates/${t.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ active: !t.active }) }).then((r) => r.json()).catch(() => ({}));
    if (j.ok) { toast.success(t.active ? "Deactivated." : "Activated."); load(); } else toast.error(j.message || "Could not update.");
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="mb-1 flex items-center gap-2 text-xs text-muted"><span>Settings</span><span className="text-subtle">/</span><span className="font-medium text-foreground">SMS Templates</span></div>
          <h1 className="flex items-center gap-2 text-xl font-bold tracking-tight text-foreground"><MessageSquare className="h-5 w-5 text-primary" /> SMS Templates</h1>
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
            <th className="px-4 py-3">Name</th><th className="px-4 py-3">Event</th><th className="px-4 py-3">DLT Template ID / Sender ID</th>
            <th className="px-4 py-3 text-center">Approval</th><th className="px-4 py-3 text-center">Version</th><th className="px-4 py-3 text-center">Active</th><th className="px-4 py-3 text-right">Actions</th>
          </tr></thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.id} className="border-b border-border last:border-0 hover:bg-primary-subtle/20">
                <td className="px-4 py-3"><p className="font-semibold text-foreground">{t.name}</p><p className="font-mono text-2xs text-subtle">{t.code}</p></td>
                <td className="px-4 py-3 text-2xs text-muted">{NOTIFICATION_RULE_EVENTS.find((e) => e.key === t.event)?.label ?? t.event}</td>
                <td className="px-4 py-3 text-2xs text-muted">{t.dltTemplateId ? <span className="font-mono">{t.dltTemplateId}</span> : <span className="text-subtle">— not set —</span>}{t.senderId ? ` / ${t.senderId}` : ""}</td>
                <td className="px-4 py-3 text-center"><Badge tone={APPROVAL_TONE[t.approvalStatus] ?? "neutral"}>{t.approvalStatus}</Badge>{t.approvalStatus === "Rejected" && t.rejectionReason && <p className="mt-1 text-2xs text-danger">{t.rejectionReason}</p>}</td>
                <td className="px-4 py-3 text-center text-2xs text-muted">v{t.version}</td>
                <td className="px-4 py-3 text-center">{t.active ? <Badge tone="success">Active</Badge> : <Badge tone="neutral">Inactive</Badge>}</td>
                <td className="px-4 py-3"><div className="flex flex-wrap items-center justify-end gap-1.5">
                  <Button size="sm" variant="secondary" onClick={() => setEditing(t)}><Pencil className="h-3.5 w-3.5" /> Edit</Button>
                  <Button size="sm" variant={t.active ? "danger" : "primary"} onClick={() => toggleActive(t)}>{t.active ? "Deactivate" : "Activate"}</Button>
                </div></td>
              </tr>
            ))}
            {loading && <tr><td colSpan={7} className="px-4 py-8"><AppLoader label="Loading templates…" size="sm" /></td></tr>}
            {!loading && rows.length === 0 && <tr><td colSpan={7} className="px-4 py-10 text-center text-sm text-muted">No templates yet.</td></tr>}
          </tbody>
        </table>
      </div>

      {editing && <TemplateEditor value={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function TemplateEditor({ value, onClose, onSaved }: { value: Template | null; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [code, setCode] = useState(value?.code ?? "");
  const [name, setName] = useState(value?.name ?? "");
  const [module_, setModule] = useState(value?.module ?? NOTIFICATION_RULE_EVENTS[0].module);
  const [event, setEvent] = useState(value?.event ?? NOTIFICATION_RULE_EVENTS[0].key);
  const [language, setLanguage] = useState(value?.language ?? "en");
  const [bodyText, setBodyText] = useState(value?.bodyText ?? "");
  const [variables, setVariables] = useState<Variable[]>(value?.variablesJson ?? []);
  const [dltTemplateId, setDltTemplateId] = useState(value?.dltTemplateId ?? "");
  const [senderId, setSenderId] = useState(value?.senderId ?? "");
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
    setSaving(true);
    try {
      const payload = { code: code.trim(), name: name.trim(), module: module_, event, language, bodyText, variablesJson: variables, dltTemplateId: dltTemplateId || undefined, senderId: senderId || undefined, approvalStatus, rejectionReason: rejectionReason || undefined };
      const res = value
        ? await fetch(`/api/settings/sms-templates/${value.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
        : await fetch("/api/settings/sms-templates", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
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
            <Fld label="DLT Sender ID"><input className={cn(inp, "font-mono")} value={senderId} onChange={(e) => setSenderId(e.target.value.toUpperCase())} placeholder="ONEPOS" /></Fld>
          </div>
          <Fld label="DLT Template ID"><input className={cn(inp, "font-mono")} value={dltTemplateId} onChange={(e) => setDltTemplateId(e.target.value)} placeholder="Template ID issued by your DLT platform" /></Fld>
          <p className="text-2xs text-subtle">Register this exact wording as a Content Template with your DLT platform (via your telecom operator), get its Template ID, then paste it above — this app cannot register or verify DLT compliance itself.</p>

          <Fld label="Message Body *">
            <textarea className={cn(inp, "h-28 py-2")} value={bodyText} onChange={(e) => setBodyText(e.target.value)} placeholder={"Hi {{1}}, your invoice {{2}}…"} />
          </Fld>
          <p className="text-2xs text-subtle">{bodyText.length} characters — ~{segmentCount(bodyText)} SMS segment{segmentCount(bodyText) > 1 ? "s" : ""} (informational — Twilio auto-splits longer messages; not a hard limit).</p>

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

          <div className="grid gap-3 rounded-lg border border-border p-3 sm:grid-cols-2">
            <Fld label="Approval Status"><select className={inp} value={approvalStatus} onChange={(e) => setApprovalStatus(e.target.value)}><option>Draft</option><option>Pending</option><option>Approved</option><option>Rejected</option><option>Paused</option><option>Disabled</option></select></Fld>
            <Fld label="Rejection Reason"><input className={inp} value={rejectionReason} onChange={(e) => setRejectionReason(e.target.value)} disabled={approvalStatus !== "Rejected"} /></Fld>
          </div>
          <p className="text-2xs text-subtle">Set Approval Status to "Approved" yourself once this wording is registered and approved on your DLT platform — there's no automated sync here.</p>
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-border bg-surface-2 px-5 py-3.5">
          <Button variant="ghost" size="md" onClick={onClose}>Cancel</Button>
          <Button size="md" onClick={save} disabled={saving}>{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />} Save Template</Button>
        </div>
      </div>
    </div>
  );
}

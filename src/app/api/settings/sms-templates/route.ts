import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";

const PERM = "settings.notification-templates";

// Seeded as Draft (not Approved — an unapproved SMS template never fires,
// see src/lib/whatsapp/events.ts's doc comment) so this page is never empty
// on first visit. Same sourceField names as the WhatsApp defaults — both
// read from the exact same `fields` map the posting call-sites already pass.
const DEFAULT_TEMPLATES = [
  {
    code: "sales_invoice_posted_sms_en", name: "Sales Invoice Posted", module: "Sales", event: "sales_invoice_posted", language: "en",
    bodyText: "Hi {{1}}, your invoice {{2}} dated {{3}} for {{4}} has been generated. Outstanding: {{5}}, due {{6}}. - {{7}}",
    variablesJson: [
      { index: 1, label: "Buyer Name", sourceField: "customerName" },
      { index: 2, label: "Invoice Number", sourceField: "invoiceNo" },
      { index: 3, label: "Document Date", sourceField: "documentDate" },
      { index: 4, label: "Total Amount", sourceField: "total" },
      { index: 5, label: "Outstanding Amount", sourceField: "outstanding" },
      { index: 6, label: "Due Date", sourceField: "dueDate" },
    ],
  },
  {
    code: "purchase_bill_posted_sms_en", name: "Purchase Bill Posted", module: "Purchase", event: "purchase_bill_posted", language: "en",
    bodyText: "Hi {{1}}, bill {{2}} dated {{3}} for {{4}} has been recorded. Outstanding: {{5}}, expected payment {{6}}.",
    variablesJson: [
      { index: 1, label: "Supplier Name", sourceField: "supplierName" },
      { index: 2, label: "Bill Number", sourceField: "invoiceNo" },
      { index: 3, label: "Document Date", sourceField: "documentDate" },
      { index: 4, label: "Bill Amount", sourceField: "total" },
      { index: 5, label: "Outstanding Amount", sourceField: "outstanding" },
      { index: 6, label: "Expected Payment Date", sourceField: "dueDate" },
    ],
  },
  // Connectivity-test only — NOT real business content, so (unlike the two
  // above) this one is seeded already Approved: its body is one of Twilio's
  // own fixed predefined strings (required on a Trial account — see
  // https://www.twilio.com/docs/api/errors/572006 — Twilio substitutes its
  // own canned demo message for it; the actual delivered text can't be
  // customized while on Trial). No variables, no DLT content, no invoice
  // selection needed — just proves the Send Test SMS → real API pipeline
  // works before any real template is approved.
  {
    code: "connectivity_test_en", name: "Test Message", module: "Sales", event: "sales_invoice_posted", language: "en",
    bodyText: "sms_order_confirmation", variablesJson: [], approvalStatus: "Approved",
  },
];

// Backfills any MISSING default by code (not an all-or-nothing count check) —
// so adding a new default later (like "Test Message" above) reaches tenants
// who already provisioned the earlier defaults, not just brand-new ones.
async function ensureDefaults(tenantId: number, createdBy: number) {
  const existingCodes = new Set((await prisma.smsTemplate.findMany({ where: { tenantId, code: { in: DEFAULT_TEMPLATES.map((t) => t.code) } }, select: { code: true } })).map((r) => r.code));
  for (const t of DEFAULT_TEMPLATES) {
    if (existingCodes.has(t.code)) continue;
    await prisma.smsTemplate.create({ data: { tenantId, createdBy, ...t } }).catch(() => {}); // idempotent if two requests race
  }
}

// GET /api/settings/sms-templates?module=&event=&status=&q= — list.
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  await ensureDefaults(user.tenantId, user.id);

  const url = new URL(req.url);
  const module_ = url.searchParams.get("module");
  const event = url.searchParams.get("event");
  const status = url.searchParams.get("status");
  const q = (url.searchParams.get("q") ?? "").trim();

  const rows = await prisma.smsTemplate.findMany({
    where: {
      tenantId: user.tenantId,
      ...(module_ ? { module: module_ } : {}),
      ...(event ? { event } : {}),
      ...(status ? { approvalStatus: status } : {}),
      ...(q ? { OR: [{ name: { contains: q } }, { code: { contains: q } }] } : {}),
    },
    orderBy: [{ module: "asc" }, { event: "asc" }, { language: "asc" }],
  });
  return NextResponse.json({ ok: true, rows });
}

// POST /api/settings/sms-templates — create a Draft template.
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "SmsTemplate" });
  if (denied) return denied;

  let body: {
    code?: string; name?: string; module?: string; event?: string; language?: string;
    bodyText?: string; variablesJson?: unknown; dltTemplateId?: string; senderId?: string;
  };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  if (!body.code?.trim() || !body.name?.trim() || !body.module || !body.event || !body.bodyText?.trim()) {
    return NextResponse.json({ ok: false, message: "Code, name, module, event and message body are required." }, { status: 422 });
  }
  const dup = await prisma.smsTemplate.findFirst({ where: { tenantId: user.tenantId, code: body.code.trim() }, select: { id: true } });
  if (dup) return NextResponse.json({ ok: false, message: `Template code "${body.code}" already exists.` }, { status: 422 });

  const sc = await settingScope(user);
  const row = await prisma.smsTemplate.create({
    data: {
      tenantId: user.tenantId, businessId: sc.businessId ?? undefined,
      code: body.code.trim(), name: body.name.trim(), module: body.module, event: body.event, language: body.language || "en",
      bodyText: body.bodyText, variablesJson: (body.variablesJson as object | undefined) ?? [],
      dltTemplateId: body.dltTemplateId?.trim() || undefined, senderId: body.senderId?.trim() || undefined,
      createdBy: user.id,
    },
  });
  await writeAudit(prisma, user, { action: "sms_template.create", entity: "SmsTemplate", entityId: row.id, summary: `Created SMS template "${row.name}" (${row.code})`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Template created.", id: row.id }, { status: 201 });
}

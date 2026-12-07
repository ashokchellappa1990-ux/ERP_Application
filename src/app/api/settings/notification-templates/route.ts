import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";

const PERM = "settings.notification-templates";

// The two acceptance-critical default templates (spec §6A/§6B), seeded as
// Draft (not Approved — see src/lib/whatsapp/events.ts's doc comment on why
// an unapproved template never fires) the first time a tenant opens this
// page, so it's never empty/confusing on first visit.
const DEFAULT_TEMPLATES = [
  {
    code: "sales_invoice_posted_en", name: "Sales Invoice Posted", module: "Sales", event: "sales_invoice_posted", category: "Utility", language: "en",
    metaTemplateName: "sales_invoice_posted", languageCode: "en_US",
    bodyText: "Hello {{1}},\n\nYour sales invoice {{2}} dated {{3}} has been generated successfully.\n\nInvoice Amount: {{4}}\nOutstanding Amount: {{5}}\nDue Date: {{6}}\n\nThank you for your business.",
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
    code: "purchase_bill_posted_en", name: "Purchase Bill Posted", module: "Purchase", event: "purchase_bill_posted", category: "Utility", language: "en",
    metaTemplateName: "purchase_bill_posted", languageCode: "en_US",
    bodyText: "Hello {{1}},\n\nPurchase bill {{2}} dated {{3}} has been recorded in our system.\n\nBill Amount: {{4}}\nOutstanding Amount: {{5}}\nExpected Payment Date: {{6}}\n\nThank you.",
    variablesJson: [
      { index: 1, label: "Supplier Name", sourceField: "supplierName" },
      { index: 2, label: "Bill Number", sourceField: "invoiceNo" },
      { index: 3, label: "Document Date", sourceField: "documentDate" },
      { index: 4, label: "Bill Amount", sourceField: "total" },
      { index: 5, label: "Outstanding Amount", sourceField: "outstanding" },
      { index: 6, label: "Expected Payment Date", sourceField: "dueDate" },
    ],
  },
];

async function ensureDefaults(tenantId: number, createdBy: number) {
  const existing = await prisma.whatsAppTemplate.count({ where: { tenantId } });
  if (existing > 0) return;
  for (const t of DEFAULT_TEMPLATES) {
    await prisma.whatsAppTemplate.create({ data: { tenantId, createdBy, ...t } }).catch(() => {}); // idempotent if two requests race
  }
}

// GET /api/settings/notification-templates?module=&event=&status=&q= — list.
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  await ensureDefaults(user.tenantId, user.id);

  const url = new URL(req.url);
  const module_ = url.searchParams.get("module");
  const event = url.searchParams.get("event");
  const status = url.searchParams.get("status"); // Draft | Pending | Approved | Rejected
  const q = (url.searchParams.get("q") ?? "").trim();

  const rows = await prisma.whatsAppTemplate.findMany({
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

// POST /api/settings/notification-templates — create a Draft template.
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "WhatsAppTemplate" });
  if (denied) return denied;

  let body: {
    code?: string; name?: string; module?: string; event?: string; category?: string; language?: string;
    metaTemplateName?: string; languageCode?: string;
    headerText?: string; bodyText?: string; footerText?: string; buttonsJson?: unknown; variablesJson?: unknown;
  };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  if (!body.code?.trim() || !body.name?.trim() || !body.module || !body.event || !body.bodyText?.trim()) {
    return NextResponse.json({ ok: false, message: "Code, name, module, event and message body are required." }, { status: 422 });
  }
  if (body.metaTemplateName && !/^[a-z0-9_]+$/.test(body.metaTemplateName)) {
    return NextResponse.json({ ok: false, message: "Meta Template Name may only contain lowercase letters, numbers and underscores." }, { status: 422 });
  }
  const dup = await prisma.whatsAppTemplate.findFirst({ where: { tenantId: user.tenantId, code: body.code.trim() }, select: { id: true } });
  if (dup) return NextResponse.json({ ok: false, message: `Template code "${body.code}" already exists.` }, { status: 422 });

  const sc = await settingScope(user);
  const row = await prisma.whatsAppTemplate.create({
    data: {
      tenantId: user.tenantId, businessId: sc.businessId ?? undefined,
      code: body.code.trim(), name: body.name.trim(), module: body.module, event: body.event,
      category: body.category || "Utility", language: body.language || "en",
      metaTemplateName: body.metaTemplateName?.trim() || undefined, languageCode: body.languageCode || "en_US",
      headerText: body.headerText || undefined, bodyText: body.bodyText, footerText: body.footerText || undefined,
      buttonsJson: body.buttonsJson as object | undefined, variablesJson: (body.variablesJson as object | undefined) ?? [],
      createdBy: user.id,
    },
  });
  await writeAudit(prisma, user, { action: "whatsapp_template.create", entity: "WhatsAppTemplate", entityId: row.id, summary: `Created WhatsApp template "${row.name}" (${row.code})`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Template created.", id: row.id }, { status: 201 });
}

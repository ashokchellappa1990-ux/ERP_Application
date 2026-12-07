import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";

const PERM = "settings.push-templates";

// Seeded as Draft (not Approved — an unapproved push template never fires,
// see src/lib/whatsapp/events.ts's doc comment) so this page is never empty
// on first visit. Fields match what's actually available on a LoadDispatch
// row at the moment it's completed (src/lib/transport/loadDispatch.ts) —
// there's no invoice-style total/outstanding/due-date at that point, unlike
// the Sales/Purchase defaults.
const DEFAULT_TEMPLATES = [
  {
    code: "dispatch_confirmed_push_en", name: "Dispatch Confirmed", module: "Dispatch", event: "dispatch_confirmed", language: "en",
    title: "Dispatch Confirmed", bodyText: "{{1}} dispatched for {{2}} — driver {{3}}, vehicle {{4}}.",
    variablesJson: [
      { index: 1, label: "Dispatch Number", sourceField: "dispatchNo" },
      { index: 2, label: "Party Name", sourceField: "partyName" },
      { index: 3, label: "Driver Name", sourceField: "driverName" },
      { index: 4, label: "Vehicle Type", sourceField: "vehicleType" },
    ],
  },
  // Same sourceField names as the SMS/WhatsApp "Sales Invoice Posted"
  // defaults — fires from the same sales_invoice_posted event, whether the
  // sale came from a direct POS sale or a Delivery Challan → Post Invoice
  // (src/lib/transport/loadDispatch.ts's generateDeliveryChallan /
  // postSalesInvoiceForLoadDispatch) or /api/sales.
  {
    code: "sales_invoice_posted_push_en", name: "Sales Invoice Posted", module: "Sales", event: "sales_invoice_posted", language: "en",
    title: "Sales Invoice Posted", bodyText: "Invoice {{2}} for {{1}} — {{4}}, outstanding {{5}}.",
    variablesJson: [
      { index: 1, label: "Buyer Name", sourceField: "customerName" },
      { index: 2, label: "Invoice Number", sourceField: "invoiceNo" },
      { index: 3, label: "Document Date", sourceField: "documentDate" },
      { index: 4, label: "Total Amount", sourceField: "total" },
      { index: 5, label: "Outstanding Amount", sourceField: "outstanding" },
      { index: 6, label: "Due Date", sourceField: "dueDate" },
    ],
  },
];

// Backfills any MISSING default by code (not an all-or-nothing count check) —
// so adding a new default later reaches tenants who already provisioned
// earlier defaults, not just brand-new ones.
async function ensureDefaults(tenantId: number, createdBy: number) {
  const existingCodes = new Set((await prisma.pushTemplate.findMany({ where: { tenantId, code: { in: DEFAULT_TEMPLATES.map((t) => t.code) } }, select: { code: true } })).map((r) => r.code));
  for (const t of DEFAULT_TEMPLATES) {
    if (existingCodes.has(t.code)) continue;
    await prisma.pushTemplate.create({ data: { tenantId, createdBy, ...t } }).catch(() => {}); // idempotent if two requests race
  }
}

// GET /api/settings/push-templates?module=&event=&status=&q= — list.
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

  const rows = await prisma.pushTemplate.findMany({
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

// POST /api/settings/push-templates — create a Draft template.
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "PushTemplate" });
  if (denied) return denied;

  let body: {
    code?: string; name?: string; module?: string; event?: string; language?: string;
    title?: string; bodyText?: string; variablesJson?: unknown;
  };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  if (!body.code?.trim() || !body.name?.trim() || !body.module || !body.event || !body.title?.trim() || !body.bodyText?.trim()) {
    return NextResponse.json({ ok: false, message: "Code, name, module, event, title and message body are required." }, { status: 422 });
  }
  const dup = await prisma.pushTemplate.findFirst({ where: { tenantId: user.tenantId, code: body.code.trim() }, select: { id: true } });
  if (dup) return NextResponse.json({ ok: false, message: `Template code "${body.code}" already exists.` }, { status: 422 });

  const sc = await settingScope(user);
  const row = await prisma.pushTemplate.create({
    data: {
      tenantId: user.tenantId, businessId: sc.businessId ?? undefined,
      code: body.code.trim(), name: body.name.trim(), module: body.module, event: body.event, language: body.language || "en",
      title: body.title.trim(), bodyText: body.bodyText, variablesJson: (body.variablesJson as object | undefined) ?? [],
      createdBy: user.id,
    },
  });
  await writeAudit(prisma, user, { action: "push_template.create", entity: "PushTemplate", entityId: row.id, summary: `Created Push template "${row.name}" (${row.code})`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Template created.", id: row.id }, { status: 201 });
}

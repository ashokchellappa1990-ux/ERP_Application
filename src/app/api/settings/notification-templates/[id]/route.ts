import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";

const PERM = "settings.notification-templates";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;
  const row = await prisma.whatsAppTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!row) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });
  return NextResponse.json({ ok: true, row });
}

// PUT /api/settings/notification-templates/[id] — edit content/metadata, or
// manually record/override provider approval (providerTemplateId/
// approvalStatus/rejectionReason — normally set via the Submit/Sync Meta
// actions, but an admin can still override directly, e.g. recording an
// approval they confirmed in the Meta dashboard). Editing `bodyText`/
// `variablesJson` bumps `version` and resets approvalStatus to "Draft" —
// WhatsApp content changes always need re-approval, so a stale "Approved"
// status is never silently kept.
export async function PUT(req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "WhatsAppTemplate", entityId: Number(params.id) });
  if (denied) return denied;

  const cur = await prisma.whatsAppTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!cur) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }

  if (typeof body.metaTemplateName === "string" && body.metaTemplateName && !/^[a-z0-9_]+$/.test(body.metaTemplateName)) {
    return NextResponse.json({ ok: false, message: "Meta Template Name may only contain lowercase letters, numbers and underscores." }, { status: 422 });
  }

  const contentChanged = (typeof body.bodyText === "string" && body.bodyText !== cur.bodyText) || (body.variablesJson !== undefined && JSON.stringify(body.variablesJson) !== JSON.stringify(cur.variablesJson));

  const row = await prisma.whatsAppTemplate.update({
    where: { id: cur.id },
    data: {
      name: typeof body.name === "string" ? body.name : undefined,
      category: typeof body.category === "string" ? body.category : undefined,
      language: typeof body.language === "string" ? body.language : undefined,
      metaTemplateName: typeof body.metaTemplateName === "string" ? body.metaTemplateName.trim() : undefined,
      languageCode: typeof body.languageCode === "string" ? body.languageCode : undefined,
      headerText: typeof body.headerText === "string" ? body.headerText : undefined,
      bodyText: typeof body.bodyText === "string" ? body.bodyText : undefined,
      footerText: typeof body.footerText === "string" ? body.footerText : undefined,
      buttonsJson: body.buttonsJson !== undefined ? (body.buttonsJson as object) : undefined,
      variablesJson: body.variablesJson !== undefined ? (body.variablesJson as object) : undefined,
      active: typeof body.active === "boolean" ? body.active : undefined,
      providerTemplateId: typeof body.providerTemplateId === "string" ? body.providerTemplateId : undefined,
      approvalStatus: typeof body.approvalStatus === "string" ? body.approvalStatus : (contentChanged ? "Draft" : undefined),
      rejectionReason: typeof body.rejectionReason === "string" ? body.rejectionReason : undefined,
      version: contentChanged ? { increment: 1 } : undefined,
      updatedBy: user.id,
    },
  });
  const sc = await settingScope(user);
  await writeAudit(prisma, user, { action: "whatsapp_template.update", entity: "WhatsAppTemplate", entityId: row.id, summary: `Updated WhatsApp template "${row.name}"${contentChanged ? ` — version ${row.version}` : ""}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Template saved.", row });
}

import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";

// POST /api/settings/notification-templates/[id]/duplicate — a fresh Draft
// copy (new code, version 1, unapproved) so editing it never risks the
// original's already-approved content. Deliberately does NOT copy
// metaTemplateName/providerTemplateId — Meta template names must be unique
// per WABA+language, so the copy needs its own name before it can be
// submitted.
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, "settings.notification-templates", { req, entity: "WhatsAppTemplate", entityId: Number(params.id) });
  if (denied) return denied;

  const src = await prisma.whatsAppTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!src) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });

  let code = `${src.code}_copy`;
  let n = 1;
  while (await prisma.whatsAppTemplate.findFirst({ where: { tenantId: user.tenantId, code }, select: { id: true } })) { n += 1; code = `${src.code}_copy${n}`; }

  const row = await prisma.whatsAppTemplate.create({
    data: {
      tenantId: user.tenantId, businessId: src.businessId ?? undefined,
      code, name: `${src.name} (Copy)`, module: src.module, event: src.event, category: src.category, language: src.language, languageCode: src.languageCode,
      headerText: src.headerText ?? undefined, bodyText: src.bodyText, footerText: src.footerText ?? undefined,
      buttonsJson: (src.buttonsJson as object | null) ?? undefined, variablesJson: src.variablesJson as object,
      approvalStatus: "Draft", createdBy: user.id,
    },
  });
  const sc = await settingScope(user);
  await writeAudit(prisma, user, { action: "whatsapp_template.duplicate", entity: "WhatsAppTemplate", entityId: row.id, summary: `Duplicated "${src.name}" as "${row.name}"`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Template duplicated.", id: row.id }, { status: 201 });
}

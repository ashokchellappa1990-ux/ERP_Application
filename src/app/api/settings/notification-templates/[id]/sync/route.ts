import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";
import { getWhatsAppConfig, resolveApiKey } from "@/lib/settings/whatsappConfig";
import { syncTemplateStatus } from "@/lib/whatsapp/metaGraphApi";

const PERM = "settings.notification-templates";

// POST /api/settings/notification-templates/[id]/sync — pulls this
// template's CURRENT status from Meta (GET /{WABA_ID}/message_templates?
// name=...) and updates approvalStatus/rejectionReason/providerTemplateId
// to match. Run this after submitting, or any time to check whether Meta
// has since approved/rejected/paused it.
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "WhatsAppTemplate", entityId: Number(params.id) });
  if (denied) return denied;

  const row = await prisma.whatsAppTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!row) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });
  if (!row.metaTemplateName) return NextResponse.json({ ok: false, message: "This template has no Meta Template Name — it was never submitted." }, { status: 422 });

  const cfg = await getWhatsAppConfig(user);
  if (cfg.provider !== "meta") return NextResponse.json({ ok: false, message: "Status sync is specific to Meta. Twilio Content Template status is checked in the Twilio Console." }, { status: 422 });
  const apiKey = resolveApiKey(cfg);
  if (!apiKey || !cfg.wabaId) return NextResponse.json({ ok: false, message: "Set the WABA ID and Access Token in WhatsApp Integration first." }, { status: 422 });

  const result = await syncTemplateStatus(cfg, apiKey, row.metaTemplateName);
  const sc = await settingScope(user);
  if (!result.ok) {
    return NextResponse.json({ ok: false, message: result.error.message, errorCode: result.error.code }, { status: 502 });
  }

  const updated = await prisma.whatsAppTemplate.update({
    where: { id: row.id },
    data: { approvalStatus: result.approvalStatus, rejectionReason: result.rejectionReason, providerTemplateId: result.metaTemplateId ?? row.providerTemplateId, updatedBy: user.id },
  });
  await writeAudit(prisma, user, { action: "whatsapp_template.sync", entity: "WhatsAppTemplate", entityId: row.id, summary: `Synced "${row.name}" from Meta — status: ${result.approvalStatus}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: `Status synced from Meta: ${result.approvalStatus}.`, row: updated });
}

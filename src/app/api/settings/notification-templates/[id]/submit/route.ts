import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";
import { getWhatsAppConfig, resolveApiKey } from "@/lib/settings/whatsappConfig";
import { submitTemplate, type TemplateComponent } from "@/lib/whatsapp/metaGraphApi";

const PERM = "settings.notification-templates";

// POST /api/settings/notification-templates/[id]/submit — submits this
// template's content to Meta as a new message template
// (POST /{WABA_ID}/message_templates) and stores the returned Meta template
// id, moving approvalStatus to Pending. Requires `metaTemplateName` to
// already be set — this is a real Graph API call, not a simulated one; it
// will fail with a clear, actionable error if the WABA/token in Settings
// aren't valid.
export async function POST(req: Request, { params }: { params: { id: string } }) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "WhatsAppTemplate", entityId: Number(params.id) });
  if (denied) return denied;

  const row = await prisma.whatsAppTemplate.findFirst({ where: { id: Number(params.id), tenantId: user.tenantId } });
  if (!row) return NextResponse.json({ ok: false, message: "Template not found." }, { status: 404 });
  if (!row.metaTemplateName) return NextResponse.json({ ok: false, message: "Set a Meta Template Name (lowercase letters, numbers, underscores) before submitting." }, { status: 422 });

  const cfg = await getWhatsAppConfig(user);
  // Submit/Sync are Graph-API-specific (Meta's own template review flow) —
  // Twilio's Content Templates are created/approved in the Twilio Console
  // and their Content SID pasted directly into Provider Template ID below.
  if (cfg.provider !== "meta") return NextResponse.json({ ok: false, message: "Template submission is specific to Meta. For Twilio, create the Content Template in the Twilio Console and paste its Content SID into Provider Template ID instead." }, { status: 422 });
  const apiKey = resolveApiKey(cfg);
  if (!apiKey || !cfg.wabaId) return NextResponse.json({ ok: false, message: "Set the WABA ID and Access Token in WhatsApp Integration first." }, { status: 422 });

  const variables = (row.variablesJson as { index: number; label: string; sourceField: string }[] | null) ?? [];
  const components: TemplateComponent[] = [];
  if (row.headerText) components.push({ type: "HEADER", format: "TEXT", text: row.headerText });
  components.push({
    type: "BODY", text: row.bodyText,
    ...(variables.length ? { example: { body_text: [variables.sort((a, b) => a.index - b.index).map((v) => v.label)] } } as unknown as Record<string, unknown> : {}),
  });
  if (row.footerText) components.push({ type: "FOOTER", text: row.footerText });

  const result = await submitTemplate(cfg, apiKey, { name: row.metaTemplateName, languageCode: row.languageCode, category: (row.category.toUpperCase() as "UTILITY" | "MARKETING" | "AUTHENTICATION"), components });
  const sc = await settingScope(user);
  if (!result.ok) {
    await writeAudit(prisma, user, { action: "whatsapp_template.submit", entity: "WhatsAppTemplate", entityId: row.id, summary: `Submitting "${row.name}" to Meta failed: ${result.error.message}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
    return NextResponse.json({ ok: false, message: result.error.message, errorCode: result.error.code }, { status: 502 });
  }

  const updated = await prisma.whatsAppTemplate.update({ where: { id: row.id }, data: { providerTemplateId: result.metaTemplateId, approvalStatus: "Pending", rejectionReason: null, updatedBy: user.id } });
  await writeAudit(prisma, user, { action: "whatsapp_template.submit", entity: "WhatsAppTemplate", entityId: row.id, summary: `Submitted "${row.name}" to Meta for approval (template id ${result.metaTemplateId})`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Submitted to Meta — approval is Meta's own review process and can take anywhere from minutes to a day.", row: updated });
}

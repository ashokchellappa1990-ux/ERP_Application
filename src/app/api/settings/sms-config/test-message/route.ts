import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";
import { getSmsConfig, resolveSmsApiKey } from "@/lib/settings/smsConfig";
import { sendSms } from "@/lib/notifications/sms/sms.service";
import { normalizePhone } from "@/lib/whatsapp/phone";
import { renderTemplate, salePostedFields } from "@/lib/whatsapp/events";

// POST /api/settings/sms-config/test-message — { to, templateId, variables?
// } or { to, templateId, saleId } — sends ONE real SMS, synchronously (same
// immediate-result contract as the WhatsApp test-message route). `saleId`
// pulls the field values from an ALREADY-POSTED Sale row (via
// salePostedFields — the exact same field shape src/app/api/sales/route.ts
// computes at posting time) instead of hand-typed sample values, so a test
// send proves genuine data+API integration, not just that the form works.
// Unlike WhatsApp/Twilio, plain Twilio SMS has no Content Template/session-
// window requirement at the API level — this route still requires an
// Approved SmsTemplate as a deliberate DLT self-attestation checkpoint (see
// events.ts's doc comment), not a Twilio API requirement. Also logged to
// NotificationOutbox so it's visible in Notification Logs alongside real
// business-event sends.
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, "settings.notifications", { req, entity: "Setting" });
  if (denied) return denied;

  let body: { to?: string; templateId?: number; variables?: Record<string, string>; saleId?: number };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }

  const cfg = await getSmsConfig(user);
  const apiKey = resolveSmsApiKey(cfg);
  if (!cfg.enabled) return NextResponse.json({ ok: false, message: "SMS Integration is disabled — enable it first." }, { status: 422 });
  if (!apiKey) return NextResponse.json({ ok: false, message: "Set the Auth Token first." }, { status: 422 });
  if (!cfg.senderNumber) return NextResponse.json({ ok: false, message: "Set the Sender Number first." }, { status: 422 });

  const to = normalizePhone(body.to, cfg.defaultCountryCode);
  if (!to) return NextResponse.json({ ok: false, message: "Enter a valid phone number." }, { status: 422 });

  if (!body.templateId) return NextResponse.json({ ok: false, message: "Select an approved template." }, { status: 422 });
  const template = await prisma.smsTemplate.findFirst({ where: { id: body.templateId, tenantId: user.tenantId, active: true, approvalStatus: "Approved" } });
  if (!template) return NextResponse.json({ ok: false, message: "That template is not an active, approved SMS template." }, { status: 422 });

  let fields: Record<string, string>;
  let saleId: number | undefined;
  if (body.saleId) {
    const sale = await prisma.sale.findFirst({ where: { id: body.saleId, tenantId: user.tenantId } });
    if (!sale) return NextResponse.json({ ok: false, message: "That invoice was not found." }, { status: 404 });
    fields = salePostedFields(sale);
    saleId = sale.id;
  } else {
    fields = body.variables ?? {};
  }

  const variables = (template.variablesJson as { index: number; label: string; sourceField: string }[] | null) ?? [];
  const missing = variables.filter((v) => !fields[v.sourceField]?.trim());
  if (missing.length) return NextResponse.json({ ok: false, message: `Missing required value(s): ${missing.map((v) => v.label).join(", ")}.` }, { status: 422 });

  const { renderedBody } = renderTemplate(template.bodyText, variables, fields);

  const sc = await settingScope(user);
  const outbox = await prisma.notificationOutbox.create({
    data: {
      tenantId: sc.tenantId, businessId: sc.businessId ?? undefined, branchId: sc.branchId ?? undefined,
      module: "Settings", event: "test_message", documentType: saleId ? "Sale" : "SmsConfiguration", documentId: saleId ?? 0,
      recipientType: "Internal", recipientName: "Test SMS", recipientPhone: to, channel: "sms", provider: "twilio",
      templateId: template.id, templateVersion: template.version,
      variablesJson: { ...fields, _renderedBody: renderedBody, _senderId: template.senderId, _dltTemplateId: template.dltTemplateId, _saleId: saleId },
      idempotencyKey: `${sc.tenantId}:test_message:sms:${Date.now()}`,
      status: "Processing", attempts: 1, maxAttempts: 1, createdBy: user.id,
    },
  });

  try {
    const result = await sendSms(cfg, apiKey, { to, body: renderedBody });
    await prisma.notificationOutbox.update({ where: { id: outbox.id }, data: { status: "Submitted", providerMessageId: result.providerMessageId, submittedAt: new Date() } });
    await writeAudit(prisma, user, { action: "settings.sms-config.test-message", entity: "Setting", entityId: "sms-config", summary: `Sent an SMS test message (${template.name}${saleId ? `, invoice #${saleId}` : ""}) to ${to}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
    return NextResponse.json({ ok: true, message: "Test SMS accepted — delivery status will update once a webhook event arrives.", providerMessageId: result.providerMessageId });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not send the test SMS.";
    await prisma.notificationOutbox.update({ where: { id: outbox.id }, data: { status: "Failed", lastError: message.slice(0, 500) } });
    await writeAudit(prisma, user, { action: "settings.sms-config.test-message", entity: "Setting", entityId: "sms-config", summary: `SMS test message to ${to} failed: ${message}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
    return NextResponse.json({ ok: false, message }, { status: 502 });
  }
}

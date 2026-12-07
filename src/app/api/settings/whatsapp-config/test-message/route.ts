import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope } from "@/lib/settings/settingScope";
import { getWhatsAppConfig, resolveApiKey } from "@/lib/settings/whatsappConfig";
import { getProvider } from "@/lib/whatsapp/provider";
import { normalizePhone } from "@/lib/whatsapp/phone";
import { renderTemplate } from "@/lib/whatsapp/events";

// POST /api/settings/whatsapp-config/test-message — { to, mode?, templateId,
// variables? } or { to, mode: "text", body } — sends ONE real message,
// synchronously (deliberately not queued — an admin explicitly clicking
// "Send Test Message" wants an immediate, direct result, not a wait for the
// outbox processor). `mode` defaults to "template": every business-initiated
// send must use an approved template (WhatsApp policy, enforced by both
// Meta and Twilio). `mode: "text"` is an admin-only escape hatch — a plain
// free-text message with no template, which WhatsApp only delivers inside
// an open 24-hour session (e.g. right after the recipient joined a Twilio
// Sandbox) — never used by the real business-event engine
// (process-outbox/route.ts). Both modes are also logged to
// NotificationOutbox so they're visible in Notification Logs alongside real
// business-event sends.
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, "settings.notifications", { req, entity: "Setting" });
  if (denied) return denied;

  let body: { to?: string; mode?: "template" | "text"; templateId?: number; variables?: Record<string, string>; body?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  const mode = body.mode === "text" ? "text" : "template";

  const cfg = await getWhatsAppConfig(user);
  const apiKey = resolveApiKey(cfg);
  if (!cfg.enabled) return NextResponse.json({ ok: false, message: "WhatsApp Integration is disabled — enable it first." }, { status: 422 });
  if (!apiKey) return NextResponse.json({ ok: false, message: "Set the credentials for your active provider first." }, { status: 422 });
  if (cfg.provider === "meta" && !cfg.phoneNumberId) return NextResponse.json({ ok: false, message: "Set the Phone Number ID first." }, { status: 422 });
  if (cfg.provider === "twilio" && !cfg.twilioWhatsAppFrom) return NextResponse.json({ ok: false, message: "Set the WhatsApp Sender Number first." }, { status: 422 });

  const to = normalizePhone(body.to, cfg.defaultCountryCode);
  if (!to) return NextResponse.json({ ok: false, message: "Enter a valid phone number." }, { status: 422 });

  if (mode === "text") {
    const text = body.body?.trim() ?? "";
    if (!text) return NextResponse.json({ ok: false, message: "Enter a message." }, { status: 422 });
    if (text.length > 1000) return NextResponse.json({ ok: false, message: "Message is too long (max 1000 characters)." }, { status: 422 });

    const sc = await settingScope(user);
    const outbox = await prisma.notificationOutbox.create({
      data: {
        tenantId: sc.tenantId, businessId: sc.businessId ?? undefined, branchId: sc.branchId ?? undefined,
        module: "Settings", event: "test_message", documentType: "WhatsAppConfiguration", documentId: 0,
        recipientType: "Internal", recipientName: "Test message (free text)", recipientPhone: to, provider: cfg.provider,
        variablesJson: { _mode: "text", _renderedBody: text },
        idempotencyKey: `${sc.tenantId}:test_message:${Date.now()}`,
        status: "Processing", attempts: 1, maxAttempts: 1, createdBy: user.id,
      },
    });

    try {
      const result = await getProvider(cfg.provider).sendMessage(cfg, apiKey, { to, mode: "text", body: text });
      await prisma.notificationOutbox.update({ where: { id: outbox.id }, data: { status: "Submitted", providerMessageId: result.providerMessageId, submittedAt: new Date() } });
      await writeAudit(prisma, user, { action: "settings.whatsapp-config.test-message", entity: "Setting", entityId: "whatsapp-config", summary: `Sent a free-text WhatsApp test message to ${to}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
      return NextResponse.json({ ok: true, message: "Test message accepted — delivery status will update once a webhook event arrives.", providerMessageId: result.providerMessageId });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not send the test message.";
      await prisma.notificationOutbox.update({ where: { id: outbox.id }, data: { status: "Failed", lastError: message.slice(0, 500) } });
      await writeAudit(prisma, user, { action: "settings.whatsapp-config.test-message", entity: "Setting", entityId: "whatsapp-config", summary: `Free-text WhatsApp test message to ${to} failed: ${message}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
      return NextResponse.json({ ok: false, message }, { status: 502 });
    }
  }

  if (!body.templateId) return NextResponse.json({ ok: false, message: "Select an approved template." }, { status: 422 });
  const template = await prisma.whatsAppTemplate.findFirst({ where: { id: body.templateId, tenantId: user.tenantId, active: true, approvalStatus: "Approved" } });
  const templateRef = template ? (cfg.provider === "twilio" ? template.providerTemplateId : template.metaTemplateName) : null;
  if (!template || !templateRef) return NextResponse.json({ ok: false, message: `That template is not an active, approved template for ${cfg.provider === "twilio" ? "Twilio (needs a Content SID)" : "Meta (needs a Meta Template Name)"}.` }, { status: 422 });

  const variables = (template.variablesJson as { index: number; label: string; sourceField: string }[] | null) ?? [];
  const missing = variables.filter((v) => !body.variables?.[v.sourceField]?.trim());
  if (missing.length) return NextResponse.json({ ok: false, message: `Missing required value(s): ${missing.map((v) => v.label).join(", ")}.` }, { status: 422 });

  const { renderedBody, bodyParams } = renderTemplate(template.bodyText, variables, body.variables ?? {});

  const sc = await settingScope(user);
  const outbox = await prisma.notificationOutbox.create({
    data: {
      tenantId: sc.tenantId, businessId: sc.businessId ?? undefined, branchId: sc.branchId ?? undefined,
      module: "Settings", event: "test_message", documentType: "WhatsAppConfiguration", documentId: 0,
      recipientType: "Internal", recipientName: "Test message", recipientPhone: to, provider: cfg.provider,
      templateId: template.id, templateVersion: template.version,
      variablesJson: { ...(body.variables ?? {}), _renderedBody: renderedBody, _templateParams: bodyParams, _templateRef: templateRef, _languageCode: template.languageCode },
      idempotencyKey: `${sc.tenantId}:test_message:${Date.now()}`,
      status: "Processing", attempts: 1, maxAttempts: 1, createdBy: user.id,
    },
  });

  try {
    const result = await getProvider(cfg.provider).sendMessage(cfg, apiKey, { to, templateRef, languageCode: template.languageCode, bodyParams });
    await prisma.notificationOutbox.update({ where: { id: outbox.id }, data: { status: "Submitted", providerMessageId: result.providerMessageId, submittedAt: new Date() } });
    await writeAudit(prisma, user, { action: "settings.whatsapp-config.test-message", entity: "Setting", entityId: "whatsapp-config", summary: `Sent a WhatsApp test message (${template.name}) to ${to}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
    return NextResponse.json({ ok: true, message: "Test message accepted — delivery status will update once a webhook event arrives.", providerMessageId: result.providerMessageId });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not send the test message.";
    await prisma.notificationOutbox.update({ where: { id: outbox.id }, data: { status: "Failed", lastError: message.slice(0, 500) } });
    await writeAudit(prisma, user, { action: "settings.whatsapp-config.test-message", entity: "Setting", entityId: "whatsapp-config", summary: `WhatsApp test message to ${to} failed: ${message}`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
    return NextResponse.json({ ok: false, message }, { status: 502 });
  }
}

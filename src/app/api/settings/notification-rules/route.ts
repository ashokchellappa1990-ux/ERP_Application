import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope, resolveScoped } from "@/lib/settings/settingScope";
import { NOTIFICATION_RULE_EVENTS } from "@/lib/whatsapp/eventCatalogue";

const PERM = "settings.notifications";

type Channel = "whatsapp" | "sms" | "push";
function parseChannel(v: string | null): Channel {
  return v === "sms" ? "sms" : v === "push" ? "push" : "whatsapp";
}

// GET /api/settings/notification-rules?channel=whatsapp|sms|push — one row
// per catalogue event for this scope+channel (branch → business → tenant
// default fallback per event), with `wired` from the static catalogue so
// the UI can badge the 9 not-yet-wired events honestly instead of implying
// they already fire. `channel` defaults to "whatsapp" for backward
// compatibility with the existing WhatsApp Integration panel.
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  const channel = parseChannel(new URL(req.url).searchParams.get("channel"));
  const sc = await settingScope(user);
  const rows = await Promise.all(NOTIFICATION_RULE_EVENTS.map(async (def) => {
    const rule = await resolveScoped((where) => prisma.notificationRule.findFirst({ where: { ...where, event: def.key, channel } }), sc);
    return {
      event: def.key, module: def.module, label: def.label, wired: def.wired,
      rule: rule ? {
        id: rule.id, enabled: rule.enabled, templateId: rule.templateId, smsTemplateId: rule.smsTemplateId, pushTemplateId: rule.pushTemplateId, language: rule.language,
        notifyOwner: rule.notifyOwner, notifyCustomer: rule.notifyCustomer, notifySupplier: rule.notifySupplier,
        additionalRecipientsJson: rule.additionalRecipientsJson, includeDocumentLink: rule.includeDocumentLink,
        duplicateWindowMinutes: rule.duplicateWindowMinutes, maxAttempts: rule.maxAttempts,
      } : null,
    };
  }));
  return NextResponse.json({ ok: true, rows });
}

// PUT /api/settings/notification-rules — upsert ONE rule (by event+channel,
// scoped to the active business/branch) — { event, channel?, enabled,
// templateId?, smsTemplateId?, pushTemplateId?, ... }. `channel` defaults
// to "whatsapp".
export async function PUT(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "NotificationRule" });
  if (denied) return denied;

  let body: {
    event?: string; channel?: Channel; enabled?: boolean; templateId?: number | null; smsTemplateId?: number | null; pushTemplateId?: number | null; language?: string;
    notifyOwner?: boolean; notifyCustomer?: boolean; notifySupplier?: boolean;
    additionalRecipientsJson?: unknown; includeDocumentLink?: boolean;
    duplicateWindowMinutes?: number; maxAttempts?: number;
  };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  const def = NOTIFICATION_RULE_EVENTS.find((e) => e.key === body.event);
  if (!def) return NextResponse.json({ ok: false, message: "Unknown notification event." }, { status: 422 });
  const channel = parseChannel(body.channel ?? null);

  const sc = await settingScope(user);
  const data = {
    module: def.module, enabled: !!body.enabled,
    templateId: channel === "whatsapp" ? (body.templateId ?? null) : null,
    smsTemplateId: channel === "sms" ? (body.smsTemplateId ?? null) : null,
    pushTemplateId: channel === "push" ? (body.pushTemplateId ?? null) : null,
    language: body.language || "en",
    notifyOwner: body.notifyOwner ?? true, notifyCustomer: body.notifyCustomer ?? false, notifySupplier: body.notifySupplier ?? false,
    additionalRecipientsJson: (body.additionalRecipientsJson as object | null) ?? undefined,
    includeDocumentLink: !!body.includeDocumentLink,
    duplicateWindowMinutes: body.duplicateWindowMinutes ?? 60, maxAttempts: body.maxAttempts ?? 5,
    updatedBy: user.id,
  };
  // A plain find-then-create-or-update instead of upsert() — Prisma's
  // generated compound-unique input type for @@unique([tenantId, businessId,
  // branchId, event, channel]) doesn't accept `null` for the nullable
  // businessId/branchId columns (a known Prisma typegen limitation; the
  // DB-level lookup itself handles NULL correctly), so this sidesteps it the
  // same way readRow/writeRow do elsewhere in this app's settings routes.
  const existing = await prisma.notificationRule.findFirst({ where: { tenantId: sc.tenantId, businessId: sc.businessId, branchId: sc.branchId, event: def.key, channel } });
  const row = existing
    ? await prisma.notificationRule.update({ where: { id: existing.id }, data })
    : await prisma.notificationRule.create({ data: { tenantId: sc.tenantId, businessId: sc.businessId ?? undefined, branchId: sc.branchId ?? undefined, event: def.key, channel, createdBy: user.id, ...data } });
  await writeAudit(prisma, user, { action: "notification_rule.save", entity: "NotificationRule", entityId: row.id, summary: `${row.enabled ? "Enabled" : "Disabled"} ${channel} notification rule "${def.label}"`, businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip });
  return NextResponse.json({ ok: true, message: "Rule saved.", row });
}

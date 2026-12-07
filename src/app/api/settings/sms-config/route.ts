import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope, resolveScoped } from "@/lib/settings/settingScope";
import type { ScopeUser } from "@/lib/auth/scope";
import { DEFAULT_SMS_CONFIG, mergeSmsConfig, toSmsClientSafe, type SmsConfigData } from "@/lib/settings/smsConfig";
import { encryptSecret, last4 } from "@/lib/crypto/secretBox";

const PERM = "settings.notifications";

async function readRow(user: ScopeUser) {
  const sc = await settingScope(user);
  return (await resolveScoped((where) => prisma.smsConfiguration.findFirst({ where }), sc))
    ?? prisma.smsConfiguration.create({ data: { tenantId: sc.tenantId, businessId: sc.businessId, branchId: null, config: DEFAULT_SMS_CONFIG as unknown as Prisma.InputJsonValue } });
}
async function writeRow(user: ScopeUser) {
  const sc = await settingScope(user);
  return (await prisma.smsConfiguration.findFirst({ where: { tenantId: sc.tenantId, businessId: sc.businessId, branchId: sc.branchId } }))
    ?? prisma.smsConfiguration.create({ data: { tenantId: sc.tenantId, businessId: sc.businessId, branchId: sc.branchId, config: DEFAULT_SMS_CONFIG as unknown as Prisma.InputJsonValue } });
}

// GET /api/settings/sms-config — the client-safe view (no secret ever
// returned). webhookUrl is the SAME shared endpoint the WhatsApp-via-Twilio
// integration uses (see src/app/api/notifications/webhook/twilio/route.ts) —
// Twilio's SMS and WhatsApp status-callback shapes are identical, so one
// route handles both.
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const row = await readRow(user);
  const cfg = mergeSmsConfig(row.config as unknown as Partial<SmsConfigData>);
  const origin = new URL(req.url).origin;
  return NextResponse.json({ ok: true, config: toSmsClientSafe(cfg), webhookUrl: `${origin}/api/notifications/webhook/twilio` });
}

// PUT /api/settings/sms-config — save { ...fields, twilioAuthToken? }. The
// Auth Token input is the ONLY way its new value gets in — omit/blank it to
// keep the existing one.
export async function PUT(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "Setting" });
  if (denied) return denied;

  let body: Partial<SmsConfigData> & { twilioAuthToken?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  const { twilioAuthToken, ...patch } = body;

  const cur = await writeRow(user);
  const curCfg = mergeSmsConfig(cur.config as unknown as Partial<SmsConfigData>);
  // Re-whitelisted through mergeSmsConfig (not a raw spread) so a stale
  // client payload can never smuggle an unknown field back into storage.
  const merged = mergeSmsConfig({ ...curCfg, ...patch });
  const rotated = !!twilioAuthToken && twilioAuthToken.trim().length > 0;
  const next: SmsConfigData = {
    ...merged,
    ...(rotated ? { twilioAuthTokenEncrypted: encryptSecret(twilioAuthToken!.trim()), twilioAuthTokenLast4: last4(twilioAuthToken!.trim()) } : {}),
  };

  const row = await prisma.smsConfiguration.update({ where: { id: cur.id }, data: { config: next as unknown as Prisma.InputJsonValue } });

  const sc = await settingScope(user);
  await writeAudit(prisma, user, {
    action: rotated ? "settings.sms-config.credential-rotated" : "settings.sms-config.save",
    entity: "Setting", entityId: "sms-config",
    summary: rotated ? "Twilio SMS Auth Token rotated" : "Updated SMS Integration settings",
    businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip,
  });
  return NextResponse.json({ ok: true, message: "SMS settings saved.", config: toSmsClientSafe(mergeSmsConfig(row.config as unknown as Partial<SmsConfigData>)) });
}

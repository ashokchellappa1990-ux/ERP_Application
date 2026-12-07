import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { settingScope, resolveScoped } from "@/lib/settings/settingScope";
import type { ScopeUser } from "@/lib/auth/scope";
import { DEFAULT_WHATSAPP_CONFIG, mergeWhatsAppConfig, toClientSafe, type WhatsAppConfigData } from "@/lib/settings/whatsappConfig";
import { encryptSecret, last4 } from "@/lib/crypto/secretBox";

const PERM = "settings.notifications";
// wabaId/phoneNumberId are real columns, never part of the JSON blob — see
// mergeWhatsAppConfig's doc comment for why a brand-new row must not store
// them inside `config` either.
const { wabaId: _d1, phoneNumberId: _d2, ...DEFAULT_CONFIG_ONLY } = DEFAULT_WHATSAPP_CONFIG;

async function readRow(user: ScopeUser) {
  const sc = await settingScope(user);
  return (await resolveScoped((where) => prisma.whatsAppConfiguration.findFirst({ where }), sc))
    ?? prisma.whatsAppConfiguration.create({ data: { tenantId: sc.tenantId, businessId: sc.businessId, branchId: null, config: DEFAULT_CONFIG_ONLY as unknown as Prisma.InputJsonValue } });
}
async function writeRow(user: ScopeUser) {
  const sc = await settingScope(user);
  return (await prisma.whatsAppConfiguration.findFirst({ where: { tenantId: sc.tenantId, businessId: sc.businessId, branchId: sc.branchId } }))
    ?? prisma.whatsAppConfiguration.create({ data: { tenantId: sc.tenantId, businessId: sc.businessId, branchId: sc.branchId, config: DEFAULT_CONFIG_ONLY as unknown as Prisma.InputJsonValue } });
}

// GET /api/settings/whatsapp-config — the client-safe view (no secret ever
// returned). `appWebhookConfigured`/`webhookUrl` reflect the ACTIVE
// provider's webhook readiness: Meta needs its shared App's env-level
// secrets; Twilio needs nothing app-level (its signature uses each
// tenant's own Auth Token) so it's always "configured" once a tenant has
// entered their own credentials below.
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const row = await readRow(user);
  const cfg = mergeWhatsAppConfig(row, row.config as unknown as Partial<WhatsAppConfigData>);
  const origin = new URL(req.url).origin;
  return NextResponse.json({
    ok: true,
    config: toClientSafe(cfg),
    appWebhookConfigured: cfg.provider === "twilio" ? true : (!!process.env.META_WHATSAPP_APP_SECRET && !!process.env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN),
    webhookUrl: `${origin}/api/notifications/webhook/${cfg.provider}`,
  });
}

// PUT /api/settings/whatsapp-config — save { ...fields, accessToken?,
// twilioAuthToken? }. Each secret input is the ONLY way its own new value
// gets in; omit/blank it to keep the existing one — rotating Meta's token
// never touches Twilio's and vice versa, since a tenant may switch `provider`
// back and forth without re-entering the one they're not currently using.
// `wabaId`/`phoneNumberId` are real columns (not in the JSON blob — see the
// model's doc comment), so they're written separately; phoneNumberId is
// globally unique, so a collision with another tenant's number comes back
// as a clear validation error, not a 500.
export async function PUT(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "Setting" });
  if (denied) return denied;

  let body: Partial<WhatsAppConfigData> & { accessToken?: string; twilioAuthToken?: string };
  try { body = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  const { accessToken, twilioAuthToken, wabaId, phoneNumberId, ...patch } = body;

  const cur = await writeRow(user);
  const curCfg = mergeWhatsAppConfig(cur, cur.config as unknown as Partial<WhatsAppConfigData>);
  // Re-whitelisted through mergeWhatsAppConfig (not a raw spread) so a stale
  // client payload can never smuggle an old/unknown field back into storage.
  const merged = mergeWhatsAppConfig({ wabaId: wabaId ?? curCfg.wabaId, phoneNumberId: phoneNumberId ?? curCfg.phoneNumberId }, { ...curCfg, ...patch });
  const metaRotated = !!accessToken && accessToken.trim().length > 0;
  const twilioRotated = !!twilioAuthToken && twilioAuthToken.trim().length > 0;
  const next: WhatsAppConfigData = {
    ...merged,
    ...(metaRotated ? { accessTokenEncrypted: encryptSecret(accessToken!.trim()), accessTokenLast4: last4(accessToken!.trim()) } : {}),
    ...(twilioRotated ? { twilioAuthTokenEncrypted: encryptSecret(twilioAuthToken!.trim()), twilioAuthTokenLast4: last4(twilioAuthToken!.trim()) } : {}),
  };
  const { wabaId: nextWabaId, phoneNumberId: nextPhoneNumberId, ...configOnly } = next;

  let row;
  try {
    row = await prisma.whatsAppConfiguration.update({
      where: { id: cur.id },
      data: { wabaId: nextWabaId || null, phoneNumberId: nextPhoneNumberId || null, config: configOnly as unknown as Prisma.InputJsonValue },
    });
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2002") {
      return NextResponse.json({ ok: false, message: "That Phone Number ID is already configured on another business/branch." }, { status: 422 });
    }
    throw err;
  }

  const sc = await settingScope(user);
  const credentialRotated = metaRotated || twilioRotated;
  await writeAudit(prisma, user, {
    action: credentialRotated ? "settings.whatsapp-config.credential-rotated" : "settings.whatsapp-config.save",
    entity: "Setting", entityId: "whatsapp-config",
    summary: credentialRotated ? `WhatsApp ${metaRotated ? "Meta access token" : "Twilio auth token"} rotated` : "Updated WhatsApp Integration settings",
    businessId: sc.businessId, branchId: sc.branchId, ip: requestMeta(req).ip,
  });
  return NextResponse.json({ ok: true, message: "WhatsApp settings saved.", config: toClientSafe(mergeWhatsAppConfig(row, row.config as unknown as Partial<WhatsAppConfigData>)) });
}

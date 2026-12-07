import { prisma } from "@/lib/db/prisma";
import { settingScope, resolveScoped, type SettingScope } from "@/lib/settings/settingScope";
import type { ScopeUser } from "@/lib/auth/scope";
import { decryptSecret } from "@/lib/crypto/secretBox";

/** Settings → Notification → WhatsApp Integration — Meta WhatsApp Cloud API
 * and Twilio, as two selectable providers (a tenant configures and uses
 * exactly one at a time via `provider`). Same branch → business → tenant
 * override ladder as DispatchConfiguration/DocumentFieldConfig, via
 * settingScope()/resolveScoped(). Meta uses ONE shared Meta Developer App
 * for the whole platform (App ID/App Secret/Webhook Verify Token are env
 * vars, read in metaGraphApi.ts) — everything here is the per-tenant WABA/
 * phone-number/token. Twilio has no equivalent shared-app concept — Account
 * SID/Auth Token/WhatsApp sender are ALL per-tenant, and the inbound
 * webhook verifies using each tenant's own Auth Token (see
 * src/app/api/notifications/webhook/twilio/route.ts). `wabaId`/
 * `phoneNumberId` live as real columns on the row (see prisma/
 * schema.prisma's doc comment on WhatsAppConfiguration for why); everything
 * else — for both providers — lives in `config`. `accessTokenEncrypted`/
 * `twilioAuthTokenEncrypted` are the ONLY fields that must never reach an
 * API response — see toClientSafe() below, used by every GET route;
 * getWhatsAppConfig()/getWhatsAppConfigForScope() (full, decrypted) are for
 * server-side sender code only (the outbox processor, test-connection/
 * test-message/webhook routes). */
export interface WhatsAppConfigData {
  provider: "meta" | "twilio";
  environment: "sandbox" | "production";
  wabaId: string;
  phoneNumberId: string;
  businessPhoneNumber: string; // the registered, human-readable WhatsApp number
  appId: string; // Meta App ID — display-only; sourced from META_WHATSAPP_APP_ID by default
  accessTokenEncrypted: string; // encryptSecret() output; "" = not configured yet
  accessTokenLast4: string;
  // Twilio — Account SID is not secret (it's the account identifier, shown
  // in the Twilio Console URL), only authTokenEncrypted is sensitive.
  // twilioWhatsAppFrom is Twilio's own "whatsapp:+1415..." sender format.
  twilioAccountSid: string;
  twilioAuthTokenEncrypted: string;
  twilioAuthTokenLast4: string;
  twilioWhatsAppFrom: string;
  // Applied ONLY to a stored number that's exactly 10 digits with no country
  // code of its own — an explicit admin setting, not a blind guess (digits
  // only, e.g. "91"). A number that's already longer/has a "+" is never
  // touched by this. See src/lib/whatsapp/phone.ts.
  defaultCountryCode: string;
  ownerNotifyNumber: string;
  enabled: boolean;
  lastConnectionCheckAt: string | null;
  lastConnectionOk: boolean | null;
  lastConnectionDetail: string | null; // sanitized summary from the last Test Connection
  lastWebhookEventAt: string | null;
}

const KNOWN_PROVIDERS = new Set(["meta", "twilio"]);

export const DEFAULT_WHATSAPP_CONFIG: WhatsAppConfigData = {
  provider: "meta",
  environment: "sandbox",
  wabaId: "",
  phoneNumberId: "",
  businessPhoneNumber: "",
  appId: process.env.META_WHATSAPP_APP_ID ?? "",
  accessTokenEncrypted: "",
  accessTokenLast4: "",
  twilioAccountSid: "",
  twilioAuthTokenEncrypted: "",
  twilioAuthTokenLast4: "",
  twilioWhatsAppFrom: "",
  defaultCountryCode: "91",
  ownerNotifyNumber: "",
  enabled: false,
  lastConnectionCheckAt: null,
  lastConnectionOk: null,
  lastConnectionDetail: null,
  lastWebhookEventAt: null,
};

/** Merges a stored row onto the defaults, explicitly field-by-field rather
 * than a blind object spread — a row saved under the old Gupshup-shaped
 * config (any tenant that configured WhatsApp before the Meta migration)
 * still has keys like `apiKeyEncrypted`/`webhookSecret` sitting in its JSON
 * blob, and a spread would let those stale values leak through. `provider`
 * IS now read from storage (Meta and Twilio are both valid, tenant-chosen
 * values) but validated against the known set — anything else (e.g. a
 * stale "gupshup") falls back to "meta" rather than reaching getProvider()
 * and throwing. Folds the real wabaId/phoneNumberId columns back into the
 * one flat interface every caller already works with. */
export function mergeWhatsAppConfig(row: { wabaId: string | null | undefined; phoneNumberId: string | null | undefined } | null | undefined, stored?: Partial<WhatsAppConfigData> | null): WhatsAppConfigData {
  const s = stored ?? {};
  return {
    provider: s.provider && KNOWN_PROVIDERS.has(s.provider) ? s.provider : "meta",
    environment: s.environment ?? DEFAULT_WHATSAPP_CONFIG.environment,
    wabaId: row?.wabaId ?? "",
    phoneNumberId: row?.phoneNumberId ?? "",
    businessPhoneNumber: s.businessPhoneNumber ?? DEFAULT_WHATSAPP_CONFIG.businessPhoneNumber,
    appId: s.appId || DEFAULT_WHATSAPP_CONFIG.appId,
    accessTokenEncrypted: s.accessTokenEncrypted ?? DEFAULT_WHATSAPP_CONFIG.accessTokenEncrypted,
    accessTokenLast4: s.accessTokenLast4 ?? DEFAULT_WHATSAPP_CONFIG.accessTokenLast4,
    twilioAccountSid: s.twilioAccountSid ?? DEFAULT_WHATSAPP_CONFIG.twilioAccountSid,
    twilioAuthTokenEncrypted: s.twilioAuthTokenEncrypted ?? DEFAULT_WHATSAPP_CONFIG.twilioAuthTokenEncrypted,
    twilioAuthTokenLast4: s.twilioAuthTokenLast4 ?? DEFAULT_WHATSAPP_CONFIG.twilioAuthTokenLast4,
    twilioWhatsAppFrom: s.twilioWhatsAppFrom ?? DEFAULT_WHATSAPP_CONFIG.twilioWhatsAppFrom,
    defaultCountryCode: s.defaultCountryCode ?? DEFAULT_WHATSAPP_CONFIG.defaultCountryCode,
    ownerNotifyNumber: s.ownerNotifyNumber ?? DEFAULT_WHATSAPP_CONFIG.ownerNotifyNumber,
    enabled: s.enabled ?? DEFAULT_WHATSAPP_CONFIG.enabled,
    lastConnectionCheckAt: s.lastConnectionCheckAt ?? DEFAULT_WHATSAPP_CONFIG.lastConnectionCheckAt,
    lastConnectionOk: s.lastConnectionOk ?? DEFAULT_WHATSAPP_CONFIG.lastConnectionOk,
    lastConnectionDetail: s.lastConnectionDetail ?? DEFAULT_WHATSAPP_CONFIG.lastConnectionDetail,
    lastWebhookEventAt: s.lastWebhookEventAt ?? DEFAULT_WHATSAPP_CONFIG.lastWebhookEventAt,
  };
}

/** Resolve config for an ALREADY-KNOWN scope (branch → business → tenant
 * ladder only — no cookie/session lookup). Use this whenever the caller has
 * no signed-in user to read an "active branch" cookie from: the outbox
 * processor and the inbound webhook (both shared-secret/no session) and
 * recipient resolution (which must use the posting document's own scope,
 * not whatever branch happens to be selected in the poster's browser tab).
 * Full config WITH the decrypted access token — server-side sender code
 * only. Never hand this to a NextResponse.json(...) call. */
export async function getWhatsAppConfigForScope(sc: SettingScope): Promise<WhatsAppConfigData> {
  const row = await resolveScoped((where) => prisma.whatsAppConfiguration.findFirst({ where }), sc);
  return mergeWhatsAppConfig(row, row?.config as unknown as Partial<WhatsAppConfigData> | undefined);
}

/** Same as getWhatsAppConfigForScope, but for a signed-in user acting in
 * their currently active branch/business (reads the active-branch cookie) —
 * Test Connection and Send Test Message, where "test what I have selected
 * right now in the Settings UI" is the correct behaviour. */
export async function getWhatsAppConfig(user: ScopeUser): Promise<WhatsAppConfigData> {
  const sc = await settingScope(user);
  return getWhatsAppConfigForScope(sc);
}

/** The webhook's correlation path: Meta's payload carries only
 * `phone_number_id`, never a tenant id — this is the one indexed lookup
 * that turns it into a scope. */
export async function getWhatsAppConfigByPhoneNumberId(phoneNumberId: string): Promise<{ scope: SettingScope; cfg: WhatsAppConfigData } | null> {
  const row = await prisma.whatsAppConfiguration.findUnique({ where: { phoneNumberId } });
  if (!row) return null;
  return { scope: { tenantId: row.tenantId, businessId: row.businessId, branchId: row.branchId }, cfg: mergeWhatsAppConfig(row, row.config as unknown as Partial<WhatsAppConfigData>) };
}

/** The decrypted secret for whichever provider is ACTIVE on this config —
 * Meta's access token or Twilio's auth token — so every caller (test-
 * connection, test-message, process-outbox) keeps calling one function
 * regardless of provider. "" if none is set; isolates decryptSecret()'s
 * error handling (a corrupted/missing secret never crashes a caller). */
export function resolveApiKey(cfg: WhatsAppConfigData): string {
  const encrypted = cfg.provider === "twilio" ? cfg.twilioAuthTokenEncrypted : cfg.accessTokenEncrypted;
  if (!encrypted) return "";
  try { return decryptSecret(encrypted); } catch { return ""; }
}

/** What a GET /api/settings/whatsapp-config response actually returns — the
 * real tokens never leave the server. */
export type WhatsAppConfigClientSafe = Omit<WhatsAppConfigData, "accessTokenEncrypted" | "twilioAuthTokenEncrypted"> & { credentialsSet: boolean };
export function toClientSafe(cfg: WhatsAppConfigData): WhatsAppConfigClientSafe {
  const { accessTokenEncrypted, twilioAuthTokenEncrypted, ...rest } = cfg;
  const credentialsSet = cfg.provider === "twilio" ? !!twilioAuthTokenEncrypted : !!accessTokenEncrypted;
  return { ...rest, credentialsSet };
}

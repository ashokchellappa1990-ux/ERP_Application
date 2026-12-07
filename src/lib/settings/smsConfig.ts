import { prisma } from "@/lib/db/prisma";
import { settingScope, resolveScoped, type SettingScope } from "@/lib/settings/settingScope";
import type { ScopeUser } from "@/lib/auth/scope";
import { decryptSecret } from "@/lib/crypto/secretBox";

/** Settings → Notification → Message (SMS) — Twilio Programmable SMS, the
 * SMS counterpart of whatsappConfig.ts. Only one provider is supported (no
 * Meta-style selector) — see src/app/api/settings/sms-config/route.ts. Same
 * branch → business → tenant override ladder as WhatsApp (settingScope()/
 * resolveScoped()). `twilioAuthTokenEncrypted` is the only field that must
 * never reach an API response — see toSmsClientSafe() below, used by every
 * GET route; getSmsConfig()/getSmsConfigForScope() (full, decrypted) are
 * for server-side sender code only (the outbox processor, test-connection/
 * test-message routes, and the shared Twilio webhook). */
export interface SmsConfigData {
  twilioAccountSid: string;
  twilioAuthTokenEncrypted: string; // encryptSecret() output; "" = not configured yet
  twilioAuthTokenLast4: string;
  senderNumber: string; // Twilio SMS "From" number, E.164 (no "whatsapp:" prefix)
  // Self-attested record-keeping only — this app cannot register or verify
  // India DLT compliance; see src/lib/whatsapp/events.ts's doc comment.
  dltEntityId: string;
  // Applied ONLY to a stored number that's exactly 10 digits with no country
  // code of its own — same rule as WhatsApp's defaultCountryCode. See
  // src/lib/whatsapp/phone.ts.
  defaultCountryCode: string;
  ownerNotifyNumber: string;
  // Display-only — Twilio Programmable SMS has no real sandbox mode the way
  // WhatsApp does; kept for UI/field-set parity with the WhatsApp panel.
  environment: "sandbox" | "production";
  enabled: boolean;
  lastConnectionCheckAt: string | null;
  lastConnectionOk: boolean | null;
  lastConnectionDetail: string | null;
  lastWebhookEventAt: string | null;
}

export const DEFAULT_SMS_CONFIG: SmsConfigData = {
  twilioAccountSid: "",
  twilioAuthTokenEncrypted: "",
  twilioAuthTokenLast4: "",
  senderNumber: "",
  dltEntityId: "",
  defaultCountryCode: "91",
  ownerNotifyNumber: "",
  environment: "sandbox",
  enabled: false,
  lastConnectionCheckAt: null,
  lastConnectionOk: null,
  lastConnectionDetail: null,
  lastWebhookEventAt: null,
};

/** Merges a stored row onto the defaults, explicitly field-by-field (not a
 * blind spread) — same defensive pattern as mergeWhatsAppConfig, so a stale/
 * unknown key sitting in an old JSON blob can never leak through. */
export function mergeSmsConfig(stored?: Partial<SmsConfigData> | null): SmsConfigData {
  const s = stored ?? {};
  return {
    twilioAccountSid: s.twilioAccountSid ?? DEFAULT_SMS_CONFIG.twilioAccountSid,
    twilioAuthTokenEncrypted: s.twilioAuthTokenEncrypted ?? DEFAULT_SMS_CONFIG.twilioAuthTokenEncrypted,
    twilioAuthTokenLast4: s.twilioAuthTokenLast4 ?? DEFAULT_SMS_CONFIG.twilioAuthTokenLast4,
    senderNumber: s.senderNumber ?? DEFAULT_SMS_CONFIG.senderNumber,
    dltEntityId: s.dltEntityId ?? DEFAULT_SMS_CONFIG.dltEntityId,
    defaultCountryCode: s.defaultCountryCode ?? DEFAULT_SMS_CONFIG.defaultCountryCode,
    ownerNotifyNumber: s.ownerNotifyNumber ?? DEFAULT_SMS_CONFIG.ownerNotifyNumber,
    environment: s.environment ?? DEFAULT_SMS_CONFIG.environment,
    enabled: s.enabled ?? DEFAULT_SMS_CONFIG.enabled,
    lastConnectionCheckAt: s.lastConnectionCheckAt ?? DEFAULT_SMS_CONFIG.lastConnectionCheckAt,
    lastConnectionOk: s.lastConnectionOk ?? DEFAULT_SMS_CONFIG.lastConnectionOk,
    lastConnectionDetail: s.lastConnectionDetail ?? DEFAULT_SMS_CONFIG.lastConnectionDetail,
    lastWebhookEventAt: s.lastWebhookEventAt ?? DEFAULT_SMS_CONFIG.lastWebhookEventAt,
  };
}

/** Resolve config for an ALREADY-KNOWN scope — no cookie/session lookup.
 * Use for the outbox processor, the shared Twilio webhook, and recipient
 * resolution (which must use the posting document's own scope). Full
 * config WITH the decrypted Auth Token — server-side sender code only. */
export async function getSmsConfigForScope(sc: SettingScope): Promise<SmsConfigData> {
  const row = await resolveScoped((where) => prisma.smsConfiguration.findFirst({ where }), sc);
  return mergeSmsConfig(row?.config as unknown as Partial<SmsConfigData> | undefined);
}

/** Same as getSmsConfigForScope, but for a signed-in user acting in their
 * currently active branch/business (reads the active-branch cookie) — Test
 * Connection and Send Test SMS. */
export async function getSmsConfig(user: ScopeUser): Promise<SmsConfigData> {
  const sc = await settingScope(user);
  return getSmsConfigForScope(sc);
}

/** "" if no Auth Token is set; isolates decryptSecret()'s error handling (a
 * corrupted/missing secret never crashes a caller). */
export function resolveSmsApiKey(cfg: SmsConfigData): string {
  if (!cfg.twilioAuthTokenEncrypted) return "";
  try { return decryptSecret(cfg.twilioAuthTokenEncrypted); } catch { return ""; }
}

/** What a GET /api/settings/sms-config response actually returns — the real
 * Auth Token never leaves the server. */
export type SmsConfigClientSafe = Omit<SmsConfigData, "twilioAuthTokenEncrypted"> & { credentialsSet: boolean };
export function toSmsClientSafe(cfg: SmsConfigData): SmsConfigClientSafe {
  const { twilioAuthTokenEncrypted, ...rest } = cfg;
  return { ...rest, credentialsSet: !!twilioAuthTokenEncrypted };
}

// Channel-agnostic Twilio REST plumbing — shared by the WhatsApp-via-Twilio
// client (src/lib/whatsapp/twilioApi.ts) and the plain-SMS client
// (src/lib/notifications/sms/twilio.provider.ts). Account SID/Auth Token
// validity and the request/response shape of the Messages/Accounts
// endpoints don't depend on which channel a message is sent over — only
// the specific form fields sent to Messages.json differ per channel.
// Extracted unchanged from twilioApi.ts (mechanical, behavior-preserving).
import type { WhatsAppConfigData } from "@/lib/settings/whatsappConfig";

export const TWILIO_API_BASE = "https://api.twilio.com/2010-04-01";

export function basicAuthHeader(accountSid: string, authToken: string): string {
  return `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`;
}

export async function twilioRequest(method: "GET" | "POST", url: string, accountSid: string, authToken: string, form?: Record<string, string | undefined>): Promise<{ status: number; json: unknown }> {
  const body = form ? new URLSearchParams(Object.fromEntries(Object.entries(form).filter(([, v]) => v !== undefined) as [string, string][])) : undefined;
  const res = await fetch(url, {
    method,
    headers: { Authorization: basicAuthHeader(accountSid, authToken), ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}) },
    body,
  });
  let json: unknown = null;
  try { json = await res.json(); } catch { /* empty/non-JSON body */ }
  return { status: res.status, json };
}

export interface TwilioRequestError { code: string; message: string; retryable: boolean }

// ---------------------------------------------------------------------------
// Connection check — GET /Accounts/{Sid}.json, side-effect-free, validates
// credentials and returns the account's own friendly_name/status. Shared
// because an Account SID/Auth Token pair is either valid or not, regardless
// of which Twilio product (WhatsApp, SMS) is about to use it.
// ---------------------------------------------------------------------------
export interface TwilioAccountInfo { sid: string; friendlyName: string; status: string }

export async function getAccountInfo(
  cfg: Pick<WhatsAppConfigData, "twilioAccountSid"> | { twilioAccountSid: string },
  authToken: string,
  normalizeError: (status: number, body: unknown) => TwilioRequestError,
): Promise<{ ok: true; info: TwilioAccountInfo } | { ok: false; error: TwilioRequestError }> {
  if (!cfg.twilioAccountSid) return { ok: false, error: { code: "invalid_parameter", message: "Twilio Account SID is not set.", retryable: false } };
  const { status, json } = await twilioRequest("GET", `${TWILIO_API_BASE}/Accounts/${cfg.twilioAccountSid}.json`, cfg.twilioAccountSid, authToken);
  if (status < 200 || status >= 300) return { ok: false, error: normalizeError(status, json) };
  const j = json as Partial<{ sid: string; friendly_name: string; status: string }>;
  return { ok: true, info: { sid: j.sid ?? cfg.twilioAccountSid, friendlyName: j.friendly_name ?? "", status: j.status ?? "" } };
}

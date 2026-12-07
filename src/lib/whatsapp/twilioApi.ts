import { createHmac } from "crypto";
import type { WhatsAppConfigData } from "@/lib/settings/whatsappConfig";
import { TWILIO_API_BASE as API_BASE, twilioRequest, getAccountInfo as sharedGetAccountInfo } from "@/lib/twilio/httpClient";

// Twilio WhatsApp API client — https://www.twilio.com/docs/whatsapp/api
//
// Unlike Meta (one shared Developer App for the whole platform), Twilio has
// no shared-app concept: Account SID, Auth Token and the WhatsApp-enabled
// sender number are ALL per-tenant, configured in Settings → Notification →
// WhatsApp Integration. Every function here is a real, documented Twilio
// REST API call — none of this is simulated. Never logs the Auth Token or
// a full Authorization header.
//
// The generic request/account-check plumbing (channel-agnostic — an
// Account SID/Auth Token pair is valid or not regardless of product) lives
// in src/lib/twilio/httpClient.ts, shared with the plain-SMS client.

// ---------------------------------------------------------------------------
// Error normalization — Twilio's { code, message, more_info, status } shape,
// mapped to the same { code, message, retryable } contract normalizeMetaError
// established, so the outbox processor classifies retryable-vs-terminal
// identically regardless of which provider actually sent.
// ---------------------------------------------------------------------------
export interface NormalizedTwilioError { code: string; message: string; retryable: boolean }
interface TwilioErrorBody { code?: number; message?: string; more_info?: string; status?: number }

export function normalizeTwilioError(status: number, body: unknown): NormalizedTwilioError {
  const err = body as TwilioErrorBody | null;
  const code = err?.code;
  const rawMessage = err?.message || `Twilio API request failed (HTTP ${status}).`;

  if (code === 20003 || code === 20005) return { code: "invalid_token", message: "The Account SID or Auth Token is invalid.", retryable: false };
  if (code === 21211 || code === 21614) return { code: "invalid_parameter", message: "The recipient's WhatsApp number is invalid or unreachable.", retryable: false };
  if (code === 21606 || code === 21612) return { code: "invalid_parameter", message: "The 'From' WhatsApp sender is not valid or not enabled for this account.", retryable: false };
  if (code === 63016 || code === 63018) return { code: "messaging_window_closed", message: "This recipient is outside the 24-hour session window and no approved Content Template route is open.", retryable: false };
  if (code === 63024 || code === 63032 || code === 63025) return { code: "template_not_approved", message: "The Content Template SID is invalid, unapproved, or its variables don't match what Twilio has on file.", retryable: false };
  if (code === 20429 || code === 429) return { code: "rate_limited", message: "Twilio's rate limit was hit for this account.", retryable: true };
  if (status >= 500) return { code: "provider_unavailable", message: "Twilio's API was temporarily unavailable.", retryable: true };
  return { code: "unknown_error", message: rawMessage, retryable: false };
}

// ---------------------------------------------------------------------------
// Connection check — GET /Accounts/{Sid}.json, side-effect-free, validates
// credentials and returns the account's own friendly_name/status.
// ---------------------------------------------------------------------------
export type { TwilioAccountInfo } from "@/lib/twilio/httpClient";

export async function getAccountInfo(cfg: WhatsAppConfigData, authToken: string) {
  return sharedGetAccountInfo(cfg, authToken, normalizeTwilioError);
}

// ---------------------------------------------------------------------------
// Sending — POST /Accounts/{Sid}/Messages.json. Every business-event send
// uses an approved Content Template (ContentSid + ContentVariables) — same
// WhatsApp policy Meta enforces, Twilio's own shape for it.
// ---------------------------------------------------------------------------
export interface SendTemplateInput { to: string; contentSid: string; bodyParams: string[]; statusCallbackUrl?: string }
export interface SendResult { providerMessageId: string; raw: unknown }

export async function sendTemplateMessage(cfg: WhatsAppConfigData, authToken: string, input: SendTemplateInput): Promise<SendResult> {
  const contentVariables = input.bodyParams.length ? JSON.stringify(Object.fromEntries(input.bodyParams.map((v, i) => [String(i + 1), v]))) : undefined;
  const { status, json } = await twilioRequest("POST", `${API_BASE}/Accounts/${cfg.twilioAccountSid}/Messages.json`, cfg.twilioAccountSid, authToken, {
    From: cfg.twilioWhatsAppFrom, To: `whatsapp:+${input.to}`, ContentSid: input.contentSid, ContentVariables: contentVariables, StatusCallback: input.statusCallbackUrl,
  });
  if (status < 200 || status >= 300) { const e = normalizeTwilioError(status, json); throw Object.assign(new Error(e.message), { code: e.code, retryable: e.retryable }); }
  const sid = (json as { sid?: string } | null)?.sid;
  if (!sid) throw Object.assign(new Error("Twilio accepted the request but returned no message SID."), { code: "unknown_error", retryable: false });
  return { providerMessageId: sid, raw: json };
}

// Admin-test-only: a plain free-text message, no Content Template involved.
// Twilio only delivers this within an open 24-hour session (the recipient
// must have messaged this sender recently, e.g. just joined the Sandbox) —
// never used by the business-event send path (see provider.ts's doc comment).
export interface SendTextInput { to: string; body: string; statusCallbackUrl?: string }

export async function sendTextMessage(cfg: WhatsAppConfigData, authToken: string, input: SendTextInput): Promise<SendResult> {
  const { status, json } = await twilioRequest("POST", `${API_BASE}/Accounts/${cfg.twilioAccountSid}/Messages.json`, cfg.twilioAccountSid, authToken, {
    From: cfg.twilioWhatsAppFrom, To: `whatsapp:+${input.to}`, Body: input.body, StatusCallback: input.statusCallbackUrl,
  });
  if (status < 200 || status >= 300) { const e = normalizeTwilioError(status, json); throw Object.assign(new Error(e.message), { code: e.code, retryable: e.retryable }); }
  const sid = (json as { sid?: string } | null)?.sid;
  if (!sid) throw Object.assign(new Error("Twilio accepted the request but returned no message SID."), { code: "unknown_error", retryable: false });
  return { providerMessageId: sid, raw: json };
}

// ---------------------------------------------------------------------------
// Webhook signature verification — X-Twilio-Signature: base64(HMAC-SHA1(
// AuthToken, requestUrl + sorted-by-key concatenation of each POST param's
// key+value)). Keyed on EACH TENANT's own Auth Token (no shared app secret
// the way Meta has) — the webhook route resolves which tenant owns the
// message first (by MessageSid, globally unique), then verifies with that
// tenant's token. This is Twilio's own documented algorithm, not a guess.
// ---------------------------------------------------------------------------
export function verifyTwilioSignature(authToken: string, fullUrl: string, params: Record<string, string>, signatureHeader: string | null): boolean {
  if (!authToken || !signatureHeader) return false;
  const data = Object.keys(params).sort().reduce((acc, key) => acc + key + params[key], fullUrl);
  const expected = createHmac("sha1", authToken).update(data, "utf8").digest("base64");
  return expected === signatureHeader;
}

import { TWILIO_API_BASE, twilioRequest, getAccountInfo as sharedGetAccountInfo, type TwilioRequestError } from "@/lib/twilio/httpClient";
import type { SmsSendParams, SmsSendResult } from "@/lib/notifications/sms/sms.types";

// Twilio Programmable SMS — https://www.twilio.com/docs/sms/send-messages
//
// Unlike the WhatsApp channel (src/lib/whatsapp/twilioApi.ts), plain SMS has
// no Content Template/ContentSid/24-hour-session-window concept at the
// Twilio API level — every send is just a `Body` string to a `To` number
// from a `From` number, no "whatsapp:" prefix. This app still gates sends
// on an Approved SmsTemplate (see src/lib/whatsapp/events.ts) as a
// deliberate DLT-compliance checkpoint, not because Twilio's API requires it.

// ---------------------------------------------------------------------------
// Error normalization — SMS-specific Twilio error codes, same {code,
// message, retryable} contract as normalizeTwilioError/normalizeMetaError so
// the outbox processor classifies retryable-vs-terminal identically
// regardless of channel.
// ---------------------------------------------------------------------------
interface TwilioErrorBody { code?: number; message?: string; more_info?: string; status?: number }

export function normalizeTwilioSmsError(status: number, body: unknown): TwilioRequestError {
  const err = body as TwilioErrorBody | null;
  const code = err?.code;
  const rawMessage = err?.message || `Twilio API request failed (HTTP ${status}).`;

  if (code === 20003 || code === 20005) return { code: "invalid_token", message: "The Account SID or Auth Token is invalid.", retryable: false };
  if (code === 21211) return { code: "invalid_parameter", message: "The recipient's mobile number is invalid.", retryable: false };
  if (code === 21606 || code === 21612) return { code: "invalid_parameter", message: "The sender number is not valid or not owned by this account.", retryable: false };
  if (code === 21408 || code === 21610) return { code: "geo_permission_denied", message: "Sending SMS to this region isn't enabled for this account, or the recipient opted out (STOP).", retryable: false };
  if (code === 21617) return { code: "message_too_long", message: "Message body exceeds Twilio's maximum length.", retryable: false };
  if (code === 20429 || code === 429) return { code: "rate_limited", message: "Twilio's rate limit was hit for this account.", retryable: true };
  if (status >= 500) return { code: "provider_unavailable", message: "Twilio's API was temporarily unavailable.", retryable: true };
  return { code: "unknown_error", message: rawMessage, retryable: false };
}

export async function getAccountInfo(cfg: { twilioAccountSid: string }, authToken: string) {
  return sharedGetAccountInfo(cfg, authToken, normalizeTwilioSmsError);
}

export async function sendSms(cfg: { twilioAccountSid: string; senderNumber: string }, authToken: string, input: SmsSendParams): Promise<SmsSendResult> {
  const { status, json } = await twilioRequest("POST", `${TWILIO_API_BASE}/Accounts/${cfg.twilioAccountSid}/Messages.json`, cfg.twilioAccountSid, authToken, {
    From: cfg.senderNumber, To: `+${input.to}`, Body: input.body, StatusCallback: input.statusCallbackUrl,
  });
  if (status < 200 || status >= 300) { const e = normalizeTwilioSmsError(status, json); throw Object.assign(new Error(e.message), { code: e.code, retryable: e.retryable }); }
  const sid = (json as { sid?: string } | null)?.sid;
  if (!sid) throw Object.assign(new Error("Twilio accepted the request but returned no message SID."), { code: "unknown_error", retryable: false });
  return { providerMessageId: sid, raw: json };
}

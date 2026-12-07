import type { SmsConfigData } from "@/lib/settings/smsConfig";
import { sendSms as twilioSendSms, getAccountInfo } from "@/lib/notifications/sms/twilio.provider";
import type { SmsSendParams, SmsSendResult, SmsConnectionCheck } from "@/lib/notifications/sms/sms.types";

// The one entry point routes/process-outbox import — nothing outside this
// file (and twilio.provider.ts, which this wraps) ever calls Twilio
// directly, mirroring how WhatsApp routes only ever go through
// getProvider() (src/lib/whatsapp/provider.ts). Only Twilio is supported —
// unlike WhatsApp (Meta + Twilio), a provider-registry abstraction for a
// single implementation would be needless ceremony.
function statusCallbackUrl(): string | undefined {
  const base = process.env.APP_PUBLIC_URL?.trim();
  // Shared with the WhatsApp-via-Twilio webhook (src/app/api/notifications/
  // webhook/twilio/route.ts) — Twilio's SMS and WhatsApp status-callback
  // payloads are identical in shape, so one route handles both channels.
  return base ? `${base.replace(/\/$/, "")}/api/notifications/webhook/twilio` : undefined;
}

export async function sendSms(cfg: SmsConfigData, authToken: string, params: Omit<SmsSendParams, "statusCallbackUrl">): Promise<SmsSendResult> {
  return twilioSendSms({ twilioAccountSid: cfg.twilioAccountSid, senderNumber: cfg.senderNumber }, authToken, { ...params, statusCallbackUrl: statusCallbackUrl() });
}

export async function checkSmsConnection(cfg: SmsConfigData, authToken: string): Promise<SmsConnectionCheck> {
  if (!cfg.twilioAccountSid || !authToken) return { ok: false, message: "Set the Account SID and Auth Token first.", errorCode: "invalid_parameter" };
  const result = await getAccountInfo({ twilioAccountSid: cfg.twilioAccountSid }, authToken);
  if (!result.ok) return { ok: false, message: result.error.message, errorCode: result.error.code };
  return {
    ok: true,
    message: `Connected — ${result.info.friendlyName || result.info.sid} (${result.info.status}).`,
    senderNumber: cfg.senderNumber,
    verifiedName: result.info.friendlyName,
  };
}

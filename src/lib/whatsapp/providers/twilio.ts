import type { WhatsAppProvider, WhatsAppSendParams, WhatsAppSendResult, WhatsAppConnectionCheck } from "@/lib/whatsapp/provider";
import type { WhatsAppConfigData } from "@/lib/settings/whatsappConfig";
import { sendTemplateMessage, sendTextMessage, getAccountInfo, normalizeTwilioError } from "@/lib/whatsapp/twilioApi";

// Thin WhatsAppProvider adapter over twilioApi.ts's typed REST client — the
// rest of the app (events.ts, the outbox processor, test-message) only ever
// calls through this interface, never Twilio's raw payload shapes.

// Twilio's StatusCallback must be an absolute, publicly reachable URL (it's
// supplied per-send, not configured once in a dashboard the way Meta's
// webhook is). APP_PUBLIC_URL is a new env var for exactly this — if it's
// unset, sends still go through, but Twilio has nothing to call back to and
// this tenant's messages will stay at "Submitted" forever (no Sent/
// Delivered/Read/Failed updates). Set it before relying on Twilio in production.
function statusCallbackUrl(): string | undefined {
  const base = process.env.APP_PUBLIC_URL?.trim();
  return base ? `${base.replace(/\/$/, "")}/api/notifications/webhook/twilio` : undefined;
}

async function sendMessage(cfg: WhatsAppConfigData, authToken: string, params: WhatsAppSendParams): Promise<WhatsAppSendResult> {
  if (params.mode === "text") return sendTextMessage(cfg, authToken, { to: params.to, body: params.body ?? "", statusCallbackUrl: statusCallbackUrl() });
  return sendTemplateMessage(cfg, authToken, { to: params.to, contentSid: params.templateRef!, bodyParams: params.bodyParams ?? [], statusCallbackUrl: statusCallbackUrl() });
}

async function checkConnection(cfg: WhatsAppConfigData, authToken: string): Promise<WhatsAppConnectionCheck> {
  if (!cfg.twilioAccountSid || !authToken) return { ok: false, message: "Set the Account SID and Auth Token first.", errorCode: "invalid_parameter" };
  const result = await getAccountInfo(cfg, authToken);
  if (!result.ok) return { ok: false, message: result.error.message, errorCode: result.error.code };
  return {
    ok: true,
    message: `Connected — ${result.info.friendlyName || result.info.sid} (${result.info.status}).`,
    senderNumber: cfg.twilioWhatsAppFrom,
    verifiedName: result.info.friendlyName,
  };
}

export const twilioProvider: WhatsAppProvider = { name: "twilio", sendMessage, checkConnection };

export { normalizeTwilioError };

import type { WhatsAppProvider, WhatsAppSendParams, WhatsAppSendResult, WhatsAppConnectionCheck } from "@/lib/whatsapp/provider";
import type { WhatsAppConfigData } from "@/lib/settings/whatsappConfig";
import { sendTemplateMessage, sendTextMessage, getPhoneNumberInfo, normalizeMetaError } from "@/lib/whatsapp/metaGraphApi";

// Thin WhatsAppProvider adapter over metaGraphApi.ts's typed Graph API
// client — the rest of the app (events.ts, the outbox processor,
// test-message) only ever calls through this interface, never
// graph.facebook.com payload shapes directly.

async function sendMessage(cfg: WhatsAppConfigData, token: string, params: WhatsAppSendParams): Promise<WhatsAppSendResult> {
  if (params.mode === "text") return sendTextMessage(cfg, token, { to: params.to, body: params.body ?? "" });
  return sendTemplateMessage(cfg, token, { to: params.to, templateName: params.templateRef!, languageCode: params.languageCode!, bodyParams: params.bodyParams ?? [] });
}

async function checkConnection(cfg: WhatsAppConfigData, token: string): Promise<WhatsAppConnectionCheck> {
  if (!cfg.phoneNumberId || !token) return { ok: false, message: "Set the Phone Number ID and Access Token first.", errorCode: "invalid_parameter" };
  const result = await getPhoneNumberInfo(cfg, token);
  if (!result.ok) return { ok: false, message: result.error.message, errorCode: result.error.code };
  return {
    ok: true,
    message: `Connected — ${result.info.verifiedName || result.info.displayPhoneNumber || cfg.phoneNumberId}.`,
    senderNumber: result.info.displayPhoneNumber,
    phoneNumberId: result.info.id,
    verifiedName: result.info.verifiedName,
    qualityRating: result.info.qualityRating,
  };
}

export const metaProvider: WhatsAppProvider = { name: "meta", sendMessage, checkConnection };

// Re-exported so callers that need Meta-specific error classification
// (the outbox processor) don't have to import metaGraphApi.ts directly
// just for this one function.
export { normalizeMetaError };

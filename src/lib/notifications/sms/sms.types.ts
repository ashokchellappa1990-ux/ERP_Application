// Shared shapes for the SMS channel — mirrors src/lib/whatsapp/provider.ts's
// WhatsAppSendParams/WhatsAppConnectionCheck minus the WhatsApp-only fields
// (no templateRef/languageCode — plain Twilio SMS has no Content Template/
// ContentSid concept, every send is just a body string).
export interface SmsSendParams {
  to: string; // E.164 digits, no leading "+"
  body: string;
  statusCallbackUrl?: string;
}
// Note: a per-template "Sender ID" (DLT alphanumeric header) is NOT passed
// per-send — Twilio sources it from the account's own Messaging Service
// configuration, not a request parameter. The SmsTemplate.senderId field is
// record-keeping only (see events.ts/SmsTemplate's doc comments).
export interface SmsSendResult { providerMessageId: string; raw: unknown }

export interface SmsConnectionCheck {
  ok: boolean;
  message: string;
  senderNumber?: string;
  verifiedName?: string;
  errorCode?: string;
}

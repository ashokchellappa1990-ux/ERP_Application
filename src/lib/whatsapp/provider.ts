import type { WhatsAppConfigData } from "@/lib/settings/whatsappConfig";

/** One outbound message. The real business-event path
 * (enqueueNotificationEvent → the outbox processor) always sends a
 * business-initiated message, which WhatsApp requires to go through an
 * APPROVED template — it never sets `mode`, so it only ever exercises the
 * `"template"` branch below. `bodyParams` are the ordered values for the
 * template's {{1}}..{{n}} body placeholders; `renderedBody` is kept for
 * display/audit only (Notification Logs) and is never sent to the
 * provider. `templateRef` is whichever identifier the ACTIVE provider
 * needs to find its own approved template — Meta's template name for
 * Meta, Twilio's Content Template SID for Twilio; each adapter knows which.
 *
 * `mode: "text"` is a second, admin-only path used solely by "Send Test
 * Message" when the admin picks "Free Text" — it sends `body` as a plain
 * message with no template at all. WhatsApp only accepts this within an
 * open 24-hour customer-service session window (e.g. right after the
 * recipient joined a Twilio Sandbox or messaged the test number) — it is
 * never used by the business-event engine. */
export interface WhatsAppSendParams {
  to: string; // E.164 digits, no leading "+"
  mode?: "template" | "text"; // default "template"
  templateRef?: string; // required when mode is "template"
  languageCode?: string; // required when mode is "template"
  bodyParams?: string[];
  body?: string; // required when mode is "text"
  renderedBody?: string;
}
export interface WhatsAppSendResult { providerMessageId: string; raw: unknown }

/** Sanitized result for "Test Connection" — credential validation is
 * explicitly separate from message delivery (spec: don't claim a valid
 * connection just because fields are populated). `errorCode` is one of
 * normalizeMetaError's internal codes, not a raw provider error. */
export interface WhatsAppConnectionCheck {
  ok: boolean;
  message: string;
  senderNumber?: string;
  phoneNumberId?: string;
  verifiedName?: string;
  qualityRating?: string;
  errorCode?: string;
}

/** Everything a WhatsApp sender needs from a provider — implement this once
 * per provider (meta.ts and twilio.ts) and nothing else in the app touches
 * provider-specific payloads. getProvider() below is the only
 * lookup point. Inbound webhook handling is NOT part of this interface —
 * each provider's webhook shape (per-tenant vs. app-level signing, how a
 * call correlates to a tenant) differs enough that it isn't a useful
 * abstraction; it lives directly in that provider's own webhook route
 * (src/app/api/notifications/webhook/meta/route.ts calls
 * src/lib/whatsapp/metaGraphApi.ts directly). */
export interface WhatsAppProvider {
  readonly name: string;
  /** Round-trips to the provider and throws on any non-2xx / network error —
   * callers (outbox processor, test-message) classify the thrown error
   * themselves (permanent vs. temporary) rather than this layer deciding. */
  sendMessage(cfg: WhatsAppConfigData, apiKey: string, params: WhatsAppSendParams): Promise<WhatsAppSendResult>;
  /** A cheap, side-effect-free call to confirm the credentials are accepted
   * and retrieve sender-number info (used by "Test Connection" — does not
   * send a message). */
  checkConnection(cfg: WhatsAppConfigData, apiKey: string): Promise<WhatsAppConnectionCheck>;
}

import { metaProvider } from "@/lib/whatsapp/providers/meta";
import { twilioProvider } from "@/lib/whatsapp/providers/twilio";

const PROVIDERS: Record<string, WhatsAppProvider> = { meta: metaProvider, twilio: twilioProvider };

export function getProvider(name: string): WhatsAppProvider {
  const p = PROVIDERS[name];
  if (!p) throw new Error(`Unknown WhatsApp provider "${name}".`);
  return p;
}

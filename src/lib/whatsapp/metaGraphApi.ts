import { createHmac, timingSafeEqual } from "crypto";
import type { WhatsAppConfigData } from "@/lib/settings/whatsappConfig";

// Meta WhatsApp Cloud API client — https://developers.facebook.com/docs/whatsapp/cloud-api/overview
//
// One shared Meta Developer App serves every tenant on this platform (App
// ID/App Secret/Webhook Verify Token are env vars, below); each tenant's
// own WABA ID/Phone Number ID/Access Token live encrypted in
// WhatsAppConfiguration (see src/lib/settings/whatsappConfig.ts). Every
// function here is a real, documented Graph API call — none of this is
// simulated. Never logs a token, app secret, or full Authorization header.

/** Confirm against developers.facebook.com before going live — Meta
 * deprecates old Graph API versions on a rolling ~2-year schedule, so this
 * default will eventually be stale; it is read from an env var specifically
 * so bumping it never needs a code change. */
const FALLBACK_GRAPH_API_VERSION = "v23.0";
const GRAPH_BASE = "https://graph.facebook.com";

export function getGraphApiVersion(): string {
  return process.env.META_WHATSAPP_GRAPH_API_VERSION?.trim() || FALLBACK_GRAPH_API_VERSION;
}

function graphUrl(path: string, query?: Record<string, string>): string {
  const url = new URL(`${GRAPH_BASE}/${getGraphApiVersion()}${path}`);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
  return url.toString();
}

async function graphRequest(method: "GET" | "POST", url: string, token: string, body?: Record<string, unknown>): Promise<{ status: number; json: unknown }> {
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json: unknown = null;
  try { json = await res.json(); } catch { /* empty/non-JSON body */ }
  return { status: res.status, json };
}

// ---------------------------------------------------------------------------
// Error normalization — maps Graph API's { error: { code, error_subcode,
// message, type } } shape to a safe internal code the outbox processor
// classifies retryable-vs-terminal from, instead of pattern-matching a raw
// provider message string.
// ---------------------------------------------------------------------------
export interface NormalizedMetaError { code: string; message: string; retryable: boolean }

interface MetaErrorBody { error?: { message?: string; type?: string; code?: number; error_subcode?: number; fbtrace_id?: string } }

export function normalizeMetaError(status: number, body: unknown): NormalizedMetaError {
  const err = (body as MetaErrorBody | null)?.error;
  const code = err?.code;
  const subcode = err?.error_subcode;
  const rawMessage = err?.message || `Meta API request failed (HTTP ${status}).`;

  if (code === 190) return { code: "invalid_token", message: "The access token is invalid or has expired.", retryable: false };
  if (code === 10 || (code && code >= 200 && code < 300)) return { code: "insufficient_permission", message: "The access token is missing a required permission for this WABA/phone number.", retryable: false };
  if (code === 100 && (subcode === 33 || subcode === 2593008)) return { code: "invalid_parameter", message: "The WABA ID or Phone Number ID is invalid or not accessible with this token.", retryable: false };
  if (code === 100) return { code: "invalid_parameter", message: rawMessage, retryable: false };
  if (code === 131026 || code === 131047) return { code: "messaging_window_closed", message: "This recipient is outside the 24-hour customer service window and has no approved template route open.", retryable: false };
  if (code === 132000 || code === 132001 || code === 132005 || code === 132012 || code === 132016) return { code: "template_not_approved", message: "The template is not approved, paused, or its parameters don't match what Meta has on file.", retryable: false };
  if (code === 131056 || code === 131048) return { code: "rate_limited", message: "Meta's messaging rate/spam limit was hit for this number.", retryable: true };
  if (code === 131042) return { code: "payment_issue", message: "There is a billing/payment problem on the WhatsApp Business Account.", retryable: false };
  if (status >= 500 || status === 429) return { code: "provider_unavailable", message: "Meta's API was temporarily unavailable.", retryable: true };
  return { code: "unknown_error", message: rawMessage, retryable: false };
}

// ---------------------------------------------------------------------------
// Sender number / connection check
// GET /{PHONE_NUMBER_ID}?fields=id,display_phone_number,verified_name,quality_rating,code_verification_status
// Read-only, side-effect-free — the correct "Test Connection" call: it both
// validates the token and retrieves sender-number info in one request.
// ---------------------------------------------------------------------------
export interface PhoneNumberInfo { id: string; displayPhoneNumber: string; verifiedName: string; qualityRating: string; codeVerificationStatus: string }

export async function getPhoneNumberInfo(cfg: WhatsAppConfigData, token: string): Promise<{ ok: true; info: PhoneNumberInfo } | { ok: false; error: NormalizedMetaError }> {
  if (!cfg.phoneNumberId) return { ok: false, error: { code: "invalid_parameter", message: "Phone Number ID is not set.", retryable: false } };
  const url = graphUrl(`/${cfg.phoneNumberId}`, { fields: "id,display_phone_number,verified_name,quality_rating,code_verification_status" });
  const { status, json } = await graphRequest("GET", url, token);
  if (status < 200 || status >= 300) return { ok: false, error: normalizeMetaError(status, json) };
  const j = json as Partial<{ id: string; display_phone_number: string; verified_name: string; quality_rating: string; code_verification_status: string }>;
  return { ok: true, info: { id: j.id ?? cfg.phoneNumberId, displayPhoneNumber: j.display_phone_number ?? "", verifiedName: j.verified_name ?? "", qualityRating: j.quality_rating ?? "", codeVerificationStatus: j.code_verification_status ?? "" } };
}

// ---------------------------------------------------------------------------
// Sending — POST /{PHONE_NUMBER_ID}/messages
// ---------------------------------------------------------------------------
export interface SendTemplateInput { to: string; templateName: string; languageCode: string; bodyParams: string[] }
export interface SendResult { providerMessageId: string; raw: unknown }

export async function sendTemplateMessage(cfg: WhatsAppConfigData, token: string, input: SendTemplateInput): Promise<SendResult> {
  const url = graphUrl(`/${cfg.phoneNumberId}/messages`);
  const body = {
    messaging_product: "whatsapp",
    to: input.to,
    type: "template",
    template: {
      name: input.templateName,
      language: { code: input.languageCode },
      components: input.bodyParams.length ? [{ type: "body", parameters: input.bodyParams.map((text) => ({ type: "text", text })) }] : [],
    },
  };
  const { status, json } = await graphRequest("POST", url, token, body);
  if (status < 200 || status >= 300) { const e = normalizeMetaError(status, json); throw Object.assign(new Error(e.message), { code: e.code, retryable: e.retryable }); }
  const messageId = (json as { messages?: { id?: string }[] } | null)?.messages?.[0]?.id;
  if (!messageId) throw Object.assign(new Error("Meta accepted the request but returned no message id."), { code: "unknown_error", retryable: false });
  return { providerMessageId: messageId, raw: json };
}

/** Implemented for completeness/the within-session-window case (spec §4).
 * NOT used by the business-event send path — every event this app fires
 * (Sales Invoice Posted, Purchase Bill Posted, …) is business-initiated and
 * must use an approved template; free text is only legal as a reply inside
 * an existing 24-hour customer-service window, which this app has no
 * reliable way to track. */
export async function sendTextMessage(cfg: WhatsAppConfigData, token: string, input: { to: string; body: string }): Promise<SendResult> {
  const url = graphUrl(`/${cfg.phoneNumberId}/messages`);
  const { status, json } = await graphRequest("POST", url, token, { messaging_product: "whatsapp", to: input.to, type: "text", text: { body: input.body } });
  if (status < 200 || status >= 300) { const e = normalizeMetaError(status, json); throw Object.assign(new Error(e.message), { code: e.code, retryable: e.retryable }); }
  const messageId = (json as { messages?: { id?: string }[] } | null)?.messages?.[0]?.id;
  if (!messageId) throw Object.assign(new Error("Meta accepted the request but returned no message id."), { code: "unknown_error", retryable: false });
  return { providerMessageId: messageId, raw: json };
}

/** Link-based document/header send (spec §4's "supported document/header
 * message") — Meta accepts a publicly reachable URL directly; no media
 * upload step is required. */
export async function sendDocumentMessage(cfg: WhatsAppConfigData, token: string, input: { to: string; documentUrl: string; filename?: string; caption?: string }): Promise<SendResult> {
  const url = graphUrl(`/${cfg.phoneNumberId}/messages`);
  const { status, json } = await graphRequest("POST", url, token, { messaging_product: "whatsapp", to: input.to, type: "document", document: { link: input.documentUrl, filename: input.filename, caption: input.caption } });
  if (status < 200 || status >= 300) { const e = normalizeMetaError(status, json); throw Object.assign(new Error(e.message), { code: e.code, retryable: e.retryable }); }
  const messageId = (json as { messages?: { id?: string }[] } | null)?.messages?.[0]?.id;
  if (!messageId) throw Object.assign(new Error("Meta accepted the request but returned no message id."), { code: "unknown_error", retryable: false });
  return { providerMessageId: messageId, raw: json };
}

// ---------------------------------------------------------------------------
// Template submission + status sync — POST/GET /{WABA_ID}/message_templates
// ---------------------------------------------------------------------------
export interface TemplateComponent { type: "HEADER" | "BODY" | "FOOTER" | "BUTTONS"; format?: "TEXT"; text?: string; buttons?: unknown[] }
export interface SubmitTemplateInput { name: string; languageCode: string; category: "UTILITY" | "MARKETING" | "AUTHENTICATION"; components: TemplateComponent[] }

export async function submitTemplate(cfg: WhatsAppConfigData, token: string, input: SubmitTemplateInput): Promise<{ ok: true; metaTemplateId: string } | { ok: false; error: NormalizedMetaError }> {
  if (!cfg.wabaId) return { ok: false, error: { code: "invalid_parameter", message: "WABA ID is not set.", retryable: false } };
  const url = graphUrl(`/${cfg.wabaId}/message_templates`);
  const { status, json } = await graphRequest("POST", url, token, { name: input.name, language: input.languageCode, category: input.category, components: input.components });
  if (status < 200 || status >= 300) return { ok: false, error: normalizeMetaError(status, json) };
  const id = (json as { id?: string } | null)?.id;
  if (!id) return { ok: false, error: { code: "unknown_error", message: "Meta accepted the submission but returned no template id.", retryable: false } };
  return { ok: true, metaTemplateId: id };
}

const META_TEMPLATE_STATUS_MAP: Record<string, string> = {
  APPROVED: "Approved", PENDING: "Pending", REJECTED: "Rejected", PAUSED: "Paused", DISABLED: "Disabled",
  IN_APPEAL: "Pending", PENDING_DELETION: "Disabled",
};

export async function syncTemplateStatus(cfg: WhatsAppConfigData, token: string, metaTemplateName: string): Promise<{ ok: true; approvalStatus: string; rejectionReason: string | null; metaTemplateId: string | null } | { ok: false; error: NormalizedMetaError }> {
  if (!cfg.wabaId) return { ok: false, error: { code: "invalid_parameter", message: "WABA ID is not set.", retryable: false } };
  const url = graphUrl(`/${cfg.wabaId}/message_templates`, { name: metaTemplateName });
  const { status, json } = await graphRequest("GET", url, token);
  if (status < 200 || status >= 300) return { ok: false, error: normalizeMetaError(status, json) };
  const row = (json as { data?: { id?: string; status?: string; rejected_reason?: string }[] } | null)?.data?.[0];
  if (!row) return { ok: false, error: { code: "invalid_parameter", message: `No template named "${metaTemplateName}" found on this WABA.`, retryable: false } };
  return { ok: true, approvalStatus: META_TEMPLATE_STATUS_MAP[row.status ?? ""] ?? "Pending", rejectionReason: row.rejected_reason || null, metaTemplateId: row.id ?? null };
}

// ---------------------------------------------------------------------------
// Webhook signature verification — app-level (ONE shared Meta App), not
// per-tenant. HMAC-SHA256 of the raw body using the App Secret, compared to
// the X-Hub-Signature-256 header. Must be checked against the RAW body
// (before JSON.parse) — Meta's documented procedure.
// ---------------------------------------------------------------------------
export function verifyAppSecretSignature(appSecret: string, rawBody: string, signatureHeader: string | null): boolean {
  if (!appSecret || !signatureHeader?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex");
  const provided = signatureHeader.slice("sha256=".length);
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(provided, "hex");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

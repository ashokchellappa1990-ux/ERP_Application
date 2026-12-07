/**
 * Reversible encryption-at-rest for integration secrets (the WhatsApp Meta/
 * Twilio credentials, and the Twilio SMS Auth Token — see
 * src/lib/settings/smsConfig.ts) that have to be sent back out to a
 * provider API, unlike a password hash. The env var name is a historical
 * artifact of this module's first use (WhatsApp); the derived key is a
 * generic symmetric secret, equally valid for any integration credential —
 * reused as-is for SMS rather than introducing a second key/env var. No
 * encryption/secret-storage convention existed
 * anywhere else in this codebase before this — every other "API key" field
 * in Settings is plaintext JSON (see src/lib/settings/notificationConfig.ts,
 * dispatchConfig.ts, etc.); this module sets the precedent going forward.
 *
 * AES-256-GCM via Node's built-in `crypto` — no new dependency. The app-wide
 * key comes from WHATSAPP_CREDENTIALS_KEY (any string; run through scrypt
 * with a fixed, app-specific salt to always derive exactly 32 bytes — this
 * is a single symmetric key wrapping other symmetric secrets, not a
 * password-verification scheme, so a fixed salt here is an accepted
 * simplification, not a password-hashing anti-pattern). Never logged, never
 * returned by a GET endpoint — callers should only ever expose
 * maskSecret(plain) to the client.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "crypto";

const SALT = "one-erp-pos:whatsapp-credentials:v1"; // fixed, app-specific — not a per-secret salt
let cachedKey: Buffer | null = null;

function getKey(): Buffer {
  if (cachedKey) return cachedKey;
  const secret = process.env.WHATSAPP_CREDENTIALS_KEY;
  if (!secret) throw new Error("WHATSAPP_CREDENTIALS_KEY is not set — cannot encrypt/decrypt WhatsApp credentials.");
  cachedKey = scryptSync(secret, SALT, 32);
  return cachedKey;
}

/** `iv:authTag:ciphertext`, all base64 — one self-contained string to store in a JSON config blob. */
export function encryptSecret(plain: string): string {
  const iv = randomBytes(12); // GCM standard nonce size
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString("base64")}:${authTag.toString("base64")}:${ciphertext.toString("base64")}`;
}

export function decryptSecret(packed: string): string {
  const [ivB64, tagB64, ctB64] = packed.split(":");
  if (!ivB64 || !tagB64 || !ctB64) throw new Error("Malformed encrypted secret.");
  const decipher = createDecipheriv("aes-256-gcm", getKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]);
  return plain.toString("utf8");
}

/** Last 4 characters only — what Settings GET/UI ever sees of a real secret. */
export function last4(plain: string): string {
  return plain.length <= 4 ? plain : plain.slice(-4);
}

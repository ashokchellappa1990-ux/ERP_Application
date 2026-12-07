/**
 * Normalize a stored phone number into the digits-only E.164 form Gupshup's
 * API expects (no leading "+"). Deliberately does NOT blindly prefix +91 —
 * only a number that is exactly 10 digits gets `defaultCountryCode` applied,
 * and that's an explicit admin setting (Settings → Notification → WhatsApp
 * Integration), not a hardcoded guess. Anything that doesn't resolve to a
 * plausible 8-15 digit number is rejected (null), not silently mangled.
 */
export function normalizePhone(raw: string | null | undefined, defaultCountryCode: string): string | null {
  if (!raw) return null;
  const hadPlus = raw.trim().startsWith("+");
  const digits = raw.replace(/[^0-9]/g, "");
  if (!digits) return null;

  if (hadPlus || digits.length > 10) {
    // Already carries (or claims to carry) a country code — trust it as-is,
    // just drop formatting. 8-15 digits covers the real-world E.164 range.
    return digits.length >= 8 && digits.length <= 15 ? digits : null;
  }
  if (digits.length === 10) {
    const cc = defaultCountryCode.replace(/[^0-9]/g, "");
    if (!cc) return null; // no default configured — refuse to guess
    return `${cc}${digits}`;
  }
  return null; // too short to be a real mobile number
}

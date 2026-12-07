// The VAPID PUBLIC key and SUBJECT are committed here deliberately — they
// are NOT secrets. A public key is safe to expose by design (the browser
// needs it client-side to call PushManager.subscribe() — see
// src/lib/push/pushClient.ts), and VAPID_SUBJECT is just a contact
// address push services may use, not a credential. Committing them means
// Amplify only needs ONE real secret configured (VAPID_PRIVATE_KEY in
// amplify.yml's env whitelist), instead of four. An env var of the same
// name still overrides these defaults if one is ever set (see
// src/lib/push/webpush.ts / pushClient.ts), so rotating the public key
// later doesn't require a code change either — this is just the fallback.
//
// VAPID_PUBLIC_KEY_DEFAULT was generated locally with Node's own `crypto`
// (createECDH) in the same raw-point format the `web-push` package's own
// generateVAPIDKeys() produces.
export const VAPID_PUBLIC_KEY_DEFAULT = "BJNsWL8EBMu_O93umHGYlR8x_UZg3OKxJWfEYxzxqvUU-WL-GYNLz3DE0Gq11cxyhaGmJfcvhHyXr3ZISaIzzqE";
export const VAPID_SUBJECT_DEFAULT = "mailto:REPLACE_WITH_REAL_CONTACT_EMAIL";

// Dev-only convenience. POST /api/notifications/process-outbox is what
// actually SENDS a queued push/SMS/WhatsApp message — see that route's own
// comment: it's deliberately NOT called from inside the app (serverless
// SSR has no in-process background worker), it's meant to be hit by an
// external scheduler (AWS EventBridge Scheduler / cron-job.org in
// production). Locally, nothing was ever calling it, so outbox rows just
// sat "Pending" forever — the in-app bell shows them fine (it reads the
// table directly), but no real push/SMS/WhatsApp message is ever sent.
// This script is the local-dev stand-in: run it in its own terminal
// alongside `npm run dev` so push/SMS/WhatsApp actually deliver while testing.
//   node --env-file=.env scripts/dev-outbox-poller.mjs
const APP_URL = (process.env.DEV_APP_URL || "http://localhost:3000").replace(/\/$/, "");
const KEY = process.env.WHATSAPP_OUTBOX_KEY;
if (!KEY) { console.error("WHATSAPP_OUTBOX_KEY is not set in the environment — see .env"); process.exit(1); }

async function tick() {
  try {
    const res = await fetch(`${APP_URL}/api/notifications/process-outbox`, { method: "POST", headers: { "x-outbox-key": KEY } });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { console.error(`[outbox] HTTP ${res.status}:`, j); return; }
    if (j.processed) console.log(`[outbox] ${new Date().toLocaleTimeString()} — processed ${j.processed} (sent ${j.sent}, failed ${j.failed}, retried ${j.retried})`);
  } catch (e) {
    console.error("[outbox] poll failed:", e.message);
  }
}
console.log(`[outbox] polling ${APP_URL}/api/notifications/process-outbox every 15s — Ctrl+C to stop`);
tick();
setInterval(tick, 15_000);

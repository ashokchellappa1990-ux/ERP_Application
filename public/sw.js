// Minimal Web Push service worker (PWA Phase 1) — deliberately NOT a full
// offline-caching worker (no precaching, no cache storage). See
// src/lib/push/webpush.ts for what sends the payload this listens for, and
// next.config.mjs for why this file must be served with Cache-Control:
// no-cache (a stale cached service worker never picks up updates to this
// logic).
//
// No fetch handler — deliberately. One was added earlier on the theory
// that some Chromium-based browsers' installability check requires a
// fetch listener to exist; that turned out to be unnecessary (Install
// worked fine without it) and a naive event.respondWith(fetch(event.request))
// version actively broke every page navigation (fetch() can't replay a
// "navigate"-mode request — confirmed via the service worker's own
// DevTools console). A no-op listener avoided the breakage but Edge/Chrome
// themselves flag a no-op fetch handler as pure overhead with no benefit,
// so it's removed entirely rather than kept as empty dead weight.

// Without this, a NEW sw.js sits "waiting" until every open tab on this
// origin is closed — editing this file would otherwise appear to do
// nothing for anyone who already had an older version installed (exactly
// what happened testing the fetch handler above). skipWaiting + claim
// makes every update take effect on the very next load instead.
self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  console.log("[sw] push event received, has data:", !!event.data);
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
    console.log("[sw] push payload:", data);
  } catch (e) {
    console.error("[sw] push payload was not valid JSON:", e);
  }
  const title = data.title || "Notification";
  const options = {
    body: data.body || "",
    icon: "/icon.png",
    badge: "/icon.png",
    data: { url: data.url || "/" },
  };
  event.waitUntil(
    self.registration.showNotification(title, options)
      .then(() => console.log("[sw] showNotification resolved OK"))
      .catch((err) => console.error("[sw] showNotification FAILED:", err)),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || "/";
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then((list) => {
      const existing = list.find((c) => new URL(c.url).pathname === url);
      if (existing) return existing.focus();
      return clients.openWindow(url);
    }),
  );
});

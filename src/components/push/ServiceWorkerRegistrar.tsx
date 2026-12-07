"use client";

import { useEffect } from "react";
import { initInstallPromptCapture } from "@/lib/push/installPromptStore";

/** Silently registers the service worker (public/sw.js) once a staff
 * member is signed in — no permission prompt here, that's a separate,
 * explicit action (see src/lib/push/pushClient.ts's subscribeToPush,
 * wired to a button in Settings → Push Notifications). Registering early
 * just means the worker is already installed and ready by the time
 * someone clicks that button. Also arms the global "beforeinstallprompt"
 * capture (installPromptStore.ts) here, not on the Push Notifications
 * page itself — that event fires once, early, often before the user has
 * navigated to that page, so this needs to run from the very first
 * authenticated page load (this component is mounted in
 * src/app/(app)/layout.tsx) or it's missed entirely. Renders nothing. */
export function ServiceWorkerRegistrar() {
  useEffect(() => {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js").catch(() => {});
    }
    initInstallPromptCapture();
  }, []);
  return null;
}

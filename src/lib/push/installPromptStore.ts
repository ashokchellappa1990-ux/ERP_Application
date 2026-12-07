"use client";

// Chrome/Edge fire `beforeinstallprompt` once, early in a page's lifecycle
// — often before the user has ever navigated to Settings → Push
// Notifications, which is where the "Install App" button actually lives.
// A listener attached only inside that page's own component would miss it
// every time. This module-level singleton is initialized once from
// src/components/push/ServiceWorkerRegistrar.tsx (mounted globally in
// src/app/(app)/layout.tsx, so it's live from the very first authenticated
// page load) and captures the event regardless of which page is open;
// useInstallPrompt() (src/lib/push/useInstallPrompt.ts) just reads
// whatever this store already has whenever that page is later visited.
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredEvent: BeforeInstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((l) => l());

export function subscribeInstallPrompt(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
export function getDeferredInstallEvent(): BeforeInstallPromptEvent | null {
  return deferredEvent;
}
export function clearDeferredInstallEvent(): void {
  deferredEvent = null;
  notify();
}

export function initInstallPromptCapture(): void {
  if (typeof window === "undefined") return;
  const w = window as unknown as { __installPromptCaptureInit?: boolean };
  if (w.__installPromptCaptureInit) return; // guard against re-init on remount
  w.__installPromptCaptureInit = true;

  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredEvent = e as BeforeInstallPromptEvent;
    notify();
  });
  window.addEventListener("appinstalled", () => clearDeferredInstallEvent());
}

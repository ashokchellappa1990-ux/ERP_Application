"use client";

// Browser-only Web Push helpers — the client half of src/lib/push/webpush.ts
// (server-only, sends; this file never runs server-side). Kept separate
// from the service-worker-registration mount (src/components/push/
// ServiceWorkerRegistrar.tsx) so registering the SW (silent, always done)
// and requesting notification permission (an explicit user action, never
// an auto-popup) stay independently triggerable.

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}

export function pushSupported(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window;
}

export async function subscribeToPush(): Promise<{ ok: boolean; message: string }> {
  if (!pushSupported()) return { ok: false, message: "This browser doesn't support push notifications." };
  const vapidKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  if (!vapidKey) return { ok: false, message: "Push notifications aren't configured on this server yet." };

  const permission = await Notification.requestPermission();
  if (permission !== "granted") return { ok: false, message: "Notification permission was not granted." };

  const registration = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(vapidKey),
  });

  const res = await fetch("/api/push/subscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(subscription.toJSON()) });
  const j = await res.json().catch(() => ({}));
  return { ok: !!j.ok, message: j.message || (j.ok ? "Enabled." : "Could not enable push notifications.") };
}

export async function unsubscribeFromPush(endpoint?: string): Promise<{ ok: boolean; message: string }> {
  if (!pushSupported()) return { ok: false, message: "This browser doesn't support push notifications." };
  const registration = await navigator.serviceWorker.getRegistration("/sw.js");
  const subscription = await registration?.pushManager.getSubscription();
  const targetEndpoint = endpoint ?? subscription?.endpoint;
  if (subscription) await subscription.unsubscribe();
  if (!targetEndpoint) return { ok: true, message: "Nothing to disable on this device." };

  const res = await fetch("/api/push/unsubscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: targetEndpoint }) });
  const j = await res.json().catch(() => ({}));
  return { ok: !!j.ok, message: j.message || "Push notifications disabled on this device." };
}

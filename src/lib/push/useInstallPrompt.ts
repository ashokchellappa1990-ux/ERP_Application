"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { subscribeInstallPrompt, getDeferredInstallEvent, clearDeferredInstallEvent } from "@/lib/push/installPromptStore";

// Reads the install-prompt event from the global capture store (see
// installPromptStore.ts's doc comment for why capturing can't live here —
// beforeinstallprompt fires before this specific page is ever visited).
// Safari (desktop or iOS) never fires that event at all; `canInstall` just
// stays false there, and the caller should fall back to manual
// instructions (Share → Add to Home Screen).
export function useInstallPrompt() {
  const deferred = useSyncExternalStore(subscribeInstallPrompt, getDeferredInstallEvent, () => null);
  const [isStandalone, setIsStandalone] = useState(false);

  useEffect(() => {
    const standaloneQuery = window.matchMedia("(display-mode: standalone)");
    const checkStandalone = () => setIsStandalone(standaloneQuery.matches || (navigator as unknown as { standalone?: boolean }).standalone === true);
    checkStandalone();
    standaloneQuery.addEventListener("change", checkStandalone);
    return () => standaloneQuery.removeEventListener("change", checkStandalone);
  }, []);

  async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
    if (!deferred) return "unavailable";
    await deferred.prompt();
    const { outcome } = await deferred.userChoice;
    clearDeferredInstallEvent(); // a captured prompt event can only be used once
    return outcome;
  }

  return { canInstall: !!deferred, isStandalone, promptInstall };
}

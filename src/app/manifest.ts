import type { MetadataRoute } from "next";
import { DEFAULT_PRODUCT_NAME } from "@/lib/brand";

// Next 14's native file-convention manifest — auto-served at
// /manifest.webmanifest, linked automatically into <head> (no manual
// <link rel="manifest"> needed). theme_color/background_color reuse the
// same "#4338CA" already set as src/app/layout.tsx's viewport.themeColor.
// icon-192/icon-512.png were generated from public/logo.png via
// PowerShell's built-in System.Drawing (no new npm dependency) — the
// standard pair Chrome/Edge/Android installability checks look for.
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: `${DEFAULT_PRODUCT_NAME} — Enterprise Retail ERP & POS`,
    short_name: DEFAULT_PRODUCT_NAME,
    start_url: "/dashboard",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#4338CA",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
}

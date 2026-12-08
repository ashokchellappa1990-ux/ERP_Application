/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // No .eslintrc/eslint.config exists in this repo — Next's build was still
  // running its bundled default lint ruleset as part of the combined
  // "Linting and checking validity of types" build step, adding real memory
  // pressure for no actual enforced rule set. `npm run lint` stays available
  // to run by hand; this only skips the redundant pass during `next build`.
  eslint: { ignoreDuringBuilds: true },
  // Keep native/heavy Node-only packages out of the webpack bundle — they run
  // only in Node (route handlers / server components), never in the browser.
  // This project is on Next.js 14, where this option is still under
  // `experimental` (it only became a stable top-level `serverExternalPackages`
  // key in Next.js 15 — using the top-level key on 14 just silently no-ops
  // with a config warning, which is what was happening here).
  experimental: {
    serverComponentsExternalPackages: ["@prisma/client", "@prisma/adapter-mariadb", "mariadb", "pdf-parse", "pdfjs-dist"],
  },
  // Dev server only (no-op in production/`next build`). Next's default dev
  // compiler disposes a page's compiled bundle after just 60 seconds of no
  // activity — so coming back after being idle for a few minutes meant EVERY
  // page paid its first-visit compile cost again, not just the one you
  // clicked. Keeping pages compiled for an hour (and more of them buffered at
  // once) means a normal work session never hits this, while still letting
  // Next release memory for pages genuinely abandoned for the day.
  onDemandEntries: { maxInactiveAge: 60 * 60 * 1000, pagesBufferLength: 10 },
  // A service worker must never be cached aggressively, or an update to
  // public/sw.js (push/notificationclick logic) never reaches an already-
  // installed PWA — the browser only re-checks for a new worker file when
  // this response isn't served stale from cache.
  async headers() {
    return [
      { source: "/sw.js", headers: [{ key: "Cache-Control", value: "no-cache, no-store, must-revalidate" }] },
    ];
  },
};

export default nextConfig;

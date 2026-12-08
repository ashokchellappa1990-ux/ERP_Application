import { PrismaClient } from "@prisma/client";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";

// Prisma 7 requires a driver adapter for direct connections. The MariaDB adapter
// also drives MySQL. Next.js loads .env automatically, so these vars are
// available server-side. allowPublicKeyRetrieval lets the mariadb driver complete
// MySQL 8's caching_sha2_password handshake over a local (non-TLS) connection.
const adapter = new PrismaMariaDb({
  host: process.env.DB_SERVER ?? "localhost",
  port: Number(process.env.DB_PORT ?? 3306),
  database: process.env.DB_NAME ?? "onepos",
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  // Kept modest in production: on serverless (Vercel/Amplify), every concurrent
  // invocation/cold start opens its own pool, so this multiplies by however many
  // lambda instances are warm at once against a small RDS instance's
  // max_connections (60 on db.t4g.micro) — so this can't just be raised freely.
  // But a limit of 2 was tighter than any single request here can actually use:
  // several routes (e.g. the gate-entry list) fan out 3-6 queries per
  // Promise.all batch, so even ONE request's own internal concurrency
  // exhausted a pool of 2 and stalled for the full 10s pool-acquire timeout —
  // confirmed in production logs ("pool connections: active=2 idle=0 limit=2")
  // with no other traffic in flight. 5 clears that self-inflicted bottleneck
  // while still keeping total connections (5 × a handful of concurrent lambdas)
  // well under the RDS ceiling. Local dev is a single long-lived process (one
  // pool, never multiplied across lambdas), so it can afford to stay higher.
  // idleTimeout: how long an unused pooled connection stays open.
  // Production (Amplify/Lambda SSR): kept short — a frozen Lambda container
  // can't proactively close or refresh its own connections, and many
  // concurrent containers each holding connections open would risk
  // exhausting RDS's connection ceiling (same reasoning as connectionLimit
  // above). Local dev is a single long-lived process, so a short idleTimeout
  // there is pure cost with no corresponding benefit: every pause longer than
  // the timeout between clicks forces the next request to pay a fresh
  // TCP+TLS+MySQL-auth handshake (measured up to ~2.6s to this RDS instance)
  // instead of reusing a warm connection — directly adding to perceived
  // page/submit latency. 10 minutes keeps dev connections warm through normal
  // UI pauses while still releasing them once a user has gone away.
  connectionLimit: process.env.NODE_ENV === "production" ? 5 : 10,
  idleTimeout: process.env.NODE_ENV === "production" ? 15 : 600,
  // Enables TCP keep-alive on pooled connections (idle ones start sending
  // probes after this many ms of silence). Without this, a VPN/router's NAT
  // table can silently drop an idle connection well before idleTimeout above
  // ever fires — Prisma's pool still thinks it's healthy, so the next query
  // pays the cost of discovering it's dead before opening a fresh one. The
  // periodic probes keep the NAT mapping alive so that never happens.
  keepAliveDelay: 30_000,
  allowPublicKeyRetrieval: true,
});

// Reuse one PrismaClient across hot reloads in dev (Next.js re-evaluates modules),
// otherwise every reload opens a new connection pool and exhausts the server.
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient; perfQueryLogAttached?: boolean };

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === "development"
      ? ["error", "warn", { level: "query", emit: "event" }]
      : ["error"],
  });

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

// Diagnostic only (dev): surfaces exactly which query is slow and how long it
// actually took on the wire, instead of guessing from total request time.
// Set PERF_QUERY_LOG=1 to enable; silent otherwise. Remove once the current
// slow-submit investigation is done. Guarded by a global flag (not just the
// module scope) — Next.js dev re-evaluates this module on every Fast Refresh
// while reusing the SAME globalForPrisma.prisma instance, and prisma.$on()
// stacks a new listener each time without removing the old one, so the same
// query event used to fire the callback once per accumulated listener
// (hundreds of identical duplicate log lines after a session of edits).
if (process.env.NODE_ENV !== "production" && process.env.PERF_QUERY_LOG === "1" && !globalForPrisma.perfQueryLogAttached) {
  globalForPrisma.perfQueryLogAttached = true;
  // @ts-expect-error — event listening is only typed when log includes an "event" entry
  prisma.$on("query", (e: { query: string; params: string; duration: number }) => {
    if (e.duration >= 150) {
      console.log(`[perf][sql] ${e.duration}ms  ${e.query.slice(0, 180)}`);
    }
  });
}

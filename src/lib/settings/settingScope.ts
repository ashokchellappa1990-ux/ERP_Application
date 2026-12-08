import { resolveWriteScope, type ScopeUser } from "@/lib/auth/scope";

/**
 * Per-branch settings scope. Settings resolve with an override precedence:
 *   branch-specific row (branchId = active branch)
 *   → business default (branchId = null)
 *   → tenant default (businessId = null, branchId = null)
 * Writes target the active (business, branch) exactly — so editing one branch's
 * settings never touches another's; "All branches" (branchId null) is the default
 * that every branch inherits unless it has its own row.
 */
export interface SettingScope {
  tenantId: number;
  businessId: number | null;
  branchId: number | null; // null = "All branches" (business default)
}

export async function settingScope(user: ScopeUser): Promise<SettingScope> {
  const { businessId, branchId } = await resolveWriteScope(user);
  return { tenantId: user.tenantId, businessId: businessId ?? null, branchId: branchId ?? null };
}

export interface SettingWhere { tenantId: number; businessId: number | null; branchId: number | null }

/** The ordered (businessId, branchId) lookups to try for a READ, most specific first. */
export function readLookups(sc: SettingScope): SettingWhere[] {
  const ladder: { businessId: number | null; branchId: number | null }[] = [];
  if (sc.branchId != null) ladder.push({ businessId: sc.businessId, branchId: sc.branchId }); // branch-specific
  ladder.push({ businessId: sc.businessId, branchId: null }); // business default
  ladder.push({ businessId: null, branchId: null }); // tenant default
  return ladder.map((l) => ({ tenantId: sc.tenantId, ...l }));
}

/** Resolve the effective settings row for a scope via the override ladder. Pass a
 * model's findFirst as `find` — e.g. (where) => prisma.posSetting.findFirst({ where }).
 *
 * Fires every rung of the ladder CONCURRENTLY (not one-at-a-time) and picks the
 * first hit in priority order. Used to await each rung in turn, which meant up to
 * 3 sequential DB round trips per setting lookup — fine against a local DB's
 * sub-millisecond latency, but this app is run against a remote AWS RDS instance
 * (see memory: local dev points at RDS, not localhost), where each round trip
 * measured ~200-270ms. With this helper called from dozens of routes (settings
 * configs, sale creation, POS terminal guard, etc.), those serial round trips were
 * a major contributor to app-wide slowness — login, every page nav, every Vehicle
 * Gate Entry action. Running the ladder in parallel turns 3 sequential round trips
 * into the cost of 1. The extra 2 near-free indexed lookups (each table has at
 * most a handful of rows per tenant) is a trivial trade for cutting latency 3x.
 */
export async function resolveScoped<R extends { id: number }>(
  find: (where: SettingWhere) => Promise<R | null>,
  sc: SettingScope,
): Promise<R | null> {
  const results = await Promise.all(readLookups(sc).map((w) => find(w)));
  for (const r of results) { if (r) return r; }
  return null;
}

/** Picks the most-specific row out of a findMany'd batch, in the same priority
 * order resolveScoped's ladder would (branch-specific → business-default →
 * tenant-default) — but from ONE query instead of up to 3. Pass
 * `readLookups(sc)` as `ladder` and a findMany queried with
 * `OR: ladder.map(l => ({ businessId: l.businessId, branchId: l.branchId }))`
 * (plus `tenantId`). Safe because (tenantId, businessId, branchId) is unique,
 * so at most one row per ladder rung can come back. */
export function pickScoped<R extends { businessId: number | null; branchId: number | null }>(rows: R[], ladder: SettingWhere[]): R | null {
  for (const l of ladder) {
    const hit = rows.find((r) => r.businessId === l.businessId && r.branchId === l.branchId);
    if (hit) return hit;
  }
  return null;
}

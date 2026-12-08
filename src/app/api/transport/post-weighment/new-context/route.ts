import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { requirePermission } from "@/lib/auth/guard";
import { settingScope, readLookups, pickScoped } from "@/lib/settings/settingScope";
import { DEFAULT_PURCHASE_INVOICE_CONFIG } from "@/lib/settings/purchaseConfigDefaults";

const PERM = "transport.post-weighment";

// GET /api/transport/post-weighment/new-context — everything the New Second
// Weighment form needs on mount, in one round trip instead of 5 (two of them
// the full Vehicle Gate Entry LIST endpoint — heavy joins/stats meant for
// that list screen — called once per entry type just to build this
// lightweight eligibility dropdown). See
// /api/transport/pre-weighment/new-context for the identical fix on the
// First Weighment page.
export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  const [scope, sc] = await Promise.all([getActiveScope(user), settingScope(user)]);
  const masterWhere = scopeWhere(scope, { branch: true });
  const ladder = readLookups(sc);
  const ladderOr = ladder.map((l) => ({ businessId: l.businessId, branchId: l.branchId }));

  // Superset of both types' eligible statuses (Sales: Loading/Inside
  // Factory/Completed; Purchase: anything but Exited) — the finer per-type
  // filter (same rules as before) is applied in JS below, once.
  const [candidates, preRows, postRows, purchaseCfgRows] = await Promise.all([
    prisma.vehicleGateEntry.findMany({
      where: { ...masterWhere, deletedAt: null, status: { not: "Exited" } },
      orderBy: { id: "desc" }, take: 500,
      select: { id: true, gateEntryNo: true, vehicleId: true, status: true, entryType: true, customerName: true, supplierName: true, grossWeight: true, grnId: true, tareWeight: true },
    }),
    prisma.preLoadingWeighment.findMany({ where: { tenantId: user.tenantId }, select: { id: true, gateEntryId: true, tareWeight: true, grossWeight: true } }),
    prisma.postLoadingWeighment.findMany({ where: { tenantId: user.tenantId }, select: { gateEntryId: true } }),
    prisma.purchaseSetting.findMany({ where: { tenantId: sc.tenantId, OR: ladderOr } }),
  ]);

  const vehicleIds = Array.from(new Set(candidates.map((c) => c.vehicleId)));
  const vehicles = vehicleIds.length ? await prisma.vehicleMaster.findMany({ where: { id: { in: vehicleIds } }, select: { id: true, vehicleNo: true } }) : [];
  const vMap = new Map(vehicles.map((v) => [v.id, v.vehicleNo]));

  const postedGateIds = new Set(postRows.map((r) => r.gateEntryId));
  const preByGate = new Map(preRows.map((p) => [p.gateEntryId, { ...p, tareWeight: Number(p.tareWeight), grossWeight: p.grossWeight != null ? Number(p.grossWeight) : null }]));

  const shaped = candidates.map((c) => ({
    id: c.id, gateEntryNo: c.gateEntryNo, vehicleNo: vMap.get(c.vehicleId) ?? "—", status: c.status, entryType: c.entryType,
    customerName: c.customerName, supplierName: c.supplierName,
    grossWeight: c.grossWeight != null ? Number(c.grossWeight) : null, grnId: c.grnId,
    tareWeight: c.tareWeight != null ? Number(c.tareWeight) : null,
  }));
  // "Completed" too: a "Capture Later" dispatch completes before the loaded truck is weighed.
  const sales = shaped.filter((g) => (g.status === "Loading" || g.status === "Inside Factory" || g.status === "Completed") && preByGate.has(g.id) && !postedGateIds.has(g.id));
  // Purchase gross may also live only on the gate entry (weighed through the
  // old "Update Weight" step); skip GRNs whose tare was already captured there.
  const purchase = shaped.filter((g) => !postedGateIds.has(g.id) && !(g.tareWeight && g.tareWeight > 0) && ((preByGate.get(g.id)?.grossWeight ?? g.grossWeight ?? 0) > 0));

  const purchaseCfg = pickScoped(purchaseCfgRows, ladder);
  const purchaseFlags = (purchaseCfg?.config as { flags?: Record<string, boolean> } | undefined)?.flags;
  const enableWeighbridgeFetch = purchaseFlags?.enableWeighbridgeFetch ?? DEFAULT_PURCHASE_INVOICE_CONFIG.flags.enableWeighbridgeFetch;

  return NextResponse.json({
    ok: true,
    eligible: { Sales: sales, Purchase: purchase },
    firstWeight: {
      Sales: Object.fromEntries(sales.map((g) => [g.id, preByGate.get(g.id)?.tareWeight ?? 0])),
      Purchase: Object.fromEntries(purchase.map((g) => [g.id, Number(preByGate.get(g.id)?.grossWeight ?? g.grossWeight ?? 0)])),
    },
    enableWeighbridgeFetch,
  });
}

import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { requirePermission } from "@/lib/auth/guard";
import { settingScope, readLookups, pickScoped } from "@/lib/settings/settingScope";
import { DEFAULT_PURCHASE_INVOICE_CONFIG } from "@/lib/settings/purchaseConfigDefaults";

const PERM = "transport.pre-weighment";

// GET /api/transport/pre-weighment/new-context — everything the New First
// Weighment form needs on mount, in one round trip instead of 7.
//
// The worst offender it replaces: the page used to call the FULL Vehicle Gate
// Entry LIST endpoint (GET /api/transport/gate-entry — ~15 queries' worth of
// joins/stats/GRN/PI/sales lookups, built for the LIST SCREEN) TWICE — once
// per entry type — just to build a lightweight "which vehicles are eligible
// to be weighed" dropdown. This fetches only the handful of fields that
// dropdown actually needs, directly, plus the weighbridge/company/area
// masters and the Purchase Configuration flag the page also fetched
// separately — all in one request. Gated on transport.pre-weighment only
// (not also masters.transport/system.areas/settings.purchase), matching how
// /api/transport/gate-entry/new-context already does this for its own page.
export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  const [scope, sc] = await Promise.all([getActiveScope(user), settingScope(user)]);
  const masterWhere = scopeWhere(scope, { branch: true });
  const ladder = readLookups(sc);
  const ladderOr = ladder.map((l) => ({ businessId: l.businessId, branchId: l.branchId }));

  const [candidates, weighbridges, companies, areas, purchaseCfgRows] = await Promise.all([
    // Both entry types in ONE query — the page used to make this same call
    // twice (once per entryType) against the heavy list endpoint.
    prisma.vehicleGateEntry.findMany({
      where: { ...masterWhere, deletedAt: null, status: { in: ["Waiting", "Inside Factory"] } },
      orderBy: { id: "desc" }, take: 500,
      select: {
        id: true, gateEntryNo: true, vehicleId: true, status: true, entryType: true,
        driverName: true, driverMobile: true, driverLicenseNo: true, transportCompanyId: true,
        vehicleType: true, customerName: true, dispatchType: true, referenceNo: true,
        supplierName: true, expectedMaterial: true, grossWeight: true, grnId: true,
      },
    }),
    prisma.weighbridgeMaster.findMany({ where: { ...masterWhere, deletedAt: null, status: "Active" }, orderBy: { id: "desc" }, take: 500, select: { id: true, name: true } }),
    prisma.transportCompany.findMany({ where: { ...masterWhere, deletedAt: null, status: "Active" }, orderBy: { id: "desc" }, take: 500, select: { id: true, name: true } }),
    prisma.area.findMany({ where: { tenantId: user.tenantId, ...(scope.businessId != null ? { businessId: scope.businessId } : {}) }, orderBy: [{ branchId: "asc" }, { code: "asc" }], select: { id: true, name: true, code: true } }),
    prisma.purchaseSetting.findMany({ where: { tenantId: sc.tenantId, OR: ladderOr } }),
  ]);

  const candidateIds = candidates.map((c) => c.id);
  const vehicleIds = Array.from(new Set(candidates.map((c) => c.vehicleId)));
  // Transport company names for display — looked up without the Active-only
  // restriction `companies` (the dropdown list) uses, since a candidate may
  // point at a company that's since been deactivated.
  const companyIdsUsed = Array.from(new Set(candidates.map((c) => c.transportCompanyId).filter((v): v is number => !!v)));
  const [vehicles, usedCompanies, weighedRows] = await Promise.all([
    vehicleIds.length ? prisma.vehicleMaster.findMany({ where: { id: { in: vehicleIds } }, select: { id: true, vehicleNo: true } }) : Promise.resolve([]),
    companyIdsUsed.length ? prisma.transportCompany.findMany({ where: { id: { in: companyIdsUsed } }, select: { id: true, name: true } }) : Promise.resolve([]),
    candidateIds.length ? prisma.preLoadingWeighment.findMany({ where: { tenantId: user.tenantId, gateEntryId: { in: candidateIds } }, select: { gateEntryId: true } }) : Promise.resolve([]),
  ]);

  const weighedGateIds = new Set(weighedRows.map((w) => w.gateEntryId));
  const vMap = new Map(vehicles.map((v) => [v.id, v.vehicleNo]));
  const cMap = new Map(usedCompanies.map((c) => [c.id, c.name]));
  const shaped = candidates
    .filter((c) => !weighedGateIds.has(c.id)) // status is already Waiting/Inside Factory via the query above
    .map((c) => ({
      id: c.id, gateEntryNo: c.gateEntryNo, vehicleId: c.vehicleId, vehicleNo: vMap.get(c.vehicleId) ?? "—",
      status: c.status, entryType: c.entryType,
      driverName: c.driverName, driverMobile: c.driverMobile, driverLicenseNo: c.driverLicenseNo,
      transportCompanyId: c.transportCompanyId, transportCompanyName: c.transportCompanyId ? (cMap.get(c.transportCompanyId) ?? null) : null,
      vehicleType: c.vehicleType, customerName: c.customerName, dispatchType: c.dispatchType, referenceNo: c.referenceNo,
      supplierName: c.supplierName, expectedMaterial: c.expectedMaterial,
      grossWeight: c.grossWeight != null ? Number(c.grossWeight) : null, grnId: c.grnId,
    }));
  const sales = shaped.filter((g) => g.entryType === "Dispatch");
  // A Raw Material entry already weighed through the old gate-entry "Update
  // Weight" step (grossWeight set) or already turned into a GRN is past this step.
  const purchase = shaped.filter((g) => g.entryType === "RawMaterial" && g.grossWeight == null && !g.grnId);

  const purchaseCfg = pickScoped(purchaseCfgRows, ladder);
  const purchaseFlags = (purchaseCfg?.config as { flags?: Record<string, boolean> } | undefined)?.flags;
  const enableWeighbridgeFetch = purchaseFlags?.enableWeighbridgeFetch ?? DEFAULT_PURCHASE_INVOICE_CONFIG.flags.enableWeighbridgeFetch;

  return NextResponse.json({
    ok: true,
    eligible: { Sales: sales, Purchase: purchase },
    weighbridges: weighbridges.map((w) => ({ id: w.id, label: w.name })),
    companies: companies.map((c) => ({ id: c.id, label: c.name })),
    areas: areas.map((a) => ({ id: a.id, name: a.name, code: a.code })),
    enableWeighbridgeFetch,
  });
}

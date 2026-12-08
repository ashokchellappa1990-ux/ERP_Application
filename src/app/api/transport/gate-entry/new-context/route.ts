import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { requirePermission } from "@/lib/auth/guard";
import { settingScope, readLookups, pickScoped } from "@/lib/settings/settingScope";
import { mergeDispatchConfig } from "@/lib/settings/dispatchConfig";
import { buildGateEntryNo, type TransportConfigData } from "@/lib/settings/transportConfigDefaults";
import type { DocumentFieldConfigData } from "@/app/api/settings/document-fields/route";

const PERM = "transport.gate-entry";

// GET /api/transport/gate-entry/new-context — everything the New Vehicle Gate
// Entry form needs on mount, in one round trip instead of the six separate
// ones (vehicle list, transport company list, next gate-entry number,
// dispatch config, document-field settings, loading bays) it used to make.
// In dev mode those six used to each pay their own first-compile cost,
// serialized behind Next's single dev compiler — this collapses that to one.
// Purpose-built for GateEntryEditor's mount only: narrower field set than the
// general-purpose list endpoints, and gated on the one permission that
// actually matters for using this page (transport.gate-entry) rather than
// also requiring masters.transport for the dropdown data, matching how the
// page already degraded gracefully (empty dropdowns, not a blocked page) for
// a user who could create gate entries but not view those masters directly.
export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  const [scope, sc] = await Promise.all([getActiveScope(user), settingScope(user)]);
  const masterWhere = scopeWhere(scope, { branch: true });
  const ladder = readLookups(sc);
  const ladderOr = ladder.map((l) => ({ businessId: l.businessId, branchId: l.branchId }));

  const [vehicles, companies, loadingBays, dispatchCfgRows, docFieldRows, lastGateEntry] = await Promise.all([
    prisma.vehicleMaster.findMany({
      where: { ...masterWhere, deletedAt: null, status: "Active" }, orderBy: { id: "desc" }, take: 500,
      select: { id: true, vehicleNo: true, vehicleType: true, transportCompanyId: true, ownerType: true },
    }),
    prisma.transportCompany.findMany({
      where: { ...masterWhere, deletedAt: null, status: "Active" }, orderBy: { id: "desc" }, take: 500,
      select: { id: true, name: true },
    }),
    prisma.loadingBay.findMany({
      where: { ...masterWhere, deletedAt: null, status: "Active" }, orderBy: { id: "desc" }, take: 500,
      select: { id: true, name: true },
    }),
    // One query each for Dispatch Configuration / Document Field Settings
    // (at most 3 rows back, since (tenantId, businessId, branchId) is unique)
    // instead of resolveScoped's ladder of up to 3 SEQUENTIAL round trips per
    // setting — this page was paying up to 6 serial DB round trips just to
    // resolve these two settings, on top of everything else below.
    prisma.dispatchConfiguration.findMany({ where: { tenantId: sc.tenantId, OR: ladderOr } }),
    prisma.documentFieldConfig.findMany({ where: { tenantId: sc.tenantId, OR: ladderOr } }),
    prisma.vehicleGateEntry.findFirst({ orderBy: { id: "desc" }, select: { id: true } }),
  ]);

  const dispatchCfg = mergeDispatchConfig(pickScoped(dispatchCfgRows, ladder)?.config as unknown as TransportConfigData | undefined);
  const docFieldRow = pickScoped(docFieldRows, ladder);
  const docScreens = (docFieldRow?.config as unknown as DocumentFieldConfigData | undefined)?.screens ?? {};
  const nextNo = buildGateEntryNo(dispatchCfg, (lastGateEntry?.id ?? 0) + 1);

  return NextResponse.json({
    ok: true,
    vehicles: vehicles.map((v) => ({ id: v.id, label: v.vehicleNo, vehicleType: v.vehicleType, transportCompanyId: v.transportCompanyId, ownerType: v.ownerType })),
    companies: companies.map((c) => ({ id: c.id, label: c.name })),
    loadingBays: loadingBays.map((b) => ({ id: b.id, label: b.name })),
    dispatchConfig: dispatchCfg,
    docFieldScreens: docScreens,
    nextNo,
  });
}

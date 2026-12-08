import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser, requestMeta } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { requirePermission } from "@/lib/auth/guard";
import { writeAudit } from "@/lib/audit/log";
import { gateEntryInput } from "@/lib/contracts/transport";
import { getDispatchConfig } from "@/lib/settings/dispatchConfig";
import { buildGateEntryNo } from "@/lib/settings/transportConfigDefaults";
import { createOrLinkTripForGateEntry } from "@/lib/transport/vehicleTrip";

const PERM = "transport.gate-entry";
const num = (v: unknown) => (v == null ? 0 : Number(v));

// GET /api/transport/gate-entry — list + stats.
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  // The list assembles data from ~10 sequential/parallel queries (gate entries,
  // linked dispatches, vehicles/drivers/companies, weighments, sales) — any one
  // of them hitting a transient DB hiccup used to crash the whole request with
  // no JSON body at all (the page would just silently fail to load). Wrapping
  // it means a transient failure now surfaces as a clear, retryable error
  // instead of an unhandled crash.
  try {
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") ?? "").trim();
  const status = url.searchParams.get("status") ?? "All";
  const customerName = (url.searchParams.get("customerName") ?? "").trim();
  const vehicleId = Number(url.searchParams.get("vehicleId") ?? "");
  const fromDate = (url.searchParams.get("fromDate") ?? "").trim();
  const toDate = (url.searchParams.get("toDate") ?? "").trim();
  const dispatchFromDate = (url.searchParams.get("dispatchFromDate") ?? "").trim();
  const dispatchToDate = (url.searchParams.get("dispatchToDate") ?? "").trim();
  const product = (url.searchParams.get("product") ?? "").trim();
  // "All" | "Generated" | "NotGenerated" — combinable with invoiceStatus below
  // so e.g. "DC Generated but Invoice Not Posted" is just both filters set at once.
  const dcStatusFilter = url.searchParams.get("dcStatus") ?? "All";
  const invoiceStatusFilter = url.searchParams.get("invoiceStatus") ?? "All";
  // Raw Material tab equivalents of dcStatus/invoiceStatus above — filter by the
  // linked GRN's own status / invoice-recorded flag instead of a Load & Dispatch's.
  const grnStatusFilter = url.searchParams.get("grnStatus") ?? "All"; // All | Draft | Posted | None
  const piStatusFilter = url.searchParams.get("piStatus") ?? "All"; // All | Posted | NotPosted
  // Vehicle Entry Type tab — "Dispatch" (outbound, default) vs "RawMaterial"
  // (inbound). Empty means "don't filter" (kept for any caller not yet aware
  // of the tab split); the list page always sends one of the two explicitly.
  const entryType = (url.searchParams.get("entryType") ?? "").trim();

  const sw = scopeWhere(await getActiveScope(user), { branch: true });
  const where: Prisma.VehicleGateEntryWhereInput = { ...sw, deletedAt: null };
  if (entryType) where.entryType = entryType;
  if (q) where.OR = [{ gateEntryNo: { contains: q } }, { referenceNo: { contains: q } }, { customerName: { contains: q } }];
  // Used by Direct Customer Dispatch to auto-load Transport/Driver details +
  // the gate reference number once a customer is picked, without a separate
  // manual gate-entry search step.
  if (customerName) where.customerName = { contains: customerName };
  // Fallback match when the vehicle was picked manually instead of via the
  // customer — finds that vehicle's own active gate entry (for Weighment Management).
  if (vehicleId > 0) where.vehicleId = vehicleId;
  if (status !== "All") where.status = status;
  // Vehicle Entry Date (arrivalTime) range filter — distinct from Dispatch Date below.
  if (fromDate || toDate) {
    where.arrivalTime = {
      ...(fromDate ? { gte: new Date(`${fromDate}T00:00:00`) } : {}),
      ...(toDate ? { lte: new Date(`${toDate}T23:59:59`) } : {}),
    };
  }

  // Product Name filter + Dispatch Date filter both live on tables joined to
  // this one (gate-entry items / dispatch items / the linked LoadDispatch's
  // own dispatchDate) — resolve each to a set of matching gate entry ids first,
  // then intersect them (AND) and apply as an `id IN (...)` restriction.
  const idRestrictions: number[][] = [];
  if (product) {
    const [gateItems, dispatchItems] = await Promise.all([
      prisma.vehicleGateEntryItem.findMany({ where: { tenantId: user.tenantId, productName: { contains: product } }, select: { gateEntryId: true } }),
      prisma.loadDispatchItem.findMany({ where: { tenantId: user.tenantId, productName: { contains: product } }, select: { loadDispatchId: true } }),
    ]);
    const dispatchIds = Array.from(new Set(dispatchItems.map((i) => i.loadDispatchId)));
    const dispatchGateIds = dispatchIds.length
      ? (await prisma.loadDispatch.findMany({ where: { id: { in: dispatchIds } }, select: { vehicleGateEntryId: true } })).map((d) => d.vehicleGateEntryId).filter((v): v is number => v != null)
      : [];
    idRestrictions.push(Array.from(new Set([...gateItems.map((i) => i.gateEntryId), ...dispatchGateIds])));
  }
  if (dispatchFromDate || dispatchToDate) {
    const dw: Prisma.LoadDispatchWhereInput = { tenantId: user.tenantId, deletedAt: null, vehicleGateEntryId: { not: null } };
    if (dispatchFromDate || dispatchToDate) {
      dw.dispatchDate = { ...(dispatchFromDate ? { gte: dispatchFromDate } : {}), ...(dispatchToDate ? { lte: dispatchToDate } : {}) };
    }
    const matches = await prisma.loadDispatch.findMany({ where: dw, select: { vehicleGateEntryId: true } });
    idRestrictions.push(Array.from(new Set(matches.map((m) => m.vehicleGateEntryId).filter((v): v is number => v != null))));
  }
  // GRN Status / PI Status filters (Raw Material) — combinable, same rule as
  // dcStatus/invoiceStatus above: resolve against the linked GRN's own status
  // / invoiceRecorded flag, scoped by everything already on `where` so far.
  if (grnStatusFilter !== "All" || piStatusFilter !== "All") {
    const candidates = await prisma.vehicleGateEntry.findMany({ where, select: { id: true, grnId: true } });
    const gIds = Array.from(new Set(candidates.map((c) => c.grnId).filter((v): v is number => !!v)));
    const gRows = gIds.length ? await prisma.goodsReceiptNote.findMany({ where: { id: { in: gIds } }, select: { id: true, status: true, invoiceRecorded: true } }) : [];
    const gMap = new Map(gRows.map((g) => [g.id, g]));
    const matchIds = candidates.filter((c) => {
      const g = c.grnId ? gMap.get(c.grnId) : null;
      if (grnStatusFilter === "None" && g) return false;
      if (grnStatusFilter !== "All" && grnStatusFilter !== "None" && (!g || g.status !== grnStatusFilter)) return false;
      if (piStatusFilter !== "All") {
        const posted = !!g?.invoiceRecorded;
        if (piStatusFilter === "Posted" && !posted) return false;
        if (piStatusFilter === "NotPosted" && posted) return false;
      }
      return true;
    }).map((c) => c.id);
    idRestrictions.push(matchIds);
  }
  // Stats cards follow ONLY the Vehicle Entry Date range (the list defaults it
  // to today), ignoring the other search/status filters — they describe "the
  // vehicles that came in during this period, and how far each has got".
  // Load & Dispatch Completed / DC Generated / Invoice Posted are derived from
  // each gate entry's most-recent linked Load & Dispatch status, same rule as
  // the per-row Dispatch/DC/Invoice Status columns below.
  const statsWhere: Prisma.VehicleGateEntryWhereInput = {
    ...sw, deletedAt: null, ...(entryType ? { entryType } : {}),
    ...(where.arrivalTime ? { arrivalTime: where.arrivalTime } : {}),
  };
  const DISPATCHED_OR_LATER = ["Dispatched", "Delivery Challan Generated", "Sales Invoice Posted"];
  const DC_OR_LATER = ["Delivery Challan Generated", "Sales Invoice Posted"];
  async function computeStats() {
    const allEntries = await prisma.vehicleGateEntry.findMany({ where: statsWhere, select: { id: true, status: true, grossWeight: true } });
    const allIds = allEntries.map((e) => e.id);
    // "Moved to weighment" = First Weighment recorded (or, for Raw Material
    // weighed through the old gate-entry step, a gross weight on the entry).
    const weighedIds = new Set(allIds.length
      ? (await prisma.preLoadingWeighment.findMany({ where: { tenantId: user!.tenantId, gateEntryId: { in: allIds } }, select: { gateEntryId: true } })).map((p) => p.gateEntryId)
      : []);
    for (const e of allEntries) if (e.grossWeight != null) weighedIds.add(e.id);
    const exited = allEntries.filter((e) => e.status === "Exited").length;
    const pendingWeighment = allEntries.filter((e) => e.status !== "Exited" && !weighedIds.has(e.id)).length;
    const allDispatchesForStats = allIds.length
      ? await prisma.loadDispatch.findMany({ where: { vehicleGateEntryId: { in: allIds }, deletedAt: null }, orderBy: { id: "desc" }, select: { vehicleGateEntryId: true, status: true } })
      : [];
    const latestStatusByGate = new Map<number, string>();
    for (const d of allDispatchesForStats) if (d.vehicleGateEntryId != null && !latestStatusByGate.has(d.vehicleGateEntryId)) latestStatusByGate.set(d.vehicleGateEntryId, d.status);
    let completed = 0, dcGenerated = 0, invoicePosted = 0;
    for (const st of latestStatusByGate.values()) {
      if (DISPATCHED_OR_LATER.includes(st)) completed++;
      if (DC_OR_LATER.includes(st)) dcGenerated++;
      if (st === "Sales Invoice Posted") invoicePosted++;
    }
    return { total: allIds.length, allIds, latestStatusByGate, completed, dcGenerated, invoicePosted, weighed: weighedIds.size, pendingWeighment, exited };
  }

  // DC Status / Invoice Status filters — combinable (both ANDed), so picking
  // "Generated" + "NotPosted" together finds exactly "DC generated but
  // invoice not yet posted". Only when one of these is active do we need the
  // stats scan to finish BEFORE the main `rows` query (to restrict `where.id`
  // first) — otherwise (the common case, no filter) it runs concurrently with
  // the rows/vehicles/etc. pipeline below instead of blocking it.
  const needsStatsBeforeRows = dcStatusFilter !== "All" || invoiceStatusFilter !== "All";
  let statsPromise: ReturnType<typeof computeStats> | null = null;
  if (needsStatsBeforeRows) {
    const stats = await computeStats();
    statsPromise = Promise.resolve(stats);
    const matchIds = stats.allIds.filter((gid) => {
      const st = stats.latestStatusByGate.get(gid);
      if (!st || !DISPATCHED_OR_LATER.includes(st)) return false;
      const dcGeneratedNow = DC_OR_LATER.includes(st);
      const invoicePostedNow = st === "Sales Invoice Posted";
      if (dcStatusFilter === "Generated" && !dcGeneratedNow) return false;
      if (dcStatusFilter === "NotGenerated" && dcGeneratedNow) return false;
      if (invoiceStatusFilter === "Posted" && !invoicePostedNow) return false;
      if (invoiceStatusFilter === "NotPosted" && invoicePostedNow) return false;
      return true;
    });
    idRestrictions.push(matchIds);
  } else {
    statsPromise = computeStats(); // kicked off, not awaited — runs alongside the rows pipeline
  }
  if (idRestrictions.length) {
    let ids = idRestrictions[0];
    for (let i = 1; i < idRestrictions.length; i++) { const s = new Set(idRestrictions[i]); ids = ids.filter((id) => s.has(id)); }
    where.id = { in: ids };
  }

  const [rows, waiting, inside] = await Promise.all([
    prisma.vehicleGateEntry.findMany({ where, orderBy: { createdAt: "desc" }, take: 100 }),
    prisma.vehicleGateEntry.count({ where: { ...statsWhere, status: "Waiting" } }),
    prisma.vehicleGateEntry.count({ where: { ...statsWhere, status: "Inside Factory" } }),
  ]);

  const vehicleIds = Array.from(new Set(rows.map((r) => r.vehicleId)));
  const driverIds = Array.from(new Set(rows.map((r) => r.driverId).filter((v): v is number => !!v)));
  const companyIds = Array.from(new Set(rows.map((r) => r.transportCompanyId).filter((v): v is number => !!v)));
  const gateEntryIds = rows.map((r) => r.id);
  // The GRN a Raw Material entry spawned, once created — its own status/tare/net
  // weight/value/invoice-recorded takes over the Raw Material table's GRN-derived columns.
  const grnIds = Array.from(new Set(rows.map((r) => r.grnId).filter((v): v is number => !!v)));
  const supplierIds = Array.from(new Set(rows.map((r) => r.supplierId).filter((v): v is number => !!v)));
  // All 8 of these depend only on `rows` (none on each other), so they fire in
  // ONE parallel batch instead of each paying its own sequential round trip —
  // this used to be 1 Promise.all followed by 4 separately-awaited queries
  // back to back, each ~200-270ms against the remote RDS instance.
  const [vehicles, drivers, companies, dispatches, secondWeighedRows, loadingEvents, grns, rmSuppliers] = await Promise.all([
    prisma.vehicleMaster.findMany({ where: { id: { in: vehicleIds } }, select: { id: true, vehicleNo: true } }),
    driverIds.length ? prisma.driverMaster.findMany({ where: { id: { in: driverIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
    companyIds.length ? prisma.transportCompany.findMany({ where: { id: { in: companyIds } }, select: { id: true, name: true } }) : Promise.resolve([]),
    // The Load & Dispatch linked to this gate entry, once one has been
    // submitted — its own status (Draft→Ready→Loading→Dispatched→Delivery
    // Challan Generated→Sales Invoice Posted) takes over the list's displayed
    // status/action for that row instead of the raw physical gate status.
    gateEntryIds.length ? prisma.loadDispatch.findMany({ where: { vehicleGateEntryId: { in: gateEntryIds }, deletedAt: null }, orderBy: { id: "desc" }, select: { id: true, vehicleGateEntryId: true, status: true, totalQty: true, saleId: true, dispatchDate: true, paymentMode: true } }) : Promise.resolve([]),
    // Second Weighment already recorded? — drives the list's "Second Weighment"
    // vs "Dispatch" action for an Inside Factory row (existence only, not the
    // weight itself — the figures are lazily fetched per-row on hover/expand).
    gateEntryIds.length ? prisma.postLoadingWeighment.findMany({ where: { gateEntryId: { in: gateEntryIds } }, select: { gateEntryId: true } }) : Promise.resolve([]),
    // Display-only "Loading" / "Loading Completed" overlay from the public QR
    // Start/Complete Loading page — deliberately NOT the same thing as
    // r.status (which still only ever moves via the Dispatch/Complete/Exit
    // buttons below). Purely informational; never gates any action here.
    gateEntryIds.length ? prisma.vehicleMovementHistory.findMany({ where: { gateEntryId: { in: gateEntryIds }, eventType: { in: ["LoadingStart", "LoadingEnd"] } }, orderBy: { eventAt: "desc" }, select: { gateEntryId: true, eventType: true } }) : Promise.resolve([]),
    grnIds.length
      ? prisma.goodsReceiptNote.findMany({ where: { id: { in: grnIds } }, select: { id: true, status: true, tareWeight: true, totalQty: true, totalValue: true, invoiceRecorded: true, purchaseInvoiceId: true } })
      : Promise.resolve([]),
    supplierIds.length ? prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, gstin: true } }) : Promise.resolve([]),
  ]);
  const secondWeighedIds = new Set(secondWeighedRows.map((w) => w.gateEntryId));
  const loadingProgressMap = new Map<number, "started" | "completed">();
  for (const e of loadingEvents) {
    // orderBy eventAt desc — the first event seen per gate is its most recent.
    if (e.gateEntryId == null || loadingProgressMap.has(e.gateEntryId)) continue;
    loadingProgressMap.set(e.gateEntryId, e.eventType === "LoadingEnd" ? "completed" : "started");
  }
  const grnMap = new Map(grns.map((g) => [g.id, g]));
  const supplierGstinMap = new Map(rmSuppliers.map((s) => [s.id, s.gstin]));
  const vMap = new Map(vehicles.map((v) => [v.id, v.vehicleNo]));
  const dMap = new Map(drivers.map((d) => [d.id, d.name]));
  const cMap = new Map(companies.map((c) => [c.id, c.name]));
  // Most recent dispatch per gate entry (a gate entry could in principle be
  // referenced by more than one, though that's not the normal flow).
  const dispatchMap = new Map<number, { id: number; status: string; totalQty: Prisma.Decimal; saleId: number | null; dispatchDate: string; paymentMode: string | null }>();
  for (const d of dispatches) if (d.vehicleGateEntryId != null && !dispatchMap.has(d.vehicleGateEntryId)) dispatchMap.set(d.vehicleGateEntryId, { id: d.id, status: d.status, totalQty: d.totalQty, saleId: d.saleId, dispatchDate: d.dispatchDate, paymentMode: d.paymentMode });

  const dispatchIds = dispatches.map((d) => d.id);
  const saleIds = Array.from(new Set(dispatches.map((d) => d.saleId).filter((v): v is number => !!v)));
  // Once a Purchase Invoice is posted against the GRN, its own supplierInvoiceNo/
  // supplierRef/poNo/date are the authoritative "Invoice Number"/"Doc Ref Number" —
  // the GRN's own supplierInvoiceNo may be blank/stale if it wasn't filled in at GRN time.
  // piIds depends on `grns` (above), itemAgg/sales depend on `dispatches` (above) —
  // neither depends on the other, so both fire in the same parallel batch.
  const piIds = Array.from(new Set(grns.map((g) => g.purchaseInvoiceId).filter((v): v is number => !!v)));
  const [pis, itemAgg, sales] = await Promise.all([
    piIds.length
      ? prisma.purchaseInvoice.findMany({ where: { id: { in: piIds } }, select: { id: true, supplierInvoiceNo: true, supplierInvoiceDate: true, poNo: true, supplierRef: true } })
      : Promise.resolve([]),
    dispatchIds.length ? prisma.loadDispatchItem.groupBy({ by: ["loadDispatchId"], where: { loadDispatchId: { in: dispatchIds }, deletedAt: null }, _sum: { taxableValue: true, taxAmount: true } }) : Promise.resolve([]),
    saleIds.length ? prisma.sale.findMany({ where: { id: { in: saleIds } }, select: { id: true, invoiceNo: true, paymentStatus: true, paymentMode: true, total: true, amountPaid: true } }) : Promise.resolve([]),
  ]);
  const piMap = new Map(pis.map((p) => [p.id, p]));
  const totalValueByDispatch = new Map(itemAgg.map((a) => [a.loadDispatchId, Number(a._sum.taxableValue ?? 0) + Number(a._sum.taxAmount ?? 0)]));
  const saleMap = new Map(sales.map((s) => [s.id, s]));
  // Product names + Pre/Post-Loading Weighment are shown on the row's
  // hover/expand detail panel only — they used to be joined eagerly here for
  // every row on every list load; now fetched lazily per-row on demand via
  // GET /api/transport/gate-entry/[id]/hover-detail, so the list itself does
  // 4 fewer queries per load (2 fewer round trips, since they ran in the same
  // Promise.all batch as itemAgg/sales above).

  const shaped = rows.map((r) => {
    const dispatch = dispatchMap.get(r.id);
    const sale = dispatch?.saleId ? saleMap.get(dispatch.saleId) : undefined;
    const grn = r.grnId ? grnMap.get(r.grnId) : null;
    const pi = grn?.purchaseInvoiceId ? piMap.get(grn.purchaseInvoiceId) : null;
    return {
      id: r.id, gateEntryNo: r.gateEntryNo, vehicleId: r.vehicleId, vehicleNo: vMap.get(r.vehicleId) ?? "—",
      // Prefer the actual driver captured at the gate (may differ from any planned driver) —
      // fall back to the linked Driver Master record if no freeform capture was made.
      driverId: r.driverId, driverName: r.driverName || (r.driverId ? (dMap.get(r.driverId) ?? null) : null),
      driverMobile: r.driverMobile, driverLicenseNo: r.driverLicenseNo,
      transportCompanyId: r.transportCompanyId, transportCompanyName: r.transportCompanyId ? (cMap.get(r.transportCompanyId) ?? "—") : null,
      dispatchPlanningId: r.dispatchPlanningId, dispatchExecutionId: r.dispatchExecutionId,
      dispatchType: r.dispatchType, referenceNo: r.referenceNo, customerName: r.customerName,
      vehicleType: r.vehicleType, transportMode: r.transportMode,
      arrivalTime: r.arrivalTime ? r.arrivalTime.toISOString() : null,
      securityOfficer: r.securityOfficer, remarks: r.remarks, status: r.status,
      // Display-only overlay from the public QR Start/Complete Loading page —
      // see loadingProgressMap comment above; never affects `status` itself.
      loadingProgress: loadingProgressMap.get(r.id) ?? null,
      loadDispatchId: dispatch?.id ?? null, loadDispatchStatus: dispatch?.status ?? null,
      dispatchDate: dispatch?.dispatchDate ?? null,
      totalQty: dispatch ? Number(dispatch.totalQty) : null,
      totalValue: dispatch ? (totalValueByDispatch.get(dispatch.id) ?? 0) : null,
      invoiceNo: sale?.invoiceNo ?? null,
      // Once invoiced, the posted Sale's own paymentStatus (Paid/Partial/Credit)
      // is authoritative. Before that — Dispatched or Delivery Challan
      // Generated, no Sale yet — fall back to the dispatch's own payment
      // intent (Full/Partial/Credit, captured/updated on the Load & Dispatch
      // view screen) so the column isn't just blank the whole time the
      // vehicle is out; "Pending" means the dispatch has gone out but
      // payment collection hasn't been captured/updated yet.
      paymentStatus: sale?.paymentStatus ?? (dispatch && ["Dispatched", "Delivery Challan Generated"].includes(dispatch.status) ? (dispatch.paymentMode ?? "Pending") : null),
      // Lazily fetched on hover/expand — see /[id]/hover-detail — not eager-loaded here anymore.
      productName: null as string | null,
      preLoadWeight: null as number | null, postLoadWeight: null as number | null, netWeight: null as number | null,
      hasSecondWeighment: secondWeighedIds.has(r.id),
      saleType: sale?.paymentMode ?? null, saleOutstanding: sale ? Number(sale.total) - Number(sale.amountPaid) : null,
      createdAt: r.createdAt.toISOString(),
      entryType: r.entryType, supplierId: r.supplierId, supplierName: r.supplierName,
      supplierGstin: r.supplierId ? (supplierGstinMap.get(r.supplierId) ?? null) : null,
      weightSlipRefNo: r.weightSlipRefNo,
      expectedMaterial: r.expectedMaterial, grossWeight: r.grossWeight != null ? Number(r.grossWeight) : null,
      grnId: r.grnId, grnStatus: r.grnId ? (grnMap.get(r.grnId)?.status ?? null) : null,
      tareWeight: r.grnId ? num(grnMap.get(r.grnId)?.tareWeight) : null,
      grnNetWeight: r.grnId ? num(grnMap.get(r.grnId)?.totalQty) : null,
      grnTotalValue: r.grnId ? num(grnMap.get(r.grnId)?.totalValue) : null,
      invoiceRecorded: r.grnId ? (grnMap.get(r.grnId)?.invoiceRecorded ?? false) : null,
      // Once a PI is posted, its own fields are authoritative for these — see the piMap comment above.
      piInvoiceNo: pi?.supplierInvoiceNo ?? null, piInvoiceDate: pi?.supplierInvoiceDate ?? null,
      piPoNo: pi?.poNo ?? null, piDocRefNo: pi?.supplierRef ?? null,
    };
  });

  const stats = await statsPromise!;
  // Raw Material stat cards (GRN Posted / Invoice Posted) — same Vehicle Entry
  // Date period as the other cards, ignoring the list's other filters.
  let grnPosted = 0, grnInvoicePosted = 0;
  if (entryType === "RawMaterial") {
    const allRM = await prisma.vehicleGateEntry.findMany({ where: { ...statsWhere, entryType: "RawMaterial" }, select: { grnId: true } });
    const rmGrnIds = Array.from(new Set(allRM.map((e) => e.grnId).filter((v): v is number => !!v)));
    if (rmGrnIds.length) {
      const rmGrns = await prisma.goodsReceiptNote.findMany({ where: { id: { in: rmGrnIds } }, select: { status: true, invoiceRecorded: true } });
      grnPosted = rmGrns.filter((g) => g.status === "Posted").length;
      grnInvoicePosted = rmGrns.filter((g) => g.invoiceRecorded).length;
    }
  }
  return NextResponse.json({ ok: true, rows: shaped, stats: { total: stats.total, waiting, inside, completed: stats.completed, dcGenerated: stats.dcGenerated, invoicePosted: stats.invoicePosted, grnPosted, grnInvoicePosted, weighed: stats.weighed, pendingWeighment: stats.pendingWeighment, exited: stats.exited } });
  } catch (err) {
    console.error("[transport/gate-entry] list error", err);
    return NextResponse.json({ ok: false, message: "Could not load gate entries — please try again." }, { status: 500 });
  }
}

// POST /api/transport/gate-entry — create a gate entry (status starts "Waiting").
export async function POST(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM, { req, entity: "VehicleGateEntry" });
  if (denied) return denied;

  let raw: unknown;
  try { raw = await req.json(); } catch { return NextResponse.json({ ok: false, message: "Invalid request body." }, { status: 400 }); }
  const parsed = gateEntryInput.safeParse(raw);
  if (!parsed.success) return NextResponse.json({ ok: false, message: parsed.error.issues[0]?.message ?? "Invalid gate entry." }, { status: 422 });
  const input = parsed.data;

  const vehicle = await prisma.vehicleMaster.findFirst({ where: { id: input.vehicleId, tenantId: user.tenantId }, select: { id: true } });
  if (!vehicle) return NextResponse.json({ ok: false, message: "Selected vehicle was not found in your catalog." }, { status: 422 });

  // A gate entry may reference an approved Dispatch Planning; anything still in
  // Draft (not yet approved) or Cancelled cannot start the physical vehicle flow.
  if (input.dispatchPlanningId) {
    const plan = await prisma.dispatchPlanning.findFirst({ where: { id: input.dispatchPlanningId, tenantId: user.tenantId }, select: { id: true, status: true, planningNo: true } });
    if (!plan) return NextResponse.json({ ok: false, message: "Linked Dispatch Planning was not found." }, { status: 422 });
    if (plan.status === "Draft" || plan.status === "Cancelled") {
      return NextResponse.json({ ok: false, message: `Dispatch Planning ${plan.planningNo} is ${plan.status} — it must be Approved (or further along) before a gate entry can be raised.` }, { status: 422 });
    }
  }

  const scope = await getActiveScope(user);

  // Location auto-populates from the logged-in user's active branch — never
  // client-trusted. Reference Document details (customer/delivery address,
  // source/destination warehouse) are similarly re-resolved from the
  // authoritative Sales Order / Transfer Request record, ignoring whatever the
  // client may have echoed back, so the ERP "automatically loads these
  // details" as specified rather than trusting client input for them.
  let location: string | null = null;
  if (scope.branchId) {
    const branch = await prisma.branch.findFirst({ where: { id: scope.branchId, tenantId: user.tenantId }, select: { name: true } });
    location = branch?.name ?? null;
  }

  let referenceNo = input.referenceNo ?? null;
  let customerId: number | null = null;
  let customerName: string | null = null;
  let deliveryAddress: string | null = input.deliveryAddress ?? null;
  if (input.referenceType === "Sales Order" && input.salesOrderId) {
    const so = await prisma.salesDocument.findFirst({ where: { id: input.salesOrderId, tenantId: user.tenantId, docType: "order" }, select: { docNo: true, customerId: true, customerName: true, deliveryAddress: true } });
    if (!so) return NextResponse.json({ ok: false, message: "Selected Sales Order was not found." }, { status: 422 });
    referenceNo = so.docNo;
    customerId = so.customerId;
    customerName = so.customerName;
    deliveryAddress = so.deliveryAddress;
  } else if (input.customerId) {
    // Direct Customer Dispatch — no source doc to derive from; the customer
    // ID/NAME are still re-resolved from the Customer Master (not client-trusted),
    // but deliveryAddress is legitimately free text here.
    const cust = await prisma.customer.findFirst({ where: { id: input.customerId, tenantId: user.tenantId }, select: { name: true } });
    if (!cust) return NextResponse.json({ ok: false, message: "Selected customer was not found." }, { status: 422 });
    customerId = input.customerId;
    customerName = cust.name;
  }

  // Gate Entry No is user-enterable — if given, it must be unique for this
  // tenant; if left blank, one is auto-generated (GATE-#####) as before.
  if (input.gateEntryNo) {
    const dupe = await prisma.vehicleGateEntry.findFirst({ where: { tenantId: user.tenantId, gateEntryNo: input.gateEntryNo, deletedAt: null }, select: { id: true } });
    if (dupe) return NextResponse.json({ ok: false, message: `Gate Entry No "${input.gateEntryNo}" is already in use.` }, { status: 409 });
  }

  // Raw Material entry — supplier NAME is always re-resolved server-side from
  // supplierId, never trusted from the client (same pattern as customerName above).
  let supplierName: string | null = null;
  if (input.entryType === "RawMaterial" && input.supplierId) {
    const sup = await prisma.supplier.findFirst({ where: { id: input.supplierId, tenantId: user.tenantId }, select: { name: true } });
    if (!sup) return NextResponse.json({ ok: false, message: "Selected supplier was not found." }, { status: 422 });
    supplierName = sup.name;
  }

  let sourceWarehouse: string | null = null;
  let destinationWarehouse: string | null = null;
  if (input.dispatchType === "StockTransfer" && input.transferRequestId) {
    const str = await prisma.stockTransferRequest.findFirst({ where: { id: input.transferRequestId, tenantId: user.tenantId }, select: { requestNo: true, sourceWarehouse: true, destinationWarehouse: true } });
    if (!str) return NextResponse.json({ ok: false, message: "Selected Transfer Request was not found." }, { status: 422 });
    referenceNo = str.requestNo;
    sourceWarehouse = str.sourceWarehouse;
    destinationWarehouse = str.destinationWarehouse;
  }

  const dispatchCfg = await getDispatchConfig(user);

  const items = (input.items ?? []).filter((i) => i.qty > 0);
  const products = items.length
    ? await prisma.product.findMany({ where: { id: { in: items.map((i) => i.productId) }, tenantId: user.tenantId }, select: { id: true, name: true, sku: true, baseUom: true } })
    : [];
  const productById = new Map(products.map((p) => [p.id, p]));
  if (items.length && products.length !== new Set(items.map((i) => i.productId)).size) {
    return NextResponse.json({ ok: false, message: "One or more items are not in your catalog." }, { status: 422 });
  }

  try {
    // maxWait/timeout: create + item createMany + movement-history create is
    // several sequential round trips against the remote RDS instance — the
    // 5s Prisma default was too tight here too (same P2028 pattern already
    // fixed for Opening Stock / Load & Dispatch elsewhere this session).
    const id = await prisma.$transaction(async (tx) => {
      const entry = await tx.vehicleGateEntry.create({
        data: {
          tenantId: user.tenantId, businessId: scope.businessId ?? undefined, branchId: scope.branchId ?? undefined,
          gateEntryNo: input.gateEntryNo || "TMP", vehicleId: input.vehicleId, driverId: input.driverId ?? undefined,
          transportCompanyId: input.transportCompanyId ?? undefined, dispatchPlanningId: input.dispatchPlanningId ?? undefined,
          dispatchExecutionId: input.dispatchExecutionId ?? undefined, dispatchType: input.dispatchType ?? undefined,
          referenceNo: referenceNo ?? undefined, arrivalTime: input.arrivalTime ? new Date(input.arrivalTime) : new Date(),
          securityOfficer: input.securityOfficer ?? undefined, remarks: input.remarks ?? undefined,
          gate: input.gate ?? undefined, location: location ?? undefined,
          referenceType: input.referenceType ?? undefined, salesOrderId: input.salesOrderId ?? undefined,
          customerId: customerId ?? undefined, customerName: customerName ?? undefined, deliveryAddress: deliveryAddress ?? undefined,
          transferRequestId: input.transferRequestId ?? undefined,
          sourceWarehouse: sourceWarehouse ?? undefined, destinationWarehouse: destinationWarehouse ?? undefined,
          transportMode: input.transportMode ?? undefined, vehicleType: input.vehicleType ?? undefined,
          trailerNumber: input.trailerNumber ?? undefined, containerNumber: input.containerNumber ?? undefined,
          driverName: input.driverName ?? undefined, driverMobile: input.driverMobile ?? undefined,
          driverLicenseNo: input.driverLicenseNo ?? undefined, helperName: input.helperName ?? undefined,
          helperMobile: input.helperMobile ?? undefined,
          vehicleCapacity: input.vehicleCapacity ?? undefined, expectedLoadWeight: input.expectedLoadWeight ?? undefined,
          gpsAvailable: input.gpsAvailable ?? false, sealNumber: input.sealNumber ?? undefined,
          purpose: input.purpose ?? undefined, expectedExitTime: input.expectedExitTime ? new Date(input.expectedExitTime) : undefined,
          loadingBayId: input.loadingBayId ?? undefined,
          entryType: input.entryType ?? "Dispatch", supplierId: input.supplierId ?? undefined, supplierName: supplierName ?? undefined,
          expectedMaterial: input.expectedMaterial ?? undefined, grossWeight: input.grossWeight ?? undefined,
          weightSlipRefNo: input.weightSlipRefNo ?? undefined,
          // Raw Material arrives already loaded — it's inside from the moment it's
          // recorded (no separate "Waiting"/Move Inside step); there's no unloading
          // status/process to track either, straight to Inside Factory → Create GRN.
          // Gross Weight is tracked independently (grossWeight null/not-null), not via status.
          status: input.entryType === "RawMaterial" ? "Inside Factory" : "Waiting",
          createdBy: user.id,
        },
        select: { id: true },
      });
      const gateEntryNo = input.gateEntryNo || buildGateEntryNo(dispatchCfg, entry.id);
      if (!input.gateEntryNo) await tx.vehicleGateEntry.update({ where: { id: entry.id }, data: { gateEntryNo } });
      if (items.length) {
        await tx.vehicleGateEntryItem.createMany({
          data: items.map((i) => {
            const p = productById.get(i.productId);
            return { tenantId: user.tenantId, gateEntryId: entry.id, productId: i.productId, productName: i.productName || p?.name || "", sku: i.sku ?? p?.sku ?? undefined, uom: i.uom ?? p?.baseUom ?? undefined, qty: i.qty, remarks: i.remarks ?? undefined };
          }),
        });
      }
      await tx.vehicleMovementHistory.create({
        data: {
          tenantId: user.tenantId, businessId: scope.businessId ?? undefined, branchId: scope.branchId ?? undefined,
          vehicleId: input.vehicleId, dispatchExecutionId: input.dispatchExecutionId ?? undefined, gateEntryId: entry.id,
          eventType: "GateIn", eventAt: new Date(), actorUserId: user.id, actorName: user.fullName ?? null,
          remarks: `Gate entry ${gateEntryNo} recorded`,
        },
      });
      return entry.id;
    }, { maxWait: 10_000, timeout: 30_000 });
    await writeAudit(prisma, user, { action: "vehicle_gate_entry.create", entity: "VehicleGateEntry", entityId: id, summary: `Vehicle gate entry created for vehicle #${input.vehicleId}`, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null, ip: requestMeta(req).ip });

    // Vehicle Trip Management — best-effort, non-fatal side effect (same
    // convention as GRN's own post-create back-links): every gate entry, Sales
    // or Purchase, gets an auto-created/linked Trip so the vehicle's
    // operational journey is tracked without touching gate entry logic itself.
    try {
      await createOrLinkTripForGateEntry({
        tenantId: user.tenantId, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null,
        gateEntryId: id, gateEntryNo: input.gateEntryNo || `GATE-${id}`, entryType: input.entryType ?? "Dispatch",
        vehicleId: input.vehicleId, driverId: input.driverId ?? null, transportCompanyId: input.transportCompanyId ?? null,
        supplierName: supplierName ?? null, customerName: customerName ?? null, deliveryAddress: deliveryAddress ?? null,
        location: location ?? null, sourceWarehouse: sourceWarehouse ?? null, destinationWarehouse: destinationWarehouse ?? null,
        expectedMaterial: input.expectedMaterial ?? null, expectedLoadWeight: input.expectedLoadWeight ?? null,
        createdBy: user.id,
      });
    } catch (e) { console.error("[transport/gate-entry] trip auto-create failed (non-fatal)", e); }

    return NextResponse.json({ ok: true, message: "Gate entry recorded.", id }, { status: 201 });
  } catch (err) {
    console.error("[transport/gate-entry] create error", err);
    return NextResponse.json({ ok: false, message: "Could not save the gate entry." }, { status: 500 });
  }
}

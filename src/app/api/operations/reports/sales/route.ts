import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { getSessionUser } from "@/lib/auth/session";
import { getActiveScope, scopeWhere } from "@/lib/auth/scope";
import { requirePermission } from "@/lib/auth/guard";

const PERM = "operations.reports";
const num = (v: Prisma.Decimal | number | null | undefined) => (v == null ? 0 : Number(v));
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface SalesReportRow {
  id: string; date: string; invoiceNo: string; time: string; type: "Cash" | "Credit";
  customerName: string; vehicleNo: string; deliveryTo: string; productName: string;
  price: number; qty: number; uom: string; subTotal: number; vehicleRent: number; tax: number;
  transitPass: number; driverBata: number; total: number; createdByName: string;
}

// GET /api/operations/reports/sales — per-DC sales lines for a date range
// (replicates the "Sales Report" paper report: filters, one row per product
// line, grouped by date on screen, Report Summary + Product Sales Summary
// blocks).
//
// Sourced from Delivery Challan (DC) — a dispatch counts the moment its DC is
// generated (status "Generated"/"Printed", not "Draft"/"Cancelled"), not only
// once a Sales Invoice is later posted against it. Shops on Manual Sales
// Invoice Posting (Dispatch Configuration) can go days between a DC and its
// invoice, or never post one for some dispatches at all — this used to leave
// those dispatches invisible here the whole time. Line-level figures
// (price/qty/taxable/tax) come straight from the Load & Dispatch's own items,
// which already carry their final resolved values (discount/tax already
// applied at dispatch time) — identical to what a later-posted Sale's own
// lines would show, just available one step earlier in the pipeline. Once a
// Sales Invoice DOES exist for a dispatch, its invoice number and totals are
// preferred over the DC's own (see `sale` below) so the report reads
// naturally either way; the one simplification versus a posted Sale is the
// bill-level Discount Engine's cross-line reduction (sales-order-sourced
// dispatches only — Direct Customer Dispatch already resolves its discount
// per-line, so this doesn't affect that, the common case) — the Report
// Summary's `total`/`roundOff` can shift slightly once that posts, same as
// any "before invoicing" figure would.
export async function GET(req: Request) {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ ok: false, message: "Not signed in." }, { status: 401 });
  const denied = await requirePermission(user, PERM);
  if (denied) return denied;

  const url = new URL(req.url);
  const from = url.searchParams.get("from") || new Date().toISOString().slice(0, 10);
  const to = url.searchParams.get("to") || new Date().toISOString().slice(0, 10);
  const type = url.searchParams.get("type"); // "cash" | "credit" | null (all)
  const customerName = (url.searchParams.get("customer") ?? "").trim();
  const vehicleNo = (url.searchParams.get("vehicleNo") ?? "").trim();
  const productId = url.searchParams.get("productId");
  const q = (url.searchParams.get("q") ?? "").trim();

  const scope = await getActiveScope(user);
  const dcs = await prisma.deliveryChallan.findMany({
    where: { ...scopeWhere(scope, { branch: true }), status: { not: "Cancelled" }, dcDate: { gte: from, lte: to }, loadDispatchId: { not: null } },
    orderBy: [{ dcDate: "asc" }, { id: "asc" }],
    take: 5000,
  });

  const dispatchIds = Array.from(new Set(dcs.map((d) => d.loadDispatchId).filter((v): v is number => v != null)));
  const dispatches = dispatchIds.length
    ? await prisma.loadDispatch.findMany({ where: { id: { in: dispatchIds } }, include: { items: { where: { deletedAt: null } } } })
    : [];
  const dispatchById = new Map(dispatches.map((d) => [d.id, d]));

  // A Sales Invoice already posted for some of these — its invoice number
  // and finalized totals (bill-level discount, exact rounding) take over the
  // DC's own approximations for that row, once it exists.
  const saleIds = Array.from(new Set(dispatches.map((d) => d.saleId).filter((v): v is number => v != null)));
  const sales = saleIds.length ? await prisma.sale.findMany({ where: { id: { in: saleIds } } }) : [];
  const saleById = new Map(sales.map((s) => [s.id, s]));

  const vehicleIds = Array.from(new Set(dispatches.map((d) => d.vehicleId).filter((v): v is number => v != null)));
  const createdByIds = Array.from(new Set(dispatches.map((d) => d.createdBy).filter((v): v is number => v != null)));
  const [vehicles, users] = await Promise.all([
    vehicleIds.length ? prisma.vehicleMaster.findMany({ where: { id: { in: vehicleIds } }, select: { id: true, vehicleNo: true } }) : [],
    createdByIds.length ? prisma.user.findMany({ where: { id: { in: createdByIds } }, select: { id: true, fullName: true } }) : [],
  ]);
  const vMap = new Map(vehicles.map((v) => [v.id, v.vehicleNo]));
  const uMap = new Map(users.map((u) => [u.id, u.fullName]));

  let rows: SalesReportRow[] = [];
  // DC id → its per-line rows' ids (for Report Summary de-dup below, keyed
  // the same way the old Sale-based version keyed by Sale id).
  for (const dc of dcs) {
    const doc = dc.loadDispatchId != null ? dispatchById.get(dc.loadDispatchId) : undefined;
    if (!doc) continue; // DC exists but its dispatch was hard-deleted — skip rather than show a blank row
    const sale = doc.saleId != null ? saleById.get(doc.saleId) : undefined;
    const saleType: "Cash" | "Credit" = (sale ? sale.paymentStatus === "Credit" : doc.paymentMode === "Credit") ? "Credit" : "Cash";
    const invoiceNo = sale?.invoiceNo ?? dc.dcNo;
    const customerLabel = dc.customerName ?? doc.partyName ?? "Walk-in";
    const deliveryTo = dc.deliveryAddress ?? doc.deliveryAddress ?? "—";
    const vehicleLabel = doc.vehicleId != null ? vMap.get(doc.vehicleId) ?? "—" : "—";
    const createdByName = doc.createdByName ?? (doc.createdBy != null ? uMap.get(doc.createdBy) : null) ?? "—";
    const time = (dc.generatedAt ?? dc.createdAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
    // Invoice-level total once posted (exact, discount-engine-settled);
    // otherwise a best-effort sum from the dispatch's own items + transport
    // cost (see the module doc comment above for what this can miss).
    const saleTotal = sale ? num(sale.total) : null;
    for (const it of doc.items) {
      rows.push({
        id: `${dc.id}-${it.id}`, date: dc.dcDate, invoiceNo, time,
        type: saleType, customerName: customerLabel, vehicleNo: vehicleLabel,
        deliveryTo, productName: it.productName, price: num(it.rate), qty: num(it.dispatchedQty), uom: it.uom ?? "",
        subTotal: num(it.taxableValue), vehicleRent: num(doc.vehicleRent), tax: num(it.taxAmount), transitPass: num(doc.transitPassAmount), driverBata: num(doc.driverBattaAmount),
        total: saleTotal ?? r2(num(it.taxableValue) + num(it.taxAmount) + num(doc.vehicleRent) + num(doc.transitPassAmount)),
        createdByName,
      });
    }
  }

  // Filter option lists, computed before the below filters are applied.
  const filterOptions = {
    vehicles: Array.from(new Set(rows.map((r) => r.vehicleNo).filter((v) => v !== "—"))).sort(),
    customers: Array.from(new Set(rows.map((r) => r.customerName))).sort(),
    products: Array.from(new Map(dispatches.flatMap((d) => d.items.map((it) => [it.productId, it.productName] as const))).entries()).map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
  };

  if (type === "cash") rows = rows.filter((r) => r.type === "Cash");
  if (type === "credit") rows = rows.filter((r) => r.type === "Credit");
  if (customerName) rows = rows.filter((r) => r.customerName.toLowerCase().includes(customerName.toLowerCase()));
  if (vehicleNo) rows = rows.filter((r) => r.vehicleNo.toLowerCase().includes(vehicleNo.toLowerCase()));
  if (productId) { const pid = Number(productId); const line = new Set(dispatches.flatMap((d) => d.items.filter((it) => it.productId === pid).map((it) => `${d.deliveryChallanId}-${it.id}`))); rows = rows.filter((r) => line.has(r.id)); }
  if (q) { const ql = q.toLowerCase(); rows = rows.filter((r) => r.invoiceNo.toLowerCase().includes(ql) || r.customerName.toLowerCase().includes(ql) || r.vehicleNo.toLowerCase().includes(ql)); }

  // Report Summary — de-duplicated per DC (not per line) so invoice-level
  // totals (tax/rent/pass/batta/roundoff/grand total) aren't multiplied by
  // however many product lines a DC has.
  const seenDcIds = new Set(rows.map((r) => r.id.split("-")[0]));
  const summaryDcs = dcs.filter((dc) => seenDcIds.has(String(dc.id)));
  const totalLoads = summaryDcs.length;
  let subTotal = 0, tax = 0, roundOff = 0, total = 0, vehicleRentTotal = 0, passTotal = 0, driverBataTotal = 0;
  for (const dc of summaryDcs) {
    const doc = dc.loadDispatchId != null ? dispatchById.get(dc.loadDispatchId) : undefined;
    if (!doc) continue;
    const sale = doc.saleId != null ? saleById.get(doc.saleId) : undefined;
    const itemsTaxable = doc.items.reduce((s, it) => s + num(it.taxableValue), 0);
    const itemsTax = doc.items.reduce((s, it) => s + num(it.taxAmount), 0);
    subTotal += sale ? num(sale.taxableValue) : itemsTaxable;
    tax += sale ? num(sale.taxTotal) : itemsTax;
    roundOff += sale ? num(sale.roundOff) : 0;
    total += sale ? num(sale.total) : r2(itemsTaxable + itemsTax + num(doc.vehicleRent) + num(doc.transitPassAmount));
    vehicleRentTotal += num(doc.vehicleRent);
    passTotal += num(doc.transitPassAmount);
    driverBataTotal += num(doc.driverBattaAmount);
  }
  subTotal = r2(subTotal); tax = r2(tax); roundOff = r2(roundOff); total = r2(total);
  vehicleRentTotal = r2(vehicleRentTotal); passTotal = r2(passTotal); driverBataTotal = r2(driverBataTotal);

  const productMap = new Map<string, { uom: string; qty: number; net: number }>();
  for (const r of rows) {
    const cur = productMap.get(r.productName) ?? { uom: r.uom, qty: 0, net: 0 };
    cur.qty = r2(cur.qty + r.qty); cur.net = r2(cur.net + r.subTotal + r.tax); productMap.set(r.productName, cur);
  }
  const productSalesSummary = Array.from(productMap.entries()).map(([name, v]) => ({ name, uom: v.uom, qty: v.qty, net: v.net }));

  return NextResponse.json({
    ok: true, rows, filterOptions,
    summary: {
      report: { totalLoads, subTotal, vehicleRent: vehicleRentTotal, tax, transitPass: passTotal, driverBata: driverBataTotal, roundOff, total },
      productSalesSummary,
    },
  });
}

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import type { ActiveScope } from "@/lib/auth/scope";
import { writeAudit, type AuditActor } from "@/lib/audit/log";
import { createDispatch, postDispatch, loadRequestForDispatch } from "@/lib/warehouse/dispatch";
import { postMovement, consumeLots } from "@/lib/inventory/ledger";
import { createSaleTx, type PreparedSale } from "@/lib/sales/createSale";
import { enqueueNotificationEvent } from "@/lib/whatsapp/events";
import { evaluateForSale } from "@/lib/discount/service";
import { getDispatchConfig } from "@/lib/settings/dispatchConfig";
import { getAccountingConfig } from "@/lib/settings/accountingConfig";
import type { AccountingConfigData } from "@/lib/settings/accountingConfigDefaults";
import { ACC } from "@/lib/accounting/accounts";
import { postJournal, type JLineInput } from "@/lib/accounting/post";
import { computeDriverBatta, computeTransitPass, roundInvoiceTotal } from "@/lib/settings/transportConfigDefaults";
import type { TransportConfigData } from "@/lib/settings/transportConfigDefaults";
import type { TerminalStamp } from "@/lib/pos/terminalContext";
import type { LoadDispatchItemDto } from "@/lib/contracts/loadDispatch";

/**
 * Load & Dispatch — the single warehouse-execution screen. Absorbs the old
 * Dispatch Execution + Loading Confirmation screens; Stock Transfer Dispatch
 * is no longer a user-facing screen — for docType=StockTransfer this engine
 * creates the backing StockTransferDispatch row internally (reusing the
 * EXISTING createDispatch()/loadRequestForDispatch() from
 * src/lib/warehouse/dispatch.ts, no reimplementation) and calls the EXISTING
 * postDispatch() at completion — the actual stock+GL movement is untouched.
 * For Customer dispatches, Complete Load & Dispatch itself reduces stock
 * (reusing the same postMovement()/consumeLots() primitives everything else
 * in the app uses — src/lib/inventory/ledger.ts) since goods physically leave
 * the warehouse the moment loading is complete, not whenever an invoice
 * eventually posts. An explicit "Delivery Challan" click then creates a
 * DeliveryChallan and, per Dispatch Configuration's posting method, calls the
 * EXISTING createSaleTx() (src/lib/sales/createSale.ts) with
 * skipInventoryMovement so that already-moved stock is never moved twice —
 * this engine never posts GL itself for any docType.
 */

type Actor = AuditActor & { fullName?: string | null };
const num = (v: unknown) => (v == null ? 0 : Number(v));
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** Single source of truth for a dispatch line's discount/tax math — used by
 * dispatch creation here AND by the item-replace/payment-resync paths in
 * src/app/api/warehouse/load-dispatch/[id]/route.ts, so a fix never has to
 * be applied in more than one place again. `discPct` always wins when given:
 * every caller (Direct Customer Dispatch, Sales-Order-loaded dispatch, the
 * Load & Dispatch item-edit save) only ever sends discPct, never a real
 * discAmount — and the contract's discAmount field defaults to 0 via zod
 * when omitted, so trusting a "provided" discAmount first (0 counts as
 * "provided") silently discarded every % discount and taxed the full
 * undiscounted gross instead. Only a caller with NO discPct at all falls
 * back to a literal discAmount. */
export function computeDispatchLineAmounts(input: { rate: number; qty: number; discPct?: number | null; discAmount?: number | null; taxPct?: number | null }): { gross: number; discPct: number | null; discAmount: number; taxableValue: number; taxPct: number | null; taxAmount: number; value: number } {
  const gross = r2(input.qty * input.rate);
  const discPct = input.discPct != null ? Number(input.discPct) : null;
  const discAmount = discPct != null ? r2(gross * (discPct / 100)) : r2(Number(input.discAmount) || 0);
  const taxableValue = r2(Math.max(0, gross - discAmount));
  const taxPct = input.taxPct != null ? Number(input.taxPct) : null;
  const taxAmount = taxPct ? r2(taxableValue * (taxPct / 100)) : 0;
  const value = r2(taxableValue + taxAmount);
  return { gross, discPct, discAmount, taxableValue, taxPct, taxAmount, value };
}
const r3 = (n: number) => Math.round((Number(n) || 0) * 1000) / 1000;

// docType-specific suffix appended after the configurable base prefix
// (Dispatch Configuration's fields.dispatchNoPrefix, default "LD") — e.g.
// base "LD" + StockTransfer -> "LD-ST-00001".
const DOC_SUFFIX: Record<string, string> = {
  Customer: "", StockTransfer: "-ST", PurchaseReturn: "-PR", SalesReturnPickup: "-SR",
  ProductionTransfer: "-PT", JobWork: "-JW", Others: "-OT",
};

async function assignDispatchNo(tx: Prisma.TransactionClient, docType: string, id: number, basePrefix: string) {
  const prefix = `${basePrefix || "LD"}${DOC_SUFFIX[docType] ?? ""}`;
  const dispatchNo = `${prefix}-${String(id).padStart(5, "0")}`;
  await tx.loadDispatch.update({ where: { id }, data: { dispatchNo } });
  return dispatchNo;
}

/** Best-effort: find an existing Vehicle Gate Entry already raised for this
 * reference, so Section 3 (Transport Info) can auto-load without the user
 * re-entering it. Not required — a Load & Dispatch can be drafted before any
 * gate entry exists. */
async function findLinkedGateEntry(tenantId: number, dispatchType: string, referenceNo: string | null) {
  if (!referenceNo) return null;
  return prisma.vehicleGateEntry.findFirst({
    where: { tenantId, dispatchType, referenceNo, deletedAt: null },
    orderBy: { id: "desc" },
  });
}

/* --------------------------------------------------- Sales-Order based load */
export interface LoadFromSalesOrderInput { salesOrderId: number; dispatchDate: string; warehouse?: string | null }

export async function loadFromSalesOrder(scope: ActiveScope, user: Actor, input: LoadFromSalesOrderInput) {
  const so = await prisma.salesDocument.findFirst({
    where: { id: input.salesOrderId, tenantId: scope.tenantId, docType: "order" },
    include: { items: true },
  });
  if (!so) throw new Error("Sales Order not found.");
  const remaining = so.items.filter((it) => num(it.qty) - num(it.deliveredQty) > 0.001);
  if (!remaining.length) throw new Error("This Sales Order has nothing left to dispatch.");
  const cfg = await getDispatchConfig(user);

  const totalQty = remaining.reduce((s, it) => s + (num(it.qty) - num(it.deliveredQty)), 0);
  const totalValue = remaining.reduce((s, it) => {
    const lineRemaining = num(it.qty) - num(it.deliveredQty);
    const unitValue = num(it.qty) > 0 ? num(it.lineValue) / num(it.qty) : 0;
    return s + lineRemaining * unitValue;
  }, 0);

  const gateEntry = await findLinkedGateEntry(scope.tenantId, "Customer", so.docNo);

  const id = await prisma.$transaction(async (tx) => {
    const doc = await tx.loadDispatch.create({
      data: {
        tenantId: scope.tenantId, businessId: scope.businessId ?? undefined, branchId: scope.branchId ?? undefined,
        dispatchNo: "TMP", dispatchDate: input.dispatchDate, docType: "Customer",
        sourceRefType: "SALES_ORDER", sourceRefId: so.id, sourceRefNo: so.docNo,
        partyType: "Customer", partyId: so.customerId ?? undefined, partyName: so.customerName ?? undefined,
        deliveryAddress: so.deliveryAddress ?? undefined, warehouse: input.warehouse ?? so.warehouse ?? undefined,
        vehicleGateEntryId: gateEntry?.id ?? undefined,
        transportCompanyId: gateEntry?.transportCompanyId ?? undefined, vehicleId: gateEntry?.vehicleId ?? undefined,
        vehicleType: gateEntry?.vehicleType ?? undefined, driverName: gateEntry?.driverName ?? undefined,
        driverMobile: gateEntry?.driverMobile ?? undefined, driverLicenseNo: gateEntry?.driverLicenseNo ?? undefined,
        status: "Draft", totalProducts: remaining.length, totalQty: r3(totalQty), totalPackages: 0,
        createdBy: user.id, createdByName: user.fullName ?? undefined,
        items: {
          create: remaining.map((it) => {
            const lineRemaining = num(it.qty) - num(it.deliveredQty);
            const unitRate = num(it.qty) > 0 ? num(it.rate) : 0;
            return {
              tenantId: scope.tenantId, productId: it.productId ?? 0, productName: it.productName, sku: it.sku,
              uom: it.uom, allocatedQty: lineRemaining, dispatchedQty: lineRemaining, pendingQty: 0,
              rate: unitRate, value: r2(lineRemaining * unitRate),
            };
          }),
        },
      },
      select: { id: true },
    });
    await assignDispatchNo(tx, "Customer", doc.id, cfg.fields.dispatchNoPrefix);
    return doc.id;
  }, { maxWait: 10_000, timeout: 30_000 });
  await writeAudit(prisma, user, { action: "load_dispatch.create", entity: "LoadDispatch", entityId: id, summary: `Loaded Customer dispatch from Sales Order ${so.docNo}`, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null });
  return { id };
}

/* ----------------------------------------------- Direct customer dispatch */
export interface DirectDispatchItemInput {
  productId: number; productName?: string; sku?: string | null; uom?: string | null; batchNo?: string | null;
  dispatchedQty: number; rate?: number | null; discPct?: number | null; discAmount?: number; taxPct?: number | null;
  remarks?: string | null;
}
export interface PaymentSplitLine { mode: string; amount: number; reference?: string | null }
export interface PaymentCollectionInput {
  paymentMode: "Full" | "Partial" | "Credit"; paymentAmount?: number | null; paymentMethod?: string | null;
  bankId?: number | null; bankName?: string | null; bankAccount?: string | null;
  paymentSplits?: PaymentSplitLine[] | null;
}
export interface DirectCustomerDispatchInput {
  dispatchDate: string; customerId?: number | null; customerName?: string | null; deliveryAddress?: string | null;
  warehouse?: string | null; areaId?: number | null;
  vehicleGateEntryId?: number | null; transportCompanyId?: number | null; vehicleId?: number | null; vehicleType?: string | null;
  driverName?: string | null; driverMobile?: string | null; driverLicenseNo?: string | null;
  helperName?: string | null; helperMobile?: string | null; sealNumber?: string | null;
  payment?: PaymentCollectionInput;
  // Payment Details section — see the field comments on directCustomerDispatchInput
  // in src/lib/contracts/loadDispatch.ts for exactly what each one means.
  vehicleRent?: number; transitPassQty?: number; transitPassRefNo?: string | null; driverBattaMode?: "Adjustment" | "Payment"; driverBattaPaymentMode?: string | null;
  remarks?: string | null; items: DirectDispatchItemInput[];
}

export async function createDirectCustomerDispatch(scope: ActiveScope, user: Actor, input: DirectCustomerDispatchInput) {
  if (!input.items.length) throw new Error("Add at least one item.");
  const productIds = Array.from(new Set(input.items.map((i) => i.productId)));

  // Dispatch Configuration, the item catalog lookup, and the (optional)
  // linked Vehicle Gate Entry are all independent reads — fired together
  // instead of 3 sequential round trips.
  const [cfg, prods, gateEntry] = await Promise.all([
    getDispatchConfig(user),
    prisma.product.findMany({ where: { id: { in: productIds }, tenantId: scope.tenantId }, select: { id: true, name: true, sku: true, baseUom: true, gstRate: true } }),
    // Auto-load Transport Info from the linked Vehicle Gate Entry when given,
    // used as a fallback for whichever fields the client didn't already send
    // (the client typically pre-fills these itself, but this keeps the server
    // authoritative if the client omits them).
    input.vehicleGateEntryId
      ? prisma.vehicleGateEntry.findFirst({ where: { id: input.vehicleGateEntryId, tenantId: scope.tenantId } })
      : Promise.resolve(null),
  ]);
  if (!cfg.flags.allowDirectCustomerDispatch || !cfg.flags.allowDispatchWithoutSalesOrder) {
    throw new Error("Direct customer dispatch (without a Sales Order) is disabled in Dispatch Configuration.");
  }
  const byId = new Map(prods.map((p) => [p.id, p]));
  if (prods.length !== productIds.length) throw new Error("One or more items are not in your catalog.");

  let totalQty = 0, totalValue = 0;
  const items = input.items.map((i) => {
    const p = byId.get(i.productId)!;
    const qty = r3(Number(i.dispatchedQty) || 0);
    const rate = i.rate != null ? Number(i.rate) : 0;
    const fallbackTaxPct = Number(String(p.gstRate ?? "0").replace(/[^0-9.]/g, "")) || null;
    const { gross, discPct, discAmount, taxableValue, taxPct, taxAmount, value } = computeDispatchLineAmounts({
      rate, qty, discPct: i.discPct, discAmount: i.discAmount, taxPct: i.taxPct ?? fallbackTaxPct,
    });
    totalQty += qty; totalValue += value;
    return {
      tenantId: scope.tenantId, productId: i.productId, productName: i.productName || p.name, sku: i.sku ?? p.sku,
      uom: i.uom ?? p.baseUom, batchNo: i.batchNo ?? undefined, allocatedQty: qty, dispatchedQty: qty, pendingQty: 0,
      rate, discPct: discPct ?? undefined, discAmount, taxPct: taxPct ?? undefined, taxableValue, taxAmount, value,
      remarks: i.remarks ?? undefined,
    };
  });

  // Driver Batta and (in AutoNetWeight mode) Transit Pass qty are always
  // derived from the dispatched Ton quantity server-side — never trusted
  // verbatim from the client, since these feed the actual invoice/collection
  // amounts. "Ton" is matched case-insensitively against each line's own uom,
  // same convention as the Kg-to-Ton net-weight conversion elsewhere.
  const tonQty = items.reduce((s, it) => s + ((it.uom || "").toLowerCase() === "ton" ? num(it.dispatchedQty) : 0), 0);
  const driverBattaAmount = r2(computeDriverBatta(cfg, tonQty));
  const transitPassQty = cfg.fields.transitPassQtyMode === "AutoNetWeight" ? tonQty : Math.max(0, Number(input.transitPassQty) || 0);
  const transitPassRate = Number(cfg.fields.transitPassPerTon) || 0;
  const transitPassAmount = r2(computeTransitPass(cfg, transitPassQty));
  const vehicleRent = Math.max(0, Number(input.vehicleRent) || 0);

  const payment = input.payment;
  const id = await prisma.$transaction(async (tx) => {
    const doc = await tx.loadDispatch.create({
      data: {
        tenantId: scope.tenantId, businessId: scope.businessId ?? undefined, branchId: scope.branchId ?? undefined,
        dispatchNo: "TMP", dispatchDate: input.dispatchDate, docType: "Customer", sourceRefType: "DIRECT",
        partyType: "Customer", partyId: input.customerId ?? undefined, partyName: input.customerName ?? undefined,
        deliveryAddress: input.deliveryAddress ?? undefined, warehouse: input.warehouse ?? undefined, areaId: input.areaId ?? undefined,
        vehicleGateEntryId: input.vehicleGateEntryId ?? undefined,
        transportCompanyId: input.transportCompanyId ?? gateEntry?.transportCompanyId ?? undefined,
        vehicleId: input.vehicleId ?? gateEntry?.vehicleId ?? undefined,
        vehicleType: input.vehicleType ?? gateEntry?.vehicleType ?? undefined,
        driverName: input.driverName ?? gateEntry?.driverName ?? undefined,
        driverMobile: input.driverMobile ?? gateEntry?.driverMobile ?? undefined,
        driverLicenseNo: input.driverLicenseNo ?? gateEntry?.driverLicenseNo ?? undefined,
        helperName: input.helperName ?? gateEntry?.helperName ?? undefined,
        helperMobile: input.helperMobile ?? gateEntry?.helperMobile ?? undefined,
        sealNumber: input.sealNumber ?? undefined,
        paymentMode: payment?.paymentMode ?? undefined, paymentAmount: payment?.paymentAmount ?? undefined,
        paymentMethod: payment?.paymentMethod ?? undefined, bankId: payment?.bankId ?? undefined,
        bankName: payment?.bankName ?? undefined, bankAccount: payment?.bankAccount ?? undefined,
        paymentSplits: (payment?.paymentSplits as Prisma.InputJsonValue | undefined) ?? undefined,
        vehicleRent, transitPassQty, transitPassRefNo: input.transitPassRefNo?.trim() || undefined, transitPassRate, transitPassAmount, driverBattaAmount,
        driverBattaMode: input.driverBattaMode ?? "Adjustment",
        driverBattaPaymentMode: input.driverBattaPaymentMode ?? undefined,
        remarks: input.remarks ?? undefined,
        status: "Draft", totalProducts: items.length, totalQty: r3(totalQty), totalPackages: 0,
        createdBy: user.id, createdByName: user.fullName ?? undefined,
        items: { create: items },
      },
      select: { id: true },
    });
    await assignDispatchNo(tx, "Customer", doc.id, cfg.fields.dispatchNoPrefix);
    // The physical vehicle flow (Gate Entry → Loading) ends once its dispatch is
    // recorded here — flip the linked Gate Entry straight to Completed so the
    // Vehicle Gate Entry list reflects that this reference is done.
    if (input.vehicleGateEntryId) {
      await tx.vehicleGateEntry.updateMany({ where: { id: input.vehicleGateEntryId, tenantId: scope.tenantId }, data: { status: "Completed" } });
    }
    return doc.id;
  }, { maxWait: 10_000, timeout: 30_000 });
  await writeAudit(prisma, user, { action: "load_dispatch.create", entity: "LoadDispatch", entityId: id, summary: `Direct Customer dispatch created (${totalQty} qty, ${totalValue.toFixed(2)})`, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null });
  return { id };
}

/* ------------------------------------------------ Stock Transfer based load */
export interface LoadFromTransferRequestInput { transferRequestId: number; dispatchDate: string }

/** Auto-loads from a Transfer Request's Stock Allocation (reusing the EXISTING
 * loadRequestForDispatch() + createDispatch() from src/lib/warehouse/dispatch.ts
 * — no reimplementation of allocation-reading logic). Creates the backing
 * StockTransferDispatch (Draft, not user-facing) right away so its items stay
 * consistent with what's shown here; postDispatch() only fires at completion. */
export async function loadFromTransferRequest(scope: ActiveScope, user: Actor, input: LoadFromTransferRequestInput) {
  const { header, items } = await loadRequestForDispatch(scope, input.transferRequestId);
  if (!items.length) throw new Error("Nothing available to dispatch for this transfer request.");
  const cfg = await getDispatchConfig(user);

  const std = await createDispatch(scope, user, {
    dispatchType: "Transfer Request Based", dispatchDate: input.dispatchDate, referenceId: input.transferRequestId,
    destinationBranchId: header.destinationBranchId, priority: header.priority,
    items: items.map((it) => ({
      productId: it.productId, productName: it.productName, sku: it.sku, uom: it.uom,
      batchNo: it.batchNo, mfgDate: it.mfgDate, expiryDate: it.expiryDate, serials: it.serials,
      availableQty: it.availableQty, requestedQty: it.requestedQty, allocatedQty: it.allocatedQty,
      pickedQty: 0, dispatchQty: it.dispatchQty, unitCost: it.unitCost,
    })),
  });

  const id = await prisma.$transaction(async (tx) => {
    const doc = await tx.loadDispatch.create({
      data: {
        tenantId: scope.tenantId, businessId: scope.businessId ?? undefined, branchId: header.sourceBranchId,
        dispatchNo: "TMP", dispatchDate: input.dispatchDate, docType: "StockTransfer",
        sourceRefType: "TRANSFER_REQUEST", sourceRefId: input.transferRequestId, sourceRefNo: header.referenceNo,
        stockTransferDispatchId: std.id,
        partyType: "Branch", partyId: header.destinationBranchId, partyName: header.destinationName,
        warehouse: header.sourceWarehouse ?? undefined, destinationWarehouse: header.destinationWarehouse ?? undefined,
        status: "Draft", totalProducts: items.length,
        totalQty: r3(items.reduce((s, it) => s + num(it.dispatchQty), 0)),
        totalPackages: 0,
        createdBy: user.id, createdByName: user.fullName ?? undefined,
        items: {
          create: items.map((it) => ({
            tenantId: scope.tenantId, productId: it.productId, productName: it.productName, sku: it.sku, uom: it.uom,
            batchNo: it.batchNo, mfgDate: it.mfgDate, expiryDate: it.expiryDate,
            allocatedQty: r3(num(it.allocatedQty)), dispatchedQty: r3(num(it.dispatchQty)),
            pendingQty: r3(Math.max(0, num(it.requestedQty) - num(it.dispatchQty))),
            rate: num(it.unitCost), value: r2(num(it.dispatchQty) * num(it.unitCost)),
          })),
        },
      },
      select: { id: true },
    });
    await assignDispatchNo(tx, "StockTransfer", doc.id, cfg.fields.dispatchNoPrefix);
    return doc.id;
  }, { maxWait: 10_000, timeout: 30_000 });
  await writeAudit(prisma, user, { action: "load_dispatch.create", entity: "LoadDispatch", entityId: id, summary: `Loaded Stock Transfer dispatch from ${header.referenceNo}`, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null });
  return { id };
}

/* -------------------------------------------------------- other docTypes */
export interface OtherDispatchInput {
  docType: "PurchaseReturn" | "SalesReturnPickup" | "ProductionTransfer" | "JobWork" | "Others";
  dispatchDate: string; partyName?: string | null; warehouse?: string | null; areaId?: number | null; remarks?: string | null;
  items?: DirectDispatchItemInput[];
}

/** Phase-1 physical tracking only — no stock-moving engine exists yet for
 * these docTypes (matches the original Transport module's scope decision). */
export async function createOtherDispatch(scope: ActiveScope, user: Actor, input: OtherDispatchInput) {
  const cfg = await getDispatchConfig(user);
  const items = input.items ?? [];
  const productIds = Array.from(new Set(items.map((i) => i.productId)));
  const prods = productIds.length ? await prisma.product.findMany({ where: { id: { in: productIds }, tenantId: scope.tenantId }, select: { id: true, name: true, sku: true, baseUom: true } }) : [];
  const byId = new Map(prods.map((p) => [p.id, p]));

  let totalQty = 0;
  const created = items.map((i) => {
    const p = byId.get(i.productId);
    const qty = r3(Number(i.dispatchedQty) || 0);
    totalQty += qty;
    return { tenantId: scope.tenantId, productId: i.productId, productName: i.productName || p?.name || "", sku: i.sku ?? p?.sku, uom: i.uom ?? p?.baseUom, allocatedQty: qty, dispatchedQty: qty, pendingQty: 0, rate: i.rate ?? undefined, value: 0 };
  });

  const id = await prisma.$transaction(async (tx) => {
    const doc = await tx.loadDispatch.create({
      data: {
        tenantId: scope.tenantId, businessId: scope.businessId ?? undefined, branchId: scope.branchId ?? undefined,
        dispatchNo: "TMP", dispatchDate: input.dispatchDate, docType: input.docType, sourceRefType: "DIRECT",
        partyName: input.partyName ?? undefined, warehouse: input.warehouse ?? undefined, areaId: input.areaId ?? undefined, remarks: input.remarks ?? undefined,
        status: "Draft", totalProducts: created.length, totalQty: r3(totalQty), totalPackages: 0,
        createdBy: user.id, createdByName: user.fullName ?? undefined,
        items: created.length ? { create: created } : undefined,
      },
      select: { id: true },
    });
    await assignDispatchNo(tx, input.docType, doc.id, cfg.fields.dispatchNoPrefix);
    return doc.id;
  }, { maxWait: 10_000, timeout: 30_000 });
  await writeAudit(prisma, user, { action: "load_dispatch.create", entity: "LoadDispatch", entityId: id, summary: `${input.docType} dispatch created (physical tracking only)`, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null });
  return { id };
}

/* ------------------------------------------------------------- completion */
/** The ONLY place that triggers postDispatch (StockTransfer). Validates the
 * spec's prerequisites, item quantities, and moves status Draft/Ready/Loading
 * → Dispatched. Never called from the gate/weighment screens directly. */
export async function completeLoadDispatch(scope: ActiveScope, user: Actor, id: number) {
  const doc = await prisma.loadDispatch.findFirst({ where: { id, tenantId: scope.tenantId }, include: { items: true } });
  if (!doc) throw new Error("Load & Dispatch not found.");
  if (doc.status === "Cancelled") throw new Error("Cannot complete a cancelled dispatch.");
  if (["Dispatched", "Delivery Challan Generated", "Sales Invoice Posted"].includes(doc.status)) throw new Error(`This dispatch is already ${doc.status}.`);

  const cfg = await getDispatchConfig(user);

  // Quantity guard: dispatched ≤ allocated (server-side, mirrors what the UI enforces live).
  for (const it of doc.items) {
    if (num(it.dispatchedQty) > num(it.allocatedQty) + 0.001) {
      throw new Error(`"${it.productName}" — dispatched quantity cannot exceed the allocated quantity.`);
    }
  }

  // Prerequisite: Vehicle Gate Entry / Pre-Loading Weighment, if configured.
  if (doc.vehicleGateEntryId) {
    if (cfg.flags.requireWeighment) {
      const pre = await prisma.preLoadingWeighment.findFirst({ where: { gateEntryId: doc.vehicleGateEntryId, tenantId: scope.tenantId } });
      if (!pre) throw new Error("First Weighment must be completed for the linked Vehicle Gate Entry before completing this dispatch.");
    }
  } else if (cfg.flags.enableVehicleGateEntry && cfg.flags.requireVehicleAssignmentBeforeDispatch) {
    throw new Error("A Vehicle Gate Entry is required before completing this dispatch (per Dispatch Configuration).");
  }

  if (doc.docType === "StockTransfer" && doc.stockTransferDispatchId) {
    await postDispatch(scope, user, doc.stockTransferDispatchId); // existing engine — full stock + GL movement
  }

  let dav = { posted: false, dispatchClearingAmount: 0, dispatchReceivableAmount: 0 };
  if (doc.docType === "Customer") {
    await consumeInventoryForCustomerDispatch(scope, user, doc);
    dav = await postDispatchAccountingVoucher(scope, user, doc);
    await postDriverBattaVoucher(scope, user, doc);
  }

  await prisma.loadDispatch.update({ where: { id }, data: { status: "Dispatched", completedBy: user.id, completedAt: new Date(), dispatchVoucherPosted: dav.posted, dispatchClearingAmount: dav.dispatchClearingAmount, dispatchReceivableAmount: dav.dispatchReceivableAmount } });
  await writeAudit(prisma, user, { action: "load_dispatch.complete", entity: "LoadDispatch", entityId: id, summary: `Completed Load & Dispatch ${doc.dispatchNo}${doc.docType === "StockTransfer" ? " — posted via existing dispatch engine" : doc.docType === "Customer" ? " — stock reduced" : ""}`, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null });

  // The actual "Load & Dispatch submitted" moment — distinct from (and
  // earlier than) "sales_invoice_posted" below, which only fires later from
  // the separate Delivery Challan / Post Invoice actions. customerId is only
  // set for docType "Customer" — Branch/StockTransfer/etc. dispatches have
  // no Customer row to resolve WhatsApp/SMS recipients against (push
  // recipients are unaffected either way, see recipients.ts's push branch).
  void enqueueNotificationEvent({
    event: "dispatch_confirmed", module: "Dispatch", documentType: "LoadDispatch", documentId: id, documentNo: doc.dispatchNo,
    scope: { tenantId: scope.tenantId, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null },
    customerId: doc.partyType === "Customer" ? doc.partyId : null, createdBy: user.id,
    fields: {
      partyName: doc.partyName ?? "", dispatchNo: doc.dispatchNo, dispatchDate: doc.dispatchDate,
      driverName: doc.driverName ?? "", vehicleType: doc.vehicleType ?? "", docType: doc.docType,
    },
  });

  return { status: "Dispatched" as const };
}

/** Reduces stock the moment a Customer dispatch completes (reuses postMovement/
 * consumeLots — the same primitives Opening Stock/GRN/POS use, nothing new).
 * Resolves each line's actual batch/cost via FEFO/FIFO when no specific batch
 * was captured, falling back to an unconstrained draw if the requested batch
 * is short (mirrors postSaleLineMovements' own fallback in src/lib/sales/postSaleLine.ts).
 * Stores the resolved cost/batch on the LoadDispatchItem so the Sales Invoice,
 * whenever it posts, uses skipInventoryMovement and never re-consumes stock. */
async function consumeInventoryForCustomerDispatch(
  scope: ActiveScope, user: Actor,
  doc: { id: number; warehouse: string | null; areaId: number | null; dispatchDate: string; dispatchNo: string; items: { id: number; productId: number; dispatchedQty: Prisma.Decimal; batchNo: string | null; mfgDate: string | null; expiryDate: string | null }[] },
) {
  await prisma.$transaction(async (tx) => {
    for (const it of doc.items) {
      const qty = num(it.dispatchedQty);
      if (qty <= 0) continue;
      let res = await consumeLots(tx, scope.tenantId, scope.branchId ?? null, it.productId, doc.warehouse, qty, { batchNo: it.batchNo ?? undefined });
      if (res.taken < qty - 0.001) {
        const shortfall = r3(qty - res.taken);
        const fallback = await consumeLots(tx, scope.tenantId, scope.branchId ?? null, it.productId, doc.warehouse, shortfall);
        res = { cost: r2(res.cost + fallback.cost), taken: qty, batchNo: res.batchNo ?? fallback.batchNo, mfgDate: res.mfgDate ?? fallback.mfgDate, expiryDate: res.expiryDate ?? fallback.expiryDate, grnId: res.grnId ?? fallback.grnId };
      }
      await postMovement(tx, {
        tenantId: scope.tenantId, businessId: scope.businessId ?? undefined, branchId: scope.branchId ?? undefined,
        productId: it.productId, txnType: "SALES", direction: "OUT", qty, rate: res.cost, warehouse: doc.warehouse, areaId: doc.areaId,
        batchNo: it.batchNo ?? res.batchNo, mfgDate: it.mfgDate ?? res.mfgDate, expiryDate: it.expiryDate ?? res.expiryDate,
        refType: "LOAD_DISPATCH", refId: it.id, refNo: doc.dispatchNo, txnDate: doc.dispatchDate, createdBy: user.id,
      });
      await tx.loadDispatchItem.update({
        where: { id: it.id },
        data: { cost: res.cost, batchNo: it.batchNo ?? res.batchNo ?? undefined, mfgDate: it.mfgDate ?? res.mfgDate ?? undefined, expiryDate: it.expiryDate ?? res.expiryDate ?? undefined },
      });
    }
    await tx.loadDispatch.update({ where: { id: doc.id }, data: { inventoryPostedAt: new Date() } });
  }, { maxWait: 10_000, timeout: 30_000 });
}

/** Resolves taxableValue/taxTotal for a set of dispatch items, using each
 * item's OWN stored tax (set at creation) when present, falling back to the
 * product's gstRate for items that never captured per-line tax (the
 * Sales-Order-loaded path, where dispatch is qty-only) — same fallback rule
 * buildPreparedSale uses below, kept in sync so the Dispatch Accounting
 * Voucher and the Sales Invoice Voucher always agree on these totals. */
async function resolveItemTaxTotals(tenantId: number, items: { productId: number; taxPct: Prisma.Decimal | null; taxableValue: Prisma.Decimal; taxAmount: Prisma.Decimal; dispatchedQty: Prisma.Decimal; rate: Prisma.Decimal | null }[]): Promise<{ taxableValue: number; taxTotal: number }> {
  const needsGst = items.filter((it) => it.taxPct == null);
  const productIds = Array.from(new Set(needsGst.map((i) => i.productId)));
  const prods = productIds.length ? await prisma.product.findMany({ where: { id: { in: productIds }, tenantId }, select: { id: true, gstRate: true } }) : [];
  const gstById = new Map(prods.map((p) => [p.id, Number(String(p.gstRate ?? "0").replace(/[^0-9.]/g, "")) || 0]));
  let taxableValue = 0, taxTotal = 0;
  for (const it of items) {
    const hasStoredTax = it.taxPct != null;
    const gross = r2(num(it.dispatchedQty) * num(it.rate));
    const taxable = hasStoredTax ? num(it.taxableValue) : gross;
    const gst = hasStoredTax ? num(it.taxPct) : (gstById.get(it.productId) ?? 0);
    const tax = hasStoredTax ? num(it.taxAmount) : (gst > 0 ? r2(taxable * (gst / 100)) : 0);
    taxableValue += taxable; taxTotal += tax;
  }
  return { taxableValue: r2(taxableValue), taxTotal: r2(taxTotal) };
}

/** Driver Batta JV — posted the moment Complete Load & Dispatch finishes
 * (not deferred to the Sales Invoice), independent of the Dispatch Accounting
 * Voucher master switch: Adjustment nets it out of what the customer owes
 * (Dr Driver Batta Expense / Cr Customer Receivable); Payment means the
 * business paid the driver separately (Dr Driver Batta Expense / Cr
 * Cash-or-Bank per the chosen payment mode). completeLoadDispatch only ever
 * runs once per dispatch (it rejects an already-Dispatched doc), so this
 * never double-posts. */
async function postDriverBattaVoucher(
  scope: ActiveScope, user: Actor,
  doc: { id: number; businessId: number | null; branchId: number | null; dispatchDate: string; dispatchNo: string; driverBattaAmount: Prisma.Decimal; driverBattaMode: string | null; driverBattaPaymentMode: string | null },
): Promise<void> {
  const amount = num(doc.driverBattaAmount);
  if (amount <= 0) return;
  const mode = doc.driverBattaMode === "Payment" ? "Payment" : "Adjustment";
  const creditCode = mode === "Adjustment" ? ACC.RECEIVABLE : ((doc.driverBattaPaymentMode || "").toLowerCase().includes("cash") ? ACC.CASH : ACC.BANK);
  await prisma.$transaction(async (tx) => {
    await postJournal(tx, {
      tenantId: scope.tenantId, businessId: doc.businessId ?? scope.businessId ?? undefined, branchId: doc.branchId ?? scope.branchId ?? undefined,
      voucherType: "DISPATCH", prefix: "DAV", date: doc.dispatchDate,
      narration: `Driver Batta (${mode}) — ${doc.dispatchNo}`,
      sourceType: "LOAD_DISPATCH", sourceId: doc.id, refNo: doc.dispatchNo, createdBy: user.id,
      lines: [
        { code: ACC.DRIVER_BATTA_EXPENSE, debit: amount, narration: `Driver Batta — ${mode}` },
        { code: creditCode, credit: amount, narration: mode === "Adjustment" ? "Netted out of customer receivable" : "Paid to driver" },
      ],
    });
  }, { maxWait: 10_000, timeout: 30_000 });
}

/** Dispatch Accounting Voucher (Stage 1) — posted once, the moment Complete
 * Load & Dispatch finishes, only for Customer dispatches and only when
 * Accounting Configuration's "Create Separate Dispatch Voucher" is on
 * (src/components/settings/AccountingConfigSettings.tsx). Recognizes
 * Customer Receivable / Inventory-COGS / recoverable Transit Pass, Vehicle
 * Rent and other operational charges at the timings that configuration
 * specifies — never Sales Revenue or GST unless explicitly configured
 * OnDispatch (those default to the Sales Invoice Voucher, see
 * buildPreparedSale below). Returns the amount left uncredited in Dispatch
 * Clearing Liability (usually Revenue+GST, deferred) for the SIV to settle
 * later, and whether a voucher was actually posted (so completeLoadDispatch
 * never attempts this twice). */
async function postDispatchAccountingVoucher(
  scope: ActiveScope, user: Actor,
  doc: { id: number; businessId: number | null; branchId: number | null; dispatchDate: string; dispatchNo: string; vehicleRent: Prisma.Decimal; transitPassAmount: Prisma.Decimal },
): Promise<{ posted: boolean; dispatchClearingAmount: number; dispatchReceivableAmount: number }> {
  const cfg: AccountingConfigData = await getAccountingConfig(user);
  if (!cfg.flags.createSeparateDispatchVoucher) return { posted: false, dispatchClearingAmount: 0, dispatchReceivableAmount: 0 };

  return prisma.$transaction(async (tx) => {
    const items = await tx.loadDispatchItem.findMany({ where: { loadDispatchId: doc.id }, select: { productId: true, taxPct: true, taxableValue: true, taxAmount: true, dispatchedQty: true, rate: true, cost: true } });
    const { taxableValue, taxTotal } = await resolveItemTaxTotals(scope.tenantId, items);
    const cost = r2(items.reduce((s, it) => s + num(it.cost), 0));
    const tc = await tx.transportCost.findUnique({ where: { loadDispatchId: doc.id } });

    const lines: JLineInput[] = [];

    // Inventory / COGS — always posts (physical stock already moved), timing
    // only decides which debit account: COGS directly, or Goods in Transit
    // pending reclassification to COGS at Sales Invoice time.
    if (cost > 0) {
      const debitCode = cfg.fields.inventoryCogsTiming === "OnInvoice" ? ACC.INVENTORY_IN_TRANSIT : ACC.COGS;
      lines.push({ code: debitCode, debit: cost, narration: "Inventory issued at Dispatch" });
      lines.push({ code: ACC.INVENTORY, credit: cost, narration: "Inventory reduced at Dispatch" });
    }

    // Company-expense charges (Vehicle Rent / Transit Pass / other operational
    // charges NOT recoverable from the customer) are the business's own cost —
    // booked immediately, independent of Customer Receivable timing.
    const vehicleRentAmt = num(doc.vehicleRent);
    const transitPassAmt = num(doc.transitPassAmount);
    const vehicleRentRecoverable = cfg.fields.vehicleRentAccounting !== "CompanyExpense";
    const transitPassRecoverable = cfg.fields.transitPassAccounting !== "CompanyExpense";
    if (vehicleRentAmt > 0 && !vehicleRentRecoverable) {
      lines.push({ code: ACC.VEHICLE_RENT_EXPENSE, debit: vehicleRentAmt, narration: "Vehicle Rent — company expense" });
      lines.push({ code: ACC.CASH, credit: vehicleRentAmt, narration: "Vehicle Rent paid" });
    }
    if (transitPassAmt > 0 && !transitPassRecoverable) {
      lines.push({ code: ACC.OPERATING_EXPENSE_DISPATCH, debit: transitPassAmt, narration: "Transit Pass — company expense" });
      lines.push({ code: ACC.CASH, credit: transitPassAmt, narration: "Transit Pass paid" });
    }
    const otherChargeMap: { amount: number; mode: string; label: string }[] = tc ? [
      { amount: num(tc.freightCharge), mode: cfg.fields.otherChargeFreight, label: "Freight Charge" },
      { amount: num(tc.loadingCharge), mode: cfg.fields.otherChargeLoading, label: "Loading Charge" },
      { amount: num(tc.unloadingCharge), mode: cfg.fields.otherChargeUnloading, label: "Unloading Charge" },
      { amount: num(tc.fuelCharge), mode: cfg.fields.otherChargeFuel, label: "Fuel Charge" },
      { amount: num(tc.tollCharge), mode: cfg.fields.otherChargeToll, label: "Toll Charge" },
      { amount: num(tc.driverAllowance), mode: cfg.fields.otherChargeDriverAllowance, label: "Driver Allowance" },
      { amount: num(tc.helperAllowance), mode: cfg.fields.otherChargeHelperAllowance, label: "Helper Allowance" },
      { amount: num(tc.otherCharges), mode: cfg.fields.otherChargeMisc, label: "Other Charges" },
    ] : [];
    const otherRecoverableTotal = r2(otherChargeMap.filter((o) => o.amount > 0 && o.mode !== "CompanyExpense").reduce((s, o) => s + o.amount, 0));
    const otherExpenseTotal = r2(otherChargeMap.filter((o) => o.amount > 0 && o.mode === "CompanyExpense").reduce((s, o) => s + o.amount, 0));
    if (otherExpenseTotal > 0) {
      lines.push({ code: ACC.OPERATING_EXPENSE_DISPATCH, debit: otherExpenseTotal, narration: "Dispatch operational charges — company expense" });
      lines.push({ code: ACC.CASH, credit: otherExpenseTotal, narration: "Dispatch operational charges paid" });
    }

    // Customer Receivable + recoverable charges — only when Receivable is
    // itself recognized at Dispatch. Recognizing a recoverable Transit
    // Pass/Vehicle Rent/other-charge without a Receivable to net it against
    // would create income with nothing backing it, so those defer to the
    // Sales Invoice Voucher (see buildPreparedSale's otherIncome) whenever
    // Customer Receivable itself is On Sales Invoice.
    let dispatchClearingAmount = 0;
    let dispatchReceivableAmount = 0;
    if (cfg.fields.customerReceivableTiming === "OnDispatch") {
      const recoverableTotal = r2((transitPassRecoverable ? transitPassAmt : 0) + (vehicleRentRecoverable ? vehicleRentAmt : 0) + otherRecoverableTotal);
      const receivableTotal = r2(taxableValue + taxTotal + recoverableTotal);
      dispatchReceivableAmount = receivableTotal;
      if (receivableTotal > 0) {
        lines.push({ code: ACC.RECEIVABLE, debit: receivableTotal, narration: `Receivable recognized at Dispatch — ${doc.dispatchNo}` });
        lines.push({ code: ACC.DISPATCH_CLEARING_LIABILITY, credit: receivableTotal, narration: "Dispatch clearing liability" });
      }
      if (transitPassRecoverable && transitPassAmt > 0) lines.push({ code: ACC.DISPATCH_CLEARING_LIABILITY, debit: transitPassAmt, narration: "Transit Pass recovered from customer" }, { code: ACC.TRANSIT_PASS_RECOVERY, credit: transitPassAmt, narration: "Transit Pass Recovery" });
      if (vehicleRentRecoverable && vehicleRentAmt > 0) lines.push({ code: ACC.DISPATCH_CLEARING_LIABILITY, debit: vehicleRentAmt, narration: "Vehicle Rent recovered from customer" }, { code: ACC.VEHICLE_RENT_RECOVERY, credit: vehicleRentAmt, narration: "Vehicle Rent Recovery" });
      if (otherRecoverableTotal > 0) lines.push({ code: ACC.DISPATCH_CLEARING_LIABILITY, debit: otherRecoverableTotal, narration: "Dispatch operational charges recovered from customer" }, { code: ACC.OPERATING_CHARGES_RECOVERY, credit: otherRecoverableTotal, narration: "Operating Charges Recovery" });
      if (cfg.fields.gstRecognitionTiming === "OnDispatch" && taxTotal > 0) lines.push({ code: ACC.DISPATCH_CLEARING_LIABILITY, debit: taxTotal, narration: "GST recognized at Dispatch" }, { code: ACC.OUTPUT_GST, credit: taxTotal, narration: "Output GST" });
      if (cfg.fields.salesRevenueTiming === "OnDispatch" && taxableValue > 0) lines.push({ code: ACC.DISPATCH_CLEARING_LIABILITY, debit: taxableValue, narration: "Sales Revenue recognized at Dispatch" }, { code: ACC.SALES, credit: taxableValue, narration: "Sales Revenue" });
      dispatchClearingAmount = r2(receivableTotal
        - (transitPassRecoverable ? transitPassAmt : 0) - (vehicleRentRecoverable ? vehicleRentAmt : 0) - otherRecoverableTotal
        - (cfg.fields.gstRecognitionTiming === "OnDispatch" ? taxTotal : 0) - (cfg.fields.salesRevenueTiming === "OnDispatch" ? taxableValue : 0));
    }

    if (!lines.length) return { posted: true, dispatchClearingAmount: 0, dispatchReceivableAmount: 0 };
    await postJournal(tx, {
      tenantId: scope.tenantId, businessId: doc.businessId ?? scope.businessId ?? undefined, branchId: doc.branchId ?? scope.branchId ?? undefined,
      voucherType: "DISPATCH", prefix: "DAV", date: doc.dispatchDate,
      narration: `Dispatch Accounting Voucher — ${doc.dispatchNo}`,
      sourceType: "LOAD_DISPATCH", sourceId: doc.id, refNo: doc.dispatchNo, createdBy: user.id,
      lines,
    });
    return { posted: true, dispatchClearingAmount: Math.max(0, dispatchClearingAmount), dispatchReceivableAmount: Math.max(0, dispatchReceivableAmount) };
  }, { maxWait: 10_000, timeout: 30_000 });
}

/* ------------------------------------------------------- delivery challan */
/** Explicit "Delivery Challan" button action (Customer dispatches only, after
 * Complete Load & Dispatch). Automatic posting mode fires the Sales Invoice
 * immediately afterward in the same call; Manual mode leaves the separate
 * "Post Sales Invoice" button for the user. */
export async function generateDeliveryChallanForLoadDispatch(scope: ActiveScope, user: Actor, id: number, opts: { stamp: TerminalStamp }) {
  const doc = await prisma.loadDispatch.findFirst({ where: { id, tenantId: scope.tenantId }, include: { items: true } });
  if (!doc) throw new Error("Load & Dispatch not found.");
  if (doc.docType !== "Customer") throw new Error("Delivery Challan only applies to Customer dispatches.");
  if (doc.status !== "Dispatched") throw new Error(`Complete the Load & Dispatch before generating a Delivery Challan (currently ${doc.status}).`);
  if (doc.deliveryChallanId) throw new Error("A Delivery Challan has already been generated for this dispatch.");

  const cfg = await getDispatchConfig(user);
  // In Automatic mode this call posts the Sales Invoice immediately, right
  // after the DC — so Payment Collection must be resolved first (via the
  // dedicated payment PATCH endpoint) or buildPreparedSale below would post
  // against whatever payment intent happens to be sitting on the row.
  if (cfg.fields.salesInvoicePostingMethod === "Automatic" && !doc.paymentMode) {
    throw new Error("Update Payment Collection before generating the Delivery Challan — it posts the Sales Invoice automatically in Automatic mode.");
  }
  let invoiceNo: string | null = null;
  let postedSale: { id: number; prepared: PreparedSale } | null = null;

  // maxWait/timeout: createSaleTx posts a full sales journal + inventory
  // consumption sequentially against a remote RDS instance — the 5s Prisma
  // default was too tight and failed with P2028 (expired transaction).
  const dcId = await prisma.$transaction(async (tx) => {
    const dc = await tx.deliveryChallan.create({
      data: {
        tenantId: scope.tenantId, businessId: doc.businessId ?? undefined, branchId: doc.branchId ?? undefined,
        dcNo: "TMP", dcDate: doc.dispatchDate, loadDispatchId: doc.id,
        customerId: doc.partyId, customerName: doc.partyName, deliveryAddress: doc.deliveryAddress,
        totalQty: doc.totalQty, totalValue: doc.items.reduce((s, it) => s + num(it.value), 0),
        status: "Generated", generatedAt: new Date(),
      },
      select: { id: true },
    });
    const dcNo = `${cfg.fields.dcPrefix || "DC"}-${String(dc.id).padStart(5, "0")}`;
    await tx.deliveryChallan.update({ where: { id: dc.id }, data: { dcNo } });

    if (doc.sourceRefType === "SALES_ORDER" && doc.sourceRefId) {
      for (const it of doc.items) {
        await tx.salesDocumentItem.updateMany({ where: { salesDocumentId: doc.sourceRefId, productId: it.productId }, data: { deliveredQty: { increment: it.dispatchedQty } } });
      }
    }

    let saleId: number | null = null;
    if (cfg.fields.salesInvoicePostingMethod === "Automatic") {
      const acctCfg = await getAccountingConfig(user);
      const prepared = await buildPreparedSale(scope.tenantId, doc, acctCfg, cfg, scope.businessId ?? null);
      const sale = await createSaleTx(tx, prepared, { user: { id: user.id, tenantId: scope.tenantId }, seg: { businessId: scope.businessId ?? undefined, branchId: scope.branchId ?? undefined }, stamp: opts.stamp, channel: "B2B", series: "b2b", skipInventoryMovement: true });
      invoiceNo = sale.invoiceNo; saleId = sale.id;
      postedSale = { id: sale.id, prepared };
    }

    await tx.loadDispatch.update({ where: { id: doc.id }, data: { deliveryChallanId: dc.id, saleId: saleId ?? undefined, status: saleId ? "Sales Invoice Posted" : "Delivery Challan Generated" } });
    return dc.id;
  }, { maxWait: 10_000, timeout: 30_000 });

  await writeAudit(prisma, user, { action: "load_dispatch.delivery_challan", entity: "LoadDispatch", entityId: id, summary: `Generated Delivery Challan for ${doc.dispatchNo}${invoiceNo ? `, invoice ${invoiceNo}` : ""}`, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null });
  if (postedSale && invoiceNo) {
    const sale: { id: number; prepared: PreparedSale } = postedSale;
    const outstanding = Math.max(0, sale.prepared.total - sale.prepared.amountPaid);
    void enqueueNotificationEvent({
      event: "sales_invoice_posted", module: "Sales", documentType: "Sale", documentId: sale.id, documentNo: invoiceNo,
      scope: { tenantId: scope.tenantId, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null },
      customerId: sale.prepared.customerId ?? null, createdBy: user.id,
      fields: {
        customerName: sale.prepared.customerName || "Customer", invoiceNo, documentDate: new Date().toISOString().slice(0, 10),
        total: sale.prepared.total.toFixed(2), outstanding: outstanding.toFixed(2), dueDate: "",
      },
    });
  }
  return { deliveryChallanId: dcId, invoiceNo };
}

/** Manual-mode "Post Sales Invoice" button — only reachable once a Delivery
 * Challan already exists and no invoice has posted yet. */
export async function postSalesInvoiceForLoadDispatch(scope: ActiveScope, user: Actor, id: number, opts: { stamp: TerminalStamp }) {
  const doc = await prisma.loadDispatch.findFirst({ where: { id, tenantId: scope.tenantId }, include: { items: true } });
  if (!doc) throw new Error("Load & Dispatch not found.");
  if (!doc.deliveryChallanId) throw new Error("Generate the Delivery Challan first.");
  if (doc.saleId) throw new Error("A Sales Invoice has already been posted for this dispatch.");
  if (!doc.paymentMode) throw new Error("Update Payment Collection before posting the Sales Invoice.");

  let invoiceNo = "";
  let postedSale: { id: number; prepared: PreparedSale } | null = null;
  // maxWait/timeout: same P2028 risk as generateDeliveryChallanForLoadDispatch —
  // createSaleTx does several sequential round trips against a remote RDS instance.
  const acctCfg = await getAccountingConfig(user);
  const cfg = await getDispatchConfig(user);
  await prisma.$transaction(async (tx) => {
    const prepared = await buildPreparedSale(scope.tenantId, doc, acctCfg, cfg, scope.businessId ?? null);
    const sale = await createSaleTx(tx, prepared, { user: { id: user.id, tenantId: scope.tenantId }, seg: { businessId: scope.businessId ?? undefined, branchId: scope.branchId ?? undefined }, stamp: opts.stamp, channel: "B2B", series: "b2b", skipInventoryMovement: true });
    invoiceNo = sale.invoiceNo;
    postedSale = { id: sale.id, prepared };
    await tx.loadDispatch.update({ where: { id: doc.id }, data: { saleId: sale.id, status: "Sales Invoice Posted" } });
  }, { maxWait: 10_000, timeout: 30_000 });
  await writeAudit(prisma, user, { action: "load_dispatch.post_invoice", entity: "LoadDispatch", entityId: id, summary: `Posted Sales Invoice ${invoiceNo} for ${doc.dispatchNo}`, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null });
  if (postedSale) {
    const sale: { id: number; prepared: PreparedSale } = postedSale;
    const outstanding = Math.max(0, sale.prepared.total - sale.prepared.amountPaid);
    void enqueueNotificationEvent({
      event: "sales_invoice_posted", module: "Sales", documentType: "Sale", documentId: sale.id, documentNo: invoiceNo,
      scope: { tenantId: scope.tenantId, businessId: scope.businessId ?? null, branchId: scope.branchId ?? null },
      customerId: sale.prepared.customerId ?? null, createdBy: user.id,
      fields: {
        customerName: sale.prepared.customerName || "Customer", invoiceNo, documentDate: new Date().toISOString().slice(0, 10),
        total: sale.prepared.total.toFixed(2), outstanding: outstanding.toFixed(2), dueDate: "",
      },
    });
  }
  return { invoiceNo };
}

/** PreparedSale builder — see src/lib/transport/dispatchExecution.ts for the
 * original version this mirrors; B2B/dispatch invoices skip POS-only promos
 * (loyalty/coupon/promo/membership/gift voucher) in Phase 1. Uses each item's
 * OWN stored discount/tax (set at Direct Customer Dispatch entry time, or via
 * the main editor) when present; falls back to the product's gstRate for
 * items that never captured per-line tax (the Sales-Order/Stock-Transfer
 * auto-load paths, where dispatch is qty-only). Payment collection
 * (Full/Partial/Credit) captured on the LoadDispatch row drives amountPaid/
 * payments/paymentStatus here — this is the ONLY place that intent gets
 * applied to a real posted invoice. */
interface PreparedSaleSourceItem {
  productId: number; productName: string; sku: string | null; uom: string | null; batchNo: string | null; mfgDate: string | null; expiryDate: string | null;
  dispatchedQty: Prisma.Decimal; rate: Prisma.Decimal | null;
  discPct: Prisma.Decimal | null; discAmount: Prisma.Decimal; taxPct: Prisma.Decimal | null; taxableValue: Prisma.Decimal; taxAmount: Prisma.Decimal;
  cost: Prisma.Decimal | null;
}
interface PreparedSaleSourceDoc {
  items: PreparedSaleSourceItem[]; warehouse: string | null; partyId: number | null; partyName: string | null; dispatchDate: string;
  sourceRefType: string | null; sourceRefNo: string | null;
  paymentMode: string | null; paymentAmount: Prisma.Decimal | null; paymentMethod: string | null;
  bankId: number | null; bankName: string | null; bankAccount: string | null;
  paymentSplits: Prisma.JsonValue | null;
  // Rent + Transit Pass recovery — added straight into the invoice total (not
  // GST-taxable, so taxableValue/taxTotal stay purely item-based); Driver
  // Batta deliberately does NOT appear here — it only ever affects how much
  // cash gets collected (via paymentAmount, already net of it when
  // driverBattaMode was "Adjustment" — see DirectLoadDispatchForm.tsx), never
  // the invoice amount itself.
  vehicleRent: Prisma.Decimal; transitPassAmount: Prisma.Decimal;
  // Dispatch & Sales Accounting engine — set by postDispatchAccountingVoucher
  // at Complete Load & Dispatch time (0 when createSeparateDispatchVoucher is
  // off, or Customer Receivable defers to the invoice — nothing to settle).
  dispatchClearingAmount: Prisma.Decimal; dispatchVoucherPosted: boolean;
}
async function buildPreparedSale(tenantId: number, doc: PreparedSaleSourceDoc, cfg: AccountingConfigData, dispatchCfg: TransportConfigData, businessId: number | null): Promise<PreparedSale> {
  const items = doc.items;
  // Fetched for every line (not just tax-missing ones) — category/brand are
  // needed below to resolve any category/brand-scoped Discount Master rule,
  // the same way prepareSale (src/lib/sales/createSale.ts) does for POS.
  const productIds = Array.from(new Set(items.map((i) => i.productId)));
  const prods = productIds.length ? await prisma.product.findMany({ where: { id: { in: productIds }, tenantId }, select: { id: true, gstRate: true, category: true, brand: true, hsn: true } }) : [];
  const gstById = new Map(prods.map((p) => [p.id, Number(String(p.gstRate ?? "0").replace(/[^0-9.]/g, "")) || 0]));
  const metaById = new Map(prods.map((p) => [p.id, { category: p.category ?? undefined, brand: p.brand ?? undefined }]));
  // HSN lives on the Product master, never captured per-line on LoadDispatchItem
  // (unlike POS's own lines, which already carry it from the product search
  // result) — resolved fresh here so the posted Sale/SaleLine, and every
  // invoice template printed off it, actually shows it instead of "—".
  const hsnById = new Map(prods.map((p) => [p.id, p.hsn ?? null]));
  // GSTIN isn't captured on LoadDispatch itself — read it from the customer
  // master so the posted invoice isn't missing it on the B2B invoice list.
  // customerGroup is read here too, for the Discount Engine call below.
  const customer = doc.partyId ? await prisma.customer.findFirst({ where: { id: doc.partyId, tenantId }, select: { gstin: true, customerGroup: true } }) : null;

  let subtotal = 0, itemDiscount = 0, taxableValue = 0, taxTotal = 0, itemCount = 0;
  const lines: Prisma.SaleLineUncheckedCreateWithoutSaleInput[] = items.map((it) => {
    const qty = num(it.dispatchedQty);
    const rate = num(it.rate);
    const gross = r2(qty * rate);
    const hasStoredTax = it.taxPct != null;
    const discAmount = hasStoredTax ? num(it.discAmount) : 0;
    const taxable = hasStoredTax ? num(it.taxableValue) : gross;
    const gst = hasStoredTax ? num(it.taxPct) : (gstById.get(it.productId) ?? 0);
    const tax = hasStoredTax ? num(it.taxAmount) : (gst > 0 ? r2(taxable * (gst / 100)) : 0);
    subtotal += gross; itemDiscount += discAmount; taxableValue += taxable; taxTotal += tax; itemCount += qty;
    return {
      productId: it.productId, productName: it.productName, sku: it.sku, hsn: hsnById.get(it.productId) ?? null, uom: it.uom,
      qty, mrp: null, rate, discPct: it.discPct != null ? num(it.discPct) : null, discAmount, taxPct: gst || null, taxableValue: r2(taxable), taxAmount: tax, value: r2(taxable + tax),
      batchNo: it.batchNo, mfgDate: it.mfgDate, expiryDate: it.expiryDate,
      // Already resolved by completeLoadDispatch's inventory consumption — the
      // Sales Invoice posts with skipInventoryMovement, so this is the final cost.
      cost: num(it.cost),
    };
  });

  // Central Discount Engine — same automatic Customer/Customer-Group rule
  // resolution POS/Sales Invoice uses (src/lib/discount/service.ts). Applied
  // as an additional bill-level reduction, folded proportionally into every
  // line's taxable/tax value — mirrors prepareSale's own engine-fold logic
  // (src/lib/sales/createSale.ts:203-248) so GL posting is identical either
  // way. Never blocks a dispatch/invoice from posting on failure.
  // Direct Customer Dispatch is EXCLUDED here — its own per-line DISC % is
  // already resolved (auto-filled + user-editable, live-previewed against
  // this same engine) at dispatch-creation time in createDirectCustomerDispatch
  // and stored on each LoadDispatchItem, so `hasStoredTax` above already
  // reflects it; applying the engine again here would double the discount.
  let engineDiscount = 0; let engineNetReduction = 0;
  const engineApplied: PreparedSale["engineApplied"] = [];
  if (doc.partyId && doc.sourceRefType !== "DIRECT") {
    try {
      const res = await evaluateForSale(
        { tenantId, businessId },
        {
          billAmount: r2(taxableValue + taxTotal), billTaxable: r2(taxableValue),
          items: items.map((it) => { const m = metaById.get(it.productId); return { productId: it.productId, category: m?.category, brand: m?.brand, qty: num(it.dispatchedQty), amount: r2(num(it.rate) * num(it.dispatchedQty)), taxable: num(it.taxableValue) }; }),
          customerId: doc.partyId, customerGroup: customer?.customerGroup ?? undefined, channel: "Wholesale", date: doc.dispatchDate,
        },
      );
      const blended = taxableValue > 0 ? (taxableValue + taxTotal) / taxableValue : 1;
      let cap = r2(taxableValue + taxTotal);
      for (const a of res.applied) {
        const red = r2(Math.min(a.netReduction, cap));
        if (red <= 0) continue;
        engineApplied.push({ id: a.id, code: a.code, name: a.name, discountAmount: r2(a.discountAmount), taxableReduction: r2(red / blended), account: a.account });
        engineDiscount = r2(engineDiscount + a.discountAmount);
        engineNetReduction = r2(engineNetReduction + red);
        cap = r2(cap - red);
      }
    } catch (err) { console.error("[discount-engine] load-dispatch evaluate failed (invoice still posts)", err); }
  }
  // Same fold technique as prepareSale: lowers each line's taxable value so
  // GST recomputes on the discounted (material) value, instead of posting as
  // a separate post-tax bill reduction.
  const inclusiveBase = r2(taxableValue + taxTotal);
  const engRatio = inclusiveBase > 0 ? Math.min(1, engineNetReduction / inclusiveBase) : 0;
  if (engRatio > 0) {
    for (const ln of lines) {
      ln.taxableValue = r2(num(ln.taxableValue) * (1 - engRatio));
      ln.taxAmount = r2(num(ln.taxAmount) * (1 - engRatio));
      ln.value = r2(num(ln.value) * (1 - engRatio));
    }
    taxableValue = r2(taxableValue * (1 - engRatio));
    taxTotal = r2(taxTotal * (1 - engRatio));
  }

  // Rent + Transit Pass fold straight into the total — see the interface
  // comment above for why Driver Batta never does. Each also needs its own GL
  // credit line (Operating Income) or postSalesJournal's Dr/Cr won't balance,
  // since neither is part of taxableValue/taxTotal.
  const vehicleRentAmt = num(doc.vehicleRent);
  const transitPassAmt = num(doc.transitPassAmount);
  const recoveries = r2(vehicleRentAmt + transitPassAmt);
  const preRoundTotal = r2(taxableValue + taxTotal + recoveries);
  // Total Invoice Amount rounding (Dispatch Configuration > Sales Invoice) —
  // never trust the client's own rounded figure, recompute authoritatively
  // here exactly like Driver Batta/Transit Pass above.
  const { total, roundOff: invoiceRoundOff } = roundInvoiceTotal(dispatchCfg, preRoundTotal);
  // Transit Pass/Vehicle Rent recovery post here UNLESS the Dispatch
  // Accounting Voucher already recognized them (Customer Receivable On
  // Dispatch + the charge configured Recoverable) — never both, or the
  // income doubles (see postDispatchAccountingVoucher's own comment).
  const dispatchClearingAmt = num(doc.dispatchClearingAmount);
  const recognizedAtDispatch = dispatchClearingAmt > 0 || doc.dispatchVoucherPosted === true;
  const transitPassAlreadyPosted = recognizedAtDispatch && cfg.fields.transitPassAccounting !== "CompanyExpense";
  const vehicleRentAlreadyPosted = recognizedAtDispatch && cfg.fields.vehicleRentAccounting !== "CompanyExpense";
  const otherIncome: { code: string; amount: number; narration: string }[] = [];
  if (transitPassAmt > 0 && !transitPassAlreadyPosted) otherIncome.push({ code: ACC.TRANSIT_PASS_RECOVERY, amount: transitPassAmt, narration: "Transit Pass recovered from customer" });
  if (vehicleRentAmt > 0 && !vehicleRentAlreadyPosted) otherIncome.push({ code: ACC.VEHICLE_RENT_RECOVERY, amount: vehicleRentAmt, narration: "Vehicle Rent recovered from customer" });
  // Dispatch Clearing Liability settlement — mirrors how GRN Clearing is
  // settled at Purchase Invoice time (src/lib/purchase/createPurchaseInvoice.ts):
  // a direct debit line in this SAME voucher, not a separate reversal entry.
  // Settles for exactly what the DAV credited — the invoice-total round-off
  // (only ever discovered here) adjusts Receivable directly instead (see
  // receivableRoundOff below), since Receivable — not the clearing account —
  // is the customer-facing balance that must equal the rounded total.
  const clearingSettlement = dispatchClearingAmt > 0 ? { code: ACC.DISPATCH_CLEARING_LIABILITY, amount: dispatchClearingAmt } : undefined;
  // When Receivable was already recognized at Dispatch (pre-rounding), the
  // round-off discovered here would otherwise vanish — Sales+GST+Round Off
  // credits change but nothing adjusts what the customer's ledger balance
  // says they owe. This tops Receivable up (or down) to the rounded total.
  const receivableRoundOff = recognizedAtDispatch ? invoiceRoundOff : 0;
  // Driver Batta now posts its own JV at Complete Load & Dispatch time (see
  // postDriverBattaVoucher, called from completeLoadDispatch) — never here.
  // Receivable/COGS were already recognized at Dispatch (postDispatchAccountingVoucher)
  // whenever that voucher actually ran — this voucher must not re-create them.
  const receivableAlreadyBooked = recognizedAtDispatch;
  const cogsAlreadyBooked: "none" | "direct" | "goodsInTransit" = !doc.dispatchVoucherPosted ? "none" : (cfg.fields.inventoryCogsTiming === "OnInvoice" ? "goodsInTransit" : "direct");

  // Payment collection — Full/Partial/Credit, same terminology as the existing
  // B2B Sales Invoice screen (src/components/sales/B2bInvoiceForm.tsx). "Full"
  // still honors an explicit client-sent paymentAmount when present — Direct
  // Customer Dispatch always sends one (already net of Driver Batta when
  // driverBattaMode is "Adjustment"); falls back to the full total for older
  // call sites that never sent an amount for "Full" collection. Split isn't a
  // collection mode of its own — it's a *tender* mode (paymentMethod
  // "Split" + paymentSplits) available within Full or Partial, matching how
  // Sale.paymentMode already lists Split as one mode value, not a category.
  const mode = doc.paymentMode ?? "Credit";
  const splits = Array.isArray(doc.paymentSplits) ? (doc.paymentSplits as unknown as { mode: string; amount: number; reference?: string | null }[]) : [];
  const amountPaid = mode === "Credit" ? 0
    : doc.paymentAmount != null ? r2(Math.min(num(doc.paymentAmount), total))
    : total;
  // "Credit" (not "Unpaid") for the zero-paid case — matches the vocabulary
  // Sale.paymentStatus actually uses everywhere else (Paid | Partial | Credit,
  // see prepareSale in src/lib/sales/createSale.ts) and what the Accounts
  // Receivable screen's API filters on (paymentStatus in [Credit, Partial]).
  const paymentStatus = amountPaid <= 0 ? "Credit" : amountPaid >= total ? "Paid" : "Partial";
  const method = doc.paymentMethod || "Cash";
  const payments = splits.length
    ? splits.map((p) => ({ mode: p.mode, amount: Number(p.amount) || 0, reference: p.reference ?? null }))
    : amountPaid > 0 ? [{ mode: method, amount: amountPaid, reference: null }] : [];

  return {
    saleDate: doc.dispatchDate, warehouse: doc.warehouse || "Main Store",
    customerId: doc.partyId, customerName: doc.partyName ?? "Dispatch Customer", customerPhone: null, notes: null,
    customerGstin: customer?.gstin ?? null, soNumber: doc.sourceRefType === "SALES_ORDER" ? doc.sourceRefNo : null,
    lines, lineCodes: lines.map(() => []), scannedCodes: [], fefoSet: new Set(),
    payments,
    subtotal: r2(subtotal), itemDiscount: r2(itemDiscount), billDiscount: 0, taxableValue: r2(taxableValue),
    taxTotal: r2(taxTotal), cgst: r2(taxTotal / 2), sgst: r2(taxTotal / 2), roundOff: invoiceRoundOff, total, itemCount: Math.round(itemCount),
    amountPaid, changeDue: 0, paymentStatus, paymentMode: method,
    bankId: doc.bankId ?? null, bankName: doc.bankName ?? null, bankAccount: doc.bankAccount ?? null,
    loyaltyProgramId: null, loyaltyRedeemPoints: 0, loyaltyRedeemValue: 0,
    couponId: null, couponCode: null, couponDiscount: 0, couponTaxableReduced: 0,
    promoId: null, promoCode: null, promoDiscount: 0, promoTaxableReduced: 0,
    membershipDiscount: 0, membershipLevelId: null, membershipDiscountCode: "",
    giftVoucherId: null, giftVoucherNo: null, giftVoucherAmount: 0,
    engineDiscount, engineApplied,
    otherIncome, clearingSettlement, receivableAlreadyBooked, cogsAlreadyBooked, receivableRoundOff,
  };
}

export type { LoadDispatchItemDto };

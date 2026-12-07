/**
 * One-time setup: approves the two Push Templates ("Dispatch Confirmed" and
 * "Sales Invoice Posted") and turns ON their push Notification Rules
 * (tenant-wide default — businessId/branchId both null, same scoping the
 * Settings UI itself writes), with the tenant's Owner as the recipient.
 *
 * Mirrors exactly what Settings → Push Templates (approve) and Settings →
 * Push Notifications → Notification Rules (template picker + recipient
 * chips + enable switch) would persist — this just does it in one shot
 * instead of clicking through both screens.
 *
 * Idempotent — safe to re-run (upserts by code/event, not insert-only).
 *   node_modules/.bin/tsx --env-file=.env --env-file=.env.local-mariadb.bak scripts/setup-push-rules.ts [tenantId]
 */
import { prisma } from "../src/lib/db/prisma";

const TENANT_ID = Number(process.argv[2] ?? 1);

const TEMPLATES = [
  {
    code: "dispatch_confirmed_push_en", name: "Dispatch Confirmed", module: "Dispatch", event: "dispatch_confirmed", language: "en",
    title: "Dispatch Confirmed", bodyText: "{{1}} dispatched for {{2}} — driver {{3}}, vehicle {{4}}.",
    variablesJson: [
      { index: 1, label: "Dispatch Number", sourceField: "dispatchNo" },
      { index: 2, label: "Party Name", sourceField: "partyName" },
      { index: 3, label: "Driver Name", sourceField: "driverName" },
      { index: 4, label: "Vehicle Type", sourceField: "vehicleType" },
    ],
  },
  {
    code: "sales_invoice_posted_push_en", name: "Sales Invoice Posted", module: "Sales", event: "sales_invoice_posted", language: "en",
    title: "Sales Invoice Posted", bodyText: "Invoice {{2}} for {{1}} — {{4}}, outstanding {{5}}.",
    variablesJson: [
      { index: 1, label: "Buyer Name", sourceField: "customerName" },
      { index: 2, label: "Invoice Number", sourceField: "invoiceNo" },
      { index: 3, label: "Document Date", sourceField: "documentDate" },
      { index: 4, label: "Total Amount", sourceField: "total" },
      { index: 5, label: "Outstanding Amount", sourceField: "outstanding" },
      { index: 6, label: "Due Date", sourceField: "dueDate" },
    ],
  },
];

async function main() {
  const owner = await prisma.user.findFirst({ where: { tenantId: TENANT_ID, role: "owner" }, orderBy: { id: "asc" } });
  if (!owner) throw new Error(`No owner user found for tenant ${TENANT_ID}.`);
  console.log(`Recipient: ${owner.fullName} (userId ${owner.id})`);

  for (const t of TEMPLATES) {
    const existing = await prisma.pushTemplate.findFirst({ where: { tenantId: TENANT_ID, code: t.code } });
    const template = existing
      ? await prisma.pushTemplate.update({ where: { id: existing.id }, data: { ...t, approvalStatus: "Approved", active: true, updatedBy: owner.id } })
      : await prisma.pushTemplate.create({ data: { tenantId: TENANT_ID, ...t, approvalStatus: "Approved", active: true, createdBy: owner.id } });
    console.log(`Template "${template.name}" (${template.event}) -> id ${template.id}, ${template.approvalStatus}`);

    const ruleData = {
      module: t.module, enabled: true, pushTemplateId: template.id, language: "en",
      notifyOwner: true, notifyCustomer: false, notifySupplier: false,
      additionalRecipientsJson: [{ userId: owner.id }],
      includeDocumentLink: false, duplicateWindowMinutes: 60, maxAttempts: 5,
      updatedBy: owner.id,
    };
    const existingRule = await prisma.notificationRule.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null, event: t.event, channel: "push" } });
    const rule = existingRule
      ? await prisma.notificationRule.update({ where: { id: existingRule.id }, data: ruleData })
      : await prisma.notificationRule.create({ data: { tenantId: TENANT_ID, event: t.event, channel: "push", createdBy: owner.id, ...ruleData } });
    console.log(`Rule for "${t.event}" (push) -> id ${rule.id}, enabled=${rule.enabled}, recipients=${JSON.stringify(rule.additionalRecipientsJson)}`);
  }

  console.log("\nDONE — both push templates approved and their rules enabled.");
}

main().catch((err) => { console.error(err); process.exit(1); });

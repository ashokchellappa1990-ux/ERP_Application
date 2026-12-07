/**
 * E2E for Phase 2 — push wired into the real engine (dispatch_confirmed),
 * the bell's own query shape, and viewedAt. Deliberately does NOT re-verify
 * raw Web Push delivery mechanics (web-push uses Node's raw https.request,
 * not fetch, so this repo's established mock-fetch technique doesn't apply
 * to it) — that path was already proven end-to-end via real delivery to a
 * desktop browser and a real phone earlier in this project. This script
 * covers what's actually NEW: recipient resolution (filtering to users
 * with a real PushSubscription), enqueue + idempotency, title/body
 * rendering, the bell's own unread-count query, and the detail page's
 * viewedAt-marking update — all pure DB logic, no network.
 * Run: node_modules/.bin/tsx --env-file=.env --env-file=.env.local-mariadb.bak scripts/verify-push-notifications.ts
 */
import { prisma } from "../src/lib/db/prisma";
import { enqueueNotificationEvent } from "../src/lib/whatsapp/events";

const TENANT_ID = 1;
const SCOPE = { tenantId: TENANT_ID, businessId: null as number | null, branchId: null as number | null };
let failures = 0;
function check(label: string, pass: boolean) {
  console.log(`${pass ? "OK  " : "FAIL"} - ${label}`);
  if (!pass) failures += 1;
}

async function main() {
  console.log("\n=== Push Notifications — Phase 2 engine wiring ===");
  const stamp = Date.now();
  const documentId = Math.floor(stamp / 1000);

  // --- seed two staff users: one WITH a push subscription, one without ---
  const withSub = await prisma.user.create({
    data: {
      tenantId: TENANT_ID, fullName: "E2E Push Recipient", countryCode: "+91", mobile: `9${stamp}`.slice(0, 15),
      email: `e2e-push-${stamp}@example.com`, username: `e2e_push_${stamp}`, passwordHash: "x",
      businessName: "E2E", businessType: "Retail", status: "active",
    },
  });
  const withoutSub = await prisma.user.create({
    data: {
      tenantId: TENANT_ID, fullName: "E2E No-Device Staffer", countryCode: "+91", mobile: `8${stamp}`.slice(0, 15),
      email: `e2e-push-nosub-${stamp}@example.com`, username: `e2e_push_nosub_${stamp}`, passwordHash: "x",
      businessName: "E2E", businessType: "Retail", status: "active",
    },
  });
  const sub = await prisma.pushSubscription.create({
    data: { tenantId: TENANT_ID, userId: withSub.id, endpoint: `https://e2e.example.com/push/${stamp}`, p256dh: "e2e_p256dh", authKey: "e2e_auth", enabled: true },
  });

  // --- seed a Push template + rule, mirroring the real "Dispatch Confirmed" default ---
  const template = await prisma.pushTemplate.create({
    data: {
      tenantId: TENANT_ID, code: `e2e_dispatch_confirmed_${stamp}`, name: "E2E Dispatch Confirmed", module: "Dispatch", event: "dispatch_confirmed", language: "en",
      title: "Dispatch Confirmed", bodyText: "{{1}} dispatched for {{2}} — driver {{3}}, vehicle {{4}}.",
      variablesJson: [
        { index: 1, label: "Dispatch Number", sourceField: "dispatchNo" },
        { index: 2, label: "Party Name", sourceField: "partyName" },
        { index: 3, label: "Driver Name", sourceField: "driverName" },
        { index: 4, label: "Vehicle Type", sourceField: "vehicleType" },
      ],
      approvalStatus: "Approved", active: true,
    },
  });
  const existingRule = await prisma.notificationRule.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null, event: "dispatch_confirmed", channel: "push" } });
  const rule = existingRule
    ? await prisma.notificationRule.update({ where: { id: existingRule.id }, data: { enabled: true, pushTemplateId: template.id, additionalRecipientsJson: [{ userId: withSub.id }, { userId: withoutSub.id }], maxAttempts: 5 } })
    : await prisma.notificationRule.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, event: "dispatch_confirmed", channel: "push", module: "Dispatch", enabled: true, pushTemplateId: template.id, additionalRecipientsJson: [{ userId: withSub.id }, { userId: withoutSub.id }], maxAttempts: 5 } });

  // --- fire the real orchestrator, exactly like loadDispatch.ts's completeLoadDispatch does ---
  await enqueueNotificationEvent({
    event: "dispatch_confirmed", module: "Dispatch", documentType: "LoadDispatch", documentId, documentNo: `E2E-DISP-${documentId}`,
    scope: SCOPE, customerId: null, createdBy: null,
    fields: { partyName: "E2E Customer", dispatchNo: `E2E-DISP-${documentId}`, dispatchDate: "2026-01-01", driverName: "E2E Driver", vehicleType: "Truck", docType: "Customer" },
  });

  const rows = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, documentType: "LoadDispatch", documentId } });
  check("exactly 1 push row created (only the user WITH a subscription)", rows.length === 1);
  const row = rows[0];
  check("row has channel='push', provider='webpush'", row?.channel === "push" && row?.provider === "webpush");
  check("row targets the correct userId", row?.targetUserId === withSub.id);
  const vars = row?.variablesJson as { _title?: string; _renderedBody?: string } | undefined;
  check("title rendered correctly", vars?._title === "Dispatch Confirmed");
  check("body rendered correctly with all 4 placeholders", vars?._renderedBody === `E2E-DISP-${documentId} dispatched for E2E Customer — driver E2E Driver, vehicle Truck.`);
  check("idempotencyKey carries the channel and userId", !!row?.idempotencyKey.endsWith(`:push:${withSub.id}`));
  check("row starts unviewed (viewedAt null)", row?.viewedAt === null);

  // --- idempotency: re-firing the same event must not create a 2nd row ---
  await enqueueNotificationEvent({
    event: "dispatch_confirmed", module: "Dispatch", documentType: "LoadDispatch", documentId, documentNo: `E2E-DISP-${documentId}`,
    scope: SCOPE, customerId: null, createdBy: null,
    fields: { partyName: "E2E Customer", dispatchNo: `E2E-DISP-${documentId}`, dispatchDate: "2026-01-01", driverName: "E2E Driver", vehicleType: "Truck", docType: "Customer" },
  });
  const rowsAfterRetry = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, documentType: "LoadDispatch", documentId } });
  check("re-enqueue is idempotent (still exactly 1 row)", rowsAfterRetry.length === 1);

  // --- the bell's own query shape ---
  const bellRows = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, channel: "push", targetUserId: withSub.id }, orderBy: { createdAt: "desc" } });
  const unreadBefore = await prisma.notificationOutbox.count({ where: { tenantId: TENANT_ID, channel: "push", targetUserId: withSub.id, viewedAt: null } });
  check("bell query finds this user's row", bellRows.some((r) => r.id === row!.id));
  check("unread count includes this row before viewing", unreadBefore >= 1);

  // --- the detail page's viewedAt-marking update ---
  await prisma.notificationOutbox.update({ where: { id: row!.id }, data: { viewedAt: new Date() } });
  const unreadAfter = await prisma.notificationOutbox.count({ where: { tenantId: TENANT_ID, channel: "push", targetUserId: withSub.id, viewedAt: null } });
  check("unread count decrements after viewedAt is set", unreadAfter === unreadBefore - 1);

  // --- a user with NO subscription never gets an outbox row ---
  const noSubRows = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, targetUserId: withoutSub.id } });
  check("the recipient with no PushSubscription got no row at all", noSubRows.length === 0);

  // --- eventCatalogue sanity: dispatch_confirmed is now marked wired ---
  const { NOTIFICATION_RULE_EVENTS } = await import("../src/lib/whatsapp/eventCatalogue");
  check("eventCatalogue marks dispatch_confirmed as wired", !!NOTIFICATION_RULE_EVENTS.find((e) => e.key === "dispatch_confirmed")?.wired);

  // --- cleanup ---
  await prisma.notificationOutbox.deleteMany({ where: { tenantId: TENANT_ID, documentType: "LoadDispatch", documentId } });
  if (!existingRule) await prisma.notificationRule.delete({ where: { id: rule.id } });
  else await prisma.notificationRule.update({ where: { id: existingRule.id }, data: { enabled: existingRule.enabled, pushTemplateId: existingRule.pushTemplateId, additionalRecipientsJson: existingRule.additionalRecipientsJson as object, maxAttempts: existingRule.maxAttempts } });
  await prisma.pushTemplate.delete({ where: { id: template.id } });
  await prisma.pushSubscription.delete({ where: { id: sub.id } });
  await prisma.user.delete({ where: { id: withSub.id } });
  await prisma.user.delete({ where: { id: withoutSub.id } });

  const leftover = await prisma.notificationOutbox.count({ where: { tenantId: TENANT_ID, documentType: "LoadDispatch", documentId } });
  check("cleanup removed all test rows", leftover === 0);

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });

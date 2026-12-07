/**
 * E2E for the WhatsApp notification engine — both selectable providers
 * (Meta WhatsApp Cloud API and Twilio). For each provider: seed a config +
 * approved template + rule for a test tenant, enqueue a "Sales Invoice
 * Posted" event the same way src/app/api/sales/route.ts does, verify
 * idempotency, drive the outbox processor's send/retry/terminal-failure
 * bookkeeping with a MOCKED fetch (no real call to graph.facebook.com or
 * api.twilio.com — the production code in metaGraphApi.ts/twilioApi.ts is
 * untouched/real, only this script's own process-global fetch is swapped
 * out), drive the inbound webhook's status correlation/no-regression/
 * signature check, then clean up everything created and restore whatever
 * config existed before the run.
 * Run: node_modules/.bin/tsx --env-file=.env --env-file=.env.local-mariadb.bak scripts/verify-whatsapp-notifications.ts
 */
import { createHmac } from "crypto";
import { prisma } from "../src/lib/db/prisma";
import { encryptSecret, decryptSecret } from "../src/lib/crypto/secretBox";
import { enqueueNotificationEvent } from "../src/lib/whatsapp/events";
import { POST as processOutbox } from "../src/app/api/notifications/process-outbox/route";
import { GET as metaWebhookGet, POST as metaWebhookPost } from "../src/app/api/notifications/webhook/meta/route";
import { POST as twilioWebhookPost } from "../src/app/api/notifications/webhook/twilio/route";

const TENANT_ID = 1;
const SCOPE = { tenantId: TENANT_ID, businessId: null as number | null, branchId: null as number | null };
let failures = 0;
function check(label: string, pass: boolean) {
  console.log(`${pass ? "OK  " : "FAIL"} - ${label}`);
  if (!pass) failures += 1;
}

// ---------------------------------------------------------------------------
// Combined mock fetch — intercepts graph.facebook.com (JSON body) and
// api.twilio.com (form-encoded body) calls ONLY; anything else falls
// through to the real fetch. Discriminates the canned response by the
// recipient field in the request body, so one process-outbox batch can
// exercise success/rate-limit/expired-token in a single call.
// ---------------------------------------------------------------------------
const realFetch = globalThis.fetch;
const RATE_LIMITED_TO = "919876500002";
const EXPIRED_TOKEN_TO = "919876500003";
let graphCalls = 0;
let twilioCalls = 0;
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("graph.facebook.com")) {
    graphCalls += 1;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (body.to === RATE_LIMITED_TO) return new Response(JSON.stringify({ error: { message: "Too many messages", code: 131056 } }), { status: 429 });
    if (body.to === EXPIRED_TOKEN_TO) return new Response(JSON.stringify({ error: { message: "Error validating access token", code: 190 } }), { status: 401 });
    return new Response(JSON.stringify({ messaging_product: "whatsapp", messages: [{ id: `wamid.E2E_${graphCalls}` }] }), { status: 200 });
  }
  if (u.includes("api.twilio.com")) {
    twilioCalls += 1;
    if (u.endsWith(".json") && !u.includes("/Messages")) {
      // Accounts/{Sid}.json — the connection check, GET, no body to inspect.
      return new Response(JSON.stringify({ sid: "ACe2e", friendly_name: "E2E Test Account", status: "active" }), { status: 200 });
    }
    const params = new URLSearchParams(String(init?.body ?? ""));
    const to = (params.get("To") ?? "").replace("whatsapp:+", "");
    if (to === RATE_LIMITED_TO) return new Response(JSON.stringify({ code: 20429, message: "Too many requests" }), { status: 429 });
    if (to === EXPIRED_TOKEN_TO) return new Response(JSON.stringify({ code: 20003, message: "Authentication Error" }), { status: 401 });
    return new Response(JSON.stringify({ sid: `SME2E${twilioCalls}` }), { status: 201 });
  }
  return realFetch(url as never, init);
}) as typeof fetch;

async function runMetaPass() {
  console.log("\n=== Meta WhatsApp Cloud API ===");
  const WABA_ID = "waba_e2e_test";
  const PHONE_NUMBER_ID = `pn_e2e_${Date.now()}`;
  const APP_SECRET = process.env.META_WHATSAPP_APP_SECRET ?? "";

  const existingCfg = await prisma.whatsAppConfiguration.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null } });
  const cfgConfig = {
    provider: "meta", environment: "sandbox", businessPhoneNumber: "+91 90000 00000", appId: "app_e2e",
    accessTokenEncrypted: encryptSecret("EAAG_e2e_test_token"), accessTokenLast4: "oken", defaultCountryCode: "91", ownerNotifyNumber: "",
    enabled: true, lastConnectionCheckAt: null, lastConnectionOk: null, lastConnectionDetail: null, lastWebhookEventAt: null,
  };
  const cfg = existingCfg
    ? await prisma.whatsAppConfiguration.update({ where: { id: existingCfg.id }, data: { wabaId: WABA_ID, phoneNumberId: PHONE_NUMBER_ID, config: cfgConfig } })
    : await prisma.whatsAppConfiguration.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, wabaId: WABA_ID, phoneNumberId: PHONE_NUMBER_ID, config: cfgConfig } });
  console.log("seeded config id", cfg.id, existingCfg ? "(updated existing)" : "(new)");

  const customer = await prisma.customer.create({ data: { tenantId: TENANT_ID, name: "WA E2E Test Customer", phone: "9876543210" } });
  const code = `e2e_sales_invoice_meta_${Date.now()}`;
  const template = await prisma.whatsAppTemplate.create({
    data: {
      tenantId: TENANT_ID, businessId: null, code, name: "E2E Sales Invoice Posted (Meta)", module: "Sales", event: "sales_invoice_posted",
      category: "Utility", language: "en", metaTemplateName: "e2e_sales_invoice_posted", languageCode: "en_US",
      bodyText: "Hi {{1}}, invoice {{2}} for Rs.{{3}} has been posted.",
      variablesJson: [{ index: 1, label: "Customer Name", sourceField: "customerName" }, { index: 2, label: "Invoice No", sourceField: "invoiceNo" }, { index: 3, label: "Total", sourceField: "total" }],
      approvalStatus: "Approved", active: true,
    },
  });

  const existingRule = await prisma.notificationRule.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null, event: "sales_invoice_posted" } });
  const ruleData = { enabled: true, templateId: template.id, notifyOwner: false, notifyCustomer: true, notifySupplier: false, maxAttempts: 3 };
  const rule = existingRule
    ? await prisma.notificationRule.update({ where: { id: existingRule.id }, data: ruleData })
    : await prisma.notificationRule.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, module: "Sales", event: "sales_invoice_posted", ...ruleData } });

  const documentId = 9_990_000 + Math.floor(Math.random() * 1000);
  const fields = { customerName: customer.name, invoiceNo: "INV-E2E-0001", total: "1500.00" };

  await enqueueNotificationEvent({ event: "sales_invoice_posted", module: "Sales", documentType: "Sale", documentId, documentNo: fields.invoiceNo, scope: SCOPE, customerId: customer.id, fields });
  let rows = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId } });
  check("[meta] enqueue created exactly one outbox row", rows.length === 1);
  check("[meta] outbox row recipient phone normalized to 91-prefixed E.164", rows[0]?.recipientPhone === "919876543210");
  check("[meta] outbox row provider is 'meta'", rows[0]?.provider === "meta");
  const vars0 = rows[0]?.variablesJson as { _templateParams?: string[]; _templateRef?: string; _renderedBody?: string };
  check("[meta] outbox row carries ordered _templateParams matching {{1}}..{{3}}", JSON.stringify(vars0?._templateParams) === JSON.stringify(["WA E2E Test Customer", "INV-E2E-0001", "1500.00"]));
  check("[meta] outbox row snapshots the Meta template name as _templateRef at enqueue time", vars0?._templateRef === "e2e_sales_invoice_posted");
  check("[meta] outbox row also keeps a human-readable rendered body for Notification Logs", vars0?._renderedBody === "Hi WA E2E Test Customer, invoice INV-E2E-0001 for Rs.1500.00 has been posted.");

  await enqueueNotificationEvent({ event: "sales_invoice_posted", module: "Sales", documentType: "Sale", documentId, documentNo: fields.invoiceNo, scope: SCOPE, customerId: customer.id, fields });
  rows = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId } });
  check("[meta] re-enqueuing the same event does not create a duplicate row (idempotency key)", rows.length === 1);

  const successRow = rows[0];
  const rateLimitedRow = await prisma.notificationOutbox.create({
    data: {
      tenantId: TENANT_ID, module: "Sales", event: "sales_invoice_posted", documentType: "Sale", documentId: documentId + 1,
      recipientType: "Customer", recipientName: "Rate Limited", recipientPhone: RATE_LIMITED_TO, provider: "meta", templateId: template.id, templateVersion: 1,
      variablesJson: { _templateParams: ["x", "y", "z"], _templateRef: template.metaTemplateName, _languageCode: template.languageCode },
      idempotencyKey: `${TENANT_ID}:sales_invoice_posted:${documentId + 1}:${RATE_LIMITED_TO}`,
      status: "Pending", attempts: 0, maxAttempts: 5, nextAttemptAt: new Date(),
    },
  });
  const expiredTokenRow = await prisma.notificationOutbox.create({
    data: {
      tenantId: TENANT_ID, module: "Sales", event: "sales_invoice_posted", documentType: "Sale", documentId: documentId + 2,
      recipientType: "Customer", recipientName: "Expired Token", recipientPhone: EXPIRED_TOKEN_TO, provider: "meta", templateId: template.id, templateVersion: 1,
      variablesJson: { _templateParams: ["x", "y", "z"], _templateRef: template.metaTemplateName, _languageCode: template.languageCode },
      idempotencyKey: `${TENANT_ID}:sales_invoice_posted:${documentId + 2}:${EXPIRED_TOKEN_TO}`,
      status: "Pending", attempts: 0, maxAttempts: 5, nextAttemptAt: new Date(),
    },
  });

  const outboxRes = await processOutbox(new Request("http://localhost/api/notifications/process-outbox", { method: "POST", headers: { "x-outbox-key": process.env.WHATSAPP_OUTBOX_KEY ?? "" } }));
  console.log("process-outbox response:", await outboxRes.json(), "| graph calls made:", graphCalls);

  const success = await prisma.notificationOutbox.findUnique({ where: { id: successRow.id } });
  check("[meta] a successful send moves Pending -> Submitted with a providerMessageId", success?.status === "Submitted" && !!success.providerMessageId);
  const rateLimited = await prisma.notificationOutbox.findUnique({ where: { id: rateLimitedRow.id } });
  check("[meta] a rate-limited (131056) response is classified retryable -> RetryScheduled", rateLimited?.status === "RetryScheduled" && rateLimited.attempts === 1 && !!rateLimited.nextAttemptAt);
  const expiredToken = await prisma.notificationOutbox.findUnique({ where: { id: expiredTokenRow.id } });
  check("[meta] an expired-token (190) response is classified permanent -> Failed immediately", expiredToken?.status === "Failed" && expiredToken.attempts === 1);

  const unauthorized = await processOutbox(new Request("http://localhost/api/notifications/process-outbox", { method: "POST", headers: { "x-outbox-key": "wrong-key" } }));
  check("[meta] process-outbox rejects a wrong x-outbox-key with 401", unauthorized.status === 401);

  const challengeOk = await metaWebhookGet(new Request(`http://localhost/api/notifications/webhook/meta?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(process.env.META_WHATSAPP_WEBHOOK_VERIFY_TOKEN ?? "")}&hub.challenge=echo123`));
  check("[meta] webhook GET echoes hub.challenge when the verify token matches", challengeOk.status === 200 && (await challengeOk.text()) === "echo123");
  const challengeBad = await metaWebhookGet(new Request("http://localhost/api/notifications/webhook/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=echo123"));
  check("[meta] webhook GET rejects a wrong verify token with 403", challengeBad.status === 403);

  function signedWebhookPayload(statuses: { id: string; status: string }[]) {
    const payload = JSON.stringify({ entry: [{ id: WABA_ID, changes: [{ value: { metadata: { phone_number_id: PHONE_NUMBER_ID }, statuses }, field: "messages" }] }] });
    const signature = `sha256=${createHmac("sha256", APP_SECRET).update(payload, "utf8").digest("hex")}`;
    return { payload, signature };
  }
  async function sendWebhook(status: string, providerMessageId: string, signatureOverride?: string) {
    const { payload, signature } = signedWebhookPayload([{ id: providerMessageId, status }]);
    return metaWebhookPost(new Request("http://localhost/api/notifications/webhook/meta", { method: "POST", body: payload, headers: { "x-hub-signature-256": signatureOverride ?? signature } }));
  }

  const providerMessageId = success!.providerMessageId!;
  await sendWebhook("sent", providerMessageId);
  let after = await prisma.notificationOutbox.findUnique({ where: { id: successRow.id } });
  check("[meta] webhook 'sent' event advances Submitted -> Sent", after?.status === "Sent" && !!after.sentAt);

  await sendWebhook("delivered", providerMessageId);
  after = await prisma.notificationOutbox.findUnique({ where: { id: successRow.id } });
  check("[meta] webhook 'delivered' event advances Sent -> Delivered", after?.status === "Delivered" && !!after.deliveredAt);

  await sendWebhook("sent", providerMessageId); // stale, out-of-order replay
  after = await prisma.notificationOutbox.findUnique({ where: { id: successRow.id } });
  check("[meta] a stale 'sent' replay after 'delivered' does not regress the status", after?.status === "Delivered");

  const badSigRes = await sendWebhook("sent", providerMessageId, "sha256=0000000000000000000000000000000000000000000000000000000000000000");
  check("[meta] webhook call with an invalid signature is rejected with 403", badSigRes.status === 403);

  const cfgAfterWebhook = await prisma.whatsAppConfiguration.findUnique({ where: { id: cfg.id } });
  check("[meta] a valid webhook call updates lastWebhookEventAt on the matching config row", !!(cfgAfterWebhook?.config as { lastWebhookEventAt?: string })?.lastWebhookEventAt);

  const webhookLogCount = await prisma.notificationWebhookEvent.count({ where: { provider: "meta", providerMessageId } });
  check("[meta] every inbound webhook call (valid and invalid) is logged", webhookLogCount >= 3);

  // cleanup
  await prisma.notificationOutbox.deleteMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId: { in: [documentId, documentId + 1, documentId + 2] } } });
  await prisma.notificationWebhookEvent.deleteMany({ where: { provider: "meta", providerMessageId } });
  if (!existingRule) await prisma.notificationRule.delete({ where: { id: rule.id } }); else await prisma.notificationRule.update({ where: { id: existingRule.id }, data: { enabled: existingRule.enabled, templateId: existingRule.templateId, notifyOwner: existingRule.notifyOwner, notifyCustomer: existingRule.notifyCustomer, notifySupplier: existingRule.notifySupplier, maxAttempts: existingRule.maxAttempts } });
  await prisma.whatsAppTemplate.delete({ where: { id: template.id } });
  await prisma.customer.delete({ where: { id: customer.id } });
  if (!existingCfg) await prisma.whatsAppConfiguration.delete({ where: { id: cfg.id } }); else await prisma.whatsAppConfiguration.update({ where: { id: existingCfg.id }, data: { wabaId: existingCfg.wabaId, phoneNumberId: existingCfg.phoneNumberId, config: existingCfg.config as object } });

  const leftoverOutbox = await prisma.notificationOutbox.count({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId: { in: [documentId, documentId + 1, documentId + 2] } } });
  check("[meta] cleanup removed all test rows", leftoverOutbox === 0);
}

async function runTwilioPass() {
  console.log("\n=== Twilio ===");
  const existingCfg = await prisma.whatsAppConfiguration.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null } });
  const cfgConfig = {
    provider: "twilio", environment: "sandbox", defaultCountryCode: "91", ownerNotifyNumber: "",
    twilioAccountSid: "ACe2etest00000000000000000000000", twilioAuthTokenEncrypted: encryptSecret("e2e_test_auth_token"), twilioAuthTokenLast4: "oken",
    twilioWhatsAppFrom: "whatsapp:+14155238886",
    enabled: true, lastConnectionCheckAt: null, lastConnectionOk: null, lastConnectionDetail: null, lastWebhookEventAt: null,
  };
  const cfg = existingCfg
    ? await prisma.whatsAppConfiguration.update({ where: { id: existingCfg.id }, data: { wabaId: null, phoneNumberId: null, config: cfgConfig } })
    : await prisma.whatsAppConfiguration.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, config: cfgConfig } });
  console.log("seeded config id", cfg.id, existingCfg ? "(updated existing)" : "(new)");

  const customer = await prisma.customer.create({ data: { tenantId: TENANT_ID, name: "WA E2E Twilio Customer", phone: "9876543211" } });
  const code = `e2e_sales_invoice_twilio_${Date.now()}`;
  const template = await prisma.whatsAppTemplate.create({
    data: {
      tenantId: TENANT_ID, businessId: null, code, name: "E2E Sales Invoice Posted (Twilio)", module: "Sales", event: "sales_invoice_posted",
      category: "Utility", language: "en", providerTemplateId: "HXe2etestcontentsid0000000000000", languageCode: "en",
      bodyText: "Hi {{1}}, invoice {{2}} for Rs.{{3}} has been posted.",
      variablesJson: [{ index: 1, label: "Customer Name", sourceField: "customerName" }, { index: 2, label: "Invoice No", sourceField: "invoiceNo" }, { index: 3, label: "Total", sourceField: "total" }],
      approvalStatus: "Approved", active: true,
    },
  });

  const existingRule = await prisma.notificationRule.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null, event: "sales_invoice_posted" } });
  const ruleData = { enabled: true, templateId: template.id, notifyOwner: false, notifyCustomer: true, notifySupplier: false, maxAttempts: 3 };
  const rule = existingRule
    ? await prisma.notificationRule.update({ where: { id: existingRule.id }, data: ruleData })
    : await prisma.notificationRule.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, module: "Sales", event: "sales_invoice_posted", ...ruleData } });

  const documentId = 9_980_000 + Math.floor(Math.random() * 1000);
  const fields = { customerName: customer.name, invoiceNo: "INV-E2E-TW-0001", total: "2500.00" };

  await enqueueNotificationEvent({ event: "sales_invoice_posted", module: "Sales", documentType: "Sale", documentId, documentNo: fields.invoiceNo, scope: SCOPE, customerId: customer.id, fields });
  let rows = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId } });
  check("[twilio] enqueue created exactly one outbox row", rows.length === 1);
  check("[twilio] outbox row provider is 'twilio'", rows[0]?.provider === "twilio");
  const vars0 = rows[0]?.variablesJson as { _templateParams?: string[]; _templateRef?: string };
  check("[twilio] outbox row snapshots the Content SID as _templateRef", vars0?._templateRef === "HXe2etestcontentsid0000000000000");
  check("[twilio] outbox row carries ordered _templateParams", JSON.stringify(vars0?._templateParams) === JSON.stringify(["WA E2E Twilio Customer", "INV-E2E-TW-0001", "2500.00"]));

  await enqueueNotificationEvent({ event: "sales_invoice_posted", module: "Sales", documentType: "Sale", documentId, documentNo: fields.invoiceNo, scope: SCOPE, customerId: customer.id, fields });
  rows = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId } });
  check("[twilio] re-enqueuing the same event does not create a duplicate row", rows.length === 1);

  const successRow = rows[0];
  const rateLimitedRow = await prisma.notificationOutbox.create({
    data: {
      tenantId: TENANT_ID, module: "Sales", event: "sales_invoice_posted", documentType: "Sale", documentId: documentId + 1,
      recipientType: "Customer", recipientName: "Rate Limited", recipientPhone: RATE_LIMITED_TO, provider: "twilio", templateId: template.id, templateVersion: 1,
      variablesJson: { _templateParams: ["x", "y", "z"], _templateRef: template.providerTemplateId, _languageCode: template.languageCode },
      idempotencyKey: `${TENANT_ID}:sales_invoice_posted:${documentId + 1}:${RATE_LIMITED_TO}`,
      status: "Pending", attempts: 0, maxAttempts: 5, nextAttemptAt: new Date(),
    },
  });
  const expiredTokenRow = await prisma.notificationOutbox.create({
    data: {
      tenantId: TENANT_ID, module: "Sales", event: "sales_invoice_posted", documentType: "Sale", documentId: documentId + 2,
      recipientType: "Customer", recipientName: "Expired Token", recipientPhone: EXPIRED_TOKEN_TO, provider: "twilio", templateId: template.id, templateVersion: 1,
      variablesJson: { _templateParams: ["x", "y", "z"], _templateRef: template.providerTemplateId, _languageCode: template.languageCode },
      idempotencyKey: `${TENANT_ID}:sales_invoice_posted:${documentId + 2}:${EXPIRED_TOKEN_TO}`,
      status: "Pending", attempts: 0, maxAttempts: 5, nextAttemptAt: new Date(),
    },
  });

  const outboxRes = await processOutbox(new Request("http://localhost/api/notifications/process-outbox", { method: "POST", headers: { "x-outbox-key": process.env.WHATSAPP_OUTBOX_KEY ?? "" } }));
  console.log("process-outbox response:", await outboxRes.json(), "| twilio calls made:", twilioCalls);

  const success = await prisma.notificationOutbox.findUnique({ where: { id: successRow.id } });
  check("[twilio] a successful send moves Pending -> Submitted with a providerMessageId", success?.status === "Submitted" && !!success.providerMessageId);
  const rateLimited = await prisma.notificationOutbox.findUnique({ where: { id: rateLimitedRow.id } });
  check("[twilio] a rate-limited (20429) response is classified retryable -> RetryScheduled", rateLimited?.status === "RetryScheduled" && rateLimited.attempts === 1 && !!rateLimited.nextAttemptAt);
  const expiredToken = await prisma.notificationOutbox.findUnique({ where: { id: expiredTokenRow.id } });
  check("[twilio] an auth-error (20003) response is classified permanent -> Failed immediately", expiredToken?.status === "Failed" && expiredToken.attempts === 1);

  // webhook: correlate by MessageSid (no tenant filter), verify with THIS tenant's own Auth Token, HMAC-SHA1
  const providerMessageId = success!.providerMessageId!;
  // The signature must be computed against canonicalWebhookUrl()'s exact
  // output (built from APP_PUBLIC_URL) — NOT the dummy transport URL below,
  // which the route never reads (it only reads the raw body + headers).
  const signingUrl = `${(process.env.APP_PUBLIC_URL ?? "").trim().replace(/\/$/, "")}/api/notifications/webhook/twilio`;
  const requestUrl = "http://localhost/api/notifications/webhook/twilio";
  function signedTwilioBody(status: string, overrideSecretSignature?: string) {
    const params = new URLSearchParams({ MessageSid: providerMessageId, MessageStatus: status, To: "whatsapp:+919876543211" });
    const body = params.toString();
    const data = Object.keys(Object.fromEntries(params)).sort().reduce((acc, key) => acc + key + params.get(key), signingUrl);
    const signature = overrideSecretSignature ?? createHmac("sha1", "e2e_test_auth_token").update(data, "utf8").digest("base64");
    return { body, signature };
  }
  async function sendTwilioWebhook(status: string, badSignature?: string) {
    const { body, signature } = signedTwilioBody(status, badSignature);
    return twilioWebhookPost(new Request(requestUrl, { method: "POST", body, headers: { "x-twilio-signature": signature, "Content-Type": "application/x-www-form-urlencoded" } }));
  }

  await sendTwilioWebhook("sent");
  let after = await prisma.notificationOutbox.findUnique({ where: { id: successRow.id } });
  check("[twilio] webhook 'sent' status advances Submitted -> Sent", after?.status === "Sent" && !!after.sentAt);

  await sendTwilioWebhook("delivered");
  after = await prisma.notificationOutbox.findUnique({ where: { id: successRow.id } });
  check("[twilio] webhook 'delivered' status advances Sent -> Delivered", after?.status === "Delivered" && !!after.deliveredAt);

  await sendTwilioWebhook("sent"); // stale, out-of-order replay
  after = await prisma.notificationOutbox.findUnique({ where: { id: successRow.id } });
  check("[twilio] a stale 'sent' replay after 'delivered' does not regress the status", after?.status === "Delivered");

  const badSigRes = await sendTwilioWebhook("sent", "bm90LWEtcmVhbC1zaWduYXR1cmU=");
  check("[twilio] webhook call with an invalid signature is rejected with 403", badSigRes.status === 403);

  const webhookLogCount = await prisma.notificationWebhookEvent.count({ where: { provider: "twilio", providerMessageId } });
  check("[twilio] every inbound webhook call (valid and invalid) is logged", webhookLogCount >= 3);

  // cleanup
  await prisma.notificationOutbox.deleteMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId: { in: [documentId, documentId + 1, documentId + 2] } } });
  await prisma.notificationWebhookEvent.deleteMany({ where: { provider: "twilio", providerMessageId } });
  if (!existingRule) await prisma.notificationRule.delete({ where: { id: rule.id } }); else await prisma.notificationRule.update({ where: { id: existingRule.id }, data: { enabled: existingRule.enabled, templateId: existingRule.templateId, notifyOwner: existingRule.notifyOwner, notifyCustomer: existingRule.notifyCustomer, notifySupplier: existingRule.notifySupplier, maxAttempts: existingRule.maxAttempts } });
  await prisma.whatsAppTemplate.delete({ where: { id: template.id } });
  await prisma.customer.delete({ where: { id: customer.id } });
  if (!existingCfg) await prisma.whatsAppConfiguration.delete({ where: { id: cfg.id } }); else await prisma.whatsAppConfiguration.update({ where: { id: existingCfg.id }, data: { wabaId: existingCfg.wabaId, phoneNumberId: existingCfg.phoneNumberId, config: existingCfg.config as object } });

  const leftoverOutbox = await prisma.notificationOutbox.count({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId: { in: [documentId, documentId + 1, documentId + 2] } } });
  const leftoverCustomer = await prisma.customer.findUnique({ where: { id: customer.id } });
  check("[twilio] cleanup removed all test rows", leftoverOutbox === 0 && leftoverCustomer === null);
}

async function main() {
  await runMetaPass();
  await runTwilioPass();

  // secret box sanity (used by the Settings PUT route, both providers)
  const packed = encryptSecret("some_test_secret");
  check("encryptSecret/decryptSecret round-trips", decryptSecret(packed) === "some_test_secret");

  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  if (failures > 0) process.exitCode = 1;
}

main().then(() => prisma.$disconnect()).catch((e) => { console.error(e); prisma.$disconnect(); process.exit(1); });

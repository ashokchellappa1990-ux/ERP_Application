/**
 * E2E for the Twilio Programmable SMS notification channel — the SMS
 * counterpart of verify-whatsapp-notifications.ts. Seeds an SmsConfiguration
 * + Approved SmsTemplate + NotificationRule(channel:"sms") for a test
 * tenant, ALSO seeds a WhatsApp config/template/rule for the SAME event, and
 * fires enqueueNotificationEvent ONCE — proving one business event enqueues
 * independently into both channels with no idempotency-key collision. Drives
 * the outbox processor's send bookkeeping with a MOCKED fetch (no real call
 * to api.twilio.com — the production code in twilio.provider.ts/twilioApi.ts
 * is untouched/real, only this script's own process-global fetch is swapped
 * out), drives the SHARED inbound Twilio webhook's channel-aware
 * correlation/signature check, then cleans up everything created.
 * Run: node_modules/.bin/tsx --env-file=.env --env-file=.env.local-mariadb.bak scripts/verify-sms-notifications.ts
 */
import { createHmac } from "crypto";
import { prisma } from "../src/lib/db/prisma";
import { encryptSecret } from "../src/lib/crypto/secretBox";
import { enqueueNotificationEvent } from "../src/lib/whatsapp/events";
import { POST as processOutbox } from "../src/app/api/notifications/process-outbox/route";
import { POST as twilioWebhookPost } from "../src/app/api/notifications/webhook/twilio/route";

const TENANT_ID = 1;
const SCOPE = { tenantId: TENANT_ID, businessId: null as number | null, branchId: null as number | null };
let failures = 0;
function check(label: string, pass: boolean) {
  console.log(`${pass ? "OK  " : "FAIL"} - ${label}`);
  if (!pass) failures += 1;
}

const realFetch = globalThis.fetch;
const RATE_LIMITED_TO = "919876500099"; // never actually dispatched in this script — only exercises the mock branch if ever reused
let twilioCalls = 0;
const sendShapesByTo = new Map<string, { hasContentSid: boolean; hasBody: boolean }>();
globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
  const u = String(url);
  if (u.includes("api.twilio.com")) {
    twilioCalls += 1;
    if (u.endsWith(".json") && !u.includes("/Messages")) {
      return new Response(JSON.stringify({ sid: "ACe2esms", friendly_name: "E2E SMS Test Account", status: "active" }), { status: 200 });
    }
    const params = new URLSearchParams(String(init?.body ?? ""));
    const to = params.get("To") ?? "";
    sendShapesByTo.set(to, { hasContentSid: params.has("ContentSid"), hasBody: params.has("Body") });
    if (to.replace("+", "") === RATE_LIMITED_TO) return new Response(JSON.stringify({ code: 20429, message: "Too many requests" }), { status: 429 });
    return new Response(JSON.stringify({ sid: `SME2ESMS${twilioCalls}` }), { status: 201 });
  }
  return realFetch(url as never, init);
}) as typeof fetch;

async function main() {
  console.log("\n=== Twilio Programmable SMS ===");
  const documentId = Math.floor(Date.now() / 1000);

  // --- seed SMS side ---
  const existingSmsCfg = await prisma.smsConfiguration.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null } });
  const smsCfgConfig = {
    twilioAccountSid: "ACe2esms", twilioAuthTokenEncrypted: encryptSecret("e2e_test_sms_auth_token"), twilioAuthTokenLast4: "oken",
    senderNumber: "+15005550006", dltEntityId: "e2e_entity", defaultCountryCode: "91", ownerNotifyNumber: "",
    environment: "sandbox", enabled: true, lastConnectionCheckAt: null, lastConnectionOk: null, lastConnectionDetail: null, lastWebhookEventAt: null,
  };
  const smsCfg = existingSmsCfg
    ? await prisma.smsConfiguration.update({ where: { id: existingSmsCfg.id }, data: { config: smsCfgConfig } })
    : await prisma.smsConfiguration.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, config: smsCfgConfig } });
  console.log("seeded sms config id", smsCfg.id, existingSmsCfg ? "(updated existing)" : "(new)");

  const customer = await prisma.customer.create({ data: { tenantId: TENANT_ID, name: "SMS E2E Test Customer", phone: "9876500011" } });
  const smsCode = `e2e_sales_invoice_sms_${Date.now()}`;
  const smsTemplate = await prisma.smsTemplate.create({
    data: {
      tenantId: TENANT_ID, businessId: null, code: smsCode, name: "E2E Sales Invoice Posted (SMS)", module: "Sales", event: "sales_invoice_posted", language: "en",
      bodyText: "Hi {{1}}, invoice {{2}} for Rs.{{3}} has been posted.",
      variablesJson: [{ index: 1, label: "Buyer Name", sourceField: "customerName" }, { index: 2, label: "Invoice Number", sourceField: "invoiceNo" }, { index: 3, label: "Total", sourceField: "total" }],
      dltTemplateId: "e2e_dlt_tmpl", senderId: "E2ETST", approvalStatus: "Approved", active: true,
    },
  });
  const existingSmsRule = await prisma.notificationRule.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null, event: "sales_invoice_posted", channel: "sms" } });
  const smsRule = existingSmsRule
    ? await prisma.notificationRule.update({ where: { id: existingSmsRule.id }, data: { enabled: true, smsTemplateId: smsTemplate.id, notifyOwner: false, notifyCustomer: true, maxAttempts: 5 } })
    : await prisma.notificationRule.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, event: "sales_invoice_posted", channel: "sms", module: "Sales", enabled: true, smsTemplateId: smsTemplate.id, notifyOwner: false, notifyCustomer: true, maxAttempts: 5 } });

  // --- seed a WhatsApp side for the SAME event+scope (to prove no collision) ---
  const existingWaCfg = await prisma.whatsAppConfiguration.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null } });
  const WABA_ID = existingWaCfg?.wabaId ?? `waba_e2e_sms_coexist_${Date.now()}`;
  const PHONE_NUMBER_ID = existingWaCfg?.phoneNumberId ?? `pn_e2e_sms_coexist_${Date.now()}`;
  const waCfgConfig = {
    provider: "twilio", environment: "sandbox", businessPhoneNumber: "", appId: "app_e2e",
    accessTokenEncrypted: "", accessTokenLast4: "",
    twilioAccountSid: "ACe2ewa", twilioAuthTokenEncrypted: encryptSecret("e2e_test_wa_auth_token"), twilioAuthTokenLast4: "oken", twilioWhatsAppFrom: "whatsapp:+15005550006",
    defaultCountryCode: "91", ownerNotifyNumber: "", enabled: true, lastConnectionCheckAt: null, lastConnectionOk: null, lastConnectionDetail: null, lastWebhookEventAt: null,
  };
  const waCfg = existingWaCfg
    ? await prisma.whatsAppConfiguration.update({ where: { id: existingWaCfg.id }, data: { wabaId: WABA_ID, phoneNumberId: PHONE_NUMBER_ID, config: waCfgConfig } })
    : await prisma.whatsAppConfiguration.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, wabaId: WABA_ID, phoneNumberId: PHONE_NUMBER_ID, config: waCfgConfig } });
  const waCode = `e2e_sales_invoice_wa_coexist_${Date.now()}`;
  const waTemplate = await prisma.whatsAppTemplate.create({
    data: {
      tenantId: TENANT_ID, businessId: null, code: waCode, name: "E2E Sales Invoice Posted (WA coexist)", module: "Sales", event: "sales_invoice_posted",
      category: "Utility", language: "en", providerTemplateId: "HXe2ecoexist", languageCode: "en_US",
      bodyText: "Hi {{1}}, invoice {{2}} for Rs.{{3}} has been posted.",
      variablesJson: [{ index: 1, label: "Buyer Name", sourceField: "customerName" }, { index: 2, label: "Invoice Number", sourceField: "invoiceNo" }, { index: 3, label: "Total", sourceField: "total" }],
      approvalStatus: "Approved", active: true,
    },
  });
  const existingWaRule = await prisma.notificationRule.findFirst({ where: { tenantId: TENANT_ID, businessId: null, branchId: null, event: "sales_invoice_posted", channel: "whatsapp" } });
  const waRule = existingWaRule
    ? await prisma.notificationRule.update({ where: { id: existingWaRule.id }, data: { enabled: true, templateId: waTemplate.id, notifyOwner: false, notifyCustomer: true, maxAttempts: 5 } })
    : await prisma.notificationRule.create({ data: { tenantId: TENANT_ID, businessId: null, branchId: null, event: "sales_invoice_posted", channel: "whatsapp", module: "Sales", enabled: true, templateId: waTemplate.id, notifyOwner: false, notifyCustomer: true, maxAttempts: 5 } });

  // --- fire ONE business event, expect TWO outbox rows (one per channel) ---
  await enqueueNotificationEvent({
    event: "sales_invoice_posted", module: "Sales", documentType: "Sale", documentId, documentNo: `E2E-SMS-${documentId}`,
    scope: SCOPE, customerId: customer.id, createdBy: null,
    fields: { customerName: customer.name, invoiceNo: `E2E-SMS-${documentId}`, documentDate: "2026-01-01", total: "1000", outstanding: "1000", dueDate: "2026-01-31" },
  });

  const rows = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId } });
  const smsRow = rows.find((r) => r.channel === "sms");
  const waRow = rows.find((r) => r.channel === "whatsapp");
  check("enqueue created exactly 2 rows (one per channel)", rows.length === 2);
  check("SMS row has channel='sms', provider='twilio'", smsRow?.channel === "sms" && smsRow?.provider === "twilio");
  check("WhatsApp row has channel='whatsapp'", waRow?.channel === "whatsapp");
  check("SMS row's idempotencyKey ends with ':sms'", !!smsRow?.idempotencyKey.endsWith(":sms"));
  check("WhatsApp row's idempotencyKey ends with ':whatsapp'", !!waRow?.idempotencyKey.endsWith(":whatsapp"));
  check("idempotencyKeys differ (no collision)", smsRow?.idempotencyKey !== waRow?.idempotencyKey);

  // Re-enqueue — must be a silent no-op (duplicate idempotencyKey), not a 2nd pair of rows.
  await enqueueNotificationEvent({
    event: "sales_invoice_posted", module: "Sales", documentType: "Sale", documentId, documentNo: `E2E-SMS-${documentId}`,
    scope: SCOPE, customerId: customer.id, createdBy: null,
    fields: { customerName: customer.name, invoiceNo: `E2E-SMS-${documentId}`, documentDate: "2026-01-01", total: "1000", outstanding: "1000", dueDate: "2026-01-31" },
  });
  const rowsAfterRetry = await prisma.notificationOutbox.findMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId } });
  check("re-enqueue is idempotent (still exactly 2 rows)", rowsAfterRetry.length === 2);

  // --- process-outbox: dispatch the SMS row via mocked Twilio ---
  const outboxReq = () => processOutbox(new Request("http://localhost/api/notifications/process-outbox", { method: "POST", headers: { "x-outbox-key": process.env.WHATSAPP_OUTBOX_KEY ?? "" } }));
  await outboxReq();
  const smsAfterSend = await prisma.notificationOutbox.findUnique({ where: { id: smsRow!.id } });
  check("SMS row dispatched to Submitted with a providerMessageId", smsAfterSend?.status === "Submitted" && !!smsAfterSend?.providerMessageId);
  const smsSendShape = sendShapesByTo.get("+919876500011");
  check("SMS send used Body (no ContentSid, no 'whatsapp:' prefix)", smsSendShape?.hasBody === true && smsSendShape?.hasContentSid === false);
  const waSendShape = sendShapesByTo.get("whatsapp:+919876500011");
  check("WhatsApp row (same batch) still used ContentSid, untouched by the SMS branch", waSendShape?.hasContentSid === true);

  // --- shared Twilio webhook: correlate by MessageSid, verify SMS config's own Auth Token ---
  const providerMessageId = smsAfterSend!.providerMessageId!;
  const signingUrl = `${(process.env.APP_PUBLIC_URL ?? "").trim().replace(/\/$/, "")}/api/notifications/webhook/twilio`;
  const requestUrl = "http://localhost/api/notifications/webhook/twilio";
  function signedTwilioBody(status: string, authToken: string) {
    const params = new URLSearchParams({ MessageSid: providerMessageId, MessageStatus: status, To: "+919876500011" });
    const data = Object.keys(Object.fromEntries(params)).sort().reduce((acc, key) => acc + key + params.get(key), signingUrl);
    const signature = createHmac("sha1", authToken).update(data, "utf8").digest("base64");
    return { body: params.toString(), signature };
  }
  async function sendTwilioWebhook(status: string, authToken: string) {
    const { body, signature } = signedTwilioBody(status, authToken);
    return twilioWebhookPost(new Request(requestUrl, { method: "POST", body, headers: { "x-twilio-signature": signature, "Content-Type": "application/x-www-form-urlencoded" } }));
  }

  await sendTwilioWebhook("sent", "e2e_test_sms_auth_token");
  let after = await prisma.notificationOutbox.findUnique({ where: { id: smsRow!.id } });
  check("[sms webhook] 'sent' advances Submitted -> Sent, verified with the SMS config's OWN Auth Token", after?.status === "Sent" && !!after.sentAt);

  const wrongTokenRes = await sendTwilioWebhook("delivered", "wrong_token_not_this_tenants");
  const wrongTokenJson = await wrongTokenRes.json();
  after = await prisma.notificationOutbox.findUnique({ where: { id: smsRow!.id } });
  check("[sms webhook] wrong Auth Token is rejected (403) and does not change status", wrongTokenRes.status === 403 && wrongTokenJson.ok === false && after?.status === "Sent");

  await sendTwilioWebhook("delivered", "e2e_test_sms_auth_token");
  after = await prisma.notificationOutbox.findUnique({ where: { id: smsRow!.id } });
  check("[sms webhook] 'delivered' advances Sent -> Delivered", after?.status === "Delivered" && !!after.deliveredAt);

  const smsCfgAfterWebhook = await prisma.smsConfiguration.findUnique({ where: { id: smsCfg.id } });
  const waCfgAfterWebhook = await prisma.whatsAppConfiguration.findUnique({ where: { id: waCfg.id } });
  check("[sms webhook] updates SmsConfiguration.lastWebhookEventAt", !!(smsCfgAfterWebhook?.config as { lastWebhookEventAt?: string })?.lastWebhookEventAt);
  check("[sms webhook] does NOT touch WhatsAppConfiguration.lastWebhookEventAt (wrong-channel row)", !(waCfgAfterWebhook?.config as { lastWebhookEventAt?: string | null })?.lastWebhookEventAt);

  // --- cleanup (restore whatever existed before, same convention as verify-whatsapp-notifications.ts) ---
  await prisma.notificationOutbox.deleteMany({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId } });
  await prisma.notificationWebhookEvent.deleteMany({ where: { provider: "twilio", providerMessageId } });
  if (!existingSmsRule) await prisma.notificationRule.delete({ where: { id: smsRule.id } });
  else await prisma.notificationRule.update({ where: { id: existingSmsRule.id }, data: { enabled: existingSmsRule.enabled, smsTemplateId: existingSmsRule.smsTemplateId, notifyOwner: existingSmsRule.notifyOwner, notifyCustomer: existingSmsRule.notifyCustomer, maxAttempts: existingSmsRule.maxAttempts } });
  if (!existingWaRule) await prisma.notificationRule.delete({ where: { id: waRule.id } });
  else await prisma.notificationRule.update({ where: { id: existingWaRule.id }, data: { enabled: existingWaRule.enabled, templateId: existingWaRule.templateId, notifyOwner: existingWaRule.notifyOwner, notifyCustomer: existingWaRule.notifyCustomer, maxAttempts: existingWaRule.maxAttempts } });
  await prisma.smsTemplate.delete({ where: { id: smsTemplate.id } });
  await prisma.whatsAppTemplate.delete({ where: { id: waTemplate.id } });
  await prisma.customer.delete({ where: { id: customer.id } });
  if (!existingSmsCfg) await prisma.smsConfiguration.delete({ where: { id: smsCfg.id } });
  else await prisma.smsConfiguration.update({ where: { id: existingSmsCfg.id }, data: { config: existingSmsCfg.config as object } });
  if (!existingWaCfg) await prisma.whatsAppConfiguration.delete({ where: { id: waCfg.id } });
  else await prisma.whatsAppConfiguration.update({ where: { id: existingWaCfg.id }, data: { wabaId: existingWaCfg.wabaId, phoneNumberId: existingWaCfg.phoneNumberId, config: existingWaCfg.config as object } });

  const leftoverOutbox = await prisma.notificationOutbox.count({ where: { tenantId: TENANT_ID, documentType: "Sale", documentId } });
  const leftoverCustomer = await prisma.customer.findUnique({ where: { id: customer.id } });
  check("cleanup removed all test rows", leftoverOutbox === 0 && leftoverCustomer === null);

  // --- rate-limit classification (isolated, no outbox row involved) ---
  const { normalizeTwilioSmsError } = await import("../src/lib/notifications/sms/twilio.provider");
  const rl = normalizeTwilioSmsError(429, { code: 20429, message: "Too many requests" });
  check("normalizeTwilioSmsError classifies 20429 as retryable", rl.retryable === true && rl.code === "rate_limited");
  const inv = normalizeTwilioSmsError(401, { code: 20003, message: "Authentication Error" });
  check("normalizeTwilioSmsError classifies 20003 as non-retryable invalid_token", inv.retryable === false && inv.code === "invalid_token");

  console.log(`\ntwilioCalls=${twilioCalls}`);
  console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });

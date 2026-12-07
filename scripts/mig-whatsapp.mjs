// WhatsApp Business Notification Integration — provider config, templates,
// per-event rules, the outbound outbox/queue (doubles as the Notification
// Logs data source), and inbound webhook event log. Additive, idempotent.
// See prisma/schema.prisma for the matching models (WhatsAppConfiguration,
// WhatsAppTemplate, NotificationRule, NotificationOutbox,
// NotificationWebhookEvent) and their field-by-field doc comments.
//   node --env-file=.env scripts/mig-whatsapp.mjs
import mariadb from "mariadb";

const pool = mariadb.createPool({
  host: process.env.DB_SERVER ?? process.env.DB_HOST ?? "localhost",
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  connectionLimit: 4,
});
async function run(sql) { const c = await pool.getConnection(); try { await c.query(sql); } finally { c.release(); } }

async function main() {
  await run(`CREATE TABLE IF NOT EXISTS whatsapp_configurations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NOT NULL,
    businessId INT NULL,
    branchId INT NULL,
    config JSON NOT NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_whatsapp_config_scope (tenantId, businessId, branchId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS whatsapp_templates (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NOT NULL,
    businessId INT NULL,
    code VARCHAR(60) NOT NULL,
    name VARCHAR(150) NOT NULL,
    module VARCHAR(30) NOT NULL,
    event VARCHAR(60) NOT NULL,
    category VARCHAR(20) NOT NULL DEFAULT 'Utility',
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    headerText VARCHAR(200) NULL,
    bodyText TEXT NOT NULL,
    footerText VARCHAR(100) NULL,
    buttonsJson JSON NULL,
    variablesJson JSON NOT NULL,
    providerTemplateId VARCHAR(100) NULL,
    approvalStatus VARCHAR(16) NOT NULL DEFAULT 'Draft',
    rejectionReason VARCHAR(300) NULL,
    version INT NOT NULL DEFAULT 1,
    active TINYINT(1) NOT NULL DEFAULT 1,
    createdBy INT NULL,
    updatedBy INT NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_whatsapp_template_code (tenantId, code),
    KEY idx_whatsapp_template_event (tenantId, module, event)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS notification_rules (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NOT NULL,
    businessId INT NULL,
    branchId INT NULL,
    module VARCHAR(30) NOT NULL,
    event VARCHAR(60) NOT NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 0,
    templateId INT NULL,
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    notifyOwner TINYINT(1) NOT NULL DEFAULT 1,
    notifyCustomer TINYINT(1) NOT NULL DEFAULT 0,
    notifySupplier TINYINT(1) NOT NULL DEFAULT 0,
    additionalRecipientsJson JSON NULL,
    includeDocumentLink TINYINT(1) NOT NULL DEFAULT 0,
    duplicateWindowMinutes INT NOT NULL DEFAULT 60,
    maxAttempts INT NOT NULL DEFAULT 5,
    createdBy INT NULL,
    updatedBy INT NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_notification_rule_scope (tenantId, businessId, branchId, event)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS notification_outbox (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NOT NULL,
    businessId INT NULL,
    branchId INT NULL,
    module VARCHAR(30) NOT NULL,
    event VARCHAR(60) NOT NULL,
    documentType VARCHAR(30) NOT NULL,
    documentId INT NOT NULL,
    recipientType VARCHAR(16) NOT NULL,
    recipientName VARCHAR(160) NULL,
    recipientPhone VARCHAR(20) NOT NULL,
    templateId INT NULL,
    templateVersion INT NULL,
    variablesJson JSON NOT NULL,
    idempotencyKey VARCHAR(191) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'Pending',
    attempts INT NOT NULL DEFAULT 0,
    maxAttempts INT NOT NULL DEFAULT 5,
    nextAttemptAt DATETIME NULL,
    providerMessageId VARCHAR(100) NULL,
    lastError VARCHAR(500) NULL,
    submittedAt DATETIME NULL,
    sentAt DATETIME NULL,
    deliveredAt DATETIME NULL,
    readAt DATETIME NULL,
    createdBy INT NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_notification_outbox_idempotency (idempotencyKey),
    KEY idx_notification_outbox_due (tenantId, status, nextAttemptAt),
    KEY idx_notification_outbox_doc (tenantId, documentType, documentId),
    KEY idx_notification_outbox_provider_msg (providerMessageId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS notification_webhook_events (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NULL,
    provider VARCHAR(20) NOT NULL,
    providerMessageId VARCHAR(100) NULL,
    eventType VARCHAR(40) NULL,
    rawPayloadJson JSON NOT NULL,
    signatureValid TINYINT(1) NOT NULL DEFAULT 0,
    processedAt DATETIME NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_notification_webhook_provider_msg (providerMessageId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  console.log("✓ whatsapp_configurations, whatsapp_templates, notification_rules, notification_outbox, notification_webhook_events");
}
main().then(() => { console.log("DONE"); return pool.end(); }).catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });

// Twilio Programmable SMS — the SMS counterpart of the WhatsApp integration
// (mig-whatsapp.mjs/mig-whatsapp-meta.mjs). Creates sms_configurations and
// sms_templates, and widens notification_rules/notification_outbox with a
// `channel` dimension so the same event/row can be distinguished as
// WhatsApp vs SMS (a bare "provider" value like "twilio" is ambiguous
// between the two channels). Additive + idempotent — safe to re-run.
//   node --env-file=.env scripts/mig-sms.mjs
import mariadb from "mariadb";
const pool = mariadb.createPool({ host: process.env.DB_SERVER ?? process.env.DB_HOST ?? "localhost", port: Number(process.env.DB_PORT ?? 3306), database: process.env.DB_NAME ?? "onepos", user: process.env.DB_USER, password: process.env.DB_PASSWORD, allowPublicKeyRetrieval: true, connectionLimit: 3 });
const c = await pool.getConnection();
async function run(sql) { await c.query(sql); }
async function addCol(table, coldef) { try { await c.query(`ALTER TABLE \`${table}\` ADD COLUMN ${coldef}`); } catch (e) { if (e && e.errno === 1060) return; throw e; } } // 1060 = duplicate column
async function addIndex(sql) { try { await c.query(sql); } catch (e) { if (e && e.errno === 1061) return; throw e; } } // 1061 = duplicate key name
async function dropIndex(table, name) { try { await c.query(`ALTER TABLE \`${table}\` DROP INDEX \`${name}\``); } catch (e) { if (e && e.errno === 1091) return; throw e; } } // 1091 = key doesn't exist

try {
  await run(`CREATE TABLE IF NOT EXISTS sms_configurations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NOT NULL,
    businessId INT NULL,
    branchId INT NULL,
    config JSON NOT NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_sms_config_scope (tenantId, businessId, branchId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await run(`CREATE TABLE IF NOT EXISTS sms_templates (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NOT NULL,
    businessId INT NULL,
    code VARCHAR(60) NOT NULL,
    name VARCHAR(150) NOT NULL,
    module VARCHAR(30) NOT NULL,
    event VARCHAR(60) NOT NULL,
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    bodyText TEXT NOT NULL,
    variablesJson JSON NOT NULL,
    dltTemplateId VARCHAR(40) NULL,
    senderId VARCHAR(20) NULL,
    approvalStatus VARCHAR(16) NOT NULL DEFAULT 'Draft',
    rejectionReason VARCHAR(300) NULL,
    version INT NOT NULL DEFAULT 1,
    active TINYINT(1) NOT NULL DEFAULT 1,
    createdBy INT NULL,
    updatedBy INT NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_sms_template_code (tenantId, code),
    KEY idx_sms_template_event (tenantId, module, event)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await addCol("notification_rules", "channel VARCHAR(10) NOT NULL DEFAULT 'whatsapp'");
  await addCol("notification_rules", "smsTemplateId INT NULL");
  await dropIndex("notification_rules", "uq_notification_rule_scope");
  await addIndex("CREATE UNIQUE INDEX uq_notification_rule_scope ON notification_rules (tenantId, businessId, branchId, event, channel)");

  await addCol("notification_outbox", "channel VARCHAR(10) NOT NULL DEFAULT 'whatsapp'");

  const newTables = await c.query("SHOW TABLES LIKE 'sms_%'");
  const ruleCols = await c.query("SHOW COLUMNS FROM notification_rules LIKE '%channel%'");
  const outboxCols = await c.query("SHOW COLUMNS FROM notification_outbox LIKE 'channel'");
  console.log("new tables:", newTables.map((r) => Object.values(r)[0]));
  console.log("notification_rules:", ruleCols.map((r) => r.Field));
  console.log("notification_outbox:", outboxCols.map((r) => r.Field));
} finally { c.release(); await pool.end(); }
console.log("DONE");

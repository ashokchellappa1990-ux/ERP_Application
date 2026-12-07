// Push Notification Templates + wiring push into real business events
// (Phase 2). Additive, idempotent. See prisma/schema.prisma's PushTemplate
// model and NotificationOutbox/NotificationRule doc comments for the
// field-by-field rationale.
//   node --env-file=.env scripts/mig-push-templates.mjs
import mariadb from "mariadb";
const pool = mariadb.createPool({ host: process.env.DB_SERVER ?? process.env.DB_HOST ?? "localhost", port: Number(process.env.DB_PORT ?? 3306), database: process.env.DB_NAME ?? "onepos", user: process.env.DB_USER, password: process.env.DB_PASSWORD, allowPublicKeyRetrieval: true, connectionLimit: 3 });
const c = await pool.getConnection();
async function run(sql) { await c.query(sql); }
async function addCol(table, coldef) { try { await c.query(`ALTER TABLE \`${table}\` ADD COLUMN ${coldef}`); } catch (e) { if (e && e.errno === 1060) return; throw e; } } // 1060 = duplicate column

try {
  await run(`CREATE TABLE IF NOT EXISTS push_templates (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NOT NULL,
    businessId INT NULL,
    code VARCHAR(60) NOT NULL,
    name VARCHAR(150) NOT NULL,
    module VARCHAR(30) NOT NULL,
    event VARCHAR(60) NOT NULL,
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    title VARCHAR(120) NOT NULL,
    bodyText TEXT NOT NULL,
    variablesJson JSON NOT NULL,
    approvalStatus VARCHAR(16) NOT NULL DEFAULT 'Draft',
    rejectionReason VARCHAR(300) NULL,
    version INT NOT NULL DEFAULT 1,
    active TINYINT(1) NOT NULL DEFAULT 1,
    createdBy INT NULL,
    updatedBy INT NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_push_template_code (tenantId, code),
    KEY idx_push_template_event (tenantId, module, event)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  await addCol("notification_rules", "pushTemplateId INT NULL");
  await addCol("notification_outbox", "targetUserId INT NULL");
  await addCol("notification_outbox", "viewedAt DATETIME NULL");
  try { await c.query("CREATE INDEX idx_notification_outbox_channel_user ON notification_outbox (tenantId, channel, targetUserId)"); } catch (e) { if (e.errno !== 1061) throw e; } // 1061 = duplicate key name

  const newTables = await c.query("SHOW TABLES LIKE 'push_templates'");
  const ruleCols = await c.query("SHOW COLUMNS FROM notification_rules LIKE 'pushTemplateId'");
  const outboxCols = await c.query("SHOW COLUMNS FROM notification_outbox WHERE Field IN ('targetUserId','viewedAt')");
  console.log("new tables:", newTables.map((r) => Object.values(r)[0]));
  console.log("notification_rules:", ruleCols.map((r) => r.Field));
  console.log("notification_outbox:", outboxCols.map((r) => r.Field));
} finally { c.release(); await pool.end(); }
console.log("DONE");

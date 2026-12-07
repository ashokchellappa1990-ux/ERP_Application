// WhatsApp provider migration: Gupshup -> Meta WhatsApp Cloud API.
// Promotes wabaId/phoneNumberId to real indexed columns on
// whatsapp_configurations (needed for an efficient, unique webhook lookup
// by phone_number_id — Meta's model has no per-tenant URL/secret scheme the
// way Gupshup's did). Adds Meta-specific template fields, and a `provider`
// column on notification_outbox so any historical non-Meta rows (none exist
// today, but the column still defaults future rows correctly) stay
// distinguishable from active Meta sends. Additive + idempotent.
//   node --env-file=.env scripts/mig-whatsapp-meta.mjs
import mariadb from "mariadb";
const pool = mariadb.createPool({ host: process.env.DB_SERVER ?? process.env.DB_HOST ?? "localhost", port: Number(process.env.DB_PORT ?? 3306), database: process.env.DB_NAME ?? "onepos", user: process.env.DB_USER, password: process.env.DB_PASSWORD, allowPublicKeyRetrieval: true, connectionLimit: 3 });
const c = await pool.getConnection();
async function addCol(table, coldef) { try { await c.query(`ALTER TABLE \`${table}\` ADD COLUMN ${coldef}`); } catch (e) { if (e && e.errno === 1060) return; throw e; } }
async function addIndex(sql) { try { await c.query(sql); } catch (e) { if (e && e.errno === 1061) return; throw e; } } // 1061 = duplicate key name
try {
  await addCol("whatsapp_configurations", "wabaId VARCHAR(64) NULL");
  await addCol("whatsapp_configurations", "phoneNumberId VARCHAR(64) NULL");
  await addIndex("CREATE UNIQUE INDEX uq_whatsapp_config_phone_number_id ON whatsapp_configurations (phoneNumberId)");

  await addCol("whatsapp_templates", "metaTemplateName VARCHAR(512) NULL");
  await addCol("whatsapp_templates", "languageCode VARCHAR(10) NOT NULL DEFAULT 'en_US'");

  await addCol("notification_outbox", "provider VARCHAR(20) NOT NULL DEFAULT 'meta'");

  const cfgCols = await c.query("SHOW COLUMNS FROM whatsapp_configurations LIKE 'waba%' ");
  const phoneCols = await c.query("SHOW COLUMNS FROM whatsapp_configurations LIKE 'phoneNumberId'");
  const tmplCols = await c.query("SHOW COLUMNS FROM whatsapp_templates LIKE 'meta%'");
  const outboxCols = await c.query("SHOW COLUMNS FROM notification_outbox LIKE 'provider'");
  console.log("whatsapp_configurations:", [...cfgCols, ...phoneCols].map((r) => r.Field));
  console.log("whatsapp_templates:", tmplCols.map((r) => r.Field));
  console.log("notification_outbox:", outboxCols.map((r) => r.Field));
} finally { c.release(); await pool.end(); }
console.log("DONE");

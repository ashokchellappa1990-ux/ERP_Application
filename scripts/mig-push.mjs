// Web Push subscriptions (PWA Phase 1). Additive, idempotent — new table
// only, no changes to any existing table. See prisma/schema.prisma's
// PushSubscription model doc comment for the full field-by-field rationale.
//   node --env-file=.env scripts/mig-push.mjs
import mariadb from "mariadb";
const pool = mariadb.createPool({ host: process.env.DB_SERVER ?? process.env.DB_HOST ?? "localhost", port: Number(process.env.DB_PORT ?? 3306), database: process.env.DB_NAME ?? "onepos", user: process.env.DB_USER, password: process.env.DB_PASSWORD, allowPublicKeyRetrieval: true, connectionLimit: 3 });
const c = await pool.getConnection();
try {
  await c.query(`CREATE TABLE IF NOT EXISTS push_subscriptions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    tenantId INT NOT NULL,
    userId INT NOT NULL,
    endpoint VARCHAR(500) NOT NULL,
    p256dh VARCHAR(255) NOT NULL,
    authKey VARCHAR(100) NOT NULL,
    userAgent VARCHAR(300) NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    lastUsedAt DATETIME NULL,
    createdAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uq_push_subscription_endpoint (endpoint),
    KEY idx_push_subscription_tenant_user (tenantId, userId)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  const tables = await c.query("SHOW TABLES LIKE 'push_subscriptions'");
  console.log("push_subscriptions:", tables.map((r) => Object.values(r)[0]));
} finally { c.release(); await pool.end(); }
console.log("DONE");

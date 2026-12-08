// Read-only check — how many NotificationOutbox rows are stuck Pending/
// RetryScheduled (never actually sent) because nothing has been calling
// POST /api/notifications/process-outbox.
//   node --env-file=.env scripts/check-outbox-pending.mjs
import mariadb from "mariadb";
const pool = mariadb.createPool({ host: process.env.DB_SERVER ?? process.env.DB_HOST ?? "localhost", port: Number(process.env.DB_PORT ?? 3306), database: process.env.DB_NAME ?? "onepos", user: process.env.DB_USER, password: process.env.DB_PASSWORD, allowPublicKeyRetrieval: true, connectionLimit: 3 });
const c = await pool.getConnection();
try {
  const rows = await c.query("SELECT id, tenantId, channel, event, status, targetUserId, createdAt FROM notification_outbox WHERE status IN ('Pending','RetryScheduled') ORDER BY id DESC LIMIT 20");
  console.log(`Pending/RetryScheduled rows: ${rows.length}`);
  for (const r of rows) console.log(`#${r.id} tenant=${r.tenantId} channel=${r.channel} event=${r.event} status=${r.status} targetUserId=${r.targetUserId} createdAt=${r.createdAt}`);
} finally { c.release(); await pool.end(); }
console.log("DONE");

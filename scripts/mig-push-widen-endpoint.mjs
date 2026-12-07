// Fix: push_subscriptions.endpoint was VARCHAR(500) utf8mb4 — too short for
// some devices/browsers (different push services — FCM, Mozilla, WNS, OEM
// relays — return endpoint URLs of very different lengths; a longer one
// than 500 chars fails the INSERT, which is exactly the generic "Could not
// enable push notifications." error a second phone hit with the same user
// login that otherwise worked fine on a different phone).
//
// Widened to VARCHAR(1024) CHARACTER SET ascii (endpoints are always plain
// ASCII URLs) instead of just bumping the utf8mb4 VARCHAR size, because a
// UNIQUE-indexed column is capped at ~3072 index bytes under InnoDB's
// large_prefix/dynamic row format (confirmed active on both local MariaDB
// and RDS): utf8mb4 is 4 bytes/char, so VARCHAR(1024) utf8mb4 would be 4096
// index bytes and fail to create; ascii is 1 byte/char, so VARCHAR(1024)
// ascii is only 1024 index bytes — comfortably under the limit while giving
// 2x the character headroom of the original column.
//
// Idempotent — safe to re-run.
//   node --env-file=.env scripts/mig-push-widen-endpoint.mjs
import mariadb from "mariadb";
const pool = mariadb.createPool({ host: process.env.DB_SERVER ?? process.env.DB_HOST ?? "localhost", port: Number(process.env.DB_PORT ?? 3306), database: process.env.DB_NAME ?? "onepos", user: process.env.DB_USER, password: process.env.DB_PASSWORD, allowPublicKeyRetrieval: true, connectionLimit: 3 });
const c = await pool.getConnection();
try {
  const cols = await c.query("SHOW FULL COLUMNS FROM push_subscriptions WHERE Field='endpoint'");
  const current = cols[0];
  console.log("before:", current?.Type, current?.Collation);

  if (current && current.Type === "varchar(1024)" && current.Collation?.startsWith("ascii")) {
    console.log("already widened, skipping");
  } else {
    await c.query("ALTER TABLE push_subscriptions MODIFY COLUMN endpoint VARCHAR(1024) CHARACTER SET ascii NOT NULL");
  }

  const after = await c.query("SHOW FULL COLUMNS FROM push_subscriptions WHERE Field='endpoint'");
  console.log("after:", after[0]?.Type, after[0]?.Collation);
} finally { c.release(); await pool.end(); }
console.log("DONE");

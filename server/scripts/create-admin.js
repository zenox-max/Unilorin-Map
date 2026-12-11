"use strict";
/**
 * Provision (or rotate) the UNILORIN Maps administrator account.
 *
 * There is deliberately NO default administrator password and NO public
 * registration path to this role. This CLI is the supported bootstrap:
 *
 *   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='<long passphrase>' \
 *     node server/scripts/create-admin.js
 *
 * - Creates the account as `administrator` when the email is new, or
 *   promotes + resets the password when the email already exists.
 * - Refuses weak passwords (minimum 12 characters; the old dev default
 *   `admin1234` is rejected). The password is never printed.
 * - Writes an `admin-provisioned` row to audit_log.
 * - DATABASE_URL comes from the environment; locally it falls back to the
 *   docker-compose development database on localhost:5433.
 *
 * Equivalent Rust path (once the Rust API is authoritative):
 *   docker compose exec rust-api unilorin-maps-rust create-admin
 * with ADMIN_EMAIL / ADMIN_PASSWORD in its environment.
 */
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");

async function main() {
  const email = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || "");
  const name = String(process.env.ADMIN_NAME || "Project Administrator").trim() || null;

  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    console.error("ADMIN_EMAIL must be a valid email address.");
    process.exit(2);
  }
  if (password.length < 12 || password === "admin1234") {
    console.error("ADMIN_PASSWORD must be at least 12 characters and not a known default. Nothing was changed.");
    process.exit(2);
  }

  const connectionString =
    process.env.DATABASE_URL ||
    (process.env.NODE_ENV === "production"
      ? ""
      : "postgres://unilorin:change-me-db-password@localhost:5433/unilorin_maps");
  if (!connectionString) {
    console.error("DATABASE_URL must be set in production.");
    process.exit(2);
  }

  const pool = new Pool({ connectionString });
  try {
    const hash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (email, name, password_hash, role)
       VALUES ($1, $2, $3, 'administrator')
       ON CONFLICT (email) DO UPDATE
         SET password_hash = EXCLUDED.password_hash,
             role = 'administrator',
             name = COALESCE(EXCLUDED.name, users.name)
       RETURNING id, email, role`,
      [email, name, hash]
    );
    const user = rows[0];
    await pool.query(
      "INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES (NULL, $1, 'admin-provisioned', $2)",
      ["cli:create-admin", `provisioned administrator ${user.email}`]
    );
    console.log(`Administrator ready: ${user.email} (id ${user.id}, role ${user.role}). Password was not printed.`);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error("create-admin failed:", e.message);
  process.exit(1);
});

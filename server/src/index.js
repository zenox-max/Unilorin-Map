"use strict";
/**
 * UNILORIN Maps API
 * -----------------
 * Single authoritative backend for Map Studio:
 *  - Accounts with roles (viewer < editor < reviewer < administrator)
 *  - Studio features (GeoJSON stored as JSONB in Postgres/PostGIS)
 *  - Draft → publish workflow with version snapshots + audit log
 *  - Public published-features feed (the frontend also works offline/local)
 *  - Router rebuild pack: fresh campus OSM extract with published
 *    roads/paths injected as real OSM ways, plus the PowerShell rebuild script
 *
 * Security notes: passwords bcrypt-hashed, JWT bearer auth, role checks on
 * every mutating route, rate-limited auth endpoints. Change JWT_SECRET and
 * the seeded admin password before any real deployment. Put this behind
 * HTTPS in production.
 */
const crypto = require("crypto");
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { Pool } = require("pg");
const { XMLParser, XMLBuilder } = require("fast-xml-parser");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const compression = require("compression");

const PORT = Number(process.env.PORT || 8787);
const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV === "production" ? "" : "dev-only-change-me-secret");
if (process.env.NODE_ENV === "production" && (!JWT_SECRET || JWT_SECRET === "dev-only-change-me-secret")) {
  console.error("FATAL: set a strong JWT_SECRET in production (refusing to start with a default secret).");
  process.exit(1);
}
const { permissionsForRole, experienceForRole, requirePermission } = require("./rbac");
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*";
if (process.env.NODE_ENV === "production" && CORS_ORIGIN === "*") {
  console.warn("WARNING: CORS_ORIGIN is unset in production — all origins are allowed. Set CORS_ORIGIN to your deployed origin(s).");
}
const OSM_BBOX = "4.63,8.45,4.71,8.52";

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  min: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
});
const app = express();
app.use(cors({ origin: CORS_ORIGIN === "*" ? true : CORS_ORIGIN.split(",").map((s) => s.trim()) }));
app.use(express.json({ limit: "20mb" })); // 20mb: building-model records can embed GLB/photo data URLs (editor caps imports at 12MB)
app.use(compression()); // gzip JSON responses (measured ~79% smaller on the public feed)

// ---------- helpers ----------
const ROLES = ["viewer", "editor", "reviewer", "administrator"];
function roleAtLeast(role, min) {
  return ROLES.indexOf(role) >= ROLES.indexOf(min);
}
function haversineM(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
function collectCoords(c, out) {
  if (Array.isArray(c) && c.length >= 2 && typeof c[0] === "number" && typeof c[1] === "number") out.push([c[0], c[1]]);
  else if (Array.isArray(c)) c.forEach((x) => collectCoords(x, out));
  return out;
}
function validateFeature(f) {
  if (!f || typeof f !== "object") return "feature must be an object";
  if (typeof f.id !== "string" || !f.id) return "feature.id (string) is required";
  if (!["place", "building", "road", "path"].includes(f.kind)) return "feature.kind must be place|building|road|path";
  if (!f.geometry || typeof f.geometry.type !== "string" || !Array.isArray(f.geometry.coordinates)) return "feature.geometry with type+coordinates is required";
  if (!["Point", "LineString", "Polygon", "MultiPolygon"].includes(f.geometry.type)) return `unsupported geometry type ${f.geometry.type}`;
  const pts = collectCoords(f.geometry.coordinates, []);
  if (pts.length === 0) return "geometry has no coordinates";
  if (pts.some(([lng, lat]) => lng < -180 || lng > 180 || lat < -90 || lat > 90)) return "coordinate out of range";
  if (f.geometry.type === "Polygon") {
    const ring = f.geometry.coordinates[0] || [];
    if (ring.length < 4) return "polygon needs at least 4 positions (closed ring)";
  }
  if (f.geometry.type === "LineString" && pts.length < 2) return "line needs at least 2 points";
  const props = f.properties || {};
  if ((f.kind === "place" || f.kind === "building") && !(typeof props.name === "string" && props.name.trim())) {
    return "places/buildings require properties.name";
  }
  return null;
}
function clampVerification(role, verification) {
  const allowed = ["provisional", "submitted", "verified", "rejected"];
  let v = allowed.includes(verification) ? verification : "provisional";
  if (v === "verified" && !roleAtLeast(role, "reviewer")) v = "submitted";
  return v;
}
async function audit(actor, action, detail) {
  try {
    await pool.query(
      "INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES ($1,$2,$3,$4)",
      [actor?.id ?? null, actor?.email ?? "system", action, detail ?? ""]
    );
  } catch (e) {
    console.warn("audit failed:", e.message);
  }
}
function publicUser(u) {
  return { id: u.id, email: u.email, name: u.name, role: u.role };
}
function sign(user) {
  return jwt.sign({ sub: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: "7d" });
}
/**
 * Authenticate from the bearer token, then resolve the user's CURRENT role
 * and permissions from the database. The JWT only proves identity; the DB
 * is the source of truth for authorization, so role changes and account
 * revocation take effect immediately instead of at token expiry (7 days).
 */
async function authRequired(req, res, next) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "authentication required" });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "invalid or expired token" });
  }
  try {
    const { rows } = await pool.query("SELECT id, email, name, role FROM users WHERE id = $1", [payload.sub]);
    if (!rows[0]) return res.status(401).json({ error: "user no longer exists" });
    req.user = { id: rows[0].id, email: rows[0].email, role: rows[0].role };
    req.permissions = permissionsForRole(req.user.role);
    next();
  } catch (e) {
    console.error("auth lookup failed:", e.message);
    return res.status(500).json({ error: "authentication failed" });
  }
}
// crude in-memory rate limit for auth endpoints (per IP)
const authWindows = new Map();
function rateLimitAuth(req, res, next) {
  const key = req.ip || "unknown";
  const now = Date.now();
  // Bound the in-memory window map so long-running processes don't grow it
  // without limit (expired entries are pruned opportunistically).
  if (authWindows.size > 10000) {
    for (const [k, v] of authWindows) if (now > v.resetAt) authWindows.delete(k);
  }
  const win = authWindows.get(key) || { count: 0, resetAt: now + 60000 };
  if (now > win.resetAt) { win.count = 0; win.resetAt = now + 60000; }
  win.count += 1;
  authWindows.set(key, win);
  if (win.count > 30) return res.status(429).json({ error: "too many auth attempts — try again in a minute" });
  next();
}

// ---------- schema ----------
async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('viewer','editor','reviewer','administrator')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS features (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('place','building','road','path')),
      geometry JSONB NOT NULL,
      properties JSONB NOT NULL DEFAULT '{}'::jsonb,
      source TEXT,
      osm_way_id BIGINT,
      publish_state TEXT NOT NULL DEFAULT 'draft' CHECK (publish_state IN ('draft','published')),
      author_id INT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS versions (
      id SERIAL PRIMARY KEY,
      label TEXT NOT NULL,
      snapshot JSONB NOT NULL,
      author_id INT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS integration_connections (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      service TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'connected',
      account_email TEXT,
      account_name TEXT,
      avatar_url TEXT,
      scopes JSONB NOT NULL DEFAULT '[]'::jsonb,
      access_token_enc TEXT,
      refresh_token_enc TEXT,
      expires_at TIMESTAMPTZ,
      last_ok_at TIMESTAMPTZ,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (user_id, provider, service)
    );
    CREATE TABLE IF NOT EXISTS oauth_handoffs (
      code_hash TEXT PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      service TEXT NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS integration_syncs (
      id SERIAL PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      service TEXT NOT NULL,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      detail TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS oauth_states (
      state_hash TEXT PRIMARY KEY,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      service TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      nonce TEXT,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id SERIAL PRIMARY KEY,
      actor_id INT REFERENCES users(id) ON DELETE SET NULL,
      actor_email TEXT,
      action TEXT NOT NULL,
      detail TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS building_models (
      feature_id TEXT PRIMARY KEY,
      model JSONB NOT NULL,
      versions JSONB NOT NULL DEFAULT '[]'::jsonb,
      updated_by INT REFERENCES users(id) ON DELETE SET NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  // --- PostGIS geometry column + indexes (migration 0002, additive) ---
  // `geom` is generated from the JSONB payload so spatial predicates can
  // use the GiST index; the JSONB column remains the payload of record.
  await pool.query(`
    ALTER TABLE features
      ADD COLUMN IF NOT EXISTS geom geometry(Geometry, 4326)
      GENERATED ALWAYS AS (ST_SetSRID(ST_GeomFromGeoJSON(geometry::text), 4326)) STORED;
    CREATE INDEX IF NOT EXISTS features_geom_gist ON features USING GiST (geom);
    CREATE INDEX IF NOT EXISTS features_published_kind_idx ON features (publish_state, kind, id);
  `);
  // --- Community places: profiles / media / submissions / ratings / reviews ---
  // Additive migration only: existing users/features/versions rows are untouched.
  // place_profiles is keyed by the stable geographic feature id (static GeoJSON
  // places and Studio features share the same ids), so community data attaches
  // to a place without copying or replacing its geographic record.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS place_profiles (
      feature_id TEXT PRIMARY KEY,
      short_description TEXT,
      full_description TEXT,
      aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
      website TEXT,
      contact TEXT,
      opening_hours TEXT,
      facilities JSONB NOT NULL DEFAULT '[]'::jsonb,
      accessibility TEXT,
      extra_info JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_by INT REFERENCES users(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS place_media (
      id SERIAL PRIMARY KEY,
      feature_id TEXT NOT NULL REFERENCES place_profiles(feature_id) ON DELETE CASCADE,
      uploader_id INT REFERENCES users(id) ON DELETE SET NULL,
      kind TEXT NOT NULL CHECK (kind IN ('image','video')),
      storage_key TEXT NOT NULL UNIQUE,
      thumbnail_storage_key TEXT,
      original_name TEXT,
      mime_type TEXT NOT NULL,
      size_bytes BIGINT NOT NULL,
      width INT,
      height INT,
      duration_sec DOUBLE PRECISION,
      caption TEXT,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','hidden')),
      is_cover BOOLEAN NOT NULL DEFAULT false,
      sort_order INT NOT NULL DEFAULT 0,
      moderated_by INT REFERENCES users(id) ON DELETE SET NULL,
      moderation_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      moderated_at TIMESTAMPTZ
    );
    CREATE INDEX IF NOT EXISTS place_media_feature_idx ON place_media(feature_id, status, created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS place_media_one_cover_idx
      ON place_media(feature_id) WHERE is_cover AND status = 'approved';
    CREATE TABLE IF NOT EXISTS place_submissions (
      id SERIAL PRIMARY KEY,
      feature_id TEXT UNIQUE,
      submitter_id INT REFERENCES users(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft','submitted','under_review','needs_correction','approved','published','rejected','archived')),
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      payload JSONB NOT NULL DEFAULT '{}'::jsonb,
      geometry JSONB,
      moderation_note TEXT,
      reviewed_by INT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS place_ratings (
      id SERIAL PRIMARY KEY,
      feature_id TEXT NOT NULL REFERENCES place_profiles(feature_id) ON DELETE CASCADE,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rating INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (feature_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS place_reviews (
      id SERIAL PRIMARY KEY,
      feature_id TEXT NOT NULL REFERENCES place_profiles(feature_id) ON DELETE CASCADE,
      user_id INT REFERENCES users(id) ON DELETE SET NULL,
      rating INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
      body TEXT NOT NULL CHECK (char_length(body) BETWEEN 3 AND 2000),
      media_id INT REFERENCES place_media(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','published','hidden','removed')),
      moderation_note TEXT,
      moderated_by INT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS place_reviews_feature_idx ON place_reviews(feature_id, status, created_at DESC);
    CREATE TABLE IF NOT EXISTS helpful_votes (
      target_type TEXT NOT NULL CHECK (target_type IN ('review','media')),
      target_id INT NOT NULL,
      user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (target_type, target_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS suggested_edits (
      id SERIAL PRIMARY KEY,
      feature_id TEXT NOT NULL REFERENCES place_profiles(feature_id) ON DELETE CASCADE,
      proposer_id INT REFERENCES users(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      changes JSONB NOT NULL DEFAULT '{}'::jsonb,
      reason TEXT NOT NULL,
      moderation_note TEXT,
      reviewed_by INT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS content_reports (
      id SERIAL PRIMARY KEY,
      reporter_id INT REFERENCES users(id) ON DELETE SET NULL,
      target_type TEXT NOT NULL CHECK (target_type IN ('media','review','place')),
      target_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK (reason IN ('spam','abusive','inappropriate','incorrect_info','other')),
      details TEXT,
      status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','actioned','dismissed')),
      reviewed_by INT REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reviewed_at TIMESTAMPTZ
    );
    CREATE TABLE IF NOT EXISTS moderation_records (
      id SERIAL PRIMARY KEY,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      actor_id INT REFERENCES users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  await pool.query(`ALTER TABLE place_profiles ADD COLUMN IF NOT EXISTS cover_media_id INT REFERENCES place_media(id) ON DELETE SET NULL`);
  // Seed the first administrator ONLY from an explicit environment password.
  // There is deliberately no default/fallback admin password: provision with
  // STUDIO_ADMIN_PASSWORD (>= 12 chars) set in the environment, or use the
  // CLI instead: node server/scripts/create-admin.js (see docs/architecture/RBAC.md).
  const adminEmail = (process.env.STUDIO_ADMIN_EMAIL || "admin@unilorin.local").toLowerCase();
  const existing = await pool.query("SELECT id FROM users WHERE email = $1", [adminEmail]);
  if (existing.rowCount === 0) {
    const pw = process.env.STUDIO_ADMIN_PASSWORD || "";
    if (pw.length < 12 || pw === "admin1234") {
      console.warn("[seed] no administrator exists and STUDIO_ADMIN_PASSWORD is unset/too weak — NOT seeding a default admin. Provision one with server/scripts/create-admin.js.");
    } else {
      const hash = await bcrypt.hash(pw, 10);
      await pool.query(
        "INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,'administrator')",
        [adminEmail, "Studio Administrator", hash]
      );
      console.warn(`[seed] administrator ${adminEmail} created from STUDIO_ADMIN_PASSWORD.`);
    }
  }
}
function featureToStudio(row) {
  return {
    id: row.id,
    kind: row.kind,
    geometry: row.geometry,
    properties: row.properties,
    source: row.source,
    osmWayId: row.osm_way_id ? Number(row.osm_way_id) : undefined,
    publishState: row.publish_state,
    updated_at: row.updated_at,
  };
}
async function upsertFeature(user, f) {
  const err = validateFeature(f);
  if (err) throw Object.assign(new Error(err), { status: 400 });
  const props = { ...(f.properties || {}) };
  props.verification = clampVerification(user.role, props.verification);
  await pool.query(
    `INSERT INTO features (id, kind, geometry, properties, source, osm_way_id, author_id, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7, now())
     ON CONFLICT (id) DO UPDATE SET
       kind = EXCLUDED.kind, geometry = EXCLUDED.geometry, properties = EXCLUDED.properties,
       source = EXCLUDED.source, osm_way_id = EXCLUDED.osm_way_id, author_id = EXCLUDED.author_id, updated_at = now()`,
    [f.id, f.kind, JSON.stringify(f.geometry), JSON.stringify(props), f.source || "studio", f.osmWayId ?? null, user.id]
  );
}

// ---------- routes ----------
app.get("/api/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, db: true, service: "unilorin-maps-api" });
  } catch (e) {
    res.status(503).json({ ok: false, db: false, error: e.message });
  }
});

app.post("/api/auth/register", rateLimitAuth, async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const name = String(req.body?.name || "").trim() || null;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "valid email required" });
    if (password.length < 8) return res.status(400).json({ error: "password must be at least 8 characters" });
    const hash = await bcrypt.hash(password, 10);
    // Public registration ALWAYS creates a normal viewer account. Any
    // client-supplied role is ignored — privileged roles are granted only
    // by an existing administrator (PATCH /api/admin/users/:id/role) or by
    // out-of-band provisioning (server/scripts/create-admin.js).
    const role = "viewer";
    const { rows } = await pool.query(
      "INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING *",
      [email, name, hash, role]
    );
    const user = rows[0];
    await audit(user, "register", email);
    res.status(201).json({ token: sign(user), user: publicUser(user), experience: experienceForRole(user.role), permissions: permissionsForRole(user.role) });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ error: "email already registered" });
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/auth/login", rateLimitAuth, async (req, res) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    const { rows } = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
    const user = rows[0];
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: "invalid email or password" });
    }
    res.json({ token: sign(user), user: publicUser(user), experience: experienceForRole(user.role), permissions: permissionsForRole(user.role) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get("/api/auth/me", authRequired, async (req, res) => {
  // req.user was resolved from the DB by authRequired moments ago, so this
  // response always reflects the current role/permissions — the frontend
  // uses it only to choose what to render, never as authorization proof.
  res.json({
    user: { id: req.user.id, email: req.user.email, role: req.user.role },
    experience: experienceForRole(req.user.role),
    permissions: permissionsForRole(req.user.role),
  });
});

app.patch("/api/admin/users/:id/role", authRequired, requirePermission("users.manage"), async (req, res) => {
  const role = String(req.body?.role || "");
  if (!ROLES.includes(role)) return res.status(400).json({ error: `role must be one of ${ROLES.join(", ")}` });
  if (!/^\d+$/.test(req.params.id)) return res.status(400).json({ error: "user id must be an integer" });
  const { rows } = await pool.query("UPDATE users SET role = $1 WHERE id = $2 RETURNING *", [role, req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "user not found" });
  await audit(req.user, "role-change", `user ${rows[0].email} -> ${role}`);
  res.json({ user: publicUser(rows[0]) });
});

// Admin: list users (users.manage). Powers the administrator Users view.
app.get("/api/admin/users", authRequired, requirePermission("users.manage"), async (_req, res) => {
  try {
    const { rows } = await pool.query("SELECT id, email, name, role, created_at FROM users ORDER BY id");
    res.json({ users: rows });
  } catch (e) {
    console.error("admin users list failed:", e.message);
    res.status(500).json({ error: "failed to load users" });
  }
});

// Admin: real database aggregates for the administrator overview dashboard
// (developer.access). Every number comes from the live tables — no fixtures.
app.get("/api/admin/stats", authRequired, requirePermission("developer.access"), async (_req, res) => {
  try {
    const [usersRes, featuresRes, pendingSubs, pendingReviews, pendingReports, pendingMedia, integrationsRes, auditRes] = await Promise.all([
      pool.query(`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE role = 'administrator')::int AS administrators,
        count(*) FILTER (WHERE role = 'editor')::int AS editors,
        count(*) FILTER (WHERE role = 'reviewer')::int AS reviewers,
        count(*) FILTER (WHERE role = 'viewer')::int AS viewers
        FROM users`),
      pool.query("SELECT kind, publish_state, count(*)::int AS c FROM features GROUP BY kind, publish_state"),
      pool.query("SELECT count(*)::int AS c FROM place_submissions WHERE status IN ('submitted','under_review','needs_correction')"),
      pool.query("SELECT count(*)::int AS c FROM place_reviews WHERE status = 'pending'"),
      pool.query("SELECT count(*)::int AS c FROM content_reports WHERE status = 'open'"),
      pool.query("SELECT count(*)::int AS c FROM place_media WHERE status = 'pending'"),
      pool.query("SELECT count(*)::int AS c FROM integration_connections"),
      pool.query("SELECT actor_email, action, detail, created_at FROM audit_log ORDER BY id DESC LIMIT 8"),
    ]);
    const features = { total: 0, published: 0, drafts: 0, places: 0, buildings: 0, roads: 0, paths: 0 };
    for (const r of featuresRes.rows) {
      features.total += r.c;
      if (r.publish_state === "published") features.published += r.c;
      else features.drafts += r.c;
      const plural = { place: "places", building: "buildings", road: "roads", path: "paths" }[r.kind];
      if (plural) features[plural] += r.c;
    }
    res.json({
      ok: true,
      db: true,
      users: usersRes.rows[0],
      features,
      moderation: {
        pendingSubmissions: pendingSubs.rows[0].c,
        pendingReviews: pendingReviews.rows[0].c,
        pendingReports: pendingReports.rows[0].c,
        pendingMedia: pendingMedia.rows[0].c,
      },
      integrations: { connected: integrationsRes.rows[0].c },
      recentAudit: auditRes.rows,
    });
  } catch (e) {
    console.error("admin stats failed:", e.message);
    res.status(500).json({ error: "failed to load admin stats" });
  }
});

// Published GeoJSON feed (no auth) — mirrors the static places.geojson shape.
// Optional spatial filter: ?bbox=minLng,minLat,maxLng,maxLat uses the GiST
// `geom` index (ST_Intersects with the envelope), smaller campus/viewport
// payloads without changing the default unfiltered response.
app.get("/api/public/features", async (req, res) => {
  const page = Number(req.query.page || 1);
  const perPage = Number(req.query.perPage || 50);
  const bboxRaw = String(req.query.bbox || "").trim();
  const offset = (page - 1) * perPage;
  let rows;
  let countQuery;
  let countParams;
  if (bboxRaw) {
    const parts = bboxRaw.split(",").map(Number);
    const valid = parts.length === 4 && parts.every(Number.isFinite) &&
      parts[0] >= -180 && parts[2] <= 180 && parts[1] >= -90 && parts[3] <= 90 && parts[0] < parts[2] && parts[1] < parts[3];
    if (!valid) return res.status(400).json({ error: "bbox must be minLng,minLat,maxLng,maxLat within valid ranges" });
    countQuery = `SELECT COUNT(*) FROM features WHERE publish_state = 'published' AND ST_Intersects(geom, ST_MakeEnvelope($1, $2, $3, $4, 4326))`;
    countParams = parts;
    ({ rows } = await pool.query(
      `SELECT * FROM features
       WHERE publish_state = 'published'
         AND ST_Intersects(geom, ST_MakeEnvelope($1, $2, $3, $4, 4326))
       ORDER BY kind, id
       LIMIT $5 OFFSET $6`,
      [...parts, perPage, offset]
    ));
  } else {
    countQuery = `SELECT COUNT(*) FROM features WHERE publish_state = 'published'`;
    countParams = [];
    ({ rows } = await pool.query(
      `SELECT * FROM features WHERE publish_state = 'published' ORDER BY kind, id LIMIT $1 OFFSET $2`,
      [perPage, offset]
    ));
  }
  // Get total count for pagination
  const { rows: [{ count }] } = await pool.query(countQuery, countParams);
  res.json({
    type: "FeatureCollection",
    bbox: bboxRaw ? bboxRaw.split(",").map(Number) : undefined,
    features: rows.map((r) => ({ type: "Feature", id: r.id, properties: { ...r.properties, kind: r.kind, source: r.source }, geometry: r.geometry })),
    pagination: { page, perPage, total: Number(count) },
  });
});

// Studio: read all features (draft + published) with pagination
app.get("/api/studio/features", authRequired, requirePermission("mapstudio.access"), async (req, res) => {
  const page = Number(req.query.page || 1);
  const perPage = Number(req.query.perPage || 50);
  const offset = (page - 1) * perPage;
  const { rows } = await pool.query("SELECT * FROM features ORDER BY kind, id LIMIT $1 OFFSET $2", [perPage, offset]);
  const { rows: [{ count }] } = await pool.query("SELECT COUNT(*) FROM features");
  res.json({ features: rows.map(featureToStudio), pagination: { page, perPage, total: Number(count) } });
});

// Studio: upsert one / many (editor+)
async function bulkUpsert(req, res) {
  const list = Array.isArray(req.body?.features) ? req.body.features : req.body?.id ? [req.body] : null;
  if (!list) return res.status(400).json({ error: "expected { features: [...] } or a single feature" });
  let saved = 0;
  for (const f of list) {
    try {
      await upsertFeature(req.user, f);
      saved++;
    } catch (e) {
      return res.status(e.status || 400).json({ error: e.message, featureId: f?.id });
    }
  }
  await audit(req.user, "upsert", `${saved} feature(s)`);
  res.json({ saved });
}
app.post("/api/studio/features", authRequired, requirePermission("mapstudio.access"), bulkUpsert);
app.post("/api/studio/features/bulk", authRequired, requirePermission("mapstudio.access"), bulkUpsert);

app.delete("/api/studio/features/:id", authRequired, requirePermission("mapstudio.access"), async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM features WHERE id = $1", [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: "feature not found" });
  await audit(req.user, "delete", req.params.id);
  res.json({ deleted: req.params.id });
});

// Publish: mark given ids (or all drafts) published + snapshot a version
app.post("/api/studio/publish", authRequired, requirePermission("studio.publish"), async (req, res) => {
  const label = String(req.body?.label || "Published").slice(0, 120);
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : null;
  let result;
  if (ids && ids.length > 0) {
    result = await pool.query("UPDATE features SET publish_state = 'published', updated_at = now() WHERE id = ANY($1::text[])", [ids]);
  } else {
    result = await pool.query("UPDATE features SET publish_state = 'published', updated_at = now() WHERE publish_state = 'draft'");
  }
  const { rows } = await pool.query("SELECT * FROM features ORDER BY kind, id");
  const snapshot = rows.map(featureToStudio);
  await pool.query("INSERT INTO versions (label, snapshot, author_id) VALUES ($1,$2,$3)", [label, JSON.stringify(snapshot), req.user.id]);
  await audit(req.user, "publish", `${label}: ${result.rowCount} feature(s)`);
  res.json({ published: result.rowCount, total: snapshot.length });
});

app.get("/api/studio/versions", authRequired, async (_req, res) => {
  const { rows } = await pool.query("SELECT id, label, author_id, created_at, jsonb_array_length(snapshot) AS size FROM versions ORDER BY id DESC LIMIT 20");
  res.json({ versions: rows });
});

// --- Building appearance models (authoritative; local storage is a cache) ---
app.get("/api/studio/building-models", authRequired, requirePermission("mapstudio.access"), async (_req, res) => {
  const { rows } = await pool.query("SELECT feature_id, model, versions, updated_at FROM building_models ORDER BY feature_id");
  res.json({ models: rows.map((r) => ({ featureId: r.feature_id, model: r.model, versions: r.versions, updatedAt: r.updated_at })) });
});

app.put("/api/studio/building-models/:id", authRequired, requirePermission("buildings.manage"), async (req, res) => {
  const model = req.body?.model;
  if (!model || typeof model !== "object" || model.featureId !== req.params.id) return res.status(400).json({ error: "body.model with matching featureId required" });
  if (!Number.isFinite(model.heightM) || model.heightM <= 0) return res.status(400).json({ error: "model.heightM must be positive" });
  const versions = Array.isArray(req.body?.versions) ? req.body.versions : [];
  await pool.query(
    `INSERT INTO building_models (feature_id, model, versions, updated_by, updated_at)
     VALUES ($1,$2,$3,$4, now())
     ON CONFLICT (feature_id) DO UPDATE SET model = EXCLUDED.model, versions = EXCLUDED.versions, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [req.params.id, JSON.stringify(model), JSON.stringify(versions), req.user.id]
  );
  await audit(req.user, "building-model-save", `${req.params.id} v${model.version ?? "?"}`);
  res.json({ saved: req.params.id });
});

app.delete("/api/studio/building-models/:id", authRequired, requirePermission("buildings.manage"), async (req, res) => {
  await pool.query("DELETE FROM building_models WHERE feature_id = $1", [req.params.id]);
  await audit(req.user, "building-model-delete", req.params.id);
  res.json({ deleted: req.params.id });
});

app.post("/api/studio/rollback", authRequired, requirePermission("studio.rollback"), async (req, res) => {
  const versionId = Number(req.body?.versionId);
  if (!Number.isInteger(versionId)) return res.status(400).json({ error: "versionId (number) required" });
  const { rows } = await pool.query("SELECT * FROM versions WHERE id = $1", [versionId]);
  const version = rows[0];
  if (!version) return res.status(404).json({ error: "version not found" });
  const snapshot = Array.isArray(version.snapshot) ? version.snapshot : [];
  // Rollback restores the exact snapshot state (draft + published flags preserved).
  await pool.query("DELETE FROM features");
  for (const f of snapshot) {
    const err = validateFeature(f);
    if (err) continue;
    const state = f.publishState === "published" ? "published" : "draft";
    await pool.query(
      `INSERT INTO features (id, kind, geometry, properties, source, osm_way_id, publish_state, author_id, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now())
       ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, geometry = EXCLUDED.geometry, properties = EXCLUDED.properties,
         source = EXCLUDED.source, osm_way_id = EXCLUDED.osm_way_id, publish_state = EXCLUDED.publish_state, updated_at = now()`,
      [f.id, f.kind, JSON.stringify(f.geometry), JSON.stringify(f.properties || {}), f.source || "studio", f.osmWayId ?? null, state, req.user.id]
    );
  }
  await audit(req.user, "rollback", `version ${versionId} (${version.label})`);
  res.json({ restored: snapshot.length });
});

app.get("/api/audit", authRequired, requirePermission("audit.view"), async (_req, res) => {
  const { rows } = await pool.query("SELECT * FROM audit_log ORDER BY id DESC LIMIT 100");
  res.json({ audit: rows });
});

// ---------- Router rebuild pack ----------
const REBUILD_SCRIPT = [
  "# UNILORIN Maps — rebuild local OSRM routers from ilorin-studio.osm",
  "# Place this script and ilorin-studio.osm in the same folder, then run it in PowerShell.",
  "$ErrorActionPreference = 'Stop'",
  "$src = Join-Path $PSScriptRoot 'ilorin-studio.osm'",
  "$data = Join-Path $env:USERPROFILE 'osrm-data'",
  "Copy-Item -Force $src (Join-Path $data 'foot\\ilorin.osm')",
  "Copy-Item -Force $src (Join-Path $data 'car\\ilorin.osm')",
  "docker rm -f osrm-foot osrm-car 2>$null | Out-Null",
  "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-extract -p /opt/foot.lua /data/ilorin.osm",
  "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-partition /data/ilorin.osrm",
  "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-customize /data/ilorin.osrm",
  "docker run -d --restart unless-stopped --name osrm-foot -p 5001:5000 -v \"${data}/foot:/data\" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm",
  "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-extract -p /opt/car.lua /data/ilorin.osm",
  "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-partition /data/ilorin.osrm",
  "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-customize /data/ilorin.osrm",
  "docker run -d --restart unless-stopped --name osrm-car -p 5000:5000 -v \"${data}/car:/data\" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm",
  "Write-Host 'Routers rebuilt. Test: curl.exe \"http://localhost:5001/route/v1/foot/4.6718,8.4799;4.672456,8.483268?overview=false\"'",
  "",
].join("\n");

app.get("/api/router/rebuild-script", authRequired, requirePermission("mapstudio.access"), (_req, res) => {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="rebuild-router.ps1"');
  res.send(REBUILD_SCRIPT);
});

app.get("/api/router/extract", authRequired, requirePermission("mapstudio.access"), async (req, res) => {
  try {
    const upstream = await fetch(`https://api.openstreetmap.org/api/0.6/map?bbox=${OSM_BBOX}`);
    if (!upstream.ok) return res.status(502).json({ error: `OSM API: HTTP ${upstream.status}` });
    const xmlText = await upstream.text();
    const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", parseTagValue: false, parseAttributeValue: false });
    const doc = parser.parse(xmlText);
    const root = doc.osm;
    if (!root) return res.status(502).json({ error: "OSM returned no data" });
    const nodes = Array.isArray(root.node) ? root.node : root.node ? [root.node] : [];
    const ways = Array.isArray(root.way) ? root.way : root.way ? [root.way] : [];
    const asArray = (v) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
    let nextId = -100001;
    const nodeIdFor = (pt) => {
      let best = null;
      let bestD = 15;
      for (const n of nodes) {
        const cand = [Number(n["@_lon"]), Number(n["@_lat"])];
        if (!Number.isFinite(cand[0]) || !Number.isFinite(cand[1])) continue;
        const d = haversineM(pt, cand);
        if (d < bestD) { bestD = d; best = n; }
      }
      if (best) return String(best["@_id"]);
      const id = String(nextId--);
      const el = { "@_id": id, "@_lat": pt[1].toFixed(7), "@_lon": pt[0].toFixed(7) };
      nodes.push(el);
      return id;
    };
    const { rows } = await pool.query("SELECT * FROM features WHERE kind IN ('road','path') AND publish_state = 'published' ORDER BY id");
    const removeWayIds = new Set(rows.filter((r) => r.osm_way_id).map((r) => String(r.osm_way_id)));
    const keptWays = ways.filter((w) => !removeWayIds.has(String(w["@_id"])));
    for (const r of rows) {
      const coords = collectCoords((JSON.parse(JSON.stringify(r.geometry))).coordinates, []);
      if (coords.length < 2) continue;
      const p = r.properties || {};
      const highway = r.kind === "path"
        ? (["footway", "path", "pedestrian", "steps", "corridor", "crossing"].includes(p.road_type) ? p.road_type : "footway")
        : (p.road_type || "residential");
      const tags = [];
      const tag = (k, v) => { if (v) tags.push({ "@_k": k, "@_v": String(v) }); };
      tag("name", p.name || undefined);
      tag("highway", highway);
      tag("surface", p.surface);
      tag("oneway", p.oneway);
      tag("foot", p.pedestrian ?? (r.kind === "path" ? "yes" : undefined));
      tag("motor_vehicle", p.vehicle ?? (r.kind === "road" ? "yes" : "no"));
      keptWays.push({
        "@_id": String(nextId--),
        nd: coords.map((pt) => ({ "@_ref": nodeIdFor(pt) })),
        tag: tags,
      });
    }
    root.node = nodes;
    root.way = keptWays;
    const builder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: "@_", format: false });
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="ilorin-studio.osm"');
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n${builder.build(doc)}`);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- External app integrations (generic OAuth2/OIDC engine) ----------
// Provider logic lives here, never in the Settings UI. Tokens are encrypted
// at rest (AES-256-GCM, INTEGRATION_ENC_KEY = 64 hex chars) and never leave
// the server. When provider credentials are absent the API reports them as
// unconfigured — the UI must not (and does not) fabricate connected states.
const PUBLIC_API_URL = (process.env.PUBLIC_API_URL || "http://localhost:8787").replace(/\/$/, "");
const FRONTEND_URL = process.env.FRONTEND_URL || "http://127.0.0.1:5173/";
function integrationKey() {
  const hex = process.env.INTEGRATION_ENC_KEY || "";
  if (/^[0-9a-fA-F]{64}$/.test(hex)) return Buffer.from(hex, "hex");
  if (!integrationKey._warned) {
    integrationKey._warned = true;
    console.warn("[integrations] INTEGRATION_ENC_KEY missing/invalid (need 64 hex chars) — using an ephemeral dev key; connections will not survive a restart.");
  }
  if (!integrationKey._ephemeral) integrationKey._ephemeral = crypto.randomBytes(32);
  return integrationKey._ephemeral;
}
function encryptSecret(plain) {
  if (!plain) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", integrationKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${enc.toString("hex")}`;
}
function decryptSecret(stored) {
  if (!stored) return null;
  try {
    const [ivHex, tagHex, dataHex] = String(stored).split(":");
    const decipher = crypto.createDecipheriv("aes-256-gcm", integrationKey(), Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]).toString("utf8");
  } catch { return null; }
}
const OAUTH_PROVIDERS = {
  google: {
    clientId: process.env.GOOGLE_CLIENT_ID || "",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || "",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    userinfoUrl: "https://openidconnect.googleapis.com/v1/userinfo",
    revokeUrl: "https://oauth2.googleapis.com/revoke",
    extraAuthParams: { access_type: "offline", prompt: "consent" },
    services: {
      identity: ["openid", "email", "profile"],
      drive: ["https://www.googleapis.com/auth/drive.file"],
      calendar: ["https://www.googleapis.com/auth/calendar.events.readonly"],
      photos: ["https://www.googleapis.com/auth/photoslibrary.readonly"],
    },
  },
  discord: {
    clientId: process.env.DISCORD_CLIENT_ID || "",
    clientSecret: process.env.DISCORD_CLIENT_SECRET || "",
    authUrl: "https://discord.com/oauth2/authorize",
    tokenUrl: "https://discord.com/api/oauth2/token",
    userinfoUrl: "https://discord.com/api/users/@me",
    revokeUrl: null,
    extraAuthParams: {},
    services: { identity: ["identify"] },
  },
  microsoft: {
    clientId: process.env.MICROSOFT_CLIENT_ID || "",
    clientSecret: process.env.MICROSOFT_CLIENT_SECRET || "",
    authUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    userinfoUrl: "https://graph.microsoft.com/v1.0/me",
    revokeUrl: null,
    extraAuthParams: {},
    services: { onedrive: ["Files.Read", "User.Read", "openid", "offline_access"] },
  },
};
function providerConfigured(p) {
  const cfg = OAUTH_PROVIDERS[p];
  return Boolean(cfg && cfg.clientId && cfg.clientSecret);
}
function sha256Hex(s) {
  return crypto.createHash("sha256").update(s).digest("hex");
}
function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}
function redirectUriFor(provider) {
  return `${PUBLIC_API_URL}/api/integrations/callback/${provider}`;
}
function frontendReturn(params) {
  const url = new URL(FRONTEND_URL);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return url.toString();
}
async function exchangeCode(provider, code, verifier) {
  const cfg = OAUTH_PROVIDERS[provider];
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUriFor(provider),
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code_verifier: verifier,
  });
  const res = await fetch(cfg.tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(data.error_description || data.error || `token exchange HTTP ${res.status}`);
  return data;
}
async function refreshAccessToken(provider, refreshToken) {
  const cfg = OAUTH_PROVIDERS[provider];
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  });
  const res = await fetch(cfg.tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(data.error_description || data.error || `refresh HTTP ${res.status}`);
  return data;
}
async function fetchUserInfo(provider, accessToken) {
  const cfg = OAUTH_PROVIDERS[provider];
  const res = await fetch(cfg.userinfoUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`userinfo HTTP ${res.status}`);
  if (provider === "google") return { email: data.email || null, name: data.name || null, avatarUrl: data.picture || null };
  if (provider === "discord") {
    const avatar = data.avatar ? `https://cdn.discordapp.com/avatars/${data.id}/${data.avatar}.png?size=128` : null;
    return { email: null, name: data.global_name || data.username || null, avatarUrl: avatar };
  }
  return { email: data.mail || data.userPrincipalName || null, name: data.displayName || null, avatarUrl: null };
}
function connectionView(row) {
  return {
    provider: row.provider,
    service: row.service,
    status: row.status,
    email: row.account_email,
    name: row.account_name,
    avatarUrl: row.avatar_url,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    lastOkAt: row.last_ok_at,
    lastError: row.last_error,
  };
}
app.get("/api/integrations/catalog", authRequired, (_req, res) => {
  const configured = {};
  const services = {};
  for (const [id, cfg] of Object.entries(OAUTH_PROVIDERS)) {
    configured[id] = providerConfigured(id);
    services[id] = cfg.services;
  }
  configured.esri = true;
  configured.openstreetmap = true;
  const missingEnv = {
    google: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"].filter((k) => !process.env[k]),
    discord: ["DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET"].filter((k) => !process.env[k]),
    microsoft: ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET"].filter((k) => !process.env[k]),
  };
  res.json({ configured, services, missingEnv });
});
app.get("/api/integrations", authRequired, async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM integration_connections WHERE user_id = $1 ORDER BY provider, service", [req.user.id]);
  res.json({ connections: rows.map(connectionView) });
});
// Browser top-level navigation cannot send Bearer headers, so the frontend
// first mints a one-time handoff code (authenticated), then navigates with
// ?handoff=<code>. The code is stored hashed, single-use, 5-minute expiry.
async function connectAuth(req, res, next) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ")) {
    try {
      const payload = jwt.verify(header.slice(7), JWT_SECRET);
      req.user = { id: payload.sub, email: payload.email, role: payload.role };
      return next();
    } catch { /* fall through to handoff */ }
  }
  const handoff = String(req.query.handoff || "");
  if (handoff) {
    const hash = sha256Hex(handoff);
    const { rows } = await pool.query("SELECT * FROM oauth_handoffs WHERE code_hash = $1", [hash]);
    const row = rows[0];
    if (row) {
      await pool.query("DELETE FROM oauth_handoffs WHERE code_hash = $1", [hash]);
      if (new Date(row.expires_at).getTime() >= Date.now() && row.provider === req.params.provider && row.service === req.params.service) {
        const { rows: users } = await pool.query("SELECT * FROM users WHERE id = $1", [row.user_id]);
        if (users[0]) {
          req.user = publicUser(users[0]);
          return next();
        }
      }
    }
  }
  // Browser navigations (Accept: text/html) get a friendly return to the app
  // instead of a raw JSON error page (expired/replayed handoff codes).
  const accept = String(req.headers.accept || "");
  if (accept.includes("text/html")) {
    return res.redirect(frontendReturn({ integration: "error", provider: String(req.params.provider || "provider"), message: "connect session expired — open Settings > App Integrations and click Connect again" }));
  }
  return res.status(401).json({ error: "authentication required" });
}
app.post("/api/integrations/:provider/:service/handoff", authRequired, async (req, res) => {
  const { provider, service } = req.params;
  const cfg = OAUTH_PROVIDERS[provider];
  if (!cfg || !cfg.services[service]) return res.status(404).json({ error: "unknown provider/service" });
  const code = crypto.randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO oauth_handoffs (code_hash, user_id, provider, service, expires_at) VALUES ($1,$2,$3,$4, now() + interval '15 minutes')",
    [sha256Hex(code), req.user.id, provider, service]
  );
  res.json({ url: `${PUBLIC_API_URL}/api/integrations/${provider}/${service}/connect?handoff=${code}` });
  void 0;
});
app.get("/api/integrations/:provider/:service/connect", connectAuth, async (req, res) => {
  const { provider, service } = req.params;
  const cfg = OAUTH_PROVIDERS[provider];
  if (!cfg || !cfg.services[service]) return res.status(404).json({ error: "unknown provider/service" });
  if (!providerConfigured(provider)) {
    return res.status(503).json({ error: `provider not configured on server (missing client credentials for ${provider})` });
  }
  const state = crypto.randomBytes(32).toString("hex");
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const scopes = cfg.services[service];
  const nonce = scopes.includes("openid") ? crypto.randomBytes(16).toString("hex") : null;
  await pool.query(
    "INSERT INTO oauth_states (state_hash, user_id, provider, service, code_verifier, nonce, expires_at) VALUES ($1,$2,$3,$4,$5,$6, now() + interval '10 minutes')",
    [sha256Hex(state), req.user.id, provider, service, verifier, nonce]
  );
  const url = new URL(cfg.authUrl);
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", redirectUriFor(provider));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (nonce) url.searchParams.set("nonce", nonce);
  for (const [k, v] of Object.entries(cfg.extraAuthParams || {})) url.searchParams.set(k, v);
  res.redirect(url.toString());
});
app.get("/api/integrations/callback/:provider", async (req, res) => {
  const { provider } = req.params;
  const fail = (msg) => res.redirect(frontendReturn({ integration: "error", provider, message: msg }));
  try {
    const cfg = OAUTH_PROVIDERS[provider];
    if (!cfg) return fail("unknown provider");
    if (req.query.error) return fail(`provider returned ${String(req.query.error)}`);
    const code = String(req.query.code || "");
    const state = String(req.query.state || "");
    if (!code || !state) return fail("missing code/state");
    const { rows } = await pool.query("SELECT * FROM oauth_states WHERE state_hash = $1", [sha256Hex(state)]);
    const row = rows[0];
    if (row) await pool.query("DELETE FROM oauth_states WHERE state_hash = $1", [sha256Hex(state)]);
    if (!row) return fail("invalid state");
    if (new Date(row.expires_at).getTime() < Date.now()) return fail("state expired");
    if (row.provider !== provider) return fail("state provider mismatch");
    if (!providerConfigured(provider)) return fail("provider not configured on server");
    const tokens = await exchangeCode(provider, code, row.code_verifier);
    const info = await fetchUserInfo(provider, tokens.access_token).catch(() => ({ email: null, name: null, avatarUrl: null }));
    const grantedScopes = typeof tokens.scope === "string" && tokens.scope.trim() ? tokens.scope.split(/\s+/) : cfg.services[row.service];
    const expiresAt = tokens.expires_in ? new Date(Date.now() + Number(tokens.expires_in) * 1000) : null;
    await pool.query(
      `INSERT INTO integration_connections (user_id, provider, service, status, account_email, account_name, avatar_url, scopes, access_token_enc, refresh_token_enc, expires_at, last_ok_at, last_error, updated_at)
       VALUES ($1,$2,$3,'connected',$4,$5,$6,$7,$8,$9,$10, now(), NULL, now())
       ON CONFLICT (user_id, provider, service) DO UPDATE SET
         status = 'connected', account_email = EXCLUDED.account_email, account_name = EXCLUDED.account_name,
         avatar_url = EXCLUDED.avatar_url, scopes = EXCLUDED.scopes, access_token_enc = EXCLUDED.access_token_enc,
         refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, integration_connections.refresh_token_enc),
         expires_at = EXCLUDED.expires_at, last_ok_at = now(), last_error = NULL, updated_at = now()`,
      [row.user_id, provider, row.service, info.email, info.name, info.avatarUrl, JSON.stringify(grantedScopes), encryptSecret(tokens.access_token), encryptSecret(tokens.refresh_token || null), expiresAt]
    );
    await audit({ id: row.user_id }, "integration-connect", `${provider}/${row.service} ${info.email || ""}`);
    res.redirect(frontendReturn({ integration: "connected", provider, service: row.service }));
  } catch (e) {
    console.error("integration callback failed:", e.message);
    fail("authorization failed on server");
  }
});
async function getValidAccessToken(conn) {
  const cfg = OAUTH_PROVIDERS[conn.provider];
  let access = decryptSecret(conn.access_token_enc);
  const expired = conn.expires_at && new Date(conn.expires_at).getTime() < Date.now() + 60000;
  if ((!access || expired) && conn.refresh_token_enc) {
    const refresh = decryptSecret(conn.refresh_token_enc);
    if (!refresh) throw new Error("stored refresh token unreadable");
    const tokens = await refreshAccessToken(conn.provider, refresh);
    access = tokens.access_token;
    const newRefresh = tokens.refresh_token || refresh;
    const expiresAt = tokens.expires_in ? new Date(Date.now() + Number(tokens.expires_in) * 1000) : null;
    await pool.query(
      "UPDATE integration_connections SET access_token_enc = $1, refresh_token_enc = $2, expires_at = $3, updated_at = now() WHERE id = $4",
      [encryptSecret(access), encryptSecret(newRefresh), expiresAt, conn.id]
    );
    conn.expires_at = expiresAt;
    void cfg;
  }
  if (!access) throw new Error("no usable access token");
  return access;
}
app.post("/api/integrations/:provider/:service/test", authRequired, async (req, res) => {
  const { provider, service } = req.params;
  const { rows } = await pool.query("SELECT * FROM integration_connections WHERE user_id = $1 AND provider = $2 AND service = $3", [req.user.id, provider, service]);
  const conn = rows[0];
  if (!conn) return res.status(404).json({ error: "not connected" });
  try {
    const access = await getValidAccessToken(conn);
    const info = await fetchUserInfo(provider, access);
    await pool.query("UPDATE integration_connections SET status = 'connected', last_ok_at = now(), last_error = NULL, account_email = COALESCE($1, account_email), account_name = COALESCE($2, account_name), avatar_url = COALESCE($3, avatar_url), updated_at = now() WHERE id = $4", [info.email, info.name, info.avatarUrl, conn.id]);
    res.json({ ok: true, email: info.email, name: info.name });
  } catch (e) {
    const expired = /401|invalid_grant|expired/i.test(e.message);
    await pool.query("UPDATE integration_connections SET status = $1, last_error = $2, updated_at = now() WHERE id = $3", [expired ? "expired" : "error", String(e.message).slice(0, 200), conn.id]);
    res.status(expired ? 401 : 502).json({ ok: false, error: expired ? "token expired or revoked — reconnect required" : "connection test failed" });
  }
});
app.delete("/api/integrations/:provider/:service", authRequired, async (req, res) => {
  const { provider, service } = req.params;
  const wantsRevoke = String(req.query.revoke || "") === "1";
  const { rows } = await pool.query("SELECT * FROM integration_connections WHERE user_id = $1 AND provider = $2 AND service = $3", [req.user.id, provider, service]);
  const conn = rows[0];
  if (!conn) return res.status(404).json({ error: "not connected" });
  let revoked = false;
  const cfg = OAUTH_PROVIDERS[provider];
  if (wantsRevoke && cfg?.revokeUrl) {
    try {
      const token = decryptSecret(conn.refresh_token_enc) || decryptSecret(conn.access_token_enc);
      if (token) {
        const r = await fetch(cfg.revokeUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }) });
        revoked = r.ok;
      }
    } catch { revoked = false; }
  }
  await pool.query("DELETE FROM integration_connections WHERE id = $1", [conn.id]);
  await audit(req.user, wantsRevoke ? "integration-revoke" : "integration-disconnect", `${provider}/${service}${wantsRevoke ? ` (provider revoke ${revoked ? "succeeded" : "unsupported/failed"})` : ""}`);
  res.json({ disconnected: true, revoked, note: wantsRevoke && !cfg?.revokeUrl ? "provider has no revocation endpoint; removed locally — revoke in the provider's account settings too" : undefined });
});
async function listProviderItems(provider, service, accessToken) {
  if (provider === "google" && service === "drive") {
    const r = await fetch("https://www.googleapis.com/drive/v3/files?pageSize=10&fields=files(id,name,mimeType,size,modifiedTime)", { headers: { Authorization: `Bearer ${accessToken}` } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Drive list HTTP ${r.status}: ${String(data.error?.message || data.error?.status || "").slice(0, 140)}`);
    return (data.files || []).map((f) => ({ name: f.name, detail: f.mimeType ? f.mimeType.replace("application/vnd.google-apps.", "Google ") + (f.size ? ` · ${f.size} B` : "") : "" }));
  }
  if (provider === "google" && service === "calendar") {
    const timeMin = encodeURIComponent(new Date().toISOString());
    const r = await fetch(`https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=5&singleEvents=true&orderBy=startTime&timeMin=${timeMin}`, { headers: { Authorization: `Bearer ${accessToken}` } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Calendar list HTTP ${r.status}: ${String(data.error?.message || data.error?.status || "").slice(0, 140)}`);
    return (data.items || []).map((e) => ({ name: e.summary || "(untitled event)", detail: e.start?.dateTime || e.start?.date || "" }));
  }
  if (provider === "microsoft" && service === "onedrive") {
    const r = await fetch("https://graph.microsoft.com/v1.0/me/drive/root/children?$top=20&$select=name,size,lastModifiedDateTime,folder,file", { headers: { Authorization: `Bearer ${accessToken}` } });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Graph list HTTP ${r.status}: ${String(data.error?.message || data.error?.code || "").slice(0, 140)}`);
    return (data.value || []).map((f) => ({ name: f.name, detail: f.folder ? "Folder" : f.size ? `${f.size} B` : "" }));
  }
  throw new Error("sync not supported for this service");
}
app.post("/api/integrations/:provider/:service/sync", authRequired, async (req, res) => {
  const { provider, service } = req.params;
  const { rows } = await pool.query("SELECT * FROM integration_connections WHERE user_id = $1 AND provider = $2 AND service = $3", [req.user.id, provider, service]);
  const conn = rows[0];
  if (!conn) return res.status(404).json({ error: "not connected" });
  try {
    const access = await getValidAccessToken(conn);
    const items = await listProviderItems(provider, service, access);
    await pool.query("INSERT INTO integration_syncs (user_id, provider, service, action, status, detail) VALUES ($1,$2,$3,'list','ok',$4)", [req.user.id, provider, service, `${items.length} item(s)`]);
    await pool.query("UPDATE integration_connections SET last_ok_at = now(), status = 'connected', updated_at = now() WHERE id = $1", [conn.id]);
    await audit(req.user, "integration-sync", `${provider}/${service}: ${items.length} item(s)`);
    res.json({ ok: true, count: items.length, items });
  } catch (e) {
    const expired = /401|invalid_grant|expired/i.test(e.message);
    await pool.query("INSERT INTO integration_syncs (user_id, provider, service, action, status, detail) VALUES ($1,$2,$3,'list','failed',$4)", [req.user.id, provider, service, String(e.message).slice(0, 160)]);
    if (expired) await pool.query("UPDATE integration_connections SET status = 'expired', last_error = $1, updated_at = now() WHERE id = $2", [String(e.message).slice(0, 200), conn.id]);
    res.status(expired ? 401 : 502).json({ ok: false, error: expired ? "token expired or revoked — reconnect required" : "sync failed" });
  }
});
app.get("/api/integrations/sync-history", authRequired, async (req, res) => {
  const { rows } = await pool.query("SELECT provider, service, action, status, detail, created_at FROM integration_syncs WHERE user_id = $1 ORDER BY id DESC LIMIT 20", [req.user.id]);
  res.json({ syncs: rows });
});
// (Google Maps Platform removed: geocoding/routing/elevation are open
// services configured in the frontend — Photon, OSRM/Valhalla, OpenTopoData.
// Google *Account* OAuth above is unrelated and preserved.)

// ---------- Community places: profiles, media, ratings, reviews, moderation ----------
// Authenticated contributions (any role) → pending moderation → published.
// Reviewers moderate; administrators publish approved place submissions.
// Media files live on a storage volume (MEDIA_DIR), never inside GeoJSON
// feature records; only the resulting content URL is ever referenced.
const MEDIA_DIR = process.env.MEDIA_DIR || path.join(__dirname, "..", "media");
fs.mkdirSync(MEDIA_DIR, { recursive: true });
const MEDIA_MAX_IMAGE_BYTES = Math.max(1, Number(process.env.MEDIA_MAX_IMAGE_MB || 15)) * 1024 * 1024;
const MEDIA_MAX_VIDEO_BYTES = Math.max(1, Number(process.env.MEDIA_MAX_VIDEO_MB || 100)) * 1024 * 1024;
const mediaUpload = multer({
  storage: multer.diskStorage({
    destination: MEDIA_DIR,
    filename: (_req, _file, cb) => cb(null, `${crypto.randomUUID()}.upload`),
  }),
  limits: { fileSize: MEDIA_MAX_VIDEO_BYTES, files: 2 },
  fileFilter: (_req, file, cb) => {
    if (/^(image|video)\//.test(file.mimetype) || file.mimetype === "application/octet-stream") cb(null, true);
    else cb(Object.assign(new Error("only image or video uploads are accepted"), { status: 400 }));
  },
});
function httpError(status, message) { return Object.assign(new Error(message), { status }); }
function asyncRoute(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}
async function optionalAuth(req, _res, next) {
  const header = req.headers.authorization || "";
  if (header.startsWith("Bearer ")) {
    try {
      const p = jwt.verify(header.slice(7), JWT_SECRET);
      const { rows } = await pool.query("SELECT id, email, name, role FROM users WHERE id = $1", [p.sub]);
      if (rows[0]) {
        req.user = { id: rows[0].id, email: rows[0].email, role: rows[0].role };
        req.permissions = permissionsForRole(req.user.role);
      }
    } catch { /* anonymous read */ }
  }
  next();
}
const rateWindows = new Map();
function rateHit(bucket, key, max, windowMs) {
  const now = Date.now();
  if (rateWindows.size > 10000) {
    for (const [rk, rv] of rateWindows) if (now > rv.resetAt) rateWindows.delete(rk);
  }
  const k = `${bucket}:${key}`;
  let w = rateWindows.get(k);
  if (!w || now > w.resetAt) { w = { count: 0, resetAt: now + windowMs }; rateWindows.set(k, w); }
  w.count += 1;
  return w.count <= max;
}
async function nextErrorHandler(err, _req, res, _next) {
  if (err && err.code === "LIMIT_FILE_SIZE") return res.status(413).json({ error: "file too large" });
  const status = err?.status || 500;
  if (status >= 500) console.error("community route error:", err?.message || err);
  res.status(status).json({ error: status >= 500 ? "server error" : err.message });
}
function cleanText(v, max) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().slice(0, max);
  return s ? s : null;
}
function cleanStringList(v, maxItems, maxLen) {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x).trim().slice(0, maxLen)).filter(Boolean).slice(0, maxItems);
}
function cleanExtraInfo(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const out = {};
  for (const [k, val] of Object.entries(v).slice(0, 24)) {
    if (!/^[a-zA-Z0-9_-]{1,40}$/.test(k)) continue;
    if (typeof val === "string" && val.trim()) out[k] = val.trim().slice(0, 500);
    else if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
    else if (typeof val === "boolean") out[k] = val;
  }
  return out;
}
function cleanWebsite(v) {
  const s = cleanText(v, 300);
  if (!s) return null;
  try {
    const u = new URL(s);
    if (!["http:", "https:"].includes(u.protocol)) return undefined;
    return u.toString();
  } catch { return undefined; }
}
const PROFILE_FIELDS = ["shortDescription", "fullDescription", "aliases", "website", "contact", "openingHours", "facilities", "accessibility", "extraInfo"];
function sanitizeProfileFields(body, { partial = false } = {}) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body || {}, k);
  if (!partial || has("shortDescription")) out.short_description = cleanText(body?.shortDescription, 400);
  if (!partial || has("fullDescription")) out.full_description = cleanText(body?.fullDescription, 6000);
  if (!partial || has("aliases")) out.aliases = cleanStringList(body?.aliases, 12, 80);
  if (!partial || has("website")) {
    const w = cleanWebsite(body?.website);
    if (w === undefined) throw httpError(400, "website must be a valid http(s) URL");
    out.website = w;
  }
  if (!partial || has("contact")) out.contact = cleanText(body?.contact, 300);
  if (!partial || has("openingHours")) out.opening_hours = cleanText(body?.openingHours, 600);
  if (!partial || has("facilities")) out.facilities = cleanStringList(body?.facilities, 24, 120);
  if (!partial || has("accessibility")) out.accessibility = cleanText(body?.accessibility, 600);
  if (!partial || has("extraInfo")) out.extra_info = cleanExtraInfo(body?.extraInfo);
  return out;
}
const SUBMISSION_CATEGORIES = new Set([
  "faculty", "department", "lecture_hall", "classroom", "library", "laboratory", "hostel",
  "medical_facility", "bank", "atm", "restaurant", "bakery", "shop", "supermarket",
  "religious_facility", "auditorium", "sports_facility", "stadium", "bus_stop", "parking",
  "administrative_office", "student_services", "gate", "other",
  // legacy dataset keys, accepted so older survey records can be submitted as-is
  "department_building", "academic_block", "health", "worship", "sports", "commercial",
]);
const CANONICAL_CATEGORY = {
  department: "department_building", medical_facility: "health", religious_facility: "worship",
  sports_facility: "sports", administrative_office: "administration",
};
function geometryCentroid(geometry) {
  const pts = collectCoords(geometry?.coordinates, []);
  if (!pts.length) return null;
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}
function validateGeometry(geometry, { required = true } = {}) {
  if (!geometry) {
    if (required) throw httpError(400, "geometry is required");
    return null;
  }
  if (typeof geometry.type !== "string" || !Array.isArray(geometry.coordinates)) throw httpError(400, "geometry with type + coordinates is required");
  if (!["Point", "Polygon", "MultiPolygon"].includes(geometry.type)) throw httpError(400, `unsupported geometry type ${geometry.type}`);
  const pts = collectCoords(geometry.coordinates, []);
  if (!pts.length) throw httpError(400, "geometry has no coordinates");
  if (pts.some(([lng, lat]) => lng < -180 || lng > 180 || lat < -90 || lat > 90)) throw httpError(400, "coordinate out of range");
  if (geometry.type === "Point" && pts.length !== 1) throw httpError(400, "point geometry needs exactly one coordinate");
  if (geometry.type === "Polygon") {
    const ring = geometry.coordinates[0] || [];
    if (ring.length < 4) throw httpError(400, "polygon boundary needs at least 4 positions (closed ring)");
  }
  return geometry;
}
function sanitizeSubmission(body, { requireGeometry = true } = {}) {
  const name = cleanText(body?.name, 140);
  if (!name) throw httpError(400, "place name is required");
  const category = String(body?.category || "");
  if (!SUBMISSION_CATEGORIES.has(category)) throw httpError(400, "please choose a valid place category");
  const prof = sanitizeProfileFields(body);
  const website = prof.website;
  return {
    payload: {
      name, category,
      shortDescription: prof.short_description, fullDescription: prof.full_description,
      aliases: prof.aliases, website, contact: prof.contact, openingHours: prof.opening_hours,
      facilities: prof.facilities, accessibility: prof.accessibility, extraInfo: prof.extra_info,
    },
    geometry: validateGeometry(body?.geometry, { required: requireGeometry }),
  };
}
// Elevation proxy: the public OpenTopoData instance sends no CORS headers,
// so browsers cannot call it directly. This endpoint proxies an
// OpenTopoData-compatible upstream (ELEVATION_URL), throttled to ~1 req/s
// upstream and cached per rounded coordinate.
const ELEVATION_UPSTREAM = (process.env.ELEVATION_URL || "https://api.opentopodata.org/v1/srtm90m").replace(/\/$/, "");
const elevationProxyCache = new Map();
let elevationProxyLastFetch = 0;
let elevationProxyChain = Promise.resolve();
app.get("/api/geo/elevation", async (req, res) => {
  try {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ elevation: null, error: "valid lat/lng required" });
    }
    if (!rateHit("elevation-proxy", req.ip || "unknown", 120, 60 * 1000)) {
      return res.status(429).json({ elevation: null, error: "rate limited — try again shortly" });
    }
    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    const hit = elevationProxyCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 24 * 60 * 60 * 1000) return res.json({ elevation: hit.elev, cached: true });
    const task = async () => {
      const waitMs = Math.max(0, 1100 - (Date.now() - elevationProxyLastFetch));
      if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
      elevationProxyLastFetch = Date.now();
      const upstream = await fetch(`${ELEVATION_UPSTREAM}?locations=${encodeURIComponent(`${lat},${lng}`)}`, { signal: AbortSignal.timeout(10000) });
      if (!upstream.ok) throw new Error(`upstream HTTP ${upstream.status}`);
      const data = await upstream.json().catch(() => null);
      const elev = data?.results?.[0]?.elevation;
      if (typeof elev !== "number" || !Number.isFinite(elev)) throw new Error("upstream returned no elevation");
      elevationProxyCache.set(key, { elev, at: Date.now() });
      if (elevationProxyCache.size > 500) {
        const oldest = [...elevationProxyCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 100);
        for (const [k] of oldest) elevationProxyCache.delete(k);
      }
      return elev;
    };
    const run = elevationProxyChain.then(task, task);
    elevationProxyChain = run.then(() => null, () => null);
    const elev = await run;
    res.json({ elevation: elev, cached: false });
  } catch (e) {
    res.status(502).json({ elevation: null, error: `elevation unavailable (${String(e.message || e).slice(0, 120)})` });
  }
});
async function ensureProfile(featureId, userId = null) {
  const { rows } = await pool.query(
    `INSERT INTO place_profiles (feature_id, updated_by) VALUES ($1,$2)
     ON CONFLICT (feature_id) DO NOTHING RETURNING *`,
    [featureId, userId]
  );
  if (rows[0]) return rows[0];
  const { rows: existing } = await pool.query("SELECT * FROM place_profiles WHERE feature_id = $1", [featureId]);
  return existing[0];
}
async function ratingAggregate(featureId) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS count, COALESCE(avg(rating),0)::float AS average FROM place_ratings WHERE feature_id = $1`,
    [featureId]
  );
  const dist = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
  const { rows: dr } = await pool.query("SELECT rating, count(*)::int AS c FROM place_ratings WHERE feature_id = $1 GROUP BY rating", [featureId]);
  for (const r of dr) dist[String(r.rating)] = r.c;
  return { average: Math.round(rows[0].average * 10) / 10, count: rows[0].count, distribution: dist };
}
function profileView(row) {
  if (!row) return null;
  return {
    featureId: row.feature_id, shortDescription: row.short_description, fullDescription: row.full_description,
    aliases: row.aliases || [], website: row.website, contact: row.contact, openingHours: row.opening_hours,
    facilities: row.facilities || [], accessibility: row.accessibility, extraInfo: row.extra_info || {},
    coverMediaId: row.cover_media_id, updatedAt: row.updated_at,
  };
}
function mediaView(row, coverId) {
  return {
    id: row.id, featureId: row.feature_id, kind: row.kind, caption: row.caption, description: row.description,
    status: row.status, isCover: coverId ? row.id === coverId : Boolean(row.is_cover),
    coverIntent: Boolean(row.is_cover),
    contentUrl: `/api/media/${row.id}/content`, thumbnailUrl: `/api/media/${row.id}/content?thumb=1`,
    contributorName: row.uploader_name || (row.uploader_email ? row.uploader_email.split("@")[0] : "Contributor"),
    width: row.width, height: row.height, durationSec: row.duration_sec,
    helpfulCount: Number(row.helpful_count || 0), myHelpful: Boolean(row.my_helpful),
    mine: Boolean(row.mine), createdAt: row.created_at,
  };
}
const MEDIA_SELECT = `
  SELECT m.*, u.name AS uploader_name, u.email AS uploader_email,
    (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='media' AND hv.target_id=m.id)::int AS helpful_count`;
async function insertModeration(targetType, targetId, actor, action, fromStatus, toStatus, note) {
  await pool.query(
    "INSERT INTO moderation_records (target_type, target_id, actor_id, action, from_status, to_status, note) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [targetType, String(targetId), actor?.id ?? null, action, fromStatus ?? null, toStatus ?? null, note ? String(note).slice(0, 1000) : null]
  ).catch((e) => console.warn("moderation record failed:", e.message));
}
function validFeatureId(v) { return typeof v === "string" && /^[A-Za-z0-9_-]{3,120}$/.test(v); }
async function findPossibleDuplicates(name, centroid, excludeFeatureId) {
  if (!centroid) return [];
  const { rows } = await pool.query("SELECT id, properties, geometry FROM features WHERE kind IN ('place','building')");
  const norm = (s) => String(s || "").trim().toLowerCase();
  const out = [];
  for (const r of rows) {
    if (r.id === excludeFeatureId) continue;
    const c = geometryCentroid(r.geometry);
    if (!c) continue;
    const d = haversineM(centroid, c);
    const sameName = norm(r.properties?.name || r.properties?.common_name) === norm(name);
    if ((sameName && d < 100) || d < 15) out.push({ id: r.id, name: r.properties?.name || r.properties?.common_name || r.id, distanceM: Math.round(d), sameName });
  }
  return out.sort((a, b) => a.distanceM - b.distanceM).slice(0, 8);
}
function detectMedia(filePath) {
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.alloc(32);
  fs.readSync(fd, buf, 0, 32, 0);
  fs.closeSync(fd);
  const is = (sig, off = 0) => sig.every((b, i) => buf[off + i] === b);
  if (is([0xff, 0xd8, 0xff])) return { kind: "image", mime: "image/jpeg", ext: ".jpg" };
  if (is([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { kind: "image", mime: "image/png", ext: ".png" };
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") return { kind: "image", mime: "image/webp", ext: ".webp" };
  if (buf.toString("ascii", 0, 6) === "GIF87a" || buf.toString("ascii", 0, 6) === "GIF89a") return { kind: "image", mime: "image/gif", ext: ".gif" };
  if (buf.toString("ascii", 4, 8) === "ftyp") {
    const brand = buf.toString("ascii", 8, 12);
    return { kind: "video", mime: brand.trim() === "qt  " ? "video/quicktime" : "video/mp4", ext: brand.trim() === "qt  " ? ".mov" : ".mp4" };
  }
  if (is([0x1a, 0x45, 0xdf, 0xa3])) return { kind: "video", mime: "video/webm", ext: ".webm" };
  return null;
}
function removeFileQuiet(key) {
  if (!key) return;
  fs.unlink(path.join(MEDIA_DIR, path.basename(key)), () => { /* already gone */ });
}
// My contributions (before /:featureId so "contributions" is never a place id)
app.get("/api/places/contributions/me", authRequired, asyncRoute(async (req, res) => {
  const [subs, media, reviews, edits, ratings] = await Promise.all([
    pool.query("SELECT * FROM place_submissions WHERE submitter_id = $1 ORDER BY updated_at DESC LIMIT 100", [req.user.id]),
    pool.query(`${MEDIA_SELECT}, (m.uploader_id = $1) AS mine, false AS my_helpful FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id WHERE m.uploader_id = $1 ORDER BY m.created_at DESC LIMIT 100`, [req.user.id]),
    pool.query(`SELECT r.*, u.name AS author_name, u.email AS author_email,
        (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='review' AND hv.target_id=r.id)::int AS helpful_count
      FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.user_id = $1 ORDER BY r.created_at DESC LIMIT 100`, [req.user.id]),
    pool.query("SELECT * FROM suggested_edits WHERE proposer_id = $1 ORDER BY created_at DESC LIMIT 100", [req.user.id]),
    pool.query("SELECT feature_id, rating, updated_at FROM place_ratings WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100", [req.user.id]),
  ]);
  res.json({
    submissions: subs.rows.map((s) => ({ id: s.id, featureId: s.feature_id, name: s.name, category: s.category, status: s.status, moderationNote: s.moderation_note, payload: s.payload, geometry: s.geometry, createdAt: s.created_at, updatedAt: s.updated_at })),
    media: media.rows.map((m) => mediaView(m, null)),
    reviews: reviews.rows.map((r) => ({ id: r.id, featureId: r.feature_id, rating: r.rating, body: r.body, status: r.status, mediaId: r.media_id, helpfulCount: r.helpful_count, createdAt: r.created_at, updatedAt: r.updated_at })),
    suggestedEdits: edits.rows.map((e) => ({ id: e.id, featureId: e.feature_id, status: e.status, changes: e.changes, reason: e.reason, moderationNote: e.moderation_note, createdAt: e.created_at })),
    ratings: ratings.rows.map((r) => ({ featureId: r.feature_id, rating: r.rating, updatedAt: r.updated_at })),
  });
}));

app.get("/api/places/:featureId/profile", optionalAuth, asyncRoute(async (req, res) => {
  const featureId = req.params.featureId;
  const { rows } = await pool.query("SELECT * FROM place_profiles WHERE feature_id = $1", [featureId]);
  const profile = rows[0] || null;
  const rating = await ratingAggregate(featureId);
  let myRating = null;
  if (req.user) {
    const { rows: mr } = await pool.query("SELECT rating FROM place_ratings WHERE feature_id = $1 AND user_id = $2", [featureId, req.user.id]);
    if (mr[0]) myRating = mr[0].rating;
  }
  let cover = null;
  if (profile?.cover_media_id) {
    const { rows: cr } = await pool.query(`${MEDIA_SELECT} FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id WHERE m.id = $1 AND m.status = 'approved'`, [profile.cover_media_id]);
    if (cr[0]) cover = mediaView(cr[0], profile.cover_media_id);
  }
  res.json({ featureId, profile: profileView(profile), rating, myRating, coverMedia: cover });
}));

app.get("/api/places/:featureId/media", optionalAuth, asyncRoute(async (req, res) => {
  const featureId = req.params.featureId;
  const kind = String(req.query.kind || "all");
  if (!["image", "video", "all"].includes(kind)) throw httpError(400, "kind must be image, video or all");
  const sort = String(req.query.sort || "recent");
  const order = sort === "popular" ? "helpful_count DESC, m.created_at DESC" : sort === "oldest" ? "m.created_at ASC" : "m.created_at DESC";
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 60)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const kindClause = kind === "all" ? "" : `AND m.kind = '${kind}'`;
  const { rows: prof } = await pool.query("SELECT cover_media_id FROM place_profiles WHERE feature_id = $1", [featureId]);
  const coverId = prof[0]?.cover_media_id ?? null;
  const { rows } = await pool.query(
    `${MEDIA_SELECT},
      ($1::int IS NOT NULL AND m.uploader_id = $1) AS mine,
      EXISTS (SELECT 1 FROM helpful_votes hv WHERE hv.target_type='media' AND hv.target_id=m.id AND hv.user_id=$1) AS my_helpful
     FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id
     WHERE m.feature_id = $2 AND m.status = 'approved' ${kindClause}
     ORDER BY ${order} LIMIT $3 OFFSET $4`,
    [req.user?.id ?? null, featureId, limit, offset]
  );
  let mine = [];
  if (req.user) {
    const { rows: mr } = await pool.query(
      `${MEDIA_SELECT}, true AS mine, false AS my_helpful FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id
       WHERE m.feature_id = $1 AND m.uploader_id = $2 AND m.status <> 'approved' ORDER BY m.created_at DESC LIMIT 60`,
      [featureId, req.user.id]
    );
    mine = mr;
  }
  res.json({ media: rows.map((m) => mediaView(m, coverId)), mine: mine.map((m) => mediaView(m, coverId)) });
}));

app.post("/api/places/:featureId/media", authRequired, (req, res, next) => {
  if (!rateHit("media-upload", req.user.id, 30, 60 * 60 * 1000)) return res.status(429).json({ error: "upload limit reached for this hour — please try again later" });
  mediaUpload.fields([{ name: "file", maxCount: 1 }, { name: "thumbnail", maxCount: 1 }])(req, res, next);
}, asyncRoute(async (req, res) => {
  const featureId = req.params.featureId;
  const file = req.files?.file?.[0];
  const thumb = req.files?.thumbnail?.[0];
  if (!file) throw httpError(400, "a media file is required");
  try {
    const detected = detectMedia(file.path);
    if (!detected) throw httpError(400, "unsupported or unrecognised file type (magic bytes check failed)");
    const uploadedKind = String(req.body?.kind || "");
    if (uploadedKind && uploadedKind !== detected.kind) throw httpError(400, "file type does not match the requested media kind");
    if (detected.kind === "image" && file.size > MEDIA_MAX_IMAGE_BYTES) throw httpError(413, `image exceeds ${Math.round(MEDIA_MAX_IMAGE_BYTES / 1048576)} MB limit`);
    if (detected.kind === "video" && file.size > MEDIA_MAX_VIDEO_BYTES) throw httpError(413, `video exceeds ${Math.round(MEDIA_MAX_VIDEO_BYTES / 1048576)} MB limit`);
    let thumbKey = null;
    if (thumb) {
      const td = detectMedia(thumb.path);
      if (!td || td.kind !== "image") throw httpError(400, "thumbnail must be an image");
      thumbKey = `${crypto.randomUUID()}${td.ext}`;
      fs.renameSync(thumb.path, path.join(MEDIA_DIR, thumbKey));
    }
    const storageKey = `${crypto.randomUUID()}${detected.ext}`;
    fs.renameSync(file.path, path.join(MEDIA_DIR, storageKey));
    await ensureProfile(featureId, req.user.id);
    const width = Number(req.body?.width) || null;
    const height = Number(req.body?.height) || null;
    const duration = Number(req.body?.durationSec) || null;
    const isCover = req.body?.isCover === "1" || req.body?.isCover === "true";
    const { rows } = await pool.query(
      `INSERT INTO place_media (feature_id, uploader_id, kind, storage_key, thumbnail_storage_key, original_name, mime_type, size_bytes, width, height, duration_sec, caption, description, is_cover, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
      [featureId, req.user.id, detected.kind, storageKey, thumbKey, String(file.originalname || "").slice(0, 200), detected.mime, file.size,
       width && width > 0 && width < 20000 ? Math.round(width) : null, height && height > 0 && height < 20000 ? Math.round(height) : null,
       duration && duration > 0 && duration < 86400 ? duration : null,
       cleanText(req.body?.caption, 200), cleanText(req.body?.description, 1000), Boolean(isCover), Math.max(0, Math.min(999, Number(req.body?.sortOrder || 0))) ]
    );
    await audit(req.user, "media-upload", `${featureId} ${detected.kind} #${rows[0].id} (pending moderation)`);
    res.status(201).json({ media: mediaView(rows[0], null) });
  } catch (e) {
    removeFileQuiet(file.path);
    if (thumb) removeFileQuiet(thumb.path);
    throw e;
  }
}));

app.delete("/api/places/:featureId/media/:mediaId", authRequired, asyncRoute(async (req, res) => {
  const mediaId = Number(req.params.mediaId);
  const { rows } = await pool.query("SELECT * FROM place_media WHERE id = $1 AND feature_id = $2", [mediaId, req.params.featureId]);
  const row = rows[0];
  if (!row) throw httpError(404, "media not found for this place");
  const isOwner = row.uploader_id === req.user.id;
  if (!isOwner && !roleAtLeast(req.user.role, "reviewer")) throw httpError(403, "only the contributor or a reviewer can remove this media");
  if (isOwner && !roleAtLeast(req.user.role, "reviewer") && row.status === "approved") throw httpError(409, "approved media can only be removed by a reviewer");
  await pool.query("DELETE FROM helpful_votes WHERE target_type = 'media' AND target_id = $1", [mediaId]);
  await pool.query("DELETE FROM place_media WHERE id = $1", [mediaId]);
  removeFileQuiet(row.storage_key);
  removeFileQuiet(row.thumbnail_storage_key);
  await insertModeration("media", mediaId, req.user, "delete", row.status, null, null);
  res.json({ deleted: mediaId });
}));

app.post("/api/places/:featureId/media/:mediaId/cover", authRequired, requirePermission("moderation.access"), asyncRoute(async (req, res) => {
  const mediaId = Number(req.params.mediaId);
  const featureId = req.params.featureId;
  const { rows } = await pool.query("SELECT * FROM place_media WHERE id = $1 AND feature_id = $2", [mediaId, featureId]);
  const row = rows[0];
  if (!row) throw httpError(404, "media not found for this place");
  if (row.status !== "approved") throw httpError(409, "only approved media can be the cover photograph");
  await pool.query("UPDATE place_media SET is_cover = false WHERE feature_id = $1 AND status = 'approved'", [featureId]);
  await pool.query("UPDATE place_media SET is_cover = true WHERE id = $1", [mediaId]);
  await ensureProfile(featureId, req.user.id);
  await pool.query("UPDATE place_profiles SET cover_media_id = $1, updated_at = now(), updated_by = $2 WHERE feature_id = $3", [mediaId, req.user.id, featureId]);
  await insertModeration("media", mediaId, req.user, "set-cover", row.status, row.status, null);
  res.json({ coverMediaId: mediaId });
}));

app.post("/api/places/:featureId/media/:mediaId/helpful", authRequired, asyncRoute(async (req, res) => {
  await toggleHelpful(req, res, "media", Number(req.params.mediaId));
}));
async function toggleHelpful(req, res, targetType, targetId) {
  const table = targetType === "review" ? "place_reviews" : "place_media";
  const { rows } = await pool.query(`SELECT * FROM ${table} WHERE id = $1`, [targetId]);
  if (!rows[0]) throw httpError(404, `${targetType} not found`);
  const allowed = targetType === "review" ? rows[0].status === "published" || rows[0].user_id === req.user.id : rows[0].status === "approved" || rows[0].uploader_id === req.user.id;
  if (!allowed) throw httpError(409, "this content is not public yet");
  const { rowCount } = await pool.query("DELETE FROM helpful_votes WHERE target_type = $1 AND target_id = $2 AND user_id = $3", [targetType, targetId, req.user.id]);
  let mine = false;
  if (!rowCount) {
    await pool.query("INSERT INTO helpful_votes (target_type, target_id, user_id) VALUES ($1,$2,$3)", [targetType, targetId, req.user.id]);
    mine = true;
  }
  const { rows: c } = await pool.query("SELECT count(*)::int AS c FROM helpful_votes WHERE target_type = $1 AND target_id = $2", [targetType, targetId]);
  res.json({ helpfulCount: c[0].c, mine });
}

app.get("/api/media/:id/content", optionalAuth, asyncRoute(async (req, res) => {
  const mediaId = Number(req.params.id);
  const { rows } = await pool.query("SELECT * FROM place_media WHERE id = $1", [mediaId]);
  const row = rows[0];
  if (!row) throw httpError(404, "media not found");
  const isStaff = req.user && roleAtLeast(req.user.role, "reviewer");
  const isOwner = req.user && row.uploader_id === req.user.id;
  if (row.status !== "approved" && !isOwner && !isStaff) throw httpError(403, "this media is awaiting moderation");
  const wantThumb = String(req.query.thumb || "") === "1";
  const key = wantThumb ? (row.thumbnail_storage_key || (row.kind === "image" ? row.storage_key : null)) : row.storage_key;
  if (!key) throw httpError(404, "no thumbnail available for this media");
  const filePath = path.join(MEDIA_DIR, path.basename(key));
  if (!fs.existsSync(filePath)) throw httpError(404, "media file missing on storage");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", row.status === "approved" ? "public, max-age=86400" : "private, no-store");
  res.type(row.mime_type);
  res.sendFile(filePath);
}));

app.get("/api/places/:featureId/rating", optionalAuth, asyncRoute(async (req, res) => {
  const rating = await ratingAggregate(req.params.featureId);
  let myRating = null;
  if (req.user) {
    const { rows } = await pool.query("SELECT rating FROM place_ratings WHERE feature_id = $1 AND user_id = $2", [req.params.featureId, req.user.id]);
    if (rows[0]) myRating = rows[0].rating;
  }
  res.json({ ...rating, myRating });
}));
app.put("/api/places/:featureId/rating", authRequired, asyncRoute(async (req, res) => {
  const rating = Number(req.body?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw httpError(400, "rating must be a whole number from 1 to 5");
  await ensureProfile(req.params.featureId, req.user.id);
  await pool.query(
    `INSERT INTO place_ratings (feature_id, user_id, rating, updated_at) VALUES ($1,$2,$3, now())
     ON CONFLICT (feature_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, updated_at = now()`,
    [req.params.featureId, req.user.id, rating]
  );
  const agg = await ratingAggregate(req.params.featureId);
  res.json({ ...agg, myRating: rating });
}));
app.delete("/api/places/:featureId/rating", authRequired, asyncRoute(async (req, res) => {
  await pool.query("DELETE FROM place_ratings WHERE feature_id = $1 AND user_id = $2", [req.params.featureId, req.user.id]);
  const agg = await ratingAggregate(req.params.featureId);
  res.json({ ...agg, myRating: null });
}));

function reviewView(r) {
  return {
    id: r.id, featureId: r.feature_id, rating: r.rating, body: r.body, status: r.status, mediaId: r.media_id,
    authorName: r.author_name || (r.author_email ? r.author_email.split("@")[0] : "Contributor"),
    helpfulCount: Number(r.helpful_count || 0), myHelpful: Boolean(r.my_helpful), mine: Boolean(r.mine),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
const REVIEW_SELECT = `
  SELECT r.*, u.name AS author_name, u.email AS author_email,
    (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='review' AND hv.target_id=r.id)::int AS helpful_count`;
app.get("/api/places/:featureId/reviews", optionalAuth, asyncRoute(async (req, res) => {
  const featureId = req.params.featureId;
  const sort = String(req.query.sort || "recent");
  const order = { recent: "r.created_at DESC", highest: "r.rating DESC, r.created_at DESC", lowest: "r.rating ASC, r.created_at DESC", helpful: "helpful_count DESC, r.created_at DESC" }[sort];
  if (!order) throw httpError(400, "sort must be recent, highest, lowest or helpful");
  const limit = Math.min(50, Math.max(1, Number(req.query.limit || 10)));
  const offset = Math.max(0, Number(req.query.offset || 0));
  const { rows: totalRows } = await pool.query("SELECT count(*)::int AS c FROM place_reviews WHERE feature_id = $1 AND status = 'published'", [featureId]);
  const { rows } = await pool.query(
    `${REVIEW_SELECT},
      ($1::int IS NOT NULL AND r.user_id = $1) AS mine,
      EXISTS (SELECT 1 FROM helpful_votes hv WHERE hv.target_type='review' AND hv.target_id=r.id AND hv.user_id=$1) AS my_helpful
     FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id
     WHERE r.feature_id = $2 AND r.status = 'published' ORDER BY ${order} LIMIT $3 OFFSET $4`,
    [req.user?.id ?? null, featureId, limit, offset]
  );
  let mine = [];
  if (req.user) {
    const { rows: mr } = await pool.query(
      `${REVIEW_SELECT}, true AS mine, false AS my_helpful
       FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id
       WHERE r.feature_id = $1 AND r.user_id = $2 AND r.status = 'pending' ORDER BY r.created_at DESC LIMIT 20`,
      [featureId, req.user.id]
    );
    mine = mr;
  }
  res.json({ reviews: rows.map(reviewView), mine: mine.map(reviewView), total: totalRows[0].c, limit, offset });
}));
app.post("/api/places/:featureId/reviews", authRequired, asyncRoute(async (req, res) => {
  if (!rateHit("reviews", req.user.id, 10, 60 * 60 * 1000)) throw httpError(429, "review limit reached for this hour — please try again later");
  const rating = Number(req.body?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw httpError(400, "a star rating from 1 to 5 is required with a review");
  const body = cleanText(req.body?.body, 2000);
  if (!body || body.length < 3) throw httpError(400, "review text must be at least 3 characters");
  const mediaId = req.body?.mediaId ? Number(req.body.mediaId) : null;
  await ensureProfile(req.params.featureId, req.user.id);
  if (mediaId) {
    const { rows: mr } = await pool.query("SELECT * FROM place_media WHERE id = $1 AND feature_id = $2", [mediaId, req.params.featureId]);
    if (!mr[0] || (mr[0].status !== "approved" && mr[0].uploader_id !== req.user.id && !roleAtLeast(req.user.role, "reviewer"))) {
      throw httpError(400, "associated photograph is not available for this place");
    }
  }
  const { rows: dup } = await pool.query(
    `SELECT id FROM place_reviews WHERE user_id = $1 AND feature_id = $2 AND lower(trim(body)) = lower(trim($3)) AND status <> 'removed' AND created_at > now() - interval '24 hours' LIMIT 1`,
    [req.user.id, req.params.featureId, body]
  );
  if (dup[0]) throw httpError(409, "you already posted this exact review recently — edit it instead of posting a copy");
  const urlCount = (body.match(/https?:\/\//g) || []).length;
  const status = urlCount > 2 ? "pending" : "pending"; // all new reviews enter moderation; spam flags are noted for reviewers
  const flagNote = urlCount > 2 ? "flagged: multiple links" : null;
  const { rows } = await pool.query(
    `INSERT INTO place_reviews (feature_id, user_id, rating, body, media_id, status, moderation_note)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [req.params.featureId, req.user.id, rating, body, mediaId, status, flagNote]
  );
  await pool.query(
    `INSERT INTO place_ratings (feature_id, user_id, rating, updated_at) VALUES ($1,$2,$3, now())
     ON CONFLICT (feature_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, updated_at = now()`,
    [req.params.featureId, req.user.id, rating]
  );
  await insertModeration("review", rows[0].id, req.user, "create", null, status, flagNote);
  const agg = await ratingAggregate(req.params.featureId);
  res.status(201).json({ review: reviewView({ ...rows[0], author_name: req.user.name, author_email: req.user.email, helpful_count: 0, mine: true }), rating: agg, note: "Review submitted — it will appear publicly once a reviewer approves it." });
}));
app.put("/api/places/:featureId/reviews/:reviewId", authRequired, asyncRoute(async (req, res) => {
  const reviewId = Number(req.params.reviewId);
  const { rows } = await pool.query("SELECT * FROM place_reviews WHERE id = $1 AND feature_id = $2", [reviewId, req.params.featureId]);
  const row = rows[0];
  if (!row) throw httpError(404, "review not found");
  if (row.user_id !== req.user.id && !roleAtLeast(req.user.role, "reviewer")) throw httpError(403, "only the author or a reviewer can edit this review");
  const rating = Number(req.body?.rating ?? row.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw httpError(400, "rating must be a whole number from 1 to 5");
  const body = cleanText(req.body?.body ?? row.body, 2000);
  if (!body || body.length < 3) throw httpError(400, "review text must be at least 3 characters");
  const mediaId = req.body?.mediaId === undefined ? row.media_id : (req.body.mediaId ? Number(req.body.mediaId) : null);
  const { rows: upd } = await pool.query(
    "UPDATE place_reviews SET rating = $1, body = $2, media_id = $3, updated_at = now() WHERE id = $4 RETURNING *",
    [rating, body, mediaId, reviewId]
  );
  if (row.user_id === req.user.id) {
    await pool.query(
      `INSERT INTO place_ratings (feature_id, user_id, rating, updated_at) VALUES ($1,$2,$3, now())
       ON CONFLICT (feature_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, updated_at = now()`,
      [req.params.featureId, req.user.id, rating]
    );
  }
  res.json({ review: reviewView({ ...upd[0], author_name: req.user.name, author_email: req.user.email, helpful_count: 0, mine: row.user_id === req.user.id }), rating: await ratingAggregate(req.params.featureId) });
}));
app.delete("/api/places/:featureId/reviews/:reviewId", authRequired, asyncRoute(async (req, res) => {
  const reviewId = Number(req.params.reviewId);
  const { rows } = await pool.query("SELECT * FROM place_reviews WHERE id = $1 AND feature_id = $2", [reviewId, req.params.featureId]);
  const row = rows[0];
  if (!row) throw httpError(404, "review not found");
  if (row.user_id !== req.user.id && !roleAtLeast(req.user.role, "reviewer")) throw httpError(403, "only the author or a reviewer can delete this review");
  await pool.query("DELETE FROM helpful_votes WHERE target_type = 'review' AND target_id = $1", [reviewId]);
  await pool.query("DELETE FROM place_reviews WHERE id = $1", [reviewId]);
  await insertModeration("review", reviewId, req.user, "delete", row.status, null, null);
  res.json({ deleted: reviewId, rating: await ratingAggregate(req.params.featureId) });
}));
app.post("/api/places/:featureId/reviews/:reviewId/helpful", authRequired, asyncRoute(async (req, res) => {
  await toggleHelpful(req, res, "review", Number(req.params.reviewId));
}));

app.post("/api/places/:featureId/suggested-edits", authRequired, asyncRoute(async (req, res) => {
  if (!rateHit("suggested-edits", req.user.id, 20, 60 * 60 * 1000)) throw httpError(429, "suggestion limit reached for this hour");
  const reason = cleanText(req.body?.reason, 1000);
  if (!reason || reason.length < 3) throw httpError(400, "please explain the correction (reason is required)");
  const changesInput = req.body?.changes;
  if (!changesInput || typeof changesInput !== "object" || Array.isArray(changesInput)) throw httpError(400, "changes object is required");
  const unknown = Object.keys(changesInput).filter((k) => !PROFILE_FIELDS.includes(k));
  if (unknown.length) throw httpError(400, `changes may only include: ${PROFILE_FIELDS.join(", ")}`);
  const cols = sanitizeProfileFields(changesInput, { partial: true });
  const changes = {};
  for (const [col, val] of Object.entries(cols)) {
    const key = PROFILE_FIELDS.find((f) => sanitizeProfileFields({ [f]: changesInput[f] }, { partial: true })[col] !== undefined && Object.keys(sanitizeProfileFields({ [f]: changesInput[f] }, { partial: true })).includes(col));
    if (key) changes[key] = changesInput[key];
  }
  if (!Object.keys(changes).length) throw httpError(400, "no recognised fields to suggest");
  await ensureProfile(req.params.featureId, req.user.id);
  const { rows } = await pool.query(
    "INSERT INTO suggested_edits (feature_id, proposer_id, changes, reason) VALUES ($1,$2,$3,$4) RETURNING *",
    [req.params.featureId, req.user.id, JSON.stringify(changes), reason]
  );
  res.status(201).json({ suggestedEdit: { id: rows[0].id, featureId: rows[0].feature_id, status: rows[0].status, changes: rows[0].changes, reason: rows[0].reason, createdAt: rows[0].created_at }, note: "Suggestion submitted for review — the place record is unchanged until a reviewer approves it." });
}));
app.delete("/api/places/:featureId/suggested-edits/:editId", authRequired, asyncRoute(async (req, res) => {
  const editId = Number(req.params.editId);
  const { rows } = await pool.query("SELECT * FROM suggested_edits WHERE id = $1 AND feature_id = $2", [editId, req.params.featureId]);
  if (!rows[0]) throw httpError(404, "suggested edit not found");
  if (rows[0].proposer_id !== req.user.id && !roleAtLeast(req.user.role, "reviewer")) throw httpError(403, "only the proposer or a reviewer can withdraw this suggestion");
  if (rows[0].status !== "pending" && !roleAtLeast(req.user.role, "reviewer")) throw httpError(409, "only pending suggestions can be withdrawn");
  await pool.query("DELETE FROM suggested_edits WHERE id = $1", [editId]);
  res.json({ deleted: editId });
}));

app.post("/api/content-reports", authRequired, asyncRoute(async (req, res) => {
  if (!rateHit("reports", req.user.id, 20, 60 * 60 * 1000)) throw httpError(429, "report limit reached for this hour");
  const targetType = String(req.body?.targetType || "");
  const targetId = String(req.body?.targetId || "");
  const reason = String(req.body?.reason || "");
  if (!["media", "review", "place"].includes(targetType)) throw httpError(400, "targetType must be media, review or place");
  if (!targetId || targetId.length > 120) throw httpError(400, "targetId is required");
  if (!["spam", "abusive", "inappropriate", "incorrect_info", "other"].includes(reason)) throw httpError(400, "please choose a reporting reason");
  if (targetType === "media" || targetType === "review") {
    const table = targetType === "media" ? "place_media" : "place_reviews";
    const { rows } = await pool.query(`SELECT id FROM ${table} WHERE id = $1`, [Number(targetId)]);
    if (!rows[0]) throw httpError(404, `${targetType} not found`);
  }
  const { rows } = await pool.query(
    "INSERT INTO content_reports (reporter_id, target_type, target_id, reason, details) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    [req.user.id, targetType, targetId.slice(0, 120), reason, cleanText(req.body?.details, 1000)]
  );
  res.status(201).json({ report: { id: rows[0].id, targetType: rows[0].target_type, targetId: rows[0].target_id, reason: rows[0].reason, status: rows[0].status, createdAt: rows[0].created_at } });
}));

// ---------- Place submissions ----------
function submissionView(s) {
  return {
    id: s.id, featureId: s.feature_id, status: s.status, name: s.name, category: s.category,
    payload: s.payload || {}, geometry: s.geometry, moderationNote: s.moderation_note,
    createdAt: s.created_at, updatedAt: s.updated_at, reviewedAt: s.reviewed_at,
  };
}
app.post("/api/place-submissions", authRequired, asyncRoute(async (req, res) => {
  const wantDraft = String(req.body?.status || "submitted") === "draft";
  const { payload, geometry } = sanitizeSubmission(req.body, { requireGeometry: !wantDraft });
  let featureId = req.body?.featureId;
  if (featureId !== undefined && featureId !== null && featureId !== "") {
    if (!validFeatureId(featureId)) throw httpError(400, "featureId must contain only letters, numbers, hyphens and underscores (3–120 chars)");
  } else {
    featureId = `community-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  }
  const { rows: feat } = await pool.query("SELECT id FROM features WHERE id = $1", [featureId]);
  if (feat[0] && feat[0].id) {
    const { rowCount } = await pool.query("SELECT 1 FROM features WHERE id = $1 AND publish_state = 'published'", [featureId]);
    if (rowCount) throw httpError(409, "that ID belongs to an existing published place — use Suggest correction on that place instead of submitting it as new");
  }
  const { rows: existing } = await pool.query("SELECT * FROM place_submissions WHERE feature_id = $1", [featureId]);
  if (existing[0]) throw httpError(409, "a submission with this place ID already exists");
  await ensureProfile(featureId, req.user.id);
  const { rows } = await pool.query(
    `INSERT INTO place_submissions (feature_id, submitter_id, status, name, category, payload, geometry)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [featureId, req.user.id, wantDraft ? "draft" : "submitted", payload.name, payload.category, JSON.stringify(payload), geometry ? JSON.stringify(geometry) : null]
  );
  await insertModeration("place_submission", rows[0].id, req.user, wantDraft ? "create-draft" : "submit", null, rows[0].status, null);
  const duplicates = geometry ? await findPossibleDuplicates(payload.name, geometryCentroid(geometry), featureId) : [];
  res.status(201).json({ submission: submissionView(rows[0]), possibleDuplicates: duplicates });
}));
app.get("/api/place-submissions", authRequired, asyncRoute(async (req, res) => {
  const mineOnly = String(req.query.mine || "") === "1";
  const isReviewer = roleAtLeast(req.user.role, "reviewer");
  let rows;
  if (mineOnly || !isReviewer) {
    ({ rows } = await pool.query("SELECT * FROM place_submissions WHERE submitter_id = $1 ORDER BY updated_at DESC LIMIT 200", [req.user.id]));
  } else {
    const status = String(req.query.status || "");
    if (status && !["draft", "submitted", "under_review", "needs_correction", "approved", "published", "rejected", "archived"].includes(status)) throw httpError(400, "unknown status filter");
    ({ rows } = status
      ? await pool.query("SELECT * FROM place_submissions WHERE status = $1 ORDER BY updated_at DESC LIMIT 200", [status])
      : await pool.query("SELECT * FROM place_submissions ORDER BY updated_at DESC LIMIT 200"));
  }
  res.json({ submissions: rows.map(submissionView) });
}));
async function loadSubmission(req, id) {
  const { rows } = await pool.query("SELECT * FROM place_submissions WHERE id = $1", [Number(id)]);
  if (!rows[0]) throw httpError(404, "submission not found");
  if (rows[0].submitter_id !== req.user.id && !roleAtLeast(req.user.role, "reviewer")) throw httpError(403, "only the submitter or a reviewer can access this submission");
  return rows[0];
}
app.get("/api/place-submissions/:id", authRequired, asyncRoute(async (req, res) => {
  res.json({ submission: submissionView(await loadSubmission(req, req.params.id)) });
}));
app.patch("/api/place-submissions/:id", authRequired, asyncRoute(async (req, res) => {
  const sub = await loadSubmission(req, req.params.id);
  const isOwner = sub.submitter_id === req.user.id;
  if (!isOwner && !roleAtLeast(req.user.role, "reviewer")) throw httpError(403, "only the submitter can edit this submission");
  if (!["draft", "submitted", "needs_correction", "under_review"].includes(sub.status)) throw httpError(409, `submissions in status "${sub.status}" can no longer be edited`);
  const wantStatus = String(req.body?.status || sub.status);
  if (!["draft", "submitted"].includes(wantStatus)) throw httpError(400, "you can only save as draft or submit for review");
  const merged = { ...(sub.payload || {}), ...req.body, name: req.body?.name ?? sub.payload?.name, category: req.body?.category ?? sub.payload?.category };
  if (req.body?.geometry === undefined && sub.geometry) merged.geometry = sub.geometry;
  const { payload, geometry } = sanitizeSubmission(merged, { requireGeometry: wantStatus !== "draft" });
  const { rows } = await pool.query(
    "UPDATE place_submissions SET status = $1, name = $2, category = $3, payload = $4, geometry = $5, updated_at = now() WHERE id = $6 RETURNING *",
    [wantStatus, payload.name, payload.category, JSON.stringify(payload), geometry ? JSON.stringify(geometry) : sub.geometry ? JSON.stringify(sub.geometry) : null, sub.id]
  );
  if (rows[0].status !== sub.status) await insertModeration("place_submission", sub.id, req.user, rows[0].status === "draft" ? "save-draft" : "submit", sub.status, rows[0].status, null);
  const duplicates = rows[0].geometry ? await findPossibleDuplicates(payload.name, geometryCentroid(rows[0].geometry), sub.feature_id) : [];
  res.json({ submission: submissionView(rows[0]), possibleDuplicates: duplicates });
}));
app.delete("/api/place-submissions/:id", authRequired, asyncRoute(async (req, res) => {
  const sub = await loadSubmission(req, req.params.id);
  const isOwner = sub.submitter_id === req.user.id;
  if (!isOwner && !roleAtLeast(req.user.role, "reviewer")) throw httpError(403, "only the submitter or a reviewer can delete this submission");
  if (sub.status === "published" || sub.status === "approved") throw httpError(409, "approved/published submissions cannot be deleted — archive them instead");
  if (isOwner && !roleAtLeast(req.user.role, "reviewer") && !["draft", "rejected"].includes(sub.status)) throw httpError(409, "only draft or rejected submissions can be deleted by their submitter");
  await pool.query("DELETE FROM place_submissions WHERE id = $1", [sub.id]);
  await insertModeration("place_submission", sub.id, req.user, "delete", sub.status, null, null);
  res.json({ deleted: sub.id });
}));
app.post("/api/place-submissions/:id/moderate", authRequired, requirePermission("moderation.access"), asyncRoute(async (req, res) => {
  const sub = await loadSubmission(req, req.params.id);
  const action = String(req.body?.action || "");
  const note = cleanText(req.body?.note, 1000);
  const transition = async (toStatus, fn) => {
    if (fn) await fn();
    const { rows } = await pool.query(
      "UPDATE place_submissions SET status = $1, moderation_note = $2, reviewed_by = $3, reviewed_at = now(), updated_at = now() WHERE id = $4 RETURNING *",
      [toStatus, note, req.user.id, sub.id]
    );
    await insertModeration("place_submission", sub.id, req.user, action, sub.status, toStatus, note);
    await audit(req.user, `submission-${action}`, `${sub.name} (${sub.feature_id}) ${sub.status} -> ${toStatus}`);
    res.json({ submission: submissionView(rows[0]) });
  };
  if (action === "start_review") {
    if (sub.status !== "submitted") throw httpError(409, "only submitted submissions can enter review");
    return transition("under_review");
  }
  if (action === "approve") {
    if (!["submitted", "under_review", "needs_correction"].includes(sub.status)) throw httpError(409, `cannot approve a submission in status "${sub.status}"`);
    return transition("approved");
  }
  if (action === "needs_correction") {
    if (!["submitted", "under_review", "approved"].includes(sub.status)) throw httpError(409, `cannot request correction for status "${sub.status}"`);
    return transition("needs_correction");
  }
  if (action === "reject") {
    if (["published", "archived"].includes(sub.status)) throw httpError(409, "published/archived submissions cannot be rejected — archive instead");
    return transition("rejected");
  }
  if (action === "archive") {
    return transition("archived", async () => {
      if (sub.status === "published" && sub.feature_id) {
        await pool.query("UPDATE features SET publish_state = 'draft', updated_at = now() WHERE id = $1", [sub.feature_id]);
      }
    });
  }
  if (action === "publish") {
    if (!roleAtLeast(req.user.role, "administrator")) throw httpError(403, "publishing a place requires the administrator role");
    if (sub.status !== "approved") throw httpError(409, "only approved submissions can be published");
    const payload = sub.payload || {};
    const geometry = sub.geometry;
    if (!geometry) throw httpError(409, "submission has no geometry to publish");
    const category = CANONICAL_CATEGORY[payload.category] || payload.category || "other";
    await ensureProfile(sub.feature_id, req.user.id);
    const { rows: prof } = await pool.query("SELECT cover_media_id FROM place_profiles WHERE feature_id = $1", [sub.feature_id]);
    const coverId = prof[0]?.cover_media_id;
    const props = {
      name: payload.name, common_name: payload.name, category, aliases: payload.aliases || [],
      description: payload.fullDescription || payload.shortDescription || null,
      short_description: payload.shortDescription || null,
      verification: "verified", website: payload.website || undefined, contact: payload.contact || undefined,
      opening_hours: payload.openingHours || undefined, facilities: payload.facilities || undefined,
      accessibility: payload.accessibility || undefined, extra_info: payload.extraInfo || {},
      source: "community",
    };
    if (coverId) props.photograph = `${PUBLIC_API_URL}/api/media/${coverId}/content`;
    await upsertFeature(req.user, { id: sub.feature_id, kind: "place", geometry, properties: props, source: "community" });
    await pool.query("UPDATE features SET publish_state = 'published', updated_at = now() WHERE id = $1", [sub.feature_id]);
    const profCols = sanitizeProfileFields(payload);
    await pool.query(
      `UPDATE place_profiles SET short_description = $1, full_description = $2, aliases = $3, website = $4, contact = $5,
       opening_hours = $6, facilities = $7, accessibility = $8, extra_info = $9, updated_at = now(), updated_by = $10 WHERE feature_id = $11`,
      [profCols.short_description, profCols.full_description, JSON.stringify(profCols.aliases), profCols.website, profCols.contact,
       profCols.opening_hours, JSON.stringify(profCols.facilities), profCols.accessibility, JSON.stringify(profCols.extra_info), req.user.id, sub.feature_id]
    );
    const { rows: all } = await pool.query("SELECT * FROM features ORDER BY kind, id");
    await pool.query("INSERT INTO versions (label, snapshot, author_id) VALUES ($1,$2,$3)", [`Place published: ${payload.name}`, JSON.stringify(all.map(featureToStudio)), req.user.id]);
    return transition("published");
  }
  throw httpError(400, "action must be start_review, approve, needs_correction, reject, publish or archive");
}));

// ---------- Moderation queue ----------
app.get("/api/moderation/queue", authRequired, requirePermission("moderation.access"), asyncRoute(async (_req, res) => {
  const [subs, media, reviews, edits, reports] = await Promise.all([
    pool.query("SELECT * FROM place_submissions WHERE status IN ('submitted','under_review','needs_correction','approved') ORDER BY updated_at DESC LIMIT 50"),
    pool.query(`${MEDIA_SELECT}, false AS mine, false AS my_helpful FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id WHERE m.status = 'pending' ORDER BY m.created_at ASC LIMIT 50`),
    pool.query(`${REVIEW_SELECT}, false AS mine, false AS my_helpful FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.status = 'pending' ORDER BY r.created_at ASC LIMIT 50`),
    pool.query("SELECT * FROM suggested_edits WHERE status = 'pending' ORDER BY created_at ASC LIMIT 50"),
    pool.query("SELECT * FROM content_reports WHERE status = 'open' ORDER BY created_at ASC LIMIT 50"),
  ]);
  res.json({
    submissions: subs.rows.map(submissionView),
    media: media.rows.map((m) => mediaView(m, null)),
    reviews: reviews.rows.map(reviewView),
    suggestedEdits: edits.rows.map((e) => ({ id: e.id, featureId: e.feature_id, changes: e.changes, reason: e.reason, createdAt: e.created_at })),
    reports: reports.rows.map((r) => ({ id: r.id, targetType: r.target_type, targetId: r.target_id, reason: r.reason, details: r.details, createdAt: r.created_at })),
  });
}));
app.post("/api/moderation/media/:id", authRequired, requirePermission("moderation.access"), asyncRoute(async (req, res) => {
  const mediaId = Number(req.params.id);
  const action = String(req.body?.action || "");
  const note = cleanText(req.body?.note, 1000);
  const { rows } = await pool.query("SELECT * FROM place_media WHERE id = $1", [mediaId]);
  if (!rows[0]) throw httpError(404, "media not found");
  const row = rows[0];
  const toStatus = { approve: "approved", reject: "rejected", hide: "hidden" }[action];
  if (!toStatus) throw httpError(400, "action must be approve, reject or hide");
  // Clear any existing approved cover BEFORE approving a cover-intent item,
  // otherwise the one-approved-cover partial index rejects the transition.
  if (toStatus === "approved" && row.is_cover) {
    await pool.query("UPDATE place_media SET is_cover = false WHERE feature_id = $1 AND status = 'approved' AND id <> $2", [row.feature_id, mediaId]);
  }
  await pool.query("UPDATE place_media SET status = $1, moderation_note = $2, moderated_by = $3, moderated_at = now() WHERE id = $4", [toStatus, note, req.user.id, mediaId]);
  if (toStatus === "approved" && row.is_cover) {
    await ensureProfile(row.feature_id, req.user.id);
    await pool.query("UPDATE place_profiles SET cover_media_id = $1, updated_at = now(), updated_by = $2 WHERE feature_id = $3", [mediaId, req.user.id, row.feature_id]);
  }
  if (toStatus !== "approved") {
    await pool.query("UPDATE place_profiles SET cover_media_id = NULL WHERE cover_media_id = $1", [mediaId]);
    await pool.query("UPDATE place_media SET is_cover = false WHERE id = $1", [mediaId]);
  }
  await insertModeration("media", mediaId, req.user, action, row.status, toStatus, note);
  res.json({ mediaId, status: toStatus });
}));
app.post("/api/moderation/reviews/:id", authRequired, requirePermission("moderation.access"), asyncRoute(async (req, res) => {
  const reviewId = Number(req.params.id);
  const action = String(req.body?.action || "");
  const note = cleanText(req.body?.note, 1000);
  const { rows } = await pool.query("SELECT * FROM place_reviews WHERE id = $1", [reviewId]);
  if (!rows[0]) throw httpError(404, "review not found");
  const toStatus = { approve: "published", hide: "hidden", remove: "removed" }[action];
  if (!toStatus) throw httpError(400, "action must be approve, hide or remove");
  await pool.query("UPDATE place_reviews SET status = $1, moderation_note = $2, moderated_by = $3 WHERE id = $4", [toStatus, note, req.user.id, reviewId]);
  await insertModeration("review", reviewId, req.user, action, rows[0].status, toStatus, note);
  res.json({ reviewId, status: toStatus });
}));
app.post("/api/moderation/suggested-edits/:id", authRequired, requirePermission("moderation.access"), asyncRoute(async (req, res) => {
  const editId = Number(req.params.id);
  const action = String(req.body?.action || "");
  const note = cleanText(req.body?.note, 1000);
  const { rows } = await pool.query("SELECT * FROM suggested_edits WHERE id = $1", [editId]);
  if (!rows[0]) throw httpError(404, "suggested edit not found");
  const edit = rows[0];
  if (edit.status !== "pending") throw httpError(409, "this suggestion has already been reviewed");
  if (action === "reject") {
    await pool.query("UPDATE suggested_edits SET status = 'rejected', moderation_note = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now() WHERE id = $3", [note, req.user.id, editId]);
    await insertModeration("suggested_edit", editId, req.user, "reject", edit.status, "rejected", note);
    return res.json({ suggestedEditId: editId, status: "rejected" });
  }
  if (action !== "approve") throw httpError(400, "action must be approve or reject");
  const cols = sanitizeProfileFields(edit.changes || {}, { partial: true });
  const sets = [];
  const vals = [];
  const colMap = { short_description: "short_description", full_description: "full_description", aliases: "aliases", website: "website", contact: "contact", opening_hours: "opening_hours", facilities: "facilities", accessibility: "accessibility", extra_info: "extra_info" };
  for (const [col, val] of Object.entries(colMap)) {
    if (Object.prototype.hasOwnProperty.call(cols, col)) {
      vals.push(Array.isArray(val) || (cols[col] && typeof cols[col] === "object") ? JSON.stringify(cols[col]) : cols[col]);
      sets.push(`${col} = $${vals.length}`);
    }
  }
  if (!sets.length) throw httpError(400, "suggestion contains no applicable fields");
  vals.push(req.user.id, edit.feature_id);
  await pool.query(`UPDATE place_profiles SET ${sets.join(", ")}, updated_at = now(), updated_by = $${vals.length - 1} WHERE feature_id = $${vals.length}`, vals);
  await pool.query("UPDATE suggested_edits SET status = 'approved', moderation_note = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now() WHERE id = $3", [note, req.user.id, editId]);
  await insertModeration("suggested_edit", editId, req.user, "approve", edit.status, "approved", note);
  res.json({ suggestedEditId: editId, status: "approved", appliedFields: Object.keys(cols) });
}));
app.post("/api/moderation/reports/:id", authRequired, requirePermission("moderation.access"), asyncRoute(async (req, res) => {
  const reportId = Number(req.params.id);
  const action = String(req.body?.action || "");
  const note = cleanText(req.body?.note, 1000);
  const { rows } = await pool.query("SELECT * FROM content_reports WHERE id = $1", [reportId]);
  if (!rows[0]) throw httpError(404, "report not found");
  const report = rows[0];
  if (report.status !== "open") throw httpError(409, "this report has already been handled");
  if (action === "dismiss") {
    await pool.query("UPDATE content_reports SET status = 'dismissed', reviewed_by = $1, reviewed_at = now() WHERE id = $2", [req.user.id, reportId]);
    await insertModeration("report", reportId, req.user, "dismiss", report.status, "dismissed", note);
    return res.json({ reportId, status: "dismissed" });
  }
  if (action !== "action") throw httpError(400, "action must be action or dismiss");
  if (report.target_type === "media") {
    await pool.query("UPDATE place_media SET status = 'hidden', moderation_note = $1, moderated_by = $2, moderated_at = now() WHERE id = $3", [note || `Report #${reportId} actioned`, req.user.id, Number(report.target_id)]);
    await pool.query("UPDATE place_profiles SET cover_media_id = NULL WHERE cover_media_id = $1", [Number(report.target_id)]);
  } else if (report.target_type === "review") {
    await pool.query("UPDATE place_reviews SET status = 'removed', moderation_note = $1, moderated_by = $2 WHERE id = $3", [note || `Report #${reportId} actioned`, req.user.id, Number(report.target_id)]);
  }
  await pool.query("UPDATE content_reports SET status = 'actioned', reviewed_by = $1, reviewed_at = now() WHERE id = $2", [req.user.id, reportId]);
  await insertModeration("report", reportId, req.user, "action", report.status, "actioned", note);
  res.json({ reportId, status: "actioned" });
}));

app.use(nextErrorHandler);

// Last-resort guard: a rejected promise in any handler must never kill the process.
process.on("unhandledRejection", (err) => {
  console.error("unhandledRejection:", err && err.message ? err.message : err);
});

// ---------- boot ----------
async function boot() {
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      await pool.query("SELECT 1");
      break;
    } catch (e) {
      if (attempt === 10) throw e;
      console.warn(`waiting for database (${attempt}/10): ${e.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await migrate();
  app.listen(PORT, () => console.log(`UNILORIN Maps API listening on :${PORT}`));
}
boot().catch((e) => {
  console.error("boot failed:", e);
  process.exit(1);
});

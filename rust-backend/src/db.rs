use anyhow::Context;
use sqlx::postgres::{PgPool, PgPoolOptions};
use sqlx::Connection;
use std::time::Duration;

/// All tables mirror the Node backend's `migrate()` definitions exactly
/// (idempotent CREATE TABLE IF NOT EXISTS), including the community domain
/// tables (place_profiles, place_media, place_submissions, place_ratings,
/// place_reviews, helpful_votes, suggested_edits, content_reports,
/// moderation_records). The Rust service must never invent divergent
/// shapes for shared tables, and must be able to migrate a fresh database
/// on its own (e.g. the Render+Neon production deployment, where the Node
/// API never runs).
const MIGRATION: &str = r#"
CREATE EXTENSION IF NOT EXISTS postgis;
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
ALTER TABLE features
  ADD COLUMN IF NOT EXISTS geom geometry(Geometry, 4326)
  GENERATED ALWAYS AS (ST_SetSRID(ST_GeomFromGeoJSON(geometry::text), 4326)) STORED;
CREATE INDEX IF NOT EXISTS features_geom_gist ON features USING GiST (geom);
CREATE INDEX IF NOT EXISTS features_published_kind_idx ON features (publish_state, kind, id);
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
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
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
ALTER TABLE place_profiles ADD COLUMN IF NOT EXISTS cover_media_id INT REFERENCES place_media(id) ON DELETE SET NULL;
"#;

pub async fn connect(database_url: &str) -> anyhow::Result<PgPool> {
    for attempt in 1..=10 {
        let pool = PgPoolOptions::new()
            .max_connections(10)
            // Keep two warm connections so a request after idle does not pay
            // a fresh TLS + TCP handshake to the database (~200 ms RTT each).
            .min_connections(2)
            // sqlx defaults to a ping round-trip before EVERY acquire; against
            // a remote Neon DB one RTT is ~200 ms, so that health check doubled
            // the cost of every single query. Only ping connections that have
            // actually been idle long enough to be stale (Neon suspends or
            // closes idle sockets). Active connections skip it entirely.
            .test_before_acquire(false)
            .before_acquire(|conn, meta| {
                Box::pin(async move {
                    if meta.idle_for.as_secs() > 60 {
                        conn.ping().await?;
                    }
                    Ok(true)
                })
            })
            .acquire_timeout(Duration::from_secs(10))
            .connect(database_url)
            .await;
        match pool {
            Ok(p) => return Ok(p),
            Err(e) => {
                if attempt == 10 {
                    return Err(e).context("database connection failed after retries");
                }
                tracing::warn!("waiting for database ({attempt}/10): {e}");
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        }
    }
    unreachable!()
}

pub async fn migrate(pool: &PgPool) -> anyhow::Result<()> {
    sqlx::raw_sql(MIGRATION)
        .execute(pool)
        .await
        .context("core schema migration failed")?;
    Ok(())
}

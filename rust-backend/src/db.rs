use anyhow::Context;
use sqlx::postgres::{PgPool, PgPoolOptions};
use std::time::Duration;

/// Core tables mirror the Node backend's `migrate()` definitions exactly
/// (idempotent CREATE TABLE IF NOT EXISTS). The Rust service must never
/// invent divergent shapes for shared tables; newer domain tables owned by
/// the Node API (place_profiles, place_media, reviews, moderation, …) are
/// created by Node and intentionally not redefined here.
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
"#;

pub async fn connect(database_url: &str) -> anyhow::Result<PgPool> {
    for attempt in 1..=10 {
        let pool = PgPoolOptions::new()
            .max_connections(10)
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

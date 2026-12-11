-- 0002: PostGIS geometry column + spatial index for `features`
-- Additive and reversible. The JSONB `geometry` column remains the API
-- payload of record; `geom` is derived from it (SRID 4326) purely so
-- spatial predicates can use a GiST index instead of casting per row.
-- Pre-flight (2026-12-11): 83 rows, 0 invalid geometries.
-- Rollback: 0002_rollback.sql (drops index + column; Node/Rust payload
-- queries never read `geom` until the Rust bbox endpoint is switched).

ALTER TABLE features
  ADD COLUMN IF NOT EXISTS geom geometry(Geometry, 4326)
  GENERATED ALWAYS AS (ST_SetSRID(ST_GeomFromGeoJSON(geometry::text), 4326)) STORED;

CREATE INDEX IF NOT EXISTS features_geom_gist
  ON features USING GiST (geom);

CREATE INDEX IF NOT EXISTS features_published_kind_idx
  ON features (publish_state, kind, id);

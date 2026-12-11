-- Rollback for 0002: removes only what 0002 added.
-- Safe at any time: no application query depends on the indexes, and the
-- Rust bbox endpoint must be switched back to the JSONB cast first/concurrently
-- if it has been migrated to `geom`.
DROP INDEX IF EXISTS features_geom_gist;
DROP INDEX IF EXISTS features_published_kind_idx;
ALTER TABLE features DROP COLUMN IF EXISTS geom;

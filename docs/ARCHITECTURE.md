# UNILORIN Maps — Architecture Audit & Rust Migration Plan

Date: 2026-12-11 · Status: Phase 1 (audit) + Phase 2 (Rust skeleton) +
Phase 3 (DB/migrations infra) + Phase 4 (first real module:_places read API)
implemented non-destructively. The Node backend remains fully operational.

## 1. Existing architecture

| Layer | Reality |
|---|---|
| Frontend | **Vanilla TypeScript** (not React) + Vite, imperative DOM in `src/application.ts` (~12,700 lines and growing), modular `src/core/registry` + `src/modules/*` (campus-models Three.js viewer, building-models, campus-status, geo-sync, geometry-engine), CSS design tokens in `src/style.css`. MapLibre GL renderer — **never to be replaced**. |
| Backend | Node 20 + Express (`server/src/index.js`, single-file API ~large) in Docker (`docker-compose.yml` service `api`, port 8787). |
| Database | PostgreSQL with PostGIS image (`postgis/postgis:16-3.4`, host port 5433), volume `unilorin-pgdata`. Schema is created by idempotent `CREATE TABLE IF NOT EXISTS` in Node `migrate()` — there are no migration files yet (Rust `migrate()` mirrors them; see §5). |
| Routing | Self-hosted OSRM containers (`osrm-foot` :5001, `osrm-car` :5000) built from a campus-bbox OSM extract; app falls back to public OSRM demos. |
| Tiles/imagery | OpenFreeMap Liberty (vector), Esri World Imagery (key via `VITE_ARCGIS_KEY`, browser-restricted), Stadia Alidade Satellite imagery-only raster (domain auth, or `VITE_STADIA_API_KEY` fallback), AWS Terrain Tiles DEM. |
| Auth | Backend accounts (bcrypt + JWT, roles viewer<editor<reviewer<administrator) **and** external OAuth (Google/Discord/Microsoft) with encrypted token storage. Map Studio enforces roles client- and server-side. |
| Secrets | `.env` (backend creds incl. Google OAuth secret from the downloaded client JSON) and `.env.local` (frontend env incl. ArcGIS key) exist locally and are **gitignored** (`git ls-files` shows only `.env.example` files tracked). No secrets found in tracked files. `dist/`, `node_modules/` ignored. |

## 2. Endpoint inventory (Node API, port 8787)

- Auth/users: `POST /api/auth/register|login`, `GET /api/auth/me`, `PATCH /api/admin/users/:id/role`
- Public data: `GET /api/public/features`, `GET /api/health`
- Studio: `GET/POST /api/studio/features(+bulk)`, `DELETE /api/studio/features/:id`, `POST /api/studio/publish|rollback`, `GET /api/studio/versions`
- Places domain (grown recently): profiles, media (+cover/helpful), ratings, reviews (+helpful), suggested edits, contributions/me, place-submissions (+moderate), moderation queue/reports/reviews/media/suggested-edits, content-reports, `GET /api/geo/elevation`
- Integrations: catalog, connections CRUD, OAuth connect/handoff/callback/test/sync/sync-history, router extract + rebuild-script, elevation proxy (`GET /api/geo/elevation`). (A former Google Maps Platform test endpoint was removed; geocoding/routing/elevation are open services configured in the frontend.)
- Audit: `GET /api/audit`

## 3. Database schema (existing tables)

Core: `users`, `features` (GeoJSON JSONB + publish_state), `versions`,
`audit_log`, `integration_connections`, `oauth_states`, `oauth_handoffs`,
`integration_syncs`. Domain (recent): `place_profiles`, `place_media`,
`place_submissions`, `place_ratings`, `place_reviews`, `helpful_votes`,
`suggested_edits`, `content_reports`, `moderation_records`.

## 4. Integrations (actual state)

- **Google Account + Drive**: OAuth client credentials are present in the
  local backend env (presence verified; connection state is per-user and
  re-verified on demand in Settings → App Integrations). The `drive.file`
  scope lists app-created files only. Photos remains restricted-scope
  (Picker-only until Google verifies the app).
- **Discord / Microsoft**: OAuth engine implemented; no client credentials
  are configured in the local env at audit time, so their cards honestly
  show *Awaiting configuration*.
- **Google Maps Platform**: removed. Geocoding (Photon), discovery
  (Overpass/OSM), routing (OSRM; Valhalla optional) and elevation
  (OpenTopoData via the backend proxy) are open services configured in
  Settings → Open Geospatial Services.
- **Esri**: browser-restricted key in frontend env, tile-verified.
- **OSRM/OSM**: local containers + public APIs, health-checked from Settings→Developer.

## 5. Must remain untouched during migration

MapLibre renderer & styles, Esri/AWS tile wiring, the TypeScript frontend
and Map Studio UI, OSRM containers and their data, the Node API (until a
Rust module passes parity tests), all existing tables/records, `.env*` files,
and every working OAuth flow.

## 6. Migration risks

- **Dual-runtime divergence** — mitigated by making Rust read-only first and
  sharing the same tables; write cutover happens module-by-module.
- **Schema drift** — Node `migrate()` and Rust `migrate()` both use
  `IF NOT EXISTS` with identical definitions for core tables; Rust must not
  create divergent shapes. (PostGIS spatial column is a later, additive step.)
- **Compile/build weight** — sqlx/axum builds are slow on first run; Docker
  layer caching keeps rebuilds incremental.
- **Auth parity** — JWTs are HS256 with the same secret env var, so tokens
  minted by Node verify on Rust endpoints (and vice versa) during transition.

## 7. Proposed Rust architecture (implemented skeleton)

> The Rust skeleton below is a local, experimental migration aid. It is
> not part of the Docker Compose runtime (`docker-compose.yml` runs only
> the Node API + PostgreSQL), and the Node backend remains the production
> implementation until a module passes parity checks.

```
rust-backend/
  Cargo.toml / Dockerfile
  src/
    main.rs       — bootstrap: tracing, config, pool, migrate, router, serve
    config.rs     — env-based configuration (no hard-coded secrets)
    db.rs         — PgPool + idempotent schema mirror of the Node core tables
    geometry.rs   — GeoJSON validation + centroid/bbox via the `geo` crate (+ unit tests)
    routes/
      mod.rs
      health.rs   — GET /health (DB liveness)
      places.rs   — GET /api/public/features, GET /api/places?bbox=…, GET /api/places/:id
```

Stack: Axum 0.8 · Tokio · Serde · SQLx (Postgres, rustls) · Tower-HTTP
(CORS/trace) · tracing · `geo` crate for geometry ops.

## 8. Phased plan & status

| Phase | Scope | Status |
|---|---|---|
| 1 | Audit + this document | ✅ |
| 2 | Rust skeleton + `/health`, Docker service on :8788 alongside Node :8787 | ✅ |
| 3 | DB connection + idempotent schema mirror (core tables) | ✅ |
| 4 | Places read API: public GeoJSON feed (contract-identical), PostGIS bbox search, single-place fetch, geometry module + tests | ✅ |
| 5 | Geometry engine hardening (splitting/merging/snapping server-side) + Studio write endpoints (upsert/publish/rollback with role checks) | ✅ writes/auth parity done (13/13 contract tests vs Node, shared DB); snapping/splitting/merging server ops remain for the Studio-sync phase |
| 6 | Roads/buildings domain endpoints + spatial queries | ✅ kind-filtered places API (`?kind=`, PostGIS bbox) parity-tested |
| 7 | Auth parity (register/login/me/role admin) on Rust, JWT-compatible | ✅ bcrypt + HS256 parity (Node tokens verify on Rust and vice versa); Studio sync/publish cut over to Rust via `VITE_STUDIO_API_URL`, accounts/integrations still on Node |
| 8 | Reviews/ratings/media/submissions/moderation ports | ✅ reads + writes done: ratings, reviews, helpful, media cover/delete/content, **media upload** (multipart + magic-byte sniffing into shared MEDIA_DIR), place submissions lifecycle + publish-to-features with version snapshot, suggested edits (approve applies to profile), content reports, moderation queue/actions — 30/30 cross-backend parity tests vs Node on the shared DB. Frontend community calls still target Node until Phase 10 cutover |
| 9 | Integrations (OAuth engine, router pack) + background sync jobs | ✅ OAuth engine ported (catalog, handoff/connect/callback PKCE, encrypted tokens AES-256-GCM byte-compatible with Node, test/disconnect/revoke, Drive/Calendar/OneDrive sync + history), router rebuild pack (script + OSM extract merge), admin audit endpoint — 36/36 cross-backend parity tests. Google Maps Platform stays removed (open services). Frontend integrations calls still target Node until Phase 10 cutover; note Rust PUBLIC_API_URL defaults to :8788 so a 8788 callback URI must be registered in Google Console before browser cutover |
| 10 | Performance comparison, security audit, Node retirement per-module | ✅ **Cut over**: last gaps ported (`/api/geo/elevation` proxy with throttle+cache, `/api/health` alias, per-IP auth rate limiting 30/min); `Cargo.lock` committed, builder image digest-pinned, `--locked` builds; frontend `VITE_API_URL` flipped to Rust :8788 (verified in served bundle), pre-cutover `pg_dump` taken, smoke green (health, 83-feature feed parity, Rust admin login/me, catalog, elevation, admin stats, 429 rate-limit live-fire). Node `api` service retired 2026-12-12 at owner's direction: removed from `docker-compose.yml`, container deleted, rust-api remapped to host :8787 (its `PUBLIC_API_URL` already defaults there, so the registered Google redirect URI works unchanged); `server/` code remains in-repo and rollback = restore the service definition from git history. See `PHASE10_AUDIT.md` |

Cutover rule per module: contract tests against both implementations, then
flip `VITE_API_URL` (or compose routing) endpoint-by-endpoint. Node is only
retired last, after parity is proven — never deleted first.

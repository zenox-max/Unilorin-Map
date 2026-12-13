# UNILORIN Maps — Architecture Audit

**Date:** 2026-12-11 · **Scope:** evidence from inspecting the actual code,
configuration and datasets (not README claims). Companion documents:
[`TARGET_ARCHITECTURE.md`](TARGET_ARCHITECTURE.md),
[`MIGRATION_PLAN.md`](MIGRATION_PLAN.md).

## 0. Locations verified before anything else

| Location | State |
|---|---|
| `C:\Users\LENOVO\unilorin-map` | **Active repository** (Git repo, branch `main`, pushed to `zenox-max/Unilorin-Map`). All work happens here. |
| `C:\Users\LENOVO\Desktop\Projects\unilorin-map` | **Stale snapshot** (2026-12-10 17:20, no `.git`, no `server/`, older `package.json`). Do not work here — editing it would diverge from the real project. Recommend archiving/deleting it deliberately later. |
| `Desktop\Archives\unilorin-map.zip` | Present. Never touched. |
| `Desktop\Data\unilorin_survey_2026-12-10.geojson` | Present, SHA-256 `04a6b591a7c8744b…` — **byte-identical** to the repo copy in `public/`. Original never modified. |
| `Desktop\Config\` (OAuth secret) | Exists. **Deliberately not read, copied or printed** during this audit. |
| Rust toolchain | **Not installed** on this machine (no `cargo`/`rustc`, no `~/.cargo`). Rust builds/tests run via Docker (`rust:1-slim`), whose build stage executes `cargo test --release`. |

Git state at audit time: branch `main` only; recent commits `154ffd3`
(initial), `cb009ef`, `b6e0d0c`; working tree had unrelated in-progress
changes (`src/application.ts`, `docker-compose.yml` adding the `rust-api`
service, untracked `rust-backend/` and `docs/`) — all treated as user work
and preserved.

## 1. Frontend (as found)

- **Stack:** vanilla TypeScript + Vite 8 — **not React** (spec's "React if
  confirmed" is not confirmed). `package.json` deps: `maplibre-gl` 6.20,
  `three` 0.187 only.
- **Monolith risk:** `src/application.ts` is a single **12,752-line /
  688 KB** file containing the map, search, places, directions HUD, Studio,
  settings, community UI and API client. `src/style.css` is 1,902 lines.
  Partial modularisation exists (`src/modules/{building-models,campus-models,campus-status,geo-sync,geometry-engine}`,
  `src/core/registry/*`, `src/integrations.ts`), and the 3D building editor
  (`building-models/editor.ts`) is a genuine Three.js workspace
  (OrbitControls, GLB/GLTF attach is in-memory preview only).
- **Rendering:** MapLibre GL (worker via `?url`) with OpenFreeMap vector
  basemap, Esri World Imagery, AWS terrain; GeoJSON sources for places,
  buildings, survey paths, routes. 3D = MapLibre pitch/extrusion plus the
  Three.js editor. No Google Maps anywhere — by design.
- **Data use:** static `public/*.geojson` fetched over HTTP; live OSM places
  fetched from the campus bbox, deduplicated, cached in `localStorage`
  (30 days); saved places/drafts/path edits also in `localStorage` with
  GeoJSON export/import (the offline/local mode).
- **API coupling:** single `API_URL` from `VITE_API_URL`
  (`application.ts:6037`); unset ⇒ local mode with honest toasts. JWT is
  stored in `localStorage` (`STUDIO_TOKEN_KEY`, lines 1905/6044/6181).
- **Build baseline:** `npm run build` (`tsc && vite build`) → `dist/`
  = 22 files, **8.2 MB** (dominated by copied GeoJSON, see §5).

## 2. Backend (Node, as found) — target of migration

- **Stack:** single-file Express app, `server/src/index.js` (**1,946 lines**),
  `pg` driver, `bcryptjs`, `jsonwebtoken`, `multer`. ~55 routes.
- **Auth:** email/password register/login with bcrypt(10), JWT bearer tokens
  (7-day expiry, claims `sub/email/role`), role hierarchy
  `viewer < editor < reviewer < administrator` enforced by `requireRole()`
  on mutating routes, in-memory per-IP rate limit on auth endpoints
  (30/min). First-run bootstrap: the first administrator may be created via
  registration only when no administrator exists or the caller is an admin
  (lines 402–414); otherwise a seeded admin is created at boot.
- **Database:** PostgreSQL **16 + PostGIS 3.4** image via Docker Compose,
  but geometry is stored as **JSONB only** — no `geometry` columns, no GiST
  indexes. 17 tables are created by idempotent `CREATE TABLE IF NOT EXISTS`
  in `migrate()` (lines 131–343): `users`, `features`, `versions`,
  `integration_connections`, `oauth_handoffs`, `integration_syncs`,
  `oauth_states`, `audit_log`, plus community tables
  (`place_profiles`, `place_media`, `place_submissions`, `place_ratings`,
  `place_reviews`, `helpful_votes`, `suggested_edits`, `content_reports`,
  `moderation_records`). `features(id TEXT PK, kind, geometry JSONB,
  properties JSONB, source, osm_way_id, publish_state, author_id, …)`.
- **Studio pipeline (Node):** `POST /api/studio/features(/bulk)` upserts with
  `validateFeature()` + verification clamping by role; publish creates
  version snapshots + audit rows; rollback is administrator-only in the
  server flow. Router rebuild pack (fresh OSM extract with published
  roads/paths injected as OSM ways + rebuild script) is generated server-side.
- **Community/media:** place profiles keyed by stable feature id; media via
  Multer disk storage with **magic-byte validation**, env-sized limits
  (15 MB images / 100 MB video defaults), random filenames on a Docker
  volume, pending media private until moderated; browser re-encodes photos
  (strips EXIF) and renders video posters client-side. Ratings one-per-user;
  reviews/suggested-edits/reports enter moderation; only administrators
  publish.
- **Integrations:** generic OAuth engine (Google incl. Drive/Calendar/Photos
  scopes, Discord `identify`, Microsoft OneDrive/User.Read) with PKCE/state/
  nonce, server-side token exchange, **AES-256-GCM** encrypted token storage
  keyed by `INTEGRATION_ENC_KEY`; elevation proxy (`/api/geo/elevation`)
  validates coordinates, rate-limits (120/min/IP), throttles upstream to
  ~1/s and caches 30 days. Google *Account* OAuth is correctly kept distinct
  from any maps service.
- **No background jobs** exist; long work (upstream throttle) is inline.

## 3. Routing & external services

OSRM (foot first, car fallback, public demos or self-hosted via
`VITE_OSRM_*_URL`) is the only active router; Valhalla is documented as
evaluated-but-not-active. Photon (geocoding), OSM API/Overpass (live places)
and OpenTopoData (elevation) are optional external calls from the browser or
the Node proxy. Service health is only reported *Connected* after a real
check (Settings → Open Geospatial Services).

## 4. Map Studio (as found)

Frontend editor over the same datasets (tools: select/place/building/road/
footpath/edit-vertices/delete, snapping, inspector, layers/features,
validation incl. ≤25 m connectivity warnings, autosave drafts in
`localStorage`, undo/redo, publish merging into live datasets). Two
publication paths exist and must stay consistent in migration:
**local mode** (browser-only, GeoJSON export) and **server mode**
(backend-authoritative after sign-in; local draft pushed first, never
discarded). Server roles are enforced server-side; the client-side role
switcher is local-mode only.

## 5. Geographic datasets (measured)

All files are GeoJSON FeatureCollections, WGS84 lon/lat (no `crs` member —
RFC 7946 default), zero out-of-range coordinates, no silent CRS mixing.
Campus extent ≈ lng 4.62–4.70, lat 8.44–8.51.

| File | Features | Geometry | Notes |
|---|---|---|---|
| `public/places.geojson` | 66 | 61 Polygon, 2 MultiPolygon, 3 Point | surveyed places; stable `properties.id` (`uil-main-*`), unique; `levels`/`height_m` largely present |
| `public/campus_buildings.geojson` | 1,531 | Polygon | `properties.id` unique; Overture-derived with confidence flags |
| `public/context_buildings.geojson` | 94 | Polygon | OSM-sourced context footprints |
| `data/overture_buildings.geojson` (moved from `public/` 2026-12-12) | 8,728 | Polygon | **4.7 MB**, top-level `id`s; raw source for `campus_buildings.geojson`, never fetched by the app; retained in `data/` for provenance (see `data/README.md`) and no longer shipped in `dist/` |
| `public/unilorin_survey_2026-12-09.geojson` | 13 | Point | provenance props: `method`, `accuracy_m`, `collected_at` |
| `public/unilorin_survey_2026-12-10.geojson` | 16 | Point | identical copy of Desktop original (hash-verified) |

**ID inconsistency to normalise at ingestion:** most datasets carry the stable
id in `properties.id`; Overture uses top-level `id`; the DB already
normalises into `features.id`. JSON-parse baseline (Python, this machine):
Overture 4.7 MB ≈ 109 ms — payload *transfer/parse in the browser* is the
real cost, to be benchmarked in Phase 9.

## 6. Tests & build (as found)

- Standalone Node/Playwright check scripts at repo root
  (`tests/manual/navigation-test.mjs`, `tests/manual/geo-sync-test.mjs`, `tests/manual/geo-sync-review-test.mjs`,
  `tests/manual/place-community-test.mjs`, `tests/manual/place-community-api-test.mjs`,
  `tests/manual/studio-id-test.mjs`, `tests/manual/studio-overhaul-test.mjs`, `tests/manual/open-geo-test.mjs`):
  they assume a dev server at `http://127.0.0.1:5173` (hard-coded BASE) and,
  for API checks, a running backend.
- `playwright.config.ts` is **stale/vestigial**: its `testDir: ./src` contains
  no spec files and its `baseURL` is `localhost:3000`, which matches nothing.
  No CI workflow exists (`.github/` absent); no build/test badge claims
  should be made.

## 7. Security review (Node backend + frontend)

| # | Finding | Severity |
|---|---|---|
| S1 | `JWT_SECRET` falls back to a hard-coded dev default if env is missing (`index.js:30`; seeded admin password likewise, line 348) | **High if deployed as-is** — env is set in Compose today; must fail closed in Rust |
| S2 | JWT (7-day) stored in `localStorage` — readable by any XSS | Medium — accepted local-mode tradeoff; evaluate httpOnly cookies in Phase 7 |
| S3 | `CORS_ORIGIN` defaults to `*` (reflective) | Medium in prod; frontend uses bearer tokens, not cookies |
| S4 | Auth rate limit is in-memory per process (resets on restart, not shared) | Low–Medium |
| S5 | Error messages (`e.message`) returned by `/api/health` | Low — information disclosure (Rust skeleton initially copied this; fixed) |
| S6 | No security-headers middleware (helmet) | Low |
| ✅ | Passwords bcrypt-hashed; role checks on mutating routes; SQL is parameterised (`$n` binds); media magic-byte validation + private pending media; secrets git-ignored (`.env*` rules added during repo setup); OAuth tokens AES-256-GCM at rest; elevation proxy input-validated + throttled | — |

## 8. Performance baseline (measured where stated; rest = to-measure)

- `dist/` 8.2 MB / 22 files; Overture GeoJSON alone 4.7 MB shipped to every
  visitor. **Measured parse (Python): 109 ms.**
- `GET /api/public/features` is unbounded (all published rows) on Node — and
  currently identical on the Rust read slice. 84 published features in the
  shared dev database at audit time (identical count from both APIs).
- PostGIS is installed but unused for storage: the Rust bbox endpoint casts
  JSONB→geometry per row (`ST_GeomFromGeoJSON(geometry::text)`), i.e. a
  sequential scan — correct results, no GiST index benefit yet.
- **Not yet measured** (Phase 9 protocol in the migration plan): API latency
  p50/p95, DB query times, GeoJSON load time in-browser, Studio publish
  latency, memory. No performance claims are made from this audit.

## 9. Existing Rust skeleton (found untracked, audited as-is)

`rust-backend/` (Axum 0.8, Tokio, SQLx 0.8/Postgres, `geo` 0.29,
tower-http 0.6) already contained: config from env, pooled DB connection
with retry, idempotent core-schema mirroring the 8 Node core tables
exactly, read-only places routes (`/api/public/features`, `/api/places`
with PostGIS bbox + pagination, `/api/places/{id}`), a `geo`-crate geometry
validator with 6 unit tests, and a multi-stage Dockerfile — plus a
`rust-api` service already added to `docker-compose.yml` (port 8788,
sharing the Node database). Defects found and fixed in Phase 1 (§11):
it **did not compile** (`Point::new` misuse in `geometry.rs:46`), liveness
and readiness were conflated in one DB-backed `/health`, DB error strings
leaked to clients, and there was no graceful shutdown, request timeout,
`Cargo.lock`, local toolchain, or run documentation.

## 10. Duplication & technical debt

1. **Geometry validation ×3:** frontend (TS), Node `validateFeature`
   (accepts only Point/LineString/Polygon/MultiPolygon, checks only the
   first polygon ring's length), Rust `geometry.rs` (broader types +
   closure/range checks). Migration must designate one server-side source
   of truth and test all three against shared fixtures during parity.
2. **Dual Studio publication paths** (localStorage vs server) — intentional
   offline design, but the merge/push logic is the riskiest regression area.
3. **Frontend monolith** (12.7k-line `application.ts`) — any API-contract
   change touches one giant file; mitigate with contract tests, not by
   rewriting the frontend in this programme.
4. **Mixed ID placement** in source GeoJSON (`properties.id` vs top-level).
5. **Stale artefacts:** `playwright.config.ts`, the older Vite-template
   `src/assets/hero.png`, and the stale `Desktop\Projects\` snapshot.
6. **Floating builds:** Rust base image `rust:1-slim` (unpinned) and no
   committed `Cargo.lock` → non-reproducible builds.

## 11. Phase 1 outcome (this audit's implementation step)

Completed in `rust-backend/` only (existing app untouched; service stays
isolated on :8788):

- Fixed the `geometry.rs` compile error.
- Split probes: `/health` = liveness (no DB), `/ready` = readiness (DB),
  with sanitised error responses (detail logged via `tracing` only).
- Graceful shutdown on SIGINT/SIGTERM; 30 s request timeout
  (`TimeoutLayer`); permissive-CORS warning; sanitised 500s in places routes.
- Added `rust-backend/{.gitignore,.dockerignore,README.md}`.

**Evidence:** `docker build ./rust-backend` → `cargo test --release`
**6 passed / 0 failed**, image built. Live smoke test (`docker compose up -d
db rust-api`): `/health` 200, `/ready` 200 (`db:true`), `/api/public/features`
200 with **84 features = Node's 84** from the same DB, bbox search 200,
bad bbox 400, missing place 404, single-place fetch returns
*University Library*. Frontend was not repointed; Node remains authoritative
for all writes.

## 12. Current-state diagram

```mermaid
flowchart TB
  subgraph Browser["Browser — Vite + TypeScript (application.ts monolith)"]
    ML["MapLibre GL map<br/>2D / satellite / terrain / 3D"]
    ST["Map Studio (local drafts)"]
    NP["Navigation HUD (OSRM client-side)"]
  end
  DS[("public/*.geojson<br/>places · buildings · surveys")]
  EXT["Esri · OpenFreeMap · AWS Terrain<br/>OSM API · Photon · OpenTopoData"]
  subgraph Node["Node API :8787 (server/)"]
    EX["Express — 17 tables, JSONB geometry<br/>JWT auth · media · OAuth vault"]
  end
  subgraph Rust["Rust API :8788 (rust-backend/)"]
    AX["Axum read-only places slice<br/>PostGIS bbox over JSONB cast"]
  end
  DB[("PostgreSQL 16 + PostGIS 3.4<br/>shared volume")]
  Browser -.-> DS
  ML -.-> EXT
  NP -.-> OSRM["OSRM foot/car<br/>(demo or self-hosted)"]
  ST -. "VITE_API_URL unset = local mode" .-> EX
  EX <--> DB
  AX <--> DB
```

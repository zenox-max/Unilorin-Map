# UNILORIN Maps — Target Architecture

Companion to [`AUDIT.md`](AUDIT.md) (evidence) and
[`MIGRATION_PLAN.md`](MIGRATION_PLAN.md) (phased path). Guiding rule:
**evolve, don't rewrite.** Rust takes over backend responsibilities where it
earns its keep; the TypeScript frontend, MapLibre rendering, Three.js 3D,
OSRM routing and the existing datasets/workflows stay.

## Principles

1. **Modular monolith** — one deployable Rust service (plus the existing
   frontend and Postgres). No microservices without a measured need.
2. **One database, additive migrations** — PostgreSQL/PostGIS is already the
   store; schema changes are additive and reversible, and Node + Rust can
   share tables during migration (as the read slice already proves).
3. **Contract-first parity** — a Rust endpoint replaces a Node endpoint only
   after response-contract tests pass against the same database.
4. **PostGIS for storage-side spatial work, `geo` for in-process work** —
   don't reimplement what the database already does well.
5. **Secrets fail closed** — production config refuses well-known defaults;
   credentials never reach the frontend or logs.
6. **Benchmark before optimising** (incl. the WebAssembly question).

## System target

```mermaid
flowchart LR
  subgraph Browser["Browser — existing TypeScript/Vite app (unchanged UI)"]
    ML["MapLibre 2D/satellite/terrain<br/>Three.js 3D + Studio editor"]
    CFG["VITE_API_URL → Rust API<br/>(switched per phase, rollback = env)"]
  end
  subgraph Rust["Rust modular monolith (rust-backend/)"]
    R1["Places · Buildings · Roads"]
    R2["Geometry engine (geo crate)"]
    R3["Studio publish pipeline"]
    R4["AuthN/AuthZ · Users"]
    R5["Reviews · Ratings · Media"]
    R6["Integrations vault · Elevation proxy"]
    R7["Jobs (in-process Tokio tasks)"]
  end
  DB[("PostgreSQL + PostGIS<br/>geometry columns + GiST")]
  OSRM["OSRM (client-side, unchanged)"]
  ML --> CFG
  CFG --> R1 & R2 & R3 & R4 & R5 & R6
  R1 & R2 & R3 & R5 --> DB
  R7 --> DB
  ML -.-> OSRM
```

## Frontend (retained)

The audit confirmed a **vanilla TypeScript** app (no React), so the target
keeps it exactly as-is: MapLibre rendering, search/places/directions UI,
navigation HUD, Map Studio interactions, place profiles, contribution
wizards, settings/integrations UI and the local-mode offline behaviour.
Frontend changes are limited to endpoint compatibility while APIs migrate
behind the same `VITE_API_URL` contract. No visual-identity changes.

## Rust backend — module map

One Cargo package today (`unilorin-maps-rust`); split into workspace crates
(`api`, `domain`, `geometry`, `db`) only when module count justifies it —
module folders below come first, crate splits later.

| Module | Responsibility | Phase |
|---|---|---|
| `config` | Env config; fail-closed secrets; feature flags per route group | 1 ✅ |
| `health/ready`, `observability` | Liveness/readiness probes, `tracing` spans, structured logs, (later) metrics | 1 ✅ |
| `db` | SQLx pool, migrations (versioned, reversible), transactions | 1–2 |
| `places` | Read slice shipped; writes + validation + categories next | 3 |
| `geometry` | `geo`-crate GeoJSON ⇄ geometry, validation, centroid/bbox, simplification hooks | 4 |
| `studio` | Draft/publish pipeline, revisions, conflict detection, router-pack parity | 5 |
| `roads`, `buildings` | Entity workflows on the shared `features` store, connectivity checks | 6 |
| `auth`/`users` | JWT contract-compatible auth, bcrypt verification against existing hashes, roles | 7 |
| `reviews`, `ratings`, `media` | Community tables, moderation lifecycle, media validation + thumbnails | 7 |
| `integrations` | OAuth vault (AES-256-GCM format-compatible), elevation proxy | 7–8 |
| `routing` | Server-side routing helpers only if needed; OSRM stays client-side | 8 |
| `jobs` | In-process Tokio workers (thumbnails, cache warmers) — no queue infra yet | 7+ |

Cross-cutting: `tower-http` layers (CORS allow-list, trace, 30 s timeout,
compression when benchmarks justify), a single `AppError` type mapping to
the Node API's `{"error": "..."}` shape, and request validation via
`serde` + explicit checks (mirroring `validateFeature` semantics, then
extending them deliberately — see geometry below).

## Database target (PostgreSQL/PostGIS)

Keep every existing table and row. Phase 2 adds, additively and reversibly:

```sql
-- generated spatial column + index (rollback: DROP INDEX / DROP COLUMN)
ALTER TABLE features
  ADD COLUMN geom geometry(Geometry, 4326)
  GENERATED ALWAYS AS (ST_SetSRID(ST_GeomFromGeoJSON(geometry::text), 4326)) STORED;
CREATE INDEX features_geom_gist ON features USING GiST (geom);
CREATE INDEX features_published_kind_idx ON features (publish_state, kind, id);
```

Then bbox/proximity queries use `ST_Intersects(geom, envelope)` with the
GiST index instead of per-row casts. JSONB `geometry`/`properties` remain
the API payload of record during migration (no big-bang normalisation);
`osm_way_id`, `publish_state`, `author_id` already exist as columns.
Geography-vs-geometry: campus-scale work in 4326 geometry is fine for
intersections/envelopes; metre distances use `geography` casts or the
existing haversine where already accepted — chosen per query, documented,
never silently mixed.

## Geometry & spatial engine

- **In-process (`geo` crate):** GeoJSON conversion for Point, MultiPoint,
  LineString, MultiLineString, Polygon, MultiPolygon **and
  GeometryCollection** (the skeleton currently returns `None` for
  collections — extend in Phase 4), validation (ranges, ring closure for
  *all* rings, minimum positions), centroid, bbox, and later simplification
  and topology helpers (`geo` BooleanOps requires `geo` features — enable
  deliberately, benchmark first).
- **In-database (PostGIS):** `ST_IsValid`, intersections, envelopes,
  connectivity (`ST_Touches`/endpoint distance), and publish-time topology
  checks — authoritative at write time.
- **Coordinates:** always WGS84 lon/lat as stored; distances that need
  metres are computed geodesically (PostGIS `geography` or haversine), never
  as Cartesian degrees. No reprojection is introduced without an explicit
  requirement.
- **Consolidation:** the three validators (TS frontend, Node, Rust) converge
  to *Rust server-side + PostGIS* as the publish gate; the frontend keeps
  fast client-side checks purely for UX. Shared fixtures from the real
  datasets (places polygons, survey points, studio lines) guard parity.

## Map Studio publication pipeline (target)

```mermaid
sequenceDiagram
  participant FE as Map Studio (TS)
  participant API as Rust API
  participant VAL as Geometry (geo crate)
  participant DB as PostgreSQL/PostGIS
  FE->>API: propose edit(s) + base updated_at (auth: editor+)
  API->>API: authenticate JWT, authorize role
  API->>VAL: validate geometry + topology
  API->>DB: ST_IsValid / connectivity checks
  alt conflict or invalid
    DB-->>API: explain
    API-->>FE: 409/422 with reason (draft preserved client-side)
  else ok
    API->>DB: transaction: upsert features + feature_revisions + audit_log
    API->>DB: refresh dependent geom/version snapshot
    API-->>FE: published revision id + updated_at
  end
```

Drafts remain browser-local until publish (existing behaviour); undo/redo
stays client-side over the draft. `versions` snapshots already exist;
Phase 5 adds per-feature revision rows (`feature_revisions`) and optimistic
concurrency via `updated_at` compare-and-swap. A published road/building
flows to the public feed and the OSRM rebuild pack through the existing
server paths — no manual `main.ts` edits, ever.

## Roads, buildings, places, media (target behaviour)

- **Stable IDs:** server `features.id` stays the canonical key; ingestion
  normalises `properties.id` and top-level GeoJSON `id` into it once
  (aliases preserved in properties). Survey files stay immutable originals;
  imports create new feature rows with `source` provenance.
- **Roads/paths:** `kind` + `osm_way_id` + classification props already
  modelled; connectivity endpoint checks (≤25 m today) move to PostGIS
  `ST_Distance` on `geom` in Phase 6 with identical thresholds.
- **Buildings/3D:** footprints + `levels`/`height_m` stay as-is; GLB/GLTF
  attach becomes a stored asset linked by feature id (Phase 6/7 media work)
  instead of in-memory-only preview. No procedurally-invented buildings.
- **Community boundary:** `place_submissions` → moderation → publish into
  `features`; verified (`verification`) vs submitted data stays distinct.
- **Media:** keep magic-byte validation and private-pending semantics;
  add Rust-side thumbnail generation as a Tokio job (image crate) in
  Phase 7; storage stays a volume/path behind `MEDIA_DIR` until/unless the
  S3 roadmap item is scheduled.

## Auth & integrations (target behaviour)

- **JWT contract first:** same claims/expiry/roles so existing sessions and
  the frontend work unchanged during migration; bcrypt hashes in the shared
  `users` table must verify identically (choose a Rust password-hash crate
  whose PHC format matches bcryptjs output — verify with real hashes in
  Phase 7 tests; if incompatible, plan a forced-reset/re-hash-on-login path,
  never a silent break).
- **OAuth vault compatibility is the critical constraint:** tokens already
  encrypted by Node (AES-256-GCM, `INTEGRATION_ENC_KEY`) must decrypt in
  Rust or users must reconnect — Phase 7 starts by proving decrypt parity
  on existing rows before touching connect flows. Google remains an
  *account* integration (Drive/Calendar/Photos scopes), never a map
  renderer; Esri/OSM/OSRM remain data/service integrations.
- **Cookies vs bearer:** moving tokens out of `localStorage` to httpOnly
  cookies is a Phase 7 *evaluation*, with CSRF implications documented —
  not a silent swap.

## WebAssembly — evaluation gate (not now)

Current geometry work in the browser is validation/snapping over at most
thousands of vertices (largest dataset: 8,728 building polygons for
rendering, not editing). **No WASM until a benchmark shows** a named
operation (e.g. whole-campus validation or simplification) exceeding an
agreed budget in TypeScript on campus-scale data. If adopted later, the
Rust `geometry` module is the natural shared core (same code, server +
wasm32 target) — that optionality is a reason to keep it pure of I/O.

## Performance & observability targets

Baselines are recorded in AUDIT.md §8; Phase 9 measures API p50/p95,
bbox-query time (before/after GiST), GeoJSON payload paths (incl. the
4.7 MB Overture file — candidate for server-side tiling/filtering later),
Studio publish latency and memory, then optimises only what measurements
indict. Observability: `tracing` structured logs now; metrics endpoint
only when an operational need exists.

## Deployment target

Same Compose shape, services gain the Rust API beside Node during
migration, then Node is retired (Phase 10) and Rust takes `:8787` —
frontend env unchanged at cutover. Config via env only; production compose
overrides must set real secrets (no dev defaults), CORS allow-list, HTTPS
in front. Docker builds run `cargo test` in the builder stage and use a
pinned Rust toolchain + committed `Cargo.lock` (Phase 1 polish items).

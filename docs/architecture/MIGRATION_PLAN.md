# UNILORIN Maps — Rust Migration Plan

Incremental, reversible, one vertical slice at a time. The existing app
(TypeScript frontend + Node API) stays runnable at every step; Rust runs
beside it on `:8788` sharing the same database until cutover. **Nothing is
pushed to GitHub automatically; no original dataset is ever modified.**

Companions: [`AUDIT.md`](AUDIT.md) · [`TARGET_ARCHITECTURE.md`](TARGET_ARCHITECTURE.md)

## Phase status

| Phase | Scope | Status |
|---|---|---|
| 0 | Audit + this document set | ✅ Done 2026-12-11 (AUDIT / TARGET / MIGRATION) |
| 1 | Rust foundation (isolated, independently startable) | ✅ Done — verified by Docker build + `cargo test` (6/6) + live smoke tests (see below) |
| 2 | Database foundation (PostGIS geometry column + indexes) | ⬅ **Next** — design ready, not yet executed |
| 3 | Places vertical slice (writes, auth, frontend switch) | Read slice ✅ parity-verified; writes/auth pending |
| 4 | Geometry engine consolidation | Validator prototype ✅ (in skeleton); parity + topology pending |
| 5 | Map Studio pipeline (revisions, conflicts, publish parity) | Not started |
| 6 | Roads & buildings workflows | Not started |
| 7 | Auth, reviews, ratings, media | Not started |
| 8 | Routing helpers & integrations (OAuth vault, elevation proxy) | Not started |
| 9 | Benchmarks & optimisation | Not started (baselines in AUDIT §8) |
| 10 | Retire Node backend | Gated (criteria below) — not started |

## Phase 1 — delivered & verified

A Rust skeleton (`rust-backend/`: Axum 0.8, Tokio, SQLx 0.8, `geo` 0.29,
tower-http 0.6) existed untracked. It **did not compile**; Phase 1 work was
auditing and completing it, not replacing it:

- Fixed `geometry.rs` compile error (`Point::new` takes `x, y`, not a Coord).
- `/health` = liveness only; new `/ready` = DB readiness; client-facing
  errors sanitised (detail logged via `tracing` only) in health + places.
- Graceful shutdown (SIGINT/SIGTERM), 30 s `TimeoutLayer`, CORS `*` warning.
- `rust-backend/{.gitignore,.dockerignore,README.md}`; compose `rust-api`
  service (already present) shares `db` with Node.

**Evidence (2026-12-11):**

- `docker build -t unilorin-rust-phase1 ./rust-backend` →
  builder ran `cargo test --release`: **6 passed, 0 failed** (geometry:
  valid point, out-of-range latitude, unclosed polygon, closed-polygon
  centroid, short line, bbox). Release image built.
- `docker compose up -d db rust-api` → `GET /health` 200,
  `GET /ready` 200 `{db:true}`.
- `GET /api/public/features` → **84 features**, exactly matching Node
  `GET :8787/api/public/features` (84) on the same DB.
- `GET /api/places?bbox=4.67,8.48,4.675,8.485&limit=5` → count/limit honoured;
  `?bbox=bad` → 400; `/api/places/does-not-exist-xyz` → 404;
  `/api/places/uil-main-university-library` → *University Library*.

**Phase 1 exit criteria (remaining polish, before Phase 3 relies on it):**
commit a `Cargo.lock` (extract from the Docker builder or a local toolchain)
and pin the builder image (`rust:<version>-slim` digest/version instead of
floating `1-slim`); run `cargo clippy`/`fmt --check` in the Docker stage;
optionally install a local toolchain for iteration speed (Docker remains
the CI-verifiable path on this machine).

**Rollback:** `docker compose stop rust-api` — Node/front-end untouched.

## Phase 2 — database foundation (next)

Goal: make spatial queries indexed without changing any API payload.

1. **Backup first:** `pg_dump` the `unilorin_maps` DB to a dated file
   outside the repo; verify restore into a scratch database.
2. **Additive migration** (single transaction where possible):
   `features.geom` generated column + GiST index + `(publish_state, kind, id)`
   index (SQL sketched in TARGET_ARCHITECTURE.md). Idempotent
   (`ADD COLUMN IF NOT EXISTS` / `CREATE INDEX IF NOT EXISTS` pattern,
   matching the codebase's existing migration style).
3. **Verify:** row counts before/after; `EXPLAIN` the bbox query (index scan
   vs seq scan + cast); Node API regression (`/api/public/features` count
   unchanged); Rust bbox endpoint switched to `ST_Intersects(geom, …)`.
4. **Rollback:** `DROP INDEX …; ALTER TABLE features DROP COLUMN geom;`
   — Node API never reads `geom`, so rollback cannot break it.

Exit criteria: indexed bbox proven by `EXPLAIN`, counts identical,
pg_dump restore rehearsed, rollback rehearsed on the scratch DB.

## Phase 3 — places vertical slice (complete the slice)

Read path is done; finish the slice end-to-end:

- Rust writes for places/features: authenticated upsert mirroring Node's
  `validateFeature` + verification clamping, with shared JSON fixtures
  (real `places.geojson` features) asserting identical accept/reject and
  response shapes as Node — including intentional divergences documented
  (e.g. Rust also accepts MultiPoint/MultiLineString/GeometryCollection).
- JWT verification compatible with Node-issued tokens (same secret/shape);
  role gates `editor+` for writes.
- Frontend switch remains *off* until contract tests pass; then a single
  `VITE_API_URL` change points the app at Rust for reads+writes, with the
  rollback being the env var (Node still authoritative-capable).

Exit: API integration tests (success + validation failure + auth failure +
404), DB tests against a disposable Postgres, frontend regression pass
(places search/details/save flows).

## Phase 4 — geometry engine

- Extend `geometry.rs`: GeometryCollection support, ring-closure checks for
  **all** rings, `ST_IsValid`-equivalent expectations documented vs PostGIS.
- Build a fixture corpus from the real datasets (places polygons/multipolygons,
  survey points, a studio path/road) with expected pass/fail + centroid/bbox
  values; run the same corpus through Node's validator to record parity gaps.
- Benchmark validation of the largest inputs (Overture 8,728 polygons) in
  Node vs Rust; publish numbers before claiming any speedup. This benchmark
  is also the WASM gate (see TARGET_ARCHITECTURE.md).

## Phase 5 — Map Studio pipeline

- Add `feature_revisions` (additive): feature_id, revision, actor, before/
  after geometry+properties, audit link; optimistic concurrency on
  `features.updated_at` (409 on stale base) → conflict detection.
- Rust publish endpoint reproducing Node semantics: role gates, verification
  clamping, version snapshot + audit, public-feed visibility, router-pack
  generation parity (same OSM-way injection rules).
- Failed-publish recovery: client keeps draft (existing behaviour); server
  transaction guarantees no partial writes (test by fault injection:
  invalid geometry mid-bulk → zero rows written).

## Phase 6 — Roads & buildings

- Connectivity checks move to PostGIS (`ST_Distance` on `geom`, ≤25 m
  threshold preserved); road classification/direction props round-trip.
- Building edits keep `levels`/`height_m`; GLB/GLTF attach becomes a stored
  media asset linked by feature id (upload endpoint + streaming), replacing
  in-memory-only preview. No generated/procedural building invention.

## Phase 7 — Auth, reviews, ratings, media

- **Token-store parity first:** prove Rust can decrypt existing
  AES-256-GCM integration tokens (Node format) with `INTEGRATION_ENC_KEY`;
  similarly prove bcrypt hash verification against real `users` rows.
  Only then migrate connect/register/login flows. If either parity proof
  fails, stop and decide (reconnect campaign vs format shim) — do not
  silently invalidate users/integrations.
- Reviews/ratings/moderation endpoints ported table-by-table behind the
  same lifecycle states; media pipeline adds server-side thumbnails
  (in-process Tokio job) while keeping magic-byte validation and
  private-pending semantics. Evaluate httpOnly-cookie sessions vs bearer
  in `localStorage` with a written tradeoff note before any change.

## Phase 8 — Routing & integrations

- OSRM stays client-side (audit found no server routing bottleneck);
  Rust-side work is limited to the elevation proxy port (keep validation,
  throttling, caching semantics) and OAuth connect/test/revoke/sync parity.
- Google Account integration remains an account integration — expressly not
  a renderer/service substitute.

## Phase 9 — Optimisation (measure first)

Protocol: freeze baselines (p50/p95 per endpoint via repeat curls against
compose stack; bbox `EXPLAIN ANALYZE` before/after GiST; browser GeoJSON
timings for `places`/`campus_buildings`/`overture_buildings`; Studio publish
wall-time on the 84-feature DB). Then optimise only indicted bottlenecks
(likely candidates: Overture payload delivery, unbounded public feed,
per-row JSONB casts — the last already addressed in Phase 2). Record
before/after numbers in this document; no claim without a table.

## Phase 10 — Retire Node (gated)

All must hold: every Phase 3–8 exit criterion green; integration + e2e
suites pass against Rust only; data preserved (row-count + checksum diff
report); frontend verified with `VITE_API_URL` → Rust; rollback rehearsed
(repoint env to Node :8787, DB schema is additive/backward-compatible);
Node image retained untagged-but-rebuildable from git history. Only then
remove the `api` service and rename Rust to `:8787`.

## Cross-cutting rules (every phase)

- Small verifiable steps; inspect → migrate → test → document, in that order.
- Additive, reversible DB changes only; `pg_dump` backup verified before
  any structural change; never edit original survey GeoJSON files.
- No secrets in code, logs, docs or git (`.env*` ignored; Config-dir secret
  never read/copied). Production secrets must be explicit — fail closed.
- Tests at each phase: Rust unit, API integration, DB (disposable Postgres),
  geometry fixtures, auth/authz, Studio workflow, frontend regression.
  "It compiles" is never a phase boundary.
- Keep README + these docs accurate: shipped vs planned stays explicit.

## Risk register

| Risk | Impact | Mitigation |
|---|---|---|
| Stale `Desktop\Projects\` copy gets edited instead of the real repo | Diverged code/data | AUDIT §0 records the canonical path; archive/remove the stale copy deliberately |
| OAuth token / bcrypt format incompatibility (Phase 7) | Users locked out / must reconnect | Parity proofs on real rows *before* migrating those flows (Phase 7 gate) |
| Frontend monolith regressions during API switch | Broken Studio/places flows | Contract tests vs Node first; env-var rollback; no frontend rewrite |
| JSONB→PostGIS migration surprises (invalid geometries in wild data) | `ST_GeomFromGeoJSON` errors in generated column | Pre-flight scan with `ST_IsValid` report; generated column creation fails loudly on a scratch DB first |
| Floating Rust deps/base image | Non-reproducible future builds | Commit `Cargo.lock`, pin builder version/digest (Phase 1 polish) |
| Parallel work in the tree (user sessions editing `src/`, compose) | Merge surprises | This programme touches `rust-backend/`, `docs/architecture/` and additively the DB only; re-check `git status` before each phase |

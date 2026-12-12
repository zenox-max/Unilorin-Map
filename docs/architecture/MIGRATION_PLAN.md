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
| 2 | Database foundation (PostGIS geometry column + indexes) | ✅ Done 2026-12-11 (see Phase 2 outcome below) |
| 3 | Places vertical slice (writes, auth, frontend switch) | ✅ Done via parallel Rust work (Studio writes + JWT auth, commits `9c706b2`, `74398d7`) |
| 4 | Geometry engine consolidation | Corpus parity documented ([`GEOMETRY_PARITY.md`](GEOMETRY_PARITY.md)): Rust validator is a strict superset (fixes Node ring-closure bugs); `ST_IsValid` publish gate remains as the defined remainder |
| 5 | Map Studio pipeline | ✅ Done (commit `7d856c3`); RBAC permission gating added later |
| 6 | Roads & buildings workflows | ✅ Done (`74398d7` phases 6–7) |
| 7 | Auth, reviews, ratings, media | ✅ Done incl. media upload/submissions/moderation parity (`fafc362`, `17799df`); RBAC hardening on top |
| 8 | Routing helpers & integrations (OAuth vault, elevation proxy) | Partial — community/media reads+writes done (8a–8c); OAuth vault + elevation proxy still Node-only |
| 9 | Benchmarks & optimisation | Baseline measured; gzip compression live on **both** APIs (Node 44,198→9,293 B, Rust →9,412 B); remaining items are payload-scale recommendations in the Phase 9 outcome |
| 10 | Retire Node backend | **Audit done — NOT YET** ([`PHASE10_AUDIT.md`](PHASE10_AUDIT.md)): 55–56 endpoint parity, rollback drilled, frontend-on-Rust verified; blockers = integrations compile, elevation port, OAuth decrypt parity, build hygiene |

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

## Phase 2 — database foundation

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

**Phase 2 outcome (2026-12-11, executed):** migration scripts live in
`docs/architecture/migrations/0002_features_geom.sql` /
`0002_rollback.sql` and are embedded idempotently in both backends'
`migrate()`. Backup taken first (`pg_dump`, 553 KB, kept outside the repo);
pre-flight found 83 features / 0 invalid geometries. Live DB migrated:
83/83 rows have `geom`, GiST + `(publish_state,kind,id)` indexes exist.
`EXPLAIN`: old cast query = Seq Scan; new `ST_Intersects(geom, …)` =
Index Scan using `features_geom_gist`. Rust bbox endpoint switched to
`geom`; API counts match SQL exactly (small bbox 32, campus-wide 83) and
Node's public feed is unchanged (83). Rollback rehearsed end-to-end on a
scratch database (restore → migrate → rollback → 83 rows intact, column
and indexes gone, scratch dropped). Note: with only hundreds of rows the
index is a correctness/scalability foundation, not a measured speedup —
Phase 9 owns timing claims.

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

**Phase 9 outcome so far (2026-12-11, local compose stack, warm loopback):**

| Measurement | Node | Rust |
|---|---|---|
| `GET health` median / p95 (25 samples) | 9.1 ms / 24.7 ms | 3.6 ms / 11.7 ms |
| `GET /api/public/features` (44,198 B) median / p95 | 30.2 ms / 95.3 ms | 13.1 ms / 22.0 ms |
| `GET /api/places?bbox=…` (Rust only) | — | 9.1 ms small bbox, 14.8 ms campus-wide |
| Idle memory (`docker stats`) | 36.8 MiB | 8.8 MiB |

DB scale test (scratch restore + 50,000 synthetic buildings, selective
bbox, `EXPLAIN ANALYZE` ×3): old JSONB-cast query **1005–1686 ms**
(parallel seq scan) vs indexed `geom` query **4.5–14 ms** — the Phase 2
index is worth ~100× at 50k rows (at the real 83-row scale both are
sub-ms-to-ms; the index is insurance for growth, already proven correct).

GeoJSON parse (Node `JSON.parse`, median): `places` 1.5 ms,
`campus_buildings` 39.5 ms, `overture_buildings` **191.6 ms for 4.7 MB** —
first-load payload/parse of the static Overture file is the largest
remaining front-door cost (gzip potential: 4.71 MB → 645 KB, −86%).

Optimisation applied: **gzip compression** — public-features body
44,198 B → 9,449 B potential (−79%). Node: `compression` middleware,
verified live (9,293 B on the wire). Rust: `CompressionLayer`
(feature `compression-gzip`) deployed after fixing a `!Send` root cause in
the integrations helpers — `url::form_urlencoded::Serializer` held across
`.await` made four handlers' futures non-`Send`; form bodies are now built
synchronously via `byte_serialize`. Verified live: 44,198 B → 9,412 B on
the wire, `cargo test` 18/18 (incl. Phase 4 corpus), RBAC suite green on
both APIs.
Remaining recommendations (not yet done): paginate/cap the unbounded
public feed before feature counts grow into the thousands; serve/filter
the Overture buildings payload server-side instead of shipping 4.7 MB
static to every visitor; measure a WAN-side baseline before any
production performance claim.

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

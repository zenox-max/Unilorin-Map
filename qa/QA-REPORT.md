# UNILORIN Maps QA Campaign - Consolidated Report

Date: 2026-12-21 · Scope: full local QA campaign (API, database safety, latency, Studio and
community-upload UI, dependency advisories). No production deploy, push or reset was performed.

Environment:

- Frontend under test: Vite dev server `http://127.0.0.1:5174/` (isolated instance).
- Backend under test: Rust backend `http://127.0.0.1:8789` (`rust-backend/target/qa`).
- Test database: Neon database `unilorin_qa` (same Neon project as production, separate database).
- Production database `neondb` was only read for audits, plus the earlier approved cleanup of
  QA-owned artifacts. The destructive suites in this campaign were run only against the isolated
  backend; concurrent QA activity against the production-backed dev server (`:8788`) is visible in
  the production audit log (app tables remain empty).

## Headline results

| Area | Result |
|---|---|
| Defects found and fixed | 7 (D1-D7) |
| API audit | 98 checks, 85 passed, 13 documented flags, **0 server 5xx** |
| Isolated lifecycle/regression suites | `regression-delete`, `media-lifecycle`, `publication-workflow`: all pass |
| UI end-to-end suites | `studio-lifecycle-e2e`, `upload-ui-e2e`: all pass |
| Frontend build (`npm run build`) | passes |
| Rust backend build (`cargo build`) | passes (5 pre-existing dead-code warnings) |
| Production DB | clean: 0 app rows, 1 admin user, append-only audit log retained |
| Rust advisories | no vulnerability in the built dependency graph; unsound `heapless`/`i_tree` via `geo`, unmaintained `chrono` |
| npm advisories | 0 (frontend and server) |

## Defect register

Earlier campaign fixes (D1-D5) are in local commit `1c4af2e`; D7 and the new harnesses are
uncommitted. D6 was tracked as "D5" in working notes; it is renumbered here to avoid colliding with
the committed D5.

| ID | Status | Defect | Root cause | Fix / regression |
|---|---|---|---|---|
| D1 | fixed | Deleting a feature orphaned its profile, media, ratings, reviews and building model | `place_profiles.feature_id` / `building_models.feature_id` have no FK to `features(id)`; delete removed only `features` | One transaction in `rust-backend/src/routes/studio.rs` deletes building models, profiles (cascades media/ratings/reviews/edits) then the feature. `qa/regression-delete.mjs` |
| D2 | fixed | `#/studio` route showed an empty panel | `renderStudio()` never called `enterStudio()` | `renderStudio()` enters Studio after loading the chunk |
| D3 | fixed | GeoJSON import ran twice (double undo entry, double toast) | Duplicate `change` listener on `#studioImportInput` (plus no-op `app.map` statements) | Duplicate registration removed; `qa/studio-lifecycle-e2e.mjs` asserts exactly one import history entry |
| D4 | fixed | Login crashed on valid credentials (502) | `jsonwebtoken` 10 required an explicit crypto-provider feature | `rust_crypto` enabled, later upgraded to v12 |
| D5 | fixed | Map Studio header ✕ did not close the panel | `closeTopPanels()` omitted `studioPanel.hidden` | Panel hidden on close; verified ✕, back and reopen |
| D6 | fixed | Thumbnail response used the main media MIME (a WebM video poster was served as `video/webm`; mixed-format thumbnails wrong) | `media_content` used `mime_type` for `?thumb=1` | Thumbnail MIME derived from the stored thumbnail extension in `rust-backend/src/routes/community.rs`. Covered by `qa/media-lifecycle.mjs` (video content `video/webm`, poster `image/gif`, image fallback) |
| D7 | fixed (uncommitted) | Backend-published places silently missing from search on load | Public feature feed merged before the lazy-loaded Studio chunk was ready; `mergeStudioIntoMain` wrapper dropped the features when `studioMod` was null | `fetchPublicStudioFeatures()` awaits `ensureStudio()` before merging. `qa/upload-ui-e2e.mjs` delays `/src/studio.ts` by 1.5 s to force the race deterministically |

## Database safety

| Check | Production `neondb` | Isolated `unilorin_qa` |
|---|---|---|
| users | 1 (`admin@unilorin.local`, administrator, id 1) | 1 (same QA admin) |
| features / media / ratings / reviews / submissions / edits / reports / votes / moderation / building models | 0 each | 0 features, 0 media; 61 moderation records, 1 `qa-bench` profile from latency fixtures |
| place profiles | 0 | 1 (`qa-bench`, latency benchmark) |
| versions | 0 | 30 (QA publish snapshots) |
| audit_log | 145 rows, append-only, retained | 194 rows, retained |

- No legitimate user data was deleted. Cleanup only removed artifacts proven to be QA-owned
  (QA feature IDs, QA version snapshots, QA moderation rows, Studio drafts authored by the admin
  during the test window).
- `audit_log` is deliberately never pruned; it grew during the campaign because QA lifecycle runs
  against the production-backed dev backend (`:8788`) were logged there. All app tables are empty.
- **Risk finding:** `QA_ALLOW_SHARED_DB=1` is only a speed bump. If it is set while pointing a
  destructive script at `:8788`, the script writes to the production database. Destructive suites
  must use the isolated backend (`:8789` / `unilorin_qa`), as done for every suite reported here.
- The isolated database keeps QA residue (versions, audit, moderation, one profile) by design; it
  is a test database and was not wiped between suites except where a suite needs an empty
  features table (publication workflow, Studio lifecycle).

## Neon latency

Diagnosis: the database is remote (Neon, eu-west-2). Steady-state cost is ~200 ms per round trip
from this machine; the first query/wake can exceed 3 s and `SELECT 1` was measured at 1.1 s while
waking. The bottleneck was therefore the **number of sequential round trips per request**, not
indexes or connection limits: authenticated requests did a token/user/role lookup and then several
independent handler queries one after another.

Fix (no caching, no weakened auth, no connection-limit increase): independent reads now run
concurrently with `tokio::join!` (profile + rating + my rating, media/reviews lists, moderation
queue counts, admin stats), stats counts are collapsed into fewer statements, and the pool keeps
two warm connections (`min_connections(2)`). The auth role lookup still runs on every request.

Median latency per request (6 rounds, milliseconds):

| Endpoint | Before (18:22Z) | After DB batching (18:33Z) | Final (18:56Z) |
|---|---:|---:|---:|
| `GET /api/health` | 492 | 301 | 211 |
| `GET /api/public/features?perPage=200` | 613 | 318 | 578 |
| `POST /api/auth/login` | 1218 | 1081 | 589 |
| `GET /api/auth/me` | 910 | 506 | 746 |
| `GET /api/admin/users` | 1012 | 424 | 549 |
| `GET /api/admin/stats` | 1067 | 841 | 2088 |
| `GET /api/moderation/queue` | 3888 | 2499 | 882 |
| `GET /api/studio/features` | 1272 | 617 | 769 |
| `GET /api/studio/versions` | 1234 | 629 | 595 |
| `GET /api/places/qa-missing/profile` | 1949 | 1322 | 417 |
| `PUT /api/places/qa-bench/rating` | 2512 | 1330 | 634 |
| `DELETE /api/places/qa-bench/rating` | 1576 | 800 | 576 |

Raw evidence: `qa/latency-before.json`, `qa/latency-after-db.json`, `qa/latency-after.json`
(harness `qa/latency-bench.mjs`). The biggest consistent wins are moderation queue (3.9 s -> 0.9 s),
missing-place profile (1.9 s -> 0.4 s) and rating writes (2.5 s -> 0.6 s). Neon latency varies
between runs: `admin/stats` improved after batching but regressed in the final sample
(399-2986 ms rounds), so it is reported honestly rather than as a stable win.

## Dependency advisories

`cargo audit` (RustSec database, 1673 advisories, 362 lockfile crates):

- **`heapless` 0.8.0 - unsound** (RUSTSEC-2026-0574 … 0582), via `rstar 0.12.2` -> `geo 0.29.3`.
  Patched in `heapless >= 0.9.4`; requires an upstream `rstar`/`geo` upgrade.
- **`i_tree` 0.8.3 - unsound** (RUSTSEC-2025-0165), via `i_overlay 1.9.4` -> `geo 0.29.3`.
- **`chrono` 0.4.46 - unmaintained** (RUSTSEC-2026-0543); no fixed upgrade available.
- **`libsqlite3-sys` 0.30.1** (RUSTSEC-2026-0459) and **`rsa` 0.9.10** (RUSTSEC-2023-0071): present
  in `Cargo.lock` but not in the built dependency graph (`cargo tree -i` prints nothing for this
  target). `jsonwebtoken` is v12 with `rust_crypto`, so `rsa` is not used by the running backend.
- `npm audit`: 0 vulnerabilities for the frontend and for `server/`.

## Test harnesses

| Harness | What it covers | Result |
|---|---|---|
| `qa/api-audit.mjs` | 98-check API surface: auth, admin, Studio, community, integrations, rate limiting | 85 pass, 13 documented flags, 0 server errors |
| `qa/regression-delete.mjs` | D1: profile/media/reviews/rating/model/moderation cleanup after feature delete | all pass |
| `qa/media-lifecycle.mjs` | Magic bytes, kind mismatch, size limit, pending visibility, approval, content/thumbnail MIME (D6), cover switching, video, delete auth | all pass |
| `qa/publication-workflow.mjs` | Drafts, validation, publish v1/v2 snapshots, public feed, rollback, 404/401 | all pass |
| `qa/studio-lifecycle-e2e.mjs` | Real UI: login, draft recovery, point + road drawing, inspector save, vertex drag/add/move/delete, undo/redo, autosave, reload persistence, Save changes -> bulk upsert + publish + version, export, duplicate/new/invalid import, cleanup | all pass |
| `qa/upload-ui-e2e.mjs` | Real UI: sign-in gate, file picker, pending cards (caption/cover/reorder/remove), failed-upload recovery and retry, multipart fields, image compression, approval, content/thumbnail MIME, cover switching, video upload, D7 race with a delayed Studio chunk, cleanup | all pass |

Documented API flags (not fixed): unauthenticated JSON POST/PATCH without a body returns 422/405
before auth; missing-place profile returns 200 with an empty envelope; pending media content 403 and
cover 409 are expected; `/api/integrations/catalog` requires auth; one elevation check needs a
valid upstream/parameters. None expose data or cause 5xx.

Other evidence from the campaign: `qa/ui-audit.mjs` (40 view loads, no horizontal overflow,
accessible-name check), `qa/memory-check.mjs` (flat heap/DOM across 120 open-close cycles) and
`qa/offline-check.mjs` (service worker serves the shell offline). These were run before the final
D7 change; D7 only affects public-feed merge timing, so they were not re-run in the final pass.

## Coverage and remaining gaps

Covered in this campaign: API surface and error paths; destructive delete lifecycle; publication,
versioning and rollback; media lifecycle including MIME handling; Studio drawing, geometry editing,
autosave, publish, export and import; community upload UI including failure recovery and video;
latency measurement; Rust/npm advisories; production database audit.

Still blocked or not covered:

- **Physical Android device** testing - only emulated viewports were available.
- **PostHog error-tracking device approval** - the device code expired; a fresh `hog` device flow
  and user approval are required (project 834883).
- **Oracle Cloud Always Free backend** - the guide is ready (`docs/backend-oracle-cloud.md`), but
  the account/card verification and VM creation need the user.
- **Real WebM recording in headless Chromium** - `MediaRecorder`/`captureStream` did not produce a
  usable clip, so the video UI test used a magic-byte WebM fixture (no duration/poster); the poster
  MIME path is covered by the API media lifecycle test instead.
- Upstream Rust advisories that need `geo`/`rstar`/`chrono` upgrades.
- **Intermittent uncaught DOM error**: one `NotFoundError: insertBefore ...` was observed during an
  upload UI run. It did not reproduce in the following two runs; the harness now captures full
  stacks and fails on any page error, but the root cause is not yet identified.
- `psql`, `ffmpeg` and Python `psycopg` are not installed on this machine; database checks used
  Node `pg`, and video fixtures were generated in the browser.

## Reproduce

```powershell
# Frontend build
npm run build
# Backend build (isolated target dir)
$env:CARGO_TARGET_DIR='target/qa'; cargo build
# Isolated backend on :8789 with DATABASE_URL pointing at unilorin_qa, then:
$env:QA_API='http://127.0.0.1:8789'; $env:QA_ALLOW_SHARED_DB='1'; $env:QA_ADMIN_PASSWORD='<admin password>'
node qa/publication-workflow.mjs
node qa/regression-delete.mjs
node qa/media-lifecycle.mjs
$env:QA_BASE='http://127.0.0.1:5174/'
node qa/studio-lifecycle-e2e.mjs
node qa/upload-ui-e2e.mjs
node qa/api-audit.mjs
```

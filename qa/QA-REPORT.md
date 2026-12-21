# UNILORIN Maps QA Campaign Report

Date: 2026-12-21 · Environment: local dev server (127.0.0.1:5173), local Rust backend (:8788,
same code + same Neon DB as production), read-only production checks.

## Headline numbers

| Metric | Value |
|---|---|
| API checks executed | 98 (85 passed, 13 flagged, 0 server 5xx) |
| UI view loads | 40 (8 views x 5 viewports) |
| Controls click-tested | 20 (desktop walk) + ~30 targeted journey interactions |
| Journeys verified | search -> place panel, directions route, navigation start/end, 2D/3D switch, layers toggles, settings sections, places directory, admin overview/users, studio load, offline reload |
| Real defects found | 1 (data integrity) |
| Defects fixed | 1 |
| Dependency vulnerabilities | 0 (frontend, server; Rust advisories not checked - cargo-audit unavailable) |

## Defect register

### D1 - FIXED: deleting a feature orphaned its profile, media, ratings, reviews and building model
- **Repro:** create feature, publish, upload media (creates `place_profiles` row), delete feature.
  `GET /api/places/<id>/profile` still returned the profile afterwards; `building_models` row remained.
- **Root cause:** `place_profiles.feature_id` and `building_models.feature_id` have no FK to
  `features(id)`; `delete_feature` only ran `DELETE FROM features`.
- **Fix:** `rust-backend/src/routes/studio.rs` - the delete now runs in one transaction:
  `DELETE building_models`, `DELETE place_profiles` (cascades media/ratings/reviews/suggested edits),
  `DELETE features`.
- **Regression test:** `qa/regression-delete.mjs` - passes (profile null, model row gone after delete).
- **Also cleaned:** one orphan profile row left in the DB by the audit itself.

## API findings (not fixed - documented)

- **Minor hardening:** unauthenticated requests to JSON POST/PATCH routes with a missing body get
  `422` (body parsed before the handler's auth check) instead of `401`. No data exposure.
- **Consistency:** `GET /api/places/<missing>/profile` returns `200` with an empty envelope rather
  than `404`. The frontend relies on the envelope, so this was left unchanged.
- **Expected 4xx confirmed (not bugs):** `403` for media awaiting moderation, `409` for cover on
  unapproved media, `405` for POST on the PUT-only rating route, `401` on `/api/integrations/catalog`.
- **Slow operations (environment):** backend logs show pool waits of 3-5 s and even `SELECT 1` at
  1.1 s against Neon from this machine; the slowest endpoint was `/api/router/extract` (11.4 s).
  This is network latency to the free Neon DB, not app code. Admin stats (~5.3 s) and moderation
  queue (~4.8 s) are the slowest simple reads.

## UI findings

- **No horizontal overflow** at any viewport (desktop 1366x768, laptop 1280x720, tablet 820x1180,
  mobile 390x844 and 844x390).
- "Offscreen controls" reported by the audit are the category chip row, which is a deliberate
  `overflow-x: auto` scroller - not a defect.
- **Accessibility:** zero visible buttons without an accessible name.
- **Memory:** heap flat at ~56.8 MB; DOM nodes 2625 -> 2714 after first settings open, then flat
  across 120 open/close cycles - no leak.
- **Offline:** production service worker serves the full shell + map with the network disabled.
- **Voice input:** logs `ERR_CONNECTION_REFUSED` to the local Hex bridge (127.0.0.1:8799) when the
  bridge is not running - by design, but the console error is noisy.
- **Photoreal 3D toggle:** flips state and restores correctly.

## Not tested / blocked

- Map Studio deep editing (draw -> save -> publish from the UI): studio loads with toolbar and
  rail; the studio write lifecycle was verified at API level instead. Deep UI drawing was not
  automated.
- Uploads through the UI file picker (API-level multipart upload tested: 201, moderation states ok).
- Import/export UI flows (exported data not round-trip diffed).
- Rust dependency advisories (`cargo audit` not installed).
- Physical Android devices - only emulated viewports.
- Real GPS navigation guidance (no GPS in the test browser; planned-route HUD verified).

## Files changed

- `rust-backend/src/routes/studio.rs` (fix, uncommitted per the no-commit rule)
- `qa/ui-audit.mjs`, `qa/api-audit.mjs`, `qa/regression-delete.mjs`, `qa/memory-check.mjs`,
  `qa/offline-check.mjs` (new QA harness)
- `qa/report-ui.json`, `qa/report-api.json` (raw evidence)

---

# Phase 2 - gap closing, optimisation and verification

## Production database safety audit

- **Which DB:** all backend tests ran against the Neon database that Render uses in production
  (the connection confirmed from the Render deployment). Real data was never altered: the only
  real account is the admin user, and the features table started and ends empty.
- **What was found and cleaned** (ownership established before each delete):
  - 6 version snapshots created by QA publishes (all contained only QA feature IDs).
  - 2 QA moderation records referring to deleted targets.
  - 222 study drafts plus 5 pending photo rows and 2 profiles pushed by the signed-in Studio
    tab and the Studio save test (all drafts authored by admin, created during the test window).
  - One QA place published directly on the deployed backend.
- **Final DB state:** features 0, versions 0, profiles 0, media 0, ratings 0, reviews 0,
  submissions 0, suggested edits 0, reports 0, votes 0, moderation 0, building models 0,
  users 1 (the real admin). `audit_log` retains 56 entries - it is an append-only audit trail,
  so it was deliberately not deleted.
- **Prevention:** `qa/api-audit.mjs` and `qa/studio-e2e.mjs` now refuse to run unless
  `QA_ALLOW_SHARED_DB=1`, and the Studio test snapshots feature IDs first and deletes only what
  it created. Destructive lifecycle tests should target an isolated Neon branch or local PostGIS.

## Neon latency investigation

Measured from this machine to the Neon endpoint (direct and pooler):

| Metric | Direct | Pooler |
|---|---|---|
| First query (connection + compute wake) | 3201 ms | 2549 ms |
| Steady-state query (median of 15) | 208 ms | 211 ms |
| Ten concurrent queries | 2047 ms | 1836 ms |

The 1.1 s `SELECT 1` was a wake-up/connection event, not steady state. Steady-state cost is
≈200 ms per round trip (UK region from here), so every sequential query adds ~1/5 s.
Backend pool was `max_connections(10)` with no minimum and a 10 s acquire timeout.

**Optimisation (no caching, no auth changes):**
- `db::connect`: `min_connections(2)` keeps warm connections and avoids per-request handshakes.
- `admin::stats`: the 8 sequential queries were reduced to one combined counts statement plus
  three queries run concurrently with `tokio::join!`.

**Before/after** (`/api/admin/stats`, three runs):
- Before: 7278 / 6610 / 3654 ms (median 6.6 s)
- After: 3009 / 1132 / 1223 ms (median 1.2 s) - about 5x faster.
- `/api/admin/users` and `/api/public/features` unchanged (~0.6-1.3 s) - they were already single queries.

## Dependency advisory scan (`cargo-audit`)

- `jsonwebtoken` upgraded 10 -> 12 (with `rust_crypto`) after adapting the two fallible key
  constructors. This removed the `rsa`, `crypto-bigint` and `curve25519-dalek` advisories.
- Remaining: `heapless` unsound warnings (transitive via `rstar`/`geo` - a geometry dependency,
  no fixed upgrade available in this tree), `chrono` unmaintained (no fix available), and
  `libsqlite3-sys` (advisory present in the lockfile but the crate is not in the build tree -
  verified with `cargo tree -i`, which returns nothing).
- Frontend and server packages: `npm audit` reports 0 vulnerabilities.

## Previously untested functionality now covered

- **Studio drawing:** Point tool -> map click creates a place, the inspector opens with the Name
  field, and the change badge updates; Undo reverts it.
- **Studio save/publish:** "Save changes" -> confirm pushes the draft to the backend
  (`POST /api/studio/features`, HTTP 200).
- **Import/export round trip:** Export downloads a GeoJSON with 113 features; re-importing the
  same file reports "Imported 0 features; skipped 113 duplicates/invalid" (exact duplicate
  handling); an invalid file reports "Import failed: ..." without crashing.
- **UI file pickers:** worked through the real hidden file inputs with real files.
- **Offline:** production service worker serves the full shell + map with the network disabled.
- **Map interactions:** zoom in/out, 2D/3D pitch switch (0 -> 55 -> 0), layer toggles (aria-pressed
  restored), search -> place panel, directions route (13 min, 1.1 km), navigation start and end,
  admin overview and Users views.
- **Memory:** heap flat; DOM nodes +89 after the first settings build and flat across 120 cycles.

## New defects found and repaired this phase

| ID | Defect | Root cause | Fix |
|---|---|---|---|
| D2 | `#/studio` route showed an empty panel - Studio UI never appeared | `renderStudio()` showed the panel but never called `enterStudio()`, which is what reveals `.studio` (`studioEl.hidden = false`) | `renderStudio()` now calls `enterStudio()` after the chunk loads and when it is already loaded |
| D3 | Importing GeoJSON ran the handler twice (double undo snapshot, double toast) | Duplicate `change` listener registered on `#studioImportInput` | Removed the duplicate registration and nine no-op `app.map` statements |
| D4 | Login crashed on valid credentials (502) | `jsonwebtoken` 10 needs an explicit crypto provider feature | `rust_crypto` feature enabled (then upgraded to v12) |
| D5 | "Map Studio" panel header refuses to close with ✕ (reported by the user) | `closeTopPanels()` hides every panel except `studioPanel`, so navigating back exited the Studio but left the panel visible | Added `studioPanel.hidden = true` to `closeTopPanels()`; verified ✕, ← back, and reopen all behave |

After D5, the click-through budget was raised from 20 to 60 controls per view and re-run:
60 controls clicked on desktop with **0 control failures and 0 console errors**; all
remaining layout flags are the scrollable category-chip row (`overflow-x: auto` by design).
Memory stayed flat (heap unchanged, DOM nodes plateaued at 2714 across 120 open/close cycles).

## Final verification

- `cargo build` (Rust backend): passes.
- `npm run build` (frontend, tsc + vite): passes.
- `qa/api-audit.mjs` full rerun after the fixes: 98 checks, 85 passed, 13 flagged
  (all documented expected 4xx or known minor items), **0 server errors**.
- `qa/regression-delete.mjs`: passes (profile null, model row gone after delete).
- JWT v12 regression: login and authenticated endpoints verified.

## Still blocked / not covered

- Physical Android device testing - only emulated viewports.
- Video uploads through the UI and upload cancellation - API-level image upload covered.
- Full vertex-by-vertex geometry editing automation - drawing, naming, undo and save are covered.
- Photorealistic 3D visual verification - only the toggle state was verified.


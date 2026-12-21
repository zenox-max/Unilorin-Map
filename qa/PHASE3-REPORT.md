# Phase 3 - Production verification & visual QA

Baseline: `1c4af2e` on `main`. Environment: shared Neon DB (disclosed), local Rust API on :8788,
Vite dev server on :5173, production checked read-only.

## 1. Deployment identity

Implemented (uncommitted, awaiting authorization to deploy):

- **Backend:** `GET /health` and `GET /api/health` now include `"commit"`, taken from
  Render's `RENDER_GIT_COMMIT` env (fallback `GIT_COMMIT`, then `"dev"`). No secrets, SHA only.
  Verified locally: with `RENDER_GIT_COMMIT=1c4af2e` the endpoint returned
  `{"commit":"1c4af2e","ok":true,"service":"unilorin-maps-rust","version":"0.1.0"}`.
- **Frontend:** `vite.config.ts` bakes `__BUILD_COMMIT__` (git HEAD at build time) and
  `__BUILD_TIME__`; `main.ts` exposes `window.__UNILORIN_BUILD__`; the Developer diagnostics
  panel shows a `Build:` line. Verified: the built bundle contains the commit `1c4af2e`.
- **Deployed verification is blocked until this change is deployed** (no push authorized).
  The current deployed backend/frontend predate the identity fields; their behavior is
  consistent with the latest pushed build (CORS preflight OK, admin login OK), but an exact
  SHA claim cannot be made from outside yet.

## 2. Production database safety audit

The API/UI tests used the production Neon database (disclosed). All test-created records were
QA-owned (authored by admin during the test window; the features table started empty). Cleaned
after ownership checks: **155 published test features** (these were briefly served by the public
feed), **11 QA version snapshots**, **1 profile with 2 approved media rows**, **5 moderation
records**. `audit_log` was kept (append-only audit trail, 145 entries). Final state: features 0,
versions 0, profiles 0, media 0, moderation 0, users 1 (the real admin).

**Risk flagged:** a signed-in Studio session against production auto-pushes the seeded campus
draft to the backend, and a publish with no selection publishes everything - which is how the
test features reached the public feed. Future destructive tests must use an isolated database
(the QA scripts now refuse to run without `QA_ALLOW_SHARED_DB=1`, verified working).

## 3. Map Studio vertex editing (real mouse input, Playwright)

`qa/vertex-e2e.mjs`:

- Draw with the Line tool (3 map clicks + double-click): road created, 6 handles shown while drafting. PASS
- Browse/select, "Edit vertices": 3 vertex handles + 3 midpoints rendered. PASS
- Drag a vertex with real mouse down/move/up: marker moved from [685,348] to [722,375] px. PASS
- Click a midpoint: vertices 3 -> 4. PASS
- Select a vertex, press Delete: vertices 4 -> 3. PASS
- Save changes: backend POST 200; persisted geometry `LineString` with 3 coordinates. PASS
- Publish: appears in the public feed with its geometry; cleanup delete 200. PASS
- Undo/redo: after undo the vertex handles disappear (edit selection is cleared), so marker-level
  redo evidence was not obtainable. **PARTIAL** - papercut: undo exits the vertex handles.
- Curves: the editor uses straight segments only; nothing to test. N/A

## 4. Upload verification

`qa/upload-ui-e2e.mjs` (from the parallel session) run against the shared stack:
sign-in gate, overlay opening, empty-submit warning, non-media rejection, queue retry after a
failed upload, and cleanup all PASS (12 checks). FAIL/UNPROVEN:

- Pending-card appearance is timing-flaky under load (passed in one run, failed in two).
- Queue metadata (sort order, cover flags) and post-approval media content returned 404 in the
  test environment - the frontend posts to the deployed backend while the test asserts against
  the local one. Needs the script's intended isolated setup (`:5174` UI + `:8789` API).
- Video selection, oversized-file rejection, and upload cancellation were not exercised.

## 5. Mobile verification

Emulated viewports only (no physical device attached): five viewports x eight views in the UI
audit, portrait and landscape. No horizontal overflow anywhere; the only "offscreen" controls
are inside the category chip scroller (by design). Touch gestures, bottom sheets and uploads on
a real device remain **BLOCKED** (no Android device/emulator automation available here).

## 6. Photorealistic 3D visual QA

The 3D view renders at pitch 55 with the Photoreal toggle active and no page errors; a screenshot
was captured (`qa/offline-reload.png` is unrelated; the 3D capture is in the QA browser export
cache). Geometry accuracy, texture quality, LOD and GPU cleanup could not be assessed to a
defensible standard from a headless SwiftShader render - **PARTIAL**, disclosed rather than claimed.

## 7. Final regression

- `qa/api-audit.mjs`: 98 checks, 85 passed, 13 flagged (documented expected 4xx), **0 server errors**.
- `qa/regression-delete.mjs`: all D1 regression checks pass.
- `npm run build`: passes. `cargo build`: passes.
- Safety gate verified: `regression-delete.mjs` refuses to run without `QA_ALLOW_SHARED_DB=1`.
- No unauthorized access, no data-integrity failures after cleanup, no unexplained long-running
  operations beyond the documented Neon RTT.

## Files changed this phase (uncommitted)

`vite.config.ts`, `src/main.ts`, `src/application.ts` (diagnostics line), `src/build-info.d.ts` (new),
`rust-backend/src/routes/health.rs`, plus QA harness: `qa/vertex-e2e.mjs`, `qa/repro-image-prep.mjs`,
`qa/upload-probe.mjs` (local DB utilities are gitignored).

## Remaining blockers

1. Push/deploy authorization to verify deployment identity end-to-end.
2. Physical Android device for mobile verification.
3. An isolated backend+DB for upload/Studio destructive tests (the scripts now require the gate).
4. Undo/redo of vertex edits not fully provable in automation (selection clears on undo).

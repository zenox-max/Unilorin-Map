# Premium geospatial experience — phased roadmap

Status key: **done** (implemented + tested) · **in progress** (partial,
named backlog) · **planned** (specified, not started) · **rejected for
now** (evidence-based, with revisit triggers).

## Phase 1 — Full application audit · done

`current-map-architecture.md`: renderer, layers, datasets (66 places,
1,531 campus + 8,728 Overture footprints), Three.js models, OSRM/OSM/
Photon/elevation wiring, Studio/backend architecture, working vs
incomplete inventory.

## Phase 2 — OpenGlobus technical evaluation · done

`openglobus-evaluation.md`: version/license/maintenance verified
(0.28.7 stable; 1.0.0-rc.51 RC; Apache-2.0), API surface probed from the
actual rc.51 bundle, compatibility matrix against campus requirements.

## Phase 3 — Isolated OpenGlobus proof of concept · done (negative result)

`poc/openglobus/` + `poc/benchmark.mjs`: globe renders; real campus
GeoJSON loads (66 + 1,531 entities, zero data errors); default terrain
servers 404 for this area; custom AWS-terrarium `RgbTerrain` plumbing
works after a constructor trap; campus-scale imagery/vector rendering
did not complete within the timebox (~1 fps SwiftShader). No app
dependency was added; the PoC remains as a re-runnable artifact.

## Phase 4 — Benchmark against the existing renderer · done (baseline)

Same headless harness: existing app 19–60 fps across SwiftShader runs,
~48–61 MB heap, DOMContentLoaded ~1 s warm; OpenGlobus PoC ~1 fps under
SwiftShader. **GPU re-run (Intel UHD via ANGLE/D3D11, `BENCH_GPU=1`):**
existing app 60/53 fps (2D/pitched-3D), heap ~65 MB; OpenGlobus PoC
44–56 fps — the SwiftShader gap was a software-rendering artifact.
Bundle: application JS ~1.54 MB, worker ~544 KB, GLTFLoader chunk
~642 KB (see audit). **No performance claim in this project is made
without a measurement like this.**

## Phase 5 — Renderer decision · done: retain MapLibre (+ Three.js)

Option A chosen; B/C rejected on current evidence with explicit revisit
triggers (1.0 stable, verified regional terrain, GPU benchmark pass,
proven extrusion workflow). See the evaluation doc §Decision.

## Phase 6 — Shared geographic data architecture · in progress

Done: stable feature IDs across 2D/3D/search/navigation/Studio/profiles;
geo-sync registry propagates published features to dependent systems;
backend `features` store + public feed; community domain tables keyed by
the same IDs. Also done since this roadmap was written:

- **PostGIS spatial column + indexes** (migration 0002 in `server/`):
  generated `geom geometry(Geometry,4326)` from the JSONB payload with a
  GiST index, plus a published/kind index. The public feed now accepts
  `?bbox=minLng,minLat,maxLng,maxLat` (GiST `ST_Intersects`; verified:
  campus box returns all 83 published features, ocean box 0, invalid
  input 400). A separate `geography` column is unnecessary duplication —
  distance/area callers can cast `geom::geography` when needed.
- **Dataset versioning:** `node scripts/dataset-manifest.mjs` writes
  `public/datasets.json` (per-file SHA-256, bytes, feature counts,
  aggregate version stamp; `--check` mode for CI-style staleness
  detection). The app surfaces the stamp in diagnostics and Settings →
  Data Management. Regenerate after every dataset change.

Done since: **duplicate detection as a shared service**
(`src/core/duplicate-detection.ts`, with `haversineM`/`normalizeText`/
`levenshtein` extracted to `src/core/geo-utils.ts` as the single source):
field-survey saves, the Add-a-Place wizard, live OSM merge dedupe and
Studio validation all delegate to it with their original thresholds
preserved. Server-side submission checks remain server-side by design.

## Phase 7 — 2D/3D experience improvements · in progress

Done: signature **globe-to-campus tour** in MapLibre (optional,
cancellable, reduced-motion aware; `tests/manual/globe-tour-test.mjs` 6/6); existing
label prioritisation/collision behaviour of MapLibre symbol layers;
procedural Three.js models already use real footprints + verified
levels/heights (windows, roofs, floors) without fabricated detail.

Backlog (ordered):

1. ~~Defer the actually-loaded `campus_buildings.geojson` (637 KB) fetch
   until after first paint~~ **Done:** footprints load via idle callback
   (3 s cap) with layers inserted below `places-fill`; benchmark shows
   the fetch starting at ~3.4 s, after the ~0.69 s warm load event.
   Dormant-dataset decision **done (maintainer-approved):** the raw
   `overture_buildings.geojson` (8,728 features, 4.6 MB, never fetched —
   verified) moved from `public/` to `data/` — retained for
   provenance/reprocessing (see `data/README.md`), no longer shipped
   unused in `dist/`.
2. ~~Label-collision audit at campus zooms~~ **Done:** `places-labels`
   gained `text-variable-anchor` (top/bottom/left/right) so dense-cluster
   labels place sideways instead of being collision-hidden; verified by
   screenshot at zoom 16.5 in the Faculty of Law/LT cluster. A landmark
   label budget per zoom remains a refinement, not a defect.
3. ~~Camera presets per place type~~ **Done:** selection framing fits
   polygon footprints (panel-aware padding, maxZoom 17.5) and preserves
   the user's pitch/bearing; point places fly to zoom 17 at the current
   orientation; very large areas cap the zoom-out. Verified in-browser
   (pitch 50°/bearing 20° preserved, footprint fills the view). Named
   **viewpoint bookmarks** also ship in the 3D Explorer bar (Overview /
   Library / Senate / Stadium / Mosque), resolved against the live
   places dataset with per-preset pitch/bearing (verified: Stadium
   preset lands exactly on the stadium centroid at pitch 48°).
4. Roof/wall material polish pass on procedural models using only
   documented attributes (no invented architectural detail).

## Phase 8 — Visual design system & motion · in progress

Done: token-based surfaces/typography already in `src/style.css`
(spacing, radii, text scale, ease tokens); new `:focus-visible` outlines
and tabular numerals; tour motion uses MapLibre easing with a
reduced-motion path; existing `prefers-reduced-motion` stylesheet guard.
Screenshot audit pass (home/search/place tabs/directions/settings/mobile,
1440px + 390px) fixed two concrete defects: place-profile tabs now all
fit the panel width at both sizes (measured scrollWidth == clientWidth,
previously the active tab scrolled a neighbour out of view), and the
strong focus outline is scoped to buttons/links/tabs/checkbox/range/select
(inputs keep their border-focus treatment instead of a square red box
around pill fields).

Backlog: loading/empty/error state consistency sweep (community tabs
already have all four states — replicate the pattern in
Studio/directions). Motion tokenisation **done**: remaining ad-hoc
transition durations (splash fade, nav progress fill) moved to a new
`--ease-slow` token; loop animations (spinner/shimmer/compass) are
documented exceptions in the design-system guide.
The token reference itself is now documented in
[../guides/design-system.md](../guides/design-system.md).

## Phase 9 — Map Studio & navigation integration · in progress

Done: Studio publish → live map/search/3D/routing-graph via geo-sync;
router rebuild pack; navigation HUD + rerouting unaffected by renderer
work. **Automatic model regeneration on publish done:**
`mergeStudioIntoMain` now force-syncs building models whenever places
change, so backend publishes from other sessions refresh derived/authored
3D models immediately (previously only on the next Studio interaction).
**Draft-conflict surfacing implemented:** `pullStudioFromServer` now
detects same-ID divergences between the local draft and the server set
and asks (Keep mine / Merge-newer-wins / Take server; dismissal defaults
to merge, so local work is never silently overwritten). Live e2e
verification is pending the concurrent Rust-auth cutover settling
(the seeded Node admin credentials now return 401 from the Rust API and
Studio entry is RBAC-gated), so re-run a divergence drill once auth
stabilises.

## Phase 10 — Performance optimisation & regression · planned

- ~~Re-run `poc/benchmark.mjs` on real GPU hardware~~ **Done
  (2026-12-12, Intel UHD/D3D11):** existing app 60/53 fps pitched-3D,
  OpenGlobus PoC 44–56 fps — both above the ≥30 fps integrated-graphics
  target on this hardware. Keep the harness (with `BENCH_GPU=1`) as the
  regression gate for renderer/bundle claims.
- ~~Lazy-load the Three.js building-model editor/layer behind first use~~
  **Done:** map-layer/procedural/editor are now dynamic-import chunks
  (main application chunk 1,540 → 1,517 KB; editor 47 KB loads only when
  the 3D editor opens), and the **first model sync is deferred to idle
  time** (requestIdleCallback, 3 s cap) so the Three.js core never blocks
  Studio opening or first paint.
- ~~CI workflow~~ **Done:** `.github/workflows/ci.yml` runs the build,
  the dataset-manifest check, and the globe-tour e2e on push/PR.
- ~~Adaptive quality via device heuristics~~ **Done (first-visit
  default):** low-end devices (data-saver, ≤2 GB `deviceMemory`, or ≤4
  cores) start with reduced-detail on; the diagnostics line reports the
  detection. Explicit user settings always win after first save.
  Runtime re-detection mid-session is not implemented.
- Regression suite on every renderer-adjacent change: `npm run build`,
  `tests/manual/navigation-test.mjs`, `tests/manual/geo-sync-test.mjs`, `tests/manual/globe-tour-test.mjs`,
  `tests/manual/place-community-test.mjs`, `tests/manual/open-geo-test.mjs`.

## Future idea — Android app · planned (not started)

**Android app (planned, not started)** — idea only; no Android project exists
and none is being started as part of this roadmap's active phases.

- **Goal:** a dedicated mobile UI (map-first, Explore / You / Contribute,
  bottom sheets, category chips), not a shrunk desktop UI.
- **Constraints:** the desktop app keeps working unchanged, and both apps
  use the same data source. No separate Android campus database.
- **Candidate approaches to evaluate later:** Capacitor (web app in an
  Android WebView) vs native Kotlin.
- **Possible layout:** a sibling folder `unilorin-map-android` reusing
  shared code through a Vite alias.
- **Status:** idea only.

## Next implementation phase (recommended order)

1. ~~**GPU benchmark session**~~ **Done (2026-12-12, Intel UHD):**
   existing app 60/60 fps, OpenGlobus PoC 36–56 fps — recorded in
   `poc/results/` via `BENCH_GPU=1 node poc/benchmark.mjs`.
2. ~~**Dormant-dataset decision** (Phase 7.1)~~ **Done:** raw Overture
   file moved to `data/` (not shipped); deferred campus footprints done.
3. ~~**Dataset versioning + PostGIS geography** (Phase 6)~~ **Done:**
   spatial `geom` column + GiST index, bbox-filtered public feed, and
   the SHA-256 dataset manifest (regenerate with
   `node scripts/dataset-manifest.mjs` after dataset changes).
4. ~~**Design-system audit pass**~~ **Done:** screenshot audit at desktop
   + mobile widths; place tabs fit without scrolling, focus outlines
   scoped correctly (see Phase 8). Remaining Phase 8 backlog:
   typography scale table, panel-motion tokenisation, and replicating
   loading/empty/error states in Studio/directions panels.
5. ~~**Camera presets per place type + automatic model regeneration on
   publish**~~ **Done:** pitch-preserving footprint framing on selection,
   named viewpoint bookmarks in the 3D Explorer bar, and
   `mergeStudioIntoMain` force-syncing 3D models on every publish merge.
   Next user-visible items: loading/empty/error consistency in
   Studio/directions panels and draft-conflict surfacing (Phase 9).

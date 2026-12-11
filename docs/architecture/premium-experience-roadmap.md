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

Same headless harness (SwiftShader caveat — see audit doc): existing app
19–60 fps across runs, ~48–61 MB heap, DOMContentLoaded ~1 s warm;
OpenGlobus PoC ~1 fps at campus view. Bundle: application JS ~1.54 MB,
worker ~544 KB, GLTFLoader chunk ~642 KB (see audit). **No performance
claim in this project is made without a measurement like this.**

## Phase 5 — Renderer decision · done: retain MapLibre (+ Three.js)

Option A chosen; B/C rejected on current evidence with explicit revisit
triggers (1.0 stable, verified regional terrain, GPU benchmark pass,
proven extrusion workflow). See the evaluation doc §Decision.

## Phase 6 — Shared geographic data architecture · in progress

Done: stable feature IDs across 2D/3D/search/navigation/Studio/profiles;
geo-sync registry propagates published features to dependent systems;
backend `features` store + public feed; community domain tables keyed by
the same IDs. Backlog:

- PostGIS `geography` column + spatial indexes (geometries are JSONB today)
- Dataset versioning for the static `public/*.geojson` snapshots
  (content hash / generated-at stamp surfaced in diagnostics)
- Duplicate detection as a shared service (currently: client-side in
  survey/Studio/submissions, server-side on submissions)

## Phase 7 — 2D/3D experience improvements · in progress

Done: signature **globe-to-campus tour** in MapLibre (optional,
cancellable, reduced-motion aware; `globe-tour-test.mjs` 6/6); existing
label prioritisation/collision behaviour of MapLibre symbol layers;
procedural Three.js models already use real footprints + verified
levels/heights (windows, roofs, floors) without fabricated detail.

Backlog (ordered):

1. Decide the dormant raw `overture_buildings.geojson` (8,728 features,
   4.6 MB, never fetched by the app — verified): wire it progressively as
   a context footprint layer, or drop it from `public/` to stop shipping
   ~4.6 MB of unused data in `dist/`. Independently, defer/chunk the
   actually-loaded `campus_buildings.geojson` (637 KB) fetch until after
   first paint.
2. Label-collision audit at campus zooms; landmark label budget per zoom.
3. Camera presets per place type (building framing that respects the
   current pitch instead of forcing a top-down reset).
4. Roof/wall material polish pass on procedural models using only
   documented attributes (no invented architectural detail).

## Phase 8 — Visual design system & motion · in progress

Done: token-based surfaces/typography already in `src/style.css`
(spacing, radii, text scale, ease tokens); new `:focus-visible` outlines
and tabular numerals; tour motion uses MapLibre easing with a
reduced-motion path; existing `prefers-reduced-motion` stylesheet guard.

Backlog: formal typography audit (display/heading/body/metadata/labels
scale table), panel-motion tokenisation for search/results/selection,
loading/empty/error state consistency sweep (community tabs already have
all four states — replicate the pattern in Studio/directions).

## Phase 9 — Map Studio & navigation integration · in progress

Done: Studio publish → live map/search/3D/routing-graph via geo-sync;
router rebuild pack; navigation HUD + rerouting unaffected by renderer
work. Backlog: automatic procedural-model regeneration on publish (so
edited footprints/heights refresh 3D models without manual steps);
conflict surfacing when server and local drafts diverge.

## Phase 10 — Performance optimisation & regression · planned

- Re-run `poc/benchmark.mjs` on real GPU hardware (integrated graphics
  target: ≥30 fps pitched 3D at campus zoom) before any renderer or
  bundle claim; keep the harness as the regression gate.
- ~~Lazy-load the Three.js building-model editor/layer behind first use~~
  **Done:** map-layer/procedural/editor are now dynamic-import chunks
  (main application chunk 1,540 → 1,517 KB; editor 47 KB loads only when
  the 3D editor opens). Three.js core still loads when the model layer
  first syncs during Studio use — deferring that first sync to idle is
  the remaining step.
- Adaptive quality: reduced-detail mode already exists — tie it to
  `deviceMemory`/`hardwareConcurrency` heuristics with a manual override.
- Regression suite on every renderer-adjacent change: `npm run build`,
  `navigation-test.mjs`, `geo-sync-test.mjs`, `globe-tour-test.mjs`,
  `place-community-test.mjs`, `open-geo-test.mjs`.

## Next implementation phase (recommended order)

1. **GPU benchmark session** (maintainer hardware): re-run
   `poc/benchmark.mjs`, record integrated-GPU numbers in
   `poc/results/`. This is the gate for any future OpenGlobus revisit
   and for bundle-splitting claims.
2. **Dormant-dataset decision + deferred campus footprints** (Phase 7.1)
   — the 4.6 MB raw Overture file is never fetched today; either wire it
   progressively or stop shipping it, and defer the 637 KB campus
   footprint fetch until after first paint.
3. **Dataset versioning + PostGIS geography** (Phase 6) before any
   server-side spatial query features.
4. **Design-system audit pass** (Phase 8 backlog) with screenshot
   comparisons per panel state.

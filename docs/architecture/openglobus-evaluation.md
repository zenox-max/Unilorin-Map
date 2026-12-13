# OpenGlobus evaluation — compatibility, proof of concept, decision

Evidence-based evaluation for UNILORIN Maps (December 2026). The
proof of concept lives in [`../../poc/openglobus/`](../../poc/openglobus/)
(isolated page + benchmark harness + captured results); it is **not**
part of the application bundle and adds no dependency to `package.json`.

## What OpenGlobus is (verified)

- **Project:** <https://github.com/openglobus/openglobus> — TypeScript
  WebGL globe/map engine ("from planet to bee"), Apache-2.0 (repo
  `LICENSE.md` and the `1.0.0-rc.51` npm package metadata both say
  Apache-2.0; older npm metadata said MIT — re-check the pinned version's
  license before redistributing).
- **Versions:** latest stable on npm is **0.28.7** (Mar 2026). The
  `master`/next line is **1.0.0-rc.51** (Dec 2026) with a changed API
  (named ESM exports, chunked `lib/og.es.js` + CSS + `lib/res/` fonts).
  The 1.0 line is still a release candidate — API breakage between
  0.28.x namespaces and 1.0-rc named exports is real, and sandbox
  examples import from internal build paths.
- **Dependencies (rc.51):** `@kninnug/constrainautor`, `tz-lookup` /
  `@photostructure/tz-lookup`, `delaunator`, `earcut`, `geotiff`,
  `proj4` — bundled into the chunked ESM build we consumed via CDN.
- **Maintenance:** active (968 stars, frequent rc commits through Dec
  2026, CI, docs at <https://openglobus.github.io/docs/>, examples at
  <https://sandbox.openglobus.org>). React support is a separate package
  (`@openglobus/openglobus-react`) — irrelevant here (vanilla TS app).
- **Verified API surface used by the PoC** (from the rc.51 bundle and
  official sandbox examples): `Globe`, `Planet` (`flyLonLat`,
  `flyExtent`, `stopFlying`, camera), terrain providers
  (`GlobusRgbTerrain`, `MapterhornTerrain`, `RgbTerrain` with custom
  `url` + `encoding:"terrarium"`, `GeoTiffTerrain`, `BilTerrain`,
  `ProceduralTerrain`, `EmptyTerrain`), imagery layers (`XYZ`,
  `OpenStreetMap`, `Bing`, `WMS`), `Vector` layers with `Entity`
  GeoJSON geometry + styles + picking events, labels/billboards,
  `Gltf` models, controls incl. layer switcher, ruler/measurement
  (official extension `@openglobus/ext-ruler`), elevation profile
  control, keyboard/touch navigation controls.

## Compatibility with UNILORIN Maps requirements

| Requirement | OpenGlobus (rc.51, as tested) | Existing MapLibre app |
|---|---|---|
| True globe → campus transition | Native strength (planet camera, `flyLonLat`/`flyExtent`) | Flat-map equivalent implemented (zoom 5 Nigeria → 15.5 campus, pitch-in) — see tour below |
| Multi-resolution terrain | Providers exist, but **both default servers 404'd for the campus area** in this environment (`a/b/c.terrain.openglobus.org`, `tiles.mapterhorn.com`); working DEM required hand-plumbing `RgbTerrain` to the AWS terrarium tiles the app already uses | AWS terrarium DEM hillshade + terrain, working today |
| Satellite imagery | `XYZ` custom layer did not render campus imagery in the PoC timebox (no tile requests observed); built-in OSM layer rendered at globe zoom but returned OSM tile-policy warning tiles | Esri World Imagery layer working, opacity-controlled |
| GeoJSON polygons/polylines | `Vector` + `Entity` works (66 places + 1,531 buildings loaded and registered), styles/picking demonstrated in sandbox examples | Native GeoJSON sources, working |
| Building extrusions / 3D models | No proven extrusion workflow found in the timebox (`bv.Box` exists; glTF via `Gltf` class exists but no campus assets were tested); polygons draped flat in the PoC | `fill-extrusion` working + Three.js procedural models with windows/roofs/floors and version history |
| Labels/billboards, picking | Supported (sandbox examples) | Supported (symbol layers, markers, click handlers) |
| Measurement / elevation profile | Extension/control exists (`ext-ruler`, `ElevationProfileControl`) — extra dependency | No in-app measurement tool (road lengths/distance readouts exist) |
| Navigation (routing/HUD) | Not an OpenGlobus concern — would still need our OSRM HUD ported | Working, tested (navigation e2e) |
| Map Studio editing | Would need a second editor surface or a sync bridge | Working, same datasets |
| Mobile touch | Touch navigation controls exist in the API | Touch-supported MapLibre controls + responsive UI |
| Memory / integrated GPUs | SwiftShader harness: ~1 fps at campus view (software artifact). **Real GPU (Intel UHD, D3D11): 44–56 fps**, heap ~104 MB — interactive on this hardware class | SwiftShader: 19–60 fps across runs; **Intel UHD: 60 fps 2D / 53 fps pitched-3D**, heap ~65 MB |
| API stability | 1.0 still RC; 0.28→1.0 breaking changes | MapLibre GL JS v6 declared, stable usage patterns in-tree |

## Proof of concept (isolated, real campus data)

`poc/openglobus/index.html` loads the real `places.geojson` (66 features)
and `campus_buildings.geojson` (1,531 features) into OpenGlobus vector
layers over terrain/imagery, with tour/imagery/buildings controls and an
FPS/readiness probe (`window.__ogStats`). `poc/benchmark.mjs` measures
both engines headlessly (results in `poc/results/`, screenshots kept as
evidence, including failure states — nothing is hidden).

Findings, in order:

1. **Globe renders** with the built-in OSM layer (first run), but
   `tile.openstreetmap.org` served tile-policy warning tiles at globe
   zoom from this origin — the public tile server is not a reliable
   globe basemap for an app.
2. **Default terrain providers are unusable for this campus area from
   here:** `GlobusRgbTerrain` and `MapterhornTerrain` tile servers
   returned HTTP 404 for every campus tile tried (all zooms).
3. **Custom DEM plumbing works but is undocumented-trap territory:**
   `RgbTerrain` only accepts the AWS terrarium URL when passed as the
   *second* constructor argument — discovered by reading the minified
   bundle, not from the docs/examples. After that fix, tiles loaded
   with no 404s.
4. **Campus-scale render did not complete in the timebox:** at campus
   extent the canvas stayed blank terrain (no imagery, no vector
   polygons visible) with both Esri-XYZ and OSM base layers, and the
   render loop crawled (~1 fps, ~20 frames in 35 s under SwiftShader).
   Root-causing the rc.51 layer/terrain interaction to production
   quality is a multi-day investigation, not a drop-in.
5. **Data loading itself is fine:** all 66 places + 1,531 buildings
   registered as entities with zero errors (same-origin serving was
   required; the Vite dev server sends no CORS headers for `/public/*`
   from foreign origins — a PoC harness issue, solved in the benchmark
   server, not an app issue).

### GPU re-benchmark (same machine, Intel UHD via ANGLE/D3D11)

Re-running `poc/benchmark.mjs` with `BENCH_GPU=1` (real GPU) revises the
performance picture materially:

- Existing app: **60 fps 2D / 53 fps pitched-3D**, heap ~65 MB.
- OpenGlobus PoC: **44 fps at campus view / 56 fps after the tour**,
  heap ~104 MB (latest `poc/results/benchmark.json`). The earlier
  ~1 fps was a SwiftShader (CPU) artifact, not an engine property —
  the performance gate on this hardware is effectively passed.
- Visually (`poc/results/openglobus-campus.png`): AWS-terrarium terrain
  renders, all 1,531 building footprints and place polygons render and
  drape correctly — but **no basemap imagery is visible at campus
  extent** (terrain material only), so the XYZ/OSM layer-at-campus-zoom
  issue above remains unresolved even on GPU.

Decision unchanged for now (RC instability, default terrain servers
404ing, imagery-at-campus unresolved, extrusion workflow unproven), but
the revisit triggers narrow to those items — performance on integrated
graphics is no longer a blocker on this hardware class.

## Decision

**Option A — Retain the existing renderer (MapLibre GL + Three.js),**
with the signature transition implemented inside it (see below).

- Option B (replace 3D with OpenGlobus) is rejected on current evidence:
  RC API instability, broken-by-default terrain for this region,
  unresolved campus-scale rendering, and a second editor/navigation
  port that would put working systems at risk.
- Option C (dual renderer) is rejected *for now*: it would carry two
  WebGL contexts, a second ~1.3 MB chunked engine bundle, a state-sync
  bridge (camera, selection, layers, Studio edits), and double the
  visual-QA surface — to gain a true spherical globe that this
  campus-scale product does not need for its core loops (search,
  walking navigation, Studio editing, place profiles all live at campus
  zoom, where the flat map with pitched 3D already performs).

**Revisit triggers** (re-run the PoC before reconsidering): OpenGlobus
1.0 exits RC; a terrain provider with verified Nigeria coverage at
campus zooms ≤15 is confirmed; **and** an extrusion/building workflow is
proven against `campus_buildings.geojson`. (The GPU-performance trigger
was tested 2026-12-12 on Intel UHD/D3D11: PoC 44–56 fps — passed; see
the GPU re-benchmark above. Imagery-at-campus-zoom remains open.)

## What was implemented instead (within the retained renderer)

The §4 signature experience ships in the current engine: an optional
**globe-to-campus tour** button in the map-tools stack flies
Nigeria overview (zoom 5) → Kwara approach (zoom 10.5, pitch 30) →
campus (zoom 15.5, pitch 52). It is cancellable by any pointer/wheel
interaction, clears its active state on completion/cancel, and takes a
single short transition under `prefers-reduced-motion`. Direct entry
into the campus map remains the default. Verified by
`tests/manual/globe-tour-test.mjs` (6/6: presence/label, mid-flight position,
completion + state clearing, cancellation, reduced-motion, zero page
errors). Supporting polish in the same change: always-visible
`:focus-visible` outlines and tabular numerals for status/meta readouts.

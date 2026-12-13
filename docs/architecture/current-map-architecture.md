# Current map architecture — audit

Verified against the working tree (December 2026). Companion documents:
backend/API audit in [../ARCHITECTURE.md](../ARCHITECTURE.md), renderer
decision in [openglobus-evaluation.md](openglobus-evaluation.md).

## Stack at a glance

| Concern | Current implementation |
|---|---|
| Frontend | Vanilla TypeScript + Vite 8 (`src/application.ts`, ~12.7k lines, imperative DOM; `src/main.ts` bootstrap loads the module registry). No framework (no React/Vue). |
| Map renderer (2D + 3D extrusions) | **MapLibre GL JS** (`maplibre-gl` ^6.20 declared), worker bundled via `?url` import. Style: OpenFreeMap Liberty vector tiles. |
| Satellite imagery | Esri World Imagery (`satellite-imagery`) or Stadia Alidade Satellite (`stadia-imagery`), selectable per device, raster XYZ layers beneath app labels/buildings/routes. Opacity from settings; Esri key via `VITE_ARCGIS_KEY`, Stadia via domain authentication or `VITE_STADIA_API_KEY` fallback. |
| Terrain | AWS Terrain Tiles (terrarium DEM) as MapLibre `raster-dem` source: hillshade layer + terrain exaggeration (preference, default 1.2). Point elevations via backend proxy to an OpenTopoData-compatible service, cached 30 days. |
| 3D buildings (map) | MapLibre `fill-extrusion` layers (places, Overture, context, custom/imported buildings) coloured by category, heights from surveyed `levels × 3 m` / `height_est_m` where present. |
| 3D building models | Three.js (r187): procedural model generator + editor (`src/modules/building-models/`), a MapLibre custom layer rendering models per building with version history; GLB/GLTF campus models via `src/modules/campus-models/` (separate lazy chunk). |
| Routing | OSRM foot profile first, then car, then public demos (`fetchOsrmRoutes`); self-hosted instances via `VITE_OSRM_FOOT_URL` / `VITE_OSRM_CAR_URL`. Alternatives, steps, live GPS HUD with off-route rerouting. Valhalla is a configured-but-inactive slot (health check only). |
| Search | Internal scoring search over the places dataset (exact → prefix → substring → alias → acronym → category → fuzzy), then debounced Photon external results labelled *Outside campus*. |
| Backend (optional) | Node 20 + Express single-file API (`server/src/index.js`), PostgreSQL/PostGIS 16 Docker Compose pair, JWT roles, Multer media, OAuth broker. Frontend `VITE_API_URL` unset = fully local mode. |

## Geographic data architecture

Static authoritative datasets in `public/` (served at the site root and
copied into `dist/`):

| Dataset | Features | Geometry | Role |
|---|---|---|---|
| `places.geojson` | 66 | 61 Polygon, 2 MultiPolygon, 3 Point | Surveyed campus places (stable `uil-*` IDs), floors/heights where surveyed |
| `campus_buildings.geojson` | 1,531 | Polygon | Campus building footprints (custom/imported layer) |
| `context_buildings.geojson` | 94 | Polygon | Surrounding context footprints |
| `data/overture_buildings.geojson` | 8,728 | Polygon | Raw Overture/Google Open Buildings source the campus file was derived from. **Not fetched by the app** (verified: no reference in `src/`); moved out of `public/` into `data/` (see `data/README.md`) so it is retained for provenance/reprocessing but no longer shipped in `dist/` |
| `place-details.json` | keyed by place ID | — | Curated descriptions/photographs without code changes |
| `data/survey/unilorin_survey_*.geojson` | — | mixed | Bundled field-survey exports, merged at load |

Runtime/browser stores (all `localStorage`, versioned keys): map
preferences, settings + profiles, recent searches, field survey + paths,
OSM live cache (30-day TTL), navigation history, Studio draft/published
snapshots + versions + audit + role, backend token/user, geo-sync
registry state, elevation cache, error log, welcome-seen flag.

Server stores (PostgreSQL, additive `CREATE TABLE IF NOT EXISTS`
migrations in `migrate()`): Studio `features` (GeoJSON as JSONB +
`publish_state`), `versions`, `audit_log`, `users`, integration/OAuth
tables, and the community domain (`place_profiles`, `place_media`,
`place_submissions`, `place_ratings`, `place_reviews`, `helpful_votes`,
`suggested_edits`, `content_reports`, `moderation_records`). Media files
live on a storage volume (`MEDIA_DIR`), never inside GeoJSON.

**Identity model:** one stable feature ID per geographic entity across
2D layers, 3D extrusions/models, search, navigation, Map Studio and
place profiles (`uil-*` surveyed, `osm-*` external, `studio-*` edited,
`s-*` field survey, `community-*` published submissions). The geo-sync
registry (`src/modules/geo-sync/`) registers published features into
dependent systems (map layers, search, 3D, validated routing graph,
backend) so a Studio publish propagates without source edits.

## Map Studio architecture

`studioFeatures` draft (localStorage) → optional backend sync
(`POST /api/studio/features/bulk`) → validate (geometry, duplicates,
endpoint connectivity ≤25 m) → publish (server `publish_state` +
version snapshot + audit) → public feed (`/api/public/features`) merged
into the main app on load and after in-session publishes → geo-sync
registration (routing-graph routability, router rebuild pack export for
OSRM). Roles are enforced client-side in local mode and server-side with
the backend.

## Camera & interaction

MapLibre camera throughout: compass reset (north + tilt restore),
zoom in/out, locate (GPS fly-to), fullscreen, basemap mode bar
(Map/Satellite/Terrain/3D), 3D Explorer pitch/bearing sliders, and the
optional **globe-to-campus tour** (Nigeria overview → approach → campus,
cancellable by any map interaction, single short transition under
`prefers-reduced-motion`). Place selection flies to the place (zoom 17);
building selection opens the same details flow. Keyboard: Ctrl+K search,
Escape dismissal stack, arrow-key search navigation.

## Performance baseline (measured, caveated)

Harness: `poc/benchmark.mjs` (Playwright, headless Chromium, viewport
1280×800). **The headless renderer is SwiftShader (CPU Vulkan)** — FPS
figures are a software-rendering baseline for relative comparison, not
end-user device performance; re-measure on real GPUs before drawing
conclusions.

| Metric | Existing app (MapLibre) |
|---|---|
| DOMContentLoaded / load event | ~1.0 s / ~1.7 s (dev server, warm) |
| Resources decoded by settle | 57 requests, ~20.8 MB decoded (incl. GeoJSON datasets + tiles) |
| FPS idle 2D (SwiftShader) | 19–59 across runs (tile-load dependent) |
| FPS pitched 3D, zoom 16.5 (SwiftShader) | 26–60 across runs |
| JS heap after load | ~48–61 MB |
| FPS on real GPU (Intel UHD, ANGLE/D3D11, `BENCH_GPU=1`) | **60 fps 2D / 53 fps pitched-3D**, heap ~65 MB |

Production bundle (`dist/assets`, uncompressed): application JS ~1.52 MB,
MapLibre worker ~544 KB, GLTFLoader chunk ~642 KB (Three.js), campus-models
~6 KB, geo-sync ~13 KB, CSS ~157 KB total. The Three.js building-model
layer/editor now load as separate lazy chunks (map-layer ~3 KB, procedural
~20 KB, editor ~47 KB) on first Studio model sync/open instead of in the
initial bundle. `campus_buildings.geojson` (637 KB, 1,531 features) is
fetched whole but **deferred until idle after first paint** (benchmark:
fetch starts ~3.4 s in, after the ~0.69 s warm load event; layers insert
below `places-fill` to preserve draw order); the raw 8,728-feature
`overture_buildings.geojson` (4.6 MB) is never requested and now lives in
`data/` (not served, not shipped in `dist/`) — see `data/README.md`.

## Working / incomplete / broken

**Working:** 2D map + layers, satellite, terrain toggle, search (internal
+ Photon), Places directory, place profiles with community tabs (backend),
OSRM navigation with HUD/rerouting, Map Studio lifecycle, 3D extrusions +
procedural models + GLB viewer, settings system, Open Geospatial Services
health checks, elevation proxy, globe-to-campus tour.

**Incomplete (documented, not hidden):** Valhalla routing (health-check
slot only; OSRM is the router), PostGIS `geography` column/spatial
indexes (geometries are JSONB today), S3-backed media storage / malware
scanning / server transcoding, CI workflow, tagged releases, live
deployment URL. The Rust backend in `docs/ARCHITECTURE.md` is an
experimental local skeleton, not part of the Compose runtime.

**Known quirks:** dev-console warnings from the external basemap style
(documented in the README); public Overpass instance may be unavailable
from some networks (IP bans/rate limits) — discovery falls back to the
OSM API map fetch; headless/SwiftShader rendering is not representative
of GPU devices and must not be used for performance claims.

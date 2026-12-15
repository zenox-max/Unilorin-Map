<p align="center">
  <picture>
    <source media="(max-width: 767px)" srcset="docs/assets/unilorin-maps-showcase-mobile.png">
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/unilorin-maps-showcase-static.png">
    <img src="docs/assets/unilorin-maps-showcase.gif" alt="UNILORIN MAPS showcase: the University of Ilorin crest and branding beside an animated campus map where roads illuminate, buildings emerge in 2D and 3D, and a route draws to a pulsing destination, with feature highlights for interactive mapping, 3D visualization, Map Studio and smart navigation" width="100%">
  </picture>
  <br>
  <sub><a href="docs/assets/unilorin-maps-showcase-static.png">Static version of the showcase</a></sub>
</p>

<p align="center">
  <strong>Interactive Campus Map</strong> · <strong>3D Campus Visualization</strong> · <strong>Geographic Data</strong> · <strong>Campus Navigation</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/status-in_development-35C6D8?style=flat-square" alt="Project status: in development">
  <img src="https://img.shields.io/github/license/zenox-max/Unilorin-Map?style=flat-square" alt="License: not specified yet">
  <img src="https://img.shields.io/github/languages/top/zenox-max/Unilorin-Map?style=flat-square&color=3178C6" alt="Top language">
  <a href="https://github.com/zenox-max/Unilorin-Map/stargazers"><img src="https://img.shields.io/github/stars/zenox-max/Unilorin-Map?style=flat-square" alt="GitHub stars"></a>
  <a href="https://github.com/zenox-max/Unilorin-Map/issues"><img src="https://img.shields.io/github/issues/zenox-max/Unilorin-Map?style=flat-square" alt="Open issues"></a>
  <img src="https://img.shields.io/github/last-commit/zenox-max/Unilorin-Map?style=flat-square" alt="Last commit">
</p>

<p align="center">
  <a href="#features"><strong>Features</strong></a> ·
  <a href="#screenshots-and-visual-showcase"><strong>Screenshots</strong></a> ·
  <a href="#technology-stack"><strong>Technology</strong></a> ·
  <a href="#architecture-overview"><strong>Architecture</strong></a> ·
  <a href="#installation"><strong>Installation</strong></a> ·
  <a href="#api-documentation"><strong>API</strong></a> ·
  <a href="#roadmap"><strong>Roadmap</strong></a> ·
  <a href="#contributing"><strong>Contributing</strong></a>
</p>

> **Project status:** in active development. The interactive map, internal
> navigation, Map Studio and place/community flows described below are
> implemented; production-hardening items are listed openly in the
> [Roadmap](#roadmap). There are no tagged releases yet.

## About UNILORIN Maps

Campus survey by **Popoola Francis**.

UNILORIN Maps is a dark, interactive 2D/3D/satellite map of the University of
Ilorin campus built on MapLibre GL, surveyed campus GeoJSON data, Esri World
Imagery and AWS terrain tiles. It combines place discovery, turn-by-turn
pedestrian navigation that never leaves the app, an integrated geographic
editor (Map Studio), and — with its optional backend — community place
profiles with photos, videos, ratings, reviews and moderation.

Everything campus-specific is served from data in this repository
(`public/*.geojson`), so the frontend works fully in local mode; the optional
Node/Postgres backend adds accounts, shared publishing, community content and
OAuth integrations.

## Project vision

- **Finding your way:** lecture theatres, hostels, banks, eateries and offices
  are searchable and labelled on campus, not buried in a generic maps app.
- **Walking-first navigation:** routes follow real campus footpaths via OSRM,
  with live guidance instead of external redirects.
- **Improving the map:** students and staff can survey missing places and
  paths in-app and export them back into the dataset.
- **Geographic accuracy:** surveyed campus data is never overwritten by
  external services — OSM additions are deduplicated and source-labelled.

## Screenshots and visual showcase

Captured from the running application (development build). See
[`docs/assets/screenshots/`](docs/assets/screenshots/) for the files and
capture notes.

<p align="center">
  <img src="docs/assets/screenshots/01-main-map.jpg" alt="Main map with sidebar, search, category filters and labelled 3D campus buildings" width="780">
  <br><em>Main map — sidebar, search, category chips and surveyed campus labels</em>
</p>

<p align="center">
  <img src="docs/assets/screenshots/03-place-details.jpg" alt="Life Sciences Library place profile with Overview, Photos, Videos and Reviews tabs" width="780">
  <br><em>Place profile — tabs, ratings area and one-tap Directions</em>
</p>

<p align="center">
  <img src="docs/assets/screenshots/05-3d-campus.jpg" alt="3D campus view with extruded colour-coded buildings and tilt and rotation controls" width="780">
  <br><em>3D campus — extruded buildings with tilt/rotation controls</em>
</p>

<p align="center">
  <img src="docs/assets/screenshots/04-navigation.jpg" alt="Directions panel with a computed walking route from University Library to University Stadium, fastest route card and Start navigation" width="780">
  <br><em>Navigation — computed walk routes with alternatives (never leaves the app)</em>
</p>

<p align="center">
  <img src="docs/assets/screenshots/06-map-studio.jpg" alt="Map Studio editor with tools rail, feature list and background switcher" width="780">
  <br><em>Map Studio — geographic feature editing on the live dataset</em>
</p>

## Features

| Area | Implemented capabilities |
|---|---|
| **Interactive mapping** | MapLibre GL campus map with vector basemap, Esri satellite imagery and AWS terrain; toggleable layers (buildings, footprints, place labels, facilities, terrain); category chips and Quick Access shortcuts |
| **Place discovery** | Instant search (`Ctrl+K`) with internal campus results ranked first; Places directory with filters and distances; “Load latest places from OpenStreetMap” with name/proximity deduplication and 30-day cache; labelled external results via Photon |
| **Place profiles** | Details panel with About, nearby places and directions/save/share actions; real photographs and descriptions from `public/place-details.json`; with the backend: Photos, Videos, Reviews and Information tabs, ratings and helpful votes |
| **Navigation** | Internal turn-by-turn routing on OSRM (foot profile first, driving fallback with walking-pace durations, route alternatives); live HUD with remaining distance/time, arrival clock and next-turn instruction; GPS projection, off-route detection (>50 m) with automatic rerouting, follow-camera, arrival state; honest planned-route summary without GPS permission |
| **3D campus** | Extruded, category-coloured 3D buildings with tilt/pitch and rotation controls, plus a 3D building-modelling workspace in Map Studio |
| **Map Studio** | Draw/select places, buildings, roads and footpaths with snapping; vertex editing; inspector for names, categories, building height/floors and road attributes; layer/feature management; validation (geometry, duplicates, endpoint connectivity ≤25 m); autosaved drafts with undo/redo; publish + version/audit; router-rebuild-pack export |
| **Community (backend)** | Add-a-Place wizard, photo/video contributions, reviews, suggested corrections, moderation queue and publish lifecycle (`draft → submitted → under_review → needs_correction → approved → published`); media validated by magic bytes and served only after approval |
| **Settings & integrations** | 13-section Settings Control Centre with search, profiles and secret-free backups; Open Geospatial Services health panel (a service only shows *Connected* after a real check); optional OAuth connections (Google, Discord, Microsoft) via the backend |

> Anything not listed here — including the Valhalla routing evaluation,
> S3-backed media storage, malware scanning and server-side video
> transcoding — is **planned or under evaluation**, not claimed as shipped.
> See the [Roadmap](#roadmap).

## Interactive map capabilities

- **Basemaps:** OpenFreeMap Liberty vector styles, Esri World Imagery and
  Stadia Maps Alidade Satellite imagery (selectable, imagery-only, controllable
  opacity), and AWS Terrain Tiles DEM with adjustable exaggeration and hillshade.
- **Layers:** toggleable 3D buildings, building footprints, place labels,
  facilities (survey pins) and terrain, with a reduced-detail mode for
  weaker devices.
- **Map tools:** custom compass, zoom, locate and fullscreen controls,
  scale bar, category filter chips, Quick Access shortcuts and recent
  searches — all on the same MapLibre API, rendered by the app itself.
- **Place interaction:** click places, buildings and survey pins for
  details; hover pins, popups and a shared place marker keep orientation
  on dense parts of campus.
- **History-aware navigation shell:** screens (home, search, places,
  directions, place details, add-place, Map Studio, settings) are URL
  routes with browser Back/Forward support and unsaved-work guards, so a
  details panel never destroys the search or map state underneath it.

## 3D visualization

- Extruded, category-coloured 3D buildings generated from the campus and
  context building footprints, with tilt/pitch and bearing controls in the
  dedicated 3D View.
- Procedural Three.js building models (floors, windows, roofs) with an
  in-app modelling editor: models persist per building with version
  history and restore, and render on the map alongside the extrusions.
- GLB/GLTF campus models can be attached/soldered to building IDs for
  richer visualisation (see [Map Studio guide](docs/guides/community-and-studio.md)).

## Map Studio

UNILORIN Map Studio is the integrated geographic editor used to maintain
the dataset the map renders from:

- Draw and edit **places, buildings, roads and footpaths** with snapping,
  vertex editing and a full inspector (names, categories, height/floors,
  road attributes, verification status).
- Validate geometry, duplicates and road/path connectivity; disconnected
  segments are flagged *Needs review* and excluded from routing.
- Autosaved drafts with undo/redo; **publish** merges into the live
  dataset with version snapshots, rollback (administrator) and an audit
  log; the **router rebuild pack** exports a fresh OSM extract with
  published paths injected for OSRM rebuilds.
- Works locally (browser storage, GeoJSON export) and, with the backend,
  as a shared authoritative store with server-enforced
  viewer/editor/reviewer/administrator roles.

Details: [Map Studio, survey & community guide](docs/guides/community-and-studio.md).

## Place discovery

- **Campus-first search:** typo-tolerant scoring (exact → prefix →
  substring → alias → acronym → category → fuzzy) over the surveyed
  dataset, always ranked before any external result.
- **Places directory:** filterable campus directory with distances from
  your location or the map centre, paginated for long lists.
- **Live OpenStreetMap places:** *Load latest places from
  OpenStreetMap* discovers named features in the campus bounding box via
  Overpass (falling back to the OSM API map fetch), deduplicates against
  surveyed places by name and proximity — never overwriting them — and
  caches the result locally for 30 days.
- **Outside-campus geocoding (Photon):** when you search beyond campus,
  Photon results for the surrounding area appear below the campus
  results, explicitly labelled *External* with OpenStreetMap attribution.
  Failures and rate-limits degrade to campus-only results.
- **Place profiles:** short description, cover photograph (or a clean
  category placeholder), community rating, opening hours, facilities,
  accessibility and verified contact/website when they exist — nothing
  is fabricated. With the backend, profiles add photo/video galleries,
  reviews and structured information per category.

## Campus navigation

Directions never leave the app. Routes come from **OSRM over OpenStreetMap
data** — self-hosted foot/car instances when configured
(`VITE_OSRM_FOOT_URL` / `VITE_OSRM_CAR_URL`), then the public OSRM demo
servers; walking durations are recomputed at walking pace when only the
driving profile answers, and the UI says so.

Starting navigation opens a live HUD:

- GPS watch with route projection → remaining distance, journey time,
  arrival clock time, progress bar, next-turn instruction
- Off-route detection (>50 m from the line) with automatic rerouting
  (15 s grace + cooldown), follow-camera toggle, cancel, arrival state
- Without GPS permission it degrades honestly to the planned route summary

Campus footpath coverage is whatever OSM has mapped. Missing links can be
drawn in Map Studio and exported via the router rebuild pack — the app
never fabricates a path OSRM didn't return. Elevation lookups for place
Information go through a cached backend proxy to an OpenTopoData-compatible
service; terrain rendering itself uses AWS DEM tiles.

## Technology stack

<p>
  <img src="https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Vite-646CFF?style=flat-square&logo=vite&logoColor=white" alt="Vite">
  <img src="https://img.shields.io/badge/MapLibre_GL-35C6D8?style=flat-square" alt="MapLibre GL JS">
  <img src="https://img.shields.io/badge/Three.js-000000?style=flat-square&logo=three.js&logoColor=white" alt="Three.js">
  <img src="https://img.shields.io/badge/Node.js-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js">
  <img src="https://img.shields.io/badge/Express-000000?style=flat-square&logo=express&logoColor=white" alt="Express">
  <img src="https://img.shields.io/badge/PostgreSQL/PostGIS-4169E1?style=flat-square&logo=postgresql&logoColor=white" alt="PostgreSQL and PostGIS">
  <img src="https://img.shields.io/badge/Playwright-2EAD33?style=flat-square&logo=playwright&logoColor=white" alt="Playwright">
</p>

| Layer | Technology |
|---|---|
| Frontend | TypeScript + Vite, MapLibre GL JS (map, layers, terrain, satellite), Three.js (procedural 3D buildings) |
| Geographic data | GeoJSON throughout — surveyed places/buildings, Overture Buildings, campus survey exports; OpenStreetMap as the editable source extract |
| Routing & geo services | OSRM (foot/car profiles; public demo or self-hosted), Photon geocoding, Overpass/OSM discovery, OpenTopoData-compatible elevation via backend proxy |
| Backend (optional) | Node.js + Express, PostgreSQL/PostGIS via Docker Compose, JWT auth, Multer media uploads |
| Testing | Playwright + standalone Node end-to-end check scripts (`*-test.mjs`) |

## Architecture overview

<p align="center">
  <img src="docs/assets/architecture.svg" alt="Architecture diagram: browser app fed by GeoJSON datasets, basemap imagery and OSRM routing, with an optional Node/PostgreSQL backend" width="100%">
</p>

<details>
<summary>Mermaid version of the same diagram</summary>

```mermaid
flowchart LR
  DS["public/*.geojson<br/>campus datasets"] --> APP
  IMG["OpenFreeMap · Esri World Imagery<br/>AWS Terrain"] --> APP
  OSRM["OSRM foot / car routing"] --> APP
  GEO["OSM API / Overpass · Photon<br/>OpenTopoData (optional)"] -.-> APP
  subgraph APP["Browser app — Vite + TypeScript"]
    UI["MapLibre UI · Search · Places<br/>Directions HUD · Map Studio · 3D"]
  end
  UI -.->|"VITE_API_URL (optional)"| API["Node/Express API<br/>PostgreSQL / PostGIS"]
  API --- DB[("Studio store · community<br/>media · ratings · audit")]
```

</details>

- **Rendering:** the Vite/TypeScript app renders MapLibre layers (vector
  basemap, Esri imagery, terrain, GeoJSON building/place layers) and Three.js
  extrusions for the 3D views.
- **Data access:** static GeoJSON in `public/` is fetched over HTTP; live OSM
  additions are fetched from the campus bounding box, deduplicated against
  surveyed places and cached in `localStorage` for 30 days.
- **Search:** internal surveyed places always rank first; Photon powers
  labelled external results for places beyond campus.
- **Routing:** OSRM foot profile is tried first (self-hosted before public
  demos), with driving as fallback. Routes are never fabricated — a drawn
  path only routes after an OSRM rebuild.
- **Map Studio:** edits the same GeoJSON datasets; locally it autosaves drafts
  to `localStorage`, and with the backend it syncs to the server feature
  store (publish/version/audit, router-rebuild-pack generation).
- **Integrations:** the backend brokers OAuth for Google/Discord/Microsoft
  with server-side, AES-256-GCM-encrypted token storage. Mapping/rendering is
  never replaced by an integration.

Deeper audit (including the experimental Rust-backend migration plan,
which is *not* part of the Compose runtime): [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Project structure

```text
src/
  application.ts          Main app UI, panels, navigation, settings
  main.ts                 Entry point
  integrations.ts         OAuth / open-geo service clients
  modules/
    building-models/      3D building models + editor
    campus-models/        Campus model viewer
    campus-status/        Campus status data
    geo-sync/             OSM sync, routing graph, taxonomy
    geometry-engine/      Geometry utilities
  core/registry/          Module discovery/loading
public/                   GeoJSON datasets, place details, logo, icons
server/src/index.js       Express API (auth, Studio store, community, OAuth)
docs/                     Architecture, setup/API references, guides, assets
.github/                  Issue and pull-request templates
*-test.mjs                Standalone end-to-end check scripts
```

## Installation

**Prerequisites:** [Node.js](https://nodejs.org/) 20.19+ or 22.12+ (required
by Vite 8), npm, and Git. [Docker Desktop](https://www.docker.com/products/docker-desktop/)
is only needed for the optional backend or self-hosted OSRM.

```bash
git clone https://github.com/zenox-max/Unilorin-Map.git
cd Unilorin-Map
npm install
cp .env.example .env.local   # then edit .env.local (see Configuration)
npm run dev                  # http://localhost:5173
```

The frontend runs immediately in local mode — no backend required.

**Production build** (purely static output in `dist/`):

```bash
npm run build      # type-check + Vite build
npm run preview    # smoke-test the production build
```

Host `dist/` anywhere static files are served. The free, no-card options
that serve at a domain **root** (this app uses absolute asset paths) are
Cloudflare Pages (`<project>.pages.dev` — config in `wrangler.toml`) and
Vercel (`<project>.vercel.app`): build `npm run build`, publish `dist`, set
`VITE_ARCGIS_KEY` in the host dashboard. GitHub Pages project sites serve
under a `/<repo>/` subpath, which this app's absolute paths don't support
without a custom domain at the root; any plain web server serving `dist/`
at the web root also works. GeoJSON in `public/` is copied into `dist/`
automatically.

**Production backend (already deployed, no Docker needed):** the live
site at <https://unilorin-map.pages.dev> is served by Cloudflare Pages via
GitHub Actions; its backend API is the Rust service in `rust-backend/`,
deployed free on **Render** (Blueprint: [`render.yaml`](render.yaml)) with
a **Neon** free Postgres database. The GitHub Actions variables
`VITE_API_URL` / `VITE_STUDIO_API_URL` are set to
`https://unilorin-api.onrender.com` and baked into the production build —
that URL is only called by the frontend; visitors always use the
`.pages.dev` domain. Trade-offs of the free tier: the service sleeps
after ~15 min idle (first request then waits ~1 min to wake) and
API-uploaded media is ephemeral. Full deploy/verify steps:
[`docs/backend-render-neon.md`](docs/backend-render-neon.md).

**Optional local backend (Docker, development only):**

```powershell
docker compose up -d --build     # db on :5433, api on :8787
docker compose down              # stop (data volume kept)
docker compose down -v           # stop AND wipe the database
```

First boot seeds an administrator from `STUDIO_ADMIN_EMAIL` /
`STUDIO_ADMIN_PASSWORD` — **change the defaults** (`JWT_SECRET`,
`POSTGRES_PASSWORD`, admin password) via a root `.env` before any shared
deployment. Then set `VITE_API_URL=http://localhost:8787` in `.env.local`.
Full details (including self-hosted OSRM steps): [docs/development/setup.md](docs/development/setup.md).

## Development setup

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server on http://localhost:5173 |
| `npm run build` | TypeScript check + production build to `dist/` |
| `npm run preview` | Preview the production build |
| `npm --prefix server run dev` | Backend API with `node --watch` (needs Postgres) |
| `npm --prefix server start` | Backend API in production mode |

The repository also contains standalone end-to-end check scripts
(`tests/manual/navigation-test.mjs`, `tests/manual/geo-sync-test.mjs`,
`tests/manual/geo-sync-review-test.mjs`, `tests/manual/studio-id-test.mjs`,
`tests/manual/studio-overhaul-test.mjs`, `tests/manual/place-community-test.mjs`,
`tests/manual/place-community-api-test.mjs`, `tests/manual/open-geo-test.mjs`). They expect the dev server running at
`http://127.0.0.1:5173`; install browsers once with
`npx playwright install chromium`. Media/community API checks additionally
need the backend running. See [CONTRIBUTING.md](CONTRIBUTING.md) for the
contribution workflow.

> **Note:** a few dev-console warnings (`highway-shield-*` filters, a missing
> `"office"` sprite, a Vite “Unauthorized” pill) come from the external
> basemap style/dev overlay, not this app, and do not appear in production
> builds.

Adding real place photos/descriptions needs no code changes: add an entry
keyed by place `id` to `public/place-details.json` (ids come from
`public/places.geojson`), optionally placing images in `public/photos/` and
referencing `"/photos/<file>"` — then rebuild/redeploy.

## Environment configuration

Copy `.env.example` to `.env.local` for the frontend; never commit real keys
(`.env` and `.env.*` are git-ignored — only the `.example` templates are
tracked).

| Frontend variable | Purpose |
|---|---|
| `VITE_ARCGIS_KEY` | Esri World Imagery key (optional; restrict by referer in the Esri dashboard) |
| `VITE_STADIA_API_KEY` | Stadia Maps key fallback for Alidade Satellite. Prefer **domain authentication** (register the deployed origin in the Stadia dashboard); localhost works keyless. Never commit a real key |
| `VITE_API_URL` | Backend API base — leave unset for local-only mode |
| `VITE_HEX_BRIDGE_URL` | Local Hex voice bridge for voice search/typing (default `http://127.0.0.1:8799`; start with `npm run hex-bridge`) |
| `VITE_OSRM_FOOT_URL` / `VITE_OSRM_CAR_URL` | Self-hosted OSRM instances (unset = public demo servers) |
| `VITE_PHOTON_URL` | Geocoding for places outside campus (default: public Photon) |
| `VITE_OVERPASS_URL` / `VITE_OSM_API_URL` | Live OSM place discovery endpoints |
| `VITE_ELEVATION_URL` | Elevation service for local mode (default: OpenTopoData SRTM; backend mode uses the server proxy) |
| `VITE_VALHALLA_URL` | Optional — Valhalla is evaluated but OSRM remains the active router |

Backend variables (see `server/.env.example`): `DATABASE_URL`, `JWT_SECRET`,
`STUDIO_ADMIN_EMAIL/PASSWORD`, `PUBLIC_API_URL`, `FRONTEND_URL`,
`INTEGRATION_ENC_KEY` (64 hex chars), `ELEVATION_URL`, `MEDIA_DIR` and media
size limits, plus optional `GOOGLE_*` / `DISCORD_*` / `MICROSOFT_*` OAuth
clients (redirect URI `http://localhost:8787/api/integrations/callback/<provider>`).
Until OAuth credentials exist, integration cards honestly show *Awaiting
configuration*. Self-hosting steps for OSRM and the OAuth providers are in
[docs/development/setup.md](docs/development/setup.md).

## API documentation

The optional backend exposes a JSON API under `/api` (base
`http://localhost:8787` locally). Authentication is a Bearer JWT from
`POST /api/auth/login`; roles are `viewer < editor < reviewer <
administrator`, enforced server-side. There is no generated OpenAPI spec —
the maintained reference is [docs/development/api.md](docs/development/api.md),
grouped as:

- **Health & public data** — `/api/health`, `/api/public/features`,
  `/api/geo/elevation`
- **Accounts** — register/login/me, administrator role changes
- **Map Studio store** — feature upsert/publish/rollback, versions, audit,
  router rebuild pack
- **Community places** — profiles, media upload/serving, ratings, reviews,
  suggested edits, submissions and moderation
- **App integrations** — OAuth catalog, connect/handoff/callback, test,
  disconnect/revoke, on-demand sync

The frontend also works entirely without the API (local mode); setting
`VITE_API_URL` connects it. An experimental Rust backend skeleton is
documented in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — it is not part
of the Docker Compose runtime, and the Node API above is the production
implementation.

## Data sources and attribution

Base map © OpenFreeMap / OpenMapTiles contributors · Imagery © Esri, Vantor,
Earthstar Geographics · Stadia Alidade Satellite © CNES, Distribution Airbus
DS, Airbus DS, PlanetObserver (Contains Copernicus Data), Stadia Maps ·
Buildings © Overture Maps & OpenStreetMap contributors · Terrain © AWS Terrain
Tiles · Routing © OpenStreetMap/OSRM · Geocoding © Photon contributors /
OpenStreetMap contributors · Discovery © OpenStreetMap contributors (ODbL) ·
Elevation © OpenTopoData (SRTM).

## Security considerations

- **Secrets live in environment files only.** `.env` / `.env.local` are
  git-ignored; only `.example` templates are tracked. Settings backups
  export/import never include secrets or tokens.
- **Change every default before shared deployment:** `JWT_SECRET`,
  `POSTGRES_PASSWORD`, the seeded administrator password, and
  `INTEGRATION_ENC_KEY` (see [setup guide](docs/development/setup.md) and
  [Security/guide notes](docs/guides/community-and-studio.md)). Serve the
  API and any self-hosted OSRM over HTTPS.
- **Accounts & roles:** passwords are bcrypt-hashed; JWTs are verified
  server-side and role checks (`viewer → administrator`) gate Studio
  publishing, moderation and role changes. Registration cannot
  self-escalate privileges.
- **OAuth tokens** are exchanged server-side and stored AES-256-GCM
  encrypted; the frontend never sees provider tokens.
- **Community media** is validated on the server by file magic bytes
  (never the extension), size- and rate-limited, stripped of EXIF/GPS
  metadata before upload, stored outside GeoJSON records, and only
  served publicly after moderation approval.
- **Browser keys:** the Esri key is a frontend variable and must be
  referer-restricted in the Esri dashboard. Stadia Maps should use domain
  authentication (add the production origin in the Stadia dashboard); a
  `VITE_STADIA_API_KEY` fallback must stay out of source control. Stadia
  satellite imagery is used for map visualisation only: do not extract,
  bulk-download, permanently cache or redistribute tiles. The open geo
  services (Photon, Overpass, OSRM, elevation) need no keys; self-host them
  via the documented `VITE_*_URL` variables for production independence.
- Back up the PostgreSQL volume and the media directory volume when the
  backend is used; neither is covered by static `dist/` backups.

## Roadmap

Implemented already: interactive 2D/satellite/3D map, internal OSRM
navigation, Map Studio with publish/rollback, community place profiles
with moderated media/reviews, and the open geospatial services stack
(Photon/Overpass/OSRM/elevation proxy) replacing paid mapping APIs.

- [x] Add a `LICENSE` file (owner-chosen all-rights-reserved terms — see
      [License](#license); switching to MIT/Apache-2.0 is a one-file change
      via [presentation recommendations](docs/github/presentation.md#license-visibility))
- [ ] Publish a live deployment URL and tag the first release
- [ ] Production media hardening: S3-compatible storage with signed uploads,
      malware scanning, server-side video transcoding/thumbnails
- [ ] Evaluate switching pedestrian routing to a self-hosted Valhalla
      instance (OSRM foot remains active until then)
- [ ] PostGIS `geography` column + spatial indexes for server-side queries
- [x] CI workflow running the build, dataset-manifest check and globe-tour e2e on pull requests (`.github/workflows/ci.yml`)
- [ ] Refresh screenshots in `docs/assets/screenshots/` as the UI evolves

## Contributing

Contributions are welcome — bug fixes, dataset corrections, documentation and
features alike. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, testing
expectations and the pull-request checklist. In short: fork, branch
(`git checkout -b fix/your-change`), keep the change focused, verify with
`npm run build` and the relevant `*-test.mjs` checks, then open a pull
request describing what changed and how you tested it.

**Reporting bugs:** open an [issue](https://github.com/zenox-max/Unilorin-Map/issues/new)
with the browser, steps to reproduce, expected vs actual behaviour, and any
console errors. **Feature requests** are equally welcome — describe the
problem it solves. For place data, prefer the in-app *Saved & add place /
Contribute* flows so reports carry coordinates and provenance.

## License

The [`LICENSE`](LICENSE) file reserves all rights by default: no part of
this repository may be copied or redistributed without prior written
permission from the copyright holder. (This is a deliberate owner choice —
see [presentation recommendations](docs/github/presentation.md#license-visibility)
if open-source terms are ever preferred.) The University of Ilorin name
and crest belong to the University; they appear here to identify the
campus this independent project maps, and do not imply official
affiliation or endorsement. Third-party data and services remain under
their own licences/terms (see
[Data sources and attribution](#data-sources-and-attribution)).

## Acknowledgements

- The **University of Ilorin** — campus, community and the crest shown
  above identifying the place this independent project serves.
- **OpenStreetMap contributors** (ODbL) — the underlying map data, routing
  network and place discovery source.
- **OpenFreeMap / OpenMapTiles**, **Esri / Vantor / Earthstar Geographics**,
  **AWS Terrain Tiles / Tilezen**, and **Overture Maps** — basemap, imagery,
  terrain and building data.
- The **OSRM**, **Photon**, **Overpass** and **OpenTopoData** open-source
  projects and their public instances.
- **MapLibre GL**, **Three.js**, **Vite**, **TypeScript**, **Node.js/Express**
  and **PostgreSQL/PostGIS** — the foundations this code is built on.
- Everyone who surveys, corrects and reviews campus places through the
  in-app contribution flows.

---

<p align="center">
  <sub>UNILORIN Maps — Explore · Navigate · Discover · <a href="https://github.com/zenox-max/Unilorin-Map#readme">Back to top</a></sub>
</p>

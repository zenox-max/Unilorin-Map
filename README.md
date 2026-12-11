# UNILORIN Maps

Premium dark campus mapping platform for the University of Ilorin —
explore, navigate and discover surveyed campus places on an interactive
2D/3D/satellite map (MapLibre GL + Esri World Imagery + AWS Terrain).

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173
```

Dev settings (`VITE_ARCGIS_KEY`) live in `.env.local` — never commit secrets
to a public repo. Restrict the ArcGIS key by referer in the Esri dashboard.

## Build & deploy (production)

```bash
npm run build      # runs tsc + vite build → outputs static site to dist/
npm run preview    # smoke-test the production build locally
```

`dist/` is a fully static site (single page, no server routing), so it can be
hosted anywhere static files are served:

- **Netlify / Vercel / Cloudflare Pages:** import the repo, build command
  `npm run build`, publish directory `dist`. Add `VITE_ARCGIS_KEY` as an
  environment variable in the host dashboard (same value as `.env.local`).
- **GitHub Pages:** run the build, then publish the `dist/` folder
  (e.g. with the `gh-pages` package or a GitHub Actions deploy step).
- **Any plain web server:** copy the contents of `dist/` to the web root.
  The GeoJSON files in `public/` are copied into `dist/` automatically.

## Navigation engine (internal — no external redirects)

Directions never leave the app. Routes come from **OSRM over OpenStreetMap
data** (foot profile first, then the project-osrm demo server as fallback;
walking durations are recomputed at walking pace when only the driving
profile answers, and the UI says so). Starting navigation opens a live HUD:

- GPS watch with route projection → remaining distance, journey time,
  arrival clock time, progress bar, next turn instruction
- Off-route detection (>50 m from the line) with automatic rerouting
  (15 s grace + cooldown), follow-camera toggle, cancel, arrival state
- Without GPS permission it degrades honestly to the planned route summary

Campus footpath coverage is whatever OSM has mapped. Missing links can be
drawn in-app (see *Contribute* below) and exported for the routing network —
the app never fabricates a path OSRM didn't return.

### Self-hosting OSRM (optional, for production scale)

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/)
(WSL2 backend on Windows). Since this app only routes on the UNILORIN
campus, skip the whole-Nigeria extract: take a small bounding-box cut from
the OSM API instead (a few MB, processes in minutes, <1 GB disk). The box
below covers campus plus generous approach roads:

```powershell
# 1) Folders + campus-only OSM extract (bbox = minLng,minLat,maxLng,maxLat)
New-Item -ItemType Directory -Force C:\Users\LENOVO\osrm-data\foot, C:\Users\LENOVO\osrm-data\car
# (OSM API caps a bbox at 50k nodes — this box is ~8.6k and covers all of campus)
curl.exe -o C:\Users\LENOVO\osrm-data\foot\ilorin.osm "https://api.openstreetmap.org/api/0.6/map?bbox=4.63,8.45,4.71,8.52"
Copy-Item C:\Users\LENOVO\osrm-data\foot\ilorin.osm C:\Users\LENOVO\osrm-data\car\

# 2) Foot instance (:5001) — MLD pipeline
docker run -t -v "C:/Users/LENOVO/osrm-data/foot:/data" osrm/osrm-backend osrm-extract -p /opt/foot.lua /data/ilorin.osm
docker run -t -v "C:/Users/LENOVO/osrm-data/foot:/data" osrm/osrm-backend osrm-partition /data/ilorin.osrm
docker run -t -v "C:/Users/LENOVO/osrm-data/foot:/data" osrm/osrm-backend osrm-customize /data/ilorin.osrm
docker run -d --restart unless-stopped --name osrm-foot -p 5001:5000 -v "C:/Users/LENOVO/osrm-data/foot:/data" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm

# 3) Car instance (:5000) — same, with car.lua
docker run -t -v "C:/Users/LENOVO/osrm-data/car:/data" osrm/osrm-backend osrm-extract -p /opt/car.lua /data/ilorin.osm
docker run -t -v "C:/Users/LENOVO/osrm-data/car:/data" osrm/osrm-backend osrm-partition /data/ilorin.osrm
docker run -t -v "C:/Users/LENOVO/osrm-data/car:/data" osrm/osrm-backend osrm-customize /data/ilorin.osrm
docker run -d --restart unless-stopped --name osrm-car -p 5000:5000 -v "C:/Users/LENOVO/osrm-data/car:/data" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm

# 4) Test (expect JSON "code":"Ok")
curl.exe "http://localhost:5001/route/v1/foot/4.6718,8.4799;4.672456,8.483268?overview=false&steps=true"

# 5) Point the app at it (.env.local for dev; host dashboard env for prod)
#    VITE_OSRM_FOOT_URL=http://localhost:5001
#    VITE_OSRM_CAR_URL=http://localhost:5000
```

Manage with `docker ps`, `docker logs osrm-foot`, `docker stop osrm-foot`.
In production serve OSRM over HTTPS (reverse proxy) — browsers block HTTP
calls from HTTPS pages. Refresh data by re-running steps 2–3 monthly.

## Live OpenStreetMap places

`public/places.geojson` is a surveyed snapshot. To pick up newer OSM edits
(lecture theatres, eateries, bus stops…), open **Places → Load latest places
from OpenStreetMap**: the app fetches the campus bounding box from the OSM
API, deduplicates against surveyed/saved places by name + proximity (never
overwriting them), and caches the result in `localStorage` for 30 days.
Overpass mirrors were evaluated and are unusable from many networks
(banned/whitelisted/403), hence the plain API. Esri provides imagery only —
no place data is taken from Esri.

## Contribute: places, corrections, paths & review

In **Saved & add place**:

- **Add place** (tap map or GPS) with photo URL; new records start
  `provisional`. Duplicate guard warns within 30 m of an existing place.
- **Pedestrian path**: tick *"This is a pedestrian path"*, tap to draw,
  validated (≥2 points, ≥20 m, no near-duplicate taps) and saved as a line.
- **Edit** any saved record; **Submit → Verify/Reject** moves it through
  `provisional → submitted → verified|rejected` (stored locally, exported).
- **Report incorrect location** (place details → More) files a linked
  correction report as a `submitted` record for review.
- **Export** downloads one GeoJSON with places + paths and their statuses;
  re-importing it deduplicates by id/name+location.

## Adding real place data (photos & descriptions)

Place details automatically show a real photograph/description when one is
supplied. You never need to edit code:

1. Open `public/place-details.json` — it's keyed by place `id`
   (ids come from `public/places.geojson`, e.g. `uil-main-university-library`).
2. Add an entry per place:

```json
{
  "uil-main-university-library": {
    "description": "The central university library, providing access to academic resources and research materials.",
    "photograph": "https://your-cdn.example/library.jpg"
  }
}
```

Only real photos you have the right to use, please. Local files also work:
put images in `public/photos/…` and reference them as `"/photos/library.jpg"`.
Rebuild/redeploy after editing. Places without an entry keep the styled
initials header — nothing breaks.

New places discovered on the ground don't need this file at all: use
**Saved & add place → + Add place** in the app, tap the map or use GPS, then
**Export** the survey GeoJSON and merge it into the dataset.

## Console warnings you can ignore

In dev you may see warnings about `highway-shield-*` filters, a missing
`"office"` sprite image, and a Vite "Unauthorized" pill. These come from the
external OpenFreeMap Liberty basemap style / dev overlay, not this app, and
do not appear in production builds.

## Settings Control Centre & App Integrations

**Settings** (sidebar gear or Settings nav) opens a 12-section control
centre — General, Map & Display, Navigation, Map Studio, App Integrations,
Data Management, Location, Performance, Privacy & Security,
Personalization, Developer, About — with in-panel search (Ctrl+K while open),
per-section reset, configuration profiles (Normal / Navigation / Surveying /
Low Performance / Developer + your own), and settings backup export/import
(no secrets/tokens in backups). Every toggle/range drives the real systems:
theme/units/coordinate formats, MapLibre layers/3D/terrain/zoom/pitch/
imagery opacity, OSRM navigation behaviour (alternatives, rerouting, voice,
arrival radius, history), Studio snapping/autosave/undo/publish-confirm,
GPS accuracy/follow, performance modes, history retention, accent/density.

**App Integrations** is a real OAuth connection manager on the backend —
it never replaces the MapLibre/Esri/OSM renderer or navigation:

- **Google Account** (OIDC identity) with individually authorisable services:
  Drive (`drive.file`), Calendar (`calendar.events.readonly`), Photos
  (`photoslibrary.readonly` — restricted; Picker-only until Google verifies
  the app). Least-privilege scopes are requested only when you enable a service.
- **Discord** (`identify`), **Microsoft OneDrive** (`Files.Read` + `User.Read`)
  via the same generic OAuth engine (Authorization Code + PKCE, state,
  nonce where applicable, server-side token exchange, AES-256-GCM encrypted
  token storage, refresh on test, revoke on disconnect).
- **Esri ArcGIS / OpenStreetMap** are built-in services with live tests.
  (Google *Account* OAuth above is unrelated to mapping services and is
  preserved as-is; there is no Google Maps Platform dependency.)

Setup (5 minutes per provider): create an OAuth client in the provider's
developer console with redirect URI
`http://localhost:8787/api/integrations/callback/<provider>`
(`google` | `discord` | `microsoft`), put the client id/secret in the
backend env (`GOOGLE_CLIENT_ID`, `DISCORD_CLIENT_ID`, … — see
`server/.env.example`), set `INTEGRATION_ENC_KEY` (64 hex chars), rebuild
(`docker compose up -d --build api`), then **Settings → App Integrations →
Connect**. Until credentials exist, cards honestly show
*Awaiting configuration* and Connect stays disabled — no fake states.
Disconnect removes server tokens; Revoke additionally calls the provider's
revocation endpoint where one exists (Google).

## Open Geospatial Services (no paid mapping APIs)

**Settings → Open Geospatial Services** shows independent configuration and
health for the open geo stack. A service is only ever marked *Connected*
after a real health check succeeds (status is stored device-locally and
shows the last check time/detail):

| Service | Role | Default endpoint (env override) |
|---|---|---|
| OpenStreetMap / Overpass | External place discovery (`Places → Load latest…`, cached 30 days, deduped against surveyed places, source-labelled; rate-limits fall back to the OSM API map fetch) | `VITE_OVERPASS_URL` = `https://overpass-api.de/api/interpreter`, `VITE_OSM_API_URL` = `https://api.openstreetmap.org` |
| Photon Geocoding | Autocomplete for places outside campus (internal UNILORIN results always rank first; Photon results are labelled *External*, debounced, cached in-session 30 min) | `VITE_PHOTON_URL` = `https://photon.komoot.io` |
| OSRM Routing | Active navigation (foot profile first, alternatives + turn-by-turn; self-hosted tried before public demos) | `VITE_OSRM_FOOT_URL` / `VITE_OSRM_CAR_URL` (`http://localhost:5001` / `:5000` here) |
| Valhalla Routing | Optional pedestrian alternative — **evaluated, not installed by default**: it needs a built tile set from the campus OSM extract, while OSRM foot already runs self-hosted with alternatives. Set `VITE_VALHALLA_URL` (e.g. `http://localhost:8002`) after self-hosting to enable its real pedestrian-route health check; navigation stays on OSRM until a Valhalla adapter is switched on. | `VITE_VALHALLA_URL` (unset) |
| Elevation Service | Point elevations in place *Information* (OpenTopoData-compatible, cached 30 days per rounded coordinate, throttled ~1 req/s) | `VITE_ELEVATION_URL` = `https://api.opentopodata.org/v1/srtm90m` |

Map rendering stays MapLibre + Esri World Imagery; reviews/ratings/media
stay in UNILORIN's own database; nothing external overwrites surveyed
campus data, and the campus dataset keeps working when a public service is
unreachable. To self-host, build the frontend with the `VITE_*_URL`
variables pointing at your instances (see `.env.example`).

## UNILORIN Map Studio (integrated editor)

Open **Map Studio** in the left nav (or Settings → *Open UNILORIN Map
Studio*). It edits the same datasets as the main app — no separate copy:

- **Tools:** Select, Place (point), Building (footprint polygon), Road and
  Footpath (lines, `vehicle`/`pedestrian` attributes distinguish them),
  Edit vertices (drag points), Delete. Drawing snaps to nearby vertices.
- **Inspector:** name, category, aliases, description, photograph URL,
  floors/height for buildings; road type, surface, width, one-way and
  access flags for roads/paths; verification status per feature.
- **Layers & features:** per-kind visibility toggles and a grouped feature
  list seeded from `places.geojson` + your survey + saved paths.
  *Load OSM roads for editing* pulls named OSM highways in the campus bbox
  (keeping their OSM way ids for export).
- **Drafts:** autosaved to `localStorage` (`unilorin-studio-draft-v1`) and
  recovered on reopen. Undo/redo (Ctrl+Z / Ctrl+Shift+Z), explicit discard
  via rollback.
- **Validate:** geometry/bounds/name checks, duplicate detection, and
  road/path endpoint connectivity (≤25 m to another segment or place).
  Disconnected segments are warned, never silently treated as routable.
- **Publish:** merges places/buildings into the live dataset (search,
  details, layers, 3D extrusions update immediately; persisted and
  re-merged on reload) and roads/paths into the saved-paths layer. A
  version snapshot + audit entry are recorded (`localStorage`); only
  Administrators can roll a draft back to a previous version.
- **Router rebuild pack:** downloads a fresh campus OSM extract with your
  published roads/paths injected as real OSM ways (endpoints snapped to
  existing nodes ≤15 m) plus `rebuild-router.ps1`. Run it in PowerShell to
  rebuild your local OSRM containers — new paths only route after that,
  by design. A drawn line is never auto-treated as navigable.
- **Roles:** Viewer (read-only) · Editor (drafts; may submit, not verify)
  · Reviewer (can verify) · Administrator (publish + rollback). This is a
  client-side role switcher for this local-first app — there is no backend
  or account system in this project, so for multi-user review you'd add a
  server (e.g. PostGIS) behind the same GeoJSON contract; the audit log
  format already matches that shape.

## Backend API (optional but recommended)

A small Node/Express + Postgres (PostGIS image) service in `server/` +
`docker-compose.yml` provides accounts/roles, the authoritative Studio
feature store, publish/version/audit, and router-rebuild-pack generation.
The frontend works without it (local mode); set `VITE_API_URL` to use it.

```powershell
docker compose up -d --build     # db on :5433, api on :8787
docker compose down              # stop (data volume kept)
docker compose down -v           # stop AND wipe the database
```

First boot seeds an administrator from `STUDIO_ADMIN_EMAIL` /
`STUDIO_ADMIN_PASSWORD` (defaults `admin@unilorin.local` / `admin1234` —
**change these** via a root `.env` used by compose, e.g.
`JWT_SECRET=…`, `POSTGRES_PASSWORD=…`, before any shared deployment; the
seed only runs when that admin doesn't exist yet). Sign in from the Map
Studio header: your local draft is pushed first (never discarded), then
the server set becomes authoritative; edits auto-push, Publish also
publishes server-side, and the public feed (`GET /api/public/features`)
is merged into the main app for every visitor. Roles are enforced
server-side: viewer (read) · editor (drafts) · reviewer (verify) ·
administrator (rollback, role changes). Geometries are stored as GeoJSON
JSONB for now — the PostGIS container is ready for a generated
`geography` column / spatial indexes when queries need them.

## Community places: profiles, photos & videos, ratings, reviews, moderation

Place profiles are **tabs on the existing place panel** (Overview · Photos ·
Videos · Reviews · Information) and sit on top of the same place records —
the map, search, navigation and Studio are untouched. The shared place
header (initials tile + category label + verified badge, cover photograph
behind a scrim when one is approved) is one component used by every place.

**Contribute** (on any place) offers *Add photos*, *Add videos*, *Write a
review* and *Suggest a correction*. **Places → Add a Place** opens a
4-step wizard (basic info with category-specific fields → map/GPS/coordinate
location with boundary drawing and duplicate review → photos/videos with
captions, reordering and cover choice → preview & submit; drafts save to
the server). **My contributions** lists everything you submitted with its
status, and **Moderation queue** (reviewer+) is where submissions, media,
reviews, suggested edits and reports are approved/rejected.

Lifecycle: `draft → submitted → under_review → needs_correction → approved
→ published` (plus `rejected`/`archived`). Only an **administrator
publishes** an approved submission; publishing upserts it into the same
`features` store Studio uses, so it appears on the map and in search via
the existing public feed. Suggested edits never overwrite a place — a
reviewer approving one applies it to the place *profile* only. Ratings are
one-per-user (update/remove anytime, aggregates always computed from the
stored ratings); reviews enter moderation as *pending* (visible to their
author) and carry the author's star rating. Helpful votes work on reviews
and media (media sort: recent/popular/oldest; review sort:
recent/highest/lowest/helpful, paginated).

Backend (`server/src/index.js`, additive migration): `place_profiles`,
`place_media`, `place_submissions`, `place_ratings`, `place_reviews`,
`helpful_votes`, `suggested_edits`, `content_reports`,
`moderation_records` — keyed by the stable geographic feature id, so
static GeoJSON places and Studio features keep working unchanged.
Media files live on a storage volume (`MEDIA_DIR`, `api-media` Docker
volume by default — point it at object-storage-backed storage in
production), are validated server-side by **magic bytes** (never the
extension), size-limited (15 MB images / 100 MB video, rate-limited per
user), stored under random names and served through
`GET /api/media/:id/content` (approved = public; pending = contributor or
reviewer only). The browser re-encodes photos through a canvas before
upload, which strips EXIF/GPS metadata and compresses them, and generates
video poster thumbnails. Unsigned/unapproved media is never public.
Any signed-in user may contribute; reviewers moderate; administrators
publish and roll back (same role model as Studio).

Without `VITE_API_URL` the app stays in local mode: community tabs explain
that contributions need the backend instead of silently discarding work,
and the existing offline survey flow is unaffected.

Tests: `node place-community-api-test.mjs` (28 API checks) and
`node place-community-test.mjs` (29 Playwright checks: header spacing across
categories + mobile, tabs, sign-in gate, rating submit/update, review
lifecycle, photo/video contribution, suggested corrections, moderation
queue approvals, Add-a-Place → approve → publish, persistence, review
deletion). Production hardening still to configure: S3-compatible media
storage + signed uploads, malware scanning, and server-side video
transcoding/thumbnails (posters are currently generated in the browser).

## Data attribution

Base map © OpenFreeMap / OpenMapTiles contributors · Imagery © Esri,
Vantor, Earthstar Geographics · Buildings © Overture Maps & OpenStreetMap
contributors · Terrain © AWS Terrain Tiles · Routing © OpenStreetMap/OSRM.

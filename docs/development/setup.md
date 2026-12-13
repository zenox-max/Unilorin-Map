# Development setup & configuration

Everything needed to run UNILORIN Maps locally — frontend-only, with the
optional backend, and with self-hosted routing. For the quick start, see
[Installation](../../README.md#installation) in the README.

## Prerequisites

- Node.js 20.19+ or 22.12+ (required by Vite 8) and npm
- Git
- Docker Desktop — only for the optional backend (PostgreSQL/PostGIS + API)
  or self-hosted OSRM

## Run the frontend (local mode)

```bash
git clone https://github.com/zenox-max/Unilorin-Map.git
cd Unilorin-Map
npm install
cp .env.example .env.local   # then edit .env.local (see below)
npm run dev                  # http://localhost:5173
```

The frontend runs immediately in **local mode** — no backend required.
Survey contributions and Map Studio drafts are stored in the browser
(`localStorage`) and exported as GeoJSON.

## Production build & static hosting

```bash
npm run build      # tsc + vite build → static site in dist/
npm run preview    # smoke-test the production build locally
```

`dist/` is a fully static site, so it can be hosted anywhere static files
are served:

- **Cloudflare Pages (recommended free option):** `wrangler.toml` at the
  repo root carries the build config; connect the repo (or run
  `npx wrangler pages deploy dist`) and you get a free
  `<project>.pages.dev` origin — served at the domain root, which this
  app's absolute asset/data paths require. **Vercel** (`*.vercel.app`)
  works the same way. Set `VITE_ARCGIS_KEY` (and `VITE_API_URL` if you
  deploy the backend) in the host dashboard.
- **GitHub Pages:** only clean with a custom domain mounted at the root —
  project sites live under a `/Unilorin-Map/` subpath, which breaks this
  app's absolute `/places.geojson`-style fetches without a base-path change.
- **Any plain web server:** copy the contents of `dist/` to the web root.
  The GeoJSON files in `public/` are copied into `dist/` automatically.

## Environment configuration

Copy `.env.example` to `.env.local` for the frontend. Never commit real
keys: `.env` and `.env.local` are git-ignored; only the `.example`
templates are tracked.

| Frontend variable | Purpose |
|---|---|
| `VITE_ARCGIS_KEY` | Esri World Imagery key (optional; restrict by referer in the Esri dashboard) |
| `VITE_STADIA_API_KEY` | Stadia Alidade Satellite key fallback (optional). Prefer domain authentication in the Stadia dashboard; localhost is keyless. Never commit a real key |
| `VITE_API_URL` | Backend API base — leave unset for local-only mode |
| `VITE_OSRM_FOOT_URL` / `VITE_OSRM_CAR_URL` | Self-hosted OSRM instances (unset = public demo servers) |
| `VITE_PHOTON_URL` | Geocoding for places outside campus (default: public Photon) |
| `VITE_OVERPASS_URL` / `VITE_OSM_API_URL` | Live OSM place-discovery endpoints |
| `VITE_ELEVATION_URL` | Elevation service for local mode (backend mode uses the server proxy) |
| `VITE_VALHALLA_URL` | Optional self-hosted Valhalla — evaluated only; OSRM remains the active router |

All endpoints are configurable so every external service can be replaced
with a self-hosted instance; the app degrades to campus-only data when a
public service is unreachable.

## Optional backend (Docker Compose)

```powershell
docker compose up -d --build     # db on :5433, api on :8787
docker compose down              # stop (data volume kept)
docker compose down -v           # stop AND wipe the database
```

First boot seeds an administrator from `STUDIO_ADMIN_EMAIL` /
`STUDIO_ADMIN_PASSWORD` (defaults in `docker-compose.yml`:
`admin@unilorin.local` / `admin1234`) — **change these**, plus
`JWT_SECRET` and `POSTGRES_PASSWORD`, via a root `.env` before any shared
deployment. The seed only runs when that admin does not exist yet.

Then set `VITE_API_URL=http://localhost:8787` in `.env.local` and restart
the dev server. Sign in from the Map Studio header or a community flow:
your local Studio draft is pushed first (never discarded), then the
server set becomes authoritative.

Backend variables (see [`server/.env.example`](../../server/.env.example)):
`DATABASE_URL`, `JWT_SECRET`, `STUDIO_ADMIN_EMAIL` / `STUDIO_ADMIN_PASSWORD`,
`PUBLIC_API_URL`, `FRONTEND_URL`, `INTEGRATION_ENC_KEY` (64 hex chars),
`ELEVATION_URL`, `MEDIA_DIR` and media size limits, and the optional OAuth
client credentials under *App integrations* below.

## App integrations (OAuth) setup

Google *Account*, Discord and Microsoft connections are brokered by the
backend (Authorization Code + PKCE, server-side token exchange,
AES-256-GCM encrypted storage). They are optional and unrelated to the
map renderer.

1. Create an OAuth client in the provider's developer console with
   redirect URI `http://localhost:8787/api/integrations/callback/<provider>`
   (`google` | `discord` | `microsoft`).
2. Put the client id/secret in the backend environment
   (`GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`, etc.) and set
   `INTEGRATION_ENC_KEY` (64 hex chars — generate with
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`).
3. Rebuild: `docker compose up -d --build api`.
4. In the app: **Settings → App Integrations → Connect** (sign-in required;
   least-privilege scopes are requested only for services you enable).

Until credentials exist, cards honestly show *Awaiting configuration* and
Connect stays disabled. Disconnect removes server tokens; Revoke also
calls the provider revocation endpoint where one exists (Google).

## Self-hosting OSRM (optional, for production routing scale)

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/)
(WSL2 backend on Windows). Since the app only routes on the UNILORIN
campus, skip the whole-Nigeria extract: take a small bounding-box cut from
the OSM API instead (a few MB, processes in minutes, <1 GB disk). The box
below covers campus plus generous approach roads:

```powershell
# 1) Folders + campus-only OSM extract (bbox = minLng,minLat,maxLng,maxLat)
New-Item -ItemType Directory -Force osrm-data\foot, osrm-data\car
curl.exe -o osrm-data\foot\ilorin.osm "https://api.openstreetmap.org/api/0.6/map?bbox=4.63,8.45,4.71,8.52"
Copy-Item osrm-data\foot\ilorin.osm osrm-data\car\

# 2) Foot instance (:5001) — MLD pipeline
docker run -t -v "${PWD}/osrm-data/foot:/data" osrm/osrm-backend osrm-extract -p /opt/foot.lua /data/ilorin.osm
docker run -t -v "${PWD}/osrm-data/foot:/data" osrm/osrm-backend osrm-partition /data/ilorin.osrm
docker run -t -v "${PWD}/osrm-data/foot:/data" osrm/osrm-backend osrm-customize /data/ilorin.osrm
docker run -d --restart unless-stopped --name osrm-foot -p 5001:5000 -v "${PWD}/osrm-data/foot:/data" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm

# 3) Car instance (:5000) — same, with car.lua
docker run -t -v "${PWD}/osrm-data/car:/data" osrm/osrm-backend osrm-extract -p /opt/car.lua /data/ilorin.osm
docker run -t -v "${PWD}/osrm-data/car:/data" osrm/osrm-backend osrm-partition /data/ilorin.osrm
docker run -t -v "${PWD}/osrm-data/car:/data" osrm/osrm-backend osrm-customize /data/ilorin.osrm
docker run -d --restart unless-stopped --name osrm-car -p 5000:5000 -v "${PWD}/osrm-data/car:/data" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm

# 4) Test (expect JSON "code":"Ok")
curl.exe "http://localhost:5001/route/v1/foot/4.6718,8.4799;4.672456,8.483268?overview=false&steps=true"
```

Manage with `docker ps`, `docker logs osrm-foot`, `docker stop osrm-foot`.
Serve OSRM over HTTPS in production (browsers block HTTP calls from HTTPS
pages) and refresh the extract monthly by re-running steps 2–3. Campus
footpath coverage is whatever OSM has mapped; paths drawn in Map Studio
only become routable after downloading the router rebuild pack and
re-running this pipeline — by design, a drawn line is never treated as
navigable automatically.

## Development commands & checks

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server on http://localhost:5173 |
| `npm run build` | TypeScript check + production build to `dist/` |
| `npm run preview` | Preview the production build |
| `npm --prefix server run dev` | Backend API with `node --watch` (needs Postgres) |
| `npm --prefix server start` | Backend API in production mode |

Standalone end-to-end check scripts live at the repo root
(`tests/manual/navigation-test.mjs`, `tests/manual/geo-sync-test.mjs`, `tests/manual/geo-sync-review-test.mjs`,
`tests/manual/studio-id-test.mjs`, `tests/manual/studio-overhaul-test.mjs`,
`tests/manual/place-community-test.mjs`, `tests/manual/place-community-api-test.mjs`,
`tests/manual/open-geo-test.mjs`). They expect the dev server at
`http://127.0.0.1:5173`; install browsers once with
`npx playwright install chromium`. Media/community checks additionally
need the backend running.

## Adding real place photos & descriptions (no code changes)

1. Open `public/place-details.json` — keyed by place `id` (ids in
   `public/places.geojson`, e.g. `uil-main-university-library`).
2. Add per-place entries:

```json
{
  "uil-main-university-library": {
    "description": "The central university library…",
    "photograph": "https://your-cdn.example/library.jpg"
  }
}
```

Local files work too: put images in `public/photos/…` and reference
`"/photos/library.jpg"`. Rebuild/redeploy after editing. Places without
an entry keep the styled initials header.

## Console warnings you can ignore

In dev you may see warnings about `highway-shield-*` filters, a missing
`"office"` sprite image, and a Vite “Unauthorized” pill. These come from
the external OpenFreeMap Liberty basemap style / dev overlay, not this
app, and do not appear in production builds.

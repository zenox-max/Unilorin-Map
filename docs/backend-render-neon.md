# Backend hosting without Docker: Render (free) + Neon (free)

The production frontend stays where it is — **https://unilorin-map.pages.dev**
(Cloudflare Pages). Only the Rust API (`rust-backend/`) moves off the
local Docker/tunnel setup to Render's free web service, backed by a Neon
free Postgres database. Total cost: $0, no credit card for either.

## Why not the other free options

- **Fly.io** — the `unilorin-api` trial app shows *"trial has ended"* and
  its hostname no longer completes TLS. Fly's current free allowance
  needs a card on file after 7 days ($5/mo usage included).
- **Back4app Containers (free)** — despite "no time limit" marketing,
  Back4app's own measured posts (Sep 2026) show free containers are
  **destroyed 60 minutes after deploy** with a temporary URL. Unusable
  as a permanent API.
- **Render Postgres (free)** — expires after 30 days. Use **Neon**
  instead: free forever (1 GB/project, 100 CU-hours/month, scale-to-zero,
  no card, no expiry), with PostGIS available.

## Trade-offs to accept (free tier reality)

- The Render free service **sleeps after 15 min idle**; the next request
  waits ~1 minute while it wakes (hosted page shows a loading spinner).
- Uploaded media lives on an **ephemeral filesystem** — files uploaded
  via the API are lost on redeploy/spin-down. DB records persist (Neon);
  moving media to object storage (e.g. Cloudflare R2) is a later step.
- Neon free: 1 GB storage, compute suspends when the monthly CU-hour or
  egress allowance is exhausted (resumes next period; data is kept).

## Deploy steps (one-time, ~10 minutes)

### 1. Neon database (no card)
1. Create an account at neon.tech and a project (Postgres 16+).
2. Console → **Extensions**: enable `postgis` (harmless; the Rust schema
   itself uses JSONB geometry, but the Node-era tables may want it).
3. Copy the **direct** connection string (the one *without* `-pooler`
   in the host) — e.g. `postgresql://user:pass@ep-….aws-region.aws.neon.tech/dbname?sslmode=require`.

### 2. Render service (no card)
1. Create an account at render.com.
2. **New → Blueprint**, connect this repo. Render reads `render.yaml`
   (free plan, Docker build from `rust-backend/Dockerfile`).
3. When prompted, paste the Neon direct connection string into
   `DATABASE_URL` and (optionally) an `INTEGRATION_ENC_KEY`. `JWT_SECRET`
   is auto-generated.
4. Deploy. First build takes a few minutes (Rust release build +
   `cargo test` in the Dockerfile).

### 3. Point the frontend at it
GitHub repo → **Settings → Secrets and variables → Actions → Variables**:

```
VITE_API_URL=https://unilorin-api.onrender.com
VITE_STUDIO_API_URL=https://unilorin-api.onrender.com
```

Then push any commit (or re-run the *Deploy to Cloudflare Pages* workflow)
so the production bundle is built with the backend URL baked in. The
Deploy workflow already forwards these two variables into the build.

### 4. Verify Docker independence
```bash
curl https://unilorin-api.onrender.com/api/health   # {"ok":true,"db":true,...} (may take ~1 min on cold start)
```
Then stop the local containers (`docker compose stop rust-api db` in the
repo root) and reload https://unilorin-map.pages.dev — sign-in/community
features should still work, now served entirely from Render + Neon.

## Notes
- The app auto-migrates its tables on startup (`db::migrate`) and reads
  `PORT` from the environment, so no code changes were needed.
- `PUBLIC_API_URL` in `render.yaml` assumes the default
  `unilorin-api.onrender.com` name; if you choose a different service
  name, update that value to match.
- Creating an administrator: the backend has a `create-admin` subcommand
  driven by `ADMIN_EMAIL`/`ADMIN_PASSWORD` env vars — run it inside any
  environment that has the Rust binary and the Neon `DATABASE_URL`
  (e.g. locally with `cargo run -- create-admin` once Rust is installed,
  or temporarily via a Render job). Never commit real secrets.

# Free domain plan — `*.is-a.dev` on Cloudflare Pages (PREPARED, NOT DEPLOYED)

Status: **prepared only — no account created, nothing deployed, no
application submitted.** This pack exists so deployment is a short,
mechanical sequence once the current editing work in the tree settles.
Prepared 2026-12-12 at the project owner's request ("prepare the
requirement and form, don't deploy yet").

## Chosen path (and why)

1. **Frontend host: Cloudflare Pages** — free `*.pages.dev` origin at the
   domain root (this app's absolute asset/data paths require root
   serving). Config already in the repo: `wrangler.toml` + `public/_redirects`.
   Netlify was explicitly declined by the owner; GitHub Pages project
   sites live under a `/Unilorin-Map/` subpath, which breaks absolute
   paths without a base-path change.
2. **Free name: `unilorin-map.is-a.dev`** via [is-a.dev](https://is-a.dev)
   — free subdomains for developers' non-commercial projects, applied for
   by pull request to `is-a-dev/register`, then pointed at the Pages site
   as a custom domain. Final address: `https://unilorin-map.is-a.dev`.
3. **Backend is separate.** Pages hosts only the static frontend. The
   accounts/community backend (Rust API + PostgreSQL) still needs its own
   always-on host (see the backend note at the bottom); without it the
   published site runs in local mode, which is fully functional for map,
   search, navigation and offline contributions.

Fallbacks if the chosen name is taken at submission time (ranked):
`unilorin-maps.is-a.dev` → `unilorinmap.is-a.dev` → `uil-maps.is-a.dev` →
`unilorin-campus.is-a.dev`. Availability could not be confirmed
programmatically (the checker on is-a.dev is interactive JS) — verify on
the site before submitting. A cheap paid fallback that needs no one's
permission is `unilorinmap.com.ng` (~₦7,200/year via any NiRA-accredited
registrar). `.edu`/`.edu.ng` are not obtainable for a personal project
(institution-only registries).

## Requirements checklist (in order)

### A. Cloudflare Pages frontend (do first — is-a.dev requires a live site)

- [ ] Free Cloudflare account (no card needed for Pages).
- [ ] Pages project connected to this repo (name it `unilorin-map` so the
      origin is `unilorin-map.pages.dev`), **or** deploy from a workstation:
      `npm run build` then `npx wrangler pages deploy dist`.
- [ ] Confirm <https://unilorin-map.pages.dev> loads the full app
      (map, search, a place profile, directions) — this URL + a screenshot
      are required in the is-a.dev application.
- [ ] Optional env vars in the Pages dashboard: `VITE_ARCGIS_KEY`
      (referer-restrict to the pages.dev + future is-a.dev origins),
      `VITE_API_URL` (only if/when the backend has a public URL).
- [ ] Take the PR-preview screenshot (full-page app view, ~1440×900).

### B. is-a.dev application (PR — must be submitted by the repo owner)

Prepared artifacts in [`is-a.dev-application/`](is-a.dev-application/):

- [ ] Fork `is-a-dev/register` under the owner's GitHub account
      (`zenox-max`).
- [ ] Copy `domains/unilorin-map.json` from the prepared draft into the
      fork's `domains/` folder. Adjust `records.CNAME` if the Pages
      project name differs from `unilorin-map`.
- [ ] Open a pull request using `pull-request-draft.md` as the skeleton —
      **rewrite it in your own words** (is-a.dev does not accept
      AI-generated applications), fill the live URL, attach the screenshot.
- [ ] Wait for maintainer review (typically ~1–2 days). Requirements from
      their docs: applicant's own personal GitHub account, a real
      non-commercial software-development project with a substantive site,
      no commercial/political use.

### C. Connect the name (after PR merges)

- [ ] In the Pages project: **Custom domains → Set up a custom domain** →
      `unilorin-map.is-a.dev`.
- [ ] is-a.dev's DNS (managed by them) resolves via the CNAME you declared;
      Pages issues the certificate automatically. Verify
      `https://unilorin-map.is-a.dev` loads the app and assets resolve.
- [ ] Optional: add the same domain as an allowed referer on the Esri key.
- [ ] Update the GitHub repo **About → Website** field to the new URL.

## Backend note (separate decision, unchanged)

The Rust API + PostgreSQL backend is not deployed by this plan. Options
when wanted: keep it local (site runs in local mode), expose the home
machine via a free Cloudflare Tunnel (ephemeral `trycloudflare.com` URL
changes per tunnel unless a named tunnel on a domain you control is used),
or host it on any always-on server and set `VITE_API_URL` at build time.
Community accounts/media/reviews only work against a reachable backend;
everything else works without one.

## What prepared means

No Cloudflare/GitHub accounts were created, no PR was opened, and nothing
was deployed while preparing this pack. The only config added to the repo
earlier is `wrangler.toml` + `public/_redirects` (build-time only, inert
until a Pages project exists).

# Contributing to UNILORIN Maps

Thank you for helping improve campus mapping for the University of
Ilorin. Contributions of code, data, documentation and bug reports are
all welcome.

## Ground rules

- **No secrets in the repo.** `.env` and `.env.local` are git-ignored;
  only the `.example` templates are tracked. Never commit API keys,
  OAuth client secrets, tokens, or `JWT_SECRET` values.
- **No paid external dependencies** without prior discussion. The geo
  stack is open (OSM/Overpass, Photon, OSRM, OpenTopoData) by design.
- **Campus data first.** External results (OSM/Photon) must never
  overwrite surveyed UNILORIN places; dedupe and source-label instead.
- **Keep changes focused** and consistent with the existing code style —
  this is a vanilla TypeScript + Vite frontend (no framework) with
  imperative DOM in `src/application.ts`; the backend is a single-file
  Express API in `server/src/index.js`.
- The **MapLibre renderer is never replaced**, and navigation never
  redirects users to an external maps app.

## Getting set up

See [docs/development/setup.md](docs/development/setup.md) for
prerequisites, local run, the optional Docker backend, self-hosted OSRM,
and environment variables.

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # must pass before opening a PR
```

## Testing

End-to-end checks are standalone Playwright scripts at the repo root
(`navigation-test.mjs`, `geo-sync-*-test.mjs`, `studio-*-test.mjs`,
`place-community-*-test.mjs`, `open-geo-test.mjs`). They expect the dev
server running at `http://127.0.0.1:5173` (install browsers once with
`npx playwright install chromium`); community/media checks also need
`docker compose up -d` for the backend. Run the checks relevant to your
change and mention them in the pull request.

## Documentation & presentation changes

README and `docs/` describe only implemented functionality — please
verify claims against the source before adding them, label planned or
experimental work as such, and keep screenshots genuine captures of the
running app (see `docs/assets/screenshots/README.md`). Optimise images
before committing them.

## Reporting bugs & requesting features

Use the issue templates: include browser/device, steps to reproduce,
expected vs actual behaviour, and any console errors. For place data,
prefer the in-app flows (**Saved & add place**, **Contribute**,
**Suggest a correction**) so reports carry coordinates and provenance.

## Pull requests

1. Fork and branch: `git checkout -b fix/your-change`
2. Make the change; run `npm run build` and the relevant checks.
3. Open a PR using the template: what changed, why, and how you tested it.

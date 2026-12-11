# OpenGlobus proof of concept (isolated, not part of the app)

Phase 3–4 artifacts for the renderer evaluation — see
[`../docs/architecture/openglobus-evaluation.md`](../docs/architecture/openglobus-evaluation.md)
for the decision and [`../docs/architecture/premium-experience-roadmap.md`](../docs/architecture/premium-experience-roadmap.md)
for what happens next. **Nothing here is bundled into UNILORIN Maps** and
no dependency was added to `package.json`; the PoC consumes
`@openglobus/og@1.0.0-rc.51` from jsDelivr at runtime.

## Run it

```bash
npm run dev              # campus GeoJSON on http://127.0.0.1:5173
node poc/benchmark.mjs   # serves poc/ + public/ itself on :8099, measures both engines, writes results/
```

Or open `poc/openglobus/index.html` through the benchmark's static
server pattern (same-origin `/public/*.geojson` is required — the Vite
dev server sends no CORS headers for `/public/*` from foreign origins;
opening the file directly still works for the globe itself but the
campus data fetch will fail and the panel says so).

## What the PoC does

- Globe with `RgbTerrain` pointed at the same AWS terrarium DEM the app
  uses in MapLibre (the default `GlobusRgbTerrain`/`MapterhornTerrain`
  tile servers 404 for the campus area from this environment).
- Real data: `places.geojson` (66 surveyed places) and
  `campus_buildings.geojson` (1,531 footprints) as vector entities with
  picking + fly-to on click.
- Controls: Globe → Nigeria → Campus tour, imagery toggle (OSM ↔ Esri
  XYZ), buildings toggle, FPS/readiness probe (`window.__ogStats`).

## Results (see `results/benchmark.json` + screenshots)

- Data loads cleanly (66 + 1,531 entities, zero errors).
- Globe view renders; campus-scale view did **not** render imagery or
  vectors within the evaluation timebox, and the render loop measured
  ~1 fps under SwiftShader (vs 19–60 fps for the existing app in the
  same harness — software rendering caveat applies to both).
- Conclusion: **retain MapLibre** (decision + revisit triggers in the
  evaluation doc). Re-run this PoC only when a revisit trigger fires
  (1.0 stable, verified regional terrain provider, GPU benchmark).

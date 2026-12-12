# Source datasets (not served)

Files in this folder are **source/provenance snapshots**. Vite only
copies `public/` into `dist/`, so nothing here is served by the app.

## `overture_buildings.geojson` (8,728 polygons, ~4.6 MB)

Raw Google Open Buildings records obtained via Overture Maps (per-record
`ODbL-1.0` licences in each feature's `sources[]`). This is the source
the app's footprint layer was derived from:

- **Actually served:** `public/campus_buildings.geojson` — the processed
  subset used by the map (1,531 campus footprints with derived
  `confidence`, `low_confidence`, `footprint_area_m2` and `overture_id`
  properties that the map paints consume). The app never fetches this raw
  file; it was moved here from `public/` so it is no longer shipped
  unused in `dist/`.
- **Shape difference:** raw records carry confidence nested under
  `sources[0]` and have no top-level `footprint_area_m2`/`low_confidence`,
  so they cannot be swapped in directly without reprocessing.
- **Reprocessing:** the original derivation script is not in this
  repository. To regenerate the campus subset, filter this file to the
  campus bounding box (approx. lng 4.63–4.68, lat 8.45–8.50), lift
  `sources[0].confidence` to a top-level field, derive
  `low_confidence` (< 0.70) and `footprint_area_m2`, and write the result
  to `public/campus_buildings.geojson` — then verify the map's footprint
  layers and diagnostics counts before deploying.

Attribution: Buildings © Google Open Buildings via Overture Maps &
OpenStreetMap contributors (ODbL) — see the README's
[Data sources and attribution](../README.md#data-sources-and-attribution).

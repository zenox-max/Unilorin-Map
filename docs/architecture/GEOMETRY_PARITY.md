# Geometry Validation Parity — Node vs Rust vs PostGIS

Phase 4 corpus: simplified fixtures shaped like the real campus datasets
(`places.geojson` footprints, a two-part hostel MultiPolygon, a Studio
footpath, survey Points). Rust verdicts are unit-tested in
`rust-backend/src/geometry.rs` (`corpus_*` tests); PostGIS verdicts were
measured live with `ST_IsValid`/`ST_IsValidReason` over
`ST_GeomFromGeoJSON` (2026-12-11); Node verdicts are read from
`validateFeature` in `server/src/index.js`.

| # | Case | Node `validateFeature` | Rust `validate_geometry` | PostGIS `ST_IsValid` |
|---|---|---|---|---|
| 1 | Building footprint Polygon (closed ring) | ✅ accept | ✅ accept | ✅ valid |
| 2 | Hostel MultiPolygon (2 parts) | ✅ accept | ✅ accept | ✅ valid |
| 3 | Studio footpath LineString | ✅ accept | ✅ accept | ✅ valid |
| 4 | Survey Point | ✅ accept | ✅ accept | ✅ valid |
| 5 | MultiPoint | ❌ reject (type not in allow-list) | ✅ accept | ✅ valid |
| 6 | MultiLineString | ❌ reject (type not in allow-list) | ✅ accept | ✅ valid |
| 7 | Polygon, **unclosed interior ring** | ✅ **accept (bug)** — only first ring length is checked, closure never verified | ❌ reject | ❌ invalid ("Points of LinearRing do not form a closed linestring") |
| 8 | Polygon, **unclosed outer ring** | ✅ **accept (bug)** — same reason | ❌ reject | ❌ invalid |
| 9 | Bowtie (self-intersecting) Polygon | ✅ accept | ✅ **accept (gap)** — no topology check in either validator | ❌ invalid ("Self-intersection[…]") |
| 10 | GeometryCollection | ❌ reject | ❌ reject ("unsupported geometry type") | n/a — APIs reject by design |
| 11 | Out-of-range lat (91°) / lng (184°) | ❌ reject (range check over collected coords) | ❌ reject | n/a (PostGIS stores out-of-range geometry; APIs must range-check) |

## Conclusions

1. **Rust is the stricter, more correct validator** for structural errors
   (ring closure — all rings — minimum positions, coordinate ranges). Cases
   7–8 are Node bugs the Rust implementation already fixes; switching
   writes to Rust will start rejecting two malformed shapes Node used to
   store. That is a behaviour improvement to announce, not a silent break:
   existing stored rows are unaffected, only new writes are stricter.
2. **MultiPoint/MultiLineString (5–6)** are an intentional Rust superset:
   valid GeoJSON that PostGIS handles fine. Node submissions/frontend
   flows don't produce them today; accepting them server-side is safe.
3. **Topology (case 9) is unchecked in both APIs.** Neither validator
   catches self-intersections, spikes, or disconnected road endpoints
   beyond the Studio's ≤25 m connectivity *warnings* (frontend). The
   correct gate is PostGIS at write/publish time:
   `ST_IsValid(geom)` using the Phase 2 `geom` column, returning 422 with
   `ST_IsValidReason` on topology errors while keeping the cheap Rust
   structural checks first. Recommended as the Phase 4 remainder, to land
   together with the Studio publish pipeline hardening (Phase 5 pattern:
   validate → topology → conflict-check → transactional save). It is
   deliberately **not** half-implemented here while the Studio write path
   is under active parallel development.
4. Centroid/bbox behaviour is pinned by unit tests (footprint centroid
   inside its extent; path bbox = endpoint extremes) and matches on the
   corpus. Distances in the Node code use haversine; Rust/PostGIS should
   prefer `geography` casts for metre-accurate work at publish time
   (see TARGET_ARCHITECTURE.md) — no silent degree-as-metres math anywhere.

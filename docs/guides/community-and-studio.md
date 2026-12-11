# Guide: Map Studio, survey contributions & community places

How the editing and contribution flows work in the running app. Nothing
here changes surveyed data automatically: everything community-submitted
passes through status checks and (with the backend) human moderation.

## Map Studio (integrated editor)

Open **Map Studio** in the left nav. It edits the same datasets as the
main app — no separate copy:

- **Tools:** Select, Place (point), Building (footprint polygon), Road and
  Footpath (lines, distinguished by their `vehicle`/`pedestrian`
  attributes), Edit vertices (drag points), Delete. Drawing snaps to
  nearby vertices.
- **Inspector:** name, category, aliases, description, photograph URL,
  floors/height for buildings; road type, surface, width, one-way and
  access flags for roads/paths; verification status per feature.
- **Layers & features:** per-kind visibility toggles and a grouped feature
  list seeded from `places.geojson` plus your survey and saved paths.
  *Load OSM roads for editing* pulls named OSM highways in the campus
  bounding box, keeping their OSM way ids for export.
- **Drafts:** autosaved to `localStorage` (`unilorin-studio-draft-v1`) and
  recovered on reopen. Undo/redo (Ctrl+Z / Ctrl+Shift+Z); discard only on
  explicit confirmation.
- **Validate:** geometry/bounds/name checks, duplicate detection, and
  road/path endpoint connectivity (≤25 m to another segment or place).
  Disconnected segments are warned about and excluded from routing
  ("Needs review") — never silently treated as routable.
- **Publish:** merges places/buildings into the live dataset (search,
  details, layers and 3D extrusions update immediately) and roads/paths
  into the saved-paths layer. A version snapshot and audit entry record
  every publish; only Administrators can roll a draft back.
- **Router rebuild pack:** downloads a fresh campus OSM extract with
  published roads/paths injected as real OSM ways (endpoints snapped to
  existing nodes ≤15 m) plus `rebuild-router.ps1`. Run it in PowerShell
  to rebuild your local OSRM containers — new paths only route after
  that, by design.
- **Roles:** Viewer (read-only) · Editor (drafts; may submit, not verify)
  · Reviewer (can verify) · Administrator (publish + rollback). With the
  backend signed in, these roles are enforced server-side; in local mode
  the role switcher is a client-side convenience only.

## Field survey (offline capture)

The bottom **Saved & add place** dock works without any backend:

- **Add place** (tap map or GPS) with photo URL; new records start
  `provisional`, with a duplicate warning within 30 m of an existing place.
- **Pedestrian path:** tick *"This is a pedestrian path"*, tap to draw;
  validated (≥2 points, ≥20 m, no near-duplicate taps) and saved as a line.
- **Edit** any saved record; **Submit → Verify/Reject** moves it through
  `provisional → submitted → verified|rejected`.
- **Export** downloads one GeoJSON with places + paths and their statuses;
  re-importing deduplicates by id/name+location.

## Community places (backend)

With `VITE_API_URL` set and an account signed in, place profiles gain
**Overview · Photos · Videos · Reviews · Information** tabs:

- **Contribute** (on any place): add photos/videos (validated by file
  magic bytes, compressed with EXIF/GPS metadata stripped, held pending
  moderation — never published automatically), write a review, or suggest
  a correction (applied to the place profile only after approval).
- **Add a Place** (Places directory): a 4-step wizard — basic information
  with category-specific fields, map/GPS/coordinate location with
  duplicate review, media with captions and cover choice, then preview.
  Lifecycle: `draft → submitted → under_review → needs_correction →
  approved → published` (plus `rejected`/`archived`). Only administrators
  publish an approved submission; publishing writes it into the same
  feature store Map Studio uses, so it appears on the map and in search.
- **Ratings:** one active 1–5 star rating per user per place; aggregates
  (average, count, distribution) are always computed from stored ratings.
  Reviews carry the author's rating, enter moderation as pending, and
  support edit/delete, helpful votes, reporting and sorting.
- **My contributions** lists your submissions, media, reviews, suggested
  corrections and ratings with their moderation statuses.
- **Moderation queue** (reviewers): approve/reject/hide media, approve
  reviews, apply or reject suggested edits, action reports, and run the
  submission lifecycle above.

In local mode (no backend) the community tabs explain that contributions
need the backend instead of silently discarding work; the offline survey
flow above remains fully available.

## Settings Control Centre

**Settings** (sidebar gear) opens 13 sections — General, Map & Display,
Navigation, Map Studio, App Integrations, Open Geospatial Services, Data
Management, Location, Performance, Privacy & Security, Personalization,
Developer, About — with in-panel search (Ctrl+K), per-section reset,
configuration profiles (Normal / Navigation / Surveying / Low Performance
/ Developer + your own), and settings backup export/import (backups never
contain secrets or tokens). **Open Geospatial Services** shows endpoint
configuration and real health status for OpenStreetMap/Overpass, Photon,
OSRM, Valhalla and the elevation service; a service never shows
*Connected* until a health check succeeds.

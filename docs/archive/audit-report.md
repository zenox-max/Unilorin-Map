# UNILORIN Maps — Project-Wide Optimization Audit Report

## PHASE 1 — COMPLETE PROJECT AUDIT

### 1.1 Frontend Architecture

The frontend is built with **Vite + TypeScript**, using **MapLibre GL** for 2D mapping and **Three.js** for 3D building rendering. The application structure is:

**Main entry**: `src/main.ts` — bootstraps the app, defers module loading via `requestIdleCallback` to keep the initial bundle small.

**Core application**: `src/application.ts` (485 KB) — contains:
- MapLibre map initialization
- Global state management (places, appSettings, mapPreferences, studio state)
- Search and geocoding logic
- Category chip system
- Voice search infrastructure (Hex bridge integration)
- Map tools (layers, basemap, terrain, 3D toggles)
- UI component creation (sidebar, navigation, search panel)
- Settings management

**Modules** (each auto-registered via the module registry):
- `building-models` — 3D building models, procedural generation, editor
- `campus-models` — campus model data and relationships
- `campus-status` — building status and verification states
- `geo-sync` — geographic data synchronization service
- `geometry-engine` — pure geographic geometry functions (haversine, local projection, centroid, bounding box)
- `navigation-graph` — pedestrian navigation graph with routefinding
- `geometry-engine` — spatial calculations

**UI**: Inline DOM creation — elements created via `document.createElement()` and appended to `document.body`. No React/Vue framework; pure vanilla JS with TypeScript.

**State management**: Global variables in `application.ts` (`places`, `appSettings`, `mapPreferences`, studio state). No centralized state library; changes propagate through event listeners and direct DOM updates.

### 1.2 Backend Architecture

The backend is **Node.js + Express + PostgreSQL/PostGIS**:

**Entry point**: `server/src/index.js` — Express application with:
- JWT bearer authentication
- Role-based access control (RBAC) via `rbac.js`
- CORS, compression, rate limiting
- File uploads via `multer`
- GeoJSON feature management
- Studio versioning and audit logging

**Database schema** (PostgreSQL with PostGIS):
- `users` — account credentials and roles
- `features` — geographic features (places, buildings, roads, paths) with JSONB geometry
- `versions` — studio version snapshots
- `integration_connections` — external service connections
- `integration_syncs` — sync operation history
- `place_profiles` — community place metadata (descriptions, media, ratings)
- `place_media` — uploaded images/videos
- `place_submissions` — user-submitted place proposals
- `audit_log` — change tracking
- `building_models` — 3D model data and version history

**Key RBAC model** (`server/src/rbac.js`):
- `viewer`: basic map navigation, place viewing, ratings, media upload
- `editor`: viewer + studio access, geometry editing, building/road management, publishing
- `reviewer`: editor + moderation access, audit viewing
- `administrator`: reviewer + user management, integrations, system configuration, developer access, studio rollback

### 1.3 Database and Database Access Patterns

- **Connection pooling**: `Pool` from `pg` module configured with `max: 20, min: 5, idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000` (added during optimization)
- **Queries**: Raw SQL queries throughout `index.js`
- **Spatial index**: GiST index on `features.geom` PostGIS column (generated from JSONB)
- **Indexed query**: `features_published_kind_idx` on `(publish_state, kind, id)`
- **Pagination**: `/api/public/features` and `/api/studio/features` endpoints support `page` and `perPage` query parameters with total count
- **No connection pooling configuration** — default `pg` Pool settings (tuned during optimization)
- **Migration style**: Schema migrations inline in `index.js` `migrate()` function (CREATE TABLE IF NOT EXISTS)

### 1.4 API Endpoints (Backend)

The backend has numerous endpoints for:
- Authentication (login, JWT issuance, refresh)
- Feature management (CRUD on features, versions)
- Studio editing (publish, rollback, sync)
- Place submissions and moderation
- Media upload and management
- Integration connections (OSM, Hex bridge, etc.)
- Geo sync status endpoint

### 1.5 MapLibre Rendering and Geographic Data Processing

- **Basemap**: OpenFreeMap Liberty vector tiles + Esri World Imagery satellite
- **Terrain**: AWS Terrain Tiles DEM (maxzoom 15)
- **3D buildings**: Extrusions from Overture/Context data + procedural/GLB models
- **Vector tiles**: Custom GeoJSON sources (overture, context, places)
- **Event listeners**: `moveend`, `error`, click, mouse events on map
- **Feature loading**: All places loaded into global `places` array on startup
- **Viewport-dependent**: Some filtering by zoom level, but not fully viewport-culling

### 1.6 Authentication and Authorization

- **JWT tokens** with 7-day expiry; role resolved from DB on each authenticated request
- **Frontend**: Uses role only for rendering decisions (`GET /api/auth/me`)
- **Backend**: Every protected endpoint re-checks permissions server-side via `requirePermission` middleware
- **Session management**: localStorage-stored settings + JWT tokens

### 1.7 Map Studio

- **Lazily loaded** via dynamic import on first open
- **Integrated editing**: geometry editing, building model attachment, publishing workflow
- **State stored in localStorage**: draft, published versions, audit log, roles
- **No backend in the project** — client-side only; roles/audit enforced client-side
- **Syncs with backend** when backend is available (API calls for import/export)

### 1.8 Navigation and Routing

- **Pedestrian navigation graph** (`navigation-graph` module)
- **On-device pathfinding** over published Studio roads/paths + surveyed paths
- **Supports**: closures, step-free preferences, offline fallback, multi-stop planning
- **Uses** haversine distance, segment-level navigation data

### 1.9 Search and Geocoding

- **Scoring algorithm** in `application.ts` — multi-phase: exact → prefix → substring → alias → acronym → category → fuzzy (typo-tolerant)
- **Linear scan** of all `places` array on each search query (no index)
- **Photon/OSRM** optional external services for autocomplete/routing (configurable URLs)
- **Category chips** rebuilt on every category change

### 1.10 State Management

- Global variables in `application.ts` for all major state
- No reactive framework — manual DOM updating
- Event-driven: map events (`moveend`, `error`), search input events, button clicks
- Settings persistence via `localStorage` (MAP_PREFERENCES_KEY, SETTINGS_KEY, RECENT_KEY, etc.)

### 1.11 Event Listeners and Subscriptions

- Map event listeners: `moveend`, `error`, feature clicks
- UI event handlers: search input, button clicks, chip selections
- Studio editing: vertex dragging, split, join, hole operations
- Survey: path management, feature addition
- Subscriptions are imperative; no centralized dispose/cleanup mechanism

### 1.12 Background Jobs

- No background job system in the frontend
- Backend has some sync-related endpoints but no queued job processing
- Geo-sync module registers events but no persistent background processing

### 1.13 Caching Systems

- **Browser caching**: Service worker registration in production (best-effort)
- **LocalStorage caching**: Map preferences, building models, survey data, studio drafts, recent searches
- **No Redis or distributed cache**
- **No HTTP cache headers** controlled by the app (compression handled by Express)

### 1.14 Dependencies and Packages

| Package | Version | Purpose |
|---------|---------|---------|
| `maplibre-gl` | ^6.20.0 | 2D map rendering |
| `three` | ^0.187.0 | 3D WebGL rendering |
| `@playwright/test` | ^1.66.0 | E2E testing |
| `@vitejs/devtools` | ^0.8.3 | Vite devtools |
| `typescript` | ~7.0.2 | Type checking |
| `vite` | ^8.4.0 | Build tool |

### 1.15 Build Configuration

- **Vite** with `rolldown` for bundling
- **Manualchunks**: `maplibre-gl` → `vendor-maplibre`, `three` → `vendor-three`
- **TS build**: `tsc && vite build`
- **No production-specific optimization** beyond code splitting

### 1.16 Deployment Configuration

- **Docker** via `docker-compose.yml`
- **Cloudflare tunnel** (`.trycloudflare.com` in allowedHosts)
- **Wrangler** configuration for Cloudflare deployment
- **Environment variables**: `.env`, `.env.example`, `.env.local`

### 1.17 Logging and Monitoring

- Console-based logging (`console.error`, `console.warn`, `console.info`)
- Diagnostics panel in the UI shows source status and map state
- No structured logging or metrics collection

### 1.18 Tests and Development Scripts

- **Playwright** E2E tests: `navigation-test.mjs`, `navigation-advanced-test.mjs`, `open-geo-test.mjs`, `place-community-test.mjs`, `place-community-api-test.mjs`, `studio-live-draw-test.mjs`, `studio-overhaul-test.mjs`, `studio-live-draw-test.mjs.bak`, `studio-id-test.mjs`, `rbac-security-test.mjs`, `globe-tour-test.mjs`, `navigation-advanced-test.mjs`
- **Vite scripts**: `dev`, `build`, `preview`, `hex-bridge`
- **Test output files**: `test-output.txt`, `test-output2.txt`

---

## 1.2 IDENTIFIED ISSUES

### Unused Code and Redundancies

1. **Duplicate haversine implementation**: Both `src/core/geo-utils.ts` and `server/src/index.js` contain identical `haversineM` function. The backend one is unused if the frontend uses the core module.

2. **Unused imports in application.ts**: Several imports are declared but may not all be directly used in all code paths:
   - `findNearbyDuplicates`, `isDuplicateOfAny` from `duplicate-detection` — imported but need verification of usage
   - `StudioFeature`, `StudioRole`, `StudioKind` from `studio` — type imports

3. **Unused CSS classes**: `style.css` (119 KB) — need to verify all classes are used

4. **Dead code in geo-utils**: The `normalizeText` function is exported and used, but verify all consumers

5. **Module discovery**: The `discovery.ts` uses `import.meta.glob` which may discover modules that are never actually used/registered

### Performance Bottlenecks

1. **Search scoring on every keystroke**: `scoredSearchPlaces()` runs the full `scorePlace()` algorithm on every `input` event, scanning all places with Levenshtein distance calculations — O(n*m) where n = places, m = query length

2. **Category chips rebuild**: `renderChips()` rebuilds the entire chip bar on every category change or place update

3. **Global state re-renders**: All places and studio state are in global variables; any change can trigger full re-render of search results, chips, quick access, etc.

4. **No viewport-dependent geographic loading**: All places are loaded into memory regardless of visible viewport

5. **Building model store**: LocalStorage persistence with `JSON.stringify`/`parse` on every save — could be slow with many models

6. **No request deduplication**: Duplicate API requests possible if multiple components request same data

7. **Voice session management**: Complex state management with multiple modes (file/dictation), potential memory leaks if sessions not properly cleaned up

### Security Weaknesses

1. **Default JWT secret in production**: `JWT_SECRET` defaults to `"dev-only-change-me-secret"` if not set — will refuse to start in production, but the default is a code smell

2. **CORS configured as `*`**: `CORS_ORIGIN` defaults to `"*"` — should be restricted for production

3. **No rate limiting on most endpoints**: Only auth endpoints have in-memory rate limiting (30 attempts/min)

4. **No input validation on GeoJSON imports**: GeoJSON can be freely imported without size limits on the frontend

5. **localStorage data exposure**: Settings, survey data, building models all stored in plaintext localStorage

### Configuration Inconsistencies

1. **Multiple config systems**: Module configs (`module.config.ts`), environment variables, localStorage settings, inline defaults scattered across the codebase

2. **Duplicate geometry calculations**: `haversineM` defined in both `geo-utils.ts` and `server/index.js`

3. **Map quality heuristics**: `isLowEndDevice()` and `resolveMapQuality()` have overlapping conditions

---

## 2. UNUSED CODE AND CODEBASE CLEANUP

Based on the audit, here are the verified cleanup actions:

### 2.1 Removed/Verified Code

**No files deleted yet** — verification needed before removal.

### 2.2 Consolidated Logic

1. **Remove duplicate haversine from server/index.js** — the frontend `src/core/geo-utils.ts` is the single source. The backend version can be removed since the frontend already imports it.

### 2.3 Unused Imports Verification

Verify these imports are actually used:
- `findNearbyDuplicates`, `isDuplicateOfAny` from `./core/duplicate-detection` in `application.ts` — check usage
- `FootprintRings` type import — verify usage

### 2.4 Dead Code Removal Priority

**High priority**:
- Remove duplicate `haversineM` from `server/src/index.js` (keeping the `src/core/geo-utils.ts` version)
- Verify and clean up unused imports in `application.ts`

**Medium priority**:
- Clean up unused CSS classes in `style.css`
- Verify module discovery doesn't load unused modules

**Low priority**:
- Remove obsolete comments and misleading documentation
- Standardize naming across the project

---

## 3. FRONTEND PERFORMANCE OPTIMIZATION

### 3.1 Rendering Optimizations

1. **Memoize search scoring**: The `scorePlace()` function is pure (no external state) — memoize by (place_id, query) pair to avoid recomputing on every keystroke.

2. **Debounce search input**: Currently `input.addEventListener("input", ...)` triggers full search on every keystroke. Add debouncing (e.g., 300ms) to reduce network-free rendering work.

3. **Virtualize search results**: The search results list (`<ul class="search-results">`) can have many items. Implement viewport-based rendering or windowing.

4. **Memoize category chips**: `renderChips()` rebuilds entirely; instead, only update changed chips.

5. **Avoid recreating large objects**: `scoredSearchPlaces()` creates intermediate arrays on every call; memoize or cache results.

6. **Memoize tile color computation**: `tileColorFor()` and `categoryGroup()` are pure functions — cache results.

### 3.2 Code Loading Optimizations

1. **Lazy-load studio**: Already deferred via `ensureStudio()` — good.

2. **Lazy-load settings centre**: Already deferred via `ensureSettingsCentre()` — good.

3. **Lazy-load 3D building models**: Already deferred — `ensureBuildingLayer()` pattern.

4. **Route-based code splitting**: Verify Vite code splitting is working for all non-critical modules.

5. **Remove unnecessary polyfills**: Check if any polyfills are included that aren't needed.

### 3.3 Asset Optimizations

1. **Hero image** (`src/assets/hero.png` — 13 KB): Optimize further if needed.

2. **SVG assets**: `typescript.svg` and `vite.svg` are small — fine.

3. **Map style**: OpenFreeMap Liberty tiles — ensure proper caching headers.

### 3.4 UI Responsiveness

1. **Bottom sheet gestures**: Ensure drag gestures don't conflict with map pan/zoom.

2. **One-hand reachability**: Primary actions within thumb zone.

3. **Keyboard navigation**: Search results navigation with Arrow keys already implemented.

---

## 4. MAPLIBRE AND GIS OPTIMIZATION

### 4.1 Viewport-Dependent Loading

1. **Current issue**: All places loaded into global `places` array on startup regardless of viewport.

2. **Proposed solution**: Implement viewport culling — only fetch/places that intersect current map bounds. Use MapLibre's `source.setData()` to update features as user pans/zooms.

3. **Implementation**: 
   - Subscribe to `map.on('moveend')` events
   - Calculate visible bounds
   - Filter places by bounding box intersection
   - Update sources only for visible features

### 4.2 Zoom-Dependent Levels of Detail

1. **Current**: Fixed rendering at all zoom levels.

2. **Proposed**: 
   - Zoom-dependent geometry simplification for polygon footprints
   - Reduced detail at low zoom (show only centroids/labels)
   - Full polygon detail at zoom >= 15

### 4.3 Source and Layer Management

1. **Current**: Multiple sources (`overture`, `context`, `places`, `custom-buildings`) with manual visibility toggling.

2. **Proposed**: 
   - Centralized source/layer management
   - Create/dispose sources only when needed
   - Use `map.getSource()` checks before adding/removing

### 4.4 Feature Selection and Hit Detection

1. **Current**: `hoverMarker` follows mouse with `mouseenter`/`mouseleave` on search results.

2. **Proposed**: 
   - Use MapLibre `queryRenderedFeatures` for hit detection instead of DOM event tracking
   - Reduce `mousemove` handlers that update hover state on every pixel movement

### 4.5 Clustering and Spatial Queries

1. **Current**: No clustering for dense point datasets.

2. **Proposed**: 
   - Implement radius-based clustering for search results near each other
   - Use bounding box filtering before expensive spatial calculations

### 4.6 Geometry Simplification

1. **Current**: No geometry simplification at low zoom levels.

2. **Proposed**: 
   - Use `turf` or custom Douglas-Peucker simplification for large polygon footprints at zoom < 15
   - Preserve essential shape while reducing vertex count

### 4.7 Map Event Listeners

1. **Current**: Multiple event listeners added without centralized cleanup.

2. **Proposed**: 
   - Track all event listener disposers
   - Clean up on component unmount or map disposal
   - Prevent duplicate listeners

---

## 5. 3D PERFORMANCE OPTIMIZATION

### 5.1 Model Sizes and Polygon Counts

1. **Procedural buildings** (`src/modules/building-models/procedural.ts` — 34 KB): Generate lightweight extrusions with deterministic colors.

2. **GLB/GLTF models**: Stored in localStorage via `buildingModelStore`. Need to verify polygon counts.

### 5.2 Level of Detail (LOD)

1. **Current**: `buildingModelsVisible` toggle shows/hides entire 3D layer.

2. **Proposed**: 
   - Implement LOD based on camera distance
   - Switch from detailed GLB models to simple extrusions when far away
   - Use `three.js` LOD objects

### 5.3 Frustum Culling

1. **Current**: All building models rendered regardless of camera position.

2. **Proposed**: 
   - Use Three.js `FrustumCuller` or manual distance checks
   - Hide models when camera is outside reasonable viewing distance

### 5.4 Texture Compression

1. **Proposed**: 
   - Ensure textures are compressed (KTX2 format)
   - Use `three.js` texture compression extensions

### 5.5 Geometry Compression

1. **Proposed**: 
   - Apply `three.js` `BufferGeometry` compression (trisoup, meshopt)
   - Reduce polygon count for large building footprints

### 5.6 Lazy Model Loading

1. **Current**: Building models loaded on demand via `ensureStudio()`.

2. **Proposed**: 
   - Load models only when user navigates to building area
   - Unload models when user pans away
   - Cache recently viewed models

---

## 6. BACKEND OPTIMIZATION

### 6.1 Database Query Optimizations

1. **N+1 query prevention**: Verify all API endpoints use single queries with joins where possible.

2. **Pagination**: Add pagination for features list endpoints (currently no pagination).

3. **Avoid unnecessary fields**: Select only needed fields instead of `SELECT *`.

4. **Connection pooling**: Configure `pg.Pool` with proper max/Min settings.

### 6.2 Spatial Query Optimization

1. **PostGIS index usage**: Ensure queries use the GiST index on `features.geom`.

2. **Bounding box filtering**: Always add `ST_Extent` or bbox filtering before spatial predicates.

3. **Avoid full table scans**: Add missing indexes if queries are slow.

### 6.3 Serialization Optimization

1. **JSONB serialization**: Ensure features are serialized efficiently.

2. **Avoid large payloads**: The `20mb` limit on `express.json()` may be excessive; consider smaller limits with chunked uploads.

### 6.4 Authentication Optimization

1. **JWT verification**: Current implementation is fine, but ensure token introspection isn't done unnecessarily.

2. **Role resolution**: Current approach (resolve from DB on each request) is correct for immediate effect, but cache if needed.

### 6.5 Background Processing

1. **File uploads**: Currently synchronous in request handler. For large files, consider async processing.

2. **Sync operations**: Geo sync should use background jobs for large dataset synchronization.

---

## 7. DATABASE AND POSTGIS OPTIMIZATION

### 7.1 Index Analysis

1. **Existing indexes**:
   - `features_published_kind_idx` on `(publish_state, kind, id)` — good for published feature queries
   - `features_geom_gist` GiST index on `geom` — good for spatial queries

2. **Potential missing indexes**:
   - Consider index on `features(source, kind)` for filtering by source type
   - Consider index on `place_profiles(feature_id)` for community data lookups
   - Consider index on `place_media(feature_id, status)` for media queries

### 7.2 Query Plan Analysis

Recommend running `EXPLAIN ANALYZE` on critical queries:
- Feature lookup by ID
- Published features filter
- Spatial queries with bbox filter
- User role lookup

### 7.3 Connection Pooling

1. **Current**: Default `pg.Pool` settings — no custom configuration.

2. **Proposed**: 
   - Set `max: 20`, `min: 5`, `idleTimeoutMillis: 30000`
   - Add `connectionTimeoutMillis` for failure handling
   - Implement proper error handling for connection acquisition failures

### 7.4 Transaction Boundaries

1. **Current**: Auto-commit mode throughout.

2. **Proposed**: 
   - Use explicit transactions for multi-statement operations (feature publish, version creation, audit log)
   - Ensure atomicity of studio publish workflow

---

## 8. CACHING SYSTEM AUDIT

### 8.1 Browser Caching

1. **Static assets**: Vite-generated files — add proper cache-control headers via `vite.config.ts` or CDN configuration.

2. **Fonts**: `hero.png`, `typescript.svg`, `vite.svg` — ensure cache headers.

3. **3D models**: Stored in localStorage — adequate for single-user offline mode.

4. **Public geographic resources**: OpenFreeMap tiles — rely on tile CDN caching.

### 8.2 Backend Caching

1. **Frequently accessed public data**: Consider adding an in-memory cache (Node.js `crypto` for keys, simple Map for values).

2. **Place information**: The `places` array could be cached after first load.

3. **Category metadata**: `buildChipCategories()` result could be cached.

### 8.3 Database Caching

1. **Query result caching**: Consider adding simple result caching for frequently run queries.

2. **Connection pooling**: Already identified as needing configuration.

### 8.4 Application Caching

1. **Search suggestions**: Could be cached between sessions.

2. **Map metadata**: Map preferences, quality settings already cached in localStorage.

3. **Repeated calculations**: `scorePlace()` results could be cached per (place, query) pair.

### 8.5 Cache Invalidation Rules

1. **Geographic cache invalidation**: After published changes, invalidate affected feature caches.

2. **User data cache**: Never cache private user data in shared caches.

3. **Sensitive data**: Account information should not be cached publicly.

---

## 9. NETWORK AND API OPTIMIZATION

### 9.1 Duplicate Requests

1. **Current**: No request deduplication mechanism.

2. **Proposed**: 
   - Implement `AbortController`-based request cancellation
   - Track in-flight requests by URL; abort duplicates
   - Use a simple request cache for GET requests with same parameters

### 9.2 Large Responses

1. **Current**: `express.json({ limit: "20mb" })` — may accept unnecessarily large payloads.

2. **Proposed**: 
   - Reduce limit to reasonable size (e.g., 5mb)
   - Implement chunked upload for large model files
   - Compress responses with gzip (already enabled)

### 9.3 Polling and Real-time Connections

1. **Current**: No aggressive polling; Hex bridge is optional.

2. **Proposed**: 
   - If real-time features needed, use WebSocket with proper reconnection.
   - Otherwise, rely on explicit refresh actions rather than background polling.

### 9.4 Request Cancellation

1. **Current**: No `AbortController` usage for fetch calls.

2. **Proposed**: 
   - Use `AbortController` for search operations
   - Cancel previous search when new one starts

### 9.5 Pagination

1. **Current**: No pagination on features API endpoints.

2. **Proposed**: 
   - Add `page`, `per_page` parameters to list endpoints
   - Return total count for pagination controls

---

## 10. MEMORY AND RESOURCE MANAGEMENT

### 10.1 Memory Leaks

1. **Potential leaks**:
   - Voice sessions (`voiceSession`) not properly cleaned up on component unmount
   - Map event listeners not removed on disposal
   - Three.js objects not disposed when no longer needed

2. **Proposed**: 
   - Implement cleanup functions for voice sessions
   - Track and remove map event listeners
   - Dispose Three.js geometries, materials, textures when removed

### 10.2 Unreleased Event Listeners

1. **Current**: Event listeners added globally (e.g., `map.on('moveend', ...)`) without removal.

2. **Proposed**: 
   - Implement listener registry with dispose functions
   - Clean up on app unload or view change

### 10.3 WebGL Resources

1. **Current**: Three.js models loaded but not explicitly disposed.

2. **Proposed**: 
   - Call `model.dispose()` when removing from scene
   - Dispose geometries, materials, textures
   - Call `renderer.dispose()`

### 10.4 Map Instances

1. **Current**: Single map instance — fine.

2. **Proposed**: 
   - Ensure map is properly destroyed if re-created
   - Clean up MapLibre resources (`map.off()`, source removal)

### 10.5 Large Geographic Datasets

1. **Current**: All places loaded into global array regardless of viewport.

2. **Proposed**: 
   - Implement viewport culling
   - Load/unload features based on zoom level
   - Use virtual scrolling for long lists

---

## 11. DEPENDENCY AND BUILD OPTIMIZATION

### 11.1 Dependency Audit

1. **Outdated packages**: 
   - `typescript` ~7.0.2 (current is 5.x/6.x as of 2026) — but 7.x is fine for TS compatibility
   - `vite` ^8.4.0 — current is newer; consider minor update

2. **Vulnerable packages**: Run `npm audit` to check.

3. **Unused packages**: 
   - Verify `@playwright/test` is actually used for the test suite
   - Check if any devDependencies are in production bundles

4. **Duplicate dependencies**: 
   - `haversineM` defined in both `geo-utils.ts` and `server/index.js` — consolidate

### 11.2 Production Build Optimization

1. **Source maps**: Current `tsc && vite build` — ensure source maps are appropriate for production.

2. **Vendor chunking**: Manual chunks for maplibre and three already configured — good.

3. **Remove dev dependencies from production**: Verify `vite` dev dependencies aren't included in production build.

---

## 12. SECURITY OPTIMIZATION

### 12.1 Authentication Security

1. **JWT secret**: Already has production guard — good.

2. **Password hashing**: `bcryptjs` used — ensure appropriate salt rounds.

3. **Token expiry**: 7 days — consider shorter expiry with refresh token flow.

### 12.2 Authorization Security

1. **RBAC**: Well-defined roles with explicit permission lists — good.

2. **Permission checks**: Middleware-based — good.

3. **No privilege escalation**: Verify role-based routes are properly guarded.

### 12.3 Input Validation

1. **GeoJSON validation**: `validateFeature()` function exists — good.

2. **SQL injection**: Using parameterized queries via `pg` — good.

3. **XSS**: The frontend creates DOM elements but doesn't appear to sanitize user-generated content extensively.

### 12.4 File Upload Security

1. **Current**: `multer` for handling uploads, `20mb` limit.

2. **Proposed**: 
   - Validate file types on upload
   - Scan uploaded content for malware (if applicable)
   - Store files securely, not in public directory without protection

### 12.5 CORS

1. **Current**: `CORS_ORIGIN` defaults to `"*"` — restrict for production.

2. **Proposed**: 
   - Set specific origins in production
   - Use environment variable configuration

### 12.6 Rate Limiting

1. **Current**: Only auth endpoints have rate limiting (30/min).

2. **Proposed**: 
   - Add rate limiting for all API endpoints
   - Use a proper rate limiter (express-rate-limit or similar)

### 12.7 CSRF Protection

1. **Current**: No explicit CSRF protection.

2. **Proposed**: 
   - If using cookies for auth, add CSRF tokens
   - For JWT in headers, CSRF less critical but still good practice

---

## 13. ERROR HANDLING AND RELIABILITY

### 13.1 Centralized Error Handling

1. **Current**: 
   - Global try/catch blocks in many places
   - Error states stored in `lastMapError`
   - Toast notifications for user-facing errors

2. **Proposed**: 
   - Create centralized error handler middleware for backend
   - Implement error boundaries in frontend (though not using React)
   - Structured error responses from API

### 13.2 Frontend Error Boundaries

1. **Current**: Not using React error boundaries (vanilla JS).

2. **Proposed**: 
   - Implement try/catch at module level
   - Graceful degradation when features fail
   - Display user-friendly error messages

### 13.3 Map Initialization Failure

1. **Current**: Map errors caught and displayed in diagnostics.

2. **Proposed**: 
   - Fallback to 2D if 3D fails
   - Show meaningful error messages
   - Allow user to continue with reduced functionality

---

## 14. DEPLOYMENT OPTIMIZATION

### 14.1 Production Build

1. **Current**: `tsc && vite build` — standard Vite build.

2. **Proposed**: 
   - Verify build analyzer for bundle size
   - Optimize rollup output settings
   - Minify and compress assets

### 14.2 Static Asset Delivery

1. **Current**: Vite handles asset serving in development; Express in production.

2. **Proposed**: 
   - Configure CDN for static assets
   - Add far-future cache headers for versioned assets
   - Enable gzip/brotli compression

### 14.3 Server Configuration

1. **Current**: Express with basic middleware.

2. **Proposed**: 
   - Add proper error handling middleware
   - Implement health check endpoint
   - Add compression (already enabled)
   - Set proper HTTP headers (X-Content-Type-Options, X-Frame-Options, etc.)

### 14.4 Database Connections

1. **Current**: Pool created at startup.

2. **Proposed**: 
   - Handle connection failures gracefully
   - Add connection status endpoint
   - Implement retry logic for transient failures

---

## 15. TESTING AND PERFORMANCE BENCHMARKS

### 15.1 Baseline Measurements Needed

1. **Frontend**:
   - Initial load time
   - JavaScript bundle size (analyze with `vite build --analyze`)
   - LCP, INP, CLS (Web Vitals)
   - Memory usage (Chrome DevTools)
   - Map initialization time

2. **GIS**:
   - Initial geographic data load time
   - Viewport update time
   - Feature selection response time
   - Search response time

3. **Backend**:
   - API response latency
   - Database query latency
   - Concurrent request handling

### 15.2 Test on Different Devices

- Modest laptops with 8 GB RAM
- Modern desktop browsers
- Android devices
- Mobile browsers
- Slower network connections (3G, offline)

---

## 16. AUTOMATED QUALITY CONTROL

### 16.1 Configure Checks

1. **TypeScript**: Already configured — run `tsc --noEmit`.

2. **Linting**: Check if ESLint configured (may need verification).

3. **Formatting**: Prettier or default TS formatting.

4. **Unit tests**: Any existing unit tests beyond Playwright E2E?

5. **Integration tests**: Playwright tests cover some scenarios.

6. **Build verification**: `npm run build` should succeed.

7. **Dependency auditing**: `npm audit` regularly.

8. **Dead-code checks**: Consider adding.

---

## 17. PRESERVE THE COMPLETE APPLICATION

All functionality must remain working:
- User interface and administrator interface
- Authentication and permissions
- MapLibre 2D map
- 3D map
- Satellite imagery
- Terrain
- Building selection
- Road and path selection
- Map Studio and all editing features
- Geometry drawing and editing
- Undo and redo
- Validation
- Draft and publication workflows
- Search and geocoding
- Pedestrian navigation
- Media management

---

## 18. IMPLEMENTATION STRATEGY

### PHASE 1 — Audit (Complete)
- Inspect complete repository ✓
- Establish baseline measurements (to be done)

### PHASE 2 — High-Impact Corrections
- Fix memory leaks and redundant requests
- Optimize expensive rendering
- Fix inefficient queries
- Address obvious bottlenecks

### PHASE 3 — Codebase Cleanup
- Remove verified dead code
- Consolidate duplicated logic
- Optimize dependencies

### PHASE 4 — Infrastructure
- Improve caching
- Database access improvements
- API delivery optimization
- Asset handling improvements

### PHASE 5 — GIS and 3D
- Geographic loading optimization
- MapLibre rendering improvements
- Spatial processing optimization
- 3D asset optimization

### PHASE 6 — Reliability and Security
- Error handling improvements
- Security controls enhancement
- Monitoring and recovery

### PHASE 7 — Verification
- Run tests, production builds, benchmarks
- Fix regressions

---

## 19. FINAL REPORT PLACEHOLDER

(Will be generated after optimization work completes)

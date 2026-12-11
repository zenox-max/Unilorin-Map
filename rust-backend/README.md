# UNILORIN Maps Rust API

Rust backend for UNILORIN Maps, built incrementally alongside the existing
Node/Express API (`server/`). It is a **modular monolith** (Axum + Tokio +
SQLx + `geo`) sharing the same PostgreSQL/PostGIS database — see
[`../docs/architecture/`](../docs/architecture/) for the audit, target
architecture and migration plan.

> **Status:** Phases 1–5: foundation + read API + Studio write API
> (bulk upsert, publish with version snapshots, admin rollback, delete)
> are parity-verified against the Node API on the same database
> (Node-issued JWTs verify here; Rust publishes appear on the Node public
> feed). Auth accounts, media, reviews and integrations remain on Node
> until their migration phases land. The frontend does not point here
> yet — this service runs in isolation on port **8788** (Node stays on 8787).

## Run it

With Docker (also runs the test suite during the image build):

```bash
docker compose up -d db rust-api     # from the repository root
curl http://localhost:8788/health    # liveness (no DB check)
curl http://localhost:8788/ready     # readiness (database check)
```

Or locally (requires a Rust toolchain and a reachable Postgres):

```bash
cargo test
DATABASE_URL=postgres://unilorin:change-me-db-password@localhost:5433/unilorin_maps cargo run
```

> Note for this machine: no local Rust toolchain is installed, so builds/tests
> are run through Docker (`docker build ./rust-backend`), whose builder stage
> executes `cargo test --release` before compiling the release binary.

## Endpoints

| Endpoint | Description |
|---|---|
| `GET /health` | Liveness probe — process up, no database check |
| `GET /ready` | Readiness probe — database reachable (`SELECT 1`) |
| `GET /api/public/features` | Published features as a GeoJSON FeatureCollection (contract-identical to the Node feed) |
| `GET /api/places?bbox=minLng,minLat,maxLng,maxLat&limit=&offset=` | Published features filtered by a PostGIS envelope intersection, paginated (limit clamped 1–1000) |
| `GET /api/places/{id}` | Single published feature by stable id, 404 when absent |
| `POST /api/auth/register` | Register (Viewer default; elevated roles only bootstrap/admin-granted, Node-identical rules) |
| `POST /api/auth/login` | Login → HS256 JWT (bcrypt verification, Node-compatible) |
| `GET /api/auth/me` | Current user (auth) |
| `PATCH /api/admin/users/{id}/role` | Change a user's role (Administrator) |
| `GET /api/places/{featureId}/profile` | Place profile + rating aggregate + cover media (Node-identical shape) |
| `GET /api/places/{featureId}/rating` | Rating aggregate (`average/count/distribution/myRating`) |
| `GET /api/places/{featureId}/reviews?sort=&limit=&offset=` | Published reviews + caller's pending reviews + total |
| `GET /api/places/{featureId}/media?kind=&sort=&limit=&offset=` | Approved media (+ caller's unapproved uploads as `mine`) |
| `PUT\|DELETE /api/places/{featureId}/rating` | Set/remove your rating (auth) |
| `POST /api/places/{featureId}/reviews` | Create review → pending moderation (auth, rate-limited, duplicate-guarded) |
| `PUT\|DELETE /api/places/{featureId}/reviews/{reviewId}` | Edit/delete review (author or Reviewer+) |
| `POST /api/places/{featureId}/reviews/{reviewId}/helpful` | Toggle helpful vote (auth) |
| `POST /api/places/{featureId}/media/{mediaId}/helpful` | Toggle helpful vote (auth) |
| `POST /api/places/{featureId}/media/{mediaId}/cover` | Set cover media (Reviewer+) |
| `DELETE /api/places/{featureId}/media/{mediaId}` | Delete media + files (owner/Reviewer+ rules) |
| `GET /api/media/{id}/content` | Stream media file (approved public; owner/staff otherwise) |
| `GET /api/studio/features` | All Studio features (auth; Node-issued JWTs accepted) |
| `POST /api/studio/features/bulk` | Upsert features (Editor+; Editors' `verified` clamps to `submitted`) |
| `DELETE /api/studio/features/{id}` | Delete a feature (Editor+) |
| `POST /api/studio/publish` | Publish drafts/ids + version snapshot + audit (Editor+) |
| `GET /api/studio/versions` | Version list (auth) |
| `POST /api/studio/rollback` | Restore a version snapshot incl. publish states (Administrator) |

Errors return a generic `{"error": "..."}` body; detail is logged server-side
via `tracing` and never sent to clients. All requests time out after 30 s.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8788` | Listen port |
| `DATABASE_URL` | docker-compose development URL | Postgres connection string — **override outside local dev** |
| `CORS_ORIGIN` | `*` | Comma-separated allowed origins; `*` logs a warning |
| `RUST_LOG` | `info` | `tracing_subscriber` `EnvFilter` directive |

## Layout

```text
src/
  main.rs           App wiring, CORS/layers, graceful shutdown (SIGINT/SIGTERM)
  config.rs         Environment configuration
  db.rs             Pool (10 conns, retry) + idempotent core-schema mirrors
  geometry.rs       GeoJSON <-> geo conversion, validation, centroid/bbox (+ unit tests)
  routes/
    health.rs       /health (liveness) and /ready (readiness)
    places.rs       Read-only places/features API (PostGIS bbox search)
```

Core tables created here (`users`, `features`, `versions`,
`integration_connections`, `oauth_handoffs`, `integration_syncs`,
`oauth_states`, `audit_log`) intentionally mirror the Node `migrate()`
definitions exactly; the newer community tables stay owned by Node until
their phases migrate.

## Verifying parity with the Node API

With both APIs running (`:8787` Node, `:8788` Rust) against the same
database, the published-features feeds must agree feature-for-feature:

```bash
curl http://localhost:8788/ready                              # { ok: true, db: true, ... }
curl http://localhost:8788/api/public/features | head -c 200  # GeoJSON FeatureCollection
curl "http://localhost:8788/api/places?bbox=4.66,8.47,4.68,8.49&limit=5"
curl http://localhost:8788/api/places/uil-main-university-library
```

A bbox outside the data or an unknown id returns an empty collection / 404
respectively — never a fabricated feature.

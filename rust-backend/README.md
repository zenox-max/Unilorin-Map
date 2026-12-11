# UNILORIN Maps Rust API

Rust backend for UNILORIN Maps, built incrementally alongside the existing
Node/Express API (`server/`). It is a **modular monolith** (Axum + Tokio +
SQLx + `geo`) sharing the same PostgreSQL/PostGIS database — see
[`../docs/architecture/`](../docs/architecture/) for the audit, target
architecture and migration plan.

> **Status:** Phase 1 (foundation) complete and smoke-tested; the read-only
> places slice is parity-verified against the Node API (84 published features
> on both, same database). Writes, auth, media and integrations remain on
> Node until their migration phases land. The frontend does not point here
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

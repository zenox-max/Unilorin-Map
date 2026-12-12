# Phase 10 Retirement Audit — can the Node backend be retired?

Audited 2026-12-11 against the exit criteria in
[`MIGRATION_PLAN.md`](MIGRATION_PLAN.md). **Verdict: not yet.** The Rust API
is functionally near-parity and the frontend runs against it, but four
blockers below must clear first. Nothing here was cut over; Node remains
fully authoritative-capable throughout.

## Gate checklist

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 1 | All required functionality migrated (route parity) | 🟡 Almost | **55 endpoints identical** shape-for-shape (normalized param syntax) + media-upload POST registered in Rust (multi-line route). Remaining Node-only: `GET /api/geo/elevation` (real gap) and `GET /api/health` vs Rust `/health`+`/ready` (naming only). Rust extras: `GET /api/places` bbox list + single-place (intentional superset). |
| 2 | Integration + e2e suites pass against Rust only | 🟡 Mostly | `rbac-security-test.mjs` 32/32 across both APIs (rerun for this audit with a throwaway admin, cleaned up after). Frontend verified end-to-end against Rust-only APIs (own Vite on :5175, both env vars → :8788): map loads, signed-out Studio hidden, admin nav visible, Map Studio opens and pulls from Rust — all PASS. Parallel sessions report their own parity suites (e.g. phase 8c “30/30”). |
| 3 | Existing data preserved | 🟢 Yes | Additive migrations only (Phase 2 `geom` is generated/index-only). Snapshot at audit time: users=1 (sole owner admin after test-account cleanup), features=83 (83/83 with `geom`), versions=8, integrations=3, submissions/reviews/media=0 in this dev DB. Phase 2 `pg_dump` backup restored + rolled back on a scratch DB successfully. |
| 4 | Frontend compatibility verified with `VITE_API_URL` → Rust | 🟢 Yes | See gate 2 (:5175 run). Public feed, auth/me, Studio pull all served by Rust; cross-issued tokens verify (shared DB/JWT secret, empty-secret parity fixed). |
| 5 | Rollback procedure exists & rehearsed | 🟢 Yes | Drill executed: `docker compose stop rust-api` → Node health 200 + public feed 83 features unaffected → `start rust-api` → healthy. Full rollback = point `VITE_API_URL`/`VITE_STUDIO_API_URL` back at :8787 (no DB schema is Node-incompatible; every migration is additive). |
| 6 | Node image rebuildable from git history | 🟡 With caveat | `server/` is in git history; but the working tree currently carries uncommitted parallel-session changes across both backends — a rollback image built *today* differs from the running one until those are committed. Commit before cutover. |

## Blockers (must clear before retiring Node)

1. ~~**Rust source does not currently compile**~~ **Resolved 2026-12-11.**
   Root cause was `url::form_urlencoded::Serializer` (not `Send`) being held
   across `.await` in the token-exchange/refresh/revoke helpers, which made
   four integration handlers' futures `!Send` (E0277). Fixed by building
   form bodies synchronously via `byte_serialize` (`form_body` helper in
   `routes/integrations.rs`). The crate now builds clean: `cargo test`
   **18/18 passed** (6 geometry + 8 Phase-4 corpus + 4 RBAC), the rebuilt
   `rust-api` is deployed, and Rust gzip is live (44,198 → 9,412 B on the
   public-features payload). Source = running binary again.
2. **`GET /api/geo/elevation` has no Rust port.** Small, self-contained
   (validation + throttle + cache semantics to mirror) — half a session.
3. **OAuth token-vault decrypt parity unproven.** Node-encrypted
   AES-256-GCM integration tokens must decrypt under the Rust
   implementation before connect flows switch; prove on real
   `integration_connections` rows (3 exist in dev DB) or plan reconnects.
4. **Hygiene gates:** committed `Cargo.lock` + pinned Rust builder image
   (Phase 1 polish, still open); Rust auth rate limiting (Node has it,
   Rust doesn't); production secrets supplied via environment only
   (compose dev defaults emptied in the RBAC change — verify the deployment
   `.env` actually sets strong values before cutover).

## Non-blockers / accepted differences

- `/health` (Rust liveness) + `/ready` vs Node `/api/health` (readiness
  semantics) — align compose healthchecks at cutover, no app impact.
- Rust accepts MultiPoint/MultiLineString geometries Node rejects
  (documented in [`GEOMETRY_PARITY.md`](GEOMETRY_PARITY.md) — intentional).
- Frontend token transport remains `localStorage` bearer (server-side
  authorization is DB-resolved regardless; httpOnly-cookie evaluation
  remains a separate decision).

## Cutover runbook (when blockers clear)

1. Commit everything; rebuild both images; record `pg_dump` backup.
2. Point `VITE_API_URL` and `VITE_STUDIO_API_URL` at Rust (`:8788` or the
   remapped `:8787` once Node stops), rebuild/restart frontend.
3. Smoke: health/ready, public feed count parity (83), login (admin +
   viewer), Studio open + publish a test edit, community submission.
4. Stop Node (`docker compose stop api`). Rollback = restart `api` +
   env back to `:8787`; DB needs no changes.
5. After a soak period, remove the `api` service definition and rename
   Rust to `:8787`.

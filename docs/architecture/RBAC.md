# UNILORIN Maps — Roles, Permissions & Dual Experience

One application, two experiences, enforced by the **server** — the frontend
only renders what the server says the account may do.

## Role model (preserved DB roles, permission-based authorization)

Existing accounts keep their stored roles (`viewer`, `editor`, `reviewer`,
`administrator` — no user-table migration, no password changes, no data
loss). Authorization is centralized in permission sets, identical in both
backends (`server/src/rbac.js` ⇄ `rust-backend/src/rbac.rs`):

| Permission | viewer | editor | reviewer | administrator |
|---|:-:|:-:|:-:|:-:|
| `map.view`, `map.navigate`, `places.view` | ✅ | ✅ | ✅ | ✅ |
| `places.create`, `places.suggest` (community submissions & suggested edits) | ✅ | ✅ | ✅ | ✅ |
| `reviews.create`, `ratings.create`, `media.upload`, `profile.view` | ✅ | ✅ | ✅ | ✅ |
| `mapstudio.access`, `geometry.edit`, `roads.manage`, `buildings.manage` | — | ✅ | ✅ | ✅ |
| `studio.publish` | — | ✅ | ✅ | ✅ |
| `moderation.access`, `audit.view` | — | — | ✅ | ✅ |
| `users.manage`, `integrations.manage`, `system.configure`, `developer.access`, `studio.rollback` | — | — | — | ✅ |

**Experience mapping** (`experienceForRole`): `administrator → "admin"`,
everyone else → `"user"`. Legacy editor/reviewer staff permissions are
preserved server-side (their existing Studio/moderation workflows keep
working); only administrators receive the Administrator/Developer
experience and its navigation.

## How authorization actually works (both APIs)

1. The bearer JWT proves **identity only** (`sub`). It is *not* trusted for
   role: on every protected request the backend loads the user's **current
   role from PostgreSQL** (`authRequired` in Node / `authenticate_db` in
   Rust). Role promotions, demotions and account deletions therefore apply
   **immediately**, even to previously issued tokens.
2. Endpoints declare the permission they require via the centralized
   `requirePermission(...)` / `require_permission(...)`. Missing permission
   → `403 {"error":"requires permission …"}`; missing/invalid token → `401`.
3. `GET /api/auth/me` (and login/register responses) return
   `{ user, experience, permissions }` from that same DB-resolved role.
   The frontend uses this **only** to render navigation/routes; hiding a
   button is never the enforcement mechanism.
4. Public registration **always** creates a `viewer`. Any client-supplied
   `role` is ignored (the old first-run/bootstrap elevation path and the
   Studio role-picker value sent at registration were removed).

Protected surface includes: all `/api/studio/*` writes and reads
(`mapstudio.access` / `studio.publish` / `studio.rollback`), moderation
endpoints (`moderation.access`), `GET /api/audit` (`audit.view`), and the
administrator endpoints below. Community/profile reads stay available as
before (`optionalAuth`, now also DB-resolved when a token is present).

## Administrator experience (frontend)

- Signed-in administrators land in the **Administrator experience**:
  sidebar gains an *Administration* section — **Admin Overview**
  (`#/admin`, real DB aggregates from `GET /api/admin/stats`: users by role,
  features by kind/state, pending submissions/reviews/reports/media,
  integration connections, recent audit rows), **Users** (`#/admin/users`,
  list + role editing via `PATCH /api/admin/users/{id}/role`, own account
  locked), **Map Studio**, **Settings & Integrations** — on top of the full
  normal map application underneath.
- **Experience switch:** administrators get a sidebar toggle
  (*Switch to User View* / *Return to Admin*). User-view mode hides the
  Administration section and Map Studio and shows an
  “Admin preview — User view” chip. It is a **UI mode only** — server-side
  permissions are unchanged, and any direct API call still enforces them.
- Route guard: `studio`, `admin` and `admin-users` views are blocked in the
  router for accounts without the matching permission (redirect home +
  notice). Signed-out visitors with a backend configured get the normal
  user experience with no Studio/admin navigation. (Backend-less local
  mode keeps its offline Studio, as before — there are no accounts to
  authorize against.)

## Administrator provisioning (no default credentials)

- **No seeded fallback password.** Boot seeding happens only when
  `STUDIO_ADMIN_PASSWORD` is set (non-empty) in the environment; otherwise
  no admin is created and the server logs provisioning instructions.
  `docker-compose.yml` now passes `${STUDIO_ADMIN_PASSWORD:-}` (empty =
  skip) and `${JWT_SECRET:-}`; in `NODE_ENV=production` (Node) /
  `APP_ENV=production` (Rust) the services refuse to start without a real
  `JWT_SECRET`.
- **CLI provisioning/rotation** (creates or promotes + resets password,
  writes an `admin-provisioned` audit row, never prints the password):
  ```bash
  # Node API (host, after `npm --prefix server install`):
  ADMIN_EMAIL=you@example.com ADMIN_PASSWORD='<any non-empty value>' node server/scripts/create-admin.js
  # Rust API (inside its container):
  docker compose exec -e ADMIN_EMAIL=you@example.com -e ADMIN_PASSWORD='<any non-empty value>' \
    rust-api unilorin-maps-rust create-admin
  ```
- Existing accounts/passwords are untouched by this change; the previously
  seeded local admin keeps working. **Rotate it** if it still uses the old
  development default: run either CLI with the same email and a new
  password. There is no self-service password-reset-by-email flow (known
  gap, see below) — CLI rotation by the operator is the recovery path.

## New administrator endpoints (both APIs, identical shapes)

| Endpoint | Permission | Purpose |
|---|---|---|
| `GET /api/admin/users` | `users.manage` | Account list for the Users view |
| `GET /api/admin/stats` | `developer.access` | Dashboard aggregates + recent audit |
| `PATCH /api/admin/users/{id}/role` | `users.manage` | Role change (audited) |

## Security tests

`node rbac-security-test.mjs` (repo root) runs 16 scenarios against **both**
APIs (32 checks): registration role-escalation attempts, viewer vs admin
`/me` experience+permissions, 403s on admin/Studio endpoints, 401 when
unauthenticated, self-promotion rejection, admin promotion reflected
immediately on the victim's existing token, and stats/users access.
Admin credentials come from `TEST_ADMIN_EMAIL` / `TEST_ADMIN_PASSWORD`
(local-dev fallback exists for the seeded dev admin only).
Frontend behaviour (nav visibility, experience switch, route guard,
dashboard rendering) is covered by the Playwright checks run during
development; Rust unit tests in `rbac.rs` pin the permission matrix
(`cargo test` in the Docker build: 10 passed).

## Known remaining gaps (honest list)

- JWTs still live in `localStorage` on the frontend (transport only —
  authorization is DB-resolved server-side, but a stolen token is usable
  until expiry/revocation-by-role-change/deletion). Moving to httpOnly
  cookies is a documented future evaluation (CSRF implications).
- Rust auth routes have no rate limiting yet (Node has the in-memory auth
  limiter); add a tower-governor-style limiter in a follow-up.
- No email-based account recovery; operator CLI rotation only.
- Profile *read* routes on Rust still use claims-only optional auth
  (reads are public/optional-user context; writes remain on Node/Rust
  studio+auth paths that are DB-resolved).

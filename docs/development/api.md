# Backend API reference

Base URL (local Docker): `http://localhost:8787`. The frontend works
without the backend (local mode); set `VITE_API_URL` to connect it.
Authentication is a Bearer JWT (`POST /api/auth/login` or `/register`),
with roles `viewer < editor < reviewer < administrator` enforced
server-side per route. There is no generated OpenAPI spec — this page is
the maintained reference, and `server/src/index.js` is the source of
truth.

## Health & public data

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /api/health` | — | Service + database liveness |
| `GET /api/public/features` | — | Published GeoJSON feed (mirrors the static places shape); optional `?bbox=minLng,minLat,maxLng,maxLat` filters spatially via the GiST `geom` index |
| `GET /api/geo/elevation?lat=&lng=` | — (rate-limited, cached) | Point elevation via the configured OpenTopoData-compatible upstream |

## Accounts

| Method & path | Auth | Purpose |
|---|---|---|
| `POST /api/auth/register` | rate-limited | Create account (starts as `viewer`; elevated roles only for the first admin or an authenticated administrator) |
| `POST /api/auth/login` | rate-limited | Exchange email/password for a JWT |
| `GET /api/auth/me` | signed-in | Current user profile |
| `PATCH /api/admin/users/:id/role` | administrator | Change a user's role |

## Map Studio store

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /api/studio/features` | signed-in | All features (draft + published) |
| `POST /api/studio/features` · `/bulk` | editor+ | Upsert one or many GeoJSON features |
| `DELETE /api/studio/features/:id` | editor+ | Delete a feature |
| `POST /api/studio/publish` | editor+ | Publish features + snapshot a version |
| `GET /api/studio/versions` | signed-in | Version snapshots |
| `POST /api/studio/rollback` | administrator | Restore a version snapshot |
| `GET /api/audit` | reviewer+ | Audit log (latest 100) |
| `GET /api/router/rebuild-script` · `/api/router/extract` | editor+ | Router rebuild pack (PowerShell script; fresh campus OSM extract with published roads/paths injected as OSM ways) |

## Community places

Profiles, media, ratings, reviews, suggested edits and the submission /
moderation lifecycle (see the [community guide](../guides/community-and-studio.md)).

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /api/places/:featureId/profile` | optional | Profile + computed rating aggregate + cover media |
| `GET /api/places/:featureId/media` | optional | Approved media (+ your pending media when signed in) |
| `POST /api/places/:featureId/media` | signed-in | Multipart upload (image ≤15 MB / video ≤100 MB, magic-byte validated, rate-limited, held pending) |
| `DELETE /api/places/:featureId/media/:mediaId` | owner / reviewer+ | Remove media (approved media: reviewers only) |
| `POST /api/places/:featureId/media/:mediaId/cover` | reviewer+ | Set the approved cover photograph |
| `POST /api/places/:featureId/media/:mediaId/helpful` | signed-in | Toggle a helpful vote |
| `GET /api/media/:id/content` | approved = public; otherwise owner/reviewer+ | Serve a stored media file (add `?thumb=1` for thumbnails) |
| `GET` / `PUT` / `DELETE /api/places/:featureId/rating` | read optional / write signed-in | One active 1–5 star rating per user; aggregates are computed, never stored |
| `GET` / `POST /api/places/:featureId/reviews` | read optional / write signed-in | Paginated, sortable reviews; new reviews enter moderation as pending |
| `PUT` / `DELETE /api/places/:featureId/reviews/:reviewId` | author / reviewer+ | Edit or delete your review |
| `POST /api/places/:featureId/reviews/:reviewId/helpful` | signed-in | Toggle a helpful vote |
| `POST` / `DELETE /api/places/:featureId/suggested-edits[/:editId]` | signed-in / proposer | Suggest a profile correction (applied only after approval) |
| `POST /api/content-reports` | signed-in | Report media/review/place content |
| `GET /api/places/contributions/me` | signed-in | Your submissions, media, reviews, suggestions, ratings |
| `POST` / `GET /api/place-submissions` | signed-in | Create/list place submissions (yours, or all for reviewers) |
| `GET` / `PATCH` / `DELETE /api/place-submissions/:id` | owner / reviewer+ | Read, edit (draft/submitted/needs-correction), delete drafts |
| `POST /api/place-submissions/:id/moderate` | reviewer+ (publish: administrator) | `start_review` · `approve` · `needs_correction` · `reject` · `publish` · `archive` |
| `GET /api/moderation/queue` | reviewer+ | Pending submissions, media, reviews, suggestions, reports |
| `POST /api/moderation/media/:id` | reviewer+ | Approve / reject / hide media |
| `POST /api/moderation/reviews/:id` | reviewer+ | Approve / hide / remove a review |
| `POST /api/moderation/suggested-edits/:id` | reviewer+ | Approve (applies to the profile) / reject |
| `POST /api/moderation/reports/:id` | reviewer+ | Action or dismiss a report |

## App integrations (OAuth)

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /api/integrations/catalog` | signed-in | Which providers are configured on the server (names only, never secrets) |
| `GET /api/integrations` | signed-in | Your connections (no tokens) |
| `POST /api/integrations/:provider/:service/handoff` | signed-in | Mint a one-time handoff code for the browser redirect |
| `GET /api/integrations/:provider/:service/connect` | handoff code | Start the OAuth flow (Authorization Code + PKCE) |
| `GET /api/integrations/callback/:provider` | provider redirect | Token exchange, encrypted storage, back to the app |
| `POST /api/integrations/:provider/:service/test` | signed-in | Refresh + verify a connection |
| `DELETE /api/integrations/:provider/:service` | signed-in | Disconnect (`?revoke=1` also revokes at the provider where supported) |
| `POST /api/integrations/:provider/:service/sync` | signed-in | Explicit on-demand listing (Drive/Calendar/OneDrive) |
| `GET /api/integrations/sync-history` | signed-in | Recent sync outcomes |

Setup for each provider is documented in
[Setup & configuration](setup.md#app-integrations-oauth-setup). Google
*Account* OAuth here is unrelated to mapping: geocoding, routing and
elevation are open services configured in the frontend — see
[Campus navigation / Place discovery](../../README.md#campus-navigation) in
the README.

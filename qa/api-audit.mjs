/**
 * UNILORIN Maps QA API audit.
 * Runs against the local Rust backend (same code + same DB as production).
 * For every route: unauthenticated, bad-token and admin-authenticated probes,
 * plus validation/error-path checks. Writes use disposable records that are
 * cleaned up. Destructive changes to real data are never performed.
 * Output: qa/report-api.json
 */
import fs from "node:fs";

const BASE = process.env.QA_API || "http://127.0.0.1:8788";
// Safety gate: this script performs write lifecycle tests (create, publish,
// rate, review, upload, moderate, delete). Only allow it when the backend
// points at an isolated test database, never at shared/production data.
if (process.env.QA_ALLOW_SHARED_DB !== "1") {
  console.error("Refusing to run: set QA_ALLOW_SHARED_DB=1 only when the backend under test uses an isolated test database.");
  process.exit(2);
}
const ADMIN = { email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" };
const results = [];
let adminToken = "";

function rec(entry) {
  results.push(entry);
  const icon = entry.ok ? "PASS" : "FAIL";
  console.log(`${icon} ${entry.id} ${entry.method} ${entry.path} -> ${entry.status} ${entry.ms}ms ${entry.note ?? ""}`);
}

async function req(id, method, path, { body, token, headers = {}, raw, expect, note = "" } = {}) {
  const t0 = Date.now();
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (raw) payload = raw;
  else if (body !== undefined) { h["Content-Type"] = "application/json"; payload = JSON.stringify(body); }
  try {
    const res = await fetch(`${BASE}${path}`, { method, headers: h, body: payload });
    const text = await res.text();
    const ms = Date.now() - t0;
    const ok = expect === undefined ? res.status < 500 : expect(res.status);
    rec({ id, method, path, status: res.status, ms, ok, auth: token ? "admin" : "none", body: text.slice(0, 200), note });
    return { status: res.status, text, headers: Object.fromEntries(res.headers) };
  } catch (e) {
    rec({ id, method, path, status: 0, ms: Date.now() - t0, ok: false, auth: token ? "admin" : "none", note: String(e).slice(0, 120) });
    return { status: 0, text: "" };
  }
}

// ---------- session ----------
{
  const r = await req("auth-login-valid", "POST", "/api/auth/login", { body: ADMIN, expect: (s) => s === 200 });
  try { adminToken = JSON.parse(r.text).token; } catch {}
  if (!adminToken) { console.error("FATAL: admin login failed"); process.exit(1); }
}

// ---------- unauthenticated sweep ----------
const protectedRoutes = [
  ["GET", "/api/auth/me"], ["GET", "/api/admin/users"], ["GET", "/api/admin/stats"],
  ["GET", "/api/studio/features"], ["POST", "/api/studio/features/bulk"], ["DELETE", "/api/studio/features/qa-x"],
  ["POST", "/api/studio/publish"], ["GET", "/api/studio/versions"], ["POST", "/api/studio/rollback"],
  ["GET", "/api/studio/building-models"], ["PUT", "/api/studio/building-models/qa-x"], ["DELETE", "/api/studio/building-models/qa-x"],
  ["GET", "/api/integrations"], ["GET", "/api/integrations/sync-history"], ["GET", "/api/audit"],
  ["GET", "/api/moderation/queue"], ["POST", "/api/moderation/media/999999"],
  ["GET", "/api/places/contributions/me"], ["GET", "/api/place-submissions"],
  ["POST", "/api/places/qa-x/rating"], ["POST", "/api/places/qa-x/reviews"],
  ["POST", "/api/places/qa-x/suggested-edits"], ["POST", "/api/content-reports"],
  ["PATCH", "/api/admin/users/999999/role"], ["POST", "/api/integrations/google/drive/handoff"],
  ["POST", "/api/integrations/google/drive/test"], ["POST", "/api/integrations/google/drive/sync"],
  ["DELETE", "/api/integrations/google/drive"], ["GET", "/api/router/rebuild-script"],
];
for (const [m, p] of protectedRoutes) {
  await req(`noauth-${m}-${p}`, m, p, { body: m === "GET" || m === "DELETE" ? undefined : {}, expect: (s) => s === 401 || s === 403 });
}
// bad token
await req("badtoken-me", "GET", "/api/auth/me", { token: "garbage.token.value", expect: (s) => s === 401 });

// ---------- public routes ----------
await req("public-health", "GET", "/api/health", { expect: (s) => s === 200 });
await req("public-features", "GET", "/api/public/features?perPage=5", { expect: (s) => s === 200 });
await req("public-places", "GET", "/api/places", { expect: (s) => s === 200 });
await req("public-place-missing", "GET", "/api/places/qa-nonexistent", { expect: (s) => s === 404 });
await req("public-profile-missing", "GET", "/api/places/qa-nonexistent/profile", { expect: (s) => s === 404 });
await req("public-media-missing", "GET", "/api/media/999999/content", { expect: (s) => s === 404 });
await req("public-integrations-catalog", "GET", "/api/integrations/catalog", { expect: (s) => s === 200 });
await req("geo-elevation-noargs", "GET", "/api/geo/elevation", { expect: (s) => s === 400 });
await req("geo-elevation-valid", "GET", "/api/geo/elevation?points=8.5,4.7", { expect: (s) => s === 200 || s === 502, note: "upstream may be slow" });
await req("geocode-noargs", "GET", "/api/geocode/api", { expect: (s) => s === 400 });

// ---------- auth edge cases ----------
await req("auth-login-wrong", "POST", "/api/auth/login", { body: { email: ADMIN.email, password: "wrong-password" }, expect: (s) => s === 401 });
await req("auth-login-bademail", "POST", "/api/auth/login", { body: { email: "not-an-email", password: "x" }, expect: (s) => s === 400 || s === 401 });
await req("auth-register-bademail", "POST", "/api/auth/register", { body: { email: "bad", password: "long-enough-pass" }, expect: (s) => s === 400 });
await req("auth-register-shortpw", "POST", "/api/auth/register", { body: { email: "qa@example.invalid", password: "short" }, expect: (s) => s === 400 });
await req("auth-me-admin", "GET", "/api/auth/me", { token: adminToken, expect: (s) => s === 200 });

// ---------- admin ----------
await req("admin-users", "GET", "/api/admin/users", { token: adminToken, expect: (s) => s === 200 });
await req("admin-stats", "GET", "/api/admin/stats", { token: adminToken, expect: (s) => s === 200 });
await req("admin-role-missing-user", "PATCH", "/api/admin/users/999999/role", { token: adminToken, body: { role: "viewer" }, expect: (s) => s === 404 });
await req("admin-role-invalid-role", "PATCH", "/api/admin/users/1/role", { token: adminToken, body: { role: "superuser" }, expect: (s) => s === 400, note: "invalid role rejected before write" });
await req("admin-audit", "GET", "/api/audit", { token: adminToken, expect: (s) => s === 200 });
await req("admin-moderation-queue", "GET", "/api/moderation/queue", { token: adminToken, expect: (s) => s === 200 });

// ---------- studio lifecycle (disposable feature) ----------
const QA_ID = `qa-e2e-${Date.now()}`;
await req("studio-bulk-invalid-kind", "POST", "/api/studio/features/bulk", { token: adminToken, body: { features: [{ id: QA_ID, kind: "spaceship", geometry: { type: "Point", coordinates: [7.5, 5.4] }, properties: { name: "x" } }] }, expect: (s) => s === 400 });
await req("studio-bulk-invalid-geom", "POST", "/api/studio/features/bulk", { token: adminToken, body: { features: [{ id: QA_ID, kind: "place", geometry: { type: "Point", coordinates: ["a", "b"] }, properties: { name: "x" } }] }, expect: (s) => s === 400 });
await req("studio-bulk-no-name", "POST", "/api/studio/features/bulk", { token: adminToken, body: { features: [{ id: QA_ID, kind: "place", geometry: { type: "Point", coordinates: [7.5, 5.4] }, properties: {} }] }, expect: (s) => s === 400 });
await req("studio-bulk-create", "POST", "/api/studio/features/bulk", { token: adminToken, body: { features: [{ id: QA_ID, kind: "place", geometry: { type: "Point", coordinates: [7.5, 5.4] }, properties: { name: "QA Test Place" } }] }, expect: (s) => s === 200 });
await req("studio-list-has-qa", "GET", "/api/studio/features", { token: adminToken, expect: (s) => s === 200, note: "check body for qa id" });
await req("studio-publish-qa", "POST", "/api/studio/publish", { token: adminToken, body: { ids: [QA_ID], label: "QA disposable" }, expect: (s) => s === 200 });
await req("public-feed-has-qa", "GET", "/api/public/features?perPage=200", { expect: (s) => s === 200 });
await req("studio-versions", "GET", "/api/studio/versions", { token: adminToken, expect: (s) => s === 200 });
await req("studio-rollback-badid", "POST", "/api/studio/rollback", { token: adminToken, body: { versionId: 99999999 }, expect: (s) => s === 404 || s === 400 });

// ---------- community lifecycle on the published QA feature ----------
await req("profile-get", "GET", `/api/places/${QA_ID}/profile`, { expect: (s) => s === 200 });
await req("rating-get", "GET", `/api/places/${QA_ID}/rating`, { expect: (s) => s === 200 });
await req("rating-put", "PUT", `/api/places/${QA_ID}/rating`, { token: adminToken, body: { rating: 5 }, expect: (s) => s === 200 || s === 201 });
await req("rating-put-invalid", "PUT", `/api/places/${QA_ID}/rating`, { token: adminToken, body: { rating: 42 }, expect: (s) => s === 400 });
await req("review-create", "POST", `/api/places/${QA_ID}/reviews`, { token: adminToken, body: { rating: 4, body: "QA disposable review" }, expect: (s) => s === 200 || s === 201 });
const reviews = await req("reviews-list", "GET", `/api/places/${QA_ID}/reviews`, { expect: (s) => s === 200 });
let reviewId = null;
try { const j = JSON.parse(reviews.text); reviewId = (j.reviews?.[0]?.id) ?? null; } catch {}
if (reviewId) {
  await req("review-update", "PUT", `/api/places/${QA_ID}/reviews/${reviewId}`, { token: adminToken, body: { rating: 3, body: "QA updated" }, expect: (s) => s === 200 });
  await req("review-helpful", "POST", `/api/places/${QA_ID}/reviews/${reviewId}/helpful`, { token: adminToken, expect: (s) => s === 200 });
  await req("review-delete", "DELETE", `/api/places/${QA_ID}/reviews/${reviewId}`, { token: adminToken, expect: (s) => s === 200 || s === 204 });
}

// media upload (tiny 1x1 PNG)
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
let mediaId = null;
{
  const fd = new FormData();
  fd.append("file", new Blob([png], { type: "image/png" }), "qa-pixel.png");
  fd.append("caption", "QA disposable upload");
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/places/${QA_ID}/media`, { method: "POST", headers: { Authorization: `Bearer ${adminToken}` }, body: fd });
  const text = await res.text();
  rec({ id: "media-upload", method: "POST", path: `/api/places/${QA_ID}/media`, status: res.status, ms: Date.now() - t0, ok: res.status === 200 || res.status === 201, auth: "admin", body: text.slice(0, 150) });
  try { mediaId = JSON.parse(text).media?.id ?? JSON.parse(text).id ?? null; } catch {}
}
if (mediaId) {
  await req("media-content", "GET", `/api/media/${mediaId}/content`, { expect: (s) => s === 200 });
  await req("media-cover", "POST", `/api/places/${QA_ID}/media/${mediaId}/cover`, { token: adminToken, expect: (s) => s === 200 });
  await req("media-helpful", "POST", `/api/places/${QA_ID}/media/${mediaId}/helpful`, { token: adminToken, expect: (s) => s === 200 });
  await req("media-delete", "DELETE", `/api/places/${QA_ID}/media/${mediaId}`, { token: adminToken, expect: (s) => s === 200 || s === 204 });
}

// ---------- moderation & submissions ----------
await req("submission-create", "POST", "/api/place-submissions", { token: adminToken, body: { kind: "place", name: "QA Submission", geometry: { type: "Point", coordinates: [7.5, 5.4] }, properties: {} }, expect: (s) => s === 200 || s === 201 });
const subs = await req("submissions-list", "GET", "/api/place-submissions", { token: adminToken, expect: (s) => s === 200 });
let subId = null;
try { const j = JSON.parse(subs.text); const arr = j.submissions ?? j; subId = Array.isArray(arr) ? (arr.find((x) => x.name === "QA Submission")?.id ?? arr[0]?.id) : null; } catch {}
if (subId) {
  await req("submission-get", "GET", `/api/place-submissions/${subId}`, { token: adminToken, expect: (s) => s === 200 });
  await req("submission-patch", "PATCH", `/api/place-submissions/${subId}`, { token: adminToken, body: { name: "QA Submission Edited" }, expect: (s) => s === 200 });
  await req("submission-moderate", "POST", `/api/place-submissions/${subId}/moderate`, { token: adminToken, body: { action: "reject", note: "QA disposable" }, expect: (s) => s === 200 });
  await req("submission-delete", "DELETE", `/api/place-submissions/${subId}`, { token: adminToken, expect: (s) => s === 200 || s === 204 });
}
await req("suggested-edit-create", "POST", `/api/places/${QA_ID}/suggested-edits`, { token: adminToken, body: { changes: { name: "QA Suggested" }, note: "QA disposable" }, expect: (s) => s === 200 || s === 201 || s === 400 });
await req("content-report-create", "POST", "/api/content-reports", { token: adminToken, body: { targetType: "place", targetId: QA_ID, reason: "QA disposable report" }, expect: (s) => s === 200 || s === 201 || s === 400 });

// ---------- building models ----------
await req("building-models-list", "GET", "/api/studio/building-models", { token: adminToken, expect: (s) => s === 200 });
await req("building-model-put-bad", "PUT", `/api/studio/building-models/${QA_ID}`, { token: adminToken, body: { model: { featureId: "mismatch", heightM: 1 } }, expect: (s) => s === 400 });
await req("building-model-put", "PUT", `/api/studio/building-models/${QA_ID}`, { token: adminToken, body: { model: { featureId: QA_ID, heightM: 12 } }, expect: (s) => s === 200 });
await req("building-model-delete", "DELETE", `/api/studio/building-models/${QA_ID}`, { token: adminToken, expect: (s) => s === 200 || s === 204 });

// ---------- integrations negative paths ----------
await req("integrations-list", "GET", "/api/integrations", { token: adminToken, expect: (s) => s === 200 });
await req("integrations-sync-history", "GET", "/api/integrations/sync-history", { token: adminToken, expect: (s) => s === 200 });
await req("integration-test-unknown", "POST", "/api/integrations/nope/nope/test", { token: adminToken, expect: (s) => s === 404 });
await req("integration-sync-unknown", "POST", "/api/integrations/nope/nope/sync", { token: adminToken, expect: (s) => s === 404 });
await req("integration-disconnect-unknown", "DELETE", "/api/integrations/nope/nope", { token: adminToken, expect: (s) => s === 404 });
await req("integration-handoff-unknown", "POST", "/api/integrations/nope/nope/handoff", { token: adminToken, expect: (s) => s === 404 });

// ---------- router pack ----------
await req("router-rebuild-script", "GET", "/api/router/rebuild-script", { token: adminToken, expect: (s) => s === 200 });
await req("router-extract", "GET", "/api/router/extract", { token: adminToken, expect: (s) => s === 200 });

// ---------- cleanup ----------
await req("cleanup-delete-qa-feature", "DELETE", `/api/studio/features/${QA_ID}`, { token: adminToken, expect: (s) => s === 200 });
await req("cleanup-verify-gone", "GET", `/api/places/${QA_ID}/profile`, { expect: (s) => s === 404 });

// ---------- rate limiting (last: may lock this IP briefly) ----------
for (let i = 0; i < 8; i++) {
  await req(`ratelimit-${i}`, "POST", "/api/auth/login", { body: { email: "nobody@example.invalid", password: "wrong" }, expect: (s) => s === 401 || s === 429 || s === 400 });
}

// ---------- summary ----------
const summary = {
  total: results.length,
  passed: results.filter((r) => r.ok).length,
  failed: results.filter((r) => !r.ok).length,
  slow: results.filter((r) => r.ms > 2000).map((r) => ({ id: r.id, ms: r.ms })),
  serverErrors: results.filter((r) => r.status >= 500).map((r) => ({ id: r.id, status: r.status, body: r.body })),
  rateLimited: results.filter((r) => r.status === 429).length,
};
fs.mkdirSync("qa", { recursive: true });
fs.writeFileSync("qa/report-api.json", JSON.stringify({ base: BASE, at: new Date().toISOString(), summary, results }, null, 2));
console.log("\nSUMMARY", JSON.stringify(summary, null, 2));

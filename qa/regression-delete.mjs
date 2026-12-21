/**
 * Regression (D1): deleting a feature must also remove its profile/media,
 * building model, ratings, reviews and suggested edits (children cascade
 * through place_profiles).
 *
 * Destructive: only run against an isolated test backend/database.
 *   QA_API=http://127.0.0.1:8789 QA_ALLOW_SHARED_DB=1 node qa/regression-delete.mjs
 */
const BASE = (process.env.QA_API || "http://127.0.0.1:8788").replace(/\/$/, "");
if (process.env.QA_ALLOW_SHARED_DB !== "1") {
  console.error("Refusing to run: set QA_ALLOW_SHARED_DB=1 only when the backend under test uses an isolated test database.");
  process.exit(2);
}
const ID = `qa-regress-${Date.now()}`;
const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " - " + detail : ""}`);
  if (!ok) failures.push(name + (detail ? `: ${detail}` : ""));
}

const login = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" }),
});
const { token } = await login.json();
check("login", login.status === 200 && !!token, `HTTP ${login.status}`);
const auth = { Authorization: `Bearer ${token}` };

// create + publish
let res = await fetch(`${BASE}/api/studio/features/bulk`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...auth },
  body: JSON.stringify({ features: [{ id: ID, kind: "place", geometry: { type: "Point", coordinates: [7.5, 5.4] }, properties: { name: "QA Regression Place" } }] }),
});
check("create", res.status === 200, `HTTP ${res.status}`);
res = await fetch(`${BASE}/api/studio/publish`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...auth },
  body: JSON.stringify({ ids: [ID], label: "qa regression" }),
});
check("publish", res.status === 200, `HTTP ${res.status}`);

// upload media -> creates the profile row, media row and stored file
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const fd = new FormData();
fd.append("file", new Blob([png], { type: "image/png" }), "qa.png");
res = await fetch(`${BASE}/api/places/${ID}/media`, { method: "POST", headers: auth, body: fd });
const mediaJson = await res.json().catch(() => ({}));
const mediaId = mediaJson?.media?.id;
check("media upload", res.status === 201 && !!mediaId, `HTTP ${res.status} id=${mediaId}`);

// rating + review + suggested edit -> all children of the profile/feature
res = await fetch(`${BASE}/api/places/${ID}/rating`, {
  method: "PUT",
  headers: { "Content-Type": "application/json", ...auth },
  body: JSON.stringify({ rating: 4 }),
});
check("rating put", res.status === 200, `HTTP ${res.status}`);
res = await fetch(`${BASE}/api/places/${ID}/reviews`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...auth },
  body: JSON.stringify({ rating: 5, body: "QA regression review body" }),
});
check("review create", res.status === 201, `HTTP ${res.status}`);
res = await fetch(`${BASE}/api/places/${ID}/suggested-edits`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...auth },
  body: JSON.stringify({ changes: { shortDescription: "QA regression edit" }, reason: "QA regression" }),
});
check("suggested edit", res.status === 200 || res.status === 201, `HTTP ${res.status}`);

// building model
res = await fetch(`${BASE}/api/studio/building-models/${ID}`, {
  method: "PUT",
  headers: { "Content-Type": "application/json", ...auth },
  body: JSON.stringify({ model: { featureId: ID, heightM: 9 } }),
});
check("model put", res.status === 200, `HTTP ${res.status}`);

// confirm the profile/media really exist before deleting
const beforeProfile = await fetch(`${BASE}/api/places/${ID}/profile`).then((r) => r.json());
check("profile exists before delete", !!beforeProfile.profile && beforeProfile.profile.featureId === ID, JSON.stringify(beforeProfile.profile));

// delete the feature
res = await fetch(`${BASE}/api/studio/features/${ID}`, { method: "DELETE", headers: auth });
check("delete", res.status === 200, `HTTP ${res.status}`);

// verify nothing remains
const profile = await fetch(`${BASE}/api/places/${ID}/profile`).then((r) => r.json());
check("profile after delete is null", profile.profile === null, JSON.stringify(profile.profile));
const media = await fetch(`${BASE}/api/places/${ID}/media`).then((r) => r.json());
check("media list after delete is empty", (media.media ?? []).length === 0, JSON.stringify(media.media));
const reviews = await fetch(`${BASE}/api/places/${ID}/reviews`).then((r) => r.json());
check("reviews list after delete is empty", (reviews.reviews ?? []).length === 0 && (reviews.total ?? 0) === 0, JSON.stringify({ reviews: reviews.reviews, total: reviews.total }));
const rating = await fetch(`${BASE}/api/places/${ID}/rating`).then((r) => r.json());
check("rating aggregate after delete is zero", (rating.count ?? 0) === 0, JSON.stringify(rating));
const models = await fetch(`${BASE}/api/studio/building-models`, { headers: auth }).then((r) => r.json());
check("model row removed", !(models.models ?? []).some((m) => m.featureId === ID), JSON.stringify((models.models ?? []).map((m) => m.featureId)));
const queue = await fetch(`${BASE}/api/moderation/queue`, { headers: auth }).then((r) => r.json());
check(
  "pending media/review/suggested edit gone from moderation queue",
  !(queue.media ?? []).some((m) => m.featureId === ID)
    && !(queue.reviews ?? []).some((r) => r.featureId === ID)
    && !(queue.suggestedEdits ?? []).some((e) => e.featureId === ID),
  JSON.stringify({ media: (queue.media ?? []).length, reviews: (queue.reviews ?? []).length, edits: (queue.suggestedEdits ?? []).length }),
);

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nAll D1 regression checks passed");

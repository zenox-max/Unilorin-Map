// API-level E2E for community places: ratings, reviews, media, suggested
// edits, submissions + moderation. Run: node place-community-api-test.mjs
// Uses the seeded admin (STUDIO_ADMIN_* env or defaults) + a fresh contributor.
const API = (process.env.API_URL || "http://localhost:8787").replace(/\/$/, "");
const LIB = "uil-main-university-library";
const suffix = Math.random().toString(36).slice(2, 8);
const results = [];
const log = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`); };
async function req(path, { token, method = "GET", body, form } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
    body: form ?? (body ? JSON.stringify(body) : undefined),
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, data, headers: res.headers };
}
const adminLogin = await req("/api/auth/login", { method: "POST", body: { email: process.env.STUDIO_ADMIN_EMAIL || "admin@unilorin.local", password: process.env.STUDIO_ADMIN_PASSWORD || "admin1234" } });
log("admin login", Boolean(adminLogin.data?.token), `HTTP ${adminLogin.status}`);
const admin = adminLogin.data.token;
const reg = await req("/api/auth/register", { method: "POST", body: { email: `contributor-${suffix}@example.com`, password: "testpassword123", name: "Test Contributor" } });
log("contributor register", Boolean(reg.data?.token), `role=${reg.data?.user?.role}`);
const user = reg.data.token;

// Profile + rating aggregate (public, real computed values)
const prof = await req(`/api/places/${LIB}/profile`);
log("public profile", prof.status === 200 && "rating" in prof.data, `count=${prof.data?.rating?.count}`);

// Invalid rating rejected
const bad = await req(`/api/places/${LIB}/rating`, { token: user, method: "PUT", body: { rating: 7 } });
log("invalid rating rejected", bad.status === 400, `HTTP ${bad.status}`);

// Rating submit + update (one per user, aggregate recomputed)
const r1 = await req(`/api/places/${LIB}/rating`, { token: user, method: "PUT", body: { rating: 5 } });
log("rating submitted", r1.status === 200 && r1.data.myRating === 5 && r1.data.count >= 1, `avg=${r1.data?.average} count=${r1.data?.count}`);
const r2 = await req(`/api/places/${LIB}/rating`, { token: user, method: "PUT", body: { rating: 4 } });
log("rating updated (no duplicate)", r2.data.myRating === 4 && r2.data.count === r1.data.count, `avg=${r2.data?.average}`);

// Review: pending for public, visible to author, duplicate rejected
const rev = await req(`/api/places/${LIB}/reviews`, { token: user, method: "POST", body: { rating: 4, body: `Quiet reading rooms and helpful staff. API test ${suffix}` } });
log("review submitted to moderation", rev.status === 201 && rev.data?.review?.status === "pending", `HTTP ${rev.status}`);
const revId = rev.data?.review?.id;
const pubBefore = await req(`/api/places/${LIB}/reviews`);
log("pending review hidden from public", !(pubBefore.data?.reviews || []).some((r) => r.id === revId));
const mineList = await req(`/api/places/${LIB}/reviews`, { token: user });
log("author sees own pending review", (mineList.data?.mine || []).some((r) => r.id === revId));
const dupRev = await req(`/api/places/${LIB}/reviews`, { token: user, method: "POST", body: { rating: 4, body: `Quiet reading rooms and helpful staff. API test ${suffix}` } });
log("duplicate review rejected", dupRev.status === 409, `HTTP ${dupRev.status}`);

// Media upload (tiny valid PNG) → pending; anonymous content denied; approve → public + cover
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
const form = new FormData();
form.append("file", new Blob([png], { type: "image/png" }), "test-library.png");
form.append("caption", `Test photo ${suffix}`);
form.append("isCover", "1");
form.append("width", "1"); form.append("height", "1");
const up = await req(`/api/places/${LIB}/media`, { token: user, method: "POST", form });
log("media uploaded pending moderation", up.status === 201 && up.data?.media?.status === "pending", `HTTP ${up.status} ${up.data?.error || ""}`);
const mediaId = up.data?.media?.id;
const anonContent = await fetch(`${API}/api/media/${mediaId}/content`);
log("pending media not public", anonContent.status === 403, `HTTP ${anonContent.status}`);
const mod = await req(`/api/moderation/media/${mediaId}`, { token: admin, method: "POST", body: { action: "approve" } });
log("media approved by reviewer/admin", mod.status === 200 && mod.data?.status === "approved", `HTTP ${mod.status}`);
const pubContent = await fetch(`${API}/api/media/${mediaId}/content`);
log("approved media served publicly", pubContent.status === 200, `HTTP ${pubContent.status}`);
const profAfter = await req(`/api/places/${LIB}/profile`);
log("cover applied on approval (cover intent)", profAfter.data?.profile?.coverMediaId === mediaId || profAfter.data?.coverMedia?.id === mediaId, `cover=${profAfter.data?.profile?.coverMediaId}`);

// Invalid file type rejected by magic-byte check
const badForm = new FormData();
badForm.append("file", new Blob(["not an image"], { type: "image/png" }), "fake.png");
const badUp = await req(`/api/places/${LIB}/media`, { token: user, method: "POST", form: badForm });
log("fake image rejected", badUp.status === 400, `HTTP ${badUp.status} ${badUp.data?.error || ""}`);

// Suggested edit → approve → profile updated (no direct overwrite before approval)
const sug = await req(`/api/places/${LIB}/suggested-edits`, { token: user, method: "POST", body: { reason: "Add opening hours for students", changes: { openingHours: "Mon–Fri 08:00–18:00 (API test)" } } });
log("suggested edit submitted", sug.status === 201 && sug.data?.suggestedEdit?.status === "pending", `HTTP ${sug.status}`);
const sugId = sug.data?.suggestedEdit?.id;
const sugMod = await req(`/api/moderation/suggested-edits/${sugId}`, { token: admin, method: "POST", body: { action: "approve" } });
log("suggested edit approved", sugMod.data?.status === "approved", `HTTP ${sugMod.status}`);
const prof2 = await req(`/api/places/${LIB}/profile`);
log("profile updated after approval", /API test/.test(prof2.data?.profile?.openingHours || ""), prof2.data?.profile?.openingHours || "none");

// Review moderation → public
const revMod = await req(`/api/moderation/reviews/${revId}`, { token: admin, method: "POST", body: { action: "approve" } });
log("review approved", revMod.data?.status === "published", `HTTP ${revMod.status}`);
const pubAfter = await req(`/api/places/${LIB}/reviews`);
log("approved review now public", (pubAfter.data?.reviews || []).some((r) => r.id === revId));

// New place submission lifecycle: submitted → approved → published → on public feed → archived
const sub = await req("/api/place-submissions", { token: user, method: "POST", body: {
  name: `Community Test Place ${suffix}`, category: "library", shortDescription: "A test place created by the API test.",
  openingHours: "Mon–Fri 09:00–17:00", facilities: ["Reading room"], geometry: { type: "Point", coordinates: [4.6718, 8.4799] },
} });
log("place submission created (submitted)", sub.status === 201 && sub.data?.submission?.status === "submitted", `HTTP ${sub.status} id=${sub.data?.submission?.featureId}`);
const subId = sub.data?.submission?.id;
const appr = await req(`/api/place-submissions/${subId}/moderate`, { token: admin, method: "POST", body: { action: "approve" } });
log("submission approved", appr.data?.submission?.status === "approved", `HTTP ${appr.status}`);
const publ = await req(`/api/place-submissions/${subId}/moderate`, { token: admin, method: "POST", body: { action: "publish" } });
log("submission published", publ.data?.submission?.status === "published", `HTTP ${publ.status} ${publ.data?.error || ""}`);
const feed = await req("/api/public/features");
log("published place on public feed", (feed.data?.features || []).some((f) => f.id === sub.data?.submission?.featureId));
const arch = await req(`/api/place-submissions/${subId}/moderate`, { token: admin, method: "POST", body: { action: "archive" } });
log("test place archived after test", arch.data?.submission?.status === "archived", `HTTP ${arch.status}`);

// Contributions history aggregates everything for the contributor
const contrib = await req("/api/places/contributions/me", { token: user });
log("contribution history", contrib.status === 200 && (contrib.data?.submissions || []).length >= 1 && (contrib.data?.media || []).length >= 1 && (contrib.data?.reviews || []).length >= 1, `subs=${contrib.data?.submissions?.length} media=${contrib.data?.media?.length} reviews=${contrib.data?.reviews?.length}`);

// Anonymous cannot rate
const anonRate = await req(`/api/places/${LIB}/rating`, { method: "PUT", body: { rating: 5 } });
log("anonymous rating rejected", anonRate.status === 401, `HTTP ${anonRate.status}`);

console.log(`\n${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);

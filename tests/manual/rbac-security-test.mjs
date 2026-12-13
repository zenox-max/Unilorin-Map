// RBAC security checks for the dual-experience system.
// Runs the scenarios against the production Rust API (:8787 via docker
// compose, which replaced the Node service and the old :8788 mapping).
// The Node backend (server/) shares the same database and authorization
// rules for rollback parity.
//
//   node rbac-security-test.mjs
//
// Requires the Rust API running (docker compose up -d db rust-api).
// Admin credentials: TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD env, falling
// back to the local-development seeded admin. Test accounts are created
// with unique emails and demoted back to viewer afterwards (local dev DB).
const APIS = [
  { name: "Rust", base: "http://127.0.0.1:8787" },
];
const ADMIN_EMAIL = process.env.TEST_ADMIN_EMAIL || "admin@unilorin.local";
const ADMIN_PASSWORD = process.env.TEST_ADMIN_PASSWORD || "admin1234";
const stamp = Date.now();
const viewerPass = "rbac-test-pass-123";

let failures = 0;
function check(api, name, ok, detail = "") {
  console.log(`${api} ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
}

async function req(base, path, { method = "GET", token, body } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

for (const { name, base } of APIS) {
  const viewerEmail = `rbac-viewer-${name.toLowerCase()}-${stamp}@example.com`; // shared DB: unique per API
  console.log(`\n=== ${name} (${base}) ===`);
  // 10. Public registration attempting role elevation must yield a viewer.
  const reg = await req(base, "/api/auth/register", {
    method: "POST",
    body: { email: viewerEmail, password: viewerPass, name: "RBAC Viewer", role: "administrator" },
  });
  check(name, "register ignores client-supplied administrator role", reg.status === 201 && reg.json?.user?.role === "viewer", `status=${reg.status} role=${reg.json?.user?.role}`);
  check(name, "register response experience=user, no studio permission", reg.json?.experience === "user" && !(reg.json?.permissions ?? []).includes("mapstudio.access"));
  const viewerToken = reg.json?.token;
  if (!viewerToken) { check(name, "viewer token issued", false); continue; }

  const me = await req(base, "/api/auth/me", { token: viewerToken });
  check(name, "viewer /me experience=user without privileged permissions", me.json?.experience === "user" && !(me.json?.permissions ?? []).includes("developer.access") && !(me.json?.permissions ?? []).includes("users.manage"));

  // 3-5. Normal user rejected from admin surfaces (backend-enforced).
  const stats = await req(base, "/api/admin/stats", { token: viewerToken });
  check(name, "viewer GET /api/admin/stats -> 403", stats.status === 403, `got ${stats.status}`);
  const users = await req(base, "/api/admin/users", { token: viewerToken });
  check(name, "viewer GET /api/admin/users -> 403", users.status === 403, `got ${users.status}`);
  const studioGet = await req(base, "/api/studio/features", { token: viewerToken });
  check(name, "viewer GET /api/studio/features -> 403", studioGet.status === 403, `got ${studioGet.status}`);
  const studioPost = await req(base, "/api/studio/features", { method: "POST", token: viewerToken, body: { features: [] } });
  check(name, "viewer POST /api/studio/features -> 403", studioPost.status === 403, `got ${studioPost.status}`);
  const unauth = await req(base, "/api/admin/stats");
  check(name, "unauthenticated GET /api/admin/stats -> 401", unauth.status === 401, `got ${unauth.status}`);

  // 1. Administrator receives the admin experience + real stats.
  const login = await req(base, "/api/auth/login", { method: "POST", body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
  const adminToken = login.json?.token;
  check(name, "admin login works", login.status === 200 && Boolean(adminToken), `status=${login.status}`);
  if (!adminToken) continue;
  const adminMe = await req(base, "/api/auth/me", { token: adminToken });
  check(name, "admin /me experience=admin with developer.access", adminMe.json?.experience === "admin" && (adminMe.json?.permissions ?? []).includes("developer.access"));
  const adminStats = await req(base, "/api/admin/stats", { token: adminToken });
  check(name, "admin GET /api/admin/stats -> 200 with real counts", adminStats.status === 200 && typeof adminStats.json?.users?.total === "number" && typeof adminStats.json?.features?.places === "number");
  const adminUsers = await req(base, "/api/admin/users", { token: adminToken });
  check(name, "admin GET /api/admin/users contains test viewer", adminUsers.status === 200 && (adminUsers.json?.users ?? []).some((u) => u.email === viewerEmail));

  // 6. Normal user cannot modify their own role.
  const viewerId = reg.json?.user?.id;
  const selfPromote = await req(base, `/api/admin/users/${viewerId}/role`, { method: "PATCH", token: viewerToken, body: { role: "administrator" } });
  check(name, "viewer self-promotion PATCH -> 403", selfPromote.status === 403, `got ${selfPromote.status}`);
  const meAfter = await req(base, "/api/auth/me", { token: viewerToken });
  check(name, "viewer role unchanged after self-promote attempt", meAfter.json?.user?.role === "viewer");

  // DB-resolved authorization: admin promotes viewer -> editor; the SAME
  // token immediately sees the new role via /me (no re-login needed).
  const promote = await req(base, `/api/admin/users/${viewerId}/role`, { method: "PATCH", token: adminToken, body: { role: "editor" } });
  check(name, "admin PATCH role -> 200", promote.status === 200 && promote.json?.user?.role === "editor");
  const mePromoted = await req(base, "/api/auth/me", { token: viewerToken });
  check(name, "existing token sees DB role change immediately", mePromoted.json?.user?.role === "editor" && (mePromoted.json?.permissions ?? []).includes("mapstudio.access"));
  await req(base, `/api/admin/users/${viewerId}/role`, { method: "PATCH", token: adminToken, body: { role: "viewer" } });
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
process.exit(failures ? 1 : 0);

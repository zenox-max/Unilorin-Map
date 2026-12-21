/**
 * Latency benchmark for the UNILORIN Maps Rust API.
 * Usage: QA_API=http://127.0.0.1:8789 node qa/latency-bench.mjs
 * Reports per-endpoint median and max over N warm requests (after one
 * warm-up request). Safe for read-only / missing-record endpoints.
 */
const BASE = process.env.QA_API || "http://127.0.0.1:8789";
const ROUNDS = Number(process.env.QA_ROUNDS || 5);
const ADMIN = { email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" };

async function timed(path, init = {}) {
  const t0 = performance.now();
  const res = await fetch(`${BASE}${path}`, init);
  await res.text();
  return { ms: Math.round(performance.now() - t0), status: res.status };
}

const loginRes = await fetch(`${BASE}/api/auth/login`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(ADMIN),
});
const loginBody = await loginRes.json();
if (!loginBody.token) {
  console.error("login failed", loginRes.status, loginBody);
  process.exit(1);
}
const token = loginBody.token;
const auth = { Authorization: `Bearer ${token}` };

const routes = [
  ["GET", "/api/health", {}],
  ["GET", "/api/public/features?perPage=200", {}],
  ["POST", "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ADMIN) }],
  ["GET", "/api/auth/me", { headers: auth }],
  ["GET", "/api/admin/users", { headers: auth }],
  ["GET", "/api/admin/stats", { headers: auth }],
  ["GET", "/api/moderation/queue", { headers: auth }],
  ["GET", "/api/studio/features", { headers: auth }],
  ["GET", "/api/studio/versions", { headers: auth }],
  ["GET", "/api/places/qa-missing/profile", {}],
  ["PUT", "/api/places/qa-bench/rating", { method: "PUT", headers: { ...auth, "Content-Type": "application/json" }, body: JSON.stringify({ rating: 4 }) }],
  ["DELETE", "/api/places/qa-bench/rating", { method: "DELETE", headers: auth }],
];

const out = [];
for (const [id, path, init] of routes) {
  const samples = [];
  let status = 0;
  for (let i = 0; i < ROUNDS; i++) {
    const r = await timed(path, init);
    samples.push(r.ms);
    status = r.status;
  }
  samples.sort((a, b) => a - b);
  out.push({
    id,
    path,
    status,
    min: samples[0],
    median: samples[Math.floor(samples.length / 2)],
    max: samples[samples.length - 1],
  });
}
console.log(JSON.stringify({ base: BASE, rounds: ROUNDS, at: new Date().toISOString(), results: out }, null, 2));

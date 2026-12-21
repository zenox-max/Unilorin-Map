// Polls the deployed backend until the new build is live (login works), max 15 min.
const BASE = "https://unilorin-api.onrender.com";
const creds = { email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" };
if (!creds.password) { console.error("QA_ADMIN_PASSWORD is required"); process.exit(2); }
let last = "";
for (let i = 0; i < 30; i++) {
  let state;
  try {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(creds) });
    state = res.status === 200 ? "LIVE-OK" : `status ${res.status}`;
    if (res.status === 200) { console.log(`[${new Date().toISOString()}] deployed backend login OK - new build is live`); process.exit(0); }
  } catch (e) {
    state = `unreachable: ${String(e).slice(0, 80)}`;
  }
  if (state !== last) { console.log(`[${new Date().toISOString()}] ${state}`); last = state; }
  await new Promise((r) => setTimeout(r, 30000));
}
console.log("not live after 15 min - check Render dashboard");
process.exit(1);

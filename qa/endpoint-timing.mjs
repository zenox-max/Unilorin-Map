const BASE = process.env.QA_API || "http://127.0.0.1:8788";
const login = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "admin@unilorin.local", password: process.env.QA_ADMIN_PASSWORD || "" }) });
const { token } = await login.json();
const auth = { Authorization: `Bearer ${token}` };
for (const path of ["/api/admin/stats", "/api/admin/users", "/api/public/features?perPage=200"]) {
  const times = [];
  for (let i = 0; i < 3; i++) {
    const t = Date.now();
    const r = await fetch(`${BASE}${path}`, { headers: auth });
    await r.text();
    times.push(Date.now() - t);
  }
  console.log(path, "->", times.join(" / "), "ms");
}

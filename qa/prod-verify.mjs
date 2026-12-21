// Read-only production verification after the ff86ef8 deploy.
const API = "https://unilorin-api.onrender.com";
const password = process.env.QA_ADMIN_PASSWORD || "";
const out = {};
out.health = await fetch(`${API}/api/health`).then((r) => r.json()).catch((e) => String(e));
const pre = await fetch(`${API}/api/auth/login`, { method: "OPTIONS", headers: { Origin: "http://127.0.0.1:5173", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
out.preflight = { status: pre.status, methods: pre.headers.get("access-control-allow-methods"), headers: pre.headers.get("access-control-allow-headers") };
if (password) {
  const res = await fetch(`${API}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "admin@unilorin.local", password }) });
  const body = await res.json().catch(() => null);
  out.login = { status: res.status, role: body?.user?.role, hasToken: !!body?.token };
} else out.login = "skipped (QA_ADMIN_PASSWORD unset)";
out.publicFeed = await fetch(`${API}/api/public/features?perPage=5`).then((r) => r.json()).then((d) => ({ status: "ok", count: d.features?.length ?? 0 })).catch((e) => String(e));
console.log(JSON.stringify(out, null, 1));

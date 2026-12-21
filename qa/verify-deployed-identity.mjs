// Waits for the deployed backend and frontend to report the pushed commit.
const EXPECTED = process.argv[2] || "ff86ef8";
const API = "https://unilorin-api.onrender.com";
const SITE = "https://unilorin-map.pages.dev/";
let backendOk = false, frontendOk = false;
for (let i = 0; i < 40 && !(backendOk && frontendOk); i++) {
  if (!backendOk) {
    try {
      const h = await fetch(`${API}/api/health`).then((r) => r.json());
      if (h.commit) {
        backendOk = h.commit.startsWith(EXPECTED);
        console.log(`backend commit: ${h.commit} ${backendOk ? "MATCH" : "(deploy may still be rolling)"}`);
      }
    } catch {}
  }
  if (!frontendOk) {
    try {
      const html = await fetch(SITE).then((r) => r.text());
      const src = html.match(/src="([^"]+\.js)"/)?.[1];
      if (src) {
        const js = await fetch(new URL(src, SITE)).then((r) => r.text());
        if (js.includes(EXPECTED)) { frontendOk = true; console.log(`frontend bundle contains ${EXPECTED} MATCH`); }
      }
    } catch {}
  }
  if (!(backendOk && frontendOk)) await new Promise((r) => setTimeout(r, 20000));
}
console.log(JSON.stringify({ backendOk, frontendOk }));
process.exit(backendOk && frontendOk ? 0 : 1);

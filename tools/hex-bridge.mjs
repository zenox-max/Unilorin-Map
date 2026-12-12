// Hex bridge — local-only speech-to-text for UNILORIN Maps voice search/typing.
//
// Why a bridge? The Rust API runs in a Linux container and cannot execute
// the Windows `hex.exe` on the host, and browsers cannot spawn local
// processes. This zero-dependency Node server (loopback only) receives a
// short browser recording, transcribes it with the locally installed Hex
// (`hex transcribe`, works with Hex stopped, fully offline/local), and
// returns the text. Audio is written to a temp file, transcribed, deleted.
//
// Run on the user's PC:   node tools/hex-bridge.mjs
// Env: HEX_BRIDGE_PORT (default 8799), HEX_PATH (path to hex.com/hex.exe,
// default %APPDATA%\hex\bin\hex.com on Windows, else "hex"),
//      HEX_BRIDGE_MODEL / HEX_BRIDGE_LANGUAGE (optional passthrough).
// Frontend: VITE_HEX_BRIDGE_URL (default http://127.0.0.1:8799).
//
// Endpoints: GET /health -> {ok, version}; POST /transcribe (raw audio body,
// Content-Type audio/*) -> {text}. Errors -> {error} with a matching status.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const PORT = Number(process.env.HEX_BRIDGE_PORT || 8799);
const MAX_BYTES = 25 * 1024 * 1024;
const hexExe = process.env.HEX_PATH
  || (process.platform === "win32" && process.env.APPDATA ? join(process.env.APPDATA, "hex", "bin", "hex.com") : "hex");

const EXT = {
  "audio/webm": ".webm",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/ogg": ".ogg",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/mpeg": ".mp3",
  "audio/flac": ".flac",
};

function cors(req, res) {
  const origin = req.headers.origin ?? "";
  // Local development bridge: only ever bound to loopback (see listen()).
  res.setHeader("Access-Control-Allow-Origin", /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ? origin : "http://localhost:5173");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Vary", "Origin");
}
function send(req, res, status, body) {
  cors(req, res);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}
function runHex(args, timeoutMs = Number(process.env.HEX_BRIDGE_TIMEOUT_MS || 600000)) {
  return new Promise((resolve) => {
    const child = spawn(hexExe, args, { windowsHide: true });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill(); resolve({ ok: false, error: "hex timed out" }); }, timeoutMs);
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: `cannot run hex (${hexExe}): ${e.message}` }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out, err }); });
  });
}
function parseHexJson(out) {
  try { return JSON.parse(out); } catch { return null; }
}
function extractText(parsed) {
  const t = parsed?.text ?? parsed?.transcript ?? parsed?.result?.text ?? parsed?.result ?? "";
  return (typeof t === "string" ? t : String(t ?? "")).trim();
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function hexStatus() {
  const r = await runHex(["status", "--json"], 30000);
  return parseHexJson(r.out);
}
// Fast path: the running Hex app keeps its (streaming) model loaded, so
// dictation stop answers in ~1s. Cold `hex transcribe` reloads the 731 MB
// model per call (~50–60s on this PC) — kept only as the fallback.
async function ensureHexListening() {
  let st = await hexStatus();
  if (!st || st.code === "not-running" || st.status === "error") {
    await runHex(["start"], 120000);
    st = await hexStatus();
  }
  const listening = (s) => String(s?.listener?.status ?? "").startsWith("Enabled");
  for (let i = 0; i < 30; i++) {
    if (listening(st)) return true;
    await sleep(1000);
    st = await hexStatus();
  }
  return listening(st);
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") { cors(req, res); res.writeHead(204); res.end(); return; }
    const pathname = (req.url ?? "").split("?")[0];
    if (req.method === "GET" && (pathname === "/" || pathname === "")) {
      return send(req, res, 200, { ok: true, service: "hex-bridge", endpoints: ["GET /health", "POST /transcribe"], note: "Local Hex bridge for UNILORIN Maps voice search/typing. Nothing to open here — use the app's mic buttons." });
    }
    if (req.method === "GET" && pathname === "/health") {
      const r = await runHex(["--version"], 20000);
      const version = r.ok ? r.out.trim().split(/\s+/).pop() ?? null : null;
      return send(req, res, r.ok ? 200 : 503, r.ok ? { ok: true, version } : { ok: false, error: (r.error || r.err || "hex unavailable").toString().slice(0, 300) });
    }
    if (req.method === "POST" && pathname === "/dictate/start") {
      if (!(await ensureHexListening())) {
        return send(req, res, 503, { error: "Hex is not listening yet — open Hex once and enable listening (tray/window), then try again." });
      }
      const rawMode = new URL(req.url, "http://127.0.0.1").searchParams.get("raw") === "1";
      const r = await runHex(rawMode ? ["dictation", "start", "--raw", "--json"] : ["dictation", "start", "--json"], 60000);
      const parsed = parseHexJson(r.out);
      if (!r.ok || parsed?.status === "error") {
        return send(req, res, 502, { error: String(parsed?.message || r.error || "hex dictation start failed").slice(0, 500) });
      }
      return send(req, res, 200, { ok: true });
    }
    if (req.method === "POST" && (pathname === "/dictate/stop" || pathname === "/dictate/cancel")) {
      const stop = pathname.endsWith("/stop");
      const args = stop ? ["dictation", "stop", "--print", "--json"] : ["dictation", "cancel", "--json"];
      const r = await runHex(args, 180000);
      const parsed = parseHexJson(r.out);
      if (!stop) return send(req, res, r.ok ? 200 : 502, { ok: r.ok, text: "" });
      if (r.code === 4 || parsed?.code === "no-speech") return send(req, res, 200, { text: "", noSpeech: true });
      if (!r.ok || parsed?.status === "error") {
        return send(req, res, 502, { error: String(parsed?.message || r.error || "hex dictation stop failed").slice(0, 500) });
      }
      return send(req, res, 200, { text: extractText(parsed) });
    }
    if (req.method === "POST" && pathname === "/transcribe") {
      const type = (req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
      const ext = EXT[type];
      if (!ext) return send(req, res, 415, { error: `unsupported audio type: ${type || "(none)"} — expected webm/wav/mp4/ogg/mp3/flac` });
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > MAX_BYTES) return send(req, res, 413, { error: "recording too large (max 25 MB)" });
        chunks.push(chunk);
      }
      if (total === 0) return send(req, res, 400, { error: "empty recording" });
      const dir = await mkdtemp(join(tmpdir(), "hex-bridge-"));
      const file = join(dir, `audio-${randomBytes(6).toString("hex")}${ext}`);
      try {
        await writeFile(file, Buffer.concat(chunks));
        const args = ["transcribe", "--json"];
        if (process.env.HEX_BRIDGE_MODEL) args.push("--model", process.env.HEX_BRIDGE_MODEL);
        if (process.env.HEX_BRIDGE_LANGUAGE) args.push("--language", process.env.HEX_BRIDGE_LANGUAGE);
        args.push(file);
        const r = await runHex(args);
        const parsed = parseHexJson(r.out);
        if (!r.ok || !parsed || parsed.status === "error") {
          const msg = parsed?.message || r.error || (r.err || "").trim() || `hex transcribe failed (exit ${r.code})`;
          return send(req, res, 502, { error: String(msg).slice(0, 500) });
        }
        const text = parsed.text ?? parsed.transcript ?? parsed.result?.text ?? parsed.result ?? "";
        return send(req, res, 200, { text: typeof text === "string" ? text.trim() : String(text ?? "").trim() });
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
    return send(req, res, 404, { error: "not found — use GET /health, POST /transcribe, or POST /dictate/start|stop" });
  } catch (e) {
    return send(req, res, 500, { error: e instanceof Error ? e.message : "bridge error" });
  }
});
server.listen(PORT, "127.0.0.1", () => {
  console.log(`Hex bridge listening on http://127.0.0.1:${PORT} (hex: ${hexExe})`);
  console.log("Keep this running while using voice search/typing in UNILORIN Maps.");
});

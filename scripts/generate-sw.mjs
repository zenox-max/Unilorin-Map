/* Post-build: generate dist/sw.js from the public/sw.js template with a
   content-hashed cache version and the real precache list (built assets +
   campus datasets). Runs as part of `npm run build`. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const templatePath = path.join(root, "public", "sw.js");
if (!existsSync(path.join(dist, "index.html"))) {
  console.error("[generate-sw] dist/index.html missing — run vite build first");
  process.exit(1);
}
const template = readFileSync(templatePath, "utf8");
if (!template.includes("__CACHE_VERSION__") || !template.includes("__PRECACHE_URLS__")) {
  console.error("[generate-sw] public/sw.js is missing placeholder tokens");
  process.exit(1);
}

const DATA_FILES = [
  "/places.geojson",
  "/campus_buildings.geojson",
  "/context_buildings.geojson",
  "/overture_buildings.geojson",
  "/datasets.json",
  "/place-details.json",
  "/offline-routing.geojson",
  "/logo.png",
  "/favicon-64.png",
  "/favicon.svg",
  "/icons.svg",
  "/manifest.webmanifest",
];

const precache = new Set(["/", "/index.html"]);
for (const f of DATA_FILES) {
  if (existsSync(path.join(dist, f))) precache.add(f);
}
const assetsDir = path.join(dist, "assets");
if (existsSync(assetsDir)) {
  for (const name of readdirSync(assetsDir)) {
    if (/\.(js|mjs|css|png|svg|ico|webp|woff2)$/i.test(name)) precache.add(`/assets/${name}`);
  }
}
const list = [...precache].sort();
const version = "unilorin-" + createHash("sha256").update(list.join("\n")).digest("hex").slice(0, 12);
const out = template
  .replaceAll("__CACHE_VERSION__", version)
  .replaceAll("__PRECACHE_URLS__", JSON.stringify(list));
writeFileSync(path.join(dist, "sw.js"), out);

let bytes = 0;
for (const u of list) {
  try { bytes += statSync(path.join(dist, u === "/" ? "index.html" : u)).size; } catch { /* optional */ }
}
console.log(`[generate-sw] ${version}: precaching ${list.length} URLs (~${(bytes / 1024 / 1024).toFixed(1)} MB) -> dist/sw.js`);

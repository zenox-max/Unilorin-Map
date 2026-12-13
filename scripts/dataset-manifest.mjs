// Dataset manifest generator (Phase 6 — dataset versioning).
// Writes public/datasets.json with per-file SHA-256, byte size and feature
// counts for every served dataset, plus the raw source snapshot in data/.
// Run after changing any public/*.geojson:  node scripts/dataset-manifest.mjs
// Check mode (CI-style):                    node scripts/dataset-manifest.mjs --check
import { createHash } from "crypto";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PUBLIC_DIR = path.join(ROOT, "public");
const OUT = path.join(PUBLIC_DIR, "datasets.json");
const checkOnly = process.argv.includes("--check");

/** Hash LF-normalized text so the manifest is identical on Windows (CRLF
 *  working tree) and Linux CI (LF checkout) — raw bytes differ by platform. */
function normalizedBuffer(buf) {
  return Buffer.from(buf.toString("utf8").replace(/\r\n/g, "\n"), "utf8");
}

function featureCount(text) {
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data.features)) return data.features.length;
    if (data.type === "Feature") return 1;
    return null;
  } catch { return null; }
}

async function buildManifest() {
  const entries = [];
  const names = fs.readdirSync(PUBLIC_DIR)
    .filter((n) => n.endsWith(".geojson") || n === "place-details.json")
    .sort();
  for (const name of names) {
    const filePath = path.join(PUBLIC_DIR, name);
    const buf = normalizedBuffer(fs.readFileSync(filePath));
    entries.push({
      name,
      served: true,
      bytes: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
      features: name.endsWith(".geojson") ? featureCount(buf.toString("utf8")) : null,
    });
  }
  const rawPath = path.join(ROOT, "data", "overture_buildings.geojson");
  if (fs.existsSync(rawPath)) {
    const buf = normalizedBuffer(fs.readFileSync(rawPath));
    entries.push({
      name: "overture_buildings.geojson",
      served: false,
      sourceOnly: "data/overture_buildings.geojson",
      bytes: buf.length,
      sha256: createHash("sha256").update(buf).digest("hex"),
      features: featureCount(buf.toString("utf8")),
    });
  }
  const version = createHash("sha256")
    .update(entries.map((e) => `${e.name}:${e.sha256}`).join("\n"))
    .digest("hex").slice(0, 12);
  return { manifestVersion: 1, version, generatedAt: new Date().toISOString(), files: entries };
}

const manifest = await buildManifest();
if (checkOnly) {
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(OUT, "utf8")); } catch { /* missing */ }
  const same = existing && existing.version === manifest.version &&
    JSON.stringify(existing.files) === JSON.stringify(manifest.files);
  console.log(same ? `datasets.json up to date (v${manifest.version})` : `datasets.json STALE — regenerate with: node scripts/dataset-manifest.mjs`);
  process.exit(same ? 0 : 1);
}
fs.writeFileSync(OUT, JSON.stringify(manifest, null, 2) + "\n");
for (const f of manifest.files) {
  console.log(`${f.name}${f.served ? "" : " (source only, data/)"}  ${f.features ?? "—"} features  ${f.bytes} B  sha256:${f.sha256.slice(0, 12)}`);
}
console.log(`datasets.json written — version ${manifest.version} · ${manifest.files.length} files`);

/* Build public/offline-routing.geojson — a simplified campus road/path
   graph for offline walking/car routing (no network needed at runtime).
   Source: OpenStreetMap via Overpass for the UNILORIN campus bbox.
   Re-run when campus mapping changes: node scripts/build-offline-graph.mjs */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BBOX = "8.45,4.63,8.52,4.71"; // south,west,north,east (matches OSRM setup docs)
const QUERY = `[out:json][timeout:120];
way[highway~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|service|track|pedestrian|footway|path|cycleway|steps|bridleway)$"](${BBOX});
out geom tags;`;

let data = null;
let lastErr = null;
for (const endpoint of ["https://overpass-api.de/api/interpreter", "https://overpass.kumi.systems/api/interpreter", "https://maps.mail.ru/osm/tools/overpass/api/interpreter"]) {
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json", "User-Agent": "unilorin-map-offline-graph/1.0" },
      body: new URLSearchParams({ data: QUERY }),
    });
    if (!res.ok) throw new Error(`Overpass HTTP ${res.status} at ${endpoint}`);
    data = await res.json();
    break;
  } catch (e) {
    lastErr = e;
    console.warn("mirror failed:", endpoint, String(e.message || e));
  }
}
if (!data) throw lastErr || new Error("All Overpass mirrors failed");

const VEHICLE_OK = new Set(["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street", "service"]);
const features = [];
for (const el of data.elements ?? []) {
  if (el.type !== "way" || !el.geometry?.length) continue;
  const t = el.tags ?? {};
  const highway = t.highway || "";
  const access = t.access || "";
  const foot = t.foot || "";
  const vehicle = t.vehicle || "";
  const pedestrian = !(access === "no" || foot === "no" || VEHICLE_OK.has(highway) && access === "customers");
  const isVehicle = VEHICLE_OK.has(highway) && vehicle !== "no" && access !== "no";
  if (!pedestrian && !isVehicle) continue;
  const coords = el.geometry.map((p) => [Number(p.lon.toFixed(6)), Number(p.lat.toFixed(6))]);
  if (coords.length < 2) continue;
  features.push({
    type: "Feature",
    geometry: { type: "LineString", coordinates: coords },
    properties: {
      osm_id: el.id,
      name: t.name || "",
      highway,
      oneway: t.oneway === "yes" ? "yes" : "",
      pedestrian: pedestrian ? "yes" : "no",
      vehicle: isVehicle ? "yes" : "no",
      steps: highway === "steps" ? "yes" : "",
    },
  });
}

const out = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "public", "offline-routing.geojson");
writeFileSync(out, JSON.stringify({ type: "FeatureCollection", features }));
console.log(`wrote ${features.length} segments -> ${out} (${(JSON.stringify(features).length / 1024).toFixed(0)} KB)`);

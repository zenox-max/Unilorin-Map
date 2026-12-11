import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import type { GeographicSyncRegistry, GeoSystemAdapter } from "./modules/geo-sync/sync-registry";
import { INTEGRATION_PROVIDERS, PERMISSION_INFO, deriveProviderStatus, loadServiceHealth, saveServiceHealth, type IntegrationConnectionView, type IntegrationProviderDef } from "./integrations";
import {
  alignToReference, circularizeRing, closestPointOnPolyline, ensureWinding, extendLine,
  joinLines, offsetLine, openRing as geoOpenRing, pointInRing as geoPointInRing,
  polygonAreaM2 as geoPolygonAreaM2, polygonValidity as geoPolygonValidity, reflectPoints,
  resampleLine, reverseLine, rotatePoints, segmentIntersection as geoSegmentIntersection,
  simplifyLine, smoothLine, squareRing, straightenLine, translatePoints, trimLine,
  type LngLat as GeoLngLat,
} from "./modules/geometry-engine";
import { createDefaultModel, cloneModel as cloneBuildingModel, validateModel as validateBuildingModel, type BuildingModel, type FootprintRings } from "./modules/building-models/types";
import { buildingModelStore } from "./modules/building-models/store";
// Three.js-backed modules (map layer + editor) load lazily on first use so
// the initial bundle does not carry the 3D stack — see ensureBuildingLayer().
import type { BuildingModelMapLayer, BuildingMapEntry } from "./modules/building-models/map-layer";
import type { BuildingModelEditor } from "./modules/building-models/editor";

maplibregl.setWorkerUrl(workerUrl);

type PlaceProps = {
  id: string;
  common_name: string;
  osm_name: string;
  aliases: string[];
  category: string;
  levels: number | null;
  status: string;
  needs_review: boolean;
  review_note: string | null;
  searchable: boolean;
  centroid_lng: number;
  centroid_lat: number;
  height_est_m?: number | null;
  height_source?: string;
  has_model?: boolean;
  footprint_area_m2?: number | null;
  official_name?: string | null;
  campus?: string;
  description?: string | null;
  photograph?: string | null;
  photos?: string[];
  image?: string | null;
  sources?: string[];
  updated_at?: string;
};
type Place = {
  type: "Feature";
  properties: PlaceProps;
  geometry: { type: string; coordinates: unknown };
};

let places: Place[] = [];
let diagnosticsPanel: HTMLDivElement | null = null;
let diagnosticsContent: HTMLPreElement | null = null;
let lastMapError = "None";
const sourceStatus = new Map<string, string>();
let satelliteLayerReady = false;
let baseStyleLayerIds: string[] = [];

const map = new maplibregl.Map({
  container: "map",
  style: "https://tiles.openfreemap.org/styles/liberty",
  transformRequest: (url) => ({ url }),
  maxPitch: 75,
  center: [4.6718, 8.4799],
  zoom: 15,
  maxZoom: 19,
});

map.addControl(new maplibregl.ScaleControl({ maxWidth: 110, unit: "metric" }), "bottom-right");
// Exposed for diagnostics/tests (same pattern as __UNILORIN_MODULES__).
(window as Window & { __UNILORIN_MAP__?: maplibregl.Map }).__UNILORIN_MAP__ = map;
// Custom compass / zoom / locate / fullscreen tools are built in the
// map-tools stack below (design-system controls, same MapLibre API).

type MapPreferences = {
  footprints: boolean;
  placeLabels: boolean;
  surveyPins: boolean;
  buildings3d: boolean;
  terrain: boolean;
  terrainExaggeration: number;
  reducedDetail: boolean;
};
const MAP_PREFERENCES_KEY = "unilorin-map-preferences-v2";
function loadMapPreferences(): MapPreferences {
  try {
    const raw = localStorage.getItem(MAP_PREFERENCES_KEY);
    if (raw) {
      const value = JSON.parse(raw) as Partial<MapPreferences>;
      return {
        footprints: value.footprints === true,
        placeLabels: value.placeLabels !== false,
        surveyPins: value.surveyPins !== false,
        buildings3d: value.buildings3d !== false,
        terrain: value.terrain === true,
        terrainExaggeration: typeof value.terrainExaggeration === "number" ? Math.max(0.5, Math.min(2.5, value.terrainExaggeration)) : 1.2,
        reducedDetail: value.reducedDetail === true,
      };
    }
  } catch {
    // Use defaults when browser storage is unavailable or invalid.
  }
  return { footprints: false, placeLabels: true, surveyPins: true, buildings3d: true, terrain: false, terrainExaggeration: 1.2, reducedDetail: false };
}
const mapPreferences = loadMapPreferences();
function saveMapPreferences(): void {
  try {
    localStorage.setItem(MAP_PREFERENCES_KEY, JSON.stringify(mapPreferences));
  } catch (err) {
    console.warn("Could not save map preferences:", err);
  }
}

function setTerrain(enabled: boolean): void {
  if (!enabled) {
    map.setTerrain(null);
    if (map.getLayer("terrain-hillshade")) map.setLayoutProperty("terrain-hillshade", "visibility", "none");
    map.easeTo({ pitch: mapPreferences.buildings3d ? 52 : 0, duration: 450 });
    refreshDiagnostics();
    return;
  }
  try {
    if (!map.getSource("campus-dem")) {
      map.addSource("campus-dem", {
        type: "raster-dem",
        tiles: ["https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png"],
        tileSize: 256,
        maxzoom: 15,
        encoding: "terrarium",
        attribution: "Terrain © AWS Terrain Tiles / Tilezen; derived from public elevation datasets",
      });
    }
    map.setTerrain({ source: "campus-dem", exaggeration: mapPreferences.terrainExaggeration });
    if (!map.getSource("campus-dem-shade")) {
      // Separate source for hillshade: sharing the terrain source triggers a
      // MapLibre warning and can degrade rendering quality.
      map.addSource("campus-dem-shade", {
        type: "raster-dem",
        tiles: ["https://elevation-tiles-prod.s3.amazonaws.com/terrarium/{z}/{x}/{y}.png"],
        tileSize: 256,
        maxzoom: 15,
        encoding: "terrarium",
      });
    }
    if (!map.getLayer("terrain-hillshade")) {
      map.addLayer({
        id: "terrain-hillshade",
        type: "hillshade",
        source: "campus-dem-shade",
        paint: { "hillshade-shadow-color": "#334155", "hillshade-highlight-color": "#f8fafc", "hillshade-exaggeration": 0.3 },
      });
    } else map.setLayoutProperty("terrain-hillshade", "visibility", "visible");
    sourceStatus.set("Terrain DEM", "enabled");
    map.easeTo({ pitch: Math.max(map.getPitch(), 50), duration: 500 });
  } catch (error) {
    map.setTerrain(null);
    mapPreferences.terrain = false;
    sourceStatus.set("Terrain DEM", error instanceof Error ? error.message : "terrain setup failed");
    toast("Terrain is unavailable; 2D map and building data remain active.");
  }
  refreshDiagnostics();
}

/* ========================================================================
   SETTINGS STORE — single persisted preferences object driving the real
   map / navigation / studio / location / performance systems.
   ======================================================================== */
type AppSettings = {
  theme: "dark" | "light" | "system";
  units: "metric" | "imperial";
  landingPage: "home" | "search" | "places";
  language: string;
  defaultZoom: number;
  defaultPitch: number;
  imageryOpacity: number;
  coordinateDisplay: "decimal" | "dms";
  rotationEnabled: boolean;
  navPreferredMode: "foot" | "car";
  navAlternatives: boolean;
  navAutoReroute: boolean;
  navVoice: boolean;
  navRouteWidth: number;
  navArrivalRadiusM: number;
  navDefaultStart: "campus" | "gps";
  studioDefaultTool: string;
  studioSnap: boolean;
  studioSnapTolerancePx: number;
  studioAutosave: boolean;
  studioUndoLimit: number;
  studioCoordPrecision: number;
  studioPublishConfirm: boolean;
  studioDensity: "comfortable" | "compact";
  locationFollow: boolean;
  locationHighAccuracy: boolean;
  perfLowBandwidth: boolean;
  perfBattery: boolean;
  perfLabelDensity: "normal" | "sparse";
  privacySaveSearchHistory: boolean;
  privacySaveNavHistory: boolean;
  accent: string;
  density: "comfortable" | "compact";
  sidebarAutoCollapse: boolean;
  animations: boolean;
  debugMode: boolean;
  featureFlags: Record<string, boolean>;
};
const DEFAULT_SETTINGS: AppSettings = {
  theme: "dark",
  units: "metric",
  landingPage: "home",
  language: "en",
  defaultZoom: 15,
  defaultPitch: 52,
  imageryOpacity: 1,
  coordinateDisplay: "decimal",
  rotationEnabled: true,
  navPreferredMode: "foot",
  navAlternatives: true,
  navAutoReroute: true,
  navVoice: false,
  navRouteWidth: 5,
  navArrivalRadiusM: 40,
  navDefaultStart: "campus",
  studioDefaultTool: "select",
  studioSnap: true,
  studioSnapTolerancePx: 14,
  studioAutosave: true,
  studioUndoLimit: 60,
  studioCoordPrecision: 6,
  studioPublishConfirm: true,
  studioDensity: "comfortable",
  locationFollow: true,
  locationHighAccuracy: true,
  perfLowBandwidth: false,
  perfBattery: false,
  perfLabelDensity: "normal",
  privacySaveSearchHistory: true,
  privacySaveNavHistory: true,
  accent: "#c8102e",
  density: "comfortable",
  sidebarAutoCollapse: false,
  animations: true,
  debugMode: false,
  featureFlags: { studioRouterPack: true, osmLiveFetch: true, experimentalStudioTools: true },
};
const SETTINGS_KEY = "unilorin-settings-v2";
function loadAppSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) {
      // Migrate the pre-centre theme preference if present.
      const legacyTheme = localStorage.getItem("unilorin-map-theme");
      return {
        ...DEFAULT_SETTINGS,
        featureFlags: { ...DEFAULT_SETTINGS.featureFlags },
        theme: legacyTheme === "light" ? "light" : "dark",
      };
    }
    const parsed = JSON.parse(raw) as Partial<AppSettings>;
    void parsed;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      featureFlags: { ...DEFAULT_SETTINGS.featureFlags, ...(parsed.featureFlags ?? {}) },
    };
  } catch {
    return { ...DEFAULT_SETTINGS, featureFlags: { ...DEFAULT_SETTINGS.featureFlags } };
  }
}
let appSettings: AppSettings = loadAppSettings();
function saveAppSettings(): void {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(appSettings)); } catch { /* optional */ }
}
function applyThemeSetting(): void {
  const prefersLight = window.matchMedia?.("(prefers-color-scheme: light)").matches ?? false;
  const effective = appSettings.theme === "system" ? (prefersLight ? "light" : "dark") : appSettings.theme;
  document.body.classList.toggle("theme-light", effective === "light");
  try { localStorage.setItem("unilorin-map-theme", effective); } catch { /* optional */ }
  try { syncThemeButton(); } catch { /* theme button not built yet during early apply */ }
}
function applySettingsSideEffects(): void {
  applyThemeSetting();
  document.documentElement.style.setProperty("--accent", appSettings.accent);
  document.body.classList.toggle("density-compact", appSettings.density === "compact");
  document.body.classList.toggle("studio-density-compact", appSettings.studioDensity === "compact");
  document.body.classList.toggle("no-animations", !appSettings.animations || appSettings.perfBattery);
  try { map.dragRotate.enable(); if (!appSettings.rotationEnabled) map.dragRotate.disable(); } catch { /* map may not be ready during early calls */ }
  if (map.getLayer("satellite-imagery")) {
    try { map.setPaintProperty("satellite-imagery", "raster-opacity", appSettings.imageryOpacity); } catch { /* layer paint may vary */ }
  }
  if (map.getLayer("route-line")) {
    try { map.setPaintProperty("route-line", "line-width", appSettings.navRouteWidth); } catch { /* optional */ }
  }
  try { osmFetchBtn.hidden = !appSettings.featureFlags.osmLiveFetch; } catch { /* button not built yet */ }
  try {
    const rb = document.querySelector<HTMLButtonElement>("#studioRouterBtn");
    if (rb) rb.style.display = appSettings.featureFlags.studioRouterPack ? "" : "none";
  } catch { /* studio not built yet */ }
}
function updateSetting<K extends keyof AppSettings>(key: K, value: AppSettings[K]): void {
  appSettings[key] = value;
  saveAppSettings();
  applySettingsSideEffects();
}
function resetSettingsSection(keys: Array<keyof AppSettings>): void {
  for (const k of keys) (appSettings as unknown as Record<string, unknown>)[k] = DEFAULT_SETTINGS[k];
  saveAppSettings();
  applySettingsSideEffects();
}
const SETTINGS_PROFILES_KEY = "unilorin-settings-profiles-v1";
type SettingsProfile = { name: string; settings: Partial<AppSettings> };
function loadCustomProfiles(): SettingsProfile[] {
  try {
    const raw = localStorage.getItem(SETTINGS_PROFILES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as SettingsProfile[]) : [];
  } catch { return []; }
}
function saveCustomProfiles(list: SettingsProfile[]): void {
  try { localStorage.setItem(SETTINGS_PROFILES_KEY, JSON.stringify(list)); } catch { /* optional */ }
}
const BUILTIN_PROFILES: Record<string, Partial<AppSettings>> = {
  Normal: {},
  Navigation: { navPreferredMode: "foot", navAutoReroute: true, navVoice: true, locationFollow: true, navDefaultStart: "gps" },
  Surveying: { studioDefaultTool: "select", studioSnap: true, studioSnapTolerancePx: 18, studioAutosave: true, locationHighAccuracy: true, defaultZoom: 17 },
  "Low Performance": { perfLowBandwidth: true, perfBattery: true, animations: false },
  Developer: { debugMode: true, density: "compact" },
};
function applySettingsProfile(patch: Partial<AppSettings>): void {
  appSettings = { ...appSettings, ...patch, featureFlags: { ...appSettings.featureFlags, ...(patch.featureFlags ?? {}) } };
  saveAppSettings();
  applySettingsSideEffects();
}
applySettingsSideEffects();

/* --- Shared UI helpers (design system) --------------------------------- */
const CAMPUS_CENTER: [number, number] = [4.6718, 8.4799];
function haversineM(a: [number, number], b: [number, number]): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}
function metersToUnit(m: number): { value: number; unit: string } {
  if (appSettings.units === "imperial") {
    const miles = m / 1609.344;
    if (miles >= 0.1) return { value: miles, unit: "mi" };
    return { value: m * 3.28084, unit: "ft" };
  }
  return m < 1000 ? { value: m, unit: "m" } : { value: m / 1000, unit: "km" };
}
function fmtDistance(m: number): string {
  if (!Number.isFinite(m)) return "—";
  const { value, unit } = metersToUnit(m);
  const shown = unit === "m" || unit === "ft" ? Math.round(value) : value.toFixed(1);
  return `~ ${shown} ${unit}`;
}
function fmtRouteDistance(m: number): string {
  const { value, unit } = metersToUnit(m);
  const shown = unit === "m" || unit === "ft" ? Math.round(value) : value.toFixed(1);
  return `${shown} ${unit}`;
}
function fmtCoords(lng: number, lat: number): string {
  if (appSettings.coordinateDisplay === "dms") {
    const dms = (v: number, pos: string, neg: string) => {
      const a = Math.abs(v);
      const d = Math.floor(a);
      const mFloat = (a - d) * 60;
      const m = Math.floor(mFloat);
      const s = ((mFloat - m) * 60).toFixed(1);
      return `${d}°${m}′${s}″ ${v >= 0 ? pos : neg}`;
    };
    return `${dms(lat, "N", "S")}, ${dms(lng, "E", "W")}`;
  }
  const precision = Math.max(4, Math.min(7, appSettings.studioCoordPrecision));
  return `${Math.abs(lat).toFixed(precision)}° ${lat >= 0 ? "N" : "S"}, ${Math.abs(lng).toFixed(precision)}° ${lng >= 0 ? "E" : "W"}`;
}
function fmtDuration(sec: number): string {
  const min = Math.max(1, Math.round(sec / 60));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}
function categoryLabel(cat: string): string {
  return cat.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
function initialsOf(name: string): string {
  const words = name.replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  return (words.slice(0, 2).map((w) => w[0]?.toUpperCase() ?? "").join("") || "?").slice(0, 2);
}
const CATEGORY_GROUPS: Record<string, string> = {
  faculty: "Academic", department_building: "Academic", academic_block: "Academic", department: "Academic",
  lecture_hall: "Academic", classroom: "Academic", laboratory: "Academic", auditorium: "Academic", venue: "Academic", library: "Academic",
  administration: "Administration", administrative_office: "Administration", security: "Administration",
  health: "Health & wellbeing", medical_facility: "Health & wellbeing", worship: "Health & wellbeing", religious_facility: "Health & wellbeing",
  sports: "Sports & recreation", sports_facility: "Sports & recreation", stadium: "Sports & recreation",
  recreation: "Sports & recreation", grounds: "Sports & recreation", water: "Sports & recreation",
  hostel: "Hostels & residences", residential_area: "Hostels & residences",
  restaurant: "Food & drink", bakery: "Food & drink", cafe: "Food & drink", fast_food: "Food & drink",
  bank: "Services", atm: "Services", commercial: "Services", shop: "Services", supermarket: "Services", parking: "Services", facility: "Services", transport: "Services", bus_stop: "Services", student_services: "Services",
  road: "Grounds & utilities",
  covered_walkway: "Grounds & utilities", utility: "Grounds & utilities", gate: "Grounds & utilities",
};
function categoryGroup(cat: string): string { return CATEGORY_GROUPS[cat] ?? "Other places"; }
const GROUP_COLORS: Record<string, string> = {
  Academic: "#7c5cd6", Administration: "#4f8ff7", "Health & wellbeing": "#e11d5c",
  "Sports & recreation": "#22a06b", "Hostels & residences": "#d97706", "Food & drink": "#e11d5c", Services: "#0891b2",
  "Grounds & utilities": "#64748b", "Other places": "#64748b",
};
function tileColorFor(p: PlaceProps): string { return GROUP_COLORS[categoryGroup(p.category)] ?? "#64748b"; }
const RECENT_KEY = "unilorin-recent-searches-v1";
function loadRecentSearches(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string").slice(0, 6) : [];
  } catch { return []; }
}
function pushRecentSearch(name: string): void {
  if (!appSettings.privacySaveSearchHistory) return;
  const next = [name, ...loadRecentSearches().filter((n) => n.toLowerCase() !== name.toLowerCase())].slice(0, 6);
  try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* optional */ }
}
function svgIcon(path: string, size = 18): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}
const UI_ICONS = {
  home: svgIcon('<path d="m3 10 9-7 9 7v10a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1Z"/>'),
  search: svgIcon('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
  layers: svgIcon('<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/>'),
  directions: svgIcon('<path d="M12 2 19 21l-7-4-7 4 7-19Z"/>'),
  pin: svgIcon('<path d="M12 21s-7-5.5-7-11a7 7 0 0 1 14 0c0 5.5-7 11-7 11Z"/><circle cx="12" cy="10" r="2.6"/>'),
  cube: svgIcon('<path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="M3 7l9 5 9-5M12 12v10"/>'),
  settings: svgIcon('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.9-2.9l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.9-2.9l.1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.9 2.9l-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.5 1h.2a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.5 1Z"/>'),
  bookmark: svgIcon('<path d="M6 3h12v18l-6-4-6 4Z"/>'),
  share: svgIcon('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 10.6 6.8-4.2M8.6 13.4l6.8 4.2"/>'),
  more: svgIcon('<circle cx="5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="19" cy="12" r="1.6" fill="currentColor"/>'),
  clock: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  x: svgIcon('<path d="M18 6 6 18M6 6l12 12"/>', 16),
  swap: svgIcon('<path d="M7 4v13M7 4 4 7M7 4l3 3M17 20V7M17 20l3-3M17 20l-3-3"/>', 15),
  car: svgIcon('<path d="M5 12 7 5h10l2 7v5H5v-5Z"/><circle cx="7.5" cy="17" r="1.6"/><circle cx="16.5" cy="17" r="1.6"/>', 15),
  walk: svgIcon('<circle cx="13" cy="4" r="1.8"/><path d="M13 8l-3 5 2 3v5M10 13l-3 3M12 16l3 2 1 3"/>', 15),
  compass: svgIcon('<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2 5-5 2 2-5Z"/>'),
  locate: svgIcon('<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.4" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>'),
  plus: svgIcon('<path d="M12 5v14M5 12h14"/>', 17),
  minus: svgIcon('<path d="M5 12h14"/>', 17),
  expand: svgIcon('<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>', 16),
  check: svgIcon('<path d="m4 12.5 5 5L20 6.5"/>', 16),
  info: svgIcon('<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>'),
  alert: svgIcon('<path d="M12 3 2 20h20L12 3Z"/><path d="M12 10v4M12 17.5h.01"/>'),
  back: svgIcon('<path d="M19 12H5"/><path d="m12 19-7-7 7-7"/>', 18),
  chevronL: svgIcon('<path d="m14 6-6 6 6 6"/>', 16),
  chevronR: svgIcon('<path d="m10 6 6 6-6 6"/>', 16),
  alertSm: svgIcon('<path d="M12 3 2 20h20L12 3Z"/><path d="M12 10v4M12 17.5h.01"/>', 16),
};

const basemapControl = document.createElement("div");
basemapControl.className = "basemap-control";
basemapControl.setAttribute("aria-label", "Map view mode");
let footprintsVisible = mapPreferences.footprints;
const footprintLayerIds = [
  "overture-fill",
  "overture-outline",
  "context-fill",
  "context-outline",
  "places-fill",
  "places-outline",
];
function applyFootprintVisibility(): void {
  for (const id of footprintLayerIds) {
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, "visibility", footprintsVisible ? "visible" : "none");
    }
  }
  for (const id of ["overture-3d", "context-3d", "places-3d"]) {
    if (map.getLayer(id)) {
      map.setLayoutProperty(id, "visibility", mapPreferences.buildings3d && !mapPreferences.reducedDetail ? "visible" : "none");
    }
  }
  if (map.getLayer(BUILDING_LAYER_ID)) {
    map.setLayoutProperty(BUILDING_LAYER_ID, "visibility", mapPreferences.buildings3d && !mapPreferences.reducedDetail && buildingModelsVisible ? "visible" : "none");
  }
}
function refreshDiagnostics(): void {
  if (!diagnosticsContent) return;
  const center = map.getCenter();
  const failures = [...sourceStatus.entries()].map(([id, status]) => `${id}: ${status}`).join(" | ") || "No failures recorded";
  diagnosticsContent.textContent = [
    "Provider: OpenFreeMap vector basemap, Esri World Imagery (maxzoom 17 overzoom), AWS Terrain Tiles DEM",
    `Style: ${map.getStyle().name ?? "OpenFreeMap Liberty"}`,
    `Zoom: ${map.getZoom().toFixed(2)} | Pitch: ${map.getPitch().toFixed(1)}° | Center: ${center.lat.toFixed(5)}, ${center.lng.toFixed(5)}`,
    `Buildings: Overture ${map.getSource("overture") ? "loaded" : "pending"}; OSM ${map.getSource("context") ? "loaded" : "pending"}; named places ${places.length}`,
    `Terrain: ${map.getTerrain() ? "on" : map.getSource("campus-dem") ? "available/off" : "off"}`,
    `Tile/source failures: ${failures}`,
    `Last map error: ${lastMapError}`,
  ].join("\n");
}
let isSatellite = false;
function setBasemap(satellite: boolean): void {
  if (satellite && !satelliteLayerReady) {
    toast("Satellite layer is still loading.");
    return;
  }
  isSatellite = satellite;
  for (const id of baseStyleLayerIds) {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", satellite ? "none" : "visible");
  }
  if (map.getLayer("building-3d")) map.setLayoutProperty("building-3d", "visibility", "none");
  if (map.getLayer("satellite-imagery")) map.setLayoutProperty("satellite-imagery", "visibility", satellite ? "visible" : "none");
  syncModeButtons();
  refreshDiagnostics();
}
function syncModeButtons(): void {
  const is3d = mapPreferences.buildings3d && !mapPreferences.reducedDetail && map.getPitch() >= 25;
  roadButton.classList.toggle("basemap-option--active", !isSatellite && !mapPreferences.terrain && !is3d);
  threeDButton.classList.toggle("basemap-option--active", !isSatellite && !mapPreferences.terrain && is3d);
  satelliteButton.classList.toggle("basemap-option--active", isSatellite);
  terrainButton.classList.toggle("basemap-option--active", mapPreferences.terrain && !isSatellite);
  syncLayerBar();
  explorerBar.dataset.mode = isSatellite ? "satellite" : mapPreferences.terrain ? "terrain" : is3d ? "3d" : "2d";
}
function setLayerGroupVisibility(ids: string[], visible: boolean): void {
  for (const id of ids) {
    if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", visible ? "visible" : "none");
  }
}
function modeIcon(path: string): string {
  return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}
const ICON_MAP = modeIcon('<path d="M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2Z"/><path d="M9 4v14M15 6v14"/>');
const ICON_SAT = modeIcon('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/><circle cx="12" cy="12" r="8"/>');
const ICON_TERRAIN = modeIcon('<path d="m3 17 5-6 4 4 3-3 6 5"/><path d="M3 21h18"/>');
const ICON_3D = modeIcon('<path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="M3 7l9 5 9-5M12 12v10"/>');
function makeModeButton(html: string, label: string, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "basemap-option";
  b.setAttribute("aria-label", label);
  b.innerHTML = `${html}<span class="lbl">${label}</span>`;
  b.addEventListener("click", onClick);
  return b;
}
const roadButton = makeModeButton(ICON_MAP, "Map", () => {
  setBasemap(false);
  mapPreferences.buildings3d = false;
  mapPreferences.terrain = false;
  setTerrain(false);
  applyFootprintVisibility();
  saveMapPreferences();
  map.easeTo({ pitch: 0, duration: 450 });
  syncModeButtons();
});
const satelliteButton = makeModeButton(ICON_SAT, "Satellite", () => {
  setBasemap(true);
  syncModeButtons();
});
const terrainButton = makeModeButton(ICON_TERRAIN, "Terrain", () => {
  setBasemap(false);
  mapPreferences.terrain = !mapPreferences.terrain;
  if (mapPreferences.terrain) mapPreferences.buildings3d = true;
  setTerrain(mapPreferences.terrain);
  applyFootprintVisibility();
  saveMapPreferences();
  syncModeButtons();
});
const threeDButton = makeModeButton(ICON_3D, "3D", () => {
  setBasemap(false);
  mapPreferences.buildings3d = true;
  mapPreferences.reducedDetail = false;
  applyFootprintVisibility();
  saveMapPreferences();
  map.easeTo({ pitch: 55, duration: 550 });
  syncModeButtons();
});
const themeButton = document.createElement("button");
themeButton.type = "button";
themeButton.className = "theme-button";
themeButton.setAttribute("aria-label", "Toggle light / dark appearance");
themeButton.title = "Toggle appearance";
const ICON_MOON = modeIcon('<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>');
const ICON_SUN = modeIcon('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>');
function syncThemeButton(): void {
  themeButton.innerHTML = document.body.classList.contains("theme-light") ? ICON_SUN : ICON_MOON;
}
themeButton.addEventListener("click", () => {
  const light = document.body.classList.toggle("theme-light");
  try { localStorage.setItem("unilorin-map-theme", light ? "light" : "dark"); } catch { /* optional */ }
  syncThemeButton();
});
basemapControl.append(roadButton, satelliteButton, terrainButton, threeDButton, themeButton);
const settingsButton = document.createElement("button");
settingsButton.type = "button";
settingsButton.className = "settings-button";
settingsButton.setAttribute("aria-label", "Open map settings");
settingsButton.setAttribute("aria-expanded", "false");
settingsButton.innerHTML = modeIcon('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.9-2.9l.1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.9-2.9l.1.1a1.7 1.7 0 0 0 1.9.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.9-.3l.1-.1a2 2 0 1 1 2.9 2.9l-.1.1a1.7 1.7 0 0 0-.3 1.9v0a1.7 1.7 0 0 0 1.5 1h.2a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.5 1Z"/>');
basemapControl.appendChild(settingsButton);
const settingsPanel = document.createElement("section");
settingsPanel.className = "settings-panel";
settingsPanel.setAttribute("aria-label", "Map settings");
const settingsHeading = document.createElement("div");
settingsHeading.className = "settings-panel__title";
settingsHeading.textContent = "Map layers & settings";
const settingsCaption = document.createElement("div");
settingsCaption.className = "settings-panel__caption";
settingsCaption.textContent = "Customize UNILORIN campus layers and appearance";
const settingsHead = document.createElement("div");
settingsHead.className = "settings-panel__head";
const settingsBackBtn = document.createElement("button");
settingsBackBtn.type = "button";
settingsBackBtn.className = "back-btn";
settingsBackBtn.setAttribute("aria-label", "Back from settings");
settingsBackBtn.innerHTML = UI_ICONS.back;
settingsBackBtn.addEventListener("click", () => {
  if (currentScreen.type === "view" && (currentScreen.view === "settings" || currentScreen.view === "layers")) navigateBack();
  else closeSettingsUI();
});
const settingsCloseBtn = document.createElement("button");
settingsCloseBtn.type = "button";
settingsCloseBtn.className = "settings-panel__close";
settingsCloseBtn.setAttribute("aria-label", "Close settings");
settingsCloseBtn.innerHTML = UI_ICONS.x;
settingsCloseBtn.addEventListener("click", () => {
  if (currentScreen.type === "view" && (currentScreen.view === "settings" || currentScreen.view === "layers")) navigateBack();
  else closeSettingsUI();
});
settingsHead.append(settingsBackBtn, settingsHeading, settingsCloseBtn);
settingsPanel.append(settingsHead, settingsCaption);
function addSetting(labelText: string, checked: boolean, onChange: (value: boolean) => void): void {
  const row = document.createElement("label");
  row.className = "settings-row";
  const label = document.createElement("span");
  label.textContent = labelText;
  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.checked = checked;
  toggle.addEventListener("change", () => onChange(toggle.checked));
  row.append(label, toggle);
  settingsPanel.appendChild(row);
}
addSetting("Building footprints", footprintsVisible, (visible) => {
  footprintsVisible = visible;
  mapPreferences.footprints = visible;
  applyFootprintVisibility();
  saveMapPreferences();
});
addSetting("3D building extrusions", mapPreferences.buildings3d, (visible) => {
  mapPreferences.buildings3d = visible;
  map.easeTo({ pitch: visible || mapPreferences.terrain ? 55 : 0, duration: 600 });
  applyFootprintVisibility();
  saveMapPreferences();
  syncModeButtons();
});
addSetting("Terrain elevation", mapPreferences.terrain, (enabled) => {
  mapPreferences.terrain = enabled;
  setTerrain(enabled);
  saveMapPreferences();
});
addSetting("Reduced-detail mode", mapPreferences.reducedDetail, (enabled) => {
  mapPreferences.reducedDetail = enabled;
  map.setMaxZoom(enabled ? 17 : 19);
  applyFootprintVisibility();
  saveMapPreferences();
  syncModeButtons();
});
const buildingImportHeading = document.createElement("div");
buildingImportHeading.className = "settings-panel__caption";
buildingImportHeading.textContent = "Campus data tools";
settingsPanel.appendChild(buildingImportHeading);
const geojsonImportButton = document.createElement("button");
geojsonImportButton.type = "button";
geojsonImportButton.className = "button button--secondary settings-import";
geojsonImportButton.textContent = "Import building GeoJSON";
const geojsonInput = document.createElement("input");
geojsonInput.type = "file";
geojsonInput.accept = ".geojson,.json,application/geo+json,application/json";
geojsonInput.hidden = true;
const modelImportButton = document.createElement("button");
modelImportButton.type = "button";
modelImportButton.className = "button button--secondary settings-import";
modelImportButton.textContent = "Attach GLB / GLTF model";
const modelInput = document.createElement("input");
modelInput.type = "file";
modelInput.accept = ".glb,.gltf,model/gltf-binary,model/gltf+json";
modelInput.hidden = true;
const modelBuildingId = document.createElement("input");
modelBuildingId.className = "form-field";
modelBuildingId.placeholder = "Building ID for model";
modelBuildingId.setAttribute("aria-label", "Building ID for model");
const importedBuildingMessage = document.createElement("div");
importedBuildingMessage.className = "settings-panel__caption";
importedBuildingMessage.textContent = "Session edits stay in memory; export GeoJSON to keep changes.";
settingsPanel.append(geojsonImportButton, geojsonInput, modelBuildingId, modelImportButton, modelInput, importedBuildingMessage);
geojsonImportButton.addEventListener("click", () => geojsonInput.click());
modelImportButton.addEventListener("click", () => modelInput.click());
async function installImportedBuildings(): Promise<void> {
  const registry = (window as Window & { __UNILORIN_MODULES__?: { services: { get<T>(name: string): T | undefined } } }).__UNILORIN_MODULES__;
  const catalog = registry?.services.get<{ importGeoJSON(file: File): Promise<{ imported: number; rejected: number }>; importModel(file: File, id: string, baseUrl: string): Promise<string>; toFeatureCollection(): { type: string; features: unknown[] }; list(): Array<{ id: string; name: string; modelUrl: string | null }> }>("campus-building-catalog");
  if (!catalog) throw new Error("Campus model module is not registered.");
  const data = catalog.toFeatureCollection();
  const source = map.getSource("custom-buildings") as maplibregl.GeoJSONSource | undefined;
  if (source) source.setData(data as maplibregl.GeoJSONSourceSpecification["data"]);
  else {
    map.addSource("custom-buildings", { type: "geojson", data: data as maplibregl.GeoJSONSourceSpecification["data"] });
    map.addLayer({ id: "custom-buildings-fill", type: "fill", source: "custom-buildings", paint: { "fill-color": "#22d3ee", "fill-opacity": 0.15 } });
    map.addLayer({ id: "custom-buildings-outline", type: "line", source: "custom-buildings", paint: { "line-color": "#22d3ee", "line-width": 1.5 } });
    map.addLayer({ id: "custom-buildings-3d", type: "fill-extrusion", source: "custom-buildings", minzoom: 15, paint: {
      "fill-extrusion-color": ["case", ["==", ["get", "height_method"], "measured"], "#34d399", "#22d3ee"],
      "fill-extrusion-height": ["case", [">", ["to-number", ["coalesce", ["get", "height_est_m"], 0]], 0], ["to-number", ["get", "height_est_m"]], [">", ["to-number", ["coalesce", ["get", "levels"], 0]], 0], ["*", ["to-number", ["get", "levels"]], 3.2], 4],
      "fill-extrusion-base": 0,
      "fill-extrusion-opacity": 0.88,
    } });
    map.on("click", "custom-buildings-fill", (event) => {
      const feature = event.features?.[0];
      if (!feature) return;
      const coordinates = feature.geometry.type === "Point" ? feature.geometry.coordinates : (feature.properties?.centroid_lng && feature.properties?.centroid_lat ? [feature.properties.centroid_lng, feature.properties.centroid_lat] : map.getCenter().toArray());
      new maplibregl.Popup().setLngLat(coordinates as [number, number]).setText(`${String(feature.properties?.common_name ?? "Imported campus building")} · ${String(feature.properties?.height_method ?? "estimated height")}`).addTo(map);
    });
    map.on("error", (rawEvent) => { const event = rawEvent as typeof rawEvent & { sourceId?: string; error?: Error }; if (event.sourceId === "custom-buildings") { lastMapError = event.error?.message ?? "custom building source error"; sourceStatus.set("Custom campus building data", lastMapError); refreshDiagnostics(); } });
  }
  setLayerGroupVisibility(["custom-buildings-fill", "custom-buildings-outline"], footprintsVisible);
  setLayerGroupVisibility(["custom-buildings-3d"], mapPreferences.buildings3d && !mapPreferences.reducedDetail);
  sourceStatus.set("Custom campus buildings", `loaded ${catalog.list().length} features`);
  refreshDiagnostics();
}
geojsonInput.addEventListener("change", async () => {
  const file = geojsonInput.files?.[0];
  if (!file) return;
  try {
    const registry = (window as Window & { __UNILORIN_MODULES__?: { services: { get<T>(name: string): T | undefined } } }).__UNILORIN_MODULES__;
    const catalog = registry?.services.get<{ importGeoJSON(file: File): Promise<{ imported: number; rejected: number }>; toFeatureCollection(): maplibregl.GeoJSONSourceSpecification["data"] }>("campus-building-catalog");
    if (!catalog) throw new Error("Campus model module is not registered.");
    const result = await catalog.importGeoJSON(file);
    const imported = catalog.toFeatureCollection();
    for (const feature of imported.features) {
      const existingIndex = places.findIndex((place) => place.properties.id === feature.id);
      const importedPlace = feature as unknown as Place;
      if (existingIndex >= 0) places[existingIndex] = importedPlace;
      else places.push(importedPlace);
    }
    const namedPlacesSource = map.getSource("places") as maplibregl.GeoJSONSource | undefined;
    if (namedPlacesSource) namedPlacesSource.setData({ type: "FeatureCollection", features: places } as maplibregl.GeoJSONSourceSpecification["data"]);
    buildChipCategories();
    renderChips();
    await installImportedBuildings();
    toast(`Imported ${result.imported} buildings; rejected ${result.rejected} invalid features.`);
  } catch (error) { toast(error instanceof Error ? error.message : "GeoJSON import failed."); }
  geojsonInput.value = "";
});
modelInput.addEventListener("change", async () => {
  const file = modelInput.files?.[0];
  const id = modelBuildingId.value.trim();
  if (!file) return;
  try {
    const registry = (window as Window & { __UNILORIN_MODULES__?: { services: { get<T>(name: string): T | undefined } } }).__UNILORIN_MODULES__;
    const catalog = registry?.services.get<{ importModel(file: File, id: string, baseUrl: string): Promise<string> }>("campus-building-catalog");
    if (!catalog) throw new Error("Campus model module is not registered.");
    await catalog.importModel(file, id, "blob:");
    toast(`Model ${file.name} loaded in the 3D preview.`);
  } catch (error) { toast(error instanceof Error ? error.message : "Model import failed."); }
  modelInput.value = "";
});
const exaggerationRow = document.createElement("label");
exaggerationRow.className = "settings-row settings-row--range";
const exaggerationName = document.createElement("span");
exaggerationName.textContent = "Terrain exaggeration";
const exaggerationInput = document.createElement("input");
exaggerationInput.type = "range";
exaggerationInput.min = "0.5";
exaggerationInput.max = "2.5";
exaggerationInput.step = "0.1";
exaggerationInput.value = String(mapPreferences.terrainExaggeration);
exaggerationInput.setAttribute("aria-label", "Terrain exaggeration");
exaggerationInput.addEventListener("input", () => {
  mapPreferences.terrainExaggeration = Number(exaggerationInput.value);
  if (map.getTerrain()) map.setTerrain({ source: "campus-dem", exaggeration: mapPreferences.terrainExaggeration });
  saveMapPreferences();
});
exaggerationRow.append(exaggerationName, exaggerationInput);
settingsPanel.appendChild(exaggerationRow);
const diagnosticsToggle = document.createElement("button");
diagnosticsToggle.type = "button";
diagnosticsToggle.className = "settings-diagnostics";
diagnosticsToggle.textContent = "Developer diagnostics";
diagnosticsPanel = document.createElement("div");
diagnosticsPanel.className = "diagnostics-panel";
diagnosticsPanel.hidden = true;
diagnosticsContent = document.createElement("pre");
diagnosticsContent.className = "diagnostics-panel__content";
diagnosticsPanel.appendChild(diagnosticsContent);
diagnosticsToggle.addEventListener("click", () => {
  if (diagnosticsPanel) diagnosticsPanel.hidden = !diagnosticsPanel.hidden;
  refreshDiagnostics();
});
settingsPanel.append(diagnosticsToggle, diagnosticsPanel);
map.on("moveend", () => { refreshDiagnostics(); syncModeButtons(); });
map.on("error", (rawEvent) => {
  const event = rawEvent as typeof rawEvent & { sourceId?: string; error?: Error };
  lastMapError = event.error?.message ?? "Unknown map error";
  sourceStatus.set(event.sourceId ?? "map-style", lastMapError);
  refreshDiagnostics();
  console.warn("Map resource error:", event.error);
});
addSetting("Place labels", mapPreferences.placeLabels, (visible) => {
  mapPreferences.placeLabels = visible;
  setLayerGroupVisibility(["places-labels"], visible);
  setLayerGroupVisibility(["survey-labels"], visible && mapPreferences.surveyPins);
  saveMapPreferences();
});
addSetting("Survey pins", mapPreferences.surveyPins, (visible) => {
  mapPreferences.surveyPins = visible;
  setLayerGroupVisibility(["survey-points"], visible);
  setLayerGroupVisibility(["survey-labels"], visible && mapPreferences.placeLabels);
  saveMapPreferences();
});
settingsButton.addEventListener("click", () => {
  if (!settingsCentre.hidden) {
    if (currentScreen.type === "view" && (currentScreen.view === "settings" || currentScreen.view === "layers")) navigateBack();
    else closeSettingsUI();
  } else {
    showView("settings");
  }
});
addSetting("Dark appearance", localStorage.getItem("unilorin-map-theme") !== "light", (dark) => {
  document.body.classList.toggle("theme-light", !dark);
  try { localStorage.setItem("unilorin-map-theme", dark ? "dark" : "light"); } catch { /* Optional preference. */ }
  syncThemeButton();
});
document.body.classList.toggle("theme-light", localStorage.getItem("unilorin-map-theme") === "light");
syncThemeButton();
document.body.appendChild(basemapControl);
document.body.appendChild(settingsPanel);

const input = document.createElement("input");
input.type = "text";
input.placeholder = "Search UNILORIN… (e.g. Library, Hostel)";
input.className = "search-input";
input.setAttribute("aria-label", "Search campus places");
input.setAttribute("role", "combobox");
input.setAttribute("aria-expanded", "false");
input.setAttribute("aria-controls", "searchResults");
const searchField = document.createElement("div");
searchField.className = "search-field";
const searchFieldIcon = document.createElement("span");
searchFieldIcon.className = "search-field__icon";
searchFieldIcon.innerHTML = UI_ICONS.search;
const searchKbd = document.createElement("span");
searchKbd.className = "search-kbd";
searchKbd.textContent = "Ctrl + K";
const searchClear = document.createElement("button");
searchClear.type = "button";
searchClear.className = "search-clear";
searchClear.setAttribute("aria-label", "Clear search");
searchClear.innerHTML = UI_ICONS.x;
searchClear.hidden = true;
searchClear.addEventListener("click", () => {
  input.value = "";
  searchClear.hidden = true;
  filterSearch("");
  input.focus();
});
searchField.append(searchFieldIcon, input, searchClear, searchKbd);
const list = document.createElement("ul");
list.className = "search-results";
list.id = "searchResults";
list.setAttribute("role", "listbox");

// --- Category chips ---------------------------------------------------------
const chipBar = document.createElement("div");
chipBar.className = "category-chips";
const ALL_CHIP = "all";
let activeChip = ALL_CHIP;
const chipCategories: string[] = [];
function buildChipCategories(): void {
  chipCategories.length = 0;
  const seen = new Set<string>();
  for (const p of places) {
    const cat = p.properties.category.replace(/_/g, " ");
    if (!seen.has(cat)) { seen.add(cat); chipCategories.push(cat); }
  }
  chipCategories.sort();
}
function renderChips(): void {
  chipBar.replaceChildren();
  const allChip = document.createElement("button");
  allChip.type = "button";
  allChip.className = `chip ${activeChip === ALL_CHIP ? "chip--active" : ""}`;
  allChip.textContent = "All";
  allChip.addEventListener("click", () => { activeChip = ALL_CHIP; renderChips(); filterSearch(input.value); });
  chipBar.appendChild(allChip);
  for (const cat of chipCategories) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `chip ${activeChip === cat ? "chip--active" : ""}`;
    b.textContent = cat;
    b.addEventListener("click", () => { activeChip = cat; renderChips(); filterSearch(input.value); });
    chipBar.appendChild(b);
  }
}
let highlightedResult = -1;
function selectPlace(pl: Place, fly = true): void {
  const p = pl.properties;
  pushRecentSearch(p.common_name);
  input.value = "";
  searchClear.hidden = true;
  list.replaceChildren();
  input.setAttribute("aria-expanded", "false");
  if (fly) map.flyTo({ center: [p.centroid_lng, p.centroid_lat], zoom: 17, duration: 900 });
  showLocationDetails(pl);
}
/* --- Scoring search: exact → prefix → substring → alias → acronym →
   category → fuzzy (typo-tolerant). A place isfindable without knowing its
   exact official name. Returns 0 when there is no reasonable match. --- */
function normalizeText(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    }
    prev = cur;
  }
  return prev[b.length];
}
function scorePlace(p: Place, rawQuery: string): number {
  const q = normalizeText(rawQuery);
  if (!q) return 0;
  const props = p.properties;
  const name = normalizeText(props.common_name);
  const osmName = normalizeText(props.osm_name || "");
  const aliases = (props.aliases ?? []).map(normalizeText);
  const category = normalizeText(categoryLabel(props.category));
  let score = 0;
  if (name === q || osmName === q) score = Math.max(score, 100);
  if (aliases.includes(q)) score = Math.max(score, 95);
  if (name.startsWith(q) || osmName.startsWith(q)) score = Math.max(score, 90);
  if (aliases.some((a) => a.startsWith(q))) score = Math.max(score, 85);
  if (name.includes(q) || osmName.includes(q)) score = Math.max(score, 75);
  if (aliases.some((a) => a.includes(q))) score = Math.max(score, 70);
  // Acronym: initials of the name's words, e.g. "uol" → University of Ilorin
  const compactQ = q.replace(/ /g, "");
  const initials = name.split(" ").filter(Boolean).map((w) => w[0]).join("");
  if (compactQ.length >= 2 && initials.startsWith(compactQ)) score = Math.max(score, 68);
  // Every query token present somewhere in the name/aliases
  const haystack = [name, osmName, ...aliases].join(" ");
  const qTokens = q.split(" ").filter(Boolean);
  if (qTokens.length > 1 && qTokens.every((t) => haystack.includes(t))) score = Math.max(score, 66);
  // Category discovery: searching "hostel" or "library" finds that category
  if (category === q || category.includes(q)) score = Math.max(score, 60);
  // Typo tolerance: close token matches
  if (score === 0 && qTokens.length > 0) {
    const nameTokens = haystack.split(" ").filter(Boolean);
    for (const qt of qTokens) {
      if (qt.length < 3) continue;
      const limit = qt.length >= 6 ? 2 : 1;
      if (nameTokens.some((nt) => levenshtein(qt, nt) <= limit)) { score = Math.max(score, 50); break; }
      if (nameTokens.some((nt) => nt.startsWith(qt) || qt.startsWith(nt))) { score = Math.max(score, 55); break; }
    }
  }
  return score;
}
function scoredSearchPlaces(rawQuery: string, center: [number, number]): Place[] {
  const q = normalizeText(rawQuery);
  return places
    .filter((p) => {
      if (p.properties.searchable === false) return false;
      if (activeChip !== ALL_CHIP && p.properties.category.replace(/_/g, " ") !== activeChip) return false;
      return q === "" || scorePlace(p, rawQuery) > 0;
    })
    .map((p) => ({ p, s: q === "" ? 0 : scorePlace(p, rawQuery) }))
    .sort((a, b) => (b.s - a.s) || (haversineM(center, [a.p.properties.centroid_lng, a.p.properties.centroid_lat]) - haversineM(center, [b.p.properties.centroid_lng, b.p.properties.centroid_lat])))
    .map((x) => x.p);
}
const hoverPinEl = document.createElement("div");
hoverPinEl.className = "place-pin";
hoverPinEl.innerHTML = `<span class="place-pin__dot"></span>`;
const hoverMarker = new maplibregl.Marker({ element: hoverPinEl, anchor: "bottom" });
function filterSearch(query: string): void {
  list.replaceChildren();
  highlightedResult = -1;
  const photonSeqSnapshot = ++photonSeq;
  photonAbort?.abort();
  const q = query.toLowerCase().trim();
  const center: [number, number] = userLocation ?? [map.getCenter().lng, map.getCenter().lat];
  // Empty query: recent searches + quick places (real data only).
  if (q === "" && activeChip === ALL_CHIP) {
    const recent = loadRecentSearches();
    if (recent.length > 0) {
      list.appendChild(mk("li", "search-section-heading", "Recent searches"));
      for (const name of recent) {
        const li = document.createElement("li");
        const b = document.createElement("button");
        b.type = "button";
        b.className = "search-history-item";
        b.innerHTML = `${UI_ICONS.clock}<span></span>`;
        const span = b.querySelector("span");
        if (span) span.textContent = name;
        b.addEventListener("click", () => { input.value = name; filterSearch(name); });
        li.appendChild(b);
        list.appendChild(li);
      }
    }
    list.appendChild(mk("li", "search-section-heading", "Quick access"));
    for (const pl of quickAccessPlaces().slice(0, 4)) {
      list.appendChild(searchResultEl(pl, center, () => selectPlace(pl)));
    }
    input.setAttribute("aria-expanded", "true");
    return;
  }
  const matches = scoredSearchPlaces(query, center);
  const shown = matches.slice(0, 20);
  if (shown.length === 0) {
    const empty = document.createElement("li");
    empty.className = "search-empty";
    empty.innerHTML = `<div class="search-empty__title">No results found</div><div>Try a different keyword${activeChip !== ALL_CHIP ? " or category" : ""}.</div>`;
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "button button--secondary button--small";
    clearBtn.textContent = "Clear search";
    clearBtn.addEventListener("click", () => {
      input.value = "";
      activeChip = ALL_CHIP;
      renderChips();
      filterSearch("");
      input.focus();
    });
    empty.appendChild(clearBtn);
    list.appendChild(empty);
    if (q.length >= 3 && activeChip === ALL_CHIP) schedulePhotonSearch(query, center, photonSeqSnapshot);
    input.setAttribute("aria-expanded", "true");
    return;
  }
  list.appendChild(mk("li", "search-section-heading", `${matches.length} result${matches.length === 1 ? "" : "s"}`));
  for (const pl of shown) {
    list.appendChild(searchResultEl(pl, center, () => selectPlace(pl)));
  }
  if (q.length >= 3 && activeChip === ALL_CHIP) schedulePhotonSearch(query, center, photonSeqSnapshot);
  input.setAttribute("aria-expanded", "true");
}
function searchResultEl(pl: Place, center: [number, number], onPick: () => void): HTMLLIElement {
  const p = pl.properties;
  const item = document.createElement("li");
  item.className = "search-result";
  item.setAttribute("role", "option");
  const tile = document.createElement("div");
  tile.className = "search-result__tile";
  tile.style.background = tileColorFor(p);
  tile.textContent = initialsOf(p.common_name);
  const main = document.createElement("div");
  main.className = "search-result__main";
  const name = document.createElement("div");
  name.className = "search-result__name";
  name.textContent = p.common_name;
  const cat = document.createElement("div");
  cat.className = "search-result__category";
  cat.textContent = categoryLabel(p.category);
  main.append(name, cat);
  const dist = document.createElement("div");
  dist.className = "search-result__dist";
  dist.textContent = fmtDistance(haversineM(center, [p.centroid_lng, p.centroid_lat]));
  item.append(tile, main, dist);
  item.addEventListener("mouseenter", () => hoverMarker.setLngLat([p.centroid_lng, p.centroid_lat]).addTo(map));
  item.addEventListener("mouseleave", () => hoverMarker.remove());
  item.addEventListener("click", onPick);
  return item;
}
function quickAccessPlaces(): Place[] {
  const wanted = ["University Library", "Senate Building", "University Stadium", "School Clinic", "University Central Mosque", "Faculty of CIS", "Faculty of Arts"];
  const picked: Place[] = [];
  for (const name of wanted) {
    const found = places.find((p) => p.properties.common_name === name);
    if (found && !picked.includes(found)) picked.push(found);
  }
  return picked.slice(0, 5);
}
input.addEventListener("input", (e) => {
  const v = (e.target as HTMLInputElement).value;
  searchClear.hidden = v.length === 0;
  searchKbd.hidden = v.length > 0;
  filterSearch(v);
});
input.addEventListener("focus", () => { if (places.length > 0) filterSearch(input.value); });
input.addEventListener("keydown", (e) => {
  const items = [...list.querySelectorAll<HTMLElement>(".search-result")];
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (items.length === 0) return;
    highlightedResult = e.key === "ArrowDown"
      ? Math.min(highlightedResult + 1, items.length - 1)
      : Math.max(highlightedResult - 1, 0);
    items.forEach((el, i) => el.classList.toggle("search-result--highlight", i === highlightedResult));
    items[highlightedResult]?.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && highlightedResult >= 0 && items[highlightedResult]) {
    items[highlightedResult].click();
  }
  // Escape is handled centrally by dismissTopmost() (topmost layer only),
  // and click-outside by the global pointerdown handler in the nav shell.
});

const sidebar = document.createElement("aside");
sidebar.className = "map-sidebar";
sidebar.setAttribute("aria-label", "Campus map navigation");
const sidebarHeader = document.createElement("div");
sidebarHeader.className = "sidebar-brand";
const logoWrap = document.createElement("div");
logoWrap.className = "sidebar-brand__logo";
const crestImg = `<img class="sidebar-crest" src="/logo.png" alt="University of Ilorin crest" width="42" height="49">`;
const brandCopy = document.createElement("div");
brandCopy.className = "sidebar-brand__copy";
brandCopy.innerHTML = "<strong>UNILORIN <em>MAPS</em></strong><span>Explore · Navigate · Discover</span>";
logoWrap.innerHTML = crestImg;
logoWrap.appendChild(brandCopy);
const collapseButton = document.createElement("button");
collapseButton.type = "button";
collapseButton.className = "sidebar-collapse";
collapseButton.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m14 5-7 7 7 7"/></svg>`;
collapseButton.setAttribute("aria-label", "Collapse navigation");
collapseButton.setAttribute("aria-expanded", "true");
sidebarHeader.append(logoWrap, collapseButton);

const sidebarNav = document.createElement("nav");
sidebarNav.className = "sidebar-nav";
type ViewName = "home" | "search" | "layers" | "directions" | "places" | "3d" | "studio" | "settings" | "admin" | "admin-users";
const viewButtons = new Map<ViewName, HTMLButtonElement>();
const navItems: Array<{ view: ViewName; label: string; icon: string }> = [
  { view: "home", label: "Home", icon: UI_ICONS.home },
  { view: "search", label: "Search", icon: UI_ICONS.search },
  { view: "layers", label: "Layers", icon: UI_ICONS.layers },
  { view: "directions", label: "Directions", icon: UI_ICONS.directions },
  { view: "places", label: "Places", icon: UI_ICONS.pin },
  { view: "3d", label: "3D View", icon: UI_ICONS.cube },
  { view: "studio", label: "Map Studio", icon: svgIcon('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>') },
  { view: "settings", label: "Settings", icon: UI_ICONS.settings },
];
for (const item of navItems) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `sidebar-link${item.view === "home" ? " sidebar-link--active" : ""}`;
  button.dataset.view = item.view;
  button.innerHTML = `<span class="sidebar-link__icon">${item.icon}</span><span class="sidebar-link__label">${item.label}</span>`;
  button.addEventListener("click", () => showView(item.view));
  viewButtons.set(item.view, button);
  sidebarNav.appendChild(button);
}
// Saved / contribute sit under the primary views (survey data is preserved).
const savedNavButton = document.createElement("button");
savedNavButton.type = "button";
savedNavButton.className = "sidebar-link";
savedNavButton.innerHTML = `<span class="sidebar-link__icon">${UI_ICONS.bookmark}</span><span class="sidebar-link__label">Saved &amp; add place</span><span class="sidebar-link__badge" id="savedBadge">0</span>`;
savedNavButton.addEventListener("click", () => {
  if (listBox.classList.contains("saved-places--open")) closeSavedList();
  else { showView("home"); openSavedList(); }
});
sidebarNav.appendChild(savedNavButton);

const quickSection = document.createElement("div");
quickSection.className = "sidebar-section";
quickSection.innerHTML = `<div class="sidebar-section__title">Quick access</div>`;
const quickAccessEl = document.createElement("div");
quickAccessEl.className = "quick-access";
quickAccessEl.innerHTML = `<div class="quick-access__empty">Loading places…</div>`;
quickSection.appendChild(quickAccessEl);
function renderQuickAccess(): void {
  quickAccessEl.replaceChildren();
  const picks = quickAccessPlaces();
  if (picks.length === 0) {
    quickAccessEl.innerHTML = `<div class="quick-access__empty">No places loaded yet.</div>`;
    return;
  }
  for (const pl of picks) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "quick-access__item";
    b.innerHTML = `<span style="color:${tileColorFor(pl.properties)};display:grid;place-items:center">${UI_ICONS.pin}</span><span></span>`;
    const label = b.querySelector("span:last-child");
    if (label) label.textContent = pl.properties.common_name;
    b.addEventListener("click", () => selectPlace(pl));
    quickAccessEl.appendChild(b);
  }
}

const campusCard = document.createElement("div");
campusCard.className = "sidebar-campus-card";
campusCard.innerHTML = `<div class="sidebar-campus-card__media"><img class="sidebar-campus-card__img" alt="" src="https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/14/7804/8404" onerror="this.remove()"><img class="sidebar-campus-card__logo" src="/logo.png" alt="University of Ilorin crest"></div>
  <div class="sidebar-campus-card__body"><div class="sidebar-campus-card__name">University of Ilorin</div><div class="sidebar-campus-card__tag">Better insights. A smarter campus.</div></div>`;

const sidebarFooter = document.createElement("div");
sidebarFooter.className = "sidebar-footer";
const contributeButton = document.createElement("button");
contributeButton.type = "button";
contributeButton.className = "sidebar-link";
contributeButton.innerHTML = `<span class="sidebar-link__icon">${UI_ICONS.plus}</span><span class="sidebar-link__label">Contribute a place</span>`;
contributeButton.addEventListener("click", () => { if (!adding) startAdding(); else requestCloseAdding(); });
sidebarFooter.appendChild(contributeButton);
sidebar.append(sidebarHeader, sidebarNav, quickSection, campusCard, sidebarFooter);
document.body.appendChild(sidebar);
collapseButton.addEventListener("click", () => {
  const collapsed = document.body.classList.toggle("sidebar-collapsed");
  collapseButton.setAttribute("aria-expanded", String(!collapsed));
  collapseButton.setAttribute("aria-label", collapsed ? "Expand navigation" : "Collapse navigation");
  collapseButton.innerHTML = collapsed
    ? `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m10 5 7 7-7 7"/></svg>`
    : `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="m14 5-7 7 7 7"/></svg>`;
});

const mobileNav = document.createElement("nav");
mobileNav.className = "mobile-nav";
mobileNav.setAttribute("aria-label", "Mobile navigation");
const mobileItems: Array<{ view: ViewName; label: string; icon: string }> = [
  { view: "home", label: "Home", icon: UI_ICONS.home },
  { view: "search", label: "Search", icon: UI_ICONS.search },
  { view: "places", label: "Places", icon: UI_ICONS.pin },
  { view: "layers", label: "Layers", icon: UI_ICONS.layers },
  { view: "settings", label: "More", icon: UI_ICONS.more },
];
for (const item of mobileItems) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `mobile-nav__item${item.view === "home" ? " mobile-nav__item--active" : ""}`;
  button.dataset.view = item.view;
  button.innerHTML = `<span>${item.icon}</span><small>${item.label}</small>`;
  button.addEventListener("click", () => { showView(item.view); if (item.view === "search") input.focus(); });
  mobileNav.appendChild(button);
}
document.body.appendChild(mobileNav);

// --- top search & category chips bar -----------------------------------------

const topBar = document.createElement("div");
topBar.className = "top-search-bar";
const searchPanel = document.createElement("div");
searchPanel.className = "search-panel";
searchPanel.append(searchField, list);
topBar.append(searchPanel, chipBar);
document.body.appendChild(topBar);
// --- field survey (add-a-place) state ---------------------------------------

type SurveyStatus = "provisional" | "submitted" | "verified" | "rejected";
type SurveyItem = {
  id: string;
  name: string;
  category: string;
  aliases: string[];
  notes: string;
  lng: number;
  lat: number;
  method: "gps" | "gps_adjusted" | "map_tap";
  accuracy_m: number | null;
  collected_at: string;
  photograph?: string;
  status: SurveyStatus;
  linked_id?: string;
  updated_at?: string;
};
type SurveyPath = {
  id: string;
  name: string;
  notes: string;
  status: SurveyStatus;
  points: [number, number][];
  collected_at: string;
  updated_at?: string;
};
function validSurveyStatus(v: unknown): SurveyStatus {
  return v === "submitted" || v === "verified" || v === "rejected" || v === "provisional" ? v : "provisional";
}

const SURVEY_KEY = "unilorin-survey-v1";
const SURVEY_CATEGORIES = [
  "faculty",
  "department_building",
  "lecture_hall",
  "library",
  "auditorium",
  "administration",
  "hostel",
  "health",
  "worship",
  "sports",
  "commercial",
  "bank",
  "security",
  "gate",
  "parking",
  "recreation",
  "other",
];

function loadSurvey(): SurveyItem[] {
  try {
    const raw = localStorage.getItem(SURVEY_KEY);
    if (!raw) return [];
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data
      .filter(
        (d): d is SurveyItem =>
          typeof d === "object" &&
          d !== null &&
          typeof (d as SurveyItem).name === "string" &&
          typeof (d as SurveyItem).lng === "number" &&
          typeof (d as SurveyItem).lat === "number"
      )
      .map((d) => ({
        ...d,
        status: validSurveyStatus((d as SurveyItem).status),
        photograph: typeof d.photograph === "string" ? d.photograph : undefined,
        linked_id: typeof d.linked_id === "string" ? d.linked_id : undefined,
      }));
  } catch {
    return [];
  }
}

let survey: SurveyItem[] = loadSurvey();
let adding = false;
let editingId: string | null = null;
let pendingLinkId: string | null = null;

const SURVEY_PATHS_KEY = "unilorin-survey-paths-v1";
function loadSurveyPaths(): SurveyPath[] {
  try {
    const raw = localStorage.getItem(SURVEY_PATHS_KEY);
    if (!raw) return [];
    const data: unknown = JSON.parse(raw);
    if (!Array.isArray(data)) return [];
    return data
      .filter((d): d is SurveyPath =>
        typeof d === "object" && d !== null &&
        typeof (d as SurveyPath).name === "string" &&
        Array.isArray((d as SurveyPath).points) && (d as SurveyPath).points.length >= 2)
      .map((d) => ({ ...d, status: validSurveyStatus(d.status) }));
  } catch {
    return [];
  }
}
let surveyPaths: SurveyPath[] = loadSurveyPaths();
function saveSurveyPaths(): void {
  try { localStorage.setItem(SURVEY_PATHS_KEY, JSON.stringify(surveyPaths)); }
  catch (err) { console.warn("Could not save paths:", err); }
}
function pathLengthM(points: [number, number][]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += haversineM(points[i - 1], points[i]);
  return total;
}
function refreshSurveyPathLayer(): void {
  const src = map.getSource("survey-paths") as maplibregl.GeoJSONSource | undefined;
  src?.setData({
    type: "FeatureCollection",
    features: surveyPaths.map((p) => ({
      type: "Feature",
      properties: { id: p.id, name: p.name, status: p.status },
      geometry: { type: "LineString", coordinates: p.points },
    })),
  } as maplibregl.GeoJSONSourceSpecification["data"]);
}

// --- helpers -------------------------------------------------------------
function popupContent(p: PlaceProps): HTMLElement {
  // textContent only: place names come from community data, so never inject as HTML
  const box = document.createElement("div");
  box.className = "place-popup";
  const title = document.createElement("strong");
  title.textContent = p.common_name;
  box.appendChild(title);
  const lines = [
    p.category.replace(/_/g, " "),
    p.levels ? `${p.levels} floor${p.levels > 1 ? "s" : ""} (from OSM)` : "",
    `Status: ${p.status}`,
    p.needs_review ? `Needs review: ${p.review_note ?? "yes"}` : "",
  ].filter(Boolean);
  for (const t of lines) {
    const d = document.createElement("div");
    d.textContent = t;
    d.style.marginTop = "2px";
    box.appendChild(d);
  }
  return box;
}

function showPopup(p: PlaceProps): void {
  new maplibregl.Popup({ closeButton: true })
    .setLngLat([p.centroid_lng, p.centroid_lat])
    .setDOMContent(popupContent(p))
    .addTo(map);
}

const locationPanel = document.createElement("section");
locationPanel.className = "location-panel";
locationPanel.hidden = true;
locationPanel.setAttribute("aria-label", "Selected place details");
const locationHero = document.createElement("div");
locationHero.className = "location-panel__hero location-panel__hero--art";
const locationHeroImg = document.createElement("img");
locationHeroImg.className = "location-panel__hero-img";
locationHeroImg.alt = "";
locationHeroImg.hidden = true;
locationHeroImg.addEventListener("error", () => { locationHeroImg.hidden = true; locationHeroInitials.hidden = false; });
const locationHeroInitials = document.createElement("div");
locationHeroInitials.className = "location-panel__hero-initials";
const locationHeroCategory = document.createElement("div");
locationHeroCategory.className = "location-panel__hero-category";
const locationHeroBadge = document.createElement("span");
locationHeroBadge.className = "location-panel__hero-badge";
locationHeroBadge.hidden = true;
locationHeroBadge.textContent = "✓ Verified";
const locationHeroScrim = document.createElement("div");
locationHeroScrim.className = "location-panel__hero-scrim";
const locationHeroText = document.createElement("div");
locationHeroText.className = "location-panel__hero-text";
locationHeroText.append(locationHeroCategory, locationHeroBadge);
const locationHeroInner = document.createElement("div");
locationHeroInner.className = "location-panel__hero-inner";
locationHeroInner.append(locationHeroInitials, locationHeroText);
locationHero.append(locationHeroImg, locationHeroScrim, locationHeroInner);
const locationClose = document.createElement("button");
locationClose.type = "button";
locationClose.className = "location-panel__close";
locationClose.setAttribute("aria-label", "Close place details");
locationClose.textContent = "×";
const locationBack = document.createElement("button");
locationBack.type = "button";
locationBack.className = "back-btn location-panel__back";
locationBack.setAttribute("aria-label", "Back from place details");
locationBack.innerHTML = UI_ICONS.back;
locationBack.addEventListener("click", () => navigateBack());
locationHero.append(locationBack, locationClose);
const locationBody = document.createElement("div");
locationBody.className = "location-panel__body";
const locationPhotoStrip = document.createElement("div");
locationPhotoStrip.className = "location-photos";
locationPhotoStrip.hidden = true;
const locationCategory = document.createElement("div");
locationCategory.className = "location-panel__category";
const locationTitle = document.createElement("h2");
locationTitle.className = "location-panel__title";
const locationSubtitle = document.createElement("div");
locationSubtitle.className = "location-panel__subtitle";
const locationMeta = document.createElement("div");
locationMeta.className = "location-panel__meta";
const locationActions = document.createElement("div");
locationActions.className = "location-panel__actions";
function makePlaceAction(icon: string, label: string, primary = false, onClick: () => void): HTMLButtonElement {
  const wrap = document.createElement("button");
  wrap.type = "button";
  wrap.className = `place-action${primary ? " place-action--primary" : ""}`;
  wrap.innerHTML = `<span class="place-action__btn">${icon}</span><span>${label}</span>`;
  wrap.addEventListener("click", onClick);
  return wrap;
}
const navigateButton = makePlaceAction(`<svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2l7 19-7-4.2L5 21Z"/></svg>`, "Directions", true, () => openDirectionsForSelected());
const saveLocationButton = makePlaceAction(UI_ICONS.bookmark, "Save", false, () => saveSelectedPlace());
const shareLocationButton = makePlaceAction(UI_ICONS.share, "Share", false, () => shareSelectedPlace());
const moreLocationButton = makePlaceAction(UI_ICONS.more, "More", false, () => showPlaceMoreMenu());
const contributeLocationButton = makePlaceAction(UI_ICONS.plus, "Contribute", false, () => showContributeMenu());
locationActions.append(navigateButton, saveLocationButton, shareLocationButton, contributeLocationButton, moreLocationButton);
const locationAboutTitle = document.createElement("div");
locationAboutTitle.className = "location-panel__about-title";
locationAboutTitle.textContent = "About";
const locationAbout = document.createElement("div");
locationAbout.className = "location-panel__about";
const locationNearbyHead = document.createElement("div");
locationNearbyHead.className = "location-panel__nearby-head";
const nearbyTitle = document.createElement("div");
nearbyTitle.className = "location-panel__about-title";
nearbyTitle.textContent = "Nearby places";
const nearbySeeAll = document.createElement("button");
nearbySeeAll.type = "button";
nearbySeeAll.className = "location-panel__nearby-all";
nearbySeeAll.textContent = "See all →";
nearbySeeAll.addEventListener("click", () => showView("places"));
locationNearbyHead.append(nearbyTitle, nearbySeeAll);
const locationNearby = document.createElement("div");
const locationRatingSummary = document.createElement("div");
locationRatingSummary.className = "place-rating-summary";
locationRatingSummary.setAttribute("aria-label", "Community rating summary");
const PLACE_TABS = ["overview", "photos", "videos", "reviews", "information"] as const;
type PlaceTab = (typeof PLACE_TABS)[number];
const locationTabs = document.createElement("div");
locationTabs.className = "place-tabs";
locationTabs.setAttribute("role", "tablist");
locationTabs.setAttribute("aria-label", "Place profile sections");
const placeTabButtons = new Map<PlaceTab, HTMLButtonElement>();
for (const tab of PLACE_TABS) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "place-tab";
  b.dataset.tab = tab;
  b.setAttribute("role", "tab");
  b.textContent = tab === "information" ? "Information" : tab[0]!.toUpperCase() + tab.slice(1);
  b.addEventListener("click", () => setPlaceTab(tab));
  placeTabButtons.set(tab, b);
  locationTabs.appendChild(b);
}
function makePlaceTabPanel(tab: PlaceTab): HTMLDivElement {
  const d = document.createElement("div");
  d.className = "place-tab-panel";
  d.dataset.panel = tab;
  d.hidden = tab !== "overview";
  return d;
}
const placeOverviewPanel = makePlaceTabPanel("overview");
const placePhotosPanel = makePlaceTabPanel("photos");
const placeVideosPanel = makePlaceTabPanel("videos");
const placeReviewsPanel = makePlaceTabPanel("reviews");
const placeInformationPanel = makePlaceTabPanel("information");
const locationOverviewInfo = document.createElement("div");
locationOverviewInfo.className = "place-overview-info";
const locationInfoExtra = document.createElement("div");
locationInfoExtra.className = "place-info-extra";
placeOverviewPanel.append(locationAboutTitle, locationAbout, locationOverviewInfo, locationNearbyHead, locationNearby);
placeInformationPanel.append(locationMeta, locationInfoExtra);
locationBody.append(locationCategory, locationTitle, locationSubtitle, locationRatingSummary, locationActions, locationTabs, placeOverviewPanel, placePhotosPanel, placeVideosPanel, placeReviewsPanel, placeInformationPanel);
locationPanel.append(locationHero, locationPhotoStrip, locationBody);
document.body.appendChild(locationPanel);
let selectedCoordinates: [number, number] | null = null;
let selectedPlace: Place | null = null;
let userLocation: [number, number] | null = null;
const placePinEl = document.createElement("div");
placePinEl.className = "place-pin";
placePinEl.innerHTML = `<span class="place-pin__dot"></span>`;
const placeMarker = new maplibregl.Marker({ element: placePinEl, anchor: "bottom" });
const userPinEl = document.createElement("div");
userPinEl.className = "user-pin";
const userMarker = new maplibregl.Marker({ element: userPinEl });
locationClose.addEventListener("click", () => navigateBack());
function saveSelectedPlace(): void {
  if (!selectedCoordinates) return;
  const [lng, lat] = selectedCoordinates;
  if (survey.some((item) => item.name.trim().toLowerCase() === locationTitle.textContent?.trim().toLowerCase() && item.lng.toFixed(6) === lng.toFixed(6) && item.lat.toFixed(6) === lat.toFixed(6))) {
    toast("This place is already saved.");
    return;
  }
  survey.push({
    id: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: locationTitle.textContent ?? "Saved place",
    category: SURVEY_CATEGORIES.includes(locationCategory.dataset.category ?? "") ? locationCategory.dataset.category! : "other",
    aliases: [], notes: "", lng, lat, method: "map_tap", accuracy_m: null, collected_at: new Date().toISOString(), status: "provisional", updated_at: new Date().toISOString(),
  });
  saveSurvey(); refreshSurveyLayer(); updateCounts();
  if (listBox.classList.contains("saved-places--open")) renderSurveyList();
  saveLocationButton.classList.add("place-action--saved");
  toast("Place saved to your locations.");
}
function shareSelectedPlace(): void {
  if (!selectedPlace) return;
  const p = selectedPlace.properties;
  const url = `${location.origin}${location.pathname}?place=${encodeURIComponent(p.id)}`;
  const text = `${p.common_name} — UNILORIN Maps`;
  const shareData = { title: "UNILORIN Maps", text, url };
  if (navigator.share) {
    void navigator.share(shareData).catch(() => undefined);
    return;
  }
  void navigator.clipboard?.writeText(url).then(
    () => toast("Link copied to clipboard."),
    () => toast(url),
  );
}
function showPlaceMoreMenu(): void {
  if (!selectedCoordinates || !selectedPlace) return;
  const [lng, lat] = selectedCoordinates;
  showModal({
    title: selectedPlace.properties.common_name,
    body: "More actions for this place.",
    actions: [
      { label: "Copy coordinates", kind: "secondary", onClick: () => {
        void navigator.clipboard?.writeText(`${lat.toFixed(6)}, ${lng.toFixed(6)}`).then(() => toast("Coordinates copied."));
      } },
      { label: "Report incorrect location", kind: "secondary", onClick: () => reportIncorrectLocation() },
      { label: "Get directions", kind: "primary", onClick: () => openDirectionsForSelected() },
    ],
  });
}
function metaRow(label: string, value: string, valueClass = ""): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "meta-row";
  const l = document.createElement("span");
  l.className = "meta-row__label";
  l.textContent = label;
  const v = document.createElement("span");
  v.className = `meta-row__value ${valueClass}`;
  v.textContent = value;
  row.append(l, v);
  return row;
}
function renderLocationPhotoStrip(photos: string[]): void {
  locationPhotoStrip.replaceChildren();
  locationPhotoStrip.hidden = photos.length <= 1;
  if (photos.length <= 1) return;
  photos.forEach((url, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `location-photos__thumb${i === 0 ? " location-photos__thumb--active" : ""}`;
    btn.setAttribute("aria-label", `Show photo ${i + 1} of ${photos.length}`);
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    img.loading = "lazy";
    btn.appendChild(img);
    btn.addEventListener("click", () => {
      locationHeroImg.src = url;
      locationHeroImg.hidden = false;
      locationHeroInitials.hidden = true;
      for (const b of locationPhotoStrip.querySelectorAll(".location-photos__thumb")) b.classList.remove("location-photos__thumb--active");
      btn.classList.add("location-photos__thumb--active");
    });
    locationPhotoStrip.appendChild(btn);
  });
}
function showLocationDetails(pl: Place): void {
  const p = pl.properties;
  const coords = pl.geometry.type === "Point" && Array.isArray(pl.geometry.coordinates)
    ? pl.geometry.coordinates as [number, number]
    : [p.centroid_lng, p.centroid_lat] as [number, number];
  selectedCoordinates = coords;
  selectedPlace = pl;
  locationCategory.textContent = p.category.replace(/_/g, " ");
  locationCategory.dataset.category = p.category;
  locationTitle.textContent = p.common_name;
  locationSubtitle.textContent = `${categoryLabel(p.category)} · University of Ilorin`;
  locationHeroInitials.textContent = initialsOf(p.common_name);
  locationHeroCategory.textContent = categoryLabel(p.category);
  const photoList = [...new Set((Array.isArray(p.photos) ? p.photos : []).filter((u) => typeof u === "string" && /^(https?:\/\/|\/)/.test(u)))];
  for (const u of [p.photograph, p.image]) {
    if (typeof u === "string" && /^(https?:\/\/|\/)/.test(u) && !photoList.includes(u)) photoList.push(u);
  }
  const photoUrl = photoList[0];
  if (photoUrl) {
    locationHeroImg.src = photoUrl;
    locationHeroImg.hidden = false;
  } else {
    locationHeroImg.hidden = true;
    locationHeroImg.removeAttribute("src");
  }
  locationHero.classList.toggle("location-panel__hero--has-photo", Boolean(photoUrl));
  renderLocationPhotoStrip(photoList);
  locationHeroBadge.hidden = !/VERIFIED/i.test(p.status || "");
  locationHero.style.background = `linear-gradient(150deg, ${tileColorFor(p)} 0%, #171826 62%, #0d1526 100%)`;
  saveLocationButton.classList.remove("place-action--saved");
  locationMeta.replaceChildren();
  const statusRow = metaRow("Status", "");
  const statusVal = statusRow.querySelector(".meta-row__value");
  if (statusVal) {
    const dot = document.createElement("span");
    dot.className = `status-dot${p.needs_review ? " status-dot--review" : ""}`;
    statusVal.append(dot, document.createTextNode(p.needs_review ? "Needs review" : (p.status || "Mapped")));
  }
  locationMeta.appendChild(statusRow);
  locationMeta.appendChild(metaRow("Category", categoryLabel(p.category)));
  if (p.sources && p.sources.length > 0) {
    locationMeta.appendChild(metaRow("Data source", p.sources.join(", ")));
  } else if (p.id.startsWith("osm-")) {
    locationMeta.appendChild(metaRow("Data source", "OpenStreetMap"));
  }
  if (p.updated_at) {
    locationMeta.appendChild(metaRow("OSM updated", p.updated_at.slice(0, 10)));
  }
  if (p.levels) locationMeta.appendChild(metaRow("Floors", `${p.levels} floor${p.levels > 1 ? "s" : ""}`));
  if (typeof p.height_est_m === "number" && p.height_est_m > 0) locationMeta.appendChild(metaRow("Height (est.)", `${p.height_est_m} m`));
  if (typeof p.footprint_area_m2 === "number" && p.footprint_area_m2 > 0) locationMeta.appendChild(metaRow("Footprint", `${Math.round(p.footprint_area_m2).toLocaleString()} m²`));
  locationMeta.appendChild(metaRow("Coordinates", `${coords[1].toFixed(5)}°, ${coords[0].toFixed(5)}°`));
  const distM = haversineM(userLocation ?? CAMPUS_CENTER, coords);
  locationMeta.appendChild(metaRow(userLocation ? "From your location" : "From campus centre", fmtDistance(distM)));
  // About — only real data: description / review note / aliases.
  locationAbout.replaceChildren();
  const aboutText = (typeof p.description === "string" && p.description.trim()) ? p.description.trim() : "";
  const paras: string[] = [];
  if (aboutText) paras.push(aboutText);
  if (p.review_note) paras.push(p.review_note);
  if (p.aliases && p.aliases.length > 0) paras.push(`Also known as: ${p.aliases.join(", ")}.`);
  if (paras.length === 0) {
    paras.push(`This ${categoryLabel(p.category).toLowerCase()} is part of the surveyed University of Ilorin campus dataset. Coordinates and building details come from campus survey and open mapping data.`);
  }
  paras.forEach((t, i) => {
    const para = document.createElement("span");
    para.textContent = t;
    if (i > 0) para.prepend(document.createElement("br"));
    locationAbout.appendChild(para);
  });
  // Nearby — nearest other real places.
  locationNearby.replaceChildren();
  const nearby = [...places, ...surveyAsPlaces()]
    .filter((x) => x.properties.id !== p.id)
    .map((x) => ({ pl: x, d: haversineM(coords, [x.properties.centroid_lng, x.properties.centroid_lat]) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 4);
  for (const { pl: np, d } of nearby) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "place-row";
    row.innerHTML = `<span class="place-row__tile" style="background:${tileColorFor(np.properties)}">${initialsOf(np.properties.common_name)}</span>
      <span class="place-row__main"><span class="place-row__name"></span><span class="place-row__meta"></span></span>
      <span class="place-row__dist">${fmtDistance(d)}</span>`;
    const nm = row.querySelector(".place-row__name");
    if (nm) nm.textContent = np.properties.common_name;
    const mt = row.querySelector(".place-row__meta");
    if (mt) mt.textContent = categoryLabel(np.properties.category);
    row.addEventListener("click", () => selectPlace(np));
    locationNearby.appendChild(row);
  }
  placeMarker.setLngLat(coords).addTo(map);
  locationPanel.hidden = false;
  locationPanel.scrollTop = 0;
  setPlaceTab("overview");
  void loadPlaceCommunity(p.id, p);
  void loadPlaceElevation(p);
  // Place details are a history screen: browser Back returns to the
  // underlying view (search query / place list / directions inputs and
  // map position are all preserved — nothing here clears them).
  if (!applyingHistory) pushScreen({ type: "place", id: p.id, view: underlyingView });
}

/* ========================================================================
   COMMUNITY PLACES — profiles, media, ratings, reviews, corrections,
   submissions and moderation. Server-backed when VITE_API_URL is set
   (authenticated contributions enter moderation; nothing is published
   automatically). In local mode the panels say so honestly instead of
   pretending to save. Geographic records stay in the normal place data.
   ======================================================================== */
type CommunityMedia = {
  id: number; featureId: string; kind: "image" | "video"; caption: string | null; description: string | null;
  status: string; isCover: boolean; contentUrl: string; thumbnailUrl: string;
  contributorName: string; helpfulCount: number; myHelpful?: boolean; mine?: boolean; createdAt: string;
};
type CommunityReview = {
  id: number; featureId: string; rating: number; body: string; status: string; mediaId: number | null;
  authorName: string; helpfulCount: number; myHelpful?: boolean; mine?: boolean; createdAt: string;
};
type PlaceProfileData = {
  featureId: string; shortDescription: string | null; fullDescription: string | null; aliases: string[];
  website: string | null; contact: string | null; openingHours: string | null; facilities: string[];
  accessibility: string | null; extraInfo: Record<string, string | number | boolean>; coverMediaId: number | null; updatedAt?: string;
} | null;
type RatingData = { average: number; count: number; distribution: Record<string, number>; myRating?: number | null };
type CommunityState = {
  featureId: string | null; profile: PlaceProfileData; rating: RatingData | null;
  media: CommunityMedia[]; myMedia: CommunityMedia[]; reviews: CommunityReview[]; myReviews: CommunityReview[];
  reviewsTotal: number; reviewsSort: string; mediaSort: string; staticPhoto: string | null; loaded: boolean;
};
const communityState: CommunityState = {
  featureId: null, profile: null, rating: null, media: [], myMedia: [], reviews: [], myReviews: [],
  reviewsTotal: 0, reviewsSort: "recent", mediaSort: "recent", staticPhoto: null, loaded: false,
};
const COMMUNITY_CATEGORY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "faculty", label: "Faculty" }, { value: "department", label: "Department" },
  { value: "lecture_hall", label: "Lecture hall" }, { value: "classroom", label: "Classroom" },
  { value: "library", label: "Library" }, { value: "laboratory", label: "Laboratory" },
  { value: "hostel", label: "Hostel" }, { value: "medical_facility", label: "Medical facility" },
  { value: "bank", label: "Bank" }, { value: "atm", label: "ATM" },
  { value: "restaurant", label: "Restaurant" }, { value: "bakery", label: "Bakery" },
  { value: "shop", label: "Shop" }, { value: "supermarket", label: "Supermarket" },
  { value: "religious_facility", label: "Religious facility" }, { value: "auditorium", label: "Auditorium" },
  { value: "sports_facility", label: "Sports facility" }, { value: "stadium", label: "Stadium" },
  { value: "bus_stop", label: "Bus stop" }, { value: "parking", label: "Parking" },
  { value: "administrative_office", label: "Administrative office" }, { value: "student_services", label: "Student services" },
  { value: "gate", label: "Entrance / gate" }, { value: "other", label: "Other" },
];
const CATEGORY_EXTRA_FIELDS: Record<string, Array<{ key: string; label: string; placeholder?: string }>> = {
  hostel: [
    { key: "hostelType", label: "Hostel type", placeholder: "e.g. Undergraduate / Postgraduate, male / female" },
    { key: "blocks", label: "Number of blocks (if known)" },
    { key: "rooms", label: "Number of rooms (if known)" },
  ],
  library: [
    { key: "readingRooms", label: "Reading rooms / study areas" },
    { key: "services", label: "Available services" },
  ],
  restaurant: [
    { key: "cuisine", label: "Food served" },
    { key: "seating", label: "Seating information" },
    { key: "paymentOptions", label: "Payment options (if verified)" },
  ],
  bakery: [{ key: "openingNotes", label: "Opening notes" }],
  lecture_hall: [
    { key: "capacity", label: "Capacity (if known)" },
    { key: "floor", label: "Floor" },
    { key: "facultyOrDepartment", label: "Faculty / department association" },
  ],
  classroom: [
    { key: "capacity", label: "Capacity (if known)" },
    { key: "floor", label: "Floor" },
  ],
  laboratory: [
    { key: "labType", label: "Laboratory type / purpose" },
    { key: "capacity", label: "Capacity (if known)" },
  ],
  medical_facility: [
    { key: "services", label: "Services offered" },
    { key: "emergency", label: "Emergency / 24-hour service" },
  ],
  stadium: [{ key: "capacity", label: "Capacity (if known)" }, { key: "sports", label: "Sports hosted" }],
  sports_facility: [{ key: "sports", label: "Sports / facilities available" }, { key: "capacity", label: "Capacity (if known)" }],
  auditorium: [{ key: "capacity", label: "Capacity (if known)" }],
  faculty: [{ key: "deanOfficeLocation", label: "Dean's office / notable rooms" }],
  department: [{ key: "hodOfficeLocation", label: "Head of department office" }],
  bank: [{ key: "services", label: "Services available" }],
  atm: [{ key: "bankName", label: "Bank" }, { key: "available24h", label: "Available 24 hours? (yes/no)" }],
  shop: [{ key: "shopType", label: "Type of shop" }],
  supermarket: [{ key: "departments", label: "Departments / goods sold" }],
  bus_stop: [{ key: "routes", label: "Routes / destinations served" }],
  parking: [{ key: "capacity", label: "Vehicle capacity (if known)" }, { key: "restricted", label: "Restricted / permit only?" }],
  religious_facility: [{ key: "denomination", label: "Denomination / faith (if known)" }],
  student_services: [{ key: "services", label: "Services offered" }],
  gate: [{ key: "openHours", label: "Gate opening hours (if known)" }],
};
function setPlaceTab(tab: PlaceTab): void {
  for (const [name, btn] of placeTabButtons) {
    const active = name === tab;
    btn.classList.toggle("place-tab--active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  placeOverviewPanel.hidden = tab !== "overview";
  placePhotosPanel.hidden = tab !== "photos";
  placeVideosPanel.hidden = tab !== "videos";
  placeReviewsPanel.hidden = tab !== "reviews";
  placeInformationPanel.hidden = tab !== "information";
}
async function communityFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (serverToken) headers.Authorization = `Bearer ${serverToken}`;
  const given = (init.headers ?? {}) as Record<string, string>;
  for (const [k, v] of Object.entries(given)) headers[k] = v;
  return fetch(`${API_URL}${path}`, { ...init, headers });
}
async function communityJson<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (!API_URL) throw new Error("Backend not configured (VITE_API_URL unset). Community contributions need the backend — see README.");
  const res = await communityFetch(path, { ...init, headers: { "Content-Type": "application/json", ...((init.headers ?? {}) as Record<string, string>) } });
  const data = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(data?.error || `Request failed (HTTP ${res.status})`);
  return data as T;
}
function communityRole(): string {
  try { return serverUser?.role ?? studioRole; } catch { return "viewer"; }
}
function requireCommunityAuth(after?: () => void): boolean {
  if (!API_URL) {
    toast("Community contributions need the backend (VITE_API_URL). Local saved places still work offline.");
    return false;
  }
  if (!serverUser) {
    openCommunitySignIn(() => { after?.(); });
    return false;
  }
  return true;
}
function openCommunityOverlay(opts: { title: string; wide?: boolean; onClose?: () => void }): { root: HTMLDivElement; body: HTMLDivElement; close: () => void } {
  const root = document.createElement("div");
  root.className = "community-overlay";
  const card = document.createElement("div");
  card.className = `community-card${opts.wide ? " community-card--wide" : ""}`;
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "true");
  card.setAttribute("aria-label", opts.title);
  const head = document.createElement("div");
  head.className = "community-card__head";
  const title = document.createElement("div");
  title.className = "community-card__title";
  title.textContent = opts.title;
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "community-card__close";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.setAttribute("data-community-close", "");
  closeBtn.textContent = "×";
  head.append(title, closeBtn);
  const body = document.createElement("div");
  body.className = "community-card__body";
  card.append(head, body);
  root.appendChild(card);
  document.body.appendChild(root);
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    root.remove();
    opts.onClose?.();
  };
  closeBtn.addEventListener("click", close);
  root.addEventListener("click", (e) => { if (e.target === root) close(); });
  return { root, body, close };
}
function openCommunitySignIn(after?: () => void): void {
  const { body } = openCommunityOverlay({ title: "Sign in to contribute" });
  const hint = document.createElement("div");
  hint.className = "survey-hint";
  hint.textContent = "Ratings, reviews, photos and place submissions need a UNILORIN Maps account. Nothing is posted without signing in.";
  const email = document.createElement("input");
  email.type = "email";
  email.className = "form-field";
  email.placeholder = "Email";
  email.setAttribute("aria-label", "Email");
  email.autocomplete = "email";
  const pass = document.createElement("input");
  pass.type = "password";
  pass.className = "form-field";
  pass.placeholder = "Password";
  pass.setAttribute("aria-label", "Password");
  pass.autocomplete = "current-password";
  const row = document.createElement("div");
  row.className = "survey-actions";
  const loginBtn = document.createElement("button");
  loginBtn.type = "button";
  loginBtn.className = "button button--primary";
  loginBtn.textContent = "Sign in";
  const regBtn = document.createElement("button");
  regBtn.type = "button";
  regBtn.className = "button button--secondary";
  regBtn.textContent = "Create account";
  row.append(loginBtn, regBtn);
  const status = document.createElement("div");
  status.className = "survey-hint";
  body.append(hint, email, pass, row, status);
  const doAuth = async (path: string): Promise<void> => {
    status.textContent = "Signing in…";
    try {
      const res = await fetch(`${API_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.value.trim(), password: pass.value }),
      });
      const data = (await res.json().catch(() => null)) as { token?: string; user?: ServerUser; error?: string } | null;
      if (!res.ok || !data?.token || !data.user) throw new Error(data?.error || `HTTP ${res.status}`);
      serverToken = data.token;
      serverUser = data.user;
      studioRole = data.user.role;
      try {
        localStorage.setItem(STUDIO_TOKEN_KEY, serverToken);
        localStorage.setItem(STUDIO_USER_KEY, JSON.stringify(serverUser));
      } catch { /* optional */ }
      try { applyStudioRole(); renderStudioAuth(); } catch { /* studio not built yet */ }
      experienceMode = "admin";
      applyAccessData(data);
      if (selectedPlace) void loadPlaceCommunity(selectedPlace.properties.id, selectedPlace.properties);
      toast(`Signed in as ${data.user.email}.`);
      after?.();
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : "Sign-in failed. Is the backend running?";
    }
  };
  loginBtn.addEventListener("click", () => void doAuth("/api/auth/login"));
  regBtn.addEventListener("click", () => void doAuth("/api/auth/register"));
}
function starsText(average: number): string {
  const filled = Math.max(0, Math.min(5, Math.round(average)));
  return "★".repeat(filled) + "☆".repeat(5 - filled);
}
function fmtCommunityDate(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
function communityEmpty(message: string): HTMLDivElement {
  const d = document.createElement("div");
  d.className = "community-empty";
  d.textContent = message;
  return d;
}
async function loadPlaceCommunity(featureId: string, props: PlaceProps): Promise<void> {
  communityState.featureId = featureId;
  communityState.loaded = false;
  communityState.profile = null;
  communityState.rating = null;
  communityState.media = [];
  communityState.myMedia = [];
  communityState.reviews = [];
  communityState.myReviews = [];
  communityState.reviewsTotal = 0;
  communityState.reviewsSort = "recent";
  communityState.mediaSort = "recent";
  communityState.staticPhoto = [props.photograph, props.image].find((u) => typeof u === "string" && /^(https?:\/\/|\/)/.test(u)) ?? null;
  renderRatingSummary();
  renderOverviewInfo();
  renderInformationExtra();
  renderMediaPanels();
  renderReviewsPanel();
  if (!API_URL) {
    locationRatingSummary.textContent = "Community ratings need the backend (local mode).";
    placePhotosPanel.replaceChildren(communityEmpty(communityState.staticPhoto ? "Community photos need the backend (local mode). The place photograph is shown in the header when available." : "Community photos need the backend (local mode)."));
    placeVideosPanel.replaceChildren(communityEmpty("Community videos need the backend (local mode)."));
    placeReviewsPanel.replaceChildren(communityEmpty("Community reviews need the backend (local mode)."));
    return;
  }
  try {
    const [profileRes, mediaRes, reviewsRes] = await Promise.all([
      communityJson<{ profile: PlaceProfileData; rating: RatingData; myRating: number | null; coverMedia: CommunityMedia | null }>(`/api/places/${encodeURIComponent(featureId)}/profile`),
      communityJson<{ media: CommunityMedia[]; mine: CommunityMedia[] }>(`/api/places/${encodeURIComponent(featureId)}/media?sort=recent`),
      communityJson<{ reviews: CommunityReview[]; mine: CommunityReview[]; total: number }>(`/api/places/${encodeURIComponent(featureId)}/reviews?sort=recent&limit=10`),
    ]);
    if (communityState.featureId !== featureId) return; // user moved to another place
    communityState.profile = profileRes.profile;
    communityState.rating = { ...profileRes.rating, myRating: profileRes.myRating };
    communityState.media = mediaRes.media;
    communityState.myMedia = mediaRes.mine;
    communityState.reviews = reviewsRes.reviews;
    communityState.myReviews = reviewsRes.mine;
    communityState.reviewsTotal = reviewsRes.total;
    communityState.loaded = true;
    if (profileRes.coverMedia?.contentUrl) {
      locationHeroImg.src = `${API_URL}${profileRes.coverMedia.contentUrl}`;
      locationHeroImg.hidden = false;
      locationHero.classList.add("location-panel__hero--has-photo");
    }
    renderRatingSummary();
    renderOverviewInfo();
    renderInformationExtra();
    renderMediaPanels();
    renderReviewsPanel();
  } catch (err) {
    if (communityState.featureId !== featureId) return;
    locationRatingSummary.textContent = "Community data could not be loaded (backend offline?).";
    placeReviewsPanel.replaceChildren(communityEmpty(err instanceof Error ? `Could not load reviews: ${err.message}` : "Could not load community data."));
  }
}
function renderRatingSummary(): void {
  locationRatingSummary.replaceChildren();
  const r = communityState.rating;
  const avgLabel = document.createElement("span");
  avgLabel.className = "place-rating-summary__stars";
  if (!API_URL) { avgLabel.textContent = "☆☆☆☆☆"; locationRatingSummary.append(avgLabel); return; }
  if (!r || r.count === 0) {
    avgLabel.textContent = "☆☆☆☆☆";
    const t = document.createElement("span");
    t.className = "place-rating-summary__text";
    t.textContent = "No community ratings yet";
    locationRatingSummary.append(avgLabel, t);
  } else {
    avgLabel.textContent = starsText(r.average);
    const t = document.createElement("span");
    t.className = "place-rating-summary__text";
    t.textContent = `${r.average.toFixed(1)} / 5 · Based on ${r.count} review${r.count === 1 ? "" : "s"}`;
    locationRatingSummary.append(avgLabel, t);
  }
  // Interactive star rating (signed-in users; one active rating per user)
  const picker = document.createElement("span");
  picker.className = "place-rating-picker";
  picker.setAttribute("aria-label", "Rate this place");
  for (let n = 1; n <= 5; n++) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `place-star-btn${r && r.myRating && n <= r.myRating ? " place-star-btn--active" : ""}`;
    b.textContent = "★";
    b.setAttribute("aria-label", `Rate ${n} star${n === 1 ? "" : "s"}`);
    b.addEventListener("click", () => {
      if (!requireCommunityAuth()) return;
      void (async () => {
        try {
          const data = await communityJson<RatingData>(`/api/places/${encodeURIComponent(communityState.featureId ?? "")}/rating`, { method: "PUT", body: JSON.stringify({ rating: n }) });
          communityState.rating = data;
          renderRatingSummary();
          renderReviewsPanel();
          toast(`You rated this place ${n} star${n === 1 ? "" : "s"}.`);
        } catch (err) { toast(err instanceof Error ? err.message : "Could not save your rating."); }
      })();
    });
    picker.appendChild(b);
  }
  locationRatingSummary.appendChild(picker);
  if (r?.myRating) {
    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "place-rating-remove";
    rm.textContent = "Remove my rating";
    rm.addEventListener("click", () => {
      if (!requireCommunityAuth()) return;
      void (async () => {
        try {
          const data = await communityJson<RatingData>(`/api/places/${encodeURIComponent(communityState.featureId ?? "")}/rating`, { method: "DELETE" });
          communityState.rating = data;
          renderRatingSummary();
          renderReviewsPanel();
          toast("Your rating was removed.");
        } catch (err) { toast(err instanceof Error ? err.message : "Could not remove your rating."); }
      })();
    });
    locationRatingSummary.appendChild(rm);
  }
}
function infoChip(label: string, value: string): HTMLDivElement {
  const d = document.createElement("div");
  d.className = "place-overview-chip";
  const l = document.createElement("span");
  l.className = "place-overview-chip__label";
  l.textContent = label;
  const v = document.createElement("span");
  v.className = "place-overview-chip__value";
  v.textContent = value;
  d.append(l, v);
  return d;
}
function renderOverviewInfo(): void {
  locationOverviewInfo.replaceChildren();
  const prof = communityState.profile;
  if (!API_URL || !prof) return;
  const rows: Array<[string, string]> = [];
  if (prof.openingHours) rows.push(["Opening hours", prof.openingHours]);
  if (prof.accessibility) rows.push(["Accessibility", prof.accessibility]);
  if (prof.facilities.length) rows.push(["Facilities", prof.facilities.join(", ")]);
  if (prof.website) rows.push(["Official website", prof.website]);
  if (prof.contact) rows.push(["Contact", prof.contact]);
  for (const [label, value] of rows) locationOverviewInfo.appendChild(infoChip(label, value));
}
function renderInformationExtra(): void {
  locationInfoExtra.replaceChildren();
  const prof = communityState.profile;
  const place = selectedPlace;
  if (prof) {
    if (prof.openingHours) locationInfoExtra.appendChild(metaRow("Opening hours", prof.openingHours));
    if (prof.facilities.length) locationInfoExtra.appendChild(metaRow("Facilities & services", prof.facilities.join(", ")));
    if (prof.accessibility) locationInfoExtra.appendChild(metaRow("Accessibility", prof.accessibility));
    if (prof.website) locationInfoExtra.appendChild(metaRow("Official website", prof.website));
    if (prof.contact) locationInfoExtra.appendChild(metaRow("Contact", prof.contact));
    for (const [key, value] of Object.entries(prof.extraInfo)) {
      if (value === "" || value === null || value === undefined) continue;
      locationInfoExtra.appendChild(metaRow(key.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase()), String(value)));
    }
  }
  if (cachedElevationForPlace && place && cachedElevationForPlace.featureId === place.properties.id) {
    locationInfoExtra.appendChild(metaRow("Elevation (OpenTopoData)", `${Math.round(cachedElevationForPlace.elev)} m`));
  }
  if (place && API_URL) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "button button--secondary button--small";
    btn.textContent = "Suggest a correction";
    btn.addEventListener("click", () => openSuggestCorrection(place.properties));
    const wrap = document.createElement("div");
    wrap.className = "place-info-correct";
    wrap.appendChild(btn);
    locationInfoExtra.appendChild(wrap);
  }
}
function mediaSrc(m: CommunityMedia, thumb: boolean): string {
  if (m.id < 0) return m.contentUrl;
  return `${API_URL}${thumb ? m.thumbnailUrl : m.contentUrl}`;
}
async function reloadPlaceMedia(): Promise<void> {
  const fid = communityState.featureId;
  if (!fid || !API_URL) return;
  try {
    const data = await communityJson<{ media: CommunityMedia[]; mine: CommunityMedia[] }>(`/api/places/${encodeURIComponent(fid)}/media?sort=${communityState.mediaSort}`);
    if (communityState.featureId !== fid) return;
    communityState.media = data.media;
    communityState.myMedia = data.mine;
    renderMediaPanels();
  } catch (err) { toast(err instanceof Error ? err.message : "Could not reload media."); }
}
function reportContent(targetType: "media" | "review" | "place", targetId: string): void {
  if (!requireCommunityAuth()) return;
  const { body, close } = openCommunityOverlay({ title: "Report content" });
  const hint = document.createElement("div");
  hint.className = "survey-hint";
  hint.textContent = "A reviewer will look at this. The content stays as it is until they act.";
  const reasonSel = document.createElement("select");
  reasonSel.className = "form-field";
  reasonSel.setAttribute("aria-label", "Reporting reason");
  for (const [value, label] of [["spam", "Spam"], ["abusive", "Abusive"], ["inappropriate", "Inappropriate"], ["incorrect_info", "Incorrect information"], ["other", "Other"]] as const) {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    reasonSel.appendChild(o);
  }
  const details = document.createElement("textarea");
  details.className = "form-field";
  details.rows = 3;
  details.placeholder = "Details (optional)";
  details.setAttribute("aria-label", "Report details");
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "button button--primary button--block";
  submit.textContent = "Submit report";
  submit.addEventListener("click", () => {
    void (async () => {
      try {
        await communityJson("/api/content-reports", { method: "POST", body: JSON.stringify({ targetType, targetId, reason: reasonSel.value, details: details.value.trim() || undefined }) });
        toast("Report submitted. Thank you.");
        close();
      } catch (err) { toast(err instanceof Error ? err.message : "Could not submit report."); }
    })();
  });
  body.append(hint, reasonSel, details, submit);
}
function mediaCard(m: CommunityMedia, list: CommunityMedia[]): HTMLElement {
  const card = document.createElement("figure");
  card.className = "media-card";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "media-card__thumb-btn";
  btn.setAttribute("aria-label", m.kind === "video" ? "Play video" : "View photograph");
  if (m.kind === "video") {
    const img = document.createElement("img");
    img.className = "media-card__img";
    img.alt = m.caption || "Place video";
    img.loading = "lazy";
    img.src = mediaSrc(m, true);
    img.addEventListener("error", () => { img.hidden = true; });
    const play = document.createElement("span");
    play.className = "media-card__play";
    play.textContent = "▶";
    btn.append(img, play);
  } else {
    const img = document.createElement("img");
    img.className = "media-card__img";
    img.alt = m.caption || "Place photograph";
    img.loading = "lazy";
    img.src = mediaSrc(m, true);
    btn.appendChild(img);
  }
  btn.addEventListener("click", () => openMediaViewer(list, Math.max(0, list.indexOf(m))));
  card.appendChild(btn);
  const meta = document.createElement("figcaption");
  meta.className = "media-card__meta";
  if (m.caption) {
    const cap = document.createElement("div");
    cap.className = "media-card__caption";
    cap.textContent = m.caption;
    meta.appendChild(cap);
  }
  const sub = document.createElement("div");
  sub.className = "media-card__sub";
  sub.textContent = `${m.contributorName}${fmtCommunityDate(m.createdAt) ? ` · ${fmtCommunityDate(m.createdAt)}` : ""}`;
  meta.appendChild(sub);
  if (m.mine && m.status !== "approved") {
    const chip = document.createElement("span");
    chip.className = "survey-status survey-status--submitted";
    chip.textContent = m.status === "pending" ? "Awaiting moderation" : m.status;
    meta.appendChild(chip);
  }
  if (m.isCover) {
    const chip = document.createElement("span");
    chip.className = "survey-status survey-status--verified";
    chip.textContent = "Cover photo";
    meta.appendChild(chip);
  }
  const actions = document.createElement("div");
  actions.className = "media-card__actions";
  if (m.id > 0) {
    const helpful = document.createElement("button");
    helpful.type = "button";
    helpful.className = `community-mini-btn${m.myHelpful ? " community-mini-btn--active" : ""}`;
    helpful.textContent = `Helpful (${m.helpfulCount})`;
    helpful.addEventListener("click", () => {
      if (!requireCommunityAuth()) return;
      void (async () => {
        try {
          const data = await communityJson<{ helpfulCount: number; mine: boolean }>(`/api/places/${encodeURIComponent(m.featureId)}/media/${m.id}/helpful`, { method: "POST", body: "{}" });
          m.helpfulCount = data.helpfulCount;
          m.myHelpful = data.mine;
          helpful.textContent = `Helpful (${data.helpfulCount})`;
          helpful.classList.toggle("community-mini-btn--active", data.mine);
        } catch (err) { toast(err instanceof Error ? err.message : "Could not update."); }
      })();
    });
    const report = document.createElement("button");
    report.type = "button";
    report.className = "community-mini-btn";
    report.textContent = "Report";
    report.addEventListener("click", () => reportContent("media", String(m.id)));
    actions.append(helpful, report);
    if (m.kind === "image" && m.status === "approved" && !m.isCover && ["reviewer", "administrator"].includes(communityRole())) {
      const cover = document.createElement("button");
      cover.type = "button";
      cover.className = "community-mini-btn";
      cover.textContent = "Set as cover";
      cover.addEventListener("click", () => {
        void (async () => {
          try {
            await communityJson(`/api/places/${encodeURIComponent(m.featureId)}/media/${m.id}/cover`, { method: "POST", body: "{}" });
            toast("Cover photograph updated.");
            await reloadPlaceMedia();
            if (selectedPlace) void loadPlaceCommunity(selectedPlace.properties.id, selectedPlace.properties);
          } catch (err) { toast(err instanceof Error ? err.message : "Could not set cover."); }
        })();
      });
      actions.appendChild(cover);
    }
  }
  meta.appendChild(actions);
  card.appendChild(meta);
  return card;
}
function renderMediaSection(panel: HTMLElement, kind: "image" | "video"): void {
  panel.replaceChildren();
  const head = document.createElement("div");
  head.className = "community-section-head";
  const title = document.createElement("div");
  title.className = "community-section-title";
  const approved = communityState.media.filter((m) => m.kind === kind);
  const mine = communityState.myMedia.filter((m) => m.kind === kind);
  title.textContent = kind === "image" ? `Photos (${approved.length})` : `Videos (${approved.length})`;
  head.appendChild(title);
  if (API_URL) {
    const sortSel = document.createElement("select");
    sortSel.className = "form-field community-sort";
    sortSel.setAttribute("aria-label", "Sort media");
    for (const [value, label] of [["recent", "Most recent"], ["popular", "Most helpful"], ["oldest", "Oldest"]] as const) {
      const o = document.createElement("option");
      o.value = value;
      o.selected = communityState.mediaSort === value;
      o.textContent = label;
      sortSel.appendChild(o);
    }
    sortSel.addEventListener("change", () => { communityState.mediaSort = sortSel.value; void reloadPlaceMedia(); });
    const add = document.createElement("button");
    add.type = "button";
    add.className = "button button--secondary button--small";
    add.textContent = kind === "image" ? "Add photos" : "Add videos";
    add.addEventListener("click", () => {
      if (!selectedPlace) return;
      openMediaUploadOverlay(selectedPlace.properties, kind);
    });
    head.append(sortSel, add);
  }
  panel.appendChild(head);
  const mineList = [...mine];
  const items: CommunityMedia[] = [...approved, ...mineList];
  if (kind === "image" && communityState.staticPhoto && !items.some((m) => m.contentUrl === communityState.staticPhoto)) {
    items.unshift({
      id: -1, featureId: communityState.featureId ?? "", kind: "image", caption: null, description: null, status: "approved",
      isCover: false, contentUrl: communityState.staticPhoto, thumbnailUrl: communityState.staticPhoto,
      contributorName: "Place photograph", helpfulCount: 0, createdAt: "",
    });
  }
  if (!items.length) {
    panel.appendChild(communityEmpty(kind === "image" ? "No photographs yet. Be the first to add one — contributions are moderated before they appear." : "No videos yet. Be the first to add one — contributions are moderated before they appear."));
    return;
  }
  const grid = document.createElement("div");
  grid.className = "media-grid";
  for (const m of items) grid.appendChild(mediaCard(m, items));
  panel.appendChild(grid);
}
function renderMediaPanels(): void {
  if (API_URL && !communityState.loaded) {
    placePhotosPanel.replaceChildren(communityEmpty("Loading community media…"));
    placeVideosPanel.replaceChildren(communityEmpty("Loading community media…"));
    return;
  }
  renderMediaSection(placePhotosPanel, "image");
  renderMediaSection(placeVideosPanel, "video");
}
function openMediaViewer(list: CommunityMedia[], index: number): void {
  let i = Math.max(0, Math.min(list.length - 1, index));
  const { body, root } = openCommunityOverlay({ title: "Media viewer", wide: true });
  root.querySelector<HTMLElement>(".community-card")?.classList.add("community-card--viewer");
  const stage = document.createElement("div");
  stage.className = "media-viewer";
  const caption = document.createElement("div");
  caption.className = "media-viewer__caption";
  const nav = document.createElement("div");
  nav.className = "media-viewer__nav";
  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "button button--secondary button--small";
  prevBtn.textContent = "← Previous";
  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "button button--secondary button--small";
  nextBtn.textContent = "Next →";
  const reportBtn = document.createElement("button");
  reportBtn.type = "button";
  reportBtn.className = "button button--secondary button--small";
  reportBtn.textContent = "Report";
  nav.append(prevBtn, nextBtn, reportBtn);
  function show(): void {
    stage.replaceChildren();
    const m = list[i]!;
    if (m.kind === "video") {
      const v = document.createElement("video");
      v.className = "media-viewer__video";
      v.src = mediaSrc(m, false);
      v.controls = true;
      v.playsInline = true;
      stage.appendChild(v);
    } else {
      const img = document.createElement("img");
      img.className = "media-viewer__img";
      img.alt = m.caption || "Place photograph";
      img.src = mediaSrc(m, false);
      stage.appendChild(img);
    }
    caption.textContent = [
      m.caption || "",
      `${m.contributorName}${fmtCommunityDate(m.createdAt) ? ` · ${fmtCommunityDate(m.createdAt)}` : ""}`,
      m.mine && m.status !== "approved" ? `(${m.status === "pending" ? "Awaiting moderation" : m.status})` : "",
    ].filter(Boolean).join("  ");
    reportBtn.hidden = m.id <= 0;
    prevBtn.hidden = list.length <= 1;
    nextBtn.hidden = list.length <= 1;
  }
  prevBtn.addEventListener("click", () => { i = (i - 1 + list.length) % list.length; show(); });
  nextBtn.addEventListener("click", () => { i = (i + 1) % list.length; show(); });
  reportBtn.addEventListener("click", () => { const m = list[i]; if (m && m.id > 0) reportContent("media", String(m.id)); });
  body.append(stage, caption, nav);
  show();
}
function makeStarInput(initial: number, onChange: (n: number) => void): { el: HTMLDivElement; get: () => number } {
  const el = document.createElement("div");
  el.className = "star-input";
  el.setAttribute("role", "radiogroup");
  el.setAttribute("aria-label", "Your star rating");
  let value = initial;
  const btns: HTMLButtonElement[] = [];
  const paint = (): void => { btns.forEach((b, idx) => b.classList.toggle("star-input__btn--active", idx < value)); };
  for (let n = 1; n <= 5; n++) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "star-input__btn";
    b.textContent = "★";
    b.setAttribute("aria-label", `${n} star${n === 1 ? "" : "s"}`);
    b.addEventListener("click", () => { value = n; paint(); onChange(n); });
    btns.push(b);
    el.appendChild(b);
  }
  paint();
  return { el, get: () => value };
}
async function loadPlaceReviews(reset: boolean): Promise<void> {
  const fid = communityState.featureId;
  if (!fid || !API_URL) return;
  const offset = reset ? 0 : communityState.reviews.length;
  try {
    const data = await communityJson<{ reviews: CommunityReview[]; mine: CommunityReview[]; total: number }>(
      `/api/places/${encodeURIComponent(fid)}/reviews?sort=${communityState.reviewsSort}&limit=10&offset=${offset}`
    );
    if (communityState.featureId !== fid) return;
    if (reset) { communityState.reviews = data.reviews; communityState.myReviews = data.mine; }
    else {
      const seen = new Set(communityState.reviews.map((r) => r.id));
      communityState.reviews = [...communityState.reviews, ...data.reviews.filter((r) => !seen.has(r.id))];
    }
    communityState.reviewsTotal = data.total;
    renderReviewsPanel();
  } catch (err) { toast(err instanceof Error ? err.message : "Could not load reviews."); }
}
function reviewCard(r: CommunityReview): HTMLElement {
  const card = document.createElement("article");
  card.className = "review-card";
  const head = document.createElement("div");
  head.className = "review-card__head";
  const avatar = document.createElement("span");
  avatar.className = "review-card__avatar";
  avatar.textContent = initialsOf(r.authorName || "?");
  const who = document.createElement("div");
  const name = document.createElement("div");
  name.className = "review-card__name";
  name.textContent = r.authorName;
  const stars = document.createElement("div");
  stars.className = "review-card__stars";
  stars.textContent = `${starsText(r.rating)} ${r.rating}/5 · ${fmtCommunityDate(r.createdAt)}`;
  who.append(name, stars);
  head.append(avatar, who);
  if (r.mine && r.status === "pending") {
    const chip = document.createElement("span");
    chip.className = "survey-status survey-status--submitted";
    chip.textContent = "Awaiting moderation";
    head.appendChild(chip);
  }
  card.appendChild(head);
  const bodyEl = document.createElement("div");
  bodyEl.className = "review-card__body";
  bodyEl.appendChild(document.createTextNode(r.body));
  card.appendChild(bodyEl);
  if (r.mediaId) {
    const m = [...communityState.myMedia, ...communityState.media].find((x) => x.id === r.mediaId);
    if (m) {
      const img = document.createElement("img");
      img.className = "review-card__photo";
      img.alt = "Review photograph";
      img.loading = "lazy";
      img.src = mediaSrc(m, true);
      card.appendChild(img);
    }
  }
  const actions = document.createElement("div");
  actions.className = "review-card__actions";
  const helpful = document.createElement("button");
  helpful.type = "button";
  helpful.className = `community-mini-btn${r.myHelpful ? " community-mini-btn--active" : ""}`;
  helpful.textContent = `Helpful (${r.helpfulCount})`;
  helpful.addEventListener("click", () => {
    if (!requireCommunityAuth()) return;
    void (async () => {
      try {
        const data = await communityJson<{ helpfulCount: number; mine: boolean }>(`/api/places/${encodeURIComponent(r.featureId)}/reviews/${r.id}/helpful`, { method: "POST", body: "{}" });
        r.helpfulCount = data.helpfulCount;
        r.myHelpful = data.mine;
        helpful.textContent = `Helpful (${data.helpfulCount})`;
        helpful.classList.toggle("community-mini-btn--active", data.mine);
      } catch (err) { toast(err instanceof Error ? err.message : "Could not update."); }
    })();
  });
  actions.appendChild(helpful);
  if (!r.mine) {
    const report = document.createElement("button");
    report.type = "button";
    report.className = "community-mini-btn";
    report.textContent = "Report";
    report.addEventListener("click", () => reportContent("review", String(r.id)));
    actions.appendChild(report);
  }
  if (r.mine) {
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "community-mini-btn";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => {
      bodyEl.replaceChildren();
      let chosen = r.rating;
      const starsIn = makeStarInput(r.rating, (n) => { chosen = n; });
      const ta = document.createElement("textarea");
      ta.className = "form-field";
      ta.rows = 3;
      ta.value = r.body;
      ta.setAttribute("aria-label", "Edit review");
      const save = document.createElement("button");
      save.type = "button";
      save.className = "button button--primary button--small";
      save.textContent = "Save review";
      save.addEventListener("click", () => {
        void (async () => {
          try {
            const data = await communityJson<{ review: CommunityReview; rating: RatingData }>(`/api/places/${encodeURIComponent(r.featureId)}/reviews/${r.id}`, { method: "PUT", body: JSON.stringify({ rating: chosen, body: ta.value.trim() }) });
            Object.assign(r, data.review);
            communityState.rating = data.rating;
            renderRatingSummary();
            void loadPlaceReviews(true);
            toast("Review updated.");
          } catch (err) { toast(err instanceof Error ? err.message : "Could not save review."); }
        })();
      });
      bodyEl.append(starsIn.el, ta, save);
    });
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "community-mini-btn";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      showModal({
        title: "Delete your review?",
        icon: "warn",
        body: "Your review will be removed permanently. Your star rating stays unless you remove it separately in the Overview.",
        actions: [{ label: "Delete review", kind: "danger", onClick: () => {
          void (async () => {
            try {
              const data = await communityJson<{ rating: RatingData }>(`/api/places/${encodeURIComponent(r.featureId)}/reviews/${r.id}`, { method: "DELETE" });
              communityState.rating = data.rating;
              renderRatingSummary();
              void loadPlaceReviews(true);
              toast("Review deleted.");
            } catch (err) { toast(err instanceof Error ? err.message : "Could not delete review."); }
          })();
        } }],
      });
    });
    actions.append(editBtn, delBtn);
  }
  card.appendChild(actions);
  return card;
}
function renderReviewsPanel(): void {
  const panel = placeReviewsPanel;
  panel.replaceChildren();
  if (API_URL && !communityState.loaded) { panel.appendChild(communityEmpty("Loading reviews…")); return; }
  const head = document.createElement("div");
  head.className = "community-section-head";
  const title = document.createElement("div");
  title.className = "community-section-title";
  title.textContent = `Reviews (${communityState.reviewsTotal})`;
  head.appendChild(title);
  if (API_URL) {
    const sortSel = document.createElement("select");
    sortSel.className = "form-field community-sort";
    sortSel.setAttribute("aria-label", "Sort reviews");
    for (const [value, label] of [["recent", "Most recent"], ["highest", "Highest rated"], ["lowest", "Lowest rated"], ["helpful", "Most helpful"]] as const) {
      const o = document.createElement("option");
      o.value = value;
      o.selected = communityState.reviewsSort === value;
      o.textContent = label;
      sortSel.appendChild(o);
    }
    sortSel.addEventListener("change", () => { communityState.reviewsSort = sortSel.value; void loadPlaceReviews(true); });
    head.appendChild(sortSel);
  }
  panel.appendChild(head);
  const rating = communityState.rating;
  if (rating && rating.count > 0) {
    const agg = document.createElement("div");
    agg.className = "rating-aggregate";
    const big = document.createElement("div");
    big.className = "rating-aggregate__big";
    big.textContent = rating.average.toFixed(1);
    const bigSub = document.createElement("div");
    bigSub.className = "rating-aggregate__sub";
    bigSub.textContent = `${starsText(rating.average)} · ${rating.count} rating${rating.count === 1 ? "" : "s"}`;
    const left = document.createElement("div");
    left.append(big, bigSub);
    const dist = document.createElement("div");
    dist.className = "rating-dist";
    for (let n = 5; n >= 1; n--) {
      const row = document.createElement("div");
      row.className = "rating-dist__row";
      const lab = document.createElement("span");
      lab.textContent = `${n} ★`;
      const barWrap = document.createElement("div");
      barWrap.className = "rating-dist__bar";
      const bar = document.createElement("div");
      bar.className = "rating-dist__fill";
      bar.style.width = `${rating.count ? Math.round(((rating.distribution[String(n)] ?? 0) / rating.count) * 100) : 0}%`;
      barWrap.appendChild(bar);
      const cnt = document.createElement("span");
      cnt.textContent = String(rating.distribution[String(n)] ?? 0);
      row.append(lab, barWrap, cnt);
      dist.appendChild(row);
    }
    agg.append(left, dist);
    panel.appendChild(agg);
  }
  // Write-review form (signed-in only; submissions enter moderation)
  if (API_URL) {
    const formWrap = document.createElement("div");
    formWrap.className = "review-form";
    if (!serverUser) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "button button--primary button--small";
      b.textContent = "Sign in to write a review";
      b.addEventListener("click", () => { openCommunitySignIn(() => renderReviewsPanel()); });
      formWrap.appendChild(b);
    } else {
      let chosen = 0;
      const starsIn = makeStarInput(0, (n) => { chosen = n; });
      const ta = document.createElement("textarea");
      ta.className = "form-field";
      ta.rows = 3;
      ta.maxLength = 2000;
      ta.placeholder = "Share your experience of this place…";
      ta.setAttribute("aria-label", "Your review");
      const photoSel = document.createElement("select");
      photoSel.className = "form-field";
      photoSel.setAttribute("aria-label", "Optional photograph");
      const noPhoto = document.createElement("option");
      noPhoto.value = "";
      noPhoto.textContent = "No photograph (optional)";
      photoSel.appendChild(noPhoto);
      const myPhotos = [...communityState.myMedia, ...communityState.media.filter((m) => m.mine)].filter((m, idx, arr) => m.kind === "image" && arr.findIndex((x) => x.id === m.id) === idx);
      for (const m of myPhotos) {
        const o = document.createElement("option");
        o.value = String(m.id);
        o.textContent = m.caption ? `Photo: ${m.caption}` : `Photo from ${fmtCommunityDate(m.createdAt)}`;
        photoSel.appendChild(o);
      }
      const submit = document.createElement("button");
      submit.type = "button";
      submit.className = "button button--primary button--small";
      submit.textContent = "Submit review";
      submit.addEventListener("click", () => {
        if (!chosen) { toast("Choose a star rating first."); return; }
        if (ta.value.trim().length < 3) { toast("Write a few words about this place."); return; }
        void (async () => {
          try {
            const data = await communityJson<{ review: CommunityReview; rating: RatingData; note?: string }>(`/api/places/${encodeURIComponent(communityState.featureId ?? "")}/reviews`, {
              method: "POST",
              body: JSON.stringify({ rating: chosen, body: ta.value.trim(), mediaId: photoSel.value ? Number(photoSel.value) : undefined }),
            });
            communityState.rating = data.rating;
            renderRatingSummary();
            void loadPlaceReviews(true);
            toast(data.note || "Review submitted for moderation.");
          } catch (err) { toast(err instanceof Error ? err.message : "Could not submit review."); }
        })();
      });
      formWrap.append(starsIn.el, ta);
      if (myPhotos.length) formWrap.appendChild(photoSel);
      formWrap.appendChild(submit);
    }
    panel.appendChild(formWrap);
  }
  if (communityState.myReviews.length) {
    const h = document.createElement("div");
    h.className = "community-subhead";
    h.textContent = "Your reviews awaiting moderation";
    panel.appendChild(h);
    for (const r of communityState.myReviews) panel.appendChild(reviewCard(r));
  }
  if (!communityState.reviews.length) {
    panel.appendChild(communityEmpty("No published reviews yet. Sign in, rate this place with stars above, and be the first to share what it is like."));
    return;
  }
  const list = document.createElement("div");
  for (const r of communityState.reviews) list.appendChild(reviewCard(r));
  panel.appendChild(list);
  if (communityState.reviews.length < communityState.reviewsTotal) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "button button--secondary button--block";
    more.textContent = `Load more reviews (${communityState.reviews.length} of ${communityState.reviewsTotal})`;
    more.addEventListener("click", () => void loadPlaceReviews(false));
    panel.appendChild(more);
  }
}
function specCategoryFor(cat: string): string {
  const map: Record<string, string> = {
    health: "medical_facility", worship: "religious_facility", sports: "sports_facility",
    administration: "administrative_office", department_building: "department",
  };
  return map[cat] ?? cat;
}
function showContributeMenu(): void {
  if (!selectedPlace) return;
  showModal({
    title: `Contribute to ${selectedPlace.properties.common_name}`,
    body: "Add photographs or videos, write a review, or suggest a correction. Contributions are moderated before they appear publicly.",
    actions: [
      { label: "Add photos", kind: "primary", onClick: () => openMediaUploadOverlay(selectedPlace!.properties, "image") },
      { label: "Add videos", kind: "secondary", onClick: () => openMediaUploadOverlay(selectedPlace!.properties, "video") },
      { label: "Write a review", kind: "secondary", onClick: () => { setPlaceTab("reviews"); const ta = placeReviewsPanel.querySelector<HTMLTextAreaElement>("textarea"); ta?.focus(); } },
      { label: "Suggest correction", kind: "secondary", onClick: () => openSuggestCorrection(selectedPlace!.properties) },
    ],
  });
}
type PendingMediaFile = {
  file: File; kind: "image" | "video"; caption: string; previewUrl: string;
  uploadBlob: Blob; uploadName: string; thumbBlob: Blob | null;
  width: number | null; height: number | null; durationSec: number | null;
};
function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
}
async function prepareMediaFile(file: File): Promise<PendingMediaFile> {
  const isImage = file.type.startsWith("image/");
  const isVideo = file.type.startsWith("video/");
  if (!isImage && !isVideo) throw new Error(`"${file.name}" is not an image or video.`);
  if (isImage && file.size > 15 * 1024 * 1024) throw new Error(`"${file.name}" is larger than 15 MB.`);
  if (isVideo && file.size > 100 * 1024 * 1024) throw new Error(`"${file.name}" is larger than 100 MB.`);
  const url = URL.createObjectURL(file);
  if (isImage) {
    // Re-encode through a canvas: compresses the photo and drops EXIF/GPS metadata.
    const img = new Image();
    await new Promise<void>((resolve, reject) => { img.onload = () => resolve(); img.onerror = () => reject(new Error(`could not read image "${file.name}"`)); img.src = url; });
    const maxSide = 1920;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
    canvas.height = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("image processing is unavailable in this browser");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await canvasToBlob(canvas, "image/jpeg", 0.85);
    if (!blob) throw new Error(`could not compress "${file.name}"`);
    const thumbCanvas = document.createElement("canvas");
    const tScale = Math.min(1, 480 / Math.max(canvas.width, canvas.height));
    thumbCanvas.width = Math.max(1, Math.round(canvas.width * tScale));
    thumbCanvas.height = Math.max(1, Math.round(canvas.height * tScale));
    const tctx = thumbCanvas.getContext("2d");
    if (tctx) tctx.drawImage(canvas, 0, 0, thumbCanvas.width, thumbCanvas.height);
    const thumbBlob = tctx ? await canvasToBlob(thumbCanvas, "image/jpeg", 0.8) : null;
    return { file, kind: "image", caption: "", previewUrl: url, uploadBlob: blob, uploadName: "photo.jpg", thumbBlob, width: canvas.width, height: canvas.height, durationSec: null };
  }
  // Video: keep the original file, generate a poster thumbnail from a frame.
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  video.src = url;
  await new Promise<void>((resolve) => {
    const done = (): void => resolve();
    video.addEventListener("loadedmetadata", done, { once: true });
    video.addEventListener("error", done, { once: true });
    window.setTimeout(done, 3000);
  });
  let thumbBlob: Blob | null = null;
  try {
    if (video.duration && Number.isFinite(video.duration)) {
      await new Promise<void>((resolve) => {
        video.addEventListener("seeked", () => resolve(), { once: true });
        video.currentTime = Math.min(0.5, Math.max(0, video.duration / 4));
        window.setTimeout(resolve, 2500);
      });
    }
    if (video.videoWidth > 0) {
      const c = document.createElement("canvas");
      const s = Math.min(1, 480 / Math.max(video.videoWidth, video.videoHeight));
      c.width = Math.max(1, Math.round(video.videoWidth * s));
      c.height = Math.max(1, Math.round(video.videoHeight * s));
      const ctx = c.getContext("2d");
      if (ctx) { ctx.drawImage(video, 0, 0, c.width, c.height); thumbBlob = await canvasToBlob(c, "image/jpeg", 0.8); }
    }
  } catch { /* poster is optional */ }
  return {
    file, kind: "video", caption: "", previewUrl: url, uploadBlob: file, uploadName: file.name, thumbBlob,
    width: video.videoWidth || null, height: video.videoHeight || null,
    durationSec: video.duration && Number.isFinite(video.duration) ? Math.round(video.duration) : null,
  };
}
function uploadMediaRequest(featureId: string, item: PendingMediaFile, isCover: boolean, sortOrder: number, onProgress: (pct: number) => void): Promise<CommunityMedia> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.append("file", item.uploadBlob, item.uploadName);
    if (item.thumbBlob) form.append("thumbnail", item.thumbBlob, "thumbnail.jpg");
    form.append("kind", item.kind);
    form.append("caption", item.caption);
    if (item.width) form.append("width", String(item.width));
    if (item.height) form.append("height", String(item.height));
    if (item.durationSec) form.append("durationSec", String(item.durationSec));
    form.append("isCover", isCover ? "1" : "0");
    form.append("sortOrder", String(sortOrder));
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_URL}/api/places/${encodeURIComponent(featureId)}/media`);
    if (serverToken) xhr.setRequestHeader("Authorization", `Bearer ${serverToken}`);
    xhr.upload.addEventListener("progress", (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); });
    xhr.onerror = () => reject(new Error("upload failed — check your connection"));
    xhr.onload = () => {
      let data: { media?: CommunityMedia; error?: string } | null = null;
      try { data = JSON.parse(xhr.responseText) as { media?: CommunityMedia; error?: string }; } catch { /* non-json */ }
      if (xhr.status >= 200 && xhr.status < 300 && data?.media) resolve(data.media);
      else reject(new Error(data?.error || `Upload failed (HTTP ${xhr.status})`));
    };
    xhr.send(form);
  });
}
type MediaUploadHost = { files: PendingMediaFile[]; coverIndex: number };
function renderPendingMediaList(host: MediaUploadHost, listEl: HTMLElement, acceptKind: "image" | "video" | "all"): void {
  listEl.replaceChildren();
  host.files.forEach((item, idx) => {
    const card = document.createElement("div");
    card.className = "pending-media-card";
    if (item.kind === "video") {
      const v = document.createElement("video");
      v.className = "pending-media-card__preview";
      v.src = item.previewUrl;
      v.muted = true;
      v.playsInline = true;
      v.preload = "metadata";
      card.appendChild(v);
    } else {
      const img = document.createElement("img");
      img.className = "pending-media-card__preview";
      img.alt = item.file.name;
      img.src = item.previewUrl;
      card.appendChild(img);
    }
    const mainEl = document.createElement("div");
    mainEl.className = "pending-media-card__main";
    const name = document.createElement("div");
    name.className = "pending-media-card__name";
    name.textContent = item.file.name;
    const size = document.createElement("div");
    size.className = "survey-hint";
    size.textContent = `${(item.file.size / 1048576).toFixed(2)} MB${item.kind === "image" ? " · photo (metadata removed, compressed on upload)" : " · video"}`;
    mainEl.append(name, size);
    const caption = document.createElement("input");
    caption.type = "text";
    caption.className = "form-field";
    caption.maxLength = 200;
    caption.placeholder = "Caption (optional)";
    caption.value = item.caption;
    caption.setAttribute("aria-label", "Caption");
    caption.addEventListener("input", () => { item.caption = caption.value; });
    mainEl.appendChild(caption);
    if (item.kind === "image" && (acceptKind === "image" || acceptKind === "all")) {
      const coverLabel = document.createElement("label");
      coverLabel.className = "settings-row";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "pending-media-cover";
      radio.checked = host.coverIndex === idx;
      radio.setAttribute("aria-label", "Use as cover photograph");
      radio.addEventListener("change", () => { host.coverIndex = idx; });
      const txt = document.createElement("span");
      txt.textContent = "Use as cover photograph (after approval)";
      coverLabel.append(radio, txt);
      mainEl.appendChild(coverLabel);
    }
    const progress = document.createElement("progress");
    progress.className = "pending-media-card__progress";
    progress.max = 100;
    progress.value = 0;
    progress.hidden = true;
    card.append(mainEl, progress);
    const actions = document.createElement("div");
    actions.className = "pending-media-card__actions";
    const up = document.createElement("button");
    up.type = "button";
    up.className = "community-mini-btn";
    up.textContent = "↑ Move up";
    up.disabled = idx === 0;
    up.addEventListener("click", () => {
      const other = host.files[idx - 1]!;
      host.files[idx - 1] = item;
      host.files[idx] = other;
      if (host.coverIndex === idx) host.coverIndex = idx - 1;
      else if (host.coverIndex === idx - 1) host.coverIndex = idx;
      renderPendingMediaList(host, listEl, acceptKind);
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "community-mini-btn";
    remove.textContent = "Remove";
    remove.addEventListener("click", () => {
      URL.revokeObjectURL(item.previewUrl);
      host.files.splice(idx, 1);
      if (host.coverIndex === idx) host.coverIndex = host.files.length ? 0 : -1;
      else if (host.coverIndex > idx) host.coverIndex -= 1;
      renderPendingMediaList(host, listEl, acceptKind);
    });
    actions.append(up, remove);
    mainEl.appendChild(actions);
    card.dataset.progressEl = "";
    (card as unknown as { __progress: HTMLProgressElement }).__progress = progress;
    listEl.appendChild(card);
  });
}
async function addPendingMediaFiles(host: MediaUploadHost, listEl: HTMLElement, acceptKind: "image" | "video" | "all", incoming: FileList | File[]): Promise<void> {
  for (const file of Array.from(incoming)) {
    if (acceptKind === "image" && !file.type.startsWith("image/")) continue;
    if (acceptKind === "video" && !file.type.startsWith("video/")) continue;
    try {
      const item = await prepareMediaFile(file);
      if (item.kind === "image" && host.coverIndex < 0) host.coverIndex = host.files.length;
      host.files.push(item);
    } catch (err) { toast(err instanceof Error ? err.message : "That file could not be prepared."); }
  }
  renderPendingMediaList(host, listEl, acceptKind);
}
function openMediaUploadOverlay(props: PlaceProps, acceptKind: "image" | "video" | "all"): void {
  if (!requireCommunityAuth()) return;
  const { body, close } = openCommunityOverlay({ title: `${acceptKind === "video" ? "Add videos" : "Add photos"} — ${props.common_name}`, wide: true });
  const hint = document.createElement("div");
  hint.className = "survey-hint";
  hint.textContent = "Files are checked on the server and held for moderation — they do not appear publicly until a reviewer approves them. Photos are compressed and stripped of embedded location metadata before upload. Drag and drop, or choose files.";
  const drop = document.createElement("div");
  drop.className = "media-dropzone";
  drop.textContent = acceptKind === "video" ? "Drop videos here, or click to choose (MP4/WebM/MOV, up to 100 MB each)" : "Drop photographs here, or click to choose (up to 15 MB each, multiple allowed)";
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = acceptKind !== "video";
  fileInput.accept = acceptKind === "video" ? "video/*" : acceptKind === "image" ? "image/*" : "image/*,video/*";
  fileInput.hidden = true;
  fileInput.setAttribute("aria-label", "Choose media files");
  const listEl = document.createElement("div");
  listEl.className = "pending-media-list";
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "button button--primary button--block";
  submit.textContent = "Submit for moderation";
  const host: MediaUploadHost = { files: [], coverIndex: -1 };
  drop.addEventListener("click", () => fileInput.click());
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("media-dropzone--over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("media-dropzone--over"));
  drop.addEventListener("drop", (e) => {
    e.preventDefault();
    drop.classList.remove("media-dropzone--over");
    if (e.dataTransfer) void addPendingMediaFiles(host, listEl, acceptKind, e.dataTransfer.files);
  });
  fileInput.addEventListener("change", () => {
    if (fileInput.files) void addPendingMediaFiles(host, listEl, acceptKind, fileInput.files);
    fileInput.value = "";
  });
  submit.addEventListener("click", () => {
    if (!host.files.length) { toast("Choose at least one file first."); return; }
    submit.disabled = true;
    submit.textContent = "Uploading…";
    void (async () => {
      try {
        for (let i = 0; i < host.files.length; i++) {
          const item = host.files[i]!;
          const card = listEl.children[i];
          const progress = card ? (card as unknown as { __progress?: HTMLProgressElement }).__progress : undefined;
          if (progress) { progress.hidden = false; progress.value = 0; }
          await uploadMediaRequest(props.id, item, i === host.coverIndex, i, (pct) => { if (progress) progress.value = pct; });
        }
        toast("Submitted for moderation. Approved photos and videos will appear in this place's gallery.");
        close();
        if (selectedPlace?.properties.id === props.id) void loadPlaceCommunity(props.id, props);
      } catch (err) {
        toast(err instanceof Error ? err.message : "Upload failed.");
        submit.disabled = false;
        submit.textContent = "Submit for moderation";
      }
    })();
  });
  renderPendingMediaList(host, listEl, acceptKind);
  body.append(hint, drop, fileInput, listEl, submit);
}
function openSuggestCorrection(props: PlaceProps): void {
  if (!requireCommunityAuth()) return;
  const prof = communityState.featureId === props.id ? communityState.profile : null;
  const { body, close } = openCommunityOverlay({ title: `Suggest a correction — ${props.common_name}` });
  const hint = document.createElement("div");
  hint.className = "survey-hint";
  hint.textContent = "Your suggestion goes to a reviewer. The published place record does not change until a reviewer approves your changes.";
  const fields: Array<{ key: string; label: string; placeholder?: string; multiline?: boolean }> = [
    { key: "shortDescription", label: "Short description" },
    { key: "fullDescription", label: "Full description", multiline: true },
    { key: "openingHours", label: "Opening hours" },
    { key: "facilities", label: "Facilities & services (comma separated)" },
    { key: "accessibility", label: "Accessibility information", multiline: true },
    { key: "website", label: "Official website (https://…)" },
    { key: "contact", label: "Contact information" },
    { key: "aliases", label: "Alternative names (comma separated)" },
  ];
  const extra = CATEGORY_EXTRA_FIELDS[specCategoryFor(props.category)] ?? [];
  const inputs = new Map<string, HTMLInputElement | HTMLTextAreaElement>();
  const initial: Record<string, string> = {
    shortDescription: prof?.shortDescription ?? "",
    fullDescription: prof?.fullDescription ?? (typeof props.description === "string" ? props.description : ""),
    openingHours: prof?.openingHours ?? "",
    facilities: (prof?.facilities ?? []).join(", "),
    accessibility: prof?.accessibility ?? "",
    website: prof?.website ?? "",
    contact: prof?.contact ?? "",
    aliases: (prof?.aliases ?? props.aliases ?? []).join(", "),
  };
  for (const f of extra) {
    const v = prof?.extraInfo?.[f.key];
    initial[f.key] = v === undefined || v === null ? "" : String(v);
  }
  const allFields = [...fields, ...extra.map((e) => ({ key: e.key, label: e.label, placeholder: e.placeholder, multiline: false }))];
  for (const f of allFields) {
    const label = document.createElement("label");
    label.className = "wizard-field__label";
    label.textContent = f.label;
    const input = document.createElement(f.multiline ? "textarea" : "input") as HTMLInputElement | HTMLTextAreaElement;
    input.className = "form-field";
    if (f.placeholder) input.placeholder = f.placeholder;
    input.value = initial[f.key] ?? "";
    input.setAttribute("aria-label", f.label);
    if (f.multiline) (input as HTMLTextAreaElement).rows = 3;
    inputs.set(f.key, input);
    const wrap = document.createElement("div");
    wrap.className = "wizard-field";
    wrap.append(label, input);
    body.appendChild(wrap);
  }
  const reasonLabel = document.createElement("label");
  reasonLabel.className = "wizard-field__label";
  reasonLabel.textContent = "Why is this correction needed?";
  const reason = document.createElement("textarea");
  reason.className = "form-field";
  reason.rows = 2;
  reason.placeholder = "e.g. Opening hours changed; facilities verified on site…";
  reason.setAttribute("aria-label", "Reason for correction");
  const reasonWrap = document.createElement("div");
  reasonWrap.className = "wizard-field";
  reasonWrap.append(reasonLabel, reason);
  const submit = document.createElement("button");
  submit.type = "button";
  submit.className = "button button--primary button--block";
  submit.textContent = "Submit suggestion for review";
  submit.addEventListener("click", () => {
    const changes: Record<string, unknown> = {};
    const extraInfo: Record<string, string> = {};
    for (const f of allFields) {
      const value = (inputs.get(f.key)?.value ?? "").trim();
      if (value === (initial[f.key] ?? "").trim()) continue;
      if (extra.some((e) => e.key === f.key)) extraInfo[f.key] = value;
      else if (f.key === "facilities") changes.facilities = value ? value.split(",").map((s) => s.trim()).filter(Boolean) : [];
      else if (f.key === "aliases") changes.aliases = value ? value.split(",").map((s) => s.trim()).filter(Boolean) : [];
      else changes[f.key] = value;
    }
    if (Object.keys(extraInfo).length) changes.extraInfo = extraInfo;
    if (!Object.keys(changes).length) { toast("Change at least one field first."); return; }
    if (reason.value.trim().length < 3) { toast("Please briefly explain why this correction is needed."); return; }
    void (async () => {
      try {
        await communityJson(`/api/places/${encodeURIComponent(props.id)}/suggested-edits`, { method: "POST", body: JSON.stringify({ changes, reason: reason.value.trim() }) });
        toast("Suggestion submitted for review. The place record is unchanged until approval.");
        close();
      } catch (err) { toast(err instanceof Error ? err.message : "Could not submit suggestion."); }
    })();
  });
  body.append(hint, reasonWrap, submit);
}
type CommunitySubmission = {
  id: number; featureId: string | null; name: string; category: string; status: string;
  payload: Record<string, unknown>; geometry: unknown; moderationNote?: string | null;
  createdAt?: string; updatedAt?: string;
};
let wizardPoint: [number, number] | null = null;
let wizardBoundary: [number, number][] = [];
let wizardMarker: maplibregl.Marker | null = null;
let wizardPicking: "point" | "boundary" | null = null;
let wizardOnChange: (() => void) | null = null;
function renderWizardBoundaryLayer(): void {
  try {
    if (!map.getStyle()) return;
    const data = {
      type: "FeatureCollection",
      features: wizardBoundary.length >= 2
        ? [{ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: wizardBoundary } }]
        : [],
    } as maplibregl.GeoJSONSourceSpecification["data"];
    const src = map.getSource("wizard-boundary") as maplibregl.GeoJSONSource | undefined;
    if (src) { src.setData(data); return; }
    map.addSource("wizard-boundary", { type: "geojson", data });
    map.addLayer({ id: "wizard-boundary-line", type: "line", source: "wizard-boundary", paint: { "line-color": "#f59e0b", "line-width": 3 } });
  } catch { /* map style not ready yet */ }
}
function clearWizardMapArtifacts(): void {
  wizardPicking = null;
  wizardOnChange = null;
  wizardMarker?.remove();
  wizardMarker = null;
  wizardPoint = null;
  wizardBoundary = [];
  try {
    if (map.getLayer("wizard-boundary-line")) map.removeLayer("wizard-boundary-line");
    if (map.getSource("wizard-boundary")) map.removeSource("wizard-boundary");
  } catch { /* layers absent */ }
  map.getCanvas().style.cursor = "";
}
function setWizardPoint(pt: [number, number]): void {
  wizardPoint = pt;
  if (!wizardMarker) {
    wizardMarker = new maplibregl.Marker({ draggable: true, color: "#c8102e" }).setLngLat(pt).addTo(map);
    wizardMarker.on("dragend", () => {
      const ll = wizardMarker?.getLngLat();
      if (!ll) return;
      wizardPoint = [ll.lng, ll.lat];
      wizardOnChange?.();
    });
  } else wizardMarker.setLngLat(pt);
}
function handlePlaceWizardMapClick(lngLat: { lng: number; lat: number }): boolean {
  if (!wizardPicking) return false;
  const pt: [number, number] = [lngLat.lng, lngLat.lat];
  if (wizardPicking === "point") {
    setWizardPoint(pt);
  } else {
    wizardBoundary.push(pt);
    renderWizardBoundaryLayer();
  }
  wizardOnChange?.();
  return true;
}
const WIZARD_INFO_CATEGORIES = new Set(["library", "restaurant", "bakery", "medical_facility", "bank", "shop", "supermarket", "hostel", "lecture_hall", "classroom", "laboratory", "student_services", "sports_facility", "stadium", "auditorium", "administrative_office", "faculty", "department", "religious_facility"]);
function openAddPlaceWizard(existing?: CommunitySubmission): void {
  if (!requireCommunityAuth(() => openAddPlaceWizard(existing))) return;
  clearWizardMapArtifacts();
  const root = document.createElement("div");
  root.className = "community-overlay community-overlay--wizard";
  const card = document.createElement("div");
  card.className = "wizard-card";
  card.setAttribute("role", "dialog");
  card.setAttribute("aria-modal", "false");
  card.setAttribute("aria-label", existing ? "Edit place submission" : "Add a place");
  const head = document.createElement("div");
  head.className = "community-card__head";
  const title = document.createElement("div");
  title.className = "community-card__title";
  title.textContent = existing ? `Edit submission — ${existing.name}` : "Add a Place";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "community-card__close";
  closeBtn.setAttribute("aria-label", "Close Add a Place");
  closeBtn.setAttribute("data-community-close", "");
  closeBtn.textContent = "×";
  head.append(title, closeBtn);
  const body = document.createElement("div");
  body.className = "community-card__body wizard-body";
  card.appendChild(head);
  card.appendChild(body);
  root.appendChild(card);
  document.body.appendChild(root);

  const payload0 = (existing?.payload ?? {}) as Record<string, unknown>;
  const str = (v: unknown): string => (typeof v === "string" ? v : "");
  const strList = (v: unknown): string => (Array.isArray(v) ? v.join(", ") : "");
  const field = (label: string, opts: { multiline?: boolean; placeholder?: string; value?: string; maxLength?: number } = {}): { wrap: HTMLDivElement; input: HTMLInputElement | HTMLTextAreaElement } => {
    const wrap = document.createElement("div");
    wrap.className = "wizard-field";
    const lab = document.createElement("label");
    lab.className = "wizard-field__label";
    lab.textContent = label;
    const input = document.createElement(opts.multiline ? "textarea" : "input") as HTMLInputElement | HTMLTextAreaElement;
    input.className = "form-field";
    if (opts.placeholder) input.placeholder = opts.placeholder;
    if (opts.maxLength) input.maxLength = opts.maxLength;
    input.value = opts.value ?? "";
    input.setAttribute("aria-label", label);
    if (opts.multiline) (input as HTMLTextAreaElement).rows = 3;
    wrap.append(lab, input);
    return { wrap, input };
  };
  const stepLabel = document.createElement("div");
  stepLabel.className = "wizard-step-label";
  body.appendChild(stepLabel);
  // Step 1 — basic information
  const s1 = document.createElement("div");
  const nameF = field("Place name *", { placeholder: "e.g. University Library", value: str(payload0.name) || existing?.name || "", maxLength: 140 });
  const catWrap = document.createElement("div");
  catWrap.className = "wizard-field";
  const catLabel = document.createElement("label");
  catLabel.className = "wizard-field__label";
  catLabel.textContent = "Category *";
  const catSel = document.createElement("select");
  catSel.className = "form-field";
  catSel.setAttribute("aria-label", "Place category");
  for (const c of COMMUNITY_CATEGORY_OPTIONS) {
    const o = document.createElement("option");
    o.value = c.value;
    o.textContent = c.label;
    catSel.appendChild(o);
  }
  catSel.value = existing?.category && COMMUNITY_CATEGORY_OPTIONS.some((c) => c.value === existing.category) ? existing.category : "other";
  catWrap.append(catLabel, catSel);
  const shortF = field("Short description", { placeholder: "One or two sentences shown in search and on the profile", value: str(payload0.shortDescription), maxLength: 400 });
  const fullF = field("Full description", { multiline: true, placeholder: "More detail about the place, what happens there, who it serves…", value: str(payload0.fullDescription) });
  const aliasF = field("Alternative names (comma separated)", { placeholder: "e.g. UL, Main Library", value: strList(payload0.aliases) });
  const webF = field("Official website (optional)", { placeholder: "https://…", value: str(payload0.website) });
  const contactF = field("Contact information (optional)", { placeholder: "e.g. library@unilorin.edu.ng or a phone number", value: str(payload0.contact) });
  const hoursF = field("Opening hours", { placeholder: "e.g. Mon–Fri 08:00–18:00", value: str(payload0.openingHours) });
  const facF = field("Facilities & services (comma separated)", { placeholder: "e.g. Reading rooms, printing, Wi-Fi", value: strList(payload0.facilities) });
  const accessF = field("Accessibility information", { multiline: true, placeholder: "Step-free access, accessible toilets, parking…", value: str(payload0.accessibility) });
  const extraWrap = document.createElement("div");
  const extraInputs = new Map<string, HTMLInputElement | HTMLTextAreaElement>();
  const extraInitial = (payload0.extraInfo && typeof payload0.extraInfo === "object" ? payload0.extraInfo : {}) as Record<string, unknown>;
  const renderCategoryFields = (): void => {
    const cat = catSel.value;
    const infoVisible = WIZARD_INFO_CATEGORIES.has(cat);
    hoursF.wrap.style.display = infoVisible ? "" : "none";
    facF.wrap.style.display = infoVisible ? "" : "none";
    accessF.wrap.style.display = infoVisible ? "" : "none";
    extraWrap.replaceChildren();
    extraInputs.clear();
    for (const f of CATEGORY_EXTRA_FIELDS[cat] ?? []) {
      const ef = field(f.label, { placeholder: f.placeholder, value: extraInitial[f.key] === undefined ? "" : String(extraInitial[f.key]), maxLength: 500 });
      extraInputs.set(f.key, ef.input);
      extraWrap.appendChild(ef.wrap);
    }
  };
  catSel.addEventListener("change", renderCategoryFields);
  s1.append(nameF.wrap, catWrap, shortF.wrap, fullF.wrap, aliasF.wrap, webF.wrap, contactF.wrap, hoursF.wrap, facF.wrap, accessF.wrap, extraWrap);
  renderCategoryFields();
  // Step 2 — location
  const s2 = document.createElement("div");
  const locHint = document.createElement("div");
  locHint.className = "survey-hint";
  locHint.textContent = "Tap “Pick on map” then tap the map, drag the pin, use GPS, or type coordinates. You can also draw an optional boundary.";
  const pointText = document.createElement("div");
  pointText.className = "survey-spot";
  pointText.textContent = "No location chosen yet.";
  const latF = field("Latitude", { placeholder: "8.483268" });
  const lngF = field("Longitude", { placeholder: "4.672456" });
  const coordRow = document.createElement("div");
  coordRow.className = "wizard-coord-row";
  coordRow.append(latF.wrap, lngF.wrap);
  const pickRow = document.createElement("div");
  pickRow.className = "survey-actions";
  const pickBtn = document.createElement("button");
  pickBtn.type = "button";
  pickBtn.className = "button button--secondary";
  pickBtn.textContent = "📍 Pick on map";
  const gpsBtn2 = document.createElement("button");
  gpsBtn2.type = "button";
  gpsBtn2.className = "button button--secondary";
  gpsBtn2.textContent = "Use my GPS";
  pickRow.append(pickBtn, gpsBtn2);
  const boundaryRow = document.createElement("div");
  boundaryRow.className = "survey-actions";
  const drawBtn = document.createElement("button");
  drawBtn.type = "button";
  drawBtn.className = "button button--secondary";
  drawBtn.textContent = "Draw boundary";
  const finishBtn = document.createElement("button");
  finishBtn.type = "button";
  finishBtn.className = "button button--secondary";
  finishBtn.textContent = "Finish boundary";
  const clearBoundaryBtn = document.createElement("button");
  clearBoundaryBtn.type = "button";
  clearBoundaryBtn.className = "button button--secondary";
  clearBoundaryBtn.textContent = "Clear boundary";
  boundaryRow.append(drawBtn, finishBtn, clearBoundaryBtn);
  const boundaryText = document.createElement("div");
  boundaryText.className = "survey-hint";
  boundaryText.textContent = "Boundary is optional — a pin is enough to submit.";
  const nearbySearch = field("Search for an existing nearby place", { placeholder: "Type a place name to jump to it…" });
  const nearbyResults = document.createElement("div");
  nearbyResults.className = "wizard-nearby";
  const dupBox = document.createElement("div");
  dupBox.className = "wizard-duplicates";
  const dupAckLabel = document.createElement("label");
  dupAckLabel.className = "settings-row wizard-duplicates__ack";
  const dupAck = document.createElement("input");
  dupAck.type = "checkbox";
  const dupAckText = document.createElement("span");
  dupAckText.textContent = "I reviewed these possible duplicates — mine is a different place (or I still want to submit it for review).";
  dupAckLabel.append(dupAckText, dupAck);
  dupAckLabel.hidden = true;
  s2.append(locHint, pointText, coordRow, pickRow, boundaryRow, boundaryText, nearbySearch.wrap, nearbyResults, dupBox, dupAckLabel);
  const computeDuplicates = (): Array<{ id: string; name: string; distanceM: number; sameName: boolean }> => {
    if (!wizardPoint) return [];
    const nm = nameF.input.value.trim().toLowerCase();
    return [...places, ...surveyAsPlaces()]
      .filter((x) => x.properties.id !== existing?.featureId)
      .map((x) => ({ id: x.properties.id, name: x.properties.common_name, d: haversineM(wizardPoint!, [x.properties.centroid_lng, x.properties.centroid_lat]), sameName: x.properties.common_name.trim().toLowerCase() === nm }))
      .filter((x) => (x.sameName && x.d < 100) || x.d < 30)
      .sort((a, b) => a.d - b.d)
      .slice(0, 8)
      .map((x) => ({ id: x.id, name: x.name, distanceM: Math.round(x.d), sameName: x.sameName }));
  };
  const renderWizardLocation = (): void => {
    if (wizardPoint) {
      latF.input.value = wizardPoint[1].toFixed(6);
      lngF.input.value = wizardPoint[0].toFixed(6);
      pointText.textContent = `Location: ${wizardPoint[1].toFixed(6)}°, ${wizardPoint[0].toFixed(6)}° — drag the pin to adjust.`;
    } else pointText.textContent = "No location chosen yet.";
    boundaryText.textContent = wizardBoundary.length ? `Boundary: ${wizardBoundary.length} point${wizardBoundary.length === 1 ? "" : "s"} drawn on the map (optional).` : "Boundary is optional — a pin is enough to submit.";
    const dups = computeDuplicates();
    dupBox.replaceChildren();
    if (dups.length) {
      const h = document.createElement("div");
      h.className = "community-subhead";
      h.textContent = "Possible duplicates nearby — please review (places are never merged automatically):";
      dupBox.appendChild(h);
      for (const d of dups) {
        const row = document.createElement("div");
        row.className = "survey-hint";
        row.textContent = `• ${d.name} — ${fmtDistance(d.distanceM)} away${d.sameName ? " · same name" : ""}`;
        dupBox.appendChild(row);
      }
      dupAckLabel.hidden = false;
    } else dupAckLabel.hidden = true;
    // nearby search results
    nearbyResults.replaceChildren();
    const q = nearbySearch.input.value.trim().toLowerCase();
    if (q) {
      const hits = [...places, ...surveyAsPlaces()]
        .filter((x) => x.properties.common_name.toLowerCase().includes(q))
        .sort((a, b) => (wizardPoint ? haversineM(wizardPoint, [a.properties.centroid_lng, a.properties.centroid_lat]) - haversineM(wizardPoint, [b.properties.centroid_lng, b.properties.centroid_lat]) : a.properties.common_name.localeCompare(b.properties.common_name)))
        .slice(0, 6);
      for (const hit of hits) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "place-row";
        const dist = wizardPoint ? ` · ${fmtDistance(haversineM(wizardPoint, [hit.properties.centroid_lng, hit.properties.centroid_lat]))}` : "";
        b.textContent = `${hit.properties.common_name} (${categoryLabel(hit.properties.category)})${dist}`;
        b.addEventListener("click", () => {
          setWizardPoint([hit.properties.centroid_lng, hit.properties.centroid_lat]);
          map.flyTo({ center: [hit.properties.centroid_lng, hit.properties.centroid_lat], zoom: 18 });
          renderWizardLocation();
        });
        nearbyResults.appendChild(b);
      }
      if (!hits.length) nearbyResults.appendChild(communityEmpty("No existing place matches that search."));
    }
  };
  wizardOnChange = renderWizardLocation;
  const syncPickButtons = (): void => {
    pickBtn.classList.toggle("button--primary", wizardPicking === "point");
    pickBtn.textContent = wizardPicking === "point" ? "Tap the map…" : "📍 Pick on map";
    drawBtn.classList.toggle("button--primary", wizardPicking === "boundary");
    drawBtn.textContent = wizardPicking === "boundary" ? "Tap to add boundary points…" : "Draw boundary";
    map.getCanvas().style.cursor = wizardPicking ? "crosshair" : "";
  };
  pickBtn.addEventListener("click", () => { wizardPicking = wizardPicking === "point" ? null : "point"; syncPickButtons(); });
  drawBtn.addEventListener("click", () => { wizardPicking = wizardPicking === "boundary" ? null : "boundary"; syncPickButtons(); });
  finishBtn.addEventListener("click", () => {
    if (wizardBoundary.length < 3) { toast("Draw at least 3 boundary points first."); return; }
    wizardPicking = null;
    syncPickButtons();
    renderWizardLocation();
    toast("Boundary captured. It will be stored with the place.");
  });
  clearBoundaryBtn.addEventListener("click", () => { wizardBoundary = []; renderWizardBoundaryLayer(); renderWizardLocation(); });
  gpsBtn2.addEventListener("click", () => {
    if (!("geolocation" in navigator)) { toast("This browser has no GPS support. Tap the map or type coordinates."); return; }
    gpsBtn2.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => { gpsBtn2.disabled = false; setWizardPoint([pos.coords.longitude, pos.coords.latitude]); map.flyTo({ center: [pos.coords.longitude, pos.coords.latitude], zoom: 18 }); renderWizardLocation(); },
      () => { gpsBtn2.disabled = false; toast("Location was blocked. Tap the map or type coordinates."); },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  });
  const applyCoords = (): void => {
    const lat = Number((latF.input as HTMLInputElement).value);
    const lng = Number((lngF.input as HTMLInputElement).value);
    if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      setWizardPoint([lng, lat]);
      renderWizardLocation();
    }
  };
  latF.input.addEventListener("change", applyCoords);
  lngF.input.addEventListener("change", applyCoords);
  nearbySearch.input.addEventListener("input", renderWizardLocation);
  nameF.input.addEventListener("input", renderWizardLocation);
  // Step 3 — media
  const s3 = document.createElement("div");
  const mediaHint = document.createElement("div");
  mediaHint.className = "survey-hint";
  mediaHint.textContent = existing
    ? "You can attach more photos or videos to this submission. Existing approved media stays attached to the place once published."
    : "Add photographs and a video of the place. Files upload when you submit, then enter moderation separately — they are never published automatically. Choose a cover photograph (applied after approval).";
  const drop = document.createElement("div");
  drop.className = "media-dropzone";
  drop.textContent = "Drop photos/videos here, or click to choose — multiple photos allowed";
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.accept = "image/*,video/*";
  fileInput.hidden = true;
  fileInput.setAttribute("aria-label", "Choose place photos and videos");
  const mediaList = document.createElement("div");
  mediaList.className = "pending-media-list";
  const mediaHost: MediaUploadHost = { files: [], coverIndex: -1 };
  drop.addEventListener("click", () => fileInput.click());
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("media-dropzone--over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("media-dropzone--over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("media-dropzone--over"); if (e.dataTransfer) void addPendingMediaFiles(mediaHost, mediaList, "all", e.dataTransfer.files); });
  fileInput.addEventListener("change", () => { if (fileInput.files) void addPendingMediaFiles(mediaHost, mediaList, "all", fileInput.files); fileInput.value = ""; });
  renderPendingMediaList(mediaHost, mediaList, "all");
  s3.append(mediaHint, drop, fileInput, mediaList);
  // Step 4 — preview
  const s4 = document.createElement("div");
  const previewBox = document.createElement("div");
  const previewErrors = document.createElement("div");
  previewErrors.className = "wizard-errors";
  const previewStatus = document.createElement("div");
  previewStatus.className = "survey-hint";
  s4.append(previewBox, previewErrors, previewStatus);
  const collectPayload = (): Record<string, unknown> => {
    const extraInfo: Record<string, string> = {};
    for (const [k, input] of extraInputs) { const v = input.value.trim(); if (v) extraInfo[k] = v; }
    const list = (v: string): string[] => v.split(",").map((s) => s.trim()).filter(Boolean);
    return {
      name: nameF.input.value.trim(),
      category: catSel.value,
      shortDescription: shortF.input.value.trim() || undefined,
      fullDescription: fullF.input.value.trim() || undefined,
      aliases: list(aliasF.input.value),
      website: webF.input.value.trim() || undefined,
      contact: contactF.input.value.trim() || undefined,
      openingHours: hoursF.input.value.trim() || undefined,
      facilities: list(facF.input.value),
      accessibility: accessF.input.value.trim() || undefined,
      extraInfo,
    };
  };
  const wizardGeometry = (): unknown => {
    if (wizardBoundary.length >= 3) return { type: "Polygon", coordinates: [[...wizardBoundary, wizardBoundary[0]!]] };
    if (wizardPoint) return { type: "Point", coordinates: wizardPoint };
    return undefined;
  };
  const renderPreview = (): void => {
    previewBox.replaceChildren();
    const payload = collectPayload();
    const rows: Array<[string, string]> = [
      ["Name", String(payload.name || "—")],
      ["Category", COMMUNITY_CATEGORY_OPTIONS.find((c) => c.value === payload.category)?.label ?? String(payload.category)],
    ];
    if (payload.shortDescription) rows.push(["Short description", String(payload.shortDescription)]);
    if (payload.openingHours) rows.push(["Opening hours", String(payload.openingHours)]);
    if (Array.isArray(payload.facilities) && payload.facilities.length) rows.push(["Facilities", (payload.facilities as string[]).join(", ")]);
    rows.push(["Location", wizardPoint ? `${wizardPoint[1].toFixed(6)}°, ${wizardPoint[0].toFixed(6)}°${wizardBoundary.length >= 3 ? " (with boundary)" : ""}` : "Not set"]);
    rows.push(["Media", mediaHost.files.length ? `${mediaHost.files.length} file(s) to upload for moderation` : "None"]);
    rows.push(["Status after submit", existing?.status === "published" ? "Already published" : "Submitted — awaiting review (not published yet)"]);
    for (const [label, value] of rows) previewBox.appendChild(metaRow(label, value));
    const dups = computeDuplicates();
    if (dups.length) {
      const d = document.createElement("div");
      d.className = "survey-hint";
      d.textContent = `Possible duplicates nearby: ${dups.map((x) => x.name).join(", ")}. Reviewers will check — submission is never merged automatically.`;
      previewBox.appendChild(d);
    }
  };
  // Footer / step machine
  const footer = document.createElement("div");
  footer.className = "wizard-footer";
  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "button button--secondary";
  backBtn.textContent = "Back";
  const draftBtn = document.createElement("button");
  draftBtn.type = "button";
  draftBtn.className = "button button--secondary";
  draftBtn.textContent = "Save draft";
  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "button button--primary";
  nextBtn.textContent = "Next";
  footer.append(backBtn, draftBtn, nextBtn);
  body.append(s1, s2, s3, s4, footer);
  let step = 1;
  const stepTitles = ["Step 1 of 4 — Basic information", "Step 2 of 4 — Location", "Step 3 of 4 — Photos & videos", "Step 4 of 4 — Preview & submit"];
  const snapshot = (): string => captureWizardSnapshot();
  function captureWizardSnapshot(): string {
    return JSON.stringify({ p: collectPayload(), pt: wizardPoint, b: wizardBoundary, files: mediaHost.files.map((f) => `${f.file.name}:${f.file.size}:${f.caption}`), cover: mediaHost.coverIndex });
  }
  let initialSnapshot = snapshot();
  const showStep = (): void => {
    s1.hidden = step !== 1;
    s2.hidden = step !== 2;
    s3.hidden = step !== 3;
    s4.hidden = step !== 4;
    stepLabel.textContent = stepTitles[step - 1]!;
    backBtn.hidden = step === 1;
    nextBtn.textContent = step === 4 ? (existing ? "Save & resubmit" : "Submit for moderation") : "Next";
    if (step === 2) renderWizardLocation();
    if (step === 4) renderPreview();
  };
  const validateStep = (target: number): boolean => {
    if (step === 1 && target > 1) {
      if (!nameF.input.value.trim()) { toast("Enter the place name."); return false; }
      const web = webF.input.value.trim();
      if (web) {
        try { const u = new URL(web); if (!["http:", "https:"].includes(u.protocol)) throw new Error("bad"); }
        catch { toast("Website must be a valid http(s) URL, or leave it blank."); return false; }
      }
    }
    if (step === 2 && target > 2) {
      if (!wizardPoint && wizardBoundary.length < 3) { toast("Set a location pin (or draw a boundary) on the map."); return false; }
      if (computeDuplicates().length && !dupAck.checked) { toast("Please review the possible duplicates and tick the acknowledgement."); return false; }
    }
    return true;
  };
  const submitWizard = async (asDraft: boolean): Promise<void> => {
    const payload = collectPayload();
    const geometry = wizardGeometry();
    if (!asDraft) {
      if (!payload.name) { toast("Enter the place name."); step = 1; showStep(); return; }
      if (!geometry) { toast("Set a location before submitting."); step = 2; showStep(); return; }
      if (computeDuplicates().length && !dupAck.checked) { toast("Please review the possible duplicates and tick the acknowledgement."); step = 2; showStep(); return; }
    }
    nextBtn.disabled = true;
    draftBtn.disabled = true;
    previewStatus.textContent = asDraft ? "Saving draft…" : "Submitting place…";
    try {
      let featureId = existing?.featureId ?? null;
      let submission: CommunitySubmission;
      if (existing) {
        const data = await communityJson<{ submission: CommunitySubmission }>(`/api/place-submissions/${existing.id}`, { method: "PATCH", body: JSON.stringify({ ...payload, geometry, status: asDraft ? "draft" : "submitted" }) });
        submission = data.submission;
        featureId = submission.featureId;
      } else {
        const data = await communityJson<{ submission: CommunitySubmission; possibleDuplicates?: unknown }>(`/api/place-submissions`, { method: "POST", body: JSON.stringify({ ...payload, geometry, status: asDraft ? "draft" : "submitted" }) });
        submission = data.submission;
        featureId = submission.featureId;
      }
      if (!featureId) throw new Error("server did not return a place ID");
      for (let i = 0; i < mediaHost.files.length; i++) {
        const item = mediaHost.files[i]!;
        previewStatus.textContent = `Uploading media ${i + 1} of ${mediaHost.files.length}: ${item.file.name}…`;
        await uploadMediaRequest(featureId, item, i === mediaHost.coverIndex, i, (pct) => { previewStatus.textContent = `Uploading ${item.file.name} — ${pct}%`; });
      }
      toast(asDraft ? `Draft saved for "${nameF.input.value.trim()}".` : `"${nameF.input.value.trim()}" submitted for moderation. It will appear on the map only after approval and publishing.`);
      forceClose();
    } catch (err) {
      previewStatus.textContent = "";
      toast(err instanceof Error ? err.message : "Could not save this place.");
      nextBtn.disabled = false;
      draftBtn.disabled = false;
    }
  };
  nextBtn.addEventListener("click", () => {
    if (step < 4) {
      if (!validateStep(step + 1)) return;
      step += 1;
      showStep();
      return;
    }
    void submitWizard(false);
  });
  backBtn.addEventListener("click", () => { if (step > 1) { step -= 1; showStep(); } });
  draftBtn.addEventListener("click", () => {
    if (step !== 4) { step = 4; showStep(); }
    void submitWizard(true);
  });
  let closed = false;
  const forceClose = (): void => {
    if (closed) return;
    closed = true;
    clearWizardMapArtifacts();
    for (const f of mediaHost.files) URL.revokeObjectURL(f.previewUrl);
    root.remove();
  };
  const requestClose = (): void => {
    if (snapshot() === initialSnapshot) { forceClose(); return; }
    showModal({
      title: "Discard this place draft?",
      icon: "warn",
      body: "You have unsaved changes in Add a Place. Save a draft instead, discard them, or keep editing.",
      actions: [
        { label: "Save draft & close", kind: "primary", onClick: () => { void submitWizard(true); } },
        { label: "Discard changes", kind: "danger", onClick: () => forceClose() },
      ],
    });
  };
  closeBtn.addEventListener("click", requestClose);
  root.addEventListener("click", (e) => { if (e.target === root) requestClose(); });
  // Prefill geometry when editing an existing submission.
  const geom = existing?.geometry as { type?: string; coordinates?: unknown } | undefined;
  if (geom?.type === "Point" && Array.isArray(geom.coordinates) && geom.coordinates.length === 2) {
    setWizardPoint([Number(geom.coordinates[0]), Number(geom.coordinates[1])]);
  } else if (geom?.type === "Polygon" && Array.isArray(geom.coordinates)) {
    const ring = (geom.coordinates[0] ?? []) as Array<[number, number]>;
    wizardBoundary = ring.slice(0, -1).map((p) => [Number(p[0]), Number(p[1])] as [number, number]);
    if (wizardBoundary.length) {
      const c: [number, number] = [wizardBoundary.reduce((s, p) => s + p[0], 0) / wizardBoundary.length, wizardBoundary.reduce((s, p) => s + p[1], 0) / wizardBoundary.length];
      setWizardPoint(c);
    }
    renderWizardBoundaryLayer();
  }
  renderWizardLocation();
  syncPickButtons();
  initialSnapshot = snapshot();
  showStep();
}
const COMMUNITY_STATUS_LABELS: Record<string, string> = {
  draft: "Draft", submitted: "Submitted", under_review: "Under review", needs_correction: "Needs correction",
  approved: "Approved", published: "Published", rejected: "Rejected", archived: "Archived",
  pending: "Awaiting moderation", hidden: "Hidden", removed: "Removed",
};
function communityStatusChip(status: string): HTMLSpanElement {
  const chip = document.createElement("span");
  const cls = status === "published" || status === "approved" ? "survey-status--verified" : status === "rejected" || status === "removed" ? "survey-status--rejected" : status === "submitted" || status === "pending" ? "survey-status--submitted" : "";
  chip.className = `survey-status ${cls}`.trim();
  chip.textContent = COMMUNITY_STATUS_LABELS[status] ?? status;
  return chip;
}
function placeNameById(id: string): string {
  return findPlaceByIdAll(id)?.properties.common_name ?? id;
}
function openMyContributions(): void {
  if (!requireCommunityAuth()) return;
  const { body } = openCommunityOverlay({ title: "My contributions", wide: true });
  body.appendChild(communityEmpty("Loading your contributions…"));
  const section = (parent: HTMLElement, title: string, emptyText: string): HTMLElement => {
    const h = document.createElement("div");
    h.className = "community-subhead";
    h.textContent = title;
    const wrap = document.createElement("div");
    wrap.appendChild(h);
    const list = document.createElement("div");
    list.className = "community-list";
    wrap.appendChild(list);
    parent.appendChild(wrap);
    if (emptyText) list.dataset.empty = emptyText;
    return list;
  };
  void (async () => {
    try {
      const data = await communityJson<{
        submissions: CommunitySubmission[];
        media: CommunityMedia[];
        reviews: CommunityReview[];
        suggestedEdits: Array<{ id: number; featureId: string; status: string; changes: Record<string, unknown>; reason: string; createdAt: string }>;
        ratings: Array<{ featureId: string; rating: number; updatedAt: string }>;
      }>("/api/places/contributions/me");
      body.replaceChildren();
      const intro = document.createElement("div");
      intro.className = "survey-hint";
      intro.textContent = "Everything you have submitted, with its moderation status. Private account details are never shown here.";
      body.appendChild(intro);
      // Submissions
      const subList = section(body, "Places submitted", data.submissions.length ? "" : "No place submissions yet.");
      for (const s of data.submissions) {
        const row = document.createElement("div");
        row.className = "contribution-row";
        const main = document.createElement("div");
        main.className = "contribution-row__main";
        const nm = document.createElement("div");
        nm.className = "contribution-row__title";
        nm.textContent = s.name;
        const meta = document.createElement("div");
        meta.className = "survey-hint";
        meta.textContent = `${COMMUNITY_CATEGORY_OPTIONS.find((c) => c.value === s.category)?.label ?? s.category} · submitted ${fmtCommunityDate(s.createdAt as unknown as string)}${s.moderationNote ? ` · Reviewer note: ${s.moderationNote}` : ""}`;
        main.append(nm, meta);
        const actions = document.createElement("div");
        actions.className = "contribution-row__actions";
        actions.appendChild(communityStatusChip(s.status));
        if (["draft", "submitted", "needs_correction", "under_review"].includes(s.status)) {
          const edit = document.createElement("button");
          edit.type = "button";
          edit.className = "button button--secondary button--small";
          edit.textContent = "Edit / resubmit";
          edit.addEventListener("click", () => openAddPlaceWizard(s));
          actions.appendChild(edit);
        }
        if (s.status === "published" && s.featureId) {
          const view = document.createElement("button");
          view.type = "button";
          view.className = "button button--secondary button--small";
          view.textContent = "View place";
          view.addEventListener("click", () => { const pl = findPlaceByIdAll(s.featureId!); if (pl) selectPlace(pl); });
          actions.appendChild(view);
        }
        if (["draft", "rejected"].includes(s.status)) {
          const del = document.createElement("button");
          del.type = "button";
          del.className = "button button--secondary button--small";
          del.textContent = "Delete draft";
          del.addEventListener("click", () => {
            void (async () => {
              try { await communityJson(`/api/place-submissions/${s.id}`, { method: "DELETE" }); toast("Submission deleted."); openMyContributions(); }
              catch (err) { toast(err instanceof Error ? err.message : "Could not delete."); }
            })();
          });
          actions.appendChild(del);
        }
        row.append(main, actions);
        subList.appendChild(row);
      }
      // Media
      const mediaList = section(body, "Photos & videos uploaded", data.media.length ? "" : "No media uploaded yet.");
      for (const m of data.media) {
        const row = document.createElement("div");
        row.className = "contribution-row";
        const img = document.createElement("img");
        img.className = "contribution-thumb";
        img.alt = m.caption || "Uploaded media";
        img.loading = "lazy";
        img.src = mediaSrc(m, true);
        const main = document.createElement("div");
        main.className = "contribution-row__main";
        const t = document.createElement("div");
        t.className = "contribution-row__title";
        t.textContent = m.caption || `${m.kind === "video" ? "Video" : "Photo"} for ${placeNameById(m.featureId)}`;
        const meta = document.createElement("div");
        meta.className = "survey-hint";
        meta.textContent = `${placeNameById(m.featureId)} · ${fmtCommunityDate(m.createdAt)}`;
        main.append(t, meta);
        const actions = document.createElement("div");
        actions.className = "contribution-row__actions";
        actions.appendChild(communityStatusChip(m.status));
        if (m.status === "pending" || m.status === "rejected") {
          const del = document.createElement("button");
          del.type = "button";
          del.className = "button button--secondary button--small";
          del.textContent = "Delete";
          del.addEventListener("click", () => {
            void (async () => {
              try { await communityJson(`/api/places/${encodeURIComponent(m.featureId)}/media/${m.id}`, { method: "DELETE" }); toast("Media deleted."); openMyContributions(); }
              catch (err) { toast(err instanceof Error ? err.message : "Could not delete media."); }
            })();
          });
          actions.appendChild(del);
        }
        row.append(img, main, actions);
        mediaList.appendChild(row);
      }
      // Reviews
      const revList = section(body, "Reviews written", data.reviews.length ? "" : "No reviews written yet.");
      for (const r of data.reviews) {
        const row = document.createElement("div");
        row.className = "contribution-row";
        const main = document.createElement("div");
        main.className = "contribution-row__main";
        const t = document.createElement("div");
        t.className = "contribution-row__title";
        t.textContent = `${starsText(r.rating)} ${r.rating}/5 — ${placeNameById(r.featureId)}`;
        const meta = document.createElement("div");
        meta.className = "survey-hint";
        meta.textContent = `${r.body.slice(0, 140)}${r.body.length > 140 ? "…" : ""}`;
        main.append(t, meta);
        const actions = document.createElement("div");
        actions.className = "contribution-row__actions";
        actions.appendChild(communityStatusChip(r.status));
        const view = document.createElement("button");
        view.type = "button";
        view.className = "button button--secondary button--small";
        view.textContent = "Open reviews";
        view.addEventListener("click", () => { const pl = findPlaceByIdAll(r.featureId); if (pl) { selectPlace(pl); setPlaceTab("reviews"); } });
        actions.appendChild(view);
        row.append(main, actions);
        revList.appendChild(row);
      }
      // Suggested edits
      const sugList = section(body, "Suggested corrections", data.suggestedEdits.length ? "" : "No correction suggestions yet.");
      for (const e of data.suggestedEdits) {
        const row = document.createElement("div");
        row.className = "contribution-row";
        const main = document.createElement("div");
        main.className = "contribution-row__main";
        const t = document.createElement("div");
        t.className = "contribution-row__title";
        t.textContent = `${placeNameById(e.featureId)} — ${Object.keys(e.changes).join(", ")}`;
        const meta = document.createElement("div");
        meta.className = "survey-hint";
        meta.textContent = e.reason;
        main.append(t, meta);
        const actions = document.createElement("div");
        actions.className = "contribution-row__actions";
        actions.appendChild(communityStatusChip(e.status));
        if (e.status === "pending") {
          const del = document.createElement("button");
          del.type = "button";
          del.className = "button button--secondary button--small";
          del.textContent = "Withdraw";
          del.addEventListener("click", () => {
            void (async () => {
              try { await communityJson(`/api/places/${encodeURIComponent(e.featureId)}/suggested-edits/${e.id}`, { method: "DELETE" }); toast("Suggestion withdrawn."); openMyContributions(); }
              catch (err) { toast(err instanceof Error ? err.message : "Could not withdraw."); }
            })();
          });
          actions.appendChild(del);
        }
        row.append(main, actions);
        sugList.appendChild(row);
      }
      // Ratings
      if (data.ratings.length) {
        const ratingsList = section(body, "Your star ratings", "");
        for (const r of data.ratings) {
          const row = document.createElement("div");
          row.className = "contribution-row";
          const main = document.createElement("div");
          main.className = "contribution-row__main";
          main.textContent = `${starsText(r.rating)} ${r.rating}/5 — ${placeNameById(r.featureId)}`;
          row.appendChild(main);
          ratingsList.appendChild(row);
        }
      }
      for (const list of body.querySelectorAll<HTMLElement>("[data-empty]")) {
        if (!list.children.length && list.dataset.empty) list.appendChild(communityEmpty(list.dataset.empty));
      }
    } catch (err) {
      body.replaceChildren(communityEmpty(err instanceof Error ? err.message : "Could not load your contributions."));
    }
  })();
}
function openModerationQueue(): void {
  if (!API_URL) { toast("Moderation needs the backend (VITE_API_URL)."); return; }
  if (!serverUser) { openCommunitySignIn(() => openModerationQueue()); return; }
  const { body } = openCommunityOverlay({ title: "Moderation queue", wide: true });
  body.appendChild(communityEmpty("Loading moderation queue…"));
  const noteOf = (card: HTMLElement): string => card.querySelector<HTMLInputElement>(".mod-note")?.value.trim() ?? "";
  const modCard = (titleText: string): { card: HTMLDivElement; main: HTMLDivElement; actions: HTMLDivElement; note: HTMLInputElement } => {
    const card = document.createElement("div");
    card.className = "moderation-card";
    const main = document.createElement("div");
    main.className = "moderation-card__main";
    const t = document.createElement("div");
    t.className = "moderation-card__title";
    t.textContent = titleText;
    main.appendChild(t);
    const note = document.createElement("input");
    note.type = "text";
    note.className = "form-field mod-note";
    note.placeholder = "Moderation note (optional)";
    note.setAttribute("aria-label", "Moderation note");
    note.maxLength = 500;
    main.appendChild(note);
    const actions = document.createElement("div");
    actions.className = "moderation-card__actions";
    card.append(main, actions);
    return { card, main, actions, note };
  };
  const actBtn = (label: string, primary: boolean, run: () => void): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `button button--small ${primary ? "button--primary" : "button--secondary"}`;
    b.textContent = label;
    b.addEventListener("click", run);
    return b;
  };
  const renderQueue = async (): Promise<void> => {
    try {
      const q = await communityJson<{
        submissions: CommunitySubmission[];
        media: CommunityMedia[];
        reviews: CommunityReview[];
        suggestedEdits: Array<{ id: number; featureId: string; changes: Record<string, unknown>; reason: string }>;
        reports: Array<{ id: number; targetType: string; targetId: string; reason: string; details: string | null }>;
      }>("/api/moderation/queue");
      body.replaceChildren();
      const role = communityRole();
      const intro = document.createElement("div");
      intro.className = "survey-hint";
      intro.textContent = `Signed in as ${serverUser?.email} (${role}). Approving a place submission does not publish it — publishing is an administrator action. Media and reviews stay hidden until approved here.`;
      body.appendChild(intro);
      const doAction = async (path: string, payload: Record<string, unknown>, doneMsg: string): Promise<void> => {
        try {
          await communityJson(path, { method: "POST", body: JSON.stringify(payload) });
          toast(doneMsg);
          if (payload.action === "publish") { try { await fetchPublicStudioFeatures(); } catch { /* next reload will merge */ } }
          void renderQueue();
        }
        catch (err) { toast(err instanceof Error ? err.message : "Action failed."); }
      };
      const subH = document.createElement("div"); subH.className = "community-subhead"; subH.textContent = `Place submissions (${q.submissions.length})`; body.appendChild(subH);
      if (!q.submissions.length) body.appendChild(communityEmpty("No submissions waiting."));
      for (const s of q.submissions) {
        const { card, main, actions } = modCard(`${s.name} — ${COMMUNITY_CATEGORY_OPTIONS.find((c) => c.value === s.category)?.label ?? s.category}`);
        const meta = document.createElement("div");
        meta.className = "survey-hint";
        const pl = s.payload as Record<string, unknown>;
        meta.textContent = `${String(pl.shortDescription ?? "")} ${s.geometry ? "" : "(no geometry yet)"}`;
        main.appendChild(meta);
        actions.appendChild(communityStatusChip(s.status));
        if (s.status === "submitted") actions.appendChild(actBtn("Start review", false, () => void doAction(`/api/place-submissions/${s.id}/moderate`, { action: "start_review" }, "Submission is under review.")));
        if (["submitted", "under_review", "needs_correction"].includes(s.status)) actions.appendChild(actBtn("Approve", true, () => void doAction(`/api/place-submissions/${s.id}/moderate`, { action: "approve", note: noteOf(card) }, "Submission approved. An administrator can now publish it.")));
        if (["submitted", "under_review", "approved"].includes(s.status)) actions.appendChild(actBtn("Needs correction", false, () => void doAction(`/api/place-submissions/${s.id}/moderate`, { action: "needs_correction", note: noteOf(card) }, "Sent back for correction.")));
        if (!["published", "archived"].includes(s.status)) actions.appendChild(actBtn("Reject", false, () => void doAction(`/api/place-submissions/${s.id}/moderate`, { action: "reject", note: noteOf(card) }, "Submission rejected.")));
        if (s.status === "approved" && role === "administrator") actions.appendChild(actBtn("Publish", true, () => void doAction(`/api/place-submissions/${s.id}/moderate`, { action: "publish", note: noteOf(card) }, "Place published.")));
        if (s.status === "approved" && role !== "administrator") { const h = document.createElement("span"); h.className = "survey-hint"; h.textContent = "Publishing needs an administrator."; actions.appendChild(h); }
        body.appendChild(card);
      }
      const mediaH = document.createElement("div"); mediaH.className = "community-subhead"; mediaH.textContent = `Media awaiting moderation (${q.media.length})`; body.appendChild(mediaH);
      if (!q.media.length) body.appendChild(communityEmpty("No media waiting."));
      for (const m of q.media) {
        const { card, main, actions } = modCard(`${m.kind === "video" ? "Video" : "Photo"} — ${placeNameById(m.featureId)} by ${m.contributorName}`);
        const img = document.createElement("img");
        img.className = "moderation-thumb";
        img.alt = "Moderation preview";
        img.loading = "lazy";
        img.src = mediaSrc(m, true);
        img.addEventListener("error", () => { img.hidden = true; });
        main.prepend(img);
        if (m.caption) { const c = document.createElement("div"); c.className = "survey-hint"; c.textContent = m.caption; main.appendChild(c); }
        if (m.isCover) { const c = document.createElement("div"); c.className = "survey-hint"; c.textContent = "Contributor chose this as the cover photograph (applied on approval)."; main.appendChild(c); }
        actions.append(
          actBtn("Approve", true, () => void doAction(`/api/moderation/media/${m.id}`, { action: "approve", note: noteOf(card) }, "Media approved.")),
          actBtn("Reject", false, () => void doAction(`/api/moderation/media/${m.id}`, { action: "reject", note: noteOf(card) }, "Media rejected.")),
          actBtn("Hide", false, () => void doAction(`/api/moderation/media/${m.id}`, { action: "hide", note: noteOf(card) }, "Media hidden."))
        );
        body.appendChild(card);
      }
      const revH = document.createElement("div"); revH.className = "community-subhead"; revH.textContent = `Reviews awaiting moderation (${q.reviews.length})`; body.appendChild(revH);
      if (!q.reviews.length) body.appendChild(communityEmpty("No reviews waiting."));
      for (const r of q.reviews) {
        const { card, main, actions } = modCard(`${starsText(r.rating)} ${r.rating}/5 — ${placeNameById(r.featureId)} by ${r.authorName}`);
        const b = document.createElement("div");
        b.className = "survey-hint";
        b.textContent = r.body;
        main.appendChild(b);
        actions.append(
          actBtn("Approve", true, () => void doAction(`/api/moderation/reviews/${r.id}`, { action: "approve", note: noteOf(card) }, "Review published.")),
          actBtn("Hide", false, () => void doAction(`/api/moderation/reviews/${r.id}`, { action: "hide", note: noteOf(card) }, "Review hidden.")),
          actBtn("Remove", false, () => void doAction(`/api/moderation/reviews/${r.id}`, { action: "remove", note: noteOf(card) }, "Review removed."))
        );
        body.appendChild(card);
      }
      const sugH = document.createElement("div"); sugH.className = "community-subhead"; sugH.textContent = `Suggested corrections (${q.suggestedEdits.length})`; body.appendChild(sugH);
      if (!q.suggestedEdits.length) body.appendChild(communityEmpty("No suggestions waiting."));
      for (const e of q.suggestedEdits) {
        const { card, main, actions } = modCard(`Correction suggestion — ${placeNameById(e.featureId)}`);
        const changesEl = document.createElement("div");
        changesEl.className = "survey-hint";
        const lines = Object.entries(e.changes).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
        changesEl.textContent = `${lines.join(" · ")} — “${e.reason}”`;
        main.appendChild(changesEl);
        actions.append(
          actBtn("Approve & apply", true, () => void doAction(`/api/moderation/suggested-edits/${e.id}`, { action: "approve", note: noteOf(card) }, "Suggestion approved and applied to the place profile.")),
          actBtn("Reject", false, () => void doAction(`/api/moderation/suggested-edits/${e.id}`, { action: "reject", note: noteOf(card) }, "Suggestion rejected."))
        );
        body.appendChild(card);
      }
      const repH = document.createElement("div"); repH.className = "community-subhead"; repH.textContent = `Open reports (${q.reports.length})`; body.appendChild(repH);
      if (!q.reports.length) body.appendChild(communityEmpty("No open reports."));
      for (const r of q.reports) {
        const { card, main, actions } = modCard(`Report: ${r.targetType} #${r.targetId} — ${r.reason}`);
        if (r.details) { const d = document.createElement("div"); d.className = "survey-hint"; d.textContent = r.details; main.appendChild(d); }
        actions.append(
          actBtn("Action content", false, () => void doAction(`/api/moderation/reports/${r.id}`, { action: "action", note: noteOf(card) }, "Report actioned.")),
          actBtn("Dismiss", false, () => void doAction(`/api/moderation/reports/${r.id}`, { action: "dismiss", note: noteOf(card) }, "Report dismissed."))
        );
        body.appendChild(card);
      }
    } catch (err) {
      body.replaceChildren(communityEmpty(err instanceof Error ? err.message : "Could not load the moderation queue."));
      const b = document.createElement("button");
      b.type = "button";
      b.className = "button button--secondary button--small";
      b.textContent = "Sign in as a reviewer";
      b.addEventListener("click", () => openCommunitySignIn(() => void renderQueue()));
      body.appendChild(b);
    }
  };
  void renderQueue();
}
// --- top search & category chips bar -----------------------------------------

// --- survey helpers ------------------------------------------------------------

function surveyAsPlaces(): Place[] {
  return survey.map(
    (s): Place => ({
      type: "Feature",
      properties: {
        id: s.id,
        common_name: s.name,
        osm_name: "",
        aliases: s.aliases,
        category: s.category,
        levels: null,
        status: s.status === "verified" ? "VERIFIED" : s.status === "rejected" ? "REJECTED" : s.status === "submitted" ? "SUBMITTED" : "PROVISIONAL",
        needs_review: s.status === "provisional",
        review_note: s.notes || null,
        description: s.notes || null,
        photograph: s.photograph ?? null,
        searchable: s.status !== "rejected",
        centroid_lng: s.lng,
        centroid_lat: s.lat,
      },
      geometry: { type: "Point", coordinates: [s.lng, s.lat] },
    })
  );
}
function surveyCollection() {
  return {
    type: "FeatureCollection" as const,
    features: survey.map((s) => ({
      type: "Feature" as const,
      properties: { id: s.id, name: s.name, category: s.category },
      geometry: { type: "Point" as const, coordinates: [s.lng, s.lat] },
    })),
  };
}

function refreshSurveyLayer(): void {
  const src = map.getSource("survey") as maplibregl.GeoJSONSource | undefined;
  src?.setData(surveyCollection());
}

function saveSurvey(): void {
  try {
    localStorage.setItem(SURVEY_KEY, JSON.stringify(survey));
  } catch (err) {
    console.warn("Could not save survey to browser storage:", err);
    toast("Could not save in this browser. Export now.");
  }
}

function exportSurvey(): void {
  const fc = {
    type: "FeatureCollection",
    name: "unilorin_field_survey",
    features: [
      ...survey.map((s) => ({
        type: "Feature",
        properties: {
          id: s.id,
          name: s.name,
          category: s.category,
          aliases: s.aliases,
          notes: s.notes,
          method: s.method,
          accuracy_m: s.accuracy_m,
          collected_at: s.collected_at,
          updated_at: s.updated_at ?? s.collected_at,
          photograph: s.photograph ?? null,
          linked_place_id: s.linked_id ?? null,
          verification_status: s.status,
          status: s.status.toUpperCase(),
          source: "field survey",
        },
        geometry: { type: "Point", coordinates: [s.lng, s.lat] },
      })),
      ...surveyPaths.map((p) => ({
        type: "Feature",
        properties: {
          id: p.id,
          name: p.name,
          kind: "path",
          category: "pedestrian_path",
          notes: p.notes,
          collected_at: p.collected_at,
          updated_at: p.updated_at ?? p.collected_at,
          verification_status: p.status,
          status: p.status.toUpperCase(),
          source: "field survey",
        },
        geometry: { type: "LineString", coordinates: p.points },
      })),
    ],
  };
  const blob = new Blob([JSON.stringify(fc, null, 1)], { type: "application/geo+json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `unilorin_survey_${new Date().toISOString().slice(0, 10)}.geojson`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importSurveyFile(file: File, silent = false): Promise<void> {
  try {
    const data: unknown = JSON.parse(await file.text());
    if (
      typeof data !== "object" ||
      data === null ||
      !Array.isArray((data as { features?: unknown }).features)
    ) {
      throw new Error("Expected a GeoJSON FeatureCollection.");
    }

    const imported: SurveyItem[] = [];
    const importedPaths: SurveyPath[] = [];
    for (const feature of (data as { features: unknown[] }).features) {
      if (typeof feature !== "object" || feature === null) continue;
      const item = feature as {
        type?: unknown;
        properties?: Record<string, unknown>;
        geometry?: { type?: unknown; coordinates?: unknown };
      };
      if (item.type !== "Feature" || !item.geometry) continue;
      if (item.geometry.type === "LineString") {
        const pts = item.geometry.coordinates;
        const pprops = item.properties ?? {};
        const pname = pprops.name ?? pprops.common_name;
        if (typeof pname !== "string" || !pname.trim() || !Array.isArray(pts) || pts.length < 2) continue;
        const validPts = pts.filter((c): c is [number, number] =>
          Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number" &&
          Number.isFinite(c[0]) && Number.isFinite(c[1]) && c[0] >= -180 && c[0] <= 180 && c[1] >= -90 && c[1] <= 90);
        if (validPts.length < 2) continue;
        importedPaths.push({
          id: typeof pprops.id === "string" && pprops.id ? pprops.id : `import-path-${crypto.randomUUID()}`,
          name: pname.trim(),
          notes: typeof pprops.notes === "string" ? pprops.notes : "",
          status: validSurveyStatus(pprops.verification_status ?? pprops.status),
          points: validPts,
          collected_at: typeof pprops.collected_at === "string" ? pprops.collected_at : new Date().toISOString(),
          updated_at: typeof pprops.updated_at === "string" ? pprops.updated_at : undefined,
        });
        continue;
      }
      if (item.geometry.type !== "Point") continue;
      const coords = item.geometry.coordinates;
      if (
        !Array.isArray(coords) ||
        typeof coords[0] !== "number" ||
        typeof coords[1] !== "number" ||
        !Number.isFinite(coords[0]) ||
        !Number.isFinite(coords[1]) ||
        coords[0] < -180 || coords[0] > 180 ||
        coords[1] < -90 || coords[1] > 90
      ) continue;

      const props = item.properties ?? {};
      const nameValue = props.name ?? props.common_name;
      if (typeof nameValue !== "string" || !nameValue.trim()) continue;
      const aliases = Array.isArray(props.aliases)
        ? props.aliases.filter((alias): alias is string => typeof alias === "string")
        : [];
      const method = props.method;
      imported.push({
        id: typeof props.id === "string" && props.id ? props.id : `import-${crypto.randomUUID()}`,
        name: nameValue.trim(),
        category: typeof props.category === "string" && SURVEY_CATEGORIES.includes(props.category)
          ? props.category
          : "other",
        aliases,
        notes: typeof props.notes === "string" ? props.notes : "",
        lng: coords[0],
        lat: coords[1],
        method: method === "gps" || method === "gps_adjusted" || method === "map_tap" ? method : "map_tap",
        accuracy_m: typeof props.accuracy_m === "number" && Number.isFinite(props.accuracy_m)
          ? props.accuracy_m
          : null,
        collected_at: typeof props.collected_at === "string" ? props.collected_at : new Date().toISOString(),
        photograph: typeof props.photograph === "string" ? props.photograph : undefined,
        status: validSurveyStatus(props.verification_status ?? props.status),
        linked_id: typeof props.linked_place_id === "string" ? props.linked_place_id : typeof props.linked_id === "string" ? props.linked_id : undefined,
        updated_at: typeof props.updated_at === "string" ? props.updated_at : undefined,
      });
    }

    if (imported.length === 0 && importedPaths.length === 0) {
      if (!silent) toast("No valid named Point or LineString features found in that GeoJSON file.");
      return;
    }

    const existingIds = new Set(survey.map((item) => item.id));
    const existingLocations = new Set(
      survey.map((item) => `${item.name.trim().toLowerCase()}|${item.lng.toFixed(6)}|${item.lat.toFixed(6)}`)
    );
    const additions = imported.filter((item) => {
      const locationKey = `${item.name.trim().toLowerCase()}|${item.lng.toFixed(6)}|${item.lat.toFixed(6)}`;
      if (existingIds.has(item.id) || existingLocations.has(locationKey)) return false;
      existingIds.add(item.id);
      existingLocations.add(locationKey);
      return true;
    });
    survey.push(...additions);
    saveSurvey();
    const pathIds = new Set(surveyPaths.map((p) => p.id));
    const pathAdditions = importedPaths.filter((p) => !pathIds.has(p.id));
    surveyPaths.push(...pathAdditions);
    saveSurveyPaths();
    refreshSurveyPathLayer();
    refreshSurveyLayer();
    updateCounts();
    if (listBox.classList.contains("saved-places--open")) renderSurveyList();
    if (!silent) {
      toast(`Imported ${additions.length} place${additions.length === 1 ? "" : "s"}; skipped ${imported.length - additions.length} duplicate${imported.length - additions.length === 1 ? "" : "s"}.`);
    }
  } catch (err) {
    if (silent) {
      console.warn("Bundled survey data could not be loaded:", err);
    } else {
      toast(err instanceof Error ? `Import failed: ${err.message}` : "Import failed: could not read GeoJSON.");
    }
  }
}

async function loadBundledSurvey(): Promise<void> {
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch("/unilorin_survey_2026-12-10.geojson");
      if (!response.ok) throw new Error(`Survey file: HTTP ${response.status}`);
      const file = new File([await response.blob()], "unilorin_survey_2026-12-10.geojson", {
        type: "application/geo+json",
      });
      await importSurveyFile(file, true);
      return;
    } catch (err) {
      lastError = err;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 800)); // transient dev-server/network hiccup: retry once
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Bundled survey failed to load.");
}

// --- survey UI -------------------------------------------------------------------

function mk<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = ""
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text) el.textContent = text;
  return el;
}

const dock = mk("div", "survey-dock");

const panel = mk("div", "survey-panel");
const hint = mk(
  "div",
  "survey-hint",
  "Tap the map where the place is (drag the green pin to adjust), or use your GPS."
);
const gpsBtn = mk("button", "button button--secondary", "Use my location");
gpsBtn.type = "button";
const spotText = mk("div", "survey-spot", "No spot chosen yet.");
const nameInput = mk("input", "form-field");
nameInput.placeholder = "Name (as written on the building, or what students call it)";
nameInput.maxLength = 120;
nameInput.setAttribute("aria-label", "Place name");
const catSelect = mk("select", "form-field");
catSelect.setAttribute("aria-label", "Category");
for (const c of SURVEY_CATEGORIES) {
  const o = mk("option", "", c.replace(/_/g, " "));
  o.value = c;
  catSelect.appendChild(o);
}
const aliasInput = mk("input", "form-field");
aliasInput.placeholder = "Other names students use (separate with commas)";
aliasInput.setAttribute("aria-label", "Other names");
const notesInput = mk("input", "form-field");
notesInput.placeholder = "Notes (optional): floors, what is inside, etc.";
notesInput.setAttribute("aria-label", "Notes");
const photoInput = mk("input", "form-field");
photoInput.placeholder = "Photo URL (optional): https://… or /photos/…";
photoInput.setAttribute("aria-label", "Photo URL");
const pathModeRow = mk("label", "settings-row");
const pathModeText = mk("span", "", "This is a pedestrian path — tap the map to draw it");
const pathModeToggle = mk("input");
pathModeToggle.type = "checkbox";
pathModeToggle.setAttribute("aria-label", "Draw a pedestrian path");
pathModeRow.append(pathModeText, pathModeToggle);
let pathDraft: [number, number][] = [];
const panelTitleEl = mk("div", "survey-panel__title", "Add a place");
const btnRow = mk("div", "survey-actions");
const saveBtn = mk("button", "button button--primary", "Save place");
saveBtn.type = "button";
saveBtn.disabled = true;
const cancelBtn = mk("button", "button button--secondary", "Cancel");
cancelBtn.type = "button";
btnRow.append(saveBtn, cancelBtn);
const panelHeadRow = mk("div", "survey-panel__head");
const surveyBackBtn = mk("button", "button button--secondary button--small survey-back-btn");
surveyBackBtn.type = "button";
surveyBackBtn.setAttribute("aria-label", "Back from add a place (you will be asked before discarding unsaved changes)");
surveyBackBtn.innerHTML = `${UI_ICONS.back}<span>Back</span>`;
surveyBackBtn.addEventListener("click", () => requestCloseAdding());
panelHeadRow.append(surveyBackBtn, panelTitleEl);
panel.append(panelHeadRow, hint, gpsBtn, spotText, nameInput, catSelect, aliasInput, notesInput, photoInput, pathModeRow, btnRow);

const listBox = mk("div", "saved-places");

const barRow = mk("div", "survey-toolbar");
const addBtn = mk("button", "button button--primary", "+ Add place");
addBtn.type = "button";
const listBtn = mk("button", "button button--secondary", "My places (0)");
listBtn.type = "button";
const exportBtn = mk("button", "button button--secondary", "Export");
exportBtn.type = "button";
const importBtn = mk("button", "button button--secondary", "Import GeoJSON");
importBtn.type = "button";
const importInput = mk("input");
importInput.type = "file";
importInput.accept = ".geojson,.json,application/geo+json,application/json";
importInput.hidden = true;
barRow.append(addBtn, listBtn, exportBtn, importBtn, importInput);
dock.append(panel, listBox, barRow);
document.body.appendChild(dock);

/* ========================================================================
   APP SHELL — views, panels, directions, layers, explorer, status
   (All controls bind to the real map/data functions above; nothing here
   replaces the map engine, GeoJSON data, or survey/import flows.)
   ======================================================================== */
function markActiveView(view: ViewName | null): void {
  for (const [v, btn] of viewButtons) btn.classList.toggle("sidebar-link--active", v === view);
  for (const el of mobileNav.querySelectorAll<HTMLElement>(".mobile-nav__item")) {
    el.classList.toggle("mobile-nav__item--active", el.dataset.view === view);
  }
}
function closeSettingsUI(): void {
  settingsPanel.classList.remove("settings-panel--open");
  settingsCentre.hidden = true;
  settingsButton.setAttribute("aria-expanded", "false");
}
function closeTopPanels(): void {
  placesPanel.hidden = true;
  adminPanel.hidden = true;
  adminUsersPanel.hidden = true;
  directionsPanel.hidden = true;
  locationPanel.hidden = true;
  placeMarker.remove();
  closeSettingsUI();
  document.body.classList.remove("panel-open");
}

/* ========================================================================
   GLOBAL NAVIGATION SHELL — one history stack + one dismissal stack.
   Screens: main views, a selected place, the add/edit-place editor and
   the saved-places list are history entries (#/places, #/place/<id>,
   #/add, #/saved, …) so browser Back/Forward, on-screen back buttons,
   Escape and empty-map clicks all return to the previous screen with
   search queries, filters, directions inputs and map position intact.
   Transient layers (modal, search suggestions, welcome card, nav HUD)
   sit on a dismissal stack above screens: Escape / click-outside closes
   ONLY the topmost layer. The desktop sidebar and mobile-nav are
   persistent navigation, never dismissible by map/outside clicks.
   ======================================================================== */
type NavScreen =
  | { type: "view"; view: ViewName }
  | { type: "place"; id: string; view: ViewName }
  | { type: "add"; view: ViewName }
  | { type: "saved"; view: ViewName };
type NavHistState = { idx: number; screen: NavScreen };
let underlyingView: ViewName = "home";
let currentScreen: NavScreen = { type: "view", view: "home" };
let histIdx = 0;
let applyingHistory = false;
let bypassUnsavedGuard = false;
let pendingInitialScreen: NavScreen | null = null;
let suppressNextMapDismiss = false;

function screenFromHash(): NavScreen | null {
  const seg = location.hash.replace(/^#\//, "");
  if (!seg) return null;
  if (seg.startsWith("place/")) {
    const id = decodeURIComponent(seg.slice("place/".length));
    return id ? { type: "place", id, view: "home" } : null;
  }
  if (seg === "add") return { type: "add", view: "home" };
  if (seg === "saved") return { type: "saved", view: "home" };
  if (seg === "admin/users") return { type: "view", view: "admin-users" };
  if (seg === "admin/studio") return { type: "view", view: "studio" };
  const views: ViewName[] = ["home", "search", "layers", "directions", "places", "3d", "studio", "settings", "admin", "admin-users"];
  return views.includes(seg as ViewName) ? { type: "view", view: seg as ViewName } : null;
}
function screenUrl(screen: NavScreen): string {
  const seg = screen.type === "view" ? screen.view : screen.type === "place" ? `place/${encodeURIComponent(screen.id)}` : screen.type;
  return `${location.pathname}${location.search}#/${seg}`;
}
function pushScreen(screen: NavScreen, force = false): void {
  if (!force && JSON.stringify(screen) === JSON.stringify(currentScreen)) return;
  histIdx++;
  currentScreen = screen;
  history.pushState({ idx: histIdx, screen } as NavHistState, "", screenUrl(screen));
}
function historyBackOrFallback(): void {
  if (histIdx > 0 && !applyingHistory) { history.back(); return; }
  bypassUnsavedGuard = false;
  const home: NavScreen = { type: "view", view: "home" };
  histIdx = 0;
  history.replaceState({ idx: 0, screen: home } as NavHistState, "", screenUrl(home));
  renderScreen(home, "pop");
}
function navigateBack(): void {
  if (!bypassUnsavedGuard) {
    if (currentScreen.type === "add" && surveyDirty()) {
      confirmDiscardSurvey(() => { bypassUnsavedGuard = true; historyBackOrFallback(); });
      return;
    }
    if (studioOpenFlag && studioNeedsGuard()) {
      confirmStudioLeave(() => { bypassUnsavedGuard = true; historyBackOrFallback(); });
      return;
    }
  }
  historyBackOrFallback();
}
function renderView(view: ViewName): void {
  markActiveView(view);
  closeTopPanels();
  dismissWelcome();
  underlyingView = view;
  if (view !== "3d") explorerBar.hidden = true;
  if (view === "places" || view === "directions" || view === "settings" || view === "layers" || view === "admin" || view === "admin-users") {
    // Panels share the dock's corner — hide the survey toolbar so it cannot
    // peek out from behind the panel edge.
    document.body.classList.add("panel-open");
  }
  if (view === "home") return;
  if (view === "search") { input.focus(); filterSearch(input.value); return; }
  if (view === "places") { placesPanel.hidden = false; buildPlacesPanel(); return; }
  if (view === "directions") { directionsPanel.hidden = false; refreshPlaceDatalists(); return; }
  if (view === "layers" || view === "settings") {
    openSettingsCentre(view === "layers" ? "map" : "general");
    return;
  }
  if (view === "studio") { enterStudio(); return; }
  if (view === "admin") { adminPanel.hidden = false; void renderAdminOverview(); return; }
  if (view === "admin-users") { adminUsersPanel.hidden = false; void renderAdminUsers(); return; }
  if (view === "3d") {
    setBasemap(false);
    mapPreferences.buildings3d = true;
    mapPreferences.reducedDetail = false;
    mapPreferences.terrain = false;
    setTerrain(false);
    applyFootprintVisibility();
    saveMapPreferences();
    map.easeTo({ pitch: 55, duration: 600 });
    explorerBar.hidden = false;
    syncModeButtons();
    if (!applyingHistory) toast("3D Explorer — drag to rotate, scroll to zoom. Use the controls to adjust pitch and bearing.");
  }
}
function findPlaceByIdAll(id: string): Place | undefined {
  return [...places, ...surveyAsPlaces()].find((x) => x.properties.id === id);
}
function renderScreen(screen: NavScreen, source: "push" | "pop" | "init"): void {
  // Route guard (UX layer only — the backend enforces every endpoint):
  // restricted views are unavailable to this account in the current mode.
  if (screen.type === "view" && !canAccessView(screen.view)) {
    toast("That area is not available for your account.");
    screen = { type: "view", view: "home" };
  }
  const prev = currentScreen;
  applyingHistory = true;
  try {
    if (!(screen.type === "view" && screen.view === "studio") && studioOpenFlag) exitStudio();
    if (screen.type === "view") {
      renderView(screen.view);
    } else if (screen.type === "place") {
      renderView(screen.view);
      const pl = findPlaceByIdAll(screen.id);
      if (pl) showLocationDetails(pl);
    } else if (screen.type === "add") {
      renderView(screen.view);
      if (!adding) startAdding();
    } else if (screen.type === "saved") {
      renderView(screen.view);
      if (!listBox.classList.contains("saved-places--open")) openSavedListUI();
    }
    // Editors/lists are torn down only when leaving them via Back/Forward —
    // switching views with the nav buttons preserves an in-progress draft.
    if (source === "pop") {
      if (prev.type === "add" && screen.type !== "add") teardownAddingUI();
      if (prev.type === "saved" && screen.type !== "saved") closeSavedListUI();
    }
  } finally {
    applyingHistory = false;
  }
  currentScreen = screen;
}
function showView(view: ViewName, opts?: { push?: boolean }): void {
  if (opts?.push !== false && !applyingHistory) pushScreen({ type: "view", view });
  renderScreen({ type: "view", view }, opts?.push === false ? "pop" : "push");
}
window.addEventListener("popstate", (e) => {
  const st = e.state as NavHistState | null;
  const screen: NavScreen = st?.screen ?? screenFromHash() ?? { type: "view", view: "home" };
  if (typeof st?.idx === "number") histIdx = st.idx;
  const bypassed = bypassUnsavedGuard;
  bypassUnsavedGuard = false;
  if (!bypassed) {
    // Unsaved work: stay on the editor screen (re-push its entry) and ask.
    if (currentScreen.type === "add" && screen.type !== "add" && surveyDirty()) {
      pushScreen(currentScreen, true);
      confirmDiscardSurvey(() => { bypassUnsavedGuard = true; history.back(); });
      return;
    }
    if (studioOpenFlag && !(screen.type === "view" && screen.view === "studio") && studioNeedsGuard()) {
      pushScreen({ type: "view", view: "studio" }, true);
      confirmStudioLeave(() => { bypassUnsavedGuard = true; history.back(); });
      return;
    }
  }
  renderScreen(screen, "pop");
});
window.addEventListener("beforeunload", (e) => {
  if ((adding && surveyDirty()) || studioNeedsGuard()) {
    e.preventDefault();
    e.returnValue = "";
  }
});
(function initNavHistory(): void {
  const initial: NavScreen = screenFromHash() ?? { type: "view", view: "home" };
  currentScreen = initial;
  histIdx = 0;
  history.replaceState({ idx: 0, screen: initial } as NavHistState, "", screenUrl(initial));
  if (!(initial.type === "view" && initial.view === "home")) pendingInitialScreen = initial;
})();

/* --- Saved-places list as a history screen ------------------------------ */
function openSavedListUI(): void {
  listBox.classList.add("saved-places--open");
  renderSurveyList();
}
function closeSavedListUI(): void {
  listBox.classList.remove("saved-places--open");
}
function openSavedList(): void {
  if (listBox.classList.contains("saved-places--open")) return;
  openSavedListUI();
  if (!applyingHistory) pushScreen({ type: "saved", view: underlyingView });
}
function closeSavedList(): void {
  if (!listBox.classList.contains("saved-places--open")) return;
  closeSavedListUI();
  if (!applyingHistory && currentScreen.type === "saved") historyBackOrFallback();
}

/* --- Add/edit-place editor: dirty tracking + guarded close ---------------- */
let surveySnapshot = "";
function captureSurveyForm(): string {
  return JSON.stringify({
    n: nameInput.value, a: aliasInput.value, no: notesInput.value, p: photoInput.value,
    c: catSelect.value, pe: pending ? [pending.lng.toFixed(6), pending.lat.toFixed(6)] : null,
    pd: pathDraft, pm: pathModeToggle.checked,
  });
}
function surveyDirty(): boolean {
  return adding && captureSurveyForm() !== surveySnapshot;
}
function confirmDiscardSurvey(onDiscard: () => void): void {
  showModal({
    title: "Discard unsaved changes?",
    icon: "warn",
    body: "This place has unsaved changes. Save them, discard them, or cancel to keep editing — nothing is thrown away silently.",
    actions: [
      {
        label: saveBtn.disabled ? "Save place (needs name & spot)" : "Save place",
        kind: saveBtn.disabled ? "secondary" : "primary",
        onClick: () => {
          if (saveBtn.disabled) { toast("Add a name and tap the map to choose a spot first — or discard this draft."); return; }
          saveCurrent();
        },
      },
      { label: "Discard changes", kind: "danger", onClick: onDiscard },
    ],
  });
}
function requestCloseAdding(): void {
  if (!adding) return;
  if (surveyDirty()) { confirmDiscardSurvey(() => stopAdding()); return; }
  stopAdding();
}

/* --- Transient-layer dismissal (search suggestions) ----------------------- */
function searchResultsOpen(): boolean {
  return list.children.length > 0;
}
function closeSearchResults(): void {
  photonSeq++; // invalidate any in-flight Photon search so it cannot reopen the panel
  photonAbort?.abort();
  list.replaceChildren();
  input.setAttribute("aria-expanded", "false");
  hoverMarker.remove();
}
document.addEventListener("pointerdown", (e) => {
  const t = e.target;
  if (!(t instanceof Element)) return;
  if (t.closest(".modal-backdrop")) return; // the modal backdrop handles itself
  if (searchResultsOpen() && !t.closest(".search-panel")) {
    const onMap = Boolean(t.closest("#map"));
    closeSearchResults();
    // This tap already dismissed the suggestions — don't let the ensuing
    // map click also close the panel underneath in the same tap.
    if (onMap) {
      suppressNextMapDismiss = true;
      window.setTimeout(() => { suppressNextMapDismiss = false; }, 600);
    }
  }
});
/** Close ONLY the topmost dismissible layer. Returns true if handled. */
function dismissTopmost(): boolean {
  const communityOverlays = document.querySelectorAll<HTMLElement>(".community-overlay");
  const topCommunity = communityOverlays[communityOverlays.length - 1];
  if (topCommunity) { topCommunity.querySelector<HTMLElement>("[data-community-close]")?.click(); return true; }
  const backdrop = document.querySelector(".modal-backdrop");
  if (backdrop) { backdrop.remove(); return true; }
  if (searchResultsOpen()) { closeSearchResults(); input.blur(); return true; }
  if (studioPreview) { cancelStudioPreview(); return true; }
  if (buildingEditor) { closeBuildingEditor(); return true; }
  if (studioOpenFlag && draftPoints.length > 0) {
    draftPoints = [];
    clearDraftVisuals();
    setStudioTool("select");
    return true;
  }
  if (studioOpenFlag) { requestExitStudio(); return true; }
  if (adding) { requestCloseAdding(); return true; }
  if (navState && !navHud.hidden) { cancelNavigation(); return true; }
  if (currentScreen.type === "place" || currentScreen.type === "saved") { navigateBack(); return true; }
  if (currentScreen.type === "view" && currentScreen.view !== "home" && currentScreen.view !== "search") { navigateBack(); return true; }
  if (!welcomeCard.hidden) { dismissWelcome(); return true; }
  if (currentScreen.type === "view" && currentScreen.view === "search" && document.activeElement === input) { input.blur(); return true; }
  return false;
}
/** Empty-map click: close the top screen (place/details/list/view), never
 *  the persistent sidebar/mobile-nav, and never while drawing in Studio
 *  or picking a spot in the survey editor (those map clicks mean drawing). */
function dismissForEmptyMapClick(): void {
  if (currentScreen.type === "place" || currentScreen.type === "saved") { navigateBack(); return; }
  if (currentScreen.type === "view" && (currentScreen.view === "places" || currentScreen.view === "directions" || currentScreen.view === "settings" || currentScreen.view === "layers")) {
    navigateBack();
    return;
  }
  if (!welcomeCard.hidden) dismissWelcome();
}

/* --- Modal / dialogs ---------------------------------------------------- */
type ModalAction = { label: string; kind?: "primary" | "secondary" | "danger"; onClick?: () => void };
function showModal(opts: { title: string; body: string; icon?: "info" | "warn"; actions: ModalAction[] }): void {
  document.querySelector(".modal-backdrop")?.remove();
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-label", opts.title);
  const card = document.createElement("div");
  card.className = "modal-card";
  const head = document.createElement("div");
  head.className = "modal-card__head";
  const iconSpan = document.createElement("span");
  iconSpan.className = `modal-card__icon${opts.icon === "warn" ? " modal-card__icon--warn" : ""}`;
  iconSpan.innerHTML = opts.icon === "warn" ? UI_ICONS.alert : UI_ICONS.info;
  const title = document.createElement("div");
  title.className = "modal-card__title";
  title.textContent = opts.title;
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "modal-card__close";
  closeBtn.setAttribute("aria-label", "Close dialog");
  closeBtn.innerHTML = UI_ICONS.x;
  const dismiss = () => backdrop.remove();
  closeBtn.addEventListener("click", dismiss);
  head.append(iconSpan, title, closeBtn);
  const body = document.createElement("div");
  body.className = "modal-card__body";
  body.textContent = opts.body;
  const actionsEl = document.createElement("div");
  actionsEl.className = "modal-card__actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "button button--secondary";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", dismiss);
  actionsEl.appendChild(cancel);
  for (const a of opts.actions) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `button ${a.kind === "secondary" ? "button--secondary" : a.kind === "danger" ? "button--danger" : "button--primary"}`;
    b.textContent = a.label;
    b.addEventListener("click", () => { dismiss(); a.onClick?.(); });
    actionsEl.appendChild(b);
  }
  card.append(head, body, actionsEl);
  backdrop.appendChild(card);
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) dismiss(); });
  document.body.appendChild(backdrop);
  cancel.focus();
}
/* --- Generic panel factory ---------------------------------------------- */
function makePanel(title: string, subtitle: string, onClose: () => void): { panel: HTMLElement; body: HTMLElement; footer: HTMLElement } {
  const panel = document.createElement("section");
  panel.className = "app-panel";
  panel.hidden = true;
  panel.setAttribute("aria-label", title);
  const header = document.createElement("div");
  header.className = "app-panel__header";
  const headText = document.createElement("div");
  const t = document.createElement("div");
  t.className = "app-panel__title";
  t.textContent = title;
  const s = document.createElement("div");
  s.className = "app-panel__subtitle";
  s.textContent = subtitle;
  headText.append(t, s);
  const back = document.createElement("button");
  back.type = "button";
  back.className = "back-btn app-panel__back";
  back.setAttribute("aria-label", `Back from ${title}`);
  back.innerHTML = UI_ICONS.back;
  back.addEventListener("click", onClose);
  const close = document.createElement("button");
  close.type = "button";
  close.className = "app-panel__close";
  close.setAttribute("aria-label", `Close ${title}`);
  close.innerHTML = UI_ICONS.x;
  close.addEventListener("click", onClose);
  header.append(back, headText, close);
  const body = document.createElement("div");
  body.className = "app-panel__body";
  const footer = document.createElement("div");
  footer.className = "app-panel__footer";
  panel.append(header, body, footer);
  document.body.appendChild(panel);
  return { panel, body, footer };
}

/* --- Places directory ---------------------------------------------------- */
const placesPanelParts = makePanel("Places", "Campus directory — surveyed places", () => navigateBack());
const placesPanel = placesPanelParts.panel;

/* --- Administrator experience: overview dashboard + user management -------
   Rendered only for administrator accounts (server RBAC is authoritative;
   these calls return 403 for anyone else and the panels say so). */
const adminPanelParts = makePanel("Admin Overview", "Platform status, data and pending moderation", () => navigateBack());
const adminPanel = adminPanelParts.panel;
const adminUsersPanelParts = makePanel("User Management", "Accounts and roles — changes apply immediately", () => navigateBack());
const adminUsersPanel = adminUsersPanelParts.panel;

type AdminStats = {
  users?: { total?: number; administrators?: number; editors?: number; reviewers?: number; viewers?: number };
  features?: { total?: number; published?: number; drafts?: number; places?: number; buildings?: number; roads?: number; paths?: number };
  moderation?: { pendingSubmissions?: number; pendingReviews?: number; pendingReports?: number; pendingMedia?: number };
  integrations?: { connected?: number };
  recentAudit?: Array<{ actor_email?: string | null; action?: string; detail?: string | null; created_at?: string }>;
};

function adminCard(label: string, value: string | number): HTMLDivElement {
  const card = document.createElement("div");
  card.className = "admin-card";
  const v = document.createElement("div");
  v.className = "admin-card__value";
  v.textContent = String(value);
  const l = document.createElement("div");
  l.className = "admin-card__label";
  l.textContent = label;
  card.append(v, l);
  return card;
}

async function renderAdminOverview(): Promise<void> {
  const body = adminPanelParts.body;
  body.replaceChildren();
  const loading = document.createElement("div");
  loading.className = "admin-note";
  loading.textContent = "Loading platform statistics…";
  body.appendChild(loading);
  try {
    const res = await studioApiFetch("/api/admin/stats");
    if (!res.ok) throw new Error(res.status === 403 ? "Administrator access required." : `Failed to load statistics (HTTP ${res.status}).`);
    const s = (await res.json()) as AdminStats;
    body.replaceChildren();
    const grid = document.createElement("div");
    grid.className = "admin-grid";
    grid.append(
      adminCard("Registered users", s.users?.total ?? 0),
      adminCard("Administrators", s.users?.administrators ?? 0),
      adminCard("Campus places", s.features?.places ?? 0),
      adminCard("Buildings", s.features?.buildings ?? 0),
      adminCard("Roads & paths", (s.features?.roads ?? 0) + (s.features?.paths ?? 0)),
      adminCard("Published features", s.features?.published ?? 0),
      adminCard("Draft features", s.features?.drafts ?? 0),
      adminCard("Pending submissions", s.moderation?.pendingSubmissions ?? 0),
      adminCard("Pending reviews", s.moderation?.pendingReviews ?? 0),
      adminCard("Open reports", s.moderation?.pendingReports ?? 0),
      adminCard("Pending media", s.moderation?.pendingMedia ?? 0),
      adminCard("Integration connections", s.integrations?.connected ?? 0),
    );
    body.appendChild(grid);
    const navRow = document.createElement("div");
    navRow.className = "admin-nav-row";
    const mkNav = (label: string, view: ViewName): HTMLButtonElement => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "button button--secondary button--small";
      btn.textContent = label;
      btn.addEventListener("click", () => showView(view));
      return btn;
    };
    navRow.append(
      mkNav("Open Map Studio", "studio"),
      mkNav("Manage users", "admin-users"),
      mkNav("Review places", "places"),
      mkNav("Settings & integrations", "settings"),
    );
    body.appendChild(navRow);
    const recentTitle = document.createElement("div");
    recentTitle.className = "admin-section-title";
    recentTitle.textContent = "Recent activity";
    body.appendChild(recentTitle);
    const list = document.createElement("div");
    list.className = "admin-audit";
    for (const a of s.recentAudit ?? []) {
      const row = document.createElement("div");
      row.className = "admin-audit__row";
      const when = a.created_at ? new Date(a.created_at).toLocaleString() : "";
      row.textContent = `${when} · ${a.actor_email ?? "system"} · ${a.action ?? ""}${a.detail ? ` — ${a.detail}` : ""}`;
      list.appendChild(row);
    }
    if (!list.childElementCount) list.textContent = "No activity recorded yet.";
    body.appendChild(list);
  } catch (err) {
    body.replaceChildren();
    const note = document.createElement("div");
    note.className = "admin-note";
    note.textContent = err instanceof Error ? err.message : "Failed to load statistics.";
    body.appendChild(note);
  }
}

async function renderAdminUsers(): Promise<void> {
  const body = adminUsersPanelParts.body;
  body.replaceChildren();
  const loading = document.createElement("div");
  loading.className = "admin-note";
  loading.textContent = "Loading users…";
  body.appendChild(loading);
  try {
    const res = await studioApiFetch("/api/admin/users");
    if (!res.ok) throw new Error(res.status === 403 ? "Administrator access required." : `Failed to load users (HTTP ${res.status}).`);
    const data = (await res.json()) as { users?: Array<{ id: number; email: string; name?: string | null; role: string; created_at?: string }> };
    body.replaceChildren();
    const roles = ["viewer", "editor", "reviewer", "administrator"];
    for (const u of data.users ?? []) {
      const row = document.createElement("div");
      row.className = "admin-user-row";
      const who = document.createElement("span");
      who.className = "admin-user-row__who";
      who.textContent = `${u.email}${u.name ? ` (${u.name})` : ""}${serverUser && u.id === serverUser.id ? " — you" : ""}`;
      const sel = document.createElement("select");
      sel.className = "admin-user-row__role";
      sel.setAttribute("aria-label", `Role for ${u.email}`);
      for (const r of roles) {
        const opt = document.createElement("option");
        opt.value = r;
        opt.textContent = r;
        if (r === u.role) opt.selected = true;
        sel.appendChild(opt);
      }
      if (serverUser && u.id === serverUser.id) sel.disabled = true;
      sel.addEventListener("change", () => {
        void (async () => {
          const patch = await studioApiFetch(`/api/admin/users/${u.id}/role`, {
            method: "PATCH",
            body: JSON.stringify({ role: sel.value }),
          });
          if (!patch.ok) {
            const d = (await patch.json().catch(() => null)) as { error?: string } | null;
            toast(d?.error || `Role update failed (HTTP ${patch.status}).`);
            sel.value = u.role;
            return;
          }
          toast(`${u.email} is now ${sel.value}.`);
          u.role = sel.value;
        })();
      });
      row.append(who, sel);
      body.appendChild(row);
    }
    if (!body.childElementCount) body.textContent = "No users yet.";
  } catch (err) {
    body.replaceChildren();
    const note = document.createElement("div");
    note.className = "admin-note";
    note.textContent = err instanceof Error ? err.message : "Failed to load users.";
    body.appendChild(note);
  }
}
const placesFilterInput = document.createElement("input");
placesFilterInput.type = "text";
placesFilterInput.className = "form-field places-filter";
placesFilterInput.placeholder = "Filter places…";
placesFilterInput.setAttribute("aria-label", "Filter places");
placesFilterInput.addEventListener("input", () => { placesPage = 0; buildPlacesPanel(); });
placesPanelParts.body.appendChild(placesFilterInput);
const osmFetchBtn = document.createElement("button");
osmFetchBtn.type = "button";
osmFetchBtn.className = "button button--secondary button--small button--block";
osmFetchBtn.textContent = "Load latest places from OpenStreetMap";
osmFetchBtn.style.marginBottom = "var(--space-2)";
osmFetchBtn.addEventListener("click", async () => {
  osmFetchBtn.disabled = true;
  osmFetchBtn.textContent = "Fetching campus data from OpenStreetMap…";
  try {
    const list = await fetchOsmPlacesWithFallback();
    saveOsmCache(list);
    const added = mergeOsmPlaces(list);
    toast(added > 0
      ? `Added ${added} new place${added === 1 ? "" : "s"} from OpenStreetMap.`
      : "OpenStreetMap is already up to date — no new places found.");
  } catch {
    toast("Could not fetch OpenStreetMap data. Check your connection and try again.");
  } finally {
    osmFetchBtn.disabled = false;
    osmFetchBtn.textContent = "Load latest places from OpenStreetMap";
  }
});
placesPanelParts.body.append(osmFetchBtn, mk("div", "survey-hint", "Adds named OpenStreetMap places not yet in the campus dataset (e.g. lecture theatres, eateries, bus stops). Surveyed places are never overwritten."));
const addPlaceBtn = mk("button", "button button--primary button--block", "Add a Place");
addPlaceBtn.type = "button";
addPlaceBtn.addEventListener("click", () => openAddPlaceWizard());
const myContributionsBtn = mk("button", "button button--secondary", "My contributions");
myContributionsBtn.type = "button";
myContributionsBtn.addEventListener("click", () => openMyContributions());
const moderationQueueBtn = mk("button", "button button--secondary", "Moderation queue");
moderationQueueBtn.type = "button";
moderationQueueBtn.addEventListener("click", () => openModerationQueue());
const placesCommunityRow = mk("div", "places-community-row");
placesCommunityRow.append(myContributionsBtn, moderationQueueBtn);
placesPanelParts.body.append(addPlaceBtn, placesCommunityRow);
placesPanelParts.body.append(mk("div", "survey-hint", "Community submissions, photos, reviews and corrections are moderated before they are published on the map."));
const placesListEl = document.createElement("div");
placesPanelParts.body.appendChild(placesListEl);
const placesPagerEl = document.createElement("div");
placesPagerEl.className = "places-pager";
placesPanelParts.footer.appendChild(placesPagerEl);
let placesPage = 0;
const PLACES_PAGE_SIZE = 8;
function buildPlacesPanel(): void {
  const q = placesFilterInput.value.trim().toLowerCase();
  const all = [...places.filter((p) => p.properties.searchable !== false), ...surveyAsPlaces()]
    .filter((p) => q === "" || scorePlace(p, placesFilterInput.value) > 0);
  const center: [number, number] = userLocation ?? [map.getCenter().lng, map.getCenter().lat];
  all.sort((a, b) => (scorePlace(b, placesFilterInput.value) - scorePlace(a, placesFilterInput.value)) || (haversineM(center, [a.properties.centroid_lng, a.properties.centroid_lat]) - haversineM(center, [b.properties.centroid_lng, b.properties.centroid_lat])));
  const pageCount = Math.max(1, Math.ceil(all.length / PLACES_PAGE_SIZE));
  placesPage = Math.min(placesPage, pageCount - 1);
  const pageItems = all.slice(placesPage * PLACES_PAGE_SIZE, (placesPage + 1) * PLACES_PAGE_SIZE);
  placesListEl.replaceChildren();
  if (all.length === 0) {
    placesListEl.innerHTML = `<div class="search-empty"><div class="search-empty__title">No places found</div><div>Try a different filter.</div></div>`;
  }
  let lastGroup = "";
  for (const pl of pageItems) {
    const group = categoryGroup(pl.properties.category);
    if (group !== lastGroup) {
      lastGroup = group;
      placesListEl.appendChild(mk("div", "panel-section-title", group));
    }
    const p = pl.properties;
    const row = document.createElement("div");
    row.className = "place-row";
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    row.innerHTML = `<span class="place-row__tile" style="background:${tileColorFor(p)}">${initialsOf(p.common_name)}</span>
      <span class="place-row__main"><span class="place-row__name"></span><span class="place-row__meta"></span></span>
      <span class="place-row__dist">${fmtDistance(haversineM(center, [p.centroid_lng, p.centroid_lat]))}</span>`;
    const nm = row.querySelector(".place-row__name");
    if (nm) nm.textContent = p.common_name;
    const mt = row.querySelector(".place-row__meta");
    if (mt) mt.textContent = `${categoryLabel(p.category)}${p.levels ? ` · ${p.levels} floor${p.levels > 1 ? "s" : ""}` : ""}`;
    const pick = () => selectPlace(pl);
    row.addEventListener("click", pick);
    row.addEventListener("keydown", (e) => { if (e.key === "Enter") pick(); });
    placesListEl.appendChild(row);
  }
  placesPagerEl.replaceChildren();
  const prev = document.createElement("button");
  prev.type = "button";
  prev.className = "places-pager__btn";
  prev.innerHTML = UI_ICONS.chevronL;
  prev.disabled = placesPage === 0;
  prev.setAttribute("aria-label", "Previous page");
  prev.addEventListener("click", () => { placesPage--; buildPlacesPanel(); });
  placesPagerEl.appendChild(prev);
  for (let i = 0; i < pageCount; i++) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `places-pager__btn${i === placesPage ? " places-pager__btn--active" : ""}`;
    b.textContent = String(i + 1);
    b.addEventListener("click", () => { placesPage = i; buildPlacesPanel(); });
    placesPagerEl.appendChild(b);
  }
  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "places-pager__btn";
  nextBtn.innerHTML = UI_ICONS.chevronR;
  nextBtn.disabled = placesPage >= pageCount - 1;
  nextBtn.setAttribute("aria-label", "Next page");
  nextBtn.addEventListener("click", () => { placesPage++; buildPlacesPanel(); });
  placesPagerEl.appendChild(nextBtn);
}

/* --- OpenStreetMap ingestion (supplementary places source) ------------------------------------------------
   Why places went missing: places.geojson is a one-off snapshot (66 places),
   7 records are searchable=false, labels only appear from zoom 15, and nothing
   ever refreshed the snapshot — so newer OSM edits (e.g. ELH, NELT 1/2) never
   appeared. Overpass mirrors are unusable from many networks (banned/
   whitelist/403 in testing), so we ingest via the plain OSM API map call for
   the campus bounding box, dedupe against surveyed data, and cache locally.
   Existing surveyed places are never overwritten. Esri is imagery-only and
   provides no place data here, so nothing is taken from Esri. --- */
const OSM_CACHE_KEY = "unilorin-osm-places-v1";
const OSM_BBOX = "4.63,8.45,4.71,8.52"; // minLng,minLat,maxLng,maxLat around UNILORIN main campus
function osmCategory(tags: Record<string, string>, rawName = ""): string | null {
  const a = tags.amenity ?? "", b = tags.building ?? "", s = tags.shop ?? "", t = tags.tourism ?? "", l = tags.leisure ?? "", h = tags.highway ?? "";
  if (a === "restaurant" || a === "fast_food" || a === "food_court") return "restaurant";
  if (a === "cafe") return "cafe";
  if (a === "bank") return "bank";
  if (a === "atm") return "atm";
  if (a === "hospital" || a === "clinic" || a === "doctors" || a === "pharmacy" || tags.healthcare) return "health";
  if (a === "place_of_worship" || b === "church" || b === "mosque" || b === "cathedral" || b === "chapel" || b === "temple") return "worship";
  if (a === "parking") return "parking";
  if (a === "library") return "library";
  if (a === "theatre" || a === "cinema" || a === "auditorium") return "auditorium";
  if (a === "bus_station" || a === "taxi" || tags.public_transport === "station") return "transport";
  if (t === "hostel" || b === "hostel") return "hostel";
  if (b === "school" || b === "university" || b === "college" || a === "school" || a === "college") return a === "university" ? "faculty" : "academic_block";
  if (b === "hospital") return "health";
  if (l === "stadium" || l === "pitch" || l === "sports_centre") return "sports";
  if (l === "park" || l === "garden" || l === "nature_reserve") return "recreation";
  if (b === "office") return "administration";
  if (s || b === "retail" || b === "commercial" || a === "marketplace" || a === "fuel") return "commercial";
  if (a === "toilets") return "utility";
  if (a === "post_office" || a === "telephone") return "facility";
  if (h) return "road";
  if (b) return "facility";
  // Name-only features (e.g. ELH/NELT ways carry no building/amenity tags):
  // classify by strong name hints, otherwise skip rather than guessing.
  const n = normalizeText(rawName);
  if (/lecture|theatre|theater/.test(n)) return "lecture_hall";
  if (n.includes("hostel")) return "hostel";
  if (n.includes("library")) return "library";
  if (/mosque|church|chapel/.test(n)) return "worship";
  if (n.includes("park")) return "recreation";
  if (n.includes("bank")) return "bank";
  if (/restaurant|cafe|cafeteria|eatery/.test(n)) return "restaurant";
  return null;
}
async function fetchOsmPlaces(): Promise<Place[]> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 45000);
  try {
    const res = await fetch(`https://api.openstreetmap.org/api/0.6/map?bbox=${OSM_BBOX}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`OpenStreetMap API: HTTP ${res.status}`);
    const text = await res.text();
    const doc = new DOMParser().parseFromString(text, "text/xml");
    if (doc.querySelector("parsererror")) throw new Error("OpenStreetMap returned unreadable data.");
    const nodeCoords = new Map<string, [number, number]>();
    for (const node of Array.from(doc.getElementsByTagName("node"))) {
      const lat = Number(node.getAttribute("lat")), lon = Number(node.getAttribute("lon"));
      if (Number.isFinite(lat) && Number.isFinite(lon) && node.getAttribute("id")) nodeCoords.set(node.getAttribute("id")!, [lon, lat]);
    }
    const tagsOf = (el: Element): Record<string, string> => {
      const t: Record<string, string> = {};
      for (const tag of Array.from(el.getElementsByTagName("tag"))) {
        const k = tag.getAttribute("k"), v = tag.getAttribute("v");
        if (k && v !== null) t[k] = v;
      }
      return t;
    };
    const out: Place[] = [];
    for (const el of Array.from(doc.querySelectorAll("node, way"))) {
      const tags = tagsOf(el);
      const name = tags.name?.trim();
      const category = osmCategory(tags, name);
      if (!name || !category) continue;
      let coords: [number, number] | null = null;
      let geometry: Place["geometry"] = { type: "Point", coordinates: [0, 0] };
      if (el.tagName === "node") {
        const lat = Number(el.getAttribute("lat")), lon = Number(el.getAttribute("lon"));
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        coords = [lon, lat];
        geometry = { type: "Point", coordinates: coords };
      } else {
        const refs = Array.from(el.getElementsByTagName("nd")).map((nd) => nd.getAttribute("ref") ?? "").filter(Boolean);
        const pts = refs.map((r) => nodeCoords.get(r)).filter((c): c is [number, number] => Boolean(c));
        if (pts.length === 0) continue;
        const clng = pts.reduce((s, c) => s + c[0], 0) / pts.length;
        const clat = pts.reduce((s, c) => s + c[1], 0) / pts.length;
        coords = [clng, clat];
        const closed = refs.length >= 4 && refs[0] === refs[refs.length - 1];
        geometry = closed
          ? { type: "Polygon", coordinates: [pts] }
          : { type: "Point", coordinates: coords };
      }
      const levelsRaw = Number.parseInt(tags["building:levels"] ?? "", 10);
      const levels = Number.isFinite(levelsRaw) && levelsRaw > 0 ? levelsRaw : null;
      const aliases = ["alt_name", "name:en", "short_name", "official_name"]
        .map((k) => tags[k]?.trim())
        .filter((v): v is string => Boolean(v) && v !== name);
      out.push({
        type: "Feature",
        properties: {
          id: `osm-${el.tagName}-${el.getAttribute("id") ?? out.length}`,
          common_name: name,
          osm_name: tags["name:en"]?.trim() || name,
          aliases: [...new Set(aliases)],
          category,
          levels,
          status: "OSM",
          needs_review: false,
          review_note: null,
          searchable: true,
          centroid_lng: coords[0],
          centroid_lat: coords[1],
          height_est_m: levels ? levels * 3 : null,
          sources: ["OpenStreetMap"],
          updated_at: el.getAttribute("timestamp") ?? undefined,
        },
        geometry,
      });
    }
    return out;
  } finally {
    window.clearTimeout(timer);
  }
}
function osmDuplicateOf(p: Place): boolean {
  const norm = normalizeText(p.properties.common_name);
  const compact = norm.replace(/ /g, "");
  return places.some((e) => {
    const en = normalizeText(e.properties.common_name);
    if (en === norm || en.replace(/ /g, "") === compact) return true;
    const near = haversineM([p.properties.centroid_lng, p.properties.centroid_lat], [e.properties.centroid_lng, e.properties.centroid_lat]) < 120;
    return near && levenshtein(norm, en) <= 2;
  });
}
function mergeOsmPlaces(list: Place[]): number {
  let added = 0;
  for (const p of list) {
    if (places.some((e) => e.properties.id === p.properties.id)) continue;
    if (osmDuplicateOf(p)) continue;
    places.push(p);
    added++;
  }
  if (added > 0) {
    const src = map.getSource("places") as maplibregl.GeoJSONSource | undefined;
    src?.setData({ type: "FeatureCollection", features: places } as maplibregl.GeoJSONSourceSpecification["data"]);
    buildChipCategories();
    renderChips();
    refreshPlaceDatalists();
    renderQuickAccess();
    if (!placesPanel.hidden) buildPlacesPanel();
  }
  return added;
}
function saveOsmCache(list: Place[]): void {
  try { localStorage.setItem(OSM_CACHE_KEY, JSON.stringify({ at: Date.now(), places: list })); } catch { /* cache is optional */ }
}
function loadOsmCache(): Place[] | null {
  try {
    const raw = localStorage.getItem(OSM_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { at?: number; places?: Place[] };
    if (!Array.isArray(parsed.places)) return null;
    if (typeof parsed.at === "number" && Date.now() - parsed.at > 30 * 24 * 60 * 60 * 1000) return null; // stale after 30 days
    return parsed.places;
  } catch { return null; }
}
function mergeCachedOsmPlaces(): void {
  const cached = loadOsmCache();
  if (cached && cached.length > 0) mergeOsmPlaces(cached);
}

/* --- Directions ---------------------------------------------------------- */
const directionsPanelParts = makePanel("Directions", "Route across campus", () => navigateBack());
const directionsPanel = directionsPanelParts.panel;
directionsPanelParts.footer.hidden = true;
const dirOriginInput = document.createElement("input");
dirOriginInput.className = "form-field";
dirOriginInput.placeholder = "Your location";
dirOriginInput.setAttribute("aria-label", "Starting location");
dirOriginInput.setAttribute("list", "placeOptions");
const dirDestInput = document.createElement("input");
dirDestInput.className = "form-field";
dirDestInput.placeholder = "Choose destination";
dirDestInput.setAttribute("aria-label", "Destination");
dirDestInput.setAttribute("list", "placeOptions");
const placeDatalist = document.createElement("datalist");
placeDatalist.id = "placeOptions";
document.body.appendChild(placeDatalist);
function refreshPlaceDatalists(): void {
  placeDatalist.replaceChildren();
  for (const p of [...places, ...surveyAsPlaces()]) {
    const opt = document.createElement("option");
    opt.value = p.properties.common_name;
    opt.label = categoryLabel(p.properties.category);
    placeDatalist.appendChild(opt);
  }
}
function findPlaceByName(name: string): Place | undefined {
  const q = normalizeText(name);
  if (!q) return undefined;
  const pool = [...places, ...surveyAsPlaces()];
  const exact = pool.find((p) => normalizeText(p.properties.common_name) === q || normalizeText(p.properties.osm_name || "") === q);
  if (exact) return exact;
  // Best scored match (tolerates typos/abbreviations typed into directions)
  let best: Place | undefined;
  let bestScore = 49;
  for (const p of pool) {
    const s = scorePlace(p, name);
    if (s > bestScore) { bestScore = s; best = p; }
  }
  return best;
}
const dirInputsWrap = document.createElement("div");
dirInputsWrap.className = "dir-route-inputs";
function dirField(inputEl: HTMLInputElement, dotClass: string, placeholder: string): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "dir-field";
  const dot = document.createElement("span");
  dot.className = `dir-field__dot ${dotClass}`;
  inputEl.placeholder = placeholder;
  wrap.append(dot, inputEl);
  return wrap;
}
const dirSwapBtn = document.createElement("button");
dirSwapBtn.type = "button";
dirSwapBtn.className = "dir-swap";
dirSwapBtn.innerHTML = UI_ICONS.swap;
dirSwapBtn.setAttribute("aria-label", "Swap origin and destination");
dirSwapBtn.addEventListener("click", () => {
  const tmp = dirOriginInput.value;
  dirOriginInput.value = dirDestInput.value;
  dirDestInput.value = tmp;
});
dirInputsWrap.append(dirField(dirOriginInput, "dir-field__dot--origin", "Your location"), dirSwapBtn, dirField(dirDestInput, "dir-field__dot--dest", "Choose destination"));
const dirModeWrap = document.createElement("div");
dirModeWrap.className = "segmented";
let dirMode: "foot" | "car" = appSettings.navPreferredMode;
const modeButtons: Record<string, HTMLButtonElement> = {};
for (const [mode, icon, label] of [["foot", UI_ICONS.walk, "Walk"], ["car", UI_ICONS.car, "Drive"]] as const) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `segmented__btn${mode === dirMode ? " segmented__btn--active" : ""}`;
  b.innerHTML = `${icon}<span>${label}</span>`;
  b.addEventListener("click", () => {
    dirMode = mode;
    for (const el of Object.values(modeButtons)) el.classList.remove("segmented__btn--active");
    b.classList.add("segmented__btn--active");
    if (dirDestInput.value.trim()) void computeRoute();
  });
  modeButtons[mode] = b;
  dirModeWrap.appendChild(b);
}
const dirUseLocationBtn = document.createElement("button");
dirUseLocationBtn.type = "button";
dirUseLocationBtn.className = "button button--secondary button--small button--block";
dirUseLocationBtn.innerHTML = `${UI_ICONS.locate}<span>Use my location as starting point</span>`;
dirUseLocationBtn.addEventListener("click", () => {
  requestUserLocation((coords) => {
    userLocation = coords;
    dirOriginInput.value = "Your location";
    userMarker.setLngLat(coords).addTo(map);
    if (dirDestInput.value.trim()) void computeRoute();
  });
});
const dirResultsEl = document.createElement("div");
directionsPanelParts.body.append(dirInputsWrap, dirModeWrap, mk("div", "panel-section-title", "Route"), dirUseLocationBtn, dirResultsEl);
const dirGoBtn = document.createElement("button");
dirGoBtn.type = "button";
dirGoBtn.className = "button button--primary button--block";
dirGoBtn.textContent = "Get directions";
dirGoBtn.dataset.mode = "route";
function resetDirGoBtn(): void {
  dirGoBtn.dataset.mode = "route";
  dirGoBtn.textContent = "Get directions";
}
dirGoBtn.addEventListener("click", () => {
  if (dirGoBtn.dataset.mode === "start") startNativeNavigation();
  else void computeRoute();
});
dirDestInput.addEventListener("input", resetDirGoBtn);
dirOriginInput.addEventListener("input", resetDirGoBtn);
dirDestInput.addEventListener("keydown", (e) => { if (e.key === "Enter") void computeRoute(); });
directionsPanelParts.footer.hidden = false;
directionsPanelParts.footer.appendChild(dirGoBtn);

type OsrmStep = { name?: string; distance?: number; modifier?: string; maneuver?: { type?: string; modifier?: string } };
type OsrmRoute = { distance: number; duration: number; summary?: string; geometry?: { coordinates: [number, number][] }; legs?: Array<{ steps?: OsrmStep[] }> };
let activeDestCoords: [number, number] | null = null;
let activeOriginCoords: [number, number] | null = null;
function openDirectionsForSelected(): void {
  if (!selectedPlace) return;
  showView("directions");
  dirDestInput.value = selectedPlace.properties.common_name;
  if (!dirOriginInput.value.trim()) dirOriginInput.value = userLocation ? "Your location" : "";
  void computeRoute();
}
function resolvePoint(text: string, isOrigin: boolean): [number, number] | null {
  const t = text.trim();
  if (!t || /your location/i.test(t)) return isOrigin ? (userLocation ?? CAMPUS_CENTER) : null;
  const found = findPlaceByName(t);
  if (found) return [found.properties.centroid_lng, found.properties.centroid_lat];
  const m = t.match(/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/);
  if (m) return [Number(m[2]), Number(m[1])]; // "lat, lng" text -> [lng, lat]
  return isOrigin ? CAMPUS_CENTER : null;
}
function ensureRouteLayers(): void {
  if (!map.getSource("route")) map.addSource("route", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  if (!map.getLayer("route-casing")) {
    map.addLayer({ id: "route-casing", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#0b0b12", "line-width": 9, "line-opacity": 0.55 } });
    map.addLayer({ id: "route-line", type: "line", source: "route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#4f8ff7", "line-width": 5 } });
    map.addLayer({ id: "route-line-alt", type: "line", source: "route", filter: ["==", ["get", "kind"], "alt"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#8a8f9e", "line-width": 3.5, "line-dasharray": [2, 2], "line-opacity": 0.8 } });
  }
}
function drawRoutes(routes: OsrmRoute[], activeIndex: number): void {
  ensureRouteLayers();
  const features = routes.map((r, i) => ({
    type: "Feature" as const,
    properties: { kind: i === activeIndex ? "main" : "alt" },
    geometry: { type: "LineString" as const, coordinates: r.geometry?.coordinates ?? [] },
  })).filter((f) => f.geometry.coordinates.length > 1);
  (map.getSource("route") as maplibregl.GeoJSONSource).setData({ type: "FeatureCollection", features: features as never });
  const active = routes[activeIndex]?.geometry?.coordinates;
  if (active && active.length > 1) {
    const bounds = active.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(active[0], active[0]));
    map.fitBounds(bounds, { padding: { top: 90, bottom: 90, left: 300, right: 420 }, duration: 800 });
  }
}
function instructionText(step: OsrmStep): string {
  const mod = step.maneuver?.modifier ?? step.modifier ?? "";
  const road = step.name && step.name.trim() ? ` onto ${step.name.trim()}` : "";
  if (step.maneuver?.type === "depart") return `Head${road || " out"}`;
  if (step.maneuver?.type === "arrive") return "Arrive at your destination";
  if (mod.includes("left")) return `Turn left${road || ""}`;
  if (mod.includes("right")) return `Turn right${road || ""}`;
  if (mod.includes("uturn")) return `Make a U-turn${road || ""}`;
  if (step.maneuver?.type === "continue") return `Continue${road || " straight"}`;
  return `Continue${road || " straight"}`;
}
/**
 * Fetch routes from OSRM (OpenStreetMap data). Primary: the OSRM demo server
 * with proper foot/car profiles. Fallback: the project-osrm demo server,
 * which only carries the driving profile — for walking we then recompute
 * duration at walking pace and flag it so the UI can say so honestly.
 * Throws when no route can be obtained (caller falls back gracefully).
 */
async function fetchOsrmRoutes(origin: [number, number], dest: [number, number], mode: "foot" | "car"): Promise<{ routes: OsrmRoute[]; walkingPaceFallback: boolean }> {
  const profile = mode === "foot" ? "routed-foot" : "routed-car";
  const coordsParam = `${origin[0]},${origin[1]};${dest[0]},${dest[1]}`;
  const query = `overview=full&geometries=geojson&alternatives=${appSettings.navAlternatives}&steps=true`;
  // Optional self-hosted OSRM instances (set VITE_OSRM_FOOT_URL /
  // VITE_OSRM_CAR_URL to e.g. http://localhost:5000) are tried first;
  // the public demo servers remain as fallback.
  const selfHostedBase = (mode === "foot" ? import.meta.env.VITE_OSRM_FOOT_URL : import.meta.env.VITE_OSRM_CAR_URL) as string | undefined;
  const endpoints: Array<{ url: string; walkingPace: boolean }> = [];
  if (selfHostedBase) {
    endpoints.push({ url: `${selfHostedBase.replace(/\/$/, "")}/route/v1/${mode === "foot" ? "foot" : "driving"}/${coordsParam}?${query}`, walkingPace: false });
  }
  endpoints.push(
    { url: `https://routing.openstreetmap.org/${profile}/route/v1/${coordsParam}?${query}`, walkingPace: false },
    { url: `https://router.project-osrm.org/route/v1/driving/${coordsParam}?${query}`, walkingPace: mode === "foot" },
  );
  let lastError: unknown = null;
  for (const ep of endpoints) {
    try {
      const res = await fetch(ep.url);
      if (!res.ok) throw new Error(`Routing service: HTTP ${res.status}`);
      const data = (await res.json()) as { routes?: OsrmRoute[]; message?: string };
      if (!data.routes || data.routes.length === 0) throw new Error(data.message ?? "No route returned.");
      const routes = ep.walkingPace
        ? data.routes.map((r) => ({ ...r, duration: r.distance / 1.4 }))
        : data.routes;
      return { routes, walkingPaceFallback: ep.walkingPace };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Routing failed.");
}
async function computeRoute(): Promise<void> {
  const destPlace = findPlaceByName(dirDestInput.value);
  const originPlace = findPlaceByName(dirOriginInput.value);
  const dest: [number, number] | null = destPlace ? [destPlace.properties.centroid_lng, destPlace.properties.centroid_lat] : resolvePoint(dirDestInput.value, false);
  if (!dest) {
    dirResultsEl.innerHTML = `<div class="search-empty"><div class="search-empty__title">Choose a destination</div><div>Pick a campus place from the suggestions, or tap a place on the map and use Directions.</div></div>`;
    dirDestInput.focus();
    return;
  }
  const origin: [number, number] = originPlace ? [originPlace.properties.centroid_lng, originPlace.properties.centroid_lat] : (resolvePoint(dirOriginInput.value, true) ?? CAMPUS_CENTER);
  activeDestCoords = dest;
  activeOriginCoords = origin;
  dirResultsEl.replaceChildren();
  const loading = mk("div", "dir-loading");
  loading.innerHTML = `<span class="spinner"></span><span>Finding routes…</span>`;
  dirResultsEl.appendChild(loading);
  try {
    const { routes, walkingPaceFallback } = await fetchOsrmRoutes(origin, dest, dirMode);
    lastRoutes = routes;
    activeRouteIndex = 0;
    if (walkingPaceFallback) {
      dirResultsEl.appendChild(mk("div", "survey-hint", "Walking profile unavailable — duration estimated from the road route at walking pace."));
    }
    dirResultsEl.replaceChildren();
    routes.slice(0, 3).forEach((route, i) => {
      const card = document.createElement("button");
      card.type = "button";
      card.className = `route-card${i === 0 ? " route-card--active" : ""}`;
      card.innerHTML = `<span class="route-card__main"><span class="route-card__time">${fmtDuration(route.duration)}</span><span class="route-card__meta"></span></span>${i === 0 ? `<span class="route-card__tag">Fastest</span>` : ""}`;
      const meta = card.querySelector(".route-card__meta");
      if (meta) meta.textContent = `${fmtRouteDistance(route.distance)}${route.summary ? ` · via ${route.summary}` : ""}`;
      card.addEventListener("click", () => {
        activeRouteIndex = i;
        dirResultsEl.querySelectorAll(".route-card").forEach((el, j) => el.classList.toggle("route-card--active", j === i));
        drawRoutes(routes, i);
        renderSteps(routes[i]);
      });
      dirResultsEl.appendChild(card);
    });
    const stepsWrap = document.createElement("div");
    stepsWrap.id = "routeSteps";
    dirResultsEl.appendChild(stepsWrap);
    const renderSteps = (route: OsrmRoute) => {
      stepsWrap.replaceChildren();
      const stepsHead = mk("div", "panel-subhead");
      const stepsBack = mk("button", "back-btn");
      stepsBack.type = "button";
      stepsBack.setAttribute("aria-label", "Back to route options");
      stepsBack.innerHTML = UI_ICONS.back;
      stepsBack.addEventListener("click", () => {
        stepsWrap.replaceChildren();
        clearRouteLayer();
        resetDirGoBtn();
        dirDestInput.focus();
      });
      stepsHead.append(stepsBack, mk("div", "panel-section-title", "Turn by turn"));
      stepsWrap.appendChild(stepsHead);
      const ol = document.createElement("ol");
      ol.className = "steps-list";
      for (const leg of route.legs ?? []) {
        for (const step of leg.steps ?? []) {
          if (!step.maneuver && !step.name) continue;
          const li = document.createElement("li");
          li.className = "steps-list__item";
          const txt = document.createElement("span");
          txt.textContent = instructionText(step);
          const dist = document.createElement("span");
          dist.className = "steps-list__dist";
          dist.textContent = step.distance ? fmtRouteDistance(step.distance) : "";
          li.append(txt, dist);
          ol.appendChild(li);
        }
      }
      if (ol.children.length === 0) ol.innerHTML = `<li class="steps-list__item">Straight route to your destination.</li>`;
      stepsWrap.appendChild(ol);
      const startBtn = document.createElement("button");
      startBtn.type = "button";
      startBtn.className = "button button--primary button--block";
      startBtn.style.marginTop = "var(--space-3)";
      startBtn.innerHTML = `${UI_ICONS.directions}<span>Start navigation</span>`;
      startBtn.addEventListener("click", () => startNativeNavigation());
      stepsWrap.appendChild(startBtn);
    };
    drawRoutes(routes, 0);
    renderSteps(routes[0]);
    dirGoBtn.dataset.mode = "start";
    dirGoBtn.textContent = "Start navigation";
  } catch (err) {
    lastRoutes = [];
    activeRouteIndex = 0;
    resetDirGoBtn();
    dirResultsEl.innerHTML = `<div class="search-empty"><div class="search-empty__title">No route available</div><div>${err instanceof Error ? err.message : "Routing failed."} Check your connection and try again.</div></div>`;
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "button button--secondary button--small";
    retry.textContent = "Try again";
    retry.addEventListener("click", () => void computeRoute());
    dirResultsEl.querySelector(".search-empty")?.appendChild(retry);
    // Straight-line fallback so the destination is still visible on the map.
    drawRoutes([{ distance: haversineM(origin, dest), duration: dirMode === "foot" ? haversineM(origin, dest) / 1.4 : haversineM(origin, dest) / 8, geometry: { coordinates: [origin, dest] } }], 0);
  }
}
function requestUserLocation(onOk: (coords: [number, number]) => void): void {
  if (!("geolocation" in navigator)) { toast("This browser has no location support. Using campus centre."); onOk(CAMPUS_CENTER); return; }
  toast("Getting your location…");
  navigator.geolocation.getCurrentPosition(
    (pos) => onOk([pos.coords.longitude, pos.coords.latitude]),
    () => { toast("Location unavailable — using campus centre. Allow location or pick a starting place."); onOk(userLocation ?? CAMPUS_CENTER); },
    { enableHighAccuracy: appSettings.locationHighAccuracy, timeout: 15000, maximumAge: 30000 },
  );
}

/* ========================================================================
   NATIVE NAVIGATION ENGINE — fully internal, no external redirects.
   Live GPS watch → route projection (progress / remaining / ETA) →
   off-route detection + automatic reroute → arrival. Without GPS
   permission it degrades honestly to a static route summary.
   ======================================================================== */
let lastRoutes: OsrmRoute[] = [];
let activeRouteIndex = 0;
type NavStepInfo = { instruction: string; atM: number };
type NavState = {
  route: OsrmRoute;
  coords: [number, number][];
  cumM: number[];
  totalM: number;
  steps: NavStepInfo[];
  dest: [number, number];
  destName: string;
  mode: "foot" | "car";
  travelledM: number;
  remainingM: number;
  paceMps: number;
  gpsLive: boolean;
  watchId: number | null;
  lastRerouteAt: number;
  rerouting: boolean;
  finished: boolean;
};
let navState: NavState | null = null;
let navFollow = true;

const navHud = document.createElement("section");
navHud.className = "nav-hud";
navHud.hidden = true;
navHud.setAttribute("aria-label", "Active navigation");
navHud.innerHTML = `
  <div class="nav-hud__head"><span class="nav-hud__badge">NAVIGATING</span><span class="nav-hud__dest" id="navHudDest"></span></div>
  <div class="nav-hud__instruction" id="navHudInstruction">Follow the route</div>
  <div class="nav-hud__stats">
    <div><span>Remaining</span><strong id="navHudRemaining">—</strong></div>
    <div><span>Journey time</span><strong id="navHudEta">—</strong></div>
    <div><span>Arrive by</span><strong id="navHudArrival">—</strong></div>
  </div>
  <div class="nav-hud__progress"><div class="nav-hud__progress-fill" id="navHudProgressFill"></div></div>
  <div class="nav-hud__note" id="navHudNote"></div>
  <div class="nav-hud__actions">
    <button type="button" class="button button--secondary button--small" id="navFollowBtn" aria-pressed="true">Follow: On</button>
    <button type="button" class="button button--secondary button--small" id="navCancelBtn">Cancel navigation</button>
    <button type="button" class="button button--primary button--small" id="navDoneBtn" hidden>Done</button>
  </div>`;
document.body.appendChild(navHud);
const navHudDest = navHud.querySelector<HTMLElement>("#navHudDest");
const navHudInstruction = navHud.querySelector<HTMLElement>("#navHudInstruction");
const navHudRemaining = navHud.querySelector<HTMLElement>("#navHudRemaining");
const navHudEta = navHud.querySelector<HTMLElement>("#navHudEta");
const navHudArrival = navHud.querySelector<HTMLElement>("#navHudArrival");
const navHudNote = navHud.querySelector<HTMLElement>("#navHudNote");
const navHudProgressFill = navHud.querySelector<HTMLElement>("#navHudProgressFill");
const navFollowBtn = navHud.querySelector<HTMLButtonElement>("#navFollowBtn");
const navCancelBtn = navHud.querySelector<HTMLButtonElement>("#navCancelBtn");
const navDoneBtn = navHud.querySelector<HTMLButtonElement>("#navDoneBtn");
navFollowBtn?.addEventListener("click", () => {
  navFollow = !navFollow;
  navFollowBtn.setAttribute("aria-pressed", String(navFollow));
  navFollowBtn.textContent = navFollow ? "Follow: On" : "Follow: Off";
});
navCancelBtn?.addEventListener("click", cancelNavigation);
navDoneBtn?.addEventListener("click", () => {
  clearRouteLayer();
  navHud.hidden = true;
  navState = null;
  resetDirGoBtn();
});

function buildNavSteps(route: OsrmRoute): NavStepInfo[] {
  const steps: NavStepInfo[] = [];
  let at = 0;
  for (const leg of route.legs ?? []) {
    for (const step of leg.steps ?? []) {
      steps.push({ instruction: instructionText(step), atM: at });
      at += step.distance ?? 0;
    }
  }
  if (steps.length === 0) steps.push({ instruction: "Follow the route to your destination", atM: 0 });
  return steps;
}
function routeCumulative(coords: [number, number][]): number[] {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) cum.push(cum[i - 1] + haversineM(coords[i - 1], coords[i]));
  return cum;
}
function projectOnRoute(pos: [number, number], coords: [number, number][], cum: number[]): { alongM: number; distM: number } {
  let bestDist = Infinity;
  let bestAlong = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    // Local equirectangular projection around the segment (accurate at campus scale)
    const kx = Math.cos((pos[1] * Math.PI) / 180);
    const ax = a[0] * kx, ay = a[1], bx = b[0] * kx, by = b[1], px = pos[0] * kx, py = pos[1];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
    const projLng = a[0] + (b[0] - a[0]) * t;
    const projLat = a[1] + (b[1] - a[1]) * t;
    const dist = haversineM(pos, [projLng, projLat]);
    if (dist < bestDist) {
      bestDist = dist;
      bestAlong = cum[i] + (cum[i + 1] - cum[i]) * t;
    }
  }
  return { alongM: bestAlong, distM: bestDist };
}
function clearRouteLayer(): void {
  const src = map.getSource("route") as maplibregl.GeoJSONSource | undefined;
  src?.setData({ type: "FeatureCollection", features: [] });
}
function stopNavWatch(): void {
  if (navState?.watchId !== null && navState?.watchId !== undefined && "geolocation" in navigator) {
    navigator.geolocation.clearWatch(navState.watchId);
  }
  if (navState) navState.watchId = null;
}
let lastSpokenInstruction = "";
function speakInstruction(text: string): void {
  if (!appSettings.navVoice || text === lastSpokenInstruction) return;
  lastSpokenInstruction = text;
  try {
    const synth = window.speechSynthesis;
    if (!synth) return;
    synth.cancel();
    const utter = new SpeechSynthesisUtterance(text);
    utter.rate = 1;
    synth.speak(utter);
  } catch { /* voice guidance is best-effort */ }
}
const NAV_HISTORY_KEY = "unilorin-nav-history-v1";
function recordNavHistory(destName: string, distanceM: number): void {
  if (!appSettings.privacySaveNavHistory) return;
  try {
    const raw = localStorage.getItem(NAV_HISTORY_KEY);
    const list = (raw ? (JSON.parse(raw) as Array<{ dest: string; at: string; distanceM: number }>) : []).filter((x) => typeof x?.dest === "string");
    list.unshift({ dest: destName, at: new Date().toISOString(), distanceM: Math.round(distanceM) });
    localStorage.setItem(NAV_HISTORY_KEY, JSON.stringify(list.slice(0, 30)));
  } catch { /* optional */ }
}
function loadNavHistory(): Array<{ dest: string; at: string; distanceM: number }> {
  try {
    const raw = localStorage.getItem(NAV_HISTORY_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as Array<{ dest: string; at: string; distanceM: number }>) : [];
  } catch { return []; }
}
function updateNavHud(): void {
  if (!navState || !navHudDest || !navHudInstruction || !navHudRemaining || !navHudEta || !navHudArrival || !navHudProgressFill) return;
  navHudDest.textContent = `to ${navState.destName}`;
  const remainingSec = Math.max(0, navState.remainingM / Math.max(0.3, navState.paceMps));
  navHudRemaining.textContent = fmtRouteDistance(navState.remainingM);
  navHudEta.textContent = fmtDuration(remainingSec);
  navHudArrival.textContent = new Date(Date.now() + remainingSec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const pct = navState.totalM > 0 ? Math.min(100, Math.max(0, (navState.travelledM / navState.totalM) * 100)) : 0;
  navHudProgressFill.style.width = `${pct}%`;
  const next = navState.steps.find((s) => s.atM > navState!.travelledM + 15) ?? navState.steps[navState.steps.length - 1];
  navHudInstruction.textContent = next ? next.instruction : "Follow the route";
  if (next) speakInstruction(next.instruction);
  if (navHudNote) {
    navHudNote.textContent = navState.rerouting
      ? "Off route — finding a new route…"
      : navState.gpsLive
        ? ""
        : "Live GPS unavailable — showing the planned route. Enable location for live guidance, progress and rerouting.";
    navHudNote.hidden = navState.gpsLive && !navState.rerouting;
  }
}
function handleNavFix(coords: [number, number], speed: number | null): void {
  if (!navState || navState.finished) return;
  userLocation = coords;
  userMarker.setLngLat(coords).addTo(map);
  const proj = projectOnRoute(coords, navState.coords, navState.cumM);
  navState.travelledM = proj.alongM;
  navState.remainingM = Math.max(0, navState.totalM - proj.alongM);
  if (typeof speed === "number" && speed >= 0.8) navState.paceMps = speed;
  navState.gpsLive = true;
  updateNavHud();
  if (navFollow) {
    const c = map.getCenter();
    if (haversineM([c.lng, c.lat], coords) > 250) map.easeTo({ center: coords, duration: 600 });
  }
  const distToDest = haversineM(coords, navState.dest);
  if (distToDest < appSettings.navArrivalRadiusM || navState.remainingM < 30) {
    finishNavigation();
    return;
  }
  if (appSettings.navAutoReroute && proj.distM > 50 && navState.remainingM > 120 && Date.now() - navState.lastRerouteAt > 15000 && !navState.rerouting) {
    void rerouteFrom(coords);
  }
}
async function rerouteFrom(pos: [number, number]): Promise<void> {
  if (!navState) return;
  navState.rerouting = true;
  navState.lastRerouteAt = Date.now();
  updateNavHud();
  try {
    const { routes } = await fetchOsrmRoutes(pos, navState.dest, navState.mode);
    if (!navState || !routes[0]?.geometry?.coordinates) throw new Error("No reroute available.");
    const route = routes[0];
    const coords = route.geometry!.coordinates;
    navState.route = route;
    navState.coords = coords;
    navState.cumM = routeCumulative(coords);
    navState.totalM = navState.cumM[navState.cumM.length - 1] ?? route.distance;
    navState.steps = buildNavSteps(route);
    navState.travelledM = 0;
    navState.remainingM = navState.totalM;
    lastRoutes = [route];
    activeRouteIndex = 0;
    drawRoutes([route], 0);
    toast("Route updated — you are back on your way.");
  } catch {
    toast("Could not reroute automatically. Follow the blue route back, or cancel and recalculate.");
  } finally {
    if (navState) navState.rerouting = false;
    updateNavHud();
  }
}
function finishNavigation(): void {
  if (!navState) return;
  navState.finished = true;
  stopNavWatch();
  if (navHudInstruction) navHudInstruction.textContent = `You have arrived at ${navState.destName}`;
  if (navHudRemaining) navHudRemaining.textContent = "0 m";
  if (navHudEta) navHudEta.textContent = "—";
  if (navHudProgressFill) navHudProgressFill.style.width = "100%";
  if (navHudNote) navHudNote.hidden = true;
  navDoneBtn?.removeAttribute("hidden");
  navCancelBtn?.setAttribute("hidden", "");
  recordNavHistory(navState.destName, navState.totalM);
  toast(`Arrived at ${navState.destName}.`);
}
function cancelNavigation(): void {
  stopNavWatch();
  navState = null;
  navHud.hidden = true;
  clearRouteLayer();
  resetDirGoBtn();
  toast("Navigation cancelled.");
}
function startNativeNavigation(): void {
  const route = lastRoutes[activeRouteIndex] ?? lastRoutes[0];
  const coords = route?.geometry?.coordinates;
  if (!route || !coords || coords.length < 2 || !activeDestCoords) {
    toast("Compute a route first, then start navigation.");
    return;
  }
  stopNavWatch();
  const cum = routeCumulative(coords);
  navState = {
    route,
    coords,
    cumM: cum,
    totalM: cum[cum.length - 1] ?? route.distance,
    steps: buildNavSteps(route),
    dest: activeDestCoords,
    destName: dirDestInput.value.trim() || "your destination",
    mode: dirMode,
    travelledM: 0,
    remainingM: cum[cum.length - 1] ?? route.distance,
    paceMps: route.distance > 0 && route.duration > 0 ? route.distance / route.duration : dirMode === "foot" ? 1.4 : 8,
    gpsLive: false,
    watchId: null,
    lastRerouteAt: Date.now(), // grace period: the first GPS fix may snap far from the route start
    rerouting: false,
    finished: false,
  };
  navFollow = appSettings.locationFollow;
  navFollowBtn?.setAttribute("aria-pressed", String(navFollow));
  if (navFollowBtn) navFollowBtn.textContent = navFollow ? "Follow: On" : "Follow: Off";
  navDoneBtn?.setAttribute("hidden", "");
  navCancelBtn?.removeAttribute("hidden");
  showView("home");
  drawRoutes([route], 0);
  navHud.hidden = false;
  updateNavHud();
  const origin = userLocation ?? activeOriginCoords ?? coords[0];
  userMarker.setLngLat(origin).addTo(map);
  if ("geolocation" in navigator) {
    let firstFix = true;
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        firstFix = false;
        handleNavFix([pos.coords.longitude, pos.coords.latitude], pos.coords.speed);
      },
      () => {
        if (firstFix) toast("GPS unavailable — route shown from your starting point. Enable location for live guidance.");
        if (navState) { navState.gpsLive = false; navState.watchId = null; updateNavHud(); }
      },
      { enableHighAccuracy: appSettings.locationHighAccuracy, maximumAge: 2000, timeout: 20000 },
    );
    navState.watchId = watchId;
  } else {
    toast("This browser has no GPS — showing the planned route only.");
  }
}

/* ========================================================================
   UNILORIN MAP STUDIO — integrated GIS editing environment.
   Edits the SAME datasets as the main app (places.geojson snapshot in
   memory + survey localStorage + OSM cache). Drafts autosave locally;
   publishing merges into the live places/survey-paths systems (search,
   details, 3D and layers update immediately) and snapshots a version
   for rollback. There is no backend in this project, so roles/audit are
   enforced client-side and recorded in localStorage — honest scope.
   ======================================================================== */
type StudioKind = "place" | "building" | "road" | "path";
type StudioRole = "viewer" | "editor" | "reviewer" | "administrator";
type StudioFeature = {
  id: string;
  kind: StudioKind;
  geometry: { type: string; coordinates: unknown };
  properties: {
    name: string;
    category?: string;
    description?: string;
    photograph?: string;
    aliases?: string[];
    levels?: number | null;
    height_m?: number | null;
    road_type?: string;
    surface?: string;
    width_m?: number | null;
    oneway?: string;
    pedestrian?: string;
    vehicle?: string;
    verification: SurveyStatus;
    [key: string]: unknown;
  };
  source: string;
  osmWayId?: number;
  updated_at: string;
};
type StudioVersion = { id: string; at: string; label: string; author: string; features: StudioFeature[] };
type StudioAudit = { at: string; actor: string; action: string; detail: string };
const STUDIO_DRAFT_KEY = "unilorin-studio-draft-v1";
const STUDIO_PUBLISHED_KEY = "unilorin-studio-published-v1";
const STUDIO_VERSIONS_KEY = "unilorin-studio-versions-v1";
const STUDIO_AUDIT_KEY = "unilorin-studio-audit-v1";
const STUDIO_ROLE_KEY = "unilorin-studio-role-v1";
let studioFeatures: StudioFeature[] = [];
let studioLoaded = false;
let studioOpenFlag = false;
let selectedStudioId: string | null = null;
/** Full selection (iD-style): primary is selectedStudioId, shift-click adds. */
let selectedStudioIds: string[] = [];
/** Selected geometry vertex: ring path into coordinates + vertex index. */
type StudioVertexRef = { featureId: string; ringPath: number[]; index: number };
let selectedVertex: StudioVertexRef | null = null;
let studioSplitPending: { featureId: string; firstIndex: number | null } | null = null;
let continueTargetId: string | null = null;
let holeTargetId: string | null = null;
let snapGuideMarker: maplibregl.Marker | null = null;
let suppressStudioMapClickUntil = 0;
let lastNudgePushAt = 0;
const studioOverlayCats = { transport: true, parking: true, boundaries: true };
let prevPlacesFilters: Map<string, unknown> | null = null;
let prevStudioSatellite: boolean | null = null;
const studioBgState: { source: "vector" | "osm-standard" | "satellite"; opacity: number } = { source: "vector", opacity: 1 };
// In-progress Studio overlay/background state kept referenced until its consumers land.
void lastNudgePushAt; void studioOverlayCats; void prevPlacesFilters; void prevStudioSatellite; void studioBgState;
let studioTool: "select" | "place" | "building" | "road" | "path" | "edit" | "delete" | "hole" = "select";
let studioRole: StudioRole = (() => {
  try {
    const r = localStorage.getItem(STUDIO_ROLE_KEY);
    return r === "viewer" || r === "reviewer" || r === "administrator" || r === "editor" ? r : "editor";
  } catch { return "editor"; }
})();
const visibleKinds = new Set<StudioKind>(["place", "building", "road", "path"]);
type StudioHistoryEntry = { label: string; state: string; count: number };
let undoStack: StudioHistoryEntry[] = [];
let redoStack: StudioHistoryEntry[] = [];
let draftPoints: [number, number][] = [];
let draftMarkers: maplibregl.Marker[] = [];
let vertexMarkers: maplibregl.Marker[] = [];
let drawMode: "click" | "freehand" = "click";
let freehandCapturing = false;
const studioLockedKinds = new Set<StudioKind>();
type StudioPreview = { featureId: string; label: string; geometry: StudioFeature["geometry"]; detail?: string; copyAsNew?: boolean; kindAfter?: StudioKind };
let studioPreview: StudioPreview | null = null;
let vertexDragActive = false;
let buildingModelsVisible = true;
const BUILDING_LAYER_ID = "studio-building-models";
let buildingLayer: BuildingModelMapLayer | null = null;
let buildingLayerPromise: Promise<BuildingModelMapLayer> | null = null;
let buildingEditor: BuildingModelEditor | null = null;
const STUDIO_HIT_LAYERS = ["studio-poly-fill", "studio-lines-road", "studio-lines-road-covered", "studio-lines-path", "studio-lines-path-covered", "studio-lines-path-steps", "studio-lines-bridge", "studio-points"];
function denyIfLocked(f: StudioFeature): boolean {
  if (studioLockedKinds.has(f.kind)) { toast(`The ${f.kind} layer is locked — unlock it in Map Data to edit.`); return true; }
  return false;
}

const studioEl = document.createElement("section");
studioEl.className = "studio";
studioEl.hidden = true;
studioEl.setAttribute("aria-label", "UNILORIN Map Studio");
studioEl.innerHTML = `
  <header class="studio__header">
    <button type="button" class="button button--secondary button--small" id="studioExitBtn" aria-label="Back to app"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 12H5"/><path d="m12 19-7-7 7-7"/></svg><span>Back to app</span></button>
    <div class="studio__title-wrap"><img class="studio__logo" src="/logo.png" alt=""><div><div class="studio__title">UNILORIN <em>Map Studio</em></div><div class="studio__draft-status" id="studioDraftStatus">Draft not loaded</div></div></div>
    <label class="studio__role-label">Role
      <select id="studioRoleSelect" class="studio__role-select" aria-label="Studio role">
        <option value="viewer">Viewer</option>
        <option value="editor">Editor</option>
        <option value="reviewer">Reviewer</option>
        <option value="administrator">Administrator</option>
      </select>
    </label>
    <span id="studioAuthArea" class="studio__auth"></span>
    <button type="button" class="button button--secondary button--small" id="studioShortcutsBtn" title="Keyboard shortcuts">Shortcuts</button>
    <button type="button" class="button button--secondary button--small" id="studioValidateBtn">Validate</button>
    <button type="button" class="button button--secondary button--small" id="studioExportBtn">Export GeoJSON</button>
    <button type="button" class="button button--secondary button--small" id="studioImportBtn">Import</button>
    <input type="file" id="studioImportInput" accept=".geojson,.json,application/geo+json" hidden>
    <button type="button" class="button button--secondary button--small" id="studioRouterBtn" title="Download updated OSM extract + rebuild script for your local OSRM">Router rebuild pack</button>
    <button type="button" class="button button--primary button--small" id="studioPublishBtn">Publish changes</button>
  </header>
  <div class="studio__mapbar" role="toolbar" aria-label="Map editing controls">
    <button type="button" class="studio-mapbtn" id="studioSidebarToggle" aria-expanded="true" title="Show or hide the editing sidebar">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/></svg>
      <span class="studio-mapbtn__label">Inspect</span>
    </button>
    <div class="studio-addfeature">
      <div class="studio-segmented">
        <button type="button" class="tool-btn studio-seg" data-tool="place" title="Add a point of interest (N)"><span class="studio-seg__icon">●</span> Point</button>
        <button type="button" class="tool-btn studio-seg" data-tool="road" title="Draw a line — a road; pick the Footpath preset for paths (L)"><span class="studio-seg__icon">╱</span> Line</button>
        <button type="button" class="tool-btn studio-seg" data-tool="building" title="Draw an area — a building footprint (G)"><span class="studio-seg__icon">▭</span> Area</button>
      </div>
      <div class="studio-addfeature__caption">Add Feature</div>
    </div>
    <div class="studio-mapcluster">
      <button type="button" class="tool-btn" id="studioUndoBtn" title="Undo (Ctrl+Z)">↶</button>
      <button type="button" class="tool-btn" id="studioRedoBtn" title="Redo (Ctrl+Shift+Z)">↷</button>
      <button type="button" class="button button--primary button--small" id="studioSaveBtn" title="Review your changes and publish them (changeset)">Save<span id="studioChangeCount" class="studio-mapbadge" hidden>0</span></button>
    </div>
  </div>
  <aside class="studio__left" id="studioSidePanel" aria-label="Editing sidebar">
    <div class="studio__section-title">Tools</div>
    <div class="studio__tools">
      <button type="button" class="tool-btn" data-tool="select" title="Select / inspect (V)">Select</button>
      <button type="button" class="tool-btn" data-tool="place" title="Add a point of interest (N)">＋ Place</button>
      <button type="button" class="tool-btn" data-tool="building" title="Draw a building footprint — double-click or Enter to finish (G)">▭ Building</button>
      <button type="button" class="tool-btn" data-tool="road" title="Draw a road — double-click to finish; click an existing endpoint to continue it (L)">╱ Road</button>
      <button type="button" class="tool-btn" data-tool="path" title="Draw a footpath — double-click to finish; click an existing endpoint to continue it (F)">┄ Footpath</button>
      <button type="button" class="tool-btn" data-tool="edit" title="Drag vertices to reshape; click a segment midpoint to add a vertex (E)">✎ Edit vertices</button>
      <button type="button" class="tool-btn" data-tool="delete" title="Delete a feature (Del with a selection)">✕ Delete</button>
      <button type="button" class="tool-btn studio-freehand-btn" id="studioFreehandBtn" title="Freehand tracing: hold the mouse and trace a road or footpath; off = click-to-place" aria-pressed="false">✋ Freehand</button>
    </div>
    <div class="studio__hint" id="studioToolHint">Select a tool, then click the map. Drawing snaps to nearby vertices.</div>
    <div class="studio__section-title">Search features</div>
    <div class="studio-search">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
      <input type="search" id="studioSearchInput" placeholder="Search features…" aria-label="Search features">
    </div>
    <div id="studioFeatureList" class="studio__feature-list"></div>
    <div class="studio__section-title">Edit feature</div>
    <div id="studioInspector" class="studio__inspector"><div class="studio__hint">Select a feature on the map or in the list to edit its properties.</div></div>
    <div id="studioTypeBrowser" class="studio-typebrowser" hidden></div>
  </aside>
  <div class="studio__rail" role="toolbar" aria-label="Studio panels">
    <button type="button" class="studio-rail__btn" id="studioZoomInBtn" title="Zoom in" aria-label="Zoom in"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M11 8v6M8 11h6M20 20l-3.6-3.6"/></svg></button>
    <button type="button" class="studio-rail__btn" id="studioZoomOutBtn" title="Zoom out" aria-label="Zoom out"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M8 11h6M20 20l-3.6-3.6"/></svg></button>
    <button type="button" class="studio-rail__btn" id="studioLocateBtn" title="Fly to campus centre" aria-label="Fly to campus centre"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.4" fill="currentColor"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg></button>
    <div class="studio-rail__sep"></div>
    <button type="button" class="studio-rail__btn" data-panel="background" title="Background imagery" aria-label="Background imagery panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m5 17 5-4 4 3 3-2 3 3"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="mapdata" title="Map data & layers" aria-label="Map data panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 13 9 5 9-5"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="validation" title="Validation issues" aria-label="Validation panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 2 20h20L12 3Z"/><path d="M12 10v4M17.5 17.5h.01"/></svg><span class="studio-rail__badge" id="studioIssueBadge" hidden>0</span></button>
    <button type="button" class="studio-rail__btn" data-panel="history" title="Editing history, versions & audit" aria-label="History panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 2.6-6.4"/><path d="M3 4v5h5"/><path d="M12 8v4.5l3 1.8"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="sync" title="Synchronization status" aria-label="Synchronization panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 1-15.3 6.4"/><path d="M3 12A9 9 0 0 1 18.3 5.6"/><path d="M3 17v-5h5M21 7v5h-5"/></svg></button>
    <button type="button" class="studio-rail__btn" id="studioModel3dBtn" title="3D Building Modelling workspace (select a building first)" aria-label="3D building modelling workspace"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 3 7v10l9 5 9-5V7l-9-5Z"/><path d="M3 7l9 5 9-5M12 12v10"/></svg></button>
    <button type="button" class="studio-rail__btn" data-panel="help" title="Help & shortcuts" aria-label="Help panel" aria-pressed="false"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.4a2.5 2.5 0 1 1 3.3 2.4c-.8.3-1.3 1-1.3 1.9v.4"/><path d="M11.6 17.4h.01"/></svg></button>
  </div>
  <div class="studio__panel" id="studioPanel" hidden>
    <div class="studio__panel-head">
      <span class="studio__panel-title" id="studioPanelTitle">Background</span>
      <button type="button" class="studio__panel-close" id="studioPanelClose" aria-label="Close panel">✕</button>
    </div>
    <div class="studio__panel-body">
      <section data-panel-body="background" hidden>
        <div class="studio__section-title">Backgrounds</div>
        <div id="studioBackground" class="studio-background">
          <label class="studio-bg-radio"><input type="radio" name="studio-bg-src" value="vector"><span>OpenStreetMap (vector)</span></label>
          <label class="studio-bg-radio"><input type="radio" name="studio-bg-src" value="osm-standard"><span>OpenStreetMap (Standard raster)</span></label>
          <label class="studio-bg-radio"><input type="radio" name="studio-bg-src" value="satellite"><span>Esri World Imagery</span></label>
          <label class="studio-background__row">Opacity
            <input type="range" id="studioBgOpacity" min="10" max="100" value="100" aria-label="Background imagery opacity">
          </label>
          <div class="studio__hint" id="studioBgInfo">Vector basemap active.</div>
        </div>
      </section>
      <section data-panel-body="mapdata" hidden>
        <div class="studio__section-title">Data layers</div>
        <div id="studioLayers"></div>
        <div class="studio__section-title">Measurement</div>
        <label class="settings-row studio-layer-row"><span>Show live measurement</span><input type="checkbox" id="studioMeasureToggle" checked aria-label="Show live measurement"></label>
        <div class="studio__section-title">External data</div>
        <button type="button" class="button button--secondary button--small button--block" id="studioLoadOsmRoadsBtn">Load OSM roads for editing</button>
        <div class="studio__hint">Roads loaded from the local OSM cache give connectivity validation network context. © OpenStreetMap contributors.</div>
      </section>
      <section data-panel-body="validation" hidden>
        <div class="studio__section-title">Validation</div>
        <div id="studioValidation" class="studio__validation"><div class="studio__hint">No validation run yet. Connectivity is checked against other edited roads/paths (load OSM roads for network context).</div></div>
      </section>
      <section data-panel-body="history" hidden>
        <div class="studio__section-title">Editing history</div>
        <div id="studioHistory" class="studio-history"><div class="studio__hint">Operations you undo will appear here; click one to jump back to it.</div></div>
        <div class="studio__section-title">Versions & rollback</div>
        <div id="studioVersions" class="studio__versions"></div>
        <div class="studio__section-title">Audit log</div>
        <div id="studioAudit" class="studio__audit"></div>
      </section>
      <section data-panel-body="sync" hidden>
        <div class="studio__section-title">Synchronization</div>
        <div id="studioSync" class="studio-sync">
          <div class="studio-sync__summary" id="studioSyncSummary">Publishing auto-registers every feature with search, map layers, 3D and routing.</div>
          <div class="studio-sync__actions">
            <button type="button" class="button button--secondary button--small" id="studioSyncRetryBtn" disabled>Retry failed sync</button>
            <button type="button" class="button button--secondary button--small" id="studioSyncPackBtn" hidden>Download router rebuild pack</button>
          </div>
          <div id="studioSyncLog" class="studio-sync__log"></div>
        </div>
      </section>
      <section data-panel-body="help" hidden>
        <div class="studio__section-title">Keyboard shortcuts</div>
        <div class="studio-help">
          <div class="studio-help__row"><kbd>1</kbd> Point · <kbd>2</kbd> Line · <kbd>3</kbd> Area · <kbd>V</kbd> Select (or Reverse a selected line) · <kbd>N</kbd> Place · <kbd>G</kbd> Building · <kbd>L</kbd> Road · <kbd>F</kbd> Footpath · <kbd>E</kbd> Edit vertices</div>
          <div class="studio-help__row"><kbd>S</kbd> Straighten line · <kbd>Q</kbd> Square area · <kbd>O</kbd> Circularize · <kbd>A</kbd> Continue road · <kbd>X</kbd> Split at vertex · <kbd>R</kbd> Rotate +15° (preview)</div>
          <div class="studio-help__row"><kbd>Ctrl</kbd>+<kbd>Z</kbd> Undo · <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd> Redo · <kbd>Ctrl</kbd>+<kbd>S</kbd> Save draft · <kbd>Del</kbd> Remove vertex/feature · <kbd>?</kbd> This help</div>
          <div class="studio-help__row"><kbd>Enter</kbd> Finish drawing / apply preview · <kbd>Esc</kbd> Cancel preview or drawing · <kbd>,</kbd>/<kbd>.</kbd> Previous/next vertex · <kbd>Home</kbd>/<kbd>End</kbd> First/last vertex · Arrows nudge vertex (<kbd>Shift</kbd> = 10 m)</div>
          <div class="studio-help__row"><kbd>Shift</kbd>+click Add/remove features from the selection · right-click for the context menu · turn Freehand on and hold to trace roads/paths</div>
        </div>
        <div class="studio__section-title">About this editor</div>
        <div class="studio__hint">UNILORIN Map Studio edits UNILORIN's own geographic dataset — nothing is published to OpenStreetMap. Interface patterns follow the iD editor (ISC licence); imagery is shown for tracing only where the provider's terms allow it (Esri community terms, OSM CC BY-SA). Bing and Google imagery are not offered here.</div>
      </section>
    </div>
  </div>
  <div class="studio-preview-bar" id="studioPreviewBar" role="status" hidden>
    <span id="studioPreviewText"></span>
    <button type="button" class="button button--primary button--small" id="studioPreviewApply">Apply</button>
    <button type="button" class="button button--secondary button--small" id="studioPreviewCancel">Cancel preview</button>
  </div>
  <div class="studio-model-workspace" id="studioModelWorkspace" hidden><div id="studioModelHost" style="height:100%"></div></div>
  <div class="studio__statusbar" aria-label="Studio status">
    <span id="studioCoords">—</span><span class="studio__statusbar-sep">·</span>
    <span id="studioZoom">Zoom —</span><span class="studio__statusbar-sep">·</span>
    <span id="studioSelInfo">No selection</span>
    <span class="studio__statusbar-sep" id="studioMeasureSep" hidden>·</span>
    <span id="studioMeasure" hidden></span>
    <span class="studio__statusbar-sep">·</span>
    <span class="studio-scalebar" title="Ground distance at the map centre"><span class="studio-scalebar__bar" id="studioScaleBar"></span><span id="studioScaleLabel">—</span></span>
    <span class="studio__statusbar-sep">·</span>
    <span id="studioStatusCounts"></span>
  </div>`;
document.body.appendChild(studioEl);
const studioDraftStatus = studioEl.querySelector<HTMLElement>("#studioDraftStatus");
const studioRoleSelect = studioEl.querySelector<HTMLSelectElement>("#studioRoleSelect");
const studioUndoBtn = studioEl.querySelector<HTMLButtonElement>("#studioUndoBtn");
const studioRedoBtn = studioEl.querySelector<HTMLButtonElement>("#studioRedoBtn");
const studioPublishBtn = studioEl.querySelector<HTMLButtonElement>("#studioPublishBtn");
const studioToolHint = studioEl.querySelector<HTMLElement>("#studioToolHint");
if (studioRoleSelect) studioRoleSelect.value = studioRole;
/** The Studio header wraps (role select, auth form, actions), so the side
 *  panels are positioned below its measured height instead of a fixed
 *  64px offset that the wrapped header could overlap. */
function syncStudioHeaderHeight(): void {
  const header = studioEl.querySelector<HTMLElement>(".studio__header");
  if (!header) return;
  const h = header.getBoundingClientRect().height;
  if (h > 0) studioEl.style.setProperty("--studio-header-h", `${Math.ceil(h)}px`);
}
window.addEventListener("resize", () => { if (studioOpenFlag) syncStudioHeaderHeight(); });

/* --- iD-style chrome: right rail + slide-over panels, sidebar collapse,
 *  segmented Add Feature bar, live search, Save badge, scale bar and
 *  live measurements ---------------------------------------------- */
type StudioPanelName = "background" | "mapdata" | "validation" | "history" | "sync" | "help";
let studioActivePanel: StudioPanelName | null = null;
const STUDIO_PANEL_TITLES: Record<StudioPanelName, string> = {
  background: "Background",
  mapdata: "Map Data",
  validation: "Validation",
  history: "History",
  sync: "Synchronization",
  help: "Help",
};
function setStudioPanel(name: StudioPanelName | null): void {
  studioActivePanel = name;
  for (const body of studioEl.querySelectorAll<HTMLElement>("[data-panel-body]")) {
    body.hidden = body.dataset.panelBody !== name;
  }
  for (const btn of studioEl.querySelectorAll<HTMLButtonElement>(".studio-rail__btn[data-panel]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.panel === name));
  }
  const panel = studioEl.querySelector<HTMLElement>("#studioPanel");
  if (panel) panel.hidden = name === null;
  const title = studioEl.querySelector<HTMLElement>("#studioPanelTitle");
  if (title && name) title.textContent = STUDIO_PANEL_TITLES[name];
}
for (const btn of studioEl.querySelectorAll<HTMLButtonElement>(".studio-rail__btn[data-panel]")) {
  btn.addEventListener("click", () => {
    const name = btn.dataset.panel as StudioPanelName;
    setStudioPanel(studioActivePanel === name ? null : name);
  });
}
studioEl.querySelector("#studioPanelClose")?.addEventListener("click", () => setStudioPanel(null));
studioEl.querySelector("#studioZoomInBtn")?.addEventListener("click", () => map.zoomIn());
studioEl.querySelector("#studioZoomOutBtn")?.addEventListener("click", () => map.zoomOut());
studioEl.querySelector("#studioLocateBtn")?.addEventListener("click", () => {
  map.flyTo({ center: CAMPUS_CENTER, zoom: Math.max(map.getZoom(), 15.5), pitch: 0, duration: 700 });
});
/* Sidebar collapse — iD's "Inspect" toggle at the map's top-left. */
const studioSidebarToggle = studioEl.querySelector<HTMLButtonElement>("#studioSidebarToggle");
studioSidebarToggle?.addEventListener("click", () => {
  const hidden = studioEl.classList.toggle("studio--side-hidden");
  studioSidebarToggle.setAttribute("aria-expanded", String(!hidden));
});
/* Live search over the feature list (iD's "Search features"). */
let studioListQuery = "";
studioEl.querySelector<HTMLInputElement>("#studioSearchInput")?.addEventListener("input", (e) => {
  studioListQuery = (e.target as HTMLInputElement).value;
  renderFeatureList();
});
void studioListQuery; // read by renderFeatureList filtering (in-progress)
/* Save opens the changeset review — the same publish pipeline as the
 * header button; the badge counts edits not yet in the published dataset. */
studioEl.querySelector<HTMLButtonElement>("#studioSaveBtn")?.addEventListener("click", publishStudio);
/** Pending edits vs the published dataset (added + updated + removed). */
function computeChangesetDiff(): { addedNames: string[]; updatedNames: string[]; removedNames: string[] } {
  const svc = getGeoSyncService();
  const prevSnap = loadPublishedSnapshot();
  const prevById = new Map(prevSnap.map((x) => [x.id, x]));
  const curIds = new Set(studioFeatures.map((x) => x.id));
  const isChanged = (x: StudioFeature): boolean => {
    const p = prevById.get(x.id);
    if (!p) return true;
    return svc ? svc.contentHash(p) !== svc.contentHash(x) : JSON.stringify(p) !== JSON.stringify(x);
  };
  return {
    addedNames: studioFeatures.filter((x) => !prevById.has(x.id)).map((x) => x.properties.name || x.id),
    updatedNames: studioFeatures.filter((x) => prevById.has(x.id) && isChanged(x)).map((x) => x.properties.name || x.id),
    removedNames: prevSnap.filter((x) => !curIds.has(x.id)).map((x) => x.properties.name || x.id),
  };
}
function updateStudioChangeCounts(): void {
  const diff = computeChangesetDiff();
  const n = diff.addedNames.length + diff.updatedNames.length + diff.removedNames.length;
  const badge = studioEl.querySelector<HTMLElement>("#studioChangeCount");
  if (badge) { badge.hidden = n === 0; badge.textContent = String(n); }
  const issues = validateStudioFeatures();
  const issueBadge = studioEl.querySelector<HTMLElement>("#studioIssueBadge");
  if (issueBadge) { issueBadge.hidden = issues.length === 0; issueBadge.textContent = String(issues.length); }
  const counts = studioEl.querySelector<HTMLElement>("#studioStatusCounts");
  if (counts) {
    const parts = [n === 0 ? "no changes" : `${n} change${n === 1 ? "" : "s"}`];
    if (issues.length > 0) parts.push(`${issues.length} issue${issues.length === 1 ? "" : "s"}`);
    counts.textContent = parts.join(" · ");
  }
}
/* Scale bar (iD shows ground distance bottom-left). */
function updateStudioScalebar(): void {
  if (!studioOpenFlag) return;
  const label = studioEl.querySelector<HTMLElement>("#studioScaleLabel");
  const bar = studioEl.querySelector<HTMLElement>("#studioScaleBar");
  if (!label || !bar) return;
  const mpp = (156543.03392 * Math.cos((map.getCenter().lat * Math.PI) / 180)) / Math.pow(2, map.getZoom());
  const target = mpp * 90;
  const pow = Math.pow(10, Math.floor(Math.log10(Math.max(target, 0.1))));
  let nice = pow;
  for (const c of [pow, 2 * pow, 5 * pow, 10 * pow]) if (c <= target) nice = c;
  bar.style.width = `${Math.max(24, Math.round(nice / mpp))}px`;
  label.textContent = nice >= 1000 ? `${+(nice / 1000).toFixed(1)} km` : `${+nice.toFixed(nice < 1 ? 1 : 0)} m`;
}
/* Live measurement of the selection or the in-progress drawing (PART 5). */
let studioMeasureVisible = true;
function formatStudioLength(m: number): string { return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m)} m`; }
function formatStudioArea(a: number): string { return a >= 10000 ? `${(a / 10000).toFixed(2)} ha` : `${Math.round(a)} m²`; }
function polygonAreaM2(ring: [number, number][]): number {
  if (ring.length < 3) return 0;
  const mx = 111320 * Math.cos((ring[0][1] * Math.PI) / 180);
  const my = 110540;
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    s += a[0] * mx * (b[1] * my) - b[0] * mx * (a[1] * my);
  }
  return Math.abs(s) / 2;
}
function studioGeometryAreaM2(f: StudioFeature): number {
  const c = f.geometry.coordinates as never;
  const polyArea = (rings: [number, number][][]): number =>
    Math.max(0, polygonAreaM2(rings[0] ?? []) - rings.slice(1).reduce((s, r) => s + polygonAreaM2(r), 0));
  if (f.geometry.type === "Polygon") return polyArea(c as [number, number][][]);
  if (f.geometry.type === "MultiPolygon") return (c as [number, number][][][]).reduce((s, p) => s + polyArea(p), 0);
  return 0;
}
function updateStudioMeasure(): void {
  const el = studioEl.querySelector<HTMLElement>("#studioMeasure");
  const sep = studioEl.querySelector<HTMLElement>("#studioMeasureSep");
  if (!el || !sep) return;
  let text = "";
  const f = studioFeatures.find((x) => x.id === selectedStudioId);
  if (f) {
    if (f.geometry.type === "LineString") {
      const pts = collectCoords(f.geometry);
      let len = 0;
      for (let i = 1; i < pts.length; i++) len += haversineM(pts[i - 1], pts[i]);
      text = `Length ${formatStudioLength(len)} · ${pts.length} pts`;
    } else if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") {
      text = `Area ≈ ${formatStudioArea(studioGeometryAreaM2(f))}`;
    } else if (f.geometry.type === "Point") {
      const c = collectCoords(f.geometry)[0];
      if (c) text = `${c[1].toFixed(6)}, ${c[0].toFixed(6)}`;
    }
  } else if (draftPoints.length >= 2) {
    let len = 0;
    for (let i = 1; i < draftPoints.length; i++) len += haversineM(draftPoints[i - 1], draftPoints[i]);
    text = `Drawing ${formatStudioLength(len)} · ${draftPoints.length} pts`;
  }
  const show = studioMeasureVisible && text.length > 0;
  el.hidden = !show;
  sep.hidden = !show;
  el.textContent = text;
}
studioEl.querySelector<HTMLInputElement>("#studioMeasureToggle")?.addEventListener("change", (e) => {
  studioMeasureVisible = (e.target as HTMLInputElement).checked;
  updateStudioMeasure();
});
map.on("move", updateStudioScalebar);
map.on("zoom", updateStudioScalebar);
map.on("mousemove", () => { if (studioOpenFlag && draftPoints.length > 0) updateStudioMeasure(); });

/* --- Backend sync (optional; active when VITE_API_URL is set) ---------- */
const API_URL = (((import.meta.env.VITE_API_URL as string | undefined) ?? "")).replace(/\/$/, "");
// Rust migration cutover: Studio data operations (sync/publish) target the
// Rust API when VITE_STUDIO_API_URL is set; auth + integrations stay on Node.
const STUDIO_API_URL = (((import.meta.env.VITE_STUDIO_API_URL as string | undefined) ?? API_URL)).replace(/\/$/, "");
const STUDIO_TOKEN_KEY = "unilorin-studio-token-v1";
const STUDIO_USER_KEY = "unilorin-studio-user-v1";
type ServerUser = { id: number; email: string; name?: string | null; role: StudioRole };
let serverToken: string | null = null;
let serverUser: ServerUser | null = null;
try {
  serverToken = localStorage.getItem(STUDIO_TOKEN_KEY);
  const rawUser = localStorage.getItem(STUDIO_USER_KEY);
  if (rawUser) serverUser = JSON.parse(rawUser) as ServerUser;
  if (serverUser) studioRole = serverUser.role;
} catch { /* storage unavailable */ }

/* --- RBAC experience state (UI rendering only) ------------------------------
   The server is the authorization authority: every protected endpoint
   re-checks permissions against the database role. The values below come
   from /api/auth/me (or the login response) and only decide which
   navigation/routes the UI offers. The role-hint map seeded from the
   cached user keeps the first paint correct; /me refreshes it. */
const PERM_VIEWER = ["map.view", "map.navigate", "places.view", "places.create", "places.suggest", "reviews.create", "ratings.create", "media.upload", "profile.view"];
const PERM_HINTS: Record<string, string[]> = {
  viewer: PERM_VIEWER,
  editor: [...PERM_VIEWER, "mapstudio.access", "geometry.edit", "roads.manage", "buildings.manage", "studio.publish"],
  reviewer: [...PERM_VIEWER, "mapstudio.access", "geometry.edit", "roads.manage", "buildings.manage", "studio.publish", "moderation.access", "audit.view"],
  administrator: [...PERM_VIEWER, "mapstudio.access", "geometry.edit", "roads.manage", "buildings.manage", "studio.publish", "moderation.access", "audit.view", "users.manage", "integrations.manage", "system.configure", "developer.access", "studio.rollback"],
};
let currentPermissions = new Set<string>(serverUser ? (PERM_HINTS[serverUser.role] ?? []) : []);
let currentExperience: "admin" | "user" = serverUser?.role === "administrator" ? "admin" : "user";
let experienceMode: "admin" | "user" = "admin";

function hasPerm(perm: string): boolean { return currentPermissions.has(perm); }
function isAdminAccount(): boolean { return currentExperience === "admin"; }
function isAdminExperience(): boolean { return isAdminAccount() && experienceMode === "admin"; }
function canStudioAccess(): boolean {
  if (isAdminAccount() && experienceMode === "user") return false;
  if (!API_URL) return true; // offline local mode: no accounts exist to protect
  return hasPerm("mapstudio.access");
}
function canAccessView(view: ViewName): boolean {
  if (view === "studio") return canStudioAccess();
  if (view === "admin" || view === "admin-users") return isAdminExperience();
  return true;
}

let adminNavSection: HTMLElement | null = null;
let adminPreviewChip: HTMLElement | null = null;
let experienceSwitchBtn: HTMLButtonElement | null = null;
function ensureAccessUi(): void {
  if (adminNavSection) return;
  adminNavSection = document.createElement("div");
  adminNavSection.className = "sidebar-section";
  adminNavSection.hidden = true;
  const title = document.createElement("div");
  title.className = "sidebar-section__title";
  title.textContent = "Administration";
  adminNavSection.appendChild(title);
  const mkBtn = (view: ViewName, label: string, icon: string, register: boolean): HTMLButtonElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sidebar-link";
    b.dataset.view = view;
    b.innerHTML = `<span class="sidebar-link__icon">${icon}</span><span class="sidebar-link__label">${label}</span>`;
    b.addEventListener("click", () => showView(view));
    if (register) viewButtons.set(view, b);
    adminNavSection?.appendChild(b);
    return b;
  };
  mkBtn("admin", "Admin Overview", UI_ICONS.layers, true);
  mkBtn("admin-users", "Users", svgIcon('<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>'), true);
  mkBtn("studio", "Map Studio", svgIcon('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'), false);
  mkBtn("settings", "Settings & Integrations", UI_ICONS.settings, false);
  sidebarNav.after(adminNavSection);

  adminPreviewChip = document.createElement("div");
  adminPreviewChip.className = "sidebar-section__title";
  adminPreviewChip.textContent = "Admin preview — User view";
  adminPreviewChip.hidden = true;
  adminNavSection.before(adminPreviewChip);

  experienceSwitchBtn = document.createElement("button");
  experienceSwitchBtn.type = "button";
  experienceSwitchBtn.className = "sidebar-link";
  experienceSwitchBtn.hidden = true;
  experienceSwitchBtn.addEventListener("click", () => {
    experienceMode = experienceMode === "admin" ? "user" : "admin";
    refreshAccessUi();
    toast(experienceMode === "admin" ? "Administrator experience." : "Viewing as a normal user. Your admin permissions are unchanged.");
  });
  sidebarFooter.appendChild(experienceSwitchBtn);
}

function refreshAccessUi(): void {
  ensureAccessUi();
  if (!adminNavSection || !adminPreviewChip || !experienceSwitchBtn) return;
  adminNavSection.hidden = !isAdminExperience();
  adminPreviewChip.hidden = !(isAdminAccount() && experienceMode === "user");
  experienceSwitchBtn.hidden = !isAdminAccount();
  experienceSwitchBtn.innerHTML = `<span class="sidebar-link__icon">${UI_ICONS.swap}</span><span class="sidebar-link__label">${experienceMode === "admin" ? "Switch to User View" : "Return to Admin"}</span>`;
  const studioBtn = viewButtons.get("studio");
  if (studioBtn) studioBtn.style.display = canStudioAccess() ? "" : "none";
  if (!applyingHistory && currentScreen.type === "view" && !canAccessView(currentScreen.view)) showView("home");
}

function applyAccessData(data: { user?: { role?: string }; experience?: string; permissions?: string[] }): void {
  if (Array.isArray(data.permissions)) currentPermissions = new Set(data.permissions);
  else if (data.user?.role) currentPermissions = new Set(PERM_HINTS[data.user.role] ?? []);
  currentExperience = data.experience === "admin" || data.user?.role === "administrator" ? "admin" : "user";
  refreshAccessUi();
}

function resetAccessState(): void {
  currentPermissions = new Set();
  currentExperience = "user";
  experienceMode = "admin";
  refreshAccessUi();
}

async function refreshAccessFromServer(): Promise<void> {
  if (!serverToken) { refreshAccessUi(); return; }
  try {
    const res = await studioApiFetch("/api/auth/me");
    if (!res.ok) {
      if (res.status === 401) {
        serverToken = null;
        serverUser = null;
        try { localStorage.removeItem(STUDIO_TOKEN_KEY); localStorage.removeItem(STUDIO_USER_KEY); } catch { /* optional */ }
        resetAccessState();
        return;
      }
      refreshAccessUi();
      return;
    }
    const data = (await res.json().catch(() => null)) as { user?: ServerUser; experience?: string; permissions?: string[] } | null;
    if (data?.user) {
      serverUser = data.user;
      studioRole = data.user.role;
      try { localStorage.setItem(STUDIO_USER_KEY, JSON.stringify(serverUser)); } catch { /* optional */ }
    }
    if (data) applyAccessData(data);
    else refreshAccessUi();
  } catch {
    refreshAccessUi();
  }
}

refreshAccessUi();
void refreshAccessFromServer();

let syncingFromServer = false;
let serverPushTimer: number | undefined;
async function apiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${API_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(serverToken ? { Authorization: `Bearer ${serverToken}` } : {}), ...(init?.headers ?? {}) },
  });
}
async function studioApiFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${STUDIO_API_URL}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(serverToken ? { Authorization: `Bearer ${serverToken}` } : {}), ...(init?.headers ?? {}) },
  });
}
async function pushStudioToServer(): Promise<boolean> {
  if (!API_URL || !serverUser) return false;
  try {
    const res = await studioApiFetch("/api/studio/features/bulk", {
      method: "POST",
      body: JSON.stringify({
        features: studioFeatures.filter((f) => (f.kind !== "place" && f.kind !== "building") || f.properties.name.trim()).map((f) => ({ id: f.id, kind: f.kind, geometry: f.geometry, properties: f.properties, source: f.source, osmWayId: f.osmWayId })),
      }),
    });
    return res.ok;
  } catch { return false; }
}
function scheduleServerPush(): void {
  if (!API_URL || !serverUser || syncingFromServer) return;
  window.clearTimeout(serverPushTimer);
  serverPushTimer = window.setTimeout(() => { void pushStudioToServer(); }, 800);
}
function serverFeatureToStudio(f: { id: string; kind: StudioKind; geometry: StudioFeature["geometry"]; properties: StudioFeature["properties"]; source?: string; osmWayId?: number; updated_at?: string }): StudioFeature {
  return {
    id: f.id,
    kind: f.kind,
    geometry: f.geometry,
    properties: { ...f.properties, verification: validSurveyStatus(f.properties?.verification) },
    source: f.source ?? "backend",
    osmWayId: f.osmWayId,
    updated_at: f.updated_at ?? new Date().toISOString(),
  };
}
async function pullStudioFromServer(): Promise<void> {
  if (!API_URL || !serverUser) return;
  try {
    const res = await studioApiFetch("/api/studio/features");
    if (!res.ok) return;
    const data = (await res.json()) as { features?: Array<Parameters<typeof serverFeatureToStudio>[0]> };
    if (Array.isArray(data.features) && data.features.length > 0) {
      syncingFromServer = true;
      studioFeatures = data.features.map(serverFeatureToStudio);
      selectedStudioId = null;
      commitStudioChange();
      syncingFromServer = false;
    }
  } catch { /* offline: keep local draft */ }
}
async function fetchPublicStudioFeatures(): Promise<void> {
  if (!API_URL) return;
  try {
    const res = await fetch(`${API_URL}/api/public/features`);
    if (!res.ok) return;
    const fc = (await res.json()) as { features?: Array<{ id?: unknown; properties?: Record<string, unknown>; geometry?: StudioFeature["geometry"] }> };
    if (!Array.isArray(fc.features) || fc.features.length === 0) return;
    const mapped: StudioFeature[] = [];
    for (const f of fc.features) {
      const props = f.properties ?? {};
      const kindRaw = typeof props.kind === "string" ? props.kind : "";
      if (kindRaw !== "place" && kindRaw !== "building" && kindRaw !== "road" && kindRaw !== "path") continue;
      if (!f.geometry || typeof f.id !== "string") continue;
      mapped.push({
        id: f.id,
        kind: kindRaw,
        geometry: f.geometry,
        properties: {
          ...(props as StudioFeature["properties"]),
          name: typeof props.name === "string" ? props.name : typeof props.common_name === "string" ? props.common_name : f.id,
          verification: validSurveyStatus(props.verification),
        },
        source: typeof props.source === "string" ? props.source : "backend",
        updated_at: typeof props.updated_at === "string" ? props.updated_at : new Date().toISOString(),
      });
    }
    if (mapped.length > 0) mergeStudioIntoMain(mapped);
  } catch { /* backend offline: static dataset remains authoritative */ }
}
function renderStudioAuth(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioAuthArea");
  if (!host || !studioRoleSelect) return;
  host.replaceChildren();
  requestAnimationFrame(() => syncStudioHeaderHeight());
  studioRoleSelect.disabled = Boolean(serverUser);
  if (!API_URL) {
    const span = document.createElement("span");
    span.className = "studio__auth-mode";
    span.textContent = "Local mode";
    span.title = "Set VITE_API_URL to connect the backend (see README)";
    host.appendChild(span);
    return;
  }
  if (serverUser) {
    const label = document.createElement("span");
    label.className = "studio__auth-user";
    label.textContent = `${serverUser.email} · ${serverUser.role}`;
    const out = document.createElement("button");
    out.type = "button";
    out.className = "button button--secondary button--small";
    out.textContent = "Sign out";
    out.addEventListener("click", () => {
      serverToken = null;
      serverUser = null;
      try { localStorage.removeItem(STUDIO_TOKEN_KEY); localStorage.removeItem(STUDIO_USER_KEY); } catch { /* optional */ }
      studioRoleSelect.disabled = false;
      resetAccessState();
      renderStudioAuth();
      toast("Signed out. Studio is back in local mode.");
    });
    host.append(label, out);
    return;
  }
  const email = document.createElement("input");
  email.type = "email";
  email.className = "studio__auth-input";
  email.placeholder = "Email";
  email.setAttribute("aria-label", "Studio email");
  const pass = document.createElement("input");
  pass.type = "password";
  pass.className = "studio__auth-input";
  pass.placeholder = "Password";
  pass.setAttribute("aria-label", "Studio password");
  const doAuth = async (path: string, extra: Record<string, unknown> = {}) => {
    try {
      const res = await studioApiFetch(path, { method: "POST", body: JSON.stringify({ email: email.value.trim(), password: pass.value, ...extra }) });
      const data = (await res.json().catch(() => null)) as { token?: string; user?: ServerUser; error?: string } | null;
      if (!res.ok || !data?.token || !data.user) throw new Error(data?.error || `HTTP ${res.status}`);
      serverToken = data.token;
      serverUser = data.user;
      studioRole = data.user.role;
      try {
        localStorage.setItem(STUDIO_TOKEN_KEY, serverToken);
        localStorage.setItem(STUDIO_USER_KEY, JSON.stringify(serverUser));
      } catch { /* optional */ }
      applyStudioRole();
      renderStudioAuth();
      experienceMode = "admin";
      applyAccessData(data);
      toast(`Signed in as ${data.user.email} (${data.user.role}).`);
      // Push the local draft up first so signing in never discards offline
      // work, then pull the server-authoritative set (local + server merged by id).
      await pushStudioToServer();
      await pullStudioFromServer();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Sign-in failed. Is the backend running?");
    }
  };
  const loginBtn = document.createElement("button");
  loginBtn.type = "button";
  loginBtn.className = "button button--primary button--small";
  loginBtn.textContent = "Sign in";
  loginBtn.addEventListener("click", () => void doAuth("/api/auth/login"));
  const regBtn = document.createElement("button");
  regBtn.type = "button";
  regBtn.className = "button button--secondary button--small";
  regBtn.textContent = "Register";
  regBtn.title = "Creates a normal user account, then signs you in";
  regBtn.addEventListener("click", async () => { await doAuth("/api/auth/register"); });
  const hint = document.createElement("span");
  hint.className = "studio__auth-mode";
  hint.textContent = "Register = Viewer. Admins: Sign in.";
  host.append(email, pass, loginBtn, regBtn, hint);
}
// Unsaved-work tracking: inspector edits only reach the draft when the
// inspector's Save button is clicked, and a half-drawn geometry lives only
// in draftPoints. Both must be confirmed before leaving/switching.
let studioInspectorDirty = false;
let studioGuardBypass = false;
const studioInspectorHost = studioEl.querySelector<HTMLElement>("#studioInspector");
studioInspectorHost?.addEventListener("input", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest(".studio-preset__search, .studio-tag-new-key, .studio-tag-new-value")) return;
  studioInspectorDirty = true;
});
studioInspectorHost?.addEventListener("change", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest(".studio-preset__search, .studio-tag-new-key, .studio-tag-new-value")) return;
  studioInspectorDirty = true;
});

function studioCanEdit(): boolean { return studioRole !== "viewer"; }
function denyIfViewer(): boolean {
  if (!studioCanEdit()) { toast("Viewer role is read-only. Switch role (top bar) to edit."); return true; }
  return false;
}
function applyStudioRole(): void {
  try { localStorage.setItem(STUDIO_ROLE_KEY, studioRole); } catch { /* optional */ }
  if (studioRoleSelect) studioRoleSelect.value = studioRole;
  for (const btn of studioEl.querySelectorAll<HTMLButtonElement>("[data-tool]")) {
    btn.disabled = studioRole === "viewer" && btn.dataset.tool !== "select";
  }
  if (studioPublishBtn) studioPublishBtn.disabled = studioRole === "viewer";
  const saveBtn = studioEl.querySelector<HTMLButtonElement>("#studioSaveBtn");
  if (saveBtn) saveBtn.disabled = studioRole === "viewer";
  renderStudioVersions();
}
studioRoleSelect?.addEventListener("change", () => {
  const targetRole = (studioRoleSelect.value as StudioRole) || "editor";
  if (studioInspectorDirty && !studioGuardBypass && targetRole !== studioRole) {
    const previousRole = studioRole;
    studioRoleSelect.value = previousRole;
    confirmStudioDiscard({
      title: "Unsaved feature edits",
      body: "The selected feature has unsaved inspector edits. Save them before changing role, discard them, or cancel to keep editing.",
      saveLabel: "Save & change role",
      leaveLabel: "Discard & change role",
      onProceed: () => {
        studioGuardBypass = true;
        studioInspectorDirty = false;
        studioRole = targetRole;
        applyStudioRole();
        toast(`Studio role: ${studioRole}`);
        renderInspector();
        studioGuardBypass = false;
      },
    });
    return;
  }
  studioRole = targetRole;
  applyStudioRole();
  toast(`Studio role: ${studioRole}`);
  renderInspector();
});
function studioAudit(action: string, detail: string): void {
  try {
    const raw = localStorage.getItem(STUDIO_AUDIT_KEY);
    const list: StudioAudit[] = raw ? (JSON.parse(raw) as StudioAudit[]) : [];
    list.unshift({ at: new Date().toISOString(), actor: studioRole, action, detail });
    localStorage.setItem(STUDIO_AUDIT_KEY, JSON.stringify(list.slice(0, 60)));
  } catch { /* audit is best-effort locally */ }
  renderStudioAudit();
}
function loadStudioVersions(): StudioVersion[] {
  try {
    const raw = localStorage.getItem(STUDIO_VERSIONS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as StudioVersion[]) : [];
  } catch { return []; }
}
function saveStudioVersions(v: StudioVersion[]): void {
  try { localStorage.setItem(STUDIO_VERSIONS_KEY, JSON.stringify(v.slice(0, 20))); } catch { /* optional */ }
}
function pushStudioVersion(label: string): void {
  const versions = loadStudioVersions();
  versions.unshift({
    id: `v-${Date.now().toString(36)}`,
    at: new Date().toISOString(),
    label,
    author: studioRole,
    features: JSON.parse(JSON.stringify(studioFeatures)) as StudioFeature[],
  });
  saveStudioVersions(versions);
  renderStudioVersions();
}
function geometryCentroid(geom: { type: string; coordinates: unknown }): [number, number] {
  const pts: [number, number][] = [];
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && c.length >= 2 && typeof c[0] === "number" && typeof c[1] === "number") pts.push([c[0] as number, c[1] as number]);
    else if (Array.isArray(c)) c.forEach(walk);
  };
  walk(geom.coordinates);
  if (pts.length === 0) return CAMPUS_CENTER;
  return [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];
}
function seedStudioFeatures(): StudioFeature[] {
  const out: StudioFeature[] = [];
  for (const pl of places) {
    const p = pl.properties;
    const isBuilding = pl.geometry.type === "Polygon" || pl.geometry.type === "MultiPolygon";
    out.push({
      id: p.id,
      kind: isBuilding ? "building" : "place",
      geometry: pl.geometry as StudioFeature["geometry"],
      properties: {
        name: p.common_name,
        category: p.category,
        description: p.description ?? p.review_note ?? undefined,
        photograph: p.photograph ?? undefined,
        aliases: p.aliases,
        levels: p.levels ?? null,
        height_m: typeof p.height_est_m === "number" ? p.height_est_m : null,
        verification: p.needs_review ? "provisional" : "submitted",
      },
      source: p.id.startsWith("osm-") ? "OpenStreetMap" : "places.geojson",
      updated_at: p.updated_at ?? new Date().toISOString(),
    });
  }
  for (const s of survey) {
    if (out.some((f) => f.id === s.id)) continue;
    out.push({
      id: s.id,
      kind: "place",
      geometry: { type: "Point", coordinates: [s.lng, s.lat] },
      properties: { name: s.name, category: s.category, description: s.notes || undefined, photograph: s.photograph, aliases: s.aliases, verification: s.status },
      source: "field survey",
      updated_at: s.updated_at ?? s.collected_at,
    });
  }
  for (const pth of surveyPaths) {
    if (out.some((f) => f.id === pth.id)) continue;
    out.push({
      id: pth.id,
      kind: "path",
      geometry: { type: "LineString", coordinates: pth.points },
      properties: { name: pth.name, description: pth.notes || undefined, road_type: "footway", verification: pth.status },
      source: "field survey",
      updated_at: pth.updated_at ?? pth.collected_at,
    });
  }
  return out;
}
function persistStudioDraft(): void {
  if (!appSettings.studioAutosave) {
    if (studioDraftStatus) studioDraftStatus.textContent = `Autosave off · ${studioFeatures.length} features in memory`;
    return;
  }
  try { localStorage.setItem(STUDIO_DRAFT_KEY, JSON.stringify(studioFeatures)); } catch { /* storage full/unavailable */ }
  if (studioDraftStatus) studioDraftStatus.textContent = `Draft autosaved ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} · ${studioFeatures.length} features`;
}
function loadStudioDraft(): void {
  if (studioLoaded) return;
  if (places.length === 0 && !localStorage.getItem(STUDIO_DRAFT_KEY)) return; // wait until the places dataset has loaded, then seed properly
  studioLoaded = true;
  try {
    const raw = localStorage.getItem(STUDIO_DRAFT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        studioFeatures = parsed as StudioFeature[];
        if (studioDraftStatus) studioDraftStatus.textContent = `Draft recovered · ${studioFeatures.length} features`;
        return;
      }
    }
  } catch { /* seed below */ }
  studioFeatures = seedStudioFeatures();
  persistStudioDraft();
}
function ensureStudioLayers(): void {
  if (map.getSource("studio-features")) return;
  map.addSource("studio-features", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addSource("studio-selected", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addSource("studio-draft", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addSource("studio-preview", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  const beforeId = map.getStyle().layers?.find((l) => l.type === "symbol")?.id;
  map.addLayer({ id: "studio-poly-fill", type: "fill", source: "studio-features", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": ["case", ["==", ["get", "kind"], "building"], "#4f8ff7", "#22c55e"], "fill-opacity": 0.35 } }, beforeId);
  map.addLayer({ id: "studio-lines-road", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "road"], ["!=", ["get", "road_type"], "bridge"], ["!=", ["get", "road_type"], "tunnel"], ["!=", ["get", "covered"], "yes"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["match", ["get", "road_type"], "primary", "#dc2626", "trunk", "#b91c1c", "motorway", "#991b1b", "secondary", "#ea580c", "service", "#a8a29e", "#f59e0b"], "line-width": ["interpolate", ["linear"], ["zoom"], 13, 2.5, 16, 4, 18, 7], "line-opacity": 0.95 } }, beforeId);
  map.addLayer({ id: "studio-lines-road-covered", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "road"], ["==", ["get", "covered"], "yes"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#f59e0b", "line-width": ["interpolate", ["linear"], ["zoom"], 13, 2.5, 16, 4, 18, 6], "line-dasharray": [2, 1.4], "line-opacity": 0.95 } }, beforeId);
  map.addLayer({ id: "studio-lines-path", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "path"], ["!=", ["get", "road_type"], "steps"], ["!=", ["get", "road_type"], "corridor"], ["!=", ["get", "road_type"], "bridge"], ["!=", ["get", "road_type"], "tunnel"], ["!=", ["get", "covered"], "yes"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["match", ["get", "road_type"], "cycleway", "#38bdf8", "#22c55e"], "line-width": ["interpolate", ["linear"], ["zoom"], 13, 1.5, 16, 2.5, 18, 4], "line-opacity": 0.95 } }, beforeId);
  map.addLayer({ id: "studio-lines-path-covered", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "path"], ["any", ["==", ["get", "covered"], "yes"], ["==", ["get", "road_type"], "corridor"]]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#2dd4bf", "line-width": ["interpolate", ["linear"], ["zoom"], 13, 1.8, 16, 3, 18, 4.5], "line-dasharray": [2, 1.4], "line-opacity": 0.95 } }, beforeId);
  map.addLayer({ id: "studio-lines-path-steps", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["==", ["get", "kind"], "path"], ["==", ["get", "road_type"], "steps"]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#c084fc", "line-width": 3, "line-dasharray": [1.2, 1], "line-opacity": 0.95 } }, beforeId);
  map.addLayer({ id: "studio-lines-bridge", type: "line", source: "studio-features", filter: ["all", ["==", ["geometry-type"], "LineString"], ["any", ["==", ["get", "road_type"], "bridge"], ["==", ["get", "road_type"], "tunnel"]]], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": ["match", ["get", "road_type"], "tunnel", "#334155", "#94a3b8"], "line-width": 4, "line-dasharray": [3, 2], "line-opacity": 0.95 } }, beforeId);
  map.addLayer({ id: "studio-points", type: "circle", source: "studio-features", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 6, "circle-color": ["case", ["==", ["get", "kind"], "building"], "#4f8ff7", "#e11d2e"], "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, beforeId);
  map.addLayer({ id: "studio-selected-line", type: "line", source: "studio-selected", filter: ["!=", ["geometry-type"], "Point"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#e11d2e", "line-width": 5, "line-opacity": 0.55 } }, beforeId);
  map.addLayer({ id: "studio-selected-point", type: "circle", source: "studio-selected", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 10, "circle-color": "rgba(225,29,46,0.25)", "circle-stroke-color": "#e11d2e", "circle-stroke-width": 2 } }, beforeId);
  map.addLayer({ id: "studio-draft-fill", type: "fill", source: "studio-draft", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#22d3ee", "fill-opacity": 0.25 } }, beforeId);
  map.addLayer({ id: "studio-draft-line", type: "line", source: "studio-draft", filter: ["!=", ["geometry-type"], "Point"], paint: { "line-color": "#22d3ee", "line-width": 3, "line-dasharray": [2, 1.5] } }, beforeId);
  map.addLayer({ id: "studio-draft-points", type: "circle", source: "studio-draft", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 5, "circle-color": "#22d3ee", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, beforeId);
  map.addLayer({ id: "studio-preview-fill", type: "fill", source: "studio-preview", filter: ["==", ["geometry-type"], "Polygon"], paint: { "fill-color": "#e879f9", "fill-opacity": 0.18 } }, beforeId);
  map.addLayer({ id: "studio-preview-line", type: "line", source: "studio-preview", filter: ["!=", ["geometry-type"], "Point"], layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#e879f9", "line-width": 3.5, "line-dasharray": [2, 1.2] } }, beforeId);
  map.addLayer({ id: "studio-preview-point", type: "circle", source: "studio-preview", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 6, "circle-color": "#e879f9", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } }, beforeId);
}
function studioFeatureFC(): { type: "FeatureCollection"; features: unknown[] } {
  return {
    type: "FeatureCollection",
    features: studioFeatures.filter((f) => visibleKinds.has(f.kind)).map((f) => ({
      type: "Feature",
      id: f.id,
      properties: { id: f.id, kind: f.kind, name: f.properties.name, road_type: f.properties.road_type ?? "", covered: f.properties.covered ?? "", surface: f.properties.surface ?? "" },
      geometry: f.geometry,
    })),
  };
}
function refreshStudioLayers(): void {
  ensureStudioLayers();
  (map.getSource("studio-features") as maplibregl.GeoJSONSource).setData(studioFeatureFC() as never);
  const sel = studioFeatures.find((f) => f.id === selectedStudioId);
  const selectedIds = selectedStudioIds.length > 0 ? selectedStudioIds : (sel ? [sel.id] : []);
  (map.getSource("studio-selected") as maplibregl.GeoJSONSource).setData({
    type: "FeatureCollection",
    features: studioFeatures.filter((x) => selectedIds.includes(x.id)).map((x) => ({ type: "Feature", properties: { id: x.id }, geometry: x.geometry })),
  } as never);
  syncBuildingModels();
}
function pushUndoSnapshot(label = "Edit"): void {
  undoStack.push({ label, state: JSON.stringify(studioFeatures), count: studioFeatures.length });
  if (undoStack.length > appSettings.studioUndoLimit) undoStack.shift();
  redoStack = [];
  updateStudioUndoButtons();
  renderStudioHistory();
}
function renderStudioHistory(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioHistory");
  if (!host) return;
  host.replaceChildren();
  if (undoStack.length === 0 && redoStack.length === 0) {
    host.appendChild(mk("div", "studio__hint", "Undoable operations this session will appear here."));
    return;
  }
  undoStack.slice().reverse().forEach((entry, fromTop) => {
    const btn = mk("button", "studio-history__row", `${entry.label} · ${entry.count} features`);
    btn.type = "button";
    btn.title = `Click to undo back to before “${entry.label}”`;
    btn.addEventListener("click", () => {
      for (let i = 0; i <= fromTop; i++) undoStudio();
    });
    host.appendChild(btn);
  });
  redoStack.slice().reverse().forEach((entry) => {
    const row = mk("button", "studio-history__row studio-history__row--redo", `↷ ${entry.label}`);
    row.type = "button";
    row.title = "Click to redo this operation";
    row.addEventListener("click", () => redoStudio());
    host.appendChild(row);
  });
}
function updateStudioUndoButtons(): void {
  if (studioUndoBtn) studioUndoBtn.disabled = undoStack.length === 0;
  if (studioRedoBtn) studioRedoBtn.disabled = redoStack.length === 0;
}
function commitStudioChange(): void {
  persistStudioDraft();
  refreshStudioLayers();
  renderFeatureList();
  renderInspector();
  renderVertexMarkers();
  updateStudioChangeCounts();
  updateStudioMeasure();
  scheduleServerPush();
}
function undoStudio(): void {
  const prev = undoStack.pop();
  if (!prev) return;
  redoStack.push({ label: prev.label, state: JSON.stringify(studioFeatures), count: studioFeatures.length });
  studioFeatures = JSON.parse(prev.state) as StudioFeature[];
  selectedStudioId = null;
  selectedStudioIds = [];
  selectedVertex = null;
  updateStudioUndoButtons();
  commitStudioChange();
  renderStudioHistory();
  updateStudioSelInfo();
}
function redoStudio(): void {
  const next = redoStack.pop();
  if (!next) return;
  undoStack.push({ label: next.label, state: JSON.stringify(studioFeatures), count: studioFeatures.length });
  studioFeatures = JSON.parse(next.state) as StudioFeature[];
  selectedStudioId = null;
  selectedStudioIds = [];
  selectedVertex = null;
  updateStudioUndoButtons();
  commitStudioChange();
  renderStudioHistory();
  updateStudioSelInfo();
}
studioUndoBtn?.addEventListener("click", undoStudio);
studioRedoBtn?.addEventListener("click", redoStudio);
const KIND_LABELS: Record<StudioKind, string> = { place: "Places", building: "Buildings", road: "Roads", path: "Footpaths" };
const studioKindOpacity: Record<StudioKind, number> = { place: 1, building: 1, road: 1, path: 1 };
function setStudioKindOpacity(kind: StudioKind, v: number): void {
  studioKindOpacity[kind] = v;
  const set = (id: string, prop: "circle-opacity" | "fill-opacity" | "line-opacity", val: number) => { if (map.getLayer(id)) map.setPaintProperty(id, prop, val); };
  if (kind === "place") set("studio-points", "circle-opacity", 0.9 * v);
  else if (kind === "building") set("studio-poly-fill", "fill-opacity", 0.35 * v);
  else if (kind === "road") set("studio-lines-road", "line-opacity", 0.95 * v);
  else set("studio-lines-path", "line-opacity", 0.95 * v);
}
function applyStudioCategoryFilters(): void {
  const hidden: string[] = [];
  if (!studioOverlayCats.transport) hidden.push("transport");
  if (!studioOverlayCats.parking) hidden.push("parking");
  if (!studioOverlayCats.boundaries) hidden.push("grounds", "residential_area");
  const build = (base: unknown): unknown => {
    const terms: unknown[] = [];
    if (base) terms.push(base);
    for (const c of hidden) terms.push(["!=", ["get", "category"], c]);
    if (terms.length === 0) return null;
    return terms.length === 1 ? terms[0] : ["all", ...terms];
  };
  const apply = (id: string, base: unknown) => { if (map.getLayer(id)) map.setFilter(id, build(base) as never); };
  apply("places-fill", null);
  apply("places-points", ["==", ["geometry-type"], "Point"]);
  apply("places-labels", null);
}
function capturePlacesFilters(): Map<string, unknown> {
  const m = new Map<string, unknown>();
  for (const id of ["places-fill", "places-points", "places-labels"]) {
    if (map.getLayer(id)) m.set(id, map.getFilter(id));
  }
  return m;
}
function restorePlacesFilters(saved: Map<string, unknown>): void {
  for (const [id, filter] of saved) {
    if (map.getLayer(id)) map.setFilter(id, filter as never);
  }
}
function renderStudioLayersPanel(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioLayers");
  if (!host) return;
  host.replaceChildren();
  for (const kind of Object.keys(KIND_LABELS) as StudioKind[]) {
    const row = document.createElement("label");
    row.className = "settings-row studio-layer-row";
    const label = document.createElement("span");
    label.textContent = `${KIND_LABELS[kind]} (${studioFeatures.filter((f) => f.kind === kind).length})`;
    const opacity = document.createElement("input");
    opacity.type = "range";
    opacity.min = "10";
    opacity.max = "100";
    opacity.value = String(Math.round(studioKindOpacity[kind] * 100));
    opacity.className = "studio-layer-opacity";
    opacity.setAttribute("aria-label", `${KIND_LABELS[kind]} opacity`);
    opacity.title = `${KIND_LABELS[kind]} opacity`;
    opacity.addEventListener("input", () => setStudioKindOpacity(kind, Number(opacity.value) / 100));
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = visibleKinds.has(kind);
    toggle.setAttribute("aria-label", `Show ${KIND_LABELS[kind]}`);
    toggle.addEventListener("change", () => {
      if (toggle.checked) visibleKinds.add(kind); else visibleKinds.delete(kind);
      refreshStudioLayers();
    });
    row.append(label, opacity, toggle);
    host.appendChild(row);
    const toolsRow = document.createElement("div");
    toolsRow.className = "studio-layer-tools";
    const lockBtn = mk("button", `button button--secondary button--small studio-layer-lock${studioLockedKinds.has(kind) ? " button--active" : ""}`, studioLockedKinds.has(kind) ? `Unlock ${KIND_LABELS[kind]}` : `Lock ${KIND_LABELS[kind]}`);
    lockBtn.type = "button";
    lockBtn.dataset.kind = kind;
    lockBtn.setAttribute("aria-pressed", String(studioLockedKinds.has(kind)));
    lockBtn.addEventListener("click", () => {
      if (studioLockedKinds.has(kind)) studioLockedKinds.delete(kind); else studioLockedKinds.add(kind);
      renderStudioLayersPanel();
      renderVertexMarkers();
      toast(studioLockedKinds.has(kind) ? `${KIND_LABELS[kind]} locked — its features can no longer be edited.` : `${KIND_LABELS[kind]} unlocked.`);
    });
    const isolateBtn = mk("button", "button button--secondary button--small studio-layer-isolate", "Isolate");
    isolateBtn.type = "button";
    isolateBtn.title = `Show only ${KIND_LABELS[kind]}`;
    isolateBtn.addEventListener("click", () => {
      visibleKinds.clear();
      visibleKinds.add(kind);
      refreshStudioLayers();
      renderStudioLayersPanel();
    });
    const selectAllBtn = mk("button", "button button--secondary button--small studio-layer-selectall", "Select all");
    selectAllBtn.type = "button";
    const kindIds = studioFeatures.filter((x) => x.kind === kind).map((x) => x.id);
    selectAllBtn.disabled = kindIds.length === 0;
    selectAllBtn.addEventListener("click", () => {
      selectedStudioIds = [...kindIds];
      selectedStudioId = kindIds[kindIds.length - 1] ?? null;
      selectedVertex = null;
      refreshStudioLayers();
      renderFeatureList();
      renderInspector();
      updateStudioSelInfo();
    });
    toolsRow.append(lockBtn, isolateBtn, selectAllBtn);
    host.appendChild(toolsRow);
  }
  const extra = (labelText: string, checked: boolean, onChange: (v: boolean) => void): void => {
    const row = document.createElement("label");
    row.className = "settings-row studio-layer-row";
    const label = document.createElement("span");
    label.textContent = labelText;
    const toggle = document.createElement("input");
    toggle.type = "checkbox";
    toggle.checked = checked;
    toggle.setAttribute("aria-label", labelText);
    toggle.addEventListener("change", () => onChange(toggle.checked));
    row.append(label, toggle);
    host.appendChild(row);
  };
  extra("3D buildings", mapPreferences.buildings3d && !mapPreferences.reducedDetail, (v) => {
    mapPreferences.buildings3d = v;
    if (v) mapPreferences.reducedDetail = false;
    applyFootprintVisibility();
    saveMapPreferences();
    syncModeButtons();
  });
  extra("Terrain", mapPreferences.terrain, (v) => {
    mapPreferences.terrain = v;
    if (v) mapPreferences.buildings3d = true;
    setTerrain(v);
    applyFootprintVisibility();
    saveMapPreferences();
    syncModeButtons();
  });
  extra("Surveyed features", mapPreferences.surveyPins, (v) => {
    mapPreferences.surveyPins = v;
    setLayerGroupVisibility(["survey-points"], v);
    setLayerGroupVisibility(["survey-labels"], v && mapPreferences.placeLabels);
    saveMapPreferences();
  });
  extra("Place labels", mapPreferences.placeLabels, (v) => {
    mapPreferences.placeLabels = v;
    setLayerGroupVisibility(["places-labels"], v);
    setLayerGroupVisibility(["survey-labels"], v && mapPreferences.surveyPins);
    saveMapPreferences();
  });
  extra("Transport places", studioOverlayCats.transport, (v) => { studioOverlayCats.transport = v; applyStudioCategoryFilters(); });
  extra("Parking places", studioOverlayCats.parking, (v) => { studioOverlayCats.parking = v; applyStudioCategoryFilters(); });
  extra("Boundaries & grounds", studioOverlayCats.boundaries, (v) => { studioOverlayCats.boundaries = v; applyStudioCategoryFilters(); });
  extra("3D building models (authored)", buildingModelsVisible, (v) => { buildingModelsVisible = v; applyFootprintVisibility(); syncBuildingModels(true); });
  extra("Surveyed paths (reference)", true, (v) => { setLayerGroupVisibility(["survey-paths-line"], v); });
  host.appendChild(mk("div", "studio__hint", "Road colours: primary red, secondary orange, campus amber, service grey; footpaths green, cycleways blue, covered walkways teal dashed, steps purple, bridges grey, tunnels dark. Lock protects a layer from editing; Isolate shows one kind; Select all selects the whole layer."));
}
/* --- Background imagery (iD-style selector, studio-scoped) -------------
 * Sources with attribution/tracing notes. Esri World Imagery follows
 * Esri's community tracing terms; OSM Standard is CC BY-SA. Bing imagery
 * is intentionally not offered: current Bing tile services require a
 * paid key and are not licensed for this use. Alignment offsets are not
 * supported by MapLibre raster layers, so the panel simply says so. */
const STUDIO_BG_INFO: Record<typeof studioBgState.source, string> = {
  vector: "OpenStreetMap vector basemap — © OpenStreetMap contributors / OpenFreeMap (ODbL). Tracing permitted.",
  "osm-standard": "OSM Standard raster — © OpenStreetMap contributors (CC BY-SA 2.0). Tracing permitted.",
  satellite: "Esri World Imagery — © Esri, Maxar, Earthstar Geographics. Tracing: follow Esri community terms.",
};
let osmStandardLayerReady = false;
let studioBgInitialized = false;
function ensureOsmStandardLayer(): void {
  if (osmStandardLayerReady) return;
  osmStandardLayerReady = true;
  if (!map.getSource("osm-standard")) {
    map.addSource("osm-standard", { type: "raster", tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"], tileSize: 256, attribution: "© OpenStreetMap contributors (CC BY-SA)" });
  }
  if (!map.getLayer("osm-standard")) {
    map.addLayer({ id: "osm-standard", type: "raster", source: "osm-standard", layout: { visibility: "none" } }, map.getStyle().layers?.find((l) => l.type === "symbol")?.id);
  }
}
function applyStudioBackground(source: typeof studioBgState.source, opacity = studioBgState.opacity): void {
  studioBgState.source = source;
  studioBgState.opacity = opacity;
  for (const radio of studioEl.querySelectorAll<HTMLInputElement>('input[name="studio-bg-src"]')) {
    radio.checked = radio.value === source;
  }
  const op = studioEl.querySelector<HTMLInputElement>("#studioBgOpacity");
  if (op) op.value = String(Math.round(opacity * 100));
  studioEl.dataset.background = source;
  studioEl.dataset.bgOpacity = String(opacity);
  if (source === "satellite") {
    if (!satelliteLayerReady) { toast("Satellite imagery is still loading."); return; }
    setBasemap(true);
    if (map.getLayer("osm-standard")) map.setLayoutProperty("osm-standard", "visibility", "none");
    if (map.getLayer("satellite-imagery")) map.setPaintProperty("satellite-imagery", "raster-opacity", opacity);
  } else {
    setBasemap(false);
    ensureOsmStandardLayer();
    if (map.getLayer("osm-standard")) {
      map.setLayoutProperty("osm-standard", "visibility", source === "osm-standard" ? "visible" : "none");
      if (source === "osm-standard") map.setPaintProperty("osm-standard", "raster-opacity", opacity);
    }
  }
  const info = studioEl.querySelector<HTMLElement>("#studioBgInfo");
  if (info) info.textContent = `${STUDIO_BG_INFO[source]} Alignment offset is not supported by this map engine.`;
  syncStudioHeaderHeight();
}
for (const radio of studioEl.querySelectorAll<HTMLInputElement>('input[name="studio-bg-src"]')) {
  radio.addEventListener("change", () => {
    if (radio.checked) applyStudioBackground(radio.value as typeof studioBgState.source);
  });
}
studioEl.querySelector<HTMLInputElement>("#studioBgOpacity")?.addEventListener("input", (e) => {
  applyStudioBackground(studioBgState.source, Number((e.target as HTMLInputElement).value) / 100);
});
studioEl.querySelector<HTMLButtonElement>("#studioShortcutsBtn")?.addEventListener("click", () => {
  setStudioPanel("help");
});
function renderFeatureList(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioFeatureList");
  if (!host) return;
  host.replaceChildren();
  renderStudioLayersPanel();
  const query = studioListQuery.trim().toLowerCase();
  const matches = (f: StudioFeature): boolean =>
    !query ||
    (f.properties.name || "").toLowerCase().includes(query) ||
    KIND_LABELS[f.kind].toLowerCase().includes(query) ||
    (f.properties.category ?? "").toLowerCase().includes(query) ||
    (f.properties.road_type ?? "").toLowerCase().includes(query) ||
    f.id.toLowerCase().includes(query);
  if (studioFeatures.length === 0) {
    host.appendChild(mk("div", "studio__hint", "No features yet — draw one with the tools above."));
    return;
  }
  let shown = 0;
  for (const kind of Object.keys(KIND_LABELS) as StudioKind[]) {
    const items = studioFeatures.filter((f) => f.kind === kind && matches(f));
    if (items.length === 0) continue;
    shown += items.length;
    host.appendChild(mk("div", "panel-section-title", `${KIND_LABELS[kind]} (${items.length})`));
    for (const f of items) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = `studio-feature-row${selectedStudioIds.includes(f.id) ? " studio-feature-row--active" : ""}`;
      const nm = document.createElement("span");
      nm.textContent = f.properties.name || "(unnamed)";
      const chip = document.createElement("span");
      chip.className = `survey-status survey-status--${f.properties.verification}`;
      chip.textContent = f.properties.verification;
      const chipsWrap = document.createElement("span");
      chipsWrap.className = "studio-feature-row__chips";
      const syncRec = getGeoSyncService()?.getRecord(f.id);
      const syncStatus = syncRec?.status ?? (publishedIdSet().has(f.id) ? "synchronized" : "draft");
      const syncChip = document.createElement("span");
      syncChip.className = `survey-status sync-status sync-status--${syncStatus}`;
      syncChip.textContent = ({ draft: "Draft", validating: "Validating", published: "Published", synchronizing: "Syncing…", synchronized: "Synced", failed: "Sync failed", "needs-review": "Needs review" } as Record<string, string>)[syncStatus] ?? syncStatus;
      syncChip.title = syncRec?.message ?? (syncStatus === "draft" ? "Not published yet — Publish registers this feature automatically" : "Registered from the published dataset");
      chipsWrap.append(chip, syncChip);
      b.append(nm, chipsWrap);
      b.addEventListener("click", (e) => {
        selectStudioFeature(f.id, true, { additive: e.shiftKey });
      });
      host.appendChild(b);
    }
  }
  if (shown === 0) host.appendChild(mk("div", "studio__hint", `No features match “${studioListQuery.trim()}”.`));
}
function updateStudioSelInfo(): void {
  const el = studioEl.querySelector<HTMLElement>("#studioSelInfo");
  if (!el) return;
  el.textContent = selectedStudioIds.length === 0
    ? "No selection"
    : selectedStudioIds.length === 1
      ? `Selected: ${studioFeatures.find((x) => x.id === selectedStudioId)?.properties.name || selectedStudioId}`
      : `${selectedStudioIds.length} features selected`;
  updateStudioMeasure();
}
function applyStudioSelection(id: string | null, fly: boolean, additive = false): void {
  if (!id) {
    selectedStudioIds = [];
    selectedStudioId = null;
  } else if (additive) {
    if (selectedStudioIds.includes(id)) {
      selectedStudioIds = selectedStudioIds.filter((x) => x !== id);
      selectedStudioId = selectedStudioIds[selectedStudioIds.length - 1] ?? null;
    } else {
      selectedStudioIds = [...selectedStudioIds, id];
      selectedStudioId = id;
    }
  } else {
    selectedStudioIds = [id];
    selectedStudioId = id;
  }
  if (selectedStudioId && !selectedStudioIds.includes(selectedStudioId)) selectedStudioIds = [selectedStudioId];
  if (!selectedStudioId) selectedStudioIds = [];
  selectedVertex = null;
  const f = studioFeatures.find((x) => x.id === selectedStudioId);
  if (f && fly) {
    const c = geometryCentroid(f.geometry);
    map.flyTo({ center: c, zoom: Math.max(map.getZoom(), 16), duration: 600 });
  }
  refreshStudioLayers();
  renderFeatureList();
  renderInspector();
  renderVertexMarkers();
  updateStudioSelInfo();
}
function selectStudioFeature(id: string | null, fly = false, opts?: { additive?: boolean }): void {
  const additive = opts?.additive === true;
  let resultingPrimary: string | null;
  if (!id) resultingPrimary = null;
  else if (additive && selectedStudioIds.includes(id)) {
    resultingPrimary = id === selectedStudioId ? (selectedStudioIds.filter((x) => x !== id).pop() ?? null) : selectedStudioId;
  } else resultingPrimary = id;
  if (resultingPrimary !== selectedStudioId && studioInspectorDirty && !studioGuardBypass) {
    confirmStudioDiscard({
      title: "Unsaved feature edits",
      body: "The selected feature has unsaved inspector edits. Save them before switching, discard them, or cancel to keep editing.",
      saveLabel: "Save & switch",
      leaveLabel: "Discard & switch",
      onProceed: () => {
        studioGuardBypass = true;
        studioInspectorDirty = false;
        applyStudioSelection(id, fly, additive);
        studioGuardBypass = false;
      },
    });
    return;
  }
  applyStudioSelection(id, fly, additive);
}
function collectCoords(geom: { coordinates: unknown }): [number, number][] {
  const pts: [number, number][] = [];
  const walk = (c: unknown): void => {
    if (Array.isArray(c) && c.length >= 2 && typeof c[0] === "number" && typeof c[1] === "number") pts.push([c[0] as number, c[1] as number]);
    else if (Array.isArray(c)) c.forEach(walk);
  };
  walk(geom.coordinates);
  return pts;
}
function snapPoint(pt: [number, number]): [number, number] {
  if (!appSettings.studioSnap) return pt;
  const target = map.project(pt as unknown as maplibregl.LngLatLike);
  let bestVertex: [number, number] | null = null;
  let bestVertexPx = appSettings.studioSnapTolerancePx;
  let bestSeg: [number, number] | null = null;
  let bestSegPx = Math.max(4, appSettings.studioSnapTolerancePx - 4);
  const considerVertex = (c: [number, number]) => {
    const px = map.project(c as unknown as maplibregl.LngLatLike);
    const d = Math.hypot(px.x - target.x, px.y - target.y);
    if (d < bestVertexPx) { bestVertexPx = d; bestVertex = c; }
  };
  const considerSegment = (a: [number, number], b: [number, number]) => {
    const pa = map.project(a as unknown as maplibregl.LngLatLike);
    const pb = map.project(b as unknown as maplibregl.LngLatLike);
    const dx = pb.x - pa.x, dy = pb.y - pa.y;
    const len2 = dx * dx + dy * dy || 1;
    const t = Math.max(0, Math.min(1, ((target.x - pa.x) * dx + (target.y - pa.y) * dy) / len2));
    const cx = pa.x + dx * t, cy = pa.y + dy * t;
    const d = Math.hypot(cx - target.x, cy - target.y);
    if (d < bestSegPx) {
      bestSegPx = d;
      bestSeg = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
    }
  };
  const considerLine = (pts: [number, number][], closed: boolean) => {
    pts.forEach((p) => considerVertex(p));
    for (let i = 0; i + 1 < pts.length; i++) considerSegment(pts[i], pts[i + 1]);
    if (closed && pts.length > 2) considerSegment(pts[pts.length - 1], pts[0]);
  };
  for (const f of studioFeatures) {
    for (const ring of featureRings(f)) considerLine(ring.pts, f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon");
  }
  for (const pth of surveyPaths) considerLine(pth.points, false);
  return bestVertex ?? bestSeg ?? pt;
}
function clearDraftVisuals(): void {
  for (const m of draftMarkers) m.remove();
  draftMarkers = [];
  const src = map.getSource("studio-draft") as maplibregl.GeoJSONSource | undefined;
  src?.setData({ type: "FeatureCollection", features: [] });
}
function renderDraftVisuals(): void {
  ensureStudioLayers();
  for (const m of draftMarkers) m.remove();
  draftMarkers = draftPoints.map((c) => new maplibregl.Marker({ color: "#22d3ee" }).setLngLat(c).addTo(map));
  const kind = studioTool;
  const features: unknown[] = [];
  if (draftPoints.length >= 2 && kind !== "building") {
    features.push({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: draftPoints } });
  }
  if ((kind === "building" || kind === "hole") && draftPoints.length >= 3) {
    features.push({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [[...draftPoints, draftPoints[0]]] } });
  }
  for (const c of draftPoints) features.push({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: c } });
  (map.getSource("studio-draft") as maplibregl.GeoJSONSource).setData({ type: "FeatureCollection", features } as never);
}
function newStudioId(kind: StudioKind): string {
  return `studio-${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}
function finishDraft(): void {
  // Dedupe consecutive near-identical points (double-click fires clicks too)
  let pts: [number, number][] = [];
  for (const p of draftPoints) {
    const last = pts[pts.length - 1];
    if (!last || haversineM(last, p) >= 2) pts.push(p);
  }
  if (drawMode === "freehand" && (studioTool === "road" || studioTool === "path")) {
    const simplified = simplifyLine(pts, 1.2);
    if (simplified.length >= 2) pts = simplified;
  }
  draftPoints = pts;
  if (studioTool === "hole") {
    const target = studioFeatures.find((x) => x.id === holeTargetId);
    if (!target) { toast("Select a building first, then choose Add hole."); return; }
    if (pts.length < 3) { toast("A hole needs at least 3 points. Keep clicking, or press Esc to cancel."); return; }
    if (target.geometry.type !== "Polygon" && target.geometry.type !== "MultiPolygon") { toast("Holes apply to building polygons."); return; }
    pushUndoSnapshot("Add hole");
    const ring: [number, number][] = [...pts, pts[0]];
    if (target.geometry.type === "Polygon") {
      target.geometry = { type: "Polygon", coordinates: [...(target.geometry.coordinates as [number, number][][]), ring] };
    } else {
      const polys = JSON.parse(JSON.stringify(target.geometry.coordinates)) as [number, number][][][];
      polys[0].push(ring);
      target.geometry = { type: "MultiPolygon", coordinates: polys };
    }
    target.updated_at = new Date().toISOString();
    draftPoints = []; clearDraftVisuals();
    holeTargetId = null;
    setStudioTool("select");
    commitStudioChange();
    selectStudioFeature(target.id);
    studioAudit("hole", target.id);
    return;
  }
  if (studioTool === "building") {
    if (pts.length < 3) { toast("A building needs at least 3 points. Keep clicking, or press Esc to cancel."); return; }
    pushUndoSnapshot("Create building");
    const f: StudioFeature = {
      id: newStudioId("building"), kind: "building",
      geometry: { type: "Polygon", coordinates: [[...pts, pts[0]]] },
      properties: { name: "", category: "academic_block", verification: "provisional" },
      source: "studio", updated_at: new Date().toISOString(),
    };
    studioFeatures.push(f);
    draftPoints = []; clearDraftVisuals();
    setStudioTool("select");
    commitStudioChange();
    selectStudioFeature(f.id);
    studioAudit("create", `building ${f.id}`);
    return;
  }
  if (studioTool === "road" || studioTool === "path") {
    if (pts.length < 2) { toast("A line needs at least 2 points. Keep clicking, or press Esc to cancel."); return; }
    const kind = studioTool;
    if (continueTargetId) {
      const target = studioFeatures.find((x) => x.id === continueTargetId);
      continueTargetId = null;
      if (target && target.geometry.type === "LineString") {
        const coords = (target.geometry.coordinates as [number, number][]).slice();
        const fromStart = haversineM(pts[0], coords[0]) <= haversineM(pts[0], coords[coords.length - 1]);
        const merged = fromStart ? [...pts.slice(1).reverse(), ...coords] : [...coords, ...pts];
        const dedupedMerged: [number, number][] = [];
        for (const p of merged) {
          const lastPt = dedupedMerged[dedupedMerged.length - 1];
          if (!lastPt || haversineM(lastPt, p) >= 2) dedupedMerged.push(p);
        }
        coords.length = 0;
        coords.push(...dedupedMerged);
        if (coords.length < 3) { toast("Click at least one new point beyond the existing endpoint."); return; }
        pushUndoSnapshot(`Continue ${kind}`);
        target.geometry = { ...target.geometry, coordinates: coords };
        target.updated_at = new Date().toISOString();
        draftPoints = []; clearDraftVisuals();
        setStudioTool("select");
        commitStudioChange();
        selectStudioFeature(target.id);
        studioAudit("continue", `${kind} ${target.id}`);
        return;
      }
    }
    pushUndoSnapshot(`Create ${kind}`);
    const f: StudioFeature = {
      id: newStudioId(kind), kind,
      geometry: { type: "LineString", coordinates: pts },
      properties: { name: "", road_type: kind === "path" ? "footway" : "residential", pedestrian: "yes", vehicle: kind === "road" ? "yes" : "no", verification: "provisional" },
      source: "studio", updated_at: new Date().toISOString(),
    };
    studioFeatures.push(f);
    draftPoints = []; clearDraftVisuals();
    setStudioTool("select");
    commitStudioChange();
    selectStudioFeature(f.id);
    studioAudit("create", `${kind} ${f.id}`);
  }
}
function setStudioTool(tool: typeof studioTool): void {
  if (draftPoints.length > 0 && !studioGuardBypass) {
    confirmStudioDiscard({
      title: "Discard unfinished drawing?",
      body: `You have drawn ${draftPoints.length} point${draftPoints.length === 1 ? "" : "s"} that have not been saved as a feature yet. Switching tools discards this drawing.`,
      leaveLabel: "Discard drawing",
      onProceed: () => {
        studioGuardBypass = true;
        setStudioTool(tool);
        studioGuardBypass = false;
      },
    });
    return;
  }
  studioTool = tool;
  draftPoints = [];
  continueTargetId = null;
  if (tool !== "hole") holeTargetId = null;
  studioSplitPending = null;
  snapGuideMarker?.remove();
  snapGuideMarker = null;
  clearDraftVisuals();
  for (const btn of studioEl.querySelectorAll<HTMLButtonElement>("[data-tool]")) {
    btn.classList.toggle("tool-btn--active", btn.dataset.tool === tool);
  }
  /* Floating segmented control: Line also lights for footpaths, Area for holes. */
  for (const seg of studioEl.querySelectorAll<HTMLButtonElement>(".studio-seg")) {
    const t = seg.dataset.tool;
    seg.classList.toggle("tool-btn--active",
      (t === "place" && tool === "place") ||
      (t === "road" && (tool === "road" || tool === "path")) ||
      (t === "building" && (tool === "building" || tool === "hole")));
  }
  const hints: Record<string, string> = {
    select: "Click a feature to select it. Use Edit vertices to drag its points.",
    place: "Click the map to drop a new place, then name it in the inspector.",
    building: "Click corners of the footprint. Double-click (or Enter) to finish, Esc to cancel.",
    road: "Click along the road centreline. Double-click to finish. Endpoints snap to nearby junctions.",
    path: "Click along the footpath. Double-click to finish. Endpoints snap to nearby junctions.",
    edit: "Drag vertices to reshape. Click a white midpoint to add a vertex; click a vertex then Delete to remove it.",
    delete: "Click a feature to delete it (confirmation asked).",
    hole: "Click points inside the building to draw a hole. Double-click (or Enter) to finish, Esc to cancel.",
  };
  if (studioToolHint) studioToolHint.textContent = (hints[tool] ?? "") + (drawMode === "freehand" && (tool === "road" || tool === "path" || tool === "building" || tool === "hole") ? " Freehand tracing is ON: hold, trace, release." : "");
  const freehandBtn = studioEl.querySelector<HTMLButtonElement>("#studioFreehandBtn");
  freehandBtn?.setAttribute("aria-pressed", String(drawMode === "freehand"));
  freehandBtn?.classList.toggle("tool-btn--active", drawMode === "freehand");
  map.getCanvas().style.cursor = tool === "select" ? "" : "crosshair";
  renderVertexMarkers();
}
for (const btn of studioEl.querySelectorAll<HTMLButtonElement>("[data-tool]")) {
  btn.addEventListener("click", () => {
    const t = btn.dataset.tool as typeof studioTool;
    if (t !== "select" && denyIfViewer()) return;
    setStudioTool(t);
  });
}
/* --- Freehand tracing: hold and trace over the real path; geographic
 *  vertices are sampled adaptively (distance + direction change), then the
 *  traced draft is simplified lightly on release. Editable vertices are
 *  preserved — nothing is baked into an irreversible curve. --- */
studioEl.querySelector<HTMLButtonElement>("#studioFreehandBtn")?.addEventListener("click", () => {
  drawMode = drawMode === "freehand" ? "click" : "freehand";
  const btn = studioEl.querySelector<HTMLButtonElement>("#studioFreehandBtn");
  btn?.setAttribute("aria-pressed", String(drawMode === "freehand"));
  btn?.classList.toggle("tool-btn--active", drawMode === "freehand");
  toast(drawMode === "freehand" ? "Freehand tracing on — hold the mouse and trace the road/footpath." : "Click-to-place drawing.");
});
function freehandBearingDeg(a: [number, number], b: [number, number]): number {
  const dx = (b[0] - a[0]) * Math.cos((a[1] * Math.PI) / 180);
  return (Math.atan2(dx, b[1] - a[1]) * 180) / Math.PI;
}
map.on("mousedown", (e) => {
  if (!studioOpenFlag || drawMode !== "freehand" || freehandCapturing) return;
  if (!(studioTool === "road" || studioTool === "path" || studioTool === "building" || studioTool === "hole")) return;
  if (denyIfViewer()) return;
  const snapped = snapPoint([e.lngLat.lng, e.lngLat.lat]);
  if ((studioTool === "road" || studioTool === "path") && draftPoints.length === 0 && !continueTargetId) {
    const endHit = studioFeatures.find((f2) => f2.geometry.type === "LineString"
      && (f2.geometry.coordinates as [number, number][]).some((p, i, arr) => (i === 0 || i === arr.length - 1) && haversineM(p, snapped) <= 2));
    if (endHit) {
      continueTargetId = endHit.id;
      draftPoints = [snapped];
      freehandCapturing = true;
      map.dragPan.disable();
      renderDraftVisuals();
      return;
    }
  }
  freehandCapturing = true;
  map.dragPan.disable();
  draftPoints = [snapped];
  renderDraftVisuals();
});
map.on("mousemove", (e) => {
  if (!freehandCapturing || drawMode !== "freehand") return;
  const snapped = snapPoint([e.lngLat.lng, e.lngLat.lat]);
  const last = draftPoints[draftPoints.length - 1];
  if (!last) { draftPoints.push(snapped); renderDraftVisuals(); return; }
  const dist = haversineM(last, snapped);
  let shouldAdd = dist >= 4;
  if (!shouldAdd && dist >= 2 && draftPoints.length >= 2) {
    const prev = draftPoints[draftPoints.length - 2];
    let bend = Math.abs(freehandBearingDeg(prev, last) - freehandBearingDeg(last, snapped)) % 360;
    if (bend > 180) bend = 360 - bend;
    shouldAdd = bend >= 25;
  }
  if (shouldAdd) {
    draftPoints.push(snapped);
    renderDraftVisuals();
  }
});
map.on("mouseup", () => {
  if (!freehandCapturing) return;
  freehandCapturing = false;
  map.dragPan.enable();
  suppressStudioMapClickUntil = Date.now() + 800;
  if ((studioTool === "road" || studioTool === "path") && draftPoints.length >= 2) {
    finishDraft();
  } else if (studioTool === "building" || studioTool === "hole") {
    renderDraftVisuals();
    toast("Freehand outline captured — press Enter or double-click to finish.");
  }
});
/* --- Ring-aware vertex access (points, lines, polygons, multipolygons,
 *     including holes — every ring is editable, not just the outer one) --- */
interface StudioRing { path: number[]; pts: [number, number][]; full: [number, number][] }
function featureRings(f: StudioFeature): StudioRing[] {
  const coords = f.geometry.coordinates as never;
  if (f.geometry.type === "Point") {
    const pt = coords as [number, number];
    return [{ path: [], pts: [pt], full: [pt] }];
  }
  if (f.geometry.type === "LineString") {
    const pts = (coords as [number, number][]).slice();
    return [{ path: [], pts, full: pts }];
  }
  const dedupe = (ring: [number, number][]) => (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring.slice());
  if (f.geometry.type === "Polygon") {
    return (coords as [number, number][][]).map((ring, i) => ({ path: [i], pts: dedupe(ring), full: ring }));
  }
  if (f.geometry.type === "MultiPolygon") {
    const out: StudioRing[] = [];
    (coords as [number, number][][][]).forEach((poly, pi) => {
      poly.forEach((ring, ri) => out.push({ path: [pi, ri], pts: dedupe(ring), full: ring }));
    });
    return out;
  }
  return [];
}
function ringArrayAt(f: StudioFeature, path: number[]): [number, number][] | null {
  let cur: unknown = f.geometry.coordinates;
  for (const i of path) {
    if (!Array.isArray(cur)) return null;
    cur = cur[i];
  }
  return Array.isArray(cur) ? (cur as [number, number][]) : null;
}
function setVertexPoint(f: StudioFeature, ref: StudioVertexRef, pt: [number, number]): void {
  if (f.geometry.type === "Point") { f.geometry = { type: "Point", coordinates: pt }; return; }
  const ring = ringArrayAt(f, ref.ringPath);
  if (!ring) return;
  ring[ref.index] = pt;
  if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") ring[ring.length - 1] = ring[0];
}
function getVertexPoint(f: StudioFeature, ref: StudioVertexRef): [number, number] | null {
  if (f.geometry.type === "Point") return f.geometry.coordinates as [number, number];
  const ring = ringArrayAt(f, ref.ringPath);
  return ring?.[ref.index] ?? null;
}
/** Insert after deduped vertex `index` (0-based, wraps on rings). */
function insertVertexAt(f: StudioFeature, ringPath: number[], index: number, pt: [number, number]): boolean {
  const ring = ringArrayAt(f, ringPath);
  if (!ring) return false;
  ring.splice(index + 1, 0, pt);
  if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") ring[ring.length - 1] = ring[0];
  return true;
}
function deleteVertexAt(f: StudioFeature, ref: StudioVertexRef): boolean {
  if (f.geometry.type === "Point") return false; // deleting a point deletes the feature (handled by caller)
  const ring = ringArrayAt(f, ref.ringPath);
  if (!ring) return false;
  const isArea = f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon";
  if (isArea && ring.length <= 4) { toast("An area ring needs at least 3 corners — vertex kept."); return false; }
  if (!isArea && ring.length <= 2) { toast("A line needs at least 2 points — vertex kept."); return false; }
  ring.splice(ref.index, 1);
  if (isArea) ring[ring.length - 1] = ring[0];
  return true;
}
function sameRingPath(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
function deleteSelectedVertex(): void {
  const f = studioFeatures.find((x) => x.id === selectedVertex?.featureId);
  if (!f || !selectedVertex) return;
  if (denyIfViewer()) return;
  if (denyIfLocked(f)) return;
  if (f.geometry.type === "Point") { confirmDeleteStudioFeatures([f.id]); return; }
  pushUndoSnapshot("Delete vertex");
  if (deleteVertexAt(f, selectedVertex)) {
    selectedVertex = null;
    f.updated_at = new Date().toISOString();
    commitStudioChange();
    renderVertexMarkers();
  }
}
function renderVertexMarkers(): void {
  for (const m of vertexMarkers) m.remove();
  vertexMarkers = [];
  if (!studioOpenFlag || (studioTool !== "edit" && studioTool !== "select")) return;
  const f = studioFeatures.find((x) => x.id === selectedStudioId);
  if (!f || studioRole === "viewer" || studioLockedKinds.has(f.kind)) return;
  for (const ring of featureRings(f)) {
    ring.pts.forEach((pt, idx) => {
      const isSel = selectedVertex?.featureId === f.id && sameRingPath(selectedVertex.ringPath, ring.path) && selectedVertex.index === idx;
      const el = document.createElement("div");
      el.className = `studio-vertex${isSel ? " studio-vertex--selected" : ""}`;
      el.title = `Vertex ${idx + 1} — drag to move, click to select, Delete key removes`;
      const marker = new maplibregl.Marker({ element: el, draggable: true }).setLngLat(pt).addTo(map);
      el.addEventListener("click", (ev) => {
        ev.stopPropagation();
        suppressStudioMapClickUntil = Date.now() + 500;
        selectedVertex = { featureId: f.id, ringPath: ring.path, index: idx };
        renderVertexMarkers();
        renderInspector();
      });
      marker.on("dragstart", () => { pushUndoSnapshot("Move vertex"); vertexDragActive = true; suppressStudioMapClickUntil = Date.now() + 800; });
      marker.on("drag", () => {
        const ll = marker.getLngLat();
        setVertexPoint(f, { featureId: f.id, ringPath: ring.path, index: idx }, [ll.lng, ll.lat]);
        f.updated_at = new Date().toISOString();
        refreshStudioLayers();
      });
      marker.on("dragend", () => {
        vertexDragActive = false;
        const ll = marker.getLngLat();
        setVertexPoint(f, { featureId: f.id, ringPath: ring.path, index: idx }, [ll.lng, ll.lat]);
        selectedVertex = { featureId: f.id, ringPath: ring.path, index: idx };
        f.updated_at = new Date().toISOString();
        commitStudioChange();
        renderVertexMarkers();
      });
      vertexMarkers.push(marker);
    });
    if (ring.pts.length >= 2 && f.geometry.type !== "Point") {
      ring.pts.forEach((pt, i) => {
        const next = ring.pts[(i + 1) % ring.pts.length];
        const mid: [number, number] = [(pt[0] + next[0]) / 2, (pt[1] + next[1]) / 2];
        const el = document.createElement("div");
        el.className = "studio-vertex studio-vertex--mid";
        el.title = "Add vertex here";
        const marker = new maplibregl.Marker({ element: el }).setLngLat(mid).addTo(map);
        el.addEventListener("click", (ev) => {
          ev.stopPropagation();
          suppressStudioMapClickUntil = Date.now() + 500;
          if (denyIfViewer()) return;
          if (denyIfLocked(f)) return;
          pushUndoSnapshot("Add vertex");
          if (insertVertexAt(f, ring.path, i, mid)) {
            f.updated_at = new Date().toISOString();
            commitStudioChange();
            renderVertexMarkers();
          }
        });
        vertexMarkers.push(marker);
      });
    }
  }
}
/* --- Right-click context menu (iD-style contextual actions) ----------- */
let studioContextMenu: HTMLDivElement | null = null;
function closeStudioContextMenu(): void {
  studioContextMenu?.remove();
  studioContextMenu = null;
}
document.addEventListener("pointerdown", (e) => {
  if (studioContextMenu && !(e.target as Element).closest(".studio-context-menu")) closeStudioContextMenu();
});
function showStudioContextMenu(x: number, y: number, items: Array<{ label: string; disabled?: boolean; danger?: boolean; action: () => void }>): void {
  closeStudioContextMenu();
  const menu = document.createElement("div");
  menu.className = "studio-context-menu";
  menu.setAttribute("role", "menu");
  menu.style.left = `${Math.min(x, window.innerWidth - 220)}px`;
  menu.style.top = `${Math.min(y, window.innerHeight - 260)}px`;
  for (const item of items) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = `studio-context-menu__item${item.danger ? " studio-context-menu__item--danger" : ""}`;
    b.textContent = item.label;
    b.disabled = item.disabled === true;
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", () => { closeStudioContextMenu(); item.action(); });
    menu.appendChild(b);
  }
  studioEl.appendChild(menu);
  studioContextMenu = menu;
}
map.on("contextmenu", (e) => {
  if (!studioOpenFlag) return;
  e.originalEvent.preventDefault();
  closeStudioContextMenu();
  const mouse = e.originalEvent as MouseEvent;
  const pt: [number, number] = [e.lngLat.lng, e.lngLat.lat];
  const ro = studioRole === "viewer";
  // Vertex hit on the primary feature?
  const primary = studioFeatures.find((x) => x.id === selectedStudioId);
  let vertexHit: StudioVertexRef | null = null;
  if (primary) {
    const targetPx = map.project(pt as unknown as maplibregl.LngLatLike);
    for (const ring of featureRings(primary)) {
      ring.pts.forEach((p, idx) => {
        const px = map.project(p as unknown as maplibregl.LngLatLike);
        if (Math.hypot(px.x - targetPx.x, px.y - targetPx.y) < 14) vertexHit = { featureId: primary.id, ringPath: ring.path, index: idx };
      });
    }
  }
  ensureStudioLayers();
  const hits = map.queryRenderedFeatures(e.point, { layers: STUDIO_HIT_LAYERS.filter((id) => Boolean(map.getLayer(id))) });
  const fid = hits[0]?.properties?.id ? String(hits[0].properties.id) : null;
  if (vertexHit) {
    const vh = vertexHit;
    showStudioContextMenu(mouse.clientX, mouse.clientY, [
      { label: "Select vertex", action: () => { selectedVertex = vh; renderVertexMarkers(); renderInspector(); } },
      { label: "Delete vertex", disabled: ro, danger: true, action: () => { selectedVertex = vh; deleteSelectedVertex(); } },
    ]);
    return;
  }
  if (fid) {
    const feat = studioFeatures.find((x) => x.id === fid);
    const canSplit = !!feat && (feat.geometry.type === "LineString" || feat.geometry.type === "Polygon");
    showStudioContextMenu(mouse.clientX, mouse.clientY, [
      { label: "Select", action: () => selectStudioFeature(fid, false, { additive: mouse.shiftKey }) },
      { label: "Edit vertices", disabled: ro, action: () => { applyStudioSelection(fid, false); setStudioTool("edit"); } },
      { label: feat?.geometry.type === "Polygon" ? "Split area…" : "Split line", disabled: ro || !canSplit, action: () => { applyStudioSelection(fid, false); splitSelectedFeature(); } },
      { label: "Delete", disabled: ro, danger: true, action: () => confirmDeleteStudioFeatures([fid]) },
    ]);
    return;
  }
  showStudioContextMenu(mouse.clientX, mouse.clientY, [
    {
      label: "Add place here", disabled: ro, action: () => {
        if (denyIfViewer()) return;
        pushUndoSnapshot("Create place");
        const nf: StudioFeature = {
          id: newStudioId("place"), kind: "place",
          geometry: { type: "Point", coordinates: snapPoint(pt) },
          properties: { name: "", category: "other", verification: "provisional" },
          source: "studio", updated_at: new Date().toISOString(),
        };
        studioFeatures.push(nf);
        commitStudioChange();
        selectStudioFeature(nf.id);
        studioAudit("create", `place ${nf.id}`);
      },
    },
    {
      label: "Start footpath here", disabled: ro, action: () => {
        if (denyIfViewer()) return;
        setStudioTool("path");
        draftPoints = [snapPoint(pt)];
        renderDraftVisuals();
      },
    },
    { label: "Deselect all", disabled: selectedStudioIds.length === 0, action: () => selectStudioFeature(null) },
  ]);
});
function confirmDeleteStudioFeatures(ids: string[]): void {
  if (ids.length === 0 || denyIfViewer()) return;
  const names = ids.map((id) => studioFeatures.find((x) => x.id === id)?.properties.name || id);
  showModal({
    title: ids.length > 1 ? `Delete ${ids.length} features` : "Delete feature",
    icon: "warn",
    body: `Delete "${names.slice(0, 3).join('", "')}"${names.length > 3 ? ` and ${names.length - 3} more` : ""}? You can undo with Ctrl+Z.`,
    actions: [{ label: ids.length > 1 ? "Delete all" : "Delete", kind: "danger", onClick: () => {
      pushUndoSnapshot(ids.length > 1 ? "Delete features" : "Delete feature");
      studioFeatures = studioFeatures.filter((x) => !ids.includes(x.id));
      for (const id of ids) buildingModelStore.remove(id);
      selectedStudioIds = selectedStudioIds.filter((x) => !ids.includes(x));
      if (selectedStudioId && ids.includes(selectedStudioId)) selectedStudioId = selectedStudioIds[selectedStudioIds.length - 1] ?? null;
      if (selectedVertex && ids.includes(selectedVertex.featureId)) selectedVertex = null;
      commitStudioChange();
      renderVertexMarkers();
      updateStudioSelInfo();
      studioAudit("delete", ids.join(","));
    } }],
  });
}
function splitSelectedFeature(): void {
  const f = studioFeatures.find((x) => x.id === selectedStudioId);
  if (!f || denyIfViewer()) return;
  if (f.geometry.type === "LineString") {
    const coords = (f.geometry.coordinates as [number, number][]).slice();
    if (coords.length < 3) { toast("A line needs at least 3 points to split."); return; }
    let idx = selectedVertex?.featureId === f.id && selectedVertex.ringPath.length === 0 ? selectedVertex.index : Math.floor(coords.length / 2);
    idx = Math.max(1, Math.min(coords.length - 2, idx));
    pushUndoSnapshot("Split line");
    const nf: StudioFeature = {
      ...f, id: newStudioId(f.kind),
      geometry: { type: "LineString", coordinates: coords.slice(idx) },
      properties: { ...f.properties }, updated_at: new Date().toISOString(),
    };
    f.geometry = { ...f.geometry, coordinates: coords.slice(0, idx + 1) };
    f.updated_at = new Date().toISOString();
    studioFeatures.push(nf);
    selectedVertex = null;
    selectedStudioIds = [f.id, nf.id];
    selectedStudioId = f.id;
    commitStudioChange();
    renderVertexMarkers();
    updateStudioSelInfo();
    studioAudit("split", `${f.id} at vertex ${idx + 1}`);
    toast(`Split into two ${f.kind}s at vertex ${idx + 1}.`);
    return;
  }
  if (f.geometry.type === "Polygon") {
    setStudioTool("edit");
    studioSplitPending = { featureId: f.id, firstIndex: null };
    if (studioToolHint) studioToolHint.textContent = "Split area: click two points on the building boundary to cut along.";
    toast("Split area: click two boundary vertices.");
    return;
  }
  toast("Split works on lines and building polygons.");
}
function completeAreaSplitAt(pt: [number, number]): void {
  const pending = studioSplitPending;
  if (!pending) return;
  const f = studioFeatures.find((x) => x.id === pending.featureId);
  if (!f || f.geometry.type !== "Polygon") { studioSplitPending = null; return; }
  const ring = (f.geometry.coordinates as [number, number][][])[0];
  const pts = ring.slice(0, -1);
  let bestIdx = -1;
  let bestDist = Infinity;
  pts.forEach((p, i) => { const d = haversineM(p, pt); if (d < bestDist) { bestDist = d; bestIdx = i; } });
  if (bestDist > 30) { toast("Click closer to a boundary corner (within 30 m)."); return; }
  if (pending.firstIndex === null) {
    pending.firstIndex = bestIdx;
    if (studioToolHint) studioToolHint.textContent = "First corner marked — click the second boundary corner to cut.";
    return;
  }
  if (bestIdx === pending.firstIndex) { toast("Choose a different second corner."); return; }
  const a = Math.min(pending.firstIndex, bestIdx);
  const b = Math.max(pending.firstIndex, bestIdx);
  pushUndoSnapshot("Split area");
  const hadHoles = (f.geometry.coordinates as [number, number][][]).length > 1;
  const poly1: [number, number][] = [...pts.slice(a, b + 1), pts[a]];
  const poly2: [number, number][] = [...pts.slice(b), ...pts.slice(0, a + 1), pts[b]];
  const nf: StudioFeature = {
    ...f, id: newStudioId(f.kind),
    geometry: { type: "Polygon", coordinates: [poly2] },
    properties: { ...f.properties }, updated_at: new Date().toISOString(),
  };
  f.geometry = { type: "Polygon", coordinates: [poly1] };
  f.updated_at = new Date().toISOString();
  studioFeatures.push(nf);
  studioSplitPending = null;
  selectedStudioIds = [f.id, nf.id];
  selectedStudioId = f.id;
  selectedVertex = null;
  commitStudioChange();
  renderVertexMarkers();
  updateStudioSelInfo();
  studioAudit("split-area", `${f.id} corners ${a + 1}–${b + 1}`);
  toast(`Split into two areas.${hadHoles ? " (Holes were dropped by the split.)" : ""}`);
}
function mergeSelectedFeatures(): void {
  const sel = studioFeatures.filter((x) => selectedStudioIds.includes(x.id));
  if (sel.length < 2) { toast("Select at least two features first (Shift+click to add)."); return; }
  if (denyIfViewer()) return;
  const lines = sel.filter((x) => x.geometry.type === "LineString");
  const areas = sel.filter((x) => x.geometry.type === "Polygon");
  if (lines.length === sel.length) {
    const primary = sel[0];
    let merged = (primary.geometry.coordinates as [number, number][]).slice();
    const remaining = sel.slice(1).map((x) => (x.geometry.coordinates as [number, number][]).slice());
    let guard = 0;
    while (remaining.length > 0 && guard++ < 100) {
      let bestIdx = -1, bestDist = Infinity, bestMode = 0;
      remaining.forEach((seg, i) => {
        const ends: Array<[number, number]> = [merged[0], merged[merged.length - 1]];
        const cands: Array<[number, number, number]> = [
          [haversineM(seg[0], ends[1]), i, 0], // append seg
          [haversineM(seg[seg.length - 1], ends[1]), i, 1], // append reversed
          [haversineM(seg[seg.length - 1], ends[0]), i, 2], // prepend seg
          [haversineM(seg[0], ends[0]), i, 3], // prepend reversed
        ];
        for (const [d, ci, mode] of cands) if (d < bestDist) { bestDist = d; bestIdx = ci; bestMode = mode; }
      });
      if (bestIdx < 0 || bestDist > 25) { toast("Selected lines don't connect into one chain (gap over 25 m) — nothing was merged."); return; }
      const seg = remaining.splice(bestIdx, 1)[0];
      if (bestMode === 0) merged = [...merged, ...seg.slice(1)];
      else if (bestMode === 1) merged = [...merged, ...seg.slice().reverse().slice(1)];
      else if (bestMode === 2) merged = [...seg, ...merged.slice(1)];
      else merged = [...seg.slice().reverse(), ...merged.slice(1)];
    }
    pushUndoSnapshot("Merge lines");
    primary.geometry = { type: "LineString", coordinates: merged };
    primary.updated_at = new Date().toISOString();
    const removeIds = sel.slice(1).map((x) => x.id);
    studioFeatures = studioFeatures.filter((x) => !removeIds.includes(x.id));
    selectedStudioIds = [primary.id];
    selectedStudioId = primary.id;
    selectedVertex = null;
    commitStudioChange();
    renderVertexMarkers();
    updateStudioSelInfo();
    studioAudit("merge", `${sel.length} lines → ${primary.id}`);
    toast(`Merged ${sel.length} lines into one.`);
    return;
  }
  if (areas.length === sel.length) {
    const primary = sel[0];
    const polys: [number, number][][] = [];
    for (const x of sel) polys.push(...(x.geometry.coordinates as [number, number][][]));
    pushUndoSnapshot("Merge areas");
    primary.geometry = { type: "MultiPolygon", coordinates: polys as never };
    primary.updated_at = new Date().toISOString();
    const removeIds = sel.slice(1).map((x) => x.id);
    studioFeatures = studioFeatures.filter((x) => !removeIds.includes(x.id));
    selectedStudioIds = [primary.id];
    selectedStudioId = primary.id;
    selectedVertex = null;
    commitStudioChange();
    renderVertexMarkers();
    updateStudioSelInfo();
    studioAudit("merge-areas", `${sel.length} areas → multipolygon ${primary.id}`);
    toast(`Merged ${sel.length} areas into a multipolygon.`);
    return;
  }
  toast("Merge works with multiple lines, or multiple polygon areas.");
}
/* --- Geometry operations with preview (PART 2) ---------------------------
 * Every operation computes new geometry through the reusable geometry
 * engine, shows it as a magenta preview, and only writes it to the feature
 * on Apply (Enter or the preview bar). All applies push an undo snapshot,
 * so every operation is reversible with Ctrl+Z. --- */
function primaryStudioFeature(): StudioFeature | undefined {
  return studioFeatures.find((x) => x.id === selectedStudioId);
}
function lineCoordsOf(f: StudioFeature): GeoLngLat[] | null {
  return f.geometry.type === "LineString" ? (f.geometry.coordinates as GeoLngLat[]) : null;
}
function footprintPolygonsOf(f: StudioFeature): FootprintRings[] {
  if (f.geometry.type === "Polygon") return [f.geometry.coordinates as FootprintRings];
  if (f.geometry.type === "MultiPolygon") return f.geometry.coordinates as FootprintRings[];
  return [];
}
function mapGeometryCoords(geom: StudioFeature["geometry"], fn: (pt: GeoLngLat) => GeoLngLat): StudioFeature["geometry"] {
  const walk = (c: unknown): unknown => {
    if (Array.isArray(c) && c.length >= 2 && typeof c[0] === "number" && typeof c[1] === "number") return fn([c[0] as number, c[1] as number]);
    if (Array.isArray(c)) return c.map(walk);
    return c;
  };
  return { type: geom.type, coordinates: walk(geom.coordinates) };
}
function showStudioPreview(p: StudioPreview): void {
  studioPreview = p;
  ensureStudioLayers();
  (map.getSource("studio-preview") as maplibregl.GeoJSONSource | undefined)?.setData({
    type: "FeatureCollection",
    features: [{ type: "Feature", properties: { id: p.featureId }, geometry: p.geometry }],
  } as never);
  const bar = studioEl.querySelector<HTMLElement>("#studioPreviewBar");
  const text = studioEl.querySelector<HTMLElement>("#studioPreviewText");
  if (bar) bar.hidden = false;
  if (text) text.textContent = `${p.label}${p.detail ? ` — ${p.detail}` : ""} Press Enter or Apply to confirm, Esc to cancel.`;
}
function cancelStudioPreview(): void {
  if (!studioPreview) return;
  studioPreview = null;
  (map.getSource("studio-preview") as maplibregl.GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: [] });
  const bar = studioEl.querySelector<HTMLElement>("#studioPreviewBar");
  if (bar) bar.hidden = true;
}
function applyStudioPreview(): void {
  const p = studioPreview;
  if (!p) return;
  const f = studioFeatures.find((x) => x.id === p.featureId);
  if (!f) { cancelStudioPreview(); return; }
  if (denyIfViewer() || denyIfLocked(f)) return;
  pushUndoSnapshot(p.label);
  f.geometry = structuredClone(p.geometry);
  if (p.kindAfter) f.kind = p.kindAfter;
  f.updated_at = new Date().toISOString();
  cancelStudioPreview();
  if (p.copyAsNew) {
    const nf: StudioFeature = {
      ...f,
      id: newStudioId(f.kind),
      geometry: structuredClone(p.geometry),
      properties: { ...f.properties, name: f.properties.name ? `${f.properties.name} (parallel)` : f.properties.name },
      updated_at: new Date().toISOString(),
    };
    studioFeatures.push(nf);
    selectedStudioIds = [f.id, nf.id];
    selectedStudioId = nf.id;
  }
  commitStudioChange();
  renderVertexMarkers();
  updateStudioSelInfo();
  studioAudit("geometry", `${p.label} ${f.id}`);
  toast(`${p.label} applied (Ctrl+Z to undo).`);
}
studioEl.querySelector<HTMLButtonElement>("#studioPreviewApply")?.addEventListener("click", applyStudioPreview);
studioEl.querySelector<HTMLButtonElement>("#studioPreviewCancel")?.addEventListener("click", cancelStudioPreview);
function previewGeometryFor(f: StudioFeature, label: string, geometry: StudioFeature["geometry"], detail?: string, extra?: Partial<StudioPreview>): void {
  if (denyIfViewer() || denyIfLocked(f)) return;
  showStudioPreview({ featureId: f.id, label, geometry, detail, ...extra });
}
function straightenSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a road or footpath first, then press S."); return; }
  const coords = lineCoordsOf(f);
  if (!coords) { toast("Straighten works on roads and footpaths."); return; }
  if (coords.length < 3) { toast("This line is already straight (2 points)."); return; }
  const r = straightenLine(coords);
  previewGeometryFor(f, "Straighten line", { type: "LineString", coordinates: r.points }, `max vertex move ${r.movedMaxM.toFixed(1)} m; endpoints preserved`);
}
function squareSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a building area first, then press Q."); return; }
  const polys = footprintPolygonsOf(f);
  if (polys.length === 0) { toast("Square works on building areas and closed outlines."); return; }
  const squared: FootprintRings[] = [];
  let before = 0;
  let after = 0;
  for (const poly of polys) {
    const res = squareRing(poly[0] ?? []);
    if (!res.ok) { toast(`Square: ${res.reason ?? "not possible for this outline."}`); return; }
    before += res.meanAngleErrorBeforeDeg;
    after += res.meanAngleErrorAfterDeg;
    squared.push([res.ring, ...poly.slice(1)]);
  }
  const geom: StudioFeature["geometry"] = f.geometry.type === "MultiPolygon" ? { type: "MultiPolygon", coordinates: squared } : { type: "Polygon", coordinates: squared[0] };
  previewGeometryFor(f, "Square corners", geom, `mean corner error ${(before / polys.length).toFixed(1)}° → ${(after / polys.length).toFixed(1)}°`);
}
function circularizeSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select an area first, then press O."); return; }
  const polys = footprintPolygonsOf(f);
  if (polys.length === 0) { toast("Circularize works on building areas and closed outlines."); return; }
  const done: FootprintRings[] = [];
  for (const poly of polys) {
    const res = circularizeRing(poly[0] ?? []);
    if (!res.ok) { toast(`Circularize: ${res.reason ?? "not possible for this outline."}`); return; }
    done.push([res.ring, ...poly.slice(1)]);
  }
  const geom: StudioFeature["geometry"] = f.geometry.type === "MultiPolygon" ? { type: "MultiPolygon", coordinates: done } : { type: "Polygon", coordinates: done[0] };
  previewGeometryFor(f, "Circularize area", geom, "vertices redistributed evenly on the fitted circle");
}
function reverseSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a road or footpath first, then press V."); return; }
  const coords = lineCoordsOf(f);
  if (coords) {
    previewGeometryFor(f, "Reverse direction", { type: "LineString", coordinates: reverseLine(coords) }, "start/end swapped; one-way tags (if any) should be reviewed");
    return;
  }
  const polys = footprintPolygonsOf(f);
  if (polys.length > 0) {
    const reversed = polys.map((poly) => poly.map((ring) => reverseLine(ring)));
    const geom: StudioFeature["geometry"] = f.geometry.type === "MultiPolygon" ? { type: "MultiPolygon", coordinates: reversed } : { type: "Polygon", coordinates: reversed[0] };
    previewGeometryFor(f, "Reverse ring direction", geom, "winding flipped on every ring");
    return;
  }
  toast("Reverse works on lines and areas.");
}
function rotateSelectedPreview(deg: number): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a feature first, then press R (or use the angle box)."); return; }
  if (f.geometry.type === "Point") { toast("Rotating a single point has no visible effect."); return; }
  const center = geometryCentroid(f.geometry);
  const geom = mapGeometryCoords(f.geometry, (pt) => rotatePoints([pt], center, deg)[0] ?? pt);
  previewGeometryFor(f, `Rotate ${deg}°`, geom, `about the feature centroid (${center[1].toFixed(5)}, ${center[0].toFixed(5)})`);
}
function reflectSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a feature first."); return; }
  if (f.geometry.type === "Point") { toast("Reflecting a single point has no visible effect."); return; }
  const center = geometryCentroid(f.geometry);
  const axisEnd: GeoLngLat = [center[0], center[1] + 0.01];
  const geom = mapGeometryCoords(f.geometry, (pt) => reflectPoints([pt], center, axisEnd)[0] ?? pt);
  previewGeometryFor(f, "Reflect", geom, "mirrored across the north–south axis through the centroid");
}
function translateSelectedPreview(eastM: number, northM: number): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a feature first."); return; }
  const geom = mapGeometryCoords(f.geometry, (pt) => translatePoints([pt], eastM, northM)[0] ?? pt);
  previewGeometryFor(f, "Move", geom, `${eastM} m east, ${northM} m north`);
}
function continueSelectedRoad(): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a road or footpath first, then press A or Continue road."); return; }
  const coords = lineCoordsOf(f);
  if (!coords || coords.length < 2) { toast("Continue works on roads and footpaths."); return; }
  if (denyIfViewer() || denyIfLocked(f)) return;
  const atStart = selectedVertex?.featureId === f.id && selectedVertex.index === 0;
  setStudioTool(f.kind === "path" ? "path" : "road");
  continueTargetId = f.id;
  draftPoints = [atStart ? coords[0] : coords[coords.length - 1]];
  renderDraftVisuals();
  toast(`Continuing "${f.properties.name || f.id}" from its ${atStart ? "start" : "end"} — click to extend, double-click or Enter to finish.`);
}
function alignSelected(source: "edited" | "survey" | "osm"): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a road or footpath first."); return; }
  const coords = lineCoordsOf(f);
  if (!coords) { toast("Align to Visible Path works on roads and footpaths."); return; }
  let refs: GeoLngLat[][] = [];
  if (source === "survey") refs = surveyPaths.filter((p) => p.id !== f.id).map((p) => p.points);
  else if (source === "osm") refs = studioFeatures.filter((x) => x.id !== f.id && x.source === "OpenStreetMap" && x.geometry.type === "LineString").map((x) => x.geometry.coordinates as GeoLngLat[]);
  else refs = studioFeatures.filter((x) => x.id !== f.id && x.geometry.type === "LineString").map((x) => x.geometry.coordinates as GeoLngLat[]);
  const named = source === "survey" ? "surveyed paths" : source === "osm" ? "cached OSM roads" : "other edited roads/paths";
  if (refs.length === 0) { toast(`No reference geometry (${named}) available — load OSM roads or draw a reference path first.`); return; }
  const r = alignToReference(coords, refs);
  if (r.points.length < 2) { toast("Alignment failed — the original line is unchanged."); return; }
  const st = r.stats;
  const detail = `reference: ${named}; coverage ${(st.coverage * 100).toFixed(0)}%; mean offset ${st.baselineMeanOffsetM.toFixed(1)} m → ${st.snappedMeanOffsetM.toFixed(1)} m; ${st.vertices} vertices` + (r.uncertain ? ` — UNCERTAIN: ${r.reason ?? "the reference is unclear; apply only if the preview looks right"}` : "");
  previewGeometryFor(f, "Align to Visible Path", { type: "LineString", coordinates: r.points }, detail);
}
function simplifySelectedPreview(tolM: number): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { toast("Simplify works on roads and footpaths."); return; }
  const out = simplifyLine(coords, Math.max(0.2, tolM));
  previewGeometryFor(f, "Simplify line", { type: "LineString", coordinates: out }, `tolerance ${tolM.toFixed(1)} m: ${coords.length} → ${out.length} vertices`);
}
function smoothSelectedPreview(): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { toast("Smooth works on roads and footpaths."); return; }
  const out = smoothLine(coords, 2);
  previewGeometryFor(f, "Smooth line", { type: "LineString", coordinates: out }, `${coords.length} → ${out.length} vertices (Chaikin, endpoints preserved)`);
}
function resampleSelectedPreview(spacingM: number): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { toast("Resample works on roads and footpaths."); return; }
  const out = resampleLine(coords, Math.max(1, spacingM));
  previewGeometryFor(f, "Resample line", { type: "LineString", coordinates: out }, `≈${spacingM.toFixed(0)} m spacing: ${coords.length} → ${out.length} vertices`);
}
function offsetSelectedPreview(distM: number): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { toast("Offset works on roads and footpaths."); return; }
  const out = offsetLine(coords, distM);
  previewGeometryFor(f, "Offset line", { type: "LineString", coordinates: out }, `${distM.toFixed(1)} m to the left of the direction of travel`);
}
function duplicateParallelSelected(distM: number): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a feature first."); return; }
  const coords = lineCoordsOf(f);
  const geom: StudioFeature["geometry"] = coords
    ? { type: "LineString", coordinates: offsetLine(coords, distM) }
    : mapGeometryCoords(f.geometry, (pt) => translatePoints([pt], distM, 0)[0] ?? pt);
  previewGeometryFor(f, "Duplicate parallel", geom, `${distM.toFixed(1)} m offset copy (Apply creates the new feature)`, { copyAsNew: true });
}
function extendSelectedPreview(metres: number): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { toast("Extend works on roads and footpaths."); return; }
  const atStart = selectedVertex?.featureId === f.id && selectedVertex.index === 0;
  const out = extendLine(coords, atStart ? "start" : "end", Math.max(1, metres));
  previewGeometryFor(f, "Extend line", { type: "LineString", coordinates: out }, `extended ${Math.max(1, metres).toFixed(0)} m from the ${atStart ? "start" : "end"}`);
}
function trimSelectedPreview(): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { toast("Trim works on roads and footpaths."); return; }
  if (coords.length < 3) { toast("This line is too short to trim."); return; }
  const out = trimLine(coords, 0, 0.8);
  previewGeometryFor(f, "Trim end", { type: "LineString", coordinates: out }, "last 20% of the line length removed");
}
function mergeEndpointSelected(): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords) { toast("Merge endpoint works on roads and footpaths."); return; }
  let best: { endIdx: number; point: GeoLngLat; d: number } | null = null;
  const ends: Array<[number, GeoLngLat]> = [[0, coords[0]], [coords.length - 1, coords[coords.length - 1]]];
  for (const other of studioFeatures) {
    if (other.id === f.id || other.geometry.type !== "LineString") continue;
    const oc = other.geometry.coordinates as GeoLngLat[];
    for (const ep of [oc[0], oc[oc.length - 1]]) {
      if (!ep) continue;
      for (const [endIdx, own] of ends) {
        const d = haversineM(own, ep);
        if (!best || d < best.d) best = { endIdx, point: ep, d };
      }
    }
  }
  if (!best || best.d > 25) { toast("No other road/path endpoint within 25 m to merge with."); return; }
  const out = coords.map((p, i) => (i === best!.endIdx ? best!.point : p));
  previewGeometryFor(f, "Merge endpoint", { type: "LineString", coordinates: out }, `shared node with the nearest endpoint (${best.d.toFixed(1)} m)`);
}
function disconnectSharedSelected(): void {
  const f = primaryStudioFeature();
  const coords = f ? lineCoordsOf(f) : null;
  if (!f || !coords || coords.length < 2) { toast("Disconnect works on roads and footpaths."); return; }
  const sharedAt = (pt: GeoLngLat): boolean => studioFeatures.some((o) => o.id !== f.id && collectCoords(o.geometry).some((p) => haversineM(p, pt) <= 0.6));
  const tryEnd = (endIdx: number): GeoLngLat[] | null => {
    const ep = coords[endIdx];
    if (!sharedAt(ep)) return null;
    const neighbour = endIdx === 0 ? coords[1] : coords[coords.length - 2];
    const dx = (ep[0] - neighbour[0]) * Math.cos((ep[1] * Math.PI) / 180);
    const dy = ep[1] - neighbour[1];
    const len = Math.hypot(dx, dy) || 1;
    const moved = translatePoints([ep], (dx / len) * 2.5, (dy / len) * 2.5)[0] ?? ep;
    return coords.map((p, i) => (i === endIdx ? moved : p));
  };
  const out = tryEnd(0) ?? tryEnd(coords.length - 1);
  if (!out) { toast("Neither endpoint is shared with another feature — nothing to disconnect."); return; }
  previewGeometryFor(f, "Disconnect shared endpoint", { type: "LineString", coordinates: out }, "endpoint moved 2.5 m off the shared node");
}
function fixWindingSelected(): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a building area first."); return; }
  const polys = footprintPolygonsOf(f);
  if (polys.length === 0) { toast("Winding fixes apply to areas."); return; }
  const fixed = polys.map((poly) => ensureWinding(poly));
  const geom: StudioFeature["geometry"] = f.geometry.type === "MultiPolygon" ? { type: "MultiPolygon", coordinates: fixed } : { type: "Polygon", coordinates: fixed[0] };
  previewGeometryFor(f, "Fix winding", geom, "outer rings counter-clockwise, holes clockwise");
}
function convertSelectedFeature(): void {
  const f = primaryStudioFeature();
  if (!f) { toast("Select a feature first."); return; }
  const coords = lineCoordsOf(f);
  if (coords) {
    if (coords.length < 3) { toast("A line needs at least 3 points to become an area."); return; }
    previewGeometryFor(f, "Convert line to area", { type: "Polygon", coordinates: [[...coords, coords[0]]] }, "closed along the straight chord back to the start", { kindAfter: "building" });
    return;
  }
  const polys = footprintPolygonsOf(f);
  if (polys.length === 1 && f.geometry.type === "Polygon") {
    const outline = geoOpenRing(polys[0][0] ?? []);
    previewGeometryFor(f, "Convert area to line", { type: "LineString", coordinates: outline }, "outer outline only (holes are dropped)", { kindAfter: f.kind === "building" ? "path" : f.kind });
    return;
  }
  toast("Convert works on single lines and single polygons.");
}
function navigateVertex(move: number | "first" | "last"): boolean {
  const f = primaryStudioFeature();
  if (!f || f.geometry.type === "Point") return false;
  const rings = featureRings(f);
  if (rings.length === 0) return false;
  const current = selectedVertex?.featureId === f.id ? selectedVertex : null;
  const ring = current ? (rings.find((r) => sameRingPath(r.path, current.ringPath)) ?? rings[0]) : rings[0];
  if (!ring || ring.pts.length === 0) return false;
  const lastIdx = ring.pts.length - 1;
  const idx = move === "first" ? 0 : move === "last" ? lastIdx : Math.max(0, Math.min(lastIdx, (current?.index ?? 0) + move));
  selectedVertex = { featureId: f.id, ringPath: ring.path, index: idx };
  renderVertexMarkers();
  renderInspector();
  return true;
}
function buildGeometryOpsSection(host: HTMLElement, f: StudioFeature, ro: boolean): void {
  const sec = studioSection("geometry", "Geometry operations", true);
  const isLine = f.geometry.type === "LineString";
  const isArea = f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon";
  const isPoint = f.geometry.type === "Point";
  const grid = mk("div", "studio-ops-grid");
  const mkBtn = (label: string, title: string, fn: () => void, disabled = false): HTMLButtonElement => {
    const b = mk("button", "button button--secondary button--small studio-op-btn", label);
    b.type = "button";
    b.title = title;
    b.disabled = ro || disabled;
    b.addEventListener("click", fn);
    grid.appendChild(b);
    return b;
  };
  mkBtn("Straighten", "Project interior vertices onto the endpoint chord (S)", () => straightenSelected(), !isLine);
  mkBtn("Square", "Adjust building corners to right angles (Q)", () => squareSelected(), !isArea);
  mkBtn("Circularize", "Fit a circle through the outline vertices (O)", () => circularizeSelected(), !isArea);
  mkBtn("Reverse", "Reverse line direction or ring winding (V)", () => reverseSelected(), isPoint);
  mkBtn("Rotate +15°", "Rotate a copy by 15° around the centroid (R)", () => rotateSelectedPreview(15), isPoint);
  mkBtn("Reflect", "Mirror across the north–south axis through the centroid", () => reflectSelected(), isPoint);
  mkBtn("Continue road", "Keep drawing from an endpoint of this line (A)", () => continueSelectedRoad(), !isLine);
  mkBtn("Merge endpoint", "Snap the nearest endpoint onto a nearby road endpoint (shared node)", () => mergeEndpointSelected(), !isLine);
  mkBtn("Disconnect shared", "Move a shared endpoint 2.5 m off the shared node", () => disconnectSharedSelected(), !isLine);
  sec.body.appendChild(grid);
  const numIn = (label: string, def: string, cls: string): HTMLInputElement => {
    const input = mk("input", `form-field ${cls}`) as HTMLInputElement;
    input.type = "number";
    input.step = "any";
    input.value = def;
    input.disabled = ro;
    sec.body.appendChild(inspectorField(label, input));
    return input;
  };
  const rotateIn = numIn("Rotate by (°)", "45", "studio-op-rotate");
  const offsetIn = numIn("Offset / duplicate (m)", "3", "studio-op-offset");
  const simplifyIn = numIn("Simplify tolerance (m)", "2", "studio-op-simplify");
  const resampleIn = numIn("Resample spacing (m)", "10", "studio-op-resample");
  const extendIn = numIn("Extend by (m)", "10", "studio-op-extend");
  const moveEastIn = numIn("Move east (m)", "0", "studio-op-move-east");
  const moveNorthIn = numIn("Move north (m)", "0", "studio-op-move-north");
  const alignSel = mk("select", "form-field studio-op-align-ref") as HTMLSelectElement;
  for (const [value, label] of [["edited", "Other edited roads/paths"], ["survey", "Surveyed paths"], ["osm", "Cached OSM roads"]] as Array<[string, string]>) {
    const o = mk("option", "", label);
    o.value = value;
    alignSel.appendChild(o);
  }
  alignSel.disabled = ro;
  sec.body.appendChild(inspectorField("Alignment reference", alignSel));
  const grid2 = mk("div", "studio-ops-grid");
  const mkBtn2 = (label: string, title: string, fn: () => void, disabled = false): void => {
    const b = mk("button", "button button--secondary button--small studio-op-btn", label);
    b.type = "button";
    b.title = title;
    b.disabled = ro || disabled;
    b.addEventListener("click", fn);
    grid2.appendChild(b);
  };
  mkBtn2("Rotate by angle", "Rotate a preview by the angle above", () => rotateSelectedPreview(Number(rotateIn.value) || 0), isPoint);
  mkBtn2("Align to Visible Path", "Snap this line onto the chosen reference geometry (preview with coverage stats)", () => alignSelected(alignSel.value as "edited" | "survey" | "osm"), !isLine);
  mkBtn2("Offset line", "Shift the line sideways (left of travel)", () => offsetSelectedPreview(Number(offsetIn.value) || 0), !isLine);
  mkBtn2("Duplicate parallel", "Create a parallel copy offset by the amount above", () => duplicateParallelSelected(Number(offsetIn.value) || 0), isPoint);
  mkBtn2("Extend", "Extend from the end (or start, if vertex 1 is selected)", () => extendSelectedPreview(Number(extendIn.value) || 0), !isLine);
  mkBtn2("Trim end 20%", "Remove the last 20% of the line length", () => trimSelectedPreview(), !isLine);
  mkBtn2("Simplify", "Douglas–Peucker simplification at the tolerance above", () => simplifySelectedPreview(Number(simplifyIn.value) || 0), !isLine);
  mkBtn2("Smooth", "Chaikin corner-cutting smoothing (endpoints preserved)", () => smoothSelectedPreview(), !isLine);
  mkBtn2("Resample", "Redistribute vertices at the spacing above", () => resampleSelectedPreview(Number(resampleIn.value) || 0), !isLine);
  mkBtn2("Move by E/N", "Translate by the east/north amounts above", () => translateSelectedPreview(Number(moveEastIn.value) || 0, Number(moveNorthIn.value) || 0), isPoint);
  mkBtn2("Fix winding", "Outer rings counter-clockwise, holes clockwise", () => fixWindingSelected(), !isArea);
  mkBtn2("Convert type", "Line ↔ area conversion (previewed)", () => convertSelectedFeature(), isPoint);
  sec.body.appendChild(grid2);
  sec.body.appendChild(mk("div", "studio__hint", "Operations preview in magenta first — Enter/Apply confirms, Esc cancels. Everything is undoable (Ctrl+Z)."));
  host.appendChild(sec.wrap);
}

/* --- Authored 3D building models (PART 5/7/8) ---------------------------- */
function polygonsOfPlaceGeometry(geom: Place["geometry"]): FootprintRings[] {
  if (geom.type === "Polygon") return [geom.coordinates as FootprintRings];
  if (geom.type === "MultiPolygon") return geom.coordinates as FootprintRings[];
  return [];
}
function derivedModelFor(id: string, name: string, levels: number | null | undefined, heightM: number | null | undefined, category?: string): BuildingModel {
  const floors = typeof levels === "number" && levels > 0 ? levels : 3;
  const h = typeof heightM === "number" && heightM > 0 ? heightM : floors * 3.2;
  const model = createDefaultModel(id, name, { floors, heightM: h, floorHeightM: h / Math.max(1, floors) });
  // Category-appropriate derived appearance (still an estimate until the
  // building is modelled properly in the 3D editor).
  switch (category) {
    case "hostel":
      model.roof.type = "gable";
      model.roof.heightM = 3;
      model.materials.roof = { preset: "metal-roof", color: "#6b7280", roughness: 0.55, metalness: 0.35, opacity: 1, textureScale: 0.35 };
      model.materials.wall = { preset: "plaster", color: "#d9c9a8", roughness: 0.85, metalness: 0.01, opacity: 1, textureScale: 0.35 };
      break;
    case "library":
      model.materials.wall = { preset: "stone", color: "#b7ab95", roughness: 0.92, metalness: 0.01, opacity: 1, textureScale: 0.35 };
      model.materials.roof = { preset: "concrete", color: "#8f949a", roughness: 0.9, metalness: 0.02, opacity: 1, textureScale: 0.35 };
      break;
    case "auditorium":
      model.roof.type = "curved";
      model.roof.heightM = 4;
      model.roof.curveSegments = 9;
      model.materials.roof = { preset: "metal-roof", color: "#8b929a", roughness: 0.45, metalness: 0.5, opacity: 1, textureScale: 0.35 };
      break;
    case "health":
    case "worship":
      model.roof.type = "hip";
      model.roof.heightM = 3;
      break;
    case "commercial":
    case "bank":
      model.materials.wall = { preset: "glass", color: "#9db8c6", roughness: 0.15, metalness: 0.3, opacity: 0.85, textureScale: 0.35 };
      model.materials.roof = { preset: "concrete", color: "#7d838a", roughness: 0.9, metalness: 0.02, opacity: 1, textureScale: 0.35 };
      break;
    case "laboratory":
      model.materials.wall = { preset: "concrete", color: "#c4c0b8", roughness: 0.9, metalness: 0.02, opacity: 1, textureScale: 0.35 };
      model.materials.roof = { preset: "concrete", color: "#85898f", roughness: 0.92, metalness: 0.02, opacity: 1, textureScale: 0.35 };
      break;
    default:
      break;
  }
  return model;
}
function modelForFeature(f: StudioFeature): BuildingModel {
  return cloneBuildingModel(buildingModelStore.get(f.id) ?? derivedModelFor(f.id, f.properties.name || f.id, f.properties.levels, f.properties.height_m, f.properties.category));
}
async function ensureBuildingLayer(): Promise<BuildingModelMapLayer> {
  if (!buildingLayerPromise) {
    buildingLayerPromise = (async () => {
      const { BuildingModelMapLayer: Ctor } = await import("./modules/building-models/map-layer");
      buildingLayer = new Ctor(BUILDING_LAYER_ID, CAMPUS_CENTER, (debug) => {
        (window as Window & { __UNILORIN_BUILDING_DEBUG__?: unknown }).__UNILORIN_BUILDING_DEBUG__ = debug;
      });
      return buildingLayer;
    })();
  }
  const layer = await buildingLayerPromise;
  if (!map.getLayer(BUILDING_LAYER_ID)) {
    const beforeId = map.getStyle().layers?.find((l) => l.type === "symbol")?.id;
    map.addLayer(layer, beforeId);
  }
  (window as Window & { __UNILORIN_BUILDING_LAYER__?: BuildingModelMapLayer }).__UNILORIN_BUILDING_LAYER__ = layer;
  return layer;
}
const NON_BUILDING_PLACE_CATS = new Set(["grounds", "residential_area", "parking", "water", "recreation", "venue", "covered_walkway", "transport", "entrance", "other"]);
async function syncBuildingModels(force = false): Promise<void> {
  if (vertexDragActive) return;
  let layer: BuildingModelMapLayer;
  try { layer = await ensureBuildingLayer(); } catch { return; }
  const byId = new Map<string, BuildingMapEntry>();
  for (const pl of places) {
    const polys = polygonsOfPlaceGeometry(pl.geometry);
    if (polys.length === 0) continue;
    const modelled = buildingModelStore.has(pl.properties.id);
    if (!modelled) {
      if (NON_BUILDING_PLACE_CATS.has(pl.properties.category ?? "")) continue;
      const area = geoPolygonAreaM2(polys[0] ?? []);
      if (area > 12000 || area < 15) continue;
    }
    byId.set(pl.properties.id, {
      featureId: pl.properties.id,
      polygons: polys,
      model: buildingModelStore.get(pl.properties.id) ?? derivedModelFor(pl.properties.id, pl.properties.common_name, pl.properties.levels, pl.properties.height_est_m, pl.properties.category),
      modelled,
    });
  }
  for (const f of studioFeatures) {
    if (f.kind !== "building") continue;
    const polys = footprintPolygonsOf(f);
    if (polys.length === 0) continue;
    byId.set(f.id, { featureId: f.id, polygons: polys, model: modelForFeature(f), modelled: buildingModelStore.has(f.id) });
  }
  let entries = [...byId.values()];
  const MAX_RENDERED = 350;
  if (entries.length > MAX_RENDERED) {
    const centre: GeoLngLat = [map.getCenter().lng, map.getCenter().lat];
    const distOf = (e: BuildingMapEntry): number => {
      const ring = e.polygons[0]?.[0];
      const first = ring?.[0];
      return first ? haversineM(first, centre) : Infinity;
    };
    entries.sort((a, b) => (Number(b.modelled) - Number(a.modelled)) || (distOf(a) - distOf(b)));
    entries = entries.slice(0, MAX_RENDERED);
  }
  layer.sync(entries);
  if (force) layer.forceRebuild();
}
async function openBuildingEditor(): Promise<void> {
  const f = primaryStudioFeature();
  if (!f || f.kind !== "building" || footprintPolygonsOf(f).length === 0) {
    toast("Select a building footprint first, then open the 3D editor.");
    return;
  }
  if (denyIfViewer()) return;
  closeBuildingEditor();
  const workspace = studioEl.querySelector<HTMLElement>("#studioModelWorkspace");
  const host = studioEl.querySelector<HTMLElement>("#studioModelHost");
  if (!workspace || !host) return;
  workspace.hidden = false;
  let EditorCtor: typeof import("./modules/building-models/editor").BuildingModelEditor;
  try {
    ({ BuildingModelEditor: EditorCtor } = await import("./modules/building-models/editor"));
  } catch {
    workspace.hidden = true;
    toast("3D editor failed to load — check your connection and try again.");
    return;
  }
  if (workspace.hidden) return; // closed while the editor chunk was loading
  buildingEditor = new EditorCtor(host, {
    featureId: f.id,
    featureName: f.properties.name || f.id,
    footprint: footprintPolygonsOf(f)[0] ?? [],
    initialModel: modelForFeature(f),
    modelled: buildingModelStore.has(f.id),
    toast,
    onClose: () => closeBuildingEditor(),
    onSave: (model) => {
      const saved = buildingModelStore.save(model);
      pushUndoSnapshot("Save 3D model");
      f.properties.height_m = saved.heightM;
      f.properties.levels = saved.floors;
      f.properties.height_method = saved.heightStatus;
      f.properties.height_source = saved.imported ? `Imported model (${saved.imported.name})` : "3D Building Modelling workspace";
      f.updated_at = new Date().toISOString();
      commitStudioChange();
      const pl = places.find((x) => x.properties.id === saved.featureId);
      if (pl) {
        pl.properties.height_est_m = saved.heightM;
        pl.properties.height_source = saved.heightStatus === "measured" ? "surveyed (3D model editor)" : "estimated (3D model editor)";
        pl.properties.levels = saved.floors;
        pl.properties.has_model = true;
        refreshPlacesSource();
      }
      syncBuildingModels(true);
      return saved;
    },
  });
  studioAudit("model-open", f.id);
}
function closeBuildingEditor(): void {
  if (buildingEditor) {
    buildingEditor.dispose();
    buildingEditor = null;
  }
  const workspace = studioEl.querySelector<HTMLElement>("#studioModelWorkspace");
  if (workspace) workspace.hidden = true;
  syncBuildingModels(true);
}
studioEl.querySelector<HTMLButtonElement>("#studioModel3dBtn")?.addEventListener("click", openBuildingEditor);
function buildBuildingModelSection(host: HTMLElement, f: StudioFeature, ro: boolean): void {
  const sec = studioSection("model3d", "3D Building Model", false);
  const model = buildingModelStore.get(f.id);
  const status = model
    ? `Saved model v${model.version} — ${model.heightM.toFixed(1)} m, ${model.floors} floor(s), ${model.roof.type} roof, walls: ${model.materials.wall.preset}${model.imported ? `, imported ${model.imported.name}` : ""}.`
    : "No saved 3D model yet — the map shows an estimated extrusion from floors/height. Open the editor to model the roof, materials, windows, doors and details; saving stores a versioned model linked to this building.";
  sec.body.appendChild(mk("div", "studio__hint studio-model-status", status));
  const openBtn = mk("button", "button button--primary button--small button--block studio-model-open", "Open 3D editor");
  openBtn.type = "button";
  openBtn.disabled = ro;
  openBtn.addEventListener("click", openBuildingEditor);
  sec.body.appendChild(openBtn);
  if (!model) {
    const saveDefaultBtn = mk("button", "button button--secondary button--small button--block studio-model-save-default", "Save default model");
    saveDefaultBtn.type = "button";
    saveDefaultBtn.disabled = ro;
    saveDefaultBtn.addEventListener("click", () => {
      if (denyIfViewer() || denyIfLocked(f)) return;
      const saved = buildingModelStore.save(modelForFeature(f));
      pushUndoSnapshot("Save default 3D model");
      f.properties.height_m = saved.heightM;
      f.properties.levels = saved.floors;
      f.properties.height_method = saved.heightStatus;
      f.properties.height_source = "3D Building Modelling workspace (default)";
      f.updated_at = new Date().toISOString();
      commitStudioChange();
      syncBuildingModels(true);
      renderInspector();
      toast("Default 3D model saved — open the editor to refine it.");
    });
    sec.body.appendChild(saveDefaultBtn);
  } else {
    const removeBtn = mk("button", "button button--danger button--small button--block studio-model-remove", "Remove saved model");
    removeBtn.type = "button";
    removeBtn.disabled = ro;
    removeBtn.addEventListener("click", () => {
      if (denyIfViewer() || denyIfLocked(f)) return;
      buildingModelStore.remove(f.id);
      syncBuildingModels(true);
      renderInspector();
      toast("Saved 3D model removed (earlier versions remain in the editor history).");
    });
    sec.body.appendChild(removeBtn);
  }
  host.appendChild(sec.wrap);
}

// Referenced by in-progress Studio vertex/split/merge tooling until its toolbar wiring lands.
void getVertexPoint; void deleteSelectedVertex; void splitSelectedFeature; void mergeSelectedFeatures; void joinLines;
map.on("click", (e) => {
  if (!studioOpenFlag) return;
  if (Date.now() < suppressStudioMapClickUntil) return;
  const pt: [number, number] = [e.lngLat.lng, e.lngLat.lat];
  if (freehandCapturing) return;
  if (drawMode === "freehand" && (studioTool === "road" || studioTool === "path")) return;
  if (studioSplitPending) { completeAreaSplitAt(pt); return; }
  if (studioTool === "hole") {
    if (denyIfViewer()) return;
    const snapped = snapPoint(pt);
    const last = draftPoints[draftPoints.length - 1];
    if (last && haversineM(last, snapped) < 2) return;
    draftPoints.push(snapped);
    renderDraftVisuals();
    return;
  }
  if (studioTool === "place") {
    if (denyIfViewer()) return;
    pushUndoSnapshot("Create place");
    const f: StudioFeature = {
      id: newStudioId("place"), kind: "place",
      geometry: { type: "Point", coordinates: snapPoint(pt) },
      properties: { name: "", category: "other", verification: "provisional" },
      source: "studio", updated_at: new Date().toISOString(),
    };
    studioFeatures.push(f);
    setStudioTool("select");
    commitStudioChange();
    selectStudioFeature(f.id);
    studioAudit("create", `place ${f.id}`);
    return;
  }
  if (studioTool === "building" || studioTool === "road" || studioTool === "path") {
    if (denyIfViewer()) return;
    const snapped = snapPoint(pt);
    if ((studioTool === "road" || studioTool === "path") && draftPoints.length === 0 && !continueTargetId) {
      const endHit = studioFeatures.find((f2) => f2.geometry.type === "LineString"
        && (f2.geometry.coordinates as [number, number][]).some((p, i, arr) => (i === 0 || i === arr.length - 1) && haversineM(p, snapped) <= 2));
      if (endHit) {
        continueTargetId = endHit.id;
        draftPoints = [snapped];
        renderDraftVisuals();
        toast("Continuing the existing line — click to extend, double-click to finish.");
        return;
      }
    }
    const last = draftPoints[draftPoints.length - 1];
    if (last && haversineM(last, snapped) < 2) return;
    draftPoints.push(snapped);
    renderDraftVisuals();
    return;
  }
  // select / edit / delete: hit-test studio layers
  ensureStudioLayers();
  const hits = map.queryRenderedFeatures(e.point, { layers: STUDIO_HIT_LAYERS.filter((id) => Boolean(map.getLayer(id))) });
  const hit = hits[0];
  const fid = hit?.properties?.id ? String(hit.properties.id) : null;
  if (!fid) { selectStudioFeature(null); return; }
  if (studioTool === "delete") {
    confirmDeleteStudioFeatures([fid]);
    return;
  }
  if (studioTool === "edit") {
    const feat = studioFeatures.find((x) => x.id === fid);
    if (feat && !denyIfViewer() && !denyIfLocked(feat)) {
      const targetPx = map.project(pt as unknown as maplibregl.LngLatLike);
      for (const ring of featureRings(feat)) {
        const close = closestPointOnPolyline(pt, ring.pts);
        if (!close || close.segmentIndex < 0) continue;
        const closePx = map.project(close.point as unknown as maplibregl.LngLatLike);
        if (Math.hypot(closePx.x - targetPx.x, closePx.y - targetPx.y) > 12) continue;
        const atVertex = ring.pts.some((p) => haversineM(p, close.point) < 1);
        if (atVertex) break;
        pushUndoSnapshot("Insert vertex");
        if (insertVertexAt(feat, ring.path, close.segmentIndex, close.point)) {
          selectedVertex = { featureId: feat.id, ringPath: ring.path, index: close.segmentIndex + 1 };
          feat.updated_at = new Date().toISOString();
          commitStudioChange();
          renderVertexMarkers();
          toast("Vertex inserted — drag it to reshape the line.");
        }
        return;
      }
    }
  }
  selectStudioFeature(fid, false, { additive: (e.originalEvent as MouseEvent | undefined)?.shiftKey === true });
});
map.on("mousemove", (e) => {
  if (!studioOpenFlag) return;
  const coordsEl = studioEl.querySelector<HTMLElement>("#studioCoords");
  if (coordsEl) coordsEl.textContent = `${e.lngLat.lat.toFixed(5)}, ${e.lngLat.lng.toFixed(5)}`;
  const drawing = studioTool === "place" || studioTool === "building" || studioTool === "road" || studioTool === "path" || studioTool === "hole";
  if (!drawing) {
    snapGuideMarker?.remove();
    snapGuideMarker = null;
    return;
  }
  const snapped = snapPoint([e.lngLat.lng, e.lngLat.lat]);
  if (!snapGuideMarker) {
    const el = document.createElement("div");
    el.className = "studio-snap-guide";
    snapGuideMarker = new maplibregl.Marker({ element: el }).setLngLat(snapped).addTo(map);
  }
  snapGuideMarker.setLngLat(snapped);
});
map.on("zoom", () => {
  if (!studioOpenFlag) return;
  const zoomEl = studioEl.querySelector<HTMLElement>("#studioZoom");
  if (zoomEl) zoomEl.textContent = `Zoom ${map.getZoom().toFixed(1)}`;
});
map.on("dblclick", () => {
  if (!studioOpenFlag) return;
  if (studioTool === "building" || studioTool === "road" || studioTool === "path" || studioTool === "hole") finishDraft();
});
document.addEventListener("keydown", (e) => {
  if (!studioOpenFlag) return;
  const target = e.target as HTMLElement | null;
  if (target?.closest("input, select, textarea")) return; // typing in the inspector wins
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl && e.key.toLowerCase() === "z" && !e.shiftKey) { e.preventDefault(); undoStudio(); return; }
  if (ctrl && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) { e.preventDefault(); redoStudio(); return; }
  if (ctrl && e.key.toLowerCase() === "s") { e.preventDefault(); persistStudioDraft(); toast("Draft saved."); return; }
  if (e.key === "Enter") {
    if (studioPreview) { e.preventDefault(); applyStudioPreview(); return; }
    if (studioTool === "building" || studioTool === "road" || studioTool === "path" || studioTool === "hole") { finishDraft(); return; }
    return;
  }
  if (e.key === "?") { e.preventDefault(); setStudioPanel("help"); return; }
  const key = e.key.toLowerCase();
  if (!ctrl && !e.altKey) {
    if (key === "," || key === "." || e.key === "Home" || e.key === "End") {
      const move = key === "," ? -1 : key === "." ? 1 : e.key === "Home" ? "first" : "last";
      if (navigateVertex(move)) { e.preventDefault(); return; }
    }
    if (key === "1") { if (!denyIfViewer()) setStudioTool("place"); return; }
    if (key === "2") { if (!denyIfViewer()) setStudioTool("road"); return; }
    if (key === "3") { if (!denyIfViewer()) setStudioTool("building"); return; }
    if (key === "s") { straightenSelected(); return; }
    if (key === "q") { squareSelected(); return; }
    if (key === "o") { circularizeSelected(); return; }
    if (key === "a") { continueSelectedRoad(); return; }
    if (key === "r") { rotateSelectedPreview(15); return; }
    if (key === "x") {
      const f = primaryStudioFeature();
      if (f && (f.geometry.type === "LineString" || f.geometry.type === "Polygon")) splitSelectedFeature();
      else if (!denyIfViewer()) setStudioTool("delete");
      return;
    }
    if (key === "v") {
      const f = primaryStudioFeature();
      if (f && f.geometry.type === "LineString") reverseSelected();
      else setStudioTool("select");
      return;
    }
    const toolKeys: Record<string, typeof studioTool> = { n: "place", g: "building", l: "road", f: "path", e: "edit" };
    if (toolKeys[key]) {
      const t = toolKeys[key];
      if (denyIfViewer()) return;
      setStudioTool(t);
      return;
    }
  }
  if (e.key === "Delete" || e.key === "Backspace") {
    if (selectedVertex) { e.preventDefault(); deleteSelectedVertex(); }
    else if (selectedStudioIds.length > 0) { e.preventDefault(); confirmDeleteStudioFeatures([...selectedStudioIds]); }
    return;
  }
  if (selectedVertex && e.key.startsWith("Arrow")) {
    const f = studioFeatures.find((x) => x.id === selectedVertex?.featureId);
    if (!f || studioRole === "viewer" || studioLockedKinds.has(f.kind)) return;
    const cur = getVertexPoint(f, selectedVertex);
    if (!cur) return;
    e.preventDefault();
    const stepM = e.shiftKey ? 10 : 1;
    const dLat = stepM / 110540;
    const dLng = stepM / (111320 * Math.max(0.2, Math.cos((cur[1] * Math.PI) / 180)));
    const np: [number, number] = [
      cur[0] + (e.key === "ArrowRight" ? dLng : e.key === "ArrowLeft" ? -dLng : 0),
      cur[1] + (e.key === "ArrowUp" ? dLat : e.key === "ArrowDown" ? -dLat : 0),
    ];
    const now = Date.now();
    if (now - lastNudgePushAt > 800) { pushUndoSnapshot("Move vertex"); lastNudgePushAt = now; }
    setVertexPoint(f, selectedVertex, np);
    f.updated_at = new Date().toISOString();
    persistStudioDraft();
    refreshStudioLayers();
    renderVertexMarkers();
  }
  // Escape is handled centrally by dismissTopmost(): preview → 3D workspace
  // → in-progress drawing → leave Studio (with a guard).
});
const PLACE_CATEGORY_OPTIONS = ["faculty", "department_building", "academic_block", "lecture_hall", "library", "laboratory", "administration", "hostel", "restaurant", "cafe", "commercial", "bank", "atm", "health", "sports", "worship", "auditorium", "venue", "parking", "gate", "transport", "entrance", "water", "security", "utility", "recreation", "facility", "other"];

/* --- Feature presets (iD-style): searchable, editor-confirmed; applying a
 *     preset sets kind-appropriate category/default tags. UNILORIN-specific
 *     categories live alongside OSM-compatible ones. --- */
type StudioPreset = { id: string; label: string; kind: StudioKind; geom: "point" | "line" | "area"; category: string; defaults: Record<string, unknown> };
const STUDIO_PRESETS: StudioPreset[] = [
  { id: "road", label: "Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "residential", pedestrian: "yes", vehicle: "yes" } },
  { id: "footpath", label: "Footpath", kind: "path", geom: "line", category: "pedestrian_path", defaults: { road_type: "footway", pedestrian: "yes", vehicle: "no" } },
  { id: "building", label: "Building", kind: "building", geom: "area", category: "facility", defaults: {} },
  { id: "lecture_hall", label: "Lecture Hall", kind: "building", geom: "area", category: "lecture_hall", defaults: {} },
  { id: "faculty", label: "Faculty", kind: "building", geom: "area", category: "faculty", defaults: {} },
  { id: "department", label: "Department", kind: "building", geom: "area", category: "department_building", defaults: {} },
  { id: "library", label: "Library", kind: "building", geom: "area", category: "library", defaults: {} },
  { id: "hospital", label: "Hospital", kind: "building", geom: "area", category: "health", defaults: { healthcare: "hospital" } },
  { id: "hostel", label: "Hostel", kind: "building", geom: "area", category: "hostel", defaults: {} },
  { id: "parking", label: "Parking", kind: "place", geom: "area", category: "parking", defaults: { amenity: "parking" } },
  { id: "bus_stop", label: "Bus Stop", kind: "place", geom: "point", category: "transport", defaults: { highway: "bus_stop", public_transport: "platform" } },
  { id: "restaurant", label: "Restaurant", kind: "building", geom: "area", category: "restaurant", defaults: { amenity: "restaurant" } },
  { id: "shop", label: "Shop", kind: "building", geom: "area", category: "commercial", defaults: { shop: "yes" } },
  { id: "sports", label: "Sports Facility", kind: "building", geom: "area", category: "sports", defaults: { leisure: "sports_centre" } },
  { id: "entrance", label: "Entrance", kind: "place", geom: "point", category: "entrance", defaults: { entrance: "yes" } },
  { id: "gate", label: "Gate", kind: "place", geom: "point", category: "gate", defaults: { barrier: "gate" } },
  { id: "water", label: "Water Facility", kind: "place", geom: "point", category: "water", defaults: { amenity: "water_point" } },
  { id: "atm", label: "ATM", kind: "place", geom: "point", category: "atm", defaults: { amenity: "atm" } },
  { id: "place_of_worship", label: "Place of Worship", kind: "building", geom: "area", category: "worship", defaults: { building: "place_of_worship" } },
  { id: "primary_road", label: "Primary Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "primary", pedestrian: "yes", vehicle: "yes" } },
  { id: "secondary_road", label: "Secondary Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "secondary", pedestrian: "yes", vehicle: "yes" } },
  { id: "campus_road", label: "Campus Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "campus_road", pedestrian: "yes", vehicle: "yes" } },
  { id: "service_road", label: "Service Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "service", pedestrian: "yes", vehicle: "yes" } },
  { id: "covered_walkway", label: "Covered Walkway", kind: "path", geom: "line", category: "pedestrian_path", defaults: { road_type: "corridor", covered: "yes", pedestrian: "yes", vehicle: "no" } },
  { id: "bicycle_path", label: "Bicycle Path", kind: "path", geom: "line", category: "pedestrian_path", defaults: { road_type: "cycleway", bicycle: "yes", pedestrian: "yes", vehicle: "no" } },
  { id: "entrance_road", label: "Entrance Road", kind: "road", geom: "line", category: "road", defaults: { road_type: "service", entrance: "yes", pedestrian: "yes", vehicle: "yes" } },
  { id: "parking_access", label: "Parking Access", kind: "road", geom: "line", category: "parking", defaults: { road_type: "service", vehicle: "yes", pedestrian: "yes" } },
  { id: "stairway", label: "Stairway", kind: "path", geom: "line", category: "pedestrian_path", defaults: { road_type: "steps", pedestrian: "yes", vehicle: "no" } },
  { id: "bridge", label: "Bridge", kind: "road", geom: "line", category: "road", defaults: { road_type: "bridge", bridge: "yes", pedestrian: "yes", vehicle: "yes" } },
  { id: "tunnel", label: "Tunnel", kind: "road", geom: "line", category: "road", defaults: { road_type: "tunnel", tunnel: "yes", pedestrian: "yes", vehicle: "yes" } },
  { id: "classroom_block", label: "Classroom Block", kind: "building", geom: "area", category: "academic_block", defaults: {} },
  { id: "auditorium", label: "Auditorium", kind: "building", geom: "area", category: "auditorium", defaults: {} },
  { id: "laboratory_complex", label: "Laboratory Complex", kind: "building", geom: "area", category: "laboratory", defaults: {} },
  { id: "administrative", label: "Administrative Building", kind: "building", geom: "area", category: "administration", defaults: {} },
  { id: "cafeteria", label: "Cafeteria", kind: "building", geom: "area", category: "cafe", defaults: { amenity: "cafe" } },
  { id: "medical_facility", label: "Medical Facility", kind: "building", geom: "area", category: "health", defaults: { healthcare: "clinic" } },
  { id: "sports_hall", label: "Sports Hall", kind: "building", geom: "area", category: "sports", defaults: { leisure: "sports_centre" } },
];
const MANAGED_TAG_KEYS = new Set(["name", "category", "description", "photograph", "aliases", "levels", "height_m", "height_method", "height_source", "road_type", "surface", "width_m", "pedestrian", "vehicle", "oneway", "bicycle", "covered", "bridge", "tunnel", "lit", "wheelchair", "verification"]);
function applyPresetToFeature(f: StudioFeature, preset: StudioPreset): void {
  const geomClass = f.geometry.type === "LineString" ? "line" : f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon" ? "area" : "point";
  if (preset.geom === geomClass) f.kind = preset.kind;
  else if (geomClass === "line" && (preset.kind === "road" || preset.kind === "path")) f.kind = preset.kind;
  Object.assign(f.properties, preset.defaults);
  f.properties.category = preset.category;
}
function applyStudioPreset(f: StudioFeature, preset: StudioPreset): void {
  const doApply = (): void => {
    pushUndoSnapshot(`Apply preset ${preset.label}`);
    applyPresetToFeature(f, preset);
    f.updated_at = new Date().toISOString();
    commitStudioChange();
    studioAudit("preset", `${preset.label} → ${f.id}`);
    toast(`Preset “${preset.label}” applied.`);
  };
  if (studioInspectorDirty && !studioGuardBypass) {
    confirmStudioDiscard({
      title: "Unsaved feature edits",
      body: "This feature has unsaved inspector edits. Save them before applying a preset, discard them, or cancel.",
      saveLabel: "Save & apply preset",
      leaveLabel: "Discard & apply preset",
      onProceed: () => { clickInspectorSave(); doApply(); },
    });
    return;
  }
  doApply();
}
function buildPresetPicker(f: StudioFeature): HTMLElement {
  const wrap = mk("div", "studio-preset");
  const search = mk("input", "form-field studio-preset__search");
  search.type = "search";
  search.placeholder = "Search presets… (e.g. Library, Hospital, Bus Stop)";
  search.setAttribute("aria-label", "Search feature presets");
  const list = mk("div", "studio-preset__list");
  const renderList = (q: string): void => {
    list.replaceChildren();
    const query = q.trim().toLowerCase();
    const matches = STUDIO_PRESETS.filter((p) => !query || p.label.toLowerCase().includes(query) || p.category.includes(query)).slice(0, 8);
    if (matches.length === 0) {
      list.appendChild(mk("div", "studio__hint", "No presets match."));
      return;
    }
    for (const preset of matches) {
      const b = mk("button", "studio-preset__item", preset.label);
      b.type = "button";
      b.addEventListener("click", () => applyStudioPreset(f, preset));
      list.appendChild(b);
    }
  };
  search.addEventListener("input", () => renderList(search.value));
  renderList("");
  wrap.append(mk("div", "panel-section-title", "Preset"), search, list);
  return wrap;
}
function renderBulkInspector(host: HTMLElement): void {
  const sel = studioFeatures.filter((x) => selectedStudioIds.includes(x.id));
  const backBtn = mk("button", "button button--secondary button--small studio-inspector__back");
  backBtn.type = "button";
  backBtn.innerHTML = `${UI_ICONS.back}<span>Deselect all</span>`;
  backBtn.addEventListener("click", () => selectStudioFeature(null));
  host.appendChild(backBtn);
  host.appendChild(mk("div", "studio-inspector__title", `${sel.length} features selected`));
  host.appendChild(mk("div", "studio__hint", sel.slice(0, 8).map((x) => x.properties.name || x.id).join(", ") + (sel.length > 8 ? ` and ${sel.length - 8} more` : "")));
  const catSel = mk("select", "form-field") as HTMLSelectElement;
  for (const c of PLACE_CATEGORY_OPTIONS) {
    const o = mk("option", "", categoryLabel(c));
    o.value = c;
    catSel.appendChild(o);
  }
  const applyCat = mk("button", "button button--secondary button--small button--block", "Apply category to places/buildings");
  applyCat.type = "button";
  applyCat.addEventListener("click", () => applyCategoryToSelection(catSel.value));
  host.append(inspectorField("Category (bulk)", catSel), applyCat);
  const mergeBtn = mk("button", "button button--secondary button--small button--block", "Merge selected lines / areas");
  mergeBtn.type = "button";
  mergeBtn.addEventListener("click", () => mergeSelectedFeatures());
  const deleteBtn = mk("button", "button button--danger button--small button--block", `Delete ${sel.length} features`);
  deleteBtn.type = "button";
  deleteBtn.addEventListener("click", () => confirmDeleteStudioFeatures([...selectedStudioIds]));
  host.append(mergeBtn, deleteBtn);
  host.appendChild(mk("div", "studio__hint", "Shift+click features on the map or in the list to add/remove them. The last clicked feature is the primary (its properties show when one feature is selected)."));
}
function applyCategoryToSelection(category: string): void {
  if (denyIfViewer()) return;
  pushUndoSnapshot("Bulk category");
  let n = 0;
  for (const f of studioFeatures) {
    if (selectedStudioIds.includes(f.id) && (f.kind === "place" || f.kind === "building")) {
      f.properties.category = category;
      f.updated_at = new Date().toISOString();
      n++;
    }
  }
  commitStudioChange();
  toast(`Category “${categoryLabel(category)}” applied to ${n} feature(s).`);
}
function inspectorField(label: string, control: HTMLElement): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "studio-field";
  const lab = document.createElement("label");
  lab.textContent = label;
  wrap.append(lab, control);
  return wrap;
}
/* --- "Select feature type" browser (iD's preset chooser, screenshot 3):
 *  full sidebar overlay with search, grouped presets and info buttons. --- */
function closeTypeBrowser(): void {
  const tb = studioEl.querySelector<HTMLElement>("#studioTypeBrowser");
  if (tb) { tb.hidden = true; tb.replaceChildren(); }
}
function describePreset(p: StudioPreset): string {
  const bits = [`Geometry: ${p.geom}`, `Category: ${categoryLabel(p.category)}`];
  const defs = Object.entries(p.defaults);
  if (defs.length > 0) bits.push(`Defaults: ${defs.map(([k, v]) => `${k}=${v}`).join(", ")}`);
  bits.push("Applies this kind, category and default tags to the selected feature.");
  return bits.join(" · ");
}
function openTypeBrowser(f: StudioFeature): void {
  const tb = studioEl.querySelector<HTMLElement>("#studioTypeBrowser");
  if (!tb) return;
  tb.replaceChildren();
  tb.hidden = false;
  const head = mk("div", "studio-typebrowser__head");
  head.appendChild(mk("div", "studio-typebrowser__title", "Select feature type"));
  const closeBtn = mk("button", "studio-typebrowser__close", "✕");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close feature type browser");
  closeBtn.addEventListener("click", closeTypeBrowser);
  head.appendChild(closeBtn);
  const search = mk("input", "form-field studio-typebrowser__search");
  search.type = "search";
  search.placeholder = "Search feature type…";
  search.setAttribute("aria-label", "Search feature type");
  const list = mk("div", "studio-typebrowser__list");
  const render = (q: string): void => {
    list.replaceChildren();
    const query = q.trim().toLowerCase();
    const groups = new Map<string, StudioPreset[]>();
    for (const p of STUDIO_PRESETS) {
      if (query && !(p.label.toLowerCase().includes(query) || p.category.toLowerCase().includes(query))) continue;
      const arr = groups.get(p.category) ?? [];
      arr.push(p);
      groups.set(p.category, arr);
    }
    if (groups.size === 0) {
      list.appendChild(mk("div", "studio__hint", "No feature types match."));
      return;
    }
    for (const [cat, presets] of groups) {
      const group = mk("div", "studio-typebrowser__group");
      group.appendChild(mk("div", "studio-typebrowser__grouptitle", categoryLabel(cat)));
      for (const p of presets) {
        const row = mk("div", "studio-typebrowser__row");
        const pick = mk("button", "studio-typebrowser__item");
        pick.type = "button";
        pick.append(
          mk("span", "studio-typebrowser__icon", p.geom === "point" ? "●" : p.geom === "line" ? "╱" : "▭"),
          mk("span", "", p.label),
        );
        pick.addEventListener("click", () => {
          applyStudioPreset(f, p);
          closeTypeBrowser();
        });
        const info = mk("button", "studio-typebrowser__info", "i");
        info.type = "button";
        info.title = "About this feature type";
        info.setAttribute("aria-label", `About ${p.label}`);
        const detail = mk("div", "studio-typebrowser__detail");
        detail.hidden = true;
        detail.textContent = describePreset(p);
        info.addEventListener("click", () => { detail.hidden = !detail.hidden; });
        row.append(pick, info, detail);
        group.appendChild(row);
      }
      list.appendChild(group);
    }
  };
  search.addEventListener("input", () => render(search.value));
  render("");
  tb.append(head, search, list);
  search.focus();
}
/** iD-style collapsible section used by the inspector (Feature Type /
 *  Issues / Fields / Tags). The header toggles the body and carries a
 *  data-studio-section key so tests and keyboard flows can target it. */
function studioSection(key: string, title: string, open: boolean): { wrap: HTMLElement; body: HTMLElement; head: HTMLElement } {
  const wrap = mk("div", "studio-section");
  const head = mk("button", "studio-section__head");
  head.type = "button";
  head.dataset.studioSection = key;
  head.setAttribute("aria-expanded", String(open));
  const chev = mk("span", "studio-section__chev", open ? "▾" : "▸");
  head.append(chev, mk("span", "studio-section__label", title));
  const body = mk("div", "studio-section__body");
  body.hidden = !open;
  head.addEventListener("click", () => {
    const nowOpen = body.hidden;
    body.hidden = !nowOpen;
    head.setAttribute("aria-expanded", String(nowOpen));
    chev.textContent = nowOpen ? "▾" : "▸";
  });
  wrap.append(head, body);
  return { wrap, body, head };
}
function studioTypeLabel(f: StudioFeature): string {
  const preset = STUDIO_PRESETS.find((p) => p.category === f.properties.category && p.kind === f.kind);
  if (preset) return preset.label;
  if (f.kind === "road") return "Road";
  if (f.kind === "path") return "Footpath";
  return f.kind === "building" ? "Building" : "Place";
}
function renderInspector(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioInspector");
  if (!host) return;
  studioInspectorDirty = false; // the form is rebuilt from the saved feature
  host.replaceChildren();
  closeTypeBrowser();
  const f = studioFeatures.find((x) => x.id === selectedStudioId);
  if (!f) {
    host.innerHTML = `<div class="studio__hint">Select a feature on the map or in the list to edit its properties. Shift+click to select several.</div>`;
    return;
  }
  if (selectedStudioIds.length > 1) {
    renderBulkInspector(host);
    return;
  }
  const ro = studioRole === "viewer";
  const inspectorBackBtn = mk("button", "button button--secondary button--small studio-inspector__back");
  inspectorBackBtn.type = "button";
  inspectorBackBtn.setAttribute("aria-label", "Back to feature list (deselect)");
  inspectorBackBtn.innerHTML = `${UI_ICONS.back}<span>Back to feature list</span>`;
  inspectorBackBtn.addEventListener("click", () => selectStudioFeature(null));
  host.appendChild(inspectorBackBtn);
  const title = mk("div", "studio-inspector__title", `${KIND_LABELS[f.kind].replace(/s$/, "")} · ${f.source}`);
  host.appendChild(title);
  /* --- Feature Type (iD: type summary + searchable preset chooser) --- */
  const typeSec = studioSection("type", "Feature Type", true);
  const typeSummary = mk("div", "studio-type-summary");
  typeSummary.append(
    mk("span", "studio-type-summary__icon", f.geometry.type === "Point" ? "●" : f.geometry.type === "LineString" ? "╱" : "▭"),
    mk("span", "studio-type-summary__label", studioTypeLabel(f)),
  );
  typeSec.body.appendChild(typeSummary);
  if (!ro) {
    typeSec.body.appendChild(buildPresetPicker(f));
    const browseBtn = mk("button", "button button--secondary button--small button--block", "Browse all feature types…");
    browseBtn.type = "button";
    browseBtn.addEventListener("click", () => openTypeBrowser(f));
    typeSec.body.appendChild(browseBtn);
  }
  host.appendChild(typeSec.wrap);
  /* --- Issues (live validation for THIS feature) --- */
  const issueMsgs = validateStudioFeatures().filter((m) => m.featureId === f.id || m.pairId === f.id);
  if (issueMsgs.length > 0) {
    const issueSec = studioSection("issues", `Issues (${issueMsgs.length})`, true);
    for (const m of issueMsgs) {
      const row = mk("div", "studio-issue-row");
      const main = mk("button", "validation-row__main studio-issue-row__main");
      main.type = "button";
      main.textContent = `${m.level === "error" ? "✕" : "⚠"} ${m.text}`;
      main.addEventListener("click", () => {
        if (m.fix === "select-pair" && m.featureId && m.pairId) {
          applyStudioSelection(m.featureId, true);
          applyStudioSelection(m.pairId, false, true);
        } else if (m.featureId) {
          selectStudioFeature(m.featureId, true);
        }
      });
      row.appendChild(main);
      if (m.fix && !ro) {
        const fixBtn = mk("button", "button button--secondary button--small validation-row__fix", m.fixLabel ?? "Fix");
        fixBtn.type = "button";
        fixBtn.addEventListener("click", () => runValidationFix(m));
        row.appendChild(fixBtn);
      }
      issueSec.body.appendChild(row);
    }
    host.appendChild(issueSec.wrap);
  }
  /* --- Fields (kind-specific property form) --- */
  const fieldsSec = studioSection("fields", "Fields", true);
  const nameInput = mk("input", "form-field");
  nameInput.value = f.properties.name;
  nameInput.placeholder = "Name";
  nameInput.disabled = ro;
  fieldsSec.body.appendChild(inspectorField("Name", nameInput));
  if (f.kind === "place" || f.kind === "building") {
    const catSel = mk("select", "form-field") as HTMLSelectElement;
    for (const c of PLACE_CATEGORY_OPTIONS) {
      const o = mk("option", "", categoryLabel(c));
      o.value = c;
      catSel.appendChild(o);
    }
    catSel.value = PLACE_CATEGORY_OPTIONS.includes(f.properties.category ?? "") ? (f.properties.category as string) : "other";
    catSel.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Category", catSel));
    // Automatic category detection: suggest from the name; the editor
    // confirms (Apply) or keeps/changes the category explicitly above.
    const categorySuggestionEl = mk("div", "studio__hint studio-category-suggestion");
    const updateCategorySuggestion = (): void => {
      const svc = getGeoSyncService();
      categorySuggestionEl.replaceChildren();
      if (!svc || ro) return;
      const suggestion = svc.suggestCategoryFor({ id: f.id, kind: f.kind, geometry: f.geometry, properties: { name: nameInput.value, category: catSel.value } });
      if (!suggestion) return;
      const applyBtn = mk("button", "button button--secondary button--small", "Apply");
      applyBtn.type = "button";
      applyBtn.addEventListener("click", () => {
        catSel.value = suggestion;
        studioInspectorDirty = true;
        categorySuggestionEl.replaceChildren();
      });
      categorySuggestionEl.append(mk("span", "", `Suggested category: ${categoryLabel(suggestion)}`), applyBtn);
    };
    nameInput.addEventListener("input", updateCategorySuggestion);
    catSel.addEventListener("change", updateCategorySuggestion);
    fieldsSec.body.appendChild(categorySuggestionEl);
    updateCategorySuggestion();
    const aliasInput = mk("input", "form-field");
    aliasInput.value = (f.properties.aliases ?? []).join(", ");
    aliasInput.placeholder = "Other names (comma separated)";
    aliasInput.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Alternative names", aliasInput));
    const descInput = mk("textarea", "form-field studio-textarea");
    descInput.value = f.properties.description ?? "";
    descInput.placeholder = "Description";
    descInput.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Description", descInput));
    const photoIn = mk("input", "form-field");
    photoIn.value = f.properties.photograph ?? "";
    photoIn.placeholder = "https://… or /photos/…";
    photoIn.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Photograph URL", photoIn));
    var levelsIn: HTMLInputElement | null = null;
    var heightIn: HTMLInputElement | null = null;
    if (f.kind === "building") {
      levelsIn = mk("input", "form-field");
      levelsIn.type = "number"; levelsIn.min = "0"; levelsIn.max = "60";
      levelsIn.value = f.properties.levels === null || f.properties.levels === undefined ? "" : String(f.properties.levels);
      levelsIn.disabled = ro;
      fieldsSec.body.appendChild(inspectorField("Floors (levels)", levelsIn));
      heightIn = mk("input", "form-field");
      heightIn.type = "number"; heightIn.min = "0"; heightIn.max = "300"; heightIn.step = "0.5";
      heightIn.value = f.properties.height_m === null || f.properties.height_m === undefined ? "" : String(f.properties.height_m);
      heightIn.disabled = ro;
      fieldsSec.body.appendChild(inspectorField("Height (m, est. if blank from floors)", heightIn));
      fieldsSec.body.appendChild(mk("div", "studio__hint", `Footprint area ≈ ${Math.round(geoPolygonAreaM2(footprintPolygonsOf(f)[0] ?? []))} m² — edit the 3D model below.`));
    }
    var catSelEl: HTMLSelectElement | null = catSel;
    var aliasEl: HTMLInputElement | null = aliasInput;
    var descEl: HTMLTextAreaElement | null = descInput;
    var photoEl: HTMLInputElement | null = photoIn;
    var levelsEl: HTMLInputElement | null = f.kind === "building" ? levelsIn : null;
    var heightEl: HTMLInputElement | null = f.kind === "building" ? heightIn : null;
  }
  if (f.kind === "road" || f.kind === "path") {
    const typeSel = mk("select", "form-field") as HTMLSelectElement;
    const typeOptions = f.kind === "path"
      ? ["footway", "path", "pedestrian", "steps", "corridor", "crossing", "cycleway", "covered_walkway"]
      : ["residential", "service", "unclassified", "tertiary", "secondary", "primary", "trunk", "motorway", "campus_road", "pedestrian", "footway", "cycleway"];
    for (const t of typeOptions) {
      const o = mk("option", "", t);
      o.value = t;
      typeSel.appendChild(o);
    }
    typeSel.value = typeOptions.includes(f.properties.road_type ?? "") ? (f.properties.road_type as string) : typeOptions[0];
    typeSel.disabled = ro;
    fieldsSec.body.appendChild(inspectorField(f.kind === "path" ? "Path type" : "Road type", typeSel));
    const surfSel = mk("select", "form-field") as HTMLSelectElement;
    for (const t of ["", "asphalt", "concrete", "paved", "unpaved", "dirt", "gravel", "grass"]) {
      const o = mk("option", "", t || "(unknown)");
      o.value = t;
      surfSel.appendChild(o);
    }
    surfSel.value = f.properties.surface ?? "";
    surfSel.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Surface", surfSel));
    const widthIn = mk("input", "form-field");
    widthIn.type = "number"; widthIn.min = "0"; widthIn.step = "0.5";
    widthIn.value = f.properties.width_m === null || f.properties.width_m === undefined ? "" : String(f.properties.width_m);
    widthIn.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Width (m, if known)", widthIn));
    const mkYesNo = (label: string, current: string | undefined): HTMLSelectElement => {
      const sel = mk("select", "form-field") as HTMLSelectElement;
      for (const v of ["", "yes", "no"]) {
        const o = mk("option", "", v === "" ? "(default)" : v);
        o.value = v;
        sel.appendChild(o);
      }
      sel.value = current ?? "";
      sel.disabled = ro;
      fieldsSec.body.appendChild(inspectorField(label, sel));
      return sel;
    };
    var typeEl: HTMLSelectElement | null = typeSel;
    var surfEl: HTMLSelectElement | null = surfSel;
    var widthEl: HTMLInputElement | null = widthIn;
    var pedEl = mkYesNo("Pedestrian access", f.properties.pedestrian);
    var vehEl = mkYesNo("Vehicle access", f.properties.vehicle);
    var onewayEl = mkYesNo("One-way (vehicles)", f.properties.oneway);
    var bicycleEl = mkYesNo("Bicycle access", f.properties.bicycle as string | undefined);
    var coveredEl = mkYesNo("Covered", f.properties.covered as string | undefined);
    const descRoad = mk("textarea", "form-field studio-textarea");
    descRoad.value = f.properties.description ?? "";
    descRoad.placeholder = "Notes";
    descRoad.disabled = ro;
    fieldsSec.body.appendChild(inspectorField("Notes", descRoad));
    var descRoadEl: HTMLTextAreaElement | null = descRoad;
  }
  const verSel = mk("select", "form-field") as HTMLSelectElement;
  for (const v of ["provisional", "submitted", "verified", "rejected"] as SurveyStatus[]) {
    const o = mk("option", "", v);
    o.value = v;
    verSel.appendChild(o);
  }
  verSel.value = f.properties.verification;
  verSel.disabled = ro;
  fieldsSec.body.appendChild(inspectorField("Verification status", verSel));
  host.appendChild(fieldsSec.wrap);
  const meta = mk("div", "studio__hint", `ID ${f.id}${f.osmWayId ? ` · OSM way ${f.osmWayId}` : ""} · updated ${f.updated_at.slice(0, 16).replace("T", " ")}`);
  // Selected vertex + geometry operations (split / hole / delete)
  if (selectedVertex?.featureId === f.id) {
    const vpt = getVertexPoint(f, selectedVertex);
    const vbox = mk("div", "studio-vertex-box");
    vbox.appendChild(mk("div", "panel-section-title", `Vertex ${selectedVertex.index + 1} selected`));
    if (vpt) {
      const vring = featureRings(f).find((r) => sameRingPath(r.path, selectedVertex!.ringPath));
      const vIdx = selectedVertex!.index;
      const vCount = vring?.pts.length ?? 0;
      const prevPt = vring && vCount > 0 ? vring.pts[(vIdx - 1 + vCount) % vCount] : undefined;
      const nextPt = vring && vCount > 0 ? vring.pts[(vIdx + 1) % vCount] : undefined;
      const segText = vring && vCount > 1 ? ` · segments ${prevPt ? haversineM(prevPt, vpt).toFixed(1) : "—"} m / ${nextPt ? haversineM(vpt, nextPt).toFixed(1) : "—"} m` : "";
      let connected = 0;
      for (const other of studioFeatures) {
        if (other.id === f.id) continue;
        if (collectCoords(other.geometry).some((p) => haversineM(p, vpt) <= 0.6)) connected++;
      }
      vbox.appendChild(mk("div", "studio__hint", `${vpt[1].toFixed(6)}, ${vpt[0].toFixed(6)}${segText} · ${connected} connected feature(s) · drag its marker, or nudge with arrow keys (Shift = 10 m)`));
    }
    const delVertexBtn = mk("button", "button button--secondary button--small", "Delete vertex");
    delVertexBtn.type = "button";
    delVertexBtn.disabled = ro;
    delVertexBtn.addEventListener("click", () => deleteSelectedVertex());
    vbox.appendChild(delVertexBtn);
    host.appendChild(vbox);
  }
  const opsRow = mk("div", "studio-ops");
  const splitBtn = mk("button", "button button--secondary button--small", f.geometry.type === "Polygon" ? "Split area…" : "Split line");
  splitBtn.type = "button";
  splitBtn.disabled = ro || !(f.geometry.type === "LineString" || f.geometry.type === "Polygon");
  splitBtn.title = f.geometry.type === "Polygon" ? "Cut the area along two boundary corners" : f.geometry.type === "LineString" ? "Split at the selected vertex (or the middle vertex)" : "Only lines and areas can be split";
  splitBtn.addEventListener("click", () => splitSelectedFeature());
  opsRow.appendChild(splitBtn);
  if (f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon") {
    const holeBtn = mk("button", "button button--secondary button--small", "Add hole");
    holeBtn.type = "button";
    holeBtn.disabled = ro;
    holeBtn.title = "Draw a hole inside this area (double-click to finish)";
    holeBtn.addEventListener("click", () => {
      if (denyIfViewer()) return;
      holeTargetId = f.id;
      draftPoints = [];
      setStudioTool("hole");
    });
    opsRow.appendChild(holeBtn);
  }
  const deleteBtn = mk("button", "button button--danger button--small", "Delete feature");
  deleteBtn.type = "button";
  deleteBtn.disabled = ro;
  deleteBtn.addEventListener("click", () => confirmDeleteStudioFeatures([f.id]));
  opsRow.appendChild(deleteBtn);
  host.appendChild(opsRow);
  buildGeometryOpsSection(host, f, ro);
  if (f.kind === "building") buildBuildingModelSection(host, f, ro);
  // Raw tags (advanced): every non-managed property is an editable tag,
  // OSM-compatible or UNILORIN-specific. Applied by Save feature above.
  const tagCount = Object.entries(f.properties).filter(([k, v]) => !MANAGED_TAG_KEYS.has(k) && v !== undefined && v !== null).length;
  const tagsSec = studioSection("tags", `Tags (${tagCount})`, false);
  const tagsWrap = mk("div", "studio-tags");
  const makeTagRow = (key: string, value: string): HTMLDivElement => {
    const row = mk("div", "studio-tag-row");
    const keyIn = mk("input", "form-field studio-tag-key");
    keyIn.value = key;
    keyIn.placeholder = "key";
    keyIn.disabled = ro;
    keyIn.setAttribute("aria-label", "Tag key");
    const valIn = mk("input", "form-field studio-tag-value");
    valIn.value = value;
    valIn.placeholder = "value";
    valIn.disabled = ro;
    valIn.setAttribute("aria-label", `Tag value for ${key}`);
    const delBtn = mk("button", "button button--secondary button--small studio-tag-remove", "×");
    delBtn.type = "button";
    delBtn.disabled = ro;
    delBtn.setAttribute("aria-label", `Remove tag ${key}`);
    delBtn.addEventListener("click", () => { row.remove(); studioInspectorDirty = true; });
    row.append(keyIn, valIn, delBtn);
    return row;
  };
  for (const [k, v] of Object.entries(f.properties).sort(([a], [b]) => a.localeCompare(b))) {
    if (MANAGED_TAG_KEYS.has(k) || v === undefined || v === null) continue;
    tagsWrap.appendChild(makeTagRow(k, Array.isArray(v) ? v.join(", ") : String(v)));
  }
  tagsSec.body.appendChild(tagsWrap);
  if (!ro) {
    const addRow = mk("div", "studio-tag-addrow");
    const newKey = mk("input", "form-field studio-tag-new-key");
    newKey.placeholder = "new key (e.g. opening_hours)";
    newKey.setAttribute("aria-label", "New tag key");
    const newVal = mk("input", "form-field studio-tag-new-value");
    newVal.placeholder = "value";
    newVal.setAttribute("aria-label", "New tag value");
    const addBtn = mk("button", "button button--secondary button--small", "Add tag");
    addBtn.type = "button";
    addBtn.addEventListener("click", () => {
      const k = newKey.value.trim();
      if (!k) { toast("Type a tag key first."); return; }
      tagsWrap.appendChild(makeTagRow(k, newVal.value));
      newKey.value = "";
      newVal.value = "";
      studioInspectorDirty = true;
      newKey.focus();
    });
    addRow.append(newKey, newVal, addBtn);
    tagsSec.body.appendChild(addRow);
    tagsSec.body.appendChild(mk("div", "studio__hint", "Tags are saved with Save feature below — e.g. opening_hours, phone, website, wheelchair, entrance."));
  }
  host.appendChild(tagsSec.wrap);
  if (!ro) {
    const saveBtn = mk("button", "button button--primary button--small button--block", "Save feature");
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => {
      pushUndoSnapshot("Save feature");
      f.properties.name = nameInput.value.trim();
      if (f.kind === "place" || f.kind === "building") {
        f.properties.category = catSelEl?.value;
        f.properties.aliases = (aliasEl?.value ?? "").split(",").map((a) => a.trim()).filter(Boolean);
        f.properties.description = descEl?.value.trim() || undefined;
        f.properties.photograph = photoEl?.value.trim() || undefined;
        if (f.kind === "building") {
          const lv = levelsEl?.value.trim();
          f.properties.levels = lv ? Number(lv) : null;
          const ht = heightEl?.value.trim();
          f.properties.height_m = ht ? Number(ht) : (f.properties.levels ? Number(f.properties.levels) * 3 : null);
        }
      } else {
        f.properties.road_type = typeEl?.value;
        f.properties.surface = surfEl?.value || undefined;
        const w = widthEl?.value.trim();
        f.properties.width_m = w ? Number(w) : null;
        f.properties.pedestrian = pedEl?.value || undefined;
        f.properties.vehicle = vehEl?.value || undefined;
        f.properties.oneway = onewayEl?.value || undefined;
        f.properties.bicycle = bicycleEl?.value || undefined;
        f.properties.covered = coveredEl?.value || undefined;
        f.properties.description = descRoadEl?.value.trim() || undefined;
      }
      for (const k of Object.keys(f.properties)) if (!MANAGED_TAG_KEYS.has(k)) delete f.properties[k];
      host.querySelectorAll(".studio-tag-row").forEach((row) => {
        const k = row.querySelector<HTMLInputElement>(".studio-tag-key")?.value.trim();
        const v = row.querySelector<HTMLInputElement>(".studio-tag-value")?.value ?? "";
        if (k) f.properties[k] = v;
      });
      let verification = verSel.value as SurveyStatus;
      if (verification === "verified" && studioRole === "editor") {
        verification = "submitted";
        toast("Editors can submit for verification — a Reviewer/Admin must verify.");
      }
      f.properties.verification = verification;
      f.updated_at = new Date().toISOString();
      commitStudioChange();
      if (studioTool === "select") renderVertexMarkers();
      studioAudit("edit", `${f.kind} ${f.id}`);
      toast(`Saved "${f.properties.name || f.id}" (draft). Publish to sync the main app.`);
    });
    host.appendChild(saveBtn);
  }
  host.appendChild(meta);
}
type StudioValidationFix = "close-ring" | "dedupe-points" | "snap-endpoint" | "apply-category" | "remove-feature" | "select-pair" | "split-junction" | "open-model-editor";
type StudioValidationMsg = {
  level: "error" | "warning";
  text: string;
  featureId?: string;
  pairId?: string;
  fix?: StudioValidationFix;
  fixLabel?: string;
  fixPoint?: [number, number];
  fixEnd?: number; // 0 = first point, 1 = last point (lines)
};
function collectVertices(f: StudioFeature): [number, number][] {
  return collectCoords(f.geometry);
}
function segmentsProperlyIntersect(a: [number, number], b: [number, number], c: [number, number], d: [number, number]): boolean {
  const orient = (p: [number, number], q: [number, number], r: [number, number]) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
  return ((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0)) && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0));
}
function ringSelfIntersects(pts: [number, number][], closed: boolean): boolean {
  const n = pts.length;
  const segCount = closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    for (let j = i + 2; j < segCount; j++) {
      if (closed && i === 0 && j === segCount - 1) continue; // shares the closing vertex
      if (segmentsProperlyIntersect(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) return true;
    }
  }
  return false;
}
function dedupeRingInPlace(full: [number, number][], isArea: boolean): void {
  if (full.length < 2) return;
  const kept: [number, number][] = [full[0]];
  const body = isArea ? full.slice(0, -1) : full;
  for (let i = 1; i < body.length; i++) {
    if (haversineM(body[i], kept[kept.length - 1]) >= 1) kept.push(body[i]);
  }
  if (isArea) kept.push(kept[0]);
  full.splice(0, full.length, ...kept);
}
function runValidationFix(m: StudioValidationMsg): void {
  const f = studioFeatures.find((x) => x.id === m.featureId);
  if (!f || !m.fix) return;
  if (denyIfViewer()) return;
  pushUndoSnapshot(`Validation fix: ${m.fixLabel ?? m.fix}`);
  if (m.fix === "close-ring" && f.geometry.type === "Polygon") {
    const rings = f.geometry.coordinates as [number, number][][];
    const ring = rings[0];
    if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) ring.push([...ring[0]]);
  } else if (m.fix === "dedupe-points") {
    for (const ring of featureRings(f)) dedupeRingInPlace(ring.full, f.geometry.type !== "LineString" && f.geometry.type !== "Point");
  } else if (m.fix === "snap-endpoint" && f.geometry.type === "LineString" && m.fixPoint) {
    const coords = (f.geometry.coordinates as [number, number][]).slice();
    if (m.fixEnd === 0) coords[0] = m.fixPoint; else coords[coords.length - 1] = m.fixPoint;
    f.geometry = { ...f.geometry, coordinates: coords };
  } else if (m.fix === "apply-category") {
    const suggestion = getGeoSyncService()?.suggestCategoryFor(f);
    if (suggestion) f.properties.category = suggestion;
  } else if (m.fix === "remove-feature") {
    buildingModelStore.remove(f.id);
    studioFeatures = studioFeatures.filter((x) => x.id !== f.id);
    selectedStudioIds = selectedStudioIds.filter((x) => x !== f.id);
    if (selectedStudioId === f.id) selectedStudioId = selectedStudioIds[selectedStudioIds.length - 1] ?? null;
    commitStudioChange();
    renderValidation(validateStudioFeatures());
    toast("Segment removed (Undo available).");
    return;
  } else if (m.fix === "split-junction" && m.pairId && m.fixPoint) {
    const other = studioFeatures.find((x) => x.id === m.pairId);
    const junction = m.fixPoint;
    const insertJunction = (feat: StudioFeature): void => {
      if (feat.geometry.type !== "LineString") return;
      const coords = (feat.geometry.coordinates as GeoLngLat[]).slice();
      const close = closestPointOnPolyline(junction, coords);
      if (!close) return;
      coords.splice(close.segmentIndex + 1, 0, close.point);
      feat.geometry = { ...feat.geometry, coordinates: coords };
      feat.updated_at = new Date().toISOString();
    };
    insertJunction(f);
    if (other) insertJunction(other);
  } else if (m.fix === "open-model-editor") {
    selectStudioFeature(f.id, true);
    openBuildingEditor();
    return;
  } else if (m.fix === "select-pair") {
    if (m.featureId) applyStudioSelection(m.featureId, true);
    if (m.pairId) applyStudioSelection(m.pairId, false, true);
    return;
  }
  f.updated_at = new Date().toISOString();
  commitStudioChange();
  renderValidation(validateStudioFeatures());
  toast("Fix applied (Undo available).");
}
function validateStudioFeatures(): StudioValidationMsg[] {
  const msgs: StudioValidationMsg[] = [];
  const lineFeatures = studioFeatures.filter((f) => f.kind === "road" || f.kind === "path");
  for (const f of studioFeatures) {
    const pts = collectCoords(f.geometry);
    if (pts.length === 0) { msgs.push({ level: "error", text: `"${f.properties.name || f.id}": empty/invalid geometry`, featureId: f.id }); continue; }
    if (pts.some(([lng, lat]) => lng < -180 || lng > 180 || lat < -90 || lat > 90)) msgs.push({ level: "error", text: `"${f.properties.name || f.id}": coordinate out of range`, featureId: f.id });
    if ((f.kind === "place" || f.kind === "building") && !f.properties.name.trim()) msgs.push({ level: "error", text: `${f.kind} ${f.id}: name is required before publishing`, featureId: f.id });
    if (f.geometry.type === "Polygon") {
      const ring = ((f.geometry.coordinates as [number, number][][])[0] ?? []);
      if (ring.length < 4) msgs.push({ level: "error", text: `"${f.properties.name || f.id}": polygon needs at least 3 corners`, featureId: f.id });
      else if (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1]) msgs.push({ level: "error", text: `"${f.properties.name || f.id}": polygon ring is not closed`, featureId: f.id });
    }
    if (f.geometry.type === "LineString") {
      const coords = f.geometry.coordinates as [number, number][];
      if (coords.length < 2) msgs.push({ level: "error", text: `"${f.properties.name || f.id}": line needs at least 2 points`, featureId: f.id });
      if (f.kind === "road" && f.properties.vehicle === "no" && f.properties.pedestrian === "no") msgs.push({ level: "error", text: `"${f.properties.name || f.id}": both pedestrian and vehicle access are 'no' — not routable`, featureId: f.id });
    }
  }
  // Duplicate names near each other
  const named = studioFeatures.filter((f) => (f.kind === "place" || f.kind === "building") && f.properties.name.trim());
  for (let i = 0; i < named.length; i++) {
    for (let j = i + 1; j < named.length; j++) {
      const a = named[i], b = named[j];
      if (normalizeText(a.properties.name) === normalizeText(b.properties.name) &&
        haversineM(geometryCentroid(a.geometry), geometryCentroid(b.geometry)) < 50) {
        msgs.push({ level: "warning", text: `Possible duplicate: "${a.properties.name}" appears twice within 50 m`, featureId: a.id });
      }
    }
  }
  // Connectivity for roads/paths: endpoints must meet another segment or a place
  const endpointsOf = (f: StudioFeature): [number, number][] => {
    const pts = collectCoords(f.geometry);
    if (pts.length === 0) return [];
    return f.geometry.type === "Polygon" ? [] : [pts[0], pts[pts.length - 1]];
  };
  const othersVerts: { pt: [number, number]; id: string }[] = [];
  for (const f of lineFeatures) for (const p of collectVertices(f)) othersVerts.push({ pt: p, id: f.id });
  for (const f of studioFeatures) if (f.kind === "place") { const c = collectCoords(f.geometry); if (c[0]) othersVerts.push({ pt: c[0], id: f.id }); }
  const disconnectedIds = new Set<string>();
  for (const f of lineFeatures) {
    const eps = endpointsOf(f);
    eps.forEach((ep, endIdx) => {
      let nearest: { pt: [number, number]; d: number } | null = null;
      for (const o of othersVerts) {
        if (o.id === f.id) continue;
        const d = haversineM(o.pt, ep);
        if (!nearest || d < nearest.d) nearest = { pt: o.pt, d };
      }
      if (!nearest || nearest.d > 25) {
        disconnectedIds.add(f.id);
        const msg: StudioValidationMsg = { level: "warning", text: `"${f.properties.name || f.id}": endpoint not connected to any other edited road/path or place within 25 m — routing will not reach it until connected (load OSM roads for network context)`, featureId: f.id };
        if (nearest && nearest.d <= 60) {
          msg.fix = "snap-endpoint";
          msg.fixLabel = "Snap endpoint";
          msg.fixPoint = nearest.pt;
          msg.fixEnd = endIdx === 0 ? 0 : 1;
        }
        msgs.push(msg);
      }
    });
  }
  /* --- Extended checks: overlaps, self-intersection, short/duplicated
   *     geometry, generic categories, broken navigation connectivity --- */
  const svcForValidation = getGeoSyncService();
  for (const f of studioFeatures) {
    const label = f.properties.name || f.id;
    for (const ring of featureRings(f)) {
      let hasDupPair = false;
      for (let i = 0; i + 1 < ring.pts.length; i++) {
        if (haversineM(ring.pts[i], ring.pts[i + 1]) < 1) { hasDupPair = true; break; }
      }
      if (hasDupPair) {
        msgs.push({ level: "warning", text: `"${label}": duplicate consecutive points (< 1 m apart)`, featureId: f.id, fix: "dedupe-points", fixLabel: "Remove duplicates" });
        break;
      }
    }
    const isArea = f.geometry.type === "Polygon" || f.geometry.type === "MultiPolygon";
    if ((isArea || f.geometry.type === "LineString") && ringSelfIntersects(featureRings(f)[0]?.pts ?? [], isArea)) {
      msgs.push({ level: isArea ? "error" : "warning", text: `"${label}": geometry self-intersects — redraw the crossing part`, featureId: f.id });
    }
    if (f.geometry.type === "LineString") {
      const coords = f.geometry.coordinates as [number, number][];
      if (pathLengthM(coords) < 10) {
        msgs.push({ level: "warning", text: `"${label}": suspiciously short segment (< 10 m)`, featureId: f.id, fix: "remove-feature", fixLabel: "Remove segment" });
      }
    }
    if ((f.kind === "place" || f.kind === "building") && svcForValidation) {
      const suggestion = svcForValidation.suggestCategoryFor(f);
      if (suggestion) {
        msgs.push({ level: "warning", text: `"${label}": generic category — suggested: ${categoryLabel(suggestion)}`, featureId: f.id, fix: "apply-category", fixLabel: "Apply category" });
      }
    }
    if (f.geometry.type === "Polygon") {
      const rings = f.geometry.coordinates as [number, number][][];
      const ring = rings[0] ?? [];
      if (ring.length >= 3 && (ring[0][0] !== ring[ring.length - 1][0] || ring[0][1] !== ring[ring.length - 1][1])) {
        const existing = msgs.find((m) => m.featureId === f.id && m.text.includes("not closed"));
        if (existing) { existing.fix = "close-ring"; existing.fixLabel = "Close ring"; }
      }
    }
  }
  // Overlapping buildings (bounding-box overlap of footprints)
  const buildingBboxes: Array<{ f: StudioFeature; minLng: number; maxLng: number; minLat: number; maxLat: number }> = [];
  for (const f of studioFeatures) {
    if (f.kind !== "building" || (f.geometry.type !== "Polygon" && f.geometry.type !== "MultiPolygon")) continue;
    const pts = collectCoords(f.geometry);
    if (pts.length === 0) continue;
    const lngs = pts.map((p) => p[0]), lats = pts.map((p) => p[1]);
    buildingBboxes.push({ f, minLng: Math.min(...lngs), maxLng: Math.max(...lngs), minLat: Math.min(...lats), maxLat: Math.max(...lats) });
  }
  for (let i = 0; i < buildingBboxes.length; i++) {
    for (let j = i + 1; j < buildingBboxes.length; j++) {
      const a = buildingBboxes[i], b = buildingBboxes[j];
      const ox = Math.min(a.maxLng, b.maxLng) - Math.max(a.minLng, b.minLng);
      const oy = Math.min(a.maxLat, b.maxLat) - Math.max(a.minLat, b.minLat);
      if (ox <= 0 || oy <= 0) continue;
      const overlapArea = ox * oy;
      const smaller = Math.min((a.maxLng - a.minLng) * (a.maxLat - a.minLat), (b.maxLng - b.minLng) * (b.maxLat - b.minLat));
      if (smaller > 0 && overlapArea / smaller > 0.1) {
        msgs.push({
          level: "warning",
          text: `Buildings "${a.f.properties.name || a.f.id}" and "${b.f.properties.name || b.f.id}" overlap`,
          featureId: a.f.id, pairId: b.f.id, fix: "select-pair", fixLabel: "Select both",
        });
      }
    }
  }
  // Broken navigation connectivity per the routing graph registry
  if (svcForValidation) {
    for (const f of lineFeatures) {
      const rec = svcForValidation.getRecord(f.id);
      if (rec?.status === "needs-review" && !disconnectedIds.has(f.id)) {
        msgs.push({ level: "warning", text: `"${f.properties.name || f.id}": broken navigation connectivity — ${rec.message ?? "excluded from the routing graph"}`, featureId: f.id });
      }
    }
  }
  /* --- Extended checks: engine validity, holes, complexity, missing
   *     dimensions, model problems, duplicate roads, unjoined crossings --- */
  const hasMsg = (fid: string, frag: string): boolean => msgs.some((m) => m.featureId === fid && m.text.includes(frag));
  for (const f of studioFeatures) {
    const label = f.properties.name || f.id;
    const polys = footprintPolygonsOf(f);
    for (const poly of polys) {
      const outer = poly[0] ?? [];
      for (const problem of geoPolygonValidity(outer).problems) {
        if (problem.includes("crosses itself") && hasMsg(f.id, "self-intersects")) continue;
        if (problem.includes("not closed") && hasMsg(f.id, "not closed")) continue;
        if (problem.includes("Duplicate consecutive") && hasMsg(f.id, "duplicate consecutive")) continue;
        if (hasMsg(f.id, problem.slice(0, 18))) continue;
        msgs.push({ level: "error", text: `"${label}": ${problem}`, featureId: f.id });
      }
      for (const hole of poly.slice(1)) {
        if (hole.length >= 3 && !geoPointInRing(hole[0], outer)) {
          msgs.push({ level: "error", text: `"${label}": a hole lies outside the building outline`, featureId: f.id });
        }
      }
      if (outer.length > 250) msgs.push({ level: "warning", text: `"${label}": outline has excessive complexity (${outer.length} points) — simplify it`, featureId: f.id });
    }
    if (f.geometry.type === "LineString") {
      const coords = f.geometry.coordinates as GeoLngLat[];
      if (coords.length > 500) msgs.push({ level: "warning", text: `"${label}": line has excessive complexity (${coords.length} points) — simplify or resample it`, featureId: f.id });
    }
    if (f.kind === "building" && polys.length > 0) {
      const model = buildingModelStore.get(f.id);
      if (!model && (f.properties.levels === null || f.properties.levels === undefined) && (f.properties.height_m === null || f.properties.height_m === undefined)) {
        msgs.push({ level: "warning", text: `"${label}": no height/floors recorded and no 3D model — set dimensions in the inspector or open the 3D editor`, featureId: f.id, fix: "open-model-editor", fixLabel: "Open 3D editor" });
      }
      if (model) {
        for (const problem of validateBuildingModel(model)) {
          msgs.push({ level: "warning", text: `"${label}" 3D model: ${problem}`, featureId: f.id });
        }
      }
    }
  }
  // Duplicate roads (same endpoints, either orientation)
  for (let i = 0; i < lineFeatures.length; i++) {
    for (let j = i + 1; j < lineFeatures.length; j++) {
      const a = lineFeatures[i];
      const b = lineFeatures[j];
      const ca = a.geometry.coordinates as GeoLngLat[];
      const cb = b.geometry.coordinates as GeoLngLat[];
      if (ca.length < 2 || cb.length < 2) continue;
      const sameEnds = haversineM(ca[0], cb[0]) <= 3 && haversineM(ca[ca.length - 1], cb[cb.length - 1]) <= 3;
      const flippedEnds = haversineM(ca[0], cb[cb.length - 1]) <= 3 && haversineM(ca[ca.length - 1], cb[0]) <= 3;
      if (!sameEnds && !flippedEnds) continue;
      msgs.push({ level: "warning", text: `Possible duplicate road: "${a.properties.name || a.id}" and "${b.properties.name || b.id}" share endpoints`, featureId: a.id, pairId: b.id, fix: "select-pair", fixLabel: "Select both" });
    }
  }
  // Crossings without a shared junction node
  const lineBbox = (f: StudioFeature): { minLng: number; minLat: number; maxLng: number; maxLat: number } => {
    const pts = f.geometry.coordinates as GeoLngLat[];
    return {
      minLng: Math.min(...pts.map((p) => p[0])), maxLng: Math.max(...pts.map((p) => p[0])),
      minLat: Math.min(...pts.map((p) => p[1])), maxLat: Math.max(...pts.map((p) => p[1])),
    };
  };
  const bboxes = new Map(lineFeatures.map((f) => [f.id, lineBbox(f)]));
  for (let i = 0; i < lineFeatures.length; i++) {
    for (let j = i + 1; j < lineFeatures.length; j++) {
      const a = lineFeatures[i];
      const b = lineFeatures[j];
      const ba = bboxes.get(a.id)!;
      const bb = bboxes.get(b.id)!;
      if (ba.maxLng < bb.minLng || bb.maxLng < ba.minLng || ba.maxLat < bb.minLat || bb.maxLat < ba.minLat) continue;
      const ca = a.geometry.coordinates as GeoLngLat[];
      const cb = b.geometry.coordinates as GeoLngLat[];
      let hit: GeoLngLat | null = null;
      outer: for (let si = 1; si < ca.length && !hit; si++) {
        for (let sj = 1; sj < cb.length; sj++) {
          hit = geoSegmentIntersection(ca[si - 1], ca[si], cb[sj - 1], cb[sj]);
          if (hit) break outer;
        }
      }
      if (!hit) continue;
      msgs.push({ level: "warning", text: `"${a.properties.name || a.id}" crosses "${b.properties.name || b.id}" without a junction node`, featureId: a.id, pairId: b.id, fix: "split-junction", fixLabel: "Split both at junction", fixPoint: hit });
    }
  }
  return msgs;
}
function renderValidation(msgs?: StudioValidationMsg[]): void {
  const host = studioEl.querySelector<HTMLElement>("#studioValidation");
  if (!host) return;
  const list = msgs ?? validateStudioFeatures();
  host.replaceChildren();
  if (list.length === 0) {
    host.innerHTML = `<div class="studio__hint studio__ok">No issues found. Geometry, attributes and connectivity look publishable.</div>`;
    return;
  }
  for (const m of list) {
    const row = document.createElement("div");
    row.className = `validation-row validation-row--${m.level}`;
    const main = document.createElement("button");
    main.type = "button";
    main.className = "validation-row__main";
    main.textContent = `${m.level === "error" ? "✕" : "⚠"} ${m.text}`;
    main.addEventListener("click", () => {
      if (m.fix === "select-pair" && m.featureId && m.pairId) {
        applyStudioSelection(m.featureId, true);
        applyStudioSelection(m.pairId, false, true);
      } else if (m.featureId) {
        selectStudioFeature(m.featureId, true);
      }
    });
    row.appendChild(main);
    if (m.fix) {
      const fixBtn = document.createElement("button");
      fixBtn.type = "button";
      fixBtn.className = "button button--secondary button--small validation-row__fix";
      fixBtn.textContent = m.fixLabel ?? "Fix";
      fixBtn.addEventListener("click", () => runValidationFix(m));
      row.appendChild(fixBtn);
    }
    host.appendChild(row);
  }
}
studioEl.querySelector<HTMLButtonElement>("#studioValidateBtn")?.addEventListener("click", () => {
  const msgs = validateStudioFeatures();
  renderValidation(msgs);
  setStudioPanel("validation");
  updateStudioChangeCounts();
  const errs = msgs.filter((m) => m.level === "error").length;
  toast(errs ? `${errs} validation error(s) — fix before publishing.` : `Validation passed (${msgs.length} warning(s)).`);
});
function studioFeatureToPlace(f: StudioFeature): Place {
  const c = geometryCentroid(f.geometry);
  const p = f.properties;
  return {
    type: "Feature",
    properties: {
      id: f.id,
      common_name: p.name || f.id,
      osm_name: p.name || "",
      aliases: p.aliases ?? [],
      category: p.category ?? (f.kind === "building" ? "facility" : "other"),
      levels: f.kind === "building" ? (p.levels ?? null) : null,
      status: p.verification.toUpperCase(),
      needs_review: p.verification === "provisional",
      review_note: p.description ?? null,
      description: p.description ?? null,
      photograph: p.photograph ?? null,
      photos: Array.isArray(p.photos) ? (p.photos as string[]) : undefined,
      searchable: p.verification !== "rejected",
      centroid_lng: c[0],
      centroid_lat: c[1],
      height_est_m: f.kind === "building" ? (getGeoSyncService()?.effectiveHeight(f).heightM ?? (typeof p.height_m === "number" ? p.height_m : null)) : null,
      height_source: f.kind === "building" ? (getGeoSyncService()?.effectiveHeight(f).source ?? undefined) : undefined,
      has_model: f.kind === "building" ? buildingModelStore.has(f.id) : false,
      sources: ["Map Studio"],
      updated_at: f.updated_at,
    },
    geometry: f.geometry as Place["geometry"],
  };
}
/* --- authoritative-store upserts (shared by legacy merge + geo-sync adapters) --- */
function upsertPlaceFromStudio(f: StudioFeature): void {
  const pl = studioFeatureToPlace(f);
  const idx = places.findIndex((x) => x.properties.id === f.id);
  if (idx >= 0) places[idx] = pl; else places.push(pl);
}
function upsertSurveyPathFromStudio(f: StudioFeature): boolean {
  const coords = (f.geometry.coordinates as [number, number][] | undefined) ?? [];
  if (coords.length < 2) return false;
  const existing = surveyPaths.find((x) => x.id === f.id);
  const rec: SurveyPath = {
    id: f.id,
    name: f.properties.name || f.id,
    notes: f.properties.description ?? "",
    status: f.properties.verification,
    points: coords,
    collected_at: existing?.collected_at ?? f.updated_at,
    updated_at: f.updated_at,
  };
  if (existing) surveyPaths[surveyPaths.indexOf(existing)] = rec; else surveyPaths.push(rec);
  return true;
}
function removePlaceById(id: string): boolean {
  const idx = places.findIndex((x) => x.properties.id === id);
  if (idx < 0) return false;
  places.splice(idx, 1);
  return true;
}
function removeSurveyPathById(id: string): boolean {
  const idx = surveyPaths.findIndex((x) => x.id === id);
  if (idx < 0) return false;
  surveyPaths.splice(idx, 1);
  return true;
}
function refreshPlacesSource(): void {
  const src = map.getSource("places") as maplibregl.GeoJSONSource | undefined;
  src?.setData({ type: "FeatureCollection", features: places } as maplibregl.GeoJSONSourceSpecification["data"]);
}
function refreshSearchSurfaces(): void {
  buildChipCategories();
  renderChips();
  refreshPlaceDatalists();
  renderQuickAccess();
}
function refreshPathsSurfaces(): void {
  saveSurveyPaths();
  refreshSurveyPathLayer();
}
function anchorPointsFromPlaces(): [number, number][] {
  return [...places, ...surveyAsPlaces()].map((p) => [p.properties.centroid_lng, p.properties.centroid_lat] as [number, number]);
}
function mergeStudioIntoMain(features: StudioFeature[]): { placesChanged: number; pathsChanged: number } {
  let placesChanged = 0;
  let pathsChanged = 0;
  for (const f of features) {
    if (f.kind === "place" || f.kind === "building") {
      upsertPlaceFromStudio(f);
      placesChanged++;
    } else if (upsertSurveyPathFromStudio(f)) {
      pathsChanged++;
    }
  }
  if (placesChanged > 0) {
    refreshPlacesSource();
    refreshSearchSurfaces();
  }
  if (pathsChanged > 0) refreshPathsSurfaces();
  // Automatic registration: rebuilt from the authoritative published set on
  // every load/merge, so routing-graph membership and sync statuses survive
  // restarts with no manual registration anywhere.
  try { registerFeaturesWithGeoSync(features); } catch { /* geo-sync module is optional */ }
  updateCounts();
  document.dispatchEvent(new CustomEvent("unilorin:studio-published", { detail: { placesChanged, pathsChanged } }));
  return { placesChanged, pathsChanged };
}
/* ========================================================================
   GEO-SYNC INTEGRATION — automatic registration & synchronization.
   The geo-sync module (auto-discovered, see modules/geo-sync) owns the
   taxonomy, routing graph and sync registry; this block registers the
   host system adapters and runs the publish pipeline:
   edit → draft autosave → validate → publish → authoritative snapshot →
   per-feature jobs (map layers, search index, 3D, routing graph, backend)
   with per-feature status, retry and a synchronization log. No feature
   ever needs manual registration in main.ts or anywhere else.
   ======================================================================== */
const GEO_SYNC_KEY = "unilorin-geo-sync-v1";
let geoSyncAdaptersRegistered = false;
let publishedSnapshotCache: StudioFeature[] | null = null;
function getGeoSyncService(): GeographicSyncRegistry | undefined {
  const reg = (window as Window & { __UNILORIN_MODULES__?: { services: { get<T>(name: string): T | undefined } } }).__UNILORIN_MODULES__;
  return reg?.services.get<GeographicSyncRegistry>("geographic-sync");
}
function loadPublishedSnapshot(): StudioFeature[] {
  if (publishedSnapshotCache) return publishedSnapshotCache;
  try {
    const raw = localStorage.getItem(STUDIO_PUBLISHED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    publishedSnapshotCache = Array.isArray(parsed)
      ? (parsed as StudioFeature[]).filter((f) => f && typeof f.id === "string" && typeof f.kind === "string" && !!f.geometry)
      : [];
  } catch { publishedSnapshotCache = []; }
  return publishedSnapshotCache;
}
function storePublishedSnapshot(features: StudioFeature[]): void {
  publishedSnapshotCache = features;
  try { localStorage.setItem(STUDIO_PUBLISHED_KEY, JSON.stringify(features)); } catch { /* storage full — in-memory snapshot still authoritative this session */ }
}
function publishedIdSet(): Set<string> {
  return new Set(loadPublishedSnapshot().map((f) => f.id));
}
function persistGeoSync(svc?: GeographicSyncRegistry): void {
  const s = svc ?? getGeoSyncService();
  if (!s) return;
  try { localStorage.setItem(GEO_SYNC_KEY, JSON.stringify(s.snapshot())); } catch { /* optional */ }
}
function studioFeatureToServer(f: StudioFeature): unknown {
  return { id: f.id, kind: f.kind, geometry: f.geometry, properties: f.properties, source: f.source, osmWayId: f.osmWayId };
}
function ensureGeoSyncSystems(): GeographicSyncRegistry | undefined {
  const svc = getGeoSyncService();
  if (!svc) return undefined;
  if (geoSyncAdaptersRegistered) return svc;
  geoSyncAdaptersRegistered = true;
  try {
    const raw = localStorage.getItem(GEO_SYNC_KEY);
    if (raw) svc.restore(JSON.parse(raw) as Parameters<GeographicSyncRegistry["restore"]>[0]);
  } catch { /* fresh sync state */ }
  const adapters: GeoSystemAdapter[] = [
    {
      id: "authoritative-store",
      label: "Authoritative dataset",
      appliesTo: () => true,
      sync: async (f) => ({
        ok: loadPublishedSnapshot().some((x) => x.id === f.id),
        message: "In the authoritative published snapshot (stable ID, upsert-only)",
      }),
      remove: async () => ({ ok: true, message: "Removed from the authoritative snapshot" }),
    },
    {
      id: "map-layers",
      label: "Map layers",
      appliesTo: () => true,
      sync: async (f) => {
        const sf = f as StudioFeature;
        if (sf.kind === "place" || sf.kind === "building") {
          upsertPlaceFromStudio(sf);
          refreshPlacesSource();
          return { ok: true, message: "On the main map (places layer)" };
        }
        if (!upsertSurveyPathFromStudio(sf)) return { ok: false, message: "Line needs at least 2 points" };
        refreshPathsSurfaces();
        return { ok: true, message: "On the main map (paths layer)" };
      },
      remove: async (f) => {
        if (f.kind === "place" || f.kind === "building") { removePlaceById(f.id); refreshPlacesSource(); }
        else { removeSurveyPathById(f.id); refreshPathsSurfaces(); }
        return { ok: true, message: "Removed from map layers" };
      },
    },
    {
      id: "search-index",
      label: "Search index",
      appliesTo: (_f, c) => c.searchable,
      sync: async (f) => {
        const pl = places.find((x) => x.properties.id === f.id);
        if (!pl) throw new Error("Feature is missing from the places dataset that feeds search");
        if (!pl.properties.common_name || !Number.isFinite(pl.properties.centroid_lng) || !Number.isFinite(pl.properties.centroid_lat)) {
          throw new Error("Feature lacks the name/location needed for search indexing");
        }
        refreshSearchSurfaces();
        return { ok: true, message: "Findable via global search (name, aliases, category, location)" };
      },
      remove: async () => { refreshSearchSurfaces(); return { ok: true, message: "Removed from the search index" }; },
    },
    {
      id: "buildings-3d",
      label: "3D rendering",
      appliesTo: (f) => f.kind === "building",
      sync: async (f) => {
        const pl = places.find((x) => x.properties.id === f.id);
        if (!pl) return { ok: true, skipped: true, message: "No place record yet — will extrude from the places layer" };
        const eff = svc.effectiveHeight(f);
        pl.properties.height_est_m = eff.heightM;
        pl.properties.height_source = eff.source;
        refreshPlacesSource();
        return { ok: true, message: `3D extrusion height ${eff.heightM} m (${eff.source})` };
      },
      remove: async () => ({ ok: true, skipped: true, message: "3D follows the places layer" }),
    },
    {
      id: "routing-graph",
      label: "Routing graph",
      appliesTo: (f) => f.kind === "road" || f.kind === "path",
      sync: async (f, ctx) => {
        const seg = svc.segmentFromFeature(f);
        if (!seg) return { ok: false, message: "Segment geometry is not a valid line" };
        svc.routingGraph.upsertSegment(seg);
        const rep = svc.routingGraph.reportFor(f.id);
        if (rep.routableFoot || rep.routableCar) {
          ctx.registry.markRouterRebuildNeeded();
          return { ok: true, message: `Routable in the validated graph (component of ${rep.componentSize} segment(s)); OSRM rebuild pack needed for live routing` };
        }
        return { ok: true, needsReview: true, message: "Excluded from the routing graph — disconnected (needs an endpoint within 20 m of another segment or 25 m of a place)" };
      },
      remove: async (f, ctx) => {
        const rep = svc.routingGraph.reportFor(f.id);
        svc.routingGraph.removeSegment(f.id);
        if (rep.routableFoot || rep.routableCar) ctx.registry.markRouterRebuildNeeded();
        return { ok: true, message: "Removed from the routing graph" };
      },
    },
    {
      id: "backend",
      label: "Backend API",
      appliesTo: () => true,
      sync: async (f) => {
        if (!STUDIO_API_URL) return { ok: true, skipped: true, message: "Backend not configured (local mode)" };
        if (!serverUser) return { ok: true, skipped: true, message: "Sign-in required for backend sync" };
        const res = await studioApiFetch("/api/studio/features/bulk", { method: "POST", body: JSON.stringify({ features: [studioFeatureToServer(f as StudioFeature)] }) });
        if (!res.ok) throw new Error(`Backend sync failed (HTTP ${res.status})`);
        return { ok: true, message: "Synced to the backend database" };
      },
      remove: async (f) => {
        if (!STUDIO_API_URL) return { ok: true, skipped: true, message: "Backend not configured (local mode)" };
        if (!serverUser) return { ok: true, skipped: true, message: "Sign-in required for backend sync" };
        const res = await studioApiFetch(`/api/studio/features/${encodeURIComponent(f.id)}`, { method: "DELETE" });
        if (!res.ok && res.status !== 404) throw new Error(`Backend delete failed (HTTP ${res.status})`);
        return { ok: true, message: "Deleted from the backend database" };
      },
    },
  ];
  for (const adapter of adapters) {
    try { svc.registerSystem(adapter); } catch (err) { console.warn("geo-sync adapter registration failed:", err); }
  }
  svc.subscribe(() => { persistGeoSync(svc); renderStudioSyncPanel(); });
  renderStudioSyncPanel();
  return svc;
}
function registerFeaturesWithGeoSync(features: StudioFeature[]): void {
  const svc = ensureGeoSyncSystems();
  if (!svc) return;
  svc.routingGraph.setAnchors([
    ...anchorPointsFromPlaces(),
    ...features.filter((f) => f.kind === "place" || f.kind === "building").map((f) => geometryCentroid(f.geometry)),
  ]);
  for (const f of features) {
    const seg = svc.segmentFromFeature(f);
    if (seg) svc.routingGraph.upsertSegment(seg);
  }
  for (const f of features) {
    const isLine = f.kind === "road" || f.kind === "path";
    const rep = isLine ? svc.routingGraph.reportFor(f.id) : null;
    svc.registerExisting(f, { needsReview: isLine && !!rep && !rep.routableFoot && !rep.routableCar });
  }
  persistGeoSync(svc);
}
function geoAnchorsForPublish(): [number, number][] {
  return [
    ...anchorPointsFromPlaces(),
    ...studioFeatures.filter((f) => f.kind === "place" || f.kind === "building").map((f) => geometryCentroid(f.geometry)),
  ];
}
async function runStudioPublishPipeline(): Promise<void> {
  const svc = ensureGeoSyncSystems();
  if (!svc) {
    // Module unavailable: legacy merge keeps the app fully functional.
    storePublishedSnapshot(studioFeatures);
    const res = mergeStudioIntoMain(studioFeatures);
    toast(`Published locally. ${res.placesChanged} place(s)/building(s) and ${res.pathsChanged} road(s)/path(s) synced (geo-sync module unavailable).`);
    return;
  }
  const msgs = validateStudioFeatures();
  const schemaErrors = new Map<string, string[]>();
  for (const f of studioFeatures) {
    const r = svc.validateSchema(f);
    if (r.errors.length > 0) schemaErrors.set(f.id, r.errors);
  }
  const errors = msgs.filter((m) => m.level === "error");
  if (errors.length > 0 || schemaErrors.size > 0) {
    for (const [fid, errs] of schemaErrors) {
      const f = studioFeatures.find((x) => x.id === fid);
      if (f) svc.markStatus(f, "failed", `Validation: ${errs.join("; ")}`);
    }
    for (const m of errors) {
      if (m.featureId && !schemaErrors.has(m.featureId)) {
        const f = studioFeatures.find((x) => x.id === m.featureId);
        if (f) svc.markStatus(f, "failed", `Validation: ${m.text}`);
      }
    }
    persistGeoSync(svc);
    renderStudioSyncPanel();
    renderFeatureList();
    renderValidation(msgs);
    setStudioPanel("validation");
    showModal({
      title: "Fix validation errors first",
      icon: "warn",
      body: `${errors.length + schemaErrors.size} validation problem(s) must be fixed before publishing. Affected features are marked Failed in the Synchronization panel.`,
      actions: [{ label: "Review validation", kind: "primary" }],
    });
    return;
  }
  pushStudioVersion("Before publish");
  const prev = loadPublishedSnapshot();
  const prevById = new Map(prev.map((f) => [f.id, f]));
  const curById = new Map(studioFeatures.map((f) => [f.id, f]));
  const removed = prev.filter((f) => !curById.has(f.id));
  const changed = studioFeatures.filter((f) => {
    const p = prevById.get(f.id);
    return !p || svc.contentHash(p) !== svc.contentHash(f);
  });
  // Authoritative snapshot first — upsert-by-stable-ID, so re-publishing or
  // retrying can never duplicate a record.
  storePublishedSnapshot(studioFeatures);
  svc.beginValidation(studioFeatures);
  svc.routingGraph.setAnchors(geoAnchorsForPublish());
  for (const f of removed) await svc.removeFeature(f);
  let synced = 0;
  let needsReview = 0;
  let failed = 0;
  for (const f of changed) {
    const rec = await svc.syncFeature(f);
    if (rec.status === "synchronized") synced++;
    else if (rec.status === "needs-review") needsReview++;
    else failed++;
  }
  refreshPlacesSource();
  refreshSearchSurfaces();
  refreshPathsSurfaces();
  pushStudioVersion("Published");
  studioAudit("publish", `${synced} synchronized, ${needsReview} needs review, ${failed} failed, ${removed.length} removed, ${studioFeatures.length - changed.length} unchanged`);
  document.dispatchEvent(new CustomEvent("unilorin:studio-published", {
    detail: { placesChanged: changed.filter((f) => f.kind === "place" || f.kind === "building").length, pathsChanged: changed.filter((f) => f.kind === "road" || f.kind === "path").length },
  }));
  if (API_URL && serverUser && changed.some((f) => svc.getRecord(f.id)?.systems.some((s) => s.system === "backend" && s.ok && !s.skipped))) {
    const pub = await studioApiFetch("/api/studio/publish", { method: "POST", body: JSON.stringify({ label: "Published from Studio" }) }).catch(() => null);
    if (!pub?.ok) svc.addLog("warn", "Backend publish snapshot failed — per-feature backend sync already ran; retry from the Synchronization panel.");
  }
  persistGeoSync(svc);
  renderStudioVersions();
  renderStudioSyncPanel();
  renderFeatureList();
  setStudioPanel("sync");
  updateStudioChangeCounts();
  const rebuildNote = svc.routerRebuildNeeded ? " Router rebuild pack needed before live OSRM routing uses new roads/paths." : "";
  toast(`Publish complete: ${synced} synchronized${needsReview ? `, ${needsReview} needs review` : ""}${failed ? `, ${failed} FAILED (see Synchronization panel)` : ""}${removed.length ? `, ${removed.length} removed` : ""}.${rebuildNote}`);
}
async function retryFailedStudioSyncs(): Promise<void> {
  const svc = ensureGeoSyncSystems();
  if (!svc) return;
  const targets = studioFeatures.filter((f) => {
    const r = svc.getRecord(f.id);
    return r && (r.status === "failed" || r.status === "needs-review");
  });
  if (targets.length === 0) { toast("Nothing is marked failed or needs-review."); return; }
  svc.routingGraph.setAnchors(geoAnchorsForPublish());
  let ok = 0;
  let still = 0;
  for (const f of targets) {
    const rec = await svc.retryFeature(f);
    if (rec.status === "synchronized") ok++;
    else still++;
  }
  refreshPlacesSource();
  refreshSearchSurfaces();
  refreshPathsSurfaces();
  persistGeoSync(svc);
  renderStudioSyncPanel();
  renderFeatureList();
  toast(`Retry complete: ${ok} synchronized, ${still} still need attention (see the Synchronization panel).`);
}
function renderStudioSyncPanel(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioSync");
  if (!host) return;
  const svc = getGeoSyncService();
  const summaryEl = host.querySelector<HTMLElement>("#studioSyncSummary");
  const logEl = host.querySelector<HTMLElement>("#studioSyncLog");
  const retryBtn = host.querySelector<HTMLButtonElement>("#studioSyncRetryBtn");
  const packBtn = host.querySelector<HTMLButtonElement>("#studioSyncPackBtn");
  if (!svc) {
    if (summaryEl) summaryEl.textContent = "Geo-sync module unavailable — publishing uses the legacy local merge.";
    return;
  }
  const sum = svc.summary();
  if (summaryEl) {
    summaryEl.textContent = `${loadPublishedSnapshot().length} published · ${sum.byStatus.synchronized} synchronized · ${sum.byStatus["needs-review"]} needs review · ${sum.byStatus.failed} failed · routing graph: ${sum.routing.routableFoot} routable foot segment(s) of ${sum.routing.segments} registered${sum.routerRebuildNeeded ? " · OSRM rebuild needed" : ""}`;
  }
  if (retryBtn) retryBtn.disabled = sum.failedIds.length === 0 && sum.needsReviewIds.length === 0;
  if (packBtn) packBtn.hidden = !sum.routerRebuildNeeded;
  if (logEl) {
    logEl.replaceChildren();
    for (const entry of svc.log.slice(-8).reverse()) {
      logEl.appendChild(mk("div", `studio-sync__row studio-sync__row--${entry.level}`, entry.text));
    }
  }
}
studioEl.querySelector<HTMLButtonElement>("#studioSyncRetryBtn")?.addEventListener("click", () => { void retryFailedStudioSyncs(); });
studioEl.querySelector<HTMLButtonElement>("#studioSyncPackBtn")?.addEventListener("click", async () => {
  await exportRouterRebuildPack();
  const svc = getGeoSyncService();
  svc?.clearRouterRebuildNeeded();
  persistGeoSync(svc);
  renderStudioSyncPanel();
});
ensureGeoSyncSystems();

function publishStudio(): void {
  if (studioRole === "viewer") { toast("Viewer role cannot publish. Switch to Editor/Reviewer/Administrator."); return; }
  const msgs = validateStudioFeatures();
  const errors = msgs.filter((m) => m.level === "error");
  const warnings = msgs.filter((m) => m.level === "warning");
  if (errors.length > 0) {
    renderValidation(msgs);
    setStudioPanel("validation");
    showModal({
      title: "Fix validation errors first",
      icon: "warn",
      body: `${errors.length} error(s) must be fixed before publishing:\n\n${errors.slice(0, 5).map((m) => "• " + m.text).join("\n")}`,
      actions: [{ label: "Review validation", kind: "primary" }],
    });
    return;
  }
  const counts = (["place", "building", "road", "path"] as StudioKind[]).map((k) => `${studioFeatures.filter((f) => f.kind === k).length} ${KIND_LABELS[k].toLowerCase()}`).join(" · ");
  const diff = computeChangesetDiff();
  const fmtNames = (names: string[]): string => (names.length ? `: ${names.slice(0, 4).join(", ")}${names.length > 4 ? ` and ${names.length - 4} more` : ""}` : "");
  const diffText = `\n\nChanges vs the published dataset: +${diff.addedNames.length} new${fmtNames(diff.addedNames)}, ~${diff.updatedNames.length} updated${fmtNames(diff.updatedNames)}, −${diff.removedNames.length} removed${fmtNames(diff.removedNames)}.`;
  if (!appSettings.studioPublishConfirm) { void runStudioPublishPipeline(); return; }
  showModal({
    title: "Publish to UNILORIN Maps?",
    body: `This runs the automatic registration pipeline for the current Studio dataset (${counts}): each changed feature is validated, stored in the authoritative dataset by its stable ID, then synchronized to the systems its category depends on — map layers, global search, 3D buildings and the validated routing graph (plus the backend when signed in). Deleted features are removed everywhere; unchanged features are skipped.${diffText}${warnings.length ? `\n\n${warnings.length} connectivity/duplicate warning(s) — disconnected segments will show on the map but are excluded from routing (marked Needs review) until connected.` : ""}\n\nPer-feature status and a sync log appear in the Synchronization panel. A version snapshot is saved first so you can roll back.`,
    actions: [{ label: "Publish", onClick: () => { void runStudioPublishPipeline(); } }],
  });
}
studioPublishBtn?.addEventListener("click", publishStudio);
function downloadTextFile(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function exportStudioGeoJSON(): void {
  const fc = {
    type: "FeatureCollection",
    name: "unilorin_studio",
    features: studioFeatures.map((f) => ({
      type: "Feature",
      id: f.id,
      properties: { ...f.properties, kind: f.kind, source: f.source, osm_way_id: f.osmWayId ?? null, updated_at: f.updated_at },
      geometry: f.geometry,
    })),
  };
  downloadTextFile(`unilorin_studio_${new Date().toISOString().slice(0, 10)}.geojson`, JSON.stringify(fc, null, 1), "application/geo+json");
  studioAudit("export", `${studioFeatures.length} features`);
  toast(`Exported ${studioFeatures.length} features as GeoJSON.`);
}
studioEl.querySelector<HTMLButtonElement>("#studioExportBtn")?.addEventListener("click", exportStudioGeoJSON);
const studioImportInput = studioEl.querySelector<HTMLInputElement>("#studioImportInput");
studioEl.querySelector<HTMLButtonElement>("#studioImportBtn")?.addEventListener("click", () => studioImportInput?.click());
studioImportInput?.addEventListener("change", async () => {
  const file = studioImportInput.files?.[0];
  studioImportInput.value = "";
  if (!file || denyIfViewer()) return;
  try {
    const data: unknown = JSON.parse(await file.text());
    const feats = (data as { features?: unknown[] }).features;
    if (!Array.isArray(feats)) throw new Error("Expected a GeoJSON FeatureCollection.");
    pushUndoSnapshot("Import GeoJSON");
    let added = 0;
    let skipped = 0;
    for (const raw of feats) {
      if (typeof raw !== "object" || raw === null) { skipped++; continue; }
      const fe = raw as { id?: unknown; properties?: Record<string, unknown>; geometry?: { type?: string; coordinates?: unknown } };
      if (!fe.geometry?.type || fe.geometry.coordinates === undefined) { skipped++; continue; }
      const props = fe.properties ?? {};
      const kindRaw = typeof props.kind === "string" ? props.kind : "";
      const kind: StudioKind = kindRaw === "road" || kindRaw === "path" || kindRaw === "building" || kindRaw === "place"
        ? kindRaw
        : fe.geometry.type === "Polygon" || fe.geometry.type === "MultiPolygon" ? "building"
        : fe.geometry.type === "LineString" ? "path" : "place";
      const fid = typeof fe.id === "string" && fe.id ? fe.id : typeof props.id === "string" && props.id ? props.id : newStudioId(kind);
      if (studioFeatures.some((x) => x.id === fid)) { skipped++; continue; }
      studioFeatures.push({
        id: fid,
        kind,
        geometry: fe.geometry as StudioFeature["geometry"],
        properties: {
          name: typeof props.name === "string" ? props.name : typeof props.common_name === "string" ? props.common_name : "",
          category: typeof props.category === "string" ? props.category : undefined,
          description: typeof props.description === "string" ? props.description : typeof props.notes === "string" ? props.notes : undefined,
          photograph: typeof props.photograph === "string" ? props.photograph : undefined,
          verification: validSurveyStatus(props.verification ?? props.verification_status ?? props.status),
        },
        source: "import",
        updated_at: new Date().toISOString(),
      });
      added++;
    }
    commitStudioChange();
    studioAudit("import", `${added} added, ${skipped} skipped`);
    toast(`Imported ${added} features; skipped ${skipped} duplicates/invalid.`);
  } catch (err) {
    toast(err instanceof Error ? `Import failed: ${err.message}` : "Import failed: could not read that file.");
  }
});
async function loadOsmRoadsIntoStudio(): Promise<void> {
  if (denyIfViewer()) return;
  toast("Fetching OSM roads for the campus bbox…");
  try {
    const res = await fetch(`https://api.openstreetmap.org/api/0.6/map?bbox=${OSM_BBOX}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = new DOMParser().parseFromString(await res.text(), "text/xml");
    if (doc.querySelector("parsererror")) throw new Error("Unreadable OSM data.");
    const nodeCoords = new Map<string, [number, number]>();
    for (const node of Array.from(doc.getElementsByTagName("node"))) {
      const lat = Number(node.getAttribute("lat")), lon = Number(node.getAttribute("lon"));
      if (Number.isFinite(lat) && Number.isFinite(lon) && node.getAttribute("id")) nodeCoords.set(node.getAttribute("id")!, [lon, lat]);
    }
    pushUndoSnapshot("Load OSM roads");
    let added = 0;
    for (const way of Array.from(doc.getElementsByTagName("way"))) {
      const tags: Record<string, string> = {};
      for (const tag of Array.from(way.getElementsByTagName("tag"))) {
        const k = tag.getAttribute("k"), v = tag.getAttribute("v");
        if (k && v !== null) tags[k] = v;
      }
      if (!tags.highway) continue;
      const refs = Array.from(way.getElementsByTagName("nd")).map((nd) => nd.getAttribute("ref") ?? "").filter(Boolean);
      const pts = refs.map((r) => nodeCoords.get(r)).filter((c): c is [number, number] => Boolean(c));
      if (pts.length < 2) continue;
      const osmId = Number(way.getAttribute("id"));
      if (studioFeatures.some((f) => f.osmWayId === osmId)) continue;
      const isPath = ["footway", "path", "pedestrian", "steps", "corridor", "crossing", "cycleway"].includes(tags.highway);
      studioFeatures.push({
        id: `osm-way-${osmId}`,
        kind: isPath ? "path" : "road",
        geometry: { type: "LineString", coordinates: pts },
        properties: {
          name: tags.name ?? "",
          road_type: tags.highway,
          surface: tags.surface,
          oneway: tags.oneway,
          pedestrian: tags.foot,
          vehicle: tags.motor_vehicle,
          verification: "submitted",
        },
        source: "OpenStreetMap",
        osmWayId: osmId,
        updated_at: way.getAttribute("timestamp") ?? new Date().toISOString(),
      });
      added++;
    }
    commitStudioChange();
    studioAudit("import-osm-roads", `${added} ways`);
    toast(`Loaded ${added} OSM roads/paths for editing.`);
  } catch {
    toast("Could not load OSM roads. Check your connection and try again.");
  }
}
studioEl.querySelector<HTMLButtonElement>("#studioLoadOsmRoadsBtn")?.addEventListener("click", () => void loadOsmRoadsIntoStudio());
async function exportRouterRebuildPack(): Promise<void> {
  toast("Preparing router rebuild pack from the latest OSM extract…");
  try {
    const res = await fetch(`https://api.openstreetmap.org/api/0.6/map?bbox=${OSM_BBOX}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = new DOMParser().parseFromString(await res.text(), "text/xml");
    if (doc.querySelector("parsererror")) throw new Error("Unreadable OSM data.");
    const root = doc.getElementsByTagName("osm")[0];
    if (!root) throw new Error("No OSM data returned.");
    interface OsmNodeInfo { id: string; pt: [number, number]; el: Element }
    const existingNodes: OsmNodeInfo[] = [];
    for (const node of Array.from(doc.getElementsByTagName("node"))) {
      const lat = Number(node.getAttribute("lat")), lon = Number(node.getAttribute("lon"));
      const id = node.getAttribute("id") ?? "";
      if (Number.isFinite(lat) && Number.isFinite(lon) && id) existingNodes.push({ id, pt: [lon, lat], el: node });
    }
    const firstWay = doc.getElementsByTagName("way")[0] ?? null;
    let nextId = -100001;
    const nodeIdFor = (pt: [number, number]): string => {
      let best: OsmNodeInfo | null = null;
      let bestD = 15;
      for (const n of existingNodes) {
        const d = haversineM(pt, n.pt);
        if (d < bestD) { bestD = d; best = n; }
      }
      if (best) return best.id;
      const id = String(nextId--);
      const el = doc.createElement("node");
      el.setAttribute("id", id);
      el.setAttribute("lat", pt[1].toFixed(7));
      el.setAttribute("lon", pt[0].toFixed(7));
      if (firstWay?.parentNode === root) root.insertBefore(el, firstWay); else root.appendChild(el);
      existingNodes.push({ id, pt, el });
      return id;
    };
    const roadFeatures = loadPublishedSnapshot().filter((f) => f.kind === "road" || f.kind === "path");
    for (const f of roadFeatures) {
      const coords = (f.geometry.coordinates as [number, number][] | undefined) ?? [];
      if (coords.length < 2) continue;
      if (f.osmWayId) {
        for (const way of Array.from(doc.getElementsByTagName("way"))) {
          if (Number(way.getAttribute("id")) === f.osmWayId) way.parentNode?.removeChild(way);
        }
      }
      const way = doc.createElement("way");
      way.setAttribute("id", String(nextId--));
      const tag = (k: string, v: string | undefined) => {
        if (!v) return;
        const t = doc.createElement("tag");
        t.setAttribute("k", k);
        t.setAttribute("v", v);
        way.appendChild(t);
      };
      tag("name", f.properties.name || undefined);
      const highway = f.kind === "path"
        ? (["footway", "path", "pedestrian", "steps", "corridor", "crossing"].includes(f.properties.road_type ?? "") ? f.properties.road_type : "footway")
        : (f.properties.road_type || "residential");
      tag("highway", highway);
      tag("surface", f.properties.surface);
      tag("oneway", f.properties.oneway);
      tag("foot", f.properties.pedestrian ?? (f.kind === "path" ? "yes" : undefined));
      tag("motor_vehicle", f.properties.vehicle ?? (f.kind === "road" ? "yes" : "no"));
      for (const pt of coords) {
        const nd = doc.createElement("nd");
        nd.setAttribute("ref", nodeIdFor(pt));
        way.appendChild(nd);
      }
      root.appendChild(way);
    }
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(doc)}`;
    downloadTextFile("ilorin-studio.osm", xml, "application/xml");
    const script = [
      "# UNILORIN Maps — rebuild local OSRM routers from ilorin-studio.osm",
      "# Place this script and ilorin-studio.osm in the same folder, then run it in PowerShell.",
      "$ErrorActionPreference = 'Stop'",
      "$src = Join-Path $PSScriptRoot 'ilorin-studio.osm'",
      "$data = Join-Path $env:USERPROFILE 'osrm-data'",
      "Copy-Item -Force $src (Join-Path $data 'foot\\ilorin.osm')",
      "Copy-Item -Force $src (Join-Path $data 'car\\ilorin.osm')",
      "docker rm -f osrm-foot osrm-car 2>$null | Out-Null",
      "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-extract -p /opt/foot.lua /data/ilorin.osm",
      "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-partition /data/ilorin.osrm",
      "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-customize /data/ilorin.osrm",
      "docker run -d --restart unless-stopped --name osrm-foot -p 5001:5000 -v \"${data}/foot:/data\" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm",
      "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-extract -p /opt/car.lua /data/ilorin.osm",
      "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-partition /data/ilorin.osrm",
      "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-customize /data/ilorin.osrm",
      "docker run -d --restart unless-stopped --name osrm-car -p 5000:5000 -v \"${data}/car:/data\" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm",
      "Write-Host 'Routers rebuilt. Test: curl.exe \"http://localhost:5001/route/v1/foot/4.6718,8.4799;4.672456,8.483268?overview=false\"'",
      "",
    ].join("\n");
    downloadTextFile("rebuild-router.ps1", script, "text/plain");
    studioAudit("router-pack", `${roadFeatures.length} roads/paths exported`);
    toast("Downloaded ilorin-studio.osm + rebuild-router.ps1. Run the script in PowerShell to rebuild your local routers with the published network.");
  } catch {
    toast("Could not build the router pack. Check your connection and try again.");
  }
}
studioEl.querySelector<HTMLButtonElement>("#studioRouterBtn")?.addEventListener("click", async () => {
  await exportRouterRebuildPack();
  const svc = getGeoSyncService();
  svc?.clearRouterRebuildNeeded();
  persistGeoSync(svc);
  renderStudioSyncPanel();
});
function renderStudioVersions(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioVersions");
  if (!host) return;
  host.replaceChildren();
  const versions = loadStudioVersions();
  if (versions.length === 0) {
    host.innerHTML = `<div class="studio__hint">No published versions yet. Publishing snapshots the full dataset here for rollback.</div>`;
    return;
  }
  const isAdmin = studioRole === "administrator";
  for (const v of versions) {
    const row = mk("div", "studio-version-row");
    const label = mk("div", "studio-version__main");
    label.append(
      mk("div", "", `${v.label} · ${v.features.length} features`),
      mk("div", "saved-place__category", `${v.at.slice(0, 16).replace("T", " ")} · by ${v.author}`)
    );
    const rb = mk("button", "button button--secondary button--small", "Roll back");
    rb.type = "button";
    rb.disabled = !isAdmin;
    rb.title = isAdmin ? "Restore this version into the draft (publish again to sync the app)" : "Rollback requires the Administrator role";
    rb.addEventListener("click", () => {
      showModal({
        title: "Roll back draft?",
        icon: "warn",
        body: `Restore the draft to "${v.label}" (${v.at.slice(0, 16).replace("T", " ")} · ${v.features.length} features)? Unsaved draft changes will be replaced. Publish afterwards to sync the main app.`,
        actions: [{ label: "Roll back", onClick: () => {
          pushUndoSnapshot("Roll back draft");
          studioFeatures = JSON.parse(JSON.stringify(v.features)) as StudioFeature[];
          selectedStudioId = null;
          commitStudioChange();
          studioAudit("rollback", v.id);
          toast("Draft rolled back. Publish to sync the main app.");
        } }],
      });
    });
    row.append(label, rb);
    host.appendChild(row);
  }
}
function renderStudioAudit(): void {
  const host = studioEl.querySelector<HTMLElement>("#studioAudit");
  if (!host) return;
  host.replaceChildren();
  let list: StudioAudit[] = [];
  try {
    const raw = localStorage.getItem(STUDIO_AUDIT_KEY);
    list = raw ? (JSON.parse(raw) as StudioAudit[]) : [];
  } catch { list = []; }
  if (list.length === 0) {
    host.innerHTML = `<div class="studio__hint">No recorded actions yet.</div>`;
    return;
  }
  for (const a of list.slice(0, 10)) {
    host.appendChild(mk("div", "studio-audit-row", `${a.at.slice(0, 16).replace("T", " ")} · ${a.actor} · ${a.action} ${a.detail}`));
  }
}
function studioNeedsGuard(): boolean {
  return studioOpenFlag && (studioInspectorDirty || draftPoints.length > 0);
}
function clickInspectorSave(): void {
  studioInspectorHost?.querySelector<HTMLButtonElement>(".button--primary")?.click();
}
function confirmStudioDiscard(opts: { title: string; body: string; saveLabel?: string; leaveLabel: string; onProceed: () => void }): void {
  const actions: ModalAction[] = [];
  if (studioInspectorDirty && opts.saveLabel) {
    actions.push({ label: opts.saveLabel, kind: "primary", onClick: () => { clickInspectorSave(); opts.onProceed(); } });
  }
  actions.push({ label: opts.leaveLabel, kind: "danger", onClick: opts.onProceed });
  showModal({ title: opts.title, icon: "warn", body: opts.body, actions });
}
function confirmStudioLeave(onLeave: () => void): void {
  const parts: string[] = [];
  if (studioInspectorDirty) parts.push("unsaved inspector edits");
  if (draftPoints.length > 0) parts.push(`an unfinished drawing (${draftPoints.length} point${draftPoints.length === 1 ? "" : "s"})`);
  confirmStudioDiscard({
    title: "Unsaved Studio changes",
    body: `You have ${parts.join(" and ")}. Save the feature first, discard the unfinished work, or cancel to keep editing. Leaving Studio always keeps your autosaved feature draft.`,
    saveLabel: "Save feature & leave",
    leaveLabel: draftPoints.length > 0 ? "Discard drawing & leave" : "Leave without saving edits",
    onProceed: onLeave,
  });
}
function requestExitStudio(): void {
  const leave = (): void => {
    exitStudio();
    if (!applyingHistory && currentScreen.type === "view" && currentScreen.view === "studio") historyBackOrFallback();
    else if (!applyingHistory) showView("home");
  };
  if (studioNeedsGuard()) confirmStudioLeave(leave);
  else leave();
}
studioEl.querySelector<HTMLButtonElement>("#studioExitBtn")?.addEventListener("click", () => requestExitStudio());
function enterStudio(): void {
  loadStudioDraft();
  ensureStudioLayers();
  syncBuildingModels(true);
  studioOpenFlag = true;
  document.body.classList.add("studio-open");
  studioEl.hidden = false;
  prevStudioSatellite = isSatellite;
  prevPlacesFilters = capturePlacesFilters();
  applyStudioCategoryFilters();
  if (!studioBgInitialized) {
    studioBgInitialized = true;
    studioBgState.source = isSatellite ? "satellite" : "vector";
  }
  applyStudioBackground(studioBgState.source, studioBgState.opacity);
  map.doubleClickZoom.disable();
  applyStudioRole();
  setStudioTool((["select", "place", "building", "road", "path", "edit", "delete", "hole"] as const).includes(appSettings.studioDefaultTool as never) ? (appSettings.studioDefaultTool as typeof studioTool) : "select");
  refreshStudioLayers();
  renderFeatureList();
  renderInspector();
  renderStudioVersions();
  renderStudioAudit();
  renderStudioHistory();
  updateStudioSelInfo();
  studioEl.classList.remove("studio--side-hidden");
  studioSidebarToggle?.setAttribute("aria-expanded", "true");
  setStudioPanel("background");
  updateStudioScalebar();
  updateStudioChangeCounts();
  updateStudioMeasure();
  const zoomEl = studioEl.querySelector<HTMLElement>("#studioZoom");
  if (zoomEl) zoomEl.textContent = `Zoom ${map.getZoom().toFixed(1)}`;
  renderStudioAuth();
  if (API_URL && serverToken) {
    // Validate the saved session: if the account/token is gone, clear it so
    // the sign-in form comes back instead of being stuck in a dead session.
    void studioApiFetch("/api/auth/me").then((r) => {
      if (!r.ok) {
        serverToken = null;
        serverUser = null;
        try { localStorage.removeItem(STUDIO_TOKEN_KEY); localStorage.removeItem(STUDIO_USER_KEY); } catch { /* optional */ }
        if (studioRoleSelect) studioRoleSelect.disabled = false;
        resetAccessState();
        renderStudioAuth();
      }
    }).catch(() => undefined);
  }
  requestAnimationFrame(() => syncStudioHeaderHeight());
  window.setTimeout(syncStudioHeaderHeight, 400);
  void pullStudioFromServer();
  if (studioDraftStatus && !localStorage.getItem(STUDIO_DRAFT_KEY)) persistStudioDraft();
  toast("Map Studio: pick a tool on the left, click the map to draw. Publish syncs the main app.");
}
function exitStudio(): void {
  studioOpenFlag = false;
  document.body.classList.remove("studio-open");
  studioEl.hidden = true;
  closeBuildingEditor();
  cancelStudioPreview();
  freehandCapturing = false;
  closeStudioContextMenu();
  snapGuideMarker?.remove();
  snapGuideMarker = null;
  selectedStudioIds = [];
  selectedStudioId = null;
  selectedVertex = null;
  studioSplitPending = null;
  continueTargetId = null;
  holeTargetId = null;
  if (prevPlacesFilters) restorePlacesFilters(prevPlacesFilters);
  prevPlacesFilters = null;
  if (prevStudioSatellite !== null && prevStudioSatellite !== isSatellite) setBasemap(prevStudioSatellite);
  prevStudioSatellite = null;
  draftPoints = [];
  clearDraftVisuals();
  for (const m of vertexMarkers) m.remove();
  vertexMarkers = [];
  map.doubleClickZoom.enable();
  map.getCanvas().style.cursor = "";
  persistStudioDraft();
}
function mergePublishedStudioOnLoad(): void {
  try {
    const raw = localStorage.getItem(STUDIO_PUBLISHED_KEY);
    if (!raw) return;
    const feats = JSON.parse(raw) as unknown;
    if (Array.isArray(feats) && feats.length > 0) mergeStudioIntoMain(feats as StudioFeature[]);
  } catch { /* published snapshot is optional */ }
}

/* ========================================================================
   SETTINGS CONTROL CENTRE — sectioned, searchable, profiled settings UI.
   Every control binds to AppSettings (persisted) and applies to the real
   map / navigation / studio / location / performance systems.
   ======================================================================== */
type SettingsSectionId = "general" | "map" | "navigation" | "studio" | "integrations" | "geoservices" | "data" | "location" | "performance" | "privacy" | "personalization" | "developer" | "about";
const SETTINGS_SECTIONS: Array<{ id: SettingsSectionId; label: string; desc: string; keywords: string }> = [
  { id: "general", label: "General", desc: "Theme, units, landing page, profiles & backup", keywords: "theme dark light units landing language profile backup" },
  { id: "map", label: "Map & Display", desc: "Styles, 3D, terrain, labels, zoom, imagery", keywords: "map display 3d terrain labels zoom satellite rotation opacity coordinates" },
  { id: "navigation", label: "Navigation", desc: "Travel mode, rerouting, voice, arrival, history", keywords: "navigation route walk drive voice reroute arrival directions" },
  { id: "studio", label: "Map Studio", desc: "Editing tools, snapping, autosave, publishing", keywords: "studio editor draw snap autosave undo publish vertices" },
  { id: "integrations", label: "App Integrations", desc: "Google Account, Discord, Esri, Microsoft", keywords: "integrations google account discord esri microsoft oauth connect drive calendar photos" },
  { id: "geoservices", label: "Open Geospatial Services", desc: "Photon, Overpass, OSRM, Valhalla, Elevation health & endpoints", keywords: "geospatial open photon overpass osrm valhalla elevation geocoding routing opentopodata osm services endpoint health" },
  { id: "data", label: "Data Management", desc: "Datasets, import/export, cache, health of data stores", keywords: "data import export backup cache dataset storage geojson" },
  { id: "location", label: "Location", desc: "GPS accuracy, follow mode, location history", keywords: "location gps follow accuracy history permission" },
  { id: "performance", label: "Performance", desc: "3D quality, bandwidth, battery, diagnostics", keywords: "performance 3d quality bandwidth battery labels cache" },
  { id: "privacy", label: "Privacy & Security", desc: "History controls, connected apps, local data", keywords: "privacy security history cache revoke personal data sessions" },
  { id: "personalization", label: "Personalization", desc: "Accent, density, sidebar, animations", keywords: "personalization accent density sidebar animation appearance" },
  { id: "developer", label: "Developer", desc: "Health monitor, diagnostics, flags, error logs", keywords: "developer diagnostics health backend database modules flags debug errors" },
  { id: "about", label: "About", desc: "Version, data sources, attribution", keywords: "about version attribution credits esri openstreetmap" },
];
let scSection: SettingsSectionId = "general";
let scIntegrationDetail: string | null = null;
const settingsCentre = document.createElement("section");
settingsCentre.className = "settings-centre";
settingsCentre.hidden = true;
settingsCentre.setAttribute("aria-label", "Settings");
settingsCentre.innerHTML = `
  <header class="sc-header">
    <button type="button" class="button button--secondary button--small" id="scBackBtn">← Back</button>
    <div class="sc-header__titles">
      <div class="sc-title">Settings</div>
      <div class="sc-breadcrumb" id="scBreadcrumb">Settings / General</div>
    </div>
    <input type="search" id="scSearch" class="form-field sc-search" placeholder="Search settings… (Ctrl+K)" aria-label="Search settings">
  </header>
  <div class="sc-body">
    <nav class="sc-nav" id="scNav" aria-label="Settings sections"></nav>
    <div class="sc-content" id="scContent"></div>
  </div>`;
document.body.appendChild(settingsCentre);
const scNavEl = settingsCentre.querySelector<HTMLElement>("#scNav");
const scContentEl = settingsCentre.querySelector<HTMLElement>("#scContent");
const scSearchEl = settingsCentre.querySelector<HTMLInputElement>("#scSearch");
const scBreadcrumbEl = settingsCentre.querySelector<HTMLElement>("#scBreadcrumb");
settingsCentre.querySelector<HTMLButtonElement>("#scBackBtn")?.addEventListener("click", () => {
  if (scIntegrationDetail) { scIntegrationDetail = null; renderScContent(); return; }
  if (document.body.classList.contains("sc-detail-open")) { document.body.classList.remove("sc-detail-open"); return; }
  closeSettingsUI();
});
scSearchEl?.addEventListener("input", () => renderScNav());
scSearchEl?.addEventListener("keydown", (e) => { if (e.key === "Enter") { const first = scNavEl?.querySelector<HTMLButtonElement>(".sc-nav__item"); first?.click(); } });
function openSettingsCentre(section: SettingsSectionId = "general"): void {
  scSection = section;
  scIntegrationDetail = null;
  settingsCentre.hidden = false;
  settingsButton.setAttribute("aria-expanded", "true");
  document.body.classList.remove("sc-detail-open");
  renderScNav();
  renderScContent();
}
function renderScNav(): void {
  if (!scNavEl) return;
  scNavEl.replaceChildren();
  const q = (scSearchEl?.value ?? "").trim().toLowerCase();
  for (const s of SETTINGS_SECTIONS) {
    if (q && !(s.label.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q) || s.keywords.includes(q))) continue;
    const b = document.createElement("button");
    b.type = "button";
    b.className = `sc-nav__item${s.id === scSection && !scIntegrationDetail ? " sc-nav__item--active" : ""}`;
    b.textContent = s.label;
    b.addEventListener("click", () => {
      scSection = s.id;
      scIntegrationDetail = null;
      document.body.classList.add("sc-detail-open");
      renderScNav();
      renderScContent();
    });
    scNavEl.appendChild(b);
  }
  if (q && scNavEl.children.length === 0) scNavEl.appendChild(mk("div", "studio__hint", "No matching sections."));
}
function scHead(title: string, desc: string): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "sc-head";
  const t = document.createElement("div");
  t.className = "sc-head__title";
  t.textContent = title;
  const d = document.createElement("div");
  d.className = "sc-head__desc";
  d.textContent = desc;
  wrap.append(t, d);
  return wrap;
}
function scRow(title: string, desc: string, control: HTMLElement): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "sc-row";
  const text = document.createElement("div");
  text.className = "sc-row__text";
  const t = document.createElement("div");
  t.className = "sc-row__title";
  t.textContent = title;
  const d = document.createElement("div");
  d.className = "sc-row__desc";
  d.textContent = desc;
  text.append(t, d);
  row.append(text, control);
  return row;
}
function scToggleRow(title: string, desc: string, get: () => boolean, set: (v: boolean) => void): HTMLLabelElement {
  const row = document.createElement("label");
  row.className = "sc-row sc-row--toggle";
  const text = document.createElement("div");
  text.className = "sc-row__text";
  const t = document.createElement("div");
  t.className = "sc-row__title";
  t.textContent = title;
  const d = document.createElement("div");
  d.className = "sc-row__desc";
  d.textContent = desc;
  text.append(t, d);
  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = get();
  input.setAttribute("aria-label", title);
  input.addEventListener("change", () => set(input.checked));
  row.append(text, input);
  return row;
}
function scSelectRow<T extends string>(title: string, desc: string, options: Array<{ value: T; label: string }>, get: () => T, set: (v: T) => void): HTMLDivElement {
  const sel = document.createElement("select");
  sel.className = "form-field sc-select";
  sel.setAttribute("aria-label", title);
  for (const o of options) {
    const opt = document.createElement("option");
    opt.value = o.value;
    opt.textContent = o.label;
    sel.appendChild(opt);
  }
  sel.value = get();
  sel.addEventListener("change", () => set(sel.value as T));
  return scRow(title, desc, sel);
}
function scRangeRow(title: string, desc: string, min: number, max: number, step: number, get: () => number, set: (v: number) => void, fmt?: (v: number) => string): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "sc-range";
  const input = document.createElement("input");
  input.type = "range";
  input.min = String(min); input.max = String(max); input.step = String(step);
  input.value = String(get());
  input.setAttribute("aria-label", title);
  const val = document.createElement("span");
  val.className = "sc-range__val";
  val.textContent = fmt ? fmt(get()) : String(get());
  input.addEventListener("input", () => {
    const v = Number(input.value);
    val.textContent = fmt ? fmt(v) : String(v);
    set(v);
  });
  wrap.append(input, val);
  return scRow(title, desc, wrap);
}
function scButton(title: string, label: string, kind: "primary" | "secondary", onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `button button--${kind} button--small`;
  b.textContent = label;
  b.title = title;
  b.addEventListener("click", onClick);
  return b;
}
function scResetRow(label: string, keys: Array<keyof AppSettings>, extra?: () => void): HTMLDivElement {
  const wrap = document.createElement("div");
  wrap.className = "sc-row sc-row--reset";
  const text = document.createElement("div");
  text.className = "sc-row__text";
  const t = document.createElement("div");
  t.className = "sc-row__title";
  t.textContent = label;
  text.appendChild(t);
  const btn = scButton(label, "Reset section", "secondary", () => {
    showModal({
      title: "Reset section?",
      icon: "warn",
      body: `Reset ${label} to its defaults? This only affects these settings, not your places or drafts.`,
      actions: [{ label: "Reset", onClick: () => { resetSettingsSection(keys); extra?.(); renderScContent(); toast(`${label} reset to defaults.`); } }],
    });
  });
  wrap.append(text, btn);
  return wrap;
}
function setMapBooleanPref(key: "footprints" | "placeLabels" | "surveyPins" | "buildings3d" | "terrain" | "reducedDetail", value: boolean): void {
  if (key === "footprints") { footprintsVisible = value; mapPreferences.footprints = value; }
  else mapPreferences[key] = value;
  if (key === "terrain") setTerrain(value);
  if (key === "reducedDetail") map.setMaxZoom(value ? 17 : 19);
  if (key === "placeLabels") {
    setLayerGroupVisibility(["places-labels"], value);
    setLayerGroupVisibility(["survey-labels"], value && mapPreferences.surveyPins);
  }
  if (key === "surveyPins") {
    setLayerGroupVisibility(["survey-points"], value);
    setLayerGroupVisibility(["survey-labels"], value && mapPreferences.placeLabels);
  }
  applyFootprintVisibility();
  saveMapPreferences();
  syncModeButtons();
  syncLayerBar();
}
function renderScGeneral(host: HTMLElement): void {
  host.appendChild(scHead("General", "Core preferences for UNILORIN Maps. Changes save automatically."));
  host.appendChild(scSelectRow("Theme", "Dark, light, or follow your device setting.", [
    { value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "system", label: "System" },
  ], () => appSettings.theme, (v) => updateSetting("theme", v)));
  host.appendChild(scSelectRow("Distance units", "Used in search distances, routes and place details.", [
    { value: "metric", label: "Kilometres / metres" }, { value: "imperial", label: "Miles / feet" },
  ], () => appSettings.units, (v) => updateSetting("units", v)));
  host.appendChild(scSelectRow("Landing page", "Where the app opens on start (applies on next reload).", [
    { value: "home", label: "Home (map)" }, { value: "search", label: "Search" }, { value: "places", label: "Places" },
  ], () => appSettings.landingPage, (v) => updateSetting("landingPage", v)));
  const langSel = document.createElement("select");
  langSel.className = "form-field sc-select";
  langSel.disabled = true;
  langSel.innerHTML = `<option value="en">English</option>`;
  langSel.title = "Additional languages are not available yet";
  host.appendChild(scRow("Language", "English is currently the only supported interface language.", langSel));
  const profileSel = document.createElement("select");
  profileSel.className = "form-field sc-select";
  profileSel.setAttribute("aria-label", "Settings profile");
  const profileNames = [...Object.keys(BUILTIN_PROFILES), ...loadCustomProfiles().map((p) => p.name)];
  for (const name of profileNames) {
    const o = document.createElement("option");
    o.value = name;
    o.textContent = name;
    profileSel.appendChild(o);
  }
  const applyBtn = scButton("Apply profile", "Apply", "primary", () => {
    const name = profileSel.value;
    const patch = BUILTIN_PROFILES[name] ?? loadCustomProfiles().find((p) => p.name === name)?.settings;
    if (!patch) { toast("Profile not found."); return; }
    applySettingsProfile(patch);
    if (name === "Navigation") { dirMode = appSettings.navPreferredMode; }
    renderScContent();
    toast(`Profile "${name}" applied.`);
  });
  const profileWrap = document.createElement("div");
  profileWrap.className = "sc-inline";
  profileWrap.append(profileSel, applyBtn);
  host.appendChild(scRow("Configuration profile", "Switch a bundle of settings at once (Navigation / Surveying / Low Performance / Developer).", profileWrap));
  const saveProfileBtn = scButton("Save custom profile", "Save current as profile…", "secondary", () => {
    const name = window.prompt("Profile name (unique):", "My profile")?.trim();
    if (!name) return;
    const list = loadCustomProfiles().filter((p) => p.name !== name);
    list.push({ name, settings: { ...appSettings } });
    saveCustomProfiles(list);
    toast(`Profile "${name}" saved.`);
    renderScContent();
  });
  host.appendChild(scRow("Custom profiles", "Snapshot the current settings under your own name.", saveProfileBtn));
  const backupWrap = document.createElement("div");
  backupWrap.className = "sc-inline";
  backupWrap.append(
    scButton("Export settings backup", "Export backup", "secondary", exportSettingsBackup),
    scButton("Import settings backup", "Import backup", "secondary", () => settingsBackupInput?.click()),
  );
  host.appendChild(scRow("Settings backup", "Download/import your preferences as JSON. Secrets and tokens are never included.", backupWrap));
  host.appendChild(scResetRow("General", ["theme", "units", "landingPage", "language"]));
}
const settingsBackupInput = document.createElement("input");
settingsBackupInput.type = "file";
settingsBackupInput.accept = ".json,application/json";
settingsBackupInput.hidden = true;
settingsBackupInput.addEventListener("change", async () => {
  const file = settingsBackupInput.files?.[0];
  settingsBackupInput.value = "";
  if (!file) return;
  try {
    const data = JSON.parse(await file.text()) as { settings?: Partial<AppSettings>; profiles?: SettingsProfile[] };
    if (!data.settings || typeof data.settings !== "object") throw new Error("No settings found in that file.");
    const allowed = Object.keys(DEFAULT_SETTINGS) as Array<keyof AppSettings>;
    const patch: Partial<AppSettings> = {};
    for (const k of allowed) if (k in data.settings) (patch as Record<string, unknown>)[k] = (data.settings as Record<string, unknown>)[k];
    applySettingsProfile(patch);
    if (Array.isArray(data.profiles)) saveCustomProfiles(data.profiles);
    renderScContent();
    toast("Settings backup imported.");
  } catch (err) {
    toast(err instanceof Error ? `Import failed: ${err.message}` : "Import failed: invalid backup file.");
  }
});
document.body.appendChild(settingsBackupInput);
function exportSettingsBackup(): void {
  const payload = JSON.stringify({ app: "unilorin-maps", version: 1, exportedAt: new Date().toISOString(), settings: appSettings, profiles: loadCustomProfiles() }, null, 1);
  downloadTextFile(`unilorin-settings-${new Date().toISOString().slice(0, 10)}.json`, payload, "application/json");
  toast("Settings backup downloaded (no secrets included).");
}
function renderScMap(host: HTMLElement): void {
  host.appendChild(scHead("Map & Display", "Everything here drives the live MapLibre renderer immediately."));
  host.appendChild(scToggleRow("3D buildings", "Extruded building geometry (Overture/OSM footprints + named places).", () => mapPreferences.buildings3d && !mapPreferences.reducedDetail, (v) => { setMapBooleanPref("buildings3d", v); if (v && !isSatellite) map.easeTo({ pitch: 55, duration: 500 }); }));
  host.appendChild(scToggleRow("Terrain elevation", "DEM terrain shading from AWS Terrain Tiles (separate from imagery).", () => mapPreferences.terrain, (v) => setMapBooleanPref("terrain", v)));
  host.appendChild(scToggleRow("Building footprints", "Flat footprint fills under the 3D extrusions.", () => footprintsVisible, (v) => setMapBooleanPref("footprints", v)));
  host.appendChild(scToggleRow("Place labels", "Name labels for campus places.", () => mapPreferences.placeLabels, (v) => setMapBooleanPref("placeLabels", v)));
  host.appendChild(scToggleRow("Survey pins", "Your contributed/saved places layer.", () => mapPreferences.surveyPins, (v) => setMapBooleanPref("surveyPins", v)));
  host.appendChild(scToggleRow("Reduced-detail mode", "Caps zoom at 17 and disables 3D extrusions for weaker devices.", () => mapPreferences.reducedDetail, (v) => setMapBooleanPref("reducedDetail", v)));
  host.appendChild(scRangeRow("Default zoom", "Applied now and used as the opening zoom.", 12, 19, 0.5, () => appSettings.defaultZoom, (v) => { updateSetting("defaultZoom", v); map.setZoom(v); }, (v) => v.toFixed(1)));
  host.appendChild(scRangeRow("Default tilt", "Opening pitch in degrees (0 = top-down, 75 = oblique).", 0, 75, 1, () => appSettings.defaultPitch, (v) => { updateSetting("defaultPitch", v); map.easeTo({ pitch: v, duration: 400 }); }, (v) => `${Math.round(v)}°`));
  host.appendChild(scRangeRow("Imagery opacity", "Satellite imagery transparency (Esri layer).", 0.2, 1, 0.05, () => appSettings.imageryOpacity, (v) => updateSetting("imageryOpacity", v), (v) => `${Math.round(v * 100)}%`));
  host.appendChild(scSelectRow("Coordinates", "Status-bar coordinate format.", [
    { value: "decimal", label: "Decimal degrees" }, { value: "dms", label: "Degrees · minutes · seconds" },
  ], () => appSettings.coordinateDisplay, (v) => { updateSetting("coordinateDisplay", v); updateStatusBar(); }));
  host.appendChild(scToggleRow("Map rotation", "Allow rotating the map (right-drag / trackpad).", () => appSettings.rotationEnabled, (v) => updateSetting("rotationEnabled", v)));
  const modeWrap = document.createElement("div");
  modeWrap.className = "sc-inline";
  modeWrap.append(
    scButton("Street map", "Map", "secondary", () => roadButton.click()),
    scButton("Satellite imagery (Esri)", "Satellite", "secondary", () => satelliteButton.click()),
    scButton("Terrain", "Terrain", "secondary", () => terrainButton.click()),
    scButton("3D buildings", "3D", "primary", () => threeDButton.click()),
  );
  host.appendChild(scRow("Base style", "Switch the live basemap now (MapLibre styles + Esri imagery + DEM terrain).", modeWrap));
  host.appendChild(scResetRow("Map & Display", ["defaultZoom", "defaultPitch", "imageryOpacity", "coordinateDisplay", "rotationEnabled"], () => {
    mapPreferences.buildings3d = true; mapPreferences.terrain = false; mapPreferences.footprints = false;
    mapPreferences.placeLabels = true; mapPreferences.surveyPins = true; mapPreferences.reducedDetail = false;
    footprintsVisible = false;
    map.setMaxZoom(19);
    setTerrain(false);
    applyFootprintVisibility();
    setLayerGroupVisibility(["places-labels"], true);
    setLayerGroupVisibility(["survey-labels"], true);
    setLayerGroupVisibility(["survey-points"], true);
    saveMapPreferences();
    syncModeButtons();
    syncLayerBar();
  }));
}
function renderScNavigation(host: HTMLElement): void {
  host.appendChild(scHead("Navigation", "Internal routing only — OSRM over OpenStreetMap data, rendered on this map."));
  host.appendChild(scSelectRow("Preferred travel mode", "Default for new directions (you can still switch per-route).", [
    { value: "foot", label: "Walking" }, { value: "car", label: "Driving" },
  ], () => appSettings.navPreferredMode, (v) => {
    updateSetting("navPreferredMode", v);
    dirMode = v;
    for (const [m, btn] of Object.entries(modeButtons)) btn.classList.toggle("segmented__btn--active", m === v);
  }));
  host.appendChild(scToggleRow("Route alternatives", "Ask the routing engine for alternatives when available.", () => appSettings.navAlternatives, (v) => updateSetting("navAlternatives", v)));
  host.appendChild(scToggleRow("Automatic rerouting", "Recalculate when live GPS drifts more than 50 m off-route.", () => appSettings.navAutoReroute, (v) => updateSetting("navAutoReroute", v)));
  host.appendChild(scToggleRow("Voice guidance", "Speak turn instructions aloud during live navigation (device TTS).", () => appSettings.navVoice, (v) => { updateSetting("navVoice", v); lastSpokenInstruction = ""; }));
  host.appendChild(scRangeRow("Route line weight", "Thickness of the active route line on the map.", 2, 10, 1, () => appSettings.navRouteWidth, (v) => updateSetting("navRouteWidth", v)));
  host.appendChild(scRangeRow("Arrival radius", "Distance from destination that counts as arrived.", 10, 150, 5, () => appSettings.navArrivalRadiusM, (v) => updateSetting("navArrivalRadiusM", v), (v) => `${Math.round(v)} m`));
  host.appendChild(scSelectRow("Default starting point", "Used when directions open without a chosen start.", [
    { value: "campus", label: "Campus centre" }, { value: "gps", label: "My location (GPS)" },
  ], () => appSettings.navDefaultStart, (v) => updateSetting("navDefaultStart", v)));
  const history = loadNavHistory();
  const histWrap = document.createElement("div");
  histWrap.className = "sc-inline";
  histWrap.appendChild(scButton("Clear navigation history", "Clear history", "secondary", () => {
    try { localStorage.removeItem(NAV_HISTORY_KEY); } catch { /* optional */ }
    renderScContent();
    toast("Navigation history cleared.");
  }));
  const histBox = document.createElement("div");
  histBox.className = "sc-history";
  if (history.length === 0) histBox.textContent = "No completed navigations recorded yet.";
  else for (const h of history.slice(0, 6)) histBox.appendChild(mk("div", "saved-place__category", `${h.dest} · ${fmtRouteDistance(h.distanceM)} · ${h.at.slice(0, 10)}`));
  const histRow = scRow("Navigation history", appSettings.privacySaveNavHistory ? "Completed trips are recorded on this device." : "Recording is off (Privacy settings).", histWrap);
  histRow.appendChild(histBox);
  host.appendChild(histRow);
  host.appendChild(scResetRow("Navigation", ["navPreferredMode", "navAlternatives", "navAutoReroute", "navVoice", "navRouteWidth", "navArrivalRadiusM", "navDefaultStart"]));
}
function renderScStudio(host: HTMLElement): void {
  host.appendChild(scHead("Map Studio", "Defaults for the integrated editor. Changes apply to the live editing session."));
  host.appendChild(scSelectRow("Default tool", "Tool active when Studio opens.", [
    { value: "select", label: "Select" }, { value: "place", label: "Place" }, { value: "building", label: "Building" },
    { value: "road", label: "Road" }, { value: "path", label: "Footpath" }, { value: "edit", label: "Edit vertices" }, { value: "delete", label: "Delete" },
  ], () => appSettings.studioDefaultTool, (v) => updateSetting("studioDefaultTool", v)));
  host.appendChild(scToggleRow("Vertex snapping", "Snap new points to nearby vertices and segments while drawing.", () => appSettings.studioSnap, (v) => updateSetting("studioSnap", v)));
  host.appendChild(scRangeRow("Snap tolerance", "How close (in screen pixels) a click must be to snap.", 4, 40, 1, () => appSettings.studioSnapTolerancePx, (v) => updateSetting("studioSnapTolerancePx", v), (v) => `${Math.round(v)} px`));
  host.appendChild(scToggleRow("Autosave drafts", "Persist the Studio draft on every change (localStorage).", () => appSettings.studioAutosave, (v) => updateSetting("studioAutosave", v)));
  host.appendChild(scRangeRow("Undo history limit", "Number of undo steps kept per session.", 10, 200, 10, () => appSettings.studioUndoLimit, (v) => updateSetting("studioUndoLimit", v)));
  host.appendChild(scSelectRow("Coordinate precision", "Decimal places for coordinates in the status bar.", [
    { value: "4", label: "4 (~11 m)" }, { value: "5", label: "5 (~1 m)" }, { value: "6", label: "6 (~0.1 m)" }, { value: "7", label: "7 (~0.01 m)" },
  ], () => String(Math.max(4, Math.min(7, appSettings.studioCoordPrecision))), (v) => updateSetting("studioCoordPrecision", Number(v))));
  host.appendChild(scToggleRow("Publishing confirmation", "Ask before publishing Studio changes to the app.", () => appSettings.studioPublishConfirm, (v) => updateSetting("studioPublishConfirm", v)));
  host.appendChild(scSelectRow("Editor density", "Spacing of Studio panels.", [
    { value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" },
  ], () => appSettings.studioDensity, (v) => updateSetting("studioDensity", v)));
  const openBtn = scButton("Open Map Studio", "Open Map Studio", "primary", () => { closeSettingsUI(); showView("studio"); });
  host.appendChild(scRow("Editor", "Jump straight into the editor.", openBtn));
  host.appendChild(scResetRow("Map Studio", ["studioDefaultTool", "studioSnap", "studioSnapTolerancePx", "studioAutosave", "studioUndoLimit", "studioCoordPrecision", "studioPublishConfirm", "studioDensity"]));
}
/* INTEGRATIONS-UI-BEGIN (replaced/extended in the integrations batch) */

let integrationCatalogCache: { configured: Record<string, boolean>; services: Record<string, string[]>; missingEnv?: Record<string, string[]> } | null = null;
let integrationConnectionsCache: IntegrationConnectionView[] = [];
const networkLog: Array<{ at: string; label: string; status: string }> = [];
function scNetLog(label: string, status: string): void {
  networkLog.unshift({ at: new Date().toISOString(), label, status });
  if (networkLog.length > 30) networkLog.pop();
}
async function fetchIntegrationState(): Promise<void> {
  if (!API_URL || !serverToken) { integrationCatalogCache = null; integrationConnectionsCache = []; return; }
  try {
    const catRes = await apiFetch("/api/integrations/catalog");
    if (catRes.ok) integrationCatalogCache = await catRes.json() as typeof integrationCatalogCache;
    scNetLog("GET /api/integrations/catalog", String(catRes.status));
    const listRes = await apiFetch("/api/integrations");
    if (listRes.ok) {
      const data = await listRes.json() as { connections?: IntegrationConnectionView[] };
      integrationConnectionsCache = data.connections ?? [];
    }
    scNetLog("GET /api/integrations", String(listRes.status));
  } catch { /* offline states rendered by caller */ }
}
function renderIntegrationsSection(host: HTMLElement): void {
  host.appendChild(scHead("App Integrations", "Connect external services securely. UNILORIN Maps always remains its own map — integrations never replace the renderer or navigation."));
  const box = mk("div", "", "");
  box.id = "integrationsBody";
  box.innerHTML = `<div class="studio__hint">Loading provider catalogue…</div>`;
  host.appendChild(box);
  void (async () => {
    await fetchIntegrationState();
    renderIntegrationsCatalog(box);
  })();
}
function renderIntegrationsCatalog(host: HTMLElement): void {
  host.replaceChildren();
  const connected = (p: string, s: string) => integrationConnectionsCache.find((c) => c.provider === p && c.service === s);
  const categories: Array<IntegrationProviderUI["category"]> = ["Accounts and Identity", "Cloud Storage", "Mapping and Geographic Data", "Communication", "Productivity", "Developer Services"];
  for (const category of categories) {
    const inCategory = INTEGRATION_PROVIDERS_UI.filter((p) => p.category === category);
    if (inCategory.length === 0) continue;
    host.appendChild(mk("div", "panel-section-title", category));
    for (const provider of inCategory) {
    const card = document.createElement("div");
    card.className = "integration-card";
    const head = document.createElement("div");
    head.className = "integration-card__head";
    const logo = document.createElement("span");
    logo.className = "integration-card__logo";
    logo.textContent = provider.monogram;
    logo.style.background = provider.color;
    const titles = document.createElement("div");
    titles.className = "integration-card__titles";
    titles.innerHTML = `<div class="integration-card__name"></div><div class="integration-card__desc"></div>`;
    const nm = titles.querySelector(".integration-card__name");
    if (nm) nm.textContent = provider.name;
    const ds = titles.querySelector(".integration-card__desc");
    if (ds) ds.textContent = provider.tagline;
    const statusSvc = provider.services[0];
    const conn = statusSvc ? connected(provider.id, statusSvc.id) : undefined;
    let configured = integrationCatalogCache?.configured?.[provider.id] ?? provider.builtin;
    if (provider.id === "esri") configured = Boolean(import.meta.env.VITE_ARCGIS_KEY);
    const status = integrationStatusOf(provider, conn, configured);
    const pill = document.createElement("span");
    pill.className = `integration-status integration-status--${status.tone}`;
    pill.textContent = status.label;
    head.append(logo, titles, pill);
    card.appendChild(head);
    const caps = document.createElement("div");
    caps.className = "integration-card__caps";
    caps.textContent = provider.services.map((s) => s.label).join(" · ");
    card.appendChild(caps);
    const actions = document.createElement("div");
    actions.className = "integration-card__actions";
    const detailBtn = scButton("Open details", "Configure", "secondary", () => {
      scIntegrationDetail = provider.id;
      document.body.classList.add("sc-detail-open");
      renderScContent();
    });
    actions.appendChild(detailBtn);
    if (!provider.builtin) {
      if (conn) {
        actions.appendChild(scButton("Disconnect", "Disconnect", "secondary", () => void integrationDisconnect(provider.id, statusSvc.id, false)));
      } else {
        const connectBtn = scButton("Connect", "Connect", "primary", () => connectIntegration(provider.id, statusSvc.id));
        if (!configured) connectBtn.disabled = true;
        actions.appendChild(connectBtn);
      }
    } else {
      const testBtn = scButton("Test service", "Test", "secondary", () => void testBuiltinIntegration(provider.id));
      actions.appendChild(testBtn);
    }
    card.appendChild(actions);
    if (conn?.lastOkAt) card.appendChild(mk("div", "studio__hint", `Last successful connection ${conn.lastOkAt.slice(0, 16).replace("T", " ")}${conn.email ? ` · ${conn.email}` : ""}`));
    if (conn?.lastError) card.appendChild(mk("div", "integration-card__error", conn.lastError));
    host.appendChild(card);
    }
  }
  if (!API_URL) host.appendChild(mk("div", "studio__hint", "Backend not configured (VITE_API_URL unset): OAuth providers show as awaiting configuration. Local mode remains fully functional."));
  else if (!serverToken) host.appendChild(mk("div", "studio__hint", "Sign in from the Map Studio header (or register) to connect accounts. Connections are stored per user on the backend; tokens never reach this page's JavaScript storage beyond your session token."));
}
type IntegrationProviderUI = IntegrationProviderDef;
const INTEGRATION_PROVIDERS_UI = INTEGRATION_PROVIDERS;
function integrationStatusOf(provider: IntegrationProviderUI, conn: IntegrationConnectionView | undefined, configured: boolean): { label: string; tone: string } {
  const health = provider.id === "esri" || provider.id === "openstreetmap" || provider.id === "osrm-local" ? loadServiceHealth(provider.id) : undefined;
  const hasAnyGoogle = provider.id === "google" ? integrationConnectionsCache.some((c) => c.provider === "google") : false;
  return deriveProviderStatus(provider, conn, configured, health, hasAnyGoogle);
}
async function connectIntegration(provider: string, service: string): Promise<void> {
  if (!API_URL) { toast("Backend not configured. Set VITE_API_URL (see README) to connect accounts."); return; }
  if (!serverToken) { toast("Sign in first (Map Studio header), then connect."); return; }
  try {
    // A top-level browser redirect cannot send the Authorization header, so
    // mint a one-time handoff code via the authenticated API first.
    const res = await apiFetch(`/api/integrations/${provider}/${service}/handoff`, { method: "POST" });
    const data = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
    if (!res.ok || !data?.url) throw new Error(data?.error || `HTTP ${res.status}`);
    window.location.href = data.url;
  } catch (err) {
    toast(err instanceof Error ? `Could not start connection: ${err.message}` : "Could not start connection. Is the backend running?");
  }
}
async function integrationDisconnect(provider: string, service: string, revoke: boolean): Promise<void> {
  if (!API_URL || !serverToken) return;
  try {
    const res = await apiFetch(`/api/integrations/${provider}/${service}${revoke ? "?revoke=1" : ""}`, { method: "DELETE" });
    scNetLog(`DELETE integration ${provider}/${service}`, String(res.status));
    if (res.ok) toast(revoke ? "Revoked and disconnected." : "Disconnected.");
    else toast("Disconnect failed — backend returned an error.");
  } catch { toast("Disconnect failed — backend unreachable."); }
  await fetchIntegrationState();
  renderScContent();
}
async function testBuiltinIntegration(provider: string): Promise<void> {
  const finish = (ok: boolean, detail: string) => {
    saveServiceHealth(provider, { state: ok ? "ok" : "error", at: new Date().toISOString(), detail });
    toast(detail);
    renderScContent();
  };
  try {
    if (provider === "esri") {
      const key = (import.meta.env.VITE_ARCGIS_KEY as string | undefined) || "";
      if (!key) { finish(false, "Esri: API key missing (VITE_ARCGIS_KEY unset) — awaiting configuration."); return; }
      const url = `https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/14/7804/8404?token=${key}`;
      const r = await fetch(url);
      scNetLog("Esri tile test", String(r.status));
      finish(r.ok, r.ok ? "Esri World Imagery verified (tile HTTP 200)." : `Esri tile HTTP ${r.status} — check the key is valid and this origin is referer-allowed in the Esri dashboard.`);
      return;
    }
    if (provider === "osrm-local") {
      const footBase = (((import.meta.env.VITE_OSRM_FOOT_URL as string | undefined) || "https://routing.openstreetmap.org/routed-foot")).replace(/\/$/, "");
      const r = await fetch(`${footBase}/route/v1/foot/4.6718,8.4799;4.6725,8.4833?overview=false`, { signal: AbortSignal.timeout(8000) });
      scNetLog("OSRM foot ping", String(r.status));
      finish(r.ok, r.ok ? `OSRM routing verified via ${footBase}` : `OSRM ping HTTP ${r.status} at ${footBase}`);
      return;
    }
    const r = await fetch("https://api.openstreetmap.org/api/0.6/capabilities");
    scNetLog("OSM capabilities", String(r.status));
    finish(r.ok, r.ok ? "OpenStreetMap API reachable (public data service — not an account login)." : `OSM test failed (HTTP ${r.status}).`);
  } catch {
    finish(false, "Service test failed — network unreachable.");
  }
}
function renderIntegrationDetail(host: HTMLElement, providerId: string): void {
  const provider = INTEGRATION_PROVIDERS_UI.find((p) => p.id === providerId);
  if (!provider) { host.innerHTML = `<div class="studio__hint">Provider not found.</div>`; return; }
  host.appendChild(scHead(provider.name, provider.tagline));
  host.appendChild(mk("div", "studio__hint", `Authentication: ${provider.authMethod}. Documentation: ${provider.docs}`));
  if (!provider.builtin) {
    const missing = integrationCatalogCache?.missingEnv?.[provider.id] ?? provider.requiredEnv;
    if (missing.length > 0) {
      host.appendChild(mk("div", "integration-card__error", `Missing on server: ${missing.join(", ")}. Set them in the backend environment (see README), restart the API, then connect.`));
    }
  }
  for (const svc of provider.services) {
    const conn = integrationConnectionsCache.find((c) => c.provider === provider.id && c.service === svc.id);
    const configured = integrationCatalogCache?.configured?.[provider.id] ?? provider.builtin;
    const status = integrationStatusOf(provider, conn, configured);
    const card = document.createElement("div");
    card.className = "integration-card";
    const titleRow = document.createElement("div");
    titleRow.className = "integration-card__head";
    const t = document.createElement("div");
    t.className = "integration-card__name";
    t.textContent = svc.label;
    const pill = document.createElement("span");
    pill.className = `integration-status integration-status--${status.tone}`;
    pill.textContent = status.label;
    titleRow.append(t, pill);
    card.appendChild(titleRow);
    card.appendChild(mk("div", "studio__hint", svc.desc));
    if (svc.id === "photos") card.appendChild(mk("div", "integration-card__error", "Google Photos access is restricted: only photos you pick via the Photos Picker can be shared, and broad library scopes require Google verification. Enabling requests the minimum scope; expect Google to limit or deny until verification completes."));
    if (conn) {
      const info = document.createElement("div");
      info.className = "sc-history";
      const parts: string[] = [];
      if (conn.email) parts.push(conn.email);
      if (conn.name) parts.push(conn.name);
      if (conn.lastOkAt) parts.push(`last sync ${conn.lastOkAt.slice(0, 16).replace("T", " ")}`);
      info.textContent = parts.join(" · ") || "Connected";
      card.appendChild(info);
      if (svc.scopes.length > 0) {
        const permBox = document.createElement("div");
        permBox.className = "sc-history";
        for (const scope of svc.scopes) {
          const info = PERMISSION_INFO[scope];
          const granted = conn.scopes.includes(scope) || scope === "openid";
          permBox.appendChild(mk("div", "", `${granted ? "✓" : "○"} ${info?.label ?? scope} — ${info?.desc ?? "Provider permission"}${info?.required ? " (required)" : " (optional)"}${info?.feature ? ` · ${info.feature}` : ""}`));
        }
        card.appendChild(permBox);
      }
      if (conn.lastError) card.appendChild(mk("div", "integration-card__error", conn.lastError));
      const actions = document.createElement("div");
      actions.className = "integration-card__actions";
      if ((provider.id === "google" && (svc.id === "drive" || svc.id === "calendar")) || (provider.id === "microsoft" && svc.id === "onedrive")) {
        actions.appendChild(scButton("Sync now (read-only list; nothing is uploaded or changed)", "Sync now", "primary", () => void syncIntegration(provider.id, svc.id)));
      }
      if (provider.id === "discord") {
        actions.appendChild(scButton("Copy a UNILORIN Maps link to share yourself (the app never posts for you)", "Copy share link", "secondary", () => {
          const link = `${location.origin}${location.pathname}${selectedPlace ? `?place=${encodeURIComponent(selectedPlace.properties.id)}` : ""}`;
          void navigator.clipboard?.writeText(link).then(() => toast("Share link copied — paste it in Discord yourself."));
        }));
      }
      actions.append(
        scButton("Test connection (refreshes token if needed)", "Test", "secondary", () => void testIntegrationConnection(provider.id, svc.id)),
        scButton("Disconnect locally (tokens removed from server)", "Disconnect", "secondary", () => void integrationDisconnect(provider.id, svc.id, false)),
        scButton("Revoke at provider and disconnect", "Revoke + disconnect", "secondary", () => void integrationDisconnect(provider.id, svc.id, true)),
      );
      card.appendChild(actions);
      const lastSync = lastSyncResults[`${provider.id}/${svc.id}`];
      if (lastSync) {
        const syncBox = document.createElement("div");
        syncBox.className = "sc-history";
        syncBox.textContent = `Last sync ${lastSync.at.slice(0, 16).replace("T", " ")} · ${lastSync.count} item(s)${lastSync.names.length ? `: ${lastSync.names.join(", ")}` : ""}`;
        card.appendChild(syncBox);
      }
    } else {
      const actions = document.createElement("div");
      actions.className = "integration-card__actions";
      const btn = scButton(`Connect ${svc.label}`, provider.builtin ? "Test connection" : configured ? "Connect" : "Awaiting configuration", "primary", () => {
        if (provider.builtin) { void testBuiltinIntegration(provider.id); return; }
        connectIntegration(provider.id, svc.id);
      });
      btn.disabled = !configured && !provider.builtin;
      actions.appendChild(btn);
      card.appendChild(actions);
      if (svc.scopes.length) card.appendChild(mk("div", "studio__hint", `Requests only: ${svc.scopes.join(", ")}`));
    }
    host.appendChild(card);
  }
  if (provider.id === "google") {
    host.appendChild(mk("div", "studio__hint", "Connecting Google sign-in does not enable Drive/Calendar/Photos — enable each service above so only its narrow scope is requested. Nothing here connects Google Maps or changes the map renderer."));
  }
}
async function testIntegrationConnection(provider: string, service: string): Promise<void> {
  if (!API_URL || !serverToken) return;
  const res = await apiFetch(`/api/integrations/${provider}/${service}/test`, { method: "POST" }).catch(() => null);
  scNetLog(`POST integration test ${provider}/${service}`, res ? String(res.status) : "network-error");
  toast(res?.ok ? "Connection verified." : "Connection test failed — see status/logs.");
  await fetchIntegrationState();
  renderScContent();
}
const lastSyncResults: Record<string, { count: number; at: string; names: string[] }> = {};
async function syncIntegration(provider: string, service: string): Promise<void> {
  if (!API_URL || !serverToken) return;
  toast("Syncing (read-only)…");
  const res = await apiFetch(`/api/integrations/${provider}/${service}/sync`, { method: "POST" }).catch(() => null);
  scNetLog(`POST integration sync ${provider}/${service}`, res ? String(res.status) : "network-error");
  if (!res?.ok) { toast("Sync failed — see the service card for details."); await fetchIntegrationState(); renderScContent(); return; }
  const data = (await res.json().catch(() => null)) as { count?: number; items?: Array<{ name: string }> } | null;
  const items = data?.items ?? [];
  lastSyncResults[`${provider}/${service}`] = { count: data?.count ?? items.length, at: new Date().toISOString(), names: items.slice(0, 8).map((i) => i.name) };
  toast(`Synced ${lastSyncResults[`${provider}/${service}`].count} item(s) (read-only).`);
  renderScContent();
}
/* INTEGRATIONS-UI-END */

/* ========================================================================
   OPEN GEOSPATIAL SERVICES — Photon geocoding/autocomplete, Overpass
   place discovery, OSRM routing (existing), optional Valhalla, and an
   OpenTopoData-compatible elevation service. All endpoints are
   configurable via build-time env vars so any of them can be self-hosted;
   the app keeps working (campus database first) when a public service is
   unreachable. Google Account OAuth lives in App Integrations and is
   completely separate from this stack.
   ======================================================================== */
const OSM_API_URL = (((import.meta.env.VITE_OSM_API_URL as string | undefined) || "https://api.openstreetmap.org")).replace(/\/$/, "");
const OVERPASS_URL = (((import.meta.env.VITE_OVERPASS_URL as string | undefined) || "https://overpass-api.de/api/interpreter")).replace(/\/$/, "");
const PHOTON_URL = (((import.meta.env.VITE_PHOTON_URL as string | undefined) || "https://photon.komoot.io")).replace(/\/$/, "");
const ELEVATION_URL = (((import.meta.env.VITE_ELEVATION_URL as string | undefined) || "https://api.opentopodata.org/v1/srtm90m")).replace(/\/$/, "");
const VALHALLA_URL = (((import.meta.env.VITE_VALHALLA_URL as string | undefined) || "")).trim().replace(/\/$/, "");
const OSRM_FOOT_DISPLAY = (((import.meta.env.VITE_OSRM_FOOT_URL as string | undefined) || "").trim()) || "https://routing.openstreetmap.org/routed-foot (public demo)";
const OSRM_CAR_DISPLAY = (((import.meta.env.VITE_OSRM_CAR_URL as string | undefined) || "").trim()) || "https://routing.openstreetmap.org/routed-car (public demo)";

/* --- Elevation (OpenTopoData-compatible), cached + throttled --- */
const ELEVATION_CACHE_KEY = "unilorin-elevation-cache-v1";
type ElevationCacheEntry = { elev: number; at: number };
function loadElevationCache(): Record<string, ElevationCacheEntry> {
  try {
    const raw = localStorage.getItem(ELEVATION_CACHE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, ElevationCacheEntry>) : {};
  } catch { return {}; }
}
let elevationChain: Promise<unknown> = Promise.resolve();
let lastElevationFetchAt = 0;
let cachedElevationForPlace: { featureId: string; elev: number } | null = null;
async function fetchElevation(lng: number, lat: number): Promise<number | null> {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  const cache = loadElevationCache();
  const hit = cache[key];
  if (hit && Number.isFinite(hit.elev) && Date.now() - hit.at < 30 * 24 * 60 * 60 * 1000) return hit.elev;
  const task = async (): Promise<number | null> => {
    const waitMs = Math.max(0, 1100 - (Date.now() - lastElevationFetchAt));
    if (waitMs) await new Promise((r) => window.setTimeout(r, waitMs));
    lastElevationFetchAt = Date.now();
    try {
      // Prefer the backend proxy (public OpenTopoData sends no CORS headers);
      // direct upstream fetch only in local mode.
      const url = API_URL ? `${API_URL}/api/geo/elevation?lat=${lat}&lng=${lng}` : `${ELEVATION_URL}?locations=${encodeURIComponent(`${lat},${lng}`)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
      if (!res.ok) return null;
      const data = (await res.json().catch(() => null)) as { elevation?: number | null; results?: Array<{ elevation?: number }> } | null;
      const elev = typeof data?.elevation === "number" ? data.elevation : data?.results?.[0]?.elevation;
      if (typeof elev !== "number" || !Number.isFinite(elev)) return null;
      const store = loadElevationCache();
      store[key] = { elev, at: Date.now() };
      const keys = Object.keys(store).sort((a, b) => (store[b]?.at ?? 0) - (store[a]?.at ?? 0)).slice(0, 200);
      const pruned: Record<string, ElevationCacheEntry> = {};
      for (const k of keys) pruned[k] = store[k]!;
      try { localStorage.setItem(ELEVATION_CACHE_KEY, JSON.stringify(pruned)); } catch { /* cache optional */ }
      return elev;
    } catch { return null; }
  };
  const run = elevationChain.then(task, task);
  elevationChain = run.then(() => null, () => null);
  return run;
}
function loadPlaceElevation(props: PlaceProps): void {
  void fetchElevation(props.centroid_lng, props.centroid_lat).then((elev) => {
    if (elev === null) return;
    if (selectedPlace?.properties.id !== props.id) return;
    cachedElevationForPlace = { featureId: props.id, elev };
    renderInformationExtra();
  });
}

/* --- Photon geocoding / autocomplete (internal results always first) --- */
type PhotonFeatureItem = { name: string; label: string; lng: number; lat: number; osmType?: string; osmId?: string | number; typeLabel: string };
let photonSeq = 0;
let photonTimer: number | undefined;
let photonAbort: AbortController | null = null;
const photonResultCache = new Map<string, { at: number; items: PhotonFeatureItem[] }>();
function photonToPlace(item: PhotonFeatureItem): Place {
  const idPart = item.osmId !== undefined ? `${item.osmType ?? "node"}-${item.osmId}` : `${Math.round(item.lng * 1e5)}-${Math.round(item.lat * 1e5)}`;
  return {
    type: "Feature",
    properties: {
      id: `photon-${idPart}`,
      common_name: item.name,
      osm_name: item.name,
      aliases: [],
      category: "other",
      levels: null,
      status: "EXTERNAL",
      needs_review: false,
      review_note: "External OpenStreetMap feature found via Photon — not part of the verified UNILORIN campus dataset. Campus places always rank above external results.",
      description: item.label,
      photograph: null,
      searchable: false,
      centroid_lng: item.lng,
      centroid_lat: item.lat,
      sources: ["Photon / OpenStreetMap"],
    },
    geometry: { type: "Point", coordinates: [item.lng, item.lat] },
  };
}
function renderPhotonResults(items: PhotonFeatureItem[], center: [number, number]): void {
  if (input.getAttribute("aria-expanded") !== "true") return; // panel dismissed while fetching
  if (!items.length) {
    const li = mk("li", "survey-hint", "No outside-campus matches found on Photon/OpenStreetMap.");
    list.appendChild(li);
    return;
  }
  list.appendChild(mk("li", "search-section-heading", "Outside campus · Photon (OpenStreetMap)"));
  for (const item of items) {
    const pl = photonToPlace(item);
    const li = document.createElement("li");
    li.className = "search-result search-result--external";
    li.setAttribute("role", "option");
    const tile = document.createElement("div");
    tile.className = "search-result__tile";
    tile.style.background = "#64748b";
    tile.textContent = "OSM";
    const mainEl = document.createElement("div");
    mainEl.className = "search-result__main";
    const name = document.createElement("div");
    name.className = "search-result__name";
    name.textContent = item.name;
    const cat = document.createElement("div");
    cat.className = "search-result__category";
    cat.textContent = `External · ${item.label}`;
    mainEl.append(name, cat);
    const dist = document.createElement("div");
    dist.className = "search-result__dist";
    dist.textContent = fmtDistance(haversineM(center, [item.lng, item.lat]));
    li.append(tile, mainEl, dist);
    li.addEventListener("mouseenter", () => hoverMarker.setLngLat([item.lng, item.lat]).addTo(map));
    li.addEventListener("mouseleave", () => hoverMarker.remove());
    li.addEventListener("click", () => selectPlace(pl));
    list.appendChild(li);
  }
}
function schedulePhotonSearch(query: string, center: [number, number], seq: number): void {
  window.clearTimeout(photonTimer);
  photonTimer = window.setTimeout(() => {
    void (async () => {
      const q = query.trim();
      if (q.length < 3 || seq !== photonSeq) return;
      const cacheKey = `${q.toLowerCase()}@${center[1].toFixed(2)},${center[0].toFixed(2)}`;
      const cached = photonResultCache.get(cacheKey);
      if (cached && Date.now() - cached.at < 30 * 60 * 1000) { renderPhotonResults(cached.items, center); return; }
      photonAbort?.abort();
      const ctrl = new AbortController();
      photonAbort = ctrl;
      const timer = window.setTimeout(() => ctrl.abort(), 8000);
      try {
        const url = `${PHOTON_URL}/api/?q=${encodeURIComponent(q)}&lat=${center[1]}&lon=${center[0]}&limit=6&lang=en`;
        const res = await fetch(url, { signal: ctrl.signal });
        if (seq !== photonSeq) return;
        if (res.status === 429) {
          if (input.getAttribute("aria-expanded") === "true") list.appendChild(mk("li", "survey-hint", "Outside-campus search is rate-limited right now — campus results above still work."));
          return;
        }
        if (!res.ok) throw new Error(`Photon: HTTP ${res.status}`);
        const data = (await res.json().catch(() => null)) as { features?: Array<{ geometry?: { coordinates?: [number, number] }; properties?: Record<string, unknown> }> } | null;
        if (seq !== photonSeq) return;
        const items: PhotonFeatureItem[] = [];
        for (const f of data?.features ?? []) {
          const coords = f.geometry?.coordinates;
          if (!coords || !Number.isFinite(coords[0]) || !Number.isFinite(coords[1])) continue;
          const p = f.properties ?? {};
          const name = typeof p.name === "string" && p.name.trim() ? p.name.trim() : null;
          if (!name) continue;
          const labelParts = [p.street, p.city, p.state, p.country].filter((v): v is string => typeof v === "string" && Boolean(v.trim()));
          items.push({
            name,
            label: labelParts.join(", ") || (typeof p.type === "string" ? p.type : "OpenStreetMap feature"),
            lng: coords[0], lat: coords[1],
            osmType: typeof p.osm_type === "string" ? p.osm_type : undefined,
            osmId: typeof p.osm_id === "string" || typeof p.osm_id === "number" ? p.osm_id : undefined,
            typeLabel: typeof p.type === "string" ? p.type : "feature",
          });
        }
        photonResultCache.set(cacheKey, { at: Date.now(), items });
        if (photonResultCache.size > 60) {
          const oldest = [...photonResultCache.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, 20);
          for (const [k] of oldest) photonResultCache.delete(k);
        }
        renderPhotonResults(items, center);
      } catch {
        if (seq !== photonSeq || ctrl.signal.aborted) return;
        if (input.getAttribute("aria-expanded") === "true") list.appendChild(mk("li", "survey-hint", "Outside-campus search unavailable (Photon unreachable) — campus results above still work."));
      } finally {
        window.clearTimeout(timer);
      }
    })();
  }, 350);
}

/* --- Overpass place discovery (external OSM, deduped, labelled) --- */
async function fetchOverpassPlaces(): Promise<Place[]> {
  const [minLng, minLat, maxLng, maxLat] = OSM_BBOX.split(",");
  const bbox = `${minLat},${minLng},${maxLat},${maxLng}`;
  const query = `[out:json][timeout:25];(node["name"](${bbox});way["name"](${bbox}););out center tags 800;`;
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), 45000);
  try {
    const res = await fetch(OVERPASS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `data=${encodeURIComponent(query)}`,
      signal: ctrl.signal,
    });
    if (res.status === 429) throw new Error("Overpass is rate-limiting requests (too many requests)");
    if (!res.ok) throw new Error(`Overpass API: HTTP ${res.status}`);
    const data = (await res.json().catch(() => null)) as { elements?: Array<{ type?: string; id?: number; lat?: number; lon?: number; center?: { lat: number; lon: number }; tags?: Record<string, string> }> } | null;
    if (!Array.isArray(data?.elements)) throw new Error("Overpass returned unreadable data.");
    const out: Place[] = [];
    for (const el of data.elements) {
      const tags = el.tags ?? {};
      const name = tags.name?.trim();
      if (!name || !el.type || el.id === undefined) continue;
      const category = osmCategory(tags, name);
      if (!category) continue;
      const coords: [number, number] | null = el.type === "node" && typeof el.lat === "number" && typeof el.lon === "number"
        ? [el.lon, el.lat]
        : el.center ? [el.center.lon, el.center.lat] : null;
      if (!coords) continue;
      const levelsRaw = Number.parseInt(tags["building:levels"] ?? "", 10);
      const levels = Number.isFinite(levelsRaw) && levelsRaw > 0 ? levelsRaw : null;
      const aliases = ["alt_name", "name:en", "short_name", "official_name"]
        .map((k) => tags[k]?.trim())
        .filter((v): v is string => Boolean(v) && v !== name);
      out.push({
        type: "Feature",
        properties: {
          id: `osm-${el.type}-${el.id}`,
          common_name: name,
          osm_name: tags["name:en"]?.trim() || name,
          aliases: [...new Set(aliases)],
          category,
          levels,
          status: "OSM",
          needs_review: false,
          review_note: null,
          searchable: true,
          centroid_lng: coords[0],
          centroid_lat: coords[1],
          height_est_m: levels ? levels * 3 : null,
          sources: ["OpenStreetMap via Overpass"],
          updated_at: undefined,
        },
        geometry: { type: "Point", coordinates: coords },
      });
    }
    if (!out.length) throw new Error("Overpass returned no named campus places.");
    return out;
  } finally {
    window.clearTimeout(timer);
  }
}
async function fetchOsmPlacesWithFallback(): Promise<Place[]> {
  try {
    return await fetchOverpassPlaces();
  } catch (overpassErr) {
    console.warn("Overpass discovery failed, falling back to OSM API map fetch:", overpassErr);
    return fetchOsmPlaces();
  }
}

/* --- Open Geospatial Services health checks (status only after success) --- */
function geoHealthFinish(id: string, ok: boolean, detail: string): void {
  saveServiceHealth(id, { state: ok ? "ok" : "error", at: new Date().toISOString(), detail });
  toast(detail);
  renderScContent();
}
async function testPhotonService(): Promise<void> {
  try {
    const res = await fetch(`${PHOTON_URL}/api/?q=${encodeURIComponent("University of Ilorin")}&limit=1`, { signal: AbortSignal.timeout(10000) });
    scNetLog("Photon health", String(res.status));
    const data = (await res.json().catch(() => null)) as { features?: unknown[] } | null;
    if (!res.ok || !Array.isArray(data?.features)) throw new Error(`HTTP ${res.status}`);
    geoHealthFinish("photon", true, `Photon verified at ${PHOTON_URL} (${data.features.length} feature(s) returned).`);
  } catch {
    geoHealthFinish("photon", false, "Photon health check failed — endpoint unreachable. Campus search still works offline from the local dataset.");
  }
}
async function testOverpassService(): Promise<void> {
  let osmOk = false;
  let osmDetail = "";
  try {
    const r = await fetch(`${OSM_API_URL}/api/0.6/capabilities`, { signal: AbortSignal.timeout(10000) });
    osmOk = r.ok;
    osmDetail = `OSM API ${r.status}`;
  } catch { osmDetail = "OSM API unreachable"; }
  saveServiceHealth("openstreetmap", { state: osmOk ? "ok" : "error", at: new Date().toISOString(), detail: osmDetail });
  try {
    const statusUrl = OVERPASS_URL.replace(/\/interpreter\/?$/, "/status");
    const res = await fetch(statusUrl, { signal: AbortSignal.timeout(20000) });
    scNetLog("Overpass status", String(res.status));
    const text = await res.text().catch(() => "");
    if (/banned/i.test(text)) {
      geoHealthFinish("overpass", false, `Overpass reports this network is banned from the public instance (${osmDetail}). Self-host Overpass via VITE_OVERPASS_URL — discovery meanwhile falls back to the OSM API map fetch.`);
      return;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    geoHealthFinish("overpass", true, `Overpass verified at ${OVERPASS_URL} (${text.trim().split("\n")[0] || "status OK"}; ${osmDetail}).`);
  } catch (err) {
    geoHealthFinish("overpass", false, `Overpass health check failed at ${OVERPASS_URL} (${err instanceof Error ? err.name : "error"}; ${osmDetail}). Discovery falls back to the OSM API map fetch.`);
  }
}
async function testElevationService(): Promise<void> {
  try {
    const url = API_URL ? `${API_URL}/api/geo/elevation?lat=8.4799&lng=4.6718` : `${ELEVATION_URL}?locations=${encodeURIComponent("8.4799,4.6718")}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    scNetLog("Elevation health", String(res.status));
    const data = (await res.json().catch(() => null)) as { elevation?: number | null; results?: Array<{ elevation?: number }> } | null;
    const elev = typeof data?.elevation === "number" ? data.elevation : data?.results?.[0]?.elevation;
    if (!res.ok || typeof elev !== "number" || !Number.isFinite(elev)) throw new Error(`HTTP ${res.status}`);
    geoHealthFinish("elevation", true, `Elevation service verified via ${API_URL ? "backend proxy" : ELEVATION_URL} (campus centre ≈ ${Math.round(elev)} m).`);
  } catch {
    geoHealthFinish("elevation", false, "Elevation health check failed — endpoint unreachable. Place elevations are simply omitted.");
  }
}
async function testValhallaService(): Promise<void> {
  if (!VALHALLA_URL) {
    saveServiceHealth("valhalla", { state: "error", at: new Date().toISOString(), detail: "Not configured (VITE_VALHALLA_URL unset) — OSRM foot routing is active." });
    toast("Valhalla is not configured (VITE_VALHALLA_URL unset). OSRM foot routing remains the active pedestrian router — nothing was marked connected.");
    renderScContent();
    return;
  }
  try {
    const res = await fetch(`${VALHALLA_URL}/route`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ locations: [{ lat: 8.4799, lon: 4.6718 }, { lat: 8.483268, lon: 4.672456 }], costing: "pedestrian", directions_options: { units: "km" } }),
      signal: AbortSignal.timeout(12000),
    });
    scNetLog("Valhalla pedestrian route test", String(res.status));
    const data = (await res.json().catch(() => null)) as { trip?: { status?: number; length?: number; duration?: number } } | null;
    if (!res.ok || data?.trip?.status !== 0) throw new Error(`HTTP ${res.status}${data?.trip?.status !== undefined ? ` trip status ${data.trip.status}` : ""}`);
    geoHealthFinish("valhalla", true, `Valhalla pedestrian routing verified at ${VALHALLA_URL} (test trip ${data.trip.length ?? "?"} km).`);
  } catch {
    geoHealthFinish("valhalla", false, `Valhalla health check failed at ${VALHALLA_URL}. OSRM foot routing is unaffected.`);
  }
}
function geoServiceStatus(healthId: string, unconfiguredLabel?: string): { label: string; tone: string } {
  if (unconfiguredLabel) return { label: unconfiguredLabel, tone: "muted" };
  const h = loadServiceHealth(healthId);
  if (h.state === "ok") return { label: "Connected", tone: "ok" };
  if (h.state === "error") return { label: "Unavailable", tone: "error" };
  return { label: "Not Tested", tone: "warn" };
}
function renderGeoServicesSection(host: HTMLElement): void {
  host.appendChild(scHead("Open Geospatial Services", "Open, configurable geographic stack — UNILORIN places are always searched first and external results never overwrite surveyed data. Google Account sign-in stays in App Integrations, completely separate."));
  const card = (opts: { name: string; monogram: string; color: string; desc: string; endpoints: string[]; attribution: string; notes: string; status: { label: string; tone: string }; healthId: string; testLabel: string; onTest: () => void }): void => {
    const el = document.createElement("div");
    el.className = "integration-card";
    const head = document.createElement("div");
    head.className = "integration-card__head";
    const logo = document.createElement("span");
    logo.className = "integration-card__logo";
    logo.style.background = opts.color;
    logo.textContent = opts.monogram;
    const titles = document.createElement("div");
    titles.className = "integration-card__titles";
    const nm = document.createElement("div");
    nm.className = "integration-card__name";
    nm.textContent = opts.name;
    const ds = document.createElement("div");
    ds.className = "integration-card__desc";
    ds.textContent = opts.desc;
    titles.append(nm, ds);
    const pill = document.createElement("span");
    pill.className = `integration-status integration-status--${opts.status.tone}`;
    pill.textContent = opts.status.label;
    head.append(logo, titles, pill);
    el.appendChild(head);
    for (const ep of opts.endpoints) {
      const line = document.createElement("div");
      line.className = "sc-history";
      line.textContent = ep;
      el.appendChild(line);
    }
    const attr = document.createElement("div");
    attr.className = "integration-card__caps";
    attr.textContent = `${opts.attribution} · ${opts.notes}`;
    el.appendChild(attr);
    const health = loadServiceHealth(opts.healthId);
    if (health.detail || health.at) {
      const hd = document.createElement("div");
      hd.className = "studio__hint";
      hd.textContent = `Last check: ${health.at ? health.at.slice(0, 16).replace("T", " ") : "—"}${health.detail ? ` · ${health.detail}` : ""}`;
      el.appendChild(hd);
    }
    const actions = document.createElement("div");
    actions.className = "integration-card__actions";
    actions.appendChild(scButton(`Test ${opts.name}`, opts.testLabel, "secondary", opts.onTest));
    el.appendChild(actions);
    host.appendChild(el);
  };
  card({
    name: "OpenStreetMap / Overpass", monogram: "OSM", color: "#7ebc6f",
    desc: "External place discovery and the underlying open map data.",
    endpoints: [`OSM API: ${OSM_API_URL}`, `Overpass: ${OVERPASS_URL}`],
    attribution: "© OpenStreetMap contributors (ODbL)",
    notes: "Overpass discovery is deduped against surveyed places, cached locally for 30 days, and labelled by source; rate-limits fall back to the OSM API map fetch.",
    status: geoServiceStatus("overpass"), healthId: "overpass", testLabel: "Test connection",
    onTest: () => void testOverpassService(),
  });
  card({
    name: "Photon Geocoding", monogram: "Ph", color: "#0891b2",
    desc: "Autocomplete/geocoding for places outside the campus dataset.",
    endpoints: [`Endpoint: ${PHOTON_URL} (VITE_PHOTON_URL)`],
    attribution: "Geocoding © Photon contributors · © OpenStreetMap contributors",
    notes: "Campus results always rank first; Photon results are labelled External, debounced, cached in-session for 30 minutes, and failures never block campus search.",
    status: geoServiceStatus("photon"), healthId: "photon", testLabel: "Test connection",
    onTest: () => void testPhotonService(),
  });
  card({
    name: "OSRM Routing", monogram: "OSRM", color: "#e11d5c",
    desc: "Active navigation engine — walking routes are the priority (foot profile first).",
    endpoints: [`Foot: ${OSRM_FOOT_DISPLAY}`, `Car: ${OSRM_CAR_DISPLAY}`],
    attribution: "Routing © OpenStreetMap contributors · OSRM",
    notes: "Self-hosted instances (VITE_OSRM_FOOT_URL / VITE_OSRM_CAR_URL) are tried first, public demo servers are fallback; alternatives and turn-by-turn steps are supported.",
    status: geoServiceStatus("osrm-local"), healthId: "osrm-local", testLabel: "Test connection",
    onTest: () => void testBuiltinIntegration("osrm-local"),
  });
  card({
    name: "Valhalla Routing", monogram: "Va", color: "#d97706",
    desc: "Optional pedestrian routing alternative — evaluated, not installed by default.",
    endpoints: [VALHALLA_URL ? `Endpoint: ${VALHALLA_URL} (VITE_VALHALLA_URL)` : "Not configured — set VITE_VALHALLA_URL to a self-hosted Valhalla, e.g. http://localhost:8002"],
    attribution: "Routing © OpenStreetMap contributors · Valhalla",
    notes: "Valhalla needs a built tile set for the campus extract before it can route; until then OSRM foot remains the pedestrian router. The test button performs a real pedestrian route request when configured.",
    status: VALHALLA_URL ? geoServiceStatus("valhalla") : geoServiceStatus("valhalla", "Not Configured"),
    healthId: "valhalla", testLabel: "Test connection",
    onTest: () => void testValhallaService(),
  });
  card({
    name: "Elevation Service", monogram: "El", color: "#22a06b",
    desc: "Point elevations (OpenTopoData-compatible DEM service).",
    endpoints: [`Endpoint: ${ELEVATION_URL} (VITE_ELEVATION_URL)`],
    attribution: "Elevation © OpenTopoData / SRTM",
    notes: "Used for the Elevation row in place Information (via the backend /api/geo/elevation proxy — the public instance sends no CORS headers); cached per rounded coordinate and throttled to ~1 request/second upstream.",
    status: geoServiceStatus("elevation"), healthId: "elevation", testLabel: "Test connection",
    onTest: () => void testElevationService(),
  });
  host.appendChild(mk("div", "studio__hint", "Self-hosting: point the VITE_*_URL variables at your own Photon, Overpass, OSRM, Valhalla or OpenTopoData-compatible instances (see README) and rebuild. No paid service is required, and no service is marked Connected until a real health check succeeds."));
}
function renderScContent(): void {
  if (!scContentEl) return;
  scContentEl.replaceChildren();
  document.body.classList.add("sc-detail-open");
  const section = SETTINGS_SECTIONS.find((s) => s.id === scSection);
  if (scBreadcrumbEl) scBreadcrumbEl.textContent = scIntegrationDetail ? `Settings / App Integrations / ${scIntegrationDetail}` : `Settings / ${section?.label ?? ""}`;
  renderScNav();
  if (scIntegrationDetail) { renderIntegrationDetail(scContentEl, scIntegrationDetail); return; }
  switch (scSection) {
    case "general": renderScGeneral(scContentEl); break;
    case "map": renderScMap(scContentEl); break;
    case "navigation": renderScNavigation(scContentEl); break;
    case "studio": renderScStudio(scContentEl); break;
    case "integrations": renderIntegrationsSection(scContentEl); break;
    case "geoservices": renderGeoServicesSection(scContentEl); break;
    case "data": renderScData(scContentEl); break;
    case "location": renderScLocation(scContentEl); break;
    case "performance": renderScPerformance(scContentEl); break;
    case "privacy": renderScPrivacy(scContentEl); break;
    case "personalization": renderScPersonalization(scContentEl); break;
    case "developer": renderScDeveloper(scContentEl); break;
    case "about": renderScAbout(scContentEl); break;
  }
}

function storageBytes(): number {
  let total = 0;
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k) total += k.length + (localStorage.getItem(k)?.length ?? 0);
    }
  } catch { /* storage unavailable */ }
  return total * 2;
}
function renderScData(host: HTMLElement): void {
  host.appendChild(scHead("Data Management", "Authoritative campus datasets, imports/exports, caches and store health. External services never overwrite surveyed data."));
  const info = document.createElement("div");
  info.className = "sc-history";
  info.textContent = `Places dataset: ${places.length} features · Field survey: ${survey.length} · Paths: ${surveyPaths.length} · Studio draft: ${studioFeatures.length} · Local storage used: ~${Math.round(storageBytes() / 1024)} KB`;
  host.appendChild(info);
  const exportPlaces = scButton("Export places dataset", "Export places GeoJSON", "secondary", () => {
    downloadTextFile(`unilorin_places_${new Date().toISOString().slice(0, 10)}.geojson`, JSON.stringify({ type: "FeatureCollection", name: "unilorin_places", features: places }, null, 1), "application/geo+json");
  });
  host.appendChild(scRow("Places dataset", "Download the current in-memory places dataset (survey + OSM + published Studio merged).", exportPlaces));
  const surveyWrap = document.createElement("div");
  surveyWrap.className = "sc-inline";
  surveyWrap.append(
    scButton("Export field survey", "Export survey", "secondary", () => exportBtn.click()),
    scButton("Import building GeoJSON", "Import buildings…", "secondary", () => geojsonInput.click()),
    scButton("Import survey GeoJSON", "Import survey…", "secondary", () => importInput.click()),
  );
  host.appendChild(scRow("Survey & imports", "Field-survey export, building GeoJSON import (Settings data tools), and survey re-import with duplicate protection.", surveyWrap));
  const modelWrap = document.createElement("div");
  modelWrap.className = "sc-inline";
  const modelId = document.createElement("input");
  modelId.className = "form-field sc-select";
  modelId.placeholder = "Building ID for GLB model";
  modelId.setAttribute("aria-label", "Building ID for GLB model");
  const modelBtn = scButton("Attach GLB/GLTF model", "Attach model…", "secondary", () => {
    modelBuildingId.value = modelId.value;
    modelInput.click();
  });
  modelWrap.append(modelId, modelBtn);
  host.appendChild(scRow("3D models", "Attach a GLB/GLTF to a building ID (in-memory preview; export to keep).", modelWrap));
  const cacheWrap = document.createElement("div");
  cacheWrap.className = "sc-inline";
  cacheWrap.append(
    scButton("Rebuild search index", "Rebuild search index", "secondary", () => {
      buildChipCategories();
      renderChips();
      refreshPlaceDatalists();
      renderQuickAccess();
      toast(`Search index rebuilt over ${places.length} places.`);
    }),
    scButton("Clear OSM cache", "Clear OSM cache", "secondary", () => {
      try { localStorage.removeItem(OSM_CACHE_KEY); } catch { /* optional */ }
      toast("OSM live-cache cleared. Next Places → Load from OpenStreetMap refetches.");
    }),
    scButton("Routing health check", "Check routing", "secondary", () => void pingRoutingFromSettings()),
  );
  host.appendChild(scRow("Caches & indexes", "Search index derives from the places dataset; OSM cache is device-local (30-day TTL).", cacheWrap));
  const versions = loadStudioVersions();
  const verWrap = document.createElement("div");
  verWrap.className = "sc-inline";
  verWrap.appendChild(scButton("Open version history in Studio", "Open Studio", "secondary", () => { closeSettingsUI(); showView("studio"); }));
  host.appendChild(scRow("Dataset versions", `${versions.length} Studio version snapshot(s) stored locally${versions[0] ? ` · latest ${versions[0].label} (${versions[0].at.slice(0, 10)})` : ""}.`, verWrap));
  host.appendChild(mk("div", "studio__hint", "Authoritative IDs are stable: surveyed `uil-*`, OSM `osm-*`, Studio `studio-*`, survey `s-*`. Imports deduplicate by ID and by name+location; nothing overwrites surveyed records silently."));
}
async function pingRoutingFromSettings(): Promise<void> {
  const footBase = ((import.meta.env.VITE_OSRM_FOOT_URL as string | undefined) || "https://routing.openstreetmap.org/routed-foot").replace(/\/$/, "");
  try {
    const r = await fetch(`${footBase}/route/v1/foot/4.6718,8.4799;4.6725,8.4833?overview=false`, { signal: AbortSignal.timeout(8000) });
    scNetLog("routing ping (foot)", String(r.status));
    toast(r.ok ? "Routing engine reachable (foot profile)." : `Routing ping failed (HTTP ${r.status}).`);
  } catch {
    toast("Routing engine unreachable from this device/browser.");
  }
}
function renderScLocation(host: HTMLElement): void {
  host.appendChild(scHead("Location", "GPS is requested only when you use location features. Nothing here enables background tracking."));
  const permText = document.createElement("div");
  permText.className = "sc-history";
  permText.textContent = "Permission state: checking…";
  host.appendChild(scRow("Location permission", "Granted only on demand (locate button, navigation, contribute GPS).", permText));
  if (navigator.permissions?.query) {
    navigator.permissions.query({ name: "geolocation" as PermissionName }).then((s) => { permText.textContent = `Permission state: ${s.state}`; }).catch(() => { permText.textContent = "Permission state: unknown (browser doesn't report it)"; });
  } else permText.textContent = "Permission state: unknown (browser doesn't report it)";
  host.appendChild(scToggleRow("High-accuracy GPS", "Use precise positioning when available (more battery).", () => appSettings.locationHighAccuracy, (v) => updateSetting("locationHighAccuracy", v)));
  host.appendChild(scToggleRow("Follow my location", "Camera follows you during live navigation by default.", () => appSettings.locationFollow, (v) => updateSetting("locationFollow", v)));
  host.appendChild(scSelectRow("Default starting point", "See Navigation settings (shared preference).", [
    { value: "campus", label: "Campus centre" }, { value: "gps", label: "My location (GPS)" },
  ], () => appSettings.navDefaultStart, (v) => updateSetting("navDefaultStart", v)));
  const clearWrap = document.createElement("div");
  clearWrap.className = "sc-inline";
  clearWrap.appendChild(scButton("Clear location-derived history", "Clear histories", "secondary", () => {
    try { localStorage.removeItem(NAV_HISTORY_KEY); localStorage.removeItem(RECENT_KEY); } catch { /* optional */ }
    toast("Navigation + search history cleared.");
  }));
  host.appendChild(scRow("Location history", "Stored locally only: completed destinations and recent searches.", clearWrap));
  host.appendChild(mk("div", "studio__hint", "Background location is not used by UNILORIN Maps (browsers also restrict it); location is only read while you navigate, locate, or contribute."));
}
function renderScPerformance(host: HTMLElement): void {
  host.appendChild(scHead("Performance", "Renderer-affecting options for weaker devices and connections."));
  host.appendChild(scToggleRow("Low-bandwidth mode", "Disables 3D extrusions and caps zoom — fewer tiles, lighter rendering.", () => appSettings.perfLowBandwidth, (v) => {
    updateSetting("perfLowBandwidth", v);
    setMapBooleanPref("reducedDetail", v);
    if (v) setMapBooleanPref("buildings3d", false);
  }));
  host.appendChild(scToggleRow("Battery-conscious mode", "Disables interface animations and smooth follow-camera easing.", () => appSettings.perfBattery, (v) => updateSetting("perfBattery", v)));
  host.appendChild(scSelectRow("3D quality", "High renders full extrusions; Low uses reduced-detail mode.", [
    { value: "high", label: "High" }, { value: "low", label: "Low" },
  ], () => (mapPreferences.reducedDetail ? "low" : "high"), (v) => {
    if (v === "low") setMapBooleanPref("reducedDetail", true);
    else setMapBooleanPref("reducedDetail", false);
    renderScContent();
  }));
  host.appendChild(scSelectRow("Label density", "Sparse hides place/survey labels for a cleaner low-zoom map.", [
    { value: "normal", label: "Normal" }, { value: "sparse", label: "Sparse" },
  ], () => appSettings.perfLabelDensity, (v) => {
    updateSetting("perfLabelDensity", v);
    if (v === "sparse") {
      setLayerGroupVisibility(["places-labels"], false);
      setLayerGroupVisibility(["survey-labels"], false);
    } else {
      setLayerGroupVisibility(["places-labels"], mapPreferences.placeLabels);
      setLayerGroupVisibility(["survey-labels"], mapPreferences.surveyPins && mapPreferences.placeLabels);
    }
  }));
  const diag = document.createElement("div");
  diag.className = "sc-history";
  let gpu = "unknown";
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    const ext = gl?.getExtension("WEBGL_debug_renderer_info");
    gpu = gl ? (ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : "WebGL available") : "WebGL unavailable";
  } catch { gpu = "unknown"; }
  const mem = (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory;
  diag.textContent = `GPU: ${gpu} · JS heap: ${mem?.usedJSHeapSize ? `${Math.round(mem.usedJSHeapSize / 1048576)} MB` : "not reported by this browser"} · Places loaded: ${places.length}`;
  host.appendChild(scRow("Diagnostics", "Hardware acceleration and memory as reported by this browser.", diag));
}
function renderScPrivacy(host: HTMLElement): void {
  host.appendChild(scHead("Privacy & Security", "Control what's stored on this device and what's shared with connected services. Destructive actions always confirm first."));
  host.appendChild(scToggleRow("Save search history", "Remember recent searches for suggestions.", () => appSettings.privacySaveSearchHistory, (v) => updateSetting("privacySaveSearchHistory", v)));
  host.appendChild(scToggleRow("Save navigation history", "Record completed trips (destination + distance) on this device.", () => appSettings.privacySaveNavHistory, (v) => updateSetting("privacySaveNavHistory", v)));
  const clearWrap = document.createElement("div");
  clearWrap.className = "sc-inline";
  clearWrap.append(
    scButton("Clear search history", "Clear searches", "secondary", () => { try { localStorage.removeItem(RECENT_KEY); } catch { /* optional */ } toast("Search history cleared."); }),
    scButton("Clear navigation history", "Clear trips", "secondary", () => { try { localStorage.removeItem(NAV_HISTORY_KEY); } catch { /* optional */ } toast("Navigation history cleared."); }),
  );
  host.appendChild(scRow("History controls", "Histories live only in this browser's localStorage.", clearWrap));
  const appsWrap = document.createElement("div");
  appsWrap.className = "sc-inline";
  appsWrap.appendChild(scButton("Manage connected apps", "Open App Integrations", "primary", () => { scSection = "integrations"; scIntegrationDetail = null; renderScContent(); }));
  if (API_URL && serverUser) {
    appsWrap.appendChild(scButton("Revoke all integrations", "Revoke all", "secondary", () => {
      showModal({
        title: "Revoke all integrations?",
        icon: "warn",
        body: "Disconnect every connected provider (Google, Discord, Microsoft) and revoke tokens where the provider supports it?",
        actions: [{ label: "Revoke all", onClick: () => void revokeAllIntegrations() }],
      });
    }));
  }
  host.appendChild(scRow("Connected applications", serverUser ? `Signed in as ${serverUser.email} (${serverUser.role}).` : "Sign in (Map Studio header) to connect accounts.", appsWrap));
  const exportWrap = document.createElement("div");
  exportWrap.className = "sc-inline";
  exportWrap.appendChild(scButton("Export personal data", "Export my data", "secondary", () => {
    const payload = {
      exportedAt: new Date().toISOString(),
      settings: appSettings,
      recentSearches: loadRecentSearches(),
      navigationHistory: loadNavHistory(),
      storedCounts: { survey: survey.length, paths: surveyPaths.length, studioDraft: studioFeatures.length },
      note: "No passwords, tokens or integration credentials are included in this export.",
    };
    downloadTextFile(`unilorin-my-data-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(payload, null, 1), "application/json");
  }));
  host.appendChild(scRow("Export personal data", "Settings + on-device histories (never credentials or tokens).", exportWrap));
  const cacheBtn = scButton("Clear local caches", "Clear caches", "secondary", () => {
    showModal({
      title: "Clear local caches?",
      icon: "warn",
      body: "Removes the OpenStreetMap live-cache and published Studio snapshot merge cache. Your surveyed places, saved paths and Studio draft are kept. The app will refetch on demand.",
      actions: [{ label: "Clear caches", onClick: () => {
        try { localStorage.removeItem(OSM_CACHE_KEY); localStorage.removeItem(STUDIO_PUBLISHED_KEY); } catch { /* optional */ }
        toast("Caches cleared. Reload the app to refetch.");
      } }],
    });
  });
  host.appendChild(scRow("Local cache", "OSM live places cache + published merge cache.", cacheBtn));
}
async function revokeAllIntegrations(): Promise<void> {
  if (!API_URL || !serverToken) return;
  await fetchIntegrationState();
  for (const c of [...integrationConnectionsCache]) {
    await apiFetch(`/api/integrations/${c.provider}/${c.service}?revoke=1`, { method: "DELETE" }).catch(() => null);
  }
  await fetchIntegrationState();
  toast("All integrations revoked/disconnected where providers support revocation.");
  renderScContent();
}
function renderScPersonalization(host: HTMLElement): void {
  host.appendChild(scHead("Personalization", "Appearance and layout preferences, persisted on this device."));
  host.appendChild(scSelectRow("Theme", "Shared with General settings.", [
    { value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "system", label: "System" },
  ], () => appSettings.theme, (v) => updateSetting("theme", v)));
  const accentWrap = document.createElement("div");
  accentWrap.className = "sc-inline";
  const colorIn = document.createElement("input");
  colorIn.type = "color";
  colorIn.value = appSettings.accent;
  colorIn.className = "sc-color-input";
  colorIn.setAttribute("aria-label", "Accent colour");
  colorIn.addEventListener("input", () => updateSetting("accent", colorIn.value));
  accentWrap.appendChild(colorIn);
  for (const hex of ["#c8102e", "#2563eb", "#7c3aed", "#0f766e", "#b45309"]) {
    const sw = document.createElement("button");
    sw.type = "button";
    sw.className = "sc-swatch";
    sw.style.background = hex;
    sw.title = hex;
    sw.setAttribute("aria-label", `Accent ${hex}`);
    sw.addEventListener("click", () => { colorIn.value = hex; updateSetting("accent", hex); });
    accentWrap.appendChild(sw);
  }
  host.appendChild(scRow("Accent colour", "Applied to primary actions and highlights immediately.", accentWrap));
  host.appendChild(scSelectRow("Interface density", "Comfortable or compact spacing across panels.", [
    { value: "comfortable", label: "Comfortable" }, { value: "compact", label: "Compact" },
  ], () => appSettings.density, (v) => updateSetting("density", v)));
  host.appendChild(scToggleRow("Sidebar auto-collapse", "Start with the sidebar collapsed on narrower windows.", () => appSettings.sidebarAutoCollapse, (v) => {
    updateSetting("sidebarAutoCollapse", v);
    document.body.classList.toggle("sidebar-collapsed", v && window.innerWidth < 1400 ? true : v ? document.body.classList.contains("sidebar-collapsed") : false);
    if (!v) document.body.classList.remove("sidebar-collapsed");
  }));
  host.appendChild(scToggleRow("Animations", "Panel transitions and motion (also off in battery mode).", () => appSettings.animations, (v) => updateSetting("animations", v)));
  host.appendChild(scSelectRow("Distance units", "Shared with General settings.", [
    { value: "metric", label: "Kilometres / metres" }, { value: "imperial", label: "Miles / feet" },
  ], () => appSettings.units, (v) => updateSetting("units", v)));
  host.appendChild(scResetRow("Personalization", ["accent", "density", "sidebarAutoCollapse", "animations"]));
}
const SC_ERRORS_KEY = "unilorin-error-log-v1";
function loadErrorLog(): Array<{ at: string; message: string }> {
  try {
    const raw = localStorage.getItem(SC_ERRORS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as Array<{ at: string; message: string }>) : [];
  } catch { return []; }
}
function pushErrorLog(message: string): void {
  try {
    const list = loadErrorLog();
    list.unshift({ at: new Date().toISOString(), message: message.slice(0, 200) });
    localStorage.setItem(SC_ERRORS_KEY, JSON.stringify(list.slice(0, 50)));
  } catch { /* optional */ }
}
window.addEventListener("error", (e) => { if (e.message) pushErrorLog(e.message); });
window.addEventListener("unhandledrejection", (e) => { pushErrorLog(e.reason instanceof Error ? e.reason.message : String(e.reason)); });
function healthRow(label: string, detail: string, tone: "ok" | "warn" | "error" | "muted"): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "sc-health-row";
  const left = document.createElement("span");
  left.textContent = label;
  const right = document.createElement("span");
  right.className = `integration-status integration-status--${tone === "ok" ? "ok" : tone === "warn" ? "warn" : tone === "error" ? "error" : "muted"}`;
  right.textContent = detail;
  row.append(left, right);
  return row;
}
function renderScDeveloper(host: HTMLElement): void {
  host.appendChild(scHead("Developer", "Live system health and diagnostics. Secrets are never shown here."));
  const healthBox = document.createElement("div");
  healthBox.className = "sc-health";
  healthBox.innerHTML = `<div class="studio__hint">Checking services…</div>`;
  host.appendChild(healthBox);
  void (async () => {
    healthBox.replaceChildren();
    const rows: HTMLDivElement[] = [];
    const add = (label: string, detail: string, tone: "ok" | "warn" | "error" | "muted") => { const r = healthRow(label, detail, tone); rows.push(r); healthBox.appendChild(r); };
    if (API_URL) {
      try {
        const r = await fetch(`${API_URL}/api/health`, { signal: AbortSignal.timeout(6000) });
        const j = (await r.json().catch(() => null)) as { ok?: boolean; db?: boolean } | null;
        scNetLog("GET /api/health", String(r.status));
        add("Backend API", r.ok && j?.ok ? "Connected" : "Degraded", r.ok && j?.ok ? "ok" : "error");
        add("Database", j?.db ? "Connected" : "Unavailable", j?.db ? "ok" : "error");
      } catch { add("Backend API", "Unreachable", "error"); add("Database", "Unknown (API unreachable)", "warn"); }
    } else {
      add("Backend API", "Not configured (local mode)", "muted");
      add("Database", "Local storage only", "muted");
    }
    add("Map renderer", map.loaded() ? "MapLibre GL ready" : "Loading", map.loaded() ? "ok" : "warn");
    add("Esri imagery", satelliteLayerReady ? "Layer ready" : "Loading/unavailable", satelliteLayerReady ? "ok" : "warn");
    add("Search index", `${places.length} places`, places.length > 0 ? "ok" : "error");
    add("3D buildings", mapPreferences.buildings3d && !mapPreferences.reducedDetail ? "Enabled" : "Off (preference)", mapPreferences.buildings3d ? "ok" : "muted");
    add("Map Studio", `${studioFeatures.length} draft features`, "ok");
    const pubCount = integrationConnectionsCache.length;
    add("Integrations", API_URL ? `${pubCount} connection(s)` : "Local mode", API_URL ? "ok" : "muted");
    try {
      const r = await fetch("https://api.openstreetmap.org/api/0.6/capabilities", { signal: AbortSignal.timeout(6000) });
      scNetLog("OSM capabilities", String(r.status));
      add("OpenStreetMap API", r.ok ? "Reachable" : `HTTP ${r.status}`, r.ok ? "ok" : "warn");
    } catch { add("OpenStreetMap API", "Unreachable", "warn"); }
    const footBase = (import.meta.env.VITE_OSRM_FOOT_URL as string | undefined) || "https://routing.openstreetmap.org/routed-foot";
    try {
      const r = await fetch(`${footBase.replace(/\/$/, "")}/route/v1/foot/4.6718,8.4799;4.6725,8.4833?overview=false`, { signal: AbortSignal.timeout(6000) });
      scNetLog("routing ping", String(r.status));
      add("Routing (OSRM foot)", r.ok ? "Reachable" : `HTTP ${r.status}`, r.ok ? "ok" : "warn");
    } catch { add("Routing (OSRM foot)", "Unreachable", "error"); }
  })();
  const refreshBtn = scButton("Refresh health", "Refresh health", "secondary", () => renderScContent());
  host.appendChild(scRow("System health monitor", "Live status of every subsystem the app depends on.", refreshBtn));
  host.appendChild(scToggleRow("Debug mode", "Shows the legacy diagnostics panel and logs settings/network activity in the console.", () => appSettings.debugMode, (v) => {
    updateSetting("debugMode", v);
    if (diagnosticsPanel) diagnosticsPanel.hidden = !v;
    if (v) refreshDiagnostics();
  }));
  let moduleNames: string[] = [];
  try {
    const mods = (window as unknown as { __UNILORIN_MODULES__?: { services?: { list?: () => string[] } } }).__UNILORIN_MODULES__;
    moduleNames = mods?.services?.list ? mods.services.list() : [];
  } catch { moduleNames = []; }
  const modBox = document.createElement("div");
  modBox.className = "sc-history";
  modBox.textContent = moduleNames.length ? `Registered services: ${moduleNames.join(", ")}` : "Module registry: campus-models + campus-status (see Diagnostics in Map & Display data tools).";
  host.appendChild(scRow("Module registry", "Services registered by the module system.", modBox));
  const flagNames: Array<[string, string]> = [
    ["studioRouterPack", "Studio router rebuild pack"],
    ["osmLiveFetch", "Live OSM place fetching (Places panel)"],
    ["experimentalStudioTools", "Experimental Studio tools"],
  ];
  for (const [key, label] of flagNames) {
    host.appendChild(scToggleRow(label, "Feature flag (persisted with settings).", () => Boolean(appSettings.featureFlags[key]), (v) => {
      appSettings.featureFlags = { ...appSettings.featureFlags, [key]: v };
      saveAppSettings();
      if (key === "osmLiveFetch") osmFetchBtn.hidden = !v;
    }));
  }
  const errors = loadErrorLog();
  const errBox = document.createElement("div");
  errBox.className = "sc-history";
  errBox.textContent = errors.length ? errors.slice(0, 6).map((e) => `${e.at.slice(0, 16).replace("T", " ")} — ${e.message}`).join("\n") : "No captured errors this device.";
  const errWrap = document.createElement("div");
  errWrap.className = "sc-inline";
  errWrap.appendChild(scButton("Clear error log", "Clear log", "secondary", () => { try { localStorage.removeItem(SC_ERRORS_KEY); } catch { /* optional */ } renderScContent(); }));
  const errRow = scRow("Error log", "Recent runtime errors captured on this device (no secrets).", errWrap);
  errRow.appendChild(errBox);
  host.appendChild(errRow);
  const netBox = document.createElement("div");
  netBox.className = "sc-history";
  netBox.textContent = networkLog.length ? networkLog.slice(0, 8).map((n) => `${n.at.slice(11, 19)} ${n.label} → ${n.status}`).join("\n") : "No network calls logged yet (integration/health checks appear here).";
  host.appendChild(scRow("Network log", "Recent integration and health-check calls.", netBox));
  const dangerWrap = document.createElement("div");
  dangerWrap.className = "sc-inline";
  dangerWrap.appendChild(scButton("Reset ALL settings to defaults", "Reset all settings", "secondary", () => {
    showModal({
      title: "Reset all settings?",
      icon: "warn",
      body: "Restore every AppSettings preference to defaults? Your places, drafts and history are NOT deleted.",
      actions: [{ label: "Reset everything", onClick: () => {
        appSettings = { ...DEFAULT_SETTINGS, featureFlags: { ...DEFAULT_SETTINGS.featureFlags } };
        saveAppSettings();
        applySettingsSideEffects();
        renderScContent();
        toast("All settings reset to defaults.");
      } }],
    });
  }));
  host.appendChild(scRow("Reset everything", "Danger zone: full preferences reset (data untouched).", dangerWrap));
}
function renderScAbout(host: HTMLElement): void {
  host.appendChild(scHead("About UNILORIN Maps", "Your campus. In your hands."));
  const about = document.createElement("div");
  about.className = "settings-about";
  about.innerHTML = `<img class="settings-logo" src="/logo.png" alt="University of Ilorin crest"><strong>UNILORIN Maps</strong><br>Version 1.0 · University of Ilorin campus mapping platform<br>Explore · Navigate · Discover<br><br><span style="color:var(--muted)">MapLibre GL renderer · Imagery © Esri · Base map © OpenFreeMap/OpenMapTiles · Buildings © Overture Maps &amp; OpenStreetMap contributors (ODbL) · Terrain © AWS Terrain Tiles · Routing © OpenStreetMap/OSRM (local instances preferred) · Geocoding © Photon/OpenStreetMap contributors · Elevation © OpenTopoData/SRTM</span>`;
  host.appendChild(about);
  const status = document.createElement("div");
  status.className = "sc-history";
  status.textContent = `Backend: ${API_URL || "not configured (local mode)"} · Places: ${places.length} · Survey saved: ${survey.length} · Paths: ${surveyPaths.length}`;
  host.appendChild(status);
}

/* --- OAuth return handling (backend redirects here after provider auth) -- */
try {
  const params = new URLSearchParams(location.search);
  const integ = params.get("integration");
  if (integ) {
    const provider = params.get("provider") ?? "provider";
    const service = params.get("service") ?? "";
    toast(integ === "connected"
      ? `${provider}${service ? ` / ${service}` : ""} connected successfully.`
      : `Integration authorization did not complete (${params.get("message") ?? provider}). Nothing was connected.`);
    params.delete("integration"); params.delete("provider"); params.delete("service"); params.delete("message");
    const qs = params.toString();
    window.history.replaceState(null, "", `${location.pathname}${qs ? `?${qs}` : ""}${location.hash}`);
  }
} catch { /* URL cleanup is best-effort */ }

/* --- Map tools (compass / zoom / locate / fullscreen) -------------------- */
const mapTools = document.createElement("div");
mapTools.className = "map-tools";
const compassBtn = document.createElement("button");
compassBtn.type = "button";
compassBtn.className = "map-tool map-tool--round";
compassBtn.setAttribute("aria-label", "Reset north and tilt");
compassBtn.title = "Reset view (north up)";
compassBtn.innerHTML = `<svg class="compass-needle" id="compassNeedle" width="19" height="19" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 15 12 12 22 9 12Z" fill="#e11d2e"/><path d="M12 2 15 12H9Z" fill="#ff5b6a"/><path d="M9 12h6l-3 10Z" fill="#8a8f9e"/></svg>`;
compassBtn.addEventListener("click", () => map.easeTo({ bearing: 0, pitch: mapPreferences.buildings3d && !mapPreferences.terrain ? 55 : 0, duration: 500 }));
const zoomGroup = document.createElement("div");
zoomGroup.className = "map-tools__group";
const zoomInBtn = document.createElement("button");
zoomInBtn.type = "button"; zoomInBtn.className = "map-tool"; zoomInBtn.innerHTML = UI_ICONS.plus;
zoomInBtn.setAttribute("aria-label", "Zoom in");
zoomInBtn.addEventListener("click", () => map.zoomIn());
const zoomOutBtn = document.createElement("button");
zoomOutBtn.type = "button"; zoomOutBtn.className = "map-tool"; zoomOutBtn.innerHTML = UI_ICONS.minus;
zoomOutBtn.setAttribute("aria-label", "Zoom out");
zoomOutBtn.addEventListener("click", () => map.zoomOut());
zoomGroup.append(zoomInBtn, zoomOutBtn);
const locateBtn = document.createElement("button");
locateBtn.type = "button"; locateBtn.className = "map-tool map-tool--round"; locateBtn.innerHTML = UI_ICONS.locate;
locateBtn.setAttribute("aria-label", "My location");
locateBtn.title = "My location";
locateBtn.addEventListener("click", () => {
  requestUserLocation((coords) => {
    userLocation = coords;
    userMarker.setLngLat(coords).addTo(map);
    map.flyTo({ center: coords, zoom: 17, duration: 800 });
    if (activeDestCoords && haversineM(coords, activeDestCoords) < 60) {
      toast("You have arrived at your destination.");
    } else if (selectedCoordinates && haversineM(coords, selectedCoordinates) < 60) {
      toast("You have arrived.");
    }
  });
});
/* --- Signature globe-to-campus transition (optional, cancellable) -------
   A cinematic fly from a Nigeria overview down to campus inside the
   existing MapLibre renderer. Direct entry remains the default: this only
   runs when the button is pressed, any pointer/wheel interaction cancels
   it, and reduced-motion visitors get a single short transition. (The
   OpenGlobus alternative was prototyped and evaluated — see
   docs/architecture/openglobus-evaluation.md.) */
let campusTourToken = 0;
let campusTourActive = false;
const campusTourBtn = document.createElement("button");
campusTourBtn.type = "button";
campusTourBtn.className = "map-tool map-tool--round";
campusTourBtn.innerHTML = `<svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z"/></svg>`;
campusTourBtn.setAttribute("aria-label", "Fly from Nigeria to campus");
campusTourBtn.title = "Fly from Nigeria to campus";
function cancelCampusTour(): void {
  campusTourToken++;
  campusTourActive = false;
  campusTourBtn.classList.remove("map-tool--active");
  try { map.stop(); } catch { /* tour already finished */ }
}
async function flyGlobeToCampus(): Promise<void> {
  if (campusTourActive) { cancelCampusTour(); return; }
  const token = ++campusTourToken;
  campusTourActive = true;
  campusTourBtn.classList.add("map-tool--active");
  const canvas = map.getCanvas();
  const cancelOnInteract = (): void => { if (token === campusTourToken) cancelCampusTour(); };
  canvas.addEventListener("pointerdown", cancelOnInteract);
  canvas.addEventListener("wheel", cancelOnInteract, { passive: true });
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const step = (opts: maplibregl.FlyToOptions): Promise<void> => new Promise((resolve) => {
    let done = false;
    const finish = (): void => { if (!done) { done = true; resolve(); } };
    map.once("moveend", finish);
    window.setTimeout(finish, (opts.duration ?? 1000) + 1200);
    map.easeTo(opts);
  });
  try {
    if (!reduced) {
      await step({ center: [8.0, 9.6], zoom: 5, pitch: 0, bearing: 0, duration: 1700 });
      if (token !== campusTourToken) return;
      await step({ center: [4.72, 8.52], zoom: 10.5, pitch: 30, bearing: 0, duration: 2300 });
      if (token !== campusTourToken) return;
    }
    await step({
      center: CAMPUS_CENTER,
      zoom: 15.5,
      pitch: mapPreferences.buildings3d && !mapPreferences.terrain ? 52 : map.getPitch(),
      bearing: 0,
      duration: reduced ? 500 : 2400,
    });
  } finally {
    canvas.removeEventListener("pointerdown", cancelOnInteract);
    canvas.removeEventListener("wheel", cancelOnInteract);
    if (token === campusTourToken) {
      campusTourActive = false;
      campusTourBtn.classList.remove("map-tool--active");
    }
  }
}
campusTourBtn.addEventListener("click", () => { void flyGlobeToCampus(); });
const fullscreenBtn = document.createElement("button");
fullscreenBtn.type = "button"; fullscreenBtn.className = "map-tool map-tool--round"; fullscreenBtn.innerHTML = UI_ICONS.expand;
fullscreenBtn.setAttribute("aria-label", "Toggle fullscreen");
fullscreenBtn.addEventListener("click", () => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void document.documentElement.requestFullscreen?.();
});
mapTools.append(compassBtn, zoomGroup, locateBtn, campusTourBtn, fullscreenBtn);
document.body.appendChild(mapTools);

/* --- 3D Explorer bar ------------------------------------------------------ */
const explorerBar = document.createElement("div");
explorerBar.className = "explorer-bar";
explorerBar.hidden = true;
explorerBar.setAttribute("aria-label", "3D Explorer controls");
const pitchGroup = document.createElement("div");
pitchGroup.className = "explorer-bar__group";
const pitchLabel = document.createElement("label");
pitchLabel.className = "explorer-bar__label";
pitchLabel.textContent = "Tilt (pitch)";
const pitchInput = document.createElement("input");
pitchInput.type = "range"; pitchInput.min = "0"; pitchInput.max = "75"; pitchInput.step = "1"; pitchInput.value = "55";
pitchInput.setAttribute("aria-label", "Map pitch");
pitchInput.addEventListener("input", () => map.setPitch(Number(pitchInput.value)));
pitchGroup.append(pitchLabel, pitchInput);
const bearingGroup = document.createElement("div");
bearingGroup.className = "explorer-bar__group";
const bearingLabel = document.createElement("label");
bearingLabel.className = "explorer-bar__label";
bearingLabel.textContent = "Rotation";
const bearingInput = document.createElement("input");
bearingInput.type = "range"; bearingInput.min = "-180"; bearingInput.max = "180"; bearingInput.step = "1"; bearingInput.value = "0";
bearingInput.setAttribute("aria-label", "Map rotation");
bearingInput.addEventListener("input", () => map.setBearing(Number(bearingInput.value)));
bearingGroup.append(bearingLabel, bearingInput);
const explorerMode = document.createElement("div");
explorerMode.className = "segmented";
explorerMode.style.marginTop = "0";
for (const [label, act] of [
  ["2D", () => { setBasemap(false); mapPreferences.buildings3d = false; mapPreferences.terrain = false; setTerrain(false); applyFootprintVisibility(); saveMapPreferences(); map.easeTo({ pitch: 0, duration: 450 }); syncModeButtons(); }],
  ["3D", () => { setBasemap(false); mapPreferences.buildings3d = true; mapPreferences.reducedDetail = false; applyFootprintVisibility(); saveMapPreferences(); map.easeTo({ pitch: 55, duration: 550 }); syncModeButtons(); }],
  ["Satellite", () => { setBasemap(true); syncModeButtons(); }],
  ["Terrain", () => { setBasemap(false); mapPreferences.terrain = !mapPreferences.terrain; if (mapPreferences.terrain) mapPreferences.buildings3d = true; setTerrain(mapPreferences.terrain); applyFootprintVisibility(); saveMapPreferences(); syncModeButtons(); }],
] as const) {
  const b = document.createElement("button");
  b.type = "button"; b.className = "segmented__btn"; b.textContent = label;
  b.addEventListener("click", act);
  explorerMode.appendChild(b);
}
const explorerHint = document.createElement("div");
explorerHint.className = "explorer-bar__hint";
explorerHint.textContent = "Drag to explore · Scroll to zoom";
const explorerBackBtn = document.createElement("button");
explorerBackBtn.type = "button";
explorerBackBtn.className = "button button--secondary button--small explorer-back-btn";
explorerBackBtn.setAttribute("aria-label", "Back from 3D Explorer");
explorerBackBtn.innerHTML = `${UI_ICONS.back}<span>Back</span>`;
explorerBackBtn.addEventListener("click", () => navigateBack());
explorerBar.append(explorerBackBtn, pitchGroup, bearingGroup, explorerMode, explorerHint);
document.body.appendChild(explorerBar);

/* --- Bottom layers bar ---------------------------------------------------- */
const layersBar = document.createElement("div");
layersBar.className = "layers-bar";
layersBar.setAttribute("aria-label", "Map layers quick toggles");
const layersBarTitle = document.createElement("span");
layersBarTitle.className = "layers-bar__title";
layersBarTitle.innerHTML = `${UI_ICONS.layers}<span>Map Layers</span>`;
layersBar.appendChild(layersBarTitle);
const layerToggles = new Map<string, HTMLButtonElement>();
function makeLayerToggle(key: string, label: string, get: () => boolean, toggle: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "layer-toggle";
  b.dataset.layer = key;
  b.innerHTML = `<span class="layer-toggle__switch"></span><span>${label}</span>`;
  b.setAttribute("aria-pressed", String(get()));
  b.addEventListener("click", () => { toggle(); b.setAttribute("aria-pressed", String(get())); });
  layerToggles.set(key, b);
  layersBar.appendChild(b);
  return b;
}
makeLayerToggle("buildings3d", "Buildings", () => mapPreferences.buildings3d && !mapPreferences.reducedDetail, () => {
  mapPreferences.buildings3d = !mapPreferences.buildings3d;
  if (mapPreferences.buildings3d) map.easeTo({ pitch: 55, duration: 500 });
  applyFootprintVisibility(); saveMapPreferences(); syncModeButtons();
});
makeLayerToggle("footprints", "Footprints", () => footprintsVisible, () => {
  footprintsVisible = !footprintsVisible;
  mapPreferences.footprints = footprintsVisible;
  applyFootprintVisibility(); saveMapPreferences();
});
makeLayerToggle("labels", "Place labels", () => mapPreferences.placeLabels, () => {
  mapPreferences.placeLabels = !mapPreferences.placeLabels;
  setLayerGroupVisibility(["places-labels"], mapPreferences.placeLabels);
  setLayerGroupVisibility(["survey-labels"], mapPreferences.placeLabels && mapPreferences.surveyPins);
  saveMapPreferences();
});
makeLayerToggle("survey", "Facilities", () => mapPreferences.surveyPins, () => {
  mapPreferences.surveyPins = !mapPreferences.surveyPins;
  setLayerGroupVisibility(["survey-points"], mapPreferences.surveyPins);
  setLayerGroupVisibility(["survey-labels"], mapPreferences.surveyPins && mapPreferences.placeLabels);
  saveMapPreferences();
});
makeLayerToggle("terrain", "Terrain", () => mapPreferences.terrain, () => {
  mapPreferences.terrain = !mapPreferences.terrain;
  if (mapPreferences.terrain) mapPreferences.buildings3d = true;
  setTerrain(mapPreferences.terrain);
  applyFootprintVisibility(); saveMapPreferences(); syncModeButtons();
});
const layersMoreBtn = document.createElement("button");
layersMoreBtn.type = "button";
layersMoreBtn.className = "layers-bar__more";
layersMoreBtn.innerHTML = `<span>More</span>${svgIcon('<path d="m6 9 6 6 6-6"/>', 13)}`;
layersMoreBtn.addEventListener("click", () => showView("layers"));
layersBar.appendChild(layersMoreBtn);
document.body.appendChild(layersBar);
function syncLayerBar(): void {
  const state: Record<string, boolean> = {
    buildings3d: mapPreferences.buildings3d && !mapPreferences.reducedDetail,
    footprints: footprintsVisible,
    labels: mapPreferences.placeLabels,
    survey: mapPreferences.surveyPins,
    terrain: mapPreferences.terrain,
  };
  for (const [key, on] of Object.entries(state)) layerToggles.get(key)?.setAttribute("aria-pressed", String(on));
}

/* --- Status bar + overview minimap --------------------------------------- */
const statusBar = document.createElement("div");
statusBar.className = "status-bar";
statusBar.setAttribute("aria-label", "Map status");
statusBar.innerHTML = `<span class="status-bar__live">Live</span><span class="status-bar__sep"></span><span id="sbCoords">8.4799° N, 4.6718° E</span><span class="status-bar__sep"></span><span id="sbZoom">Zoom: 15.0</span><span class="status-bar__slash">/</span><span class="status-bar__tag">UNILORIN Maps — Your Campus, Our Priority.</span>`;
document.body.appendChild(statusBar);
const sbCoords = statusBar.querySelector<HTMLElement>("#sbCoords");
const sbZoom = statusBar.querySelector<HTMLElement>("#sbZoom");
const overviewMap = document.createElement("div");
overviewMap.className = "overview-map";
overviewMap.title = "Campus overview — click to recentre";
overviewMap.setAttribute("role", "button");
overviewMap.setAttribute("aria-label", "Recentring on campus overview");
const overviewImg = document.createElement("img");
overviewImg.alt = "Satellite overview of University of Ilorin";
const overviewRect = document.createElement("div");
overviewRect.className = "overview-map__rect";
overviewMap.append(overviewImg, overviewRect);
overviewMap.addEventListener("click", () => map.flyTo({ center: CAMPUS_CENTER, zoom: 15, pitch: 0, duration: 700 }));
document.body.appendChild(overviewMap);
function updateOverview(): void {
  const zoom = 13;
  const c = map.getCenter();
  const n = 2 ** zoom;
  const x = Math.floor(((c.lng + 180) / 360) * n);
  const latRad = (c.lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
  const src = `https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${zoom}/${y}/${x}`;
  if (overviewImg.getAttribute("src") !== src) overviewImg.src = src;
  const w = Math.max(16, Math.min(146, 158 * 2 ** (13 - map.getZoom()) * 1.35));
  const h = Math.max(12, Math.min(100, 110 * 2 ** (13 - map.getZoom()) * 1.35));
  overviewRect.style.width = `${w}px`;
  overviewRect.style.height = `${h}px`;
}
function updateStatusBar(): void {
  const c = map.getCenter();
  if (sbCoords) sbCoords.textContent = fmtCoords(c.lng, c.lat);
  if (sbZoom) sbZoom.textContent = `Zoom: ${map.getZoom().toFixed(1)} · Pitch ${map.getPitch().toFixed(0)}°`;
  const needle = document.getElementById("compassNeedle");
  if (needle) needle.style.transform = `rotate(${-map.getBearing()}deg)`;
  updateOverview();
}
map.on("moveend", updateStatusBar);
map.on("rotate", updateStatusBar);
map.on("pitchend", () => { syncModeButtons(); updateStatusBar(); });

/* --- Welcome card ---------------------------------------------------------- */
const WELCOME_KEY = "unilorin-welcome-seen-v1";
const welcomeCard = document.createElement("div");
welcomeCard.className = "welcome-card";
welcomeCard.hidden = true;
welcomeCard.innerHTML = `<span class="welcome-card__icon"><img class="welcome-card__logo" src="/logo.png" alt=""></span><div><div class="welcome-card__title">Welcome to UNILORIN Maps!</div><div class="welcome-card__body">Explore the campus with ease — search 66+ surveyed places, get walking directions, and switch between 2D, satellite and 3D views.</div></div>`;
const welcomeClose = document.createElement("button");
welcomeClose.type = "button";
welcomeClose.className = "welcome-card__close";
welcomeClose.setAttribute("aria-label", "Dismiss welcome message");
welcomeClose.innerHTML = UI_ICONS.x;
welcomeClose.addEventListener("click", dismissWelcome);
welcomeCard.appendChild(welcomeClose);
document.body.appendChild(welcomeCard);
function dismissWelcome(): void {
  if (welcomeCard.hidden) return;
  welcomeCard.hidden = true;
  try { localStorage.setItem(WELCOME_KEY, "1"); } catch { /* optional */ }
}
function maybeShowWelcome(): void {
  let seen = false;
  try { seen = localStorage.getItem(WELCOME_KEY) === "1"; } catch { /* optional */ }
  if (!seen) welcomeCard.hidden = false;
}

/* --- Settings: about + reset (appended; existing toggles preserved) ------- */
{
  const about = document.createElement("div");
  about.className = "settings-about";
  about.innerHTML = `<img class="settings-logo" src="/logo.png" alt="University of Ilorin crest"><strong>About UNILORIN Maps</strong><br>Version 1.0 · University of Ilorin campus mapping<br><span style="color:var(--muted)">Base map © OpenFreeMap / OpenMapTiles · Imagery © Esri · Buildings © Overture Maps &amp; OpenStreetMap contributors · Terrain © AWS Terrain Tiles · Geocoding © Photon/OpenStreetMap · Elevation © OpenTopoData/SRTM</span>`;
  settingsPanel.appendChild(about);
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "button button--secondary button--block settings-import";
  resetBtn.textContent = "Reset map settings";
  resetBtn.addEventListener("click", () => {
    showModal({
      title: "Confirm Action",
      icon: "warn",
      body: "Are you sure you want to reset map settings? Your saved and surveyed places will not be deleted.",
      actions: [{ label: "Reset", onClick: () => {
        try { localStorage.removeItem(MAP_PREFERENCES_KEY); } catch { /* optional */ }
        toast("Map settings reset. Reloading…");
        window.setTimeout(() => location.reload(), 500);
      } }],
    });
  });
  settingsPanel.appendChild(resetBtn);
  const studioBtn = document.createElement("button");
  studioBtn.type = "button";
  studioBtn.className = "button button--primary button--block settings-import";
  studioBtn.textContent = "Open UNILORIN Map Studio";
  studioBtn.addEventListener("click", () => showView("studio"));
  settingsPanel.appendChild(studioBtn);
}

/* --- Offline state --------------------------------------------------------- */
const offlineBanner = document.createElement("div");
offlineBanner.className = "offline-banner";
offlineBanner.hidden = navigator.onLine;
offlineBanner.innerHTML = `${UI_ICONS.alertSm}<span>Offline — map tiles and routing may be unavailable.</span>`;
document.body.appendChild(offlineBanner);
window.addEventListener("online", () => { offlineBanner.hidden = true; toast("Back online."); });
window.addEventListener("offline", () => { offlineBanner.hidden = false; });

/* --- Keyboard shortcuts ------------------------------------------------------ */
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (!settingsCentre.hidden) { scSearchEl?.focus(); scSearchEl?.select(); return; }
    showView("search");
    input.focus();
    input.select();
  }
  if (e.key === "Escape") {
    // One dismissal stack: modal → search suggestions → Studio draft →
    // Studio → survey editor → nav HUD → place/saved → view → welcome.
    dismissTopmost();
  }
});

/* --- Splash ------------------------------------------------------------------ */
function hideSplash(): void {
  document.getElementById("splash")?.classList.add("splash--done");
  maybeShowWelcome();
}
window.setTimeout(hideSplash, 7000);

const toastEl = mk("div", "toast");
document.body.appendChild(toastEl);
let toastTimer: number | undefined;
function toast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.classList.add("toast--visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.remove("toast--visible"), 3500);
}

type Pending = {
  lng: number;
  lat: number;
  method: SurveyItem["method"];
  accuracy: number | null;
};
let pending: Pending | null = null;
let pendingMarker: maplibregl.Marker | null = null;

function updateSaveState(): void {
  if (pathModeToggle.checked) {
    saveBtn.disabled = !(pathDraft.length >= 2 && nameInput.value.trim().length > 0);
  } else {
    saveBtn.disabled = !(pending && nameInput.value.trim().length > 0);
  }
}
let pathDraftMarkers: maplibregl.Marker[] = [];
function ensurePathDraftLayers(): void {
  if (!map.getSource("survey-path-draft")) {
    map.addSource("survey-path-draft", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
    map.addLayer({ id: "survey-path-draft-line", type: "line", source: "survey-path-draft", paint: { "line-color": "#22c55e", "line-width": 4, "line-dasharray": [2, 1.5] } });
    map.addLayer({ id: "survey-path-draft-points", type: "circle", source: "survey-path-draft", filter: ["==", ["geometry-type"], "Point"], paint: { "circle-radius": 6, "circle-color": "#22c55e", "circle-stroke-color": "#fff", "circle-stroke-width": 2 } });
  }
}
function renderPathDraft(): void {
  ensurePathDraftLayers();
  for (const m of pathDraftMarkers) m.remove();
  pathDraftMarkers = pathDraft.map((c) => new maplibregl.Marker({ color: "#22c55e" }).setLngLat(c).addTo(map));
  const src = map.getSource("survey-path-draft") as maplibregl.GeoJSONSource | undefined;
  const features: unknown[] = [];
  if (pathDraft.length >= 2) features.push({ type: "Feature", properties: { kind: "line" }, geometry: { type: "LineString", coordinates: pathDraft } });
  for (const c of pathDraft) features.push({ type: "Feature", properties: { kind: "point" }, geometry: { type: "Point", coordinates: c } });
  src?.setData({ type: "FeatureCollection", features } as maplibregl.GeoJSONSourceSpecification["data"]);
  spotText.textContent = pathDraft.length === 0
    ? "Path mode: tap the map to add points."
    : `Path: ${pathDraft.length} point${pathDraft.length === 1 ? "" : "s"} · ~${fmtRouteDistance(pathLengthM(pathDraft))} — keep tapping, or undo with ✕ below.`;
  updateSaveState();
}
function clearPathDraft(): void {
  pathDraft = [];
  for (const m of pathDraftMarkers) m.remove();
  pathDraftMarkers = [];
  const src = map.getSource("survey-path-draft") as maplibregl.GeoJSONSource | undefined;
  src?.setData({ type: "FeatureCollection", features: [] });
}
const pathUndoBtn = mk("button", "button button--secondary button--small", "Remove last path point");
pathUndoBtn.type = "button";
pathUndoBtn.hidden = true;
pathUndoBtn.addEventListener("click", () => { pathDraft.pop(); renderPathDraft(); });
pathModeToggle.addEventListener("change", () => {
  pathUndoBtn.hidden = !pathModeToggle.checked;
  if (pathModeToggle.checked) renderPathDraft();
  else { clearPathDraft(); spotText.textContent = pending ? spotText.textContent : "No spot chosen yet."; updateSaveState(); }
});
panel.insertBefore(pathUndoBtn, btnRow);

function setPending(p: Pending): void {
  pending = p;
  if (!pendingMarker) {
    pendingMarker = new maplibregl.Marker({ draggable: true, color: "#16a34a" })
      .setLngLat([p.lng, p.lat])
      .addTo(map);
    pendingMarker.on("dragend", () => {
      const ll = pendingMarker?.getLngLat();
      if (!ll || !pending) return;
      pending = {
        lng: ll.lng,
        lat: ll.lat,
        method: pending.method === "gps" ? "gps_adjusted" : pending.method,
        accuracy: pending.accuracy,
      };
      spotText.textContent = `Spot: ${ll.lat.toFixed(6)}, ${ll.lng.toFixed(6)} (adjusted)`;
    });
  } else {
    pendingMarker.setLngLat([p.lng, p.lat]);
  }
  const acc = p.accuracy !== null ? ` · GPS accuracy about ${Math.round(p.accuracy)} m` : "";
  spotText.textContent = `Spot: ${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}${acc}`;
  if (p.accuracy !== null && p.accuracy > 30) {
    spotText.textContent += ". Weak GPS: drag the pin to the exact spot.";
  }
  updateSaveState();
}

function startAdding(): void {
  adding = true;
  panel.classList.add("survey-panel--open");
  addBtn.textContent = "Close";
  map.getCanvas().style.cursor = "crosshair";
  nameInput.focus();
  surveySnapshot = captureSurveyForm();
  if (!applyingHistory) pushScreen({ type: "add", view: underlyingView });
}

function teardownAddingUI(): void {
  adding = false;
  panel.classList.remove("survey-panel--open");
  addBtn.textContent = "+ Add place";
  map.getCanvas().style.cursor = "";
  pendingMarker?.remove();
  pendingMarker = null;
  pending = null;
  editingId = null;
  pendingLinkId = null;
  clearPathDraft();
  pathModeToggle.checked = false;
  pathUndoBtn.hidden = true;
  nameInput.value = "";
  aliasInput.value = "";
  notesInput.value = "";
  photoInput.value = "";
  saveBtn.textContent = "Save place";
  panelTitleEl.textContent = "Add a place";
  hint.textContent = "Tap the map where the place is (drag the green pin to adjust), or use your GPS.";
  spotText.textContent = "No spot chosen yet.";
  updateSaveState();
}
/** Close the editor and sync history: leaving the #/add entry via Back
 *  renders the underlying screen (which tears down again, idempotently). */
function stopAdding(): void {
  teardownAddingUI();
  if (!applyingHistory && currentScreen.type === "add") {
    if (histIdx > 0) { bypassUnsavedGuard = true; history.back(); }
    else historyBackOrFallback();
  }
}

function updateCounts(): void {
  listBtn.textContent = `My places (${survey.length})`;
  exportBtn.hidden = survey.length === 0 && surveyPaths.length === 0;
  const badge = document.getElementById("savedBadge");
  if (badge) badge.textContent = String(survey.length + surveyPaths.length);
  if (places.length > 0) buildPlacesPanel();
}
function setSurveyStatus(id: string, status: SurveyStatus): void {
  const item = survey.find((x) => x.id === id);
  if (!item) return;
  item.status = status;
  item.updated_at = new Date().toISOString();
  saveSurvey();
  refreshSurveyLayer();
  if (listBox.classList.contains("saved-places--open")) renderSurveyList();
  toast(`"${item.name}" marked ${status}.`);
}
function startEditSurvey(s: SurveyItem): void {
  const proceed = (): void => {
    if (!adding) startAdding();
    editingId = s.id;
    pendingLinkId = s.linked_id ?? null;
    panelTitleEl.textContent = "Edit place";
    saveBtn.textContent = "Save changes";
    nameInput.value = s.name;
    catSelect.value = SURVEY_CATEGORIES.includes(s.category) ? s.category : "other";
    aliasInput.value = s.aliases.join(", ");
    notesInput.value = s.notes;
    photoInput.value = s.photograph ?? "";
    setPending({ lng: s.lng, lat: s.lat, method: s.method, accuracy: s.accuracy_m });
    updateSaveState();
    surveySnapshot = captureSurveyForm();
  };
  // Switching the editor to another record must not silently drop a draft.
  if (adding && surveyDirty()) confirmDiscardSurvey(proceed);
  else proceed();
}
function reportIncorrectLocation(): void {
  if (!selectedPlace || !selectedCoordinates) return;
  const proceed = (): void => {
    if (!adding) startAdding();
    editingId = null;
    pendingLinkId = selectedPlace!.properties.id;
    panelTitleEl.textContent = "Report / suggest correction";
    hint.textContent = "Describe what's wrong or suggest a correction below. Your report is saved as a submitted record linked to this place for review — it does not change the map immediately.";
    nameInput.value = selectedPlace!.properties.common_name;
    catSelect.value = SURVEY_CATEGORIES.includes(selectedPlace!.properties.category) ? selectedPlace!.properties.category : "other";
    aliasInput.value = selectedPlace!.properties.aliases.join(", ");
    notesInput.value = "Report: ";
    photoInput.value = "";
    setPending({ lng: selectedCoordinates![0], lat: selectedCoordinates![1], method: "map_tap", accuracy: null });
    updateSaveState();
    surveySnapshot = captureSurveyForm();
  };
  if (adding && surveyDirty()) confirmDiscardSurvey(proceed);
  else proceed();
}

function surveyStatusChip(status: SurveyStatus): HTMLSpanElement {
  const chip = mk("span", `survey-status survey-status--${status}`, status);
  return chip;
}
function renderSurveyList(): void {
  listBox.replaceChildren();
  const savedHead = mk("div", "saved-places__head");
  const savedBackBtn = mk("button", "back-btn");
  savedBackBtn.type = "button";
  savedBackBtn.setAttribute("aria-label", "Back from my places");
  savedBackBtn.innerHTML = UI_ICONS.back;
  savedBackBtn.addEventListener("click", () => closeSavedList());
  savedHead.append(savedBackBtn, mk("span", "saved-places__title", "My places"));
  listBox.appendChild(savedHead);
  if (survey.length === 0 && surveyPaths.length === 0) {
    listBox.appendChild(mk("div", "saved-places__empty", "Nothing saved yet. Use Add place to contribute a campus location or pedestrian path."));
    return;
  }
  for (const s of [...survey].reverse()) {
    const wrap = mk("div", "saved-place-wrap");
    const row = mk("div", "saved-place");
    const label = mk("div", "saved-place__label");
    label.append(
      mk("div", "", s.name),
      mk("div", "saved-place__category", `${s.category.replace(/_/g, " ")}${s.linked_id ? " · correction report" : ""}`)
    );
    label.addEventListener("click", () => {
      map.flyTo({ center: [s.lng, s.lat], zoom: 18 });
    });
    const actions = mk("div", "saved-place__actions");
    actions.appendChild(surveyStatusChip(s.status));
    const editBtn = mk("button", "button button--secondary button--small", "Edit");
    editBtn.type = "button";
    editBtn.addEventListener("click", () => startEditSurvey(s));
    actions.appendChild(editBtn);
    if (s.status === "provisional") {
      const submitBtn = mk("button", "button button--secondary button--small", "Submit");
      submitBtn.type = "button";
      submitBtn.addEventListener("click", () => setSurveyStatus(s.id, "submitted"));
      actions.appendChild(submitBtn);
    } else if (s.status === "submitted") {
      const verifyBtn = mk("button", "button button--primary button--small", "Verify");
      verifyBtn.type = "button";
      verifyBtn.addEventListener("click", () => setSurveyStatus(s.id, "verified"));
      const rejectBtn = mk("button", "button button--secondary button--small", "Reject");
      rejectBtn.type = "button";
      rejectBtn.addEventListener("click", () => setSurveyStatus(s.id, "rejected"));
      actions.append(verifyBtn, rejectBtn);
    }
    const del = mk("button", "button button--secondary button--small", "Delete");
    del.type = "button";
    let armed = false;
    del.addEventListener("click", () => {
      if (!armed) {
        armed = true;
        del.textContent = "Sure?";
        window.setTimeout(() => {
          armed = false;
          del.textContent = "Delete";
        }, 3000);
        return;
      }
      survey = survey.filter((x) => x.id !== s.id);
      saveSurvey();
      refreshSurveyLayer();
      updateCounts();
      renderSurveyList();
    });
    actions.appendChild(del);
    row.append(label, actions);
    wrap.appendChild(row);
    listBox.appendChild(wrap);
  }
  if (surveyPaths.length > 0) {
    listBox.appendChild(mk("div", "panel-section-title", `Pedestrian paths (${surveyPaths.length})`));
    for (const p of [...surveyPaths].reverse()) {
      const row = mk("div", "saved-place");
      const label = mk("div", "saved-place__label");
      label.append(
        mk("div", "", p.name),
        mk("div", "saved-place__category", `path · ${fmtRouteDistance(pathLengthM(p.points))} · ${p.points.length} points`)
      );
      label.addEventListener("click", () => {
        const bounds = p.points.reduce((b, c) => b.extend(c), new maplibregl.LngLatBounds(p.points[0], p.points[0]));
        map.fitBounds(bounds, { padding: 80, duration: 600 });
      });
      const actions = mk("div", "saved-place__actions");
      actions.appendChild(surveyStatusChip(p.status));
      const del = mk("button", "button button--secondary button--small", "Delete");
      del.type = "button";
      let armed = false;
      del.addEventListener("click", () => {
        if (!armed) {
          armed = true;
          del.textContent = "Sure?";
          window.setTimeout(() => { armed = false; del.textContent = "Delete"; }, 3000);
          return;
        }
        surveyPaths = surveyPaths.filter((x) => x.id !== p.id);
        saveSurveyPaths();
        refreshSurveyPathLayer();
        updateCounts();
        renderSurveyList();
      });
      actions.appendChild(del);
      row.append(label, actions);
      listBox.appendChild(row);
    }
  }
}

function saveCurrent(force = false): void {
  const name = nameInput.value.trim();
  if (!name) return;
  if (pathModeToggle.checked) {
    // Pedestrian path mode: validate the drafted line before saving.
    if (pathDraft.length < 2) { toast("Tap at least two points on the map to draw this path."); return; }
    const len = pathLengthM(pathDraft);
    if (len < 20) { toast("That path is under 20 m — add more points or check the taps."); return; }
    const path: SurveyPath = {
      id: `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      notes: notesInput.value.trim(),
      status: pendingLinkId ? "submitted" : "provisional",
      points: [...pathDraft],
      collected_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    surveyPaths.push(path);
    saveSurveyPaths();
    refreshSurveyPathLayer();
    updateCounts();
    if (listBox.classList.contains("saved-places--open")) renderSurveyList();
    stopAdding();
    toast(`Saved path "${name}" (${fmtRouteDistance(len)}) as ${path.status}. Export when you are done collecting.`);
    return;
  }
  if (!pending) return;
  const pendingPoint = pending;
  if (!force && !editingId) {
    const dup = [...places, ...surveyAsPlaces()].find((x) =>
      haversineM([pendingPoint.lng, pendingPoint.lat], [x.properties.centroid_lng, x.properties.centroid_lat]) < 30 &&
      normalizeText(x.properties.common_name) === normalizeText(name));
    if (dup) {
      showModal({
        title: "Possible duplicate",
        icon: "warn",
        body: `"${dup.properties.common_name}" already exists within 30 m of this spot. Save anyway as a separate record?`,
        actions: [{ label: "Save anyway", onClick: () => saveCurrent(true) }],
      });
      return;
    }
  }
  const aliases = aliasInput.value.split(",").map((a) => a.trim()).filter((a) => a.length > 0);
  const photograph = photoInput.value.trim() || undefined;
  if (editingId) {
    const idx = survey.findIndex((x) => x.id === editingId);
    if (idx >= 0) {
      survey[idx] = {
        ...survey[idx],
        name,
        category: catSelect.value,
        aliases,
        notes: notesInput.value.trim(),
        photograph,
        lng: pending.lng,
        lat: pending.lat,
        method: pending.method,
        accuracy_m: pending.accuracy,
        updated_at: new Date().toISOString(),
      };
    }
    saveSurvey();
    refreshSurveyLayer();
    updateCounts();
    if (listBox.classList.contains("saved-places--open")) renderSurveyList();
    stopAdding();
    toast(`Updated "${name}".`);
    return;
  }
  const item: SurveyItem = {
    id: `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name,
    category: catSelect.value,
    aliases,
    notes: notesInput.value.trim(),
    photograph,
    lng: pending.lng,
    lat: pending.lat,
    method: pending.method,
    accuracy_m: pending.accuracy,
    collected_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    status: pendingLinkId ? "submitted" : "provisional",
    linked_id: pendingLinkId ?? undefined,
  };
  survey.push(item);
  saveSurvey();
  refreshSurveyLayer();
  updateCounts();
  if (listBox.classList.contains("saved-places--open")) renderSurveyList();
  const wasReport = Boolean(pendingLinkId);
  stopAdding();
  toast(wasReport ? `Report for "${name}" submitted for review.` : `Saved "${name}" as provisional. Export when you are done.`);
}

addBtn.addEventListener("click", () => (adding ? requestCloseAdding() : startAdding()));
cancelBtn.addEventListener("click", () => requestCloseAdding());
saveBtn.addEventListener("click", () => saveCurrent());
nameInput.addEventListener("input", updateSaveState);
exportBtn.addEventListener("click", exportSurvey);
importBtn.addEventListener("click", () => importInput.click());
importInput.addEventListener("change", () => {
  const file = importInput.files?.[0];
  if (file) void importSurveyFile(file);
  importInput.value = "";
});
listBtn.addEventListener("click", () => {
  if (listBox.classList.contains("saved-places--open")) closeSavedList();
  else openSavedList();
});
// Escape for the editor is handled centrally by dismissTopmost() so it
// prompts about unsaved changes instead of discarding them silently.

gpsBtn.addEventListener("click", () => {
  if (!("geolocation" in navigator)) {
    toast("This browser has no GPS support. Tap the map instead.");
    return;
  }
  gpsBtn.disabled = true;
  gpsBtn.textContent = "Getting location...";
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      gpsBtn.disabled = false;
      gpsBtn.textContent = "Use my location";
      const { longitude, latitude, accuracy } = pos.coords;
      userLocation = [longitude, latitude];
      userMarker.setLngLat(userLocation).addTo(map);
      setPending({ lng: longitude, lat: latitude, method: "gps", accuracy });
      map.flyTo({ center: [longitude, latitude], zoom: 18 });
    },
    (err) => {
      gpsBtn.disabled = false;
      gpsBtn.textContent = "Use my location";
      toast(
        err.code === err.PERMISSION_DENIED
          ? "Location was blocked. Allow it for this site, or tap the map instead."
          : "Could not get your location. Tap the map instead."
      );
    },
    { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
  );
});

map.on("click", (e) => {
  if (document.body.classList.contains("studio-open")) return; // Studio interprets map clicks itself
  if (handlePlaceWizardMapClick(e.lngLat)) return; // Add-a-Place wizard is picking a location/boundary
  if (adding) {
    if (pathModeToggle.checked) {
      const pt: [number, number] = [e.lngLat.lng, e.lngLat.lat];
      const last = pathDraft[pathDraft.length - 1];
      if (last && haversineM(last, pt) < 2) { toast("That point is within 2 m of the last one — tap further along the path."); return; }
      pathDraft.push(pt);
      renderPathDraft();
      return;
    }
    setPending({ lng: e.lngLat.lng, lat: e.lngLat.lat, method: "map_tap", accuracy: null });
    return;
  }
  if (suppressNextMapDismiss) { suppressNextMapDismiss = false; return; }
  if (document.querySelector(".modal-backdrop")) return;
  // Marker/place click: the layer handlers open/update the selected place
  // (pushing a new history entry). Empty-map click: dismiss the top screen.
  const hitLayerIds = ["places-fill", "places-points", "survey-points", "custom-buildings-fill"].filter((id) => Boolean(map.getLayer(id)));
  const hits = hitLayerIds.length > 0 ? map.queryRenderedFeatures(e.point, { layers: hitLayerIds }) : [];
  if (hits.length > 0) return;
  hoverMarker.remove();
  dismissForEmptyMapClick();
});

function addSurveyLayers(): void {
  if (map.getSource("survey")) return;
  map.addSource("survey", { type: "geojson", data: surveyCollection() });
  map.addSource("survey-paths", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
  map.addLayer({
    id: "survey-paths-line",
    type: "line",
    source: "survey-paths",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#22c55e", "line-width": 3.5, "line-dasharray": [2, 1.6], "line-opacity": 0.9 },
  });
  refreshSurveyPathLayer();
  map.addLayer({
    id: "survey-points",
    type: "circle",
    source: "survey",
    paint: {
      "circle-radius": 8,
      "circle-color": "#16a34a",
      "circle-stroke-color": "#fff",
      "circle-stroke-width": 2,
    },
  });
  map.addLayer({
    id: "survey-labels",
    type: "symbol",
    source: "survey",
    minzoom: 15,
    layout: {
      "text-field": ["get", "name"],
      "text-font": ["Noto Sans Bold"],
      "text-size": 12,
      "text-offset": [0, 1.5],
      "text-anchor": "top",
      "text-max-width": 12,
      "text-allow-overlap": false,
    },
    paint: {
      "text-color": "#17232a",
      "text-halo-color": "#fff",
      "text-halo-width": 2,
      "text-halo-blur": 0.5,
    },
  });
  map.on("click", "survey-points", (e) => {
    if (adding || document.body.classList.contains("studio-open")) return;
    const id = e.features?.[0]?.properties?.id;
    const pl = surveyAsPlaces().find((x) => x.properties.id === id);
    if (pl) {
      showLocationDetails(pl);
      showPopup(pl.properties);
    }
  });
  map.on("mouseenter", "survey-points", () => (map.getCanvas().style.cursor = "pointer"));
  map.on("mouseleave", "survey-points", () => (map.getCanvas().style.cursor = adding ? "crosshair" : ""));
  setLayerGroupVisibility(["survey-points"], mapPreferences.surveyPins);
  setLayerGroupVisibility(["survey-labels"], mapPreferences.surveyPins && mapPreferences.placeLabels);
  setLayerGroupVisibility(["places-labels"], mapPreferences.placeLabels);
}

updateCounts();

// --- data layers ---------------------------------------------------------

type FC = { type: "FeatureCollection"; features: unknown[] };

// Accepts a normal GeoJSON file or newline-delimited features (one per line).
async function loadGeoJSON(url: string): Promise<FC> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  const text = await res.text();
  try {
    return JSON.parse(text) as FC;
  } catch {
    const features = text
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as unknown);
    return { type: "FeatureCollection", features };
  }
}

// Machine-detected footprints (Google/Microsoft via Overture Maps, ODbL) plus unnamed OSM buildings. Shapes only: no names.
async function addOvertureBuildings(): Promise<void> {
  try {
    const data = await loadGeoJSON("/campus_buildings.geojson");
    map.addSource("overture", {
      type: "geojson",
      data: data as unknown as maplibregl.GeoJSONSourceSpecification["data"],
    });
    sourceStatus.set("Overture footprints", `loaded ${data.features.length} features`);
    map.addLayer({
      id: "overture-fill",
      type: "fill",
      source: "overture",
      minzoom: 14,
      paint: {
        "fill-color": "#6b7280",
        // faint = low-confidence detection (confidence < 0.70)
        "fill-opacity": ["case", ["get", "low_confidence"], 0.15, 0.4],
      },
    });
    map.addLayer({
      id: "overture-outline",
      type: "line",
      source: "overture",
      minzoom: 14,
      paint: { "line-color": "#374151", "line-width": 0.6 },
    });
    map.addLayer({
      id: "overture-3d",
      type: "fill-extrusion",
      source: "overture",
      minzoom: 15,
      paint: {
        "fill-extrusion-color": ["case", ["get", "low_confidence"], "#7c8ca3", "#64748b"],
        "fill-extrusion-height": [
          "case",
          [">", ["to-number", ["coalesce", ["get", "footprint_area_m2"], 0]], 1200], 12,
          [">", ["to-number", ["coalesce", ["get", "footprint_area_m2"], 0]], 500], 8,
          [">", ["to-number", ["coalesce", ["get", "footprint_area_m2"], 0]], 150], 5.5,
          3.5,
        ],
        "fill-extrusion-base": 0,
        "fill-extrusion-opacity": ["case", ["get", "low_confidence"], 0.42, 0.72],
      },
      layout: { visibility: "visible" },
    });
    console.info(`Approximate 3D building shapes available from ${data.features.length} detected footprints.`);

    // Unnamed buildings already mapped in OpenStreetMap (a little darker)
    const ctx = await loadGeoJSON("/context_buildings.geojson");
    map.addSource("context", {
      type: "geojson",
      data: ctx as unknown as maplibregl.GeoJSONSourceSpecification["data"],
    });
    sourceStatus.set("OSM context footprints", `loaded ${ctx.features.length} features`);
    map.addLayer({
      id: "context-fill",
      type: "fill",
      source: "context",
      minzoom: 14,
      paint: { "fill-color": "#4b5563", "fill-opacity": 0.5 },
    });
    map.addLayer({
      id: "context-outline",
      type: "line",
      source: "context",
      minzoom: 14,
      paint: { "line-color": "#1f2937", "line-width": 0.8 },
    });
    map.addLayer({
      id: "context-3d",
      type: "fill-extrusion",
      source: "context",
      minzoom: 15,
      paint: {
        "fill-extrusion-color": "#94a3b8",
        "fill-extrusion-height": [
          "case",
          [">", ["to-number", ["coalesce", ["get", "levels"], 0]], 0],
          ["*", ["to-number", ["get", "levels"]], 3.2],
          [">", ["to-number", ["coalesce", ["get", "footprint_area_m2"], 0]], 1000], 9,
          [">", ["to-number", ["coalesce", ["get", "footprint_area_m2"], 0]], 400], 6,
          3.5,
        ],
        "fill-extrusion-base": 0,
        "fill-extrusion-opacity": 0.86,
      },
      layout: { visibility: "visible" },
    });
    applyFootprintVisibility();
  } catch (err) {
    sourceStatus.set("Building footprints", err instanceof Error ? err.message : "failed to load");
    console.warn("Building footprints not loaded:", err);
  }
}

map.on("load", async () => {
  const styleLayers = map.getStyle().layers ?? [];
  baseStyleLayerIds = styleLayers.map((layer) => layer.id);

  // Configure Esri ArcGIS satellite imagery with API key from environment
  const arcgisKey = import.meta.env.VITE_ARCGIS_KEY;
  const satelliteTiles = arcgisKey
    ? [`https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token=${arcgisKey}`]
    : ["https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}"];

  map.addSource("satellite-imagery", {
    type: "raster",
    tiles: satelliteTiles,
    tileSize: 256,
    maxzoom: 17,
    attribution: "Imagery © Esri, Vantor, Earthstar Geographics, and the GIS User Community",
  });
  map.addLayer({
    id: "satellite-imagery",
    type: "raster",
    source: "satellite-imagery",
    layout: { visibility: "none" },
    paint: { "raster-fade-duration": 250 },
  }, styleLayers.find((layer) => layer.type === "symbol")?.id);
  if (map.getLayer("building-3d")) map.setLayoutProperty("building-3d", "visibility", "none");
  satelliteLayerReady = true;
  sourceStatus.set("OpenFreeMap style", "loaded");
  map.on("sourcedata", (event) => {
    if (event.sourceId) sourceStatus.set(event.sourceId, event.isSourceLoaded ? "loaded" : "loading");
    refreshDiagnostics();
  });
  if (mapPreferences.buildings3d || mapPreferences.terrain) map.easeTo({ pitch: 52, duration: 0 });
  if (mapPreferences.terrain) setTerrain(true);
  await addOvertureBuildings(); // drawn first so named places sit on top
  try {
    const res = await fetch("/places.geojson", { cache: "no-cache" });
    if (!res.ok) throw new Error(`places.geojson: HTTP ${res.status}`);
    const data = await res.json();
    places = data.features as Place[];
    // Optional enrichment: public/place-details.json maps place id ->
    // { photograph?, description? } (real photos/descriptions added by the
    // project owner; safely ignored when absent or invalid).
    try {
      const detRes = await fetch("/place-details.json", { cache: "no-cache" });
      if (detRes.ok) {
        const details = (await detRes.json()) as Record<string, { photograph?: unknown; image?: unknown; photos?: unknown; description?: unknown }>;
        if (details && typeof details === "object") {
          for (const f of places) {
            const d = details[f.properties.id];
            if (!d || typeof d !== "object") continue;
            const rawPhotos: unknown[] = [];
            if (Array.isArray(d.photos)) rawPhotos.push(...d.photos);
            if (typeof d.photograph === "string") rawPhotos.push(d.photograph);
            else if (Array.isArray(d.photograph)) rawPhotos.push(...d.photograph);
            if (typeof d.image === "string") rawPhotos.push(d.image);
            const photoList = [...new Set(rawPhotos.filter((u): u is string => typeof u === "string" && /^(https?:\/\/|\/)/.test(u)))];
            if (photoList.length > 0) {
              f.properties.photos = photoList;
              f.properties.photograph = photoList[0];
            }
            if (typeof d.description === "string" && d.description.trim()) f.properties.description = d.description.trim();
          }
          if (selectedPlace) showLocationDetails(selectedPlace);
        }
      }
    } catch {
      // Enrichment file is optional — surveyed data above remains authoritative.
    }
    map.addSource("places", { type: "geojson", data });
    sourceStatus.set("Named places", `loaded ${places.length} features`);

    map.addLayer({
      id: "places-fill",
      type: "fill",
      source: "places",
      paint: {
        "fill-color": ["case", ["get", "needs_review"], "#b44545", "#3b82f6"],
        "fill-opacity": [
          "match",
          ["get", "category"],
          ["grounds", "residential_area", "parking", "water"],
          0.12,
          0.45,
        ],
      },
    });
    map.addLayer({
      id: "places-outline",
      type: "line",
      source: "places",
      filter: ["!=", ["geometry-type"], "Point"],
      paint: { "line-color": "#0f172a", "line-width": 1 },
    });
    map.addLayer({
      id: "places-points",
      type: "circle",
      source: "places",
      filter: ["==", ["geometry-type"], "Point"],
      paint: {
        "circle-radius": 6,
        "circle-color": "#3b82f6",
        "circle-stroke-color": "#fff",
        "circle-stroke-width": 2,
      },
    });
    map.addLayer({
      id: "places-3d",
      type: "fill-extrusion",
      source: "places",
      filter: ["all", ["!=", ["geometry-type"], "Point"], ["!=", ["get", "has_model"], true], ["!=", ["in", ["get", "category"], ["literal", ["grounds", "residential_area", "parking", "water", "recreation", "venue", "covered_walkway", "transport", "entrance", "other"]]], true]],
      paint: {
        "fill-extrusion-color": ["case", ["get", "needs_review"], "#b44545", "#3b82f6"],
        "fill-extrusion-height": [
          "case",
          [">", ["to-number", ["coalesce", ["get", "height_est_m"], 0]], 0], ["to-number", ["get", "height_est_m"]],
          [">", ["to-number", ["coalesce", ["get", "levels"], 0]], 0], ["*", ["to-number", ["get", "levels"]], 3.2],
          [">", ["to-number", ["coalesce", ["get", "footprint_area_m2"], 0]], 1000], 9,
          [">", ["to-number", ["coalesce", ["get", "footprint_area_m2"], 0]], 400], 6,
          3.5,
        ],
        "fill-extrusion-base": 0,
        "fill-extrusion-opacity": 0.82,
      },
      layout: { visibility: "visible" },
    });
    map.addLayer({
      id: "places-labels",
      type: "symbol",
      source: "places",
      minzoom: 14,
      layout: {
        "text-field": ["get", "common_name"],
        "text-font": ["Noto Sans Bold"],
        "text-size": 12,
        "text-offset": [0, 1.2],
        "text-anchor": "top",
        "text-max-width": 14,
        "text-allow-overlap": false,
      },
      paint: {
        "text-color": "#0f172a",
        "text-halo-color": "#fff",
        "text-halo-width": 2,
        "text-halo-blur": 0.5,
      },
    });
    applyFootprintVisibility();
    buildChipCategories();
    renderChips();
    renderQuickAccess();
    refreshPlaceDatalists();
    mergeCachedOsmPlaces();
    mergePublishedStudioOnLoad();
    const publicFeaturesPromise = fetchPublicStudioFeatures();
    syncLayerBar();
    updateStatusBar();
    hideSplash();
    // Initial hash route (#/places, #/studio, #/place/<id>, …) rendered once
    // data is ready; the entry already sits at history index 0, so Back
    // from it falls back to Home instead of leaving the app.
    let hadInitialPlace = false;
    if (pendingInitialScreen) {
      const initialScreen = pendingInitialScreen;
      pendingInitialScreen = null;
      hadInitialPlace = initialScreen.type === "place";
      // A backend-published place may only exist after the public feed merge.
      if (initialScreen.type === "place") {
        await Promise.race([publicFeaturesPromise.catch(() => undefined), new Promise((r) => window.setTimeout(r, 3000))]);
      }
      renderScreen(initialScreen, "init");
    }
    // Deep link: ?place=<id> (Share buttons produce these)
    const deepLinkId = hadInitialPlace ? null : new URLSearchParams(location.search).get("place");
    if (deepLinkId) {
      const linked = places.find((x) => x.properties.id === deepLinkId);
      if (linked) {
        window.setTimeout(() => selectPlace(linked), 350);
      }
    }

    for (const layer of ["places-fill", "places-points"]) {
      map.on("click", layer, (e) => {
        if (adding || document.body.classList.contains("studio-open")) return;
        const id = e.features?.[0]?.properties?.id;
        const pl = places.find((x) => x.properties.id === id);
        if (pl) {
          showLocationDetails(pl);
          showPopup(pl.properties);
        }
      });
      map.on("mouseenter", layer, () => (map.getCanvas().style.cursor = "pointer"));
      map.on("mouseleave", layer, () => (map.getCanvas().style.cursor = ""));
    }
  } catch (err) {
    console.error("Failed to load places:", err);
    const msg = document.createElement("div");
    msg.textContent = "Could not load place data. Check that public/places.geojson exists.";
    msg.className = "data-error";
    document.body.appendChild(msg);
    hideSplash();
  }
  try {
    await loadBundledSurvey();
  } catch (err) {
    console.warn("Bundled survey data could not be loaded:", err);
  }
  addSurveyLayers(); // last, so the green pins sit on top
});
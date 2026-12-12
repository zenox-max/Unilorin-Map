// UNILORIN Map — Graphics quality profiles (hardware-adaptive photoreal 3D).
// Single source of truth for profile presets; the Studio layer maps a profile
// onto the existing appSettings.mapQuality ("auto"|"data-saver"|"balanced"|"high")
// so DPR caps, render caps and shadow toggles stay in one place (application.ts).

import type { HardwareCapabilities, QualityLevelSettings, QualityProfile } from "./building-models/types";

export type { HardwareCapabilities, QualityLevelSettings, QualityProfile };
export type EffectiveMapQuality = "saver" | "balanced" | "high";
export type MapQualitySetting = "auto" | "data-saver" | "balanced" | "high";

export const QUALITY_PRESETS: Record<QualityProfile, QualityLevelSettings> = {
  high: { pbr: true, shadows: true, ambientOcclusion: true, textureScale: 1.0, detailLevel: "full", lodDistance: 1.5, maxSimultaneousModels: 600 },
  balanced: { pbr: true, shadows: true, ambientOcclusion: false, textureScale: 0.75, detailLevel: "medium", lodDistance: 1.2, maxSimultaneousModels: 220 },
  performance: { pbr: false, shadows: false, ambientOcclusion: false, textureScale: 0.5, detailLevel: "simplified", lodDistance: 0.5, maxSimultaneousModels: 120 },
  automatic: { pbr: true, shadows: true, ambientOcclusion: false, textureScale: 0.75, detailLevel: "medium", lodDistance: 1.0, maxSimultaneousModels: 220 },
};

export const PROFILE_DESCRIPTIONS: Record<QualityProfile, string> = {
  high: "Detailed geometry, PBR materials, shadows, high-resolution textures.",
  balanced: "Detailed appearance, optimized textures, efficient lighting, appropriate LOD.",
  performance: "Coloured appearances and essential detail kept; simplified geometry, fewer shadows/effects, fewer simultaneous models.",
  automatic: "Detects device capability and adapts to measured frame rate.",
};

/** Graphics profile <-> existing mapQuality setting (one persisted preference). */
export const PROFILE_TO_MAP_SETTING: Record<QualityProfile, MapQualitySetting> = {
  high: "high", balanced: "balanced", performance: "data-saver", automatic: "auto",
};
export function profileForMapSetting(setting: MapQualitySetting): QualityProfile {
  return setting === "high" ? "high" : setting === "balanced" ? "balanced" : setting === "data-saver" ? "performance" : "automatic";
}

/** Detect rendering-relevant capability (never user-agent): WebGL2, renderer
 *  string via WEBGL_debug_renderer_info, device memory / cores when exposed. */
export function detectCapabilities(): HardwareCapabilities {
  const caps: HardwareCapabilities = {};
  try { caps.devicePixelRatio = window.devicePixelRatio || 1; } catch { caps.devicePixelRatio = 1; }
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") as WebGL2RenderingContext | WebGLRenderingContext | null;
    caps.webgl2 = !!gl;
    if (gl) {
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      const renderer = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "") : "";
      const low = renderer.toLowerCase();
      const integrated = /integrated|mali|adreno|powervr|llvmpipe|swiftshader/.test(low);
      const discrete = /geforce|radeon|rtx|gtx/.test(low);
      caps.gpuMemoryMB = discrete ? 2048 : integrated ? 256 : 1024;
    }
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch { caps.webgl2 = false; }
  try {
    const nav = navigator as Navigator & { deviceMemory?: number };
    if (typeof nav.deviceMemory === "number") caps.gpuMemoryMB = Math.min(caps.gpuMemoryMB ?? Infinity, nav.deviceMemory * 1024);
  } catch { /* optional */ }
  return caps;
}

export function selectProfile(capabilities?: HardwareCapabilities): QualityProfile {
  if (capabilities?.detectedProfile) return capabilities.detectedProfile;
  const mem = capabilities?.gpuMemoryMB;
  if (capabilities?.webgl2 === false) return "performance";
  if (mem !== undefined && mem <= 512) return "performance";
  if (mem !== undefined && mem >= 2048) return "high";
  return "automatic";
}

type ProfileListener = (profile: QualityProfile, settings: QualityLevelSettings) => void;
const listeners = new Set<ProfileListener>();
export function onProfileChange(fn: ProfileListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

let currentProfile: QualityProfile = "automatic";
let fpsEma = 0;
let lastEval = 0;
let tier: Extract<QualityProfile, "high" | "balanced" | "performance"> | null = null;

export function getProfile(): QualityProfile { return currentProfile; }
export function getSettings(): QualityLevelSettings { return QUALITY_PRESETS[currentProfile]; }
/** The effective preset after automatic/FPS tiering (what the layer renders with). */
export function getEffectiveSettings(): QualityLevelSettings {
  return QUALITY_PRESETS[currentProfile === "automatic" && tier ? tier : currentProfile];
}

export function setProfile(profile: QualityProfile, opts: { persist?: boolean } = {}): void {
  currentProfile = profile;
  tier = null;
  if (opts.persist !== false) {
    try { localStorage.setItem("unilorin-graphics-quality-v1", JSON.stringify({ profile, setAt: new Date().toISOString() })); } catch { /* optional */ }
  }
  for (const fn of listeners) { try { fn(profile, QUALITY_PRESETS[profile]); } catch { /* listener optional */ } }
}

/** Feed measured FPS (called from the building layer render loop). Only
 *  "automatic" re-tiers, at most once per 2.5s, one step at a time. */
export function feedFPS(fps: number): void {
  if (!Number.isFinite(fps) || fps <= 0) return;
  fpsEma = fpsEma === 0 ? fps : fpsEma * 0.9 + fps * 0.1;
  if (currentProfile !== "automatic") return;
  const now = performance.now();
  if (now - lastEval < 2500) return;
  lastEval = now;
  const order: Array<Extract<QualityProfile, "high" | "balanced" | "performance">> = ["high", "balanced", "performance"];
  const cur = tier ?? "balanced";
  const idx = order.indexOf(cur);
  let next = cur;
  if (fpsEma < 28 && idx < 2) next = order[idx + 1];
  else if (fpsEma >= 50 && idx > 0) next = order[idx - 1];
  if (next !== cur) {
    tier = next;
    for (const fn of listeners) { try { fn(currentProfile, QUALITY_PRESETS[next]); } catch { /* optional */ } }
  }
}

/** Initialise from `appSettings.mapQuality`-equivalent saved profile, else detect. */
export function initialiseGraphicsProfile(savedSetting?: MapQualitySetting): QualityProfile {
  if (savedSetting) { setProfile(profileForMapSetting(savedSetting), { persist: false }); return currentProfile; }
  try {
    const raw = localStorage.getItem("unilorin-graphics-quality-v1");
    const parsed = raw ? JSON.parse(raw) as { profile?: QualityProfile } : null;
    if (parsed?.profile && QUALITY_PRESETS[parsed.profile]) { setProfile(parsed.profile, { persist: false }); return currentProfile; }
  } catch { /* fall through to detection */ }
  const profile = selectProfile(detectCapabilities());
  setProfile(profile, { persist: false });
  return currentProfile;
}

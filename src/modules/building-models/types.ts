/* ============================================================================
 * UNILORIN Maps — Building model schema
 * ----------------------------------------------------------------------------
 * One authoritative geographic feature ID owns one linked model record.
 * Assets (imported GLB/GLTF data) are referenced from the model rather than
 * duplicated per feature. Values that are estimates are explicitly marked.
 * ========================================================================== */

export type RoofType = "flat" | "gable" | "hip" | "pyramid" | "shed" | "mansard" | "curved" | "custom";

export type MaterialPresetId =
  | "concrete" | "plaster" | "brick" | "stone" | "metal-roof" | "ceramic-roof"
  | "glass" | "tinted-glass" | "wood" | "aluminium" | "asphalt" | "tiles";

export interface MaterialSpec {
  preset: MaterialPresetId;
  color: string;
  roughness: number;
  metalness: number;
  /** 0..1; glass uses < 1 */
  opacity: number;
  /** Texture repeats per metre. */
  textureScale: number;
}

export interface RoofSpec {
  type: RoofType;
  heightM: number;
  overhangM: number;
  ridgeDirectionDeg: number;
  thicknessM: number;
  /** Curved roofs: number of arc segments (3–12). */
  curveSegments: number;
}

export interface WindowSpec {
  enabled: boolean;
  rows: number;
  /** Maximum windows per facade; the builder fits as many as the wall allows. */
  columns: number;
  widthM: number;
  heightM: number;
  sillM: number;
  spacingM: number;
  sides: "all" | "long" | "front";
  frame: MaterialSpec;
  glass: MaterialSpec;
}

export interface DoorSpec {
  enabled: boolean;
  widthM: number;
  heightM: number;
  /** Facade choice; "auto" uses the longest wall. */
  wall: "auto" | "front" | "back";
  canopy: boolean;
  columns: number;
  material: MaterialSpec;
}

export interface ComponentSpec {
  balconies: boolean;
  rooftopUnits: boolean;
  railings: boolean;
}

export interface ImportedModelSource {
  kind: "glb" | "gltf" | "obj";
  /** Data URL or same-origin asset URL (licensed assets only). */
  url: string;
  name: string;
  scale: number;
  rotationDeg: number;
  elevationM: number;
  attribution: string;
  license: string;
}

/** An authorised administrator-supplied photograph of this building, used
 *  as an appearance reference (never Google/Earth imagery). */
export interface ReferencePhoto {
  /** Data URL (downscaled JPEG) or same-origin URL. */
  url: string;
  label: "Front" | "Rear" | "Side" | "Roof" | "Entrance" | "Other";
  attribution?: string;
}

export interface BuildingModel {
  featureId: string;
  version: number;
  updatedAt: string;
  name: string;
  /** Values explicitly measured or explicitly estimated — never silently invented. */
  heightStatus: "measured" | "estimated";
  groundElevationM: number;
  heightM: number;
  floors: number;
  floorHeightM: number;
  roof: RoofSpec;
  materials: {
    wall: MaterialSpec;
    roof: MaterialSpec;
    foundation: MaterialSpec;
    column: MaterialSpec;
  };
  windows: WindowSpec;
  door: DoorSpec;
  components: ComponentSpec;
  templateId: string;
  imported: ImportedModelSource | null;
  /** Administrator reference photographs for this building (front/rear/side/roof/entrance). */
  referencePhotos?: ReferencePhoto[];
  validationStatus: "unvalidated" | "valid" | "warning";
  notes: string;
}

export type FootprintRings = Array<[number, number][]>;

export interface ModelVersionEntry {
  at: string;
  version: number;
  model: BuildingModel;
}

export const MODEL_STORAGE_KEY = "unilorin-building-models-v1";
export const MODEL_VERSIONS_KEY = "unilorin-building-model-versions-v1";

export function material(
  preset: MaterialPresetId,
  color: string,
  roughness: number,
  metalness: number,
  opacity = 1,
  textureScale = 0.35,
): MaterialSpec {
  return { preset, color, roughness, metalness, opacity, textureScale };
}

/** Neutral defaults: a plain modern institutional block, never a "finished" claim. */
export function createDefaultModel(featureId: string, name: string, overrides: Partial<BuildingModel> = {}): BuildingModel {
  const floors = Math.max(1, Math.round(overrides.floors ?? 3));
  const floorHeightM = overrides.floorHeightM ?? 3.2;
  const model: BuildingModel = {
    featureId,
    version: 1,
    updatedAt: new Date().toISOString(),
    name,
    heightStatus: "estimated",
    groundElevationM: 0,
    heightM: Math.max(3, Number(overrides.heightM ?? floors * floorHeightM)),
    floors,
    floorHeightM,
    roof: {
      type: "flat",
      heightM: 0.5,
      overhangM: 0.5,
      ridgeDirectionDeg: 0,
      thicknessM: 0.3,
      curveSegments: 6,
    },
    materials: {
      wall: material("concrete", "#c9c2b4", 0.86, 0.02),
      roof: material("ceramic-roof", "#8a4b3c", 0.72, 0.04),
      foundation: material("stone", "#7d7a72", 0.95, 0),
      column: material("plaster", "#e2ddd0", 0.8, 0),
    },
    windows: {
      enabled: true,
      rows: Math.max(1, floors),
      columns: 5,
      widthM: 1.5,
      heightM: 1.5,
      sillM: 1.0,
      spacingM: 1.4,
      sides: "all",
      frame: material("aluminium", "#d5d9df", 0.4, 0.7),
      glass: material("tinted-glass", "#7ea3b8", 0.12, 0.35, 0.68),
    },
    door: {
      enabled: true,
      widthM: 1.7,
      heightM: 2.5,
      wall: "auto",
      canopy: true,
      columns: 2,
      material: material("wood", "#5b3a24", 0.7, 0.05),
    },
    components: { balconies: false, rooftopUnits: true, railings: false },
    templateId: "modern-lecture",
    imported: null,
    referencePhotos: [],
    validationStatus: "unvalidated",
    notes: "",
  };
  return deepMerge(model, overrides);
}

export interface ModelTemplate {
  id: string;
  label: string;
  description: string;
  patch: Partial<BuildingModel>;
}

export const MODEL_TEMPLATES: ModelTemplate[] = [
  {
    id: "modern-lecture",
    label: "Modern university lecture block",
    description: "Flat roof, pale concrete, ribbon windows, double entrance columns",
    patch: {
      roof: { type: "flat", heightM: 0.6, overhangM: 0.6, ridgeDirectionDeg: 0, thicknessM: 0.35, curveSegments: 6 },
      materials: {
        wall: material("concrete", "#cfc8bb", 0.82, 0.03),
        roof: material("concrete", "#9aa0a6", 0.9, 0.02),
        foundation: material("stone", "#77736b", 0.95, 0),
        column: material("plaster", "#e5e0d4", 0.78, 0),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, columns: 7, widthM: 1.8, heightM: 1.6, rows: 4 },
      door: { ...createDefaultModel("x", "").door, columns: 2, canopy: true },
      components: { balconies: false, rooftopUnits: true, railings: false },
    },
  },
  {
    id: "traditional-institutional",
    label: "Traditional institutional building",
    description: "Hip ceramic roof, brick walls, punched windows, stone base",
    patch: {
      roof: { type: "hip", heightM: 3.2, overhangM: 0.8, ridgeDirectionDeg: 0, thicknessM: 0.35, curveSegments: 6 },
      materials: {
        wall: material("brick", "#9c5a45", 0.88, 0.01),
        roof: material("ceramic-roof", "#8f4636", 0.7, 0.05),
        foundation: material("stone", "#7a766c", 0.95, 0),
        column: material("plaster", "#ddd6c7", 0.8, 0),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 3, columns: 8, widthM: 1.3, heightM: 1.9, sillM: 1.1 },
    },
  },
  {
    id: "faculty-tower",
    label: "Multi-storey faculty building",
    description: "Six-storey flat block with glazed stair core and roof plant",
    patch: {
      heightM: 22,
      floors: 6,
      floorHeightM: 3.5,
      roof: { type: "flat", heightM: 0.8, overhangM: 0.4, ridgeDirectionDeg: 0, thicknessM: 0.4, curveSegments: 6 },
      materials: {
        wall: material("plaster", "#d8d2c6", 0.8, 0.02),
        roof: material("concrete", "#8a8f95", 0.9, 0.02),
        foundation: material("stone", "#6f6b63", 0.95, 0),
        column: material("concrete", "#b9b4a8", 0.85, 0.02),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 6, columns: 6, widthM: 1.6, heightM: 1.5 },
      components: { balconies: false, rooftopUnits: true, railings: false },
    },
  },
  {
    id: "hostel-block",
    label: "Hostel block",
    description: "Gable roof, painted plaster, balconies and railings",
    patch: {
      heightM: 13,
      floors: 4,
      roof: { type: "gable", heightM: 3, overhangM: 0.9, ridgeDirectionDeg: 0, thicknessM: 0.3, curveSegments: 6 },
      materials: {
        wall: material("plaster", "#d9c9a8", 0.85, 0.01),
        roof: material("metal-roof", "#6b7280", 0.55, 0.35),
        foundation: material("concrete", "#8f8a80", 0.9, 0),
        column: material("plaster", "#e4d8bd", 0.8, 0),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 4, columns: 9, widthM: 1.2, heightM: 1.2, sillM: 1.0, spacingM: 1.1 },
      components: { balconies: true, rooftopUnits: false, railings: true },
    },
  },
  {
    id: "auditorium",
    label: "Auditorium",
    description: "Curved metal roof, buttressed walls, tall entrance",
    patch: {
      heightM: 16,
      floors: 2,
      roof: { type: "curved", heightM: 5, overhangM: 1.2, ridgeDirectionDeg: 0, thicknessM: 0.35, curveSegments: 9 },
      materials: {
        wall: material("concrete", "#bdb6a8", 0.85, 0.02),
        roof: material("metal-roof", "#8b929a", 0.45, 0.5),
        foundation: material("stone", "#6f6a60", 0.95, 0),
        column: material("concrete", "#ccc5b6", 0.85, 0.02),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 1, columns: 4, widthM: 2.0, heightM: 3.4, sillM: 1.2 },
      door: { ...createDefaultModel("x", "").door, widthM: 3.4, heightM: 4, columns: 4, canopy: true },
    },
  },
  {
    id: "library",
    label: "Library",
    description: "Flat roof, stone and plaster, colonnade entrance",
    patch: {
      heightM: 15,
      floors: 3,
      roof: { type: "flat", heightM: 0.7, overhangM: 0.8, ridgeDirectionDeg: 0, thicknessM: 0.4, curveSegments: 6 },
      materials: {
        wall: material("stone", "#b7ab95", 0.92, 0.01),
        roof: material("concrete", "#8f949a", 0.9, 0.02),
        foundation: material("stone", "#736d61", 0.95, 0),
        column: material("plaster", "#e8e1d1", 0.78, 0),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 3, columns: 6, widthM: 1.4, heightM: 2.1, sillM: 1.2 },
      door: { ...createDefaultModel("x", "").door, columns: 6, canopy: true },
    },
  },
  {
    id: "laboratory-complex",
    label: "Laboratory complex",
    description: "Concrete service block, flat roof, plant equipment",
    patch: {
      heightM: 12,
      floors: 3,
      roof: { type: "flat", heightM: 0.5, overhangM: 0.3, ridgeDirectionDeg: 0, thicknessM: 0.35, curveSegments: 6 },
      materials: {
        wall: material("concrete", "#c4c0b8", 0.9, 0.02),
        roof: material("concrete", "#85898f", 0.92, 0.02),
        foundation: material("concrete", "#7b776e", 0.94, 0),
        column: material("aluminium", "#b8bec6", 0.4, 0.6),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 3, columns: 8, widthM: 1.2, heightM: 1.1, sillM: 1.4 },
      components: { balconies: false, rooftopUnits: true, railings: false },
    },
  },
  {
    id: "sports-hall",
    label: "Sports hall",
    description: "Wide curved roof, aluminium cladding, high glazing",
    patch: {
      heightM: 14,
      floors: 1,
      floorHeightM: 7,
      roof: { type: "curved", heightM: 4.5, overhangM: 1.4, ridgeDirectionDeg: 90, thicknessM: 0.35, curveSegments: 10 },
      materials: {
        wall: material("metal-roof", "#aeb6bf", 0.5, 0.45),
        roof: material("metal-roof", "#7c848c", 0.42, 0.55),
        foundation: material("concrete", "#7d7970", 0.92, 0),
        column: material("aluminium", "#c3c9d0", 0.35, 0.65),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 1, columns: 6, widthM: 2.2, heightM: 3.4, sillM: 1.1 },
      door: { ...createDefaultModel("x", "").door, widthM: 3.2, heightM: 3.8, columns: 0, canopy: false },
    },
  },
  {
    id: "administrative",
    label: "Administrative building",
    description: "Symmetrical hip roof, cream plaster, formal entrance",
    patch: {
      heightM: 14,
      floors: 3,
      roof: { type: "hip", heightM: 3.4, overhangM: 0.9, ridgeDirectionDeg: 0, thicknessM: 0.4, curveSegments: 6 },
      materials: {
        wall: material("plaster", "#e0d6c2", 0.84, 0.02),
        roof: material("ceramic-roof", "#7d4436", 0.72, 0.04),
        foundation: material("stone", "#7b7468", 0.95, 0),
        column: material("plaster", "#eee7d7", 0.8, 0),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 3, columns: 7, widthM: 1.4, heightM: 1.8 },
      door: { ...createDefaultModel("x", "").door, columns: 4, canopy: true },
    },
  },
  {
    id: "cafeteria",
    label: "Cafeteria",
    description: "Shed roof, timber screens, open canopy",
    patch: {
      heightM: 5.5,
      floors: 1,
      roof: { type: "shed", heightM: 1.8, overhangM: 1.2, ridgeDirectionDeg: 0, thicknessM: 0.25, curveSegments: 6 },
      materials: {
        wall: material("plaster", "#ddd2bd", 0.86, 0.01),
        roof: material("metal-roof", "#8d5e3f", 0.55, 0.3),
        foundation: material("concrete", "#817b70", 0.92, 0),
        column: material("wood", "#7a5637", 0.72, 0.02),
      },
      windows: { ...createDefaultModel("x", "").windows, enabled: true, rows: 1, columns: 5, widthM: 1.8, heightM: 1.4, sillM: 0.9 },
      door: { ...createDefaultModel("x", "").door, widthM: 3.2, heightM: 2.8, columns: 2, canopy: true },
    },
  },
];

export function applyTemplate(model: BuildingModel, template: ModelTemplate): BuildingModel {
  return deepMerge(structuredClone(model), template.patch);
}

function deepMerge<T>(base: T, patch: Partial<T>): T {
  const out = base as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (value && typeof value === "object" && !Array.isArray(value) && out[key] && typeof out[key] === "object" && !Array.isArray(out[key])) {
      out[key] = deepMerge(out[key], value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

export function cloneModel(model: BuildingModel): BuildingModel {
  return structuredClone(model);
}

/** Pure model validation (no rendering dependency — safe for the main bundle). */
export function validateModel(model: BuildingModel): string[] {
  const problems: string[] = [];
  if (!Number.isFinite(model.heightM) || model.heightM <= 0) problems.push("Building height must be greater than 0 m.");
  if (model.heightM > 300) problems.push("Building height over 300 m is implausible for this campus.");
  if (!Number.isFinite(model.floors) || model.floors < 1) problems.push("Floor count must be at least 1.");
  if (model.roof.heightM < 0) problems.push("Roof height cannot be negative.");
  if (model.roof.type === "curved" && model.roof.curveSegments < 3) problems.push("Curved roofs need at least 3 segments.");
  if (model.imported && (!model.imported.url || !model.imported.license.trim())) {
    problems.push("An imported model needs a source URL and a licence/attribution.");
  }
  if (model.groundElevationM < -10) problems.push("The model is positioned more than 10 m below ground.");
  return problems;
}

// --- Hardware and quality types for graphics settings ---

/** Hardware capability detection result. */
export interface HardwareCapabilities {
  /** Approximate GPU memory in MB */
  gpuMemoryMB?: number;
  /** WebGL2 capabilities */
  webgl2?: boolean;
  /** Device pixel ratio */
  devicePixelRatio?: number;
  /** Profile pre-selected by the caller (honoured by selectQualityProfile). */
  detectedProfile?: QualityProfile;
}

/** Quality level settings that control rendering behaviour. */
export interface QualityLevelSettings {
  /** Enable PBR materials and physically based rendering */
  pbr: boolean;
  /** Enable real-time shadows */
  shadows: boolean;
  /** Enable ambient occlusion */
  ambientOcclusion: boolean;
  /** Texture resolution scale (1.0 = native, 0.5 = half res) */
  textureScale: number;
  /** Geometry detail level */
  detailLevel: "full" | "medium" | "simplified";
  /** LOD transition distance multiplier */
  lodDistance: number;
  /** Maximum simultaneous building models */
  maxSimultaneousModels: number;
}

/** Quality profile — one of 'high', 'balanced', 'performance', 'automatic'. */
export type QualityProfile = "high" | "balanced" | "performance" | "automatic";

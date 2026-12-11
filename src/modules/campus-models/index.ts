import { config } from "./module.config";
import type { ModuleDefinition } from "../../core/registry/types";
import { CampusModelViewer } from "./viewer";

export type CampusBuilding = {
  id: string;
  name: string;
  category: string;
  footprint: unknown;
  geometryType: "Polygon" | "MultiPolygon";
  height_m: number | null;
  floors: number | null;
  heightStatus: "verified" | "estimated" | "unknown";
  roofType: string | null;
  photograph: string | null;
  modelUrl: string | null;
  description: string | null;
  verificationStatus: "unverified" | "community-reviewed" | "field-verified";
};

export class CampusBuildingCatalog {
  private readonly buildings = new Map<string, CampusBuilding>();
  private sequence = 0;
  private viewer: CampusModelViewer | null = null;

  list(): CampusBuilding[] { return [...this.buildings.values()]; }
  get(id: string): CampusBuilding | undefined { return this.buildings.get(id); }
  setViewer(viewer: CampusModelViewer): void { this.viewer = viewer; }

  async importGeoJSON(file: File): Promise<{ imported: number; rejected: number }> {
    if (file.size > 25 * 1024 * 1024) throw new Error("GeoJSON import exceeds the 25 MB in-memory limit; use a server upload workflow for larger datasets.");
    const input: unknown = JSON.parse(await file.text());
    if (typeof input !== "object" || input === null || !Array.isArray((input as { features?: unknown }).features)) throw new Error("Expected a GeoJSON FeatureCollection.");
    let imported = 0;
    let rejected = 0;
    for (const [index, raw] of (input as { features: unknown[] }).features.entries()) {
      if (typeof raw !== "object" || raw === null) { rejected++; continue; }
      const feature = raw as { type?: unknown; id?: unknown; properties?: Record<string, unknown> | null; geometry?: { type?: unknown; coordinates?: unknown } | null };
      if (feature.type !== "Feature" || !feature.geometry || !["Polygon", "MultiPolygon"].includes(String(feature.geometry.type)) || !this.validCoordinates(feature.geometry.coordinates)) { rejected++; continue; }
      const id = typeof feature.properties?.id === "string" ? feature.properties.id : typeof feature.id === "string" ? feature.id : `imported-building-${++this.sequence}`;
      const props = feature.properties ?? {};
      const height = Number(props.height_m ?? props.height ?? props.height_est_m);
      const floors = Number(props.levels ?? props.floors);
      this.buildings.set(id, {
        id,
        name: typeof props.common_name === "string" ? props.common_name : typeof props.name === "string" ? props.name : `Imported building ${index + 1}`,
        category: typeof props.category === "string" ? props.category : "building",
        footprint: feature.geometry.coordinates,
        geometryType: feature.geometry.type as "Polygon" | "MultiPolygon",
        height_m: Number.isFinite(height) && height > 0 ? height : null,
        floors: Number.isFinite(floors) && floors > 0 ? floors : null,
        heightStatus: props.height_method === "measured" || props.height_source === "survey" ? "verified" : Number.isFinite(height) && height > 0 || Number.isFinite(floors) && floors > 0 ? "estimated" : "unknown",
        roofType: typeof props.roof_type === "string" ? props.roof_type : null,
        photograph: typeof props.photograph === "string" ? props.photograph : null,
        modelUrl: typeof props.model_url === "string" && /^https:\/\//.test(props.model_url) ? props.model_url : null,
        description: typeof props.description === "string" ? props.description : null,
        verificationStatus: props.verification_status === "field-verified" || props.verification_status === "community-reviewed" ? props.verification_status : "unverified",
      });
      imported++;
    }
    return { imported, rejected };
  }

  async importModel(file: File, buildingId: string, _baseUrl: string): Promise<string> {
    if (!/\.(glb|gltf)$/i.test(file.name)) throw new Error("Select a GLB or GLTF model file.");
    if (file.size > 100 * 1024 * 1024) throw new Error("Model exceeds the 100 MB in-memory limit; use a server upload workflow.");
    const building = this.buildings.get(buildingId);
    if (!building) throw new Error(`Unknown building '${buildingId}'. Import its footprint first.`);
    const objectUrl = URL.createObjectURL(file);
    try {
      if (file.name.toLowerCase().endsWith(".gltf")) {
        const gltf: unknown = JSON.parse(await file.text());
        const buffers = typeof gltf === "object" && gltf !== null && Array.isArray((gltf as { buffers?: unknown }).buffers) ? (gltf as { buffers: Array<{ uri?: unknown }> }).buffers : [];
        if (buffers.some((buffer) => typeof buffer.uri === "string" && !buffer.uri.startsWith("data:"))) throw new Error("GLTF external buffers require a colocated asset upload. Use a self-contained GLB or data-URI GLTF.");
      }
      if (!this.viewer) throw new Error("3D preview viewer is not initialized yet.");
      await this.viewer.load(objectUrl, buildingId);
      if (building.modelUrl?.startsWith("blob:")) URL.revokeObjectURL(building.modelUrl);
      building.modelUrl = objectUrl;
      return objectUrl;
    } catch (error) {
      URL.revokeObjectURL(objectUrl);
      throw error;
    }
  }

  toFeatureCollection(): { type: "FeatureCollection"; features: Array<{ type: "Feature"; id: string; properties: Record<string, unknown>; geometry: { type: string; coordinates: unknown } }> } {
    return {
      type: "FeatureCollection",
      features: this.list().map((building) => ({
        type: "Feature",
        id: building.id,
        properties: {
          id: building.id,
          common_name: building.name,
          category: building.category,
          height_est_m: building.height_m,
          levels: building.floors,
          height_method: building.heightStatus === "verified" ? "measured" : building.heightStatus === "estimated" ? "estimated from imported attributes" : "unknown; fallback display height only",
          needs_review: building.verificationStatus !== "field-verified",
          status: building.verificationStatus,
          footprint_area_m2: null,
          model_url: building.modelUrl,
          roof_type: building.roofType,
          photograph: building.photograph,
          description: building.description,
        },
        geometry: { type: building.geometryType, coordinates: building.footprint },
      })),
    };
  }

  private validCoordinates(value: unknown): boolean {
    const points: number[][] = [];
    const collect = (item: unknown): void => {
      if (Array.isArray(item) && typeof item[0] === "number" && typeof item[1] === "number") points.push(item as number[]);
      else if (Array.isArray(item)) item.forEach(collect);
    };
    collect(value);
    return points.length >= 4 && points.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[0] >= -180 && p[0] <= 180 && p[1] >= -90 && p[1] <= 90);
  }
}

const definition: ModuleDefinition = {
  id: config.id,
  register({ services, routes }) {
    const catalog = new CampusBuildingCatalog();
    const viewerHost = document.createElement("div");
    viewerHost.className = "campus-model-viewer-host";
    viewerHost.setAttribute("aria-label", "Imported campus building model preview");
    document.body.appendChild(viewerHost);
    const viewer = new CampusModelViewer(viewerHost);
    catalog.setViewer(viewer);
    services.register(config.id, "campus-building-catalog", catalog);
    routes.register(config.id, {
      method: "GET",
      path: "/api/campus/buildings",
      handler: () => Response.json(catalog.toFeatureCollection()),
    });
    return () => {
      for (const building of catalog.list()) if (building.modelUrl?.startsWith("blob:")) URL.revokeObjectURL(building.modelUrl);
      viewer.dispose();
      viewerHost.remove();
    };
  },
};

export { config };
export default definition;

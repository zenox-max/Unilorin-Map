import * as maplibregl from "maplibre-gl";
import * as THREE from "three";
import type { BuildingModel, FootprintRings, QualityLevelSettings, QualityProfile } from "./types";
import { buildBuildingGroup, disposeGroup, loadImportedModel } from "./procedural";
import { feedFPS } from "../graphics-settings";

export interface BuildingMapEntry {
  featureId: string;
  /** One or more footprint polygons (outer ring first, then holes). */
  polygons: FootprintRings[];
  model: BuildingModel;
  /** Explicitly modelled in the 3D editor (vs derived default). */
  modelled: boolean;
}

const FULL_DETAIL_ZOOM = 16.2;

/**
 * MapLibre custom layer that draws the architectural building models
 * (procedural or imported GLB/GLTF/OBJ) at their geographic positions from
 * the same stable feature IDs as the 2D dataset. Groups are rebuilt only
 * when the entry set changes; below the full-detail zoom a cheaper shell
 * (extruded walls + roof, no facade detail) is used.
 */
export class BuildingModelMapLayer implements maplibregl.CustomLayerInterface {
  id: string;
  type: "custom" = "custom";
  renderingMode: "3d" = "3d";

  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private map: maplibregl.Map | null = null;
  private groups = new Map<string, THREE.Group>();
  private importCache = new Map<string, Promise<THREE.Group | null>>();
  private importAttached = new Set<string>();
  private entries: BuildingMapEntry[] = [];
  private entryKey = "";
  private detail: "full" | "shell" = "shell";
  private forceFull = false;
  private qualitySig = "";
  private selectedFeatureId: string | null = null;
  private highlightBox: THREE.Box3Helper | null = null;
  private fpsLastT = 0;
  private fpsFrames = 0;
  private fpsAccumMs = 0;
  private sun: THREE.DirectionalLight | null = null;
  private readonly origin: [number, number];
  private disposed = false;
  /** Diagnostics exposed for tests / health panels. */
  debug = { groups: 0, fullDetail: false, entries: 0 };

  private onDebug: ((debug: typeof this.debug) => void) | undefined;

  constructor(id: string, origin: [number, number], onDebug?: (debug: typeof this.debug) => void) {
    this.id = id;
    this.origin = origin;
    this.onDebug = onDebug;
  }

  onAdd(map: maplibregl.Map, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.scene.add(new THREE.HemisphereLight(0xdfeaff, 0x4a4238, 1.15));
    const sun = new THREE.DirectionalLight(0xffffff, 2.1);
    sun.position.set(-60, -80, 120);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.left = -380; sun.shadow.camera.right = 380;
    sun.shadow.camera.top = 380; sun.shadow.camera.bottom = -380;
    sun.shadow.camera.near = 10; sun.shadow.camera.far = 600;
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 1.0;
    sun.shadow.camera.updateProjectionMatrix();
    this.sun = sun;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.shadowMap.type = THREE.PCFShadowMap; // PCFSoftShadowMap was removed in current three; PCF is the supported equivalent
    this.scene.add(sun);
    this.scene.add(sun.target);
    const fill = new THREE.DirectionalLight(0xbfd4ff, 0.55);
    fill.position.set(70, 60, 90);
    this.scene.add(fill);
    this.rebuild();
  }

  onRemove(): void {
    this.disposed = true;
    this.clearGroups();
    this.renderer?.dispose();
    this.renderer = null;
    this.map = null;
  }

  /** Replace the rendered building set. Safe to call frequently: unchanged
   *  sets (same IDs + model versions + footprints) are ignored. */
  sync(entries: BuildingMapEntry[]): void {
    const hashOf = (polygons: FootprintRings[]): string => {
      let h = 0;
      for (const poly of polygons) for (const ring of poly) for (const pt of ring) {
        h = (h * 31 + Math.round(pt[0] * 1e7)) | 0;
        h = (h * 31 + Math.round(pt[1] * 1e7)) | 0;
      }
      return String(h);
    };
    const key = entries.map((e) => `${e.featureId}@${e.model.version}:${e.model.updatedAt}:${hashOf(e.polygons)}:${e.modelled ? 1 : 0}`).join("|");
    this.entries = entries;
    if (key !== this.entryKey) {
      this.entryKey = key;
      this.rebuild();
    }
    this.map?.triggerRepaint();
  }

  forceRebuild(): void {
    this.entryKey = "";
    this.rebuild();
    this.map?.triggerRepaint();
  }

  /** Photorealistic mode: always render full facade detail (windows, doors,
   *  roofs) regardless of zoom; the shell LOD returns when turned off. */
  setForceFullDetail(v: boolean): void {
    if (this.forceFull === v) return;
    this.forceFull = v;
    this.entryKey = "";
    this.rebuild();
    this.map?.triggerRepaint();
  }

  /** Graphics profile from the Settings/Studio quality picker. `settings` is
   *  the effective preset (automatic may be FPS-tiered). No-op when unchanged,
   *  so FPS-tier callbacks cannot loop rebuilds. */
  setQualityProfile(profile: QualityProfile, settings?: QualityLevelSettings): void {
    const detailLevel = settings?.detailLevel ?? (profile === "high" ? "full" : profile === "performance" ? "simplified" : "medium");
    const shadows = settings?.shadows ?? profile !== "performance";
    const sig = `${profile}:${detailLevel}:${shadows ? 1 : 0}`;
    if (sig === this.qualitySig) return;
    this.qualitySig = sig;
    if (this.renderer) {
      this.renderer.shadowMap.enabled = shadows;
      const size = detailLevel === "full" ? 2048 : 1024;
      if (this.sun) {
        this.sun.castShadow = shadows;
        if (this.sun.shadow.mapSize.x !== size) {
          this.sun.shadow.mapSize.set(size, size);
          this.sun.shadow.map?.dispose();
          this.sun.shadow.map = null;
        }
      }
      if (this.renderer.shadowMap.enabled) this.renderer.shadowMap.needsUpdate = true;
    }
    this.entryKey = "";
    this.rebuild();
    this.map?.triggerRepaint();
  }

  /** Detail ceiling per profile: performance stays shell until very close,
   *  balanced respects full detail only from zoom 15.8, high always honours
   *  the photorealistic force-full request. Colours/roofs render in all tiers.
   *  Hysteresis: once full, stay full until zoom drops 0.3 below the entry
   *  threshold, so hovering at the boundary cannot thrash full rebuilds. */
  private wantedDetail(zoom: number): "full" | "shell" {
    const wasFull = this.detail === "full";
    if (this.qualitySig.includes(":simplified:")) {
      return (wasFull ? zoom >= 16.9 : zoom >= 17.2) ? "full" : "shell";
    }
    if (this.qualitySig.includes(":medium:")) {
      const enter = (this.forceFull && zoom >= 15.8) || zoom >= FULL_DETAIL_ZOOM;
      const exit = zoom < 15.5;
      return (wasFull && !exit) || enter ? "full" : "shell";
    }
    return (this.forceFull || zoom >= FULL_DETAIL_ZOOM) ? "full" : "shell";
  }

  /** True 3D picking: raycast the rendered building meshes at a MapLibre
   *  screen point (CSS px relative to the canvas). MapLibre's
   *  queryRenderedFeatures cannot see custom-layer geometry, and at pitch a
   *  click on a roof projects above the flat footprint, so vector queries
   *  miss photoreal buildings. Returns the canonical featureId or undefined. */
  pickAtPoint(point: { x: number; y: number }): string | undefined {
    if (!this.map || this.groups.size === 0) return undefined;
    const canvas = this.map.getCanvas();
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return undefined;
    const ndc = new THREE.Vector2(((point.x / rect.width) * 2 - 1), -((point.y / rect.height) * 2 - 1));
    this.scene.updateMatrixWorld(true);
    const raycaster = new THREE.Raycaster();
    // This layer's camera carries the whole geographic transform inside
    // projectionMatrix (matrixWorld stays identity), so unproject through
    // projectionMatrixInverse directly instead of setFromCamera.
    const nearP = new THREE.Vector3(ndc.x, ndc.y, -1).applyMatrix4(this.camera.projectionMatrixInverse);
    const farP = new THREE.Vector3(ndc.x, ndc.y, 1).applyMatrix4(this.camera.projectionMatrixInverse);
    raycaster.set(nearP, farP.sub(nearP).normalize());
    const targets: THREE.Object3D[] = [...this.groups.values()];
    const hits = raycaster.intersectObjects(targets, true);
    for (const hit of hits) {
      let obj: THREE.Object3D | null = hit.object;
      while (obj) {
        const fid = obj.userData.featureId as string | undefined;
        if (typeof fid === "string" && fid) return fid;
        obj = obj.parent;
      }
    }
    return undefined;
  }

  setShadowsEnabled(on: boolean): void {
    if (this.sun) this.sun.castShadow = on;
    this.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) m.needsUpdate = true;
      }
    });
  }

  /** Outline the selected building in the 3D scene (accent box following the
   *  picked feature across LOD rebuilds). Materials are cache-shared, so a
   *  helper box is used instead of mutating emissive on shared materials. */
  setSelectedFeatureId(id: string | null): void {
    if (this.selectedFeatureId === id) return;
    this.selectedFeatureId = id;
    this.refreshHighlightBox();
    this.map?.triggerRepaint();
  }

  private refreshHighlightBox(): void {
    if (this.highlightBox) {
      this.scene.remove(this.highlightBox);
      this.highlightBox.geometry.dispose();
      (this.highlightBox.material as THREE.Material).dispose();
      this.highlightBox = null;
    }
    if (!this.selectedFeatureId) return;
    const group = this.groups.get(this.selectedFeatureId);
    if (!group) return;
    const box = new THREE.Box3().setFromObject(group);
    if (box.isEmpty()) return;
    this.highlightBox = new THREE.Box3Helper(box, 0xe63946);
    (this.highlightBox.material as THREE.LineBasicMaterial).depthTest = false;
    this.highlightBox.renderOrder = 999;
    this.scene.add(this.highlightBox);
  }

  private clearGroups(): void {
    for (const group of this.groups.values()) {
      this.scene.remove(group);
      disposeGroup(group);
    }
    this.groups.clear();
    this.importAttached.clear();
    this.debug.groups = 0;
  }

  private offsetM(lngLat: [number, number]): [number, number] {
    const mx = 111320 * Math.cos((this.origin[1] * Math.PI) / 180);
    const my = 110540;
    return [(lngLat[0] - this.origin[0]) * mx, (lngLat[1] - this.origin[1]) * my];
  }

  private rebuild(): void {
    if (!this.renderer || !this.map) return;
    const zoom = this.map.getZoom();
    const wanted = this.wantedDetail(zoom);
    this.detail = wanted;
    this.clearGroups();
    for (const entry of this.entries) {
      const featureGroup = new THREE.Group();
      featureGroup.name = `building-${entry.featureId}`;
      featureGroup.userData.featureId = entry.featureId;
      let built = 0;
      for (const rings of entry.polygons) {
        if (entry.model.imported) {
          const imported = this.loadImported(entry);
          if (imported) {
            featureGroup.add(imported);
            built++;
            continue;
          }
        }
        const group = buildBuildingGroup(entry.model, rings, { detail: wanted });
        const origin = (group.userData.origin as [number, number] | undefined) ?? rings[0]?.[0] ?? this.origin;
        const [ox, oy] = this.offsetM(origin);
        group.position.x = ox;
        group.position.y = oy;
        featureGroup.add(group);
        built++;
      }
      if (built > 0) {
        this.groups.set(entry.featureId, featureGroup);
        this.scene.add(featureGroup);
      }
    }
    this.refreshHighlightBox();
    this.debug = { groups: this.groups.size, fullDetail: wanted === "full", entries: this.entries.length };
    if (this.renderer?.shadowMap.enabled) this.renderer.shadowMap.needsUpdate = true;
    this.onDebug?.(this.debug);
  }

  private loadImported(entry: BuildingMapEntry): THREE.Group | null {
    const src = entry.model.imported;
    if (!src) return null;
    const cacheKey = `${entry.featureId}:${src.url.slice(0, 64)}:${src.scale}:${src.rotationDeg}:${src.elevationM}`;
    let promise = this.importCache.get(cacheKey);
    if (!promise) {
      promise = loadImportedModel(src).catch(() => null);
      this.importCache.set(cacheKey, promise);
    }
    if (this.importAttached.has(cacheKey)) return null;
    // The procedural fallback shows until the asset resolves; then a clone
    // is attached once (tracked so rebuilds never duplicate it).
    promise.then((loaded) => {
      if (this.disposed || !loaded || this.importAttached.has(cacheKey)) return;
      const holder = this.groups.get(entry.featureId);
      if (!holder) return;
      this.importAttached.add(cacheKey);
      const clone = loaded.clone(true);
      const rings = entry.polygons[0];
      const first = rings?.[0]?.[0] ?? this.origin;
      const [ox, oy] = this.offsetM(first);
      clone.position.set(ox, oy, 0);
      holder.add(clone);
      this.map?.triggerRepaint();
    });
    return null; // procedural fallback until the asset resolves
  }

  render(_gl: WebGL2RenderingContext, args: maplibregl.CustomRenderMethodInput): void {
    if (!this.renderer || !this.map) return;
    const zoom = this.map.getZoom();
    // FPS sampling for automatic tiering: aggregate ~30 frames, then report.
    const now = performance.now();
    if (this.fpsLastT > 0) {
      this.fpsAccumMs += now - this.fpsLastT;
      this.fpsFrames++;
      if (this.fpsFrames >= 30 && this.fpsAccumMs > 0) {
        feedFPS(1000 / (this.fpsAccumMs / this.fpsFrames));
        this.fpsFrames = 0;
        this.fpsAccumMs = 0;
      }
    }
    this.fpsLastT = now;
    const wanted = this.wantedDetail(zoom);
    if (wanted !== this.detail) this.rebuild();
    const originCoord = maplibregl.MercatorCoordinate.fromLngLat(this.origin, 0);
    const scale = originCoord.meterInMercatorCoordinateUnits();
    const main = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix as unknown as number[]);
    const local = new THREE.Matrix4()
      .makeTranslation(originCoord.x, originCoord.y, originCoord.z)
      .scale(new THREE.Vector3(scale, -scale, scale));
    this.camera.projectionMatrix.copy(main).multiply(local);
    this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
  }
}

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import type { BuildingModel, FootprintRings, MaterialPresetId, MaterialSpec, ReferencePhoto } from "./types";
import { MODEL_TEMPLATES, applyTemplate, cloneModel } from "./types";
import { buildingModelStore } from "./store";
import { buildBuildingGroup, disposeGroup, loadImportedModel, ROOF_TYPES, validateModel } from "./procedural";
import { polygonAreaM2 as enginePolygonArea, openRing } from "../geometry-engine";

export interface BuildingEditorOptions {
  featureId: string;
  featureName: string;
  footprint: FootprintRings;
  initialModel: BuildingModel;
  modelled: boolean;
  onSave: (model: BuildingModel) => BuildingModel;
  onClose: () => void;
  toast: (msg: string) => void;
}

const MATERIAL_PRESETS: Array<{ id: MaterialPresetId; label: string }> = [
  { id: "concrete", label: "Concrete" },
  { id: "plaster", label: "Painted plaster" },
  { id: "brick", label: "Brick" },
  { id: "stone", label: "Stone" },
  { id: "metal-roof", label: "Metal roofing" },
  { id: "ceramic-roof", label: "Ceramic roofing" },
  { id: "glass", label: "Reflective glass" },
  { id: "tinted-glass", label: "Tinted glass" },
  { id: "wood", label: "Wood" },
  { id: "aluminium", label: "Aluminium" },
  { id: "asphalt", label: "Asphalt" },
  { id: "tiles", label: "Floor tiles" },
];

const MAX_IMPORT_BYTES = 12 * 1024 * 1024;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** Downscale an administrator photo for storage with the model record. */
async function downscaleImage(file: File, maxDim = 1200, quality = 0.82): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("unreadable image"));
      i.src = url;
    });
    const scale = Math.min(1, maxDim / Math.max(img.naturalWidth, img.naturalHeight, 1));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("canvas unavailable");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", quality);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Dedicated 3D Building Modelling workspace: a Three.js viewport (orbit /
 * pan / zoom, perspective + orthographic cameras, preset views, grid and
 * axis aids, object picking) driving the same BuildingModel record that
 * the main map's custom layer renders. Every control edits the working
 * model live; Save persists a new version through the host callback.
 */
export class BuildingModelEditor {
  private root: HTMLElement;
  private viewport: HTMLElement;
  private statusEl: HTMLElement;
  private hudEl: HTMLElement;
  private validationEl: HTMLElement;
  private versionsEl: HTMLElement;
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private persp: THREE.PerspectiveCamera;
  private ortho: THREE.OrthographicCamera;
  private controlsPersp: OrbitControls;
  private controlsOrtho: OrbitControls;
  private activeOrtho = false;
  private holder = new THREE.Group();
  private current: THREE.Group | null = null;
  private grid: THREE.GridHelper;
  private axes = new THREE.Group();
  private boxHelper: THREE.BoxHelper | null = null;
  private selectedName = "";
  private raf = 0;
  private disposed = false;
  private rebuildToken = 0;
  private resizeObserver: ResizeObserver;
  private working: BuildingModel;
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  private refreshers: Array<() => void> = [];
  private visibilityToggles = new Map<string, HTMLInputElement>();
  private undoBtn: HTMLButtonElement;
  private redoBtn: HTMLButtonElement;
  private saveStateEl: HTMLElement;
  private readonly extent: number;
  private raycaster = new THREE.Raycaster();

  private host: HTMLElement;
  private opts: BuildingEditorOptions;

  constructor(host: HTMLElement, opts: BuildingEditorOptions) {
    this.host = host;
    this.opts = opts;
    this.working = cloneModel(opts.initialModel);
    this.root = el("div", "bm-editor");
    this.root.setAttribute("aria-label", "3D building modelling workspace");

    /* ---- header / toolbar ---- */
    const head = el("div", "bm-editor__head");
    const titles = el("div", "bm-editor__titles");
    titles.append(
      el("div", "bm-editor__title", "3D Building Modelling"),
      el("div", "bm-editor__sub", `${opts.featureName || "(unnamed building)"} · ${opts.featureId} · ${opts.modelled ? "saved model" : "new procedural model"}`),
    );
    head.appendChild(titles);
    const toolbar = el("div", "bm-editor__toolbar");
    const camGroup = el("div", "bm-editor__group");
    const perspBtn = el("button", "button button--secondary button--small bm-view-mode", "Perspective");
    perspBtn.type = "button";
    const orthoBtn = el("button", "button button--secondary button--small bm-view-mode", "Orthographic");
    orthoBtn.type = "button";
    perspBtn.addEventListener("click", () => this.setOrtho(false));
    orthoBtn.addEventListener("click", () => this.setOrtho(true));
    camGroup.append(perspBtn, orthoBtn);
    toolbar.appendChild(camGroup);
    const viewGroup = el("div", "bm-editor__group");
    for (const [label, view] of [["Iso", "iso"], ["Front", "front"], ["Back", "back"], ["Left", "left"], ["Right", "right"], ["Top", "top"], ["Bottom", "bottom"]] as Array<[string, string]>) {
      const b = el("button", "button button--secondary button--small bm-view-btn", label);
      b.type = "button";
      b.dataset.view = view;
      b.addEventListener("click", () => this.setView(view));
      viewGroup.appendChild(b);
    }
    toolbar.appendChild(viewGroup);
    const gridBtn = el("button", "button button--secondary button--small bm-toggle-btn", "Grid");
    gridBtn.type = "button";
    gridBtn.setAttribute("aria-pressed", "true");
    gridBtn.addEventListener("click", () => {
      this.grid.visible = !this.grid.visible;
      gridBtn.setAttribute("aria-pressed", String(this.grid.visible));
    });
    const axesBtn = el("button", "button button--secondary button--small bm-toggle-btn", "Axes");
    axesBtn.type = "button";
    axesBtn.setAttribute("aria-pressed", "true");
    axesBtn.addEventListener("click", () => {
      this.axes.visible = !this.axes.visible;
      axesBtn.setAttribute("aria-pressed", String(this.axes.visible));
    });
    this.undoBtn = el("button", "button button--secondary button--small bm-editor__undo", "↶ Undo");
    this.undoBtn.type = "button";
    this.redoBtn = el("button", "button button--secondary button--small bm-editor__redo", "↷ Redo");
    this.redoBtn.type = "button";
    this.undoBtn.addEventListener("click", () => this.undo());
    this.redoBtn.addEventListener("click", () => this.redo());
    const closeBtn = el("button", "button button--secondary button--small bm-editor__close", "✕ Close");
    closeBtn.type = "button";
    closeBtn.addEventListener("click", () => this.opts.onClose());
    toolbar.append(gridBtn, axesBtn, this.undoBtn, this.redoBtn, closeBtn);
    head.appendChild(toolbar);

    /* ---- viewport ---- */
    const body = el("div", "bm-editor__body");
    this.viewport = el("div", "bm-editor__viewport");
    this.hudEl = el("div", "bm-editor__hud");
    this.statusEl = el("div", "bm-editor__status", "Drag to orbit · right-drag to pan · wheel to zoom · click a part to select it");
    this.viewport.append(this.hudEl, this.statusEl);
    body.appendChild(this.viewport);

    /* ---- form ---- */
    const form = el("div", "bm-editor__form");
    form.appendChild(this.buildDimensionsSection());
    form.appendChild(this.buildRoofSection());
    form.appendChild(this.buildMaterialsSection());
    form.appendChild(this.buildWindowsSection());
    form.appendChild(this.buildDoorSection());
    form.appendChild(this.buildComponentsSection());
    form.appendChild(this.buildTemplatesSection());
    form.appendChild(this.buildImportSection());
    form.appendChild(this.buildReferencePhotosSection());
    this.validationEl = el("div", "bm-validation");
    form.appendChild(this.validationEl);
    this.versionsEl = el("div", "studio__versions bm-versions");
    form.appendChild(el("div", "panel-section-title", "Model versions"));
    form.appendChild(this.versionsEl);
    body.appendChild(form);
    this.root.append(head, body);

    const foot = el("div", "bm-editor__foot");
    this.saveStateEl = el("div", "bm-editor__savestate", opts.modelled ? `Model v${this.working.version} loaded` : "Unsaved procedural model — Save to store it");
    const saveBtn = el("button", "button button--primary button--small bm-save", "Save model");
    saveBtn.type = "button";
    saveBtn.addEventListener("click", () => this.save());
    const cancelBtn = el("button", "button button--secondary button--small bm-cancel", "Discard & close");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => this.opts.onClose());
    foot.append(this.saveStateEl, cancelBtn, saveBtn);
    this.root.appendChild(foot);
    host.appendChild(this.root);
    (this.root.querySelectorAll(".bm-view-mode")[0] as HTMLButtonElement).classList.add("button--active");

    /* ---- three.js setup ---- */
    const w = this.viewport.clientWidth || 640;
    const h = this.viewport.clientHeight || 480;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    this.renderer.setSize(w, h);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.domElement.className = "bm-canvas";
    this.viewport.prepend(this.renderer.domElement);

    this.extent = this.footprintExtent();
    this.persp = new THREE.PerspectiveCamera(42, w / h, 0.1, 4000);
    this.persp.up.set(0, 0, 1);
    const frustum = Math.max(12, this.extent * 1.5);
    this.ortho = new THREE.OrthographicCamera(-frustum * (w / h) / 2, frustum * (w / h) / 2, frustum / 2, -frustum / 2, -500, 2000);
    this.ortho.up.set(0, 0, 1);
    this.controlsPersp = new OrbitControls(this.persp, this.renderer.domElement);
    this.controlsOrtho = new OrbitControls(this.ortho, this.renderer.domElement);
    this.controlsOrtho.enabled = false;
    for (const c of [this.controlsPersp, this.controlsOrtho]) {
      c.enableDamping = true;
      c.dampingFactor = 0.12;
      c.maxDistance = 2500;
    }

    this.scene.background = new THREE.Color(0x11151d);
    this.scene.add(new THREE.HemisphereLight(0xdfeaff, 0x3d362c, 1.25));
    const sun = new THREE.DirectionalLight(0xffffff, 2.4);
    sun.position.set(-this.extent * 1.4, -this.extent * 1.8, this.extent * 2.2);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    const sc = Math.max(30, this.extent * 1.15);
    sun.shadow.camera.left = -sc; sun.shadow.camera.right = sc;
    sun.shadow.camera.top = sc; sun.shadow.camera.bottom = -sc;
    sun.shadow.camera.near = 1; sun.shadow.camera.far = this.extent * 8 + 400;
    sun.shadow.bias = -0.0004;
    this.scene.add(sun);
    this.scene.add(sun.target);
    const fill = new THREE.DirectionalLight(0xbfd4ff, 0.5);
    fill.position.set(this.extent, this.extent * 0.8, this.extent);
    this.scene.add(fill);

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(this.extent * 8, this.extent * 8),
      new THREE.ShadowMaterial({ opacity: 0.32 }),
    );
    ground.position.z = -0.03;
    ground.receiveShadow = true;
    this.scene.add(ground);
    const gridSize = Math.max(40, Math.ceil(this.extent * 3));
    this.grid = new THREE.GridHelper(gridSize, Math.round(gridSize / 2), 0x5b6b82, 0x334155);
    this.grid.rotation.x = Math.PI / 2;
    this.grid.position.z = 0.01;
    this.scene.add(this.grid);
    const axisLen = Math.max(8, this.extent * 0.55);
    const mkArrow = (dir: THREE.Vector3, color: number): void => {
      const arrow = new THREE.ArrowHelper(dir, new THREE.Vector3(0, 0, 0.05), axisLen, color, axisLen * 0.12, axisLen * 0.06);
      this.axes.add(arrow);
    };
    mkArrow(new THREE.Vector3(1, 0, 0), 0xe11d2e);
    mkArrow(new THREE.Vector3(0, 1, 0), 0x22c55e);
    mkArrow(new THREE.Vector3(0, 0, 1), 0x3b82f6);
    this.scene.add(this.axes);
    this.scene.add(this.holder);

    this.setView("iso");
    this.rebuildPreview();
    this.refreshValidation();
    this.refreshVersions();
    this.updateUndoButtons();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.viewport);
    this.renderer.domElement.addEventListener("pointerdown", this.onPointerDown);
    this.renderer.domElement.addEventListener("pointerup", this.onPointerUp);
    this.loop();
  }

  /* ----------------------------- scene helpers ----------------------------- */

  private footprintExtent(): number {
    const ring = openRing(this.opts.footprint[0] ?? []);
    if (ring.length === 0) return 40;
    const lngs = ring.map((p) => p[0]);
    const lats = ring.map((p) => p[1]);
    const mx = 111320 * Math.cos((((Math.min(...lats) + Math.max(...lats)) / 2) * Math.PI) / 180);
    const w = (Math.max(...lngs) - Math.min(...lngs)) * mx;
    const d = (Math.max(...lats) - Math.min(...lats)) * 110540;
    return Math.max(12, Math.hypot(w, d));
  }

  private resize(): void {
    const w = this.viewport.clientWidth || 640;
    const h = this.viewport.clientHeight || 480;
    this.renderer.setSize(w, h);
    this.persp.aspect = w / h;
    this.persp.updateProjectionMatrix();
    const frustum = Math.max(12, this.extent * 1.5);
    this.ortho.left = -frustum * (w / h) / 2;
    this.ortho.right = frustum * (w / h) / 2;
    this.ortho.top = frustum / 2;
    this.ortho.bottom = -frustum / 2;
    this.ortho.updateProjectionMatrix();
  }

  private loop = (): void => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    const controls = this.activeOrtho ? this.controlsOrtho : this.controlsPersp;
    controls.update();
    this.renderer.render(this.scene, this.activeOrtho ? this.ortho : this.persp);
  };

  private setOrtho(ortho: boolean): void {
    this.activeOrtho = ortho;
    this.controlsPersp.enabled = !ortho;
    this.controlsOrtho.enabled = ortho;
    const active = ortho ? this.ortho : this.persp;
    const inactive = ortho ? this.persp : this.ortho;
    active.position.copy(inactive.position);
    active.quaternion.copy(inactive.quaternion);
    active.up.copy(inactive.up);
    this.root.querySelectorAll<HTMLButtonElement>(".bm-view-mode").forEach((b, i) => {
      b.classList.toggle("button--active", (i === 1) === ortho);
    });
    (ortho ? this.controlsOrtho : this.controlsPersp).target.copy((ortho ? this.controlsPersp : this.controlsOrtho).target);
  }

  private setView(view: string): void {
    const dist = Math.max(24, this.extent * 1.75);
    const midZ = Math.max(2, this.working.heightM / 2);
    const target = new THREE.Vector3(0, 0, midZ);
    const positions: Record<string, [number, number, number]> = {
      iso: [dist * 0.62, -dist * 0.62, dist * 0.48],
      front: [0, -dist, midZ + dist * 0.06],
      back: [0, dist, midZ + dist * 0.06],
      left: [-dist, 0, midZ + dist * 0.06],
      right: [dist, 0, midZ + dist * 0.06],
      top: [0.01, 0, dist],
      bottom: [0.01, 0, -dist],
    };
    const p = positions[view] ?? positions.iso;
    for (const cam of [this.persp, this.ortho]) {
      cam.position.set(p[0], p[1], Math.max(p[2], 0.1));
      cam.up.set(0, 0, 1);
      cam.lookAt(target);
      cam.updateProjectionMatrix();
    }
    this.controlsPersp.target.copy(target);
    this.controlsOrtho.target.copy(target);
    this.controlsPersp.update();
    this.controlsOrtho.update();
  }

  private onPointerDown = (e: PointerEvent): void => {
    this.downAt = [e.clientX, e.clientY];
  };
  private downAt: [number, number] | null = null;
  private onPointerUp = (e: PointerEvent): void => {
    if (!this.downAt || !this.current) return;
    const moved = Math.hypot(e.clientX - this.downAt[0], e.clientY - this.downAt[1]);
    this.downAt = null;
    if (moved > 5) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((e.clientX - rect.left) / rect.width) * 2 - 1,
      -((e.clientY - rect.top) / rect.height) * 2 + 1,
    );
    const cam = this.activeOrtho ? this.ortho : this.persp;
    this.raycaster.setFromCamera(ndc, cam);
    const hits = this.raycaster.intersectObject(this.current, true);
    if (this.boxHelper) {
      this.scene.remove(this.boxHelper);
      this.boxHelper.geometry.dispose();
      this.boxHelper = null;
    }
    if (hits.length === 0) {
      this.selectedName = "";
      this.statusEl.textContent = "No object selected — click a wall, roof, window or door part.";
      return;
    }
    let obj: THREE.Object3D | null = hits[0].object;
    while (obj && !obj.name) obj = obj.parent;
    this.selectedName = obj?.name ?? hits[0].object.type;
    this.boxHelper = new THREE.BoxHelper(hits[0].object, 0xffb020);
    this.scene.add(this.boxHelper);
    this.statusEl.textContent = `Selected: ${this.selectedName} — orbit/pan/zoom freely; edit its properties in the form.`;
  };

  /* ----------------------------- model lifecycle ----------------------------- */

  private rebuildPreview(): void {
    const token = ++this.rebuildToken;
    if (this.current) {
      this.holder.remove(this.current);
      disposeGroup(this.current);
      this.current = null;
    }
    if (this.boxHelper) {
      this.scene.remove(this.boxHelper);
      this.boxHelper.geometry.dispose();
      this.boxHelper = null;
    }
    const applyVisibility = (group: THREE.Group): void => {
      for (const [name, toggle] of this.visibilityToggles) {
        group.traverse((obj) => {
          if (name === "windows" && (obj.name === "window-frames" || obj.name === "window-glass")) obj.visible = toggle.checked;
          else if (name === "door" && obj.name === "doors-canopy") obj.visible = toggle.checked;
          else if (name === "walls" && obj.name === "walls") obj.visible = toggle.checked;
          else if (name === "roof" && obj.name === "roof") obj.visible = toggle.checked;
          else if (name === "foundation" && obj.name === "foundation") obj.visible = toggle.checked;
        });
      }
    };
    const finish = (group: THREE.Group): void => {
      if (this.disposed || token !== this.rebuildToken) {
        disposeGroup(group);
        return;
      }
      this.current = group;
      applyVisibility(group);
      this.holder.add(group);
      this.refreshHud();
    };
    const src = this.working.imported;
    if (src && this.working.notes !== "__procedural__") {
      loadImportedModel(src)
        .then((loaded) => {
          if (token !== this.rebuildToken) { disposeGroup(loaded); return; }
          const shell = buildBuildingGroup(this.working, this.opts.footprint, { detail: "shell" });
          shell.visible = false;
          loaded.add(shell);
          finish(loaded);
        })
        .catch(() => finish(buildBuildingGroup(this.working, this.opts.footprint)));
    } else {
      finish(buildBuildingGroup(this.working, this.opts.footprint));
    }
  }

  private refreshHud(): void {
    const rings = this.opts.footprint;
    const area = rings.length > 0 ? enginePolygonArea(rings) : 0;
    const outer = openRing(rings[0] ?? []);
    let perimeter = 0;
    for (let i = 0; i < outer.length; i++) {
      const a = outer[i];
      const b = outer[(i + 1) % outer.length];
      perimeter += Math.hypot((b[0] - a[0]) * 111320 * Math.cos((a[1] * Math.PI) / 180), (b[1] - a[1]) * 110540);
    }
    const roofLabel = ROOF_TYPES.find((r) => r.id === this.working.roof.type)?.label ?? this.working.roof.type;
    this.hudEl.textContent =
      `Footprint ≈ ${Math.round(area)} m² · perimeter ${Math.round(perimeter)} m · ` +
      `height ${this.working.heightM.toFixed(1)} m (${this.working.heightStatus}) · ${this.working.floors} floor(s) · ${roofLabel}`;
  }

  private refreshValidation(): void {
    const problems = validateModel(this.working);
    this.validationEl.replaceChildren();
    if (problems.length === 0) {
      this.validationEl.appendChild(el("div", "studio__hint", "Model validation: no problems found."));
    } else {
      this.validationEl.appendChild(el("div", "studio__hint", `Model validation (${problems.length}):`));
      for (const p of problems) this.validationEl.appendChild(el("div", "bm-validation__row", `⚠ ${p}`));
    }
  }

  private refreshVersions(): void {
    this.versionsEl.replaceChildren();
    const entries = buildingModelStore.versionsFor(this.working.featureId);
    if (entries.length === 0) {
      this.versionsEl.appendChild(el("div", "studio__hint", "No earlier versions yet — saving keeps the previous model here."));
      return;
    }
    entries.slice().reverse().forEach((entry) => {
      const row = el("div", "bm-version-row");
      row.appendChild(el("span", "", `v${entry.version} · ${entry.model.heightM.toFixed(1)} m · ${entry.model.roof.type} roof · ${entry.at.slice(0, 16).replace("T", " ")}`));
      const restore = el("button", "button button--secondary button--small", "Restore");
      restore.type = "button";
      restore.addEventListener("click", () => {
        this.pushUndo();
        this.working = cloneModel(entry.model);
        this.refreshAll();
        this.rebuildPreview();
        this.refreshValidation();
        this.opts.toast(`Model v${entry.version} loaded into the editor (Save to make it current).`);
      });
      row.appendChild(restore);
      this.versionsEl.appendChild(row);
    });
  }

  private save(): void {
    const problems = validateModel(this.working);
    this.working.validationStatus = problems.length > 0 ? "warning" : "valid";
    const saved = this.opts.onSave(cloneModel(this.working));
    this.working = cloneModel(saved);
    this.refreshAll();
    this.saveStateEl.textContent = `Saved model v${saved.version} · ${saved.updatedAt.slice(0, 16).replace("T", " ")}`;
    this.refreshVersions();
    this.refreshValidation();
    this.opts.toast(problems.length > 0
      ? `Model saved (v${saved.version}) with ${problems.length} validation warning(s).`
      : `3D model saved (v${saved.version}) and shown on the main map.`);
  }

  private pushUndo(): void {
    this.undoStack.push(JSON.stringify(this.working));
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
    this.updateUndoButtons();
  }

  private undo(): void {
    const prev = this.undoStack.pop();
    if (!prev) return;
    this.redoStack.push(JSON.stringify(this.working));
    this.working = JSON.parse(prev) as BuildingModel;
    this.refreshAll();
    this.rebuildPreview();
    this.refreshValidation();
    this.updateUndoButtons();
  }

  private redo(): void {
    const next = this.redoStack.pop();
    if (!next) return;
    this.undoStack.push(JSON.stringify(this.working));
    this.working = JSON.parse(next) as BuildingModel;
    this.refreshAll();
    this.rebuildPreview();
    this.refreshValidation();
    this.updateUndoButtons();
  }

  private updateUndoButtons(): void {
    this.undoBtn.disabled = this.undoStack.length === 0;
    this.redoBtn.disabled = this.redoStack.length === 0;
  }

  private refreshAll(): void {
    for (const fn of this.refreshers) fn();
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    this.controlsPersp.dispose();
    this.controlsOrtho.dispose();
    if (this.current) disposeGroup(this.current);
    this.renderer.dispose();
    this.host.replaceChildren();
  }

  /* ----------------------------- form builders ----------------------------- */

  private section(title: string): { body: HTMLElement } {
    const wrap = el("details", "bm-section");
    wrap.open = true;
    const head = el("summary", "bm-section__head", title);
    const body = el("div", "bm-section__body");
    wrap.append(head, body);
    return { body };
  }

  private bind<T extends HTMLElement>(control: T, apply: () => void, capture = true): T {
    let pending: string | null = null;
    const snap = (): void => { if (capture && pending === null) pending = JSON.stringify(this.working); };
    control.addEventListener("focus", snap);
    control.addEventListener("pointerdown", snap);
    control.addEventListener("input", () => {
      apply();
      this.working.updatedAt = new Date().toISOString();
      this.rebuildPreview();
      this.refreshValidation();
    });
    control.addEventListener("change", () => {
      if (pending !== null && pending !== JSON.stringify(this.working)) {
        this.undoStack.push(pending);
        if (this.undoStack.length > 60) this.undoStack.shift();
        this.redoStack = [];
        this.updateUndoButtons();
      }
      pending = null;
    });
    return control;
  }

  private numField(body: HTMLElement, label: string, get: () => number, set: (v: number) => void, opts: { min?: number; max?: number; step?: number; className?: string } = {}): HTMLInputElement {
    const wrap = el("label", "bm-field");
    wrap.appendChild(el("span", "", label));
    const input = el("input", `form-field ${opts.className ?? ""}`);
    input.type = "number";
    if (opts.min !== undefined) input.min = String(opts.min);
    if (opts.max !== undefined) input.max = String(opts.max);
    input.step = String(opts.step ?? 0.1);
    input.value = String(get());
    this.bind(input, () => set(Number(input.value) || 0));
    this.refreshers.push(() => { input.value = String(get()); });
    wrap.appendChild(input);
    body.appendChild(wrap);
    return input;
  }

  private selectField<T extends string>(body: HTMLElement, label: string, options: Array<{ value: T; label: string }>, get: () => T, set: (v: T) => void, className = ""): HTMLSelectElement {
    const wrap = el("label", "bm-field");
    wrap.appendChild(el("span", "", label));
    const sel = el("select", `form-field ${className}`) as HTMLSelectElement;
    for (const o of options) {
      const opt = el("option", "", o.label);
      opt.value = o.value;
      sel.appendChild(opt);
    }
    sel.value = get();
    this.bind(sel, () => set(sel.value as T));
    this.refreshers.push(() => { sel.value = get(); });
    wrap.appendChild(sel);
    body.appendChild(wrap);
    return sel;
  }

  private checkField(body: HTMLElement, label: string, get: () => boolean, set: (v: boolean) => void, className = ""): HTMLInputElement {
    const wrap = el("label", "bm-field bm-field--check");
    wrap.appendChild(el("span", "", label));
    const input = el("input", className);
    input.type = "checkbox";
    input.checked = get();
    this.bind(input, () => set(input.checked));
    this.refreshers.push(() => { input.checked = get(); });
    wrap.appendChild(input);
    body.appendChild(wrap);
    return input;
  }

  private colorField(body: HTMLElement, label: string, get: () => string, set: (v: string) => void, className = ""): HTMLInputElement {
    const wrap = el("label", "bm-field");
    wrap.appendChild(el("span", "", label));
    const input = el("input", `bm-color ${className}`);
    input.type = "color";
    input.value = get();
    this.bind(input, () => set(input.value));
    this.refreshers.push(() => { input.value = get(); });
    wrap.appendChild(input);
    body.appendChild(wrap);
    return input;
  }

  private buildMaterialsEditor(body: HTMLElement, part: "wall" | "roof" | "foundation" | "column", label: string): void {
    const group = el("div", "bm-material-group");
    group.appendChild(el("div", "panel-section-title", label));
    const spec = (): MaterialSpec => this.working.materials[part];
    this.selectField(group, "Material preset", MATERIAL_PRESETS.map((m) => ({ value: m.id, label: m.label })), () => spec().preset, (v) => { spec().preset = v; }, `bm-material-preset`);
    group.querySelector<HTMLSelectElement>("select")!.dataset.part = part;
    this.colorField(group, "Colour", () => spec().color, (v) => { spec().color = v; }, "bm-material-color");
    group.querySelector<HTMLInputElement>(".bm-color")!.dataset.part = part;
    this.numField(group, "Roughness (0–1)", () => spec().roughness, (v) => { spec().roughness = Math.max(0, Math.min(1, v)); }, { min: 0, max: 1, step: 0.05 });
    this.numField(group, "Metallic (0–1)", () => spec().metalness, (v) => { spec().metalness = Math.max(0, Math.min(1, v)); }, { min: 0, max: 1, step: 0.05 });
    this.numField(group, "Opacity (0–1)", () => spec().opacity, (v) => { spec().opacity = Math.max(0.05, Math.min(1, v)); }, { min: 0.05, max: 1, step: 0.05 });
    this.numField(group, "Texture scale", () => spec().textureScale, (v) => { spec().textureScale = Math.max(0.05, v); }, { min: 0.05, step: 0.05 });
    body.appendChild(group);
  }

  private buildDimensionsSection(): HTMLElement {
    const { body } = this.section("Dimensions");
    this.numField(body, "Building height (m)", () => this.working.heightM, (v) => { this.working.heightM = Math.max(1, v); }, { min: 1, max: 300, step: 0.5, className: "bm-height" });
    this.selectField(body, "Height source", [{ value: "estimated", label: "Estimated" }, { value: "measured", label: "Measured / surveyed" }], () => this.working.heightStatus, (v) => { this.working.heightStatus = v; }, "bm-height-status");
    this.numField(body, "Floors", () => this.working.floors, (v) => { this.working.floors = Math.max(1, Math.round(v)); }, { min: 1, max: 60, step: 1, className: "bm-floors" });
    this.numField(body, "Floor-to-floor height (m)", () => this.working.floorHeightM, (v) => { this.working.floorHeightM = Math.max(1, v); }, { min: 1, max: 8, step: 0.1, className: "bm-floor-height" });
    this.numField(body, "Ground elevation (m)", () => this.working.groundElevationM, (v) => { this.working.groundElevationM = v; }, { step: 0.5, className: "bm-ground" });
    body.appendChild(el("div", "studio__hint", "Estimated dimensions are labelled as such and never presented as surveyed values."));
    return body.parentElement as HTMLElement;
  }

  private buildRoofSection(): HTMLElement {
    const { body } = this.section("Roof");
    this.selectField(body, "Roof type", ROOF_TYPES.map((r) => ({ value: r.id, label: r.label })), () => this.working.roof.type, (v) => { this.working.roof.type = v; }, "bm-roof-type");
    this.numField(body, "Roof height (m)", () => this.working.roof.heightM, (v) => { this.working.roof.heightM = Math.max(0.05, v); }, { min: 0.05, max: 40, step: 0.1, className: "bm-roof-height" });
    this.numField(body, "Overhang (m)", () => this.working.roof.overhangM, (v) => { this.working.roof.overhangM = Math.max(0, v); }, { min: 0, max: 6, step: 0.1, className: "bm-roof-overhang" });
    this.numField(body, "Ridge direction (°)", () => this.working.roof.ridgeDirectionDeg, (v) => { this.working.roof.ridgeDirectionDeg = v; }, { step: 5, className: "bm-roof-ridge" });
    this.numField(body, "Roof thickness (m)", () => this.working.roof.thicknessM, (v) => { this.working.roof.thicknessM = Math.max(0.05, v); }, { min: 0.05, max: 2, step: 0.05, className: "bm-roof-thickness" });
    this.numField(body, "Curve segments", () => this.working.roof.curveSegments, (v) => { this.working.roof.curveSegments = Math.max(3, Math.min(12, Math.round(v))); }, { min: 3, max: 12, step: 1, className: "bm-roof-segments" });
    return body.parentElement as HTMLElement;
  }

  private buildMaterialsSection(): HTMLElement {
    const { body } = this.section("Materials");
    this.buildMaterialsEditor(body, "wall", "Exterior walls");
    this.buildMaterialsEditor(body, "roof", "Roof");
    this.buildMaterialsEditor(body, "foundation", "Foundation");
    this.buildMaterialsEditor(body, "column", "Columns");
    return body.parentElement as HTMLElement;
  }

  private buildWindowsSection(): HTMLElement {
    const { body } = this.section("Windows");
    const w = (): BuildingModel["windows"] => this.working.windows;
    this.checkField(body, "Show windows", () => w().enabled, (v) => { w().enabled = v; }, "bm-windows-enabled");
    this.numField(body, "Rows", () => w().rows, (v) => { w().rows = Math.max(1, Math.min(12, Math.round(v))); }, { min: 1, max: 12, step: 1, className: "bm-windows-rows" });
    this.numField(body, "Columns per wall (max)", () => w().columns, (v) => { w().columns = Math.max(1, Math.round(v)); }, { min: 1, max: 30, step: 1, className: "bm-windows-columns" });
    this.numField(body, "Width (m)", () => w().widthM, (v) => { w().widthM = Math.max(0.2, v); }, { min: 0.2, step: 0.1 });
    this.numField(body, "Height (m)", () => w().heightM, (v) => { w().heightM = Math.max(0.2, v); }, { min: 0.2, step: 0.1 });
    this.numField(body, "Sill height (m)", () => w().sillM, (v) => { w().sillM = Math.max(0, v); }, { min: 0, step: 0.1 });
    this.numField(body, "Spacing (m)", () => w().spacingM, (v) => { w().spacingM = Math.max(0, v); }, { min: 0, step: 0.1 });
    this.selectField(body, "Facades", [{ value: "all", label: "All walls" }, { value: "long", label: "Long walls" }, { value: "front", label: "Front wall only" }], () => w().sides, (v) => { w().sides = v; }, "bm-windows-sides");
    this.colorField(body, "Frame colour", () => w().frame.color, (v) => { w().frame.color = v; }, "bm-frame-color");
    this.colorField(body, "Glass colour", () => w().glass.color, (v) => { w().glass.color = v; }, "bm-glass-color");
    return body.parentElement as HTMLElement;
  }

  private buildDoorSection(): HTMLElement {
    const { body } = this.section("Entrance & door");
    const d = (): BuildingModel["door"] => this.working.door;
    this.checkField(body, "Show entrance door", () => d().enabled, (v) => { d().enabled = v; }, "bm-door-enabled");
    this.numField(body, "Door width (m)", () => d().widthM, (v) => { d().widthM = Math.max(0.4, v); }, { min: 0.4, step: 0.1, className: "bm-door-width" });
    this.numField(body, "Door height (m)", () => d().heightM, (v) => { d().heightM = Math.max(0.6, v); }, { min: 0.6, step: 0.1 });
    this.checkField(body, "Entrance canopy", () => d().canopy, (v) => { d().canopy = v; }, "bm-door-canopy");
    this.numField(body, "Entrance columns", () => d().columns, (v) => { d().columns = Math.max(0, Math.min(8, Math.round(v))); }, { min: 0, max: 8, step: 1 });
    this.colorField(body, "Door colour", () => d().material.color, (v) => { d().material.color = v; }, "bm-door-color");
    return body.parentElement as HTMLElement;
  }

  private buildComponentsSection(): HTMLElement {
    const { body } = this.section("Architectural components & visibility");
    const c = (): BuildingModel["components"] => this.working.components;
    this.checkField(body, "Balconies", () => c().balconies, (v) => { c().balconies = v; }, "bm-balconies");
    this.checkField(body, "Railings", () => c().railings, (v) => { c().railings = v; }, "bm-railings");
    this.checkField(body, "Rooftop plant units", () => c().rooftopUnits, (v) => { c().rooftopUnits = v; }, "bm-rooftop-units");
    const visWrap = el("div", "bm-visibility");
    visWrap.appendChild(el("div", "panel-section-title", "Show in viewport"));
    for (const [key, label] of [["walls", "Walls"], ["roof", "Roof"], ["windows", "Windows"], ["door", "Door & canopy"], ["foundation", "Foundation"]] as Array<[string, string]>) {
      const wrap = el("label", "bm-field bm-field--check");
      wrap.appendChild(el("span", "", label));
      const input = el("input", "bm-object-toggle");
      input.type = "checkbox";
      input.checked = true;
      input.dataset.object = key;
      input.addEventListener("change", () => this.rebuildPreview());
      this.visibilityToggles.set(key, input);
      wrap.appendChild(input);
      visWrap.appendChild(wrap);
    }
    body.appendChild(visWrap);
    return body.parentElement as HTMLElement;
  }

  private buildTemplatesSection(): HTMLElement {
    const { body } = this.section("Architectural templates");
    const sel = this.selectField(body, "Template", MODEL_TEMPLATES.map((t) => ({ value: t.id, label: t.label })), () => this.working.templateId, () => undefined, "bm-template-select");
    const desc = el("div", "studio__hint", MODEL_TEMPLATES[0]?.description ?? "");
    this.refreshers.push(() => {
      desc.textContent = MODEL_TEMPLATES.find((t) => t.id === sel.value)?.description ?? "";
    });
    const apply = el("button", "button button--secondary button--small button--block bm-template-apply", "Apply template");
    apply.type = "button";
    apply.addEventListener("click", () => {
      const template = MODEL_TEMPLATES.find((t) => t.id === sel.value);
      if (!template) return;
      this.pushUndo();
      this.working = applyTemplate(this.working, template);
      this.working.templateId = template.id;
      this.working.updatedAt = new Date().toISOString();
      this.refreshAll();
      this.rebuildPreview();
      this.refreshValidation();
      this.opts.toast(`Template “${template.label}” applied — still fully editable.`);
    });
    body.append(desc, apply);
    return body.parentElement as HTMLElement;
  }

  private buildImportSection(): HTMLElement {
    const { body } = this.section("Imported model (GLB / GLTF / OBJ)");
    body.appendChild(el("div", "studio__hint", "Licensed assets only. Files up to 12 MB are stored with the model record together with their attribution and licence. The imported model replaces the procedural preview; clearing it restores the procedural building."));
    const file = el("input", "bm-import-file");
    file.type = "file";
    file.accept = ".glb,.gltf,.obj,model/gltf-binary,model/gltf+json";
    file.addEventListener("change", () => {
      const picked = file.files?.[0];
      if (!picked) return;
      if (picked.size > MAX_IMPORT_BYTES) {
        this.opts.toast(`“${picked.name}” is ${(picked.size / 1048576).toFixed(1)} MB — too large for the map. Use an optimized model under 12 MB.`);
        file.value = "";
        return;
      }
      const kind = picked.name.toLowerCase().endsWith(".obj") ? "obj" as const : picked.name.toLowerCase().endsWith(".gltf") ? "gltf" as const : "glb" as const;
      const reader = new FileReader();
      reader.onload = () => {
        this.pushUndo();
        this.working.imported = {
          kind,
          url: String(reader.result),
          name: picked.name,
          scale: 1,
          rotationDeg: 0,
          elevationM: 0,
          attribution: attributionInput.value.trim(),
          license: licenseInput.value.trim(),
        };
        this.working.updatedAt = new Date().toISOString();
        this.refreshAll();
        this.rebuildPreview();
        this.refreshValidation();
        this.opts.toast(`Imported ${picked.name}. Add attribution/licence below, then Save model.`);
      };
      reader.readAsDataURL(picked);
    });
    const fileWrap = el("label", "bm-field");
    fileWrap.append(el("span", "", "Model file"), file);
    body.appendChild(fileWrap);

    const urlInput = el("input", "form-field bm-import-url");
    urlInput.type = "url";
    urlInput.placeholder = "https://…/model.glb (same-origin or CORS-enabled)";
    const urlWrap = el("label", "bm-field");
    urlWrap.append(el("span", "", "Or model URL"), urlInput);
    body.appendChild(urlWrap);

    const attributionInput = el("input", "form-field bm-import-attribution");
    attributionInput.placeholder = "Author / source to credit";
    const licenseInput = el("input", "form-field bm-import-license");
    licenseInput.placeholder = "e.g. CC-BY 4.0";
    const attrWrap = el("label", "bm-field");
    attrWrap.append(el("span", "", "Attribution"), attributionInput);
    const licWrap = el("label", "bm-field");
    licWrap.append(el("span", "", "Licence"), licenseInput);
    body.append(attrWrap, licWrap);

    const useUrl = el("button", "button button--secondary button--small button--block bm-import-url-btn", "Use URL as imported model");
    useUrl.type = "button";
    useUrl.addEventListener("click", () => {
      const url = urlInput.value.trim();
      if (!url) { this.opts.toast("Paste a model URL first."); return; }
      const kind = url.toLowerCase().split("?")[0].endsWith(".obj") ? "obj" as const : url.toLowerCase().split("?")[0].endsWith(".gltf") ? "gltf" as const : "glb" as const;
      this.pushUndo();
      this.working.imported = { kind, url, name: url.split("/").pop() || "model", scale: 1, rotationDeg: 0, elevationM: 0, attribution: attributionInput.value.trim(), license: licenseInput.value.trim() };
      this.working.updatedAt = new Date().toISOString();
      this.refreshAll();
      this.rebuildPreview();
      this.refreshValidation();
    });
    body.appendChild(useUrl);

    const imp = (): NonNullable<BuildingModel["imported"]> => this.working.imported ?? { kind: "glb", url: "", name: "", scale: 1, rotationDeg: 0, elevationM: 0, attribution: "", license: "" };
    const has = (): boolean => this.working.imported !== null;
    this.numField(body, "Imported scale", () => imp().scale, (v) => { if (has()) imp().scale = Math.max(0.01, v); }, { min: 0.01, step: 0.1, className: "bm-import-scale" });
    this.numField(body, "Imported rotation (°)", () => imp().rotationDeg, (v) => { if (has()) imp().rotationDeg = v; }, { step: 5, className: "bm-import-rotation" });
    this.numField(body, "Imported elevation (m)", () => imp().elevationM, (v) => { if (has()) imp().elevationM = v; }, { step: 0.5, className: "bm-import-elevation" });
    this.checkField(body, "Show procedural building", () => this.working.notes === "__procedural__", (v) => { this.working.notes = v ? "__procedural__" : ""; }, "bm-show-procedural");
    const clear = el("button", "button button--danger button--small button--block bm-import-clear", "Clear imported model");
    clear.type = "button";
    clear.addEventListener("click", () => {
      if (!this.working.imported) { this.opts.toast("No imported model is attached."); return; }
      this.pushUndo();
      this.working.imported = null;
      this.working.updatedAt = new Date().toISOString();
      this.refreshAll();
      this.rebuildPreview();
      this.refreshValidation();
    });
    body.appendChild(clear);
    return body.parentElement as HTMLElement;
  }

  private buildReferencePhotosSection(): HTMLElement {
    const { body } = this.section("Reference photographs");
    body.appendChild(el("div", "studio__hint", "Administrator-supplied photos of THIS building only — never Google/Earth imagery. Stored downscaled with the model record as appearance references (not as textures)."));
    const list = el("div", "bm-refphotos");
    const renderList = (): void => {
      list.replaceChildren();
      const photos = this.working.referencePhotos ?? [];
      if (photos.length === 0) list.appendChild(el("div", "studio__hint", "No reference photos yet — this building is awaiting photographs."));
      photos.forEach((p, i) => {
        const row = el("div", "bm-refphoto-row");
        const img = el("img", "bm-refphoto-thumb") as HTMLImageElement;
        img.src = p.url;
        img.alt = `${p.label} reference photo`;
        const remove = el("button", "button button--secondary button--small", "Remove");
        remove.type = "button";
        remove.addEventListener("click", () => {
          this.pushUndo();
          this.working.referencePhotos = (this.working.referencePhotos ?? []).filter((_, j) => j !== i);
          this.working.updatedAt = new Date().toISOString();
          renderList();
        });
        row.append(img, el("span", "", p.label), remove);
        list.appendChild(row);
      });
    };
    const labelSel = el("select", "form-field bm-refphoto-label") as HTMLSelectElement;
    for (const l of ["Front", "Rear", "Side", "Roof", "Entrance", "Other"] as Array<ReferencePhoto["label"]>) {
      const o = el("option", "", l);
      o.value = l;
      labelSel.appendChild(o);
    }
    const file = el("input", "bm-refphoto-file");
    file.type = "file";
    file.accept = "image/*";
    file.addEventListener("change", () => {
      const picked = file.files?.[0];
      if (!picked) return;
      void downscaleImage(picked).then((dataUrl) => {
        this.pushUndo();
        this.working.referencePhotos = [...(this.working.referencePhotos ?? []), { url: dataUrl, label: labelSel.value as ReferencePhoto["label"] }];
        this.working.updatedAt = new Date().toISOString();
        renderList();
        this.opts.toast(`Reference photo attached to ${this.working.name || this.working.featureId}. Save model to persist.`);
      }).catch(() => this.opts.toast("Could not read that image — try a JPG/PNG photo."));
      file.value = "";
    });
    const wrap = el("label", "bm-field");
    wrap.append(el("span", "", "View"), labelSel);
    const fileWrap = el("label", "bm-field");
    fileWrap.append(el("span", "", "Photograph file"), file);
    renderList();
    body.append(list, wrap, fileWrap);
    return body.parentElement as HTMLElement;
  }
}

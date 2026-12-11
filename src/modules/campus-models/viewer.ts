import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

export class CampusModelViewer {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly scene = new THREE.Scene();
  private readonly models = new Map<string, THREE.Object3D>();
  private frame = 0;
  private readonly resizeObserver: ResizeObserver;
  private readonly host: HTMLElement;

  constructor(host: HTMLElement) {
    this.host = host;
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setSize(host.clientWidth || 320, host.clientHeight || 240);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    host.appendChild(this.renderer.domElement);
    this.camera = new THREE.PerspectiveCamera(36, (host.clientWidth || 320) / (host.clientHeight || 240), 0.1, 1000);
    this.camera.position.set(8, 7, 10);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x475569, 2));
    const key = new THREE.DirectionalLight(0xffffff, 3);
    key.position.set(7, 12, 8);
    this.scene.add(key);
    const floor = new THREE.GridHelper(24, 24, 0x526079, 0x263247);
    this.scene.add(floor);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(host);
    this.render();
  }

  async load(url: string, id: string): Promise<void> {
    const loader = new GLTFLoader();
    const gltf = await loader.loadAsync(url);
    const old = this.models.get(id);
    if (old) this.scene.remove(old);
    const model = gltf.scene;
    const bounds = new THREE.Box3().setFromObject(model);
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    const maxDimension = Math.max(size.x, size.y, size.z) || 1;
    model.position.sub(center);
    model.scale.setScalar(7 / maxDimension);
    model.position.y = 0;
    this.scene.add(model);
    this.models.set(id, model);
    this.render();
  }

  resize(): void {
    const width = this.host.clientWidth || 320;
    const height = this.host.clientHeight || 240;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
    this.render();
  }

  dispose(): void {
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.scene.clear();
    this.models.clear();
  }

  private render(): void {
    this.frame = requestAnimationFrame(() => {
      this.renderer.render(this.scene, this.camera);
      this.render();
    });
  }
}

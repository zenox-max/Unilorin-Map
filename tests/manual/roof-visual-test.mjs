import { chromium } from "@playwright/test";
const BASE = "http://127.0.0.1:5173/";
const OUT = "C:/Users/LENOVO/AppData/Local/Temp/opencode/roof-";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1300, height: 850 } });
const page = await ctx.newPage();
page.on("pageerror", (e) => console.log("PAGEERROR:", e.message.slice(0, 200)));
page.on("console", (m) => { if (m.type() === "error") console.log("CONSOLE:", m.text().slice(0, 200)); });
await page.goto(BASE, { timeout: 60000 }).catch(() => {});
await page.waitForTimeout(4000);

const ok = await page.evaluate(async () => {
  const THREE = await import("/node_modules/three/build/three.module.js");
  const proc = await import("/src/modules/building-models/procedural.ts");
  const types = await import("/src/modules/building-models/types.ts");
  const canvas = document.createElement("canvas");
  canvas.width = 1240; canvas.height = 780;
  canvas.style.cssText = "position:fixed;inset:0;z-index:99999;background:#dfe6ee;";
  document.body.appendChild(canvas);
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true });
  renderer.setSize(1240, 780);
  renderer.setClearColor(0xdfe6ee);
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xdfeaff, 0x4a4238, 1.2));
  const sun = new THREE.DirectionalLight(0xffffff, 2.2); sun.position.set(-60, -80, 120); scene.add(sun);
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, 220), new THREE.MeshStandardMaterial({ color: 0xb9c4ae, roughness: 1 }));
  ground.position.set(0, 0, -0.05); scene.add(ground);
  const grid = new THREE.GridHelper(400, 40, 0x8a97a5, 0xaeb9c6);
  grid.rotation.x = Math.PI / 2; grid.position.z = 0.02; scene.add(grid);

  const R = (pts) => [...pts, pts[0]];
  const O = [4.67, 8.485], M = 0.00009;
  const pt = (x, y) => [O[0] + x * M, O[1] + y * M];
  const ring = (pts) => R(pts.map(([x, y]) => pt(x, y)));
  const cases = [
    { label: "rect-hip", rings: [ring([[0,0],[4,0],[4,3],[0,3]])], type: "hip", dx: -95 },
    { label: "L-gable", rings: [ring([[0,0],[4,0],[4,1.5],[1.5,1.5],[1.5,3],[0,3]])], type: "gable", dx: -32 },
    { label: "courtyard-flat", rings: [ring([[0,0],[5,0],[5,4],[0,4]]), ring([[2,1.5],[3,1.5],[3,2.5],[2,2.5]])], type: "flat", dx: 38 },
    { label: "irregular-hip", rings: [ring([[0,0],[3,0.4],[4.2,2],[2.6,3.4],[0.8,2.8],[-0.4,1.2]])], type: "hip", dx: 105 },
  ];
  for (const c of cases) {
    const model = types.createDefaultModel("vis-" + c.label, c.label, {});
    model.roof.type = c.type; model.roof.heightM = 3; model.roof.overhangM = 0.5;
    model.heightM = 9; model.floors = 3;
    model.windows.enabled = false; model.door.enabled = false; model.components.rooftopUnits = false;
    const g = proc.buildBuildingGroup(model, c.rings, { detail: "shell" });
    g.position.x += c.dx;
    scene.add(g);
  }
  const camera = new THREE.PerspectiveCamera(45, 1240 / 780, 0.1, 2000);
  window.__roofRender = (azDeg, elDeg, dist) => {
    const az = azDeg * Math.PI / 180, el = elDeg * Math.PI / 180;
    camera.position.set(Math.cos(el) * Math.cos(az) * dist, Math.cos(el) * Math.sin(az) * dist, Math.sin(el) * dist);
    camera.up.set(0, 0, 1);
    camera.lookAt(5, 0, 4);
    renderer.render(scene, camera);
  };
  window.__roofRender(35, 32, 260);
  return true;
}).catch((e) => { console.log("EVAL ERROR", String(e && e.message || e)); return false; });

if (ok) {
  for (const [name, az, el] of [["az35-el32", 35, 32], ["az135-el28", 135, 28], ["top-az10-el78", 10, 78], ["low-az215-el14", 215, 14]]) {
    await page.evaluate(([az, el]) => window.__roofRender(az, el, 260), [az, el]);
    await page.waitForTimeout(250);
    await page.screenshot({ path: OUT + name + ".png", clip: { x: 0, y: 0, width: 1300, height: 850 } });
    console.log("shot", name);
  }
}
await browser.close();
console.log("done", ok);

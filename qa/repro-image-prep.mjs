import { chromium } from "@playwright/test";
import { readFileSync } from "node:fs";
const PIXEL = readFileSync("qa/fixtures/pixel.png");
const browser = await chromium.launch({ args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--no-sandbox"] });
const page = await (await browser.newContext()).newPage();
await page.goto("http://127.0.0.1:5173/", { waitUntil: "load" });
await page.waitForTimeout(3000);
const result = await page.evaluate(async (b64) => {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const file = new File([bytes], "pixel.png", { type: "image/png" });
  const url = URL.createObjectURL(file);
  const img = new Image();
  const step1 = await new Promise((resolve) => {
    img.onload = () => resolve(`loaded ${img.naturalWidth}x${img.naturalHeight}`);
    img.onerror = () => resolve("error event");
    setTimeout(() => resolve("TIMEOUT waiting for image"), 5000);
    img.src = url;
  });
  const canvas = document.createElement("canvas");
  canvas.width = 1; canvas.height = 1;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(img, 0, 0, 1, 1);
  const step2 = await new Promise((resolve) => {
    canvas.toBlob((b) => resolve(b ? `blob ${b.type} ${b.size}b` : "null blob"), "image/jpeg", 0.85);
    setTimeout(() => resolve("TIMEOUT waiting for toBlob"), 5000);
  });
  return { step1, step2 };
}, PIXEL.toString("base64"));
console.log(JSON.stringify(result));
await browser.close();

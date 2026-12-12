import { ModuleRegistry } from "./core/registry/loader";
import "./style.css";

async function bootstrap(): Promise<void> {
  // Repeat-visit/offline caching of same-origin static assets (production
  // only — dev serves live modules and must never be cached).
  if (import.meta.env.PROD && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => { /* caching is best-effort */ });
  }
  const modules = new ModuleRegistry();
  (window as Window & { __UNILORIN_MODULES__?: ModuleRegistry }).__UNILORIN_MODULES__ = modules;
  // Defer module discovery/registration (and the chunks it pulls, e.g.
  // campus-models/Three.js) until after the app's first paint: the registry
  // is populated progressively and existing call sites tolerate it being
  // empty at first. This keeps optional modules off the critical path on
  // slow connections.
  const scheduleInit = window.requestIdleCallback
    ? (cb: () => void) => window.requestIdleCallback(cb, { timeout: 4000 })
    : (cb: () => void) => window.setTimeout(cb, 1500);
  scheduleInit(() => {
    void modules.initialize().catch((error: unknown) => {
      console.error("[modules] deferred initialization failed:", error);
    });
  });
  if (import.meta.hot) {
    let refreshQueued = false;
    import.meta.hot.on("vite:afterUpdate", () => {
      if (refreshQueued) return;
      refreshQueued = true;
      queueMicrotask(async () => {
        refreshQueued = false;
        try {
          modules.unregisterAll();
          await modules.initialize();
          console.info("[modules] development registry refreshed");
        } catch (error) {
          console.error("[modules] development refresh failed:", error);
        }
      });
    });
  }
  await import("./application");
}

void bootstrap().catch((error: unknown) => {
  console.error("Application bootstrap failed:", error);
  const message = document.createElement("div");
  message.className = "data-error";
  message.textContent = error instanceof Error ? error.message : "Application startup failed.";
  document.body.appendChild(message);
});

import { loadModules } from "./core/registry/loader";
import type { ModuleRegistry } from "./core/registry/loader";
import "./style.css";

async function bootstrap(): Promise<void> {
  const modules: ModuleRegistry = await loadModules();
  (window as Window & { __UNILORIN_MODULES__?: ModuleRegistry }).__UNILORIN_MODULES__ = modules;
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

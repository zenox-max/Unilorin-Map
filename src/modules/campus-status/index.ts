import { config } from "./module.config";
import type { ModuleDefinition } from "../../core/registry/types";

const definition: ModuleDefinition = {
  id: config.id,
  register({ routes, services, events }) {
    const service = {
      status: () => ({ name: "UNILORIN Campus Map", state: "ready", module: config.id }),
    };
    services.register(config.id, "campus-status", service);
    routes.register(config.id, {
      method: "GET",
      path: "/api/campus/status",
      handler: () => Response.json(service.status()),
    });
    events.on(config.id, "campus:status-requested", () => {
      console.info("Campus status requested.");
    });
    return () => events.emit("campus:module-unloaded", { id: config.id });
  },
};

export { config };
export default definition;

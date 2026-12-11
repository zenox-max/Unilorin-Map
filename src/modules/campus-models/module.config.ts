import type { ModuleConfig } from "../../core/registry/types";

export const config: ModuleConfig = {
  id: "campus-models",
  enabled: true,
  dependsOn: [],
  permissions: ["campus.models.read", "campus.models.write"],
  database: ["campus_buildings"],
};

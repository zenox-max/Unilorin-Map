import type { ModuleConfig } from "../../core/registry/types";

export const config: ModuleConfig = {
  id: "campus-status",
  enabled: true,
  dependsOn: [],
  permissions: ["campus.read"],
  database: [],
};

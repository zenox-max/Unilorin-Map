// UNILORIN Map — Template assignment for derived (non-authored) buildings.
// Pure and synchronous: maps category/name -> one of MODEL_TEMPLATES, then
// applies the template onto a default model while preserving measured
// height/floor data. Used by the Studio derived-model path only.

import { MODEL_TEMPLATES, applyTemplate, type BuildingModel } from "./types";

const CATEGORY_TEMPLATE: Record<string, string> = {
  hostel: "hostel-block", residential_area: "hostel-block",
  faculty: "faculty-tower", department: "faculty-tower", department_building: "modern-lecture",
  academic_block: "modern-lecture", lecture_hall: "modern-lecture", classroom: "modern-lecture",
  laboratory: "laboratory-complex",
  auditorium: "auditorium", venue: "auditorium",
  library: "library",
  sports: "sports-hall", sports_facility: "sports-hall", stadium: "sports-hall",
  administration: "administrative", administrative_office: "administrative", security: "administrative",
  health: "administrative", medical_facility: "administrative",
  worship: "traditional-institutional", religious_facility: "traditional-institutional",
  restaurant: "cafeteria", cafe: "cafeteria", fast_food: "cafeteria", bakery: "cafeteria", recreation: "cafeteria",
  commercial: "modern-lecture", shop: "modern-lecture", supermarket: "modern-lecture",
  bank: "administrative", atm: "administrative",
};

/** Ordered so specific venue/library/sports terms win over the generic "hall". */
const NAME_RULES: Array<[RegExp, string]> = [
  [/\b(hostel|residence hall|hall of residence)\b/i, "hostel-block"],
  [/\blibrary\b/i, "library"],
  [/\b(auditorium|amphitheatre|amphitheater|lecture theatre)\b/i, "auditorium"],
  [/\b(sports|stadium|arena|gymnasium|sport)\b/i, "sports-hall"],
  [/\b(laborator|lab\b)/i, "laboratory-complex"],
  [/\bfaculty\b/i, "faculty-tower"],
  [/\b(administration|administrative|admin block|senate|registry)\b/i, "administrative"],
  [/\b(cafeteria|canteen|restaurant|food court)\b/i, "cafeteria"],
  [/\bmosque|chapel|church\b/i, "traditional-institutional"],
  [/\b(clinic|health centre|health center|medical)\b/i, "administrative"],
];

export function templateIdForBuilding(name: string, category?: string | null): string {
  if (category && CATEGORY_TEMPLATE[category]) return CATEGORY_TEMPLATE[category];
  const n = name ?? "";
  for (const [re, id] of NAME_RULES) if (re.test(n)) return id;
  return "modern-lecture";
}

/** Apply the assigned template to `model`, preserving identity + measured
 *  height/floors (templates carry their own nominal heights, which must never
 *  overwrite surveyed/estimated dimensions for this footprint). */
export function applyBuildingTemplate(model: BuildingModel, name: string, category?: string | null): BuildingModel {
  const templateId = templateIdForBuilding(name, category);
  const template = MODEL_TEMPLATES.find((t) => t.id === templateId);
  if (!template) return model;
  const keep = { featureId: model.featureId, name: model.name, heightM: model.heightM, floors: model.floors, floorHeightM: model.floorHeightM, groundElevationM: model.groundElevationM, heightStatus: model.heightStatus, imported: model.imported, referencePhotos: model.referencePhotos, validationStatus: model.validationStatus, version: model.version, updatedAt: model.updatedAt };
  const out = applyTemplate(model, template);
  Object.assign(out, keep, { templateId });
  // Window rows follow this building's floors, not the template's nominal ones.
  out.windows.rows = Math.max(1, Math.min(12, out.floors));
  out.notes = out.notes ? `${out.notes} · template:${templateId}` : `Derived from template:${templateId}`;
  return out;
}

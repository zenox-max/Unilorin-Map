"use strict";
/**
 * Centralized role-based access control for UNILORIN Maps.
 *
 * Roles stored in the DB keep their legacy names (viewer / editor /
 * reviewer / administrator) so existing accounts and data are preserved;
 * permissions are the authoritative capability model consumed by both
 * backends (this module mirrors rust-backend/src/rbac.rs exactly) and by
 * `GET /api/auth/me`, which the frontend uses only to decide what to
 * *render* — every protected endpoint re-checks permissions server-side
 * against the role loaded from the database (see authRequired).
 *
 * Experience mapping:
 *   administrator -> "admin" experience (full platform + developer tools)
 *   everyone else  -> "user" experience (normal campus application;
 *                     legacy editor/reviewer staff permissions remain
 *                     available to those accounts server-side, e.g. Map
 *                     Studio editing for editors, moderation for reviewers)
 */

const VIEWER = [
  "map.view",
  "map.navigate",
  "places.view",
  "places.create",
  "places.suggest",
  "reviews.create",
  "ratings.create",
  "media.upload",
  "profile.view",
];

const EDITOR = [
  ...VIEWER,
  "mapstudio.access",
  "geometry.edit",
  "roads.manage",
  "buildings.manage",
  "studio.publish",
];

const REVIEWER = [
  ...EDITOR,
  "moderation.access",
  "audit.view",
];

const ADMINISTRATOR = [
  ...REVIEWER,
  "users.manage",
  "integrations.manage",
  "system.configure",
  "developer.access",
  "studio.rollback",
];

const ROLE_PERMISSIONS = {
  viewer: VIEWER,
  editor: EDITOR,
  reviewer: REVIEWER,
  administrator: ADMINISTRATOR,
};

function permissionsForRole(role) {
  return ROLE_PERMISSIONS[role] || [];
}

function experienceForRole(role) {
  return role === "administrator" ? "admin" : "user";
}

function hasPermission(role, permission) {
  return permissionsForRole(role).includes(permission);
}

/** Express middleware: 401 when unauthenticated, 403 without the permission. */
function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: "authentication required" });
    if (!hasPermission(req.user.role, permission)) {
      return res.status(403).json({ error: `requires permission ${permission}` });
    }
    next();
  };
}

module.exports = {
  ROLE_PERMISSIONS,
  permissionsForRole,
  experienceForRole,
  hasPermission,
  requirePermission,
};

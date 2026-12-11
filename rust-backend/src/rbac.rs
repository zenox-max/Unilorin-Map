//! Centralized role-based access control.
//!
//! Mirrors `server/src/rbac.js` exactly (same permission names and grants):
//! the DB keeps legacy role names (viewer/editor/reviewer/administrator),
//! permissions are the authoritative capability model, and
//! `experience_for_role` maps a role to the frontend experience selector
//! ("admin" only for administrators, "user" for everyone else).
//!
//! Authorization is always resolved from the DATABASE role (see
//! `auth::authenticate_db`); the JWT only proves identity. The frontend
//! receives permissions via `/api/auth/me` purely to decide what to render.

use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;

/// A user whose role/permissions were loaded from the database for this
/// request (never trusted from the token claims).
#[derive(Debug, Clone)]
pub struct AuthUser {
    pub id: i64,
    pub email: String,
    pub role: String,
}

const VIEWER: &[&str] = &[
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

const EDITOR: &[&str] = &[
    "map.view",
    "map.navigate",
    "places.view",
    "places.create",
    "places.suggest",
    "reviews.create",
    "ratings.create",
    "media.upload",
    "profile.view",
    "mapstudio.access",
    "geometry.edit",
    "roads.manage",
    "buildings.manage",
    "studio.publish",
];

const REVIEWER: &[&str] = &[
    "map.view",
    "map.navigate",
    "places.view",
    "places.create",
    "places.suggest",
    "reviews.create",
    "ratings.create",
    "media.upload",
    "profile.view",
    "mapstudio.access",
    "geometry.edit",
    "roads.manage",
    "buildings.manage",
    "studio.publish",
    "moderation.access",
    "audit.view",
];

const ADMINISTRATOR: &[&str] = &[
    "map.view",
    "map.navigate",
    "places.view",
    "places.create",
    "places.suggest",
    "reviews.create",
    "ratings.create",
    "media.upload",
    "profile.view",
    "mapstudio.access",
    "geometry.edit",
    "roads.manage",
    "buildings.manage",
    "studio.publish",
    "moderation.access",
    "audit.view",
    "users.manage",
    "integrations.manage",
    "system.configure",
    "developer.access",
    "studio.rollback",
];

pub fn permissions_for_role(role: &str) -> &'static [&'static str] {
    match role {
        "viewer" => VIEWER,
        "editor" => EDITOR,
        "reviewer" => REVIEWER,
        "administrator" => ADMINISTRATOR,
        _ => &[],
    }
}

pub fn experience_for_role(role: &str) -> &'static str {
    if role == "administrator" {
        "admin"
    } else {
        "user"
    }
}

pub fn has_permission(role: &str, permission: &str) -> bool {
    permissions_for_role(role).contains(&permission)
}

/// 403 unless the (DB-resolved) user holds `permission`.
pub fn require_permission(user: &AuthUser, permission: &str) -> Result<(), Response> {
    if has_permission(&user.role, permission) {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": format!("requires permission {permission}") })),
        )
            .into_response())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn viewer_is_plain_user() {
        assert_eq!(experience_for_role("viewer"), "user");
        assert!(has_permission("viewer", "places.create"));
        assert!(!has_permission("viewer", "mapstudio.access"));
        assert!(!has_permission("viewer", "developer.access"));
    }

    #[test]
    fn editor_keeps_studio_but_not_admin() {
        assert!(has_permission("editor", "mapstudio.access"));
        assert!(has_permission("editor", "studio.publish"));
        assert!(!has_permission("editor", "users.manage"));
        assert!(!has_permission("editor", "studio.rollback"));
    }

    #[test]
    fn administrator_has_everything() {
        for p in [
            "mapstudio.access",
            "users.manage",
            "integrations.manage",
            "system.configure",
            "developer.access",
            "studio.rollback",
            "moderation.access",
            "audit.view",
        ] {
            assert!(has_permission("administrator", p), "missing {p}");
        }
        assert_eq!(experience_for_role("administrator"), "admin");
    }

    #[test]
    fn unknown_role_fails_closed() {
        assert!(permissions_for_role("superadmin").is_empty());
        assert_eq!(experience_for_role("superadmin"), "user");
    }
}

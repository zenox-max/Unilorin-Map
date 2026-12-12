//! Auth parity with the Node backend: register / login / me / role admin.
//! Passwords are bcrypt (verifies Node-issued $2a$ hashes), tokens are the
//! same HS256 JWT shape, and role rules mirror Node exactly — including
//! "no self-registering as administrator".

use axum::{
    extract::{ConnectInfo, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};

use crate::auth::{authenticate_db, Claims};
use crate::rbac::{experience_for_role, permissions_for_role, require_permission};

/// Per-IP auth throttling, mirroring Node's rateLimitAuth (30/min).
fn auth_rate_ok(ip: &str) -> bool {
    static WINDOWS: OnceLock<Mutex<HashMap<String, (u32, i64)>>> = OnceLock::new();
    let map = WINDOWS.get_or_init(|| Mutex::new(HashMap::new()));
    let now = chrono::Utc::now().timestamp();
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    let entry = guard.entry(ip.to_string()).or_insert((0, now + 60));
    if now > entry.1 {
        *entry = (0, now + 60);
    }
    entry.0 += 1;
    entry.0 <= 30
}

fn too_many_auth() -> Response {
    err(StatusCode::TOO_MANY_REQUESTS, "too many auth attempts — try again in a minute")
}

#[derive(Deserialize)]
pub struct RegisterBody {
    pub email: String,
    pub password: String,
    pub name: Option<String>,
    // NOTE: no `role` field — public registration always creates a viewer
    // account. Privileged roles are granted only by an administrator
    // (PATCH /api/admin/users/{id}/role) or provisioning (create-admin CLI).
}

#[derive(Deserialize)]
pub struct LoginBody {
    pub email: String,
    pub password: String,
}

#[derive(Deserialize)]
pub struct RoleBody {
    pub role: String,
}

fn public_user(row: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": row.get::<i32, _>("id"),
        "email": row.get::<String, _>("email"),
        "name": row.get::<Option<String>, _>("name"),
        "role": row.get::<String, _>("role"),
    })
}

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn valid_email(email: &str) -> bool {
    let mut parts = email.split('@');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(local), Some(domain), None) => !local.is_empty() && domain.contains('.') && !domain.starts_with('.'),
        _ => false,
    }
}

pub async fn register(
    State(pool): State<PgPool>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(body): Json<RegisterBody>,
) -> Response {
    if !auth_rate_ok(&addr.ip().to_string()) {
        return too_many_auth();
    }
    let email = body.email.trim().to_lowercase();
    if !valid_email(&email) {
        return err(StatusCode::BAD_REQUEST, "valid email required");
    }
    if body.password.len() < 8 {
        return err(StatusCode::BAD_REQUEST, "password must be at least 8 characters");
    }
    // Public registration always creates a normal viewer account; any
    // client-supplied role is ignored (see RegisterBody). Privileged roles
    // come only from an administrator or the create-admin CLI.
    let role = "viewer".to_string();
    let hash = match bcrypt::hash(&body.password, 10) {
        Ok(h) => h,
        Err(e) => {
            tracing::error!(error = %e, "password hashing failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "registration failed");
        }
    };
    let name = body.name.as_ref().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    let row = sqlx::query(
        "INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING id, email, name, role",
    )
    .bind(&email)
    .bind(name)
    .bind(&hash)
    .bind(&role)
    .fetch_optional(&pool)
    .await;
    match row {
        Ok(Some(r)) => {
            let user_id: i32 = r.get("id");
            let _ = sqlx::query("INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES ($1,$2,'register',$2)")
                .bind(user_id)
                .bind(&email)
                .execute(&pool)
                .await;
            let claims = Claims {
                sub: user_id as i64,
                email: email.clone(),
                role: role.clone(),
                exp: None,
            };
            match crate::auth::issue_token(&claims) {
                Ok(token) => (StatusCode::CREATED, Json(json!({ "token": token, "user": public_user(&r), "experience": experience_for_role(&role), "permissions": permissions_for_role(&role) }))).into_response(),
                Err(e) => {
                    tracing::error!(error = %e, "token issue failed");
                    err(StatusCode::INTERNAL_SERVER_ERROR, "token issue failed")
                }
            }
        }
        Ok(None) => err(StatusCode::INTERNAL_SERVER_ERROR, "registration failed"),
        Err(e) => {
            if e.as_database_error().and_then(|d| d.code().map(|c| c.as_ref() == "23505")).unwrap_or(false) {
                err(StatusCode::CONFLICT, "email already registered")
            } else {
                tracing::error!(error = %e, "register insert failed");
                err(StatusCode::INTERNAL_SERVER_ERROR, "registration failed")
            }
        }
    }
}

pub async fn login(
    State(pool): State<PgPool>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    Json(body): Json<LoginBody>,
) -> Response {
    if !auth_rate_ok(&addr.ip().to_string()) {
        return too_many_auth();
    }
    let email = body.email.trim().to_lowercase();
    let row = match sqlx::query("SELECT * FROM users WHERE email = $1").bind(&email).fetch_optional(&pool).await {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "login lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "login failed");
        }
    };
    let row = match row {
        Some(r) => r,
        None => return err(StatusCode::UNAUTHORIZED, "invalid email or password"),
    };
    let stored_hash: String = row.get("password_hash");
    let ok = bcrypt::verify(&body.password, &stored_hash).unwrap_or(false);
    if !ok {
        return err(StatusCode::UNAUTHORIZED, "invalid email or password");
    }
    let claims = Claims {
        sub: row.get::<i32, _>("id") as i64,
        email: row.get::<String, _>("email"),
        role: row.get::<String, _>("role"),
        exp: None,
    };
    let role: String = row.get("role");
    match crate::auth::issue_token(&claims) {
        Ok(token) => Json(json!({ "token": token, "user": public_user(&row), "experience": experience_for_role(&role), "permissions": permissions_for_role(&role) })).into_response(),
        Err(e) => {
            tracing::error!(error = %e, "token issue failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "token issue failed")
        }
    }
}

pub async fn me(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    // DB-resolved identity (fresh role), then the full profile row.
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    match sqlx::query("SELECT id, email, name, role FROM users WHERE id = $1")
        .bind(user.id as i32)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(row)) => {
            let role: String = row.get("role");
            Json(json!({ "user": public_user(&row), "experience": experience_for_role(&role), "permissions": permissions_for_role(&role) })).into_response()
        }
        Ok(None) => err(StatusCode::UNAUTHORIZED, "user no longer exists"),
        Err(e) => {
            tracing::error!(error = %e, "me lookup failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "lookup failed")
        }
    }
}

pub async fn patch_role(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<i32>,
    Json(body): Json<RoleBody>,
) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "users.manage") {
        return r;
    }
    if !["viewer", "editor", "reviewer", "administrator"].contains(&body.role.as_str()) {
        return err(StatusCode::BAD_REQUEST, "role must be one of viewer, editor, reviewer, administrator");
    }
    match sqlx::query("UPDATE users SET role = $1 WHERE id = $2 RETURNING id, email, name, role")
        .bind(&body.role)
        .bind(id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(row)) => {
            let _ = sqlx::query("INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES ($1,$2,'role-change',$3)")
                .bind(user.id as i32)
                .bind(&user.email)
                .bind(format!("user {} -> {}", row.get::<String, _>("email"), body.role))
                .execute(&pool)
                .await;
            Json(json!({ "user": public_user(&row) })).into_response()
        }
        Ok(None) => err(StatusCode::NOT_FOUND, "user not found"),
        Err(e) => {
            tracing::error!(error = %e, "role patch failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "role update failed")
        }
    }
}

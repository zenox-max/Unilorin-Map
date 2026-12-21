//! JWT authentication compatible with the Node backend (HS256, same
//! `JWT_SECRET` env), so tokens minted by either service verify on the other
//! during the incremental migration.

use axum::{
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;
use sqlx::{PgPool, Row};
use std::sync::OnceLock;

use crate::rbac::AuthUser;

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
pub struct Claims {
    pub sub: i64,
    pub email: String,
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exp: Option<i64>,
}

/// Mint an HS256 token identical in shape to the Node backend's
/// (`{sub,email,role}` + 7-day expiry), so tokens verify on either service.
pub fn issue_token(claims: &Claims) -> Result<String, jsonwebtoken::errors::Error> {
    let mut full = claims.clone();
    if full.exp.is_none() {
        full.exp = Some(chrono::Utc::now().timestamp() + 7 * 24 * 60 * 60);
    }
    let key = jsonwebtoken::EncodingKey::from_secret(jwt_secret().as_bytes())?;
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &full, &key)
}

fn jwt_secret() -> &'static str {
    static SECRET: OnceLock<String> = OnceLock::new();
    // Empty env (e.g. compose `${JWT_SECRET:-}`) counts as unset, matching
    // the Node backend's `process.env.JWT_SECRET || <dev fallback>` exactly.
    SECRET.get_or_init(|| {
        std::env::var("JWT_SECRET")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "dev-only-change-me-secret".to_string())
    })
}

pub fn role_rank(role: &str) -> i32 {
    match role {
        "viewer" => 0,
        "editor" => 1,
        "reviewer" => 2,
        "administrator" => 3,
        _ => -1,
    }
}

pub fn authenticate(headers: &HeaderMap) -> Result<Claims, Response> {
    let header = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = header.strip_prefix("Bearer ").unwrap_or("");
    if token.is_empty() {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "authentication required" })),
        )
            .into_response());
    }
    let key = match jsonwebtoken::DecodingKey::from_secret(jwt_secret().as_bytes()) {
        Ok(k) => k,
        Err(_) => return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid or expired token" })),
        )
            .into_response()),
    };
    let validation = jsonwebtoken::Validation::default();
    match jsonwebtoken::decode::<Claims>(token, &key, &validation) {
        Ok(data) => Ok(data.claims),
        Err(_) => Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid or expired token" })),
        )
            .into_response()),
    }
}

/// Authenticate the bearer token, then resolve the user's CURRENT role
/// from the database. The JWT proves identity only; the DB is the source
/// of truth for authorization, so role changes and account revocation
/// apply immediately instead of at token expiry (7 days).
pub async fn authenticate_db(pool: &PgPool, headers: &HeaderMap) -> Result<AuthUser, Response> {
    let claims = authenticate(headers)?;
    match sqlx::query("SELECT id, email, role FROM users WHERE id = $1")
        .bind(claims.sub as i32)
        .fetch_optional(pool)
        .await
    {
        Ok(Some(row)) => Ok(AuthUser {
            id: row.get::<i32, _>("id") as i64,
            email: row.get("email"),
            role: row.get("role"),
        }),
        Ok(None) => Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "user no longer exists" })),
        )
            .into_response()),
        Err(e) => {
            tracing::error!(error = %e, "auth user lookup failed");
            Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "authentication failed" })),
            )
                .into_response())
        }
    }
}

pub fn require_role(claims: &Claims, min: &str) -> Result<(), Response> {
    if role_rank(&claims.role) >= role_rank(min) {
        Ok(())
    } else {
        Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": format!("requires {min} role or higher") })),
        )
            .into_response())
    }
}

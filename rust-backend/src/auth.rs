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
use std::sync::OnceLock;

#[derive(Debug, Clone, Deserialize)]
pub struct Claims {
    pub sub: i64,
    pub email: String,
    pub role: String,
}

fn jwt_secret() -> &'static str {
    static SECRET: OnceLock<String> = OnceLock::new();
    SECRET.get_or_init(|| std::env::var("JWT_SECRET").unwrap_or_else(|_| "dev-only-change-me-secret".to_string()))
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
    let key = jsonwebtoken::DecodingKey::from_secret(jwt_secret().as_bytes());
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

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
    let key = jsonwebtoken::EncodingKey::from_secret(jwt_secret().as_bytes());
    jsonwebtoken::encode(&jsonwebtoken::Header::default(), &full, &key)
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

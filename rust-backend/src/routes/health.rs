use axum::{extract::State, http::StatusCode, response::IntoResponse, Json};
use serde_json::json;
use sqlx::PgPool;

/// Liveness: the process is up. Deliberately does not touch the database,
/// so orchestrators do not restart a healthy process for a DB blip.
pub async fn health() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "service": "unilorin-maps-rust", "version": env!("CARGO_PKG_VERSION") })),
    )
}

/// Node-compatible readiness path (`GET /api/health`): same shape the
/// frontend and Node healthcheck expect.
pub async fn api_health(State(pool): State<PgPool>) -> impl IntoResponse {
    match sqlx::query("SELECT 1").execute(&pool).await {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "db": true, "service": "unilorin-maps-rust" })),
        ),
        Err(e) => {
            tracing::error!(error = %e, "api health database check failed");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "ok": false, "db": false, "error": "database unavailable" })),
            )
        }
    }
}

/// Readiness: the service can currently serve traffic (database reachable).
/// Failure detail is logged server-side only, never returned to clients.
pub async fn ready(State(pool): State<PgPool>) -> impl IntoResponse {
    match sqlx::query("SELECT 1").execute(&pool).await {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "db": true, "service": "unilorin-maps-rust", "version": env!("CARGO_PKG_VERSION") })),
        ),
        Err(e) => {
            tracing::error!(error = %e, "readiness database check failed");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "ok": false, "db": false, "service": "unilorin-maps-rust", "error": "database unavailable" })),
            )
        }
    }
}

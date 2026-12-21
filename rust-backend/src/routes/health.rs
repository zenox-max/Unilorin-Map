use axum::{extract::State, http::StatusCode, response::IntoResponse, Json};
use serde_json::json;
use sqlx::PgPool;

/// Build identity exposed to clients: the Git commit the deployment was
/// built from (Render provides RENDER_GIT_COMMIT). Never includes secrets.
fn build_commit() -> String {
    std::env::var("RENDER_GIT_COMMIT")
        .or_else(|_| std::env::var("GIT_COMMIT"))
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "dev".to_string())
}

/// Liveness: the process is up. Deliberately does not touch the database,
/// so orchestrators do not restart a healthy process for a DB blip.
pub async fn health() -> impl IntoResponse {
    (
        StatusCode::OK,
        Json(json!({ "ok": true, "service": "unilorin-maps-rust", "version": env!("CARGO_PKG_VERSION"), "commit": build_commit() })),
    )
}

/// Node-compatible readiness path (`GET /api/health`): same shape the
/// frontend and Node healthcheck expect.
pub async fn api_health(State(pool): State<PgPool>) -> impl IntoResponse {
    match sqlx::query("SELECT 1").execute(&pool).await {
        Ok(_) => (
            StatusCode::OK,
            Json(json!({ "ok": true, "db": true, "service": "unilorin-maps-rust", "commit": build_commit() })),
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

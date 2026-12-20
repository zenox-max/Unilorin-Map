mod auth;
mod config;
mod db;
mod geometry;
mod rbac;
mod routes;

use axum::{
    http::StatusCode,
    routing::{delete, get, post, put},
    Router,
};
use std::time::Duration;
use tower_http::{compression::CompressionLayer, cors::CorsLayer, timeout::TimeoutLayer, trace::TraceLayer};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    // Fail closed in production: never run with the development JWT secret.
    if std::env::var("APP_ENV").as_deref() == Ok("production") {
        match std::env::var("JWT_SECRET") {
            Ok(s) if s.len() >= 16 && s != "dev-only-change-me-secret" => {}
            _ => anyhow::bail!("JWT_SECRET must be set to a strong secret when APP_ENV=production"),
        }
    }

    let cfg = config::Config::from_env();
    let pool = db::connect(&cfg.database_url).await?;
    db::migrate(&pool).await?;
    tracing::info!("database connected, schema verified");

    // `create-admin` subcommand: provision/rotate the administrator account
    // from ADMIN_EMAIL + ADMIN_PASSWORD env vars, then exit (no server).
    if std::env::args().nth(1).as_deref() == Some("create-admin") {
        return routes::admin::create_admin_cli(&pool).await;
    }

    let cors = if cfg.cors_origin == "*" {
        tracing::warn!("CORS_ORIGIN is '*': any origin may call this API. Restrict it outside local development.");
        CorsLayer::permissive()
    } else {
        use axum::http::{header, Method};
        CorsLayer::new()
            .allow_origin(
                cfg.cors_origin
                    .split(',')
                    .filter_map(|s| s.trim().parse().ok())
                    .collect::<Vec<_>>(),
            )
            .allow_methods([
                Method::GET,
                Method::POST,
                Method::PUT,
                Method::PATCH,
                Method::DELETE,
            ])
            .allow_headers([header::CONTENT_TYPE, header::AUTHORIZATION])
    };

    let app = Router::new()
        .route("/health", get(routes::health::health))
        .route("/ready", get(routes::health::ready))
        .route("/api/health", get(routes::health::api_health))
        .route("/api/geo/elevation", get(routes::geo::elevation))
        .route("/api/geocode/api", get(routes::geo::geocode))
        .route("/api/geocode/api/", get(routes::geo::geocode))
        .route("/api/public/features", get(routes::places::public_features))
        .route("/api/places", get(routes::places::list_places))
        .route("/api/places/{id}", get(routes::places::get_place))
        .route("/api/places/{featureId}/profile", get(routes::profile::get_profile))
        .route("/api/places/{featureId}/rating", get(routes::profile::get_rating))
        .route("/api/places/{featureId}/media", get(routes::profile::list_media))
        .route("/api/places/{featureId}/reviews", get(routes::profile::list_reviews))
        .route("/api/places/{featureId}/rating", put(routes::community::put_rating))
        .route("/api/places/{featureId}/rating", delete(routes::community::delete_rating))
        .route("/api/places/{featureId}/reviews", post(routes::community::create_review))
        .route("/api/places/{featureId}/reviews/{reviewId}", put(routes::community::update_review))
        .route("/api/places/{featureId}/reviews/{reviewId}", delete(routes::community::delete_review))
        .route("/api/places/{featureId}/reviews/{reviewId}/helpful", post(routes::community::helpful_review))
        .route("/api/places/{featureId}/media/{mediaId}/helpful", post(routes::community::helpful_media))
        .route("/api/places/{featureId}/media/{mediaId}/cover", post(routes::community::set_cover))
        .route("/api/places/{featureId}/media/{mediaId}", delete(routes::community::delete_media))
        .route("/api/media/{id}/content", get(routes::community::media_content))
        .route(
            "/api/places/{featureId}/media",
            post(routes::upload::upload_media).layer(axum::extract::DefaultBodyLimit::max(110 * 1024 * 1024)),
        )
        .route("/api/places/contributions/me", get(routes::submissions::my_contributions))
        .route("/api/place-submissions", post(routes::submissions::create_submission))
        .route("/api/place-submissions", get(routes::submissions::list_submissions))
        .route("/api/place-submissions/{id}", get(routes::submissions::get_submission))
        .route("/api/place-submissions/{id}", axum::routing::patch(routes::submissions::patch_submission))
        .route("/api/place-submissions/{id}", delete(routes::submissions::delete_submission))
        .route("/api/place-submissions/{id}/moderate", post(routes::submissions::moderate_submission))
        .route("/api/places/{featureId}/suggested-edits", post(routes::submissions::create_suggested_edit))
        .route("/api/places/{featureId}/suggested-edits/{editId}", delete(routes::submissions::delete_suggested_edit))
        .route("/api/content-reports", post(routes::submissions::create_content_report))
        .route("/api/moderation/queue", get(routes::moderation::queue))
        .route("/api/moderation/media/{id}", post(routes::moderation::moderate_media))
        .route("/api/moderation/reviews/{id}", post(routes::moderation::moderate_review))
        .route("/api/moderation/suggested-edits/{id}", post(routes::moderation::moderate_suggested_edit))
        .route("/api/moderation/reports/{id}", post(routes::moderation::moderate_report))
        .route("/api/auth/register", post(routes::auth::register))
        .route("/api/auth/login", post(routes::auth::login))
        .route("/api/auth/me", get(routes::auth::me))
        .route("/api/admin/users/{id}/role", axum::routing::patch(routes::auth::patch_role))
        .route("/api/admin/users", get(routes::admin::list_users))
        .route("/api/admin/stats", get(routes::admin::stats))
        .route("/api/studio/features", get(routes::studio::list_features))
        .route("/api/studio/features", post(routes::studio::bulk_upsert))
        .route("/api/studio/features/bulk", post(routes::studio::bulk_upsert))
        .route("/api/studio/features/{id}", delete(routes::studio::delete_feature))
        .route("/api/studio/publish", post(routes::studio::publish))
        .route("/api/studio/versions", get(routes::studio::list_versions))
        .route("/api/studio/rollback", post(routes::studio::rollback))
        .route("/api/studio/building-models", get(routes::studio::list_building_models))
        .route("/api/studio/building-models/{id}", axum::routing::put(routes::studio::upsert_building_model))
        .route("/api/studio/building-models/{id}", delete(routes::studio::delete_building_model))
        .route("/api/integrations/catalog", get(routes::integrations::catalog))
        .route("/api/integrations", get(routes::integrations::list_connections))
        .route("/api/integrations/sync-history", get(routes::integrations::sync_history))
        .route("/api/integrations/{provider}/{service}/handoff", post(routes::integrations::handoff))
        .route("/api/integrations/{provider}/{service}/connect", get(routes::integrations::connect))
        .route("/api/integrations/callback/{provider}", get(routes::integrations::callback))
        .route("/api/integrations/{provider}/{service}/test", post(routes::integrations::test_connection))
        .route("/api/integrations/{provider}/{service}", delete(routes::integrations::disconnect))
        .route("/api/integrations/{provider}/{service}/sync", post(routes::integrations::sync))
        .route("/api/audit", get(routes::integrations::audit_log))
        .route("/api/router/rebuild-script", get(routes::router_pack::rebuild_script))
        .route("/api/router/extract", get(routes::router_pack::extract))
        .layer(cors)
        .layer(TraceLayer::new_for_http())
        .layer(TimeoutLayer::with_status_code(
            StatusCode::REQUEST_TIMEOUT,
            Duration::from_secs(30),
        ))
        .layer(CompressionLayer::new())
        .with_state(pool);

    let addr = format!("0.0.0.0:{}", cfg.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("UNILORIN Maps Rust API listening on {addr}");
    axum::serve(listener, app.into_make_service_with_connect_info::<std::net::SocketAddr>())
        .with_graceful_shutdown(shutdown_signal())
        .await?;
    tracing::info!("UNILORIN Maps Rust API shut down cleanly");
    Ok(())
}

/// Resolves when the process receives Ctrl-C (SIGINT) or, on Unix, SIGTERM.
async fn shutdown_signal() {
    let ctrl_c = async {
        if let Err(e) = tokio::signal::ctrl_c().await {
            tracing::error!(error = %e, "failed to install Ctrl-C handler");
        }
    };

    #[cfg(unix)]
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut sig) => {
                sig.recv().await;
            }
            Err(e) => tracing::error!(error = %e, "failed to install SIGTERM handler"),
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
    tracing::info!("shutdown signal received, draining connections");
}

//! Administrator endpoints: user listing, dashboard aggregates, and the
//! `create-admin` provisioning CLI. All routes require DB-resolved
//! permissions (users.manage / developer.access) — see `crate::rbac`.

use axum::{
    extract::State,
    http::HeaderMap,
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use sqlx::{PgPool, Row};

use crate::auth::authenticate_db;
use crate::rbac::require_permission;

fn err(status: axum::http::StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "error": msg }))).into_response()
}

pub async fn list_users(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "users.manage") {
        return r;
    }
    match sqlx::query("SELECT id, email, name, role, created_at FROM users ORDER BY id")
        .fetch_all(&pool)
        .await
    {
        Ok(rows) => {
            let users: Vec<_> = rows
                .iter()
                .map(|r| {
                    json!({
                        "id": r.get::<i32, _>("id"),
                        "email": r.get::<String, _>("email"),
                        "name": r.get::<Option<String>, _>("name"),
                        "role": r.get::<String, _>("role"),
                        "created_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("created_at").map(|t| t.to_rfc3339()),
                    })
                })
                .collect();
            Json(json!({ "users": users })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "admin users list failed");
            err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, "failed to load users")
        }
    }
}

pub async fn stats(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "developer.access") {
        return r;
    }
    // Real aggregates from the live tables (same shape as the Node API).
    // Round-trip batching: each query costs ~one network RTT to the database,
    // so the independent aggregates run concurrently and the five scalar
    // counts share a single statement instead of nine sequential round trips.
    let counts = sqlx::query(
        "SELECT \
         (SELECT count(*) FROM place_submissions WHERE status IN ('submitted','under_review','needs_correction'))::bigint AS pending_subs, \
         (SELECT count(*) FROM place_reviews WHERE status = 'pending')::bigint AS pending_reviews, \
         (SELECT count(*) FROM content_reports WHERE status = 'open')::bigint AS pending_reports, \
         (SELECT count(*) FROM place_media WHERE status = 'pending')::bigint AS pending_media, \
         (SELECT count(*) FROM integration_connections)::bigint AS integrations",
    )
    .fetch_one(&pool);
    let users_q = sqlx::query(
        "SELECT count(*)::bigint AS total, \
         count(*) FILTER (WHERE role = 'administrator')::bigint AS administrators, \
         count(*) FILTER (WHERE role = 'editor')::bigint AS editors, \
         count(*) FILTER (WHERE role = 'reviewer')::bigint AS reviewers, \
         count(*) FILTER (WHERE role = 'viewer')::bigint AS viewers FROM users",
    )
    .fetch_one(&pool);
    let features_q = sqlx::query(
        "SELECT kind, publish_state, count(*)::bigint AS c FROM features GROUP BY kind, publish_state",
    )
    .fetch_all(&pool);
    let audit_q = sqlx::query(
        "SELECT actor_email, action, detail, created_at FROM audit_log ORDER BY id DESC LIMIT 8",
    )
    .fetch_all(&pool);
    let (users_row, features_rows, audit_rows, counts) = tokio::join!(users_q, features_q, audit_q, counts);

    let (users_row, features_rows, audit_rows) = match (users_row, features_rows, audit_rows) {
        (Ok(u), Ok(f), Ok(a)) => (u, f, a),
        (Err(e), _, _) => {
            tracing::error!(error = %e, "admin stats users query failed");
            return err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, "failed to load admin stats");
        }
        (_, Err(e), _) => {
            tracing::error!(error = %e, "admin stats features query failed");
            return err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, "failed to load admin stats");
        }
        (_, _, Err(e)) => {
            tracing::error!(error = %e, "admin stats audit query failed");
            return err(axum::http::StatusCode::INTERNAL_SERVER_ERROR, "failed to load admin stats");
        }
    };
    let pending = |r: Option<i64>, what: &str| -> i64 {
        match r {
            Some(v) => v,
            None => {
                tracing::error!(query = what, "admin stats count query failed");
                0
            }
        }
    };
    let (pending_subs, pending_reviews, pending_reports, pending_media, integrations) = match counts {
        Ok(r) => (
            Some(r.get::<i64, _>("pending_subs")),
            Some(r.get::<i64, _>("pending_reviews")),
            Some(r.get::<i64, _>("pending_reports")),
            Some(r.get::<i64, _>("pending_media")),
            Some(r.get::<i64, _>("integrations")),
        ),
        Err(e) => {
            tracing::error!(error = %e, "admin stats counts query failed");
            (None, None, None, None, None)
        }
    };
    let mut features = json!({
        "total": 0, "published": 0, "drafts": 0,
        "places": 0, "buildings": 0, "roads": 0, "paths": 0,
    });
    for r in &features_rows {
        let kind: String = r.get("kind");
        let state: String = r.get("publish_state");
        let c: i64 = r.get("c");
        features["total"] = json!(features["total"].as_i64().unwrap_or(0) + c);
        if state == "published" {
            features["published"] = json!(features["published"].as_i64().unwrap_or(0) + c);
        } else {
            features["drafts"] = json!(features["drafts"].as_i64().unwrap_or(0) + c);
        }
        let plural = match kind.as_str() {
            "place" => "places",
            "building" => "buildings",
            "road" => "roads",
            "path" => "paths",
            _ => "",
        };
        if !plural.is_empty() {
            features[plural] = json!(features[plural].as_i64().unwrap_or(0) + c);
        }
    }
    let recent_audit: Vec<_> = audit_rows
        .iter()
        .map(|r| {
            json!({
                "actor_email": r.get::<Option<String>, _>("actor_email"),
                "action": r.get::<String, _>("action"),
                "detail": r.get::<Option<String>, _>("detail"),
                "created_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("created_at").map(|t| t.to_rfc3339()),
            })
        })
        .collect();

    Json(json!({
        "ok": true,
        "db": true,
        "users": {
            "total": users_row.get::<i64, _>("total"),
            "administrators": users_row.get::<i64, _>("administrators"),
            "editors": users_row.get::<i64, _>("editors"),
            "reviewers": users_row.get::<i64, _>("reviewers"),
            "viewers": users_row.get::<i64, _>("viewers"),
        },
        "features": features,
        "moderation": {
            "pendingSubmissions": pending(pending_subs, "submissions"),
            "pendingReviews": pending(pending_reviews, "reviews"),
            "pendingReports": pending(pending_reports, "reports"),
            "pendingMedia": pending(pending_media, "media"),
        },
        "integrations": { "connected": pending(integrations, "integrations") },
        "recentAudit": recent_audit,
    }))
    .into_response()
}

/// `create-admin` subcommand: provision/promote an administrator from
/// ADMIN_EMAIL + ADMIN_PASSWORD env vars. Never prints the password,
/// and writes an audit row. See docs/architecture/RBAC.md.
pub async fn create_admin_cli(pool: &PgPool) -> anyhow::Result<()> {
    let email = std::env::var("ADMIN_EMAIL").unwrap_or_default().trim().to_lowercase();
    let password = std::env::var("ADMIN_PASSWORD").unwrap_or_default();
    let name = std::env::var("ADMIN_NAME").ok().filter(|s| !s.trim().is_empty());
    if !email.contains('@') || !email.contains('.') {
        anyhow::bail!("ADMIN_EMAIL must be a valid email address (nothing was changed)");
    }
    if password.trim().is_empty() {
        anyhow::bail!("ADMIN_PASSWORD must not be empty (nothing was changed)");
    }
    let hash = bcrypt::hash(&password, 10)?;
    let row = sqlx::query(
        "INSERT INTO users (email, name, password_hash, role) VALUES ($1,$2,$3,'administrator') \
         ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, \
           role = 'administrator', name = COALESCE(EXCLUDED.name, users.name) \
         RETURNING id, email, role",
    )
    .bind(&email)
    .bind(name)
    .bind(&hash)
    .fetch_one(pool)
    .await?;
    let _ = sqlx::query(
        "INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES (NULL,$1,'admin-provisioned',$2)",
    )
    .bind("cli:create-admin")
    .bind(format!("provisioned administrator {}", row.get::<String, _>("email")))
    .execute(pool)
    .await;
    println!(
        "Administrator ready: {} (id {}, role {}). Password was not printed.",
        row.get::<String, _>("email"),
        row.get::<i32, _>("id"),
        row.get::<String, _>("role")
    );
    Ok(())
}

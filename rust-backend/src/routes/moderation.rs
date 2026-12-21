//! Phase 8c moderation: queue + media/review/suggested-edit/report actions.
//! Mirrors Node's handlers (incl. the approved-cover partial-index guard).
//! Authorization uses the database role + RBAC permission, like Node.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use crate::auth::{authenticate_db, Claims};
use crate::rbac::{require_permission, AuthUser};
use crate::routes::community::{clean_text, ensure_profile, insert_moderation};
use crate::routes::profile::{media_view, review_view};
use crate::routes::submissions::{sanitize_profile_fields, submission_view};

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}
fn ts(v: Option<DateTime<Utc>>) -> Value {
    match v {
        Some(t) => Value::String(t.to_rfc3339()),
        None => Value::Null,
    }
}

/// Authenticate (DB role) + require the moderation permission; also returns
/// a Claims-shaped actor for moderation/audit records.
async fn mod_actor(pool: &PgPool, headers: &HeaderMap) -> Result<(AuthUser, Claims), Response> {
    let user = authenticate_db(pool, headers).await?;
    require_permission(&user, "moderation.access")?;
    let claims = Claims { sub: user.id, email: user.email.clone(), role: user.role.clone(), exp: None };
    Ok((user, claims))
}

#[derive(Deserialize)]
pub struct ModerateBody {
    pub action: Option<String>,
    pub note: Option<String>,
}

pub async fn queue(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    if let Err(r) = mod_actor(&pool, &headers).await {
        return r;
    }
    // These five reads are independent: run them concurrently so the queue
    // costs one database round trip instead of five (~200 ms each to Neon).
    let (subs, media, reviews, edits, reports) = tokio::join!(
        sqlx::query(
            "SELECT * FROM place_submissions WHERE status IN ('submitted','under_review','needs_correction','approved') ORDER BY updated_at DESC LIMIT 50",
        )
        .fetch_all(&pool),
        sqlx::query(
            "SELECT m.*, u.name AS uploader_name, u.email AS uploader_email, \
             (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='media' AND hv.target_id=m.id)::int AS helpful_count, \
             false AS mine, false AS my_helpful \
             FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id \
             WHERE m.status = 'pending' ORDER BY m.created_at ASC LIMIT 50",
        )
        .fetch_all(&pool),
        sqlx::query(
            "SELECT r.*, u.name AS author_name, u.email AS author_email, \
             (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='review' AND hv.target_id=r.id)::int AS helpful_count, \
             false AS mine, false AS my_helpful \
             FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id \
             WHERE r.status = 'pending' ORDER BY r.created_at ASC LIMIT 50",
        )
        .fetch_all(&pool),
        sqlx::query("SELECT * FROM suggested_edits WHERE status = 'pending' ORDER BY created_at ASC LIMIT 50")
            .fetch_all(&pool),
        sqlx::query("SELECT * FROM content_reports WHERE status = 'open' ORDER BY created_at ASC LIMIT 50")
            .fetch_all(&pool),
    );
    let subs = subs.unwrap_or_default();
    let media = media.unwrap_or_default();
    let reviews = reviews.unwrap_or_default();
    let edits = edits.unwrap_or_default();
    let reports = reports.unwrap_or_default();
    Json(json!({
        "submissions": subs.iter().map(submission_view).collect::<Vec<_>>(),
        "media": media.iter().map(|m| media_view(m, None)).collect::<Vec<_>>(),
        "reviews": reviews.iter().map(review_view).collect::<Vec<_>>(),
        "suggestedEdits": edits.iter().map(|e| json!({
            "id": e.get::<i32, _>("id"),
            "featureId": e.get::<String, _>("feature_id"),
            "changes": e.get::<Value, _>("changes"),
            "reason": e.get::<String, _>("reason"),
            "createdAt": ts(e.get::<Option<DateTime<Utc>>, _>("created_at")),
        })).collect::<Vec<_>>(),
        "reports": reports.iter().map(|r| json!({
            "id": r.get::<i32, _>("id"),
            "targetType": r.get::<String, _>("target_type"),
            "targetId": r.get::<String, _>("target_id"),
            "reason": r.get::<String, _>("reason"),
            "details": r.get::<Option<String>, _>("details"),
            "createdAt": ts(r.get::<Option<DateTime<Utc>>, _>("created_at")),
        })).collect::<Vec<_>>(),
    }))
    .into_response()
}

pub async fn moderate_media(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<i32>,
    Json(body): Json<ModerateBody>,
) -> Response {
    let (user, claims) = match mod_actor(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let action = body.action.clone().unwrap_or_default();
    let note = clean_text(body.note.as_deref(), 1000);
    let row = match sqlx::query("SELECT * FROM place_media WHERE id = $1").bind(id).fetch_optional(&pool).await {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "media not found"),
        Err(e) => {
            tracing::error!(error = %e, "media lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let feature_id: String = row.get("feature_id");
    let from_status: String = row.get("status");
    let is_cover: bool = row.get::<Option<bool>, _>("is_cover").unwrap_or(false);
    let to_status = match action.as_str() {
        "approve" => "approved",
        "reject" => "rejected",
        "hide" => "hidden",
        _ => return err(StatusCode::BAD_REQUEST, "action must be approve, reject or hide"),
    };
    // Clear any existing approved cover BEFORE approving a cover-intent item.
    if to_status == "approved" && is_cover {
        let _ = sqlx::query("UPDATE place_media SET is_cover = false WHERE feature_id = $1 AND status = 'approved' AND id <> $2")
            .bind(&feature_id)
            .bind(id)
            .execute(&pool)
            .await;
    }
    if let Err(e) = sqlx::query("UPDATE place_media SET status = $1, moderation_note = $2, moderated_by = $3, moderated_at = now() WHERE id = $4")
        .bind(to_status)
        .bind(&note)
        .bind(user.id as i32)
        .bind(id)
        .execute(&pool)
        .await
    {
        tracing::error!(error = %e, "media moderation update failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    if to_status == "approved" && is_cover {
        if let Err(e) = ensure_profile(&pool, &feature_id, claims.sub).await {
            tracing::error!(error = %e, "ensure profile failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
        let _ = sqlx::query("UPDATE place_profiles SET cover_media_id = $1, updated_at = now(), updated_by = $2 WHERE feature_id = $3")
            .bind(id)
            .bind(user.id as i32)
            .bind(&feature_id)
            .execute(&pool)
            .await;
    }
    if to_status != "approved" {
        let _ = sqlx::query("UPDATE place_profiles SET cover_media_id = NULL WHERE cover_media_id = $1").bind(id).execute(&pool).await;
        let _ = sqlx::query("UPDATE place_media SET is_cover = false WHERE id = $1").bind(id).execute(&pool).await;
    }
    insert_moderation(&pool, "media", id as i64, &claims, &action, Some(&from_status), Some(to_status), note.as_deref()).await;
    Json(json!({ "mediaId": id, "status": to_status })).into_response()
}

pub async fn moderate_review(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<i32>,
    Json(body): Json<ModerateBody>,
) -> Response {
    let (user, claims) = match mod_actor(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let action = body.action.clone().unwrap_or_default();
    let note = clean_text(body.note.as_deref(), 1000);
    let row = match sqlx::query("SELECT * FROM place_reviews WHERE id = $1").bind(id).fetch_optional(&pool).await {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "review not found"),
        Err(e) => {
            tracing::error!(error = %e, "review lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let from_status: String = row.get("status");
    let to_status = match action.as_str() {
        "approve" => "published",
        "hide" => "hidden",
        "remove" => "removed",
        _ => return err(StatusCode::BAD_REQUEST, "action must be approve, hide or remove"),
    };
    if let Err(e) = sqlx::query("UPDATE place_reviews SET status = $1, moderation_note = $2, moderated_by = $3 WHERE id = $4")
        .bind(to_status)
        .bind(&note)
        .bind(user.id as i32)
        .bind(id)
        .execute(&pool)
        .await
    {
        tracing::error!(error = %e, "review moderation update failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    insert_moderation(&pool, "review", id as i64, &claims, &action, Some(&from_status), Some(to_status), note.as_deref()).await;
    Json(json!({ "reviewId": id, "status": to_status })).into_response()
}

const EDIT_COLS: [&str; 9] = [
    "short_description", "full_description", "aliases", "website", "contact", "opening_hours", "facilities", "accessibility", "extra_info",
];

pub async fn moderate_suggested_edit(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<i32>,
    Json(body): Json<ModerateBody>,
) -> Response {
    let (user, claims) = match mod_actor(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let action = body.action.clone().unwrap_or_default();
    let note = clean_text(body.note.as_deref(), 1000);
    let row = match sqlx::query("SELECT * FROM suggested_edits WHERE id = $1").bind(id).fetch_optional(&pool).await {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "suggested edit not found"),
        Err(e) => {
            tracing::error!(error = %e, "suggested edit lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let status: String = row.get("status");
    let feature_id: String = row.get("feature_id");
    if status != "pending" {
        return err(StatusCode::CONFLICT, "this suggestion has already been reviewed");
    }
    if action == "reject" {
        if let Err(e) = sqlx::query("UPDATE suggested_edits SET status = 'rejected', moderation_note = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now() WHERE id = $3")
            .bind(&note)
            .bind(user.id as i32)
            .bind(id)
            .execute(&pool)
            .await
        {
            tracing::error!(error = %e, "suggested edit reject failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
        insert_moderation(&pool, "suggested_edit", id as i64, &claims, "reject", Some(&status), Some("rejected"), note.as_deref()).await;
        return Json(json!({ "suggestedEditId": id, "status": "rejected" })).into_response();
    }
    if action != "approve" {
        return err(StatusCode::BAD_REQUEST, "action must be approve or reject");
    }
    let changes_obj: Map<String, Value> = match row.get::<Value, _>("changes") {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    let cols = match sanitize_profile_fields(&changes_obj, true) {
        Ok(c) => c,
        Err(e) => return err(StatusCode::BAD_REQUEST, e),
    };
    let present: Vec<&str> = EDIT_COLS.iter().filter(|c| cols.contains_key(**c)).copied().collect();
    if present.is_empty() {
        return err(StatusCode::BAD_REQUEST, "suggestion contains no applicable fields");
    }
    let mut qb = sqlx::QueryBuilder::<sqlx::Postgres>::new("UPDATE place_profiles SET ");
    for (i, col) in present.iter().enumerate() {
        if i > 0 {
            qb.push(", ");
        }
        qb.push(*col);
        qb.push(" = ");
        let v = cols.get(*col).cloned().unwrap_or(Value::Null);
        match *col {
            "aliases" | "extra_info" => {
                qb.push_bind(v);
            }
            _ => {
                qb.push_bind(v.as_str().map(|s| s.to_string()));
            }
        }
    }
    qb.push(", updated_at = now(), updated_by = ");
    qb.push_bind(user.id as i32);
    qb.push(" WHERE feature_id = ");
    qb.push_bind(feature_id.clone());
    if let Err(e) = qb.build().execute(&pool).await {
        tracing::error!(error = %e, "apply suggested edit failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    if let Err(e) = sqlx::query("UPDATE suggested_edits SET status = 'approved', moderation_note = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now() WHERE id = $3")
        .bind(&note)
        .bind(user.id as i32)
        .bind(id)
        .execute(&pool)
        .await
    {
        tracing::error!(error = %e, "suggested edit approve failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    insert_moderation(&pool, "suggested_edit", id as i64, &claims, "approve", Some(&status), Some("approved"), note.as_deref()).await;
    let applied: Vec<String> = cols.keys().cloned().collect();
    Json(json!({ "suggestedEditId": id, "status": "approved", "appliedFields": applied })).into_response()
}

pub async fn moderate_report(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<i32>,
    Json(body): Json<ModerateBody>,
) -> Response {
    let (user, claims) = match mod_actor(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let action = body.action.clone().unwrap_or_default();
    let note = clean_text(body.note.as_deref(), 1000);
    let row = match sqlx::query("SELECT * FROM content_reports WHERE id = $1").bind(id).fetch_optional(&pool).await {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "report not found"),
        Err(e) => {
            tracing::error!(error = %e, "report lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let status: String = row.get("status");
    let target_type: String = row.get("target_type");
    let target_id: String = row.get("target_id");
    if status != "open" {
        return err(StatusCode::CONFLICT, "this report has already been handled");
    }
    if action == "dismiss" {
        if let Err(e) = sqlx::query("UPDATE content_reports SET status = 'dismissed', reviewed_by = $1, reviewed_at = now() WHERE id = $2")
            .bind(user.id as i32)
            .bind(id)
            .execute(&pool)
            .await
        {
            tracing::error!(error = %e, "report dismiss failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
        insert_moderation(&pool, "report", id as i64, &claims, "dismiss", Some(&status), Some("dismissed"), note.as_deref()).await;
        return Json(json!({ "reportId": id, "status": "dismissed" })).into_response();
    }
    if action != "action" {
        return err(StatusCode::BAD_REQUEST, "action must be action or dismiss");
    }
    let action_note = note.clone().unwrap_or_else(|| format!("Report #{id} actioned"));
    let target_num: Option<i32> = target_id.parse().ok();
    if target_type == "media" {
        if let Some(tid) = target_num {
            let _ = sqlx::query("UPDATE place_media SET status = 'hidden', moderation_note = $1, moderated_by = $2, moderated_at = now() WHERE id = $3")
                .bind(&action_note)
                .bind(user.id as i32)
                .bind(tid)
                .execute(&pool)
                .await;
            let _ = sqlx::query("UPDATE place_profiles SET cover_media_id = NULL WHERE cover_media_id = $1")
                .bind(tid)
                .execute(&pool)
                .await;
        }
    } else if target_type == "review" {
        if let Some(tid) = target_num {
            let _ = sqlx::query("UPDATE place_reviews SET status = 'removed', moderation_note = $1, moderated_by = $2 WHERE id = $3")
                .bind(&action_note)
                .bind(user.id as i32)
                .bind(tid)
                .execute(&pool)
                .await;
        }
    }
    if let Err(e) = sqlx::query("UPDATE content_reports SET status = 'actioned', reviewed_by = $1, reviewed_at = now() WHERE id = $2")
        .bind(user.id as i32)
        .bind(id)
        .execute(&pool)
        .await
    {
        tracing::error!(error = %e, "report action failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    insert_moderation(&pool, "report", id as i64, &claims, "action", Some(&status), Some("actioned"), note.as_deref()).await;
    Json(json!({ "reportId": id, "status": "actioned" })).into_response()
}

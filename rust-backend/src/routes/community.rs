//! Phase 8b writes: ratings, reviews, helpful votes, media cover/delete and
//! media content streaming. Mirrors the Node handlers' validation, ownership
//! rules, moderation records and response shapes. Media *upload* (multipart
//! + magic-byte sniffing) lands in 8c.

use axum::{
    body::Body,
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use tokio_util::io::ReaderStream;

use crate::auth::{authenticate, require_role, role_rank, Claims};
use crate::routes::profile::{media_view, rating_aggregate, review_view};

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn media_dir() -> std::path::PathBuf {
    std::env::var("MEDIA_DIR").unwrap_or_else(|_| "/app/media".to_string()).into()
}

pub(crate) fn clean_text(v: Option<&str>, max: usize) -> Option<String> {
    let s: String = v.unwrap_or("").trim().chars().take(max).collect();
    if s.is_empty() { None } else { Some(s) }
}

pub(crate) async fn ensure_profile(pool: &PgPool, feature_id: &str, user_id: i64) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO place_profiles (feature_id, updated_by) VALUES ($1,$2) ON CONFLICT (feature_id) DO NOTHING",
    )
    .bind(feature_id)
    .bind(user_id as i32)
    .execute(pool)
    .await?;
    Ok(())
}

pub(crate) async fn insert_moderation(
    pool: &PgPool,
    target_type: &str,
    target_id: i64,
    actor: &Claims,
    action: &str,
    from_status: Option<&str>,
    to_status: Option<&str>,
    note: Option<&str>,
) {
    let note = note.map(|n| n.chars().take(1000).collect::<String>());
    if let Err(e) = sqlx::query(
        "INSERT INTO moderation_records (target_type, target_id, actor_id, action, from_status, to_status, note) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    )
    .bind(target_type)
    .bind(target_id.to_string())
    .bind(actor.sub as i32)
    .bind(action)
    .bind(from_status)
    .bind(to_status)
    .bind(note)
    .execute(pool)
    .await
    {
        tracing::warn!(error = %e, "moderation record failed");
    }
}

pub(crate) fn rate_hit(bucket: &str, user_id: i64, max: u32, window_secs: i64) -> bool {
    static WINDOWS: OnceLock<Mutex<HashMap<String, (u32, i64)>>> = OnceLock::new();
    let map = WINDOWS.get_or_init(|| Mutex::new(HashMap::new()));
    let now = chrono::Utc::now().timestamp();
    let key = format!("{bucket}:{user_id}");
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    let entry = guard.entry(key).or_insert((0, now + window_secs));
    if now > entry.1 {
        *entry = (0, now + window_secs);
    }
    entry.0 += 1;
    entry.0 <= max
}

async fn upsert_rating(pool: &PgPool, feature_id: &str, user_id: i64, rating: i32) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO place_ratings (feature_id, user_id, rating, updated_at) VALUES ($1,$2,$3, now()) \
         ON CONFLICT (feature_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, updated_at = now()",
    )
    .bind(feature_id)
    .bind(user_id as i32)
    .bind(rating)
    .execute(pool)
    .await?;
    Ok(())
}

/// Ensure the profile row and upsert the rating in a single round trip.
/// The profile insert is a no-op when it already exists.
async fn ensure_profile_and_upsert_rating(
    pool: &PgPool,
    feature_id: &str,
    user_id: i64,
    rating: i32,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "WITH p AS ( \
             INSERT INTO place_profiles (feature_id, updated_by) VALUES ($1,$2) \
             ON CONFLICT (feature_id) DO NOTHING \
         ) \
         INSERT INTO place_ratings (feature_id, user_id, rating, updated_at) VALUES ($1,$2,$3, now()) \
         ON CONFLICT (feature_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, updated_at = now()",
    )
    .bind(feature_id)
    .bind(user_id as i32)
    .bind(rating)
    .execute(pool)
    .await?;
    Ok(())
}

#[derive(Deserialize)]
pub struct RatingBody {
    pub rating: Option<serde_json::Number>,
}

pub async fn put_rating(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
    Json(body): Json<RatingBody>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let rating = body.rating.and_then(|n| n.as_i64());
    let rating = match rating {
        Some(v) if (1..=5).contains(&v) => v as i32,
        _ => return err(StatusCode::BAD_REQUEST, "rating must be a whole number from 1 to 5"),
    };
    if let Err(e) = ensure_profile_and_upsert_rating(&pool, &feature_id, claims.sub, rating).await {
        tracing::error!(error = %e, "rating upsert failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    match rating_aggregate(&pool, &feature_id).await {
        Ok(agg) => {
            let mut obj = match agg {
                Value::Object(m) => m,
                _ => serde_json::Map::new(),
            };
            obj.insert("myRating".to_string(), json!(rating));
            Json(Value::Object(obj)).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "rating aggregate failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "server error")
        }
    }
}

pub async fn delete_rating(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    if let Err(e) = sqlx::query("DELETE FROM place_ratings WHERE feature_id = $1 AND user_id = $2")
        .bind(&feature_id)
        .bind(claims.sub as i32)
        .execute(&pool)
        .await
    {
        tracing::error!(error = %e, "rating delete failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    match rating_aggregate(&pool, &feature_id).await {
        Ok(agg) => {
            let mut obj = match agg {
                Value::Object(m) => m,
                _ => serde_json::Map::new(),
            };
            obj.insert("myRating".to_string(), Value::Null);
            Json(Value::Object(obj)).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "rating aggregate failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "server error")
        }
    }
}

#[derive(Deserialize)]
pub struct ReviewBody {
    pub rating: Option<serde_json::Number>,
    pub body: Option<String>,
    #[serde(rename = "mediaId")]
    pub media_id: Option<Value>,
}

fn valid_rating(n: &Option<serde_json::Number>) -> Option<i32> {
    let v = n.as_ref()?.as_i64()?;
    if (1..=5).contains(&v) {
        Some(v as i32)
    } else {
        None
    }
}

pub async fn create_review(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
    Json(body): Json<ReviewBody>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    if !rate_hit("reviews", claims.sub, 10, 3600) {
        return err(StatusCode::TOO_MANY_REQUESTS, "review limit reached for this hour — please try again later");
    }
    let rating = match valid_rating(&body.rating) {
        Some(r) => r,
        None => return err(StatusCode::BAD_REQUEST, "a star rating from 1 to 5 is required with a review"),
    };
    let text = clean_text(body.body.as_deref(), 2000);
    let text = match text {
        Some(t) if t.chars().count() >= 3 => t,
        _ => return err(StatusCode::BAD_REQUEST, "review text must be at least 3 characters"),
    };
    let media_id: Option<i64> = match &body.media_id {
        None | Some(Value::Null) => None,
        Some(Value::Number(n)) => n.as_i64(),
        Some(_) => return err(StatusCode::BAD_REQUEST, "mediaId must be a number"),
    };
    if let Err(e) = ensure_profile(&pool, &feature_id, claims.sub).await {
        tracing::error!(error = %e, "ensure profile failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    if let Some(mid) = media_id {
        let row = sqlx::query("SELECT status, uploader_id FROM place_media WHERE id = $1 AND feature_id = $2")
            .bind(mid as i32)
            .bind(&feature_id)
            .fetch_optional(&pool)
            .await
            .unwrap_or(None);
        let available = match row {
            Some(r) => r.get::<String, _>("status") == "approved" || r.get::<i32, _>("uploader_id") == claims.sub as i32 || role_rank(&claims.role) >= role_rank("reviewer"),
            None => false,
        };
        if !available {
            return err(StatusCode::BAD_REQUEST, "associated photograph is not available for this place");
        }
    }
    let dup = sqlx::query(
        "SELECT id FROM place_reviews WHERE user_id = $1 AND feature_id = $2 AND lower(trim(body)) = lower(trim($3)) AND status <> 'removed' AND created_at > now() - interval '24 hours' LIMIT 1",
    )
    .bind(claims.sub as i32)
    .bind(&feature_id)
    .bind(&text)
    .fetch_optional(&pool)
    .await
    .unwrap_or(None);
    if dup.is_some() {
        return err(StatusCode::CONFLICT, "you already posted this exact review recently — edit it instead of posting a copy");
    }
    let url_count = text.matches("https://").count() + text.matches("http://").count();
    let flag_note: Option<String> = if url_count > 2 { Some("flagged: multiple links".to_string()) } else { None };
    let inserted = sqlx::query(
        "INSERT INTO place_reviews (feature_id, user_id, rating, body, media_id, status, moderation_note) \
         VALUES ($1,$2,$3,$4,$5,'pending',$6) RETURNING *",
    )
    .bind(&feature_id)
    .bind(claims.sub as i32)
    .bind(rating)
    .bind(&text)
    .bind(media_id.map(|n| n as i32))
    .bind(&flag_note)
    .fetch_one(&pool)
    .await;
    let row = match inserted {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "review insert failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    if let Err(e) = upsert_rating(&pool, &feature_id, claims.sub, rating).await {
        tracing::error!(error = %e, "rating upsert from review failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    let review_id: i32 = row.get("id");
    insert_moderation(&pool, "review", review_id as i64, &claims, "create", None, Some("pending"), flag_note.as_deref()).await;
    // Build the review view with the author's identity (Node does the same).
    let view_row = sqlx::query(
        "SELECT r.*, u.name AS author_name, u.email AS author_email, 0 AS helpful_count, true AS mine, false AS my_helpful \
         FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.id = $1",
    )
    .bind(review_id)
    .fetch_one(&pool)
    .await
    .unwrap_or(row);
    let agg = rating_aggregate(&pool, &feature_id).await.unwrap_or_else(|_| json!({ "average": 0.0, "count": 0, "distribution": {} }));
    (
        StatusCode::CREATED,
        Json(json!({
            "review": review_view(&view_row),
            "rating": agg,
            "note": "Review submitted — it will appear publicly once a reviewer approves it.",
        })),
    )
        .into_response()
}

pub async fn update_review(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((feature_id, review_id)): Path<(String, i32)>,
    Json(body): Json<ReviewBody>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let row = match sqlx::query("SELECT * FROM place_reviews WHERE id = $1 AND feature_id = $2")
        .bind(review_id)
        .bind(&feature_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "review not found"),
        Err(e) => {
            tracing::error!(error = %e, "review lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let owner_id: i32 = row.get("user_id");
    if owner_id != claims.sub as i32 && role_rank(&claims.role) < role_rank("reviewer") {
        return err(StatusCode::FORBIDDEN, "only the author or a reviewer can edit this review");
    }
    let rating = match &body.rating {
        Some(n) => match valid_rating(&Some(n.clone())) {
            Some(v) => v,
            None => return err(StatusCode::BAD_REQUEST, "rating must be a whole number from 1 to 5"),
        },
        None => row.get::<i32, _>("rating"),
    };
    let existing_body: Option<String> = row.get("body");
    let text = match clean_text(body.body.as_deref().or(existing_body.as_deref()), 2000) {
        Some(t) if t.chars().count() >= 3 => t,
        _ => return err(StatusCode::BAD_REQUEST, "review text must be at least 3 characters"),
    };
    let media_id: Option<i32> = match &body.media_id {
        None => row.get::<Option<i32>, _>("media_id"),
        Some(Value::Null) => None,
        Some(Value::Number(n)) => n.as_i64().map(|v| v as i32),
        Some(_) => return err(StatusCode::BAD_REQUEST, "mediaId must be a number"),
    };
    let updated = match sqlx::query(
        "UPDATE place_reviews SET rating = $1, body = $2, media_id = $3, updated_at = now() WHERE id = $4 RETURNING *",
    )
    .bind(rating)
    .bind(&text)
    .bind(media_id)
    .bind(review_id)
    .fetch_one(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "review update failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    if owner_id == claims.sub as i32 {
        if let Err(e) = upsert_rating(&pool, &feature_id, claims.sub, rating).await {
            tracing::error!(error = %e, "rating upsert from review edit failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    }
    let view_row = sqlx::query(
        "SELECT r.*, u.name AS author_name, u.email AS author_email, 0 AS helpful_count, $2 AS mine, false AS my_helpful \
         FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.id = $1",
    )
    .bind(review_id)
    .bind(owner_id == claims.sub as i32)
    .fetch_one(&pool)
    .await
    .unwrap_or(updated);
    let agg = rating_aggregate(&pool, &feature_id).await.unwrap_or_else(|_| json!({ "average": 0.0, "count": 0, "distribution": {} }));
    Json(json!({ "review": review_view(&view_row), "rating": agg })).into_response()
}

pub async fn delete_review(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((feature_id, review_id)): Path<(String, i32)>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let row = match sqlx::query("SELECT * FROM place_reviews WHERE id = $1 AND feature_id = $2")
        .bind(review_id)
        .bind(&feature_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "review not found"),
        Err(e) => {
            tracing::error!(error = %e, "review lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let owner_id: i32 = row.get("user_id");
    if owner_id != claims.sub as i32 && role_rank(&claims.role) < role_rank("reviewer") {
        return err(StatusCode::FORBIDDEN, "only the author or a reviewer can delete this review");
    }
    let from_status: String = row.get("status");
    if let Err(e) = sqlx::query("DELETE FROM helpful_votes WHERE target_type = 'review' AND target_id = $1").bind(review_id).execute(&pool).await {
        tracing::error!(error = %e, "review votes delete failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    if let Err(e) = sqlx::query("DELETE FROM place_reviews WHERE id = $1").bind(review_id).execute(&pool).await {
        tracing::error!(error = %e, "review delete failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    insert_moderation(&pool, "review", review_id as i64, &claims, "delete", Some(&from_status), None, None).await;
    let agg = rating_aggregate(&pool, &feature_id).await.unwrap_or_else(|_| json!({ "average": 0.0, "count": 0, "distribution": {} }));
    Json(json!({ "deleted": review_id, "rating": agg })).into_response()
}

async fn toggle_helpful(pool: &PgPool, claims: &Claims, target_type: &str, target_id: i64) -> Response {
    let (table, allowed_sql) = if target_type == "review" {
        ("place_reviews", "status = 'published' OR user_id = $2")
    } else {
        ("place_media", "status = 'approved' OR uploader_id = $2")
    };
    let row = match sqlx::query(&format!("SELECT * FROM {table} WHERE id = $1"))
        .bind(target_id as i32)
        .fetch_optional(pool)
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, format!("{target_type} not found")),
        Err(e) => {
            tracing::error!(error = %e, "helpful lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let _ = allowed_sql;
    let allowed = if target_type == "review" {
        row.get::<String, _>("status") == "published" || row.get::<i32, _>("user_id") == claims.sub as i32
    } else {
        row.get::<String, _>("status") == "approved" || row.get::<i32, _>("uploader_id") == claims.sub as i32
    };
    if !allowed {
        return err(StatusCode::CONFLICT, "this content is not public yet");
    }
    let deleted = sqlx::query("DELETE FROM helpful_votes WHERE target_type = $1 AND target_id = $2 AND user_id = $3")
        .bind(target_type)
        .bind(target_id as i32)
        .bind(claims.sub as i32)
        .execute(pool)
        .await
        .map(|r| r.rows_affected())
        .unwrap_or(0);
    let mut mine = false;
    if deleted == 0 {
        if let Err(e) = sqlx::query("INSERT INTO helpful_votes (target_type, target_id, user_id) VALUES ($1,$2,$3)")
            .bind(target_type)
            .bind(target_id as i32)
            .bind(claims.sub as i32)
            .execute(pool)
            .await
        {
            tracing::error!(error = %e, "helpful insert failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
        mine = true;
    }
    let count: i32 = sqlx::query_scalar("SELECT count(*)::int FROM helpful_votes WHERE target_type = $1 AND target_id = $2")
        .bind(target_type)
        .bind(target_id as i32)
        .fetch_one(pool)
        .await
        .unwrap_or(0);
    Json(json!({ "helpfulCount": count, "mine": mine })).into_response()
}

pub async fn helpful_review(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((_feature_id, review_id)): Path<(String, i32)>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    toggle_helpful(&pool, &claims, "review", review_id as i64).await
}

pub async fn helpful_media(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((_feature_id, media_id)): Path<(String, i32)>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    toggle_helpful(&pool, &claims, "media", media_id as i64).await
}

pub async fn delete_media(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((feature_id, media_id)): Path<(String, i32)>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let row = match sqlx::query("SELECT * FROM place_media WHERE id = $1 AND feature_id = $2")
        .bind(media_id)
        .bind(&feature_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "media not found for this place"),
        Err(e) => {
            tracing::error!(error = %e, "media lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let uploader: i32 = row.get("uploader_id");
    let status: String = row.get("status");
    let is_owner = uploader == claims.sub as i32;
    let is_reviewer = role_rank(&claims.role) >= role_rank("reviewer");
    if !is_owner && !is_reviewer {
        return err(StatusCode::FORBIDDEN, "only the contributor or a reviewer can remove this media");
    }
    if is_owner && !is_reviewer && status == "approved" {
        return err(StatusCode::CONFLICT, "approved media can only be removed by a reviewer");
    }
    let storage_key: Option<String> = row.try_get("storage_key").unwrap_or(None);
    let thumb_key: Option<String> = row.try_get("thumbnail_storage_key").unwrap_or(None);
    if let Err(e) = sqlx::query("DELETE FROM helpful_votes WHERE target_type = 'media' AND target_id = $1").bind(media_id).execute(&pool).await {
        tracing::error!(error = %e, "media votes delete failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    if let Err(e) = sqlx::query("DELETE FROM place_media WHERE id = $1").bind(media_id).execute(&pool).await {
        tracing::error!(error = %e, "media delete failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    for key in [storage_key, thumb_key].into_iter().flatten() {
        let base = std::path::Path::new(&key)
            .file_name()
            .map(|n| media_dir().join(n));
        if let Some(p) = base {
            let _ = tokio::fs::remove_file(p).await;
        }
    }
    insert_moderation(&pool, "media", media_id as i64, &claims, "delete", Some(&status), None, None).await;
    Json(json!({ "deleted": media_id })).into_response()
}

pub async fn set_cover(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((feature_id, media_id)): Path<(String, i32)>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    // Node gates this behind the fine-grained moderation.access permission;
    // reviewer+ is the portable approximation used here.
    if let Err(r) = require_role(&claims, "reviewer") {
        return r;
    }
    let row = match sqlx::query("SELECT * FROM place_media WHERE id = $1 AND feature_id = $2")
        .bind(media_id)
        .bind(&feature_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "media not found for this place"),
        Err(e) => {
            tracing::error!(error = %e, "media lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let status: String = row.get("status");
    if status != "approved" {
        return err(StatusCode::CONFLICT, "only approved media can be the cover photograph");
    }
    let mut tx = match pool.begin().await {
        Ok(t) => t,
        Err(e) => {
            tracing::error!(error = %e, "cover tx begin failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let cover_result = async {
        sqlx::query("UPDATE place_media SET is_cover = false WHERE feature_id = $1 AND status = 'approved'")
            .bind(&feature_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE place_media SET is_cover = true WHERE id = $1")
            .bind(media_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO place_profiles (feature_id, updated_by) VALUES ($1,$2) ON CONFLICT (feature_id) DO NOTHING",
        )
        .bind(&feature_id)
        .bind(claims.sub as i32)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE place_profiles SET cover_media_id = $1, updated_at = now(), updated_by = $2 WHERE feature_id = $3")
            .bind(media_id)
            .bind(claims.sub as i32)
            .bind(&feature_id)
            .execute(&mut *tx)
            .await?;
        anyhow::Ok(())
    }
    .await;
    if let Err(e) = cover_result {
        tracing::error!(error = %e, "cover update failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    if let Err(e) = tx.commit().await {
        tracing::error!(error = %e, "cover commit failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    insert_moderation(&pool, "media", media_id as i64, &claims, "set-cover", Some(&status), Some(&status), None).await;
    Json(json!({ "coverMediaId": media_id })).into_response()
}

#[derive(Deserialize, Default)]
pub struct ContentQuery {
    pub thumb: Option<String>,
}

pub async fn media_content(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(media_id): Path<i32>,
    Query(q): Query<ContentQuery>,
) -> Response {
    let user = crate::auth::authenticate(&headers).ok();
    let row = match sqlx::query("SELECT * FROM place_media WHERE id = $1")
        .bind(media_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "media not found"),
        Err(e) => {
            tracing::error!(error = %e, "media content lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let status: String = row.get("status");
    let uploader: i32 = row.get("uploader_id");
    let is_staff = user.as_ref().map(|u| role_rank(&u.role) >= role_rank("reviewer")).unwrap_or(false);
    let is_owner = user.as_ref().map(|u| u.sub as i32 == uploader).unwrap_or(false);
    if status != "approved" && !is_owner && !is_staff {
        return err(StatusCode::FORBIDDEN, "this media is awaiting moderation");
    }
    let want_thumb = q.thumb.as_deref() == Some("1");
    let kind: String = row.get("kind");
    let storage_key: Option<String> = row.try_get("storage_key").unwrap_or(None);
    let thumb_key: Option<String> = row.try_get("thumbnail_storage_key").unwrap_or(None);
    let (key, thumb_mime) = if want_thumb {
        match thumb_key {
            Some(tk) => {
                let mime = match std::path::Path::new(&tk).extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
                    Some("jpg") | Some("jpeg") => Some("image/jpeg"),
                    Some("png") => Some("image/png"),
                    Some("webp") => Some("image/webp"),
                    Some("gif") => Some("image/gif"),
                    _ => None,
                };
                (Some(tk), mime)
            }
            None if kind == "image" => (storage_key.clone(), None),
            None => (None, None),
        }
    } else {
        (storage_key.clone(), None)
    };
    let key = match key {
        Some(k) => k,
        None => return err(StatusCode::NOT_FOUND, if want_thumb { "no thumbnail available for this media" } else { "media file missing on storage" }),
    };
    let file_name = match std::path::Path::new(&key).file_name().and_then(|n| n.to_str()) {
        Some(n) => n.to_string(),
        None => return err(StatusCode::NOT_FOUND, "media file missing on storage"),
    };
    let path = media_dir().join(&file_name);
    let file = match tokio::fs::File::open(&path).await {
        Ok(f) => f,
        Err(_) => return err(StatusCode::NOT_FOUND, "media file missing on storage"),
    };
    let mime: String = thumb_mime
        .map(|m| m.to_string())
        .unwrap_or_else(|| row.try_get::<String, _>("mime_type").unwrap_or_else(|_| "application/octet-stream".to_string()));
    let cache = if status == "approved" { "public, max-age=86400" } else { "private, no-store" };
    let stream = ReaderStream::new(file);
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header("X-Content-Type-Options", "nosniff")
        .header(header::CACHE_CONTROL, cache)
        .body(Body::from_stream(stream))
        .unwrap_or_else(|_| err(StatusCode::INTERNAL_SERVER_ERROR, "server error"))
}

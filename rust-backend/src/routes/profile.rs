//! Phase 8a (read side): place profile, rating aggregate, reviews and media
//! list endpoints — response shapes mirror the Node handlers exactly
//! (`profileView` / `mediaView` / `reviewView` / `ratingAggregate`).

use axum::{
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

use crate::auth::{authenticate, Claims};

fn optional_auth(headers: &HeaderMap) -> Option<Claims> {
    authenticate(headers).ok()
}

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn ts(v: Option<DateTime<Utc>>) -> Value {
    match v {
        Some(t) => Value::String(t.to_rfc3339()),
        None => Value::Null,
    }
}

pub(crate) async fn rating_aggregate(pool: &PgPool, feature_id: &str) -> Result<Value, sqlx::Error> {
    // Aggregate rows and histogram are independent; fetch them in parallel.
    let (agg_row, dist_rows) = tokio::join!(
        sqlx::query(
            "SELECT count(*)::int AS count, COALESCE(avg(rating),0)::float8 AS average FROM place_ratings WHERE feature_id = $1",
        )
        .bind(feature_id)
        .fetch_one(pool),
        sqlx::query("SELECT rating, count(*)::int AS c FROM place_ratings WHERE feature_id = $1 GROUP BY rating")
            .bind(feature_id)
            .fetch_all(pool),
    );
    let row = agg_row?;
    let count: i32 = row.get("count");
    let average: f64 = row.get("average");
    let dist_rows = dist_rows?;
    let mut dist = Map::new();
    for k in ["1", "2", "3", "4", "5"] {
        dist.insert(k.to_string(), json!(0));
    }
    for r in &dist_rows {
        let rating: i32 = r.get("rating");
        let c: i32 = r.get("c");
        dist.insert(rating.to_string(), json!(c));
    }
    Ok(json!({
        "average": (average * 10.0).round() / 10.0,
        "count": count,
        "distribution": Value::Object(dist),
    }))
}

async fn my_rating(pool: &PgPool, feature_id: &str, user: &Option<Claims>) -> Result<Value, sqlx::Error> {
    let Some(u) = user else {
        return Ok(Value::Null);
    };
    let row = sqlx::query("SELECT rating FROM place_ratings WHERE feature_id = $1 AND user_id = $2")
        .bind(feature_id)
        .bind(u.sub as i32)
        .fetch_optional(pool)
        .await?;
    Ok(match row {
        Some(r) => json!(r.get::<i32, _>("rating")),
        None => Value::Null,
    })
}

fn profile_view(row: Option<&sqlx::postgres::PgRow>) -> Value {
    match row {
        None => Value::Null,
        Some(r) => json!({
            "featureId": r.get::<String, _>("feature_id"),
            "shortDescription": r.get::<Option<String>, _>("short_description"),
            "fullDescription": r.get::<Option<String>, _>("full_description"),
            "aliases": r.get::<Option<Value>, _>("aliases").unwrap_or_else(|| json!([])),
            "website": r.get::<Option<String>, _>("website"),
            "contact": r.get::<Option<String>, _>("contact"),
            "openingHours": r.get::<Option<String>, _>("opening_hours"),
            "facilities": r.get::<Option<Value>, _>("facilities").unwrap_or_else(|| json!([])),
            "accessibility": r.get::<Option<String>, _>("accessibility"),
            "extraInfo": r.get::<Option<Value>, _>("extra_info").unwrap_or_else(|| json!({})),
            "coverMediaId": r.get::<Option<i32>, _>("cover_media_id"),
            "updatedAt": ts(r.get::<Option<DateTime<Utc>>, _>("updated_at")),
        }),
    }
}

pub(crate) fn media_view(row: &sqlx::postgres::PgRow, cover_id: Option<i32>) -> Value {
    let id: i32 = row.get("id");
    let is_cover_row: bool = row.get::<Option<bool>, _>("is_cover").unwrap_or(false);
    let uploader_name: Option<String> = row.try_get("uploader_name").unwrap_or(None);
    let uploader_email: Option<String> = row.try_get("uploader_email").unwrap_or(None);
    let contributor = uploader_name
        .filter(|s| !s.is_empty())
        .or_else(|| uploader_email.as_ref().map(|e| e.split('@').next().unwrap_or("Contributor").to_string()))
        .unwrap_or_else(|| "Contributor".to_string());
    json!({
        "id": id,
        "featureId": row.get::<String, _>("feature_id"),
        "kind": row.get::<String, _>("kind"),
        "caption": row.get::<Option<String>, _>("caption"),
        "description": row.get::<Option<String>, _>("description"),
        "status": row.get::<String, _>("status"),
        "isCover": cover_id.map(|c| id == c).unwrap_or(is_cover_row),
        "coverIntent": is_cover_row,
        "contentUrl": format!("/api/media/{id}/content"),
        "thumbnailUrl": format!("/api/media/{id}/content?thumb=1"),
        "contributorName": contributor,
        "width": row.get::<Option<i32>, _>("width"),
        "height": row.get::<Option<i32>, _>("height"),
        "durationSec": row.get::<Option<f64>, _>("duration_sec"),
        "helpfulCount": row.try_get::<i32, _>("helpful_count").unwrap_or(0),
        "myHelpful": row.try_get::<bool, _>("my_helpful").unwrap_or(false),
        "mine": row.try_get::<bool, _>("mine").unwrap_or(false),
        "createdAt": ts(row.get::<Option<DateTime<Utc>>, _>("created_at")),
    })
}

const MEDIA_COLUMNS: &str = "SELECT m.id, m.feature_id, m.kind, m.caption, m.description, m.status, m.is_cover, \
    m.width, m.height, m.duration_sec, m.created_at, u.name AS uploader_name, u.email AS uploader_email, \
    (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='media' AND hv.target_id=m.id)::int AS helpful_count";

pub async fn get_profile(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
) -> Response {
    let user = optional_auth(&headers);
    // Profile row, rating aggregate and this user's rating are independent:
    // fetch them concurrently (one round trip instead of four).
    let (profile_res, agg_res, my_res) = tokio::join!(
        sqlx::query("SELECT * FROM place_profiles WHERE feature_id = $1")
            .bind(&feature_id)
            .fetch_optional(&pool),
        rating_aggregate(&pool, &feature_id),
        my_rating(&pool, &feature_id, &user),
    );
    let profile_row = match profile_res {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "profile lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "profile lookup failed");
        }
    };
    let aggregate = match agg_res {
        Ok(a) => a,
        Err(e) => {
            tracing::error!(error = %e, "rating aggregate failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "rating lookup failed");
        }
    };
    let my = match my_res {
        Ok(v) => v,
        Err(e) => {
            tracing::error!(error = %e, "my rating lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "rating lookup failed");
        }
    };
    let mut cover = Value::Null;
    if let Some(ref prow) = profile_row {
        if let Some(cover_id) = prow.get::<Option<i32>, _>("cover_media_id") {
            let crow = sqlx::query(&format!(
                "{MEDIA_COLUMNS} FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id WHERE m.id = $1 AND m.status = 'approved'"
            ))
            .bind(cover_id)
            .fetch_optional(&pool)
            .await
            .unwrap_or(None);
            if let Some(cr) = crow {
                cover = media_view(&cr, Some(cover_id));
            }
        }
    }
    Json(json!({
        "featureId": feature_id,
        "profile": profile_view(profile_row.as_ref()),
        "rating": aggregate,
        "myRating": my,
        "coverMedia": cover,
    }))
    .into_response()
}

pub async fn get_rating(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
) -> Response {
    let user = optional_auth(&headers);
    let (agg_res, my_res) = tokio::join!(
        rating_aggregate(&pool, &feature_id),
        my_rating(&pool, &feature_id, &user),
    );
    let aggregate = match agg_res {
        Ok(a) => a,
        Err(e) => {
            tracing::error!(error = %e, "rating aggregate failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "rating lookup failed");
        }
    };
    let my = match my_res {
        Ok(v) => v,
        Err(_) => Value::Null,
    };
    let mut obj = match aggregate {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    obj.insert("myRating".to_string(), my);
    Json(Value::Object(obj)).into_response()
}

#[derive(Deserialize, Default)]
pub struct MediaQuery {
    pub kind: Option<String>,
    pub sort: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

pub async fn list_media(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
    Query(q): Query<MediaQuery>,
) -> Response {
    let user = optional_auth(&headers);
    let kind = q.kind.clone().unwrap_or_else(|| "all".to_string());
    if !["image", "video", "all"].contains(&kind.as_str()) {
        return err(StatusCode::BAD_REQUEST, "kind must be image, video or all");
    }
    let sort = q.sort.clone().unwrap_or_else(|| "recent".to_string());
    let order = match sort.as_str() {
        "recent" => "m.created_at DESC",
        "popular" => "helpful_count DESC, m.created_at DESC",
        "oldest" => "m.created_at ASC",
        _ => return err(StatusCode::BAD_REQUEST, "sort must be recent, popular or oldest"),
    };
    let limit = q.limit.unwrap_or(60).clamp(1, 100);
    let offset = q.offset.unwrap_or(0).max(0);
    let user_id: Option<i32> = user.as_ref().map(|u| u.sub as i32);
    let kind_clause = if kind == "all" { "" } else { "AND m.kind = $5" };
    let sql = format!(
        "{MEDIA_COLUMNS}, ($1::int IS NOT NULL AND m.uploader_id = $1) AS mine, \
         EXISTS (SELECT 1 FROM helpful_votes hv WHERE hv.target_type='media' AND hv.target_id=m.id AND hv.user_id=$1) AS my_helpful \
         FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id \
         WHERE m.feature_id = $2 AND m.status = 'approved' {kind_clause} ORDER BY {order} LIMIT $3 OFFSET $4"
    );
    let mut query = sqlx::query(&sql)
        .bind(user_id)
        .bind(&feature_id)
        .bind(limit)
        .bind(offset);
    if kind != "all" {
        query = query.bind(&kind);
    }
    let cover_fut = sqlx::query("SELECT cover_media_id FROM place_profiles WHERE feature_id = $1")
        .bind(&feature_id)
        .fetch_optional(&pool);
    let mine_fut = async {
        if let Some(u) = &user {
            sqlx::query(&format!(
                "{MEDIA_COLUMNS}, true AS mine, false AS my_helpful \
                 FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id \
                 WHERE m.feature_id = $1 AND m.uploader_id = $2 AND m.status <> 'approved' ORDER BY m.created_at DESC LIMIT 60"
            ))
            .bind(&feature_id)
            .bind(u.sub as i32)
            .fetch_all(&pool)
            .await
            .unwrap_or_default()
        } else {
            Vec::new()
        }
    };
    // Cover lookup, approved rows and the caller's pending rows are independent.
    let (cover_res, rows_res, mine_rows) = tokio::join!(cover_fut, query.fetch_all(&pool), mine_fut);
    let cover_id: Option<i32> = match cover_res {
        Ok(Some(r)) => r.get("cover_media_id"),
        _ => None,
    };
    let rows = match rows_res {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "media list failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "media lookup failed");
        }
    };
    Json(json!({
        "media": rows.iter().map(|r| media_view(r, cover_id)).collect::<Vec<_>>(),
        "mine": mine_rows.iter().map(|r| media_view(r, cover_id)).collect::<Vec<_>>(),
    }))
    .into_response()
}

#[derive(Deserialize, Default)]
pub struct ReviewsQuery {
    pub sort: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

pub(crate) fn review_view(row: &sqlx::postgres::PgRow) -> Value {
    let author_name: Option<String> = row.try_get("author_name").unwrap_or(None);
    let author_email: Option<String> = row.try_get("author_email").unwrap_or(None);
    let author = author_name
        .filter(|s| !s.is_empty())
        .or_else(|| author_email.as_ref().map(|e| e.split('@').next().unwrap_or("Contributor").to_string()))
        .unwrap_or_else(|| "Contributor".to_string());
    json!({
        "id": row.get::<i32, _>("id"),
        "featureId": row.get::<String, _>("feature_id"),
        "rating": row.get::<i32, _>("rating"),
        "body": row.get::<Option<String>, _>("body"),
        "status": row.get::<String, _>("status"),
        "mediaId": row.get::<Option<i32>, _>("media_id"),
        "authorName": author,
        "helpfulCount": row.try_get::<i32, _>("helpful_count").unwrap_or(0),
        "myHelpful": row.try_get::<bool, _>("my_helpful").unwrap_or(false),
        "mine": row.try_get::<bool, _>("mine").unwrap_or(false),
        "createdAt": ts(row.get::<Option<DateTime<Utc>>, _>("created_at")),
        "updatedAt": ts(row.get::<Option<DateTime<Utc>>, _>("updated_at")),
    })
}

const REVIEW_COLUMNS: &str = "SELECT r.id, r.feature_id, r.rating, r.body, r.status, r.media_id, r.created_at, r.updated_at, \
    u.name AS author_name, u.email AS author_email, \
    (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='review' AND hv.target_id=r.id)::int AS helpful_count";

pub async fn list_reviews(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
    Query(q): Query<ReviewsQuery>,
) -> Response {
    let user = optional_auth(&headers);
    let sort = q.sort.clone().unwrap_or_else(|| "recent".to_string());
    let order = match sort.as_str() {
        "recent" => "r.created_at DESC",
        "highest" => "r.rating DESC, r.created_at DESC",
        "lowest" => "r.rating ASC, r.created_at DESC",
        "helpful" => "helpful_count DESC, r.created_at DESC",
        _ => return err(StatusCode::BAD_REQUEST, "sort must be recent, highest, lowest or helpful"),
    };
    let limit = q.limit.unwrap_or(10).clamp(1, 50);
    let offset = q.offset.unwrap_or(0).max(0);
    let user_id: Option<i32> = user.as_ref().map(|u| u.sub as i32);
    let sql = format!(
        "{REVIEW_COLUMNS}, ($1::int IS NOT NULL AND r.user_id = $1) AS mine, \
         EXISTS (SELECT 1 FROM helpful_votes hv WHERE hv.target_type='review' AND hv.target_id=r.id AND hv.user_id=$1) AS my_helpful \
         FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id \
         WHERE r.feature_id = $2 AND r.status = 'published' ORDER BY {order} LIMIT $3 OFFSET $4"
    );
    let total_fut = sqlx::query_scalar::<_, i32>(
        "SELECT count(*)::int FROM place_reviews WHERE feature_id = $1 AND status = 'published'",
    )
    .bind(&feature_id)
    .fetch_one(&pool);
    let rows_fut = sqlx::query(&sql)
        .bind(user_id)
        .bind(&feature_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(&pool);
    let mine_fut = async {
        if let Some(u) = &user {
            sqlx::query(&format!(
                "{REVIEW_COLUMNS}, true AS mine, false AS my_helpful \
                 FROM place_reviews r LEFT JOIN users u ON u.id = r.user_id \
                 WHERE r.feature_id = $1 AND r.user_id = $2 AND r.status = 'pending' ORDER BY r.created_at DESC LIMIT 20"
            ))
            .bind(&feature_id)
            .bind(u.sub as i32)
            .fetch_all(&pool)
            .await
            .unwrap_or_default()
        } else {
            Vec::new()
        }
    };
    // Count, published page and the caller's pending rows are independent.
    let (total_res, rows_res, mine_rows) = tokio::join!(total_fut, rows_fut, mine_fut);
    let total = match total_res {
        Ok(c) => c,
        Err(e) => {
            tracing::error!(error = %e, "reviews total failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "reviews lookup failed");
        }
    };
    let rows = match rows_res {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "reviews list failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "reviews lookup failed");
        }
    };
    Json(json!({
        "reviews": rows.iter().map(review_view).collect::<Vec<_>>(),
        "mine": mine_rows.iter().map(review_view).collect::<Vec<_>>(),
        "total": total,
        "limit": limit,
        "offset": offset,
    }))
    .into_response()
}

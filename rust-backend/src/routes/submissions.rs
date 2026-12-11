//! Place submissions, suggested edits, content reports and contributions.
//! Mirrors the Node handlers: sanitize → validate → store as draft/submitted,
//! moderation transitions, and (on publish) upsert into `features` +
//! `place_profiles` + a version snapshot — all in the shared database.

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
use std::sync::atomic::{AtomicU64, Ordering};

use crate::auth::{authenticate, require_role, role_rank, Claims};
use crate::geometry;
use crate::routes::community::{clean_text, ensure_profile, insert_moderation, rate_hit};
use crate::routes::profile::{media_view, review_view};

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}
fn ts(v: Option<DateTime<Utc>>) -> Value {
    match v {
        Some(t) => Value::String(t.to_rfc3339()),
        None => Value::Null,
    }
}
async fn audit(pool: &PgPool, actor: &Claims, action: &str, detail: &str) {
    let _ = sqlx::query("INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES ($1,$2,$3,$4)")
        .bind(actor.sub as i32)
        .bind(&actor.email)
        .bind(action)
        .bind(detail)
        .execute(pool)
        .await;
}

pub const PROFILE_FIELDS: [&str; 9] = [
    "shortDescription", "fullDescription", "aliases", "website", "contact", "openingHours", "facilities", "accessibility", "extraInfo",
];
const FIELD_COLS: [(&str, &str); 9] = [
    ("shortDescription", "short_description"),
    ("fullDescription", "full_description"),
    ("aliases", "aliases"),
    ("website", "website"),
    ("contact", "contact"),
    ("openingHours", "opening_hours"),
    ("facilities", "facilities"),
    ("accessibility", "accessibility"),
    ("extraInfo", "extra_info"),
];

fn clean_string_list(v: Option<&Value>, max_items: usize, max_len: usize) -> Vec<Value> {
    match v {
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|x| x.as_str().map(|s| s.trim().chars().take(max_len).collect::<String>()))
            .filter(|s| !s.is_empty())
            .take(max_items)
            .map(|s| Value::String(s))
            .collect(),
        _ => Vec::new(),
    }
}
fn clean_extra_info(v: Option<&Value>) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(Value::Object(m)) = v {
        for (k, val) in m.iter().take(24) {
            if k.is_empty() || k.len() > 40 || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
                continue;
            }
            match val {
                Value::String(s) if !s.trim().is_empty() => {
                    out.insert(k.clone(), Value::String(s.trim().chars().take(500).collect()));
                }
                Value::Number(n) => {
                    out.insert(k.clone(), Value::Number(n.clone()));
                }
                Value::Bool(b) => {
                    out.insert(k.clone(), Value::Bool(*b));
                }
                _ => {}
            }
        }
    }
    out
}
fn clean_website(v: Option<&Value>) -> Result<Option<String>, String> {
    let s = clean_text(v.and_then(|x| x.as_str()), 300);
    let Some(s) = s else { return Ok(None) };
    match s.parse::<url::Url>() {
        Ok(u) if u.scheme() == "http" || u.scheme() == "https" => Ok(Some(u.to_string())),
        _ => Err("website must be a valid http(s) URL".to_string()),
    }
}

/// Returns column-name -> JSON value map (snake_case columns), mirroring
/// sanitizeProfileFields. `partial` = only keys present in the body.
pub(crate) fn sanitize_profile_fields(body: &Map<String, Value>, partial: bool) -> Result<Map<String, Value>, String> {
    let mut out = Map::new();
    let has = |k: &str| body.contains_key(k);
    let get = |k: &str| body.get(k);
    if !partial || has("shortDescription") {
        out.insert("short_description".into(), json!(clean_text(get("shortDescription").and_then(|v| v.as_str()), 400)));
    }
    if !partial || has("fullDescription") {
        out.insert("full_description".into(), json!(clean_text(get("fullDescription").and_then(|v| v.as_str()), 6000)));
    }
    if !partial || has("aliases") {
        out.insert("aliases".into(), Value::Array(clean_string_list(get("aliases"), 12, 80)));
    }
    if !partial || has("website") {
        match clean_website(get("website"))? {
            Some(w) => {
                out.insert("website".into(), json!(w));
            }
            None => {
                out.insert("website".into(), Value::Null);
            }
        }
    }
    if !partial || has("contact") {
        out.insert("contact".into(), json!(clean_text(get("contact").and_then(|v| v.as_str()), 300)));
    }
    if !partial || has("openingHours") {
        out.insert("opening_hours".into(), json!(clean_text(get("openingHours").and_then(|v| v.as_str()), 600)));
    }
    if !partial || has("facilities") {
        out.insert("facilities".into(), Value::Array(clean_string_list(get("facilities"), 24, 120)));
    }
    if !partial || has("accessibility") {
        out.insert("accessibility".into(), json!(clean_text(get("accessibility").and_then(|v| v.as_str()), 600)));
    }
    if !partial || has("extraInfo") {
        out.insert("extra_info".into(), Value::Object(clean_extra_info(get("extraInfo"))));
    }
    Ok(out)
}

const SUBMISSION_CATEGORIES: [&str; 24] = [
    "faculty", "department", "lecture_hall", "classroom", "library", "laboratory", "hostel",
    "medical_facility", "bank", "atm", "restaurant", "bakery", "shop", "supermarket",
    "religious_facility", "auditorium", "sports_facility", "stadium", "bus_stop", "parking",
    "administrative_office", "student_services", "gate", "other",
];
const LEGACY_CATEGORIES: [&str; 6] = ["department_building", "academic_block", "health", "worship", "sports", "commercial"];
const CANONICAL: [(&str, &str); 5] = [
    ("department", "department_building"),
    ("medical_facility", "health"),
    ("religious_facility", "worship"),
    ("sports_facility", "sports"),
    ("administrative_office", "administration"),
];

fn valid_feature_id(v: &str) -> bool {
    (3..=120).contains(&v.len()) && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn validate_submission_geometry(geom: &Value) -> Result<(), String> {
    let ty = geom.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if !["Point", "Polygon", "MultiPolygon"].contains(&ty) {
        return Err(format!("unsupported geometry type {ty}"));
    }
    geometry::validate_geometry(geom).map_err(|e| {
        // Node's messages for submission geometries:
        if e.contains("at least 4") {
            "polygon boundary needs at least 4 positions (closed ring)".to_string()
        } else {
            e
        }
    })?;
    if ty == "Point" {
        let pts = geom.get("coordinates").and_then(|c| c.as_array()).map(|a| a.len()).unwrap_or(0);
        if pts != 2 {
            return Err("point geometry needs exactly one coordinate".into());
        }
    }
    Ok(())
}

struct SanitizedSubmission {
    payload: Map<String, Value>,
    geometry: Option<Value>,
    name: String,
    category: String,
}

fn sanitize_submission(body: &Map<String, Value>, require_geometry: bool) -> Result<SanitizedSubmission, String> {
    let name = clean_text(body.get("name").and_then(|v| v.as_str()), 140)
        .ok_or_else(|| "place name is required".to_string())?;
    let category = body.get("category").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if !SUBMISSION_CATEGORIES.contains(&category.as_str()) && !LEGACY_CATEGORIES.contains(&category.as_str()) {
        return Err("please choose a valid place category".into());
    }
    let prof = sanitize_profile_fields(body, false)?;
    let get = |k: &str| prof.get(k).cloned().unwrap_or(Value::Null);
    let mut payload = Map::new();
    payload.insert("name".into(), json!(name));
    payload.insert("category".into(), json!(category));
    payload.insert("shortDescription".into(), get("short_description"));
    payload.insert("fullDescription".into(), get("full_description"));
    payload.insert("aliases".into(), get("aliases"));
    payload.insert("website".into(), get("website"));
    payload.insert("contact".into(), get("contact"));
    payload.insert("openingHours".into(), get("opening_hours"));
    payload.insert("facilities".into(), get("facilities"));
    payload.insert("accessibility".into(), get("accessibility"));
    payload.insert("extraInfo".into(), get("extra_info"));
    let geometry = match body.get("geometry") {
        Some(g) => {
            validate_submission_geometry(g)?;
            Some(g.clone())
        }
        None => {
            if require_geometry {
                return Err("geometry is required".into());
            }
            None
        }
    };
    let final_name = name.clone();
    let final_category = category.clone();
    Ok(SanitizedSubmission { payload, geometry, name: final_name, category: final_category })
}

pub(crate) fn submission_view(row: &sqlx::postgres::PgRow) -> Value {
    json!({
        "id": row.get::<i32, _>("id"),
        "featureId": row.get::<String, _>("feature_id"),
        "status": row.get::<String, _>("status"),
        "name": row.get::<String, _>("name"),
        "category": row.get::<String, _>("category"),
        "payload": row.get::<Option<Value>, _>("payload").unwrap_or_else(|| json!({})),
        "geometry": row.get::<Option<Value>, _>("geometry"),
        "moderationNote": row.get::<Option<String>, _>("moderation_note"),
        "createdAt": ts(row.get::<Option<DateTime<Utc>>, _>("created_at")),
        "updatedAt": ts(row.get::<Option<DateTime<Utc>>, _>("updated_at")),
        "reviewedAt": row.try_get::<Option<DateTime<Utc>>, _>("reviewed_at").unwrap_or(None).map(|t| Value::String(t.to_rfc3339())).unwrap_or(Value::Null),
    })
}

async fn find_possible_duplicates(pool: &PgPool, name: &str, centroid: Option<(f64, f64)>, exclude_id: &str) -> Vec<Value> {
    let Some((clng, clat)) = centroid else { return Vec::new() };
    let rows = match sqlx::query("SELECT id, properties, geometry FROM features WHERE kind IN ('place','building')")
        .fetch_all(pool)
        .await
    {
        Ok(r) => r,
        Err(_) => return Vec::new(),
    };
    let norm = |s: &str| s.trim().to_lowercase();
    let mut out: Vec<Value> = Vec::new();
    for r in &rows {
        let id: String = r.get("id");
        if id == exclude_id {
            continue;
        }
        let geom: Value = r.get("geometry");
        let Some((lng, lat)) = geometry::centroid(&geom) else { continue };
        let dlat = (lat - clat) * std::f64::consts::PI / 180.0;
        let dlng = (lng - clng) * std::f64::consts::PI / 180.0;
        let h = (dlat / 2.0).sin().powi(2) + (clat * std::f64::consts::PI / 180.0).cos() * (lat * std::f64::consts::PI / 180.0).cos() * (dlng / 2.0).sin().powi(2);
        let d = 6371000.0 * 2.0 * h.sqrt().atan2((1.0 - h).sqrt().max(0.0));
        let props: Value = r.get("properties");
        let pname = props.get("name").and_then(|v| v.as_str()).or_else(|| props.get("common_name").and_then(|v| v.as_str())).unwrap_or(&id);
        let same_name = norm(pname) == norm(name);
        if (same_name && d < 100.0) || d < 15.0 {
            out.push(json!({ "id": id, "name": pname, "distanceM": d.round() as i64, "sameName": same_name }));
        }
    }
    out.sort_by_key(|v| v.get("distanceM").and_then(|x| x.as_i64()).unwrap_or(0));
    out.truncate(8);
    out
}

static SUB_COUNTER: AtomicU64 = AtomicU64::new(0);
fn generated_feature_id() -> String {
    let millis = chrono::Utc::now().timestamp_millis();
    let n = SUB_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("community-{millis:x}-{n:x}")
}

pub async fn create_submission(State(pool): State<PgPool>, headers: HeaderMap, Json(body): Json<Value>) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let obj = match &body {
        Value::Object(m) => m.clone(),
        _ => return err(StatusCode::BAD_REQUEST, "JSON object body required"),
    };
    let want_draft = obj.get("status").and_then(|v| v.as_str()) == Some("draft");
    let sanitized = match sanitize_submission(&obj, !want_draft) {
        Ok(s) => s,
        Err(e) => return err(StatusCode::BAD_REQUEST, e),
    };
    let feature_id = match obj.get("featureId") {
        Some(Value::String(s)) if !s.is_empty() => {
            if !valid_feature_id(s) {
                return err(StatusCode::BAD_REQUEST, "featureId must contain only letters, numbers, hyphens and underscores (3–120 chars)");
            }
            s.clone()
        }
        _ => generated_feature_id(),
    };
    let exists = sqlx::query("SELECT id FROM features WHERE id = $1").bind(&feature_id).fetch_optional(&pool).await;
    if let Ok(Some(_)) = exists {
        let published = sqlx::query("SELECT 1 FROM features WHERE id = $1 AND publish_state = 'published'")
            .bind(&feature_id)
            .fetch_optional(&pool)
            .await
            .unwrap_or(None);
        if published.is_some() {
            return err(StatusCode::CONFLICT, "that ID belongs to an existing published place — use Suggest correction on that place instead of submitting it as new");
        }
    }
    let dup = sqlx::query("SELECT * FROM place_submissions WHERE feature_id = $1").bind(&feature_id).fetch_optional(&pool).await;
    if let Ok(Some(_)) = dup {
        return err(StatusCode::CONFLICT, "a submission with this place ID already exists");
    }
    if let Err(e) = ensure_profile(&pool, &feature_id, claims.sub).await {
        tracing::error!(error = %e, "ensure profile failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    let status = if want_draft { "draft" } else { "submitted" };
    let row = match sqlx::query(
        "INSERT INTO place_submissions (feature_id, submitter_id, status, name, category, payload, geometry) \
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *",
    )
    .bind(&feature_id)
    .bind(claims.sub as i32)
    .bind(status)
    .bind(&sanitized.name)
    .bind(&sanitized.category)
    .bind(Value::Object(sanitized.payload.clone()))
    .bind(&sanitized.geometry)
    .fetch_one(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "submission insert failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let sub_id: i32 = row.get("id");
    insert_moderation(&pool, "place_submission", sub_id as i64, &claims, if want_draft { "create-draft" } else { "submit" }, None, Some(status), None).await;
    let duplicates = match &sanitized.geometry {
        Some(g) => find_possible_duplicates(&pool, &sanitized.name, geometry::centroid(g), &feature_id).await,
        None => Vec::new(),
    };
    (
        StatusCode::CREATED,
        Json(json!({ "submission": submission_view(&row), "possibleDuplicates": duplicates })),
    )
        .into_response()
}

async fn load_submission(pool: &PgPool, claims: &Claims, id: i32) -> Result<sqlx::postgres::PgRow, Response> {
    match sqlx::query("SELECT * FROM place_submissions WHERE id = $1").bind(id).fetch_optional(pool).await {
        Ok(Some(row)) => {
            let submitter: i32 = row.get("submitter_id");
            if submitter != claims.sub as i32 && role_rank(&claims.role) < role_rank("reviewer") {
                return Err(err(StatusCode::FORBIDDEN, "only the submitter or a reviewer can access this submission"));
            }
            Ok(row)
        }
        Ok(None) => Err(err(StatusCode::NOT_FOUND, "submission not found")),
        Err(e) => {
            tracing::error!(error = %e, "submission lookup failed");
            Err(err(StatusCode::INTERNAL_SERVER_ERROR, "server error"))
        }
    }
}

#[derive(Deserialize, Default)]
pub struct SubmissionsQuery {
    pub mine: Option<String>,
    pub status: Option<String>,
}

pub async fn list_submissions(State(pool): State<PgPool>, headers: HeaderMap, Query(q): Query<SubmissionsQuery>) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let mine_only = q.mine.as_deref() == Some("1");
    let is_reviewer = role_rank(&claims.role) >= role_rank("reviewer");
    let rows = if mine_only || !is_reviewer {
        sqlx::query("SELECT * FROM place_submissions WHERE submitter_id = $1 ORDER BY updated_at DESC LIMIT 200")
            .bind(claims.sub as i32)
            .fetch_all(&pool)
            .await
    } else {
        match q.status.as_deref() {
            Some(s) if !s.is_empty() => {
                if !["draft", "submitted", "under_review", "needs_correction", "approved", "published", "rejected", "archived"].contains(&s) {
                    return err(StatusCode::BAD_REQUEST, "unknown status filter");
                }
                sqlx::query("SELECT * FROM place_submissions WHERE status = $1 ORDER BY updated_at DESC LIMIT 200")
                    .bind(s)
                    .fetch_all(&pool)
                    .await
            }
            _ => sqlx::query("SELECT * FROM place_submissions ORDER BY updated_at DESC LIMIT 200").fetch_all(&pool).await,
        }
    };
    match rows {
        Ok(rs) => Json(json!({ "submissions": rs.iter().map(submission_view).collect::<Vec<_>>() })).into_response(),
        Err(e) => {
            tracing::error!(error = %e, "submissions list failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "server error")
        }
    }
}

pub async fn get_submission(State(pool): State<PgPool>, headers: HeaderMap, Path(id): Path<i32>) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    match load_submission(&pool, &claims, id).await {
        Ok(row) => Json(json!({ "submission": submission_view(&row) })).into_response(),
        Err(r) => r,
    }
}

pub async fn patch_submission(State(pool): State<PgPool>, headers: HeaderMap, Path(id): Path<i32>, Json(body): Json<Value>) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let sub = match load_submission(&pool, &claims, id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let submitter: i32 = sub.get("submitter_id");
    let is_owner = submitter == claims.sub as i32;
    if !is_owner && role_rank(&claims.role) < role_rank("reviewer") {
        return err(StatusCode::FORBIDDEN, "only the submitter can edit this submission");
    }
    let current_status: String = sub.get("status");
    if !["draft", "submitted", "needs_correction", "under_review"].contains(&current_status.as_str()) {
        return err(StatusCode::CONFLICT, format!("submissions in status \"{current_status}\" can no longer be edited"));
    }
    let obj = match &body {
        Value::Object(m) => m.clone(),
        _ => return err(StatusCode::BAD_REQUEST, "JSON object body required"),
    };
    let want_status = obj.get("status").and_then(|v| v.as_str()).unwrap_or(&current_status).to_string();
    if !["draft", "submitted"].contains(&want_status.as_str()) {
        return err(StatusCode::BAD_REQUEST, "you can only save as draft or submit for review");
    }
    let existing_payload: Map<String, Value> = match sub.get::<Option<Value>, _>("payload") {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let mut merged = existing_payload;
    for (k, v) in &obj {
        merged.insert(k.clone(), v.clone());
    }
    if let Some(n) = obj.get("name") {
        merged.insert("name".into(), n.clone());
    }
    if let Some(c) = obj.get("category") {
        merged.insert("category".into(), c.clone());
    }
    let existing_geometry: Option<Value> = sub.get("geometry");
    if !obj.contains_key("geometry") {
        if let Some(g) = &existing_geometry {
            merged.insert("geometry".into(), g.clone());
        }
    }
    let sanitized = match sanitize_submission(&merged, want_status != "draft") {
        Ok(s) => s,
        Err(e) => return err(StatusCode::BAD_REQUEST, e),
    };
    let row = match sqlx::query(
        "UPDATE place_submissions SET status = $1, name = $2, category = $3, payload = $4, geometry = $5, updated_at = now() WHERE id = $6 RETURNING *",
    )
    .bind(&want_status)
    .bind(&sanitized.name)
    .bind(&sanitized.category)
    .bind(Value::Object(sanitized.payload.clone()))
    .bind(sanitized.geometry.clone().or(existing_geometry.clone()))
    .bind(id)
    .fetch_one(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "submission update failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let new_status: String = row.get("status");
    if new_status != current_status {
        insert_moderation(
            &pool,
            "place_submission",
            id as i64,
            &claims,
            if new_status == "draft" { "save-draft" } else { "submit" },
            Some(&current_status),
            Some(&new_status),
            None,
        )
        .await;
    }
    let duplicates = match row.get::<Option<Value>, _>("geometry") {
        Some(g) => find_possible_duplicates(&pool, &sanitized.name, geometry::centroid(&g), &row.get::<String, _>("feature_id")).await,
        None => Vec::new(),
    };
    Json(json!({ "submission": submission_view(&row), "possibleDuplicates": duplicates })).into_response()
}

pub async fn delete_submission(State(pool): State<PgPool>, headers: HeaderMap, Path(id): Path<i32>) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let sub = match load_submission(&pool, &claims, id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let submitter: i32 = sub.get("submitter_id");
    let status: String = sub.get("status");
    let is_owner = submitter == claims.sub as i32;
    let is_reviewer = role_rank(&claims.role) >= role_rank("reviewer");
    if !is_owner && !is_reviewer {
        return err(StatusCode::FORBIDDEN, "only the submitter or a reviewer can delete this submission");
    }
    if status == "published" || status == "approved" {
        return err(StatusCode::CONFLICT, "approved/published submissions cannot be deleted — archive them instead");
    }
    if is_owner && !is_reviewer && !["draft", "rejected"].contains(&status.as_str()) {
        return err(StatusCode::CONFLICT, "only draft or rejected submissions can be deleted by their submitter");
    }
    if let Err(e) = sqlx::query("DELETE FROM place_submissions WHERE id = $1").bind(id).execute(&pool).await {
        tracing::error!(error = %e, "submission delete failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    insert_moderation(&pool, "place_submission", id as i64, &claims, "delete", Some(&status), None, None).await;
    Json(json!({ "deleted": id })).into_response()
}

#[derive(Deserialize)]
pub struct ModerateBody {
    pub action: String,
    pub note: Option<String>,
}

pub async fn moderate_submission(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<i32>,
    Json(body): Json<ModerateBody>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    // Node gates this behind moderation.access; reviewer+ is our portable equivalent.
    if let Err(r) = require_role(&claims, "reviewer") {
        return r;
    }
    let sub = match load_submission(&pool, &claims, id).await {
        Ok(r) => r,
        Err(r) => return r,
    };
    let action = body.action.clone();
    let note = clean_text(body.note.as_deref(), 1000);
    let status: String = sub.get("status");
    let feature_id: String = sub.get("feature_id");
    let sub_name: String = sub.get("name");
    let transition = |to_status: &'static str,
                      pool: &PgPool,
                      claims: Claims,
                      action: String,
                      note: Option<String>,
                      from: String,
                      id: i32,
                      sub_name: String,
                      feature_id: String|
     -> std::pin::Pin<Box<dyn std::future::Future<Output = Response> + Send>> {
        let pool = pool.clone();
        Box::pin(async move {
            let row = match sqlx::query(
                "UPDATE place_submissions SET status = $1, moderation_note = $2, reviewed_by = $3, reviewed_at = now(), updated_at = now() WHERE id = $4 RETURNING *",
            )
            .bind(to_status)
            .bind(&note)
            .bind(claims.sub as i32)
            .bind(id)
            .fetch_one(&pool)
            .await
            {
                Ok(r) => r,
                Err(e) => {
                    tracing::error!(error = %e, "submission transition failed");
                    return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
                }
            };
            insert_moderation(&pool, "place_submission", id as i64, &claims, &action, Some(&from), Some(to_status), note.as_deref()).await;
            audit(&pool, &claims, &format!("submission-{action}"), &format!("{sub_name} ({feature_id}) {from} -> {to_status}")).await;
            Json(json!({ "submission": submission_view(&row) })).into_response()
        })
    };
    match action.as_str() {
        "start_review" => {
            if status != "submitted" {
                return err(StatusCode::CONFLICT, "only submitted submissions can enter review");
            }
            transition("under_review", &pool, claims, action, note, status, id, sub_name, feature_id).await
        }
        "approve" => {
            if !["submitted", "under_review", "needs_correction"].contains(&status.as_str()) {
                return err(StatusCode::CONFLICT, format!("cannot approve a submission in status \"{status}\""));
            }
            transition("approved", &pool, claims, action, note, status, id, sub_name, feature_id).await
        }
        "needs_correction" => {
            if !["submitted", "under_review", "approved"].contains(&status.as_str()) {
                return err(StatusCode::CONFLICT, format!("cannot request correction for status \"{status}\""));
            }
            transition("needs_correction", &pool, claims, action, note, status, id, sub_name, feature_id).await
        }
        "reject" => {
            if ["published", "archived"].contains(&status.as_str()) {
                return err(StatusCode::CONFLICT, "published/archived submissions cannot be rejected — archive instead");
            }
            transition("rejected", &pool, claims, action, note, status, id, sub_name, feature_id).await
        }
        "archive" => {
            if status == "published" {
                if let Err(e) = sqlx::query("UPDATE features SET publish_state = 'draft', updated_at = now() WHERE id = $1")
                    .bind(&feature_id)
                    .execute(&pool)
                    .await
                {
                    tracing::error!(error = %e, "archive unpublish failed");
                    return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
                }
            }
            transition("archived", &pool, claims, action, note, status, id, sub_name, feature_id).await
        }
        "publish" => {
            if role_rank(&claims.role) < role_rank("administrator") {
                return err(StatusCode::FORBIDDEN, "publishing a place requires the administrator role");
            }
            if status != "approved" {
                return err(StatusCode::CONFLICT, "only approved submissions can be published");
            }
            let geometry: Option<Value> = sub.get("geometry");
            let geometry = match geometry {
                Some(g) => g,
                None => return err(StatusCode::CONFLICT, "submission has no geometry to publish"),
            };
            let payload: Map<String, Value> = match sub.get::<Option<Value>, _>("payload") {
                Some(Value::Object(m)) => m,
                _ => Map::new(),
            };
            let raw_category = payload.get("category").and_then(|v| v.as_str()).unwrap_or("other").to_string();
            let category = CANONICAL
                .iter()
                .find(|(k, _)| *k == raw_category)
                .map(|(_, v)| v.to_string())
                .unwrap_or(raw_category);
            if let Err(e) = ensure_profile(&pool, &feature_id, claims.sub).await {
                tracing::error!(error = %e, "ensure profile failed");
                return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
            }
            let cover_id: Option<i32> = sqlx::query_scalar("SELECT cover_media_id FROM place_profiles WHERE feature_id = $1")
                .bind(&feature_id)
                .fetch_optional(&pool)
                .await
                .unwrap_or(None)
                .flatten();
            let payload_name = payload.get("name").and_then(|v| v.as_str()).unwrap_or(&sub_name).to_string();
            let mut props = Map::new();
            props.insert("name".into(), json!(payload_name));
            props.insert("common_name".into(), json!(payload_name));
            props.insert("category".into(), json!(category));
            props.insert("aliases".into(), payload.get("aliases").cloned().unwrap_or_else(|| json!([])));
            let desc = payload
                .get("fullDescription")
                .and_then(|v| v.as_str())
                .or_else(|| payload.get("shortDescription").and_then(|v| v.as_str()))
                .map(|s| json!(s))
                .unwrap_or(Value::Null);
            props.insert("description".into(), desc);
            props.insert("short_description".into(), payload.get("shortDescription").cloned().unwrap_or(Value::Null));
            props.insert("verification".into(), json!("verified"));
            for (key, col) in [("website", "website"), ("contact", "contact"), ("openingHours", "opening_hours"), ("facilities", "facilities"), ("accessibility", "accessibility"), ("extraInfo", "extra_info")] {
                if let Some(v) = payload.get(key) {
                    if !v.is_null() {
                        props.insert(col.into(), v.clone());
                    }
                }
            }
            props.insert("source".into(), json!("community"));
            if let Some(cid) = cover_id {
                let pub_url = std::env::var("PUBLIC_API_URL").unwrap_or_else(|_| "http://localhost:8787".to_string());
                props.insert("photograph".into(), json!(format!("{}/api/media/{}/content", pub_url.trim_end_matches('/'), cid)));
            }
            let upsert = sqlx::query(
                "INSERT INTO features (id, kind, geometry, properties, source, osm_way_id, author_id, updated_at) \
                 VALUES ($1,'place',$2,$3,'community',NULL,$4, now()) \
                 ON CONFLICT (id) DO UPDATE SET kind = 'place', geometry = EXCLUDED.geometry, \
                   properties = EXCLUDED.properties, source = 'community', author_id = EXCLUDED.author_id, updated_at = now()",
            )
            .bind(&feature_id)
            .bind(&geometry)
            .bind(Value::Object(props.clone()))
            .bind(claims.sub as i32)
            .execute(&pool)
            .await;
            if let Err(e) = upsert {
                tracing::error!(error = %e, "publish upsert failed");
                return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
            }
            if let Err(e) = sqlx::query("UPDATE features SET publish_state = 'published', updated_at = now() WHERE id = $1")
                .bind(&feature_id)
                .execute(&pool)
                .await
            {
                tracing::error!(error = %e, "publish state update failed");
                return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
            }
            let prof_cols = match sanitize_profile_fields(&payload, false) {
                Ok(c) => c,
                Err(e) => return err(StatusCode::BAD_REQUEST, e),
            };
            let get_col = |k: &str| prof_cols.get(k).cloned().unwrap_or(Value::Null);
            if let Err(e) = sqlx::query(
                "UPDATE place_profiles SET short_description = $1, full_description = $2, aliases = $3, website = $4, contact = $5, \
                 opening_hours = $6, facilities = $7, accessibility = $8, extra_info = $9, updated_at = now(), updated_by = $10 WHERE feature_id = $11",
            )
            .bind(&get_col("short_description"))
            .bind(&get_col("full_description"))
            .bind(&get_col("aliases"))
            .bind(&get_col("website"))
            .bind(&get_col("contact"))
            .bind(&get_col("opening_hours"))
            .bind(&get_col("facilities"))
            .bind(&get_col("accessibility"))
            .bind(&get_col("extra_info"))
            .bind(claims.sub as i32)
            .bind(&feature_id)
            .execute(&pool)
            .await
            {
                tracing::error!(error = %e, "profile update on publish failed");
                return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
            }
            // Version snapshot in the shared Studio shape.
            let all_rows = sqlx::query("SELECT id, kind, geometry, properties, source, osm_way_id, publish_state, updated_at FROM features ORDER BY kind, id")
                .fetch_all(&pool)
                .await
                .unwrap_or_default();
            let snapshot: Vec<Value> = all_rows
                .iter()
                .map(|r| {
                    json!({
                        "id": r.get::<String, _>("id"),
                        "kind": r.get::<String, _>("kind"),
                        "geometry": r.get::<Value, _>("geometry"),
                        "properties": r.get::<Value, _>("properties"),
                        "source": r.get::<Option<String>, _>("source"),
                        "osmWayId": r.get::<Option<i64>, _>("osm_way_id"),
                        "publishState": r.get::<String, _>("publish_state"),
                        "updated_at": r.get::<Option<DateTime<Utc>>, _>("updated_at").map(|t| t.to_rfc3339()),
                    })
                })
                .collect();
            let _ = sqlx::query("INSERT INTO versions (label, snapshot, author_id) VALUES ($1,$2,$3)")
                .bind(format!("Place published: {}", payload.get("name").and_then(|v| v.as_str()).unwrap_or(&sub_name)))
                .bind(Value::Array(snapshot))
                .bind(claims.sub as i32)
                .execute(&pool)
                .await;
            transition("published", &pool, claims, action, note, status, id, sub_name, feature_id).await
        }
        _ => err(StatusCode::BAD_REQUEST, "action must be start_review, approve, needs_correction, reject, publish or archive"),
    }
}

#[derive(Deserialize)]
pub struct SuggestedEditBody {
    pub reason: Option<String>,
    pub changes: Option<Value>,
}

pub async fn create_suggested_edit(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
    Json(body): Json<SuggestedEditBody>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    if !rate_hit("suggested-edits", claims.sub, 20, 3600) {
        return err(StatusCode::TOO_MANY_REQUESTS, "suggestion limit reached for this hour");
    }
    let reason = clean_text(body.reason.as_deref(), 1000);
    let reason = match reason {
        Some(r) if r.chars().count() >= 3 => r,
        _ => return err(StatusCode::BAD_REQUEST, "please explain the correction (reason is required)"),
    };
    let changes_obj = match &body.changes {
        Some(Value::Object(m)) => m.clone(),
        _ => return err(StatusCode::BAD_REQUEST, "changes object is required"),
    };
    let unknown: Vec<String> = changes_obj.keys().filter(|k| !PROFILE_FIELDS.contains(&k.as_str())).cloned().collect();
    if !unknown.is_empty() {
        return err(StatusCode::BAD_REQUEST, format!("changes may only include: {}", PROFILE_FIELDS.join(", ")));
    }
    let cols = match sanitize_profile_fields(&changes_obj, true) {
        Ok(c) => c,
        Err(e) => return err(StatusCode::BAD_REQUEST, e),
    };
    // Rebuild changes in camelCase fields that produced a column (Node logic).
    let mut changes = Map::new();
    for (field, col) in FIELD_COLS {
        if cols.contains_key(col) {
            if let Some(v) = changes_obj.get(field) {
                changes.insert(field.to_string(), v.clone());
            }
        }
    }
    if changes.is_empty() {
        return err(StatusCode::BAD_REQUEST, "no recognised fields to suggest");
    }
    if let Err(e) = ensure_profile(&pool, &feature_id, claims.sub).await {
        tracing::error!(error = %e, "ensure profile failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    let row = match sqlx::query(
        "INSERT INTO suggested_edits (feature_id, proposer_id, changes, reason) VALUES ($1,$2,$3,$4) RETURNING *",
    )
    .bind(&feature_id)
    .bind(claims.sub as i32)
    .bind(Value::Object(changes))
    .bind(&reason)
    .fetch_one(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "suggested edit insert failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    (
        StatusCode::CREATED,
        Json(json!({
            "suggestedEdit": {
                "id": row.get::<i32, _>("id"),
                "featureId": row.get::<String, _>("feature_id"),
                "status": row.get::<String, _>("status"),
                "changes": row.get::<Value, _>("changes"),
                "reason": row.get::<String, _>("reason"),
                "createdAt": ts(row.get::<Option<DateTime<Utc>>, _>("created_at")),
            },
            "note": "Suggestion submitted for review — the place record is unchanged until a reviewer approves it.",
        })),
    )
        .into_response()
}

pub async fn delete_suggested_edit(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((feature_id, edit_id)): Path<(String, i32)>,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let row = match sqlx::query("SELECT * FROM suggested_edits WHERE id = $1 AND feature_id = $2")
        .bind(edit_id)
        .bind(&feature_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(r)) => r,
        Ok(None) => return err(StatusCode::NOT_FOUND, "suggested edit not found"),
        Err(e) => {
            tracing::error!(error = %e, "suggested edit lookup failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let proposer: i32 = row.get("proposer_id");
    let status: String = row.get("status");
    let is_reviewer = role_rank(&claims.role) >= role_rank("reviewer");
    if proposer != claims.sub as i32 && !is_reviewer {
        return err(StatusCode::FORBIDDEN, "only the proposer or a reviewer can withdraw this suggestion");
    }
    if status != "pending" && !is_reviewer {
        return err(StatusCode::CONFLICT, "only pending suggestions can be withdrawn");
    }
    if let Err(e) = sqlx::query("DELETE FROM suggested_edits WHERE id = $1").bind(edit_id).execute(&pool).await {
        tracing::error!(error = %e, "suggested edit delete failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    Json(json!({ "deleted": edit_id })).into_response()
}

#[derive(Deserialize)]
pub struct ReportBody {
    #[serde(rename = "targetType")]
    pub target_type: String,
    #[serde(rename = "targetId")]
    pub target_id: String,
    pub reason: String,
    pub details: Option<String>,
}

pub async fn create_content_report(State(pool): State<PgPool>, headers: HeaderMap, Json(body): Json<ReportBody>) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    if !rate_hit("reports", claims.sub, 20, 3600) {
        return err(StatusCode::TOO_MANY_REQUESTS, "report limit reached for this hour");
    }
    if !["media", "review", "place"].contains(&body.target_type.as_str()) {
        return err(StatusCode::BAD_REQUEST, "targetType must be media, review or place");
    }
    if body.target_id.is_empty() || body.target_id.chars().count() > 120 {
        return err(StatusCode::BAD_REQUEST, "targetId is required");
    }
    if !["spam", "abusive", "inappropriate", "incorrect_info", "other"].contains(&body.reason.as_str()) {
        return err(StatusCode::BAD_REQUEST, "please choose a reporting reason");
    }
    if body.target_type == "media" || body.target_type == "review" {
        let table = if body.target_type == "media" { "place_media" } else { "place_reviews" };
        let tid: Result<i32, _> = body.target_id.parse();
        let exists = match tid {
            Ok(n) => sqlx::query(&format!("SELECT id FROM {table} WHERE id = $1"))
                .bind(n)
                .fetch_optional(&pool)
                .await
                .unwrap_or(None)
                .is_some(),
            Err(_) => false,
        };
        if !exists {
            return err(StatusCode::NOT_FOUND, format!("{} not found", body.target_type));
        }
    }
    let row = match sqlx::query(
        "INSERT INTO content_reports (reporter_id, target_type, target_id, reason, details) VALUES ($1,$2,$3,$4,$5) RETURNING *",
    )
    .bind(claims.sub as i32)
    .bind(&body.target_type)
    .bind(body.target_id.chars().take(120).collect::<String>())
    .bind(&body.reason)
    .bind(clean_text(body.details.as_deref(), 1000))
    .fetch_one(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "report insert failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    (
        StatusCode::CREATED,
        Json(json!({
            "report": {
                "id": row.get::<i32, _>("id"),
                "targetType": row.get::<String, _>("target_type"),
                "targetId": row.get::<String, _>("target_id"),
                "reason": row.get::<String, _>("reason"),
                "status": row.get::<String, _>("status"),
                "createdAt": ts(row.get::<Option<DateTime<Utc>>, _>("created_at")),
            }
        })),
    )
        .into_response()
}

pub async fn my_contributions(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    let uid = claims.sub as i32;
    let subs = sqlx::query("SELECT * FROM place_submissions WHERE submitter_id = $1 ORDER BY updated_at DESC LIMIT 100")
        .bind(uid)
        .fetch_all(&pool)
        .await
        .unwrap_or_default();
    let media = sqlx::query(
        "SELECT m.id, m.feature_id, m.kind, m.caption, m.description, m.status, m.is_cover, m.width, m.height, m.duration_sec, m.created_at, \
         u.name AS uploader_name, u.email AS uploader_email, \
         (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='media' AND hv.target_id=m.id)::int AS helpful_count, \
         true AS mine, false AS my_helpful \
         FROM place_media m LEFT JOIN users u ON u.id = m.uploader_id WHERE m.uploader_id = $1 ORDER BY m.created_at DESC LIMIT 100",
    )
    .bind(uid)
    .fetch_all(&pool)
    .await
    .unwrap_or_default();
    let reviews = sqlx::query(
        "SELECT r.id, r.feature_id, r.rating, r.body, r.status, r.media_id, r.created_at, r.updated_at, \
         (SELECT count(*) FROM helpful_votes hv WHERE hv.target_type='review' AND hv.target_id=r.id)::int AS helpful_count \
         FROM place_reviews r WHERE r.user_id = $1 ORDER BY r.created_at DESC LIMIT 100",
    )
    .bind(uid)
    .fetch_all(&pool)
    .await
    .unwrap_or_default();
    let edits = sqlx::query("SELECT * FROM suggested_edits WHERE proposer_id = $1 ORDER BY created_at DESC LIMIT 100")
        .bind(uid)
        .fetch_all(&pool)
        .await
        .unwrap_or_default();
    let ratings = sqlx::query("SELECT feature_id, rating, updated_at FROM place_ratings WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 100")
        .bind(uid)
        .fetch_all(&pool)
        .await
        .unwrap_or_default();
    Json(json!({
        "submissions": subs.iter().map(|s| json!({
            "id": s.get::<i32, _>("id"), "featureId": s.get::<String, _>("feature_id"), "name": s.get::<String, _>("name"),
            "category": s.get::<String, _>("category"), "status": s.get::<String, _>("status"),
            "moderationNote": s.get::<Option<String>, _>("moderation_note"), "payload": s.get::<Option<Value>, _>("payload"),
            "geometry": s.get::<Option<Value>, _>("geometry"),
            "createdAt": ts(s.get::<Option<DateTime<Utc>>, _>("created_at")), "updatedAt": ts(s.get::<Option<DateTime<Utc>>, _>("updated_at")),
        })).collect::<Vec<_>>(),
        "media": media.iter().map(|m| media_view(m, None)).collect::<Vec<_>>(),
        "reviews": reviews.iter().map(|r| json!({
            "id": r.get::<i32, _>("id"), "featureId": r.get::<String, _>("feature_id"), "rating": r.get::<i32, _>("rating"),
            "body": r.get::<Option<String>, _>("body"), "status": r.get::<String, _>("status"), "mediaId": r.get::<Option<i32>, _>("media_id"),
            "helpfulCount": r.get::<i32, _>("helpful_count"),
            "createdAt": ts(r.get::<Option<DateTime<Utc>>, _>("created_at")), "updatedAt": ts(r.get::<Option<DateTime<Utc>>, _>("updated_at")),
        })).collect::<Vec<_>>(),
        "suggestedEdits": edits.iter().map(|e| json!({
            "id": e.get::<i32, _>("id"), "featureId": e.get::<String, _>("feature_id"), "status": e.get::<String, _>("status"),
            "changes": e.get::<Value, _>("changes"), "reason": e.get::<String, _>("reason"),
            "moderationNote": e.get::<Option<String>, _>("moderation_note"), "createdAt": ts(e.get::<Option<DateTime<Utc>>, _>("created_at")),
        })).collect::<Vec<_>>(),
        "ratings": ratings.iter().map(|r| json!({
            "featureId": r.get::<String, _>("feature_id"), "rating": r.get::<i32, _>("rating"),
            "updatedAt": ts(r.get::<Option<DateTime<Utc>>, _>("updated_at")),
        })).collect::<Vec<_>>(),
    }))
    .into_response()
}

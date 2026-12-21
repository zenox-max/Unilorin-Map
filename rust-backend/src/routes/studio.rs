//! Map Studio write API — contract-compatible with the Node backend:
//! bulk upsert, publish (with version snapshot), rollback (admin only),
//! versions list, delete. Same tables, same snapshot shape, same audit rows.

use axum::{
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{PgPool, Row};

use crate::auth::{authenticate_db, role_rank};
use crate::rbac::require_permission;
use crate::geometry;

#[derive(Deserialize)]
pub struct FeatureIn {
    pub id: String,
    pub kind: String,
    pub geometry: Value,
    pub properties: Option<Value>,
    pub source: Option<String>,
    #[serde(rename = "osmWayId")]
    pub osm_way_id: Option<i64>,
}

#[derive(Deserialize)]
pub struct BulkBody {
    pub features: Vec<FeatureIn>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PublishBody {
    pub label: Option<String>,
    pub ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
pub struct RollbackBody {
    #[serde(rename = "versionId")]
    pub version_id: i64,
}

fn err_response(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn clamp_verification(role: &str, props: &mut serde_json::Map<String, Value>) {
    let current = props
        .get("verification")
        .and_then(|v| v.as_str())
        .unwrap_or("provisional");
    let allowed = ["provisional", "submitted", "verified", "rejected"];
    let mut v = if allowed.contains(&current) { current.to_string() } else { "provisional".to_string() };
    if v == "verified" && role_rank(role) < role_rank("reviewer") {
        v = "submitted".to_string();
    }
    props.insert("verification".to_string(), Value::String(v));
}

fn validate_feature(f: &FeatureIn) -> Result<(), String> {
    if !["place", "building", "road", "path"].contains(&f.kind.as_str()) {
        return Err("kind must be place|building|road|path".into());
    }
    geometry::validate_geometry(&f.geometry)?;
    let name = f
        .properties
        .as_ref()
        .and_then(|p| p.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if (f.kind == "place" || f.kind == "building") && name.trim().is_empty() {
        return Err("places/buildings require properties.name".into());
    }
    Ok(())
}

async fn audit(pool: &PgPool, actor_id: i64, actor_email: &str, action: &str, detail: &str) {
    // Best-effort: audit failures must never break the mutation itself.
    let _ = sqlx::query(
        "INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES ($1,$2,$3,$4)",
    )
    .bind(actor_id)
    .bind(actor_email)
    .bind(action)
    .bind(detail)
    .execute(pool)
    .await;
}

pub async fn list_features(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "mapstudio.access") {
        return r;
    }
    match sqlx::query("SELECT id, kind, geometry, properties, source, osm_way_id, publish_state, updated_at FROM features ORDER BY kind, id")
        .fetch_all(&pool)
        .await
    {
        Ok(rows) => {
            let features: Vec<Value> = rows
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
                        "updated_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("updated_at").map(|t| t.to_rfc3339()),
                    })
                })
                .collect();
            Json(json!({ "features": features })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "studio list failed");
            err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to list features")
        }
    }
}

pub async fn bulk_upsert(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Json(body): Json<BulkBody>,
) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "mapstudio.access") {
        return r;
    }
    let mut saved = 0i64;
    for f in &body.features {
        if let Err(msg) = validate_feature(f) {
            return err_response(StatusCode::BAD_REQUEST, msg);
        }
        let mut props = match &f.properties {
            Some(Value::Object(m)) => m.clone(),
            _ => serde_json::Map::new(),
        };
        clamp_verification(&user.role, &mut props);
        let result = sqlx::query(
            "INSERT INTO features (id, kind, geometry, properties, source, osm_way_id, author_id, updated_at) \
             VALUES ($1,$2,$3,$4,$5,$6,$7, now()) \
             ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, geometry = EXCLUDED.geometry, \
               properties = EXCLUDED.properties, source = EXCLUDED.source, \
               osm_way_id = EXCLUDED.osm_way_id, author_id = EXCLUDED.author_id, updated_at = now()",
        )
        .bind(&f.id)
        .bind(&f.kind)
        .bind(&f.geometry)
        .bind(Value::Object(props))
        .bind(f.source.as_deref().unwrap_or("studio"))
        .bind(f.osm_way_id)
        .bind(user.id)
        .execute(&pool)
        .await;
        match result {
            Ok(_) => saved += 1,
            Err(e) => {
                tracing::error!(error = %e, feature_id = %f.id, "studio upsert failed");
                return err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to save feature");
            }
        }
    }
    audit(&pool, user.id, &user.email, "upsert", &format!("{saved} feature(s) via Rust API")).await;
    Json(json!({ "saved": saved })).into_response()
}

#[derive(Deserialize)]
pub struct BuildingModelBody {
    pub model: Value,
    pub versions: Option<Value>,
}

pub async fn list_building_models(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "mapstudio.access") {
        return r;
    }
    match sqlx::query("SELECT feature_id, model, versions, updated_at FROM building_models ORDER BY feature_id")
        .fetch_all(&pool)
        .await
    {
        Ok(rows) => {
            let models: Vec<Value> = rows
                .iter()
                .map(|r| {
                    json!({
                        "featureId": r.get::<String, _>("feature_id"),
                        "model": r.get::<Value, _>("model"),
                        "versions": r.get::<Value, _>("versions"),
                        "updatedAt": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("updated_at").map(|t| t.to_rfc3339()),
                    })
                })
                .collect();
            Json(json!({ "models": models })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "building-models list failed");
            err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to list building models")
        }
    }
}

pub async fn upsert_building_model(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<BuildingModelBody>,
) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "buildings.manage") {
        return r;
    }
    if body.model.get("featureId").and_then(|v| v.as_str()) != Some(id.as_str()) {
        return err_response(StatusCode::BAD_REQUEST, "body.model with matching featureId required");
    }
    let height_ok = body
        .model
        .get("heightM")
        .and_then(|v| v.as_f64())
        .map(|h| h.is_finite() && h > 0.0)
        .unwrap_or(false);
    if !height_ok {
        return err_response(StatusCode::BAD_REQUEST, "model.heightM must be positive");
    }
    let versions = body.versions.clone().unwrap_or_else(|| json!([]));
    let result = sqlx::query(
        "INSERT INTO building_models (feature_id, model, versions, updated_by, updated_at) \
         VALUES ($1,$2,$3,$4, now()) \
         ON CONFLICT (feature_id) DO UPDATE SET model = EXCLUDED.model, versions = EXCLUDED.versions, \
           updated_by = EXCLUDED.updated_by, updated_at = now()",
    )
    .bind(&id)
    .bind(&body.model)
    .bind(versions)
    .bind(user.id)
    .execute(&pool)
    .await;
    match result {
        Ok(_) => {
            let ver = body.model.get("version").and_then(|v| v.as_i64()).unwrap_or(0);
            audit(&pool, user.id, &user.email, "building-model-save", &format!("{id} v{ver} via Rust API")).await;
            Json(json!({ "saved": id })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "building-model upsert failed");
            err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to save building model")
        }
    }
}

pub async fn delete_building_model(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "buildings.manage") {
        return r;
    }
    match sqlx::query("DELETE FROM building_models WHERE feature_id = $1").bind(&id).execute(&pool).await {
        Ok(_) => {
            audit(&pool, user.id, &user.email, "building-model-delete", &id).await;
            Json(json!({ "deleted": id })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "building-model delete failed");
            err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to delete building model")
        }
    }
}

pub async fn delete_feature(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "mapstudio.access") {
        return r;
    }
    // place_profiles / building_models have no FK to features, so deleting
    // only the feature row would orphan the profile (and, through it, media,
    // ratings, reviews and suggested edits). Clean up in one transaction;
    // place_profiles children cascade.
    let mut tx = match pool.begin().await {
        Ok(tx) => tx,
        Err(e) => {
            tracing::error!(error = %e, "studio delete: begin failed");
            return err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to delete feature");
        }
    };
    let models = sqlx::query("DELETE FROM building_models WHERE feature_id = $1").bind(&id).execute(&mut *tx).await;
    let profile = sqlx::query("DELETE FROM place_profiles WHERE feature_id = $1").bind(&id).execute(&mut *tx).await;
    let feature = sqlx::query("DELETE FROM features WHERE id = $1").bind(&id).execute(&mut *tx).await;
    let outcome = match (models, profile, feature) {
        (Ok(_), Ok(_), Ok(res)) => Ok(res),
        (Err(e), _, _) | (_, Err(e), _) | (_, _, Err(e)) => Err(e),
    };
    match outcome {
        Ok(res) if res.rows_affected() > 0 => {
            if let Err(e) = tx.commit().await {
                tracing::error!(error = %e, "studio delete: commit failed");
                return err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to delete feature");
            }
            audit(&pool, user.id, &user.email, "delete", &id).await;
            Json(json!({ "deleted": id })).into_response()
        }
        Ok(_) => {
            let _ = tx.rollback().await;
            err_response(StatusCode::NOT_FOUND, "feature not found")
        }
        Err(e) => {
            let _ = tx.rollback().await;
            tracing::error!(error = %e, "studio delete failed");
            err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to delete feature")
        }
    }
}

async fn snapshot_all(pool: &PgPool) -> Result<Vec<Value>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT id, kind, geometry, properties, source, osm_way_id, publish_state, updated_at FROM features ORDER BY kind, id",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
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
                "updated_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("updated_at").map(|t| t.to_rfc3339()),
            })
        })
        .collect())
}

pub async fn publish(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Json(body): Json<PublishBody>,
) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "studio.publish") {
        return r;
    }
    let label = body.label.clone().unwrap_or_else(|| "Published".to_string());
    let result = if let Some(ids) = &body.ids {
        if ids.is_empty() {
            sqlx::query("UPDATE features SET publish_state = 'published', updated_at = now() WHERE publish_state = 'draft'").execute(&pool).await
        } else {
            sqlx::query("UPDATE features SET publish_state = 'published', updated_at = now() WHERE id = ANY($1::text[])").bind(ids).execute(&pool).await
        }
    } else {
        sqlx::query("UPDATE features SET publish_state = 'published', updated_at = now() WHERE publish_state = 'draft'").execute(&pool).await
    };
    let published = match result {
        Ok(r) => r.rows_affected() as i64,
        Err(e) => {
            tracing::error!(error = %e, "studio publish update failed");
            return err_response(StatusCode::INTERNAL_SERVER_ERROR, "publish failed");
        }
    };
    let snapshot = match snapshot_all(&pool).await {
        Ok(s) => s,
        Err(e) => {
            tracing::error!(error = %e, "studio publish snapshot failed");
            return err_response(StatusCode::INTERNAL_SERVER_ERROR, "publish snapshot failed");
        }
    };
    let total = snapshot.len() as i64;
    if let Err(e) = sqlx::query("INSERT INTO versions (label, snapshot, author_id) VALUES ($1,$2,$3)")
        .bind(&label)
        .bind(Value::Array(snapshot))
        .bind(user.id)
        .execute(&pool)
        .await
    {
        tracing::error!(error = %e, "version insert failed");
        return err_response(StatusCode::INTERNAL_SERVER_ERROR, "version snapshot failed");
    }
    audit(&pool, user.id, &user.email, "publish", &format!("{label}: {published} feature(s) via Rust API")).await;
    Json(json!({ "published": published, "total": total })).into_response()
}

pub async fn list_versions(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "mapstudio.access") {
        return r;
    }
    match sqlx::query(
        "SELECT id, label, author_id, created_at, jsonb_array_length(snapshot) AS size FROM versions ORDER BY id DESC LIMIT 20",
    )
    .fetch_all(&pool)
    .await
    {
        Ok(rows) => {
            let versions: Vec<Value> = rows
                .iter()
                .map(|r| {
                    json!({
                        "id": r.get::<i32, _>("id"),
                        "label": r.get::<String, _>("label"),
                        "author_id": r.get::<Option<i32>, _>("author_id"),
                        "created_at": r.get::<Option<chrono::DateTime<chrono::Utc>>, _>("created_at").map(|t| t.to_rfc3339()),
                        "size": r.get::<Option<i32>, _>("size"),
                    })
                })
                .collect();
            Json(json!({ "versions": versions })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "versions list failed");
            err_response(StatusCode::INTERNAL_SERVER_ERROR, "failed to list versions")
        }
    }
}

pub async fn rollback(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Json(body): Json<RollbackBody>,
) -> Response {
    let user = match authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "studio.rollback") {
        return r;
    }
    let version = match sqlx::query("SELECT label, snapshot FROM versions WHERE id = $1")
        .bind(body.version_id)
        .fetch_optional(&pool)
        .await
    {
        Ok(Some(v)) => v,
        Ok(None) => return err_response(StatusCode::NOT_FOUND, "version not found"),
        Err(e) => {
            tracing::error!(error = %e, "rollback lookup failed");
            return err_response(StatusCode::INTERNAL_SERVER_ERROR, "rollback failed");
        }
    };
    let label: String = version.get("label");
    let snapshot: Value = version.get("snapshot");
    let items = snapshot.as_array().cloned().unwrap_or_default();
    let mut tx = match pool.begin().await {
        Ok(t) => t,
        Err(e) => {
            tracing::error!(error = %e, "rollback tx begin failed");
            return err_response(StatusCode::INTERNAL_SERVER_ERROR, "rollback failed");
        }
    };
    if let Err(e) = sqlx::query("DELETE FROM features").execute(&mut *tx).await {
        tracing::error!(error = %e, "rollback delete failed");
        return err_response(StatusCode::INTERNAL_SERVER_ERROR, "rollback failed");
    }
    let mut restored = 0i64;
    for item in &items {
        let fid = match item.get("id").and_then(|v| v.as_str()) {
            Some(s) => s.to_string(),
            None => continue,
        };
        let kind = item.get("kind").and_then(|v| v.as_str()).unwrap_or("place").to_string();
        let geom = item.get("geometry").cloned().unwrap_or(Value::Null);
        let props = item.get("properties").cloned().unwrap_or_else(|| json!({}));
        let source = item.get("source").and_then(|v| v.as_str()).unwrap_or("studio").to_string();
        let osm = item.get("osmWayId").and_then(|v| v.as_i64());
        let state = if item.get("publishState").and_then(|v| v.as_str()) == Some("published") {
            "published"
        } else {
            "draft"
        };
        // Validate before restoring; skip invalid snapshot entries rather than aborting.
        let probe = FeatureIn {
            id: fid.clone(),
            kind: kind.clone(),
            geometry: geom.clone(),
            properties: Some(props.clone()),
            source: Some(source.clone()),
            osm_way_id: osm,
        };
        if validate_feature(&probe).is_err() {
            continue;
        }
        if let Err(e) = sqlx::query(
            "INSERT INTO features (id, kind, geometry, properties, source, osm_way_id, publish_state, author_id, updated_at) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now()) \
             ON CONFLICT (id) DO UPDATE SET kind = EXCLUDED.kind, geometry = EXCLUDED.geometry, \
               properties = EXCLUDED.properties, source = EXCLUDED.source, osm_way_id = EXCLUDED.osm_way_id, \
               publish_state = EXCLUDED.publish_state, updated_at = now()",
        )
        .bind(&fid)
        .bind(&kind)
        .bind(&geom)
        .bind(&props)
        .bind(&source)
        .bind(osm)
        .bind(state)
        .bind(user.id)
        .execute(&mut *tx)
        .await
        {
            tracing::error!(error = %e, feature_id = %fid, "rollback insert failed");
            return err_response(StatusCode::INTERNAL_SERVER_ERROR, "rollback failed");
        }
        restored += 1;
    }
    if let Err(e) = tx.commit().await {
        tracing::error!(error = %e, "rollback commit failed");
        return err_response(StatusCode::INTERNAL_SERVER_ERROR, "rollback failed");
    }
    audit(&pool, user.id, &user.email, "rollback", &format!("version {} ({label}) via Rust API", body.version_id)).await;
    Json(json!({ "restored": restored })).into_response()
}

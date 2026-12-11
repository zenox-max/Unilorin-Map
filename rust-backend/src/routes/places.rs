//! Places read API — contract-identical to the Node backend's
//! `GET /api/public/features` feed, plus bbox search and single-place fetch.
//! Read-only for now: writes stay on the Node API until parity phases land.

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::IntoResponse,
    Json,
};
use serde::Deserialize;
use serde_json::{json, Map, Value};
use sqlx::{PgPool, Row};

#[derive(Deserialize, Default)]
pub struct PlacesQuery {
    /// "minLng,minLat,maxLng,maxLat"
    pub bbox: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    /// Optional kind filter: place|building|road|path
    pub kind: Option<String>,
}

fn feature_json(id: &str, kind: &str, geometry: &Value, properties: &Value, source: Option<&str>) -> Value {
    let mut props = match properties {
        Value::Object(m) => m.clone(),
        _ => Map::new(),
    };
    props.insert("kind".to_string(), Value::String(kind.to_string()));
    if let Some(s) = source {
        props.entry("source".to_string()).or_insert_with(|| Value::String(s.to_string()));
    }
    json!({
        "type": "Feature",
        "id": id,
        "properties": Value::Object(props),
        "geometry": geometry,
    })
}

pub async fn public_features(State(pool): State<PgPool>) -> impl IntoResponse {
    let rows = match sqlx::query(
        "SELECT id, kind, geometry, properties, source FROM features WHERE publish_state = 'published' ORDER BY kind, id",
    )
    .fetch_all(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "public features query failed");
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "internal server error" })),
            )
                .into_response()
        }
    };
    let features: Vec<Value> = rows
        .iter()
        .map(|r| {
            feature_json(
                &r.get::<String, _>("id"),
                &r.get::<String, _>("kind"),
                &r.get::<Value, _>("geometry"),
                &r.get::<Value, _>("properties"),
                r.get::<Option<String>, _>("source").as_deref(),
            )
        })
        .collect();
    Json(json!({ "type": "FeatureCollection", "features": features })).into_response()
}

fn parse_bbox(raw: &str) -> Result<(f64, f64, f64, f64), String> {
    let parts: Vec<f64> = raw
        .split(',')
        .map(|s| s.trim().parse::<f64>())
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "bbox must be four comma-separated numbers")?;
    if parts.len() != 4 {
        return Err("bbox must be minLng,minLat,maxLng,maxLat".into());
    }
    let (min_lng, min_lat, max_lng, max_lat) = (parts[0], parts[1], parts[2], parts[3]);
    if !(-180.0..=180.0).contains(&min_lng) || !(-180.0..=180.0).contains(&max_lng) || min_lng > max_lng {
        return Err("bbox longitudes out of range/order".into());
    }
    if !(-90.0..=90.0).contains(&min_lat) || !(-90.0..=90.0).contains(&max_lat) || min_lat > max_lat {
        return Err("bbox latitudes out of range/order".into());
    }
    Ok((min_lng, min_lat, max_lng, max_lat))
}

pub async fn list_places(State(pool): State<PgPool>, Query(q): Query<PlacesQuery>) -> impl IntoResponse {
    let limit = q.limit.unwrap_or(200).clamp(1, 1000);
    let offset = q.offset.unwrap_or(0).max(0);
    let bbox = match &q.bbox {
        Some(raw) => match parse_bbox(raw) {
            Ok(b) => Some(b),
            Err(e) => return (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
        },
        None => None,
    };
    let kind_filter = match &q.kind {
        Some(k) if ["place", "building", "road", "path"].contains(&k.as_str()) => Some(k.clone()),
        Some(_) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": "kind must be place|building|road|path" }))).into_response();
        }
        None => None,
    };
    let result = if let Some((min_lng, min_lat, max_lng, max_lat)) = bbox {
        // Real PostGIS spatial filter (SRID 4326 envelope vs stored GeoJSON).
        sqlx::query(
            "SELECT id, kind, geometry, properties, source FROM features \
             WHERE publish_state = 'published' \
             AND ST_Intersects(ST_SetSRID(ST_GeomFromGeoJSON(geometry::text), 4326), ST_MakeEnvelope($1,$2,$3,$4,4326)) \
             AND ($7::text IS NULL OR kind = $7) \
             ORDER BY kind, id LIMIT $5 OFFSET $6",
        )
        .bind(min_lng)
        .bind(min_lat)
        .bind(max_lng)
        .bind(max_lat)
        .bind(limit)
        .bind(offset)
        .bind(kind_filter)
        .fetch_all(&pool)
        .await
    } else {
        sqlx::query(
            "SELECT id, kind, geometry, properties, source FROM features \
             WHERE publish_state = 'published' AND ($3::text IS NULL OR kind = $3) \
             ORDER BY kind, id LIMIT $1 OFFSET $2",
        )
        .bind(limit)
        .bind(offset)
        .bind(kind_filter)
        .fetch_all(&pool)
        .await
    };
    match result {
        Ok(rows) => {
            let features: Vec<Value> = rows
                .iter()
                .map(|r| {
                    feature_json(
                        &r.get::<String, _>("id"),
                        &r.get::<String, _>("kind"),
                        &r.get::<Value, _>("geometry"),
                        &r.get::<Value, _>("properties"),
                        r.get::<Option<String>, _>("source").as_deref(),
                    )
                })
                .collect();
            Json(json!({ "type": "FeatureCollection", "features": features, "count": features.len(), "limit": limit, "offset": offset })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "places query failed");
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "internal server error" }))).into_response()
        }
    }
}

pub async fn get_place(State(pool): State<PgPool>, Path(id): Path<String>) -> impl IntoResponse {
    let row = sqlx::query(
        "SELECT id, kind, geometry, properties, source FROM features WHERE id = $1 AND publish_state = 'published'",
    )
    .bind(&id)
    .fetch_optional(&pool)
    .await;
    match row {
        Ok(Some(r)) => Json(feature_json(
            &r.get::<String, _>("id"),
            &r.get::<String, _>("kind"),
            &r.get::<Value, _>("geometry"),
            &r.get::<Value, _>("properties"),
            r.get::<Option<String>, _>("source").as_deref(),
        ))
        .into_response(),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": "place not found" }))).into_response(),
        Err(e) => {
            tracing::error!(error = %e, "place lookup failed");
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "internal server error" }))).into_response()
        }
    }
}

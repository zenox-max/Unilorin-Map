//! Elevation proxy (Phase 10 gap-fill): the public OpenTopoData instance
//! sends no CORS headers, so browsers cannot call it directly. This proxies
//! an OpenTopoData-compatible upstream (ELEVATION_URL), throttled to ~1 req/s
//! upstream and cached per rounded coordinate — mirroring Node exactly.

use axum::{
    extract::{ConnectInfo, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

fn elevation_upstream() -> String {
    std::env::var("ELEVATION_URL")
        .ok()
        .map(|v| v.trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "https://api.opentopodata.org/v1/srtm90m".to_string())
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(reqwest::Client::new)
}

/// Per-IP fixed-window limiter (mirrors Node's rateHit for the proxy).
fn ip_rate_hit(ip: &str, max: u32, window_secs: i64) -> bool {
    static WINDOWS: OnceLock<Mutex<HashMap<String, (u32, i64)>>> = OnceLock::new();
    let map = WINDOWS.get_or_init(|| Mutex::new(HashMap::new()));
    let now = chrono::Utc::now().timestamp();
    let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
    let entry = guard.entry(ip.to_string()).or_insert((0, now + window_secs));
    if now > entry.1 {
        *entry = (0, now + window_secs);
    }
    entry.0 += 1;
    entry.0 <= max
}

fn cache() -> &'static Mutex<HashMap<String, (f64, Instant)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (f64, Instant)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Serializes upstream fetches (~1 req/s courtesy throttle, like Node's chain).
fn fetch_gate() -> &'static tokio::sync::Mutex<Instant> {
    static GATE: OnceLock<tokio::sync::Mutex<Instant>> = OnceLock::new();
    GATE.get_or_init(|| tokio::sync::Mutex::new(Instant::now() - Duration::from_secs(3600)))
}

#[derive(Deserialize)]
pub struct ElevationQuery {
    // Strings parsed manually so bad input yields Node's JSON 400 shape
    // instead of axum's plain-text query rejection.
    pub lat: Option<String>,
    pub lng: Option<String>,
}

pub async fn elevation(ConnectInfo(addr): ConnectInfo<SocketAddr>, Query(q): Query<ElevationQuery>) -> Response {
    let parsed = (q.lat.as_deref(), q.lng.as_deref());
    let parsed = match parsed {
        (Some(a), Some(b)) => (a.trim().parse::<f64>().ok(), b.trim().parse::<f64>().ok()),
        _ => (None, None),
    };
    let (lat, lng) = match parsed {
        (Some(lat), Some(lng))
            if lat.is_finite() && lng.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lng) =>
        {
            (lat, lng)
        }
        _ => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "elevation": null, "error": "valid lat/lng required" })),
            )
                .into_response()
        }
    };
    let ip = addr.ip().to_string();
    if !ip_rate_hit(&ip, 120, 60) {
        return (
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "elevation": null, "error": "rate limited — try again shortly" })),
        )
            .into_response();
    }
    let key = format!("{lat:.4},{lng:.4}");
    if let Some((elev, at)) = cache().lock().unwrap_or_else(|p| p.into_inner()).get(&key).copied() {
        if at.elapsed() < Duration::from_secs(30 * 24 * 60 * 60) {
            return Json(json!({ "elevation": elev, "cached": true })).into_response();
        }
    }
    let result = fetch_upstream(lat, lng, &key).await;
    match result {
        Ok(elev) => Json(json!({ "elevation": elev, "cached": false })).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({
                "elevation": null,
                "error": format!("elevation unavailable ({})", e.chars().take(120).collect::<String>())
            })),
        )
            .into_response(),
    }
}

async fn fetch_upstream(lat: f64, lng: f64, key: &str) -> Result<f64, String> {
    let mut last = fetch_gate().lock().await;
    let wait = Duration::from_millis(1100).saturating_sub(last.elapsed());
    if wait > Duration::ZERO {
        tokio::time::sleep(wait).await;
    }
    *last = Instant::now();
    let locations = url::form_urlencoded::byte_serialize(format!("{lat},{lng}").as_bytes()).collect::<String>();
    let url = format!("{}?locations={}", elevation_upstream(), locations);
    let res = http()
        .get(&url)
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("upstream HTTP {}", res.status()));
    }
    let data: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
    let elev = data
        .get("results")
        .and_then(|r| r.as_array())
        .and_then(|a| a.first())
        .and_then(|r| r.get("elevation"))
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .ok_or_else(|| "upstream returned no elevation".to_string())?;
    {
        let mut guard = cache().lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(key.to_string(), (elev, Instant::now()));
        if guard.len() > 500 {
            let mut entries: Vec<(String, Instant)> = guard.iter().map(|(k, (_, at))| (k.clone(), *at)).collect();
            entries.sort_by_key(|(_, at)| *at);
            for (k, _) in entries.into_iter().take(100) {
                guard.remove(&k);
            }
        }
    }
    Ok(elev)
}

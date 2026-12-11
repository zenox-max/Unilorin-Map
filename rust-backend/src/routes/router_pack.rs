//! Phase 9: router rebuild pack — the PowerShell rebuild script and the
//! OSM extract endpoint. The extract fetches the campus bbox from the OSM
//! API, removes ways replaced by published Studio roads/paths, then appends
//! the published network with stable node matching (nearest OSM node within
//! 15 m, otherwise a fresh negative-id node) — mirroring Node's semantics.

use axum::{
    extract::State,
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::{json, Value};
use sqlx::{PgPool, Row};
use std::collections::HashSet;
use std::sync::OnceLock;

use crate::rbac::require_permission;

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

const OSM_BBOX: &str = "4.63,8.45,4.71,8.52";

const REBUILD_SCRIPT: &str = concat!(
    "# UNILORIN Maps — rebuild local OSRM routers from ilorin-studio.osm\n",
    "# Place this script and ilorin-studio.osm in the same folder, then run it in PowerShell.\n",
    "$ErrorActionPreference = 'Stop'\n",
    "$src = Join-Path $PSScriptRoot 'ilorin-studio.osm'\n",
    "$data = Join-Path $env:USERPROFILE 'osrm-data'\n",
    "Copy-Item -Force $src (Join-Path $data 'foot\\ilorin.osm')\n",
    "Copy-Item -Force $src (Join-Path $data 'car\\ilorin.osm')\n",
    "docker rm -f osrm-foot osrm-car 2>$null | Out-Null\n",
    "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-extract -p /opt/foot.lua /data/ilorin.osm\n",
    "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-partition /data/ilorin.osrm\n",
    "docker run --rm -t -v \"${data}/foot:/data\" osrm/osrm-backend osrm-customize /data/ilorin.osrm\n",
    "docker run -d --restart unless-stopped --name osrm-foot -p 5001:5000 -v \"${data}/foot:/data\" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm\n",
    "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-extract -p /opt/car.lua /data/ilorin.osm\n",
    "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-partition /data/ilorin.osrm\n",
    "docker run --rm -t -v \"${data}/car:/data\" osrm/osrm-backend osrm-customize /data/ilorin.osrm\n",
    "docker run -d --restart unless-stopped --name osrm-car -p 5000:5000 -v \"${data}/car:/data\" osrm/osrm-backend osrm-routed --algorithm=MLD /data/ilorin.osrm\n",
    "Write-Host 'Routers rebuilt. Test: curl.exe \"http://localhost:5001/route/v1/foot/4.6718,8.4799;4.672456,8.483268?overview=false\"'\n",
    "\n",
);

async fn studio_user(pool: &PgPool, headers: &HeaderMap) -> Result<(), Response> {
    let user = crate::auth::authenticate_db(pool, headers).await?;
    require_permission(&user, "mapstudio.access")?;
    Ok(())
}

pub async fn rebuild_script(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    if let Err(r) = studio_user(&pool, &headers).await {
        return r;
    }
    (
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8".to_string()),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"rebuild-router.ps1\"".to_string()),
        ],
        REBUILD_SCRIPT,
    )
        .into_response()
}

fn haversine_m(a: (f64, f64), b: (f64, f64)) -> f64 {
    let to_rad = |d: f64| d * std::f64::consts::PI / 180.0;
    let dlat = to_rad(b.1 - a.1);
    let dlng = to_rad(b.0 - a.0);
    let h = (dlat / 2.0).sin().powi(2) + to_rad(a.1).cos() * to_rad(b.1).cos() * (dlng / 2.0).sin().powi(2);
    6371000.0 * 2.0 * h.sqrt().atan2((1.0 - h).sqrt())
}

fn collect_coords(v: &Value, out: &mut Vec<(f64, f64)>) {
    match v {
        Value::Array(a) => {
            if a.len() >= 2 && a[0].is_number() && a[1].is_number() {
                out.push((a[0].as_f64().unwrap_or(0.0), a[1].as_f64().unwrap_or(0.0)));
            } else {
                for x in a {
                    collect_coords(x, out);
                }
            }
        }
        _ => {}
    }
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

fn attr(tag: &str, name: &str) -> Option<String> {
    let needle = format!("{name}=\"");
    let start = tag.find(&needle)? + needle.len();
    let rest = &tag[start..];
    let end = rest.find('"')?;
    Some(rest[..end].to_string())
}

/// Scan OSM `<node ... />` elements: (id, lat, lon).
fn parse_nodes(xml: &str) -> Vec<(String, f64, f64)> {
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(rel) = xml[i..].find("<node") {
        let start = i + rel;
        let after = &xml[start + 5..];
        // must be followed by space or '/'
        if !after.starts_with(' ') && !after.starts_with('\t') && !after.starts_with('/') {
            i = start + 5;
            continue;
        }
        let Some(end_rel) = xml[start..].find('>') else { break };
        let tag = &xml[start..start + end_rel];
        if let (Some(id), Some(lat), Some(lon)) = (attr(tag, "id"), attr(tag, "lat"), attr(tag, "lon")) {
            if let (Ok(lat), Ok(lon)) = (lat.parse::<f64>(), lon.parse::<f64>()) {
                out.push((id, lat, lon));
            }
        }
        i = start + end_rel + 1;
    }
    out
}

/// Remove `<way id="X">...</way>` blocks whose id is in `remove`.
fn strip_ways(xml: &str, remove: &HashSet<String>) -> String {
    if remove.is_empty() {
        return xml.to_string();
    }
    let mut out = String::with_capacity(xml.len());
    let mut i = 0;
    loop {
        match xml[i..].find("<way") {
            None => {
                out.push_str(&xml[i..]);
                break;
            }
            Some(rel) => {
                let start = i + rel;
                let after = &xml[start + 4..];
                if !after.starts_with(' ') && !after.starts_with('\t') && !after.starts_with('>') {
                    out.push_str(&xml[i..start + 4]);
                    i = start + 4;
                    continue;
                }
                let Some(gt) = xml[start..].find('>') else {
                    out.push_str(&xml[i..]);
                    break;
                };
                let open_tag = &xml[start..start + gt];
                let id = attr(open_tag, "id").unwrap_or_default();
                let self_closing = open_tag.ends_with('/');
                let block_end = if self_closing {
                    start + gt + 1
                } else {
                    match xml[start..].find("</way>") {
                        Some(cr) => start + cr + "</way>".len(),
                        None => {
                            out.push_str(&xml[i..]);
                            break;
                        }
                    }
                };
                if remove.contains(&id) {
                    out.push_str(&xml[i..start]);
                } else {
                    out.push_str(&xml[i..block_end]);
                }
                i = block_end;
            }
        }
    }
    out
}

fn tag_value(props: &Value, key: &str) -> Option<String> {
    match props.get(key) {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(Value::Bool(true)) => Some("true".into()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(reqwest::Client::new)
}

pub async fn extract(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    if let Err(r) = studio_user(&pool, &headers).await {
        return r;
    }
    let upstream_url = format!("https://api.openstreetmap.org/api/0.6/map?bbox={OSM_BBOX}");
    let xml = match http().get(&upstream_url).send().await {
        Ok(res) => {
            if !res.status().is_success() {
                return err(StatusCode::BAD_GATEWAY, format!("OSM API: HTTP {}", res.status()));
            }
            match res.text().await {
                Ok(t) => t,
                Err(e) => return err(StatusCode::BAD_GATEWAY, format!("OSM API: {e}")),
            }
        }
        Err(e) => return err(StatusCode::BAD_GATEWAY, format!("OSM API: {e}")),
    };
    if !xml.contains("<osm") {
        return err(StatusCode::BAD_GATEWAY, "OSM returned no data");
    }

    let rows = match sqlx::query(
        "SELECT id, kind, geometry, properties, osm_way_id FROM features WHERE kind IN ('road','path') AND publish_state = 'published' ORDER BY id",
    )
    .fetch_all(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "router extract features query failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let remove_way_ids: HashSet<String> = rows
        .iter()
        .filter_map(|r| r.try_get::<Option<i64>, _>("osm_way_id").unwrap_or(None))
        .map(|n| n.to_string())
        .collect();

    let mut nodes: Vec<(String, f64, f64)> = parse_nodes(&xml);
    let mut next_id: i64 = -100001;
    let mut new_nodes_xml = String::new();
    let mut new_ways_xml = String::new();

    for r in &rows {
        let kind: String = r.get("kind");
        let geometry: Value = r.get("geometry");
        let coords_val = geometry.get("coordinates").cloned().unwrap_or(Value::Null);
        let mut coords: Vec<(f64, f64)> = Vec::new();
        collect_coords(&coords_val, &mut coords);
        if coords.len() < 2 {
            continue;
        }
        let props: Value = r.get("properties");
        let mut nd_refs: Vec<String> = Vec::new();
        for pt in &coords {
            // nearest existing node within 15 m wins; else synthesize one
            let mut best: Option<(String, f64)> = None;
            for (nid, lat, lon) in &nodes {
                let d = haversine_m(*pt, (*lon, *lat));
                if d <= 15.0 && best.as_ref().map(|(_, bd)| d < *bd).unwrap_or(true) {
                    best = Some((nid.clone(), d));
                }
            }
            let nid = match best {
                Some((id, _)) => id,
                None => {
                    let id = next_id.to_string();
                    next_id -= 1;
                    new_nodes_xml.push_str(&format!(
                        "<node id=\"{}\" lat=\"{:.7}\" lon=\"{:.7}\"/>\n",
                        id, pt.1, pt.0
                    ));
                    nodes.push((id.clone(), pt.1, pt.0));
                    id
                }
            };
            nd_refs.push(nid);
        }
        let road_type = props.get("road_type").and_then(|v| v.as_str()).unwrap_or("");
        let highway = if kind == "path" {
            if ["footway", "path", "pedestrian", "steps", "corridor", "crossing"].contains(&road_type) {
                road_type.to_string()
            } else {
                "footway".to_string()
            }
        } else if !road_type.is_empty() {
            road_type.to_string()
        } else {
            "residential".to_string()
        };
        let mut tags: Vec<(String, String)> = Vec::new();
        let mut push_tag = |k: &str, v: Option<String>| {
            if let Some(v) = v.filter(|s| !s.is_empty()) {
                tags.push((k.to_string(), v));
            }
        };
        push_tag("name", tag_value(&props, "name"));
        push_tag("highway", Some(highway));
        push_tag("surface", tag_value(&props, "surface"));
        push_tag("oneway", tag_value(&props, "oneway"));
        push_tag(
            "foot",
            tag_value(&props, "pedestrian").or_else(|| if kind == "path" { Some("yes".into()) } else { None }),
        );
        push_tag(
            "motor_vehicle",
            tag_value(&props, "vehicle").or_else(|| Some(if kind == "road" { "yes" } else { "no" }.into())),
        );
        let way_id = next_id;
        next_id -= 1;
        let mut way = format!("<way id=\"{way_id}\">\n");
        for nd in &nd_refs {
            way.push_str(&format!("<nd ref=\"{nd}\"/>\n"));
        }
        for (k, v) in &tags {
            way.push_str(&format!("<tag k=\"{}\" v=\"{}\"/>\n", xml_escape(k), xml_escape(v)));
        }
        way.push_str("</way>\n");
        new_ways_xml.push_str(&way);
    }

    let stripped = strip_ways(&xml, &remove_way_ids);
    let insertion = format!("{new_nodes_xml}{new_ways_xml}");
    let body = match stripped.rfind("</osm>") {
        Some(pos) => format!("{}{}{}", &stripped[..pos], insertion, &stripped[pos..]),
        None => format!("{stripped}{insertion}"),
    };
    (
        [
            (header::CONTENT_TYPE, "application/xml; charset=utf-8".to_string()),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"ilorin-studio.osm\"".to_string()),
        ],
        body,
    )
        .into_response()
}

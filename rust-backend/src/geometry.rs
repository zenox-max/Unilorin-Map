//! Spatial processing built on the `geo` crate.
//! Coordinates are always WGS84 lon/lat (GeoJSON order) — projected and
//! geographic coordinates are never mixed here.

use geo::{BoundingRect, Centroid, Coord, Geometry, LineString, MultiLineString, MultiPolygon, Point, Polygon};
use serde_json::Value;

fn coord(v: &Value) -> Option<Coord<f64>> {
    let arr = v.as_array()?;
    if arr.len() < 2 {
        return None;
    }
    Some(Coord {
        x: arr[0].as_f64()?,
        y: arr[1].as_f64()?,
    })
}

fn coord_seq(v: &Value) -> Option<Vec<Coord<f64>>> {
    let arr = v.as_array()?;
    arr.iter().map(coord).collect()
}

fn in_range(c: &Coord<f64>) -> bool {
    c.x >= -180.0 && c.x <= 180.0 && c.y >= -90.0 && c.y <= 90.0
}

fn collect_coords(v: &Value, out: &mut Vec<Coord<f64>>) {
    if let Some(c) = coord(v) {
        out.push(c);
    } else if let Some(arr) = v.as_array() {
        for x in arr {
            collect_coords(x, out);
        }
    }
}

/// Convert a GeoJSON geometry (serde_json::Value) into a `geo` Geometry.
pub fn to_geo_geometry(geom: &Value) -> Option<Geometry<f64>> {
    let ty = geom.get("type")?.as_str()?;
    let coords = geom.get("coordinates")?;
    match ty {
        "Point" => coord(coords).map(|c| Geometry::Point(Point(c))),
        "MultiPoint" => {
            let pts: Vec<Coord<f64>> = coords.as_array()?.iter().filter_map(coord).collect();
            Some(Geometry::MultiPoint(pts.into_iter().map(Point).collect()))
        }
        "LineString" => coord_seq(coords).map(|cs| Geometry::LineString(LineString(cs))),
        "MultiLineString" => {
            let lines: Vec<LineString<f64>> = coords
                .as_array()?
                .iter()
                .filter_map(coord_seq)
                .map(LineString)
                .collect();
            Some(Geometry::MultiLineString(MultiLineString(lines)))
        }
        "Polygon" => {
            let rings: Vec<Vec<Coord<f64>>> = coords
                .as_array()?
                .iter()
                .filter_map(coord_seq)
                .collect();
            if rings.is_empty() {
                return None;
            }
            let exterior = LineString(rings[0].clone());
            let interiors: Vec<LineString<f64>> = rings[1..].iter().map(|r| LineString(r.clone())).collect();
            Some(Geometry::Polygon(Polygon::new(exterior, interiors)))
        }
        "MultiPolygon" => {
            let polys: Vec<Polygon<f64>> = coords
                .as_array()?
                .iter()
                .filter_map(|poly| {
                    let rings: Vec<Vec<Coord<f64>>> = poly.as_array()?.iter().filter_map(coord_seq).collect();
                    if rings.is_empty() {
                        return None;
                    }
                    let exterior = LineString(rings[0].clone());
                    let interiors: Vec<LineString<f64>> = rings[1..].iter().map(|r| LineString(r.clone())).collect();
                    Some(Polygon::new(exterior, interiors))
                })
                .collect();
            Some(Geometry::MultiPolygon(MultiPolygon(polys)))
        }
        _ => None,
    }
}

/// Validate a GeoJSON geometry value. Returns Err(message) on any problem.
pub fn validate_geometry(geom: &Value) -> Result<(), String> {
    let ty = geom
        .get("type")
        .and_then(|v| v.as_str())
        .ok_or("geometry.type is required")?;
    let coords = geom
        .get("coordinates")
        .ok_or("geometry.coordinates is required")?;
    let mut all: Vec<Coord<f64>> = Vec::new();
    collect_coords(coords, &mut all);
    if all.is_empty() {
        return Err("geometry has no coordinates".into());
    }
    if all.iter().any(|c| !in_range(c)) {
        return Err("coordinate out of range (lon -180..180, lat -90..90)".into());
    }
    match ty {
        "Point" => {
            if coord(coords).is_none() {
                return Err("point coordinates must be [lng, lat] numbers".into());
            }
        }
        "LineString" | "MultiLineString" => {
            let lines: Vec<&Value> = if ty == "LineString" {
                vec![coords]
            } else {
                coords.as_array().map(|a| a.iter().collect()).unwrap_or_default()
            };
            for line in lines {
                let pts = coord_seq(line).ok_or("line coordinates must be [lng, lat] pairs")?;
                if pts.len() < 2 {
                    return Err("line needs at least 2 points".into());
                }
            }
        }
        "Polygon" | "MultiPolygon" => {
            let polys: Vec<&Value> = if ty == "Polygon" {
                vec![coords]
            } else {
                coords.as_array().map(|a| a.iter().collect()).unwrap_or_default()
            };
            for poly in polys {
                let rings = poly.as_array().ok_or("polygon coordinates must be rings")?;
                if rings.is_empty() {
                    return Err("polygon needs at least one ring".into());
                }
                for ring in rings {
                    let pts = coord_seq(ring).ok_or("ring coordinates must be [lng, lat] pairs")?;
                    if pts.len() < 4 {
                        return Err("polygon ring needs at least 4 positions (closed)".into());
                    }
                    if pts.first() != pts.last() {
                        return Err("polygon ring is not closed".into());
                    }
                }
            }
        }
        "MultiPoint" => {}
        other => return Err(format!("unsupported geometry type {other}")),
    }
    Ok(())
}

/// Geographic centroid (lng, lat) of a geometry, via the `geo` crate.
pub fn centroid(geom: &Value) -> Option<(f64, f64)> {
    let g = to_geo_geometry(geom)?;
    let c = g.centroid()?;
    Some((c.x(), c.y()))
}

/// Bounding box (min_lng, min_lat, max_lng, max_lat) of a geometry.
pub fn bounding_box(geom: &Value) -> Option<(f64, f64, f64, f64)> {
    let g = to_geo_geometry(geom)?;
    let r = g.bounding_rect()?;
    Some((r.min().x, r.min().y, r.max().x, r.max().y))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn valid_point_passes() {
        assert!(validate_geometry(&json!({"type":"Point","coordinates":[4.67,8.48]})).is_ok());
    }

    #[test]
    fn out_of_range_lat_fails() {
        assert!(validate_geometry(&json!({"type":"Point","coordinates":[4.67,91.0]})).is_err());
    }

    #[test]
    fn unclosed_polygon_fails() {
        let g = json!({"type":"Polygon","coordinates":[[[0.0,0.0],[1.0,0.0],[1.0,1.0],[0.0,1.0]]]});
        assert!(validate_geometry(&g).is_err());
    }

    #[test]
    fn closed_polygon_passes_and_centroid_is_center() {
        let g = json!({"type":"Polygon","coordinates":[[[0.0,0.0],[2.0,0.0],[2.0,2.0],[0.0,2.0],[0.0,0.0]]]});
        assert!(validate_geometry(&g).is_ok());
        let (x, y) = centroid(&g).expect("centroid");
        assert!((x - 1.0).abs() < 1e-9 && (y - 1.0).abs() < 1e-9);
    }

    #[test]
    fn short_line_fails() {
        assert!(validate_geometry(&json!({"type":"LineString","coordinates":[[4.67,8.48]]})).is_err());
    }

    #[test]
    fn bbox_of_line() {
        let g = json!({"type":"LineString","coordinates":[[4.0,8.0],[5.0,9.0]]});
        assert_eq!(bounding_box(&g), Some((4.0, 8.0, 5.0, 9.0)));
    }

    // --- Corpus cases shaped like the real campus datasets (Phase 4) ---
    // Simplified outlines of real features: a places.geojson building
    // footprint, a two-part hostel MultiPolygon, a studio footpath
    // LineString, and survey Points. Expected verdicts for Node/PostGIS
    // are tabulated in docs/architecture/GEOMETRY_PARITY.md.

    #[test]
    fn corpus_building_footprint_passes() {
        // Simplified University Library-style footprint ring.
        let g = json!({"type":"Polygon","coordinates":[[[4.6733,8.4825],[4.6740,8.4826],[4.6741,8.4832],[4.6734,8.4831],[4.6733,8.4825]]]});
        assert!(validate_geometry(&g).is_ok());
        let (x, y) = centroid(&g).expect("centroid");
        assert!(x > 4.673 && x < 4.674 && y > 8.482 && y < 8.483);
    }

    #[test]
    fn corpus_multipolygon_hostel_passes() {
        let g = json!({"type":"MultiPolygon","coordinates":[
            [[[4.6699,8.4811],[4.6703,8.4812],[4.6703,8.4815],[4.6699,8.4814],[4.6699,8.4811]]],
            [[[4.6705,8.4816],[4.6709,8.4817],[4.6709,8.4820],[4.6705,8.4819],[4.6705,8.4816]]]
        ]});
        assert!(validate_geometry(&g).is_ok());
        assert!(to_geo_geometry(&g).is_some());
    }

    #[test]
    fn corpus_studio_path_linestring_passes() {
        let g = json!({"type":"LineString","coordinates":[[4.6645,8.4792],[4.6651,8.4779],[4.6661,8.4768],[4.6672,8.4752]]});
        assert!(validate_geometry(&g).is_ok());
        assert_eq!(bounding_box(&g).map(|b| (b.0, b.2)), Some((4.6645, 4.6672)));
    }

    #[test]
    fn corpus_survey_point_passes() {
        let g = json!({"type":"Point","coordinates":[4.6718,8.4799]});
        assert!(validate_geometry(&g).is_ok());
        assert_eq!(centroid(&g), Some((4.6718, 8.4799)));
    }

    #[test]
    fn corpus_multipoint_accepted_extends_node() {
        // Node's validateFeature rejects MultiPoint/MultiLineString today;
        // Rust accepts them (documented intentional divergence).
        let g = json!({"type":"MultiPoint","coordinates":[[4.67,8.48],[4.68,8.49]]});
        assert!(validate_geometry(&g).is_ok());
        let l = json!({"type":"MultiLineString","coordinates":[[[4.67,8.48],[4.68,8.49]],[[4.66,8.47],[4.665,8.475]]]});
        assert!(validate_geometry(&l).is_ok());
    }

    #[test]
    fn corpus_geometry_collection_rejected_like_node() {
        let g = json!({"type":"GeometryCollection","geometries":[{"type":"Point","coordinates":[4.67,8.48]}]});
        assert!(validate_geometry(&g).is_err());
    }

    #[test]
    fn corpus_unclosed_interior_ring_fails() {
        let g = json!({"type":"Polygon","coordinates":[
            [[0.0,0.0],[4.0,0.0],[4.0,4.0],[0.0,4.0],[0.0,0.0]],
            [[1.0,1.0],[2.0,1.0],[2.0,2.0],[1.0,2.0]]
        ]});
        assert!(validate_geometry(&g).is_err());
    }

    #[test]
    fn corpus_longitude_out_of_range_fails() {
        let g = json!({"type":"Point","coordinates":[184.67,8.48]});
        assert!(validate_geometry(&g).is_err());
    }
}

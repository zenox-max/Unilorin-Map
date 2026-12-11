//! Phase 8c media upload: multipart `file`/`thumbnail` fields, magic-byte
//! type detection (never trust the client MIME), size limits (15 MB images,
//! 100 MB videos — env-overridable like Node), files written to the shared
//! MEDIA_DIR volume so Node and Rust serve the same bytes. Uploads land as
//! `pending` media for moderation.

use axum::{
    extract::{Multipart, Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use serde_json::json;
use sqlx::{PgPool, Row};
use std::collections::HashMap;

use crate::auth::authenticate;
use crate::routes::community::{clean_text, ensure_profile, rate_hit};
use crate::routes::profile::media_view;

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}

fn media_dir() -> std::path::PathBuf {
    std::env::var("MEDIA_DIR").unwrap_or_else(|_| "/app/media".to_string()).into()
}

fn max_image_bytes() -> usize {
    let mb: f64 = std::env::var("MEDIA_MAX_IMAGE_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(15.0);
    (mb.max(1.0) * 1024.0 * 1024.0) as usize
}
fn max_video_bytes() -> usize {
    let mb: f64 = std::env::var("MEDIA_MAX_VIDEO_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(100.0);
    (mb.max(1.0) * 1024.0 * 1024.0) as usize
}

struct Detected {
    kind: &'static str,
    mime: &'static str,
    ext: &'static str,
}

/// Magic-byte sniffing, mirroring Node's `detectMedia`.
fn detect(bytes: &[u8]) -> Option<Detected> {
    let is = |sig: &[u8], off: usize| bytes.len() >= off + sig.len() && &bytes[off..off + sig.len()] == sig;
    let ascii = |off: usize, s: &str| bytes.len() >= off + s.len() && &bytes[off..off + s.len()] == s.as_bytes();
    if is(&[0xff, 0xd8, 0xff], 0) {
        return Some(Detected { kind: "image", mime: "image/jpeg", ext: ".jpg" });
    }
    if is(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0) {
        return Some(Detected { kind: "image", mime: "image/png", ext: ".png" });
    }
    if ascii(0, "RIFF") && ascii(8, "WEBP") {
        return Some(Detected { kind: "image", mime: "image/webp", ext: ".webp" });
    }
    if ascii(0, "GIF87a") || ascii(0, "GIF89a") {
        return Some(Detected { kind: "image", mime: "image/gif", ext: ".gif" });
    }
    if ascii(4, "ftyp") {
        let brand = String::from_utf8_lossy(bytes.get(8..12).unwrap_or(&[]));
        return if brand.trim() == "qt" {
            Some(Detected { kind: "video", mime: "video/quicktime", ext: ".mov" })
        } else {
            Some(Detected { kind: "video", mime: "video/mp4", ext: ".mp4" })
        };
    }
    if is(&[0x1a, 0x45, 0xdf, 0xa3], 0) {
        return Some(Detected { kind: "video", mime: "video/webm", ext: ".webm" });
    }
    None
}

fn num_field(fields: &HashMap<String, String>, key: &str) -> Option<f64> {
    fields.get(key).and_then(|v| v.trim().parse::<f64>().ok()).filter(|n| n.is_finite())
}

pub async fn upload_media(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path(feature_id): Path<String>,
    mut multipart: Multipart,
) -> Response {
    let claims = match authenticate(&headers) {
        Ok(c) => c,
        Err(r) => return r,
    };
    if !rate_hit("media-upload", claims.sub, 30, 3600) {
        return err(StatusCode::TOO_MANY_REQUESTS, "upload limit reached for this hour — please try again later");
    }

    let mut file: Option<(Vec<u8>, String)> = None;
    let mut thumb: Option<Vec<u8>> = None;
    let mut fields: HashMap<String, String> = HashMap::new();
    loop {
        match multipart.next_field().await {
            Ok(Some(field)) => {
                let name = field.name().unwrap_or("").to_string();
                match name.as_str() {
                    "file" => {
                        let filename = field.file_name().unwrap_or("").to_string();
                        match field.bytes().await {
                            Ok(b) => file = Some((b.to_vec(), filename)),
                            Err(e) => return err(StatusCode::BAD_REQUEST, format!("could not read uploaded file: {e}")),
                        }
                    }
                    "thumbnail" => match field.bytes().await {
                        Ok(b) => thumb = Some(b.to_vec()),
                        Err(e) => return err(StatusCode::BAD_REQUEST, format!("could not read thumbnail: {e}")),
                    },
                    _ => {
                        let text = field.text().await.unwrap_or_default();
                        fields.insert(name, text);
                    }
                }
            }
            Ok(None) => break,
            Err(e) => return err(StatusCode::BAD_REQUEST, format!("invalid multipart body: {e}")),
        }
    }

    let Some((file_bytes, original_name)) = file else {
        return err(StatusCode::BAD_REQUEST, "a media file is required");
    };
    let Some(detected) = detect(&file_bytes) else {
        return err(StatusCode::BAD_REQUEST, "unsupported or unrecognised file type (magic bytes check failed)");
    };
    if let Some(want) = fields.get("kind").filter(|k| !k.is_empty()) {
        if want.as_str() != detected.kind {
            return err(StatusCode::BAD_REQUEST, "file type does not match the requested media kind");
        }
    }
    if detected.kind == "image" && file_bytes.len() > max_image_bytes() {
        return err(StatusCode::PAYLOAD_TOO_LARGE, format!("image exceeds {} MB limit", max_image_bytes() / 1048576));
    }
    if detected.kind == "video" && file_bytes.len() > max_video_bytes() {
        return err(StatusCode::PAYLOAD_TOO_LARGE, format!("video exceeds {} MB limit", max_video_bytes() / 1048576));
    }

    let dir = media_dir();
    if let Err(e) = tokio::fs::create_dir_all(&dir).await {
        tracing::error!(error = %e, "media dir create failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    let mut thumb_key: Option<String> = None;
    if let Some(ref t) = thumb {
        let td = match detect(t) {
            Some(d) if d.kind == "image" => d,
            _ => return err(StatusCode::BAD_REQUEST, "thumbnail must be an image"),
        };
        let key = format!("{}{}", uuid::Uuid::new_v4(), td.ext);
        if let Err(e) = tokio::fs::write(dir.join(&key), t).await {
            tracing::error!(error = %e, "thumbnail write failed");
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
        thumb_key = Some(key);
    }
    let storage_key = format!("{}{}", uuid::Uuid::new_v4(), detected.ext);
    if let Err(e) = tokio::fs::write(dir.join(&storage_key), &file_bytes).await {
        tracing::error!(error = %e, "media write failed");
        if let Some(k) = &thumb_key {
            let _ = tokio::fs::remove_file(dir.join(k)).await;
        }
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }

    if let Err(e) = ensure_profile(&pool, &feature_id, claims.sub).await {
        tracing::error!(error = %e, "ensure profile failed");
        cleanup(&dir, &storage_key, &thumb_key);
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }

    let dims = |key: &str| -> Option<i32> {
        num_field(&fields, key)
            .filter(|n| *n > 0.0 && *n < 20000.0)
            .map(|n| n.round() as i32)
    };
    let width = dims("width");
    let height = dims("height");
    let duration: Option<f64> = num_field(&fields, "durationSec").filter(|n| *n > 0.0 && *n < 86400.0);
    let is_cover = matches!(fields.get("isCover").map(|s| s.as_str()), Some("1") | Some("true"));
    let sort_order = num_field(&fields, "sortOrder")
        .map(|n| n.round().clamp(0.0, 999.0) as i32)
        .unwrap_or(0);
    let caption = clean_text(fields.get("caption").map(|s| s.as_str()), 200);
    let description = clean_text(fields.get("description").map(|s| s.as_str()), 1000);

    let row = match sqlx::query(
        "INSERT INTO place_media (feature_id, uploader_id, kind, storage_key, thumbnail_storage_key, original_name, mime_type, size_bytes, width, height, duration_sec, caption, description, is_cover, sort_order) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *",
    )
    .bind(&feature_id)
    .bind(claims.sub as i32)
    .bind(detected.kind)
    .bind(&storage_key)
    .bind(&thumb_key)
    .bind(original_name.chars().take(200).collect::<String>())
    .bind(detected.mime)
    .bind(file_bytes.len() as i64)
    .bind(width)
    .bind(height)
    .bind(duration)
    .bind(&caption)
    .bind(&description)
    .bind(is_cover)
    .bind(sort_order)
    .fetch_one(&pool)
    .await
    {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "media insert failed");
            cleanup(&dir, &storage_key, &thumb_key);
            return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
        }
    };
    let media_id: i32 = row.get("id");
    let _ = sqlx::query("INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES ($1,$2,$3,$4)")
        .bind(claims.sub as i32)
        .bind(&claims.email)
        .bind("media-upload")
        .bind(format!("{feature_id} {} #{media_id} (pending moderation)", detected.kind))
        .execute(&pool)
        .await;
    (StatusCode::CREATED, Json(json!({ "media": media_view(&row, None) }))).into_response()
}

fn cleanup(dir: &std::path::Path, storage_key: &str, thumb_key: &Option<String>) {
    let _ = std::fs::remove_file(dir.join(storage_key));
    if let Some(k) = thumb_key {
        let _ = std::fs::remove_file(dir.join(k));
    }
}

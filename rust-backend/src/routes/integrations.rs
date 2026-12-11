//! Phase 9: external app integrations — generic OAuth2/OIDC engine mirroring
//! the Node handlers exactly. Tokens encrypted at rest with AES-256-GCM
//! (`INTEGRATION_ENC_KEY`, 64 hex chars) in Node's `iv:tag:ciphertext`
//! hex format, so connections minted by either service decrypt on the other.
//! When provider credentials are absent the API reports them unconfigured —
//! no connected state is ever fabricated.

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use std::sync::OnceLock;

use crate::auth::{authenticate, Claims};
use crate::rbac::{require_permission, AuthUser};

fn err(status: StatusCode, msg: impl Into<String>) -> Response {
    (status, Json(json!({ "error": msg.into() }))).into_response()
}
fn ts(v: Option<DateTime<Utc>>) -> Value {
    match v {
        Some(t) => Value::String(t.to_rfc3339()),
        None => Value::Null,
    }
}

// ---------------------------------------------------------------- crypto ---
fn integration_key() -> &'static [u8] {
    static KEY: OnceLock<Vec<u8>> = OnceLock::new();
    KEY.get_or_init(|| {
        let hex = std::env::var("INTEGRATION_ENC_KEY").unwrap_or_default();
        if hex.len() == 64 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
            if let Ok(bytes) = hex::decode(&hex) {
                return bytes;
            }
        }
        tracing::warn!("[integrations] INTEGRATION_ENC_KEY missing/invalid (need 64 hex chars) — using an ephemeral dev key; connections will not survive a restart.");
        let mut key = vec![0u8; 32];
        fill_random(&mut key);
        key
    })
}

fn fill_random(buf: &mut [u8]) {
    use rand::RngCore;
    rand::rngs::OsRng.fill_bytes(buf);
}
fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    fill_random(&mut buf);
    hex::encode(buf)
}

fn encrypt_secret(plain: Option<&str>) -> Option<String> {
    let plain = plain?;
    if plain.is_empty() {
        return None;
    }
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Key, Nonce};
    let mut iv = [0u8; 12];
    fill_random(&mut iv);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(integration_key()));
    match cipher.encrypt(Nonce::from_slice(&iv), plain.as_bytes()) {
        Ok(ct) => {
            // aes-gcm appends the 16-byte tag; Node stores iv:tag:ciphertext.
            let (data, tag) = ct.split_at(ct.len() - 16);
            Some(format!("{}:{}:{}", hex::encode(iv), hex::encode(tag), hex::encode(data)))
        }
        Err(_) => None,
    }
}

fn decrypt_secret(stored: Option<&str>) -> Option<String> {
    let stored = stored?;
    if stored.is_empty() {
        return None;
    }
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Key, Nonce};
    let parts: Vec<&str> = stored.split(':').collect();
    if parts.len() != 3 {
        return None;
    }
    let iv = hex::decode(parts[0]).ok()?;
    let tag = hex::decode(parts[1]).ok()?;
    let mut data = hex::decode(parts[2]).ok()?;
    if iv.len() != 12 || tag.len() != 16 {
        return None;
    }
    data.extend_from_slice(&tag);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(integration_key()));
    let plain = cipher.decrypt(Nonce::from_slice(&iv), data.as_slice()).ok()?;
    String::from_utf8(plain).ok()
}

fn sha256_hex(s: &str) -> String {
    hex::encode(Sha256::digest(s.as_bytes()))
}
fn b64url(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

// --------------------------------------------------------------- providers -
struct ProviderCfg {
    client_id: String,
    client_secret: String,
    auth_url: &'static str,
    token_url: &'static str,
    userinfo_url: &'static str,
    revoke_url: Option<&'static str>,
    extra_auth_params: &'static [(&'static str, &'static str)],
    services: &'static [(&'static str, &'static [&'static str])],
}

fn provider_cfg(provider: &str) -> Option<ProviderCfg> {
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    match provider {
        "google" => Some(ProviderCfg {
            client_id: env("GOOGLE_CLIENT_ID"),
            client_secret: env("GOOGLE_CLIENT_SECRET"),
            auth_url: "https://accounts.google.com/o/oauth2/v2/auth",
            token_url: "https://oauth2.googleapis.com/token",
            userinfo_url: "https://openidconnect.googleapis.com/v1/userinfo",
            revoke_url: Some("https://oauth2.googleapis.com/revoke"),
            extra_auth_params: &[("access_type", "offline"), ("prompt", "consent")],
            services: &[
                ("identity", &["openid", "email", "profile"]),
                ("drive", &["https://www.googleapis.com/auth/drive.file"]),
                ("calendar", &["https://www.googleapis.com/auth/calendar.events.readonly"]),
                ("photos", &["https://www.googleapis.com/auth/photoslibrary.readonly"]),
            ],
        }),
        "discord" => Some(ProviderCfg {
            client_id: env("DISCORD_CLIENT_ID"),
            client_secret: env("DISCORD_CLIENT_SECRET"),
            auth_url: "https://discord.com/oauth2/authorize",
            token_url: "https://discord.com/api/oauth2/token",
            userinfo_url: "https://discord.com/api/users/@me",
            revoke_url: None,
            extra_auth_params: &[],
            services: &[("identity", &["identify"])],
        }),
        "microsoft" => Some(ProviderCfg {
            client_id: env("MICROSOFT_CLIENT_ID"),
            client_secret: env("MICROSOFT_CLIENT_SECRET"),
            auth_url: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
            token_url: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
            userinfo_url: "https://graph.microsoft.com/v1.0/me",
            revoke_url: None,
            extra_auth_params: &[],
            services: &[("onedrive", &["Files.Read", "User.Read", "openid", "offline_access"])],
        }),
        _ => None,
    }
}

fn provider_configured(cfg: &ProviderCfg) -> bool {
    !cfg.client_id.is_empty() && !cfg.client_secret.is_empty()
}
fn service_scopes<'a>(cfg: &'a ProviderCfg, service: &str) -> Option<&'a [&'static str]> {
    cfg.services.iter().find(|(id, _)| *id == service).map(|(_, scopes)| *scopes)
}

fn public_api_url() -> String {
    std::env::var("PUBLIC_API_URL")
        .ok()
        .map(|v| v.trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| "http://localhost:8787".to_string())
}
fn frontend_url() -> String {
    std::env::var("FRONTEND_URL").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "http://127.0.0.1:5173/".to_string())
}
fn redirect_found(url: &str) -> Response {
    // Node's res.redirect defaults to 302; axum's Redirect::to is 303.
    (StatusCode::FOUND, [(header::LOCATION, url.to_string())]).into_response()
}
fn redirect_uri_for(provider: &str) -> String {
    format!("{}/api/integrations/callback/{}", public_api_url(), provider)
}
fn frontend_return(params: &[(&str, String)]) -> String {
    let base = frontend_url();
    let mut url = url::Url::parse(&base).unwrap_or_else(|_| url::Url::parse("http://127.0.0.1:5173/").unwrap());
    {
        let mut pairs = url.query_pairs_mut();
        for (k, v) in params {
            pairs.append_pair(k, v);
        }
    }
    url.to_string()
}

fn http() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(reqwest::Client::new)
}

async fn audit(pool: &PgPool, actor_id: Option<i32>, actor_email: &str, action: &str, detail: &str) {
    let _ = sqlx::query("INSERT INTO audit_log (actor_id, actor_email, action, detail) VALUES ($1,$2,$3,$4)")
        .bind(actor_id)
        .bind(actor_email)
        .bind(action)
        .bind(detail)
        .execute(pool)
        .await;
}

/// DB-resolved user for integration handlers (Node's authRequired loads the
/// user row). Returns claims-shaped actor + AuthUser.
async fn auth_user(pool: &PgPool, headers: &HeaderMap) -> Result<(AuthUser, Claims), Response> {
    let user = crate::auth::authenticate_db(pool, headers).await?;
    let claims = Claims { sub: user.id, email: user.email.clone(), role: user.role.clone(), exp: None };
    Ok((user, claims))
}

/// Build an application/x-www-form-urlencoded body synchronously.
/// (url::form_urlencoded::Serializer is !Send — holding it across an
/// .await makes the enclosing handler future !Send and breaks axum's
/// Handler bounds; byte_serialize avoids carrying serializer state.)
fn form_body(pairs: &[(&str, &str)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| {
            format!(
                "{}={}",
                url::form_urlencoded::byte_serialize(k.as_bytes()).collect::<String>(),
                url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>()
            )
        })
        .collect::<Vec<_>>()
        .join("&")
}

async fn exchange_code(provider: &str, code: &str, verifier: &str) -> Result<Value, String> {
    let cfg = provider_cfg(provider).ok_or_else(|| "unknown provider".to_string())?;
    let body = form_body(&[
        ("grant_type", "authorization_code"),
        ("code", code),
        ("redirect_uri", &redirect_uri_for(provider)),
        ("client_id", &cfg.client_id),
        ("client_secret", &cfg.client_secret),
        ("code_verifier", verifier),
    ]);
    let res = http()
        .post(cfg.token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    let data: Value = res.json().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() || data.get("access_token").is_none() {
        return Err(data
            .get("error_description")
            .or_else(|| data.get("error"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("token exchange HTTP {status}")));
    }
    Ok(data)
}

async fn refresh_access_token(provider: &str, refresh_token: &str) -> Result<Value, String> {
    let cfg = provider_cfg(provider).ok_or_else(|| "unknown provider".to_string())?;
    let body = form_body(&[
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token),
        ("client_id", &cfg.client_id),
        ("client_secret", &cfg.client_secret),
    ]);
    let res = http()
        .post(cfg.token_url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    let data: Value = res.json().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() || data.get("access_token").is_none() {
        return Err(data
            .get("error_description")
            .or_else(|| data.get("error"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("refresh HTTP {status}")));
    }
    Ok(data)
}

struct UserInfo {
    email: Option<String>,
    name: Option<String>,
    avatar_url: Option<String>,
}

async fn fetch_userinfo(provider: &str, access_token: &str) -> Result<UserInfo, String> {
    let cfg = provider_cfg(provider).ok_or_else(|| "unknown provider".to_string())?;
    let res = http()
        .get(cfg.userinfo_url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = res.status();
    let data: Value = res.json().await.unwrap_or_else(|_| json!({}));
    if !status.is_success() {
        return Err(format!("userinfo HTTP {status}"));
    }
    let get = |k: &str| data.get(k).and_then(|v| v.as_str()).map(|s| s.to_string());
    Ok(match provider {
        "google" => UserInfo { email: get("email"), name: get("name"), avatar_url: get("picture") },
        "discord" => {
            let avatar = match (get("id"), get("avatar")) {
                (Some(id), Some(a)) => Some(format!("https://cdn.discordapp.com/avatars/{id}/{a}.png?size=128")),
                _ => None,
            };
            UserInfo { email: None, name: get("global_name").or_else(|| get("username")), avatar_url: avatar }
        }
        _ => UserInfo { email: get("mail").or_else(|| get("userPrincipalName")), name: get("displayName"), avatar_url: None },
    })
}

fn connection_view(row: &sqlx::postgres::PgRow) -> Value {
    json!({
        "provider": row.get::<String, _>("provider"),
        "service": row.get::<String, _>("service"),
        "status": row.get::<String, _>("status"),
        "email": row.get::<Option<String>, _>("account_email"),
        "name": row.get::<Option<String>, _>("account_name"),
        "avatarUrl": row.get::<Option<String>, _>("avatar_url"),
        "scopes": row.get::<Option<Value>, _>("scopes").unwrap_or_else(|| json!([])),
        "lastOkAt": ts(row.get::<Option<DateTime<Utc>>, _>("last_ok_at")),
        "lastError": row.get::<Option<String>, _>("last_error"),
    })
}

/// Owned connection fields, destructured from the row BEFORE any await —
/// `&PgRow` across an await point would require `PgRow: Sync`, which sqlx
/// rows are not (they hold erased encoders).
struct ConnData {
    id: i32,
    provider: String,
    service: String,
    access_token_enc: Option<String>,
    refresh_token_enc: Option<String>,
    expires_at: Option<DateTime<Utc>>,
}

fn conn_data(row: &sqlx::postgres::PgRow) -> ConnData {
    ConnData {
        id: row.get("id"),
        provider: row.get("provider"),
        service: row.get("service"),
        access_token_enc: row.get("access_token_enc"),
        refresh_token_enc: row.get("refresh_token_enc"),
        expires_at: row.get("expires_at"),
    }
}

async fn load_connection(pool: &PgPool, user_id: i64, provider: &str, service: &str) -> Option<ConnData> {
    let row = sqlx::query("SELECT * FROM integration_connections WHERE user_id = $1 AND provider = $2 AND service = $3")
        .bind(user_id as i32)
        .bind(provider)
        .bind(service)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()?;
    Some(conn_data(&row))
}

fn token_error_is_expired(msg: &str) -> bool {
    let m = msg.to_lowercase();
    m.contains("401") || m.contains("invalid_grant") || m.contains("expired")
}

/// Returns a usable access token, refreshing + persisting when needed.
async fn get_valid_access_token(pool: &PgPool, conn: &ConnData) -> Result<String, String> {
    let provider = conn.provider.clone();
    let conn_id = conn.id;
    let mut access = decrypt_secret(conn.access_token_enc.as_deref());
    let expired = conn
        .expires_at
        .map(|t| t < Utc::now() + chrono::Duration::seconds(60))
        .unwrap_or(false);
    let refresh_enc = conn.refresh_token_enc.clone();
    if (access.is_none() || expired) && refresh_enc.is_some() {
        let refresh = decrypt_secret(refresh_enc.as_deref()).ok_or_else(|| "stored refresh token unreadable".to_string())?;
        let tokens = refresh_access_token(&provider, &refresh).await?;
        let new_access = tokens.get("access_token").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let new_refresh = tokens.get("refresh_token").and_then(|v| v.as_str()).map(|s| s.to_string()).unwrap_or(refresh);
        let expires_at: Option<DateTime<Utc>> = tokens
            .get("expires_in")
            .and_then(|v| v.as_i64())
            .map(|secs| Utc::now() + chrono::Duration::seconds(secs));
        sqlx::query("UPDATE integration_connections SET access_token_enc = $1, refresh_token_enc = $2, expires_at = $3, updated_at = now() WHERE id = $4")
            .bind(encrypt_secret(Some(&new_access)))
            .bind(encrypt_secret(Some(&new_refresh)))
            .bind(expires_at)
            .bind(conn_id)
            .execute(pool)
            .await
            .map_err(|e| e.to_string())?;
        access = Some(new_access);
    }
    access.ok_or_else(|| "no usable access token".to_string())
}

// ---------------------------------------------------------------- handlers -
pub async fn catalog(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    if let Err(r) = auth_user(&pool, &headers).await {
        return r;
    }
    let mut configured = serde_json::Map::new();
    let mut services = serde_json::Map::new();
    let mut missing_env = serde_json::Map::new();
    for provider in ["google", "discord", "microsoft"] {
        let cfg = provider_cfg(provider).unwrap();
        configured.insert(provider.into(), json!(provider_configured(&cfg)));
        let mut svc = serde_json::Map::new();
        for (id, scopes) in cfg.services {
            svc.insert(id.to_string(), json!(scopes));
        }
        services.insert(provider.into(), Value::Object(svc));
        let keys: &[(&str, &str)] = match provider {
            "google" => &[("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_ID"), ("GOOGLE_CLIENT_SECRET", "GOOGLE_CLIENT_SECRET")],
            "discord" => &[("DISCORD_CLIENT_ID", "DISCORD_CLIENT_ID"), ("DISCORD_CLIENT_SECRET", "DISCORD_CLIENT_SECRET")],
            _ => &[("MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_ID"), ("MICROSOFT_CLIENT_SECRET", "MICROSOFT_CLIENT_SECRET")],
        };
        let missing: Vec<Value> = keys
            .iter()
            .filter(|(_, env)| std::env::var(env).map(|v| v.is_empty()).unwrap_or(true))
            .map(|(label, _)| json!(label))
            .collect();
        missing_env.insert(provider.into(), Value::Array(missing));
    }
    configured.insert("esri".into(), json!(true));
    configured.insert("openstreetmap".into(), json!(true));
    Json(json!({ "configured": configured, "services": services, "missingEnv": missing_env })).into_response()
}

pub async fn list_connections(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let (user, _) = match auth_user(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    match sqlx::query("SELECT * FROM integration_connections WHERE user_id = $1 ORDER BY provider, service")
        .bind(user.id as i32)
        .fetch_all(&pool)
        .await
    {
        Ok(rows) => Json(json!({ "connections": rows.iter().map(connection_view).collect::<Vec<_>>() })).into_response(),
        Err(e) => {
            tracing::error!(error = %e, "integrations list failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "server error")
        }
    }
}

pub async fn handoff(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((provider, service)): Path<(String, String)>,
) -> Response {
    let (user, _) = match auth_user(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let cfg = match provider_cfg(&provider) {
        Some(c) => c,
        None => return err(StatusCode::NOT_FOUND, "unknown provider/service"),
    };
    if service_scopes(&cfg, &service).is_none() {
        return err(StatusCode::NOT_FOUND, "unknown provider/service");
    }
    let code = random_hex(32);
    if let Err(e) = sqlx::query(
        "INSERT INTO oauth_handoffs (code_hash, user_id, provider, service, expires_at) VALUES ($1,$2,$3,$4, now() + interval '15 minutes')",
    )
    .bind(sha256_hex(&code))
    .bind(user.id as i32)
    .bind(&provider)
    .bind(&service)
    .execute(&pool)
    .await
    {
        tracing::error!(error = %e, "handoff insert failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    Json(json!({ "url": format!("{}/api/integrations/{}/{}/connect?handoff={}", public_api_url(), provider, service, code) })).into_response()
}

#[derive(Deserialize)]
pub struct ConnectQuery {
    pub handoff: Option<String>,
}

/// Browser top-level navigation cannot send Bearer headers: accept either a
/// Bearer JWT or a single-use handoff code (hashed, 5/15-minute expiry).
async fn connect_auth(
    pool: &PgPool,
    headers: &HeaderMap,
    provider: &str,
    service: &str,
    query: &ConnectQuery,
) -> Result<Claims, Response> {
    if let Ok(claims) = authenticate(headers) {
        return Ok(claims);
    }
    if let Some(handoff_code) = query.handoff.as_deref().filter(|s| !s.is_empty()) {
        let hash = sha256_hex(handoff_code);
        if let Ok(Some(row)) = sqlx::query("SELECT * FROM oauth_handoffs WHERE code_hash = $1").bind(&hash).fetch_optional(pool).await {
            let _ = sqlx::query("DELETE FROM oauth_handoffs WHERE code_hash = $1").bind(&hash).execute(pool).await;
            let expires_at: DateTime<Utc> = row.get("expires_at");
            let hp: String = row.get("provider");
            let hs: String = row.get("service");
            let user_id: i32 = row.get("user_id");
            if expires_at >= Utc::now() && hp == provider && hs == service {
                if let Ok(Some(u)) = sqlx::query("SELECT id, email, role FROM users WHERE id = $1")
                    .bind(user_id)
                    .fetch_optional(pool)
                    .await
                {
                    return Ok(Claims {
                        sub: u.get::<i32, _>("id") as i64,
                        email: u.get("email"),
                        role: u.get("role"),
                        exp: None,
                    });
                }
            }
        }
    }
    let accept = headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()).unwrap_or("");
    if accept.contains("text/html") {
        return Err(redirect_found(
            &frontend_return(&[
                ("integration", "error".into()),
                ("provider", provider.to_string()),
                ("message", "connect session expired — open Settings > App Integrations and click Connect again".into()),
            ]),
        )
        .into_response());
    }
    Err(err(StatusCode::UNAUTHORIZED, "authentication required"))
}

pub async fn connect(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((provider, service)): Path<(String, String)>,
    Query(query): Query<ConnectQuery>,
) -> Response {
    let claims = match connect_auth(&pool, &headers, &provider, &service, &query).await {
        Ok(c) => c,
        Err(r) => return r,
    };
    let cfg = match provider_cfg(&provider) {
        Some(c) => c,
        None => return err(StatusCode::NOT_FOUND, "unknown provider/service"),
    };
    let scopes = match service_scopes(&cfg, &service) {
        Some(s) => s,
        None => return err(StatusCode::NOT_FOUND, "unknown provider/service"),
    };
    if !provider_configured(&cfg) {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("provider not configured on server (missing client credentials for {provider})"),
        );
    }
    let state = random_hex(32);
    let mut verifier_bytes = [0u8; 32];
    fill_random(&mut verifier_bytes);
    let verifier = b64url(&verifier_bytes);
    let challenge = b64url(&Sha256::digest(verifier.as_bytes()));
    let nonce = if scopes.contains(&"openid") { Some(random_hex(16)) } else { None };
    if let Err(e) = sqlx::query(
        "INSERT INTO oauth_states (state_hash, user_id, provider, service, code_verifier, nonce, expires_at) VALUES ($1,$2,$3,$4,$5,$6, now() + interval '10 minutes')",
    )
    .bind(sha256_hex(&state))
    .bind(claims.sub as i32)
    .bind(&provider)
    .bind(&service)
    .bind(&verifier)
    .bind(&nonce)
    .execute(&pool)
    .await
    {
        tracing::error!(error = %e, "oauth state insert failed");
        return err(StatusCode::INTERNAL_SERVER_ERROR, "server error");
    }
    let mut url = url::Url::parse(cfg.auth_url).unwrap();
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("client_id", &cfg.client_id);
        q.append_pair("redirect_uri", &redirect_uri_for(&provider));
        q.append_pair("response_type", "code");
        q.append_pair("scope", &scopes.join(" "));
        q.append_pair("state", &state);
        q.append_pair("code_challenge", &challenge);
        q.append_pair("code_challenge_method", "S256");
        if let Some(n) = &nonce {
            q.append_pair("nonce", n);
        }
        for (k, v) in cfg.extra_auth_params {
            q.append_pair(k, v);
        }
    }
    redirect_found(url.as_str())
}

#[derive(Deserialize)]
pub struct CallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
}

pub async fn callback(
    State(pool): State<PgPool>,
    Path(provider): Path<String>,
    Query(query): Query<CallbackQuery>,
) -> Response {
    let fail = |msg: &str| {
        redirect_found(&frontend_return(&[
            ("integration", "error".into()),
            ("provider", provider.clone()),
            ("message", msg.to_string()),
        ]))
        .into_response()
    };
    let cfg = match provider_cfg(&provider) {
        Some(c) => c,
        None => return fail("unknown provider"),
    };
    if let Some(e) = &query.error {
        return fail(&format!("provider returned {e}"));
    }
    let (code, state) = match (query.code.as_deref(), query.state.as_deref()) {
        (Some(c), Some(s)) if !c.is_empty() && !s.is_empty() => (c.to_string(), s.to_string()),
        _ => return fail("missing code/state"),
    };
    let state_hash = sha256_hex(&state);
    let row = match sqlx::query("SELECT * FROM oauth_states WHERE state_hash = $1").bind(&state_hash).fetch_optional(&pool).await {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(error = %e, "oauth state lookup failed");
            return fail("authorization failed on server");
        }
    };
    // Destructure into owned fields BEFORE the delete await: `&PgRow` across
    // an await would require `PgRow: Sync` (rows hold erased encoders).
    let extracted: Option<(i32, String, String, String, DateTime<Utc>)> = row.as_ref().map(|r| {
        (
            r.get::<i32, _>("user_id"),
            r.get::<String, _>("service"),
            r.get::<String, _>("code_verifier"),
            r.get::<String, _>("provider"),
            r.get::<DateTime<Utc>, _>("expires_at"),
        )
    });
    if row.is_some() {
        let _ = sqlx::query("DELETE FROM oauth_states WHERE state_hash = $1").bind(&state_hash).execute(&pool).await;
    }
    let Some((user_id, service, verifier, row_provider, expires_at)) = extracted else {
        return fail("invalid state");
    };
    if expires_at < Utc::now() {
        return fail("state expired");
    }
    if row_provider != provider {
        return fail("state provider mismatch");
    }
    if !provider_configured(&cfg) {
        return fail("provider not configured on server");
    }
    let tokens = match exchange_code(&provider, &code, &verifier).await {
        Ok(t) => t,
        Err(e) => {
            tracing::error!(error = %e, "token exchange failed");
            return fail("authorization failed on server");
        }
    };
    let access_token = tokens.get("access_token").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let info = fetch_userinfo(&provider, &access_token)
        .await
        .unwrap_or(UserInfo { email: None, name: None, avatar_url: None });
    let granted_scopes: Vec<String> = match tokens.get("scope").and_then(|v| v.as_str()).filter(|s| !s.trim().is_empty()) {
        Some(s) => s.split_whitespace().map(|x| x.to_string()).collect(),
        None => service_scopes(&cfg, &service).unwrap_or(&[]).iter().map(|s| s.to_string()).collect(),
    };
    let expires_at: Option<DateTime<Utc>> = tokens
        .get("expires_in")
        .and_then(|v| v.as_i64())
        .map(|secs| Utc::now() + chrono::Duration::seconds(secs));
    let refresh_plain = tokens.get("refresh_token").and_then(|v| v.as_str());
    if let Err(e) = sqlx::query(
        "INSERT INTO integration_connections (user_id, provider, service, status, account_email, account_name, avatar_url, scopes, access_token_enc, refresh_token_enc, expires_at, last_ok_at, last_error, updated_at) \
         VALUES ($1,$2,$3,'connected',$4,$5,$6,$7,$8,$9,$10, now(), NULL, now()) \
         ON CONFLICT (user_id, provider, service) DO UPDATE SET \
           status = 'connected', account_email = EXCLUDED.account_email, account_name = EXCLUDED.account_name, \
           avatar_url = EXCLUDED.avatar_url, scopes = EXCLUDED.scopes, access_token_enc = EXCLUDED.access_token_enc, \
           refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, integration_connections.refresh_token_enc), \
           expires_at = EXCLUDED.expires_at, last_ok_at = now(), last_error = NULL, updated_at = now()",
    )
    .bind(user_id)
    .bind(&provider)
    .bind(&service)
    .bind(&info.email)
    .bind(&info.name)
    .bind(&info.avatar_url)
    .bind(Value::Array(granted_scopes.into_iter().map(Value::String).collect()))
    .bind(encrypt_secret(Some(&access_token)))
    .bind(encrypt_secret(refresh_plain))
    .bind(expires_at)
    .execute(&pool)
    .await
    {
        tracing::error!(error = %e, "integration connection upsert failed");
        return fail("authorization failed on server");
    }
    audit(&pool, Some(user_id), "system", "integration-connect", &format!("{}/{} {}", provider, service, info.email.clone().unwrap_or_default())).await;
    redirect_found(
        &frontend_return(&[
            ("integration", "connected".into()),
            ("provider", provider.clone()),
            ("service", service),
        ]),
    )
    .into_response()
}

pub async fn test_connection(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((provider, service)): Path<(String, String)>,
) -> Response {
    let (user, _) = match auth_user(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let conn = match load_connection(&pool, user.id, &provider, &service).await {
        Some(c) => c,
        None => return err(StatusCode::NOT_FOUND, "not connected"),
    };
    let conn_id = conn.id;
    match get_valid_access_token(&pool, &conn).await {
        Ok(access) => match fetch_userinfo(&provider, &access).await {
            Ok(info) => {
                let _ = sqlx::query(
                    "UPDATE integration_connections SET status = 'connected', last_ok_at = now(), last_error = NULL, account_email = COALESCE($1, account_email), account_name = COALESCE($2, account_name), avatar_url = COALESCE($3, avatar_url), updated_at = now() WHERE id = $4",
                )
                .bind(&info.email)
                .bind(&info.name)
                .bind(&info.avatar_url)
                .bind(conn_id)
                .execute(&pool)
                .await;
                Json(json!({ "ok": true, "email": info.email, "name": info.name })).into_response()
            }
            Err(e) => token_failure(&pool, conn_id, &e, true).await,
        },
        Err(e) => token_failure(&pool, conn_id, &e, true).await,
    }
}

async fn token_failure(pool: &PgPool, conn_id: i32, msg: &str, is_test: bool) -> Response {
    let expired = token_error_is_expired(msg);
    let _ = sqlx::query("UPDATE integration_connections SET status = $1, last_error = $2, updated_at = now() WHERE id = $3")
        .bind(if expired { "expired" } else { "error" })
        .bind(msg.chars().take(200).collect::<String>())
        .bind(conn_id)
        .execute(pool)
        .await;
    let _ = is_test;
    (
        if expired { StatusCode::UNAUTHORIZED } else { StatusCode::BAD_GATEWAY },
        Json(json!({ "ok": false, "error": if expired { "token expired or revoked — reconnect required" } else { "connection test failed" } })),
    )
        .into_response()
}

#[derive(Deserialize)]
pub struct DisconnectQuery {
    pub revoke: Option<String>,
}

pub async fn disconnect(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((provider, service)): Path<(String, String)>,
    Query(query): Query<DisconnectQuery>,
) -> Response {
    let (user, claims) = match auth_user(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let conn = match load_connection(&pool, user.id, &provider, &service).await {
        Some(c) => c,
        None => return err(StatusCode::NOT_FOUND, "not connected"),
    };
    let conn_id = conn.id;
    let wants_revoke = query.revoke.as_deref() == Some("1");
    let cfg = provider_cfg(&provider);
    let mut revoked = false;
    if wants_revoke {
        if let Some(revoke_url) = cfg.as_ref().and_then(|c| c.revoke_url) {
            let token = decrypt_secret(conn.refresh_token_enc.as_deref())
                .or_else(|| decrypt_secret(conn.access_token_enc.as_deref()));
            if let Some(token) = token {
                let body = form_body(&[("token", &token)]);
                if let Ok(res) = http()
                    .post(revoke_url)
                    .header("Content-Type", "application/x-www-form-urlencoded")
                    .body(body)
                    .send()
                    .await
                {
                    revoked = res.status().is_success();
                }
            }
        }
    }
    let _ = sqlx::query("DELETE FROM integration_connections WHERE id = $1").bind(conn_id).execute(&pool).await;
    let detail = if wants_revoke {
        format!("{}/{} (provider revoke {})", provider, service, if revoked { "succeeded" } else { "unsupported/failed" })
    } else {
        format!("{}/{}", provider, service)
    };
    audit(&pool, Some(claims.sub as i32), &claims.email, if wants_revoke { "integration-revoke" } else { "integration-disconnect" }, &detail).await;
    let mut out = serde_json::Map::new();
    out.insert("disconnected".into(), json!(true));
    out.insert("revoked".into(), json!(revoked));
    if wants_revoke && cfg.as_ref().and_then(|c| c.revoke_url).is_none() {
        out.insert(
            "note".into(),
            json!("provider has no revocation endpoint; removed locally — revoke in the provider's account settings too"),
        );
    }
    Json(Value::Object(out)).into_response()
}

async fn list_provider_items(provider: &str, service: &str, access_token: &str) -> Result<Vec<Value>, String> {
    let get_json = |url: String| {
        let token = access_token.to_string();
        async move {
            let res = http().get(&url).bearer_auth(token).send().await.map_err(|e| e.to_string())?;
            let status = res.status();
            let data: Value = res.json().await.unwrap_or_else(|_| json!({}));
            Ok::<(bool, u16, Value), String>((status.is_success(), status.as_u16(), data))
        }
    };
    let err_detail = |data: &Value| -> String {
        data.get("error")
            .and_then(|e| e.get("message").or_else(|| e.get("status")).and_then(|v| v.as_str()).or_else(|| e.as_str()))
            .unwrap_or("")
            .chars()
            .take(140)
            .collect()
    };
    if provider == "google" && service == "drive" {
        let (ok, status, data) = get_json("https://www.googleapis.com/drive/v3/files?pageSize=10&fields=files(id,name,mimeType,size,modifiedTime)".into()).await?;
        if !ok {
            return Err(format!("Drive list HTTP {status}: {}", err_detail(&data)));
        }
        let items = data
            .get("files")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|f| {
                        let mime = f.get("mimeType").and_then(|v| v.as_str()).unwrap_or("");
                        let size = f.get("size").and_then(|v| v.as_str()).unwrap_or("");
                        let detail = if !mime.is_empty() {
                            let mut d = mime.replace("application/vnd.google-apps.", "Google ");
                            if !size.is_empty() {
                                d.push_str(&format!(" · {size} B"));
                            }
                            d
                        } else {
                            String::new()
                        };
                        json!({ "name": f.get("name").and_then(|v| v.as_str()).unwrap_or(""), "detail": detail })
                    })
                    .collect()
            })
            .unwrap_or_default();
        return Ok(items);
    }
    if provider == "google" && service == "calendar" {
        let time_min = url::form_urlencoded::byte_serialize(Utc::now().to_rfc3339().as_bytes()).collect::<String>();
        let (ok, status, data) = get_json(
            format!("https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=5&singleEvents=true&orderBy=startTime&timeMin={time_min}"),
        )
        .await?;
        if !ok {
            return Err(format!("Calendar list HTTP {status}: {}", err_detail(&data)));
        }
        let items = data
            .get("items")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|e| {
                        let detail = e
                            .get("start")
                            .and_then(|s| s.get("dateTime").or_else(|| s.get("date")))
                            .and_then(|v| v.as_str())
                            .unwrap_or("");
                        json!({ "name": e.get("summary").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("(untitled event)"), "detail": detail })
                    })
                    .collect()
            })
            .unwrap_or_default();
        return Ok(items);
    }
    if provider == "microsoft" && service == "onedrive" {
        let (ok, status, data) = get_json(
            "https://graph.microsoft.com/v1.0/me/drive/root/children?$top=20&$select=name,size,lastModifiedDateTime,folder,file".into(),
        )
        .await?;
        if !ok {
            return Err(format!("Graph list HTTP {status}: {}", err_detail(&data)));
        }
        let items = data
            .get("value")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .map(|f| {
                        let detail = if f.get("folder").is_some() {
                            "Folder".to_string()
                        } else if let Some(size) = f.get("size").and_then(|v| v.as_i64()) {
                            format!("{size} B")
                        } else {
                            String::new()
                        };
                        json!({ "name": f.get("name").and_then(|v| v.as_str()).unwrap_or(""), "detail": detail })
                    })
                    .collect()
            })
            .unwrap_or_default();
        return Ok(items);
    }
    Err("sync not supported for this service".to_string())
}

pub async fn sync(
    State(pool): State<PgPool>,
    headers: HeaderMap,
    Path((provider, service)): Path<(String, String)>,
) -> Response {
    let (user, claims) = match auth_user(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    let conn = match load_connection(&pool, user.id, &provider, &service).await {
        Some(c) => c,
        None => return err(StatusCode::NOT_FOUND, "not connected"),
    };
    let conn_id = conn.id;
    let attempt = async {
        let access = get_valid_access_token(&pool, &conn).await?;
        list_provider_items(&provider, &service, &access).await
    }
    .await;
    match attempt {
        Ok(items) => {
            let count = items.len();
            let _ = sqlx::query("INSERT INTO integration_syncs (user_id, provider, service, action, status, detail) VALUES ($1,$2,$3,'list','ok',$4)")
                .bind(user.id as i32)
                .bind(&provider)
                .bind(&service)
                .bind(format!("{count} item(s)"))
                .execute(&pool)
                .await;
            let _ = sqlx::query("UPDATE integration_connections SET last_ok_at = now(), status = 'connected', updated_at = now() WHERE id = $1")
                .bind(conn_id)
                .execute(&pool)
                .await;
            audit(&pool, Some(claims.sub as i32), &claims.email, "integration-sync", &format!("{}/{}: {} item(s)", provider, service, count)).await;
            Json(json!({ "ok": true, "count": count, "items": items })).into_response()
        }
        Err(e) => {
            let expired = token_error_is_expired(&e);
            let _ = sqlx::query("INSERT INTO integration_syncs (user_id, provider, service, action, status, detail) VALUES ($1,$2,$3,'list','failed',$4)")
                .bind(user.id as i32)
                .bind(&provider)
                .bind(&service)
                .bind(e.chars().take(160).collect::<String>())
                .execute(&pool)
                .await;
            if expired {
                let _ = sqlx::query("UPDATE integration_connections SET status = 'expired', last_error = $1, updated_at = now() WHERE id = $2")
                    .bind(e.chars().take(200).collect::<String>())
                    .bind(conn_id)
                    .execute(&pool)
                    .await;
            }
            (
                if expired { StatusCode::UNAUTHORIZED } else { StatusCode::BAD_GATEWAY },
                Json(json!({ "ok": false, "error": if expired { "token expired or revoked — reconnect required" } else { "sync failed" } })),
            )
                .into_response()
        }
    }
}

pub async fn sync_history(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let (user, _) = match auth_user(&pool, &headers).await {
        Ok(v) => v,
        Err(r) => return r,
    };
    match sqlx::query("SELECT provider, service, action, status, detail, created_at FROM integration_syncs WHERE user_id = $1 ORDER BY id DESC LIMIT 20")
        .bind(user.id as i32)
        .fetch_all(&pool)
        .await
    {
        Ok(rows) => Json(json!({
            "syncs": rows.iter().map(|r| json!({
                "provider": r.get::<String, _>("provider"),
                "service": r.get::<String, _>("service"),
                "action": r.get::<String, _>("action"),
                "status": r.get::<String, _>("status"),
                "detail": r.get::<Option<String>, _>("detail"),
                "created_at": ts(r.get::<Option<DateTime<Utc>>, _>("created_at")),
            })).collect::<Vec<_>>()
        }))
        .into_response(),
        Err(e) => {
            tracing::error!(error = %e, "sync history failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "server error")
        }
    }
}

/// GET /api/audit — administrator audit trail (audit.view permission).
pub async fn audit_log(State(pool): State<PgPool>, headers: HeaderMap) -> Response {
    let user = match crate::auth::authenticate_db(&pool, &headers).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = require_permission(&user, "audit.view") {
        return r;
    }
    match sqlx::query("SELECT * FROM audit_log ORDER BY id DESC LIMIT 100").fetch_all(&pool).await {
        Ok(rows) => Json(json!({
            "audit": rows.iter().map(|r| json!({
                "id": r.get::<i32, _>("id"),
                "actor_id": r.get::<Option<i32>, _>("actor_id"),
                "actor_email": r.get::<Option<String>, _>("actor_email"),
                "action": r.get::<String, _>("action"),
                "detail": r.get::<Option<String>, _>("detail"),
                "created_at": ts(r.get::<Option<DateTime<Utc>>, _>("created_at")),
            })).collect::<Vec<_>>()
        }))
        .into_response(),
        Err(e) => {
            tracing::error!(error = %e, "audit list failed");
            err(StatusCode::INTERNAL_SERVER_ERROR, "server error")
        }
    }
}


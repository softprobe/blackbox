use crate::gateway::config::explorer_path_for_origin;
use crate::gateway::middleware::GatewayAppState;
use axum::extract::{Path, State};
use axum::http::{header, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use rust_embed::Embed;

const EMBEDDED_SUPABASE_URL: &str = "https://blackbox-supabase.invalid";
const EMBEDDED_SUPABASE_ANON_KEY: &str = "blackbox-supabase-anon-key-placeholder";

#[derive(Embed)]
#[folder = "blackbox-ui-dist/"]
pub struct BlackboxUiAssets;

pub fn blackbox_ui_static_routes(gateway: GatewayAppState) -> Router {
    let index = get(|| async { blackbox_ui_asset_response("index.html", None) });
    let routes = if explorer_is_hosted(&gateway) {
        Router::new().route("/explorer", index)
    } else {
        Router::new()
            .route("/", index.clone())
            .route("/index.html", index)
    };
    routes
        .route(
            "/favicon.svg",
            get(|| async { blackbox_ui_asset_response("favicon.svg", None) }),
        )
        .route(
            "/favicon.png",
            get(|| async { blackbox_ui_asset_response("favicon.png", None) }),
        )
        .route(
            "/oauth/authorize",
            get(|| async { blackbox_ui_asset_response("index.html", None) }),
        )
        .route(
            "/oauth/authorize/",
            get(|| async { blackbox_ui_asset_response("index.html", None) }),
        )
        .route("/assets/{*path}", get(blackbox_ui_asset_handler))
        .with_state(gateway)
}

async fn blackbox_ui_asset_handler(
    State(gateway): State<GatewayAppState>,
    Path(path): Path<String>,
) -> Response {
    if !is_safe_asset_path(&path) {
        return StatusCode::NOT_FOUND.into_response();
    }
    blackbox_ui_asset_response(&format!("assets/{path}"), Some(&gateway))
}

pub fn explorer_is_hosted(gateway: &GatewayAppState) -> bool {
    gateway
        .gateway
        .config
        .explorer_public_url
        .as_deref()
        .is_some_and(|origin| !explorer_path_for_origin(origin).is_empty())
}

pub async fn blackbox_ui_spa_fallback(method: Method, uri: Uri, hosted: bool) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return StatusCode::NOT_FOUND.into_response();
    }
    let path = uri.path();
    if is_reserved_non_spa_path(path)
        || (hosted
            && !path.starts_with("/explorer/")
            && !path.starts_with("/invite/")
            && !matches!(path.trim_end_matches('/'), "/auth/callback" | "/auth/cli"))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    blackbox_ui_asset_response("index.html", None)
}

fn is_reserved_non_spa_path(path: &str) -> bool {
    matches!(
        path,
        "/v1" | "/api" | "/mcp" | "/.well-known" | "/oauth" | "/assets" | "/health" | "/ready"
    ) || path.starts_with("/v1/")
        || path.starts_with("/api/")
        || path.starts_with("/mcp/")
        || path.starts_with("/.well-known/")
        || path.starts_with("/oauth/")
        || path.starts_with("/assets/")
}

fn is_safe_asset_path(path: &str) -> bool {
    !path.is_empty()
        && !path.starts_with('/')
        && !path.contains('\0')
        && !path.contains('\\')
        && !path
            .split('/')
            .any(|seg| seg.is_empty() || seg == "." || seg == "..")
}

fn replace_supabase_constants(
    js: &str,
    target_url: Option<&str>,
    target_anon: Option<&str>,
) -> Option<String> {
    let mut replaced = false;
    let mut out = String::new();
    let mut current = js;

    if let Some(url) = target_url {
        let needle = format!("\"{EMBEDDED_SUPABASE_URL}\"");
        if current.contains(&needle) {
            let escaped = serde_json::to_string(url).unwrap_or(needle.clone());
            out = current.replace(&needle, &escaped);
            replaced = true;
            current = &out;
        }
    }

    let mut anon_out = None;
    if let Some(anon) = target_anon {
        let needle = format!("\"{EMBEDDED_SUPABASE_ANON_KEY}\"");
        if current.contains(&needle) {
            let escaped = serde_json::to_string(anon).unwrap_or(needle.clone());
            anon_out = Some(current.replace(&needle, &escaped));
            replaced = true;
        }
    }

    if !replaced {
        return None;
    }
    Some(anon_out.unwrap_or(out))
}

fn inject_supabase_runtime_config(
    js: &str,
    supabase_url: Option<&str>,
    supabase_anon_key: Option<&str>,
) -> Option<String> {
    let url = supabase_url.map(str::trim).filter(|s| !s.is_empty());
    let anon = supabase_anon_key.map(str::trim).filter(|s| !s.is_empty());
    if url.is_none() && anon.is_none() {
        return None;
    }
    replace_supabase_constants(js, url, anon)
}

fn clear_embedded_supabase_config(js: &str) -> Option<String> {
    replace_supabase_constants(js, Some(""), Some(""))
}

fn blackbox_ui_asset_response(path: &str, gateway: Option<&GatewayAppState>) -> Response {
    match BlackboxUiAssets::get(path) {
        Some(file) => {
            if (path.ends_with(".js") || path.ends_with(".mjs")) && gateway.is_some() {
                if let Some(gw) = gateway {
                    let text = String::from_utf8_lossy(&file.data);
                    let rewritten = if gw.is_local_mode() {
                        clear_embedded_supabase_config(&text)
                    } else {
                        inject_supabase_runtime_config(
                            &text,
                            gw.gateway.config.supabase_url.as_deref(),
                            gw.gateway.config.supabase_anon_key.as_deref(),
                        )
                    };
                    if let Some(rewritten) = rewritten {
                        return (
                            StatusCode::OK,
                            [
                                (header::CONTENT_TYPE, asset_content_type(path)),
                                (header::CACHE_CONTROL, "no-store"),
                            ],
                            rewritten,
                        )
                            .into_response();
                    }
                }
            }
            let cache_control = if path.starts_with("assets/") {
                "public, max-age=31536000, immutable"
            } else {
                "no-cache"
            };
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, asset_content_type(path)),
                    (header::CACHE_CONTROL, cache_control),
                ],
                file.data,
            )
                .into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

fn asset_content_type(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") | Some("mjs") => "application/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("json") | Some("map") => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embeds_blackbox_spa_bundle() {
        assert!(BlackboxUiAssets::get("index.html").is_some());
        assert!(BlackboxUiAssets::get("favicon.svg").is_some());
    }

    #[test]
    fn injects_runtime_supabase_config_into_embedded_bundle() {
        let index_html =
            String::from_utf8(BlackboxUiAssets::get("index.html").unwrap().data.to_vec())
                .expect("utf8 index.html");
        let asset_rel = index_html
            .split("assets/")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .filter(|s| s.ends_with(".js"))
            .expect("embedded JS bundle path");
        let js = String::from_utf8(
            BlackboxUiAssets::get(&format!("assets/{asset_rel}"))
                .unwrap()
                .data
                .to_vec(),
        )
        .expect("utf8 js bundle");
        let rewritten = inject_supabase_runtime_config(
            &js,
            Some("http://127.0.0.1:54321"),
            Some("local-e2e-anon-jwt"),
        )
        .expect("embedded bundle should contain Supabase constants");
        assert!(rewritten.contains("\"http://127.0.0.1:54321\""));
        assert!(rewritten.contains("\"local-e2e-anon-jwt\""));
        assert!(!rewritten.contains(EMBEDDED_SUPABASE_URL));
        assert!(!rewritten.contains(EMBEDDED_SUPABASE_ANON_KEY));
    }

    #[test]
    fn clears_embedded_supabase_config_for_local_mode() {
        let index_html =
            String::from_utf8(BlackboxUiAssets::get("index.html").unwrap().data.to_vec())
                .expect("utf8 index.html");
        let asset_rel = index_html
            .split("assets/")
            .nth(1)
            .and_then(|s| s.split('"').next())
            .filter(|s| s.ends_with(".js"))
            .expect("embedded JS bundle path");
        let js = String::from_utf8(
            BlackboxUiAssets::get(&format!("assets/{asset_rel}"))
                .unwrap()
                .data
                .to_vec(),
        )
        .expect("utf8 js bundle");
        let cleared = clear_embedded_supabase_config(&js)
            .expect("embedded bundle should contain Supabase constants");
        assert!(!cleared.contains(EMBEDDED_SUPABASE_URL));
        assert!(!cleared.contains(EMBEDDED_SUPABASE_ANON_KEY));
    }
}

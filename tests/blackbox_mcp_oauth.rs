use axum::http::StatusCode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use softprobe_runtime::config::Config;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::{ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use softprobe_server::domain::WorkspaceId;
use softprobe_server::gateway::{GatewayConfig, GatewayState};
use softprobe_server::replay::default_replay_http_client;
use softprobe_server::routes::{create_thelake_blackbox_mcp_app, create_unified_app_with_gateway};
use std::str::FromStr;
use std::sync::Arc;
use tempfile::TempDir;
use uuid::Uuid;

const ORIGIN: &str = "https://blackbox.softprobe.ai";
const REDIRECT: &str = "http://127.0.0.1:4444/callback";

fn thelake_config(temp: &TempDir, pg_dsn: &str, lake_schema: &str) -> Config {
    let mut config = Config::default();
    config.ingest.flush_interval_seconds = 0;
    config.maintenance.enabled = false;
    config.maintenance.metadata_enabled = false;
    config.shrink_pools_for_tests();
    config.query.cache_dir = Some(temp.path().join("cache").to_string_lossy().into_owned());
    let duck_dir = temp.path().join("ducklake");
    std::fs::create_dir_all(duck_dir.join("data")).expect("create ducklake data dir");
    let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
    let dist_ext = manifest_dir.join("../thelake/dist/ducklake.duckdb_extension");
    let target_ext =
        manifest_dir.join("../thelake/target/ducklake-extension/ducklake.duckdb_extension");
    let ext_path = if dist_ext.exists() {
        dist_ext
    } else {
        target_ext
    };
    config.ducklake.metadata_path = pg_dsn.to_string();
    config.ducklake.metadata_schema = lake_schema.to_string();
    config.ducklake.data_path = format!("{}/", duck_dir.join("data").to_string_lossy());
    config.ducklake.extension_path = ext_path.to_string_lossy().into_owned();
    config.ducklake.workspace_scope_mode = WorkspaceScopeMode::Shared;
    config
}

/// Serves the Blackbox MCP listener in local auth mode (no bearer needed for `/oauth/complete`).
async fn spawn_mcp_listener(temp: &TempDir) -> String {
    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL").unwrap_or_else(|_| {
        "host=127.0.0.1 port=5432 user=ducklake password=ducklake dbname=ducklake sslmode=disable"
            .to_string()
    });
    let suffix = Uuid::new_v4().simple().to_string();
    let config = Arc::new(thelake_config(temp, &pg_dsn, &format!("lake_oa_{suffix}")));
    let mut gw_cfg =
        GatewayConfig::local_default(WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap());
    gw_cfg.explorer_public_url = Some(ORIGIN.to_string());
    let gw_state = GatewayState::new(gw_cfg, default_replay_http_client().expect("http client"));
    let workspace_id = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
    let (_app, _lake, arex_state) = create_unified_app_with_gateway(
        config.clone(),
        None,
        ArexAuthConfig::local_with(workspace_id),
        Some(gw_state),
    )
    .await
    .expect("build local unified app");
    let router = create_thelake_blackbox_mcp_app(arex_state, config.server.max_body_size);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    base
}

#[tokio::test]
async fn blackbox_mcp_oauth_hardening_over_http() {
    let temp = TempDir::new().expect("tempdir");
    let base = spawn_mcp_listener(&temp).await;
    let client = reqwest::Client::new();

    // Metadata advertises CIMD and RFC 9207 `iss`.
    let meta: Value = client
        .get(format!("{base}/.well-known/oauth-authorization-server"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(meta["client_id_metadata_document_supported"], true);
    assert_eq!(meta["authorization_response_iss_parameter_supported"], true);
    assert_eq!(meta["issuer"], ORIGIN);
    assert!(
        meta["registration_endpoint"].is_string(),
        "DCR stays advertised"
    );

    // DCR accepts `application_type` and still works without it.
    let register = |body: Value| {
        let client = client.clone();
        let url = format!("{base}/oauth/register");
        async move { client.post(url).json(&body).send().await.unwrap() }
    };
    let native =
        register(json!({ "redirect_uris": [REDIRECT], "application_type": "native" })).await;
    assert_eq!(native.status(), StatusCode::CREATED);
    let native: Value = native.json().await.unwrap();
    assert_eq!(native["application_type"], "native");
    let legacy = register(json!({ "redirect_uris": [REDIRECT] })).await;
    assert_eq!(legacy.status(), StatusCode::CREATED);
    let legacy: Value = legacy.json().await.unwrap();
    assert!(legacy.get("application_type").is_none());
    let bad = register(json!({ "redirect_uris": [REDIRECT], "application_type": "desktop" })).await;
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    // /oauth/complete redirects with `code`, `state`, and `iss`; the code redeems for a token.
    let verifier = "pkce_verifier_value_that_is_over_forty_three_chars_long_123456";
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let client_id = native["client_id"].as_str().unwrap();
    let complete: Value = client
        .post(format!("{base}/oauth/complete"))
        .json(&json!({
            "client_id": client_id,
            "redirect_uri": REDIRECT,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": "xyz",
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let redirect = url::Url::parse(complete["redirect_url"].as_str().unwrap()).unwrap();
    let param = |k: &str| {
        redirect
            .query_pairs()
            .find(|(name, _)| name == k)
            .map(|(_, v)| v.into_owned())
    };
    assert_eq!(param("iss").as_deref(), Some(ORIGIN));
    assert_eq!(param("state").as_deref(), Some("xyz"));
    let token = client
        .post(format!("{base}/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", &param("code").unwrap()),
            ("redirect_uri", REDIRECT),
            ("client_id", client_id),
            ("code_verifier", verifier),
        ])
        .send()
        .await
        .unwrap();
    assert_eq!(token.status(), StatusCode::OK);

    // Non-https and non-fetchable CIMD client IDs are rejected on every client-facing endpoint.
    for bad_id in [
        "http://client.example.test/client.json",
        "https://client.example.test",
        "https://127.0.0.1/client.json",
        "https://localhost/client.json",
        "https://user:pw@client.example.test/client.json",
        "ftp://client.example.test/client.json",
    ] {
        let res = client
            .post(format!("{base}/oauth/complete"))
            .json(&json!({
                "client_id": bad_id,
                "redirect_uri": REDIRECT,
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{bad_id}");
        let res = client
            .post(format!("{base}/oauth/token"))
            .form(&[
                ("grant_type", "authorization_code"),
                ("code", "x"),
                ("redirect_uri", REDIRECT),
                ("client_id", bad_id),
                ("code_verifier", verifier),
            ])
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{bad_id}");
    }

    // The listener's outer CORS layer answers preflights (`*`), so the new headers pass here.
    // The explicit per-header list from `apply_mcp_cors` is asserted in the `blackbox_mcp` unit tests.
    let preflight = client
        .request(reqwest::Method::OPTIONS, format!("{base}/mcp"))
        .header("origin", "https://claude.ai")
        .header("access-control-request-method", "POST")
        .header(
            "access-control-request-headers",
            "mcp-method, mcp-name, mcp-param-x",
        )
        .send()
        .await
        .unwrap();
    assert!(preflight.status().is_success(), "{}", preflight.status());
    let allowed = preflight
        .headers()
        .get("access-control-allow-headers")
        .and_then(|v| v.to_str().ok())
        .unwrap();
    assert!(
        allowed.trim() == "*" || allowed.to_ascii_lowercase().contains("mcp-method"),
        "{allowed}"
    );
}

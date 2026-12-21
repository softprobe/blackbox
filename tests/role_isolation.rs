use axum::http::StatusCode;
use chrono::Utc;
use serde_json::{json, Value};
use softprobe_runtime::config::Config;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::{ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use softprobe_server::crypto::sign_jwt_hs256;
use softprobe_server::domain::WorkspaceId;
use softprobe_server::gateway::{GatewayConfig, GatewayRepository, GatewayState};
use softprobe_server::replay::default_replay_http_client;
use softprobe_server::roles::ServerRoleSet;
use softprobe_server::routes::{
    create_blackbox_ui_app, create_thelake_blackbox_mcp_app,
    create_unified_app_with_gateway_and_roles,
};
use std::str::FromStr;
use std::sync::Arc;
use tempfile::TempDir;
use uuid::Uuid;

const TEST_SECRET: &str = "role-isolation-hmac-secret-32chars";
const SUPA_JWT_SECRET: &str = "role-isolation-supa-jwt-secret-32b";
const ENCRYPTION_SECRET: &str = "0123456789abcdef0123456789abcdef";

fn mint_supabase_user_jwt(user_id: &str, email: &str) -> String {
    let now = Utc::now().timestamp();
    sign_jwt_hs256(
        &json!({
            "iss": "https://auth.example.test/auth/v1",
            "aud": "authenticated",
            "sub": user_id,
            "email": email,
            "iat": now,
            "exp": now + 3600,
        }),
        SUPA_JWT_SECRET,
    )
    .expect("sign supabase jwt")
}

fn mint_workspace_assertion(workspace_id: &str) -> String {
    let now = Utc::now().timestamp();
    sign_jwt_hs256(
        &json!({
            "iss": "softprobe-edge",
            "aud": "sp-backend",
            "sub": "role-isolation-user",
            "workspace_id": workspace_id,
            "roles": ["owner"],
            "iat": now,
            "exp": now + 600,
        }),
        TEST_SECRET,
    )
    .expect("sign workspace assertion")
}

fn mint_ingest_only_assertion(workspace_id: &str) -> String {
    let now = Utc::now().timestamp();
    sign_jwt_hs256(
        &json!({
            "iss": "softprobe-edge",
            "aud": "sp-backend",
            "sub": "role-isolation-agent",
            "workspace_id": workspace_id,
            "agent_id": "agent-role-iso-1",
            "agent_name": "role-iso-agent",
            "capabilities": ["ingest"],
            "roles": ["member"],
            "iat": now,
            "exp": now + 600,
        }),
        TEST_SECRET,
    )
    .expect("sign ingest-only assertion")
}

fn mint_mcp_oauth_jwt(user_id: &str, email: &str, workspace_id: Option<&str>) -> String {
    let now = Utc::now().timestamp();
    let mut claims = json!({
        "iss": "softprobe-explorer-mcp",
        "aud": "mcp-oauth-access",
        "sub": user_id,
        "email": email,
        "iat": now,
        "exp": now + 3600,
    });
    if let Some(ws) = workspace_id {
        claims["workspace_id"] = json!(ws);
    }
    sign_jwt_hs256(&claims, TEST_SECRET).expect("sign mcp oauth jwt")
}

fn build_test_thelake_config(temp: &TempDir, pg_dsn: &str, lake_schema: &str) -> Config {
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

async fn spawn_router(router: axum::Router) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let base = format!("http://{}", listener.local_addr().unwrap());
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (base, task)
}

fn is_not_mounted(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
    )
}

async fn assert_probe_not_mounted(
    client: &reqwest::Client,
    role_name: &str,
    base: &str,
    method: reqwest::Method,
    path: &str,
) {
    let resp = client
        .request(method.clone(), format!("{base}{path}"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert!(
        is_not_mounted(resp.status()),
        "role={role_name} expected 404/405 for {method} {path}, got {}",
        resp.status()
    );
}

#[tokio::test]
async fn isolated_roles_only_mount_own_routes_and_unify_auth_config() {
    std::env::set_var("ASSERTION_HMAC_SECRET", TEST_SECRET);
    std::env::set_var("INGESTION_KEY_ENCRYPTION_KEY", ENCRYPTION_SECRET);

    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL").unwrap_or_else(|_| {
        "host=127.0.0.1 port=5432 user=ducklake password=ducklake dbname=ducklake sslmode=disable"
            .to_string()
    });
    let suffix = Uuid::new_v4().simple().to_string();
    let lake_schema = format!("lake_role_iso_{suffix}");
    let gw_schema = format!("ws_role_iso_{suffix}");
    let temp = TempDir::new().expect("tempdir");

    let config = Arc::new(build_test_thelake_config(&temp, &pg_dsn, &lake_schema));
    let gw_repo = GatewayRepository::connect_and_migrate(&pg_dsn, &gw_schema, 4)
        .await
        .expect("migrate gateway schema");
    let drop_pool = gw_repo.pool().clone();

    let mut gw_cfg =
        GatewayConfig::local_default(WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap());
    gw_cfg.workspace_db_schema = gw_schema.clone();
    gw_cfg.supabase_jwt_secret = Some(SUPA_JWT_SECRET.to_string());
    gw_cfg.assertion_hmac_secret = TEST_SECRET.to_string();
    gw_cfg.ingestion_key_encryption_key = Some(ENCRYPTION_SECRET.to_string());

    let http_client = default_replay_http_client().expect("http client");
    let mut gw_state = GatewayState::new(gw_cfg, http_client).with_repo(gw_repo.clone());

    let owner_uid = Uuid::new_v4().to_string();
    let owner_jwt = mint_supabase_user_jwt(&owner_uid, "role-owner@softprobe.ai");

    let client = reqwest::Client::new();

    // Seed one workspace + ingestion key using `admin` so we can verify authenticated
    // requests across isolated `ingest`, `query`, `admin`, and `mcp` listeners.
    let (admin_app, _, _) = create_unified_app_with_gateway_and_roles(
        config.clone(),
        None,
        ArexAuthConfig::cloud_with_loopback_for_test(),
        Some(gw_state.clone()),
        &ServerRoleSet::parse("admin").unwrap(),
    )
    .await
    .expect("build admin app");
    let (admin_seed_base, t_admin_seed) = spawn_router(admin_app).await;
    let ws_resp = client
        .post(format!("{admin_seed_base}/api/workspaces"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "name": "Role Isolation Team" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ws_resp.status(), StatusCode::CREATED);
    let ws_json: Value = ws_resp.json().await.unwrap();
    let ws_id = ws_json["workspace"]["id"].as_str().unwrap().to_string();
    let ws_assertion = mint_workspace_assertion(&ws_id);
    let score_config_id = Uuid::new_v4().to_string();
    let config_response = client
        .post(format!("{admin_seed_base}/v1/score-configs"))
        .bearer_auth(&ws_assertion)
        .json(&json!({
            "config_id": score_config_id,
            "timestamp": Utc::now(),
            "name": "role-check",
            "data_type": "boolean",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(config_response.status(), StatusCode::CREATED);
    let configs: Value = client
        .get(format!("{admin_seed_base}/v1/score-configs"))
        .bearer_auth(&ws_assertion)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(configs["items"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| { item["config_id"].as_str() == Some(score_config_id.as_str()) }));
    let key_resp: Value = client
        .post(format!(
            "{admin_seed_base}/api/workspaces/{ws_id}/ingestion-keys"
        ))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "name": "role-iso-key" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let spk = key_resp["ingestionKey"].as_str().unwrap().to_string();
    gw_state.config.demo_agent_ingestion_key = Some(spk.clone());
    t_admin_seed.abort();

    let ingest_assertion = mint_ingest_only_assertion(&ws_id);
    let mcp_jwt = mint_mcp_oauth_jwt(&owner_uid, "role-owner@softprobe.ai", None);
    let no_ws_uid = Uuid::new_v4().to_string();
    let no_ws_supa_jwt = mint_supabase_user_jwt(&no_ws_uid, "outsider@softprobe.ai");
    let mcp_wrong_ws_jwt = mint_mcp_oauth_jwt(
        &owner_uid,
        "role-owner@softprobe.ai",
        Some(&Uuid::new_v4().to_string()),
    );
    let from_rfc3339 = (Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
    let to_rfc3339 = (Utc::now() + chrono::Duration::hours(1)).to_rfc3339();

    for role_name in ["ingest", "query", "admin", "mcp", "ui", "worker"] {
        let role_set = ServerRoleSet::parse(role_name).unwrap();
        let (app, _, arex_state) = create_unified_app_with_gateway_and_roles(
            config.clone(),
            None,
            ArexAuthConfig::cloud_with_loopback_for_test(),
            Some(gw_state.clone()),
            &role_set,
        )
        .await
        .unwrap_or_else(|e| panic!("build {role_name} app: {e}"));
        let (base, t_app) = spawn_router(app).await;

        assert_eq!(
            client
                .get(format!("{base}/health"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK,
            "role={role_name} GET /health"
        );
        assert_eq!(
            client
                .get(format!("{base}/ready"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK,
            "role={role_name} GET /ready"
        );

        let auth_cfg = client
            .get(format!("{base}/api/auth/config"))
            .send()
            .await
            .unwrap();
        if matches!(role_name, "admin" | "ui") {
            assert_eq!(
                auth_cfg.status(),
                StatusCode::OK,
                "role={role_name} GET /api/auth/config"
            );
            let cfg_json: Value = auth_cfg.json().await.unwrap();
            assert_eq!(cfg_json["authMode"], "supabase");
        } else {
            assert_eq!(
                auth_cfg.status(),
                StatusCode::NOT_FOUND,
                "role={role_name} GET /api/auth/config must be 404"
            );
        }

        match role_name {
            "ingest" => {
                let response = client
                    .post(format!("{base}/v1/scores"))
                    .bearer_auth(&ws_assertion)
                    .json(&json!({
                        "score_id": Uuid::new_v4(),
                        "timestamp": Utc::now(),
                        "session_id": "role-isolation",
                        "name": "role-check",
                        "data_type": "boolean",
                        "boolean_value": true,
                        "config_id": score_config_id,
                        "source": "api",
                    }))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::CREATED);
                assert_eq!(
                    client
                        .post(format!("{base}/v1/traces"))
                        .json(&json!({}))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/traces"))
                        .bearer_auth(&spk)
                        .json(&json!({ "resourceSpans": [] }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/metrics"))
                        .json(&json!({}))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/metrics"))
                        .bearer_auth(&spk)
                        .json(&json!({ "resourceMetrics": [] }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/traces"))
                        .bearer_auth(&ingest_assertion)
                        .json(&json!({ "resourceSpans": [] }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/traces"))
                        .header("x-softprobe-demo", "1")
                        .json(&json!({ "resourceSpans": [] }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::FORBIDDEN
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/traces"))
                        .header(ASSERTION_HEADER, "invalid.assertion.token")
                        .json(&json!({ "resourceSpans": [] }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/logs"))
                        .json(&json!({}))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/scores"))
                        .json(&json!({}))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
                for (method, path) in [
                    (reqwest::Method::POST, "/v1/traces/search"),
                    (reqwest::Method::POST, "/v1/sessions/search"),
                    (reqwest::Method::GET, "/v1/score-configs"),
                    (reqwest::Method::GET, "/api/workspaces"),
                    (reqwest::Method::POST, "/mcp"),
                    (
                        reqwest::Method::GET,
                        "/.well-known/oauth-protected-resource",
                    ),
                    (reqwest::Method::GET, "/v1/arex/test-cases"),
                ] {
                    assert_probe_not_mounted(&client, role_name, &base, method, path).await;
                }

                let (split_base, t_split) = spawn_router(create_thelake_blackbox_mcp_app(
                    arex_state.clone(),
                    config.server.max_body_size,
                ))
                .await;
                assert_eq!(
                    client
                        .post(format!("{split_base}/v1/metrics"))
                        .bearer_auth(&spk)
                        .json(&json!({ "resourceMetrics": [] }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_probe_not_mounted(
                    &client,
                    "ingest-split",
                    &split_base,
                    reqwest::Method::POST,
                    "/v1/traces/search",
                )
                .await;
                assert_probe_not_mounted(
                    &client,
                    "ingest-split",
                    &split_base,
                    reqwest::Method::POST,
                    "/mcp",
                )
                .await;
                t_split.abort();
            }
            "query" => {
                assert_eq!(
                    client
                        .post(format!("{base}/v1/traces/search"))
                        .json(&json!({}))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/traces/search"))
                        .header(ASSERTION_HEADER, &ws_assertion)
                        .json(&json!({
                            "version": 1,
                            "scope": "traces",
                            "timeRange": { "from": from_rfc3339, "to": to_rfc3339 },
                            "limit": 5
                        }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .header(ASSERTION_HEADER, &ws_assertion)
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .bearer_auth(&ws_assertion)
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .bearer_auth(&owner_jwt)
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .header(
                            reqwest::header::AUTHORIZATION,
                            format!("bearer {owner_jwt}")
                        )
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .bearer_auth(&no_ws_supa_jwt)
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::FORBIDDEN
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .bearer_auth(&mcp_jwt)
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .bearer_auth(&mcp_wrong_ws_jwt)
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::FORBIDDEN
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .header("x-softprobe-demo", "1")
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .bearer_auth(&spk)
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::FORBIDDEN
                );
                assert_eq!(
                    client
                        .post(format!("{base}/v1/sessions/search"))
                        .bearer_auth(&ingest_assertion)
                        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 5 }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::FORBIDDEN
                );
                for (method, path) in [
                    (reqwest::Method::POST, "/v1/traces"),
                    (reqwest::Method::POST, "/v1/logs"),
                    (reqwest::Method::POST, "/v1/scores"),
                    (reqwest::Method::POST, "/v1/metrics"),
                    (reqwest::Method::GET, "/v1/score-configs"),
                    (reqwest::Method::GET, "/api/workspaces"),
                    (reqwest::Method::POST, "/mcp"),
                    (
                        reqwest::Method::GET,
                        "/.well-known/oauth-protected-resource",
                    ),
                    (reqwest::Method::GET, "/v1/arex/test-cases"),
                ] {
                    assert_probe_not_mounted(&client, role_name, &base, method, path).await;
                }
            }
            "admin" => {
                assert_eq!(
                    client
                        .get(format!("{base}/api/workspaces"))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
                assert_eq!(
                    client
                        .get(format!("{base}/api/workspaces"))
                        .bearer_auth(&owner_jwt)
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .get(format!("{base}/api/workspaces"))
                        .header(
                            reqwest::header::AUTHORIZATION,
                            format!("bearer {owner_jwt}")
                        )
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .get(format!("{base}/api/agents"))
                        .bearer_auth(&owner_jwt)
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .get(format!("{base}/api/agents"))
                        .header("x-softprobe-demo", "1")
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                assert_eq!(
                    client
                        .post(format!("{base}/api/agents"))
                        .header("x-softprobe-demo", "1")
                        .json(&json!({ "name": "blocked" }))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::FORBIDDEN
                );
                assert_eq!(
                    client
                        .get(format!("{base}/v1/score-configs"))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::UNAUTHORIZED
                );
                assert_eq!(
                    client
                        .get(format!("{base}/v1/promotions/recommendations"))
                        .bearer_auth(&owner_jwt)
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                for (method, path) in [
                    (reqwest::Method::POST, "/v1/traces"),
                    (reqwest::Method::POST, "/v1/metrics"),
                    (reqwest::Method::POST, "/v1/traces/search"),
                    (reqwest::Method::POST, "/v1/sessions/search"),
                    (reqwest::Method::POST, "/mcp"),
                    (
                        reqwest::Method::GET,
                        "/.well-known/oauth-protected-resource",
                    ),
                    (reqwest::Method::POST, "/oauth/register"),
                    (reqwest::Method::GET, "/v1/arex/test-cases"),
                ] {
                    assert_probe_not_mounted(&client, role_name, &base, method, path).await;
                }
            }
            "mcp" => {
                let unauth_mcp = client
                    .post(format!("{base}/mcp"))
                    .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize"}))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(unauth_mcp.status(), StatusCode::UNAUTHORIZED);
                assert_eq!(
                    client
                        .get(format!("{base}/.well-known/oauth-protected-resource"))
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::OK
                );
                let tool_call: Value = client
                    .post(format!("{base}/mcp"))
                    .bearer_auth(&owner_jwt)
                    .json(&json!({
                        "jsonrpc": "2.0",
                        "id": 2,
                        "method": "tools/call",
                        "params": { "name": "search_traces", "arguments": { "limit": 5 } }
                    }))
                    .send()
                    .await
                    .unwrap()
                    .json()
                    .await
                    .unwrap();
                assert_eq!(
                    tool_call["result"]["isError"], false,
                    "mcp internal query failed: {tool_call}"
                );
                for (method, path) in [
                    (reqwest::Method::POST, "/v1/traces"),
                    (reqwest::Method::POST, "/v1/metrics"),
                    (reqwest::Method::POST, "/v1/traces/search"),
                    (reqwest::Method::POST, "/v1/sessions/search"),
                    (reqwest::Method::GET, "/v1/score-configs"),
                    (reqwest::Method::GET, "/api/workspaces"),
                    (reqwest::Method::GET, "/v1/arex/test-cases"),
                ] {
                    assert_probe_not_mounted(&client, role_name, &base, method, path).await;
                }
            }
            "ui" | "worker" => {
                for (method, path) in [
                    (reqwest::Method::POST, "/v1/traces"),
                    (reqwest::Method::POST, "/v1/metrics"),
                    (reqwest::Method::POST, "/v1/traces/search"),
                    (reqwest::Method::POST, "/v1/sessions/search"),
                    (reqwest::Method::GET, "/v1/score-configs"),
                    (reqwest::Method::GET, "/api/workspaces"),
                    (reqwest::Method::POST, "/mcp"),
                    (
                        reqwest::Method::GET,
                        "/.well-known/oauth-protected-resource",
                    ),
                    (reqwest::Method::GET, "/v1/arex/test-cases"),
                ] {
                    assert_probe_not_mounted(&client, role_name, &base, method, path).await;
                }

                if role_name == "ui" {
                    let (bb_ui_base, t_bb_ui) = spawn_router(create_blackbox_ui_app(
                        arex_state.clone(),
                        config.server.max_body_size,
                    ))
                    .await;
                    let bb_root = client.get(&bb_ui_base).send().await.unwrap();
                    assert_eq!(bb_root.status(), StatusCode::OK);
                    assert_eq!(
                        client
                            .get(format!("{bb_ui_base}/api/auth/config"))
                            .send()
                            .await
                            .unwrap()
                            .status(),
                        StatusCode::OK
                    );
                    assert_eq!(
                        client
                            .get(format!("{bb_ui_base}/health"))
                            .send()
                            .await
                            .unwrap()
                            .status(),
                        StatusCode::OK
                    );
                    for (method, path) in [
                        (reqwest::Method::POST, "/v1/traces"),
                        (reqwest::Method::POST, "/v1/logs"),
                        (reqwest::Method::POST, "/v1/metrics"),
                        (reqwest::Method::POST, "/v1/scores"),
                        (reqwest::Method::POST, "/v1/traces/search"),
                        (reqwest::Method::POST, "/v1/sessions/search"),
                        (reqwest::Method::GET, "/v1/fields"),
                        (reqwest::Method::GET, "/api/search"),
                        (reqwest::Method::GET, "/v1/score-configs"),
                        (reqwest::Method::GET, "/v1/promotions/recommendations"),
                        (reqwest::Method::GET, "/api/workspaces"),
                        (reqwest::Method::GET, "/api/agents"),
                        (reqwest::Method::POST, "/mcp"),
                        (
                            reqwest::Method::GET,
                            "/.well-known/oauth-protected-resource",
                        ),
                        (reqwest::Method::POST, "/oauth/register"),
                    ] {
                        assert_probe_not_mounted(
                            &client,
                            "blackbox-ui-only",
                            &bb_ui_base,
                            method,
                            path,
                        )
                        .await;
                    }
                    t_bb_ui.abort();
                }
            }
            _ => unreachable!(),
        }

        t_app.abort();
    }

    let (full_app, _, full_arex_state) = create_unified_app_with_gateway_and_roles(
        config.clone(),
        None,
        ArexAuthConfig::cloud_with_loopback_for_test(),
        Some(gw_state.clone()),
        &ServerRoleSet::all(),
    )
    .await
    .expect("build all roles app");
    drop(full_app);
    let (bb_all_base, t_bb_all) = spawn_router(create_blackbox_ui_app(
        full_arex_state,
        config.server.max_body_size,
    ))
    .await;
    assert_eq!(
        client
            .get(format!("{bb_all_base}/api/search/tags"))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .get(format!("{bb_all_base}/v1/promotions/recommendations"))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .get(format!("{bb_all_base}/v1/meta"))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .get(format!("{bb_all_base}/api/auth/config"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    t_bb_all.abort();

    for schema in [lake_schema, gw_schema] {
        let _ = sqlx::query(&format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE"))
            .execute(&drop_pool)
            .await;
    }
}

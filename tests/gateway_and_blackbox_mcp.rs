use axum::http::StatusCode;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use softprobe_runtime::config::Config;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::{ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use softprobe_server::crypto::{sign_jwt_hs256, DEV_ASSERTION_SECRET};
use softprobe_server::domain::WorkspaceId;
use softprobe_server::gateway::middleware::{
    mint_gateway_assertion, GatewayAppState, INTERNAL_EXPLORER_AUD, INTERNAL_THELAKE_ISS,
};
use softprobe_server::gateway::{
    GatewayConfig, GatewayRepository, GatewayState, InviteEmailProvider,
};
use softprobe_server::replay::default_replay_http_client;
use softprobe_server::roles::ServerRoleSet;
use softprobe_server::routes::{
    create_blackbox_ui_app, create_thelake_blackbox_mcp_app, create_unified_app_with_gateway,
    create_unified_app_with_gateway_and_roles,
};
use std::str::FromStr;
use std::sync::Arc;
use tempfile::TempDir;
use uuid::Uuid;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const TEST_SECRET: &str = "gw-bb-mcp-test-hmac-secret-32chars";
const SUPA_JWT_SECRET: &str = "supa-test-jwt-secret-must-be-32bytes";
const EVAL_HMAC_SECRET: &str = "eval-runner-hmac-secret-32bytes";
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

fn mint_internal_thelake_assertion(cap: &str) -> String {
    let now = Utc::now().timestamp();
    sign_jwt_hs256(
        &json!({
            "iss": INTERNAL_THELAKE_ISS,
            "aud": INTERNAL_EXPLORER_AUD,
            "sub": "thelake-worker",
            "capabilities": [cap],
            "iat": now,
            "exp": now + 300,
        }),
        TEST_SECRET,
    )
    .expect("sign internal assertion")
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
    let ext_path = std::env::var_os("DUCKLAKE_EXTENSION_PATH")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            if dist_ext.exists() {
                dist_ext
            } else {
                target_ext
            }
        });
    config.ducklake.metadata_path = pg_dsn.to_string();
    config.ducklake.metadata_schema = lake_schema.to_string();
    config.ducklake.data_path = format!("{}/", duck_dir.join("data").to_string_lossy());
    config.ducklake.extension_path = ext_path.to_string_lossy().into_owned();
    config.ducklake.workspace_scope_mode = WorkspaceScopeMode::Shared;
    config
}

fn extract_js_asset_path(html: &str) -> String {
    let start = html
        .find("/assets/")
        .expect("vite html references /assets/");
    let tail = &html[start..];
    let end = tail
        .find('"')
        .or_else(|| tail.find('\''))
        .expect("asset quote");
    tail[..end].to_string()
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

#[tokio::test]
async fn separated_listeners_gateway_crud_spk_ingest_and_blackbox_mcp_oauth() {
    std::env::set_var("ASSERTION_HMAC_SECRET", TEST_SECRET);
    std::env::set_var("INGESTION_KEY_ENCRYPTION_KEY", ENCRYPTION_SECRET);
    std::env::set_var("SLACK_TOKEN_ENCRYPTION_KEY", ENCRYPTION_SECRET);

    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL").unwrap_or_else(|_| {
        "host=127.0.0.1 port=5432 user=ducklake password=ducklake dbname=ducklake sslmode=disable"
            .to_string()
    });
    let suffix = Uuid::new_v4().simple().to_string();
    let lake_schema = format!("lake_gw_{suffix}");
    let gw_schema = format!("ws_gw_{suffix}");
    let temp = TempDir::new().expect("tempdir");

    let config = Arc::new(build_test_thelake_config(&temp, &pg_dsn, &lake_schema));
    let gw_repo = GatewayRepository::connect_and_migrate(&pg_dsn, &gw_schema, 4)
        .await
        .expect("migrate gateway schema");
    let drop_pool = gw_repo.pool().clone();

    let upstream_mock = MockServer::start().await;
    Mock::given(method("GET"))
        .and(path("/auth/v1/.well-known/jwks.json"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "keys": [] })))
        .mount(&upstream_mock)
        .await;
    Mock::given(method("POST"))
        .and(path("/emails"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "id": "email-1" })))
        .mount(&upstream_mock)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/submit"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({ "messageId": "ee-1" })))
        .mount(&upstream_mock)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/oauth.v2.access"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "access_token": "xoxb-test-slack-token",
            "team": { "id": "T123", "name": "Softprobe QA" },
            "bot_user_id": "U_BOT",
            "incoming_webhook": { "channel_id": "C123", "channel": "#alerts" }
        })))
        .mount(&upstream_mock)
        .await;
    Mock::given(method("GET"))
        .and(path("/api/users.conversations"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channels": [{ "id": "C123", "name": "alerts", "is_private": false, "is_member": true }]
        })))
        .mount(&upstream_mock)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/chat.postMessage"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "ok": true,
            "channel": "C123",
            "ts": "1700000000.000100"
        })))
        .mount(&upstream_mock)
        .await;
    Mock::given(method("GET"))
        .and(path("/v1/instances"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "instances": [{ "id": "lisa-1", "name": "checkout-runner", "status": "running" }]
        })))
        .mount(&upstream_mock)
        .await;
    Mock::given(method("POST"))
        .and(path("/v1/instances"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({
            "instance": { "id": "lisa-1", "name": "checkout-runner", "status": "provisioning" }
        })))
        .mount(&upstream_mock)
        .await;

    let mut gw_cfg =
        GatewayConfig::local_default(WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap());
    gw_cfg.workspace_db_schema = gw_schema.clone();
    gw_cfg.supabase_url = Some(upstream_mock.uri());
    gw_cfg.supabase_anon_key = Some("supa-test-anon-key".to_string());
    gw_cfg.supabase_service_role_key = Some("supa-service-role-key".to_string());
    gw_cfg.supabase_jwt_secret = Some(SUPA_JWT_SECRET.to_string());
    gw_cfg.assertion_hmac_secret = TEST_SECRET.to_string();
    gw_cfg.ingestion_key_encryption_key = Some(ENCRYPTION_SECRET.to_string());
    gw_cfg.slack_token_encryption_key = Some(ENCRYPTION_SECRET.to_string());
    gw_cfg.eval_runner_hmac_secret = Some(EVAL_HMAC_SECRET.to_string());
    gw_cfg.invite_email_provider = InviteEmailProvider::Resend;
    gw_cfg.resend_api_key = Some("re_test_key".to_string());
    gw_cfg.resend_api_url = upstream_mock.uri();
    gw_cfg.explorer_public_url = Some("https://blackbox.softprobe.ai".to_string());
    gw_cfg.slack_client_id = Some("slack-cid".to_string());
    gw_cfg.slack_client_secret = Some("slack-csec".to_string());
    gw_cfg.slack_oauth_redirect_url =
        Some("https://blackbox.softprobe.ai/api/integrations/slack/oauth/callback".to_string());
    gw_cfg.slack_api_base = upstream_mock.uri();
    gw_cfg.lisavm_base_url = Some(upstream_mock.uri());
    gw_cfg.lisavm_api_token = Some("lisa-admin-secret".to_string());

    let http_client = default_replay_http_client().expect("http client");
    let gw_state = GatewayState::new(gw_cfg, http_client).with_repo(gw_repo.clone());

    let (unified_app, _lake_state, arex_state) = create_unified_app_with_gateway(
        config.clone(),
        None,
        ArexAuthConfig::cloud_with_loopback_for_test(),
        Some(gw_state.clone()),
    )
    .await
    .expect("build cloud unified app");

    let (admin_app, _admin_lake_state, _admin_arex_state) =
        create_unified_app_with_gateway_and_roles(
            config.clone(),
            None,
            ArexAuthConfig::cloud_with_loopback_for_test(),
            Some(gw_state),
            &ServerRoleSet::parse("admin").unwrap(),
        )
        .await
        .expect("build admin unified app");

    let max_body = config.server.max_body_size;
    let (unified_base, t_unified) = spawn_router(unified_app).await;
    let (thelake_base, t_thelake) = spawn_router(create_thelake_blackbox_mcp_app(
        arex_state.clone(),
        max_body,
    ))
    .await;
    let (gw_base, t_gw) = spawn_router(admin_app).await;
    let (bb_ui_base, t_bb_ui) =
        spawn_router(create_blackbox_ui_app(arex_state.clone(), max_body)).await;

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();

    // 1. Separated role routers: SPAs vs APIs vs MCP servers
    let bb_cfg: Value = client
        .get(format!("{bb_ui_base}/api/auth/config"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bb_cfg["authMode"], "supabase");

    let gw_cfg_resp: Value = client
        .get(format!("{gw_base}/api/auth/config"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(gw_cfg_resp["authMode"], "supabase");

    assert_eq!(
        client.get(&bb_ui_base).send().await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let bb_root = client
        .get(format!("{bb_ui_base}/explorer"))
        .send()
        .await
        .unwrap();
    assert_eq!(bb_root.status(), StatusCode::OK);
    let bb_html = bb_root.text().await.unwrap();
    assert!(bb_html.contains("<!doctype html>") || bb_html.contains("<html"));
    assert!(!bb_html.contains("<title>Softprobe Arex</title>"));
    let bb_asset = extract_js_asset_path(&bb_html);
    let bb_js_resp = client
        .get(format!("{bb_ui_base}{bb_asset}"))
        .send()
        .await
        .unwrap();
    assert_eq!(bb_js_resp.status(), StatusCode::OK);
    assert_eq!(
        bb_js_resp
            .headers()
            .get(reqwest::header::CACHE_CONTROL)
            .and_then(|v| v.to_str().ok()),
        Some("no-store")
    );
    let bb_js = bb_js_resp.text().await.unwrap();
    assert!(bb_js.contains(&upstream_mock.uri()));
    assert!(bb_js.contains("supa-test-anon-key"));
    assert!(!bb_js.contains("gfrjibanaxnkcanmhvwk.supabase.co"));
    assert_eq!(
        client
            .get(format!("{bb_ui_base}/oauth/authorize?client_id=test"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // 2. Security: Header spoofing is stripped & Demo mode is strictly read-only.
    let spoofed = client
        .get(format!("{gw_base}/api/workspaces"))
        .header(
            ASSERTION_HEADER,
            mint_internal_thelake_assertion("resolve_ingestion_key"),
        )
        .header("x-user-id", "11111111-1111-4111-8111-111111111111")
        .send()
        .await
        .unwrap();
    assert_eq!(spoofed.status(), StatusCode::UNAUTHORIZED);

    assert_eq!(
        client
            .get(format!("{gw_base}/api/ops/findings"))
            .header("x-softprobe-demo", "1")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!("{gw_base}/api/agents"))
            .header("x-softprobe-demo", "1")
            .json(&json!({ "name": "evil" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    assert_eq!(
        client
            .post(format!("{gw_base}/api/ops/policies/evaluate-session"))
            .header("x-softprobe-demo", "1")
            .json(&json!({ "sessionId": "ses-demo" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    assert!(client
        .get(format!("{bb_ui_base}/oauth/authorize/"))
        .query(&[
            ("client_id", "test"),
            ("redirect_uri", "http://127.0.0.1:4444/cb")
        ])
        .send()
        .await
        .unwrap()
        .status()
        .is_success());

    // Supabase mode without non-dev assertion secret fails closed (`try_assertion_secret() == None`)
    let mut insecure_supa_cfg =
        GatewayConfig::local_default(WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap());
    insecure_supa_cfg.auth_mode = softprobe_server::auth::ArexAuthMode::Supabase;
    insecure_supa_cfg.assertion_hmac_secret = DEV_ASSERTION_SECRET.to_string();
    let insecure_gw = GatewayState::new(
        insecure_supa_cfg,
        default_replay_http_client().expect("http client"),
    );
    let insecure_app_state = GatewayAppState::new(
        insecure_gw,
        arex_state.thelake.clone(),
        arex_state.gateway.thelake_router.clone(),
    );
    assert!(insecure_app_state.try_assertion_secret().is_none());

    // 3. Full Postgres Admin CRUD: Workspaces, Ingestion Keys, Invites/Members, Agents, Lisa, Ops
    let owner_uid = Uuid::new_v4().to_string();
    let owner_jwt = mint_supabase_user_jwt(&owner_uid, "owner@softprobe.ai");
    let guest_uid = Uuid::new_v4().to_string();
    let guest_email = "invitee@example.test";
    let guest_jwt = mint_supabase_user_jwt(&guest_uid, guest_email);
    Mock::given(method("GET"))
        .and(path(format!("/auth/v1/admin/users/{guest_uid}")))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "email": guest_email,
            "email_confirmed_at": Utc::now().to_rfc3339(),
        })))
        .mount(&upstream_mock)
        .await;

    let missing_aud_jwt = sign_jwt_hs256(
        &json!({
            "iss": "https://auth.example.test/auth/v1",
            "sub": owner_uid,
            "email": "owner@softprobe.ai",
            "iat": Utc::now().timestamp(),
            "exp": Utc::now().timestamp() + 3600,
        }),
        SUPA_JWT_SECRET,
    )
    .expect("sign missing-aud jwt");
    assert_eq!(
        client
            .get(format!("{gw_base}/api/workspaces"))
            .bearer_auth(&missing_aud_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    let create_ws_resp = client
        .post(format!("{gw_base}/api/workspaces"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "name": "Checkout Team" }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_ws_resp.status(), StatusCode::CREATED);
    let created_ws: Value = create_ws_resp.json().await.unwrap();
    let ws_id = created_ws["workspace"]["id"].as_str().unwrap().to_string();

    let list_ws: Value = client
        .get(format!("{gw_base}/api/workspaces"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_ws["workspaces"].as_array().unwrap().len(), 1);
    assert_eq!(list_ws["selected_workspace_id"], ws_id);

    // Mint, reveal, rotate, revoke Ingestion Keys
    let key_create_resp = client
        .post(format!("{gw_base}/api/workspaces/{ws_id}/ingestion-keys"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "name": "CI Key" }))
        .send()
        .await
        .unwrap();
    assert_eq!(key_create_resp.status(), StatusCode::CREATED);
    let key_create_json: Value = key_create_resp.json().await.unwrap();
    let ci_key_id = key_create_json["key"]["keyId"]
        .as_str()
        .unwrap()
        .to_string();
    let ci_plaintext = key_create_json["ingestionKey"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(ci_plaintext.starts_with("spk_"));

    let reveal_json: Value = client
        .post(format!(
            "{gw_base}/api/workspaces/{ws_id}/ingestion-keys/{ci_key_id}/reveal"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reveal_json["ingestionKey"], ci_plaintext);

    // In-process spk_ resolution on direct OTLP /v1/traces (no HTTP :8091 hop)
    let now_ns = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let trace_hex = format!("abcd1234abcd1234abcd1234{:08x}", 42u32);
    let otlp_payload = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [{ "key": "service.name", "value": { "stringValue": "checkout-web" } }]
            },
            "scopeSpans": [{
                "spans": [{
                    "traceId": trace_hex,
                    "spanId": "1111222233334444",
                    "name": "softprobe.ui.action",
                    "kind": 1,
                    "startTimeUnixNano": now_ns.to_string(),
                    "endTimeUnixNano": (now_ns + 5_000_000).to_string(),
                    "attributes": [
                        { "key": "sp.session.id", "value": { "stringValue": "ses-mcp-410" } },
                        { "key": "sp.ui.action.verb", "value": { "stringValue": "click" } },
                        { "key": "sp.ui.action.summary", "value": { "stringValue": "tap Checkout" } }
                    ]
                }]
            }]
        }]
    });

    // Reject spk_ on non-ingest query endpoint with 403
    assert_eq!(
        client
            .post(format!("{thelake_base}/v1/traces/search"))
            .bearer_auth(&ci_plaintext)
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // Reject unknown spk_ on ingest with 401
    assert_eq!(
        client
            .post(format!("{thelake_base}/v1/traces"))
            .bearer_auth("spk_nonexistent_secret_0123456789abcdef")
            .json(&otlp_payload)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    // Accept valid spk_ on both thelake listener and blackbox_ui listener (/v1/traces and /v1/metrics)
    assert_eq!(
        client
            .post(format!("{thelake_base}/v1/traces"))
            .bearer_auth(&ci_plaintext)
            .json(&otlp_payload)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let metrics_payload = json!({ "resourceMetrics": [] });
    assert_eq!(
        client
            .post(format!("{thelake_base}/v1/metrics"))
            .bearer_auth(&ci_plaintext)
            .json(&metrics_payload)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!("{bb_ui_base}/v1/metrics"))
            .bearer_auth(&ci_plaintext)
            .json(&metrics_payload)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!("{bb_ui_base}/v1/metrics"))
            .bearer_auth("spk_nonexistent_secret_0123456789abcdef")
            .json(&metrics_payload)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // Rotate ci_key_id -> old ci_plaintext must now return 401, new key works on blackbox_ui /v1/traces
    let rotate_resp: Value = client
        .post(format!(
            "{gw_base}/api/workspaces/{ws_id}/ingestion-keys/{ci_key_id}/rotate"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rotated_key_id = rotate_resp["key"]["keyId"].as_str().unwrap().to_string();
    let rotated_plaintext = rotate_resp["ingestionKey"].as_str().unwrap().to_string();
    assert_ne!(rotated_plaintext, ci_plaintext);

    assert_eq!(
        client
            .post(format!("{thelake_base}/v1/traces"))
            .bearer_auth(&ci_plaintext)
            .json(&otlp_payload)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .post(format!("{bb_ui_base}/v1/traces"))
            .bearer_auth(&rotated_plaintext)
            .json(&otlp_payload)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Internal ingestion-key resolve endpoint still works for internal service assertions
    let resolve_resp = client
        .post(format!("{gw_base}/api/internal/ingestion-key/resolve"))
        .header(
            ASSERTION_HEADER,
            mint_internal_thelake_assertion("resolve_ingestion_key"),
        )
        .json(&json!({ "ingestionKey": rotated_plaintext }))
        .send()
        .await
        .unwrap();
    assert_eq!(resolve_resp.status(), StatusCode::OK);
    let resolve_json: Value = resolve_resp.json().await.unwrap();
    assert_eq!(resolve_json["workspace_id"], ws_id);

    // Invites: create, resend, revoke, then accept a new invitation.
    let invites_url = format!("{gw_base}/api/workspaces/{ws_id}/invites");
    let invite_request = json!({ "email": guest_email, "role": "member" });
    let invite_resp = client
        .post(&invites_url)
        .bearer_auth(&owner_jwt)
        .json(&invite_request)
        .send()
        .await
        .unwrap();
    assert_eq!(invite_resp.status(), StatusCode::CREATED);
    let invite_json: Value = invite_resp.json().await.unwrap();
    let invite_id = invite_json["invite"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        client
            .post(format!(
                "{gw_base}/api/workspaces/{ws_id}/invites/{invite_id}/resend"
            ))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    assert_eq!(
        client
            .delete(format!(
                "{gw_base}/api/workspaces/{ws_id}/invites/{invite_id}"
            ))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post(format!("{gw_base}/api/invites/accept"))
            .bearer_auth(&guest_jwt)
            .json(&json!({ "token": "invalid-short-token" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    let invite_resp = client
        .post(&invites_url)
        .bearer_auth(&owner_jwt)
        .json(&invite_request)
        .send()
        .await
        .unwrap();
    assert_eq!(invite_resp.status(), StatusCode::CREATED);
    let sent_requests = upstream_mock.received_requests().await.unwrap();
    let mail_request = sent_requests
        .iter()
        .rev()
        .find(|request| request.url.path() == "/emails")
        .expect("invitation delivered to test mail relay");
    let email: Value = serde_json::from_slice(&mail_request.body).unwrap();
    assert_eq!(email["to"], json!([guest_email]));
    let invite_url = email["text"]
        .as_str()
        .unwrap()
        .split_whitespace()
        .find(|word| word.starts_with("https://blackbox.softprobe.ai/invite/"))
        .expect("workspace invitation link in email");
    let token = invite_url.rsplit('/').next().unwrap();
    let accepted = client
        .post(format!("{gw_base}/api/invites/accept"))
        .bearer_auth(&guest_jwt)
        .json(&json!({ "token": token }))
        .send()
        .await
        .unwrap();
    assert_eq!(accepted.status(), StatusCode::OK);
    let accepted: Value = accepted.json().await.unwrap();
    assert_eq!(accepted["workspace"]["id"], ws_id);
    assert_eq!(accepted["workspace"]["role"], "member");
    assert_eq!(accepted["already_member"], false);

    let guest_workspaces: Value = client
        .get(format!("{gw_base}/api/workspaces"))
        .bearer_auth(&guest_jwt)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(guest_workspaces["selected_workspace_id"], ws_id);
    assert_eq!(guest_workspaces["workspaces"][0]["id"], ws_id);
    assert_eq!(guest_workspaces["workspaces"][0]["role"], "member");

    // Agents + Capture Settings + Disconnect + Revoke non-default key
    let agent_resp = client
        .post(format!("{gw_base}/api/agents"))
        .bearer_auth(&owner_jwt)
        .json(&json!({
            "id": "checkout-web",
            "name": "Checkout Web Agent",
            "environment": "Staging",
            "framework": "browser"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(agent_resp.status(), StatusCode::CREATED);
    let agent_json: Value = agent_resp.json().await.unwrap();
    let agent_id = agent_json["agent"]["id"].as_str().unwrap().to_string();

    assert_eq!(
        client
            .put(format!("{gw_base}/api/agents/{agent_id}/capture-settings"))
            .bearer_auth(&owner_jwt)
            .json(&json!({
                "name": "Checkout Web Agent",
                "environment": "Staging",
                "settings": {
                    "apiOrigins": ["https://checkout.softprobe.ai"],
                    "routes": [{ "method": "POST", "path": "/v1/checkout" }],
                    "bodyCapture": { "enabled": false, "maxBodyBytes": 0 },
                    "masking": {
                        "maskAllInputs": true,
                        "maskTextSelectors": [".secret"],
                        "blockSelectors": [".card"]
                    }
                }
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let cap_get: Value = client
        .get(format!("{gw_base}/api/agents/{agent_id}/capture-settings"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        cap_get["settings"]["settings"]["routes"][0]["path"],
        "/v1/checkout"
    );

    assert_eq!(
        client
            .post(format!("{gw_base}/api/agents/{agent_id}/disconnect"))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Revoke secondary key succeeds while Default key remains active
    assert_eq!(
        client
            .delete(format!(
                "{gw_base}/api/workspaces/{ws_id}/ingestion-keys/{rotated_key_id}"
            ))
            .bearer_auth(&owner_jwt)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Direct canonical /v1/sessions/search on thelake/query role
    let from_rfc3339 = (Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
    let to_rfc3339 = (Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
    let direct_search = client
        .post(format!("{thelake_base}/v1/sessions/search"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 10 }))
        .send()
        .await
        .unwrap();
    assert_eq!(direct_search.status(), StatusCode::OK);

    assert_eq!(
        client
            .post(format!("{gw_base}/api/unsupported-route"))
            .bearer_auth(&owner_jwt)
            .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 10 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );

    // Agent/ingest assertion is rejected with 403 on telemetry read routes
    let ingest_only_assertion = mint_gateway_assertion(
        "agent-caller",
        Some(Uuid::parse_str(&ws_id).unwrap()),
        None,
        vec!["member".to_string()],
        Some(vec!["ingest".to_string()]),
        Some("checkout-web"),
        Some("Checkout Web"),
        false,
        TEST_SECRET,
    )
    .expect("mint ingest assertion");
    assert_eq!(
        client
            .post(format!("{thelake_base}/v1/sessions/search"))
            .bearer_auth(&ingest_only_assertion)
            .json(&json!({ "from": from_rfc3339, "to": to_rfc3339, "limit": 10 }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // Lisa instances proxy via wiremock
    let lisa_list = client
        .get(format!("{gw_base}/api/lisa/instances"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(lisa_list.status(), StatusCode::OK);
    let lisa_json: Value = lisa_list.json().await.unwrap();
    assert_eq!(lisa_json["instances"][0]["id"], "lisa-1");

    // Ops findings & internal HMAC eval-findings + Slack OAuth/alert flow
    let slack_start: Value = client
        .get(format!("{gw_base}/api/integrations/slack/oauth/start"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let slack_auth_url = url::Url::parse(slack_start["authorizeUrl"].as_str().unwrap()).unwrap();
    let slack_state = slack_auth_url
        .query_pairs()
        .find(|(k, _)| k == "state")
        .map(|(_, v)| v.into_owned())
        .unwrap();
    let slack_cb = client
        .get(format!("{gw_base}/api/integrations/slack/oauth/callback"))
        .query(&[("code", "slack-code-1"), ("state", &slack_state)])
        .send()
        .await
        .unwrap();
    assert_eq!(slack_cb.status(), StatusCode::FOUND);

    let slack_channels: Value = client
        .get(format!("{gw_base}/api/integrations/slack/channels"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(slack_channels["channels"][0]["id"], "C123");

    assert_eq!(
        client
            .patch(format!("{gw_base}/api/integrations/slack"))
            .bearer_auth(&owner_jwt)
            .json(&json!({
                "default_channel_id": "C123",
                "default_channel_name": "alerts"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let eval_payload = json!({
        "workspace_id": ws_id,
        "finding_id": "find-410-1",
        "eval_run_id": "run-410-1",
        "eval_name": "refund-policy",
        "result": "fail",
        "reason": "Refund approved without checking ticket refundability",
        "violation": "Missing eligibility check",
        "session_id": "ses-mcp-410",
        "trace_id": trace_hex,
        "agent_id": agent_id
    });
    let eval_bytes = serde_json::to_vec(&eval_payload).unwrap();
    let mut mac = Hmac::<Sha256>::new_from_slice(EVAL_HMAC_SECRET.as_bytes()).unwrap();
    mac.update(&eval_bytes);
    let eval_sig = hex::encode(mac.finalize().into_bytes());
    let eval_resp = client
        .post(format!("{gw_base}/api/internal/eval-findings"))
        .header("x-softprobe-signature", format!("sha256={eval_sig}"))
        .header("content-type", "application/json")
        .body(eval_bytes)
        .send()
        .await
        .unwrap();
    assert_eq!(eval_resp.status(), StatusCode::CREATED);

    let findings_json: Value = client
        .get(format!("{gw_base}/api/ops/findings"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(findings_json["findings"].as_array().unwrap().len(), 1);

    let alert_preview = client
        .post(format!(
            "{gw_base}/api/ops/findings/find-410-1/alert-preview"
        ))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(alert_preview.status(), StatusCode::OK);
    let send_alert = client
        .post(format!("{gw_base}/api/ops/findings/find-410-1/send-alert"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(send_alert.status(), StatusCode::OK);

    // 4. Blackbox MCP OAuth 2.1 DCR + PKCE + POST /mcp on dedicated `thelake` listener
    let unauth_mcp = client
        .post(format!("{thelake_base}/mcp"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"initialize"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_mcp.status(), StatusCode::UNAUTHORIZED);
    assert!(unauth_mcp
        .headers()
        .get("www-authenticate")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|h| h.contains("/.well-known/oauth-protected-resource")));

    let prm: Value = client
        .get(format!(
            "{thelake_base}/.well-known/oauth-protected-resource"
        ))
        .header("host", "127.0.0.1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(prm["resource"].as_str().unwrap().ends_with("/mcp"));

    let dcr_resp: Value = client
        .post(format!("{thelake_base}/oauth/register"))
        .json(&json!({
            "client_name": "Test Cursor Client",
            "redirect_uris": ["http://127.0.0.1:4444/callback"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let client_id = dcr_resp["client_id"].as_str().unwrap().to_string();

    let verifier = "pkce_verifier_value_that_is_over_forty_three_chars_long_123456";
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));

    let forged_client_id = sign_jwt_hs256(
        &json!({
            "iss": "softprobe-explorer-mcp",
            "aud": "mcp-oauth-client",
            "redirect_uris": ["http://127.0.0.1:4444/callback"],
            "iat": Utc::now().timestamp(),
            "exp": Utc::now().timestamp() + 3600,
        }),
        "forged-client-secret-not-server-hmac",
    )
    .expect("sign forged client");
    assert_eq!(
        client
            .post(format!("{thelake_base}/oauth/complete"))
            .bearer_auth(&owner_jwt)
            .json(&json!({
                "client_id": forged_client_id,
                "redirect_uri": "http://127.0.0.1:4444/callback",
                "code_challenge": challenge,
                "code_challenge_method": "S256",
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    let complete_resp: Value = client
        .post(format!("{thelake_base}/oauth/complete"))
        .bearer_auth(&owner_jwt)
        .header("x-forwarded-host", "blackbox.softprobe.ai")
        .header("x-forwarded-proto", "https")
        .json(&json!({
            "client_id": client_id,
            "redirect_uri": "http://127.0.0.1:4444/callback",
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "state": "xyz",
            "resource": "https://blackbox.softprobe.ai/mcp"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let redirect_url = url::Url::parse(complete_resp["redirect_url"].as_str().unwrap()).unwrap();
    let auth_code = redirect_url
        .query_pairs()
        .find(|(k, _)| k == "code")
        .map(|(_, v)| v.into_owned())
        .unwrap();

    let token_resp: Value = client
        .post(format!("{thelake_base}/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", &auth_code),
            ("redirect_uri", "http://127.0.0.1:4444/callback"),
            ("client_id", &client_id),
            ("code_verifier", verifier),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let mcp_access = token_resp["access_token"].as_str().unwrap().to_string();
    let mcp_refresh = token_resp["refresh_token"].as_str().unwrap().to_string();
    assert!(!mcp_access.is_empty());

    // Replaying the same authorization code must be rejected
    assert_eq!(
        client
            .post(format!("{thelake_base}/oauth/token"))
            .form(&[
                ("grant_type", "authorization_code"),
                ("code", &auth_code),
                ("redirect_uri", "http://127.0.0.1:4444/callback"),
                ("client_id", &client_id),
                ("code_verifier", verifier),
            ])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    let refresh_resp: Value = client
        .post(format!("{thelake_base}/oauth/token"))
        .form(&[
            ("grant_type", "refresh_token"),
            ("refresh_token", &mcp_refresh),
            ("client_id", &client_id),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let refreshed_access = refresh_resp["access_token"].as_str().unwrap().to_string();

    // Replaying the rotated refresh token must be rejected
    assert_eq!(
        client
            .post(format!("{thelake_base}/oauth/token"))
            .form(&[
                ("grant_type", "refresh_token"),
                ("refresh_token", &mcp_refresh),
                ("client_id", &client_id),
            ])
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // Call Blackbox MCP with issued OAuth token on `thelake_base`
    let init_mcp: Value = client
        .post(format!("{thelake_base}/mcp"))
        .bearer_auth(&refreshed_access)
        .header("x-forwarded-host", "blackbox.softprobe.ai")
        .header("x-forwarded-proto", "https")
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(init_mcp["result"]["serverInfo"]["name"], "blackbox");
    assert_eq!(init_mcp["result"]["serverInfo"]["version"], "0.3.0");

    let list_tools: Value = client
        .post(format!("{thelake_base}/mcp"))
        .bearer_auth(&refreshed_access)
        .header("x-forwarded-host", "blackbox.softprobe.ai")
        .header("x-forwarded-proto", "https")
        .json(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(list_tools["result"]["tools"].as_array().unwrap().len(), 26);

    let whoami_res: Value = client
        .post(format!("{thelake_base}/mcp"))
        .bearer_auth(&refreshed_access)
        .header("x-forwarded-host", "blackbox.softprobe.ai")
        .header("x-forwarded-proto", "https")
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "whoami", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(whoami_res["result"]["isError"], false);
    let whoami_json: Value =
        serde_json::from_str(whoami_res["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(whoami_json["ok"], true);
    assert_eq!(whoami_json["workspace_id"], ws_id);

    for (req_id, tool_name, arguments) in [
        (4, "list_services", json!({})),
        (5, "list_agents", json!({})),
        (
            6,
            "bootstrap_project",
            json!({ "project_name": "checkout-web" }),
        ),
        (7, "search_traces", json!({ "limit": 10 })),
        (
            8,
            "logs_by_session",
            json!({ "session_id": "ses-mcp-410", "limit": 50 }),
        ),
        (
            9,
            "logs_by_trace",
            json!({ "trace_id": trace_hex, "limit": 50 }),
        ),
        (10, "get_session", json!({ "session_id": "ses-mcp-410" })),
        (
            11,
            "get_session_semantic_actions",
            json!({ "session_id": "ses-mcp-410", "format": "json" }),
        ),
    ] {
        let tool_res: Value = client
            .post(format!("{thelake_base}/mcp"))
            .bearer_auth(&refreshed_access)
            .header("x-forwarded-host", "blackbox.softprobe.ai")
            .header("x-forwarded-proto", "https")
            .json(&json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "method": "tools/call",
                "params": { "name": tool_name, "arguments": arguments }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            tool_res["result"]["isError"], false,
            "{tool_name}: {tool_res}"
        );
        let payload: Value =
            serde_json::from_str(tool_res["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        match tool_name {
            "bootstrap_project" => {
                assert_eq!(payload["workspaceId"], ws_id);
                assert_eq!(payload["envVar"], "INGESTION_KEY");
                assert_eq!(
                    payload["explorerUrl"],
                    "https://blackbox.softprobe.ai/explorer"
                );
                assert!(payload["ingestionKey"]
                    .as_str()
                    .unwrap()
                    .starts_with("spk_"));
                assert_eq!(
                    payload["otlpEndpoint"],
                    "https://blackbox.softprobe.ai/v1/traces"
                );
            }
            "logs_by_session" | "logs_by_trace" => {
                assert!(payload["logs"].is_array());
                assert!(payload["row_count"].is_u64());
            }
            "list_services" => assert!(payload["services"].is_array()),
            "list_agents" => assert!(payload["agents"].is_array()),
            "search_traces" => assert!(payload["traces"].is_array()),
            "get_session" => {
                assert_eq!(
                    payload["session_id"], "ses-mcp-410",
                    "get_session={payload}"
                );
                let spans = payload["spans"].as_array().unwrap();
                assert!(!spans.is_empty(), "get_session={payload}");
            }
            "get_session_semantic_actions" => {
                assert_eq!(payload["session_id"], "ses-mcp-410", "semantic={payload}");
                assert_eq!(
                    payload["actions"]
                        .as_array()
                        .and_then(|a| a.first())
                        .and_then(|v| v.get("kind")),
                    Some(&json!("click")),
                    "semantic={payload}"
                );
            }
            _ => {}
        }
    }

    // Multi-workspace MCP `workspace_id` override routes to member workspaces and rejects non-members.
    let ws2_resp = client
        .post(format!("{gw_base}/api/workspaces"))
        .bearer_auth(&owner_jwt)
        .json(&json!({ "name": "Second Team" }))
        .send()
        .await
        .unwrap();
    assert_eq!(ws2_resp.status(), StatusCode::CREATED);
    let ws2_id = ws2_resp.json::<Value>().await.unwrap()["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let override_ok: Value = client
        .post(format!("{thelake_base}/mcp"))
        .bearer_auth(&refreshed_access)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {
                "name": "get_session",
                "arguments": { "session_id": "ses-mcp-410", "workspace_id": ws_id }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(override_ok["result"]["isError"], false, "{override_ok}");
    let override_ok_payload: Value = serde_json::from_str(
        override_ok["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(override_ok_payload["session_id"], "ses-mcp-410");

    let override_ws2: Value = client
        .post(format!("{thelake_base}/mcp"))
        .bearer_auth(&refreshed_access)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {
                "name": "list_agents",
                "arguments": { "workspace_id": ws2_id }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(override_ws2["result"]["isError"], false, "{override_ws2}");

    let non_member_ws = Uuid::new_v4().to_string();
    let override_denied: Value = client
        .post(format!("{thelake_base}/mcp"))
        .bearer_auth(&refreshed_access)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 14,
            "method": "tools/call",
            "params": {
                "name": "search_traces",
                "arguments": { "workspace_id": non_member_ws, "limit": 5 }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        override_denied["result"]["isError"], true,
        "{override_denied}"
    );

    // Workspace-pinned MCP token cannot escape its pinned workspace via `workspace_id` override
    let pinned_mcp = sign_jwt_hs256(
        &json!({
            "iss": "softprobe-explorer-mcp",
            "aud": "mcp-oauth-access",
            "sub": owner_uid,
            "email": "owner@softprobe.ai",
            "workspace_id": ws_id,
            "iat": Utc::now().timestamp(),
            "exp": Utc::now().timestamp() + 3600,
        }),
        TEST_SECRET,
    )
    .expect("sign pinned mcp jwt");
    for (tool_name, args) in [
        (
            "search_sessions",
            json!({ "workspace_id": ws2_id, "limit": 5 }),
        ),
        ("list_lisa_instances", json!({ "workspace_id": ws2_id })),
    ] {
        let pinned_escape: Value = client
            .post(format!("{unified_base}/mcp"))
            .bearer_auth(&pinned_mcp)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 15,
                "method": "tools/call",
                "params": { "name": tool_name, "arguments": args }
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            pinned_escape["result"]["isError"], true,
            "pinned token escaped via {tool_name}: {pinned_escape}"
        );
    }

    // Zero-workspace hosted user can initialize, list tools, and bootstrap_project on /mcp
    let newbie_uid = Uuid::new_v4().to_string();
    let newbie_jwt = mint_supabase_user_jwt(&newbie_uid, "newbie@softprobe.ai");
    let newbie_init: Value = client
        .post(format!("{unified_base}/mcp"))
        .bearer_auth(&newbie_jwt)
        .json(&json!({ "jsonrpc": "2.0", "id": 16, "method": "initialize" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(newbie_init["result"]["serverInfo"]["name"], "blackbox");
    let newbie_denied: Value = client
        .post(format!("{unified_base}/mcp"))
        .bearer_auth(&newbie_jwt)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 17,
            "method": "tools/call",
            "params": { "name": "search_sessions", "arguments": { "limit": 5 } }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(newbie_denied["result"]["isError"], true, "{newbie_denied}");
    let newbie_boot: Value = client
        .post(format!("{unified_base}/mcp"))
        .bearer_auth(&newbie_jwt)
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 18,
            "method": "tools/call",
            "params": { "name": "bootstrap_project", "arguments": { "project_name": "First Project" } }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(newbie_boot["result"]["isError"], false, "{newbie_boot}");
    let newbie_boot_payload: Value = serde_json::from_str(
        newbie_boot["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert!(newbie_boot_payload["ingestionKey"]
        .as_str()
        .is_some_and(|k| k.starts_with("spk_")));

    // Ingestion keys (including malformed spk_) are forbidden on /mcp
    assert_eq!(
        client
            .post(format!("{unified_base}/mcp"))
            .bearer_auth("spk_malformed")
            .json(&json!({ "jsonrpc": "2.0", "id": 19, "method": "tools/list" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // Unified `:8090` still serves Arex MCP (`/mcp`) and Admin (`/api/workspaces`)
    let unified_ws = client
        .get(format!("{unified_base}/api/workspaces"))
        .bearer_auth(&owner_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(unified_ws.status(), StatusCode::OK);

    // Local mode with Postgres rejects unknown spk_ (401 on ingest, 403 on read)
    let mut local_gw_cfg =
        GatewayConfig::local_default(WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap());
    local_gw_cfg.workspace_db_schema = gw_schema.clone();
    let local_gw = GatewayState::new(
        local_gw_cfg,
        default_replay_http_client().expect("http client"),
    )
    .with_repo(gw_repo);
    let (_local_unified, _local_lake, local_arex_state) = create_unified_app_with_gateway(
        config.clone(),
        None,
        ArexAuthConfig::local_with(WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap()),
        Some(local_gw),
    )
    .await
    .expect("build local unified app");
    let (local_thelake_base, t_local_thelake) =
        spawn_router(create_thelake_blackbox_mcp_app(local_arex_state, max_body)).await;
    assert_eq!(
        client
            .post(format!("{local_thelake_base}/v1/traces"))
            .bearer_auth("spk_unknown_local_secret_0123456789")
            .json(&otlp_payload)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .post(format!("{local_thelake_base}/v1/traces/search"))
            .bearer_auth("spk_unknown_local_secret_0123456789")
            .json(&json!({}))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    t_local_thelake.abort();

    t_unified.abort();
    t_thelake.abort();
    t_gw.abort();
    t_bb_ui.abort();

    for schema in [lake_schema, gw_schema] {
        let _ = sqlx::query(&format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE"))
            .execute(&drop_pool)
            .await;
    }
}

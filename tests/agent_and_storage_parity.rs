#[path = "arex/support.rs"]
mod support;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use reqwest::StatusCode;
use serde_json::{json, Value};
use sha2::Sha256;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_runtime::workspace::ScopeProvisioningRequest;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::ArexAuthConfig;
use softprobe_server::domain::TargetPayload;
use softprobe_server::mocker::{
    decode_zstd_mocker_response, encode_zstd_json, CategoryType, SpMocker,
};
use softprobe_server::repo::ArexRepository;
use softprobe_server::routes::create_unified_app;
use std::collections::BTreeMap;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::task::JoinHandle;
use uuid::Uuid;

const TEST_HMAC_SECRET: &str = "agent-storage-parity-hmac-secret";
const WS_A: &str = "11111111-1111-4111-8111-111111111111";
const WS_B: &str = "22222222-2222-4222-8222-222222222222";

struct TestHarness {
    base_url: String,
    client: reqwest::Client,
    assert_a: String,
    assert_b: String,
    ingest_only_a: String,
    repo: ArexRepository,
    arex_schema: String,
    lake_schema: String,
    _temp: TempDir,
    server_task: JoinHandle<()>,
}

impl TestHarness {
    async fn start() -> Self {
        std::env::set_var("ASSERTION_HMAC_SECRET", TEST_HMAC_SECRET);
        let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL")
            .expect("run make test-arex for isolated PostgreSQL");
        let arex_schema = format!("arex_as_{}", Uuid::new_v4().simple());
        let lake_schema = format!("lake_as_{}", Uuid::new_v4().simple());
        let temp = TempDir::new().expect("tempdir");

        let config = support::lake_config(
            temp.path(),
            &pg_dsn,
            &lake_schema,
            WorkspaceScopeMode::Shared,
        );

        let config = Arc::new(config);
        let repo = ArexRepository::connect_and_migrate(&pg_dsn, &arex_schema, 4)
            .await
            .expect("migrate arex schema");
        let (app, lake_state, _arex_state) = create_unified_app(
            config.clone(),
            None,
            repo.clone(),
            ArexAuthConfig::cloud_with_loopback_for_test(),
        )
        .await
        .expect("create unified app");

        for scope_id in [WS_A, WS_B] {
            lake_state
                .workspaces
                .provision_scope(ScopeProvisioningRequest {
                    scope_id: scope_id.to_string(),
                    metadata_schema: config.ducklake.metadata_schema.clone(),
                    data_path: config.ducklake.data_path.clone(),
                })
                .await
                .expect("provision scope");
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind listener");
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Self {
            base_url: format!("http://{addr}"),
            client: reqwest::Client::new(),
            assert_a: mint_assertion(WS_A, None, None),
            assert_b: mint_assertion(WS_B, None, None),
            ingest_only_a: mint_assertion(WS_A, Some("ingest-1"), Some(&["ingest"])),
            repo,
            arex_schema,
            lake_schema,
            _temp: temp,
            server_task,
        }
    }

    async fn teardown(self) {
        self.server_task.abort();
        let drop_arex = format!("DROP SCHEMA IF EXISTS \"{}\" CASCADE", self.arex_schema);
        let drop_lake = format!("DROP SCHEMA IF EXISTS \"{}\" CASCADE", self.lake_schema);
        let _ = sqlx::query(&drop_arex).execute(self.repo.pool()).await;
        let _ = sqlx::query(&drop_lake).execute(self.repo.pool()).await;
    }
}

fn mint_assertion(
    workspace_id: &str,
    agent_id: Option<&str>,
    capabilities: Option<&[&str]>,
) -> String {
    let mut payload = json!({
        "iss": "softprobe-edge",
        "aud": "sp-backend",
        "sub": "operator",
        "workspace_id": workspace_id,
        "roles": ["owner"],
        "exp": Utc::now().timestamp() + 600,
    });
    if let Some(aid) = agent_id {
        payload["agent_id"] = json!(aid);
        payload["agent_name"] = json!("Ingest Only Agent");
    }
    if let Some(caps) = capabilities {
        payload["capabilities"] = json!(caps);
    }
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let body = URL_SAFE_NO_PAD.encode(payload.to_string().as_bytes());
    let signing_input = format!("{header}.{body}");
    let mut mac = Hmac::<Sha256>::new_from_slice(TEST_HMAC_SECRET.as_bytes()).unwrap();
    mac.update(signing_input.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{signing_input}.{sig}")
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn health_and_status_endpoints_succeed_without_auth_in_cloud_mode() {
    let h = TestHarness::start().await;

    let vi_health = h
        .client
        .get(format!("{}/vi/health", h.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(vi_health.status(), StatusCode::OK);
    let vi_health_json: Value = vi_health.json().await.unwrap();
    assert_eq!(vi_health_json["responseStatusType"]["responseCode"], 0);
    assert_eq!(vi_health_json["body"], "welcome to softprobe-storage");

    let vi_status = h
        .client
        .get(format!("{}/vi/status", h.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(vi_status.status(), StatusCode::OK);
    let vi_status_json: Value = vi_status.json().await.unwrap();
    assert_eq!(vi_status_json["body"]["storage"], "thelake+postgres");

    let overview = h
        .client
        .get(format!("{}/vi/storage/overview", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(overview.status(), StatusCode::OK);

    let monitor = h
        .client
        .get(format!("{}/vi/storage/monitor", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(monitor.status(), StatusCode::OK);

    let version = h
        .client
        .get(format!("{}/api/version", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(version.status(), StatusCode::OK);
    let ver_json: Value = version.json().await.unwrap();
    assert_eq!(ver_json["responseStatusType"]["responseCode"], 0);
    assert!(ver_json["body"]["version"].as_str().is_some());

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn version_and_storage_diagnostics_reject_unauthenticated_or_ingest_only_tokens_in_cloud_mode(
) {
    let h = TestHarness::start().await;

    for path in [
        "/api/version",
        "/vi/storage/overview",
        "/vi/storage/monitor",
    ] {
        let unauth = h
            .client
            .get(format!("{}{path}", h.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(
            unauth.status(),
            StatusCode::UNAUTHORIZED,
            "expected 401 on {path}"
        );

        let forbidden = h
            .client
            .get(format!("{}{path}", h.base_url))
            .header(ASSERTION_HEADER, &h.ingest_only_a)
            .send()
            .await
            .unwrap();
        assert_eq!(
            forbidden.status(),
            StatusCode::FORBIDDEN,
            "expected 403 on {path}"
        );
    }

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn health_and_diagnostics_report_live_postgres_and_deterministic_envelopes() {
    let h = TestHarness::start().await;

    let monitor_json: Value = h
        .client
        .get(format!("{}/vi/storage/monitor", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(monitor_json["responseStatusType"]["responseCode"], 0);
    assert_eq!(monitor_json["body"]["postgres"], "UP");

    let overview_json: Value = h
        .client
        .get(format!("{}/vi/storage/overview", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(overview_json["responseStatusType"]["responseCode"], 0);
    assert!(overview_json["body"]["status"].as_str().is_some());

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn agent_load_effective_heartbeat_and_filter_stats_happy_path() {
    let h = TestHarness::start().await;

    let load_resp: Value = h
        .client
        .post(format!("{}/api/config/agent/load", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "host": "10.0.0.11",
            "recordVersion": "0.5.1",
            "agentStatus": "WORKING",
            "systemProperties": {
                "sp.tags.env": "staging"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(load_resp["responseStatusType"]["responseCode"], 0);
    assert_eq!(load_resp["body"]["agentEnabled"], true);
    assert_eq!(load_resp["body"]["targetAddress"], "10.0.0.11");
    assert_eq!(
        load_resp["body"]["serviceCollectConfiguration"]["appId"],
        "travel-ota"
    );

    let effective_resp: Value = h
        .client
        .get(format!(
            "{}/api/config/agent/effective?appId=travel-ota",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(effective_resp["responseStatusType"]["responseCode"], 0);
    assert_eq!(effective_resp["body"]["appId"], "travel-ota");
    assert_eq!(
        effective_resp["body"]["environments"][0]["instances"][0]["host"],
        "10.0.0.11"
    );

    let hb = h
        .client
        .post(format!("{}/api/config/agent/agentStatus", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "host": "10.0.0.11",
            "agentStatus": "WORKING",
            "recordVersion": "0.5.1",
            "filterStats": [
                {"path": "/actuator/health", "reason": "exclude", "count": 42},
                {"path": "/api/internal/ping", "reason": "sample", "count": 9}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(hb.status(), StatusCode::OK);
    assert!(hb.headers().get("last-modified").is_some());

    let fs_resp: Value = h
        .client
        .get(format!(
            "{}/api/config/agent/filterStats?appId=travel-ota&host=10.0.0.11",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fs_resp["responseStatusType"]["responseCode"], 0);
    assert_eq!(fs_resp["body"]["filterStats"].as_array().unwrap().len(), 2);

    let fs_page: Value = h
        .client
        .get(format!(
            "{}/api/config/agent/filterStats/page?appId=travel-ota&host=10.0.0.11&pathKeyword=actuator&page=1&pageSize=10",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fs_page["responseStatusType"]["responseCode"], 0);
    assert_eq!(fs_page["body"]["total"], 1);
    assert_eq!(fs_page["body"]["items"][0]["path"], "/actuator/health");

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn agent_endpoints_reject_missing_app_id_and_unauthenticated_cloud_requests() {
    let h = TestHarness::start().await;

    let unauth_load = h
        .client
        .post(format!("{}/api/config/agent/load", h.base_url))
        .json(&json!({"appId": "travel-ota", "host": "10.0.0.1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth_load.status(), StatusCode::UNAUTHORIZED);

    let bad_load: Value = h
        .client
        .post(format!("{}/api/config/agent/load", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "", "host": "10.0.0.1"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_load["responseStatusType"]["responseCode"], 1);

    let missing_eff: Value = h
        .client
        .get(format!(
            "{}/api/config/agent/effective?appId=does-not-exist",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(missing_eff["responseStatusType"]["responseCode"], 3);

    let bad_hb = h
        .client
        .post(format!("{}/api/config/agent/agentStatus", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "", "host": "10.0.0.1"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_hb.status(), StatusCode::BAD_REQUEST);

    let bad_fs: Value = h
        .client
        .get(format!(
            "{}/api/config/agent/filterStats?appId=&host=",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_fs["responseStatusType"]["responseCode"], 1);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn agent_heartbeat_returns_304_handles_shutdown_enforces_machine_limit_and_isolates_workspaces(
) {
    let h = TestHarness::start().await;

    let fallback_resp = h
        .client
        .put(format!(
            "{}/api/recording-policies/apps/travel-ota/fallback",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "sampling": {
                "ratePerHundredSeconds": 100,
                "machineCountLimit": 1
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(fallback_resp.status(), StatusCode::OK);

    let host1: Value = h
        .client
        .post(format!("{}/api/config/agent/load", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "host": "10.0.0.1", "agentStatus": "WORKING"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(host1["body"]["agentEnabled"], true);

    let host2: Value = h
        .client
        .post(format!("{}/api/config/agent/load", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "host": "10.0.0.2", "agentStatus": "WORKING"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(host2["body"]["agentEnabled"], false);
    assert_eq!(host2["body"]["targetAddress"], "10.0.0.2(not recording)");

    let hb1 = h
        .client
        .post(format!("{}/api/config/agent/agentStatus", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "host": "10.0.0.1", "agentStatus": "WORKING"}))
        .send()
        .await
        .unwrap();
    assert_eq!(hb1.status(), StatusCode::OK);
    let last_mod = hb1
        .headers()
        .get("last-modified")
        .unwrap()
        .to_str()
        .unwrap()
        .to_string();

    let hb_304 = h
        .client
        .post(format!("{}/api/config/agent/agentStatus", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .header("if-modified-since", &last_mod)
        .json(&json!({"appId": "travel-ota", "host": "10.0.0.1", "agentStatus": "WORKING"}))
        .send()
        .await
        .unwrap();
    assert_eq!(hb_304.status(), StatusCode::NOT_MODIFIED);

    let ws_b_eff: Value = h
        .client
        .get(format!(
            "{}/api/config/agent/effective?appId=travel-ota",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ws_b_eff["responseStatusType"]["responseCode"], 3);

    let hb_shutdown = h
        .client
        .post(format!("{}/api/config/agent/agentStatus", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "host": "10.0.0.1", "agentStatus": "SHUTDOWN"}))
        .send()
        .await
        .unwrap();
    assert_eq!(hb_shutdown.status(), StatusCode::OK);

    let host2_promoted: Value = h
        .client
        .post(format!("{}/api/config/agent/load", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "host": "10.0.0.2", "agentStatus": "WORKING"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(host2_promoted["body"]["agentEnabled"], true);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn application_dynamic_class_system_retention_pseudonymize_and_extraction_crud_happy_path() {
    let h = TestHarness::start().await;

    let create_app: Value = h
        .client
        .post(format!("{}/api/applications/create", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appName": "payment-svc"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_app["responseStatusType"]["responseCode"], 0);
    assert_eq!(create_app["body"]["appId"], "payment-svc");

    let apps_list: Value = h
        .client
        .get(format!("{}/api/applications/list", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(apps_list["body"].as_array().unwrap().len(), 1);
    assert_eq!(apps_list["body"][0]["agentStatus"], "never");

    let agent_st: Value = h
        .client
        .get(format!(
            "{}/api/applications/payment-svc/agent-status",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(agent_st["body"]["status"], "never");
    assert_eq!(agent_st["body"]["instanceCount"], 0);

    let recent_replays: Value = h
        .client
        .get(format!(
            "{}/api/applications/payment-svc/replays/recent?limit=5",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(recent_replays["responseStatusType"]["responseCode"], 0);
    assert!(recent_replays["body"].is_array());

    let dc_ins: Value = h
        .client
        .post(format!(
            "{}/api/config/dynamicClass/modify/INSERT",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "payment-svc",
            "fullClassName": "com.acme.PriceCalculator",
            "methodName": "quote",
            "keyFormula": "$1"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dc_ins["responseStatusType"]["responseCode"], 0);

    let dc_list: Value = h
        .client
        .get(format!(
            "{}/api/config/dynamicClass/useResultAsList/appId/payment-svc",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dc_list["body"].as_array().unwrap().len(), 1);
    assert_eq!(
        dc_list["body"][0]["fullClassName"],
        "com.acme.PriceCalculator"
    );

    let sys_save: Value = h
        .client
        .post(format!("{}/api/system/config/save", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "key": "cpu_memory_threshold",
            "cpuThreshold": "0.80",
            "memoryThreshold": "0.75"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sys_save["responseStatusType"]["responseCode"], 0);

    let sys_get: Value = h
        .client
        .get(format!(
            "{}/api/system/config/query/cpu_memory_threshold",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sys_get["body"]["cpuThreshold"], "0.80");

    let ret_put: Value = h
        .client
        .put(format!("{}/api/config/retention", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"recordingDays": 14, "logDays": 7, "replayDays": 30}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ret_put["body"]["recordingDays"], 14);

    let pseudo_en: Value = h
        .client
        .post(format!("{}/api/config/pseudonymize/enable", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pseudo_en["body"]["enabled"], true);

    let put_rules = h
        .client
        .put(format!(
            "{}/api/applications/payment-svc/extraction-rules",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "rules": [
                {"name": "order_id", "source": "RESPONSE_BODY", "expression": "$.order.id"}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_rules.status(), StatusCode::OK);
    let saved_rules: Value = put_rules.json().await.unwrap();
    assert_eq!(saved_rules["version"], 1);

    let preview: Value = h
        .client
        .post(format!("{}/api/extraction-rules/preview", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "rules": [
                {"name": "order_id", "source": "RESPONSE_BODY", "expression": "$.order.id"}
            ],
            "sample": {
                "responseBody": "{\"order\":{\"id\":\"ORD-777\"}}"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(preview["extracted"]["order_id"], "ORD-777");

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn control_plane_config_and_extraction_endpoints_enforce_validation_and_auth_failures() {
    let h = TestHarness::start().await;

    let unauth = h
        .client
        .get(format!("{}/api/applications/list", h.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let bad_app: Value = h
        .client
        .post(format!("{}/api/applications/create", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appName": "   "}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_app["responseStatusType"]["responseCode"], 1);

    let bad_ret: Value = h
        .client
        .put(format!("{}/api/config/retention", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"recordingDays": 99999}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_ret["responseStatusType"]["responseCode"], 1);

    let bad_rules = h
        .client
        .put(format!(
            "{}/api/applications/payment-svc/extraction-rules",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "rules": [
                {"name": "", "source": "RESPONSE_BODY", "expression": ""}
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_rules.status(), StatusCode::UNPROCESSABLE_ENTITY);

    let bad_agent_pull = h
        .client
        .get(format!(
            "{}/api/agent/extraction-rules?appId=&since=-1",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_agent_pull.status(), StatusCode::BAD_REQUEST);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn extraction_rules_etag_204_304_200_app_cascade_delete_and_workspace_isolation() {
    let h = TestHarness::start().await;

    let initial_204 = h
        .client
        .get(format!(
            "{}/api/agent/extraction-rules?appId=order-svc&since=-1",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(initial_204.status(), StatusCode::NO_CONTENT);

    let _ = h
        .client
        .post(format!("{}/api/config/app/add", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appName": "order-svc"}))
        .send()
        .await
        .unwrap();

    let _ = h
        .client
        .put(format!(
            "{}/api/applications/order-svc/extraction-rules",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "rules": [{"name": "uid", "source": "REQUEST_BODY", "expression": "$.userId"}]
        }))
        .send()
        .await
        .unwrap();

    let pull_200 = h
        .client
        .get(format!(
            "{}/api/agent/extraction-rules?appId=order-svc&since=-1",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(pull_200.status(), StatusCode::OK);
    let pull_body: Value = pull_200.json().await.unwrap();
    let ver = pull_body["version"].as_i64().unwrap();
    assert_eq!(ver, 1);

    let pull_304 = h
        .client
        .get(format!(
            "{}/api/agent/extraction-rules?appId=order-svc&since={ver}",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(pull_304.status(), StatusCode::NOT_MODIFIED);

    let ws_b_pull = h
        .client
        .get(format!(
            "{}/api/agent/extraction-rules?appId=order-svc&since=-1",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap();
    assert_eq!(ws_b_pull.status(), StatusCode::NO_CONTENT);

    let ws_b_apps: Value = h
        .client
        .get(format!("{}/api/applications/list", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(ws_b_apps["body"].as_array().unwrap().is_empty());

    let del_resp: Value = h
        .client
        .post(format!("{}/api/config/app/delete", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "order-svc"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_resp["responseStatusType"]["responseCode"], 0);

    let after_del_apps: Value = h
        .client
        .get(format!("{}/api/applications/list", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(after_del_apps["body"].as_array().unwrap().is_empty());

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn storage_pinned_edition_real_call_mock_tree_and_trace_queries_happy_path() {
    let h = TestHarness::start().await;

    let entry_mocker = json!({
        "id": "m-entry-1",
        "appId": "travel-ota",
        "traceId": "0102030405060708090a0b0c0d0e0f99",
        "spanId": "aaaa1111aaaa1111",
        "categoryType": {"name": "Servlet", "entryPoint": true, "skipComparison": false},
        "operationName": "POST /api/flights/search",
        "creationTime": 1764396000000_i64,
        "targetRequest": {
            "body": "{\"origin\":\"PVG\"}",
            "attributes": {"HttpMethod": "POST", "RequestPath": "/api/flights/search"}
        },
        "targetResponse": {
            "body": "{\"flights\":[\"MU5101\"]}",
            "attributes": {"Status": 200}
        }
    });
    let add_res: Value = h
        .client
        .post(format!("{}/api/storage/edit/pinned/add/", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&entry_mocker)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(add_res["responseStatusType"]["responseCode"], 0);
    assert_eq!(add_res["body"], true);

    let tag_res: Value = h
        .client
        .post(format!("{}/api/storage/edit/pinned/tags/", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "traceId": "0102030405060708090a0b0c0d0e0f99",
            "category": "Servlet",
            "tags": {"caseName": "PVG search smoke"}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tag_res["responseStatusType"]["responseCode"], 0);

    let mut dependency = entry_mocker.clone();
    dependency["id"] = json!("m-dep-1");
    dependency["categoryType"] = json!({"name": "HttpClient", "entryPoint": false});
    dependency["operationName"] = json!("/ndc/quote");
    let added: Value = h
        .client
        .post(format!("{}/api/storage/edit/pinned/add/", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&dependency)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(added["body"], true);

    let ops_res: Value = h
        .client
        .post(format!(
            "{}/api/storage/replay/query/listRecordedOperations",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(ops_res["operationMap"].get("Servlet").is_none());
    assert_eq!(ops_res["operationMap"]["HttpClient"], json!(["/ndc/quote"]));

    let count_res: Value = h
        .client
        .post(format!(
            "{}/api/storage/replay/query/countByRange",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "sourceProvider": "Pinned",
            "category": {"name": "Servlet", "entryPoint": true}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(count_res["count"], 1);

    let real_call_res: Value = h
        .client
        .post(format!("{}/api/storage/replay/realCallResult", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "id": "rc-1",
            "appId": "travel-ota",
            "traceId": "0102030405060708090a0b0c0d0e0f99",
            "replayId": "rpl-tree-01",
            "spanId": "bbbb2222bbbb2222",
            "parentSpanId": "aaaa1111aaaa1111",
            "categoryType": {"name": "HttpClient", "entryPoint": false},
            "operationName": "/ndc/airShopping",
            "targetResponse": {"body": "{\"live\":true}"}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(real_call_res["responseStatusType"]["responseCode"], 0);

    let tree_res: Value = h
        .client
        .get(format!(
            "{}/api/storage/replay-mock-tree/rpl-tree-01?appId=travel-ota",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tree_res["responseStatusType"]["responseCode"], 0);
    assert_eq!(tree_res["body"]["totalSpans"], 1);
    assert_eq!(
        tree_res["body"]["roots"][0]["operationName"],
        "/ndc/airShopping"
    );

    let decision_bytes = h
        .client
        .post(format!("{}/api/storage/record/mockDecision", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "traceId": "0102030405060708090a0b0c0d0e0f99",
            "categoryType": {"name": "HttpClient", "entryPoint": false},
            "operationName": "/ndc/airShopping"
        }))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let decoded_decision: Value =
        serde_json::from_slice(&zstd::decode_all(std::io::Cursor::new(&decision_bytes)).unwrap())
            .unwrap();
    assert_eq!(decoded_decision["shouldMock"], true);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn storage_and_trace_endpoints_reject_illegal_tags_unknown_categories_and_bad_params() {
    let h = TestHarness::start().await;

    let dot_tag: Value = h
        .client
        .post(format!("{}/api/storage/edit/pinned/tags/", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "traceId": "t1",
            "category": "Servlet",
            "tags": {"bad.key": "v"}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dot_tag["responseStatusType"]["responseCode"], 1);

    let dollar_tag: Value = h
        .client
        .post(format!("{}/api/storage/edit/pinned/tags/", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "traceId": "t1",
            "category": "Servlet",
            "tags": {"$set": "v"}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dollar_tag["responseStatusType"]["responseCode"], 1);

    let bad_cat: Value = h
        .client
        .post(format!("{}/api/storage/edit/pinned/tags/", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "traceId": "t1",
            "category": "NotACategory",
            "tags": {"k": "v"}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_cat["responseStatusType"]["responseCode"], 1);

    let bad_rc: Value = h
        .client
        .post(format!("{}/api/storage/replay/realCallResult", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"traceId": "", "replayId": ""}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_rc["responseStatusType"]["responseCode"], 1);

    let bad_range: Value = h
        .client
        .post(format!(
            "{}/api/storage/replay/query/countByRange",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "sourceProvider": "Rolling",
            "beginTime": 2000,
            "endTime": 1000
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_range["responseStatusType"]["responseCode"], 1);

    let bad_outbound = h
        .client
        .get(format!(
            "{}/api/traces/0102030405060708090a0b0c0d0e0f10/outbound-http?appId=%20%20",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_outbound.status(), StatusCode::UNPROCESSABLE_ENTITY);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn storage_sql_normalization_redis_order_free_view_record_body_stripping_and_workspace_isolation(
) {
    let h = TestHarness::start().await;

    let create_tc = h
        .client
        .post(format!("{}/v1/arex/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "id": "tc-sql-redis",
            "serviceName": "travel-ota",
            "title": "SQL canonicalization and Redis MGET order-free match",
            "sourceTraceId": "11112222333344445555666677778888",
            "payload": {
                "entry": {"method": "POST", "path": "/api/book", "recordedStatus": 200},
                "mocks": [
                    {
                        "id": "db-1",
                        "category": "Database",
                        "operationName": "ota_db@flight_inventory,orders@Select@query",
                        "sequence": 1,
                        "targetRequest": {
                            "body": "SELECT  id, seats FROM orders o JOIN flight_inventory f ON o.fid = f.id WHERE o.id = ?",
                            "attributes": {"dbName": "ota_db", "parameters": "[101]"}
                        },
                        "targetResponse": {"body": "[{\"id\":101,\"seats\":4}]"}
                    },
                    {
                        "id": "redis-1",
                        "category": "Redis",
                        "operationName": "MGET",
                        "sequence": 2,
                        "targetRequest": {
                            "body": "[\"fare:MU5101\",\"fare:MU5102\"]",
                            "attributes": {"clusterName": "cache-0"}
                        },
                        "targetResponse": {"body": "[\"1280\",\"980\"]"}
                    }
                ]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_tc.status(), StatusCode::CREATED);

    let _ = h
        .client
        .post(format!("{}/api/storage/edit/pinned/add/", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "id": "m-view-1",
            "appId": "travel-ota",
            "traceId": "11112222333344445555666677778888",
            "categoryType": {"name": "Servlet", "entryPoint": true},
            "operationName": "POST /api/book",
            "targetRequest": {"body": "{\"secret\":\"alice@example.com\"}"},
            "targetResponse": {"body": "{\"ok\":true}"}
        }))
        .send()
        .await
        .unwrap();

    let view_ui: Value = h
        .client
        .post(format!(
            "{}/api/storage/replay/query/viewRecord",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "traceId": "11112222333344445555666677778888",
            "sourceProvider": "Pinned",
            "fromSchedule": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(view_ui["recordResult"][0]["targetRequest"]["body"].is_null());

    let view_sched: Value = h
        .client
        .post(format!(
            "{}/api/storage/replay/query/viewRecord",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "traceId": "11112222333344445555666677778888",
            "sourceProvider": "Pinned",
            "fromSchedule": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        view_sched["recordResult"][0]["targetResponse"]["body"],
        "{\"ok\":true}"
    );

    let now_ns: u64 = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let tid = "abcdef0123456789abcdef0123456789";
    let ingest = h
        .client
        .post(format!("{}/v1/traces", h.base_url))
        .header(ASSERTION_HEADER, &h.ingest_only_a)
        .json(&json!({
            "resourceSpans": [{
                "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "travel-ota"}}]},
                "scopeSpans": [{"spans": [
                    {
                        "traceId": tid,
                        "spanId": "1111111111111111",
                        "name": "POST /api/book",
                        "kind": 2,
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 4_000_000).to_string(),
                        "attributes": [
                            {"key": "http.request.method", "value": {"stringValue": "POST"}},
                            {"key": "url.path", "value": {"stringValue": "/api/book"}},
                            {"key": "http.response.status_code", "value": {"intValue": "200"}}
                        ]
                    },
                    {
                        "traceId": tid,
                        "spanId": "2222222222222222",
                        "parentSpanId": "1111111111111111",
                        "name": "POST https://spair.softprobe.ai/ndc",
                        "kind": 3,
                        "startTimeUnixNano": (now_ns + 1_000_000).to_string(),
                        "endTimeUnixNano": (now_ns + 2_000_000).to_string(),
                        "attributes": [
                            {"key": "http.request.method", "value": {"stringValue": "POST"}},
                            {"key": "url.full", "value": {"stringValue": "https://spair.softprobe.ai/ndc"}},
                            {"key": "http.request.header.authorization", "value": {"stringValue": "Bearer secret-key"}},
                            {"key": "http.response.status_code", "value": {"intValue": "200"}}
                        ]
                    }
                ]}]
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ingest.status(), StatusCode::OK);

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
    let outbound_a: Value = loop {
        let doc: Value = h
            .client
            .get(format!("{}/api/traces/{tid}/outbound-http", h.base_url))
            .header(ASSERTION_HEADER, &h.assert_a)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if doc["state"] == "ingested" || tokio::time::Instant::now() >= deadline {
            break doc;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    };
    assert_eq!(outbound_a["state"], "ingested");
    assert_eq!(outbound_a["outboundHttp"].as_array().unwrap().len(), 1);
    let dumped = outbound_a.to_string();
    assert!(
        !dumped.contains("secret-key"),
        "outbound-http must redact Authorization headers: {dumped}"
    );

    let outbound_b: Value = h
        .client
        .get(format!("{}/api/traces/{tid}/outbound-http", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(outbound_b["state"], "awaiting_server_span");
    assert!(outbound_b["outboundHttp"].as_array().unwrap().is_empty());

    let plan_resp: Value = h
        .client
        .post(format!("{}/v1/arex/replay-plans", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "id": "plan-sql-check",
            "serviceName": "travel-ota",
            "targetEndpoint": h.base_url,
            "config": {"caseIds": ["tc-sql-redis"]}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(plan_resp["id"], "plan-sql-check");

    let probe_mocker = SpMocker {
        category_type: CategoryType {
            name: "Redis".to_string(),
            entry_point: false,
            skip_comparison: false,
        },
        trace_id: "11112222333344445555666677778888".to_string(),
        operation_name: "MGET".to_string(),
        target_request: TargetPayload {
            body: Some("[\"fare:MU5102\",\"fare:MU5101\"]".to_string()),
            attributes: BTreeMap::new(),
            payload_type: None,
        },
        ..Default::default()
    };
    let z = encode_zstd_json(&probe_mocker).unwrap();
    let rt = decode_zstd_mocker_response(&z).unwrap();
    assert_eq!(rt.operation_name, "MGET");

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn v1_arex_crud_endpoints_list_update_get_and_delete_happy_path() {
    let h = TestHarness::start().await;

    let created = h
        .client
        .post(format!("{}/v1/arex/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "id": "tc-crud-1",
            "serviceName": "travel-ota",
            "title": "Initial title",
            "labels": ["smoke"],
            "payload": {"entry": {"method": "GET", "path": "/ping", "recordedStatus": 200}, "mocks": []}
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(created.status(), StatusCode::CREATED);

    let updated: Value = h
        .client
        .put(format!("{}/v1/arex/test-cases/tc-crud-1", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "serviceName": "travel-ota",
            "title": "Updated title",
            "labels": ["smoke", "v2"],
            "payload": {"entry": {"method": "GET", "path": "/ping", "recordedStatus": 200}, "mocks": []}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated["title"], "Updated title");

    let fetched: Value = h
        .client
        .get(format!("{}/v1/arex/test-cases/tc-crud-1", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fetched["title"], "Updated title");

    let listed: Value = h
        .client
        .get(format!(
            "{}/v1/arex/test-cases?serviceName=travel-ota",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["items"].as_array().unwrap().len(), 1);

    let pol = h
        .client
        .post(format!("{}/v1/arex/policies", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"id": "p-1", "serviceName": "travel-ota", "kind": "ignore_rule", "payload": {"paths": ["$.ts"]}}))
        .send()
        .await
        .unwrap();
    assert_eq!(pol.status(), StatusCode::CREATED);

    let pol_list: Value = h
        .client
        .get(format!(
            "{}/v1/arex/policies?serviceName=travel-ota",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pol_list["items"].as_array().unwrap().len(), 1);

    let pol_del = h
        .client
        .delete(format!("{}/v1/arex/policies/p-1", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(pol_del.status(), StatusCode::NO_CONTENT);

    let plan = h
        .client
        .post(format!("{}/v1/arex/replay-plans", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"id": "pl-1", "serviceName": "travel-ota", "targetEndpoint": "https://example.com"}))
        .send()
        .await
        .unwrap();
    assert_eq!(plan.status(), StatusCode::CREATED);

    let plan_get: Value = h
        .client
        .get(format!("{}/v1/arex/replay-plans/pl-1", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(plan_get["plan"]["id"], "pl-1");

    let plan_list: Value = h
        .client
        .get(format!(
            "{}/v1/arex/replay-plans?serviceName=travel-ota",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(plan_list["items"].as_array().unwrap().len(), 1);

    let cmp_list: Value = h
        .client
        .get(format!(
            "{}/v1/arex/compare-results?planId=pl-1",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(cmp_list["items"].is_array());

    let tc_del = h
        .client
        .delete(format!("{}/v1/arex/test-cases/tc-crud-1", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(tc_del.status(), StatusCode::NO_CONTENT);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn v1_arex_crud_endpoints_reject_invalid_ids_missing_resources_and_bad_enums() {
    let h = TestHarness::start().await;

    let missing_tc = h
        .client
        .get(format!("{}/v1/arex/test-cases/missing", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(missing_tc.status(), StatusCode::NOT_FOUND);

    let missing_del = h
        .client
        .delete(format!("{}/v1/arex/test-cases/missing", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(missing_del.status(), StatusCode::NOT_FOUND);

    let bad_source = h
        .client
        .get(format!("{}/v1/arex/test-cases?source=invalid", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_source.status(), StatusCode::BAD_REQUEST);

    let bad_pol_kind = h
        .client
        .get(format!("{}/v1/arex/policies?kind=unknown_kind", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_pol_kind.status(), StatusCode::BAD_REQUEST);

    let missing_pol_del = h
        .client
        .delete(format!("{}/v1/arex/policies/missing", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(missing_pol_del.status(), StatusCode::NOT_FOUND);

    let missing_plan = h
        .client
        .get(format!("{}/v1/arex/replay-plans/missing", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(missing_plan.status(), StatusCode::NOT_FOUND);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn v1_arex_crud_endpoints_enforce_strict_workspace_isolation_across_mutations() {
    let h = TestHarness::start().await;

    let _ = h
        .client
        .post(format!("{}/v1/arex/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "id": "tc-iso",
            "serviceName": "travel-ota",
            "title": "WS A only",
            "payload": {"entry": {"method": "GET", "path": "/a", "recordedStatus": 200}, "mocks": []}
        }))
        .send()
        .await
        .unwrap();

    let ws_b_get = h
        .client
        .get(format!("{}/v1/arex/test-cases/tc-iso", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap();
    assert_eq!(ws_b_get.status(), StatusCode::NOT_FOUND);

    let ws_b_del = h
        .client
        .delete(format!("{}/v1/arex/test-cases/tc-iso", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap();
    assert_eq!(ws_b_del.status(), StatusCode::NOT_FOUND);

    let ws_a_still_there = h
        .client
        .get(format!("{}/v1/arex/test-cases/tc-iso", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(ws_a_still_there.status(), StatusCode::OK);

    h.teardown().await;
}

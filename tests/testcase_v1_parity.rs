#[path = "arex/support.rs"]
mod support;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use reqwest::StatusCode;
use serde_json::{json, Value};
use sha2::Sha256;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::ArexAuthConfig;
use softprobe_server::domain::TargetPayload;
use softprobe_server::mocker::{
    decode_zstd_mocker_response, encode_zstd_json, CategoryType, SpMocker,
    HEADER_MOCK_STRATEGY_CODE,
};
use softprobe_server::repo::ArexRepository;
use softprobe_server::routes::create_unified_app;
use std::collections::BTreeMap;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::task::JoinHandle;
use uuid::Uuid;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, Request as WireRequest, Respond, ResponseTemplate};

const TEST_HMAC_SECRET: &str = "testcase-v1-parity-hmac-secret";
const WS_A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS_B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

struct V1Harness {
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

impl V1Harness {
    async fn start() -> Self {
        std::env::set_var("ASSERTION_HMAC_SECRET", TEST_HMAC_SECRET);
        let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL")
            .expect("run make test-arex for isolated PostgreSQL");
        let arex_schema = format!("arex_tc1_{}", Uuid::new_v4().simple());
        let lake_schema = format!("lake_tc1_{}", Uuid::new_v4().simple());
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
        let (app, _lake_state, _arex_state) = create_unified_app(
            config,
            None,
            repo.clone(),
            ArexAuthConfig::cloud_with_loopback_for_test(),
        )
        .await
        .expect("create unified app");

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
            ingest_only_a: mint_assertion(WS_A, Some("ingest-tc"), Some(&["ingest"])),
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
async fn test_cases_v1_upsert_list_get_delete_export_and_fork_happy_path() {
    let h = V1Harness::start().await;

    for mocker in [
        json!({
            "id": "m-base-entry",
            "appId": "travel-ota",
            "traceId": "rec-base-01",
            "categoryType": {"name": "Servlet", "entryPoint": true},
            "operationName": "POST /api/flights/search",
            "creationTime": 1764396001000_i64,
            "targetRequest": {
                "body": "{\"origin\":\"SHA\",\"contactEmail\":\"alice@example.com\"}",
                "attributes": {
                    "HttpMethod": "POST",
                    "RequestPath": "/api/flights/search",
                    "Headers": "{\"Api-Key\":\"live-secret-token\",\"Content-Type\":\"application/json\"}"
                }
            },
            "targetResponse": {
                "body": "{\"flights\":[\"MU5101\"],\"contactEmail\":\"alice@example.com\"}",
                "attributes": {"Status": 200}
            }
        }),
        json!({
            "id": "m-base-dep",
            "appId": "travel-ota",
            "traceId": "rec-base-01",
            "categoryType": {"name": "HttpClient", "entryPoint": false},
            "operationName": "/ndc/airShopping",
            "creationTime": 1764396002000_i64,
            "targetRequest": {
                "body": "{\"url\":\"https://spair.softprobe.ai/ndc/airShopping\",\"responseType\":\"java.lang.String\"}",
                "attributes": {"HttpMethod": "POST"}
            },
            "targetResponse": {
                "type": "io.softprobe.inst.httpclient.resttemplate.ResponseEntityWrapper-java.lang.String",
                "body": "{\"httpStatus\":200,\"headers\":{\"Content-Type\":[\"application/json\"],\"Api-Key\":[\"ndc-secret\"]},\"body\":\"{\\\"flight\\\":\\\"MU5101\\\"}\"}"
            }
        }),
    ] {
        let res = h
            .client
            .post(format!("{}/api/storage/edit/pinned/add", h.base_url))
            .header(ASSERTION_HEADER, &h.assert_a)
            .json(&mocker)
            .send()
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
    }

    let exported: Value = h
        .client
        .post(format!("{}/api/test-cases/export-baseline", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "recordId": "rec-base-01"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(exported["schemaVersion"], "arex.test-case/v1");
    assert_eq!(exported["origin"], "CAPTURED");
    assert_eq!(exported["parentCaseId"], "rec-base-01");
    assert_eq!(
        exported["arexSpec"]["dependencies"][0]["response"]["status"],
        200
    );
    let exported_str = exported.to_string();
    assert!(
        !exported_str.contains("live-secret-token") && !exported_str.contains("ndc-secret"),
        "export-baseline must redact sensitive Api-Key headers: {exported_str}"
    );
    assert!(
        !exported_str.contains("alice@example.com"),
        "export-baseline must mask email fields: {exported_str}"
    );

    let forked: Value = h
        .client
        .post(format!("{}/api/test-cases/fork", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "fromRecordId": "rec-base-01",
            "suitePath": "flights/search",
            "title": "Forked flight search"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let forked_id = forked["id"].as_str().unwrap().to_string();
    assert!(forked_id.starts_with("tc-"));
    assert_eq!(forked["origin"], "AI_FORKED");
    assert_eq!(forked["status"], "ACTIVE");

    let upsert_res: Value = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-vip-bag",
            "appId": "travel-ota",
            "suitePath": "flights/baggage",
            "title": "VIP zero bag fee",
            "kind": "AREX",
            "status": "ACTIVE",
            "tags": ["vip", "baggage"],
            "extraVendorField": "kept-intact",
            "requirementLinks": [{"provider": "jira", "externalId": "OTA-892"}],
            "arexSpec": {
                "input": {"method": "POST", "path": "/api/checkout", "body": {"bagCount": 1}},
                "assertionRules": {
                    "assertions": [
                        {"id": "ok-200", "expression": "response.status == 200 && body.fee == 0"}
                    ]
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(upsert_res["id"], "tc-vip-bag");

    let got: Value = h
        .client
        .get(format!("{}/api/test-cases/tc-vip-bag", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(got["extraVendorField"], "kept-intact");

    let page: Value = h
        .client
        .get(format!(
            "{}/api/test-cases?appId=travel-ota&suitePath=flights&kind=AREX&status=ACTIVE&tag=vip&page=1&pageSize=20",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(page["total"], 1);
    assert_eq!(page["items"][0]["id"], "tc-vip-bag");

    let del: Value = h
        .client
        .delete(format!(
            "{}/api/test-cases/{forked_id}?appId=travel-ota",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del["deleted"], true);
    assert_eq!(del["id"], forked_id);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn test_cases_v1_reject_invalid_schema_bad_cel_cross_app_collision_and_unauthenticated_requests(
) {
    let h = V1Harness::start().await;

    let unauth = h
        .client
        .get(format!("{}/api/test-cases?appId=travel-ota", h.base_url))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let forbidden = h
        .client
        .get(format!("{}/api/test-cases?appId=travel-ota", h.base_url))
        .header(ASSERTION_HEADER, &h.ingest_only_a)
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    let missing = h
        .client
        .get(format!("{}/api/test-cases/non-existent", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    let missing_json: Value = missing.json().await.unwrap();
    assert_eq!(missing_json["error"]["code"], "NOT_FOUND");

    let bad_cel = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "appId": "travel-ota",
            "kind": "AREX",
            "title": "Broken CEL",
            "arexSpec": {
                "assertionRules": {
                    "assertions": [{"id": "bad", "expression": "status === 200"}]
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cel.status(), StatusCode::BAD_REQUEST);
    let bad_cel_json: Value = bad_cel.json().await.unwrap();
    assert_eq!(bad_cel_json["error"]["code"], "VALIDATION_ERROR");

    let bad_schema = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "wrong/v9",
            "appId": "travel-ota",
            "kind": "AREX"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_schema.status(), StatusCode::BAD_REQUEST);

    let missing_export = h
        .client
        .post(format!("{}/api/test-cases/export-baseline", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "recordId": "missing-rec"}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_export.status(), StatusCode::NOT_FOUND);

    let missing_fork = h
        .client
        .post(format!("{}/api/test-cases/fork", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "fromRecordId": "missing-rec"}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_fork.status(), StatusCode::NOT_FOUND);

    let bad_del = h
        .client
        .delete(format!("{}/api/test-cases/tc-1", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_del.status(), StatusCode::BAD_REQUEST);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn test_cases_v1_enforce_workspace_isolation_across_fork_get_list_and_delete() {
    let h = V1Harness::start().await;

    let _ = h
        .client
        .post(format!("{}/api/storage/edit/pinned/add", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "id": "m-iso-1",
            "appId": "travel-ota",
            "traceId": "rec-iso-a",
            "categoryType": {"name": "Servlet", "entryPoint": true},
            "operationName": "GET /api/ping",
            "targetRequest": {"attributes": {"HttpMethod": "GET", "RequestPath": "/api/ping"}},
            "targetResponse": {"body": "{\"ok\":true}", "attributes": {"Status": 200}}
        }))
        .send()
        .await
        .unwrap();

    let _ = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-iso-shared",
            "appId": "travel-ota",
            "kind": "MANUAL",
            "title": "WS A manual case",
            "manualSpec": {"steps": ["Open app"], "expectedOutcome": "Works"}
        }))
        .send()
        .await
        .unwrap();

    let b_export = h
        .client
        .post(format!("{}/api/test-cases/export-baseline", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .json(&json!({"appId": "travel-ota", "recordId": "rec-iso-a"}))
        .send()
        .await
        .unwrap();
    assert_eq!(b_export.status(), StatusCode::NOT_FOUND);

    let b_fork = h
        .client
        .post(format!("{}/api/test-cases/fork", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .json(&json!({"appId": "travel-ota", "fromRecordId": "rec-iso-a"}))
        .send()
        .await
        .unwrap();
    assert_eq!(b_fork.status(), StatusCode::NOT_FOUND);

    let b_get = h
        .client
        .get(format!("{}/api/test-cases/tc-iso-shared", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap();
    assert_eq!(b_get.status(), StatusCode::NOT_FOUND);

    let b_list: Value = h
        .client
        .get(format!("{}/api/test-cases?appId=travel-ota", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_list["total"], 0);

    let b_del: Value = h
        .client
        .delete(format!(
            "{}/api/test-cases/tc-iso-shared?appId=travel-ota",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_del["deleted"], false);

    let a_still = h
        .client
        .get(format!("{}/api/test-cases/tc-iso-shared", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(a_still.status(), StatusCode::OK);

    h.teardown().await;
}

struct AgentSimResponder {
    server_url: String,
    assertion: String,
    operation: String,
}

impl Respond for AgentSimResponder {
    fn respond(&self, request: &WireRequest) -> ResponseTemplate {
        let replay_id = request
            .headers
            .get("sp-replay-id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let trace_id = request
            .headers
            .get("arex-record-id")
            .or_else(|| request.headers.get("sp-record-id"))
            .and_then(|v| v.to_str().ok())
            .unwrap_or("tc-run-1")
            .to_string();
        let server_url = self.server_url.clone();
        let assertion = self.assertion.clone();
        let op = self.operation.clone();

        let dep_body = std::thread::spawn(move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            rt.block_on(async move {
                let mocker = SpMocker {
                    app_id: Some("travel-ota".to_string()),
                    trace_id,
                    replay_id: Some(replay_id),
                    category_type: CategoryType {
                        name: "HttpClient".to_string(),
                        entry_point: false,
                        skip_comparison: false,
                    },
                    operation_name: op,
                    target_request: TargetPayload {
                        body: Some("{\"origin\":\"SHA\"}".to_string()),
                        attributes: BTreeMap::new(),
                        payload_type: None,
                    },
                    ..Default::default()
                };
                let compressed = encode_zstd_json(&mocker).unwrap();
                let resp = reqwest::Client::new()
                    .post(format!("{server_url}/api/storage/record/query"))
                    .header(ASSERTION_HEADER, assertion)
                    .header(HEADER_MOCK_STRATEGY_CODE, "0")
                    .body(compressed)
                    .send()
                    .await
                    .unwrap();
                let must_mock = resp.headers().contains_key("mustMock");
                let bytes = resp.bytes().await.unwrap();
                let decoded = decode_zstd_mocker_response(&bytes).unwrap_or_default();
                (must_mock, decoded.target_response.body.unwrap_or_default())
            })
        })
        .join()
        .unwrap();

        if dep_body.0 && dep_body.1.is_empty() {
            return ResponseTemplate::new(502)
                .set_body_json(json!({"error": "UNMOCKED_DEPENDENCY"}));
        }
        let flight = if dep_body.1.contains("SP9999") {
            "SP9999"
        } else {
            "LIVE-000"
        };
        ResponseTemplate::new(200)
            .insert_header("x-trace-mode", "replay")
            .set_body_json(json!({
                "flight": flight,
                "totalCharge": 0
            }))
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn test_runs_execute_cel_assertions_mock_bridge_and_junit_ctrf_export_happy_path() {
    let h = V1Harness::start().await;
    let target = MockServer::start().await;

    Mock::given(method("POST"))
        .and(path("/api/flights/book"))
        .respond_with(AgentSimResponder {
            server_url: h.base_url.clone(),
            assertion: h.assert_a.clone(),
            operation: "/ndc/airShopping".to_string(),
        })
        .mount(&target)
        .await;

    let put_case = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-exec-01",
            "appId": "travel-ota",
            "suitePath": "flights/book",
            "title": "Healed SP9999 booking",
            "kind": "AREX",
            "status": "ACTIVE",
            "requirementLinks": [{"provider": "jira", "externalId": "OTA-500"}],
            "arexSpec": {
                "input": {
                    "method": "POST",
                    "path": "/api/flights/book",
                    "body": {"origin": "SHA"}
                },
                "expectedOutput": {
                    "status": 200,
                    "body": {"flight": "SP9999", "totalCharge": 0}
                },
                "dependencies": [
                    {
                        "stubId": "st-ndc-1",
                        "category": "HttpClient",
                        "operationName": "/ndc/airShopping",
                        "request": {"body": "{\"origin\":\"SHA\"}"},
                        "response": {
                            "status": 200,
                            "body": "{\"flight\":\"SP9999\"}"
                        }
                    }
                ],
                "assertionRules": {
                    "assertions": [
                        {
                            "id": "status-and-header",
                            "expression": "status == 200 && response.status == 200 && hasHeader('x-trace-mode')"
                        },
                        {
                            "id": "body-and-calls",
                            "expression": "bodyRaw.contains('SP9999') && math.abs(body.totalCharge - baseline.body.totalCharge) == 0 && calls.count('HttpClient', '/ndc/*') == 1 && callCount('*', '*') == 1"
                        }
                    ]
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_case.status(), StatusCode::OK);

    let run_res: Value = h
        .client
        .post(format!("{}/api/test-runs/execute", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": target.uri(),
            "caseIds": ["tc-exec-01"],
            "gitSha": "abc1234"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_res["passed"], true, "run_res: {run_res}");
    assert_eq!(run_res["passedCount"], 1);
    assert_eq!(run_res["results"][0]["failureCategory"], "NONE");
    let run_id = run_res["runId"].as_str().unwrap();

    let junit_exp: Value = h
        .client
        .get(format!(
            "{}/api/test-runs/{run_id}/export?format=junit",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(junit_exp["format"], "junit");
    assert!(junit_exp["content"]
        .as_str()
        .unwrap()
        .contains("<testsuites"));
    assert!(junit_exp["content"].as_str().unwrap().contains("OTA-500"));

    let ctrf_exp: Value = h
        .client
        .get(format!(
            "{}/api/test-runs/{run_id}/export?format=ctrf",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ctrf_parsed: Value = serde_json::from_str(ctrf_exp["content"].as_str().unwrap()).unwrap();
    assert_eq!(ctrf_parsed["reportFormat"], "CTRF");
    assert_eq!(ctrf_parsed["results"]["summary"]["passed"], 1);

    let imp_junit: Value = h
        .client
        .post(format!("{}/api/test-runs/import", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "format": "junit",
            "runner": "pytest",
            "content": "<testsuite name=\"py\"><testcase name=\"test_refund [OTA-901]\" time=\"0.02\"/><testcase name=\"test_skip\" time=\"0.001\"><skipped message=\"later\"/></testcase></testsuite>"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(imp_junit["importedCases"], 2);
    assert_eq!(imp_junit["passedCount"], 1);
    assert_eq!(imp_junit["skippedCount"], 1);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn test_runs_reject_invalid_targets_missing_runs_bad_xml_and_non_arex_execution() {
    let h = V1Harness::start().await;

    let unauth = h
        .client
        .post(format!("{}/api/test-runs/execute", h.base_url))
        .json(&json!({"appId": "travel-ota", "targetEnv": "https://example.com"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let ssrf = h
        .client
        .post(format!("{}/api/test-runs/execute", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "http://169.254.169.254/latest/meta-data",
            "caseIds": ["tc-1"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ssrf.status(), StatusCode::BAD_REQUEST);

    let _ = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-manual-only",
            "appId": "travel-ota",
            "kind": "MANUAL",
            "title": "Manual check"
        }))
        .send()
        .await
        .unwrap();

    let manual_exec = h
        .client
        .post(format!("{}/api/test-runs/execute", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "http://127.0.0.1:9",
            "caseIds": ["tc-manual-only"]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(manual_exec.status(), StatusCode::BAD_REQUEST);

    let bad_import = h
        .client
        .post(format!("{}/api/test-runs/import", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "format": "junit",
            "content": "<!DOCTYPE foo [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]><testsuite/>"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_import.status(), StatusCode::BAD_REQUEST);

    let missing_exp = h
        .client
        .get(format!(
            "{}/api/test-runs/tr-does-not-exist/export?format=junit",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(missing_exp.status(), StatusCode::NOT_FOUND);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn test_runs_classify_mock_miss_authoring_error_env_error_and_real_bug_with_mcp_auto_heal() {
    let h = V1Harness::start().await;
    let target = MockServer::start().await;

    Mock::given(method("POST"))
        .and(path("/api/flights/miss"))
        .respond_with(AgentSimResponder {
            server_url: h.base_url.clone(),
            assertion: h.assert_a.clone(),
            operation: "/ndc/unmockedPricing".to_string(),
        })
        .mount(&target)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/flights/bad-input"))
        .respond_with(ResponseTemplate::new(422).set_body_json(json!({"error": "missing origin"})))
        .mount(&target)
        .await;
    Mock::given(method("POST"))
        .and(path("/api/flights/buggy-fee"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"totalCharge": 25})))
        .mount(&target)
        .await;

    let _ = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-miss",
            "appId": "travel-ota",
            "kind": "AREX",
            "arexSpec": {
                "input": {"method": "POST", "path": "/api/flights/miss"},
                "injectionRules": {"operations": {"forceMock": ["HttpClient:*"]}},
                "assertionRules": {
                    "assertions": [{"id": "sp9999", "expression": "status == 200 && bodyRaw.contains('SP9999')"}]
                }
            }
        }))
        .send()
        .await
        .unwrap();

    let miss_run: Value = h
        .client
        .post(format!("{}/api/test-runs/execute", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": target.uri(),
            "caseIds": ["tc-miss"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        miss_run["results"][0]["failureCategory"],
        "MOCK_MISS_OR_DRIFT"
    );
    assert_eq!(
        miss_run["results"][0]["unmockedCalls"][0]["operationName"],
        "/ndc/unmockedPricing"
    );
    let mut healed_stub = miss_run["results"][0]["unmockedCalls"][0]["stubTemplate"].clone();
    assert!(healed_stub.is_object());
    healed_stub["response"] = json!({
        "status": 200,
        "body": "{\"flight\":\"SP9999\"}"
    });

    let heal_put = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-miss",
            "appId": "travel-ota",
            "kind": "AREX",
            "arexSpec": {
                "input": {"method": "POST", "path": "/api/flights/miss"},
                "dependencies": [healed_stub],
                "injectionRules": {"operations": {"forceMock": ["HttpClient:*"]}},
                "assertionRules": {
                    "assertions": [{"id": "sp9999", "expression": "status == 200 && bodyRaw.contains('SP9999')"}]
                }
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(heal_put.status(), StatusCode::OK);

    let healed_run: Value = h
        .client
        .post(format!("{}/api/test-runs/execute", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": target.uri(),
            "caseIds": ["tc-miss"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(healed_run["passed"], true, "healed_run: {healed_run}");
    assert_eq!(healed_run["results"][0]["failureCategory"], "NONE");

    let ws_b_exp = h
        .client
        .get(format!(
            "{}/api/test-runs/{}/export?format=ctrf",
            h.base_url,
            miss_run["runId"].as_str().unwrap()
        ))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap();
    assert_eq!(ws_b_exp.status(), StatusCode::NOT_FOUND);

    for (id, p, expr) in [
        ("tc-author-err", "/api/flights/bad-input", "body.ok == true"),
        (
            "tc-real-bug",
            "/api/flights/buggy-fee",
            "response.status == 200 && body.totalCharge == 0",
        ),
    ] {
        let _ = h
            .client
            .put(format!("{}/api/test-cases", h.base_url))
            .header(ASSERTION_HEADER, &h.assert_a)
            .json(&json!({
                "schemaVersion": "arex.test-case/v1",
                "id": id,
                "appId": "travel-ota",
                "kind": "AREX",
                "arexSpec": {
                    "input": {"method": "POST", "path": p},
                    "assertionRules": {"assertions": [{"id": "a1", "expression": expr}]}
                }
            }))
            .send()
            .await
            .unwrap();
    }

    let combined: Value = h
        .client
        .post(format!("{}/api/test-runs/execute", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": target.uri(),
            "caseIds": ["tc-author-err", "tc-real-bug"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        combined["results"][0]["failureCategory"],
        "TEST_AUTHORING_ERROR"
    );
    assert_eq!(
        combined["results"][1]["failureCategory"],
        "REAL_APPLICATION_BUG"
    );

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn issue_trackers_configure_write_only_token_coverage_aggregation_and_github_bug_creation_happy_path(
) {
    let h = V1Harness::start().await;
    let gh_mock = MockServer::start().await;

    Mock::given(method("POST"))
        .and(path("/repos/acme/ota/issues"))
        .respond_with(ResponseTemplate::new(201).set_body_json(json!({
            "number": 77,
            "html_url": "https://github.com/acme/ota/issues/77",
            "state": "open"
        })))
        .mount(&gh_mock)
        .await;

    Mock::given(method("POST"))
        .and(path("/api/checkout"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({"totalCharge": 25})))
        .mount(&gh_mock)
        .await;

    let cfg_res: Value = h
        .client
        .put(format!("{}/api/issue-trackers/config", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "provider": "github",
            "baseUrl": gh_mock.uri(),
            "token": "ghp-top-secret-token",
            "defaultRepositoryOrProject": "acme/ota"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cfg_res["configured"], true);
    assert!(
        cfg_res.get("token").is_none() && !cfg_res.to_string().contains("ghp-top-secret-token"),
        "tracker token must be write-only: {cfg_res}"
    );

    let _ = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-cov-fail",
            "appId": "travel-ota",
            "kind": "AREX",
            "title": "Zero bag fee",
            "requirementLinks": [{"provider": "jira", "externalId": "OTA-102"}],
            "arexSpec": {
                "input": {"method": "POST", "path": "/api/checkout"},
                "assertionRules": {"assertions": [{"id": "zero", "expression": "body.totalCharge == 0"}]}
            }
        }))
        .send()
        .await
        .unwrap();

    let _ = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-cov-manual",
            "appId": "travel-ota",
            "kind": "MANUAL",
            "title": "Accessibility keyboard flow",
            "requirementLinks": [{"provider": "jira", "externalId": "OTA-103"}]
        }))
        .send()
        .await
        .unwrap();

    let exec_res: Value = h
        .client
        .post(format!("{}/api/test-runs/execute", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": gh_mock.uri(),
            "caseIds": ["tc-cov-fail"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let result_id = exec_res["results"][0]["resultId"].as_str().unwrap();

    let _ = h
        .client
        .post(format!("{}/api/test-runs/import", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "format": "junit",
            "content": "<testsuite name=\"unit\"><testcase name=\"test_discount [OTA-101]\" time=\"0.01\"/></testsuite>"
        }))
        .send()
        .await
        .unwrap();

    let bug_res: Value = h
        .client
        .post(format!("{}/api/issue-trackers/bugs", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "caseId": "tc-cov-fail",
            "resultId": result_id,
            "provider": "github",
            "repositoryOrProject": "acme/ota"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bug_res["externalId"], "77");
    assert_eq!(bug_res["status"], "OPEN");

    let cov: Value = h
        .client
        .get(format!(
            "{}/api/issue-trackers/coverage?appId=travel-ota&provider=local",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cov["summary"]["totalRequirements"], 3);
    assert_eq!(cov["summary"]["verified"], 1);
    assert_eq!(cov["summary"]["failing"], 1);
    assert_eq!(cov["summary"]["untested"], 1);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn issue_trackers_reject_unsupported_providers_missing_cases_and_unauthenticated_calls() {
    let h = V1Harness::start().await;

    let unauth = h
        .client
        .put(format!("{}/api/issue-trackers/config", h.base_url))
        .json(&json!({"appId": "travel-ota", "provider": "github"}))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

    let bad_cfg = h
        .client
        .put(format!("{}/api/issue-trackers/config", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({"appId": "travel-ota", "provider": "bugzilla"}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cfg.status(), StatusCode::BAD_REQUEST);

    for ssrf_url in [
        "http://169.254.169.254/latest/meta-data",
        "http://[::ffff:169.254.169.254]/latest",
    ] {
        let ssrf_cfg = h
            .client
            .put(format!("{}/api/issue-trackers/config", h.base_url))
            .header(ASSERTION_HEADER, &h.assert_a)
            .json(&json!({
                "appId": "travel-ota",
                "provider": "github",
                "baseUrl": ssrf_url,
                "token": "tok"
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(ssrf_cfg.status(), StatusCode::BAD_REQUEST, "{ssrf_url}");
    }

    let bad_cov = h
        .client
        .get(format!(
            "{}/api/issue-trackers/coverage?appId=travel-ota&provider=bugzilla",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_cov.status(), StatusCode::BAD_REQUEST);

    let missing_bug = h
        .client
        .post(format!("{}/api/issue-trackers/bugs", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "caseId": "tc-missing",
            "provider": "github",
            "repositoryOrProject": "acme/ota"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_bug.status(), StatusCode::NOT_FOUND);

    h.teardown().await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn issue_trackers_isolate_credentials_coverage_and_bug_links_across_workspaces() {
    let h = V1Harness::start().await;

    let _ = h
        .client
        .put(format!("{}/api/test-cases", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_a)
        .json(&json!({
            "schemaVersion": "arex.test-case/v1",
            "id": "tc-ws-a-req",
            "appId": "travel-ota",
            "kind": "MANUAL",
            "requirementLinks": [{"provider": "jira", "externalId": "OTA-777"}]
        }))
        .send()
        .await
        .unwrap();

    let cov_b: Value = h
        .client
        .get(format!(
            "{}/api/issue-trackers/coverage?appId=travel-ota&provider=local",
            h.base_url
        ))
        .header(ASSERTION_HEADER, &h.assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cov_b["summary"]["totalRequirements"], 0);

    let cross_bug = h
        .client
        .post(format!("{}/api/issue-trackers/bugs", h.base_url))
        .header(ASSERTION_HEADER, &h.assert_b)
        .json(&json!({
            "appId": "travel-ota",
            "caseId": "tc-ws-a-req",
            "provider": "github",
            "externalUrl": "https://github.com/acme/ota/issues/99"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cross_bug.status(), StatusCode::NOT_FOUND);

    h.teardown().await;
}

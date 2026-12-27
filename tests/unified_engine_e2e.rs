#[path = "arex/support.rs"]
mod support;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use softprobe_runtime::config::Config;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_runtime::workspace::ScopeProvisioningRequest;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::{ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use softprobe_server::domain::{
    DiffStatus, ReplayItemStatus, ReplayPlanStatus, ServiceName, TargetPayload, WorkspaceId,
};
use softprobe_server::mocker::{
    decode_zstd_mocker_response, encode_zstd_json, CategoryType, RegisterReplaySessionInput,
    SpMocker, EMPTY_INSTANCE_ZSTD_BYTES, REPLAY_SKIP_MOCK_ZSTD_BYTES,
};
use softprobe_server::repo::ArexRepository;
use softprobe_server::routes::{
    create_blackbox_ui_app, create_thelake_blackbox_mcp_app, create_unified_app,
};
use std::collections::BTreeMap;
use std::str::FromStr;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use tempfile::TempDir;
use tower::ServiceExt;
use uuid::Uuid;

const TEST_HMAC_SECRET: &str = "unified-e2e-hmac-secret";

fn mint_assertion(
    workspace_id: &str,
    agent_id: Option<&str>,
    capabilities: Option<&[&str]>,
) -> String {
    let mut payload = json!({
        "iss": "softprobe-edge",
        "aud": "sp-backend",
        "sub": "e2e-operator",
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

fn build_test_thelake_config(temp: &TempDir, pg_dsn: &str, lake_schema: &str) -> Config {
    let config = support::lake_config(temp.path(), pg_dsn, lake_schema, WorkspaceScopeMode::Shared);
    config
}

#[derive(Clone)]
struct SimulatedTargetAppState {
    softprobe_base_url: String,
    workspace_assertion: String,
    price_cents: Arc<AtomicI64>,
    client: reqwest::Client,
}

async fn simulated_checkout_endpoint(
    State(st): State<SimulatedTargetAppState>,
    headers: HeaderMap,
    _body: String,
) -> (StatusCode, Json<Value>) {
    let replay_id = headers
        .get("sp-replay-id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    let tracestate = headers
        .get("tracestate")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(
        tracestate.contains(&format!("rid:{replay_id}")),
        "replay runner must propagate W3C tracestate with rid"
    );

    let mocker_req = SpMocker {
        category_type: CategoryType {
            name: "HttpClient".to_string(),
            entry_point: false,
            skip_comparison: false,
        },
        trace_id: "0102030405060708090a0b0c0d0e0f10".to_string(),
        replay_id: Some(replay_id),
        operation_name: "/ndc/v21.3/airShopping".to_string(),
        target_request: TargetPayload {
            body: Some(r#"{"origin":"PVG","destination":"NRT"}"#.to_string()),
            attributes: BTreeMap::from([("spCallId".to_string(), json!("quote-1"))]),
            payload_type: Some("java.lang.String".to_string()),
        },
        ..Default::default()
    };
    let compressed_req = encode_zstd_json(&mocker_req).expect("zstd encode mocker query");

    let mock_resp = st
        .client
        .post(format!(
            "{}/api/storage/record/query",
            st.softprobe_base_url
        ))
        .header(ASSERTION_HEADER, &st.workspace_assertion)
        .header("content-type", "application/zstd-json")
        .header("x-sp-mock-strategy-code", "0")
        .body(compressed_req)
        .send()
        .await
        .expect("call softprobe-server mocker endpoint");
    assert_eq!(mock_resp.status(), StatusCode::OK);
    assert!(
        mock_resp.headers().get("content-encoding").is_none(),
        "mocker response must be raw application/octet-stream without Content-Encoding header"
    );
    let mock_bytes = mock_resp.bytes().await.unwrap();
    let decoded_mock = decode_zstd_mocker_response(&mock_bytes).expect("decode zstd mock hit");
    let upstream_json: Value = serde_json::from_str(
        decoded_mock
            .target_response
            .body
            .as_deref()
            .expect("mock response body"),
    )
    .unwrap();

    let carrier = upstream_json["carrier"].as_str().unwrap_or("UNKNOWN");
    let price = st.price_cents.load(Ordering::SeqCst);

    (
        StatusCode::OK,
        Json(json!({
            "bookingStatus": "CONFIRMED",
            "carrier": carrier,
            "totalPrice": price,
            "issuedAt": "2026-11-29T06:00:03Z",
            "traceNonce": Uuid::new_v4().to_string(),
        })),
    )
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn single_binary_runs_thelake_trace_ingest_promotion_mock_replay_and_cloud_auth() {
    std::env::set_var("ASSERTION_HMAC_SECRET", TEST_HMAC_SECRET);
    std::env::set_var("SOFTPROBE_RECORDING_INGEST_TOKEN", "unified-test-recorder");
    std::env::set_var(
        "SOFTPROBE_RECORDING_WORKSPACE_ID",
        "11111111-1111-4111-8111-111111111111",
    );

    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL")
        .expect("run make test-arex for isolated PostgreSQL");
    let arex_schema = format!("arex_e2e_{}", Uuid::new_v4().simple());
    let lake_schema = format!("thelake_e2e_{}", Uuid::new_v4().simple());
    let temp = TempDir::new().expect("tempdir");

    let config = Arc::new(build_test_thelake_config(&temp, &pg_dsn, &lake_schema));
    let repo = ArexRepository::connect_and_migrate(&pg_dsn, &arex_schema, 4)
        .await
        .expect("migrate arex schema");

    let (unified_app, lake_state, arex_state) = create_unified_app(
        config.clone(),
        None,
        repo.clone(),
        ArexAuthConfig::cloud_with_loopback_for_test(),
    )
    .await
    .expect("build unified thelake + arex app");

    for scope_id in [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    ] {
        lake_state
            .workspaces
            .provision_scope(ScopeProvisioningRequest {
                scope_id: scope_id.to_string(),
                metadata_schema: config.ducklake.metadata_schema.clone(),
                data_path: config.ducklake.data_path.clone(),
            })
            .await
            .expect("provision workspace scope in thelake");
    }

    let server_listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind unified server");
    let server_addr = server_listener.local_addr().unwrap();
    let base_url = format!("http://{server_addr}");
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(server_listener, unified_app).await;
    });

    let client = reqwest::Client::new();
    let ws_a = "11111111-1111-4111-8111-111111111111";
    let ws_b = "22222222-2222-4222-8222-222222222222";
    let assert_a = mint_assertion(ws_a, None, None);
    let assert_b = mint_assertion(ws_b, None, None);
    let ingest_only_a = mint_assertion(ws_a, Some("ingest-key-1"), Some(&["ingest"]));

    let health = client
        .get(format!("{base_url}/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);

    for (method, path) in [
        (reqwest::Method::GET, "/v1/arex/test-cases"),
        (reqwest::Method::POST, "/v1/arex/replay-plans"),
        (
            reqwest::Method::POST,
            "/api/storage/record/queryMockersTest",
        ),
    ] {
        let unauth = client
            .request(method.clone(), format!("{base_url}{path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(
            unauth.status(),
            StatusCode::UNAUTHORIZED,
            "cloud mode must reject unauthenticated {method} {path}"
        );

        let non_jwt_bearer = client
            .request(method.clone(), format!("{base_url}{path}"))
            .header("authorization", "Bearer non-jwt-opaque-token")
            .send()
            .await
            .unwrap();
        assert_eq!(
            non_jwt_bearer.status(),
            StatusCode::UNAUTHORIZED,
            "non-JWT bearer must fail closed with 401 without panicking on {method} {path}"
        );

        let forbidden = client
            .request(method.clone(), format!("{base_url}{path}"))
            .header(ASSERTION_HEADER, &ingest_only_a)
            .send()
            .await
            .unwrap();
        assert_eq!(
            forbidden.status(),
            StatusCode::FORBIDDEN,
            "ingest-only credentials must be forbidden on {method} {path}"
        );
    }

    assert_eq!(
        client
            .post(format!("{base_url}/api/storage/record/query"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .post(format!("{base_url}/api/storage/record/query"))
            .header("authorization", "Bearer non-jwt-opaque-token")
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .post(format!("{base_url}/api/storage/record/query"))
            .header(ASSERTION_HEADER, &ingest_only_a)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    let ssrf_plan = client
        .post(format!("{base_url}/v1/arex/replay-plans"))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "plan-ssrf-blocked",
            "serviceName": "travel-ota",
            "targetEndpoint": "http://169.254.169.254/latest/meta-data/"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ssrf_plan.status(), StatusCode::BAD_REQUEST);

    let now_ns: u64 = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let trace_id = "0102030405060708090a0b0c0d0e0f10";
    let otlp_payload = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "travel-ota"}}
                ]
            },
            "scopeSpans": [{
                "scope": {"name": "softprobe-obi"},
                "spans": [
                    {
                        "traceId": trace_id,
                        "spanId": "1111111111111111",
                        "name": "POST /api/checkout",
                        "kind": 2,
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 5_000_000).to_string(),
                        "attributes": [
                            {"key": "session.id", "value": {"stringValue": "sess-travel-01"}},
                            {"key": "sp_category_type", "value": {"stringValue": "Servlet"}},
                            {"key": "sp_segment_id", "value": {"stringValue": "1111111111111111"}},
                            {"key": "http.request.method", "value": {"stringValue": "POST"}},
                            {"key": "url.path", "value": {"stringValue": "/api/checkout"}},
                            {"key": "http.request.body", "value": {"stringValue": "{\"flight\":\"MU5101\"}"}},
                            {"key": "http.response.status_code", "value": {"intValue": "200"}},
                            {"key": "http.response.body", "value": {"stringValue": "{\"bookingStatus\":\"CONFIRMED\",\"carrier\":\"MU\",\"totalPrice\":1280,\"issuedAt\":\"2026-11-29T06:00:00Z\",\"traceNonce\":\"recorded-nonce\"}"}}
                        ]
                    },
                    {
                        "traceId": trace_id,
                        "spanId": "2222222222222222",
                        "parentSpanId": "1111111111111111",
                        "name": "POST /ndc/v21.3/airShopping",
                        "kind": 3,
                        "startTimeUnixNano": (now_ns + 1_000_000).to_string(),
                        "endTimeUnixNano": (now_ns + 3_000_000).to_string(),
                        "attributes": [
                            {"key": "session.id", "value": {"stringValue": "sess-travel-01"}},
                            {"key": "sp_category_type", "value": {"stringValue": "HttpClient"}},
                            {"key": "sp_operation_name", "value": {"stringValue": "/ndc/v21.3/airShopping"}},
                            {"key": "sp_target_request_json", "value": {"stringValue": "{\"body\":\"{\\\"origin\\\":\\\"PVG\\\",\\\"destination\\\":\\\"NRT\\\"}\",\"type\":\"java.lang.String\"}"}},
                            {"key": "sp_target_response_json", "value": {"stringValue": "{\"body\":\"{\\\"carrier\\\":\\\"MU\\\"}\",\"type\":\"java.lang.String\"}"}}
                        ]
                    }
                ]
            }]
        }]
    });

    let ingest_resp = client
        .post(format!("{base_url}/v1/traces/recording"))
        .bearer_auth("unified-test-recorder")
        .json(&otlp_payload)
        .send()
        .await
        .unwrap();
    let ingest_status = ingest_resp.status();
    let ingest_text = ingest_resp.text().await.unwrap();
    assert_eq!(
        ingest_status,
        StatusCode::OK,
        "ingest failed: {ingest_text}"
    );

    let cross_tenant_promote = client
        .post(format!("{base_url}/v1/arex/test-cases/from-trace"))
        .header(ASSERTION_HEADER, &assert_b)
        .json(&json!({
            "id": "tc-checkout-ndc",
            "traceId": trace_id,
            "title": "Should fail",
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(cross_tenant_promote.status(), StatusCode::NOT_FOUND);

    let promote_resp = client
        .post(format!("{base_url}/v1/arex/test-cases/from-trace"))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "tc-checkout-ndc",
            "traceId": trace_id,
            "title": "PVG-NRT MU5101 NDC checkout",
            "description": "Verifies MU carrier pricing and booking confirmation with mocked NDC airShopping",
            "labels": ["checkout", "ndc"],
            "suiteName": "smoke/checkout"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(promote_resp.status(), StatusCode::CREATED);
    let promoted_case: Value = promote_resp.json().await.unwrap();
    assert_eq!(promoted_case["serviceName"], "travel-ota");
    assert_eq!(promoted_case["source"], "pinned");
    assert_eq!(promoted_case["sourceTraceId"], trace_id);
    assert_eq!(
        promoted_case["payload"]["mocks"].as_array().unwrap().len(),
        1
    );

    let stub = &promoted_case["payload"]["mocks"][0];
    assert_eq!(
        stub["targetRequest"]["body"],
        r#"{"origin":"PVG","destination":"NRT"}"#
    );
    assert_eq!(stub["targetResponse"]["body"], r#"{"carrier":"MU"}"#);
    assert_eq!(stub["targetResponse"]["type"], "java.lang.String");
    arex_state
        .sessions
        .register_session(RegisterReplaySessionInput {
            workspace_id: WorkspaceId::from_str(ws_a).unwrap(),
            replay_id: "rpl-skip-check".to_string(),
            trace_id: None,
            service_name: ServiceName::parse("travel-ota").unwrap(),
            case_id: "tc-checkout-ndc".to_string(),
            stubs: Vec::new(),
            policies: &[],
            ignore_dependencies: true,
        })
        .unwrap();
    arex_state.sessions.finish_session(
        WorkspaceId::from_str(ws_a).unwrap(),
        "rpl-skip-check",
        None,
    );

    let skip_policy = softprobe_server::domain::ReplayPolicy {
        workspace_id: WorkspaceId::from_str(ws_a).unwrap(),
        id: "pol-skip".to_string(),
        service_name: ServiceName::parse("travel-ota").unwrap(),
        kind: softprobe_server::domain::PolicyKind::RecordingFallback,
        operation_name: Some("/live/fx-rate".to_string()),
        payload: json!({}),
        updated_at: Utc::now(),
    };
    arex_state
        .sessions
        .register_session(RegisterReplaySessionInput {
            workspace_id: WorkspaceId::from_str(ws_a).unwrap(),
            replay_id: "rpl-skip-wire".to_string(),
            trace_id: None,
            service_name: ServiceName::parse("travel-ota").unwrap(),
            case_id: "tc-checkout-ndc".to_string(),
            stubs: Vec::new(),
            policies: &[skip_policy],
            ignore_dependencies: false,
        })
        .unwrap();
    let skip_query = encode_zstd_json(&SpMocker {
        category_type: CategoryType {
            name: "HttpClient".to_string(),
            entry_point: false,
            skip_comparison: false,
        },
        trace_id: trace_id.to_string(),
        replay_id: Some("rpl-skip-wire".to_string()),
        operation_name: "/live/fx-rate".to_string(),
        ..Default::default()
    })
    .unwrap();
    let skip_resp = client
        .post(format!("{base_url}/api/storage/record/query"))
        .header(ASSERTION_HEADER, &assert_a)
        .header("content-type", "application/zstd-json")
        .body(skip_query)
        .send()
        .await
        .unwrap();
    assert_eq!(skip_resp.status(), StatusCode::OK);
    let skip_bytes = skip_resp.bytes().await.unwrap();
    assert_eq!(skip_bytes.as_ref(), REPLAY_SKIP_MOCK_ZSTD_BYTES);
    let skip_decoded = decode_zstd_mocker_response(&skip_bytes)
        .expect("SkipMock must decode as valid SpMocker JSON");
    assert_eq!(
        skip_decoded.target_response.attributes.get("skipMock"),
        Some(&json!(true))
    );
    arex_state
        .sessions
        .finish_session(WorkspaceId::from_str(ws_a).unwrap(), "rpl-skip-wire", None);

    let price_cents = Arc::new(AtomicI64::new(1280));
    let target_state = SimulatedTargetAppState {
        softprobe_base_url: base_url.clone(),
        workspace_assertion: assert_a.clone(),
        price_cents: price_cents.clone(),
        client: client.clone(),
    };
    let target_app = Router::new()
        .route("/api/checkout", post(simulated_checkout_endpoint))
        .with_state(target_state);
    let target_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let target_addr = target_listener.local_addr().unwrap();
    let target_task = tokio::spawn(async move {
        let _ = axum::serve(target_listener, target_app).await;
    });

    for pol in [
        json!({
            "id": "pol-ignore-nonce",
            "serviceName": "travel-ota",
            "kind": "ignore_rule",
            "payload": {"paths": ["$.traceNonce"]}
        }),
        json!({
            "id": "pol-time-tol",
            "serviceName": "travel-ota",
            "kind": "time_tolerance",
            "payload": {"toleranceMs": 10000, "paths": ["$.issuedAt"]}
        }),
    ] {
        let pol_resp = client
            .post(format!("{base_url}/v1/arex/policies"))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&pol)
            .send()
            .await
            .unwrap();
        assert_eq!(pol_resp.status(), StatusCode::CREATED);
    }

    let plan1_resp = client
        .post(format!("{base_url}/v1/arex/replay-plans"))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "plan-pass",
            "serviceName": "travel-ota",
            "targetEndpoint": format!("http://{target_addr}"),
            "config": {
                "planName": "Checkout green run",
                "labels": ["ndc"]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(plan1_resp.status(), StatusCode::CREATED);

    let exec1_resp = client
        .post(format!("{base_url}/v1/arex/replay-plans/plan-pass/execute"))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(exec1_resp.status(), StatusCode::OK);
    let report1: Value = exec1_resp.json().await.unwrap();
    assert_eq!(
        report1["plan"]["status"],
        ReplayPlanStatus::Completed.as_str()
    );
    assert_eq!(
        report1["items"][0]["status"],
        ReplayItemStatus::Passed.as_str()
    );
    assert_eq!(
        report1["results"][0]["diffStatus"],
        DiffStatus::Match.as_str()
    );
    assert!(report1["results"][0]["diffs"]
        .as_array()
        .unwrap()
        .is_empty());

    price_cents.store(1999, Ordering::SeqCst);
    let plan2_resp = client
        .post(format!("{base_url}/v1/arex/replay-plans"))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "plan-regression",
            "serviceName": "travel-ota",
            "targetEndpoint": format!("http://{target_addr}"),
            "config": {
                "caseIds": ["tc-checkout-ndc"]
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(plan2_resp.status(), StatusCode::CREATED);

    let exec2_resp = client
        .post(format!(
            "{base_url}/v1/arex/replay-plans/plan-regression/execute"
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(exec2_resp.status(), StatusCode::OK);
    let report2: Value = exec2_resp.json().await.unwrap();
    assert_eq!(
        report2["items"][0]["status"],
        ReplayItemStatus::DiffFailed.as_str()
    );
    assert_eq!(
        report2["results"][0]["diffStatus"],
        DiffStatus::Mismatch.as_str()
    );
    assert_eq!(report2["results"][0]["diffs"][0]["path"], "$.totalPrice");
    assert_eq!(report2["results"][0]["diffs"][0]["expected"], 1280);
    assert_eq!(report2["results"][0]["diffs"][0]["actual"], 1999);

    target_task.abort();
    server_task.abort();
    let drop_arex = format!("DROP SCHEMA IF EXISTS \"{arex_schema}\" CASCADE");
    let drop_lake = format!("DROP SCHEMA IF EXISTS \"{lake_schema}\" CASCADE");
    let _ = sqlx::query(&drop_arex).execute(repo.pool()).await;
    let _ = sqlx::query(&drop_lake).execute(repo.pool()).await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn local_auth_mode_auto_provisions_workspace_and_serves_unauthenticated_arex_and_mocker_routes(
) {
    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL")
        .expect("run make test-arex for isolated PostgreSQL");
    let arex_schema = format!("arex_local_{}", Uuid::new_v4().simple());
    let lake_schema = format!("thelake_local_{}", Uuid::new_v4().simple());
    let temp = TempDir::new().expect("tempdir");

    let config = Arc::new(build_test_thelake_config(&temp, &pg_dsn, &lake_schema));
    let repo = ArexRepository::connect_and_migrate(&pg_dsn, &arex_schema, 2)
        .await
        .expect("migrate arex schema");
    let local_ws = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();

    let max_body = config.server.max_body_size;
    let (unified_app, _lake_state, state) = create_unified_app(
        config,
        None,
        repo.clone(),
        ArexAuthConfig::local_with(local_ws),
    )
    .await
    .expect("build local unified app");

    // The primary API owns the complete persisted backend. Serving Explorer
    // or the separate lake/MCP listener must not enable its control routes.
    for app in [
        create_blackbox_ui_app(state.clone(), max_body),
        create_thelake_blackbox_mcp_app(state, max_body),
    ] {
        for path in [
            "/api/createPlan",
            "/api/storage/record/overview",
            "/v1/arex/test-cases",
        ] {
            let request = axum::http::Request::post(path)
                .header("content-type", "application/json")
                .body(axum::body::Body::from("{}"))
                .unwrap();
            let status = app.clone().oneshot(request).await.unwrap().status();
            assert!(
                matches!(
                    status,
                    StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED
                ),
                "{path}: {status}"
            );
        }
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let base_url = format!("http://{addr}");
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener, unified_app).await;
    });

    let client = reqwest::Client::new();
    let create_resp = client
        .post(format!("{base_url}/v1/arex/test-cases"))
        .json(&json!({
            "id": "tc-local-1",
            "serviceName": "travel-ota",
            "title": "On-prem local synthetic case",
            "labels": ["onprem"],
            "payload": {
                "entry": {
                    "method": "GET",
                    "path": "/api/health",
                    "recordedStatus": 200
                },
                "mocks": []
            }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(create_resp.status(), StatusCode::CREATED);
    let created: Value = create_resp.json().await.unwrap();
    assert_eq!(created["workspaceId"], DEFAULT_LOCAL_WORKSPACE_UUID);

    let mocker_miss = client
        .post(format!("{base_url}/api/storage/record/query"))
        .body(Vec::<u8>::new())
        .send()
        .await
        .unwrap();
    assert_eq!(mocker_miss.status(), StatusCode::OK);
    assert_eq!(
        mocker_miss.bytes().await.unwrap().as_ref(),
        EMPTY_INSTANCE_ZSTD_BYTES
    );

    task.abort();
    let drop_arex = format!("DROP SCHEMA IF EXISTS \"{arex_schema}\" CASCADE");
    let drop_lake = format!("DROP SCHEMA IF EXISTS \"{lake_schema}\" CASCADE");
    let _ = sqlx::query(&drop_arex).execute(repo.pool()).await;
    let _ = sqlx::query(&drop_lake).execute(repo.pool()).await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn hosted_injection_routes_identical_session_ids_to_their_authenticated_workspace() {
    use futures_util::{SinkExt, StreamExt};
    use sha2::Digest;
    use softprobe_server::gateway::{GatewayConfig, GatewayState};
    use softprobe_server::routes::create_unified_app_with_repository;
    use tokio_tungstenite::{
        connect_async,
        tungstenite::{client::IntoClientRequest, Message},
    };

    let dsn = std::env::var("AREX_TEST_DATABASE_URL").unwrap();
    let temp = TempDir::new().unwrap();
    let schema = format!("injection_{}", Uuid::new_v4().simple());
    let config = build_test_thelake_config(&temp, &dsn, &format!("lake_{schema}"));
    let repo = ArexRepository::connect_and_migrate(&dsn, &schema, 4)
        .await
        .unwrap();
    let auth = ArexAuthConfig::cloud_default();
    let mut gateway = GatewayConfig::local_default(auth.local_workspace_id);
    gateway.assertion_hmac_secret = TEST_HMAC_SECRET.into();
    let http = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .unwrap();
    let (app, _, state) = create_unified_app_with_repository(
        Arc::new(config),
        None,
        auth,
        Some(GatewayState::new(gateway, http.clone())),
        &softprobe_server::roles::ServerRoleSet::all(),
        Some(repo.clone()),
    )
    .await
    .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let api = format!("http://{address}/api");
    let inspect = format!("{api}/inject/v1/inspect");
    assert_eq!(http.get(&inspect).send().await.unwrap().status(), 401);
    let session = Uuid::new_v4().to_string();
    let plan = r#"{"targets":{"charge":{"entry":"/buy","service":"pay","path":"/debit"}},"capabilities":["json","raw","timeout","fail"],"sampleDigests":{}}"#;
    let mut connections = Vec::new();
    for name in ["first", "second"] {
        let workspace = WorkspaceId::from_uuid(Uuid::new_v4());
        let id = workspace.to_string();
        let driver = mint_assertion(&id, None, None);
        let agent = mint_assertion(&id, Some("store-agent"), Some(&["ingest"]));
        let catalog = json!({
            "tenant":name,"app":"store","build":name,"origin":"http://store","entryService":"store",
            "services":{"pay":"http://pay"},"operations":[{"operation":"charge","entry":"/buy","service":"pay",
            "path":"/debit","client":"resttemplate","fields":["amount"]}]
        });
        assert_eq!(
            http.get(&inspect)
                .bearer_auth(&driver)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        sqlx::query("INSERT INTO injection_catalog(workspace_id,payload) VALUES ($1,$2)")
            .bind(workspace.as_uuid())
            .bind(json!({"catalog":catalog,"agents":{"store":"store-agent"}}))
            .execute(repo.pool())
            .await
            .unwrap();
        repo.upsert_control_config(
            workspace,
            "injection",
            "injection",
            None,
            None,
            &json!({"agents":{"store":"wrong-agent"}}),
        )
        .await
        .unwrap();
        let info: Value = http
            .get(&inspect)
            .bearer_auth(&driver)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(info["build"], name);
        assert_eq!(
            http.get(&inspect)
                .bearer_auth(&agent)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        let ready = format!("{api}/inject/v1/agent/ready");
        let clients = json!({"clients":[{"client":"resttemplate","version":"6","capabilities":["json","raw","timeout","fail"]}]});
        for denied in [
            &driver,
            &mint_assertion(&id, Some("store-agent"), None),
            &mint_assertion(&id, Some("wrong-agent"), Some(&["ingest"])),
            &mint_assertion(&id, None, Some(&["ingest"])),
        ] {
            assert_eq!(
                http.post(&ready)
                    .bearer_auth(denied)
                    .json(&clients)
                    .send()
                    .await
                    .unwrap()
                    .status(),
                403
            );
        }
        assert_eq!(
            http.post(&ready)
                .bearer_auth(&agent)
                .json(&clients)
                .send()
                .await
                .unwrap()
                .status(),
            200
        );
        let driver_request = |token: &str| {
            let mut request = format!("ws://{address}/api/ws/inject/v1")
                .into_client_request()
                .unwrap();
            request
                .headers_mut()
                .insert("authorization", format!("Bearer {token}").parse().unwrap());
            request
        };
        assert!(matches!(
            connect_async(driver_request(&agent)).await,
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) if response.status() == 403
        ));
        let (mut socket, _) = connect_async(driver_request(&driver)).await.unwrap();
        let mut payload: Value = serde_json::from_str(plan).unwrap();
        payload["planDigest"] = json!(hex::encode(Sha256::digest(plan)));
        payload["app"] = json!("store");
        payload["build"] = json!(name);
        payload["ttlMs"] = json!(60_000);
        let registration = json!({"version":1,"type":"REGISTER","requestId":"init","sessionId":session,
            "deadlineMs":Utc::now().timestamp_millis()+10_000,"payload":payload});
        socket
            .send(Message::Text(registration.to_string().into()))
            .await
            .unwrap();
        let response: Value =
            serde_json::from_str(socket.next().await.unwrap().unwrap().to_text().unwrap()).unwrap();
        assert_eq!(response["type"], "READY", "{response}");

        let (mut duplicate, _) = connect_async(driver_request(&driver)).await.unwrap();
        duplicate
            .send(Message::Text(registration.to_string().into()))
            .await
            .unwrap();
        let rejection = tokio::time::timeout(std::time::Duration::from_secs(3), duplicate.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let error: Value = serde_json::from_str(rejection.to_text().unwrap()).unwrap();
        assert_eq!(error["type"], "ERROR");
        assert_eq!(error["payload"]["code"], "STALE_OWNER");

        let entry = json!({"sessionId":session,"traceId":"1234567890abcdef1234567890abcdef",
            "replayId":"11111111111111111111111111111111","parentSpanId":"aaaaaaaaaaaaaaaa",
            "origin":"http://store","method":"POST","path":"/buy"});
        let binding: Value = http
            .post(format!("{api}/inject/v1/agent/enter"))
            .bearer_auth(&agent)
            .json(&entry)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(binding["generation"], response["generation"]);
        // The mocker also accepts JSON for registered recordings. A valid
        // live session in baggage cannot hijack their persisted response.
        let recorded = "88888888888888888888888888888888";
        let stub = serde_json::from_value(json!({
            "id":"fx", "category":"Database", "operationName":"load",
            "targetResponse":{"body":"recorded"}
        }))
        .unwrap();
        state
            .sessions
            .register_session(RegisterReplaySessionInput {
                workspace_id: workspace,
                replay_id: recorded.into(),
                trace_id: None,
                service_name: ServiceName::parse("store").unwrap(),
                case_id: "stored".into(),
                stubs: vec![stub],
                policies: &[],
                ignore_dependencies: false,
            })
            .unwrap();
        let recorded_query = json!({
            "categoryType":{"name":"Database"}, "traceId":entry["traceId"],
            "replayId":recorded, "operationName":"load",
            "targetRequest":{"attributes":{"sessionId":session}}
        });
        let answer = http
            .post(format!("{api}/storage/record/query"))
            .bearer_auth(&agent)
            .header("baggage", format!("sp.session.id={session}"))
            .json(&recorded_query)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .bytes()
            .await
            .unwrap();
        assert_eq!(
            decode_zstd_mocker_response(&answer)
                .unwrap()
                .target_response
                .body
                .as_deref(),
            Some("recorded")
        );
        connections.push((socket, agent, driver, response["generation"].clone()));
    }
    for (index, (socket, token, driver, generation)) in connections.iter_mut().enumerate() {
        let request = json!({"categoryType":{"name":"HttpClient"},"id":"call","spanId":"bbbbbbbbbbbbbbbb",
            "traceId":"1234567890abcdef1234567890abcdef","replayId":"11111111111111111111111111111111",
            "operationName":"charge","targetResponse":null,"targetRequest":{
            "body":base64::engine::general_purpose::STANDARD.encode(json!({"amount":index}).to_string()),
            "attributes":{"client":"resttemplate","HttpMethod":"POST","url":"http://pay/debit","present":["amount"],
            "generation":generation,"sessionId":session,"deadlineMs":Utc::now().timestamp_millis()+10_000,
            "budgetMs":5000,"requestId":"query"}}});
        assert_eq!(
            http.post(format!("{api}/storage/record/query"))
                .bearer_auth(driver)
                .json(&request)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        let mut malformed = request.clone();
        malformed["targetRequest"]["attributes"]["sessionId"] = Value::Null;
        assert_eq!(
            http.post(format!("{api}/storage/record/query"))
                .bearer_auth(&*token)
                .json(&malformed)
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
        let response = tokio::spawn(
            http.post(format!("{api}/storage/record/query"))
                .bearer_auth(token)
                .json(&request)
                .send(),
        );
        let message = tokio::time::timeout(std::time::Duration::from_secs(3), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let mut frame: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        assert_eq!(frame["type"], "DECIDE");
        assert_eq!(frame["payload"]["call"]["json"], json!({"amount":index}));
        let status = 401 + index;
        let delivered = format!("http\n{status}\napplication/json\n{{}}");
        frame["type"] = json!("DECISION");
        frame["payload"] = json!({"traceId":request["traceId"],"replayId":request["replayId"],"callId":"call",
            "selectedDigest":hex::encode(Sha256::digest(delivered)),
            "decision":{"kind":"json","status":status,"body":"{}"}});
        socket
            .send(Message::Text(frame.to_string().into()))
            .await
            .unwrap();
        let result: Value = response.await.unwrap().unwrap().json().await.unwrap();
        let body: Value =
            serde_json::from_str(result["targetResponse"]["body"].as_str().unwrap()).unwrap();
        assert_eq!(body["statusCode"], status);
    }
    server.abort();
}

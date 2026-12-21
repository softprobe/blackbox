//! End-to-end verification of `softprobe.telemetry.v1` v3.1 contract in Blackbox (§5.3, G2, G12, G15, G16).

use reqwest::StatusCode;
use serde_json::{json, Value};
use softprobe_runtime::config::Config;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::{ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use softprobe_server::crypto::sign_jwt_hs256;
use softprobe_server::domain::WorkspaceId;
use softprobe_server::gateway::{GatewayConfig, GatewayState};
use softprobe_server::replay::default_replay_http_client;
use softprobe_server::roles::ServerRoleSet;
use softprobe_server::routes::create_unified_app_with_gateway_and_roles;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::net::TcpListener;
use uuid::Uuid;

const TEST_ASSERTION_SECRET: &str = "protocol-v1-test-hmac-secret-32b";
const TEST_RECORDING_TOKEN: &str = "sp-rec-dedicated-token-v1-998877";

fn resolve_ducklake_extension_for_test() -> PathBuf {
    if let Ok(explicit) = std::env::var("DUCKLAKE_EXTENSION_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return PathBuf::from(trimmed);
        }
    }
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    for rel in [
        "../thelake/dist/ducklake.duckdb_extension",
        "../thelake/target/ducklake-extension/ducklake.duckdb_extension",
        "target/ducklake-extension/ducklake.duckdb_extension",
    ] {
        let p = manifest_dir.join(rel);
        if p.is_file() {
            return p;
        }
    }
    panic!("ducklake.duckdb_extension not found");
}

fn pg_test_dsn() -> String {
    std::env::var("AREX_TEST_DATABASE_URL").unwrap_or_else(|_| {
        "host=127.0.0.1 port=5432 user=ducklake password=ducklake dbname=ducklake sslmode=disable"
            .to_string()
    })
}

fn build_local_sqlite_config(temp: &TempDir) -> Config {
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create local data dir");
    let mut config = Config::local_sqlite(temp.path().join("catalog.sqlite"), &data_dir);
    config.ingest.flush_interval_seconds = 0;
    config.maintenance.enabled = false;
    config.maintenance.metadata_enabled = false;
    config.shrink_pools_for_tests();
    config.query.cache_dir = Some(temp.path().join("cache").to_string_lossy().into_owned());
    config.ducklake.extension_path = resolve_ducklake_extension_for_test()
        .to_string_lossy()
        .into_owned();
    config
}

fn build_nonuniform_over_1mib_target(tag: &str) -> String {
    let mut s = String::with_capacity(1_180_000);
    s.push_str(&format!("HEAD:{tag}:v1|"));
    for idx in 0..64_000u32 {
        let mixed = idx.wrapping_mul(2654435761) ^ 0x5A5A_A5A5;
        s.push_str(&format!("blk{idx:05x}={mixed:08x};"));
    }
    s.push_str(&format!("|TAIL:{tag}:END"));
    assert!(
        s.len() > 1_100_000,
        "expected >1 MiB payload, got {}",
        s.len()
    );
    s
}

fn build_test_config(temp: &TempDir, pg_dsn: &str, schema: &str) -> Config {
    let mut config = Config::default();
    config.ingest.flush_interval_seconds = 0;
    config.maintenance.enabled = false;
    config.maintenance.metadata_enabled = false;
    config.shrink_pools_for_tests();
    config.query.cache_dir = Some(temp.path().join("cache").to_string_lossy().into_owned());
    let duck_dir = temp.path().join("ducklake");
    std::fs::create_dir_all(duck_dir.join("data")).expect("create ducklake data dir");
    config.ducklake.metadata_path = pg_dsn.to_string();
    config.ducklake.metadata_schema = schema.to_string();
    config.ducklake.data_path = format!("{}/", duck_dir.join("data").to_string_lossy());
    config.ducklake.extension_path = resolve_ducklake_extension_for_test()
        .to_string_lossy()
        .into_owned();
    config.ducklake.workspace_scope_mode = WorkspaceScopeMode::Isolated;
    config
}

fn mint_assertion(
    iss: &str,
    aud: &str,
    workspace_id: &str,
    capabilities: Vec<&str>,
    secret: &str,
) -> String {
    let now = chrono::Utc::now().timestamp();
    sign_jwt_hs256(
        &json!({
            "iss": iss,
            "aud": aud,
            "sub": "protocol-v1-tester",
            "workspace_id": workspace_id,
            "capabilities": capabilities,
            "roles": ["owner"],
            "iat": now,
            "exp": now + 600,
        }),
        secret,
    )
    .expect("sign assertion")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn protocol_v1_recording_auth_provenance_golden_vectors_and_version_e2e() {
    let temp = TempDir::new().expect("tempdir");
    let pg_dsn = pg_test_dsn();
    let schema = format!("proto_v1_bb_{}", Uuid::new_v4().simple());
    let ws_id = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();

    let config = Arc::new(build_test_config(&temp, &pg_dsn, &schema));
    let cases_dir = temp.path().join("cases");
    std::fs::create_dir_all(&cases_dir).unwrap();

    let auth_cfg = ArexAuthConfig::local_with(ws_id).with_local_cases_dir(&cases_dir);
    let mut gw_cfg = GatewayConfig::local_default(ws_id);
    gw_cfg.assertion_hmac_secret = TEST_ASSERTION_SECRET.to_string();
    gw_cfg.recording_assertion_secret = Some(TEST_ASSERTION_SECRET.to_string());
    gw_cfg.recording_ingest_token = Some(TEST_RECORDING_TOKEN.to_string());
    gw_cfg.recording_workspace_id = Some(ws_id);
    let gw_state = GatewayState::new(gw_cfg, default_replay_http_client().unwrap());

    let (app, thelake_state, _) = create_unified_app_with_gateway_and_roles(
        config,
        None,
        auth_cfg,
        Some(gw_state),
        &ServerRoleSet::all(),
    )
    .await
    .expect("create unified blackbox app");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = reqwest::Client::new();

    // 1. G16: GET /v1/version exposes exact embedded thelake SHA and protocol schema version
    let version_resp: Value = client
        .get(format!("{base}/v1/version"))
        .send()
        .await
        .expect("GET /v1/version")
        .json()
        .await
        .expect("version json");
    assert_eq!(
        version_resp["embeddedThelakeSha"].as_str(),
        Some(softprobe_server::EMBEDDED_THELAKE_SHA)
    );
    assert_eq!(
        version_resp["protocolSchemaVersion"].as_str(),
        Some("softprobe.telemetry.v1")
    );

    // 2. §1.2 / §5.3.2: POST /v1/traces/recording MUST fail closed (401/403) even in Local mode!
    let minimal_trace = json!({
        "resourceSpans": [{
            "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "rec-svc" } }] },
            "scopeSpans": [{
                "spans": [{
                    "traceId": "10101010101010101010101010101010",
                    "spanId": "2020202020202020",
                    "name": "POST /orders",
                    "kind": 2,
                    "startTimeUnixNano": "1734681600000000000",
                    "endTimeUnixNano": "1734681600050000000",
                    "attributes": [
                        { "key": "sp_category_type", "value": { "stringValue": "Servlet" } },
                        { "key": "http.request.method", "value": { "stringValue": "POST" } },
                        { "key": "url.path", "value": { "stringValue": "/orders" } }
                    ]
                }]
            }]
        }]
    });

    // 2a. Missing credentials -> 401
    let no_auth = client
        .post(format!("{base}/v1/traces/recording"))
        .json(&minimal_trace)
        .send()
        .await
        .unwrap();
    assert_eq!(no_auth.status(), StatusCode::UNAUTHORIZED);

    // 2b. Ordinary spk_* observation ingestion key -> 403
    let spk_resp = client
        .post(format!("{base}/v1/traces/recording"))
        .header("authorization", "Bearer spk_ordinary_observation_key_123")
        .json(&minimal_trace)
        .send()
        .await
        .unwrap();
    assert_eq!(spk_resp.status(), StatusCode::FORBIDDEN);

    // 2c. Observation assertion lacking `recording:ingest` capability -> 403
    let obs_only_assertion = mint_assertion(
        "softprobe-edge",
        "sp-backend",
        &ws_id.to_string(),
        vec!["ingest"],
        TEST_ASSERTION_SECRET,
    );
    let obs_assertion_resp = client
        .post(format!("{base}/v1/traces/recording"))
        .header(ASSERTION_HEADER, &obs_only_assertion)
        .json(&minimal_trace)
        .send()
        .await
        .unwrap();
    assert_eq!(obs_assertion_resp.status(), StatusCode::FORBIDDEN);

    // 2d. Wrong dedicated recording bearer token -> 401
    let wrong_bearer_resp = client
        .post(format!("{base}/v1/traces/recording"))
        .header("authorization", "Bearer wrong-recording-token")
        .json(&minimal_trace)
        .send()
        .await
        .unwrap();
    assert_eq!(wrong_bearer_resp.status(), StatusCode::UNAUTHORIZED);

    // 2e. Valid Backend X-Softprobe-Assertion (`iss=sp-backend`, `aud=thelake`, `capabilities=[recording:ingest]`)
    //     with nonuniform >1 MiB raw encoded request & response Event Targets AND dedicated >1 MiB
    //     `sp_target_req` / `sp_target_resp` attributes -> 200 and EXACT full byte-for-byte persistence!
    let large_req_target = build_nonuniform_over_1mib_target("E2E-REQ-EV");
    let large_resp_target = build_nonuniform_over_1mib_target("E2E-RESP-EV");
    let large_attr_req_target = build_nonuniform_over_1mib_target("E2E-REQ-ATTR");
    let large_attr_resp_target = build_nonuniform_over_1mib_target("E2E-RESP-ATTR");
    let rec_trace_with_big_target = json!({
        "resourceSpans": [{
            "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "rec-svc" } }] },
            "scopeSpans": [{
                "spans": [{
                    "traceId": "10101010101010101010101010101010",
                    "spanId": "2020202020202020",
                    "name": "POST /orders/big-recording",
                    "kind": 2,
                    "startTimeUnixNano": "1734681600000000000",
                    "endTimeUnixNano": "1734681600050000000",
                    "attributes": [
                        { "key": "sp.category.type", "value": { "stringValue": "Servlet" } },
                        { "key": "sp.mode", "value": { "stringValue": "record" } },
                        { "key": "sp.obs.mode", "value": { "stringValue": "obs_disabled" } },
                        { "key": "sp_target_req", "value": { "stringValue": large_attr_req_target } },
                        { "key": "sp_target_resp", "value": { "stringValue": large_attr_resp_target } },
                        { "key": "http.request.method", "value": { "stringValue": "POST" } },
                        { "key": "url.path", "value": { "stringValue": "/orders/big-recording" } }
                    ],
                    "events": [
                        {
                            "timeUnixNano": "1734681600000500000",
                            "name": "http.request",
                            "attributes": [
                                { "key": "http.request.headers", "value": { "stringValue": "{\"x-rec-part\":\"1\"}" } }
                            ]
                        },
                        {
                            "timeUnixNano": "1734681600001000000",
                            "name": "http.request",
                            "attributes": [
                                { "key": "http.request.body", "value": { "stringValue": large_req_target } }
                            ]
                        },
                        {
                            "timeUnixNano": "1734681600002000000",
                            "name": "http.response",
                            "attributes": [
                                { "key": "http.response.body", "value": { "stringValue": large_resp_target } }
                            ]
                        }
                    ]
                }]
            }]
        }]
    });
    let rec_assertion = mint_assertion(
        "sp-backend",
        "thelake",
        &ws_id.to_string(),
        vec!["recording:ingest"],
        TEST_ASSERTION_SECRET,
    );
    let rec_ok = client
        .post(format!("{base}/v1/traces/recording"))
        .header(ASSERTION_HEADER, &rec_assertion)
        .json(&rec_trace_with_big_target)
        .send()
        .await
        .unwrap();
    assert_eq!(
        rec_ok.status(),
        StatusCode::OK,
        "valid Backend recording assertion failed: {}",
        rec_ok.text().await.unwrap_or_default()
    );

    // 2f. Valid dedicated recording bearer token -> 200
    let rec_bearer_trace = json!({
        "resourceSpans": [{
            "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "rec-svc" } }] },
            "scopeSpans": [{
                "spans": [{
                    "traceId": "10101010101010101010101010101011",
                    "spanId": "2020202020202021",
                    "name": "POST /orders/bearer-rec",
                    "kind": 2,
                    "startTimeUnixNano": "1734681600100000000",
                    "endTimeUnixNano": "1734681600150000000",
                    "attributes": [
                        { "key": "sp_category_type", "value": { "stringValue": "Database" } }
                    ]
                }]
            }]
        }]
    });
    let rec_bearer_ok = client
        .post(format!("{base}/v1/traces/recording"))
        .header("authorization", format!("Bearer {TEST_RECORDING_TOKEN}"))
        .json(&rec_bearer_trace)
        .send()
        .await
        .unwrap();
    assert_eq!(rec_bearer_ok.status(), StatusCode::OK);

    // 3. Observation `/v1/traces` rejects sp.rec.* and sp.internal.* across ALL 5 OTLP attribute
    //    containers (resource, scope, span, event, link) for BOTH JSON and Protobuf with HTTP 400!
    {
        use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
        use opentelemetry_proto::tonic::common::v1::{
            any_value, AnyValue, InstrumentationScope, KeyValue,
        };
        use opentelemetry_proto::tonic::resource::v1::Resource;
        use opentelemetry_proto::tonic::trace::v1::{
            span::{Event as OtlpEvent, Link as OtlpLink},
            ResourceSpans, ScopeSpans, Span as OtlpSpan,
        };
        use prost::Message;

        let kv = |k: &str, v: &str| KeyValue {
            key: k.to_string(),
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue(v.to_string())),
            }),
        };
        let trace_id_bytes = [0x99u8; 16].to_vec();
        let span_id_bytes = [0x88u8; 8].to_vec();

        let five_cases: Vec<(&str, Value, ExportTraceServiceRequest)> = vec![
            (
                "resource",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "sp.internal.res", "value": { "stringValue": "x" } }] },
                        "scopeSpans": [{ "spans": [{ "traceId": "99999999999999999999999999999999", "spanId": "8888888888888881", "name": "GET /r" }] }]
                    }]
                }),
                ExportTraceServiceRequest {
                    resource_spans: vec![ResourceSpans {
                        resource: Some(Resource {
                            attributes: vec![kv("sp.internal.res", "x")],
                            ..Default::default()
                        }),
                        scope_spans: vec![ScopeSpans {
                            spans: vec![OtlpSpan {
                                trace_id: trace_id_bytes.clone(),
                                span_id: span_id_bytes.clone(),
                                name: "GET /r".to_string(),
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                },
            ),
            (
                "scope",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "bad-obs" } }] },
                        "scopeSpans": [{
                            "scope": { "name": "s", "attributes": [{ "key": "sp.rec.scope", "value": { "stringValue": "1" } }] },
                            "spans": [{ "traceId": "99999999999999999999999999999999", "spanId": "8888888888888882", "name": "GET /sc" }]
                        }]
                    }]
                }),
                ExportTraceServiceRequest {
                    resource_spans: vec![ResourceSpans {
                        resource: Some(Resource {
                            attributes: vec![kv("service.name", "bad-obs")],
                            ..Default::default()
                        }),
                        scope_spans: vec![ScopeSpans {
                            scope: Some(InstrumentationScope {
                                name: "s".to_string(),
                                attributes: vec![kv("sp.rec.scope", "1")],
                                ..Default::default()
                            }),
                            spans: vec![OtlpSpan {
                                trace_id: trace_id_bytes.clone(),
                                span_id: span_id_bytes.clone(),
                                name: "GET /sc".to_string(),
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                },
            ),
            (
                "span",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "bad-obs" } }] },
                        "scopeSpans": [{
                            "spans": [{
                                "traceId": "99999999999999999999999999999999",
                                "spanId": "8888888888888883",
                                "name": "GET /sp",
                                "attributes": [{ "key": "sp.rec.category", "value": { "stringValue": "Servlet" } }]
                            }]
                        }]
                    }]
                }),
                ExportTraceServiceRequest {
                    resource_spans: vec![ResourceSpans {
                        resource: Some(Resource {
                            attributes: vec![kv("service.name", "bad-obs")],
                            ..Default::default()
                        }),
                        scope_spans: vec![ScopeSpans {
                            spans: vec![OtlpSpan {
                                trace_id: trace_id_bytes.clone(),
                                span_id: span_id_bytes.clone(),
                                name: "GET /sp".to_string(),
                                attributes: vec![kv("sp.rec.category", "Servlet")],
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                },
            ),
            (
                "event",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "bad-obs" } }] },
                        "scopeSpans": [{
                            "spans": [{
                                "traceId": "99999999999999999999999999999999",
                                "spanId": "8888888888888884",
                                "name": "GET /ev",
                                "events": [{
                                    "name": "http.request",
                                    "attributes": [{ "key": "sp.internal.ev", "value": { "stringValue": "secret" } }]
                                }]
                            }]
                        }]
                    }]
                }),
                ExportTraceServiceRequest {
                    resource_spans: vec![ResourceSpans {
                        resource: Some(Resource {
                            attributes: vec![kv("service.name", "bad-obs")],
                            ..Default::default()
                        }),
                        scope_spans: vec![ScopeSpans {
                            spans: vec![OtlpSpan {
                                trace_id: trace_id_bytes.clone(),
                                span_id: span_id_bytes.clone(),
                                name: "GET /ev".to_string(),
                                events: vec![OtlpEvent {
                                    name: "http.request".to_string(),
                                    attributes: vec![kv("sp.internal.ev", "secret")],
                                    ..Default::default()
                                }],
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                },
            ),
            (
                "link",
                json!({
                    "resourceSpans": [{
                        "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "bad-obs" } }] },
                        "scopeSpans": [{
                            "spans": [{
                                "traceId": "99999999999999999999999999999999",
                                "spanId": "8888888888888885",
                                "name": "GET /lk",
                                "links": [{
                                    "traceId": "77777777777777777777777777777777",
                                    "spanId": "6666666666666666",
                                    "attributes": [{ "key": "sp.rec.link", "value": { "stringValue": "1" } }]
                                }]
                            }]
                        }]
                    }]
                }),
                ExportTraceServiceRequest {
                    resource_spans: vec![ResourceSpans {
                        resource: Some(Resource {
                            attributes: vec![kv("service.name", "bad-obs")],
                            ..Default::default()
                        }),
                        scope_spans: vec![ScopeSpans {
                            spans: vec![OtlpSpan {
                                trace_id: trace_id_bytes.clone(),
                                span_id: span_id_bytes.clone(),
                                name: "GET /lk".to_string(),
                                links: vec![OtlpLink {
                                    trace_id: [0x77u8; 16].to_vec(),
                                    span_id: [0x66u8; 8].to_vec(),
                                    attributes: vec![kv("sp.rec.link", "1")],
                                    ..Default::default()
                                }],
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                },
            ),
        ];

        for (container, json_body, proto_req) in five_cases {
            let r_json = client
                .post(format!("{base}/v1/traces"))
                .json(&json_body)
                .send()
                .await
                .unwrap();
            assert_eq!(
                r_json.status(),
                StatusCode::BAD_REQUEST,
                "HTTP JSON /v1/traces must reject forbidden attr in `{container}`"
            );

            let r_proto = client
                .post(format!("{base}/v1/traces"))
                .header("content-type", "application/x-protobuf")
                .body(proto_req.encode_to_vec())
                .send()
                .await
                .unwrap();
            assert_eq!(
                r_proto.status(),
                StatusCode::BAD_REQUEST,
                "HTTP Protobuf /v1/traces must reject forbidden attr in `{container}`"
            );
        }
    }

    // 4. Ingest ALL 6 golden OTLP JSON vectors from docs/protocol-v1-golden/golden_otlp_spans.json on `/v1/traces`!
    let golden_path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("docs/protocol-v1-golden/golden_otlp_spans.json");
    let golden: Value =
        serde_json::from_str(&std::fs::read_to_string(&golden_path).unwrap()).unwrap();
    for case in golden["cases"].as_array().unwrap() {
        let cid = case["id"].as_str().unwrap();
        let resp = client
            .post(format!("{base}/v1/traces"))
            .json(&case["otlp"])
            .send()
            .await
            .unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::OK,
            "golden vector `{cid}` failed on POST /v1/traces: {}",
            resp.text().await.unwrap_or_default()
        );
    }

    // 5. Wait for thelake's 2s trace->session correlation pending window to flush spans without session_id,
    //    then verify physical DuckLake columns directly via /v1/query/sql (read-only SQL verification!).
    let sql_deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let rows: Vec<serde_json::Map<String, Value>> = loop {
        let sql_resp: Value = client
            .post(format!("{base}/v1/query/sql"))
            .json(&json!({
                "sql": "SELECT trace_id, span_id, operation_name, ingest_provenance, record_category, db_operation, session_id, http_request_body, http_response_body, http_request_headers, http_response_headers, to_json(attributes)::VARCHAR AS attributes, to_json(resource_attributes)::VARCHAR AS resource_attributes, to_json(events)::VARCHAR AS events FROM traces ORDER BY trace_id, span_id"
            }))
            .send()
            .await
            .expect("POST /v1/query/sql")
            .json()
            .await
            .expect("sql json");
        let columns: Vec<String> = sql_resp["columns"]
            .as_array()
            .unwrap_or_else(|| panic!("expected columns in sql response: {sql_resp}"))
            .iter()
            .map(|c| c.as_str().unwrap_or_default().to_string())
            .collect();
        let raw_rows = sql_resp["rows"]
            .as_array()
            .unwrap_or_else(|| panic!("expected rows in sql response: {sql_resp}"));
        let mapped: Vec<serde_json::Map<String, Value>> = raw_rows
            .iter()
            .map(|arr| {
                let mut obj = serde_json::Map::new();
                for (idx, col) in columns.iter().enumerate() {
                    let val = arr
                        .as_array()
                        .and_then(|a| a.get(idx))
                        .cloned()
                        .unwrap_or(Value::Null);
                    obj.insert(col.clone(), val);
                }
                obj
            })
            .collect();
        if mapped.len() >= 14 || std::time::Instant::now() >= sql_deadline {
            break mapped;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    };

    // Helper to look up a row by span_id
    let find_row = |span_id: &str| -> Value {
        rows.iter()
            .find(|r| r.get("span_id").and_then(Value::as_str) == Some(span_id))
            .map(|m| Value::Object(m.clone()))
            .unwrap_or_else(|| {
                let ids: Vec<_> = rows
                    .iter()
                    .map(|r| {
                        (
                            r.get("trace_id"),
                            r.get("span_id"),
                            r.get("ingest_provenance"),
                        )
                    })
                    .collect();
                panic!(
                    "missing span_id `{span_id}` in {len} rows: {ids:?}",
                    len = rows.len()
                )
            })
    };

    // 5a. AuthorizedRecording row (2020202020202020): physical ingest_provenance='AUTHORIZED_RECORDING',
    //     record_category='Servlet', dotted sp.mode preserved, >1 MiB Event body preserved losslessly!
    let rec_row = find_row("2020202020202020");
    assert_eq!(
        rec_row["ingest_provenance"].as_str(),
        Some("AUTHORIZED_RECORDING")
    );
    assert_eq!(rec_row["record_category"].as_str(), Some("Servlet"));
    assert!(
        rec_row["attributes"]
            .as_str()
            .unwrap_or("")
            .contains("\"sp.mode\""),
        "AuthorizedRecording must preserve dotted sp.mode: {}",
        rec_row["attributes"]
    );
    let rec_events_json: Value =
        serde_json::from_str(rec_row["events"].as_str().unwrap_or("[]")).expect("parse events");
    let rec_events_arr = rec_events_json.as_array().expect("events array");
    let persisted_req_bodies: Vec<&str> = rec_events_arr
        .iter()
        .filter(|e| e.get("name").and_then(Value::as_str) == Some("http.request"))
        .filter_map(|e| {
            e.pointer("/attributes/http.request.body")
                .and_then(Value::as_str)
        })
        .collect();
    let persisted_resp_bodies: Vec<&str> = rec_events_arr
        .iter()
        .filter(|e| e.get("name").and_then(Value::as_str) == Some("http.response"))
        .filter_map(|e| {
            e.pointer("/attributes/http.response.body")
                .and_then(Value::as_str)
        })
        .collect();
    assert_eq!(
        persisted_req_bodies,
        vec![large_req_target.as_str()],
        "AuthorizedRecording >1 MiB nonuniform request Event Target must survive EXACT full-string equality (and headers-only partial Event must not get competing body)"
    );
    assert_eq!(
        persisted_resp_bodies,
        vec![large_resp_target.as_str()],
        "AuthorizedRecording >1 MiB nonuniform response Event Target must survive EXACT full-string equality"
    );
    assert_eq!(
        rec_row["http_request_body"].as_str(),
        Some(large_req_target.as_str()),
        "AuthorizedRecording >1 MiB nonuniform request physical column must match byte-for-byte"
    );
    assert_eq!(
        rec_row["http_response_body"].as_str(),
        Some(large_resp_target.as_str()),
        "AuthorizedRecording >1 MiB nonuniform response physical column must match byte-for-byte"
    );
    let rec_attrs_json: Value =
        serde_json::from_str(rec_row["attributes"].as_str().unwrap_or("{}")).expect("parse attrs");
    assert_eq!(
        rec_attrs_json["sp_target_req"].as_str(),
        Some(large_attr_req_target.as_str()),
        "AuthorizedRecording >1 MiB nonuniform dedicated sp_target_req attribute must persist byte-for-byte without overwriting Event"
    );
    assert_eq!(
        rec_attrs_json["sp_target_resp"].as_str(),
        Some(large_attr_resp_target.as_str()),
        "AuthorizedRecording >1 MiB nonuniform dedicated sp_target_resp attribute must persist byte-for-byte without overwriting Event"
    );

    // 5b. Spoofed Observation row (4444444444444441): physical ingest_provenance='OBSERVATION',
    //     record_category IS NULL, sp_target_* stripped!
    let spoof_row = find_row("4444444444444441");
    assert_eq!(spoof_row["ingest_provenance"].as_str(), Some("OBSERVATION"));
    assert!(
        spoof_row["record_category"].is_null(),
        "spoofed Observation must NEVER populate record_category: {spoof_row}"
    );
    let spoof_attrs = spoof_row["attributes"].as_str().unwrap_or("");
    assert!(
        !spoof_attrs.contains("sp_target_request_json") && !spoof_attrs.contains("sp_target_req"),
        "unauthorized sp_target_* attrs must be stripped on Observation: {spoof_attrs}"
    );

    // 5c. DB canonical Event row (00f067aa0ba902b8): promoted db_operation = 'UPDATE', session_id = 'sess+abc=123'
    let db_row = find_row("00f067aa0ba902b8");
    assert_eq!(db_row["db_operation"].as_str(), Some("UPDATE"));
    assert_eq!(db_row["session_id"].as_str(), Some("sess+abc=123"));

    // 5d. Opaque canonical plaintext strings survive byte-for-byte in physical columns!
    let opaque_1 = find_row("2222222222222222");
    assert_eq!(
        opaque_1["http_request_body"].as_str(),
        Some("sp.json:hello")
    );
    assert_eq!(opaque_1["http_response_body"].as_str(), Some("  hello  "));
    let opaque_2 = find_row("2222222222222223");
    assert_eq!(opaque_2["http_request_body"].as_str(), Some("SGVsbG8="));
    assert_eq!(opaque_2["http_response_body"].as_str(), Some(""));

    // 5e. 4-way independent suppression & omission in DuckLake physical columns!
    let upload_row = find_row("1111111111111111");
    assert!(upload_row["http_request_body"].is_null());
    assert_eq!(
        upload_row["http_request_headers"].as_str(),
        Some("{\"content-type\":\"application/octet-stream\"}")
    );
    assert_eq!(
        upload_row["http_response_body"].as_str(),
        Some("{\"ok\":true}")
    );
    assert!(upload_row["http_response_headers"].is_null());

    let secret_row = find_row("2222222222222221");
    assert!(secret_row["http_request_body"].is_null());
    assert!(secret_row["http_response_body"].is_null());
    assert!(secret_row["http_request_headers"].is_null());
    assert!(secret_row["http_response_headers"].is_null());

    let no_headers_row = find_row("3333333333333331");
    assert_eq!(
        no_headers_row["http_request_body"].as_str(),
        Some("{\"keep\":\"me\"}")
    );
    assert!(no_headers_row["http_request_headers"].is_null());

    // 5f. Replay spans preserve dotted sp.mode (Observation never rewrites sp.mode -> sp_mode!)
    let replay_res_row = find_row("5555555555555551");
    assert!(
        replay_res_row["resource_attributes"]
            .as_str()
            .unwrap_or("")
            .contains("\"sp.mode\""),
        "Observation must preserve dotted sp.mode on resource_attributes: {}",
        replay_res_row["resource_attributes"]
    );

    // 5g. Tempo observation query returns canonical HTTP Event body & excludes replay traces!
    let tempo_canonical: Value = client
        .get(format!(
            "{base}/api/traces/4bf92f3577b34da6a3ce929d0e0e4736"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let canonical_json = serde_json::to_string(&tempo_canonical).unwrap();
    assert!(
        canonical_json.contains("ORD-1001"),
        "canonical HTTP Event body must be queryable via Tempo: {canonical_json}"
    );
    let tempo_replay_resp = client
        .get(format!(
            "{base}/api/traces/eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(
        tempo_replay_resp.status(),
        StatusCode::NOT_FOUND,
        "replay trace with resource sp.mode=full-replay must be excluded from observation Tempo detail"
    );

    // 5h. MCP get_span & search_spans reject invalid padded raw session_id (" session+1 ")
    for (tool_name, args) in [
        (
            "get_span",
            json!({ "span_id": "2020202020202020", "session_id": " session+1 " }),
        ),
        ("search_spans", json!({ "session_id": " session+1 " })),
    ] {
        let mcp_resp: Value = client
            .post(format!("{base}/mcp"))
            .json(&json!({
                "jsonrpc": "2.0",
                "id": 91,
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
            mcp_resp["result"]["isError"],
            json!(true),
            "MCP `{tool_name}` must reject padded session_id ` session+1 `: {mcp_resp}"
        );
    }

    // Clean up server task and schema references.
    drop(thelake_state);
    server_task.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn protocol_v1_recording_route_fails_closed_on_local_default_with_dev_assertion_secret() {
    use softprobe_server::crypto::DEV_ASSERTION_SECRET;

    let temp = TempDir::new().expect("tempdir");
    let ws_id = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
    let config = Arc::new(build_local_sqlite_config(&temp));
    let auth_cfg = ArexAuthConfig::local_with(ws_id);
    // Unmodified GatewayConfig::local_default — uses DEV_ASSERTION_SECRET and no recording credentials!
    let gw_state = GatewayState::new(
        GatewayConfig::local_default(ws_id),
        default_replay_http_client().unwrap(),
    );

    let (app, _thelake, _) = create_unified_app_with_gateway_and_roles(
        config,
        None,
        auth_cfg,
        Some(gw_state),
        &ServerRoleSet::all(),
    )
    .await
    .expect("create local SQLite app");

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let client = reqwest::Client::new();
    let forged_dev_rec = mint_assertion(
        "sp-backend",
        "thelake",
        &ws_id.to_string(),
        vec!["recording:ingest"],
        DEV_ASSERTION_SECRET,
    );
    let body = json!({
        "resourceSpans": [{
            "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "forged" } }] },
            "scopeSpans": [{
                "spans": [{
                    "traceId": "11112222333344445555666677778888",
                    "spanId": "1111222233334444",
                    "name": "POST /forged"
                }]
            }]
        }]
    });

    let r_hdr = client
        .post(format!("{base}/v1/traces/recording"))
        .header(ASSERTION_HEADER, &forged_dev_rec)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(
        r_hdr.status(),
        StatusCode::UNAUTHORIZED,
        "local_default MUST reject DEV_ASSERTION_SECRET X-Softprobe-Assertion on /v1/traces/recording"
    );

    let r_bearer = client
        .post(format!("{base}/v1/traces/recording"))
        .header("authorization", format!("Bearer {forged_dev_rec}"))
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(
        r_bearer.status(),
        StatusCode::UNAUTHORIZED,
        "local_default MUST reject DEV_ASSERTION_SECRET Bearer JWT on /v1/traces/recording"
    );

    server_task.abort();

    // R2 P0-01: Non-development general assertion_hmac_secret with BOTH dedicated recording
    // settings absent MUST ALSO fail closed (HTTP 401) — zero implicit shared-secret fallback!
    let temp2 = TempDir::new().expect("tempdir2");
    let non_dev_general_secret = "operator-non-dev-general-assertion-secret-32b";
    let mut gw_general = GatewayConfig::local_default(ws_id);
    gw_general.assertion_hmac_secret = non_dev_general_secret.to_string();
    gw_general.recording_assertion_secret = None;
    gw_general.recording_ingest_token = None;
    let gw_general_state = GatewayState::new(gw_general, default_replay_http_client().unwrap());
    let (app2, _thelake2, _) = create_unified_app_with_gateway_and_roles(
        Arc::new(build_local_sqlite_config(&temp2)),
        None,
        ArexAuthConfig::cloud_default(),
        Some(gw_general_state),
        &ServerRoleSet::all(),
    )
    .await
    .expect("create app2 with non-dev general assertion secret only");
    let listener2 = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base2 = format!("http://{}", listener2.local_addr().unwrap());
    let server_task2 = tokio::spawn(async move {
        let _ = axum::serve(listener2, app2).await;
    });

    let general_rec_jwt = mint_assertion(
        "sp-backend",
        "thelake",
        &ws_id.to_string(),
        vec!["recording:ingest"],
        non_dev_general_secret,
    );
    let r_gen_hdr = client
        .post(format!("{base2}/v1/traces/recording"))
        .header(ASSERTION_HEADER, &general_rec_jwt)
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(
        r_gen_hdr.status(),
        StatusCode::UNAUTHORIZED,
        "non-dev general assertion_hmac_secret MUST NOT implicitly authorize /v1/traces/recording"
    );
    let r_gen_bearer = client
        .post(format!("{base2}/v1/traces/recording"))
        .header("authorization", format!("Bearer {general_rec_jwt}"))
        .json(&body)
        .send()
        .await
        .unwrap();
    assert_eq!(
        r_gen_bearer.status(),
        StatusCode::UNAUTHORIZED,
        "non-dev general assertion_hmac_secret Bearer JWT MUST NOT implicitly authorize /v1/traces/recording"
    );
    server_task2.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn protocol_v1_grpc_pre_ingest_enforces_5_container_guard_and_promotion_readiness() {
    use opentelemetry_proto::tonic::collector::trace::v1::trace_service_client::TraceServiceClient;
    use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
    use opentelemetry_proto::tonic::common::v1::{
        any_value, AnyValue, InstrumentationScope, KeyValue,
    };
    use opentelemetry_proto::tonic::resource::v1::Resource;
    use opentelemetry_proto::tonic::trace::v1::{
        span::{Event as OtlpEvent, Link as OtlpLink},
        ResourceSpans, ScopeSpans, Span as OtlpSpan,
    };
    use softprobe_runtime::grpc_otlp::run_trace_grpc_server_local_with_hook;
    use softprobe_server::auth::local_workspace_auth;
    use softprobe_server::otlp_bridge::blackbox_grpc_trace_pre_ingest_hook;

    let temp = TempDir::new().expect("tempdir");
    let ws_id = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
    let config = Arc::new(build_local_sqlite_config(&temp));
    let auth_cfg = ArexAuthConfig::local_with(ws_id);
    let gw_state = GatewayState::new(
        GatewayConfig::local_default(ws_id),
        default_replay_http_client().unwrap(),
    );

    let (app, thelake_state, _) = create_unified_app_with_gateway_and_roles(
        config,
        None,
        auth_cfg,
        Some(gw_state),
        &ServerRoleSet::all(),
    )
    .await
    .expect("create SQLite app for gRPC test");

    let http_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_base = format!("http://{}", http_listener.local_addr().unwrap());
    let http_task = tokio::spawn(async move {
        let _ = axum::serve(http_listener, app).await;
    });

    let grpc_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let grpc_addr = grpc_listener.local_addr().unwrap();
    let local_auth = local_workspace_auth(ws_id);
    let hook = blackbox_grpc_trace_pre_ingest_hook(thelake_state.clone(), Some(local_auth.clone()));
    let grpc_task = tokio::spawn(async move {
        let _ = run_trace_grpc_server_local_with_hook(
            grpc_listener,
            thelake_state.clone(),
            local_auth,
            Some(hook),
        )
        .await;
    });

    let mut grpc_client = TraceServiceClient::connect(format!("http://{grpc_addr}"))
        .await
        .expect("connect gRPC");
    let kv = |k: &str, v: &str| KeyValue {
        key: k.to_string(),
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(v.to_string())),
        }),
    };
    let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;

    // 1. All 5 attribute containers with sp.rec.* / sp.internal.* MUST be rejected with InvalidArgument!
    let bad_reqs: Vec<(&str, ExportTraceServiceRequest)> = vec![
        (
            "resource",
            ExportTraceServiceRequest {
                resource_spans: vec![ResourceSpans {
                    resource: Some(Resource {
                        attributes: vec![kv("sp.internal.r", "1")],
                        ..Default::default()
                    }),
                    scope_spans: vec![ScopeSpans {
                        spans: vec![OtlpSpan {
                            trace_id: [0xA1u8; 16].to_vec(),
                            span_id: [0xB1u8; 8].to_vec(),
                            name: "GET /bad-res".to_string(),
                            start_time_unix_nano: now_ns,
                            end_time_unix_nano: now_ns + 1000,
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
            },
        ),
        (
            "scope",
            ExportTraceServiceRequest {
                resource_spans: vec![ResourceSpans {
                    scope_spans: vec![ScopeSpans {
                        scope: Some(InstrumentationScope {
                            name: "bad".to_string(),
                            attributes: vec![kv("sp.rec.scope", "1")],
                            ..Default::default()
                        }),
                        spans: vec![OtlpSpan {
                            trace_id: [0xA2u8; 16].to_vec(),
                            span_id: [0xB2u8; 8].to_vec(),
                            name: "GET /bad-scope".to_string(),
                            start_time_unix_nano: now_ns,
                            end_time_unix_nano: now_ns + 1000,
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
            },
        ),
        (
            "span",
            ExportTraceServiceRequest {
                resource_spans: vec![ResourceSpans {
                    scope_spans: vec![ScopeSpans {
                        spans: vec![OtlpSpan {
                            trace_id: [0xA3u8; 16].to_vec(),
                            span_id: [0xB3u8; 8].to_vec(),
                            name: "GET /bad-span".to_string(),
                            start_time_unix_nano: now_ns,
                            end_time_unix_nano: now_ns + 1000,
                            attributes: vec![kv("sp.rec.span", "1")],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
            },
        ),
        (
            "event",
            ExportTraceServiceRequest {
                resource_spans: vec![ResourceSpans {
                    scope_spans: vec![ScopeSpans {
                        spans: vec![OtlpSpan {
                            trace_id: [0xA4u8; 16].to_vec(),
                            span_id: [0xB4u8; 8].to_vec(),
                            name: "GET /bad-ev".to_string(),
                            start_time_unix_nano: now_ns,
                            end_time_unix_nano: now_ns + 1000,
                            events: vec![OtlpEvent {
                                name: "http.request".to_string(),
                                attributes: vec![kv("sp.internal.ev", "1")],
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
            },
        ),
        (
            "link",
            ExportTraceServiceRequest {
                resource_spans: vec![ResourceSpans {
                    scope_spans: vec![ScopeSpans {
                        spans: vec![OtlpSpan {
                            trace_id: [0xA5u8; 16].to_vec(),
                            span_id: [0xB5u8; 8].to_vec(),
                            name: "GET /bad-link".to_string(),
                            start_time_unix_nano: now_ns,
                            end_time_unix_nano: now_ns + 1000,
                            links: vec![OtlpLink {
                                trace_id: [0xC5u8; 16].to_vec(),
                                span_id: [0xD5u8; 8].to_vec(),
                                attributes: vec![kv("sp.rec.link", "1")],
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
            },
        ),
    ];

    for (container, req) in bad_reqs {
        let status = grpc_client
            .export(req)
            .await
            .expect_err("gRPC must reject forbidden observation attr");
        assert_eq!(
            status.code(),
            tonic::Code::InvalidArgument,
            "gRPC must return InvalidArgument for forbidden attr in `{container}`, got {status:?}"
        );
    }

    // 2. Clean gRPC Observation span with db.operation.name -> succeeds AND gets promoted db_operation!
    let good_trace_bytes = [0x31u8; 16];
    let good_span_bytes = [0x41u8; 8];
    grpc_client
        .export(ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![kv("service.name", "grpc-obs-svc")],
                    ..Default::default()
                }),
                scope_spans: vec![ScopeSpans {
                    spans: vec![OtlpSpan {
                        trace_id: good_trace_bytes.to_vec(),
                        span_id: good_span_bytes.to_vec(),
                        name: "DELETE orders".to_string(),
                        kind: 3,
                        start_time_unix_nano: now_ns,
                        end_time_unix_nano: now_ns + 5_000_000,
                        attributes: vec![
                            kv("session.id", "grpc+sess=1"),
                            kv("db.system.name", "postgresql"),
                            kv("db.operation.name", "DELETE"),
                        ],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        })
        .await
        .expect("clean gRPC observation span must succeed");

    let http_client = reqwest::Client::new();
    let sql_resp: Value = http_client
        .post(format!("{http_base}/v1/query/sql"))
        .json(&json!({
            "sql": "SELECT span_id, ingest_provenance, db_operation, session_id FROM traces ORDER BY span_id"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sql_rows = sql_resp["rows"].as_array().expect("sql rows");
    assert_eq!(
        sql_rows.len(),
        1,
        "only the 1 clean gRPC span should commit (all 5 forbidden spans rejected): {sql_resp}"
    );
    assert_eq!(
        sql_rows[0][0].as_str(),
        Some(hex::encode(good_span_bytes).as_str())
    );
    assert_eq!(sql_rows[0][1].as_str(), Some("OBSERVATION"));
    assert_eq!(sql_rows[0][2].as_str(), Some("DELETE"));
    assert_eq!(sql_rows[0][3].as_str(), Some("grpc+sess=1"));

    // 3. Unready / failing promotion fails closed BEFORE ingest with tonic::Code::Unavailable (0 rows added)!
    let unready_temp = TempDir::new().expect("unready tempdir");
    let (_, unready_thelake, _) = create_unified_app_with_gateway_and_roles(
        Arc::new(build_local_sqlite_config(&unready_temp)),
        None,
        ArexAuthConfig::local_with(ws_id),
        None,
        &ServerRoleSet::all(),
    )
    .await
    .expect("create unready SQLite app");
    let unready_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let unready_addr = unready_listener.local_addr().unwrap();
    let unready_auth = local_workspace_auth(ws_id);
    let unready_hook = softprobe_server::otlp_bridge::blackbox_grpc_trace_pre_ingest_hook_with_yaml(
        unready_thelake.clone(),
        Some(unready_auth.clone()),
        "invalid: [unterminated_yaml",
    );
    let unready_task = tokio::spawn(async move {
        let _ = run_trace_grpc_server_local_with_hook(
            unready_listener,
            unready_thelake,
            unready_auth,
            Some(unready_hook),
        )
        .await;
    });
    let mut unready_client = TraceServiceClient::connect(format!("http://{unready_addr}"))
        .await
        .expect("connect unready gRPC");
    let unready_err = unready_client
        .export(ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                scope_spans: vec![ScopeSpans {
                    spans: vec![OtlpSpan {
                        trace_id: [0x51u8; 16].to_vec(),
                        span_id: [0x61u8; 8].to_vec(),
                        name: "GET /unready".to_string(),
                        start_time_unix_nano: now_ns,
                        end_time_unix_nano: now_ns + 1000,
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        })
        .await
        .expect_err("unready promotion must fail closed before gRPC ingest");
    assert_eq!(
        unready_err.code(),
        tonic::Code::Unavailable,
        "expected Unavailable when promotion is not ready, got {unready_err:?}"
    );

    unready_task.abort();
    grpc_task.abort();
    http_task.abort();
}

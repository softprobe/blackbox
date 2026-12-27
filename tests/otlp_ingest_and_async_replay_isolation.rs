#[path = "arex/support.rs"]
mod support;
use axum::extract::State;
use axum::http::HeaderMap;
use axum::routing::post;
use axum::{Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use hmac::{Hmac, Mac};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
use opentelemetry_proto::tonic::metrics::v1::metric::Data as MetricDataVariant;
use opentelemetry_proto::tonic::metrics::v1::number_data_point::Value as NumberPointValue;
use opentelemetry_proto::tonic::metrics::v1::{
    AggregationTemporality, Metric, NumberDataPoint, ResourceMetrics, ScopeMetrics, Sum,
};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span};
use prost::Message as _;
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
use tokio::sync::{Barrier, OnceCell};
use tokio::time::{sleep, Duration};
use uuid::Uuid;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, Request as WiremockRequest, ResponseTemplate};

const TEST_HMAC_SECRET: &str = "issue-385-otlp-replay-isolation-secret";
const WS_A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS_B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

struct SharedServer {
    base_url: String,
    client: reqwest::Client,
    _mock_resolve: MockServer,
    _temp: TempDir,
}

static SERVER: OnceCell<SharedServer> = OnceCell::const_new();

fn mint_assertion(
    workspace_id: &str,
    agent_id: Option<&str>,
    capabilities: Option<&[&str]>,
) -> String {
    let header_b64 = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let now = Utc::now().timestamp();
    let mut claims = json!({
        "iss": "softprobe-edge",
        "aud": "sp-backend",
        "sub": "user-385",
        "workspace_id": workspace_id,
        "roles": ["admin"],
        "exp": now + 3600,
    });
    if let Some(aid) = agent_id {
        claims["agent_id"] = json!(aid);
    }
    if let Some(caps) = capabilities {
        claims["capabilities"] = json!(caps);
    }
    let payload_b64 = URL_SAFE_NO_PAD.encode(claims.to_string().as_bytes());
    let signing_input = format!("{header_b64}.{payload_b64}");
    let mut mac = Hmac::<Sha256>::new_from_slice(TEST_HMAC_SECRET.as_bytes()).expect("hmac secret");
    mac.update(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{signing_input}.{sig_b64}")
}

async fn shared_server() -> &'static SharedServer {
    SERVER
        .get_or_init(|| async {
            let mock_resolve = MockServer::start().await;
            Mock::given(method("POST"))
                .and(path("/api/internal/ingestion-key/resolve"))
                .respond_with(|req: &WiremockRequest| {
                    let has_service_assertion = req
                        .headers
                        .get(ASSERTION_HEADER)
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|s| !s.trim().is_empty());
                    if !has_service_assertion {
                        return ResponseTemplate::new(401);
                    }
                    let body: Value = serde_json::from_slice(&req.body).unwrap_or_default();
                    let key = body
                        .get("ingestionKey")
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    match key {
                        "spk_ws_a_secret" => ResponseTemplate::new(200).set_body_json(json!({
                            "assertion": mint_assertion(WS_A, None, Some(&["ingest"]))
                        })),
                        "spk_ws_b_secret" => ResponseTemplate::new(200).set_body_json(json!({
                            "assertion": mint_assertion(WS_B, None, Some(&["ingest"]))
                        })),
                        _ => ResponseTemplate::new(401),
                    }
                })
                .mount(&mock_resolve)
                .await;

            std::env::set_var("ASSERTION_HMAC_SECRET", TEST_HMAC_SECRET);
            std::env::set_var(
                "INGESTION_KEY_RESOLVE_URL",
                format!("{}/api/internal/ingestion-key/resolve", mock_resolve.uri()),
            );

            let temp = TempDir::new().expect("tempdir");
            let temp_path = temp.path().to_path_buf();
            let (tx, rx) = tokio::sync::oneshot::channel::<String>();

            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .expect("build shared runtime");
                rt.block_on(async move {
                    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL")
                        .expect("run make test-arex for isolated PostgreSQL");
                    let arex_schema = format!("arex_385_{}", Uuid::new_v4().simple());
                    let lake_schema = format!("lake_385_{}", Uuid::new_v4().simple());

                    let config = support::lake_config(
                        &temp_path,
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
                        repo,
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
                    let _ = tx.send(format!("http://{addr}"));
                    let _ = axum::serve(listener, app).await;
                });
            });

            let base_url = rx.await.expect("receive shared base_url");
            SharedServer {
                base_url,
                client: reqwest::Client::new(),
                _mock_resolve: mock_resolve,
                _temp: temp,
            }
        })
        .await
}

fn kv_str(key: &str, val: &str) -> KeyValue {
    KeyValue {
        key: key.to_string(),
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(val.to_string())),
        }),
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn otlp_ingestion_key_and_assertion_auth_land_under_workspace_and_service_name_without_agent_registration(
) {
    let s = shared_server().await;
    let assert_a = mint_assertion(WS_A, None, None);
    let assert_b = mint_assertion(WS_B, None, None);
    let ingest_assert_a = mint_assertion(WS_A, Some("agent-385-ingest"), Some(&["ingest"]));

    let now_ns = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let tid_a_json = "aaaa1111bbbb2222cccc3333dddd4444";
    let tid_a_proto = "1111aaaa2222bbbb3333cccc4444dddd";
    let tid_b_proto = "99998888777766665555444433332222";

    // 1) POST /v1/traces JSON using Bearer spk_ws_a_secret and legacy `appId` attribute (no service.name, no pre-registered Agent).
    let legacy_trace_json = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "appId", "value": {"stringValue": "legacy-trace-alpha"}}
                ]
            },
            "scopeSpans": [{
                "spans": [{
                    "traceId": tid_a_json,
                    "spanId": "aaaa000011112222",
                    "name": "GET /api/alpha",
                    "kind": 2,
                    "startTimeUnixNano": now_ns.to_string(),
                    "endTimeUnixNano": (now_ns + 5_000_000).to_string(),
                    "attributes": [
                        {"key": "sp.category_type", "value": {"stringValue": "Servlet"}},
                        {"key": "sp.operation_name", "value": {"stringValue": "/api/alpha"}},
                        {"key": "sp.app.id", "value": {"stringValue": "legacy-trace-alpha"}},
                        {"key": "sp.target_request", "value": {"stringValue": r#"{"body":"e30=","attributes":{"HttpMethod":"GET"}}"#}},
                        {"key": "sp.target_response", "value": {"stringValue": r#"{"body":"{\"ok\":true}","attributes":{"Status":200}}"#}}
                    ]
                }]
            }]
        }]
    });
    let resp = s
        .client
        .post(format!("{}/v1/traces", s.base_url))
        .bearer_auth("spk_ws_a_secret")
        .json(&legacy_trace_json)
        .send()
        .await
        .expect("traces json request");
    assert_eq!(resp.status(), StatusCode::OK);

    // 2) POST /v1/traces Protobuf using Bearer <ingest assertion JWT> for WS_A with `sp.app.id`.
    let trace_proto_req = ExportTraceServiceRequest {
        resource_spans: vec![ResourceSpans {
            resource: Some(Resource {
                entity_refs: vec![],
                attributes: vec![kv_str("sp.app.id", "proto-trace-alpha")],
                dropped_attributes_count: 0,
            }),
            scope_spans: vec![ScopeSpans {
                scope: Some(InstrumentationScope {
                    name: "sp-obi".to_string(),
                    ..Default::default()
                }),
                spans: vec![Span {
                    trace_id: hex::decode(tid_a_proto).unwrap(),
                    span_id: hex::decode("bbbb000011112222").unwrap(),
                    name: "POST /api/proto-alpha".to_string(),
                    kind: 2,
                    start_time_unix_nano: now_ns,
                    end_time_unix_nano: now_ns + 5_000_000,
                    attributes: vec![
                        kv_str("sp.category_type", "Servlet"),
                        kv_str("sp.operation_name", "/api/proto-alpha"),
                        kv_str("sp.app.id", "proto-trace-alpha"),
                    ],
                    ..Default::default()
                }],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };
    let resp = s
        .client
        .post(format!("{}/v1/traces", s.base_url))
        .bearer_auth(&ingest_assert_a)
        .header("content-type", "application/x-protobuf")
        .body(trace_proto_req.encode_to_vec())
        .send()
        .await
        .expect("traces proto request");
    assert_eq!(resp.status(), StatusCode::OK);

    // 3) POST /v1/traces JSON for WS_B using spk_ws_b_secret.
    let trace_b_req = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "svc-trace-beta"}}
                ]
            },
            "scopeSpans": [{
                "spans": [{
                    "traceId": tid_b_proto,
                    "spanId": "cccc000011112222",
                    "name": "GET /api/beta",
                    "kind": 2,
                    "startTimeUnixNano": now_ns.to_string(),
                    "endTimeUnixNano": (now_ns + 5_000_000).to_string(),
                    "attributes": [
                        {"key": "sp.category_type", "value": {"stringValue": "Servlet"}},
                        {"key": "sp.operation_name", "value": {"stringValue": "/api/beta"}}
                    ]
                }]
            }]
        }]
    });
    let resp = s
        .client
        .post(format!("{}/v1/traces", s.base_url))
        .bearer_auth("spk_ws_b_secret")
        .json(&trace_b_req)
        .send()
        .await
        .expect("traces b request");
    assert_eq!(resp.status(), StatusCode::OK);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    let resp = loop {
        let r = s
            .client
            .get(format!("{}/v1/traces/{}", s.base_url, tid_a_json))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .expect("get trace a in ws_a");
        if r.status() == StatusCode::OK || tokio::time::Instant::now() >= deadline {
            break r;
        }
        sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(resp.status(), StatusCode::OK);
    let detail_a: Value = resp.json().await.expect("trace a json");
    assert_eq!(
        detail_a["spans"][0]["service_name"].as_str(),
        Some("legacy-trace-alpha")
    );

    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    let resp = loop {
        let r = s
            .client
            .get(format!("{}/v1/traces/{}", s.base_url, tid_a_proto))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .expect("get proto trace a in ws_a");
        if r.status() == StatusCode::OK || tokio::time::Instant::now() >= deadline {
            break r;
        }
        sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(resp.status(), StatusCode::OK);
    let detail_a_proto: Value = resp.json().await.expect("proto trace a json");
    assert_eq!(
        detail_a_proto["spans"][0]["service_name"].as_str(),
        Some("proto-trace-alpha")
    );

    let cross = s
        .client
        .get(format!("{}/v1/traces/{}", s.base_url, tid_a_json))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .expect("get trace a in ws_b");
    assert_eq!(cross.status(), StatusCode::NOT_FOUND);

    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    let resp = loop {
        let r = s
            .client
            .get(format!("{}/v1/traces/{}", s.base_url, tid_b_proto))
            .header(ASSERTION_HEADER, &assert_b)
            .send()
            .await
            .expect("get trace b in ws_b");
        if r.status() == StatusCode::OK || tokio::time::Instant::now() >= deadline {
            break r;
        }
        sleep(Duration::from_millis(50)).await;
    };
    assert_eq!(resp.status(), StatusCode::OK);
    let detail_b: Value = resp.json().await.expect("trace b json");
    assert_eq!(
        detail_b["spans"][0]["service_name"].as_str(),
        Some("svc-trace-beta")
    );

    // 4) POST /v1/logs with OTLP Protobuf (`X-Softprobe-Assertion`) for WS_A and `spk_ws_b_secret` for WS_B.
    let logs_proto_a = ExportLogsServiceRequest {
        resource_logs: vec![ResourceLogs {
            resource: Some(Resource {
                entity_refs: vec![],
                attributes: vec![kv_str("sp.app.id", "legacy-logs-alpha")],
                dropped_attributes_count: 0,
            }),
            scope_logs: vec![ScopeLogs {
                scope: Some(InstrumentationScope {
                    name: "agent.logger".to_string(),
                    ..Default::default()
                }),
                log_records: vec![LogRecord {
                    time_unix_nano: now_ns,
                    severity_text: "INFO".to_string(),
                    body: Some(AnyValue {
                        value: Some(any_value::Value::StringValue("ws-a log line".to_string())),
                    }),
                    trace_id: hex::decode(tid_a_json).unwrap(),
                    attributes: vec![kv_str("sp.source", "app")],
                    ..Default::default()
                }],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };
    let resp = s
        .client
        .post(format!("{}/v1/logs", s.base_url))
        .header(ASSERTION_HEADER, &ingest_assert_a)
        .header("content-type", "application/x-protobuf")
        .body(logs_proto_a.encode_to_vec())
        .send()
        .await
        .expect("logs a proto");
    assert_eq!(resp.status(), StatusCode::OK);

    let logs_json_b = json!({
        "resourceLogs": [{
            "resource": {
                "attributes": [
                    {"key": "appId", "value": {"stringValue": "legacy-logs-beta"}}
                ]
            },
            "scopeLogs": [{
                "logRecords": [{
                    "timeUnixNano": now_ns.to_string(),
                    "severityText": "WARN",
                    "body": {"stringValue": "ws-b log line"},
                    "traceId": tid_b_proto,
                    "attributes": [{"key": "sp.source", "value": {"stringValue": "agent"}}]
                }]
            }]
        }]
    });
    let resp = s
        .client
        .post(format!("{}/v1/logs", s.base_url))
        .bearer_auth("spk_ws_b_secret")
        .json(&logs_json_b)
        .send()
        .await
        .expect("logs b json");
    assert_eq!(resp.status(), StatusCode::OK);

    // 5) POST /v1/metrics with OTLP Protobuf (`spk_ws_a_secret` + legacy `sp.app.id`).
    let metrics_proto_a = ExportMetricsServiceRequest {
        resource_metrics: vec![ResourceMetrics {
            resource: Some(Resource {
                entity_refs: vec![],
                attributes: vec![kv_str("sp.app.id", "legacy-metrics-alpha")],
                dropped_attributes_count: 0,
            }),
            scope_metrics: vec![ScopeMetrics {
                scope: None,
                metrics: vec![Metric {
                    name: "http.server.requests".to_string(),
                    description: String::new(),
                    unit: "1".to_string(),
                    metadata: Vec::new(),
                    data: Some(MetricDataVariant::Sum(Sum {
                        data_points: vec![NumberDataPoint {
                            time_unix_nano: now_ns,
                            attributes: vec![kv_str("http.method", "GET")],
                            value: Some(NumberPointValue::AsInt(7)),
                            ..Default::default()
                        }],
                        aggregation_temporality: AggregationTemporality::Cumulative as i32,
                        is_monotonic: true,
                    })),
                }],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };
    let resp = s
        .client
        .post(format!("{}/v1/metrics", s.base_url))
        .bearer_auth("spk_ws_a_secret")
        .header("content-type", "application/x-protobuf")
        .body(metrics_proto_a.encode_to_vec())
        .send()
        .await
        .expect("metrics a proto");
    assert_eq!(resp.status(), StatusCode::OK);

    // Verify logs and metrics in WS_A via `/api/recorder/logs` and `/v1/query/sql`.
    let resp = s
        .client
        .get(format!(
            "{}/api/recorder/logs?trace_id={}",
            s.base_url, tid_a_json
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .expect("query logs ws_a");
    assert_eq!(resp.status(), StatusCode::OK);
    let logs_a: Value = resp.json().await.expect("logs a body");
    let items_a = logs_a["rows"].as_array().expect("logs rows");
    assert_eq!(items_a.len(), 1);
    assert_eq!(
        items_a[0]["service_name"].as_str(),
        Some("legacy-logs-alpha")
    );

    // Verify WS_B cannot see WS_A trace logs.
    let resp = s
        .client
        .get(format!(
            "{}/api/recorder/logs?trace_id={}",
            s.base_url, tid_a_json
        ))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .expect("query ws_a logs as ws_b");
    assert_eq!(resp.status(), StatusCode::OK);
    let cross_logs: Value = resp.json().await.expect("cross logs body");
    assert_eq!(cross_logs["rows"].as_array().map_or(0, Vec::len), 0);

    // Verify metric landed under `legacy-metrics-alpha` in WS_A via `/api/recorder/metrics`
    // and is isolated from WS_B.
    let resp = s
        .client
        .get(format!(
            "{}/api/recorder/metrics?metric_name=http.server.requests",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .expect("query metrics in ws_a");
    assert_eq!(resp.status(), StatusCode::OK);
    let metrics_a: Value = resp.json().await.expect("metrics a json");
    let rows_a = metrics_a["rows"].as_array().expect("metrics rows");
    assert_eq!(rows_a.len(), 1);
    assert_eq!(
        rows_a[0]["service_name"].as_str(),
        Some("legacy-metrics-alpha")
    );
    assert_eq!(rows_a[0]["value"].as_f64(), Some(7.0));

    let resp = s
        .client
        .get(format!(
            "{}/api/recorder/metrics?metric_name=http.server.requests",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .expect("query ws_a metrics as ws_b");
    assert_eq!(resp.status(), StatusCode::OK);
    let cross_metrics: Value = resp.json().await.expect("cross metrics json");
    assert_eq!(cross_metrics["rows"].as_array().map_or(0, Vec::len), 0);

    // 6) Auth rejections: invalid key -> 401; missing auth -> 401; spk_ on control/query -> 403.
    let bad_spk = s
        .client
        .post(format!("{}/v1/traces", s.base_url))
        .bearer_auth("spk_invalid_key")
        .json(&trace_b_req)
        .send()
        .await
        .expect("bad spk");
    assert_eq!(bad_spk.status(), StatusCode::UNAUTHORIZED);

    let no_auth = s
        .client
        .post(format!("{}/v1/metrics", s.base_url))
        .json(&json!({"resourceMetrics": []}))
        .send()
        .await
        .expect("no auth metrics");
    assert_eq!(no_auth.status(), StatusCode::UNAUTHORIZED);

    let control_with_spk = s
        .client
        .get(format!("{}/v1/arex/test-cases", s.base_url))
        .bearer_auth("spk_ws_a_secret")
        .send()
        .await
        .expect("control route with spk");
    assert_eq!(control_with_spk.status(), StatusCode::FORBIDDEN);
}

#[derive(Clone)]
struct ReplayTargetState {
    workspace_label: &'static str,
    server_base_url: String,
    client: reqwest::Client,
    barrier: Arc<Barrier>,
    other_ws_assertion: String,
    other_spk_key: &'static str,
    spk_key: &'static str,
    ingest_only_assertion: String,
}

async fn handle_replay_target(
    State(st): State<ReplayTargetState>,
    headers: HeaderMap,
) -> Json<Value> {
    assert!(
        headers.get("sp-replay-token").is_none(),
        "outbound replay request must not include sp-replay-token"
    );
    let replay_id = headers
        .get("sp-replay-id")
        .and_then(|v| v.to_str().ok())
        .expect("outbound replay request must include sp-replay-id")
        .to_string();
    assert!(headers.get("sp-schedule-replay").is_some());
    assert!(headers.get("tracestate").is_some());

    // Synchronize both concurrent async replay executions inside their target calls so both
    // active sessions target `service_name = "travel-ota"` and identical `source_trace_id` at once.
    st.barrier.wait().await;

    let dep_mocker = SpMocker {
        id: Some("mock-call".to_string()),
        category_type: CategoryType {
            name: "HttpClient".to_string(),
            entry_point: false,
            skip_comparison: false,
        },
        trace_id: "abababababababababababababababab".to_string(),
        replay_id: Some(replay_id.clone()),
        app_id: Some("travel-ota".to_string()),
        span_id: Some("1234123412341234".to_string()),
        parent_span_id: None,
        segment_id: None,
        span_kind: None,
        creation_time: Some(1000),
        operation_name: "POST /internal/quote".to_string(),
        record_environment: Some(0),
        record_version: None,
        target_request: TargetPayload {
            body: Some(r#"{"route":"LHR-JFK"}"#.to_string()),
            attributes: BTreeMap::from([("spCallId".to_string(), json!("quote-1"))]),
            payload_type: Some("application/json".to_string()),
        },
        target_response: TargetPayload::default(),
    };
    let req_bytes = encode_zstd_json(&dep_mocker).expect("encode mocker");

    // 1) Mock lookup with `Bearer spk_...` succeeds and hits only this workspace's mock.
    let q_resp = st
        .client
        .post(format!("{}/api/storage/record/query", st.server_base_url))
        .bearer_auth(st.spk_key)
        .body(req_bytes.clone())
        .send()
        .await
        .expect("query mock");
    assert_eq!(q_resp.status(), StatusCode::OK);
    let q_bytes = q_resp.bytes().await.expect("query mock bytes");
    let matched: SpMocker = decode_zstd_mocker_response(&q_bytes).expect("decode zstd mocker");
    let mock_body = matched
        .target_response
        .body
        .expect("mock target_response.body");

    // 2) Ingest-scoped agent assertion also succeeds on mock lookup.
    let q_with_ingest_assertion = st
        .client
        .post(format!("{}/api/storage/record/query", st.server_base_url))
        .header(ASSERTION_HEADER, &st.ingest_only_assertion)
        .body(req_bytes.clone())
        .send()
        .await
        .expect("query mock with ingest assertion");
    assert_eq!(q_with_ingest_assertion.status(), StatusCode::OK);
    let retry = q_with_ingest_assertion.bytes().await.unwrap();
    assert_eq!(
        retry, q_bytes,
        "the same call ID must return the same bytes"
    );

    // 3) `queryMockers`, `mockDecision`, `realCallResult`, `replay/diagnostics` accept `Bearer spk_...`.
    let q_mockers = st
        .client
        .post(format!(
            "{}/api/storage/record/queryMockers",
            st.server_base_url
        ))
        .bearer_auth(st.spk_key)
        .body(
            encode_zstd_json(&json!({
                "traceId": "abababababababababababababababab",
                "appId": "travel-ota",
                "replayId": replay_id,
            }))
            .unwrap(),
        )
        .send()
        .await
        .expect("queryMockers");
    assert_eq!(q_mockers.status(), StatusCode::OK);

    let mock_dec = st
        .client
        .post(format!(
            "{}/api/storage/record/mockDecision",
            st.server_base_url
        ))
        .bearer_auth(st.spk_key)
        .body(req_bytes.clone())
        .send()
        .await
        .expect("mockDecision");
    assert_eq!(mock_dec.status(), StatusCode::OK);

    let rc_resp = st
        .client
        .post(format!(
            "{}/api/storage/replay/realCallResult",
            st.server_base_url
        ))
        .bearer_auth(st.spk_key)
        .json(&json!({
            "id": format!("rc-{}", st.workspace_label),
            "appId": "travel-ota",
            "traceId": "abababababababababababababababab",
            "replayId": replay_id,
            "spanId": "span-real-1",
            "operationName": "POST /internal/quote",
        }))
        .send()
        .await
        .expect("realCallResult");
    assert_eq!(rc_resp.status(), StatusCode::OK);

    let diag_resp = st
        .client
        .post(format!(
            "{}/api/storage/replay/diagnostics",
            st.server_base_url
        ))
        .bearer_auth(st.spk_key)
        .json(&json!([{
            "appId": "travel-ota",
            "replayId": replay_id,
            "traceId": "abababababababababababababababab",
            "diagnostic": {"level": "INFO", "msg": st.workspace_label},
        }]))
        .send()
        .await
        .expect("replay/diagnostics");
    assert_eq!(diag_resp.status(), StatusCode::OK);

    // 4) Negative auth & scope checks -> MUST be 401/403.
    // a) missing auth -> 401 UNAUTHORIZED
    assert_eq!(
        st.client
            .post(format!("{}/api/storage/record/query", st.server_base_url))
            .body(req_bytes.clone())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    // b) invalid spk_ -> 401 UNAUTHORIZED
    assert_eq!(
        st.client
            .post(format!("{}/api/storage/record/query", st.server_base_url))
            .bearer_auth("spk_invalid_key")
            .body(req_bytes.clone())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    // c) other workspace's spk_ attempting lookup with this session's active replayId -> 403 FORBIDDEN
    assert_eq!(
        st.client
            .post(format!("{}/api/storage/record/query", st.server_base_url))
            .bearer_auth(st.other_spk_key)
            .body(req_bytes.clone())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // d) cross-workspace user Bearer assertion attempting lookup -> 403 FORBIDDEN
    assert_eq!(
        st.client
            .post(format!("{}/api/storage/record/query", st.server_base_url))
            .bearer_auth(&st.other_ws_assertion)
            .body(req_bytes)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // e) wrong service_name -> 403 FORBIDDEN
    let wrong_svc_mocker = SpMocker {
        app_id: Some("other-service".to_string()),
        ..dep_mocker.clone()
    };
    assert_eq!(
        st.client
            .post(format!("{}/api/storage/record/query", st.server_base_url))
            .bearer_auth(st.spk_key)
            .body(encode_zstd_json(&wrong_svc_mocker).unwrap())
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // f) realCallResult from other workspace for this active replayId -> 403 FORBIDDEN
    assert_eq!(
        st.client
            .post(format!(
                "{}/api/storage/replay/realCallResult",
                st.server_base_url
            ))
            .bearer_auth(st.other_spk_key)
            .json(&json!({
                "appId": "travel-ota",
                "traceId": "abababababababababababababababab",
                "replayId": replay_id,
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // g) queryMockers with spk_ outside an active replay session -> 403 FORBIDDEN
    assert_eq!(
        st.client
            .post(format!(
                "{}/api/storage/record/queryMockers",
                st.server_base_url
            ))
            .bearer_auth(st.spk_key)
            .body(
                encode_zstd_json(&json!({
                    "traceId": "abababababababababababababababab",
                    "appId": "travel-ota",
                    "replayId": "rpl-inactive-id",
                }))
                .unwrap(),
            )
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    let quote_val: Value = serde_json::from_str(&mock_body).unwrap_or_else(|_| json!(mock_body));
    Json(json!({
        "workspace": st.workspace_label,
        "quote": quote_val,
    }))
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn concurrent_async_replay_plans_isolate_workspaces_same_service_with_ingestion_keys() {
    let s = shared_server().await;
    let assert_a = mint_assertion(WS_A, None, None);
    let assert_b = mint_assertion(WS_B, None, None);
    let ingest_a = mint_assertion(WS_A, Some("agent-a"), Some(&["ingest"]));
    let ingest_b = mint_assertion(WS_B, Some("agent-b"), Some(&["ingest"]));

    // Start two target HTTP services synchronized at a Barrier so both execute concurrently.
    let barrier = Arc::new(Barrier::new(2));

    async fn spawn_target(st: ReplayTargetState) -> String {
        let app = Router::new()
            .route("/api/book", post(handle_replay_target))
            .with_state(st);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind target");
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{addr}")
    }

    let target_a_url = spawn_target(ReplayTargetState {
        workspace_label: "A",
        server_base_url: s.base_url.clone(),
        client: s.client.clone(),
        barrier: barrier.clone(),
        other_ws_assertion: assert_b.clone(),
        other_spk_key: "spk_ws_b_secret",
        spk_key: "spk_ws_a_secret",
        ingest_only_assertion: ingest_a,
    })
    .await;
    let target_b_url = spawn_target(ReplayTargetState {
        workspace_label: "B",
        server_base_url: s.base_url.clone(),
        client: s.client.clone(),
        barrier,
        other_ws_assertion: assert_a.clone(),
        other_spk_key: "spk_ws_a_secret",
        spk_key: "spk_ws_b_secret",
        ingest_only_assertion: ingest_b,
    })
    .await;

    // Seed identical service_name ("travel-ota"), source_trace_id, and mock operation in both WS_A and WS_B,
    // differing only in workspace-owned response secrets.
    let shared_tid = "abababababababababababababababab";
    for (label, assertion) in [("A", &assert_a), ("B", &assert_b)] {
        let tc_id = format!("tc-same-svc-{}", label.to_ascii_lowercase());
        let expected_resp = json!({
            "workspace": label,
            "quote": { "secretOwner": format!("owner-{label}") }
        });
        let stub_resp = json!({ "secretOwner": format!("owner-{label}") });
        let create_tc = s
            .client
            .post(format!("{}/v1/arex/test-cases", s.base_url))
            .header(ASSERTION_HEADER, assertion)
            .json(&json!({
                "id": tc_id,
                "serviceName": "travel-ota",
                "operationName": "POST /api/book",
                "title": format!("Concurrent Book {label}"),
                "source": "pinned",
                "sourceTraceId": shared_tid,
                "payload": {
                    "entry": {
                        "method": "POST",
                        "path": "/api/book",
                        "recordedStatus": 200,
                        "recordedBody": expected_resp.to_string(),
                    },
                    "mocks": [{
                        "id": format!("stub-{label}"),
                        "category": "HttpClient",
                        "operationName": "POST /internal/quote",
                        "sequence": 0,
                        "targetRequest": {
                            "body": r#"{"route":"LHR-JFK"}"#,
                            "payloadType": "application/json"
                        },
                        "targetResponse": {
                            "body": stub_resp.to_string(),
                            "payloadType": "application/json"
                        }
                    }]
                }
            }))
            .send()
            .await
            .expect("create test case");
        assert_eq!(create_tc.status(), StatusCode::CREATED);
    }

    let plan_a_id = format!("plan-a-{}", Uuid::new_v4().simple());
    let plan_b_id = format!("plan-b-{}", Uuid::new_v4().simple());
    for (pid, assertion, target_url, case_id) in [
        (&plan_a_id, &assert_a, &target_a_url, "tc-same-svc-a"),
        (&plan_b_id, &assert_b, &target_b_url, "tc-same-svc-b"),
    ] {
        let create_plan = s
            .client
            .post(format!("{}/v1/arex/replay-plans", s.base_url))
            .header(ASSERTION_HEADER, assertion)
            .json(&json!({
                "id": pid,
                "serviceName": "travel-ota",
                "targetEndpoint": target_url,
                "config": {
                    "caseIds": [case_id]
                }
            }))
            .send()
            .await
            .expect("create plan");
        assert_eq!(create_plan.status(), StatusCode::CREATED);
    }

    // Trigger both plans asynchronously in parallel.
    let (exec_a, exec_b) = tokio::join!(
        s.client
            .post(format!(
                "{}/v1/arex/replay-plans/{}/execute?mode=async",
                s.base_url, plan_a_id
            ))
            .header(ASSERTION_HEADER, &assert_a)
            .send(),
        s.client
            .post(format!(
                "{}/v1/arex/replay-plans/{}/execute?mode=async",
                s.base_url, plan_b_id
            ))
            .header(ASSERTION_HEADER, &assert_b)
            .send(),
    );
    assert_eq!(exec_a.unwrap().status(), StatusCode::ACCEPTED);
    assert_eq!(exec_b.unwrap().status(), StatusCode::ACCEPTED);

    // Poll both until completed.
    for (pid, assertion, expected_case_id) in [
        (&plan_a_id, &assert_a, "tc-same-svc-a"),
        (&plan_b_id, &assert_b, "tc-same-svc-b"),
    ] {
        let mut completed = false;
        for _ in 0..80 {
            let poll = s
                .client
                .get(format!("{}/v1/arex/replay-plans/{}", s.base_url, pid))
                .header(ASSERTION_HEADER, assertion)
                .send()
                .await
                .expect("poll plan");
            assert_eq!(poll.status(), StatusCode::OK);
            let body: Value = poll.json().await.expect("poll body");
            if body["plan"]["status"].as_str() == Some("completed") {
                let items = body["items"].as_array().expect("items array");
                assert_eq!(items.len(), 1);
                assert_eq!(items[0]["caseId"].as_str(), Some(expected_case_id));
                assert_eq!(items[0]["status"].as_str(), Some("passed"));
                completed = true;
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
        assert!(
            completed,
            "async replay plan {pid} did not complete in time"
        );

        let cmp_resp = s
            .client
            .get(format!(
                "{}/v1/arex/compare-results?planId={}",
                s.base_url, pid
            ))
            .header(ASSERTION_HEADER, assertion)
            .send()
            .await
            .expect("get compare results");
        assert_eq!(cmp_resp.status(), StatusCode::OK);
        let cmp_body: Value = cmp_resp.json().await.expect("compare json");
        let cmp_items = cmp_body["items"].as_array().expect("compare items");
        assert_eq!(cmp_items.len(), 1);
        assert_eq!(cmp_items[0]["caseId"].as_str(), Some(expected_case_id));
        assert_eq!(cmp_items[0]["diffStatus"].as_str(), Some("match"));
    }

    // Verify WS_A cannot read WS_B's replay plan or compare results.
    assert_eq!(
        s.client
            .get(format!("{}/v1/arex/replay-plans/{}", s.base_url, plan_b_id))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let cross_cmp: Value = s
        .client
        .get(format!(
            "{}/v1/arex/compare-results?planId={}",
            s.base_url, plan_b_id
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cross_cmp["items"].as_array().map_or(0, Vec::len), 0);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn otlp_bridge_forwards_http_baggage_and_returns_400_for_invalid_recording_span() {
    let s = shared_server().await;
    let ingest_a = mint_assertion(WS_A, Some("agent-baggage"), Some(&["ingest"]));

    let bad_recording = json!({
        "resourceSpans": [{
            "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "web-rec" } }] },
            "scopeSpans": [{
                "spans": [{
                    "traceId": "dddddddddddddddddddddddddddddddd",
                    "spanId": "1111111111111111",
                    "name": "softprobe.recording",
                    "startTimeUnixNano": "1750000000000000000",
                    "endTimeUnixNano": "1750000001000000000",
                    "attributes": [
                        { "key": "sp.observation.type", "value": { "stringValue": "recording" } }
                    ]
                }]
            }]
        }]
    });
    let bad_resp = s
        .client
        .post(format!("{}/v1/traces", s.base_url))
        .header(ASSERTION_HEADER, &ingest_a)
        .header("baggage", "sp.session.id=sess-should-not-bypass-recording")
        .json(&bad_recording)
        .send()
        .await
        .expect("post bad recording");
    assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);

    let ok_trace = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    let baggage_span = json!({
        "resourceSpans": [{
            "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "demo-ota-api" } }] },
            "scopeSpans": [{
                "spans": [{
                    "traceId": ok_trace,
                    "spanId": "2222222222222222",
                    "name": "GET /baggage-bridge",
                    "startTimeUnixNano": "1750000000000000000",
                    "endTimeUnixNano": "1750000005000000000"
                }]
            }]
        }]
    });
    let ok_resp = s
        .client
        .post(format!("{}/v1/traces", s.base_url))
        .header(ASSERTION_HEADER, &ingest_a)
        .header(
            "baggage",
            "foo=bar,sp.session.id=sess-bridge-baggage;ttl=30",
        )
        .json(&baggage_span)
        .send()
        .await
        .expect("post baggage span");
    assert_eq!(ok_resp.status(), StatusCode::OK);
}

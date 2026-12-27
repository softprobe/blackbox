#[path = "arex/support.rs"]
mod support;
use axum::http::StatusCode;
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use chrono::{Duration as ChronoDuration, Utc};
use futures_util::{SinkExt, StreamExt};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::logs::v1::{LogRecord, ResourceLogs, ScopeLogs};
use opentelemetry_proto::tonic::resource::v1::Resource;
use prost::Message as _;
use serde_json::{json, Value};
use softprobe_runtime::config::Config;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::{ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use softprobe_server::mocker::{decode_zstd_mocker_response, MockMatchStrategy};
use softprobe_server::repo::ArexRepository;
use softprobe_server::routes::create_unified_app;
use std::str::FromStr;
use std::sync::Arc;
use tempfile::TempDir;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;

fn build_isolated_local_thelake_config(temp: &TempDir, pg_dsn: &str, lake_schema: &str) -> Config {
    let config = support::lake_config(
        temp.path(),
        pg_dsn,
        lake_schema,
        WorkspaceScopeMode::Isolated,
    );
    config
}

async fn boot_local_unified_server() -> (String, TempDir, tokio::task::JoinHandle<()>) {
    let (base, temp, task, _) = boot_recording_server().await;
    (base, temp, task)
}

async fn boot_recording_server() -> (String, TempDir, tokio::task::JoinHandle<()>, ArexRepository) {
    let schema = format!("arex_live_{}", &Uuid::new_v4().simple().to_string()[..12]);
    boot_recording_schema(&schema).await
}

async fn boot_recording_schema(
    arex_schema: &str,
) -> (String, TempDir, tokio::task::JoinHandle<()>, ArexRepository) {
    static INIT_LOCAL_ADMIN_KEY: std::sync::Once = std::sync::Once::new();
    INIT_LOCAL_ADMIN_KEY.call_once(|| {
        std::env::set_var("SOFTPROBE_RECORDING_INGEST_TOKEN", "local-test-recorder");
        if std::env::var("SOFTPROBE_ADMIN_API_KEY")
            .map(|v| v.trim().is_empty())
            .unwrap_or(true)
        {
            std::env::set_var("SOFTPROBE_ADMIN_API_KEY", "local-admin-key");
        }
    });
    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL")
        .expect("run make test-arex for isolated PostgreSQL");
    let lake_schema = format!("lake_live_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let temp = TempDir::new().expect("tempdir");

    let config = Arc::new(build_isolated_local_thelake_config(
        &temp,
        &pg_dsn,
        &lake_schema,
    ));
    let repo = ArexRepository::connect_and_migrate(&pg_dsn, arex_schema, 4)
        .await
        .expect("migrate arex schema");
    let ws_id = softprobe_server::domain::WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID)
        .expect("local ws uuid");
    let (app, _lake_state, _arex_state) = create_unified_app(
        config,
        None,
        repo.clone(),
        ArexAuthConfig::local_with(ws_id),
    )
    .await
    .expect("create_unified_app in local mode");

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (format!("http://{addr}"), temp, handle, repo)
}

#[test]
fn mock_match_strategy_codes_match_agent_and_obi_protocol() {
    assert_eq!(MockMatchStrategy::from_code(0), MockMatchStrategy::Sequence);
    assert_eq!(MockMatchStrategy::from_code(1), MockMatchStrategy::Sequence);
    assert_eq!(
        MockMatchStrategy::from_code(2),
        MockMatchStrategy::StrictSignature
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn local_otlp_traces_auto_promotion_rolling_index_and_delete_pin_closed_loop() {
    let (base, _temp, server_task) = boot_local_unified_server().await;
    let client = reqwest::Client::new();

    let now_ns = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let now_ms = (now_ns / 1_000_000) as i64;
    let trace_id = "11112222333344445555666677778888";
    let entry_span_id = "aaaa1111bbbb2222";
    let http_span_id = "cccc3333dddd4444";

    let servlet_req_b64 = STANDARD.encode(br#"{"fromCity":"LHR","toCity":"JFK"}"#);
    let servlet_target_req = json!({
        "body": servlet_req_b64,
        "attributes": {
            "HttpMethod": "POST",
            "RequestPath": "/api/flights/search",
            "Headers": {"content-type": "application/json"}
        },
        "type": "java.lang.String"
    });
    let servlet_target_resp = json!({
        "body": r#"{"flight":"BA117","secretToken":"tok-super-secret-99"}"#,
        "attributes": {
            "Status": 200,
            "Headers": {"content-type": "application/json"}
        },
        "type": "java.lang.String"
    });

    let wrapper_inner = json!({
        "status": 200,
        "statusCode": 200,
        "statusLine": "HTTP/1.1 200 OK",
        "headers": [{"f": "content-type", "s": "application/json"}],
        "content": STANDARD.encode(br#"{"offers":[{"id":"OF-1","secretToken":"tok-upstream-77"}]}"#)
    });
    let dep_target_req = json!({
        "body": STANDARD.encode(br#"{"origin":"LHR","dest":"JFK"}"#),
        "attributes": {"HttpMethod": "POST"},
        "type": "java.lang.String"
    });
    let dep_target_resp = json!({
        "body": wrapper_inner.to_string(),
        "attributes": {"Status": 200},
        "type": "io.softprobe.inst.httpclient.common.HttpResponseWrapper"
    });

    let otlp_batch = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "travel-ota"}},
                    {"key": "sp.session.id", "value": {"stringValue": "sess-ota-001"}}
                ]
            },
            "scopeSpans": [{
                "scope": {"name": "softprobe.obi"},
                "spans": [
                    {
                        "traceId": trace_id,
                        "spanId": entry_span_id,
                        "parentSpanId": "",
                        "name": "POST /api/flights/search",
                        "kind": 2,
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 25_000_000).to_string(),
                        "attributes": [
                            {"key": "sp_category_type", "value": {"stringValue": "Servlet"}},
                            {"key": "sp_operation_name", "value": {"stringValue": "/api/flights/search?debug=1"}},
                            {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                            {"key": "sp_creation_time", "value": {"intValue": now_ms.to_string()}},
                            {"key": "sp_record_version", "value": {"stringValue": "obi-0.1.0"}},
                            {"key": "sp_segment_id", "value": {"stringValue": "seg-entry-1"}},
                            {"key": "sp_tags_json", "value": {"stringValue": r#"{"env":"local","tier":"gold"}"#}},
                            {"key": "sp_target_request_json", "value": {"stringValue": servlet_target_req.to_string()}},
                            {"key": "sp_target_response_json", "value": {"stringValue": servlet_target_resp.to_string()}}
                        ]
                    },
                    {
                        "traceId": trace_id,
                        "spanId": http_span_id,
                        "parentSpanId": entry_span_id,
                        "name": "POST /ndc/v21.3/airshopping",
                        "kind": 3,
                        "startTimeUnixNano": (now_ns + 5_000_000).to_string(),
                        "endTimeUnixNano": (now_ns + 20_000_000).to_string(),
                        "attributes": [
                            {"key": "sp_category_type", "value": {"stringValue": "HttpClient"}},
                            {"key": "sp_operation_name", "value": {"stringValue": "/ndc/v21.3/airshopping"}},
                            {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                            {"key": "sp_creation_time", "value": {"intValue": (now_ms + 5).to_string()}},
                            {"key": "sp_target_request_json", "value": {"stringValue": dep_target_req.to_string()}},
                            {"key": "sp_target_response_json", "value": {"stringValue": dep_target_resp.to_string()}}
                        ]
                    }
                ]
            }]
        }]
    });

    let ingest_resp = client
        .post(format!("{base}/v1/traces/recording"))
        .bearer_auth("local-test-recorder")
        .json(&otlp_batch)
        .send()
        .await
        .unwrap();
    assert_eq!(ingest_resp.status(), StatusCode::OK);

    let sql_resp: Value = client
        .post(format!("{base}/v1/query/sql"))
        .header("Authorization", "Bearer local-tenant-key")
        .json(&json!({
            "sql": format!(
                "SELECT record_category, record_operation, http_request_body, http_response_body FROM traces WHERE trace_id = '{trace_id}' ORDER BY record_creation_time ASC"
            )
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rows = sql_resp["rows"].as_array().expect("rows array");
    assert_eq!(
        rows.len(),
        2,
        "expected Servlet + HttpClient rows in traces: {sql_resp}"
    );
    assert_eq!(rows[0][0], "Servlet");
    assert_eq!(rows[0][1], "/api/flights/search");
    assert!(!rows[0][2].as_str().unwrap_or("").is_empty());
    assert!(!rows[0][3].as_str().unwrap_or("").is_empty());

    let ops_resp: Value = client
        .post(format!(
            "{base}/api/storage/replay/query/listRecordedOperations"
        ))
        .json(&json!({"appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let op_map = &ops_resp["body"]["operationMap"];
    assert!(op_map.get("Servlet").is_none());
    assert!(op_map["HttpClient"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "/ndc/v21.3/airshopping"));

    let rc_p0: Value = client
        .post(format!("{base}/api/storage/replay/query/replayCase"))
        .json(&json!({
            "appId": "travel-ota",
            "beginTime": now_ms - 60_000,
            "endTime": now_ms + 60_000,
            "pageSize": 10,
            "pageIndex": 0,
            "category": {"name": "Servlet", "entryPoint": true},
            "operation": "/api/flights/search",
            "tags": {"tier": "gold"}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rc_p0["body"]["records"].as_array().unwrap().len(), 1);
    assert_eq!(rc_p0["body"]["totalCount"], 1);

    let rc_p2: Value = client
        .post(format!("{base}/api/storage/replay/query/replayCase"))
        .json(&json!({
            "appId": "travel-ota",
            "beginTime": now_ms - 60_000,
            "endTime": now_ms + 60_000,
            "pageSize": 10,
            "pageIndex": 2,
            "category": {"name": "Servlet", "entryPoint": true}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rc_p2["body"]["records"].as_array().unwrap().len(), 0);

    let bad_range: Value = client
        .post(format!("{base}/api/storage/replay/query/countByRange"))
        .json(&json!({"appId": "travel-ota", "beginTime": now_ms, "endTime": now_ms}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(bad_range["responseStatusType"]["responseCode"], 0);
    assert!(bad_range["responseStatusType"]["responseDesc"]
        .as_str()
        .unwrap_or("")
        .contains("beginTime >= endTime"));

    let agg: Value = client
        .post(format!("{base}/api/report/aggCount"))
        .json(&json!({"appId": "travel-ota", "beginTime": now_ms - 60_000, "endTime": now_ms + 60_000}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(agg["body"]["operationList"]
        .as_array()
        .unwrap()
        .iter()
        .any(|o| o["operationName"] == "/api/flights/search" && o["recordedCaseCount"] == 1));

    let vers_missing: Value = client
        .post(format!("{base}/api/report/listRecordVersions"))
        .json(&json!({"appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(vers_missing["responseStatusType"]["responseCode"], 0);

    let vers_ok: Value = client
        .post(format!("{base}/api/report/listRecordVersions"))
        .json(&json!({
            "appId": "travel-ota",
            "categories": ["Servlet"],
            "beginTime": now_ms - 60_000,
            "endTime": now_ms + 60_000
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(vers_ok["body"]["countsAvailable"], true);
    assert!(vers_ok["body"]["versions"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["version"] == "obi-0.1.0" && v["count"] == 1));

    let pol_resp: Value = client
        .post(format!("{base}/api/sensitive-policies/policies"))
        .json(&json!({
            "selector": {"appId": "travel-ota"},
            "spec": {
                "fieldNameRules": [{"fieldNames": ["secretToken"], "action": "SUPPRESS"}]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pol_resp["responseStatusType"]["responseCode"], 0);

    let overview: Value = client
        .post(format!("{base}/api/storage/record/overview"))
        .json(&json!({"traceId": trace_id, "appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(overview["body"]["totalCalls"], 2);
    assert!(overview["body"]["totalBodyChars"].as_i64().unwrap_or(0) > 0);

    for query in [
        json!({"traceId": "unknown", "appId": "travel-ota"}),
        json!({"traceId": trace_id, "appId": "other-app"}),
        json!({"appId": "travel-ota"}),
    ] {
        let denied: Value = client
            .post(format!("{base}/api/storage/record/overview"))
            .json(&query)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(denied["responseStatusType"]["responseCode"], 2);
        assert_eq!(
            denied["responseStatusType"]["responseDesc"],
            "No permission"
        );
        assert!(denied["body"].is_null());
    }

    let calls: Value = client
        .post(format!("{base}/api/storage/record/calls"))
        .json(&json!({"traceId": trace_id, "category": "HttpClient", "appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let call_items = calls["body"]["items"].as_array().expect("calls.body.items");
    assert_eq!(call_items.len(), 1);
    let dep_mocker_id = call_items[0]["id"].as_str().unwrap();

    let body_view: Value = client
        .get(format!(
            "{base}/api/storage/record/body?traceId={trace_id}&category=HttpClient&id={dep_mocker_id}&side=response&appId=travel-ota"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let text = body_view["body"]["text"].as_str().expect("body.text");
    assert!(body_view["body"]["totalChars"].as_i64().unwrap_or(0) > 0);
    assert!(
        text.contains("OF-1"),
        "HttpResponseWrapper base64 content must unwrap: {text}"
    );
    assert!(
        !text.contains("tok-upstream-77"),
        "SensitivePolicy must mask secretToken in record/body: {text}"
    );

    let waterfall: Value = client
        .get(format!("{base}/api/storage/record/trace/{trace_id}"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(waterfall["traceId"], trace_id);
    assert_eq!(waterfall["source"], "THELAKE");
    assert_eq!(waterfall["spans"].as_array().unwrap().len(), 2);

    let bad_children = client
        .get(format!(
            "{base}/api/storage/record/trace/{trace_id}/children?parentSpanId="
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_children.status(), StatusCode::BAD_REQUEST);

    let bad_span = client
        .get(format!(
            "{base}/api/storage/record/trace/spanDetail?spanId="
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_span.status(), StatusCode::BAD_REQUEST);

    let copy_resp: Value = client
        .get(format!(
            "{base}/api/storage/edit/copy/?srcProviderName=Rolling&srcTraceId={trace_id}&targetProviderName=Pinned&targetTraceId={trace_id}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(copy_resp["responseStatusType"]["responseCode"], 0);

    let pinned_future: Value = client
        .post(format!("{base}/api/storage/replay/query/replayCase"))
        .json(&json!({
            "appId": "travel-ota",
            "beginTime": now_ms + 3_600_000,
            "endTime": now_ms + 7_200_000,
            "pageSize": 10,
            "pageIndex": 0,
            "sourceProvider": "Pinned",
            "category": {"name": "Servlet", "entryPoint": true}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        pinned_future["body"]["records"].as_array().unwrap().len(),
        0
    );

    let del_resp: Value = client
        .get(format!(
            "{base}/api/storage/edit/removeAll/?srcProviderName=Rolling&traceId={trace_id}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_resp["responseStatusType"]["responseCode"], 0);

    let after_del: Value = client
        .post(format!("{base}/api/storage/replay/query/replayCase"))
        .json(&json!({
            "appId": "travel-ota",
            "beginTime": now_ms - 60_000,
            "endTime": now_ms + 60_000,
            "pageSize": 10,
            "pageIndex": 1,
            "sourceProvider": "Rolling",
            "category": {"name": "Servlet", "entryPoint": true}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after_del["body"]["records"].as_array().unwrap().len(), 0);

    // Boot a second independent `AppState` in the same process sharing `DEFAULT_LOCAL_WORKSPACE_UUID`
    // and prove its fresh DuckLake schema receives `softprobe-promotion.yaml` without cache collision.
    let (base2, _temp2, server_task2) = boot_local_unified_server().await;
    let ing2 = client
        .post(format!("{base2}/v1/traces/recording"))
        .bearer_auth("local-test-recorder")
        .json(&otlp_batch)
        .send()
        .await
        .unwrap();
    assert_eq!(ing2.status(), StatusCode::OK);
    let sql2: Value = client
        .post(format!("{base2}/v1/query/sql"))
        .header("Authorization", "Bearer local-tenant-key")
        .json(&json!({
            "sql": format!(
                "SELECT record_category FROM traces WHERE trace_id = '{trace_id}'"
            )
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        sql2["rows"].as_array().expect("second server rows").len(),
        2
    );
    server_task2.abort();

    server_task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn unified_log_and_p0_metrics_pipeline_contracts() {
    let (base, _temp, server_task) = boot_local_unified_server().await;
    let client = reqwest::Client::new();

    let since = (Utc::now() - ChronoDuration::minutes(2))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let now_ns = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let trace_id = "22223333444455556666777788889999";
    let trace_bytes = hex::decode(trace_id).unwrap();

    let proto_logs = ExportLogsServiceRequest {
        resource_logs: vec![ResourceLogs {
            resource: Some(Resource {
                entity_refs: vec![],
                attributes: vec![
                    KeyValue {
                        key: "service.name".into(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue("travel-ota".into())),
                        }),
                    },
                    KeyValue {
                        key: "sp.source".into(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue("app".into())),
                        }),
                    },
                    KeyValue {
                        key: "deployment.environment".into(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue("local".into())),
                        }),
                    },
                ],
                dropped_attributes_count: 0,
            }),
            scope_logs: vec![ScopeLogs {
                scope: Some(InstrumentationScope {
                    name: "org.example.FlightController".into(),
                    ..Default::default()
                }),
                log_records: vec![LogRecord {
                    event_name: String::new(),
                    time_unix_nano: now_ns,
                    observed_time_unix_nano: now_ns,
                    severity_number: 9,
                    severity_text: "INFO".into(),
                    body: Some(AnyValue {
                        value: Some(any_value::Value::StringValue(
                            "baseline flight search executed".into(),
                        )),
                    }),
                    trace_id: trace_bytes,
                    span_id: hex::decode("1111222233334444").unwrap(),
                    ..Default::default()
                }],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };
    let mut proto_buf = Vec::new();
    proto_logs.encode(&mut proto_buf).unwrap();

    let p_resp = client
        .post(format!("{base}/v1/logs"))
        .header("content-type", "application/x-protobuf")
        .body(proto_buf)
        .send()
        .await
        .unwrap();
    assert_eq!(p_resp.status(), StatusCode::OK);

    let flat_resp = client
        .post(format!("{base}/v1/logs"))
        .header("sp-app-id", "travel-ota")
        .json(&json!([
            {
                "timestamp": Utc::now().to_rfc3339(),
                "severity": "INFO",
                "body": "softprobe replayed Servlet /api/flights/search",
                "logger_name": "io.softprobe.agent.ServletAdvice",
                "service_name": "travel-ota",
                "trace_id": trace_id,
                "span_id": "aaaa1111bbbb2222",
                "sp.source": "agent",
                "sp.replay_id": "0123456789abcdef",
                "sp.mode": "replay"
            },
            {
                "timestamp": Utc::now().to_rfc3339(),
                "severity": "INFO",
                "body": "other replay run noise",
                "logger_name": "io.softprobe.agent.ServletAdvice",
                "service_name": "travel-ota",
                "trace_id": trace_id,
                "sp.source": "agent",
                "sp.replay_id": "fedcba9876543210",
                "sp.mode": "replay"
            }
        ]))
        .send()
        .await
        .unwrap();
    assert_eq!(flat_resp.status(), StatusCode::OK);
    assert_eq!(
        flat_resp
            .headers()
            .get("x-sp-log-batch")
            .and_then(|v| v.to_str().ok()),
        Some("1")
    );
    assert_eq!(
        flat_resp
            .headers()
            .get("x-sp-log-rejected")
            .and_then(|v| v.to_str().ok()),
        Some("0")
    );

    let until = (Utc::now() + ChronoDuration::minutes(2))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);

    for metric_name in [
        "sp.logs.ingest.requests",
        "sp.logs.ingest.records",
        "sp.logs.forward.results",
        "sp.logs.forward.duration_ms",
    ] {
        let m_resp: Value = client
            .get(format!(
                "{base}/api/recorder/metrics?metric_name={metric_name}&since={since}&until={until}"
            ))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            m_resp.get("responseStatusType").is_none(),
            "recorder/metrics must return raw JSON"
        );
        let m_rows = m_resp["rows"].as_array().expect("metrics rows");
        assert!(
            !m_rows.is_empty(),
            "missing P0 metric {metric_name}: {m_resp}"
        );
        assert!(m_rows[0]["attributes"].is_object());
        for forbidden_top in ["status", "kind", "source", "result", "content_type"] {
            assert!(
                m_rows[0].get(forbidden_top).is_none(),
                "label {forbidden_top} must live inside attributes, not top-level"
            );
        }
    }

    let ok_filtered: Value = client
        .get(format!(
            "{base}/api/recorder/metrics?metric_name=sp.logs.ingest.requests&status=ok&since={since}&until={until}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!ok_filtered["rows"].as_array().unwrap().is_empty());
    assert_eq!(ok_filtered["rows"][0]["attributes"]["status"], "ok");

    let logs_with_baseline: Value = client
        .get(format!(
            "{base}/api/recorder/logs?trace_id={trace_id}&replay_id=0123456789abcdef&since={since}&until={until}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(logs_with_baseline.get("responseStatusType").is_none());
    let l_rows = logs_with_baseline["rows"].as_array().unwrap();
    assert_eq!(
        l_rows.len(),
        2,
        "replay_id without mode=replay must include baseline + matching replay, excluding other replay: {logs_with_baseline}"
    );

    let replay_only: Value = client
        .get(format!(
            "{base}/api/recorder/logs?trace_id={trace_id}&replay_id=0123456789abcdef&mode=replay&since={since}&until={until}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(replay_only["rows"].as_array().unwrap().len(), 1);
    assert_eq!(replay_only["rows"][0]["sp_replay_id"], "0123456789abcdef");

    let schema_no_win: Value = client
        .get(format!("{base}/api/recorder/logs/schema"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(schema_no_win["dataset"], "logs");
    assert!(schema_no_win.get("observed_keys").is_none());

    let schema_win: Value = client
        .get(format!(
            "{base}/api/recorder/logs/schema?since={since}&until={until}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(schema_win["observed_keys"].is_array());

    // Whole-second `until` (`%Y-%m-%dT%H:%M:%SZ`) must still return subsecond OBI Protobuf replay logs
    // emitted in the same UTC second while echoing the caller's `until` in `lookup.windows[0].until`.
    let subsec_ts = chrono::DateTime::parse_from_rfc3339("2026-11-29T22:33:29.187715144Z")
        .unwrap()
        .timestamp_nanos_opt()
        .unwrap() as u64;
    let obi_trace_id = "8e4df4fdd25ff914ecbc11d85b1f6b07";
    let make_kv = |k: &str, v: &str| KeyValue {
        key: k.to_string(),
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(v.to_string())),
        }),
    };
    let obi_proto_req = ExportLogsServiceRequest {
        resource_logs: vec![ResourceLogs {
            resource: Some(Resource {
                entity_refs: vec![],
                attributes: vec![make_kv("service.name", "travel-ota")],
                dropped_attributes_count: 0,
            }),
            scope_logs: vec![ScopeLogs {
                scope: Some(InstrumentationScope {
                    name: "softprobe.obi.logs".to_string(),
                    version: String::new(),
                    attributes: vec![],
                    dropped_attributes_count: 0,
                }),
                log_records: vec![LogRecord {
                    event_name: String::new(),
                    time_unix_nano: subsec_ts,
                    observed_time_unix_nano: subsec_ts,
                    severity_number: 9,
                    severity_text: "INFO".to_string(),
                    body: Some(AnyValue {
                        value: Some(any_value::Value::StringValue(
                            "softprobe replayed Servlet POST /api/flights/book status=200"
                                .to_string(),
                        )),
                    }),
                    attributes: vec![
                        make_kv("sp.source", "agent"),
                        make_kv("trace_id", obi_trace_id),
                        make_kv("sp.replay_id", "26a5022f1377472d"),
                    ],
                    dropped_attributes_count: 0,
                    flags: 1,
                    trace_id: hex::decode(obi_trace_id).unwrap(),
                    span_id: hex::decode("26a5022f1377472d").unwrap(),
                }],
                schema_url: String::new(),
            }],
            schema_url: String::new(),
        }],
    };
    let mut obi_proto_bytes = Vec::new();
    obi_proto_req.encode(&mut obi_proto_bytes).unwrap();
    let obi_ing = client
        .post(format!("{base}/v1/logs"))
        .header("content-type", "application/x-protobuf")
        .body(obi_proto_bytes)
        .send()
        .await
        .unwrap();
    assert_eq!(obi_ing.status(), StatusCode::OK);

    let truncated_win: Value = client
        .get(format!(
            "{base}/api/recorder/logs?trace_id={obi_trace_id}&since=2026-11-29T22:30:00Z&until=2026-11-29T22:33:29Z"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        truncated_win["lookup"]["windows"][0]["until"],
        "2026-11-29T22:33:29.000Z"
    );
    let obi_rows = truncated_win["rows"].as_array().unwrap();
    assert_eq!(
        obi_rows.len(),
        1,
        "subsecond OBI log inside final whole second must match: {truncated_win}"
    );
    assert_eq!(obi_rows[0]["source"], "agent");
    assert_eq!(obi_rows[0]["sp_replay_id"], "26a5022f1377472d");

    server_task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn guest_jwt_rbac_and_rolling_replay_over_active_tunnel() {
    let (base, _temp, server_task) = boot_local_unified_server().await;
    let client = reqwest::Client::new();

    let login: Value = client
        .post(format!("{base}/api/login/loginAsGuest"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest_jwt = login["body"]["accessToken"].as_str().expect("guest jwt");
    let jwt_parts: Vec<&str> = guest_jwt.split('.').collect();
    assert_eq!(
        jwt_parts.len(),
        3,
        "guest token must be 3-part JWT: {guest_jwt}"
    );
    let claims: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(jwt_parts[1]).unwrap()).unwrap();
    assert_eq!(claims["userName"], "guest");

    let refresh: Value = client
        .get(format!("{base}/api/login/refresh/guest"))
        .header("access-token", guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(refresh["responseStatusType"]["responseCode"], 0);
    assert!(refresh["body"]["accessToken"].as_str().is_some());

    for admin_path in [
        "/api/config/pseudonymize/status",
        "/api/config/isolation/status",
        "/api/config/retention",
        "/api/userGroup/list",
        "/api/appGrant/list?appId=travel-ota",
    ] {
        let g_resp = client
            .get(format!("{base}{admin_path}"))
            .header("access-token", guest_jwt)
            .send()
            .await
            .unwrap();
        if g_resp.status().is_success() {
            let doc: Value = g_resp.json().await.unwrap();
            assert_ne!(
                doc["responseStatusType"]["responseCode"], 0,
                "guest must be denied on {admin_path}: {doc}"
            );
        }

        let a_resp: Value = client
            .get(format!("{base}{admin_path}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            a_resp["responseStatusType"]["responseCode"], 0,
            "local unauthenticated admin must succeed on {admin_path}: {a_resp}"
        );
    }

    let unauth_my = client
        .get(format!("{base}/api/userGroup/my"))
        .send()
        .await
        .unwrap();
    if unauth_my.status().is_success() {
        let doc: Value = unauth_my.json().await.unwrap();
        assert_ne!(doc["responseStatusType"]["responseCode"], 0);
    }

    let guest_my: Value = client
        .get(format!("{base}/api/userGroup/my"))
        .header("access-token", guest_jwt)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(guest_my["responseStatusType"]["responseCode"], 0);

    let secret = "SUPER_SECRET_PASSWORD_99182";
    let bad_bind = client
        .post(format!("{base}/api/config/appDb/bind"))
        .header("content-type", "application/json")
        .body(format!(r#"{{"uri": "mongodb://admin:{secret}@host/db""#))
        .send()
        .await
        .unwrap();
    assert!(bad_bind.status().as_u16() < 500);
    let bad_bind_text = bad_bind.text().await.unwrap();
    assert!(
        !bad_bind_text.contains(secret),
        "appDb/bind leaked secret: {bad_bind_text}"
    );

    let now_ns = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let now_ms = (now_ns / 1_000_000) as i64;
    let trace_id = "abcdef0123456789abcdef0123456789";
    let req_b64 = STANDARD.encode(br#"{"fromCity":"LHR"}"#);
    let otlp_batch = json!({
        "resourceSpans": [{
            "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "travel-ota"}}]},
            "scopeSpans": [{
                "spans": [
                    {
                        "traceId": trace_id,
                        "spanId": "1111222233334444",
                        "name": "POST /api/flights/search",
                        "kind": 2,
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 10_000_000).to_string(),
                        "attributes": [
                            {"key": "sp_category_type", "value": {"stringValue": "Servlet"}},
                            {"key": "sp_operation_name", "value": {"stringValue": "/api/flights/search"}},
                            {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                            {"key": "sp_creation_time", "value": {"intValue": now_ms.to_string()}},
                            {"key": "sp_target_request_json", "value": {"stringValue": json!({
                                "body": req_b64,
                                "attributes": {"HttpMethod": "POST", "RequestPath": "/api/flights/search"}
                            }).to_string()}},
                            {"key": "sp_target_response_json", "value": {"stringValue": json!({
                                "body": r#"{"flight":"BA117","status":"OK"}"#,
                                "attributes": {"Status": 200}
                            }).to_string()}}
                        ]
                    },
                    {
                        "traceId": trace_id,
                        "spanId": "5555666677778888",
                        "parentSpanId": "1111222233334444",
                        "name": "POST /ndc/v21.3/airshopping",
                        "kind": 3,
                        "startTimeUnixNano": (now_ns + 2_000_000).to_string(),
                        "endTimeUnixNano": (now_ns + 8_000_000).to_string(),
                        "attributes": [
                            {"key": "sp_category_type", "value": {"stringValue": "HttpClient"}},
                            {"key": "sp_operation_name", "value": {"stringValue": "/ndc/v21.3/airshopping"}},
                            {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                            {"key": "sp_creation_time", "value": {"intValue": (now_ms + 2).to_string()}},
                            {"key": "sp_target_request_json", "value": {"stringValue": json!({
                                "body": STANDARD.encode(br#"{"ndc":"1"}"#)
                            }).to_string()}},
                            {"key": "sp_target_response_json", "value": {"stringValue": json!({
                                "body": r#"{"carrier":"BA"}"#
                            }).to_string()}}
                        ]
                    }
                ]
            }]
        }]
    });
    let ingest_resp = client
        .post(format!("{base}/v1/traces/recording"))
        .bearer_auth("local-test-recorder")
        .header("access-token", guest_jwt)
        .json(&otlp_batch)
        .send()
        .await
        .unwrap();
    assert_eq!(ingest_resp.status(), StatusCode::OK);

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(4);
    loop {
        let sql_resp: Value = client
            .post(format!("{base}/v1/query/sql"))
            .header("Authorization", "Bearer local-tenant-key")
            .json(&json!({
                "sql": format!("SELECT count(*) FROM traces WHERE trace_id = '{trace_id}'")
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let count = sql_resp["rows"][0][0].as_i64().unwrap_or(0);
        if count >= 2 || tokio::time::Instant::now() >= deadline {
            assert_eq!(
                count, 2,
                "expected Servlet + HttpClient spans in DuckLake: {sql_resp}"
            );
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }

    let ws_url = format!(
        "{}/api/ws/tunnel?app=travel-ota",
        base.replace("http://", "ws://")
    );
    let mut ws_req = ws_url.into_client_request().unwrap();
    ws_req.headers_mut().insert(
        "Authorization",
        format!("Bearer {guest_jwt}").parse().unwrap(),
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req)
        .await
        .expect("ws tunnel upgrade with Bearer guest_jwt");

    let base_for_tunnel = base.clone();
    let tunnel_worker = tokio::spawn(async move {
        if let Some(Ok(WsMessage::Text(txt))) = ws_stream.next().await {
            let req: Value = serde_json::from_str(&txt).unwrap();
            assert_eq!(
                req["body"], r#"{"fromCity":"LHR"}"#,
                "Servlet base64 request body must be decoded before replay dispatch: {req}"
            );
            let headers = req["headers"].as_object().unwrap();
            let tp = headers["traceparent"].as_str().unwrap();
            let tp_parts: Vec<&str> = tp.split('-').collect();
            assert_eq!(tp_parts.len(), 4);
            assert_eq!(tp_parts[1], trace_id);
            assert_eq!(tp_parts[2].len(), 16);
            assert!(tp_parts[2].chars().all(|c| c.is_ascii_hexdigit()));
            let rid = headers["sp-replay-id"].as_str().unwrap();

            let mock_client = reqwest::Client::new();
            let m_resp = mock_client
                .post(format!("{base_for_tunnel}/api/storage/record/query"))
                .header("content-type", "application/json")
                .header("x-sp-mock-strategy-code", "1")
                .json(&json!({
                    "categoryType": {"name": "HttpClient", "entryPoint": false, "skipComparison": false},
                    "traceId": trace_id,
                    "replayId": rid,
                    "operationName": "/ndc/v21.3/airshopping",
                    "targetRequest": {"body": STANDARD.encode(br#"{"ndc":"different-ts"}"#)}
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(m_resp.status(), StatusCode::OK);
            let m_decoded = decode_zstd_mocker_response(&m_resp.bytes().await.unwrap()).unwrap();
            assert_eq!(
                m_decoded.target_response.body.as_deref(),
                Some(r#"{"carrier":"BA"}"#)
            );

            // Reply using Go `sp tunnel` field `"status": 200` (not `statusCode`!)
            let reply = json!({
                "requestId": req["requestId"],
                "status": 200,
                "headers": {"Content-Type": "application/json"},
                "body": r#"{"flight":"BA117","status":"OK"}"#
            });
            ws_stream
                .send(WsMessage::Text(reply.to_string().into()))
                .await
                .unwrap();
        }
    });

    let since = (Utc::now() - ChronoDuration::minutes(2))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let create_plan: Value = client
        .post(format!("{base}/api/createPlan"))
        .header("access-token", guest_jwt)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "http://travel-ota:8081",
            "replayPlanType": 1,
            "caseSourceFrom": now_ms - 60_000,
            "caseSourceTo": now_ms + 60_000,
            "operationCaseInfoList": [{
                "operationName": "/api/flights/search",
                "replayIdList": [trace_id]
            }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_plan["result"], 1, "createPlan failed: {create_plan}");
    let plan_id = create_plan["data"]["replayPlanId"]
        .as_str()
        .expect("replayPlanId");

    tunnel_worker.await.unwrap();

    let stat: Value = client
        .post(format!("{base}/api/report/queryPlanStatistic"))
        .json(&json!({"appId": "travel-ota", "planId": plan_id}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stat["body"]["planStatistic"]["status"], 2);
    assert_eq!(stat["body"]["planStatistic"]["successCaseCount"], 1);

    let until = (Utc::now() + ChronoDuration::minutes(2))
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let backend_logs: Value = client
        .get(format!(
            "{base}/api/recorder/logs?trace_id={trace_id}&source=backend&since={since}&until={until}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        !backend_logs["rows"].as_array().unwrap().is_empty(),
        "expected correlated backend replay log in thelake: {backend_logs}"
    );

    server_task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn immediate_replay_and_view_wait_for_uncorrelated_trace_commit() {
    let (base, _temp, server_task) = boot_local_unified_server().await;
    let client = reqwest::Client::new();

    let now_ns = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let now_ms = (now_ns / 1_000_000) as i64;
    let trace_id = "99998888777766665555444433332222";
    let entry_span_id = "1111aaaa2222bbbb";
    let dep_span_id = "3333cccc4444dddd";

    let req_body = r#"{"fromCity":"SHA","toCity":"BJS"}"#;
    let resp_body = r#"{"flight":"MU5101","status":"OK"}"#;

    let otlp_batch = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "travel-ota"}}
                ]
            },
            "scopeSpans": [{
                "scope": {"name": "io.softprobe.agent"},
                "spans": [
                    {
                        "traceId": trace_id,
                        "spanId": entry_span_id,
                        "parentSpanId": "",
                        "name": "POST /api/flights/search",
                        "kind": 2,
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 25_000_000).to_string(),
                        "attributes": [
                            {"key": "sp_category_type", "value": {"stringValue": "Servlet"}},
                            {"key": "sp_operation_name", "value": {"stringValue": "/api/flights/search"}},
                            {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                            {"key": "sp_creation_time", "value": {"intValue": now_ms.to_string()}},
                            {"key": "sp_target_request_json", "value": {"stringValue": json!({
                                "body": STANDARD.encode(req_body.as_bytes()),
                                "attributes": {"HttpMethod": "POST", "RequestPath": "/api/flights/search"},
                                "type": "java.lang.String"
                            }).to_string()}},
                            {"key": "sp_target_response_json", "value": {"stringValue": json!({
                                "body": resp_body,
                                "attributes": {"Status": 200},
                                "type": "java.lang.String"
                            }).to_string()}}
                        ]
                    },
                    {
                        "traceId": trace_id,
                        "spanId": dep_span_id,
                        "parentSpanId": entry_span_id,
                        "name": "POST /ndc/v21.3/airshopping",
                        "kind": 3,
                        "startTimeUnixNano": (now_ns + 5_000_000).to_string(),
                        "endTimeUnixNano": (now_ns + 20_000_000).to_string(),
                        "attributes": [
                            {"key": "sp_category_type", "value": {"stringValue": "HttpClient"}},
                            {"key": "sp_operation_name", "value": {"stringValue": "/ndc/v21.3/airshopping"}},
                            {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                            {"key": "sp_creation_time", "value": {"intValue": (now_ms + 5).to_string()}},
                            {"key": "sp_target_request_json", "value": {"stringValue": json!({
                                "body": STANDARD.encode(br#"{"origin":"SHA","dest":"BJS"}"#),
                                "attributes": {"HttpMethod": "POST"},
                                "type": "java.lang.String"
                            }).to_string()}},
                            {"key": "sp_target_response_json", "value": {"stringValue": json!({
                                "body": r#"{"carrier":"MU"}"#,
                                "attributes": {"Status": 200},
                                "type": "java.lang.String"
                            }).to_string()}}
                        ]
                    }
                ]
            }]
        }]
    });

    let ingest_resp = client
        .post(format!("{base}/v1/traces/recording"))
        .bearer_auth("local-test-recorder")
        .json(&otlp_batch)
        .send()
        .await
        .unwrap();
    assert_eq!(ingest_resp.status(), StatusCode::OK);

    let login_res: Value = client
        .post(format!("{base}/api/login/loginAsGuest"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest_jwt = login_res["body"]["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    let ws_url = format!(
        "{}/api/ws/tunnel?app=travel-ota",
        base.replace("http://", "ws://")
    );
    let mut ws_req = ws_url.into_client_request().unwrap();
    ws_req.headers_mut().insert(
        "Authorization",
        format!("Bearer {guest_jwt}").parse().unwrap(),
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req)
        .await
        .expect("connect agent tunnel");

    let base_for_tunnel = base.clone();
    let tunnel_worker = tokio::spawn(async move {
        if let Some(Ok(WsMessage::Text(txt))) = ws_stream.next().await {
            let req: Value = serde_json::from_str(&txt).unwrap();
            assert_eq!(req["path"], "/api/flights/search");
            assert_eq!(req["body"], req_body);
            let headers = &req["headers"];
            let rid = headers["sp-replay-id"].as_str().unwrap();

            let mock_client = reqwest::Client::new();
            let m_resp = mock_client
                .post(format!("{base_for_tunnel}/api/storage/record/query"))
                .header("content-type", "application/json")
                .header("x-sp-mock-strategy-code", "1")
                .json(&json!({
                    "categoryType": {"name": "HttpClient", "entryPoint": false, "skipComparison": false},
                    "traceId": trace_id,
                    "replayId": rid,
                    "operationName": "/ndc/v21.3/airshopping",
                    "targetRequest": {"body": STANDARD.encode(br#"{"origin":"SHA","dest":"BJS"}"#)}
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(m_resp.status(), StatusCode::OK);
            let m_decoded = decode_zstd_mocker_response(&m_resp.bytes().await.unwrap()).unwrap();
            assert_eq!(
                m_decoded.target_response.body.as_deref(),
                Some(r#"{"carrier":"MU"}"#)
            );

            let reply = json!({
                "requestId": req["requestId"],
                "status": 200,
                "headers": {"Content-Type": "application/json"},
                "body": resp_body
            });
            ws_stream
                .send(WsMessage::Text(reply.to_string().into()))
                .await
                .unwrap();
        }
    });

    let create_plan: Value = client
        .post(format!("{base}/api/createPlan"))
        .header("access-token", &guest_jwt)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "http://travel-ota:8081",
            "replayPlanType": 1,
            "caseSourceFrom": now_ms - 60_000,
            "caseSourceTo": now_ms + 60_000,
            "operationCaseInfoList": [{
                "operationName": "/api/flights/search",
                "replayIdList": [entry_span_id]
            }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_plan["result"], 1, "createPlan failed: {create_plan}");
    let plan_id = create_plan["data"]["replayPlanId"]
        .as_str()
        .expect("replayPlanId");

    tunnel_worker.await.unwrap();

    let stat: Value = client
        .post(format!("{base}/api/report/queryPlanStatistic"))
        .json(&json!({"appId": "travel-ota", "planId": plan_id}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stat["body"]["planStatistic"]["status"], 2);
    assert_eq!(stat["body"]["planStatistic"]["successCaseCount"], 1);
    assert_eq!(stat["body"]["planStatistic"]["failCaseCount"], 0);

    server_task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn staggered_dependency_batch_after_entry_commit_is_awaited_by_fork_and_plan() {
    let (base, _temp, server_task) = boot_local_unified_server().await;
    let client = reqwest::Client::new();

    let now_ns = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let now_ms = (now_ns / 1_000_000) as i64;
    let trace_id = "aaaa1111222233334444555566667777";
    let entry_span_id = "e1e2e3e4e5e6e7e8";
    let dep_span_id = "d1d2d3d4d5d6d7d8";

    let req_body = r#"{"fromCity":"SIN","toCity":"NRT"}"#;
    let resp_body = r#"{"flight":"SQ638","status":"OK"}"#;

    let entry_batch = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "travel-ota"}}
                ]
            },
            "scopeSpans": [{
                "scope": {"name": "softprobe.obi"},
                "spans": [{
                    "traceId": trace_id,
                    "spanId": entry_span_id,
                    "parentSpanId": "",
                    "name": "POST /api/flights/search",
                    "kind": 2,
                    "startTimeUnixNano": now_ns.to_string(),
                    "endTimeUnixNano": (now_ns + 25_000_000).to_string(),
                    "attributes": [
                        {"key": "sp_category_type", "value": {"stringValue": "Servlet"}},
                        {"key": "sp_operation_name", "value": {"stringValue": "/api/flights/search"}},
                        {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                        {"key": "sp_creation_time", "value": {"intValue": now_ms.to_string()}},
                        {"key": "sp_target_request_json", "value": {"stringValue": json!({
                            "body": STANDARD.encode(req_body.as_bytes()),
                            "attributes": {"HttpMethod": "POST", "RequestPath": "/api/flights/search"},
                            "type": "java.lang.String"
                        }).to_string()}},
                        {"key": "sp_target_response_json", "value": {"stringValue": json!({
                            "body": resp_body,
                            "attributes": {"Status": 200},
                            "type": "java.lang.String"
                        }).to_string()}}
                    ]
                }]
            }]
        }]
    });

    let dep_batch = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "travel-ota"}}
                ]
            },
            "scopeSpans": [{
                "scope": {"name": "softprobe.obi"},
                "spans": [{
                    "traceId": trace_id,
                    "spanId": dep_span_id,
                    "parentSpanId": entry_span_id,
                    "name": "POST /ndc/v21.3/airshopping",
                    "kind": 3,
                    "startTimeUnixNano": (now_ns + 5_000_000).to_string(),
                    "endTimeUnixNano": (now_ns + 20_000_000).to_string(),
                    "attributes": [
                        {"key": "sp_category_type", "value": {"stringValue": "HttpClient"}},
                        {"key": "sp_operation_name", "value": {"stringValue": "/ndc/v21.3/airshopping"}},
                        {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                        {"key": "sp_creation_time", "value": {"intValue": (now_ms + 5).to_string()}},
                        {"key": "sp_target_request_json", "value": {"stringValue": json!({
                            "body": STANDARD.encode(br#"{"origin":"SIN","dest":"NRT"}"#),
                            "attributes": {"HttpMethod": "POST"},
                            "type": "java.lang.String"
                        }).to_string()}},
                        {"key": "sp_target_response_json", "value": {"stringValue": json!({
                            "body": r#"{"carrier":"SQ"}"#,
                            "attributes": {"Status": 200},
                            "type": "java.lang.String"
                        }).to_string()}}
                    ]
                }]
            }]
        }]
    });

    let ingest_entry = client
        .post(format!("{base}/v1/traces/recording"))
        .bearer_auth("local-test-recorder")
        .json(&entry_batch)
        .send()
        .await
        .unwrap();
    assert_eq!(ingest_entry.status(), StatusCode::OK);

    // Let Servlet expire from TraceCorrelator (2s hold) and commit alone to DuckLake.
    tokio::time::sleep(std::time::Duration::from_millis(2_300)).await;

    // Now send HttpClient in a separate OTLP request; it sits in TraceCorrelator for 2s while Servlet is already readable.
    let ingest_dep = client
        .post(format!("{base}/v1/traces/recording"))
        .bearer_auth("local-test-recorder")
        .json(&dep_batch)
        .send()
        .await
        .unwrap();
    assert_eq!(ingest_dep.status(), StatusCode::OK);

    let fork_resp = client
        .post(format!("{base}/api/test-cases/fork"))
        .json(&json!({
            "appId": "travel-ota",
            "fromRecordId": trace_id,
            "newCaseId": "tc-staggered-fork-1"
        }))
        .send()
        .await
        .unwrap();
    let fork_status = fork_resp.status();
    let fork_text = fork_resp.text().await.unwrap();
    assert_eq!(fork_status, StatusCode::OK, "fork failed: {fork_text}");
    let forked: Value = serde_json::from_str(&fork_text).unwrap();
    let deps = forked["arexSpec"]["dependencies"]
        .as_array()
        .expect("forked arexSpec.dependencies array");
    assert_eq!(
        deps.len(),
        1,
        "fork must wait for staggered HttpClient mocker to commit: {forked}"
    );
    assert_eq!(deps[0]["operationName"], "/ndc/v21.3/airshopping");

    let trace_id_2 = "bbbb1111222233334444555566667777";
    let entry_span_2 = "f1f2f3f4f5f6f7f8";
    let dep_span_2 = "c1c2c3c4c5c6c7c8";
    let now_ns_2 = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let now_ms_2 = (now_ns_2 / 1_000_000) as i64;
    let req_body_2 = r#"{"fromCity":"KIX","toCity":"HND"}"#;
    let resp_body_2 = r#"{"flight":"NH94","status":"OK"}"#;

    let entry_batch_2 = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "travel-ota"}}
                ]
            },
            "scopeSpans": [{
                "scope": {"name": "softprobe.obi"},
                "spans": [{
                    "traceId": trace_id_2,
                    "spanId": entry_span_2,
                    "parentSpanId": "",
                    "name": "POST /api/flights/search",
                    "kind": 2,
                    "startTimeUnixNano": now_ns_2.to_string(),
                    "endTimeUnixNano": (now_ns_2 + 25_000_000).to_string(),
                    "attributes": [
                        {"key": "sp_category_type", "value": {"stringValue": "Servlet"}},
                        {"key": "sp_operation_name", "value": {"stringValue": "/api/flights/search"}},
                        {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                        {"key": "sp_creation_time", "value": {"intValue": now_ms_2.to_string()}},
                        {"key": "sp_target_request_json", "value": {"stringValue": json!({
                            "body": STANDARD.encode(req_body_2.as_bytes()),
                            "attributes": {"HttpMethod": "POST", "RequestPath": "/api/flights/search"},
                            "type": "java.lang.String"
                        }).to_string()}},
                        {"key": "sp_target_response_json", "value": {"stringValue": json!({
                            "body": resp_body_2,
                            "attributes": {"Status": 200},
                            "type": "java.lang.String"
                        }).to_string()}}
                    ]
                }]
            }]
        }]
    });
    let dep_batch_2 = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    {"key": "service.name", "value": {"stringValue": "travel-ota"}}
                ]
            },
            "scopeSpans": [{
                "scope": {"name": "softprobe.obi"},
                "spans": [{
                    "traceId": trace_id_2,
                    "spanId": dep_span_2,
                    "parentSpanId": entry_span_2,
                    "name": "POST /ndc/v21.3/airshopping",
                    "kind": 3,
                    "startTimeUnixNano": (now_ns_2 + 5_000_000).to_string(),
                    "endTimeUnixNano": (now_ns_2 + 20_000_000).to_string(),
                    "attributes": [
                        {"key": "sp_category_type", "value": {"stringValue": "HttpClient"}},
                        {"key": "sp_operation_name", "value": {"stringValue": "/ndc/v21.3/airshopping"}},
                        {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                        {"key": "sp_creation_time", "value": {"intValue": (now_ms_2 + 5).to_string()}},
                        {"key": "sp_target_request_json", "value": {"stringValue": json!({
                            "body": STANDARD.encode(br#"{"origin":"KIX","dest":"HND"}"#),
                            "attributes": {"HttpMethod": "POST"},
                            "type": "java.lang.String"
                        }).to_string()}},
                        {"key": "sp_target_response_json", "value": {"stringValue": json!({
                            "body": r#"{"carrier":"NH"}"#,
                            "attributes": {"Status": 200},
                            "type": "java.lang.String"
                        }).to_string()}}
                    ]
                }]
            }]
        }]
    });

    assert_eq!(
        client
            .post(format!("{base}/v1/traces/recording"))
            .bearer_auth("local-test-recorder")
            .json(&entry_batch_2)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Let entry_span_2 commit alone past TraceCorrelator's 2s window while age < 3s settle window.
    tokio::time::sleep(std::time::Duration::from_millis(2_250)).await;

    let login_res: Value = client
        .post(format!("{base}/api/login/loginAsGuest"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest_jwt = login_res["body"]["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    let ws_url = format!(
        "{}/api/ws/tunnel?app=travel-ota",
        base.replace("http://", "ws://")
    );
    let mut ws_req = ws_url.into_client_request().unwrap();
    ws_req.headers_mut().insert(
        "Authorization",
        format!("Bearer {guest_jwt}").parse().unwrap(),
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req)
        .await
        .expect("connect agent tunnel");

    let base_for_tunnel = base.clone();
    let saw_dep_for_trace_2 = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let saw_dep_clone = saw_dep_for_trace_2.clone();
    let tunnel_worker = tokio::spawn(async move {
        let mock_client = reqwest::Client::new();
        while let Some(Ok(WsMessage::Text(txt))) = ws_stream.next().await {
            let req: Value = serde_json::from_str(&txt).unwrap();
            let tp = req["headers"]["traceparent"].as_str().unwrap_or("");
            let tid = tp.split('-').nth(1).unwrap_or("");
            let rid = req["headers"]["sp-replay-id"].as_str().unwrap();

            let (ndc_req, expected_carrier, reply_body) = if tid == trace_id_2 {
                (
                    br#"{"origin":"KIX","dest":"HND"}"#.as_slice(),
                    "NH",
                    resp_body_2,
                )
            } else {
                (
                    br#"{"origin":"SIN","dest":"NRT"}"#.as_slice(),
                    "SQ",
                    resp_body,
                )
            };

            let m_resp = mock_client
                .post(format!("{base_for_tunnel}/api/storage/record/query"))
                .header("content-type", "application/json")
                .header("x-sp-mock-strategy-code", "1")
                .json(&json!({
                    "categoryType": {"name": "HttpClient", "entryPoint": false, "skipComparison": false},
                    "traceId": tid,
                    "replayId": rid,
                    "operationName": "/ndc/v21.3/airshopping",
                    "targetRequest": {"body": STANDARD.encode(ndc_req)}
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(m_resp.status(), StatusCode::OK);
            let m_decoded = decode_zstd_mocker_response(&m_resp.bytes().await.unwrap()).unwrap();
            assert_eq!(
                m_decoded.target_response.body.as_deref(),
                Some(format!(r#"{{"carrier":"{expected_carrier}"}}"#).as_str()),
                "missing staggered HttpClient mock for {tid}"
            );
            if tid == trace_id_2 {
                saw_dep_clone.store(true, std::sync::atomic::Ordering::SeqCst);
            }

            let reply = json!({
                "requestId": req["requestId"],
                "status": 200,
                "headers": {"Content-Type": "application/json"},
                "body": reply_body
            });
            ws_stream
                .send(WsMessage::Text(reply.to_string().into()))
                .await
                .unwrap();
        }
    });

    let delayed_client = client.clone();
    let delayed_base = base.clone();
    let dep_sender = tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let r = delayed_client
            .post(format!("{delayed_base}/v1/traces/recording"))
            .bearer_auth("local-test-recorder")
            .json(&dep_batch_2)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
    });

    let create_plan: Value = client
        .post(format!("{base}/api/createPlan"))
        .header("access-token", &guest_jwt)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "http://travel-ota:8081",
            "replayPlanType": 0,
            "caseSourceFrom": now_ms_2 - 60_000,
            "caseSourceTo": now_ms_2 + 60_000,
            "operationCaseInfoList": []
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    dep_sender.await.unwrap();
    assert_eq!(create_plan["result"], 1, "createPlan failed: {create_plan}");
    let plan_id = create_plan["data"]["replayPlanId"]
        .as_str()
        .expect("replayPlanId");

    let stat: Value = client
        .post(format!("{base}/api/report/queryPlanStatistic"))
        .json(&json!({"appId": "travel-ota", "planId": plan_id}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stat["body"]["planStatistic"]["status"], 2);
    assert_eq!(
        stat["body"]["planStatistic"]["failCaseCount"], 0,
        "unexpected failure: {stat}"
    );
    assert!(
        stat["body"]["planStatistic"]["successCaseCount"]
            .as_i64()
            .unwrap_or(0)
            >= 1
    );
    assert!(
        saw_dep_for_trace_2.load(std::sync::atomic::Ordering::SeqCst),
        "plan replay must have replayed trace_id_2 with its staggered HttpClient mock"
    );

    tunnel_worker.abort();
    server_task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn create_plan_preserves_selected_older_trace_ids_when_newer_cases_exceed_limit() {
    let (base, _temp, server_task) = boot_local_unified_server().await;
    let client = reqwest::Client::new();

    let login_res: Value = client
        .post(format!("{base}/api/login/loginAsGuest"))
        .json(&json!({}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let guest_jwt = login_res["body"]["accessToken"]
        .as_str()
        .unwrap()
        .to_string();

    let now_ns = Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let older_traces = [
        (
            "aaaa1111222233334444555566660001",
            "/api/flights/book",
            now_ns - 20_000_000_000,
        ),
        (
            "aaaa1111222233334444555566660002",
            "/api/flights/pay",
            now_ns - 19_000_000_000,
        ),
    ];
    let newer_traces = [
        (
            "bbbb1111222233334444555566660003",
            "/api/flights/search",
            now_ns - 3_000_000_000,
        ),
        (
            "bbbb1111222233334444555566660004",
            "/api/flights/search",
            now_ns - 2_000_000_000,
        ),
        (
            "bbbb1111222233334444555566660005",
            "/api/flights/search",
            now_ns - 1_000_000_000,
        ),
    ];

    for (idx, (tid, op, ts_ns)) in older_traces.iter().chain(newer_traces.iter()).enumerate() {
        let ts_ms = (ts_ns / 1_000_000) as i64;
        let span_id = format!("cafe00000000000{}", idx + 1);
        let batch = json!({
            "resourceSpans": [{
                "resource": {
                    "attributes": [
                        {"key": "service.name", "value": {"stringValue": "travel-ota"}}
                    ]
                },
                "scopeSpans": [{
                    "scope": {"name": "softprobe.obi"},
                    "spans": [{
                        "traceId": tid,
                        "spanId": span_id,
                        "parentSpanId": "",
                        "name": format!("POST {op}"),
                        "kind": 2,
                        "startTimeUnixNano": ts_ns.to_string(),
                        "endTimeUnixNano": (ts_ns + 10_000_000).to_string(),
                        "attributes": [
                            {"key": "sp_category_type", "value": {"stringValue": "Servlet"}},
                            {"key": "sp_operation_name", "value": {"stringValue": op}},
                            {"key": "sp_app_id", "value": {"stringValue": "travel-ota"}},
                            {"key": "sp_creation_time", "value": {"intValue": ts_ms.to_string()}},
                            {"key": "sp_target_request_json", "value": {"stringValue": json!({
                                "body": STANDARD.encode(br#"{"ok":true}"#),
                                "attributes": {"HttpMethod": "POST", "RequestPath": op},
                                "type": "java.lang.String"
                            }).to_string()}},
                            {"key": "sp_target_response_json", "value": {"stringValue": json!({
                                "body": r#"{"status":"OK"}"#,
                                "attributes": {"Status": 200},
                                "type": "java.lang.String"
                            }).to_string()}}
                        ]
                    }]
                }]
            }]
        });
        assert_eq!(
            client
                .post(format!("{base}/v1/traces/recording"))
                .bearer_auth("local-test-recorder")
                .json(&batch)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
    }

    let ws_url = format!(
        "{}/api/ws/tunnel?app=travel-ota",
        base.replace("http://", "ws://")
    );
    let mut ws_req = ws_url.into_client_request().unwrap();
    ws_req.headers_mut().insert(
        "Authorization",
        format!("Bearer {guest_jwt}").parse().unwrap(),
    );
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req)
        .await
        .expect("connect agent tunnel");
    let tunnel_worker = tokio::spawn(async move {
        let mut replied = 0usize;
        while let Some(Ok(WsMessage::Text(txt))) = ws_stream.next().await {
            let req: Value = serde_json::from_str(&txt).unwrap();
            let reply = json!({
                "requestId": req["requestId"],
                "status": 200,
                "headers": {"Content-Type": "application/json"},
                "body": r#"{"status":"OK"}"#
            });
            ws_stream
                .send(WsMessage::Text(reply.to_string().into()))
                .await
                .unwrap();
            replied += 1;
            if replied >= 2 {
                break;
            }
        }
    });

    let from_ms = ((now_ns - 30_000_000_000) / 1_000_000) as i64;
    let to_ms = ((now_ns + 60_000_000_000) / 1_000_000) as i64;
    let create_plan: Value = client
        .post(format!("{base}/api/createPlan"))
        .header("access-token", &guest_jwt)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "http://travel-ota:8081",
            "replayPlanType": 1,
            "caseSourceFrom": from_ms,
            "caseSourceTo": to_ms,
            "caseCountLimit": 2,
            "operationCaseInfoList": [
                {
                    "operationName": "/api/flights/book",
                    "replayIdList": [older_traces[0].0]
                },
                {
                    "operationName": "/api/flights/pay",
                    "replayIdList": [older_traces[1].0]
                }
            ]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_plan["result"], 1, "createPlan failed: {create_plan}");
    assert_eq!(
        create_plan["data"]["totalCaseCount"], 2,
        "explicit trace selection must not be truncated by newer cases: {create_plan}"
    );
    let plan_id = create_plan["data"]["replayPlanId"]
        .as_str()
        .expect("replayPlanId");

    tunnel_worker.await.unwrap();

    let stat: Value = client
        .post(format!("{base}/api/report/queryPlanStatistic"))
        .json(&json!({"appId": "travel-ota", "planId": plan_id}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stat["body"]["planStatistic"]["totalCaseCount"], 2);
    assert_eq!(stat["body"]["planStatistic"]["successCaseCount"], 2);

    server_task.abort();
}

const RECORDING_TRACE: &str = "43212222333344445555666677778888";

fn recording_entry(span_id: &str, segment: &str, payload: Value) -> Value {
    let now = Utc::now().timestamp_nanos_opt().unwrap();
    json!({"resourceSpans": [{
        "resource":{"attributes":[{"key":"service.name","value":{"stringValue":"orders"}}]},
        "scopeSpans":[{"spans":[{
            "traceId": RECORDING_TRACE, "spanId":span_id, "name":"POST /orders", "kind":2,
            "startTimeUnixNano":now.to_string(), "endTimeUnixNano":(now+500_000).to_string(),
            "attributes":[
                {"key":"sp_category_type","value":{"stringValue":"Servlet"}},
                {"key":"sp_segment_id","value":{"stringValue":segment}},
                {"key":"sp_target_request_json","value":{"stringValue":json!({"body":STANDARD.encode(payload.to_string())}).to_string()}},
                {"key":"sp_target_response_json","value":{"stringValue":json!({"body":payload.to_string()}).to_string()}}
            ]
        }]}]
    }]})
}

async fn ingest_entry(base: &str, batch: &Value) -> StatusCode {
    reqwest::Client::new()
        .post(format!("{base}/v1/traces/recording"))
        .bearer_auth("local-test-recorder")
        .json(batch)
        .send()
        .await
        .unwrap()
        .status()
}

async fn enable_dedup(repo: &ArexRepository) {
    repo.upsert_control_config(
        DEFAULT_LOCAL_WORKSPACE_UUID.parse().unwrap(),
        "recording_fallback:orders",
        "recording_fallback",
        Some("orders"),
        None,
        &json!({"extras":{"sp.dedup.enabled":true}}),
    )
    .await
    .unwrap();
}

async fn published(repo: &ArexRepository) -> (i64, i64, i64) {
    sqlx::query_as("SELECT (SELECT count(*) FROM rolling_case_index), (SELECT count(*) FROM pinned_mocker), (SELECT count(*) FROM control_config WHERE kind='dedup_scene')")
        .fetch_one(repo.pool()).await.unwrap()
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn invalid_case_acknowledges_only_committed_recording_changes() {
    let (base, _temp, task, repo) = boot_recording_server().await;
    enable_dedup(&repo).await;
    let first = recording_entry("aaaa1111bbbb2222", "one", json!({"id":1}));
    assert_eq!(ingest_entry(&base, &first).await, StatusCode::OK);
    let client = reqwest::Client::new();
    let invalidate = |body: Value| {
        client
            .post(format!("{base}/api/storage/record/invalidCase"))
            .bearer_auth("local-test-recorder")
            .json(&body)
            .send()
    };
    assert_eq!(
        invalidate(json!({"appId":"orders"}))
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    let body = json!({"appId":"orders","traceId":RECORDING_TRACE});
    sqlx::query("ALTER TABLE invalid_recording RENAME TO offline_recording")
        .execute(repo.pool())
        .await
        .unwrap();
    let failed = invalidate(body.clone()).await.unwrap();
    assert_eq!(failed.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        failed.json::<Value>().await.unwrap()["responseStatusType"]["responseCode"],
        2
    );
    sqlx::query("ALTER TABLE offline_recording RENAME TO invalid_recording")
        .execute(repo.pool())
        .await
        .unwrap();
    assert_eq!(published(&repo).await, (1, 1, 1));
    assert_eq!(invalidate(body).await.unwrap().status(), StatusCode::OK);
    assert_eq!(published(&repo).await, (0, 0, 0));
    task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn invalidation_removes_only_the_selected_recording_and_blocks_late_entries() {
    let (base, _temp, task, repo) = boot_recording_server().await;
    enable_dedup(&repo).await;
    let first = recording_entry("aaaa1111bbbb2222", "one", json!({"id":1}));
    let second = recording_entry("aaaa1111bbbb2223", "two", json!({"id":2}));
    for entry in [&first, &second] {
        assert_eq!(ingest_entry(&base, entry).await, StatusCode::OK);
    }
    assert_eq!(published(&repo).await, (2, 2, 2));
    for (route, segment, expected) in [
        ("invalidIncompleteRecord", Some("one"), 1),
        ("invalidCase", None, 0),
    ] {
        let r: Value = reqwest::Client::new()
            .post(format!("{base}/api/storage/record/{route}"))
            .json(&json!({"appId":"orders","traceId":RECORDING_TRACE,"segmentId":segment}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r["responseStatusType"]["responseCode"], 0, "{r}");
        for entry in [&first, &second] {
            assert_eq!(ingest_entry(&base, entry).await, StatusCode::OK);
        }
        assert_eq!(published(&repo).await, (expected, expected, expected));
    }
    task.abort();
    repo.pool().close().await;
    let (base, _after_restart, task, repo) = boot_recording_schema(repo.schema()).await;
    assert_eq!(ingest_entry(&base, &first).await, StatusCode::OK);
    assert_eq!(published(&repo).await, (0, 0, 0));
    for provider in ["Rolling", "Dedup"] {
        let query: Value = reqwest::Client::new()
            .post(format!("{base}/api/storage/replay/query/replayCase"))
            .json(&json!({"appId":"orders","sourceProvider":provider,
                "category":{"name":"Servlet","entryPoint":true}}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(query["body"]["totalCount"], 0, "{query}");
    }
    sqlx::query("ALTER TABLE invalid_recording RENAME TO unavailable")
        .execute(repo.pool())
        .await
        .unwrap();
    assert_eq!(
        ingest_entry(&base, &first).await,
        StatusCode::SERVICE_UNAVAILABLE
    );
    task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn recording_retries_after_either_persistence_failure_without_partial_publication() {
    let (base, _temp, task, repo) = boot_recording_server().await;
    enable_dedup(&repo).await;
    let mut entry = recording_entry("aaaa1111bbbb2222", "one", json!({"id":1}));
    let spans = entry["resourceSpans"][0]["scopeSpans"][0]["spans"]
        .as_array_mut()
        .unwrap();
    let mut dep = spans[0].clone();
    dep["kind"] = json!(3);
    dep["name"] = json!("POST /reserve");
    dep["parentSpanId"] = json!("aaaa1111bbbb2222");
    dep["spanId"] = json!("cccc1111dddd3333");
    dep["attributes"][0]["value"]["stringValue"] = json!("HttpClient");
    spans.push(dep.clone());
    dep["spanId"] = json!("cccc1111dddd4444");
    spans.push(dep);
    for table in ["pinned_mocker", "rolling_case_index"] {
        sqlx::query(&format!(
            "ALTER TABLE {table} ADD CONSTRAINT offline CHECK (false)"
        ))
        .execute(repo.pool())
        .await
        .unwrap();
        assert_eq!(
            ingest_entry(&base, &entry).await,
            StatusCode::SERVICE_UNAVAILABLE,
            "{table}"
        );
        assert_eq!(published(&repo).await, (0, 0, 0));
        sqlx::query(&format!("ALTER TABLE {table} DROP CONSTRAINT offline"))
            .execute(repo.pool())
            .await
            .unwrap();
    }
    for _ in 0..2 {
        assert_eq!(ingest_entry(&base, &entry).await, StatusCode::OK);
        assert_eq!(published(&repo).await, (1, 1, 1));
    }
    let overview: Value = reqwest::Client::new()
        .post(format!("{base}/api/storage/record/overview"))
        .json(&json!({"traceId":RECORDING_TRACE,"appId":"orders"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(overview["body"]["totalCalls"], 3, "{overview}");
    assert!(overview["body"]["categories"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["category"] == "HttpClient" && v["calls"] == 2));
    task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn recording_policy_protects_both_the_lake_and_replay_before_ack() {
    let (base, _temp, task, repo) = boot_recording_server().await;
    enable_dedup(&repo).await;
    let client = reqwest::Client::new();
    for (route, policy) in [
        (
            "sensitive-policies/policies",
            json!({
                "selector":{"appId":"orders"},
                "spec":{"fieldNameRules":[{"fieldNames":["ticket"],"action":"PSEUDONYMIZE"}],
                    "regexRules":[{"pattern":"token-[0-9]+","replacement":"[MASKED]"}]}
            }),
        ),
        ("config/pseudonymize/enable", json!({})),
    ] {
        let result: Value = client
            .post(format!("{base}/api/{route}"))
            .json(&policy)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(result["responseStatusType"]["responseCode"], 0, "{result}");
    }
    for (route, body) in [
        (
            "config/other/modify/UPDATE",
            json!({"appId":"orders","id":"sys:pseudonymize","enabled":false}),
        ),
        (
            "system/config/save",
            json!({"key":"pseudonymize","enabled":false}),
        ),
    ] {
        let reply: Value = client
            .post(format!("{base}/api/{route}"))
            .json(&body)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_ne!(reply["responseStatusType"]["responseCode"], 0);
    }
    let body = json!({"ticket":"sensitive-booking","password":"raw-password","notes":"token-1234","stable":7});
    let entry = recording_entry("bbbb1111bbbb2222", "one", body.clone());
    assert_eq!(ingest_entry(&base, &entry).await, StatusCode::OK);
    let pin: Value = sqlx::query_scalar("SELECT payload FROM pinned_mocker")
        .fetch_one(repo.pool())
        .await
        .unwrap();
    let request: Value = serde_json::from_slice(
        &STANDARD
            .decode(pin["targetRequest"]["body"].as_str().unwrap())
            .unwrap(),
    )
    .unwrap();
    let response: Value =
        serde_json::from_str(pin["targetResponse"]["body"].as_str().unwrap()).unwrap();
    assert_eq!(request, response);
    assert_ne!(request["ticket"], body["ticket"]);
    assert_eq!(request["password"], "[REDACTED]");
    assert_eq!(request["notes"], "[MASKED]");
    assert_eq!(request["stable"], 7);
    let start = std::time::Instant::now();
    let raw = loop {
        let sql = format!("SELECT http_request_body, http_response_body FROM traces WHERE trace_id = '{RECORDING_TRACE}'");
        let query: Value = client
            .post(format!("{base}/v1/query/sql"))
            .bearer_auth("local-tenant-key")
            .json(&json!({"sql":sql}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let rows = query["rows"].as_array().expect("stored trace");
        if !rows.is_empty() {
            assert_eq!(rows.len(), 1);
            break rows[0].to_string();
        }
        assert!(
            start.elapsed() < std::time::Duration::from_secs(20),
            "TheLake never returned the recording"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    };
    assert!(raw.contains(request["ticket"].as_str().unwrap()));
    for cleartext in [
        "sensitive-booking",
        "raw-password",
        "token-1234",
        &STANDARD.encode(body.to_string()),
    ] {
        assert!(!raw.contains(cleartext));
    }
    let persisted: String =
        sqlx::query_scalar("SELECT row_to_json(r)::text FROM rolling_case_index r")
            .fetch_one(repo.pool())
            .await
            .unwrap();
    assert!(!persisted.contains("sensitive-booking"));
    sqlx::query("DELETE FROM recording_pseudonym_key")
        .execute(repo.pool())
        .await
        .unwrap();
    let new = recording_entry(
        "bbbb1111bbbb3333",
        "two",
        json!({"ticket":"clear-once-disabled"}),
    );
    let rejected = client
        .post(format!("{base}/v1/traces/recording"))
        .bearer_auth("local-test-recorder")
        .json(&new)
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(!rejected
        .text()
        .await
        .unwrap()
        .contains("clear-once-disabled"));
    assert_eq!(published(&repo).await, (1, 1, 1));
    let disable: Value = client
        .post(format!("{base}/api/config/pseudonymize/disable"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(disable["body"]["enabled"], false);
    assert_eq!(ingest_entry(&base, &new).await, StatusCode::OK);
    let after: Value =
        sqlx::query_scalar("SELECT payload FROM pinned_mocker WHERE span_id='bbbb1111bbbb3333'")
            .fetch_one(repo.pool())
            .await
            .unwrap();
    assert!(after["targetResponse"]["body"]
        .as_str()
        .unwrap()
        .contains("clear-once-disabled"));
    task.abort();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn source_upload_keeps_verified_bytes_and_reports_missing_content() {
    use flate2::{write::GzEncoder, Compression};
    use softprobe_server::crypto::sha256_hex;
    use std::io::Write;
    fn gzip(b: &[u8]) -> Vec<u8> {
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(b).unwrap();
        enc.finish().unwrap()
    }
    fn batch(hash: &str, data: &[u8]) -> Vec<u8> {
        let mut raw = Vec::from((hash.len() as u16).to_be_bytes());
        raw.extend(hash.as_bytes());
        raw.extend((data.len() as u32).to_be_bytes());
        raw.extend(data);
        raw.extend([0, 0]);
        gzip(&raw)
    }
    let (base, _temp, task, repo) = boot_recording_server().await;
    let client = reqwest::Client::new();
    let upload = async |path: &str, body: Vec<u8>| -> Value {
        client
            .post(format!("{base}/api/storage/code/{path}"))
            .bearer_auth("local-test-recorder")
            .body(body)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap()
    };
    let class = b"\xca\xfe\xba\xbe\x00\x00\x00\x3d";
    let text = b"feature.enabled=true";
    let ch = sha256_hex(class);
    let th = sha256_hex(text);
    let c = format!("app\tOrder.class\t{}\t{ch}", class.len());
    let r = format!(
        "R\t(config)/orders\tsettings.properties\t{}\t{th}",
        text.len()
    );
    let version = sha256_hex(
        format!("classes {}\n{r}\n", sha256_hex(format!("{c}\n").as_bytes())).as_bytes(),
    );
    let manifest=gzip(format!("#code/1\nC\t{c}\n{r}\nX\tresource-content\ttext\t(config)/orders!settings.properties\n").as_bytes());
    let sha = sha256_hex(&manifest);
    let endpoint =
        format!("manifest?appId=orders&uploadId=abc&partTotal=2&sha256={sha}&partIndex=");
    let part = upload(&format!("{endpoint}0"), manifest[..8].to_vec()).await;
    assert_eq!(part["body"]["state"], "PART_RECEIVED", "{part}");
    let full = upload(&format!("{endpoint}1"), manifest[8..].to_vec()).await;
    assert_eq!(full["body"]["codeVersion"], version, "{full}");
    let missing = full["body"]["missing"].as_array().unwrap();
    assert_eq!(missing.len(), 2);
    assert!(missing.contains(&json!(&ch[..16])));
    assert!(missing.contains(&json!(&th[..16])));
    let seal = format!("seal?appId=orders&codeVersion={version}");
    assert_eq!(upload(&seal, vec![]).await["body"]["state"], "UPLOADING");
    let invalid = upload("blobs?appId=orders", batch(&th, class)).await;
    assert_ne!(invalid["responseStatusType"]["responseCode"], 0);
    sqlx::query("ALTER TABLE code_content ADD CONSTRAINT offline CHECK (false)")
        .execute(repo.pool())
        .await
        .unwrap();
    let failed = upload("blobs?appId=orders", batch(&ch, class)).await;
    assert_ne!(failed["responseStatusType"]["responseCode"], 0);
    assert_eq!(
        upload(&format!("{seal}&finished=true"), vec![]).await["body"]["state"],
        "INCOMPLETE"
    );
    sqlx::query("ALTER TABLE code_content DROP CONSTRAINT offline")
        .execute(repo.pool())
        .await
        .unwrap();
    for expected in [1, 0] {
        let saved = upload("blobs?appId=orders", batch(&ch, class)).await;
        assert_eq!(saved["body"]["stored"], expected, "{saved}");
    }
    assert_eq!(upload(&seal, vec![]).await["body"]["missing"], 1);
    let path = format!("texts?appId=orders&codeVersion={version}");
    for patterns in [json!(["*.properties"]), json!([])] {
        let reply: Value = client
            .post(format!("{base}/api/storage/code/settings"))
            .json(&json!({"appId":"orders","config":{"enabled":true,"digestOnly":patterns}}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(reply["responseStatusType"]["responseCode"], 0);
        if patterns != json!([]) {
            let rejected = upload(&path, batch(&th, text)).await;
            assert_ne!(rejected["responseStatusType"]["responseCode"], 0);
        }
    }
    let saved = upload(&path, batch(&th, text)).await;
    assert_eq!(saved["body"]["stored"], 1, "{saved}");
    let done = upload(&seal, vec![]).await;
    assert_eq!(done["body"]["state"], "SEALED");
    task.abort();
    repo.pool().close().await;
    let (base, _after_restart, task, repo) = boot_recording_schema(repo.schema()).await;
    let restored: Value = client
        .get(format!(
            "{base}/api/storage/code/version?appId=orders&version={version}"
        ))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(restored["body"]["state"], "SEALED");
    let stored: Vec<u8> =
        sqlx::query_scalar("SELECT manifest FROM code_manifest WHERE service_name='orders'")
            .fetch_one(repo.pool())
            .await
            .unwrap();
    assert_eq!(stored, manifest);
    for (sha, want) in [(&ch, class.as_slice()), (&th, text.as_slice())] {
        let data: Vec<u8> = sqlx::query_scalar(
            "SELECT content FROM code_content WHERE service_name='orders' AND sha256=$1",
        )
        .bind(sha)
        .fetch_one(repo.pool())
        .await
        .unwrap();
        assert_eq!(data, want);
    }
    task.abort();
}

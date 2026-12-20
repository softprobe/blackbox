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
    //     with >1 MiB raw encoded Event Target -> 200 and lossless persistence!
    let large_target = "R".repeat(1_100_000);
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
                        { "key": "http.request.method", "value": { "stringValue": "POST" } },
                        { "key": "url.path", "value": { "stringValue": "/orders/big-recording" } }
                    ],
                    "events": [{
                        "timeUnixNano": "1734681600001000000",
                        "name": "http.request",
                        "attributes": [
                            { "key": "http.request.body", "value": { "stringValue": large_target } }
                        ]
                    }]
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

    // 3. Observation `/v1/traces` rejects sp.rec.* and sp.internal.* with HTTP 400
    let forbidden_obs = json!({
        "resourceSpans": [{
            "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "bad-obs" } }] },
            "scopeSpans": [{
                "spans": [{
                    "traceId": "99999999999999999999999999999999",
                    "spanId": "8888888888888888",
                    "name": "GET /forbidden",
                    "startTimeUnixNano": "1734681600000000000",
                    "endTimeUnixNano": "1734681600010000000",
                    "attributes": [
                        { "key": "sp.rec.category", "value": { "stringValue": "Servlet" } }
                    ]
                }]
            }]
        }]
    });
    let forbidden_resp = client
        .post(format!("{base}/v1/traces"))
        .json(&forbidden_obs)
        .send()
        .await
        .unwrap();
    assert_eq!(forbidden_resp.status(), StatusCode::BAD_REQUEST);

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
    let rec_events_str = rec_row["events"].as_str().unwrap_or("");
    assert!(
        rec_events_str.contains(&"R".repeat(1_050_000)),
        "AuthorizedRecording >1 MiB raw Target bytes must survive losslessly"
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

    // Clean up server task and schema references.
    drop(thelake_state);
    server_task.abort();
}

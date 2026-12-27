use reqwest::StatusCode;
use serde_json::{json, Value};
use softprobe_runtime::config::Config;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::{ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use softprobe_server::cel_eval::CelAssertionSpec;
use softprobe_server::crypto::sign_jwt_hs256;
use softprobe_server::domain::{
    DiffStatus, EntryCapture, ReplayItemStatus, ServiceName, TestCase, TestCasePayload,
    TestCaseSource, WorkspaceId,
};
use softprobe_server::gateway::{GatewayConfig, GatewayRepository, GatewayState};
use softprobe_server::mocker::{
    decode_zstd_mocker_response, encode_zstd_json, CategoryType, ReplaySessionStore, SpMocker,
};
use softprobe_server::replay::{
    default_replay_http_client, execute_portable_cases, PortableReplayCaseInput,
    PortableReplayRequest,
};
use softprobe_server::replay_store::ReplayCaseDocument;
use softprobe_server::roles::ServerRoleSet;
use softprobe_server::routes::create_unified_app_with_gateway_and_roles;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

struct ChildGuard(Option<Child>);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn free_tcp_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().unwrap().port()
}

fn link_cached_duckdb_extensions(home_dir: &Path) {
    if let Ok(real_home) = std::env::var("HOME") {
        let src = PathBuf::from(real_home).join(".duckdb");
        let dst = home_dir.join(".duckdb");
        if src.is_dir() && !dst.exists() {
            #[cfg(unix)]
            let _ = std::os::unix::fs::symlink(&src, &dst);
        }
    }
}

fn scrubbed_cli_command(bin: &Path, home_dir: &Path) -> Command {
    link_cached_duckdb_extensions(home_dir);
    let mut cmd = Command::new(bin);
    cmd.env("HOME", home_dir);
    for key in [
        "DATABASE_URL",
        "AREX_DATABASE_URL",
        "WORKSPACE_DATABASE_URL",
        "THELAKE_PG_DSN",
        "THELAKE_METADATA_SCHEMA",
        "DUCKLAKE_METADATA_PATH",
        "SUPABASE_JWT_SECRET",
        "SUPABASE_URL",
        "AUTH_MODE",
        "ASSERTION_HMAC_SECRET",
        "INGESTION_KEY_ENCRYPTION_KEY",
        "http_proxy",
        "https_proxy",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "all_proxy",
    ] {
        cmd.env_remove(key);
    }
    cmd
}

fn resolve_ducklake_extension_for_test() -> PathBuf {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dist = manifest_dir.join("../thelake/dist/ducklake.duckdb_extension");
    if dist.is_file() {
        return dist;
    }
    let target =
        manifest_dir.join("../thelake/target/ducklake-extension/ducklake.duckdb_extension");
    if target.is_file() {
        return target;
    }
    panic!("ducklake.duckdb_extension missing in thelake/dist or thelake/target");
}

#[derive(Clone)]
struct MockTargetState {
    fail_mode: Arc<AtomicBool>,
    mocker_url: Arc<RwLock<Option<String>>>,
    http: reqwest::Client,
}

async fn orders_handler(
    axum::extract::State(st): axum::extract::State<MockTargetState>,
    headers: axum::http::HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> (axum::http::StatusCode, axum::Json<Value>) {
    let replay_id = headers
        .get("sp-replay-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let mut payment_status = "live-charged".to_string();

    let mock_base_opt = st.mocker_url.read().unwrap().clone();
    if let (Some(rid), Some(mock_base)) = (replay_id, mock_base_opt) {
        assert!(rid.len() == 16 && rid.bytes().all(|b| b.is_ascii_hexdigit()));
        let mut req_mocker = SpMocker {
            category_type: CategoryType {
                name: "HttpClient".to_string(),
                entry_point: false,
                skip_comparison: false,
            },
            replay_id: Some(rid),
            trace_id: headers["traceparent"]
                .to_str()
                .unwrap()
                .split('-')
                .nth(1)
                .unwrap()
                .to_owned(),
            app_id: Some("orders-api".to_string()),
            operation_name: "POST https://payments.internal/charge".to_string(),
            target_request: softprobe_server::domain::TargetPayload {
                body: Some(r#"{"amount":42}"#.to_string()),
                attributes: BTreeMap::new(),
                payload_type: Some("java.lang.String".to_string()),
            },
            ..Default::default()
        };
        let check_release = headers.contains_key("x-check-release");
        if check_release {
            assert_eq!(headers["baggage"], "vendor=kept");
            for removed in [
                "sp-ignore-dependencies",
                "x-sp-exclusion-operations",
                "x-sp-inclusion-operations",
            ] {
                assert!(!headers.contains_key(removed));
            }
            req_mocker
                .target_request
                .attributes
                .insert("spCallId".to_owned(), json!("payment-1"));
            req_mocker
                .target_request
                .attributes
                .insert("spRealCallAware".to_owned(), json!("1"));
            let probe = zstd_post(
                &st.http,
                &mock_base,
                "/api/storage/record/mockDecision",
                &json!(req_mocker),
            )
            .await;
            assert_eq!(probe["shouldMock"], false);
            let preload = zstd_post(&st.http,&mock_base,"/api/storage/record/queryMockers",&json!({
                "traceId":req_mocker.trace_id,"replayId":req_mocker.replay_id,"appId":req_mocker.app_id,
                "categoryTypes":["HttpClient"], "spRealCallAware":"1"
            })).await;
            assert_eq!(preload, json!([]));
        }
        let compressed = encode_zstd_json(&req_mocker).expect("encode SpMocker");
        let resp = st
            .http
            .post(format!("{mock_base}/api/storage/record/query"))
            .header("content-type", "application/octet-stream")
            .body(compressed)
            .send()
            .await
            .expect("call mocker");
        assert_eq!(resp.status(), StatusCode::OK);
        let bytes = resp.bytes().await.expect("mocker bytes");
        let reply = decode_zstd_mocker_response(&bytes).expect("decode SpMocker reply");
        if check_release {
            assert_eq!(reply.target_response.attributes["skipMock"], true);
            let mut report = req_mocker;
            report.id = Some(
                reply.target_response.attributes["spRealCallId"]
                    .as_str()
                    .unwrap()
                    .to_string(),
            );
            report.target_request = Default::default();
            report.target_response.body = Some(r#"{"chargeStatus":"live-charged"}"#.into());
            let receipt: Value = st
                .http
                .post(format!("{mock_base}/api/storage/replay/realCallResult"))
                .header("content-type", "application/zstd-json")
                .body(encode_zstd_json(&report).unwrap())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(receipt["responseStatusType"]["responseCode"], 0);
        }
        if let Some(body_str) = reply.target_response.body.as_deref() {
            if let Ok(parsed) = serde_json::from_str::<Value>(body_str) {
                if let Some(s) = parsed.get("chargeStatus").and_then(Value::as_str) {
                    payment_status = s.to_string();
                }
            }
        }
    }

    let total = if st.fail_mode.load(Ordering::SeqCst) {
        99
    } else {
        42
    };
    (
        axum::http::StatusCode::OK,
        axum::Json(json!({
            "orderId": "ord-100",
            "item": body.get("item").and_then(Value::as_str).unwrap_or("book"),
            "total": total,
            "paymentStatus": payment_status,
            "issuedAt": "2026-12-11T01:02:03Z",
        })),
    )
}

async fn zstd_post(client: &reqwest::Client, base: &str, path: &str, request: &Value) -> Value {
    let bytes = client
        .post(format!("{base}{path}"))
        .header("content-type", "application/zstd-json")
        .body(encode_zstd_json(request).unwrap())
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .bytes()
        .await
        .unwrap();
    serde_json::from_slice(&zstd::decode_all(bytes.as_ref()).unwrap()).unwrap()
}

async fn start_orders_target_server(
    state: MockTargetState,
) -> (String, tokio::task::JoinHandle<()>) {
    let router = axum::Router::new()
        .route("/api/orders", axum::routing::post(orders_handler))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind target");
    let base = format!("http://{}", listener.local_addr().unwrap());
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (base, handle)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn portable_core_replay_pull_replay_and_mcp_work_without_postgres() {
    let blackbox_bin = Path::new(env!("CARGO_BIN_EXE_softprobe-server"));
    let temp = TempDir::new().expect("tempdir");
    let home_dir = temp.path().join("home");
    let data_dir = temp.path().join("data");
    let cases_dir = temp.path().join("workspace").join(".blackbox/cases");
    std::fs::create_dir_all(&home_dir).expect("create home");
    std::fs::create_dir_all(&data_dir).expect("create data");
    std::fs::create_dir_all(&cases_dir).expect("create cases dir");

    let ui_port = free_tcp_port();
    let otlp_http_port = free_tcp_port();
    let ext_path = resolve_ducklake_extension_for_test();

    let mut cmd = scrubbed_cli_command(blackbox_bin, &home_dir);
    cmd.env("DUCKLAKE_EXTENSION_PATH", &ext_path)
        .args([
            "up",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--cases-dir",
            cases_dir.to_str().unwrap(),
            "--host",
            "127.0.0.1",
            "--port",
            &ui_port.to_string(),
            "--otlp-http-port",
            &otlp_http_port.to_string(),
            "--otlp-grpc-port",
            "0",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().expect("spawn blackbox up");
    let stdout = child.stdout.take().expect("capture stdout");
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            let _ = tx.send(line);
        }
    });
    let _guard = ChildGuard(Some(child));

    let deadline = Instant::now() + Duration::from_secs(30);
    let mut ready = false;
    while Instant::now() < deadline {
        if let Ok(line) = rx.recv_timeout(Duration::from_millis(250)) {
            if line.contains("Blackbox local server ready") {
                ready = true;
                break;
            }
        }
    }
    assert!(ready, "blackbox up did not report readiness in 30s");
    assert!(
        data_dir.join("catalog.sqlite").is_file(),
        "expected offline local SQLite catalog at {}",
        data_dir.join("catalog.sqlite").display()
    );

    let ui_base = format!("http://127.0.0.1:{ui_port}");
    let otlp_base = format!("http://127.0.0.1:{otlp_http_port}");
    let client = reqwest::Client::new();

    // Poll /health until ready
    let health_deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(resp) = client.get(format!("{ui_base}/health")).send().await {
            if resp.status().is_success() {
                break;
            }
        }
        assert!(Instant::now() < health_deadline, "/health timed out");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Start local target app (`orders-api`)
    let target_state = MockTargetState {
        fail_mode: Arc::new(AtomicBool::new(false)),
        mocker_url: Arc::new(RwLock::new(None)),
        http: client.clone(),
    };
    let (target_base, target_handle) = start_orders_target_server(target_state.clone()).await;

    // Ingest an OBI-style OTLP trace (entry span + http_body companion + outbound HttpClient mock span)
    let trace_id = Uuid::new_v4().simple().to_string();
    let entry_span_id = &Uuid::new_v4().simple().to_string()[..16];
    let http_body_span_id = &Uuid::new_v4().simple().to_string()[..16];
    let client_span_id = &Uuid::new_v4().simple().to_string()[..16];
    let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;

    let otlp_payload = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    { "key": "service.name", "value": { "stringValue": "orders-api" } }
                ]
            },
            "scopeSpans": [{
                "scope": { "name": "sp-obi" },
                "spans": [
                    {
                        "traceId": trace_id,
                        "spanId": entry_span_id,
                        "name": "POST /api/orders",
                        "kind": 2,
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 25_000_000).to_string(),
                        "attributes": [
                            { "key": "http.request.method", "value": { "stringValue": "POST" } },
                            { "key": "url.path", "value": { "stringValue": "/api/orders" } },
                            { "key": "http.response.status_code", "value": { "intValue": 200 } }
                        ]
                    },
                    {
                        "traceId": trace_id,
                        "spanId": http_body_span_id,
                        "parentSpanId": entry_span_id,
                        "name": "http_body",
                        "kind": 1,
                        "startTimeUnixNano": (now_ns + 1_000_000).to_string(),
                        "endTimeUnixNano": (now_ns + 2_000_000).to_string(),
                        "attributes": [
                            { "key": "sp.span.type", "value": { "stringValue": "http_body" } },
                            { "key": "sp.parent.span_id", "value": { "stringValue": entry_span_id } },
                            { "key": "http.request.body", "value": { "stringValue": r#"{"item":"book"}"# } },
                            { "key": "http.response.body", "value": { "stringValue": r#"{"orderId":"ord-100","item":"book","total":42,"paymentStatus":"mocked-paid","issuedAt":"2026-12-10T09:00:00Z"}"# } }
                        ]
                    },
                    {
                        "traceId": trace_id,
                        "spanId": client_span_id,
                        "parentSpanId": entry_span_id,
                        "name": "POST https://payments.internal/charge",
                        "kind": 3,
                        "startTimeUnixNano": (now_ns + 5_000_000).to_string(),
                        "endTimeUnixNano": (now_ns + 15_000_000).to_string(),
                        "attributes": [
                            { "key": "http.method", "value": { "stringValue": "POST" } },
                            { "key": "url.full", "value": { "stringValue": "https://payments.internal/charge" } },
                            { "key": "http.status_code", "value": { "intValue": 200 } },
                            { "key": "http.request.body", "value": { "stringValue": r#"{"amount":42}"# } },
                            { "key": "http.response.body", "value": { "stringValue": r#"{"chargeStatus":"mocked-paid"}"# } }
                        ]
                    }
                ]
            }]
        }]
    });

    let ingest_resp = client
        .post(format!("{otlp_base}/v1/traces"))
        .json(&otlp_payload)
        .send()
        .await
        .expect("POST /v1/traces");
    assert_eq!(ingest_resp.status(), StatusCode::OK);

    let trace_poll_deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let resp = client
            .get(format!("{ui_base}/v1/traces/{trace_id}"))
            .send()
            .await
            .expect("GET /v1/traces/{trace_id}");
        if resp.status() == StatusCode::OK {
            let val: Value = resp.json().await.expect("trace json");
            if val
                .get("spans")
                .and_then(Value::as_array)
                .is_some_and(|s| s.len() >= 3)
            {
                break;
            }
        }
        assert!(
            Instant::now() < trace_poll_deadline,
            "trace not queryable in time"
        );
        tokio::time::sleep(Duration::from_millis(150)).await;
    }

    // 1. `blackbox pull` promotes the trace into `<cases_dir>/checkout-order.yaml`
    let pull_out = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--url",
            &ui_base,
            "--json",
            "pull",
            &trace_id,
            "--name",
            "checkout-order",
            "--dir",
            cases_dir.to_str().unwrap(),
        ])
        .output()
        .expect("run blackbox pull");
    assert!(
        pull_out.status.success(),
        "blackbox pull failed: stderr={}",
        String::from_utf8_lossy(&pull_out.stderr)
    );
    let pull_json: Value = serde_json::from_slice(&pull_out.stdout).expect("pull json");
    assert_eq!(pull_json["caseId"], "checkout-order");
    assert_eq!(pull_json["mockCount"], 1);

    let yaml_path = cases_dir.join("checkout-order.yaml");
    assert!(yaml_path.is_file(), "expected {}", yaml_path.display());
    let yaml_raw = std::fs::read_to_string(&yaml_path).expect("read pulled yaml");
    let mut doc: ReplayCaseDocument = serde_yaml::from_str(&yaml_raw).expect("parse pulled yaml");
    assert_eq!(doc.metadata.name, "checkout-order");
    assert_eq!(doc.metadata.service, "orders-api");
    assert_eq!(doc.mocks.len(), 1);
    assert_eq!(
        doc.mocks[0].response.body.as_deref(),
        Some(r#"{"chargeStatus":"mocked-paid"}"#)
    );

    // Add ignorePaths + CEL assertions directly to the portable YAML file
    let enriched_yaml = format!(
        "{yaml_raw}\nassertions:\n  compare:\n    ignorePaths:\n      - \"$.issuedAt\"\n  cel:\n    - \"response.status == 200\"\n    - \"response.body.total == 42\"\n"
    );
    doc = serde_yaml::from_str(&enriched_yaml).expect("parse enriched yaml");
    assert!(doc.assertions.is_some());
    std::fs::write(&yaml_path, enriched_yaml).expect("write enriched yaml");

    // 2. Standalone `blackbox replay --mock-listen` PASSES with dynamic timestamp ignored + mock hit
    let mock_port = free_tcp_port();
    let mock_addr = format!("127.0.0.1:{mock_port}");
    *target_state.mocker_url.write().unwrap() = Some(format!("http://{mock_addr}"));

    let pass_out = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--json",
            "replay",
            yaml_path.to_str().unwrap(),
            "--target",
            &target_base,
            "--mock-listen",
            &mock_addr,
        ])
        .output()
        .expect("run blackbox replay pass");
    assert!(
        pass_out.status.success(),
        "expected standalone replay pass, stderr={}\nstdout={}",
        String::from_utf8_lossy(&pass_out.stderr),
        String::from_utf8_lossy(&pass_out.stdout)
    );
    let pass_report: Value = serde_json::from_slice(&pass_out.stdout).expect("pass report json");
    assert_eq!(pass_report["items"][0]["status"], "passed");

    // 3. Inject regression -> standalone `blackbox replay` exits non-zero and reports body + CEL diffs
    target_state.fail_mode.store(true, Ordering::SeqCst);
    let fail_port = free_tcp_port();
    let fail_mock_addr = format!("127.0.0.1:{fail_port}");
    *target_state.mocker_url.write().unwrap() = Some(format!("http://{fail_mock_addr}"));

    let fail_out = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--json",
            "replay",
            yaml_path.to_str().unwrap(),
            "--target",
            &target_base,
            "--mock-listen",
            &fail_mock_addr,
        ])
        .output()
        .expect("run blackbox replay fail");
    assert!(
        !fail_out.status.success(),
        "expected non-zero exit on regression"
    );
    let fail_report: Value = serde_json::from_slice(&fail_out.stdout).expect("fail report json");
    assert_eq!(fail_report["items"][0]["status"], "diff_failed");
    let diffs = fail_report["results"][0]["diffs"]
        .as_array()
        .expect("diffs");
    assert!(
        diffs.iter().any(|d| d["path"] == "$.total"),
        "missing $.total diff in {diffs:?}"
    );
    assert!(
        diffs.iter().any(|d| d["path"] == "$.assertions.assert-2"),
        "missing CEL failure diff in {diffs:?}"
    );

    // 4. Restore healthy behavior -> verify `--via-server` against `blackbox up`
    target_state.fail_mode.store(false, Ordering::SeqCst);
    *target_state.mocker_url.write().unwrap() = Some(ui_base.clone());

    let via_server_out = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--url",
            &ui_base,
            "--json",
            "replay",
            cases_dir.to_str().unwrap(),
            "--target",
            &target_base,
            "--via-server",
        ])
        .output()
        .expect("run blackbox replay --via-server");
    assert!(
        via_server_out.status.success(),
        "--via-server replay failed: stderr={}\nstdout={}",
        String::from_utf8_lossy(&via_server_out.stderr),
        String::from_utf8_lossy(&via_server_out.stdout)
    );
    let via_report: Value =
        serde_json::from_slice(&via_server_out.stdout).expect("via report json");
    assert_eq!(via_report["items"][0]["status"], "passed");

    // Reuse the same native listener for the probe, preload, release and receipt.
    let mut release = json!(doc);
    release["request"]["headers"] = json!({
        "content-type": "application/json", "x-check-release": "true",
        "baggage":"vendor=kept,sp%2Esession.id=stale",
        "sp-ignore-dependencies":"true","x-sp-exclusion-operations":"old","x-sp-inclusion-operations":"old"
    });
    release["response"]["body"] = json!(release["response"]["body"]
        .as_str()
        .unwrap()
        .replace("mocked-paid", "live-charged"));
    let release_report: Value = client.post(format!("{ui_base}/v1/replay/execute"))
        .json(&json!({"cases":[release], "targetEndpoint":target_base, "mockPolicy":{"mockByDefault":false}}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(
        release_report["items"][0]["status"], "passed",
        "{release_report}"
    );

    // Change the application policy after plan creation. The queued plan keeps its snapshot.
    let plan: Value = client.post(format!("{ui_base}/v1/arex/replay-plans"))
        .json(&json!({"serviceName":"orders-api","targetEndpoint":target_base, "config":{"caseIds":["checkout-order"]}}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    let policy_url = format!("{ui_base}/v1/arex/policies");
    client.post(&policy_url).json(&json!({"id":"release-payments","serviceName":"orders-api","kind":"mock_rule","payload":{"mockByDefault":false}}))
        .send().await.unwrap().error_for_status().unwrap();
    let pinned: Value = client
        .post(format!(
            "{ui_base}/v1/arex/replay-plans/{}/execute",
            plan["id"].as_str().unwrap()
        ))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pinned["items"][0]["status"], "passed", "{pinned}");
    client
        .delete(format!("{policy_url}/release-payments"))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();

    // 5. Verify core replay MCP tools (`search_test_cases`, `run_replay`, `get_compare_diff`)
    // operate seamlessly on `.blackbox/cases/*.yaml` via `/mcp` with zero Postgres.
    let mcp_search: Value = client
        .post(format!("{ui_base}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "tools/call",
            "params": {
                "name": "search_test_cases",
                "arguments": { "service_name": "orders-api" }
            }
        }))
        .send()
        .await
        .expect("mcp search_test_cases")
        .json()
        .await
        .expect("mcp search json");
    assert_eq!(mcp_search["result"]["isError"], false);
    assert!(
        mcp_search["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("checkout-order"),
        "mcp search_test_cases missing checkout-order: {mcp_search}"
    );

    // No HTTP or MCP caller may substitute an application policy snapshot.
    let forged = json!({"rules":{"mockByDefault":false},"skipOperations":[]});
    let rejected = client
        .post(format!("{ui_base}/v1/arex/replay-plans"))
        .json(
            &json!({"serviceName":"orders-api","targetEndpoint":target_base,
            "config":{"caseIds":["checkout-order"],"pinnedMockPolicy":forged}}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(rejected.status().as_u16(), 400);
    let rejected: Value = client.post(format!("{ui_base}/mcp"))
        .json(&json!({"jsonrpc":"2.0", "id":103, "method":"tools/call",
            "params":{"name":"run_replay","arguments":{"service_name":"orders-api",
                "case_id":"checkout-order", "target_endpoint":target_base, "pinnedMockPolicy":forged}}}))
        .send().await.unwrap().json().await.unwrap();
    assert_eq!(rejected["result"]["isError"], true, "{rejected}");

    let mcp_replay: Value = client
        .post(format!("{ui_base}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 101,
            "method": "tools/call",
            "params": {
                "name": "run_replay",
                "arguments": {
                    "service_name": "orders-api",
                    "case_id": "checkout-order",
                    "target_endpoint": target_base
                }
            }
        }))
        .send()
        .await
        .expect("mcp run_replay")
        .json()
        .await
        .expect("mcp replay json");
    assert_eq!(mcp_replay["result"]["isError"], false);
    let replay_text = mcp_replay["result"]["content"][0]["text"].as_str().unwrap();
    let replay_payload: Value = serde_json::from_str(replay_text).expect("parse mcp replay text");
    assert_eq!(replay_payload["summary"]["allPassed"], true);
    let plan_id = replay_payload["plan"]["id"].as_str().unwrap();
    assert_eq!(
        replay_payload["plan"]["config"]["pinnedMockPolicy"],
        plan["config"]["pinnedMockPolicy"]
    );
    assert!(replay_payload["plan"]["config"]["pinnedMockPolicy"].is_object());

    let mcp_diff: Value = client
        .post(format!("{ui_base}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 102,
            "method": "tools/call",
            "params": {
                "name": "get_compare_diff",
                "arguments": { "plan_id": plan_id }
            }
        }))
        .send()
        .await
        .expect("mcp get_compare_diff")
        .json()
        .await
        .expect("mcp diff json");
    assert_eq!(mcp_diff["result"]["isError"], false);

    // 6. Re-pulling the trace onto an existing YAML preserves its `assertions` block
    let repull_out = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--url",
            &ui_base,
            "--json",
            "pull",
            &trace_id,
            "--name",
            "checkout-order",
            "--dir",
            cases_dir.to_str().unwrap(),
        ])
        .output()
        .expect("re-run blackbox pull");
    assert!(
        repull_out.status.success(),
        "re-pull failed: stderr={}",
        String::from_utf8_lossy(&repull_out.stderr)
    );
    let repulled_raw = std::fs::read_to_string(&yaml_path).expect("read repulled yaml");
    let repulled_doc: ReplayCaseDocument =
        serde_yaml::from_str(&repulled_raw).expect("parse repulled yaml");
    let preserved = repulled_doc
        .assertions
        .as_ref()
        .expect("re-pull must preserve existing assertions");
    assert_eq!(
        preserved
            .compare
            .as_ref()
            .expect("preserved compareRules")
            .ignore_paths,
        vec!["$.issuedAt".to_string()]
    );
    assert_eq!(preserved.cel.len(), 2);

    target_handle.abort();
}

#[tokio::test]
async fn portable_replay_strips_hop_by_hop_headers_and_isolates_stream_errors() {
    let seen_headers: Arc<RwLock<Vec<(String, String)>>> = Arc::new(RwLock::new(Vec::new()));
    let seen_clone = seen_headers.clone();

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock socket server");
    let target_base = format!("http://{}", listener.local_addr().unwrap());

    let srv = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let seen = seen_clone.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                let Ok(n) = sock.read(&mut buf).await else {
                    return;
                };
                if n == 0 {
                    return;
                }
                let req_text = String::from_utf8_lossy(&buf[..n]);
                let first_line = req_text.lines().next().unwrap_or("");
                if first_line.contains("/broken-stream") {
                    let _ = sock
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npartial")
                        .await;
                    let _ = sock.shutdown().await;
                    return;
                }
                let mut headers_captured = Vec::new();
                for line in req_text.lines().skip(1) {
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some((k, v)) = line.split_once(':') {
                        headers_captured
                            .push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
                    }
                }
                *seen.write().unwrap() = headers_captured;
                let body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });

    let ws_id = WorkspaceId::from_uuid(Uuid::new_v4());
    let svc = ServiceName::parse("hdr-svc").unwrap();
    let now = chrono::Utc::now();

    let broken_case = TestCase {
        workspace_id: ws_id,
        id: "case-broken-stream".to_string(),
        service_name: svc.clone(),
        operation_name: Some("GET /broken-stream".to_string()),
        title: "Broken stream".to_string(),
        description: String::new(),
        labels: Vec::new(),
        suite_name: None,
        source: TestCaseSource::Synthetic,
        source_trace_id: None,
        source_session_id: None,
        environment: None,
        version: None,
        payload: TestCasePayload {
            entry: EntryCapture {
                agent: None,
                method: "GET".to_string(),
                path: "/broken-stream".to_string(),
                headers: BTreeMap::new(),
                request_body: None,
                recorded_status: 200,
                recorded_headers: BTreeMap::new(),
                recorded_body: Some(r#"{"ok":true}"#.to_string()),
                segment_id: None,
                payload_capture: None,
            },
            mocks: Vec::new(),
        },
        created_at: now,
        updated_at: now,
    };

    let mut evil_headers = BTreeMap::new();
    evil_headers.insert("Host".to_string(), "evil.internal".to_string());
    evil_headers.insert("Content-Length".to_string(), "9999".to_string());
    evil_headers.insert("Connection".to_string(), "keep-alive".to_string());
    evil_headers.insert("Keep-Alive".to_string(), "timeout=5".to_string());
    evil_headers.insert("TE".to_string(), "trailers".to_string());
    evil_headers.insert("Forwarded".to_string(), "for=1.2.3.4".to_string());
    evil_headers.insert("X-Forwarded-For".to_string(), "10.0.0.1".to_string());
    evil_headers.insert("X-Softprobe-Assertion".to_string(), "forged".to_string());
    evil_headers.insert("Arex-Record-Id".to_string(), "forged-rec".to_string());
    evil_headers.insert("X-Safe-Header".to_string(), "keep-me".to_string());

    let echo_case = TestCase {
        id: "case-echo-headers".to_string(),
        operation_name: Some("GET /echo-headers".to_string()),
        title: "Header filter".to_string(),
        payload: TestCasePayload {
            entry: EntryCapture {
                agent: None,
                method: "GET".to_string(),
                path: "/echo-headers".to_string(),
                headers: evil_headers,
                request_body: None,
                recorded_status: 200,
                recorded_headers: BTreeMap::new(),
                recorded_body: Some(r#"{"ok":true}"#.to_string()),
                segment_id: None,
                payload_capture: None,
            },
            mocks: Vec::new(),
        },
        ..broken_case.clone()
    };

    let sessions = ReplaySessionStore::new();
    let http_client = default_replay_http_client().unwrap();
    let report = execute_portable_cases(
        &sessions,
        &http_client,
        ws_id,
        PortableReplayRequest {
            cases: vec![
                PortableReplayCaseInput {
                    test_case: broken_case,
                    policies: Vec::new(),
                    cel: Vec::new(),
                },
                PortableReplayCaseInput {
                    test_case: echo_case,
                    policies: Vec::new(),
                    cel: vec![CelAssertionSpec {
                        id: "cel-ok".to_string(),
                        expression: "response.body.ok == true".to_string(),
                        message: None,
                    }],
                },
            ],
            target_endpoint: target_base,
            policies: Vec::new(),
            ignore_dependencies: true,
            mock_settings: Default::default(),
            allow_private_targets: true,
        },
    )
    .await
    .expect("execute_portable_cases");

    srv.abort();

    assert_eq!(report.items.len(), 2);
    assert_eq!(report.items[0].case_id, "case-broken-stream");
    assert_eq!(report.items[0].status, ReplayItemStatus::Error);
    assert_eq!(report.results[0].diff_status, DiffStatus::Error);

    assert_eq!(report.items[1].case_id, "case-echo-headers");
    assert_eq!(report.items[1].status, ReplayItemStatus::Passed);
    assert_eq!(report.results[1].diff_status, DiffStatus::Match);

    let captured = seen_headers.read().unwrap();
    assert!(
        captured
            .iter()
            .any(|(k, v)| k == "x-safe-header" && v == "keep-me"),
        "expected safe header preserved in {captured:?}"
    );
    for forbidden in [
        "x-forwarded-for",
        "forwarded",
        "x-softprobe-assertion",
        "arex-record-id",
        "te",
        "keep-alive",
    ] {
        assert!(
            !captured.iter().any(|(k, _)| k == forbidden),
            "forbidden header {forbidden} leaked: {captured:?}"
        );
    }
    assert!(
        !captured
            .iter()
            .any(|(k, v)| k == "host" && v == "evil.internal"),
        "recorded Host header overrode request host: {captured:?}"
    );
}

#[tokio::test]
async fn cloud_portable_replay_enforces_ssrf() {
    const TEST_HMAC: &str = "portable-core-ssrf-hmac-secret-32b";
    std::env::set_var("ASSERTION_HMAC_SECRET", TEST_HMAC);

    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL").unwrap_or_else(|_| {
        "host=127.0.0.1 port=5432 user=ducklake password=ducklake dbname=ducklake sslmode=disable"
            .to_string()
    });
    let suffix = Uuid::new_v4().simple().to_string();
    let lake_schema = format!("lake_portable_core_{suffix}");
    let gw_schema = format!("ws_portable_core_{suffix}");
    let temp = TempDir::new().expect("tempdir");

    let mut config = Config::default();
    config.ingest.flush_interval_seconds = 0;
    config.maintenance.enabled = false;
    config.maintenance.metadata_enabled = false;
    config.shrink_pools_for_tests();
    config.query.cache_dir = Some(temp.path().join("cache").to_string_lossy().into_owned());
    let duck_dir = temp.path().join("ducklake");
    std::fs::create_dir_all(duck_dir.join("data")).unwrap();
    config.ducklake.metadata_path = pg_dsn.clone();
    config.ducklake.metadata_schema = lake_schema.clone();
    config.ducklake.data_path = format!("{}/", duck_dir.join("data").to_string_lossy());
    config.ducklake.extension_path = resolve_ducklake_extension_for_test()
        .to_string_lossy()
        .into_owned();
    config.ducklake.workspace_scope_mode = WorkspaceScopeMode::Shared;
    let config = Arc::new(config);

    let gw_repo = GatewayRepository::connect_and_migrate(&pg_dsn, &gw_schema, 4)
        .await
        .expect("migrate gateway");
    let drop_pool = gw_repo.pool().clone();
    let mut gw_cfg =
        GatewayConfig::local_default(WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap());
    gw_cfg.workspace_db_schema = gw_schema.clone();
    gw_cfg.assertion_hmac_secret = TEST_HMAC.to_string();
    let gw_state =
        GatewayState::new(gw_cfg, default_replay_http_client().unwrap()).with_repo(gw_repo);

    // Strict cloud mode (`allow_private_targets = false`) blocks SSRF on `/v1/replay/execute`
    let (cloud_app, thelake_state, _) = create_unified_app_with_gateway_and_roles(
        config.clone(),
        None,
        ArexAuthConfig::cloud_default(),
        Some(gw_state),
        &ServerRoleSet::all(),
    )
    .await
    .expect("cloud app");
    let ws_id = WorkspaceId::from_uuid(Uuid::new_v4());
    thelake_state
        .workspaces
        .provision_scope(softprobe_runtime::workspace::ScopeProvisioningRequest {
            scope_id: ws_id.to_string(),
            metadata_schema: config.ducklake.effective_metadata_schema().to_string(),
            data_path: config.ducklake.data_path.clone(),
        })
        .await
        .expect("provision scope");

    let now = chrono::Utc::now().timestamp();
    let assertion = sign_jwt_hs256(
        &json!({
            "iss": "softprobe-edge",
            "aud": "sp-backend",
            "sub": "cloud-ssrf-tester",
            "workspace_id": ws_id.to_string(),
            "roles": ["owner"],
            "iat": now,
            "exp": now + 600,
        }),
        TEST_HMAC,
    )
    .expect("sign assertion");

    let cloud_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cloud_base = format!("http://{}", cloud_listener.local_addr().unwrap());
    let cloud_handle = tokio::spawn(async move {
        let _ = axum::serve(cloud_listener, cloud_app).await;
    });

    let sample_doc = json!({
        "apiVersion": "blackbox.softprobe.ai/v1",
        "kind": "ReplayCase",
        "metadata": {
            "name": "ssrf-probe",
            "service": "orders-api"
        },
        "request": {
            "method": "GET",
            "path": "/health"
        },
        "response": {
            "status": 200
        }
    });

    let client = reqwest::Client::new();
    for blocked_target in [
        "http://127.0.0.1:8080",
        "http://localhost.:8080",
        "http://0.0.0.0:8080",
        "http://169.254.169.254",
        "http://100.64.0.1:8080",
        "http://[::ffff:127.0.0.1]:8080",
    ] {
        let resp = client
            .post(format!("{cloud_base}/v1/replay/execute"))
            .header("x-softprobe-assertion", &assertion)
            .json(&json!({
                "cases": [sample_doc],
                "targetEndpoint": blocked_target,
            }))
            .send()
            .await
            .expect("POST /v1/replay/execute");
        assert_eq!(
            resp.status(),
            StatusCode::BAD_REQUEST,
            "expected 400 SSRF rejection for {blocked_target}, got {}",
            resp.status()
        );
    }

    // DNS resolving `localhost` in `execute_portable_cases` with `allow_private_targets = false` must also fail
    let parsed_doc: ReplayCaseDocument = serde_json::from_value(sample_doc).unwrap();
    let (tc, pols, cels) = parsed_doc.into_test_case(ws_id).unwrap();
    let dns_ssrf_err = execute_portable_cases(
        &ReplaySessionStore::new(),
        &default_replay_http_client().unwrap(),
        ws_id,
        PortableReplayRequest {
            cases: vec![PortableReplayCaseInput {
                test_case: tc,
                policies: pols,
                cel: cels,
            }],
            target_endpoint: "http://localhost:8080".to_string(),
            policies: Vec::new(),
            ignore_dependencies: true,
            mock_settings: Default::default(),
            allow_private_targets: false,
        },
    )
    .await;
    assert!(
        dns_ssrf_err.is_err(),
        "expected DNS/localhost SSRF rejection in cloud mode"
    );
    cloud_handle.abort();

    for schema in [lake_schema, gw_schema] {
        let _ = sqlx::query(&format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE"))
            .execute(&drop_pool)
            .await;
    }
}

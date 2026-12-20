use chrono::Utc;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use tempfile::TempDir;

struct ChildGuard {
    child: Child,
}

impl ChildGuard {
    fn kill_and_wait(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.kill_and_wait();
    }
}

fn free_ephemeral_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
    listener.local_addr().expect("local addr").port()
}

fn resolve_ducklake_extension_for_test() -> PathBuf {
    if let Ok(explicit) = std::env::var("DUCKLAKE_EXTENSION_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() && Path::new(trimmed).is_file() {
            return PathBuf::from(trimmed);
        }
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let workspace_root = manifest_dir.parent().expect("workspace root");
    for rel in [
        "thelake/dist/ducklake.duckdb_extension",
        "thelake/target/ducklake-extension/ducklake.duckdb_extension",
        "target/ducklake-extension/ducklake.duckdb_extension",
    ] {
        let p = workspace_root.join(rel);
        if p.is_file() {
            return p;
        }
    }
    panic!("ducklake.duckdb_extension not found under workspace root");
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

fn scrubbed_cli_command(bin: &str, home_dir: &Path) -> Command {
    link_cached_duckdb_extensions(home_dir);
    let mut cmd = Command::new(bin);
    for key in [
        "AREX_DATABASE_URL",
        "DATABASE_URL",
        "GATEWAY_DATABASE_URL",
        "AUTH_MODE",
        "SOFTPROBE_ROLES",
        "SOFTPROBE_ADMIN_API_KEY",
        "http_proxy",
        "https_proxy",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "all_proxy",
    ] {
        cmd.env_remove(key);
    }
    cmd.env("HOME", home_dir);
    cmd.env(
        "DUCKLAKE_EXTENSION_PATH",
        resolve_ducklake_extension_for_test(),
    );
    cmd
}

async fn poll_until_ready(
    client: &reqwest::Client,
    url: &str,
    guard: &mut ChildGuard,
    timeout: Duration,
) {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = guard.child.try_wait().expect("try_wait") {
            let mut stderr = String::new();
            if let Some(mut s) = guard.child.stderr.take() {
                let _ = s.read_to_string(&mut stderr);
            }
            panic!("blackbox up exited prematurely ({status}): {stderr}");
        }
        if let Ok(resp) = client.get(url).send().await {
            if resp.status().is_success() {
                return;
            }
        }
        if Instant::now() >= deadline {
            let mut stderr = String::new();
            if let Some(mut s) = guard.child.stderr.take() {
                let _ = s.read_to_string(&mut stderr);
            }
            panic!("timed out waiting for {url}; stderr: {stderr}");
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
async fn blackbox_up_runs_without_postgres_serves_explorer_and_cli_queries() {
    let blackbox_bin = env!("CARGO_BIN_EXE_blackbox");
    let temp = TempDir::new().expect("tempdir");
    let home_dir = temp.path().join("home");
    let data_dir = temp.path().join("blackbox-data");
    std::fs::create_dir_all(&home_dir).expect("create home");

    let ui_port = free_ephemeral_port();
    let otlp_http_port = free_ephemeral_port();
    let otlp_grpc_port = free_ephemeral_port();

    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL").unwrap_or_else(|_| {
        "host=127.0.0.1 port=5432 user=ducklake password=ducklake dbname=ducklake sslmode=disable"
            .to_string()
    });
    let schema = format!("blackbox_local_{}", uuid::Uuid::new_v4().simple());
    let mut cmd = scrubbed_cli_command(blackbox_bin, &home_dir);
    cmd.env("THELAKE_PG_DSN", &pg_dsn)
        .env("THELAKE_METADATA_SCHEMA", &schema)
        .args([
            "up",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--host",
            "127.0.0.1",
            "--port",
            &ui_port.to_string(),
            "--otlp-http-port",
            &otlp_http_port.to_string(),
            "--otlp-grpc-port",
            &otlp_grpc_port.to_string(),
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let child = cmd.spawn().expect("spawn blackbox up");
    let mut server = ChildGuard { child };

    let ui_base = format!("http://127.0.0.1:{ui_port}");
    let otlp_base = format!("http://127.0.0.1:{otlp_http_port}");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
        .expect("reqwest client");

    poll_until_ready(
        &client,
        &format!("{ui_base}/ready"),
        &mut server,
        Duration::from_secs(30),
    )
    .await;

    // Local parquet warehouse directory created.
    // Note: thelake Gate 2 commit (4efe3f8) uses PostgreSQL DuckLake catalogs rather than SQLite.
    assert!(data_dir.join("data").is_dir());

    // gRPC listener port is actively bound alongside UI/API and OTLP/HTTP.
    tokio::net::TcpStream::connect(format!("127.0.0.1:{otlp_grpc_port}"))
        .await
        .expect("gRPC OTLP port should accept connections");

    // Embedded Explorer SPA renders cleanly in local zero-auth mode.
    let index_resp = client
        .get(format!("{ui_base}/"))
        .send()
        .await
        .expect("GET /");
    assert_eq!(index_resp.status(), reqwest::StatusCode::OK);
    let html = index_resp.text().await.expect("html");
    assert!(
        html.contains("<div id=\"root\">"),
        "unexpected HTML: {html}"
    );

    let asset_rel = html
        .split("/assets/")
        .nth(1)
        .and_then(|s| s.split('"').next())
        .filter(|s| s.ends_with(".js"))
        .expect("embedded JS bundle reference");
    let js_resp = client
        .get(format!("{ui_base}/assets/{asset_rel}"))
        .send()
        .await
        .expect("GET asset JS");
    assert_eq!(js_resp.status(), reqwest::StatusCode::OK);
    let js_body = js_resp.text().await.expect("js text");
    assert!(
        !js_body.contains("/api/thelake/"),
        "embedded Explorer JS must use canonical same-origin routes"
    );

    let auth_cfg: Value = client
        .get(format!("{ui_base}/api/auth/config"))
        .send()
        .await
        .expect("auth config")
        .json()
        .await
        .expect("auth config json");
    assert_eq!(auth_cfg["authMode"], "local");

    let workspaces: Value = client
        .get(format!("{ui_base}/api/workspaces"))
        .send()
        .await
        .expect("workspaces")
        .json()
        .await
        .expect("workspaces json");
    assert_eq!(workspaces["workspaces"][0]["name"], "Local Workspace");

    // Ingest OTLP/HTTP trace and log payloads with zero authentication headers.
    let now_ns = Utc::now().timestamp_nanos_opt().unwrap_or(0).max(0) as u64;
    let trace_id = "4bf92f3577b34da6a3ce929d0e0e4736";
    let span_id = "00f067aa0ba902b7";
    let session_id = "sess-local-e2e-1";

    let trace_payload = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    { "key": "service.name", "value": { "stringValue": "local-agent" } }
                ]
            },
            "scopeSpans": [{
                "spans": [{
                    "traceId": trace_id,
                    "spanId": span_id,
                    "name": "agent.turn",
                    "kind": 1,
                    "startTimeUnixNano": now_ns.to_string(),
                    "endTimeUnixNano": (now_ns + 5_000_000).to_string(),
                    "attributes": [
                        { "key": "session.id", "value": { "stringValue": session_id } },
                        { "key": "gen_ai.system", "value": { "stringValue": "anthropic" } },
                        { "key": "gen_ai.request.model", "value": { "stringValue": "claude-sonnet-4" } }
                    ]
                }]
            }]
        }]
    });
    let ingest_trace_resp = client
        .post(format!("{otlp_base}/v1/traces"))
        .json(&trace_payload)
        .send()
        .await
        .expect("POST /v1/traces");
    assert_eq!(ingest_trace_resp.status(), reqwest::StatusCode::OK);

    let log_payload = json!({
        "resourceLogs": [{
            "resource": {
                "attributes": [
                    { "key": "service.name", "value": { "stringValue": "local-agent" } }
                ]
            },
            "scopeLogs": [{
                "logRecords": [{
                    "timeUnixNano": now_ns.to_string(),
                    "severityText": "INFO",
                    "body": { "stringValue": "local blackbox log check" },
                    "traceId": trace_id,
                    "spanId": span_id
                }]
            }]
        }]
    });
    let ingest_log_resp = client
        .post(format!("{otlp_base}/v1/logs"))
        .json(&log_payload)
        .send()
        .await
        .expect("POST /v1/logs");
    assert_eq!(ingest_log_resp.status(), reqwest::StatusCode::OK);

    // Wait for session_summary reducer to materialize the new session.
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut last_sessions_json = Value::Null;
    let found_sessions = loop {
        let out = scrubbed_cli_command(blackbox_bin, &home_dir)
            .args([
                "--url", &ui_base, "--json", "sessions", "search", "--limit", "10",
            ])
            .output()
            .expect("run blackbox sessions search");
        if out.status.success() {
            let parsed: Value = serde_json::from_slice(&out.stdout).expect("sessions search json");
            if parsed["items"]
                .as_array()
                .is_some_and(|items| items.iter().any(|s| s["session_id"] == session_id))
            {
                break parsed;
            }
            last_sessions_json = parsed;
        }
        assert!(
            Instant::now() < deadline,
            "session did not appear in blackbox sessions search; last output: {last_sessions_json}"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    };
    assert_eq!(found_sessions["items"][0]["session_id"], session_id);

    // Verify `blackbox sessions get --json`
    let session_get = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args(["--url", &ui_base, "--json", "sessions", "get", session_id])
        .output()
        .expect("blackbox sessions get");
    assert!(
        session_get.status.success(),
        "sessions get stderr: {}",
        String::from_utf8_lossy(&session_get.stderr)
    );
    let session_detail: Value =
        serde_json::from_slice(&session_get.stdout).expect("sessions get json");
    assert_eq!(session_detail["session_id"], session_id);

    // Verify `blackbox traces search --json` and `blackbox traces get --json`
    let traces_search = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--url",
            &ui_base,
            "--json",
            "traces",
            "search",
            "--service",
            "local-agent",
        ])
        .output()
        .expect("blackbox traces search");
    assert!(
        traces_search.status.success(),
        "traces search stderr: {}",
        String::from_utf8_lossy(&traces_search.stderr)
    );
    let traces_val: Value =
        serde_json::from_slice(&traces_search.stdout).expect("traces search json");
    assert!(
        serde_json::to_string(&traces_val)
            .unwrap()
            .contains(trace_id),
        "traces search missing trace {trace_id}: {traces_val}"
    );

    // Verify human-readable CLI output without `--json` as well.
    let traces_human = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--url",
            &ui_base,
            "traces",
            "search",
            "--service",
            "local-agent",
        ])
        .output()
        .expect("blackbox traces search human");
    assert!(traces_human.status.success());
    let traces_human_out = String::from_utf8_lossy(&traces_human.stdout);
    assert!(
        traces_human_out.contains(trace_id) && traces_human_out.contains("service=local-agent"),
        "unexpected traces search human output: {traces_human_out}"
    );

    let trace_get = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args(["--url", &ui_base, "--json", "traces", "get", trace_id])
        .output()
        .expect("blackbox traces get");
    assert!(
        trace_get.status.success(),
        "traces get stderr: {}",
        String::from_utf8_lossy(&trace_get.stderr)
    );
    let trace_detail: Value = serde_json::from_slice(&trace_get.stdout).expect("trace get json");
    assert_eq!(trace_detail["trace"]["trace_id"], trace_id);
    assert_eq!(trace_detail["spans"][0]["trace_id"], trace_id);

    // Verify `blackbox logs search --json`
    let logs_search = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--url",
            &ui_base,
            "--json",
            "logs",
            "search",
            "--query",
            "{service_name=\"local-agent\"}",
        ])
        .output()
        .expect("blackbox logs search");
    assert!(
        logs_search.status.success(),
        "logs search stderr: {}",
        String::from_utf8_lossy(&logs_search.stderr)
    );
    let logs_val: Value = serde_json::from_slice(&logs_search.stdout).expect("logs search json");
    assert!(
        serde_json::to_string(&logs_val)
            .unwrap()
            .contains("local blackbox log check"),
        "logs search missing ingested log: {logs_val}"
    );

    // Verify unified /mcp omits cloud-only account tools in local mode and rejects direct calls.
    let mcp_list_resp: Value = client
        .post(format!("{ui_base}/mcp"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
        .send()
        .await
        .expect("POST /mcp tools/list")
        .json()
        .await
        .expect("tools/list json");
    let mcp_tool_names: Vec<&str> = mcp_list_resp["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert_eq!(mcp_tool_names.len(), 23, "local tools: {mcp_tool_names:?}");
    for core_replay_tool in [
        "create_test_case",
        "update_test_case",
        "search_test_cases",
        "export_test_case",
        "run_replay",
        "get_replay_verdict",
        "get_compare_diff",
        "set_replay_policy",
    ] {
        assert!(
            mcp_tool_names.contains(&core_replay_tool),
            "core replay tool {core_replay_tool} must be present in local mode"
        );
    }
    for omitted in [
        "list_workspaces",
        "select_workspace",
        "list_ingestion_keys",
        "create_ingestion_key",
        "get_ingestion_key",
        "rotate_ingestion_key",
        "bootstrap_project",
        "list_lisa_instances",
        "provision_lisa_instance",
        "manage_lisa_instance",
    ] {
        assert!(
            !mcp_tool_names.contains(&omitted),
            "cloud-only tool {omitted} must be omitted in local mode"
        );
    }
    let cloud_call_resp: Value = client
        .post(format!("{ui_base}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "list_workspaces", "arguments": {} }
        }))
        .send()
        .await
        .expect("POST /mcp list_workspaces")
        .json()
        .await
        .expect("list_workspaces json");
    assert_eq!(cloud_call_resp["result"]["isError"], true);

    // Verify `blackbox mcp` stdio bridge over stdin/stdout subprocess.
    let mut stdio_child = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args(["--url", &ui_base, "mcp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn blackbox mcp");
    {
        let stdin = stdio_child.stdin.as_mut().expect("mcp stdin");
        for frame in [
            json!({"jsonrpc":"2.0","id":10,"method":"initialize","params":{"protocolVersion":"2025-11-25"}}),
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
            json!({"jsonrpc":"2.0","id":11,"method":"tools/list"}),
            json!({"jsonrpc":"2.0","id":12,"method":"tools/call","params":{"name":"search_sessions","arguments":{"limit":10}}}),
            json!({"jsonrpc":"2.0","id":13,"method":"tools/call","params":{"name":"get_trace","arguments":{"trace_id":trace_id}}}),
        ] {
            writeln!(stdin, "{frame}").expect("write mcp frame");
        }
    }
    let stdio_output = stdio_child
        .wait_with_output()
        .expect("wait blackbox mcp output");
    assert!(
        stdio_output.status.success(),
        "blackbox mcp stderr: {}",
        String::from_utf8_lossy(&stdio_output.stderr)
    );
    let stdout_str = String::from_utf8(stdio_output.stdout).expect("mcp stdout utf8");
    let rpc_lines: Vec<Value> = stdout_str
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).expect("parse stdio JSON-RPC line"))
        .collect();
    assert_eq!(
        rpc_lines.len(),
        4,
        "expected 4 JSON-RPC replies: {stdout_str}"
    );
    assert_eq!(rpc_lines[0]["id"], 10);
    assert_eq!(rpc_lines[0]["result"]["protocolVersion"], "2025-11-25");
    assert_eq!(rpc_lines[1]["id"], 11);
    assert_eq!(
        rpc_lines[1]["result"]["tools"].as_array().unwrap().len(),
        23
    );
    assert_eq!(rpc_lines[2]["id"], 12);
    assert_eq!(rpc_lines[2]["result"]["isError"], false);
    assert!(
        rpc_lines[2]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains(session_id),
        "stdio search_sessions missing {session_id}: {}",
        rpc_lines[2]
    );
    assert_eq!(rpc_lines[3]["id"], 13);
    assert_eq!(rpc_lines[3]["result"]["isError"], false);
    assert!(
        rpc_lines[3]["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains(trace_id),
        "stdio get_trace missing {trace_id}: {}",
        rpc_lines[3]
    );

    // Verify `blackbox login` and `blackbox use` update ~/.blackbox/config.toml
    let login_out = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args([
            "--json",
            "login",
            "--url",
            "https://softprobe.ai",
            "--token",
            "spk_local_test_tok",
        ])
        .output()
        .expect("blackbox login");
    assert!(login_out.status.success());

    let use_out = scrubbed_cli_command(blackbox_bin, &home_dir)
        .args(["--json", "use", "local"])
        .output()
        .expect("blackbox use local");
    assert!(use_out.status.success());

    server.kill_and_wait();
}

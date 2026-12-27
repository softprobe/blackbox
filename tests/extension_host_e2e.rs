use axum::extract::ws::{Message as WsMsg, WebSocketUpgrade};
use axum::extract::{Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{any, get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use softprobe_runtime::config::Config;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_server::auth::{ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use softprobe_server::crypto::sign_jwt_hs256;
use softprobe_server::domain::{ServiceName, WorkspaceId};
use softprobe_server::extensions::{
    ExtensionConfig, ExtensionEndpoint, ExtensionHost, ExtensionManifest,
};
use softprobe_server::gateway::middleware::{mint_gateway_assertion, verify_gateway_assertion};
use softprobe_server::gateway::{GatewayConfig, GatewayState};
use softprobe_server::mocker::{
    encode_zstd_json, CategoryType, RegisterReplaySessionInput, SpMocker,
};
use softprobe_server::replay::default_replay_http_client;
use softprobe_server::roles::ServerRoleSet;
use softprobe_server::routes::create_unified_app_with_extensions;
use std::path::Path;
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tempfile::TempDir;
use tokio::net::{TcpListener, UnixListener};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message as ClientWsMsg;
use uuid::Uuid;

const EXT_TEST_HMAC: &str = "extension-host-e2e-hmac-secret-32b";

type RecordedHook = (Vec<(String, String)>, Value);
type RecordedMcpCall = (String, Option<String>, Option<String>);

#[derive(Clone)]
struct MockHttpExtState {
    secret: String,
    hook_delay_ms: Arc<AtomicU64>,
    hooks_received: Arc<Mutex<Vec<RecordedHook>>>,
    seen_mcp_calls: Arc<Mutex<Vec<RecordedMcpCall>>>,
}

async fn ext_manifest_handler() -> Json<Value> {
    Json(json!({
        "name": "ext_http",
        "version": "1.2.3",
        "routePrefixes": ["/v1/arex", "/api/custom", "/api/traces"],
        "agentRoutePrefixes": ["/api/storage/record/query"],
        "publicRoutes": ["/v1/arex/ui-config"],
        "uiMount": "/arex",
        "mcpEndpoint": "/mcp",
        "spanHookEndpoint": "/hooks/spans"
    }))
}

async fn ext_echo_handler(
    State(st): State<MockHttpExtState>,
    req: Request,
) -> (StatusCode, HeaderMap, Json<Value>) {
    let method = req.method().as_str().to_string();
    let uri = req.uri().to_string();
    let assertion_hdr = req
        .headers()
        .get(ASSERTION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let auth_hdr = req
        .headers()
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let custom_hdr = req
        .headers()
        .get("x-client-custom")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body_bytes = axum::body::to_bytes(req.into_body(), 1024 * 1024)
        .await
        .unwrap_or_default();
    let body_str = String::from_utf8_lossy(&body_bytes).into_owned();

    let verified = assertion_hdr
        .as_deref()
        .and_then(|tok| verify_gateway_assertion(tok, &st.secret));
    let verified_ws = verified
        .as_ref()
        .and_then(|id| id.workspace_id)
        .map(|u| u.to_string());
    let verified_sub = verified.as_ref().map(|id| id.sub.clone());
    let verified_roles = verified
        .as_ref()
        .map(|id| id.roles.clone())
        .unwrap_or_default();

    let mut out_headers = HeaderMap::new();
    out_headers.insert("x-ext-echo", "ok".parse().unwrap());

    let status = if method == "POST" && uri.starts_with("/api/custom/") {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };

    (
        status,
        out_headers,
        Json(json!({
            "handledBy": "ext_http",
            "method": method,
            "uri": uri,
            "verifiedWorkspaceId": verified_ws,
            "verifiedSub": verified_sub,
            "verifiedRoles": verified_roles,
            "rawAssertion": assertion_hdr,
            "rawAuthorization": auth_hdr,
            "customHeader": custom_hdr,
            "body": body_str,
        })),
    )
}

async fn ext_mocker_handler() -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut headers = HeaderMap::new();
    headers.insert("content-type", "application/octet-stream".parse().unwrap());
    headers.insert("x-handled-by", "extension".parse().unwrap());
    let empty = encode_zstd_json(&json!({})).expect("encode json");
    (StatusCode::OK, headers, empty)
}

async fn ext_mcp_handler(
    State(st): State<MockHttpExtState>,
    headers: HeaderMap,
    Json(req): Json<Value>,
) -> Json<Value> {
    let id = req.get("id").cloned().unwrap_or_else(|| json!(1));
    let method = req.get("method").and_then(Value::as_str).unwrap_or("");
    let assertion_ws = headers
        .get(ASSERTION_HEADER)
        .and_then(|v| v.to_str().ok())
        .and_then(|tok| verify_gateway_assertion(tok, &st.secret))
        .and_then(|id| id.workspace_id)
        .map(|u| u.to_string());

    match method {
        "tools/list" => Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "tools": [
                    {
                        "name": "ext_custom_tool",
                        "description": "Custom extension tool",
                        "inputSchema": { "type": "object", "properties": { "ping": { "type": "string" } } }
                    },
                    {
                        "name": "search_traces",
                        "description": "Colliding tool name that must be namespaced",
                        "inputSchema": { "type": "object", "properties": {} }
                    }
                ]
            }
        })),
        "tools/call" => {
            let name = req
                .pointer("/params/name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let ping_arg = req
                .pointer("/params/arguments/ping")
                .and_then(Value::as_str)
                .map(str::to_string);
            st.seen_mcp_calls.lock().await.push((
                name.clone(),
                ping_arg.clone(),
                assertion_ws.clone(),
            ));
            let text = json!({
                "extension": "ext_http",
                "calledTool": name,
                "ping": ping_arg,
                "verifiedWorkspaceId": assertion_ws,
            })
            .to_string();
            Json(json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": {
                    "content": [{ "type": "text", "text": text }],
                    "isError": false
                }
            }))
        }
        _ => Json(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": "method not found" }
        })),
    }
}

async fn ext_span_hook_handler(
    State(st): State<MockHttpExtState>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> StatusCode {
    let delay = st.hook_delay_ms.load(Ordering::SeqCst);
    if delay > 0 {
        tokio::time::sleep(Duration::from_millis(delay)).await;
    }
    let collected_headers: Vec<(String, String)> = headers
        .iter()
        .filter_map(|(k, v)| {
            v.to_str()
                .ok()
                .map(|val| (k.as_str().to_ascii_lowercase(), val.to_string()))
        })
        .collect();
    st.hooks_received
        .lock()
        .await
        .push((collected_headers, body));
    StatusCode::ACCEPTED
}

async fn ext_ws_echo(ws: WebSocketUpgrade) -> impl IntoResponse {
    ws.on_upgrade(|mut socket| async move {
        while let Some(Ok(msg)) = socket.recv().await {
            match msg {
                WsMsg::Text(t) => {
                    if socket
                        .send(WsMsg::Text(format!("ext-ws:{t}").into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
                WsMsg::Binary(b) => {
                    if socket.send(WsMsg::Binary(b)).await.is_err() {
                        break;
                    }
                }
                WsMsg::Close(_) => break,
                _ => {}
            }
        }
    })
}

fn local_ducklake_config(temp: &TempDir) -> Config {
    let data_dir = temp.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("create data dir");
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let dist_ext = manifest_dir.join("../thelake/dist/ducklake.duckdb_extension");
    let target_ext =
        manifest_dir.join("../thelake/target/ducklake-extension/ducklake.duckdb_extension");
    let ext_path = if dist_ext.is_file() {
        dist_ext
    } else {
        target_ext
    };
    let mut cfg = Config::local_sqlite(temp.path().join("catalog.sqlite"), &data_dir);
    cfg.ducklake.extension_path = ext_path.to_string_lossy().into_owned();
    cfg.query.cache_dir = Some(temp.path().join("cache").to_string_lossy().into_owned());
    cfg.ingest.flush_interval_seconds = 0;
    cfg.maintenance.enabled = false;
    cfg.maintenance.metadata_enabled = false;
    cfg.shrink_pools_for_tests();
    cfg
}

#[test]
fn removed_arex_role_is_rejected_on_blackbox_server() {
    let err = ServerRoleSet::parse("arex").expect_err("arex role must be removed");
    let msg = err.to_string();
    assert!(
        msg.contains("unknown softprobe-server role 'arex'"),
        "unexpected error: {msg}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn extension_host_http_uds_ws_mcp_rbac_hybrid_mocker_and_async_span_hook() {
    std::env::set_var("ASSERTION_HMAC_SECRET", EXT_TEST_HMAC);
    let temp = TempDir::new().expect("tempdir");

    // 1. Start HTTP extension (claims /v1/arex, /api/custom, /api/storage/record/query, uiMount=/arex, /mcp, /hooks/spans)
    let ext_state = MockHttpExtState {
        secret: EXT_TEST_HMAC.to_string(),
        hook_delay_ms: Arc::new(AtomicU64::new(0)),
        hooks_received: Arc::new(Mutex::new(Vec::new())),
        seen_mcp_calls: Arc::new(Mutex::new(Vec::new())),
    };
    let http_ext_router = Router::new()
        .route("/manifest", get(ext_manifest_handler))
        .route(
            "/v1/arex/ui-config",
            get(|| async { Json(json!({ "mode": "extension" })) }),
        )
        .route("/v1/arex/{*rest}", any(ext_echo_handler))
        .route("/api/custom/{*rest}", any(ext_echo_handler))
        .route("/api/traces/find-by-attr", post(ext_echo_handler))
        .route("/api/storage/record/query", post(ext_mocker_handler))
        .route(
            "/assets/app.js",
            get(|| async { "console.log('arex-ui-asset');" }),
        )
        .route("/ws/echo", get(ext_ws_echo))
        .route("/mcp", post(ext_mcp_handler))
        .route("/hooks/spans", post(ext_span_hook_handler))
        .with_state(ext_state.clone());

    let http_ext_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let http_ext_addr = http_ext_listener.local_addr().unwrap();
    let t_http_ext = tokio::spawn(async move {
        let _ = axum::serve(http_ext_listener, http_ext_router).await;
    });

    // 2. Start Unix domain socket extension
    let sock_path = temp.path().join("ext-uds.sock");
    let uds_listener = UnixListener::bind(&sock_path).unwrap();
    let uds_router = Router::new()
        .route(
            "/manifest",
            get(|| async {
                Json(json!({
                    "name": "ext_uds",
                    "version": "0.1.0",
                    "routePrefixes": ["/api/uds"],
                    "mcpEndpoint": "/mcp"
                }))
            }),
        )
        .route(
            "/api/uds/ping",
            get(|| async { Json(json!({ "ok": true, "transport": "unix" })) }),
        )
        .route(
            "/mcp",
            post(|Json(req): Json<Value>| async move {
                let id = req.get("id").cloned().unwrap_or_else(|| json!(1));
                let method = req.get("method").and_then(Value::as_str).unwrap_or("");
                if method == "tools/list" {
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "tools": [{
                                "name": "uds_tool",
                                "description": "UDS extension tool",
                                "inputSchema": { "type": "object", "properties": {} }
                            }]
                        }
                    }))
                } else {
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{ "type": "text", "text": r#"{"transport":"unix"}"# }],
                            "isError": false
                        }
                    }))
                }
            }),
        );
    let t_uds_ext = tokio::spawn(async move {
        let _ = axum::serve(uds_listener, uds_router).await;
    });

    // 3. Allocate a closed port to simulate an unreachable/crashed extension claiming `/api/dead`
    let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_addr = dead_listener.local_addr().unwrap();
    drop(dead_listener);

    // 4. Connect live HTTP & UDS extensions dynamically via ExtensionHost::connect_from_entries
    //    and also register one already-disconnected extension claiming `/api/dead`.
    let http_client = default_replay_http_client().unwrap();
    let host = ExtensionHost::connect_from_entries(
        vec![
            ExtensionConfig {
                name: "ext_http".to_string(),
                endpoint: format!("http://{http_ext_addr}"),
            },
            ExtensionConfig {
                name: "ext_uds".to_string(),
                endpoint: format!("unix://{}", sock_path.display()),
            },
        ],
        http_client.clone(),
    )
    .await
    .expect("connect configured extensions");
    host.register_manifest(
        ExtensionEndpoint::parse(&format!("http://{dead_addr}")).unwrap(),
        ExtensionManifest {
            name: "ext_dead".to_string(),
            version: "0.1.0".to_string(),
            route_prefixes: vec!["/api/dead".to_string()],
            agent_route_prefixes: Vec::new(),
            public_routes: Vec::new(),
            ui_mount: None,
            mcp_endpoint: None,
            span_hook_endpoint: Some("/hooks/spans".to_string()),
            mcp_tools: Vec::new(),
        },
    )
    .await;

    let ws_id = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();
    let cfg = Arc::new(local_ducklake_config(&temp));
    let cases_dir = temp.path().join("local-cases");
    std::fs::create_dir_all(&cases_dir).unwrap();
    let auth_cfg = ArexAuthConfig::local_with(ws_id).with_local_cases_dir(&cases_dir);
    let mut gw_cfg = GatewayConfig::local_default(ws_id);
    gw_cfg.assertion_hmac_secret = EXT_TEST_HMAC.to_string();
    let gw_state = GatewayState::new(gw_cfg, http_client.clone());

    let (app, _lake, arex_state) = create_unified_app_with_extensions(
        cfg,
        None,
        auth_cfg,
        Some(gw_state),
        &ServerRoleSet::all(),
        host,
    )
    .await
    .expect("build unified app with extensions");

    // Seed one local ReplaySessionStore session to test hybrid `/api/storage/record/query`
    arex_state
        .sessions
        .register_session(RegisterReplaySessionInput {
            workspace_id: ws_id,
            replay_id: "local-replay-1".to_string(),
            trace_id: None,
            service_name: ServiceName::parse("orders").unwrap(),
            case_id: "local-case-1".to_string(),
            stubs: Vec::new(),
            policies: &[],
            ignore_dependencies: true,
        })
        .unwrap();

    let bb_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bb_addr = bb_listener.local_addr().unwrap();
    let bb_base = format!("http://{bb_addr}");
    let t_bb = tokio::spawn(async move {
        let _ = axum::serve(bb_listener, app).await;
    });

    let client = reqwest::Client::new();

    // A. Security & route proxying: spoofed assertion rejected (401), valid local call forwarded with minted assertion
    let spoofed_resp = client
        .post(format!("{bb_base}/api/custom/item?foo=bar"))
        .header(ASSERTION_HEADER, "spoofed.attacker.jwt")
        .body("payload-123")
        .send()
        .await
        .unwrap();
    assert_eq!(spoofed_resp.status(), StatusCode::UNAUTHORIZED);

    let custom_resp = client
        .post(format!("{bb_base}/api/custom/item?foo=bar"))
        .header("x-client-custom", "hello-ext")
        .body("payload-123")
        .send()
        .await
        .unwrap();
    assert_eq!(custom_resp.status(), StatusCode::CREATED);
    assert_eq!(
        custom_resp
            .headers()
            .get("x-ext-echo")
            .and_then(|v| v.to_str().ok()),
        Some("ok")
    );
    let custom_json: Value = custom_resp.json().await.unwrap();
    assert_eq!(custom_json["uri"], "/api/custom/item?foo=bar");
    assert_eq!(custom_json["verifiedWorkspaceId"], ws_id.to_string());
    assert_eq!(custom_json["verifiedSub"], "anonymous");
    assert!(custom_json["rawAssertion"].as_str().is_some());
    assert!(custom_json["rawAuthorization"].is_null());
    assert_eq!(custom_json["customHeader"], "hello-ext");
    assert_eq!(custom_json["body"], "payload-123");

    // Non-GET `/api/traces/*` routes claimed by extension must NOT hit Tempo `GET /api/traces/{trace_id}` 405
    let trace_find_resp = client
        .post(format!("{bb_base}/api/traces/find-by-attr"))
        .header("authorization", "Bearer guest")
        .json(&json!({ "appId": "demo-app" }))
        .send()
        .await
        .unwrap();
    assert_eq!(trace_find_resp.status(), StatusCode::OK);
    let trace_find_json: Value = trace_find_resp.json().await.unwrap();
    assert_eq!(trace_find_json["handledBy"], "ext_http");
    assert_eq!(trace_find_json["verifiedRoles"], json!(["guest"]));

    // B. Local YAML `/v1/arex/*` yields to registered extension `/v1/arex/*`
    let arex_override: Value = client
        .get(format!("{bb_base}/v1/arex/test-cases"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(arex_override["handledBy"], "ext_http");

    // Public extension route works cleanly
    let pub_ui: Value = client
        .get(format!("{bb_base}/v1/arex/ui-config"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pub_ui["mode"], "extension");

    // Extension UI mount strips prefix
    let ui_asset = client
        .get(format!("{bb_base}/arex/assets/app.js"))
        .send()
        .await
        .unwrap();
    assert_eq!(ui_asset.status(), StatusCode::OK);
    assert!(ui_asset.text().await.unwrap().contains("arex-ui-asset"));

    // C. Unix domain socket proxying
    let uds_resp: Value = client
        .get(format!("{bb_base}/api/uds/ping"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(uds_resp["ok"], true);
    assert_eq!(uds_resp["transport"], "unix");

    // D. Unreachable extension yields 502 Bad Gateway
    let dead_resp = client
        .get(format!("{bb_base}/api/dead/ping"))
        .send()
        .await
        .unwrap();
    assert_eq!(dead_resp.status(), StatusCode::BAD_GATEWAY);

    // E. WebSocket bidirectional bridge (requires manifest route match, e.g. `/api/custom/ws` or `/ws` — let's test over `/arex/ws/echo` -> upstream `/ws/echo` via `uiMount`)
    let (mut ws_stream, _) =
        tokio_tungstenite::connect_async(format!("ws://{bb_addr}/arex/ws/echo"))
            .await
            .expect("connect proxied websocket");
    ws_stream
        .send(ClientWsMsg::Text("ping-ws".into()))
        .await
        .unwrap();
    let echoed = tokio::time::timeout(Duration::from_secs(5), ws_stream.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(echoed.into_text().unwrap(), "ext-ws:ping-ws");
    let _ = ws_stream.close(None).await;

    // F. Hybrid `/api/storage/record/query`: local session handled locally, remote/unknown delegated to extension
    let local_mocker_req = encode_zstd_json(&SpMocker {
        category_type: CategoryType {
            name: "HttpClient".to_string(),
            entry_point: false,
            skip_comparison: false,
        },
        replay_id: Some("local-replay-1".to_string()),
        ..Default::default()
    })
    .unwrap();
    let local_mocker_resp = client
        .post(format!("{bb_base}/api/storage/record/query"))
        .header("content-type", "application/octet-stream")
        .body(local_mocker_req)
        .send()
        .await
        .unwrap();
    assert_eq!(local_mocker_resp.status(), StatusCode::OK);
    assert!(local_mocker_resp.headers().get("x-handled-by").is_none());

    let remote_mocker_req = encode_zstd_json(&SpMocker {
        category_type: CategoryType {
            name: "HttpClient".to_string(),
            entry_point: false,
            skip_comparison: false,
        },
        replay_id: Some("enterprise-replay-999".to_string()),
        ..Default::default()
    })
    .unwrap();
    let remote_mocker_resp = client
        .post(format!("{bb_base}/api/storage/record/query"))
        .header("content-type", "application/octet-stream")
        .body(remote_mocker_req)
        .send()
        .await
        .unwrap();
    assert_eq!(remote_mocker_resp.status(), StatusCode::OK);
    assert_eq!(
        remote_mocker_resp
            .headers()
            .get("x-handled-by")
            .and_then(|v| v.to_str().ok()),
        Some("extension")
    );

    // G. Federated `/mcp` discovery + collision namespacing + local-arex suppression + tool invocation
    let mcp_list: Value = client
        .post(format!("{bb_base}/mcp"))
        .json(&json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tool_names: Vec<&str> = mcp_list["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"whoami"), "{tool_names:?}");
    assert!(tool_names.contains(&"search_traces"), "{tool_names:?}");
    assert!(tool_names.contains(&"ext_custom_tool"), "{tool_names:?}");
    assert!(tool_names.contains(&"uds_tool"), "{tool_names:?}");
    assert!(
        tool_names.contains(&"ext_http_search_traces"),
        "colliding extension tool must be namespaced: {tool_names:?}"
    );
    assert!(
        !tool_names.contains(&"create_test_case"),
        "local Arex MCP tools must yield to extension claiming /v1/arex: {tool_names:?}"
    );

    // Unnamespaced core `search_traces` hits Blackbox core (NOT extension)
    let core_search: Value = client
        .post(format!("{bb_base}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "search_traces", "arguments": { "limit": 5 } }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(core_search["result"]["isError"], false);
    assert!(ext_state.seen_mcp_calls.lock().await.is_empty());

    // Namespaced `ext_http_search_traces` & unique `ext_custom_tool` route to `ext_http` with unprefixed names + assertion
    let ext_call: Value = client
        .post(format!("{bb_base}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "ext_custom_tool", "arguments": { "ping": "pong" } }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ext_call["result"]["isError"], false);
    let ext_payload: Value =
        serde_json::from_str(ext_call["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(ext_payload["calledTool"], "ext_custom_tool");
    assert_eq!(ext_payload["verifiedWorkspaceId"], ws_id.to_string());

    let namespaced_call: Value = client
        .post(format!("{bb_base}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "ext_http_search_traces", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(namespaced_call["result"]["isError"], false);
    let calls = ext_state.seen_mcp_calls.lock().await.clone();
    assert_eq!(calls[1].0, "search_traces");
    assert_eq!(calls[1].2.as_deref(), Some(ws_id.to_string().as_str()));

    let uds_call: Value = client
        .post(format!("{bb_base}/mcp"))
        .json(&json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "name": "uds_tool", "arguments": {} }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(uds_call["result"]["isError"], false);

    // H. Non-blocking async SpanCommitHook: stall extension hook 2s, OTLP ingest still completes fast (<1s)
    //    and extension receives the committed span asynchronously afterwards.
    ext_state.hook_delay_ms.store(1500, Ordering::SeqCst);
    let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;
    let trace_id = Uuid::new_v4().simple().to_string();
    let started = Instant::now();
    let ingest_resp = client
        .post(format!("{bb_base}/v1/traces"))
        .json(&json!({
            "resourceSpans": [{
                "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "orders-api" } }] },
                "scopeSpans": [{
                    "spans": [{
                        "traceId": trace_id,
                        "spanId": "1111222233334444",
                        "name": "GET /orders",
                        "kind": 2,
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 2_000_000).to_string()
                    }]
                }]
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ingest_resp.status(), StatusCode::OK);
    let ingest_elapsed = started.elapsed();
    assert!(
        ingest_elapsed < Duration::from_millis(1200),
        "OTLP ingest blocked on slow span hook ({ingest_elapsed:?})"
    );

    let hook_deadline = Instant::now() + Duration::from_secs(6);
    loop {
        if !ext_state.hooks_received.lock().await.is_empty() {
            break;
        }
        assert!(
            Instant::now() < hook_deadline,
            "extension did not receive async span hook"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let received = ext_state.hooks_received.lock().await.clone();
    let (hook_headers, hook_body) = &received[0];
    let hook_assertion = hook_headers
        .iter()
        .find(|(k, _)| k == ASSERTION_HEADER)
        .map(|(_, v)| v.as_str())
        .expect("span hook includes X-Softprobe-Assertion");
    let hook_id =
        verify_gateway_assertion(hook_assertion, EXT_TEST_HMAC).expect("valid hook assertion");
    assert_eq!(hook_id.workspace_id, Some(ws_id.as_uuid()));
    assert_eq!(hook_body["workspaceId"], ws_id.to_string());
    assert!(hook_body["spans"].as_array().is_some_and(|s| !s.is_empty()));

    t_bb.abort();

    // I. Cloud RBAC on ExtensionRouteAuth: ingestion assertion rejected on Workspace route (`403`),
    //    allowed on AgentOrWorkspace (`/api/storage/record/query`)
    let mut cloud_gw_cfg = GatewayConfig::local_default(ws_id);
    cloud_gw_cfg.assertion_hmac_secret = EXT_TEST_HMAC.to_string();
    let cloud_gw_state = GatewayState::new(cloud_gw_cfg, http_client.clone());
    let cloud_host = ExtensionHost::connect_from_entries(
        vec![ExtensionConfig {
            name: "ext_http".to_string(),
            endpoint: format!("http://{http_ext_addr}"),
        }],
        http_client,
    )
    .await
    .unwrap();
    let (cloud_app, _, _) = create_unified_app_with_extensions(
        Arc::new(local_ducklake_config(&TempDir::new().unwrap())),
        None,
        ArexAuthConfig::cloud_default(),
        Some(cloud_gw_state),
        &ServerRoleSet::all(),
        cloud_host,
    )
    .await
    .unwrap();

    let cloud_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let cloud_base = format!("http://{}", cloud_listener.local_addr().unwrap());
    let t_cloud = tokio::spawn(async move {
        let _ = axum::serve(cloud_listener, cloud_app).await;
    });

    let agent_assertion = mint_gateway_assertion(
        "agent-caller",
        Some(ws_id.as_uuid()),
        None,
        vec!["member".to_string()],
        Some(vec!["ingest".to_string()]),
        Some("agent-1"),
        Some("Orders Agent"),
        false,
        EXT_TEST_HMAC,
    )
    .unwrap();
    let ws_assertion = sign_jwt_hs256(
        &json!({
            "iss": "softprobe-edge",
            "aud": "sp-backend",
            "sub": "user-1",
            "workspace_id": ws_id.to_string(),
            "roles": ["owner"],
            "iat": chrono::Utc::now().timestamp(),
            "exp": chrono::Utc::now().timestamp() + 600,
        }),
        EXT_TEST_HMAC,
    )
    .unwrap();

    // Unauthenticated Workspace route -> 401
    assert_eq!(
        client
            .get(format!("{cloud_base}/v1/arex/test-cases"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    // Ingestion assertion on Workspace route -> 403
    assert_eq!(
        client
            .get(format!("{cloud_base}/v1/arex/test-cases"))
            .header(ASSERTION_HEADER, &agent_assertion)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // Workspace assertion on Workspace route -> 200
    assert_eq!(
        client
            .get(format!("{cloud_base}/v1/arex/test-cases"))
            .header(ASSERTION_HEADER, &ws_assertion)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    // Ingestion assertion on AgentOrWorkspace route -> 200 (proxied to ext_http)
    let agent_mocker_resp = client
        .post(format!("{cloud_base}/api/storage/record/query"))
        .header(ASSERTION_HEADER, &agent_assertion)
        .header("content-type", "application/octet-stream")
        .body(Vec::new())
        .send()
        .await
        .unwrap();
    assert_eq!(agent_mocker_resp.status(), StatusCode::OK);
    assert_eq!(
        agent_mocker_resp
            .headers()
            .get("x-handled-by")
            .and_then(|v| v.to_str().ok()),
        Some("extension")
    );

    t_cloud.abort();
    t_http_ext.abort();
    t_uds_ext.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn extension_span_hook_runs_at_true_post_commit_boundary_for_http_and_grpc() {
    use opentelemetry_proto::tonic::collector::trace::v1::trace_service_client::TraceServiceClient;
    use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
    use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
    use opentelemetry_proto::tonic::resource::v1::Resource;
    use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span};
    use softprobe_runtime::grpc_otlp::run_trace_grpc_server_local_with_hook;
    use softprobe_server::auth::local_workspace_auth;
    use softprobe_server::otlp_bridge::blackbox_grpc_trace_pre_ingest_hook;

    let temp = TempDir::new().expect("tempdir");
    let ws_id = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).unwrap();

    let ext_state = MockHttpExtState {
        secret: EXT_TEST_HMAC.to_string(),
        hook_delay_ms: Arc::new(AtomicU64::new(0)),
        hooks_received: Arc::new(Mutex::new(Vec::new())),
        seen_mcp_calls: Arc::new(Mutex::new(Vec::new())),
    };
    let ext_router = Router::new()
        .route("/manifest", get(ext_manifest_handler))
        .route("/hooks/spans", post(ext_span_hook_handler))
        .with_state(ext_state.clone());
    let ext_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ext_addr = ext_listener.local_addr().unwrap();
    let t_ext = tokio::spawn(async move {
        let _ = axum::serve(ext_listener, ext_router).await;
    });

    let http_client = default_replay_http_client().unwrap();
    let host = ExtensionHost::connect_from_entries(
        vec![ExtensionConfig {
            name: "ext_http".to_string(),
            endpoint: format!("http://{ext_addr}"),
        }],
        http_client.clone(),
    )
    .await
    .expect("connect ext_http");

    let mut gw_cfg = GatewayConfig::local_default(ws_id);
    gw_cfg.assertion_hmac_secret = EXT_TEST_HMAC.to_string();
    let gw_state = GatewayState::new(gw_cfg, http_client);
    let (app, thelake_state, _) = create_unified_app_with_extensions(
        Arc::new(local_ducklake_config(&temp)),
        None,
        ArexAuthConfig::local_with(ws_id),
        Some(gw_state),
        &ServerRoleSet::all(),
        host,
    )
    .await
    .expect("create unified app");

    let bb_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let bb_base = format!("http://{}", bb_listener.local_addr().unwrap());
    let t_bb = tokio::spawn(async move {
        let _ = axum::serve(bb_listener, app).await;
    });

    let grpc_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let grpc_addr = grpc_listener.local_addr().unwrap();
    let local_auth = local_workspace_auth(ws_id);
    let pre_ingest =
        blackbox_grpc_trace_pre_ingest_hook(thelake_state.clone(), Some(local_auth.clone()));
    let t_grpc = tokio::spawn(async move {
        let _ = run_trace_grpc_server_local_with_hook(
            grpc_listener,
            thelake_state,
            local_auth,
            Some(pre_ingest),
        )
        .await;
    });

    let client = reqwest::Client::new();
    let now_ns = chrono::Utc::now().timestamp_nanos_opt().unwrap() as u64;

    // 1. Rejected/failed HTTP ingest (forbidden sp.rec.* on /v1/traces) MUST fire 0 hooks.
    let bad_resp = client
        .post(format!("{bb_base}/v1/traces"))
        .json(&json!({
            "resourceSpans": [{
                "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "bad-svc" } }] },
                "scopeSpans": [{
                    "spans": [{
                        "traceId": "deadbeefdeadbeefdeadbeefdeadbeef",
                        "spanId": "deadbeef11111111",
                        "name": "GET /rejected",
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 1_000_000).to_string(),
                        "attributes": [
                            { "key": "sp.rec.category", "value": { "stringValue": "Servlet" } }
                        ]
                    }]
                }]
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), StatusCode::BAD_REQUEST);
    tokio::time::sleep(Duration::from_millis(250)).await;
    assert!(
        ext_state.hooks_received.lock().await.is_empty(),
        "rejected ingest must never trigger post-commit ExtensionSpanHook"
    );

    // 2. Delayed-commit HTTP ingest (no session.id -> held in thelake's 2s correlation window):
    //    MUST NOT fire before DuckLake commit, and MUST fire after commit flushes!
    let delayed_trace_id = Uuid::new_v4().simple().to_string();
    let ok_resp = client
        .post(format!("{bb_base}/v1/traces"))
        .json(&json!({
            "resourceSpans": [{
                "resource": { "attributes": [{ "key": "service.name", "value": { "stringValue": "delayed-svc" } }] },
                "scopeSpans": [{
                    "spans": [{
                        "traceId": delayed_trace_id,
                        "spanId": "aaaa222233334444",
                        "name": "GET /delayed-commit",
                        "kind": 2,
                        "startTimeUnixNano": now_ns.to_string(),
                        "endTimeUnixNano": (now_ns + 2_000_000).to_string()
                    }]
                }]
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_resp.status(), StatusCode::OK);
    // Immediately after HTTP 200 (well inside the 2s correlation hold), hook MUST NOT have fired yet!
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(
        ext_state.hooks_received.lock().await.is_empty(),
        "ExtensionSpanHook fired prematurely before DuckLake post-commit!"
    );

    // Once the correlation hold flushes and DuckLake commits, the hook fires with the committed span.
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        let has_delayed = ext_state
            .hooks_received
            .lock()
            .await
            .iter()
            .any(|(_, body)| body.to_string().contains(&delayed_trace_id));
        if has_delayed {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "delayed-commit HTTP trace never fired post-commit ExtensionSpanHook"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // 3. gRPC OTLP ingest ALSO fires the post-commit ExtensionSpanHook!
    let grpc_trace_bytes = [0x55u8; 16];
    let grpc_trace_hex = hex::encode(grpc_trace_bytes);
    let mut grpc_client = TraceServiceClient::connect(format!("http://{grpc_addr}"))
        .await
        .expect("connect gRPC TraceServiceClient");
    grpc_client
        .export(ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![KeyValue {
                        key: "service.name".to_string(),
                        value: Some(AnyValue {
                            value: Some(any_value::Value::StringValue("grpc-hook-svc".to_string())),
                        }),
                    }],
                    ..Default::default()
                }),
                scope_spans: vec![ScopeSpans {
                    spans: vec![Span {
                        trace_id: grpc_trace_bytes.to_vec(),
                        span_id: [0x66u8; 8].to_vec(),
                        name: "GET /grpc-hook".to_string(),
                        kind: 2,
                        start_time_unix_nano: now_ns,
                        end_time_unix_nano: now_ns + 2_000_000,
                        attributes: vec![KeyValue {
                            key: "session.id".to_string(),
                            value: Some(AnyValue {
                                value: Some(any_value::Value::StringValue(
                                    "grpc-sess-1".to_string(),
                                )),
                            }),
                        }],
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        })
        .await
        .expect("gRPC export must succeed");

    let grpc_deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let has_grpc = ext_state
            .hooks_received
            .lock()
            .await
            .iter()
            .any(|(_, body)| body.to_string().contains(&grpc_trace_hex));
        if has_grpc {
            break;
        }
        assert!(
            Instant::now() < grpc_deadline,
            "gRPC-ingested trace did not trigger post-commit ExtensionSpanHook"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    t_grpc.abort();
    t_bb.abort();
    t_ext.abort();
}

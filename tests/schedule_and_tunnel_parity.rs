#[path = "arex/support.rs"]
mod support;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use reqwest::StatusCode;
use serde_json::{json, Value};
use sha2::Sha256;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use softprobe_server::auth::ArexAuthConfig;
use softprobe_server::repo::ArexRepository;
use softprobe_server::routes::create_unified_app;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::sync::OnceCell;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use uuid::Uuid;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const RECORDING_SECRET: &str = "schedule-tunnel-recording-secret";
const TEST_HMAC_SECRET: &str = "schedule-tunnel-parity-hmac-secret";

struct SharedServer {
    base_url: String,
    ws_base_url: String,
    client: reqwest::Client,
    _temp: TempDir,
}

static SERVER: OnceCell<SharedServer> = OnceCell::const_new();

async fn shared_server() -> &'static SharedServer {
    SERVER
        .get_or_init(|| async {
            std::env::set_var("ASSERTION_HMAC_SECRET", TEST_HMAC_SECRET);
            std::env::set_var("SOFTPROBE_RECORDING_ASSERTION_SECRET", RECORDING_SECRET);
            let temp = TempDir::new().expect("tempdir");
            let temp_path = temp.path().to_path_buf();
            let (tx, rx) = tokio::sync::oneshot::channel::<std::net::SocketAddr>();

            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .expect("build shared server runtime");
                rt.block_on(async move {
                    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL")
                        .expect("run make test-arex for isolated PostgreSQL");
                    let arex_schema = format!("arex_st_{}", Uuid::new_v4().simple());
                    let lake_schema = format!("lake_st_{}", Uuid::new_v4().simple());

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
                    let (app, _lake_state, _arex_state) = create_unified_app(
                        config,
                        None,
                        repo,
                        ArexAuthConfig::cloud_with_loopback_for_test(),
                    )
                    .await
                    .expect("create unified app");

                    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                        .await
                        .expect("bind listener");
                    let addr = listener.local_addr().unwrap();
                    let _ = tx.send(addr);
                    let _ = axum::serve(listener, app).await;
                });
            });

            let addr = rx.await.expect("receive shared addr");
            SharedServer {
                base_url: format!("http://{addr}"),
                ws_base_url: format!("ws://{addr}"),
                client: reqwest::Client::new(),
                _temp: temp,
            }
        })
        .await
}

fn fresh_workspace_tokens() -> (String, String, String) {
    let ws_a = Uuid::new_v4().to_string();
    let ws_b = Uuid::new_v4().to_string();
    (
        mint_assertion(&ws_a, None, None),
        mint_assertion(&ws_b, None, None),
        mint_assertion(&ws_a, Some("ingest-st"), Some(&["ingest"])),
    )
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
    let secret = if capabilities == Some(&["recording:ingest"][..]) {
        RECORDING_SECRET
    } else {
        TEST_HMAC_SECRET
    };
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
    mac.update(signing_input.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{signing_input}.{sig}")
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn schedule_plans_realtime_queue_noise_diagnostics_and_websocket_tunnel_happy_path() {
    let s = shared_server().await;
    let (assert_a, _, _) = fresh_workspace_tokens();

    let _ = s
        .client
        .post(format!("{}/api/storage/edit/pinned/add", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "m-tun-1",
            "appId": "travel-ota",
            "traceId": "trace-tun-01",
            "categoryType": {"name": "Servlet", "entryPoint": true},
            "operationName": "POST /api/flights/quote",
            "targetRequest": {
                "body": "{\"flight\":\"MU5101\"}",
                "attributes": {"HttpMethod": "POST", "RequestPath": "/api/flights/quote"}
            },
            "targetResponse": {
                "body": "{\"quote\":880}",
                "attributes": {"Status": 200}
            }
        }))
        .send()
        .await
        .unwrap();

    let mut ws_req = format!("{}/api/ws/tunnel?app=travel-ota", s.ws_base_url)
        .into_client_request()
        .unwrap();
    ws_req
        .headers_mut()
        .insert(ASSERTION_HEADER, assert_a.parse().unwrap());
    let (mut ws_stream, _) = tokio_tungstenite::connect_async(ws_req)
        .await
        .expect("connect websocket tunnel");

    let tun_list: Value = s
        .client
        .get(format!("{}/api/ws/tunnel/list", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(tun_list["success"], true);
    assert!(tun_list["tunnels"]
        .as_array()
        .unwrap()
        .contains(&json!("travel-ota")));

    let tunnel_responder = tokio::spawn(async move {
        if let Some(Ok(WsMessage::Text(txt))) = ws_stream.next().await {
            let req_json: Value = serde_json::from_str(&txt).unwrap();
            let req_id = req_json["requestId"].as_str().unwrap().to_string();
            assert_eq!(req_json["path"], "/api/flights/quote");
            let reply = json!({
                "requestId": req_id,
                "statusCode": 200,
                "headers": {"content-type": "application/json"},
                "body": "{\"quote\":880}"
            });
            ws_stream
                .send(WsMessage::Text(reply.to_string().into()))
                .await
                .unwrap();
        }
    });

    let create_res: Value = s
        .client
        .post(format!("{}/api/createPlan", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "tunnel://travel-ota",
            "planName": "Tunnel smoke plan",
            "operationCaseInfoList": [{"operationId":"op-quote","operationName":"POST /api/flights/quote","traceIdList":["trace-tun-01"]}],
            "actionMockPolicies": {"op-quote": {"mockByDefault":true}},
            "sourceProvider": "Pinned"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_res["result"], 1, "createPlan: {create_res}");
    let plan_id = create_res["data"]["replayPlanId"]
        .as_str()
        .unwrap()
        .to_string();
    tunnel_responder.await.unwrap();

    let target = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/flights/quote"))
        .respond_with(ResponseTemplate::new(200).set_body_string("{\"quote\":880}"))
        .mount(&target)
        .await;

    let create_get: Value = s
        .client
        .get(format!(
            "{}/api/createPlan?appId=travel-ota&targetEnv={}&planName=get-plan",
            s.base_url,
            target.uri()
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(create_get["result"], 1);

    let prog: Value = s
        .client
        .get(format!("{}/api/progress?planId={plan_id}", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(prog["result"], 1);
    assert_eq!(prog["data"]["percent"], 100.0);

    let snap: Value = s
        .client
        .get(format!(
            "{}/api/replayPlanSnapshot?planId={plan_id}",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(snap["result"], 1);

    let rerun: Value = s
        .client
        .post(format!("{}/api/reRunPlan", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": plan_id, "targetEnv": target.uri()}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rerun["result"], 1);

    let stop: Value = s
        .client
        .get(format!("{}/api/stopPlan?planId={plan_id}", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(stop["result"], 1);

    let metrics: Value = s
        .client
        .get(format!("{}/api/plan/{plan_id}/runtimeMetrics", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(metrics["result"], 1);

    let pressure: Value = s
        .client
        .get(format!("{}/api/replay/pressure/config", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pressure["result"], 1);

    let rt_plan: Value = s
        .client
        .post(format!("{}/api/createRealTimePlan", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "targetEnv": target.uri()}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rt_plan["result"], 1);

    for q_ep in ["pause", "resume", "status", "remain-count", "clear", "stop"] {
        let qr: Value = s
            .client
            .get(format!(
                "{}/api/queue/control/{q_ep}?appId=travel-ota",
                s.base_url
            ))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(qr["result"], 1, "queue {q_ep}: {qr}");
    }

    for rt_log_ep in ["caseStats", "phases", "sliceDistribution"] {
        let lr = s
            .client
            .get(format!(
                "{}/api/realtime/log/{rt_log_ep}?planId={plan_id}",
                s.base_url
            ))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(lr.status(), StatusCode::OK);
    }

    let rt_query = s
        .client
        .post(format!("{}/api/realtime/log/query", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": plan_id}))
        .send()
        .await
        .unwrap();
    assert_eq!(rt_query.status(), StatusCode::OK);

    let cmp_case: Value = s
        .client
        .post(format!("{}/api/compareCase", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "baseMsg": "{\"quote\":880}",
            "testMsg": "{\"quote\":880}"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cmp_case["result"], 1);

    let q_noise: Value = s
        .client
        .get(format!("{}/api/queryNoise?planId={plan_id}", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_noise["result"], 1);

    let ex_noise: Value = s
        .client
        .post(format!("{}/api/excludeNoise", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "planId": plan_id, "fieldPath": "$.ts"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ex_noise["result"], 1);

    let upd_st: Value = s
        .client
        .post(format!("{}/api/updateCaseStatus", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": plan_id, "caseId": "trace-tun-01", "status": 2}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(upd_st["result"], 1);

    for diag_ep in [
        "/vi/schedule/monitor",
        "/vi/schedule/instances",
        "/vi/schedule/grafana/apps",
    ] {
        let dr = s
            .client
            .get(format!("{}{diag_ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(dr.status(), StatusCode::OK, "{diag_ep}");
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn schedule_and_tunnel_endpoints_reject_invalid_targets_missing_apps_and_unauthenticated_calls(
) {
    let s = shared_server().await;
    let (assert_a, _, ingest_only) = fresh_workspace_tokens();

    for get_ep in [
        "/api/progress?planId=p1",
        "/api/stopPlan?planId=p1",
        "/api/ws/tunnel/list",
        "/vi/schedule/monitor",
    ] {
        let unauth = s
            .client
            .get(format!("{}{get_ep}", s.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let forbidden = s
            .client
            .get(format!("{}{get_ep}", s.base_url))
            .header(ASSERTION_HEADER, &ingest_only)
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
    }

    let ssrf_plan: Value = s
        .client
        .post(format!("{}/api/createPlan", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "http://169.254.169.254/latest/meta-data"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ssrf_plan["result"], 2);

    let blank_app: Value = s
        .client
        .post(format!("{}/api/createPlan", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "", "targetEnv": "https://example.com"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(blank_app["result"], 2);

    let bad_sched_task: Value = s
        .client
        .post(format!("{}/api/config/scheduledTask/add", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "cronExpression": "0 2 * * *",
            "targetEnv": "http://[::ffff:169.254.169.254]/latest"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_sched_task["responseStatusType"]["responseCode"], 1);

    let ws_unauth =
        tokio_tungstenite::connect_async(format!("{}/api/ws/tunnel?app=travel-ota", s.ws_base_url))
            .await;
    assert!(ws_unauth.is_err());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn schedule_plans_and_websocket_tunnels_enforce_strict_workspace_isolation() {
    let s = shared_server().await;
    let (assert_a, assert_b, _) = fresh_workspace_tokens();

    let mut ws_req = format!("{}/api/ws/tunnel?app=ws-a-only-app", s.ws_base_url)
        .into_client_request()
        .unwrap();
    ws_req
        .headers_mut()
        .insert(ASSERTION_HEADER, assert_a.parse().unwrap());
    let (_ws_a_conn, _) = tokio_tungstenite::connect_async(ws_req).await.unwrap();

    let b_tunnels: Value = s
        .client
        .get(format!("{}/api/ws/tunnel/list", s.base_url))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        !b_tunnels["tunnels"]
            .as_array()
            .unwrap()
            .contains(&json!("ws-a-only-app")),
        "Workspace B must never see Workspace A's tunnel: {b_tunnels}"
    );

    let b_hijack: Value = s
        .client
        .post(format!("{}/api/createPlan", s.base_url))
        .header(ASSERTION_HEADER, &assert_b)
        .json(&json!({
            "appId": "ws-a-only-app",
            "targetEnv": "tunnel://ws-a-only-app"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_hijack["result"], 2);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn local_replay_mq_pull_scheduled_tasks_notifications_and_openapi_triggers_happy_path() {
    let s = shared_server().await;
    let (assert_a, _, _) = fresh_workspace_tokens();
    let target = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/orders"))
        .respond_with(ResponseTemplate::new(200).set_body_string("{\"orderId\":\"O-1\"}"))
        .mount(&target)
        .await;
    Mock::given(method("POST"))
        .and(path("/webhook/notify"))
        .respond_with(ResponseTemplate::new(200).set_body_string("ok"))
        .mount(&target)
        .await;

    let _ = s
        .client
        .post(format!("{}/api/storage/edit/pinned/add", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "m-loc-1",
            "appId": "travel-ota",
            "traceId": "trace-loc-01",
            "categoryType": {"name": "Servlet", "entryPoint": true},
            "operationName": "POST /api/orders",
            "targetRequest": {
                "body": "{\"sku\":\"FLIGHT-1\"}",
                "attributes": {"HttpMethod": "POST", "RequestPath": "/api/orders"}
            },
            "targetResponse": {"body": "{\"orderId\":\"O-1\"}", "attributes": {"Status": 200}}
        }))
        .send()
        .await
        .unwrap();

    let q_case: Value = s
        .client
        .post(format!("{}/api/replay/local/queryCaseId", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota", "targetEnv": "local://cli",
            "operationCaseInfoList": [{"operationId":"op-order","operationName":"POST /api/orders","traceIdList":["trace-loc-01"]}],
            "actionMockPolicies": {"op-order": {"mockByDefault":false}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_case["result"], 1);
    let loc_plan_id = q_case["data"]["replayPlanId"].as_str().unwrap().to_string();

    let q_rerun: Value = s
        .client
        .post(format!("{}/api/replay/local/queryReRunCaseId", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": loc_plan_id}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_rerun["result"], 1);

    let sender_params: Value = s
        .client
        .post(format!(
            "{}/api/replay/local/queryReplaySenderParameters",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": loc_plan_id, "caseIds": ["trace-loc-01"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sender_params["result"], 1);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(
            sender_params["data"]["replaySenderParametersMap"]["trace-loc-01"]
                .as_str()
                .unwrap(),
        )
        .unwrap();
    let sender: Value =
        serde_json::from_slice(&zstd::decode_all(bytes.as_slice()).unwrap()).unwrap();
    assert_eq!(sender["operation"], "/api/orders");
    let tid = sender["traceId"].as_str().unwrap();
    assert_eq!(tid.len(), 32);

    let pre: Value = s
        .client
        .post(format!("{}/api/replay/local/preSend", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": loc_plan_id, "caseId": "trace-loc-01"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pre["result"], 1);
    let rid = pre["data"].as_str().unwrap();
    assert_eq!(rid.len(), 16);
    assert_eq!(
        sender["headers"]["traceparent"],
        format!("00-{tid}-{rid}-01")
    );
    assert_eq!(
        sender["headers"]["tracestate"],
        format!("sp=mode:replay;tid:{tid};rid:{rid}")
    );

    let decision = s
        .client
        .post(format!("{}/api/storage/record/mockDecision", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota", "traceId": tid, "replayId": rid,
            "categoryType": {"name": "HttpClient", "entryPoint": false},
            "operationName": "/ndc/quote"
        }))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let decoded: Value =
        serde_json::from_slice(&zstd::decode_all(decision.as_ref()).unwrap()).unwrap();
    assert_eq!(
        decoded["shouldMock"], false,
        "action policy must use operationId"
    );

    let post_send: Value = s
        .client
        .post(format!("{}/api/replay/local/postSend", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "planId": loc_plan_id,
            "caseId": "trace-loc-01",
            "replayId": pre["data"],
            "statusCode": 200,
            "responseBody": "{\"orderId\":\"O-1\"}"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(post_send["result"], 1);

    let loc_log: Value = s
        .client
        .post(format!("{}/api/replay/local/log", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": loc_plan_id, "logs": ["step 1 ok"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(loc_log["result"], 1);

    let fin: Value = s
        .client
        .get(format!(
            "{}/api/replay/local/finishPlan?planId={loc_plan_id}&realCount=1",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fin["result"], 1);

    let _ = s
        .client
        .post(format!("{}/api/storage/edit/pinned/add", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "m-mq-1",
            "appId": "travel-ota",
            "traceId": "trace-mq-01",
            "categoryType": {"name": "KafkaMessageConsumer", "entryPoint": true},
            "operationName": "orders.created",
            "targetRequest": {"body": "{\"event\":\"created\"}"}
        }))
        .send()
        .await
        .unwrap();

    let mq_poll: Value = s
        .client
        .post(format!("{}/api/replay/mq/poll", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "host": "10.0.0.1", "maxBatch": 5}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mq_poll["result"], 1);

    let mq_ack: Value = s
        .client
        .post(format!("{}/api/replay/mq/ack", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "deliveryId": "mq-1", "success": true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mq_ack["result"], 2);

    let add_task: Value = s
        .client
        .post(format!("{}/api/config/scheduledTask/add", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "st-nightly",
            "appId": "travel-ota",
            "cronExpression": "0 2 * * *",
            "targetEnv": target.uri(),
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(add_task["responseStatusType"]["responseCode"], 0);

    for get_ep in [
        "/api/scheduledTask/list?appId=travel-ota",
        "/api/config/scheduledTask/get/st-nightly",
        "/api/config/scheduledTask/getStatus/st-nightly",
        "/api/config/schedule/editList/appId/travel-ota",
        "/api/config/schedule/useResult/appId/travel-ota",
        "/api/config/schedule/useResultAsList/appId/travel-ota",
        "/api/config/schedule/useResultAsListSimple/appId/travel-ota",
        "/api/config/schedule/useResultAsListSimplePaged/appId/travel-ota",
    ] {
        let r: Value = s
            .client
            .get(format!("{}{get_ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r["responseStatusType"]["responseCode"], 0, "{get_ep}");
    }

    let sched_mod: Value = s
        .client
        .post(format!("{}/api/config/schedule/modify/INSERT", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "sched-cfg-1", "appId": "travel-ota", "sendMaxQps": 15}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sched_mod["responseStatusType"]["responseCode"], 0);

    let sched_batch: Value = s
        .client
        .post(format!(
            "{}/api/config/schedule/batchModify/INSERT",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "items": [{"sendMaxQps": 20}]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sched_batch["responseStatusType"]["responseCode"], 0);

    let run_task: Value = s
        .client
        .post(format!("{}/api/scheduledTask/run", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"taskId": "st-nightly"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(run_task["result"], 1);

    let st_status: Value = s
        .client
        .post(format!(
            "{}/api/config/scheduledTask/updateStatus",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "st-nightly", "enabled": false}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(st_status["responseStatusType"]["responseCode"], 0);

    let st_mod: Value = s
        .client
        .post(format!("{}/api/config/scheduledTask/modify", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "st-nightly", "appId": "travel-ota", "cronExpression": "0 3 * * *"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(st_mod["responseStatusType"]["responseCode"], 0);

    let st_del: Value = s
        .client
        .post(format!("{}/api/config/scheduledTask/delete", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "st-nightly"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(st_del["responseStatusType"]["responseCode"], 0);

    for ch_base in [
        "/api/notification-channels",
        "/openapi/v1/notification-channels",
    ] {
        let ch: Value = s
            .client
            .post(format!("{}{ch_base}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&json!({
                "name": "ops-webhook",
                "type": "WEBHOOK",
                "webhookUrl": format!("{}/webhook/notify", target.uri())
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let ch_id = ch["data"]["id"]
            .as_str()
            .or_else(|| ch["id"].as_str())
            .unwrap()
            .to_string();

        let list_ch = s
            .client
            .get(format!("{}{ch_base}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(list_ch.status(), StatusCode::OK);
        let test_ch = s
            .client
            .post(format!("{}{ch_base}/{ch_id}/test", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(test_ch.status(), StatusCode::OK);

        let del_ch = s
            .client
            .delete(format!("{}{ch_base}/{ch_id}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(del_ch.status(), StatusCode::OK);
    }

    let trig: Value = s
        .client
        .post(format!("{}/openapi/v1/replay-triggers", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": target.uri(),
            "gitSha": "deadbeef"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let trig_plan_id = trig["data"]["planId"]
        .as_str()
        .or_else(|| trig["planId"].as_str())
        .unwrap()
        .to_string();

    let run_get = s
        .client
        .get(format!(
            "{}/openapi/v1/replay-runs/{trig_plan_id}",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(run_get.status(), StatusCode::OK);

    let diag_post = s
        .client
        .post(format!(
            "{}/openapi/v1/replay-runs/{trig_plan_id}/diagnosis",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"summary": "All clean"}))
        .send()
        .await
        .unwrap();
    assert_eq!(diag_post.status(), StatusCode::OK);

    let diag_get = s
        .client
        .get(format!(
            "{}/openapi/v1/replay-runs/{trig_plan_id}/diagnosis",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(diag_get.status(), StatusCode::OK);

    let resend = s
        .client
        .post(format!(
            "{}/openapi/v1/replay-runs/{trig_plan_id}/card/resend",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(resend.status(), StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn local_replay_mq_scheduled_tasks_and_openapi_reject_bad_inputs_ssrf_and_unauthenticated_calls(
) {
    let s = shared_server().await;
    let (assert_a, _, ingest_only) = fresh_workspace_tokens();

    for post_ep in [
        "/api/replay/local/queryCaseId",
        "/api/replay/mq/poll",
        "/openapi/v1/replay-triggers",
    ] {
        let unauth = s
            .client
            .post(format!("{}{post_ep}", s.base_url))
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let forbidden = s
            .client
            .post(format!("{}{post_ep}", s.base_url))
            .header(ASSERTION_HEADER, &ingest_only)
            .json(&json!({}))
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
    }

    let empty_sender: Value = s
        .client
        .post(format!(
            "{}/api/replay/local/queryReplaySenderParameters",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "caseIds": []}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(empty_sender["result"], 2);

    let ssrf_trig = s
        .client
        .post(format!("{}/openapi/v1/replay-triggers", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": "http://169.254.169.254/latest/meta-data"
        }))
        .send()
        .await
        .unwrap();
    assert!(
        ssrf_trig.status() == StatusCode::BAD_REQUEST
            || ssrf_trig.json::<Value>().await.unwrap()["result"] == 2
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn local_replay_mq_queues_scheduled_tasks_and_openapi_runs_isolate_workspaces() {
    let s = shared_server().await;
    let (assert_a, assert_b, _) = fresh_workspace_tokens();

    let _ = s
        .client
        .post(format!("{}/api/config/scheduledTask/add", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "st-ws-a",
            "appId": "travel-ota",
            "cronExpression": "0 1 * * *",
            "targetEnv": "https://example.com"
        }))
        .send()
        .await
        .unwrap();

    let b_tasks: Value = s
        .client
        .get(format!(
            "{}/api/scheduledTask/list?appId=travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(b_tasks["body"].as_array().unwrap().is_empty());

    let _ = s
        .client
        .post(format!("{}/api/notification-channels", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "nc-ws-a",
            "name": "a-only",
            "type": "WEBHOOK",
            "webhookUrl": "https://example.com/hook"
        }))
        .send()
        .await
        .unwrap();

    let b_channels: Value = s
        .client
        .get(format!("{}/api/notification-channels", s.base_url))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let list_b = b_channels["data"]
        .as_array()
        .or_else(|| b_channels.as_array())
        .unwrap();
    assert!(list_b.is_empty());
}

impl SharedServer {
    async fn post_json(&self, token: &str, route: &str, body: Value) -> Value {
        self.client
            .post(format!("{}{route}", self.base_url))
            .header(ASSERTION_HEADER, token)
            .json(&body)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn plan(&self, token: &str, id: &str) -> Value {
        self.client
            .get(format!("{}/v1/arex/replay-plans/{id}", self.base_url))
            .header(ASSERTION_HEADER, token)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn agent_and_mq_replay_require_a_claim_and_the_claiming_hosts_receipt() {
    let s = shared_server().await;
    let ws = Uuid::new_v4().to_string();
    let a = mint_assertion(&ws, None, None);
    let agent = |workspace: &str, id: &str| {
        mint_assertion(workspace, Some(id), Some(&["recording:ingest"]))
    };
    let worker = agent(&ws, "agent-one");
    let other = agent(&ws, "agent-two");
    let b = agent(&Uuid::new_v4().to_string(), "agent-one");
    let heartbeat = json!({"appId":"orders","host":"worker","agentStatus":"WORKING",
        "mqReplayDrivers":["RabbitConsumerReplay","entry:HsbProvider"]});
    let poll = json!({"appId":"orders","host":"worker","maxCommands":1,
        "drivers":heartbeat["mqReplayDrivers"]});
    for (target, category, driver, delivered) in [
        (
            "mq://worker",
            "QMessageConsumer",
            "RabbitConsumerReplay",
            true,
        ),
        ("agent://*", "HsbProvider", "entry:HsbProvider", false),
        ("inproc://*", "HsbProvider", "entry:HsbProvider", true),
        ("agent://worker", "HsbProvider", "entry:HsbProvider", true),
    ] {
        let tid = Uuid::new_v4().simple().to_string();
        let body = json!({"id":format!("entry-{tid}"),"appId":"orders","traceId":tid,
            "categoryType":{"name":category,"entryPoint":true},"operationName":"deliver_order",
            "segmentId":"abcd1234abcd1234",
            "targetRequest":{"body":"{\"id\":27}","type":"Order",
                "attributes":{"Queue":"payments","attempt":3}}});
        let added = s.post_json(&a, "/api/storage/edit/pinned/add", body).await;
        assert_eq!(added["responseStatusType"]["responseCode"], 0, "{added}");
        s.post_json(&worker, "/api/config/agent/agentStatus", heartbeat.clone())
            .await;
        let plan = s
            .post_json(
                &a,
                "/api/createPlan",
                json!({"appId":"orders","targetEnv":target,
            "caseIds":[tid],"sourceProvider":"Pinned"}),
            )
            .await;
        assert_eq!(plan["result"], 1, "{plan}");
        let id = plan["data"]["planId"].as_str().unwrap();
        let pending = tokio::time::timeout(std::time::Duration::from_secs(4), async {
            loop {
                let res = s
                    .client
                    .post(format!("{}/api/config/agent/agentStatus", s.base_url))
                    .header(ASSERTION_HEADER, &worker)
                    .header("if-modified-since", "Fri, 01 Jan 2100 00:00:00 GMT")
                    .json(&heartbeat)
                    .send()
                    .await
                    .unwrap();
                if res.headers().contains_key("x-sp-mq-replay-pending") {
                    break res;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("scheduler did not wake a replay host");
        assert_eq!(pending.status(), StatusCode::NOT_MODIFIED);
        for (token, field, value) in [
            (&b, "host", json!("worker")),
            (&other, "host", json!("worker")),
            (&worker, "host", json!("other")),
            (&worker, "appId", json!("other")),
            (&worker, "drivers", json!(["entry:Servlet"])),
        ] {
            let mut invalid = poll.clone();
            invalid[field] = value;
            let data = s.post_json(token, "/api/replay/mq/poll", invalid).await;
            assert_eq!(data["data"]["commands"], json!([]), "{data}");
        }
        if target == "agent://worker" {
            let stop: Value = s
                .client
                .get(format!("{}/api/stopPlan?planId={id}", s.base_url))
                .header(ASSERTION_HEADER, &a)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(stop["result"], 1);
            assert_eq!(
                s.post_json(&worker, "/api/replay/mq/poll", poll.clone())
                    .await["data"]["commands"],
                json!([])
            );
            assert_eq!(s.plan(&a, id).await["plan"]["status"], "stopped");
            continue;
        }
        let polled = s
            .post_json(&worker, "/api/replay/mq/poll", poll.clone())
            .await;
        let command = &polled["data"]["commands"][0];
        assert_eq!(command["recordedTraceId"], tid, "{polled}");
        assert_eq!(command["recordedBody"], "{\"id\":27}");
        assert_eq!(command["planId"], id);
        assert_eq!(command["segmentId"], "abcd1234abcd1234");
        assert!(command["expiresAtMillis"].as_i64() > polled["data"]["serverTimeMillis"].as_i64());
        if category == "QMessageConsumer" {
            assert_eq!(command["queue"], "payments");
            assert!(command["driver"].is_null());
        } else {
            assert_eq!(command["driver"], driver);
            assert_eq!(command["recordedRequestType"], "Order");
            assert_eq!(command["recordedRequestAttributes"]["attempt"], "3");
        }
        let repeated = s
            .post_json(&worker, "/api/replay/mq/poll", poll.clone())
            .await;
        assert_eq!(repeated["data"]["commands"], json!([]));
        let ack = json!({"commandId":command["id"],"host":"worker","driver":driver,
            "delivered":true,"outcome":if delivered {"delivered: accepted"} else {"refused: failed"}});
        for (token, host) in [(&b, "worker"), (&other, "worker"), (&worker, "other")] {
            let mut wrong = ack.clone();
            wrong["host"] = json!(host);
            assert_eq!(
                s.post_json(token, "/api/replay/mq/ack", wrong).await["result"],
                2
            );
        }
        let mut wrong_driver = ack.clone();
        wrong_driver["driver"] = json!("AnotherConsumer");
        assert_eq!(
            s.post_json(&worker, "/api/replay/mq/ack", wrong_driver)
                .await["result"],
            2
        );
        let before = s.plan(&a, id).await;
        assert_eq!(before["plan"]["status"], "running");
        assert_eq!(before["items"][0]["replayTraceId"], command["replayId"]);
        assert_eq!(
            s.post_json(&worker, "/api/replay/mq/ack", ack.clone())
                .await["result"],
            1
        );
        assert_eq!(
            s.post_json(&worker, "/api/replay/mq/ack", ack).await["result"],
            2
        );
        let after = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            loop {
                let p = s.plan(&a, id).await;
                if p["plan"]["status"] != "running" {
                    break p;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            after["plan"]["status"],
            if delivered { "completed" } else { "failed" },
            "{after}"
        );
        assert_eq!(
            after["items"][0]["status"],
            if delivered { "passed" } else { "error" }
        );
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn recorded_replay_uses_only_the_signing_key_from_its_workspace() {
    use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_ASN1};
    let s = shared_server().await;
    let (a, b, _) = fresh_workspace_tokens();
    let mut keys = Vec::new();
    for auth in [&a, &b] {
        let load = s
            .post_json(
                auth,
                "/api/config/agent/load",
                json!({"appId":"agent","host":"worker"}),
            )
            .await;
        let ext = &load["body"]["extendField"];
        assert_eq!(ext["sp.replay.sig.mode"], "enforce");
        let jwks: Value = s
            .client
            .get(format!("{}/api/config/agent/replay-sig/jwks", s.base_url))
            .header(ASSERTION_HEADER, auth)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(ext["sp.replay.sig.envId"], jwks["envId"]);
        let public = &jwks["keys"][0];
        assert_eq!(public["kid"], jwks["activeKid"]);
        assert!(public.get("d").is_none());
        let mut point = vec![4u8];
        for coordinate in ["x", "y"] {
            point.extend(
                URL_SAFE_NO_PAD
                    .decode(public[coordinate].as_str().unwrap())
                    .unwrap(),
            );
        }
        keys.push((jwks, UnparsedPublicKey::new(&ECDSA_P256_SHA256_ASN1, point)));
    }
    assert_ne!(keys[0].0["activeKid"], keys[1].0["activeKid"]);
    let tid = Uuid::new_v4().simple().to_string();
    let target = MockServer::start().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200))
        .mount(&target)
        .await;
    s.post_json(&a,"/api/storage/edit/pinned/add",json!({
        "appId":"agent","traceId":tid,"categoryType":{"name":"Servlet","entryPoint":true},
        "operationName":"POST /signed","targetRequest":{"attributes":{"HttpMethod":"POST","RequestPath":"/signed"}}
    })).await;
    let plan = s
        .post_json(
            &a,
            "/api/createPlan",
            json!({
                "appId":"agent","caseIds":[tid],"sourceProvider":"Pinned","targetEnv":target.uri(),
                "trafficColoring":{"X-Sp-Replay-Sig":"forged","x-sp-Gateway-replay-Sig":"stale"}
            }),
        )
        .await;
    assert_eq!(plan["result"], 1, "{plan}");
    let requests = target.received_requests().await.unwrap();
    assert_eq!(requests.len(), 1);
    let headers = &requests[0].headers;
    assert!(!headers.contains_key("x-sp-gateway-replay-sig"));
    assert_eq!(headers.get_all("x-sp-replay-sig").iter().count(), 1);
    let sig = headers["x-sp-replay-sig"].to_str().unwrap();
    let parts: Vec<_> = sig.split('.').collect();
    assert_eq!(parts.len(), 4);
    assert_eq!(parts[0], "v1");
    assert_eq!(parts[1], keys[0].0["activeKid"]);
    assert!(parts[2].parse::<i64>().unwrap() > Utc::now().timestamp());
    let raw = URL_SAFE_NO_PAD.decode(parts[3]).unwrap();
    let rid = headers["sp-replay-id"].to_str().unwrap();
    let env_id = keys[0].0["envId"].as_str().unwrap();
    let input = format!("v1|{rid}|{tid}|replay|{env_id}|agent|{}", parts[2]);
    keys[0].1.verify(input.as_bytes(), &raw).unwrap();
    assert!(keys[1].1.verify(input.as_bytes(), &raw).is_err());
    assert!(keys[0]
        .1
        .verify(input.replace("agent", "other").as_bytes(), &raw)
        .is_err());
}

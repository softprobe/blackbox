use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use tokio::net::{TcpListener, TcpStream};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message as Ws},
    MaybeTlsStream, WebSocketStream,
};
use wire::digest;

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
const DRIVER: &str = "driver-credential-for-injection-tests";
const AGENT: &str = "agent-credential-for-injection-tests";
const CHILD: &str = "child-credential-for-injection-tests";
const SESSION: &str = "8c21158a-6a6b-4e4a-a000-53af64fffb36";
const RID: &str = "11111111111111111111111111111111";
const TID: &str = "1234567890abcdef1234567890abcdef";
const QUERY: &str = "/api/storage/record/query";
const ENTER: &str = "/api/inject/v1/agent/enter";
const RPC: &str = "/api/inject/v1/agent/rpc";
const PLAN: &str = r#"{"targets":{"charge":{"entry":"/buy","service":"pay","path":"/debit"}},"capabilities":["json","raw","timeout","fail"],"sampleDigests":{}}"#;

fn catalog() -> Value {
    json!({
        "tenant":"local","app":"store","build":"classic","origin":"http://store","entryService":"store",
        "services":{"pay":"http://pay"},"operations":[{"operation":"payment","entry":"/buy","service":"pay","path":"/debit",
            "client":"resttemplate","fields":["amount","cardLast4"]}],
        "samples":{"example":{"tenant":"local","app":"store","build":"classic","operation":"payment",
            "body":{"order":{"amount":22,"secret":"hidden"}},"fields":["order.amount"]}},
        "trustedHops":[{"entryService":"stock","credential":"SP_STOCK_KEY","origin":"http://stock","method":"POST","path":"/reserve"}]
    })
}

fn frame(kind: &str, request_id: &str, generation: u64, payload: Value) -> Value {
    let mut data = json!({"version":1,"type":kind,"requestId":request_id,"sessionId":SESSION,"deadlineMs":now()+10_000,"payload":payload});
    if generation > 0 {
        data["generation"] = json!(generation);
    }
    data
}

async fn receive(socket: &mut Socket) -> Value {
    let msg = timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(msg.to_text().unwrap()).unwrap()
}

async fn write(socket: &mut Socket, data: &Value) {
    socket
        .send(Ws::Text(data.to_string().into()))
        .await
        .unwrap();
}

struct Server {
    url: String,
    http: reqwest::Client,
}

impl Server {
    async fn start() -> Self {
        let config = Catalog::parse(catalog().to_string().as_bytes()).unwrap();
        let relay = Relay::new(config, |name| {
            Ok(match name {
                "SP_TOKEN" => DRIVER,
                "SP_INGESTION_KEY" => AGENT,
                "SP_STOCK_KEY" => CHILD,
                _ => unreachable!(),
            }
            .into())
        })
        .unwrap();
        let app = routes(
            Router::new().route(QUERY, post(|| async { "recorded" })),
            relay,
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        Self {
            url,
            http: reqwest::Client::new(),
        }
    }

    fn post(&self, path: &str, token: &str, body: &Value) -> reqwest::RequestBuilder {
        self.http
            .post(format!("{}{path}", self.url))
            .bearer_auth(token)
            .json(body)
            .timeout(Duration::from_secs(3))
    }

    async fn request(&self, path: &str, token: &str, body: &Value) -> Value {
        self.post(path, token, body)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn register(&self) -> (Socket, Value) {
        self.register_for(60_000).await
    }

    async fn register_for(&self, ttl_ms: u64) -> (Socket, Value) {
        let mut request = format!("{}/api/ws/inject/v1", self.url.replace("http:", "ws:"))
            .into_client_request()
            .unwrap();
        request.headers_mut().insert(
            header::AUTHORIZATION,
            format!("Bearer {DRIVER}").parse().unwrap(),
        );
        let (mut socket, _) = connect_async(request).await.unwrap();
        let mut plan: Value = serde_json::from_str(PLAN).unwrap();
        plan["app"] = json!("store");
        plan["build"] = json!("classic");
        plan["ttlMs"] = json!(ttl_ms);
        plan["planDigest"] = json!(digest(PLAN));
        write(&mut socket, &frame("REGISTER", "init", 0, plan)).await;
        let response = receive(&mut socket).await;
        (socket, response)
    }

    async fn announce(&self) {
        let ready = self
            .request(
                "/api/inject/v1/agent/ready",
                AGENT,
                &json!({"clients":[
                    {"client":"resttemplate","version":"6","capabilities":CAPABILITIES}
                ]}),
            )
            .await;
        assert_eq!(ready["entryService"], "store");
    }

    async fn open(&self) -> (Socket, u64) {
        self.announce().await;
        let (ws, ready) = self.register().await;
        assert_eq!(ready["type"], "READY");
        let generation = ready["generation"].as_u64().unwrap();
        let entry = self.request(ENTER, AGENT, &root()).await;
        assert_eq!(entry["targets"][0]["operation"], "charge");
        assert_eq!(entry["generation"], generation);
        (ws, generation)
    }
}

fn root() -> Value {
    json!({"sessionId":SESSION,"traceId":TID,"replayId":RID,"parentSpanId":"aaaaaaaaaaaaaaaa",
        "origin":"http://store","method":"POST","path":"/buy"})
}

fn call(generation: u64) -> Value {
    json!({"categoryType":{"name":"HttpClient"},"id":"call","spanId":"bbbbbbbbbbbbbbbb",
        "traceId":TID,"replayId":RID,"operationName":"charge","targetResponse":null,"targetRequest":{
        "body":STANDARD.encode(r#"{"amount":22}"#),"attributes":{"client":"resttemplate","HttpMethod":"POST",
        "url":"http://pay/debit","present":["amount","cardLast4"],"generation":generation,"sessionId":SESSION,
        "deadlineMs":now()+10_000,"budgetMs":5000,"requestId":"query"}}})
}

#[test]
fn catalog_rejects_ambiguous_or_unsafe_targets() {
    let mut cfg = catalog();
    for invalid in [
        "http://pay/../a",
        "http://user@pay",
        "https://pay?q=1",
        "ftp://pay",
    ] {
        cfg["services"]["pay"] = json!(invalid);
        assert!(Catalog::parse(cfg.to_string().as_bytes()).is_err());
    }
    let mut cfg = catalog();
    let op = cfg["operations"][0].clone();
    cfg["operations"].as_array_mut().unwrap().push(op);
    assert!(Catalog::parse(cfg.to_string().as_bytes()).is_err());
    let cfg = Catalog::parse(catalog().to_string().as_bytes()).unwrap();
    assert!(Relay::new(cfg, |_| Ok(AGENT.into())).is_err());
}

#[tokio::test]
async fn recorded_ids_avoid_live_routing_and_role_secrets_are_disjoint() {
    let server = Server::start().await;
    let mut query = call(1);
    query["replayId"] = json!("cccccccccccccccc");
    let ordinary = server.post(QUERY, DRIVER, &query).send().await.unwrap();
    assert_eq!(ordinary.text().await.unwrap(), "recorded");
    assert_eq!(
        server
            .post(QUERY, DRIVER, &call(1))
            .send()
            .await
            .unwrap()
            .status(),
        DENIED
    );
    let endpoint = format!("{}/api/inject/v1/samples/example", server.url);
    assert_eq!(
        server
            .http
            .get(&endpoint)
            .bearer_auth(AGENT)
            .send()
            .await
            .unwrap()
            .status(),
        DENIED
    );
    let sample: Value = server
        .http
        .get(endpoint)
        .bearer_auth(DRIVER)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sample["body"], json!({"order":{"amount":22}}));
    assert_eq!(sample["digest"], digest(sample["body"].to_string()));
    assert_eq!(
        server.register().await.1["payload"]["code"],
        "OWNER_UNREACHABLE"
    );
    let (mut ws, _) = server.open().await;
    assert_eq!(server.register().await.1["payload"]["code"], "STALE_OWNER");
    ws.close(None).await.unwrap();
    let _ = ws.next().await;
    assert_eq!(
        server
            .post(ENTER, AGENT, &root())
            .send()
            .await
            .unwrap()
            .status(),
        DENIED
    );
    assert_eq!(server.register().await.1["payload"]["code"], "STALE_OWNER");
}

async fn evidence(server: &Server, socket: &mut Socket, request: Value) {
    let result = tokio::spawn(server.post(RPC, AGENT, &request).send());
    let mut ack = receive(socket).await;
    assert_eq!(ack, request);
    ack["type"] = json!("ACK");
    ack["payload"] = json!({"forType":request["type"]});
    write(socket, &ack).await;
    let actual: Value = result.await.unwrap().unwrap().json().await.unwrap();
    assert_eq!(actual, ack);
}

fn end(generation: u64, service: &str) -> Value {
    frame(
        "ENTRY_END",
        service,
        generation,
        json!({"traceId":TID,"replayId":RID,"spanId":"cccccccccccccccc",
        "service":service,"gap":false,"pending":0}),
    )
}

#[tokio::test]
async fn only_registered_calls_reach_the_driver_and_retries_share_one_decision() {
    let server = Server::start().await;
    let (mut socket, g) = server.open().await;
    let mut probe = call(g);
    probe["targetResponse"] = json!({"attributes":{"spRealCallProbe":"1"}});
    probe["operationName"] = json!("");
    let known = server.request(QUERY, AGENT, &probe).await;
    assert_eq!(known["targetResponse"]["attributes"]["spServerSkip"], "0");
    assert_eq!(known["operationName"], "charge");
    probe["targetRequest"]["attributes"]["url"] = json!("http://different/debit");
    let other = server.request(QUERY, AGENT, &probe).await;
    assert_eq!(other["targetResponse"]["attributes"]["spServerSkip"], "1");
    let mut req = call(g);
    let first = tokio::spawn(server.post(QUERY, AGENT, &req).send());
    let mut decision = receive(&mut socket).await;
    assert_eq!(decision["type"], "DECIDE");
    assert_eq!(decision["payload"]["call"]["json"], json!({"amount":22}));
    req["targetRequest"]["attributes"]["requestId"] = json!("retry");
    req["targetRequest"]["attributes"]["budgetMs"] = json!(3000);
    let retry = tokio::spawn(server.post(QUERY, AGENT, &req).send());
    let body = " { \"text\": \"é\" }";
    let hash = digest(format!("http\n402\napplication/json\n{body}"));
    decision["type"] = json!("DECISION");
    decision["payload"] = json!({"replayId":RID,"traceId":TID,"callId":"call","selectedDigest":hash,
        "decision":{"kind":"json","status":402,"body":body}});
    write(&mut socket, &decision).await;
    for (id, reply) in [("query", first), ("retry", retry)] {
        let response: Value = reply.await.unwrap().unwrap().json().await.unwrap();
        let target = &response["targetResponse"];
        assert_eq!(target["attributes"]["requestId"], id);
        let wrapped: Value = serde_json::from_str(target["body"].as_str().unwrap()).unwrap();
        assert_eq!(wrapped["statusCode"], 402);
        assert_eq!(wrapped["content"], STANDARD.encode(body));
    }
    evidence(
        &server,
        &mut socket,
        frame(
            "RECEIPT",
            "receipt",
            g,
            json!({"traceId":TID,"replayId":RID,"callId":"call",
        "selectedDigest":hash,"deliveredDigest":hash,"outcome":402}),
        ),
    )
    .await;
    evidence(&server, &mut socket, end(g, "store")).await;
    write(
        &mut socket,
        &frame("SEAL", "seal", g, json!({"replayIds":[RID]})),
    )
    .await;
    assert_eq!(receive(&mut socket).await["payload"]["verdict"], "COMPLETE");
    write(&mut socket, &frame("CLOSE", "close", g, json!({}))).await;
    assert_eq!(receive(&mut socket).await["type"], "REVOKED");
}

#[tokio::test]
async fn seal_matches_root_ids_and_waits_for_child_completion() {
    let server = Server::start().await;
    let (mut socket, g) = server.open().await;
    server
        .request("/api/inject/v1/agent/ready", CHILD, &json!({"clients":[]}))
        .await;
    let mut child = root();
    child["origin"] = json!("http://stock");
    child["path"] = json!("/reserve");
    let lease = server.request(ENTER, CHILD, &child).await;
    assert_eq!(lease["propagationOnly"], true);
    assert_eq!(lease["targets"], json!([]));
    evidence(&server, &mut socket, end(g, "store")).await;
    write(
        &mut socket,
        &frame("SEAL", "seal", g, json!({"replayIds":[RID]})),
    )
    .await;
    let mut done = end(g, "stock");
    done["payload"]["gap"] = json!(true);
    assert_eq!(server.request(RPC, CHILD, &done).await["type"], "ACK");
    assert_eq!(receive(&mut socket).await["payload"]["verdict"], "INVALID");

    let server = Server::start().await;
    let (mut socket, g) = server.open().await;
    evidence(&server, &mut socket, end(g, "store")).await;
    write(
        &mut socket,
        &frame("SEAL", "seal", g, json!({"replayIds":[TID]})),
    )
    .await;
    assert_eq!(receive(&mut socket).await["payload"]["verdict"], "INVALID");
}

#[tokio::test]
async fn extra_fields_in_the_projection_fail_closed() {
    let server = Server::start().await;
    let (mut socket, g) = server.open().await;
    let mut req = call(g);
    req["targetRequest"]["body"] = json!(STANDARD.encode(r#"{"amount":22,"secret":"private"}"#));
    assert_eq!(
        server
            .post(QUERY, AGENT, &req)
            .send()
            .await
            .unwrap()
            .status(),
        DENIED
    );
    write(
        &mut socket,
        &frame("SEAL", "seal", g, json!({"replayIds":[RID]})),
    )
    .await;
    assert_eq!(receive(&mut socket).await["payload"]["verdict"], "INVALID");
}

#[test]
fn preserve_array_indices_in_the_java_projection() {
    let body = json!({"items":[{"amount":100,"currency":"USD","secret":"private"},{"amount":50}]});
    let fields = vec!["items.0.amount".to_owned(), "items.0.currency".to_owned()];
    let approved = json!({"items":[{"amount":100,"currency":"USD"}]});
    assert_eq!(catalog::project(&body, &fields, true).unwrap(), approved);
    assert_eq!(
        catalog::project(&approved, &fields, false).unwrap(),
        approved
    );
}

#[test]
fn documented_catalog_matches_the_checkout_operation() {
    let sample = include_str!("../../docs/injection.md")
        .split_once("```json")
        .unwrap()
        .1
        .split_once("```")
        .unwrap()
        .0;
    let config = Catalog::parse(sample.as_bytes()).unwrap();
    assert_eq!(config.entry_service, "shop");
    assert_eq!(config.origin, "http://127.0.0.1:8080");
    let op = &config.operations[0];
    assert_eq!(op.operation, "charge");
    assert_eq!(op.target.entry, "/checkout");
    assert_eq!(op.base_url, "http://127.0.0.1:8082");
    assert_eq!(op.target.path, "/authorize");
    assert_eq!(op.fields, ["amount", "order.id"]);
}

#[tokio::test]
async fn rejected_entries_and_foreign_child_evidence_leave_valid_owner_intact() {
    let server = Server::start().await;
    let (mut ws, g) = server.open().await;
    let mut req = call(g);
    req["targetRequest"]["attributes"]["generation"] = json!(g + 1);
    assert_eq!(
        server
            .post(QUERY, AGENT, &req)
            .send()
            .await
            .unwrap()
            .status(),
        DENIED
    );
    assert_eq!(
        server
            .post(ENTER, AGENT, &root())
            .send()
            .await
            .unwrap()
            .status(),
        DENIED
    );
    server
        .request("/api/inject/v1/agent/ready", CHILD, &json!({"clients":[]}))
        .await;
    let mut child = root();
    child["origin"] = json!("http://stock");
    child["path"] = json!("/reserve");
    server.request(ENTER, CHILD, &child).await;
    let mut wrong = end(g, "stock");
    wrong["payload"]["service"] = json!("store");
    assert_eq!(
        server
            .post(RPC, CHILD, &wrong)
            .send()
            .await
            .unwrap()
            .status(),
        DENIED
    );
    let valid = end(g, "stock");
    for _ in 0..2 {
        assert_eq!(server.request(RPC, CHILD, &valid).await["type"], "ACK");
    }
    evidence(&server, &mut ws, end(g, "store")).await;
    write(
        &mut ws,
        &frame("SEAL", "seal", g, json!({"replayIds":[RID]})),
    )
    .await;
    assert_eq!(receive(&mut ws).await["payload"]["verdict"], "COMPLETE");
}

#[tokio::test]
async fn losing_the_driver_fails_pending_calls_and_retires_the_session() {
    let server = Server::start().await;
    let (mut ws, g) = server.open().await;
    let pending = tokio::spawn(server.post(QUERY, AGENT, &call(g)).send());
    assert_eq!(receive(&mut ws).await["type"], "DECIDE");
    ws.close(None).await.unwrap();
    assert_eq!(pending.await.unwrap().unwrap().status(), DENIED);
    assert_eq!(server.register().await.1["payload"]["code"], "STALE_OWNER");
}

#[tokio::test]
async fn owner_expires_without_new_requests() {
    let server = Server::start().await;
    server.announce().await;
    let (mut ws, ready) = server.register_for(100).await;
    assert_eq!(ready["type"], "READY");
    let ended = timeout(Duration::from_secs(2), ws.next()).await.unwrap();
    assert!(!matches!(ended, Some(Ok(Ws::Text(_)))));
    assert_eq!(
        server
            .post(ENTER, AGENT, &root())
            .send()
            .await
            .unwrap()
            .status(),
        DENIED
    );
    assert_eq!(server.register().await.1["payload"]["code"], "STALE_OWNER");
}

#[test]
fn malformed_driver_errors_and_mismatched_decisions_are_rejected() {
    let mut error: Frame = serde_json::from_value(frame(
        "ERROR",
        "reply",
        7,
        json!({"code":"OWNER_UNREACHABLE","path":"payload"}),
    ))
    .unwrap();
    error.check().unwrap();
    error.payload["code"] = json!("timeout");
    assert!(error.check().is_err());
    error.payload = json!({"code":"HANDLER_ERROR","path":"private body"});
    assert!(error.check().is_err());
    let mut decision: Frame = serde_json::from_value(frame("DECISION","reply",7,json!({"selectedDigest":digest("timeout\nread"),"decision":{"kind":"timeout","phase":"read"}}))).unwrap();
    assert_eq!(
        wire::response(&decision).unwrap().payload_type.as_deref(),
        Some("java.net.SocketTimeoutException")
    );
    decision.payload["selectedDigest"] = json!(digest("unrelated"));
    assert!(wire::response(&decision).is_err());
}

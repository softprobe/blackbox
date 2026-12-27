use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use serde_json::{json, Value};
use softprobe_server::domain::{MockStub, ServiceName, WorkspaceId};
use softprobe_server::mocker::{
    decode_zstd_mocker_response, encode_zstd_json, RegisterReplaySessionInput, ReplaySessionStore,
};
use softprobe_server::routes::build_standalone_mocker_router;
use std::str::FromStr;
use tower::ServiceExt;

const TID: &str = "11112222333344445555666677778888";
const RID: &str = "aaaabbbbccccdddd";

fn workspace() -> WorkspaceId {
    WorkspaceId::from_str("11111111-1111-4111-8111-111111111111").unwrap()
}

fn call(category: &str, operation: &str) -> Value {
    json!({
        "traceId": TID, "replayId": RID, "appId": "orders",
        "categoryType": {"name": category}, "operationName": operation,
        "targetRequest": {"attributes": {"spCallId":"unique-1", "spRealCallAware":"1"}}, "targetResponse": null
    })
}

fn bind(store: &ReplaySessionStore, category: &str, operation: &str, real: bool) {
    let stubs = ["one", "two"]
        .iter()
        .map(|body| {
            serde_json::from_value::<MockStub>(json!({
        "id": body, "category": category, "operationName": operation, "targetResponse":{"body":body}
    })).unwrap()
        })
        .collect();
    store
        .register_session(RegisterReplaySessionInput {
            workspace_id: workspace(),
            replay_id: RID.into(),
            trace_id: Some(TID),
            service_name: ServiceName::parse("orders").unwrap(),
            case_id: "order".into(),
            stubs,
            policies: &[],
            ignore_dependencies: real,
        })
        .unwrap();
}

async fn query(app: &axum::Router, call: &Value, baggage: &str) -> (StatusCode, bool, Value) {
    let resp = app
        .clone()
        .oneshot(
            Request::post("/api/storage/record/query")
                .header("content-type", "application/octet-stream")
                .header("baggage", baggage)
                .body(Body::from(encode_zstd_json(call).unwrap()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resp.status();
    let required = resp.headers().contains_key("mustMock");
    if required {
        assert_eq!(resp.headers()["mustMock"], "");
    }
    let raw = to_bytes(resp.into_body(), 65536).await.unwrap();
    let value = if status.is_success() {
        let mock = decode_zstd_mocker_response(&raw).unwrap();
        serde_json::to_value(mock.target_response).unwrap()
    } else {
        Value::Null
    };
    (status, required, value)
}

#[tokio::test]
async fn recorded_clients_ignore_baggage_without_a_relay_and_deduplicate_calls() {
    for (category, operation) in [
        ("Database", "SELECT"),
        ("Redis", "GET"),
        ("ThriftConsumer", "getOrder"),
        ("QMessageProducer", "order.created"),
    ] {
        let store = ReplaySessionStore::new();
        bind(&store, category, operation, false);
        let app = build_standalone_mocker_router(store.clone(), workspace());
        let mut req = call(category, operation);
        for baggage in ["", "sp.session.id=offline", "sp%2Esession%2Eid=offline"] {
            let (status, required, response) = query(&app, &req, baggage).await;
            assert_eq!(status, StatusCode::OK);
            assert!(!required);
            assert_eq!(
                response["body"], "one",
                "{category} retry consumed another recording"
            );
        }
        req["operationName"] = json!("other");
        assert_eq!(query(&app, &req, "").await.0, StatusCode::BAD_REQUEST);
        req["operationName"] = json!(operation);
        req["targetRequest"]["attributes"]["spCallId"] = json!("unique-2");
        req["traceId"] = json!("22222222222222222222222222222222");
        assert_eq!(query(&app, &req, "").await.0, StatusCode::FORBIDDEN);
        req["traceId"] = json!(TID);
        assert_eq!(query(&app, &req, "").await.2["body"], "two");
        req["targetRequest"]["attributes"]["spCallId"] = json!("unique-3");
        assert!(query(&app, &req, "").await.1);
        let session = store.finish_session(workspace(), RID, Some(TID)).unwrap();
        assert_eq!(session.observed_dependencies.len(), 3);
        assert!(query(&app, &req, "").await.1);
    }
}

fn bind_policy(settings: Value, operation_id: &str, force_real: bool) -> ReplaySessionStore {
    use softprobe_server::mocker::MockSettings;
    let settings: MockSettings = serde_json::from_value(settings).unwrap();
    settings
        .validate(force_real, ["checkout", "search"].into_iter())
        .unwrap();
    let app = serde_json::from_value(json!({
        "workspaceId":workspace(),"id":"app", "serviceName":"orders","kind":"mock_rule",
        "payload":{"mockByDefault":false, "operations":{"forceMock":["HttpClient:/pay"]}},
        "updatedAt": "2026-01-01T00:00:00Z"
    }))
    .unwrap();
    let stubs = [("HttpClient","/pay"),("HttpClient","/tax"),("Database","read"),("ConfigFile","region")]
        .into_iter().map(|(category, operation)| serde_json::from_value(json!({
            "id":operation, "category":category, "operationName":operation, "targetResponse":{"body":"mock"}
        })).unwrap()).collect();
    let store = ReplaySessionStore::new();
    store
        .register_plan_session(
            RegisterReplaySessionInput {
                workspace_id: workspace(),
                replay_id: RID.to_owned(),
                trace_id: Some(TID),
                service_name: ServiceName::parse("orders").unwrap(),
                case_id: "order".into(),
                stubs,
                policies: &[app],
                ignore_dependencies: force_real,
            },
            &settings,
            operation_id,
        )
        .unwrap();
    store
}

fn intercepted(store: &ReplaySessionStore, category: &str, op: &str) -> bool {
    store
        .probe(
            workspace(),
            &serde_json::from_value(call(category, op)).unwrap(),
        )
        .unwrap()
}

#[test]
fn probes_and_preloads_follow_action_plan_and_application_order() {
    let settings = json!({"mockPolicy":{"mockByDefault":false},
        "actionMockPolicies":{"checkout":{"operations":{"forceMock":["HttpClient:/pay"]}}}});
    let store = bind_policy(settings.clone(), "checkout", false);
    assert!(intercepted(&store, "HttpClient", "/pay"));
    assert!(!intercepted(&store, "HttpClient", "/tax"));
    let stubs = store
        .preload(workspace(), RID, TID, Some("orders"))
        .unwrap();
    assert_eq!(stubs.len(), 1);
    assert_eq!(stubs[0].operation_name, "/pay");
    assert!(store
        .preload(workspace(), RID, "other", Some("orders"))
        .is_err());
    assert!(store
        .preload(workspace(), RID, TID, Some("other-app"))
        .is_err());
    assert!(store.preload(workspace(), "expired", TID, None).is_err());
    let plan = bind_policy(settings, "search", false);
    assert!(!intercepted(&plan, "HttpClient", "/pay"));
    let app = bind_policy(json!({"mockPolicy":{}}), "search", false);
    assert!(intercepted(&app, "HttpClient", "/pay"));
    assert!(!intercepted(&app, "HttpClient", "/tax"));
    assert!(!intercepted(&app, "ConfigFile", "region"));
}

#[tokio::test]
async fn force_real_reuses_one_real_call_id_and_does_not_consume_a_recording() {
    let store = bind_policy(json!({}), "checkout", true);
    assert!(!intercepted(&store, "HttpClient", "/pay"));
    assert!(!intercepted(&store, "QMessageProducer", "Mail.send"));
    assert!(intercepted(&store, "HsbConsumer", "pay"));
    assert!(store
        .preload(workspace(), RID, TID, None)
        .unwrap()
        .is_empty());
    let app = build_standalone_mocker_router(store.clone(), workspace());
    let request = call("HttpClient", "/pay");
    let (status, required, marker) = query(&app, &request, "sp.session.id=unused").await;
    assert_eq!(status, StatusCode::OK);
    assert!(!required);
    assert_eq!(marker["attributes"]["skipMock"], true);
    assert!(marker["attributes"]["spRealCallId"].as_str().is_some());
    assert_eq!(marker, query(&app, &request, "").await.2);
    let finished = store.finish_session(workspace(), RID, Some(TID)).unwrap();
    assert_eq!(finished.observed_dependencies.len(), 1);
    assert!(finished.unrecorded_dependencies.is_empty());
}

#[test]
fn wildcard_rules_cannot_release_protected_effects_and_force_wins_on_overlap() {
    let scope = bind_policy(
        json!({"mockPolicy":{"mockByDefault":false, "operations":{
        "forceMock":["HttpClient:/pay/**"],"skipMock":["HttpClient:*","QMessageProducer:*"]}}}),
        "checkout",
        false,
    );
    assert!(intercepted(&scope, "QMessageProducer", "Mail.send"));
    assert!(intercepted(&scope, "HttpClient", "Ftp.put"));
    assert!(intercepted(&scope, "HttpClient", "/pay/card"));
    assert!(!intercepted(&scope, "QMessageProducer", "send"));
    assert!(!intercepted(&scope, "HttpClient", "/tax"));
    let explicit = bind_policy(
        json!({"mockPolicy":{"operations":{"skipMock":["QMessageProducer:Mail.*","HttpClient:Ftp.*"]}}}),
        "checkout",
        false,
    );
    assert!(!intercepted(&explicit, "QMessageProducer", "Mail.send"));
    assert!(!intercepted(&explicit, "HttpClient", "Ftp.put"));
}

#[test]
fn only_the_selected_sql_is_released() {
    let store = bind_policy(
        json!({"mockPolicy":{"mockByDefault":true, "operations":{
        "skipMock":["Database:sql=SELECT id FROM orders WHERE user = *"]}}}),
        "checkout",
        false,
    );
    let mut request = call("Database", "read");
    request["targetRequest"]["body"] = json!("SELECT  id FROM orders WHERE user = 123");
    assert!(!store
        .probe(
            workspace(),
            &serde_json::from_value(request.clone()).unwrap()
        )
        .unwrap());
    request["targetRequest"]["body"] = json!("SELECT id FROM orders WHERE account = 123");
    assert!(store
        .probe(workspace(), &serde_json::from_value(request).unwrap())
        .unwrap());
}

#[test]
fn strict_modes_reject_overrides_and_require_recordings() {
    use softprobe_server::mocker::MockSettings;
    for settings in [
        json!({"sandboxSpec":{"sandboxId":"session"}}),
        json!({"fullLinkRunId":"recorded"}),
    ] {
        let store = bind_policy(settings.clone(), "checkout", false);
        assert!(intercepted(&store, "HttpClient", "/tax"));
        let mut invalid = settings;
        invalid["mockPolicy"] = json!({});
        let config: MockSettings = serde_json::from_value(invalid).unwrap();
        assert!(config.validate(false, ["checkout"].into_iter()).is_err());
    }
    for (settings, real) in [
        (json!({"mockPolicy":{}}), true),
        (json!({"actionMockPolicies":{"payment":{}}}), false),
        (
            json!({"mockPolicy":{"operations":{"forceMock":["missing-category"]}}}),
            false,
        ),
        (
            json!({"mockPolicy":{"operations":{"forceMock":["Database:*"], "skipMock":["Database:*"]}}}),
            false,
        ),
        (
            json!({"mockPolicy":{"operations":{"skipMock":["HsbConsumer:*"]}}}),
            false,
        ),
        (json!({"sandboxSpec":{}}), false),
        (json!({"fullLinkRunId":"recorded"}), true),
    ] {
        let config: MockSettings = serde_json::from_value(settings.clone()).unwrap();
        assert!(
            config.validate(real, ["checkout"].into_iter()).is_err(),
            "{settings}"
        );
    }
    assert!(
        serde_json::from_value::<MockSettings>(json!({"mockPolicy":{"invalid":false}})).is_err()
    );
    assert!(serde_json::from_value::<MockSettings>(
        json!({"actionMockPolicies":{"checkout":null}})
    )
    .is_err());
}

#[test]
fn dispatch_strips_obsolete_headers_and_session_baggage_once() {
    use softprobe_server::mocker::strip_replay_headers;
    let mut headers = std::collections::BTreeMap::from([
        ("sp-ignore-dependencies".into(),"true".into()),
        ("X-SP-INCLUSION-OPERATIONS".into(),"stale".into()),
        ("X-SP-Exclusion-Operations".into(),"stale".into()),
        ("bAgGaGe".into(),"sp.session.id=old,SP%2Esession%2Eid=other;ttl=3, vendor=value%20kept,sp%252Esession.id=escaped".into()),
        ("Cookie".into(),"sp.session.id=cookie".into()),
    ]);
    strip_replay_headers(&mut headers);
    assert_eq!(headers.len(), 2);
    assert_eq!(
        headers["bAgGaGe"],
        "vendor=value%20kept,sp%252Esession.id=escaped"
    );
    assert_eq!(headers["Cookie"], "sp.session.id=cookie");
}

#[tokio::test]
async fn completed_request_keeps_binding_and_audits_each_delivery_once() {
    let store = ReplaySessionStore::default();
    bind(&store, "HttpClient", "pay", false);
    let app = build_standalone_mocker_router(store.clone(), workspace());
    let mut request = call("HttpClient", "pay");
    request["spanId"] = json!("0123456789abcdef");
    let first = query(&app, &request, "").await;
    assert_eq!(first.2["body"], "one");
    let compared = store.snapshot_session(workspace(), RID, Some(TID)).unwrap();
    assert_eq!(query(&app, &request, "").await, first);
    request["targetRequest"]["attributes"]["spCallId"] = json!("unrecorded");
    request["operationName"] = json!("missing");
    request["spanId"] = json!("0123456789abcdee");
    assert!(query(&app, &request, "").await.1);
    let audit = store.audit_nodes(workspace(), RID, Some("orders"));
    assert_eq!(audit.len(), 2);
    assert_eq!(audit[0]["outcome"], "HIT");
    assert_eq!(audit[1]["outcome"], "FORCE_MOCK_MISS");
    assert_eq!(audit[1]["fallbackStrategy"], "FAIL");
    assert!(store
        .audit_nodes(workspace(), RID, Some("other"))
        .is_empty());
    assert!(compared.unrecorded_dependencies.is_empty());
    assert_eq!(compared.observed_dependencies.len(), 1);
}

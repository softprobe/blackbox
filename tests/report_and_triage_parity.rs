#[path = "arex/support.rs"]
mod support;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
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
use uuid::Uuid;
use wiremock::matchers::{method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const TEST_HMAC_SECRET: &str = "report-triage-parity-hmac-secret";

struct SharedServer {
    base_url: String,
    client: reqwest::Client,
    _temp: TempDir,
}

static SERVER: OnceCell<SharedServer> = OnceCell::const_new();

async fn shared_server() -> &'static SharedServer {
    SERVER
        .get_or_init(|| async {
            std::env::set_var("ASSERTION_HMAC_SECRET", TEST_HMAC_SECRET);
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
                    let arex_schema = format!("arex_rt_{}", Uuid::new_v4().simple());
                    let lake_schema = format!("lake_rt_{}", Uuid::new_v4().simple());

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
        mint_assertion(&ws_a, Some("ingest-rt"), Some(&["ingest"])),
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
        "sub": "operator@softprobe.ai",
        "workspace_id": workspace_id,
        "roles": ["owner"],
        "exp": Utc::now().timestamp() + 600,
    });
    if let Some(aid) = agent_id {
        payload["agent_id"] = json!(aid);
        payload["agent_name"] = json!("Ingest Agent");
    }
    if let Some(caps) = capabilities {
        payload["capabilities"] = json!(caps);
    }
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let body = URL_SAFE_NO_PAD.encode(payload.to_string().as_bytes());
    let signing_input = format!("{header}.{body}");
    let mut mac = Hmac::<Sha256>::new_from_slice(TEST_HMAC_SECRET.as_bytes()).unwrap();
    mac.update(signing_input.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{signing_input}.{sig}")
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn report_queries_diff_clusters_manual_feedback_and_audit_log_happy_path() {
    let s = shared_server().await;
    let (assert_a, _, _) = fresh_workspace_tokens();
    let target = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/checkout"))
        .respond_with(ResponseTemplate::new(200).set_body_string("{\"total\":120,\"ts\":200}"))
        .mount(&target)
        .await;

    let _ = s
        .client
        .post(format!("{}/api/storage/edit/pinned/add", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "m-rep-1",
            "appId": "travel-ota",
            "traceId": "trace-rep-01",
            "spanId": "span-rep-1",
            "categoryType": {"name": "Servlet", "entryPoint": true},
            "operationName": "POST /api/checkout",
            "targetRequest": {
                "body": "{\"cartId\":\"C-1\"}",
                "attributes": {"HttpMethod": "POST", "RequestPath": "/api/checkout"}
            },
            "targetResponse": {
                "body": "{\"total\":100,\"ts\":100}",
                "attributes": {"Status": 200}
            }
        }))
        .send()
        .await
        .unwrap();

    let created: Value = s
        .client
        .post(format!("{}/api/createPlan", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "targetEnv": target.uri(),
            "planName": "Checkout diff plan"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let plan_id = created["data"]["replayPlanId"]
        .as_str()
        .unwrap()
        .to_string();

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
    let item_id = snap["data"]["items"][0]["id"].as_str().unwrap().to_string();
    let cmp_id = snap["data"]["results"][0]["id"]
        .as_str()
        .unwrap()
        .to_string();

    let clusters: Value = s
        .client
        .post(format!("{}/api/report/queryDiffClusters", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": plan_id}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(clusters["responseStatusType"]["responseCode"], 0);
    assert!(!clusters["body"]["clusters"].as_array().unwrap().is_empty());

    let mark_pass: Value = s
        .client
        .post(format!("{}/api/report/markReplayCasePassed", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "planId": plan_id,
            "planItemId": item_id,
            "replayId": "rpl-manual-1"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mark_pass["responseStatusType"]["responseCode"], 0);

    let unmark: Value = s
        .client
        .post(format!("{}/api/report/unmarkReplayCasesPassed", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "planId": plan_id,
            "cases": [{"planItemId": item_id, "caseId": "trace-rep-01"}]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(unmark["responseStatusType"]["responseCode"], 0);

    let now_ms = Utc::now().timestamp_millis();
    for (ep, payload) in [
        (
            "/api/report/queryPlanStatistics",
            json!({"appId": "travel-ota", "pageIndex": 0, "pageSize": 20}),
        ),
        (
            "/api/report/queryPlanStatistic",
            json!({"planId": plan_id, "appId": "travel-ota"}),
        ),
        (
            "/api/report/queryPlanDailyStatistic",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/report/queryPlanItemStatistics",
            json!({"planId": plan_id, "planItemId": item_id}),
        ),
        (
            "/api/report/queryReplayCase",
            json!({"planId": plan_id, "planItemId": item_id, "pageIndex": 0, "pageSize": 20}),
        ),
        ("/api/report/queryPlanFailCase", json!({"planId": plan_id})),
        (
            "/api/report/queryResponseTypeStatistic",
            json!({"planId": plan_id}),
        ),
        (
            "/api/report/queryDiffClusterDetail",
            json!({"planId": plan_id, "path": "$.total"}),
        ),
        (
            "/api/report/queryCaseDiffClusters",
            json!({"planId": plan_id, "caseId": "trace-rep-01"}),
        ),
        (
            "/api/report/queryReplayFindings",
            json!({"planId": plan_id}),
        ),
        (
            "/api/report/queryRecordIncompleteCases",
            json!({"planId": plan_id}),
        ),
        (
            &format!("/api/report/recomputeDiffMsgById/{cmp_id}"),
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/report/manualCaseIgnoreField",
            json!({"compareResultId": cmp_id, "path": "$.ts", "appId": "travel-ota"}),
        ),
        (&format!("/api/report/recomparePlan/{plan_id}"), json!({})),
        (
            "/api/report/queryReplayMsg",
            json!({"planId": plan_id, "caseId": "trace-rep-01"}),
        ),
        (
            "/api/report/queryFullLinkMsg",
            json!({"planItemId": item_id, "recordId": "trace-rep-01"}),
        ),
        (
            "/api/report/queryReplayTraceView",
            json!({"planId": plan_id, "traceId": "trace-rep-01"}),
        ),
        (
            "/api/report/downloadReplayMsg",
            json!({"planId": plan_id, "caseId": "trace-rep-01"}),
        ),
        ("/api/report/countRecord", json!({"appId": "travel-ota"})),
        ("/api/report/aggCount", json!({"appId": "travel-ota"})),
        (
            "/api/report/listRecord",
            json!({"appId": "travel-ota", "operationType": "Servlet"}),
        ),
        (
            "/api/report/listRecordVersions",
            json!({"appId": "travel-ota", "categories": ["Servlet"], "beginTime": now_ms - 60000, "endTime": now_ms + 60000}),
        ),
        (
            "/api/report/recordRateBuckets",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/report/recordedDependencies",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/report/queryRecordedOperations",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/report/init",
            json!({"planId": plan_id, "appId": "travel-ota"}),
        ),
        ("/api/report/updateReportInfo", json!({"planId": plan_id})),
        (
            "/api/report/pushReplayStatus",
            json!({"planId": plan_id, "status": 2}),
        ),
        (
            "/api/report/analyzeCompareResults",
            json!({"planId": plan_id}),
        ),
        ("/api/report/recalculate", json!({"planId": plan_id})),
        ("/api/report/feedbackScene", json!({"planId": plan_id})),
        (
            "/api/report/queryInvalidCaseSummary",
            json!({"planId": plan_id, "planItemId": item_id}),
        ),
        ("/api/report/queryLogEntity", json!({"planId": plan_id})),
        ("/api/report/removeErrorMsg", json!({"planId": plan_id})),
        (
            "/api/report/removeRecordsAndScenes",
            json!({"planId": plan_id}),
        ),
        (
            "/api/report/deletePlanItemStatistics",
            json!({"planItemIds": []}),
        ),
        ("/api/audit/page", json!({"pageIndex": 0, "pageSize": 20})),
    ] {
        let r = s
            .client
            .post(format!("{}{ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&payload)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "POST {ep}");
        if let Ok(jb) = r.json::<Value>().await {
            if let Some(rc) = jb.pointer("/responseStatusType/responseCode") {
                assert_eq!(rc, 0, "POST {ep}: {jb}");
            }
        }
    }

    for get_ep in [
        "/api/report/db-stats?replayId=rpl-manual-1".to_string(),
        format!("/api/report/largeCaseProgress/{plan_id}"),
        format!("/api/report/queryCaseIgnoredSummary/{plan_id}/{item_id}/rpl-manual-1"),
        format!("/api/report/queryDiffMsgById/{cmp_id}"),
        format!("/api/report/queryFullLinkInfo/{item_id}/trace-rep-01"),
        "/api/report/queryRecordTrace/trace-rep-01".to_string(),
        "/api/report/queryReplayMetadata/rpl-manual-1".to_string(),
        format!("/api/report/recompareProgress/{plan_id}"),
        "/api/report/spanDetail?spanId=span-rep-1&traceId=trace-rep-01".to_string(),
        "/api/config/multiservice/load".to_string(),
        "/api/config/multiservice/loadBy/ms-1".to_string(),
        format!("/api/report/delete/{plan_id}"),
    ] {
        let r = s
            .client
            .get(format!("{}{get_ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "GET {get_ep}");
        if let Ok(jb) = r.json::<Value>().await {
            if let Some(rc) = jb.pointer("/responseStatusType/responseCode") {
                assert_eq!(rc, 0, "GET {get_ep}: {jb}");
            }
        }
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn report_endpoints_reject_missing_params_invalid_paging_and_unauthenticated_calls() {
    let s = shared_server().await;
    let (assert_a, _, ingest_only) = fresh_workspace_tokens();

    for ep in [
        "/api/report/db-stats?replayId=r1",
        "/api/report/queryRecordTrace/t1",
        "/api/config/multiservice/load",
    ] {
        let unauth = s
            .client
            .get(format!("{}{ep}", s.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED, "unauth {ep}");

        let forbidden = s
            .client
            .get(format!("{}{ep}", s.base_url))
            .header(ASSERTION_HEADER, &ingest_only)
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN, "forbidden {ep}");
    }

    let bad_mark: Value = s
        .client
        .post(format!("{}/api/report/markReplayCasePassed", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": ""}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_mark["responseStatusType"]["responseCode"], 1);

    let bad_unmark: Value = s
        .client
        .post(format!("{}/api/report/unmarkReplayCasesPassed", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"planId": "p1", "cases": []}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_unmark["responseStatusType"]["responseCode"], 1);

    let bad_list_rec: Value = s
        .client
        .post(format!("{}/api/report/listRecord", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_list_rec["responseStatusType"]["responseCode"], 1);

    let bad_versions: Value = s
        .client
        .post(format!("{}/api/report/listRecordVersions", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "categories": ["Servlet"]}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_versions["responseStatusType"]["responseCode"], 1);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn report_endpoints_enforce_strict_workspace_isolation() {
    let s = shared_server().await;
    let (assert_a, assert_b, _) = fresh_workspace_tokens();
    let target = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/api/pay"))
        .respond_with(ResponseTemplate::new(200).set_body_string("{\"ok\":false}"))
        .mount(&target)
        .await;

    let _ = s
        .client
        .post(format!("{}/api/storage/edit/pinned/add", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "m-iso-rep-1",
            "appId": "travel-ota",
            "traceId": "trace-iso-rep",
            "categoryType": {"name": "Servlet", "entryPoint": true},
            "operationName": "POST /api/pay",
            "targetRequest": {"body": "{}", "attributes": {"HttpMethod": "POST", "RequestPath": "/api/pay"}},
            "targetResponse": {"body": "{\"ok\":true}", "attributes": {"Status": 200}}
        }))
        .send()
        .await
        .unwrap();

    let created: Value = s
        .client
        .post(format!("{}/api/createPlan", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "targetEnv": target.uri()}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let plan_id = created["data"]["replayPlanId"].as_str().unwrap();

    let b_clusters: Value = s
        .client
        .post(format!("{}/api/report/queryDiffClusters", s.base_url))
        .header(ASSERTION_HEADER, &assert_b)
        .json(&json!({"planId": plan_id}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(b_clusters["body"]["clusters"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn noise_triage_diagnosis_ai_cost_and_event_subscriptions_happy_path() {
    let s = shared_server().await;
    let (assert_a, _, _) = fresh_workspace_tokens();

    let sub_reg: Value = s
        .client
        .put(format!(
            "{}/internal/event-subscriptions/spcode-worker",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "delivery": "PULL",
            "eventTypes": ["noise_triage.requested", "diagnosis.requested"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sub_reg["delivery"], "PULL");
    assert_eq!(sub_reg["enabled"], true);

    let nt_set: Value = s
        .client
        .post(format!(
            "{}/api/report/noise-triage/settings/travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"autoTriageEnabled": true, "dailyRunLimit": 20, "model": "gemini-2.5-pro"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(nt_set["responseStatusType"]["responseCode"], 0);

    let trig_nt: Value = s
        .client
        .post(format!(
            "{}/api/report/noise-triage/plan-nt-1/trigger",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(trig_nt["responseStatusType"]["responseCode"], 0);

    let claimed: Value = s
        .client
        .post(format!(
            "{}/internal/event-subscriptions/spcode-worker/claim",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"max": 5}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let deliveries = claimed["deliveries"].as_array().unwrap();
    assert!(!deliveries.is_empty());
    let deliv_id = deliveries[0]["deliveryId"].as_str().unwrap().to_string();
    let seq = deliveries[0]["seq"].as_i64().unwrap();

    let hb = s
        .client
        .post(format!(
            "{}/internal/event-subscriptions/spcode-worker/deliveries/{deliv_id}/heartbeat",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"seq": seq}))
        .send()
        .await
        .unwrap();
    assert_eq!(hb.status(), StatusCode::OK);

    let comp: Value = s
        .client
        .post(format!(
            "{}/internal/event-subscriptions/spcode-worker/deliveries/{deliv_id}/complete",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"seq": seq, "statusCode": 200, "body": {"ok": true}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(comp["outcome"], "DELIVERED");

    let ntrun_put = s
        .client
        .put(format!("{}/internal/noise-triage/runs/ntrun-1", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "ntrun-1", "planId": "plan-nt-1", "status": "COMPLETED"}))
        .send()
        .await
        .unwrap();
    assert_eq!(ntrun_put.status(), StatusCode::OK);

    let verdicts_put = s
        .client
        .put(format!(
            "{}/internal/noise-triage/apps/travel-ota/verdicts",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"verdicts": [{"fingerprint": "fp-ts", "verdict": "NOISE"}]}))
        .send()
        .await
        .unwrap();
    assert_eq!(verdicts_put.status(), StatusCode::OK);

    for (ep, body) in [
        (
            "/api/report/noise-triage/plan-nt-1/promote",
            json!({"fingerprint": "fp-ts", "scope": "APP", "operationName": "POST /api/book"}),
        ),
        (
            "/api/report/noise-triage/plan-nt-1/undo",
            json!({"fingerprint": "fp-ts"}),
        ),
        (
            &format!("/api/report/noise-triage/deliveries/{deliv_id}/redeliver"),
            json!({}),
        ),
        (
            "/internal/noise-triage/apps/travel-ota/quota",
            json!({"runId": "ntrun-1"}),
        ),
        (
            "/internal/noise-triage/apps/travel-ota/verdicts/query",
            json!({"fingerprints": ["fp-ts"]}),
        ),
        (
            "/internal/noise-triage/apps/travel-ota/vetoes/query",
            json!({"fingerprints": ["fp-ts"]}),
        ),
        (
            "/internal/noise-triage/plans/plan-nt-1/rules",
            json!({"rules": [{"path": "$.ts"}]}),
        ),
        (
            "/internal/noise-triage/plans/plan-nt-1/recompare",
            json!({}),
        ),
    ] {
        let r = s
            .client
            .post(format!("{}{ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "POST {ep}");
        if let Ok(jb) = r.json::<Value>().await {
            if let Some(rc) = jb.pointer("/responseStatusType/responseCode") {
                assert_eq!(rc, 0, "POST {ep}: {jb}");
            }
        }
    }

    let del_nt_rule = s
        .client
        .delete(format!(
            "{}/internal/noise-triage/plans/plan-nt-1/rules?path=$.ts",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(del_nt_rule.status(), StatusCode::OK);

    for get_nt in [
        "/api/report/noise-triage/plan-nt-1",
        "/api/report/noise-triage/settings/travel-ota",
        "/internal/noise-triage/apps/travel-ota/settings",
        "/internal/noise-triage/plans/plan-nt-1/cases",
        "/internal/noise-triage/plans/plan-nt-1/clusters",
        "/internal/noise-triage/plans/plan-nt-1/recompare",
        "/internal/noise-triage/runs/ntrun-1",
    ] {
        let r = s
            .client
            .get(format!("{}{get_nt}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "GET {get_nt}");
        if let Ok(jb) = r.json::<Value>().await {
            if let Some(rc) = jb.pointer("/responseStatusType/responseCode") {
                assert_eq!(rc, 0, "GET {get_nt}: {jb}");
            }
        }
    }

    let diag_glob: Value = s
        .client
        .put(format!(
            "{}/api/report/diagnosis/global-settings",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"maxConcurrentPlans": 4, "runLimitMinutes": 30}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(diag_glob["responseStatusType"]["responseCode"], 0);

    let drun_put = s
        .client
        .put(format!("{}/internal/diagnosis/runs/drun-1", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "drun-1",
            "appId": "travel-ota",
            "planId": "plan-nt-1",
            "status": "RUNNING",
            "findings": [{"id": "f-1", "headline": "Price calculation changed"}]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(drun_put.status(), StatusCode::OK);

    let drep_put = s
        .client
        .put(format!("{}/internal/diagnosis/reports/drep-1", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "drep-1", "appId": "travel-ota", "planId": "plan-nt-1", "markdown": "# Report"}))
        .send()
        .await
        .unwrap();
    assert_eq!(drep_put.status(), StatusCode::OK);

    let rec_append = s
        .client
        .post(format!(
            "{}/internal/diagnosis/runs/drun-1/records",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"kind": "DECISION", "callId": "call-1", "payload": {"findingId": "f-1"}}))
        .send()
        .await
        .unwrap();
    assert_eq!(rec_append.status(), StatusCode::OK);

    let pub_ok = s
        .client
        .post(format!(
            "{}/internal/diagnosis/runs/drun-1/publication",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"callId": "pub-1", "headline": "Root cause identified"}))
        .send()
        .await
        .unwrap();
    assert_eq!(pub_ok.status(), StatusCode::OK);

    let pub_dup = s
        .client
        .post(format!(
            "{}/internal/diagnosis/runs/drun-1/publication",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"callId": "pub-2", "headline": "Duplicate"}))
        .send()
        .await
        .unwrap();
    assert_eq!(pub_dup.status(), StatusCode::CONFLICT);

    for (ep, body) in [
        (
            "/api/report/diagnosis/settings/travel-ota",
            json!({"autoForCi": true, "dailyRunLimit": 10}),
        ),
        (
            "/api/report/diagnosis/summaries",
            json!({"planIds": ["plan-nt-1"]}),
        ),
        ("/api/report/diagnosis/plan-nt-1/trigger", json!({})),
        ("/api/report/diagnosis/plan-nt-1/report", json!({})),
        (
            "/api/report/diagnosis/plan-nt-1/reports/drep-1/stop",
            json!({}),
        ),
        (
            "/api/report/diagnosis/plan-nt-1/runs/drun-1/findings/f-1/clusters",
            json!({}),
        ),
        (
            "/api/report/diagnosis/plan-nt-1/runs/drun-1/findings/f-1/wrong",
            json!({"reason": "Not caused by pricing PR"}),
        ),
        (
            "/api/report/diagnosis/plan-nt-1/runs/drun-1/findings/f-1/wrong/undo",
            json!({}),
        ),
        (
            "/api/report/diagnosis/plan-nt-1/runs/drun-1/findings/f-1/right",
            json!({"reason": "Confirmed regression"}),
        ),
        (
            "/api/report/diagnosis/plan-nt-1/runs/drun-1/findings/f-1/right/undo",
            json!({}),
        ),
        (
            "/api/report/diagnosis/plan-nt-1/runs/drun-1/stop",
            json!({}),
        ),
    ] {
        let r = s
            .client
            .post(format!("{}{ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .header("appId", "travel-ota")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "POST {ep}");
        if let Ok(jb) = r.json::<Value>().await {
            if let Some(rc) = jb.pointer("/responseStatusType/responseCode") {
                assert_eq!(rc, 0, "POST {ep}: {jb}");
            }
        }
    }

    for get_diag in [
        "/api/report/diagnosis/global-settings",
        "/api/report/diagnosis/settings/travel-ota",
        "/api/report/diagnosis/softprobe/travel-ota",
        "/api/report/diagnosis/history/travel-ota",
        "/api/report/diagnosis/history/travel-ota/entry?runId=drun-1&findingId=f-1",
        "/api/report/diagnosis/plan-nt-1",
        "/api/report/diagnosis/plan-nt-1/runs/drun-1/findings/f-1/groups",
        "/internal/diagnosis/apps/travel-ota/history",
        "/internal/diagnosis/apps/travel-ota/history/drun-1/f-1",
        "/internal/diagnosis/apps/travel-ota/lineage",
        "/internal/diagnosis/apps/travel-ota/settings",
        "/internal/diagnosis/plans/plan-nt-1/cases",
        "/internal/diagnosis/plans/plan-nt-1/timeline",
        "/internal/diagnosis/reports/drep-1",
        "/internal/diagnosis/runs/drun-1",
        "/internal/diagnosis/runs/drun-1/records",
    ] {
        let r = s
            .client
            .get(format!("{}{get_diag}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "GET {get_diag}");
        if let Ok(jb) = r.json::<Value>().await {
            if let Some(rc) = jb.pointer("/responseStatusType/responseCode") {
                assert_eq!(rc, 0, "GET {get_diag}: {jb}");
            }
        }
    }

    for (put_ep, body) in [
        (
            "/api/report/ai-cost/policy",
            json!({"monthlyLimitUsd": 500.0, "perRunLimitUsd": 10.0}),
        ),
        (
            "/api/report/ai-cost/currency",
            json!({"currency": "USD", "exchangeRate": 1.0}),
        ),
        (
            "/api/report/ai-cost/apps/travel-ota/policy",
            json!({"monthlyLimitUsd": 100.0}),
        ),
        (
            "/api/report/ai-cost/prices",
            json!({"providerId": "google", "modelId": "gemini-2.5-pro", "inputPerMillionUsd": 1.25}),
        ),
        (
            "/internal/ai-cost/platform-prices",
            json!({"prices": [{"providerId": "google", "modelId": "gemini-2.5-flash", "inputPerMillionUsd": 0.15}]}),
        ),
    ] {
        let r = s
            .client
            .put(format!("{}{put_ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .header("appId", "travel-ota")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "PUT {put_ep}");
    }

    let admit: Value = s
        .client
        .post(format!("{}/internal/ai-cost/admissions", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "requestId": "adm-1",
            "sessionId": "aisess-1",
            "kind": "DIAGNOSIS",
            "runId": "drun-1",
            "appId": "travel-ota",
            "planId": "plan-nt-1",
            "estimatedUsd": 0.25
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(admit["allowed"], true);

    for (post_cost, body) in [
        (
            "/internal/ai-cost/admissions/open",
            json!({"olderThanMs": 0, "limit": 10}),
        ),
        (
            "/internal/ai-cost/sessions/aisess-1/settle",
            json!({"actualUsd": 0.18, "requests": [{"requestId": "adm-1", "costUsd": 0.18}]}),
        ),
        ("/api/report/ai-cost/prices/reprice", json!({})),
        ("/api/report/ai-cost/prices/recalculate", json!({})),
        (
            "/api/report/ai-cost/requests/adm-1/reconcile",
            json!({"costUsd": 0.20, "currency": "USD"}),
        ),
    ] {
        let r = s
            .client
            .post(format!("{}{post_cost}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "POST {post_cost}");
    }

    let chg_lim = s
        .client
        .put(format!(
            "{}/api/report/ai-cost/runs/DIAGNOSIS/drun-1/limit",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .header("appId", "travel-ota")
        .json(&json!({"limitUsd": 25.0, "resume": false, "currency": "USD"}))
        .send()
        .await
        .unwrap();
    assert_eq!(chg_lim.status(), StatusCode::OK);

    for get_cost in [
        "/api/report/ai-cost/policy",
        "/api/report/ai-cost/apps/travel-ota/policy",
        "/api/report/ai-cost/app-policies",
        "/api/report/ai-cost/changes",
        "/api/report/ai-cost/overview",
        "/api/report/ai-cost/apps",
        "/api/report/ai-cost/runs",
        "/api/report/ai-cost/runs/DIAGNOSIS/drun-1",
        "/api/report/ai-cost/plans/plan-nt-1",
        "/api/report/ai-cost/prices",
        "/internal/ai-cost/runs/DIAGNOSIS/drun-1",
    ] {
        let r = s
            .client
            .get(format!("{}{get_cost}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "GET {get_cost}");
    }

    let csv_res = s
        .client
        .get(format!("{}/api/report/ai-cost/runs.csv", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(csv_res.status(), StatusCode::OK);
    assert!(csv_res
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("text/csv"));

    let del_price = s
        .client
        .delete(format!(
            "{}/api/report/ai-cost/prices?providerId=google&modelId=gemini-2.5-pro",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(del_price.status(), StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn triage_diagnosis_ai_cost_and_events_enforce_404_409_400_and_cloud_auth() {
    let s = shared_server().await;
    let (assert_a, _, ingest_only) = fresh_workspace_tokens();

    for ep in [
        "/api/report/diagnosis/global-settings",
        "/api/report/ai-cost/policy",
        "/internal/diagnosis/runs/r1",
        "/internal/noise-triage/runs/r1",
    ] {
        let unauth = s
            .client
            .get(format!("{}{ep}", s.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED, "unauth {ep}");

        let forbidden = s
            .client
            .get(format!("{}{ep}", s.base_url))
            .header(ASSERTION_HEADER, &ingest_only)
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN, "forbidden {ep}");
    }

    let bad_push = s
        .client
        .put(format!(
            "{}/internal/event-subscriptions/bad-push",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"delivery": "PUSH", "eventTypes": ["x"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_push.status(), StatusCode::BAD_REQUEST);

    let ok_push = s
        .client
        .put(format!(
            "{}/internal/event-subscriptions/valid-push",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"delivery": "PUSH", "callbackUrl": "https://example.com/events", "eventTypes": ["x"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(ok_push.status(), StatusCode::OK);

    let push_claim = s
        .client
        .post(format!(
            "{}/internal/event-subscriptions/valid-push/claim",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"max": 1}))
        .send()
        .await
        .unwrap();
    assert_eq!(push_claim.status(), StatusCode::CONFLICT);

    let missing_claim = s
        .client
        .post(format!(
            "{}/internal/event-subscriptions/unknown-sub/claim",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"max": 1}))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_claim.status(), StatusCode::NOT_FOUND);

    let missing_drun = s
        .client
        .get(format!(
            "{}/internal/diagnosis/runs/missing-drun",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(missing_drun.status(), StatusCode::NOT_FOUND);

    let missing_ntrun = s
        .client
        .get(format!(
            "{}/internal/noise-triage/runs/missing-ntrun",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(missing_ntrun.status(), StatusCode::NOT_FOUND);

    let mismatch_hdr = s
        .client
        .put(format!(
            "{}/api/report/ai-cost/apps/travel-ota/policy",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .header("appId", "wrong-app")
        .json(&json!({"monthlyLimitUsd": 50.0}))
        .send()
        .await
        .unwrap();
    assert_eq!(mismatch_hdr.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn triage_diagnosis_ai_cost_and_events_enforce_strict_workspace_isolation() {
    let s = shared_server().await;
    let (assert_a, assert_b, _) = fresh_workspace_tokens();

    let a_sub = s
        .client
        .put(format!(
            "{}/internal/event-subscriptions/ws-a-sub",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"delivery": "PULL", "eventTypes": ["*"]}))
        .send()
        .await
        .unwrap();
    assert_eq!(a_sub.status(), StatusCode::OK);

    let b_claim = s
        .client
        .post(format!(
            "{}/internal/event-subscriptions/ws-a-sub/claim",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_b)
        .json(&json!({"max": 1}))
        .send()
        .await
        .unwrap();
    assert_eq!(b_claim.status(), StatusCode::NOT_FOUND);

    let a_drun = s
        .client
        .put(format!("{}/internal/diagnosis/runs/ws-a-drun", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "ws-a-drun", "appId": "travel-ota", "status": "COMPLETED"}))
        .send()
        .await
        .unwrap();
    assert_eq!(a_drun.status(), StatusCode::OK);

    let b_drun = s
        .client
        .get(format!("{}/internal/diagnosis/runs/ws-a-drun", s.base_url))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap();
    assert_eq!(b_drun.status(), StatusCode::NOT_FOUND);
}

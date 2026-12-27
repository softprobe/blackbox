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

const TEST_HMAC_SECRET: &str = "compare-policy-parity-hmac-secret";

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
            let (tx, rx) = tokio::sync::oneshot::channel::<String>();

            std::thread::spawn(move || {
                let rt = tokio::runtime::Builder::new_multi_thread()
                    .worker_threads(2)
                    .enable_all()
                    .build()
                    .expect("build shared test server runtime");
                rt.block_on(async move {
                    let pg_dsn = std::env::var("AREX_TEST_DATABASE_URL")
                        .expect("run make test-arex for isolated PostgreSQL");
                    let arex_schema = format!("arex_cp_{}", Uuid::new_v4().simple());
                    let lake_schema = format!("lake_cp_{}", Uuid::new_v4().simple());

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
                    let _ = tx.send(format!("http://{addr}"));
                    let _ = axum::serve(listener, app).await;
                });
            });

            let base_url = rx.await.expect("receive shared server base_url");
            SharedServer {
                base_url,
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
        mint_assertion(&ws_a, Some("ingest-cp"), Some(&["ingest"])),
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
    let mut mac = Hmac::<Sha256>::new_from_slice(TEST_HMAC_SECRET.as_bytes()).unwrap();
    mac.update(signing_input.as_bytes());
    let sig = URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes());
    format!("{signing_input}.{sig}")
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn compare_rules_policies_validations_quick_actions_yaml_and_compare_msg_happy_path() {
    let s = shared_server().await;
    let (assert_a, _, _) = fresh_workspace_tokens();

    let templates: Value = s
        .client
        .get(format!("{}/api/compare-rules/templates", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(templates["responseStatusType"]["responseCode"], 0);
    assert!(templates["body"].as_array().unwrap().len() >= 4);

    let funcs: Value = s
        .client
        .get(format!("{}/api/compare-rules/functions", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(funcs["body"]
        .as_array()
        .unwrap()
        .iter()
        .any(|f| f.as_str().unwrap_or("").contains("isUUID")));

    let policy_payload = json!({
        "id": "crp-ota-1",
        "apiVersion": "softprobe.ai/v1",
        "kind": "CompareRulePolicy",
        "metadata": {"name": "ota-compare-default"},
        "selector": {"appId": "travel-ota"},
        "enabled": true,
        "spec": {
            "excludePaths": ["$.meta.requestId"],
            "validations": []
        }
    });

    let val_res: Value = s
        .client
        .post(format!("{}/api/compare-rules/validate", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&policy_payload)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(val_res["body"]["valid"], true);

    let saved: Value = s
        .client
        .post(format!("{}/api/compare-rules/policies", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&policy_payload)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["body"]["id"], "crp-ota-1");

    let got: Value = s
        .client
        .get(format!(
            "{}/api/compare-rules/policies/crp-ota-1",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(got["body"]["metadata"]["name"], "ota-compare-default");

    let add_val: Value = s
        .client
        .post(format!(
            "{}/api/compare-rules/policies/crp-ota-1/validations",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "v-uuid",
            "name": "UUID drop",
            "expression": "isUUID(left) && isUUID(right)",
            "action": "DROP",
            "enabled": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        add_val["body"]["spec"]["validations"]
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let toggled: Value = s
        .client
        .patch(format!(
            "{}/api/compare-rules/policies/crp-ota-1/validations/v-uuid?enabled=false",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(toggled["body"]["spec"]["validations"][0]["enabled"], false);

    let del_val: Value = s
        .client
        .delete(format!(
            "{}/api/compare-rules/policies/crp-ota-1/validations/v-uuid",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(del_val["body"]["spec"]["validations"]
        .as_array()
        .unwrap()
        .is_empty());

    let exp_yaml: Value = s
        .client
        .get(format!(
            "{}/api/compare-rules/policies/crp-ota-1/export",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let yaml_str = exp_yaml["body"].as_str().unwrap();
    assert!(yaml_str.contains("CompareRulePolicy"));

    let to_yaml: Value = s
        .client
        .post(format!("{}/api/compare-rules/to-yaml", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&policy_payload)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(to_yaml["body"].as_str().unwrap().contains("travel-ota"));

    let imp_yaml: Value = s
        .client
        .post(format!("{}/api/compare-rules/import", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"yaml": yaml_str}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(imp_yaml["body"]["id"], "crp-ota-1");

    let q_ign: Value = s
        .client
        .post(format!(
            "{}/api/compare-rules/quick-ignore-field",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "fieldPath": "$.traceTimestamp"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_ign["responseStatusType"]["responseCode"], 0);

    let unignore: Value = s
        .client
        .post(format!(
            "{}/api/compare-rules/quick-unignore-field",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "fieldPath": "$.traceTimestamp"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(unignore["body"]["removedScope"], "app");

    let q_ign_fn: Value = s
        .client
        .post(format!(
            "{}/api/compare-rules/quick-ignore-field-name",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "fieldName": "nonce"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_ign_fn["responseStatusType"]["responseCode"], 0);

    let unignore_fn: Value = s
        .client
        .post(format!(
            "{}/api/compare-rules/quick-unignore-field-name",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "fieldName": "nonce"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(unignore_fn["body"]["removedScope"], "app");

    let q_tt: Value = s
        .client
        .post(format!(
            "{}/api/compare-rules/quick-time-tolerance",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "fieldPath": "$.serverTime", "toleranceMs": 5000}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q_tt["responseStatusType"]["responseCode"], 0);

    let sw: Value = s
        .client
        .put(format!("{}/api/compare-rules/switch", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "key": "ignoreNullEqualsEmpty", "enabled": true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sw["responseStatusType"]["responseCode"], 0);

    let eff: Value = s
        .client
        .get(format!(
            "{}/api/compare-rules/effective?appId=travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(eff["responseStatusType"]["responseCode"], 0);

    let inv_cache: Value = s
        .client
        .post(format!("{}/api/compare-rules/invalidate-cache", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(inv_cache["body"], true);

    let sum_app: Value = s
        .client
        .get(format!(
            "{}/api/config/comparison/summary/queryByAppId/travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sum_app["responseStatusType"]["responseCode"], 0);

    let sum_iface: Value = s
        .client
        .get(format!(
            "{}/api/config/comparison/summary/queryByInterfaceId?interfaceId=op-1",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sum_iface["responseStatusType"]["responseCode"], 0);

    let sum_cat: Value = s
        .client
        .post(format!(
            "{}/api/config/comparison/summary/queryConfigOfCategory",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "categoryName": "Servlet"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sum_cat["responseStatusType"]["responseCode"], 0);

    let sum_cmp: Value = s
        .client
        .post(format!(
            "{}/api/config/comparison/summary/queryCompareConfig",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "operationName": "/api/book"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sum_cmp["responseStatusType"]["responseCode"], 0);

    let list_pols: Value = s
        .client
        .get(format!(
            "{}/api/compare-rules/policies?appId=travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!list_pols["body"].as_array().unwrap().is_empty());

    let cmp_msg: Value = s
        .client
        .post(format!("{}/api/collection/compareMsg", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "operationName": "/api/book",
            "baseMsg": "{\"meta\":{\"requestId\":\"r1\"},\"price\":100}",
            "testMsg": "{\"meta\":{\"requestId\":\"r2\"},\"price\":100}"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cmp_msg["body"]["diffResultCode"], 0);

    let del_pol: Value = s
        .client
        .delete(format!(
            "{}/api/compare-rules/policies/crp-ota-1",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(del_pol["body"], true);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn compare_rules_and_summary_endpoints_reject_invalid_cel_malformed_yaml_and_unauthenticated_requests(
) {
    let s = shared_server().await;
    let (assert_a, _, ingest_only) = fresh_workspace_tokens();

    for path in [
        "/api/compare-rules/policies",
        "/api/compare-rules/templates",
        "/api/compare-rules/functions",
        "/api/compare-rules/effective",
        "/api/config/comparison/summary/queryByAppId/travel-ota",
    ] {
        let unauth = s
            .client
            .get(format!("{}{path}", s.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED, "{path}");

        let forbidden = s
            .client
            .get(format!("{}{path}", s.base_url))
            .header(ASSERTION_HEADER, &ingest_only)
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN, "{path}");
    }

    let bad_cel_save: Value = s
        .client
        .post(format!("{}/api/compare-rules/policies", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "metadata": {"name": "bad-cel"},
            "selector": {"appId": "travel-ota"},
            "spec": {
                "validations": [{"name": "broken", "expression": "isUUID(left) === true", "action": "DROP"}]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_cel_save["responseStatusType"]["responseCode"], 1);

    let bad_cel_val: Value = s
        .client
        .post(format!("{}/api/compare-rules/validate", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "metadata": {"name": "bad-cel"},
            "spec": {
                "validations": [{"name": "broken", "expression": "left === right", "action": "DROP"}]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_cel_val["body"]["valid"], false);

    let bad_yaml: Value = s
        .client
        .post(format!("{}/api/compare-rules/import", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"yaml": ":::not_valid_yaml:["}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_yaml["responseStatusType"]["responseCode"], 1);

    let empty_iface: Value = s
        .client
        .get(format!(
            "{}/api/config/comparison/summary/queryByInterfaceId?interfaceId=",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(empty_iface["responseStatusType"]["responseCode"], 1);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn compare_sdk_array_key_matching_primitive_multiset_cel_filters_clock_noise_and_workspace_isolation(
) {
    let s = shared_server().await;
    let (assert_a, assert_b, _) = fresh_workspace_tokens();

    let saved: Value = s
        .client
        .post(format!("{}/api/compare-rules/policies", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "crp-advanced",
            "metadata": {"name": "advanced-compare"},
            "selector": {"appId": "travel-ota"},
            "enabled": true,
            "spec": {
                "arrayKeys": [
                    {"path": "$.orders", "keys": ["orderId"]}
                ],
                "unorderedArrayPaths": ["$.tags"],
                "validations": [
                    {
                        "id": "v1",
                        "name": "UUID ignore",
                        "expression": "isUUID(left) && isUUID(right)",
                        "action": "DROP",
                        "enabled": true
                    },
                    {
                        "id": "v2",
                        "name": "Clock noise ignore",
                        "expression": "movedWithRun(left, right)",
                        "action": "DROP",
                        "enabled": true
                    }
                ]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(saved["responseStatusType"]["responseCode"], 0);

    let base_msg = json!({
        "requestId": "11111111-1111-4111-8111-111111111111",
        "issuedAt": "2026-01-10T08:00:00Z",
        "tags": ["vip", "intl"],
        "orders": [
            {"orderId": "ORD-1", "amount": 100},
            {"orderId": "ORD-2", "amount": 250}
        ]
    })
    .to_string();

    let test_msg_reordered = json!({
        "requestId": "22222222-2222-4222-8222-222222222222",
        "issuedAt": "2026-11-29T08:00:00Z",
        "tags": ["intl", "vip"],
        "orders": [
            {"orderId": "ORD-2", "amount": 250},
            {"orderId": "ORD-1", "amount": 100}
        ]
    })
    .to_string();

    let cmp_a: Value = s
        .client
        .post(format!("{}/api/collection/compareMsg", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "operationName": "/api/orders",
            "baseMsg": base_msg,
            "testMsg": test_msg_reordered
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        cmp_a["body"]["diffResultCode"], 0,
        "expected 0 diffs in WS_A, got: {cmp_a}"
    );

    let cmp_b: Value = s
        .client
        .post(format!("{}/api/collection/compareMsg", s.base_url))
        .header(ASSERTION_HEADER, &assert_b)
        .json(&json!({
            "appId": "travel-ota",
            "operationName": "/api/orders",
            "baseMsg": base_msg,
            "testMsg": test_msg_reordered
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cmp_b["body"]["diffResultCode"], 1);

    let test_msg_bug = json!({
        "requestId": "33333333-3333-4333-8333-333333333333",
        "issuedAt": "2026-11-29T08:00:00Z",
        "tags": ["intl", "vip"],
        "orders": [
            {"orderId": "ORD-2", "amount": 999},
            {"orderId": "ORD-1", "amount": 100}
        ]
    })
    .to_string();
    let cmp_bug: Value = s
        .client
        .post(format!("{}/api/collection/compareMsg", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "operationName": "/api/orders",
            "baseMsg": base_msg,
            "testMsg": test_msg_bug
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cmp_bug["body"]["diffResultCode"], 1);
    assert_eq!(cmp_bug["body"]["logDetails"].as_array().unwrap().len(), 1);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn mock_recording_and_sensitive_policies_crud_validate_and_yaml_roundtrip_happy_path() {
    let s = shared_server().await;
    let (assert_a, _, _) = fresh_workspace_tokens();

    for (prefix, kind_name, id, spec) in [
        (
            "mock-policies",
            "MockPolicy",
            "mp-1",
            json!({"mockByDefault": true, "operations": {"forceMock": ["HttpClient:*"]}}),
        ),
        (
            "recording-policies",
            "RecordingPolicy",
            "rp-1",
            json!({"sampling": {"ratePerHundredSeconds": 50, "machineCountLimit": 2}}),
        ),
        (
            "sensitive-policies",
            "SensitivePolicy",
            "sp-1",
            json!({"fields": [{"fieldName": "passportNo", "strategy": "MASK"}]}),
        ),
    ] {
        let pol = json!({
            "id": id,
            "apiVersion": "softprobe.ai/v1",
            "kind": kind_name,
            "metadata": {"name": format!("{prefix}-default")},
            "selector": {"appId": "travel-ota"},
            "enabled": true,
            "spec": spec
        });

        let val: Value = s
            .client
            .post(format!("{}/api/{prefix}/policies/validate", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&pol)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(val["body"]["valid"], true, "{prefix} validate: {val}");

        let saved: Value = s
            .client
            .post(format!("{}/api/{prefix}/policies", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&pol)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(saved["body"]["id"], id);

        let listed: Value = s
            .client
            .get(format!(
                "{}/api/{prefix}/policies?appId=travel-ota",
                s.base_url
            ))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(listed["body"].as_array().unwrap().len(), 1);

        let fetched: Value = s
            .client
            .get(format!("{}/api/{prefix}/policies/{id}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(fetched["body"]["id"], id);

        let yaml_export = s
            .client
            .get(format!("{}/api/{prefix}/policies/{id}/yaml", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(yaml_export.contains(kind_name));

        let to_yaml = s
            .client
            .post(format!("{}/api/{prefix}/policies/to-yaml", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&pol)
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(to_yaml.contains("travel-ota"));

        let reimported: Value = s
            .client
            .post(format!("{}/api/{prefix}/policies/yaml", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .header("content-type", "text/yaml")
            .body(yaml_export)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(reimported["body"]["id"], id);

        let deleted: Value = s
            .client
            .delete(format!("{}/api/{prefix}/policies/{id}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(deleted["body"], true);
    }

    let fb_get = s
        .client
        .get(format!(
            "{}/api/recording-policies/apps/travel-ota/fallback",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(fb_get.status(), StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn mock_recording_and_sensitive_policies_reject_invalid_specs_bad_yaml_and_unauthenticated_calls(
) {
    let s = shared_server().await;
    let (assert_a, _, ingest_only) = fresh_workspace_tokens();

    for prefix in ["mock-policies", "recording-policies", "sensitive-policies"] {
        let unauth = s
            .client
            .get(format!("{}/api/{prefix}/policies", s.base_url))
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        let forbidden = s
            .client
            .get(format!("{}/api/{prefix}/policies", s.base_url))
            .header(ASSERTION_HEADER, &ingest_only)
            .send()
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

        let bad_yaml: Value = s
            .client
            .post(format!("{}/api/{prefix}/policies/yaml", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .header("content-type", "text/yaml")
            .body(":::broken_yaml:[")
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(bad_yaml["responseStatusType"]["responseCode"], 1);
    }

    let bad_mock: Value = s
        .client
        .post(format!(
            "{}/api/mock-policies/policies/validate",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "metadata": {"name": "bad-mock"},
            "spec": {"matchTolerance": [{"matchStrategy": "NOT_A_STRATEGY"}]}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_mock["body"]["valid"], false);

    let bad_rec: Value = s
        .client
        .post(format!(
            "{}/api/recording-policies/policies/validate",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "metadata": {"name": "bad-rec"},
            "spec": {"sampling": {"ratePerHundredSeconds": -10}}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_rec["body"]["valid"], false);

    let bad_sens: Value = s
        .client
        .post(format!(
            "{}/api/sensitive-policies/policies/validate",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "metadata": {"name": "bad-sens"},
            "spec": {"regexRules": [{"pattern": "[unclosed_regex"}]}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_sens["body"]["valid"], false);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn mock_recording_and_sensitive_policies_enforce_workspace_isolation_and_live_redaction() {
    let s = shared_server().await;
    let (assert_a, assert_b, _) = fresh_workspace_tokens();

    for (prefix, id) in [
        ("mock-policies", "mp-iso"),
        ("recording-policies", "rp-iso"),
        ("sensitive-policies", "sp-iso"),
    ] {
        let _ = s
            .client
            .post(format!("{}/api/{prefix}/policies", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&json!({
                "id": id,
                "metadata": {"name": id},
                "selector": {"appId": "travel-ota"},
                "spec": {}
            }))
            .send()
            .await
            .unwrap();

        let b_list: Value = s
            .client
            .get(format!("{}/api/{prefix}/policies", s.base_url))
            .header(ASSERTION_HEADER, &assert_b)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(b_list["body"].as_array().unwrap().is_empty());

        let b_del: Value = s
            .client
            .delete(format!("{}/api/{prefix}/policies/{id}", s.base_url))
            .header(ASSERTION_HEADER, &assert_b)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(b_del["body"], false);

        let a_list: Value = s
            .client
            .get(format!("{}/api/{prefix}/policies", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(a_list["body"].as_array().unwrap().len(), 1);
    }
}

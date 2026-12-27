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
use softprobe_server::mocker::{encode_zstd_json, SpMocker};
use softprobe_server::repo::ArexRepository;
use softprobe_server::routes::create_unified_app;
use std::sync::Arc;
use tempfile::TempDir;
use tokio::sync::OnceCell;
use uuid::Uuid;

const RECORDING_TOKEN: &str = "recording-agent-callback-test";
const RECORDING_WORKSPACE: &str = "abcddcba-0000-4000-8000-000000000031";
const TEST_HMAC_SECRET: &str = "control-storage-ext-parity-hmac-secret";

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
            std::env::set_var("SOFTPROBE_RECORDING_INGEST_TOKEN", RECORDING_TOKEN);
            std::env::set_var("SOFTPROBE_RECORDING_WORKSPACE_ID", RECORDING_WORKSPACE);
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
                    let arex_schema = format!("arex_cs_{}", Uuid::new_v4().simple());
                    let lake_schema = format!("lake_cs_{}", Uuid::new_v4().simple());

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
        mint_assertion(&ws_a, Some("ingest-cs"), Some(&["ingest"])),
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
async fn control_configurable_domains_custom_data_isolation_auth_and_groups_happy_path() {
    let s = shared_server().await;
    let (assert_a, _, _) = fresh_workspace_tokens();

    let _ = s
        .client
        .post(format!("{}/api/applications/create", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "appName": "Travel OTA"}))
        .send()
        .await
        .unwrap();

    let mod_app: Value = s
        .client
        .post(format!("{}/api/config/app/modify", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "appName": "Travel OTA v2", "status": 7}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mod_app["responseStatusType"]["responseCode"], 0);

    for ep in [
        "/api/applications/travel-ota/extraction-rules",
        "/api/applications/travel-ota/replays",
        "/api/config/retention",
        "/api/config/pseudonymize/status",
        "/api/system/config/list",
    ] {
        let r = s
            .client
            .get(format!("{}{ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "GET {ep}");
    }

    let pseudo_dis: Value = s
        .client
        .post(format!("{}/api/config/pseudonymize/disable", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pseudo_dis["responseStatusType"]["responseCode"], 0);

    let _ = s
        .client
        .post(format!("{}/api/system/config/save", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"key": "tmp.k", "value": "v"}))
        .send()
        .await
        .unwrap();
    let sys_del = s
        .client
        .get(format!("{}/api/system/config/delete/tmp.k", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(sys_del.status(), StatusCode::OK);

    for domain in [
        "application",
        "applicationInstances",
        "applicationOperation",
        "applicationService",
        "dynamicClass",
    ] {
        let ins: Value = s
            .client
            .post(format!("{}/api/config/{domain}/modify/INSERT", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&json!({
                "id": format!("{domain}-1"),
                "appId": "travel-ota",
                "operationName": "POST /api/book",
                "fullClassName": "com.ota.BookService",
                "methodName": "book"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            ins["responseStatusType"]["responseCode"], 0,
            "{domain} modify"
        );

        let batch: Value = s
            .client
            .post(format!(
                "{}/api/config/{domain}/batchModify/INSERT",
                s.base_url
            ))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&json!({"appId": "travel-ota", "items": [{"id": format!("{domain}-2"), "appId": "travel-ota"}]}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(batch["responseStatusType"]["responseCode"], 0);

        for sub in [
            "editList/appId/travel-ota",
            "useResult/appId/travel-ota",
            "useResultAsList/appId/travel-ota",
            "useResultAsListSimple/appId/travel-ota",
            "useResultAsListSimplePaged/appId/travel-ota",
        ] {
            let g: Value = s
                .client
                .get(format!("{}/api/config/{domain}/{sub}", s.base_url))
                .header(ASSERTION_HEADER, &assert_a)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(
                g["responseStatusType"]["responseCode"], 0,
                "{domain}/{sub}: {g}"
            );
        }
    }

    for extra_get in [
        "/api/config/application/regressionList",
        "/api/config/applicationOperation/useResult/operationId/applicationOperation-1",
        "/api/config/applicationOperation/useResult/operationName?appId=travel-ota&operationName=POST%20/api/book",
    ] {
        let r: Value = s
            .client
            .get(format!("{}{extra_get}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r["responseStatusType"]["responseCode"], 0, "{extra_get}");
    }

    for extra_post in [
        (
            "/api/config/applicationOperation/updateDescription",
            json!({"id": "applicationOperation-1", "appId": "travel-ota", "description": "Book flight"}),
        ),
        (
            "/api/config/applicationOperation/updateTags",
            json!({"id": "applicationOperation-1", "appId": "travel-ota", "tags": ["checkout"]}),
        ),
        (
            "/api/config/dynamicClass/replace/travel-ota",
            json!([{"fullClassName": "com.ota.Clock", "methodName": "now"}]),
        ),
    ] {
        let r: Value = s
            .client
            .post(format!("{}{}", s.base_url, extra_post.0))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&extra_post.1)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            r["responseStatusType"]["responseCode"], 0,
            "{}",
            extra_post.0
        );
    }

    let cd1: Value = s
        .client
        .post(format!(
            "{}/api/system/custom-data/plugin/ui-state",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"theme": "dark"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cd1["responseStatusType"]["responseCode"], 0);
    assert_eq!(cd1["body"]["version"], 1);

    let cd2: Value = s
        .client
        .post(format!(
            "{}/api/system/custom-data/plugin/ui-state",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"version": 1, "data": {"theme": "light"}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cd2["responseStatusType"]["responseCode"], 0);
    assert_eq!(cd2["body"]["version"], 2);

    let cd_get: Value = s
        .client
        .get(format!(
            "{}/api/system/custom-data/plugin/ui-state",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cd_get["body"]["data"]["theme"], "light");

    let cd_del: Value = s
        .client
        .delete(format!(
            "{}/api/system/custom-data/plugin/ui-state",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cd_del["body"], true);

    for post_ep in [
        ("/api/config/isolation/enable", json!({})),
        ("/api/config/isolation/disable", json!({})),
        (
            "/api/config/yamlTemplate/pushConfigTemplate",
            json!({"appId": "travel-ota", "configTemplate": "kind: MockPolicy\n"}),
        ),
        (
            "/api/config/yamlTemplate/queryConfigTemplate",
            json!({"appId": "travel-ota"}),
        ),
        ("/api/config/appDb/bind", json!({"appId": "travel-ota"})),
        ("/api/config/appDb/pool", json!({"appId": "travel-ota"})),
        ("/api/config/appDb/retry", json!({"appId": "travel-ota"})),
        ("/api/config/appDb/test", json!({"appId": "travel-ota"})),
        ("/api/config/appDb/unbind", json!({"appId": "travel-ota"})),
        (
            "/api/system/config/mailServer/save",
            json!({"host": "smtp.example.com", "port": 587}),
        ),
        ("/api/system/config/testMail/ops@example.com", json!({})),
        ("/api/auth/login", json!({"email": "ops@example.com"})),
        ("/api/auth/logout", json!({})),
        ("/api/login/loginAsGuest", json!({})),
        ("/api/login/verify", json!({"userName": "ops@example.com"})),
        (
            "/api/appGrant/grant",
            json!({"appId": "travel-ota", "users": ["ops@example.com"]}),
        ),
    ] {
        let r = s
            .client
            .post(format!("{}{}", s.base_url, post_ep.0))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&post_ep.1)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "POST {}", post_ep.0);
    }

    let grp_create: Value = s
        .client
        .post(format!("{}/api/userGroup/create", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "grp-qa", "name": "QA Team"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(grp_create["responseStatusType"]["responseCode"], 0);

    for grp_post in [
        (
            "/api/userGroup/assignApp",
            json!({"groupId": "grp-qa", "appId": "travel-ota"}),
        ),
        (
            "/api/userGroup/assignTask",
            json!({"groupId": "grp-qa", "taskId": "st-1"}),
        ),
        (
            "/api/userGroup/grp-qa/members",
            json!({"members": ["alice@example.com"]}),
        ),
        (
            "/api/userGroup/grp-qa/members/remove",
            json!({"members": ["alice@example.com"]}),
        ),
        (
            "/api/userGroup/unassignApp",
            json!({"groupId": "grp-qa", "appId": "travel-ota"}),
        ),
        (
            "/api/userGroup/unassignTask",
            json!({"groupId": "grp-qa", "taskId": "st-1"}),
        ),
    ] {
        let r = s
            .client
            .post(format!("{}{}", s.base_url, grp_post.0))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&grp_post.1)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "POST {}", grp_post.0);
    }

    for get_ep in [
        "/api/config/isolation/status",
        "/api/config/appDb/get?appId=travel-ota",
        "/api/config/appDb/list",
        "/api/system/config/mailServer/get",
        "/api/auth/config",
        "/api/login/listUsers/ops",
        "/api/login/userFavoriteApp/ops",
        "/api/appGrant/list?appId=travel-ota",
        "/api/userGroup/list",
        "/api/userGroup/my",
        "/api/userGroup/names",
        "/api/userGroup/unassignedMembers",
        "/api/userGroup/grp-qa/apps",
        "/api/userGroup/grp-qa/members",
        "/api/userGroup/grp-qa/tasks",
    ] {
        let r = s
            .client
            .get(format!("{}{get_ep}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "GET {get_ep}");
    }

    let grp_patch = s
        .client
        .patch(format!("{}/api/userGroup/grp-qa", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"name": "QA Platform"}))
        .send()
        .await
        .unwrap();
    assert_eq!(grp_patch.status(), StatusCode::OK);

    let grp_del = s
        .client
        .delete(format!("{}/api/userGroup/grp-qa", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(grp_del.status(), StatusCode::OK);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn control_ext_endpoints_enforce_version_conflicts_validation_and_cloud_auth() {
    let s = shared_server().await;
    let (assert_a, _, ingest_only) = fresh_workspace_tokens();

    for ep in [
        "/api/system/custom-data/ns/k",
        "/api/config/isolation/status",
        "/api/userGroup/list",
        "/api/config/application/regressionList",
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

    let _ = s
        .client
        .post(format!(
            "{}/api/system/custom-data/plugin/lock-test",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"k": 1}))
        .send()
        .await
        .unwrap();

    let conflict: Value = s
        .client
        .post(format!(
            "{}/api/system/custom-data/plugin/lock-test",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"version": 99, "data": {"k": 2}}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_ne!(conflict["responseStatusType"]["responseCode"], 0);
    assert!(conflict["responseStatusType"]["responseDesc"]
        .as_str()
        .unwrap_or_default()
        .contains("Version conflict"));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn control_ext_endpoints_enforce_strict_workspace_isolation() {
    let s = shared_server().await;
    let (assert_a, assert_b, _) = fresh_workspace_tokens();

    let _ = s
        .client
        .post(format!(
            "{}/api/system/custom-data/ns-sec/secret",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"token": "top-secret"}))
        .send()
        .await
        .unwrap();

    let b_cd: Value = s
        .client
        .get(format!(
            "{}/api/system/custom-data/ns-sec/secret",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(b_cd["body"]["data"].is_null());

    let _ = s
        .client
        .post(format!("{}/api/userGroup/create", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"id": "grp-a-only", "name": "A Only"}))
        .send()
        .await
        .unwrap();

    let b_groups: Value = s
        .client
        .get(format!("{}/api/userGroup/list", s.base_url))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(b_groups["body"].as_array().unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn storage_code_case_description_record_browse_recorder_and_scene_happy_path() {
    let s = shared_server().await;
    let (assert_a, _, _) = fresh_workspace_tokens();

    let _ = s
        .client
        .post(format!("{}/api/storage/edit/pinned/add/", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "id": "m-cs-1",
            "appId": "travel-ota",
            "traceId": "trace-cs-01",
            "spanId": "span-cs-1",
            "categoryType": {"name": "Servlet", "entryPoint": true},
            "operationName": "POST /api/book",
            "tags": {"sessionId": "sess-cs-1", "env": "prod"},
            "targetRequest": {"body": "{\"flight\":\"CA101\"}"},
            "targetResponse": {"body": "{\"bookingId\":\"B-9\"}"},
        }))
        .send()
        .await
        .unwrap();

    let code_set: Value = s
        .client
        .post(format!("{}/api/storage/code/settings", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "appId": "travel-ota",
            "versionEnabled": true,
            "contentEnabled": true,
            "ownPackages": ["com.ota"]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(code_set["responseStatusType"]["responseCode"], 0);

    let code_get_set: Value = s
        .client
        .get(format!(
            "{}/api/storage/code/settings?appId=travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(code_get_set["responseStatusType"]["responseCode"], 0);

    let mf: Value = s
        .client
        .post(format!(
            "{}/api/storage/code/manifest?appId=travel-ota&seenOn=10.0.0.1",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "codeVersion": "ver-001",
            "files": {
                "com/ota/Order.java": "public class Order { int price = 100; }"
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mf["responseStatusType"]["responseCode"], 0);

    for route in ["blobs", "texts"] {
        let r: Value = s
            .client
            .post(format!(
                "{}/api/storage/code/{route}?appId=travel-ota&codeVersion=ver-001",
                s.base_url
            ))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&json!({"planId":"p-cov-1","coveredBranches":8,"totalBranches":10}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_ne!(
            r["responseStatusType"]["responseCode"], 0,
            "invalid {route} payload was accepted"
        );
    }
    for post_code in [
        "/api/storage/code/seal?appId=travel-ota&codeVersion=ver-001&finished=true",
        "/api/storage/code/seen?appId=travel-ota&codeVersion=ver-001",
        "/api/storage/code/coverage?appId=travel-ota",
    ] {
        let r: Value = s
            .client
            .post(format!("{}{post_code}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&json!({"planId": "p-cov-1", "coveredBranches": 8, "totalBranches": 10}))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(r["responseStatusType"]["responseCode"], 0, "{post_code}");
    }

    let ver_check: Value = s
        .client
        .get(format!(
            "{}/api/storage/code/version?appId=travel-ota&version=ver-001",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ver_check["body"]["exists"], true);

    for get_code in [
        "/api/storage/code/versions?appId=travel-ota",
        "/api/storage/code/changes?appId=travel-ota&from=ver-001&to=ver-001",
        "/api/storage/code/change?appId=travel-ota&from=ver-001&to=ver-001&id=chg-1",
        "/api/storage/code/file?appId=travel-ota&version=ver-001&path=com/ota/Order.java",
        "/api/storage/code/coverage?appId=travel-ota&planId=p-cov-1",
        "/api/storage/code/current-versions?appId=travel-ota",
    ] {
        let r = s
            .client
            .get(format!("{}{get_code}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "GET {get_code}");
    }

    let code_exp = s
        .client
        .get(format!(
            "{}/api/storage/code/export?appId=travel-ota&version=ver-001",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(code_exp.status(), StatusCode::OK);
    assert!(code_exp
        .headers()
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("application/gzip"));

    let code_del = s
        .client
        .delete(format!(
            "{}/api/storage/code/app?appId=travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(code_del.status(), StatusCode::OK);

    let cd_save: Value = s
        .client
        .post(format!(
            "{}/api/storage/caseDescription/settings",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"appId": "travel-ota", "enabled": true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cd_save["responseStatusType"]["responseCode"], 0);

    let cd_get_set: Value = s
        .client
        .get(format!(
            "{}/api/storage/caseDescription/settings?appId=travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(cd_get_set["responseStatusType"]["responseCode"], 0);

    let claim: Value = s
        .client
        .post(format!("{}/api/storage/caseDescription/claim", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"limit": 5}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let claimed_at = claim["body"][0]["claimedAt"].as_i64().unwrap_or(1000);

    let sub_desc = s
        .client
        .put(format!(
            "{}/api/storage/caseDescription/travel-ota/trace-cs-01",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "claimedAt": claimed_at,
            "text": "Books domestic flight CA101",
            "model": "gemini-2.5-pro"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(sub_desc.status(), StatusCode::OK);

    let got_desc: Value = s
        .client
        .get(format!(
            "{}/api/storage/caseDescription/travel-ota/trace-cs-01",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(got_desc["body"]["text"], "Books domestic flight CA101");

    let regen = s
        .client
        .post(format!(
            "{}/api/storage/caseDescription/travel-ota/trace-cs-01/regenerate",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(regen.status(), StatusCode::OK);

    let ov: Value = s
        .client
        .post(format!("{}/api/storage/record/overview", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"traceId": "trace-cs-01", "appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ov["responseStatusType"]["responseCode"], 0);

    let calls: Value = s
        .client
        .post(format!("{}/api/storage/record/calls", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"traceId": "trace-cs-01", "appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(calls["responseStatusType"]["responseCode"], 0);

    let frag = s
        .client
        .get(format!(
            "{}/api/storage/record/body?traceId=trace-cs-01&category=Servlet&id=m-cs-1&side=response",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(frag.status(), StatusCode::OK);

    let dl_body = s
        .client
        .get(format!(
            "{}/api/storage/record/body/download?traceId=trace-cs-01&category=Servlet&id=m-cs-1&side=response",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(dl_body.status(), StatusCode::OK);

    let exp_start: Value = s
        .client
        .post(format!("{}/api/storage/record/export", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"traceId": "trace-cs-01", "appId": "travel-ota"}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let exp_task_id = exp_start["body"]["taskId"].as_str().unwrap().to_string();

    for exp_get in [
        format!("/api/storage/record/export/{exp_task_id}"),
        format!("/api/storage/record/export/{exp_task_id}/download"),
    ] {
        let r = s
            .client
            .get(format!("{}{exp_get}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "{exp_get}");
    }

    let sql_res = s
        .client
        .post(format!("{}/api/recorder/query", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({
            "sql": "SELECT 1 AS ok",
            "since": "2026-01-01T00:00:00Z",
            "until": "2026-12-31T23:59:59Z"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(sql_res.status(), StatusCode::OK);
    let sql_json: Value = sql_res.json().await.unwrap();
    assert_eq!(sql_json["rowCount"], 1, "recorder query failed: {sql_json}");
    assert_eq!(sql_json["columns"], json!(["ok"]));
    assert_eq!(sql_json["rows"][0][0], 1);

    let qm_req = encode_zstd_json(&SpMocker {
        app_id: Some("travel-ota".to_string()),
        trace_id: "trace-cs-01".to_string(),
        ..Default::default()
    })
    .unwrap();
    let qm_res = s
        .client
        .post(format!("{}/api/storage/record/queryMockers", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .body(qm_req)
        .send()
        .await
        .unwrap();
    assert_eq!(qm_res.status(), StatusCode::OK);
    let qm_bytes = qm_res.bytes().await.unwrap();
    let qm_decompressed = zstd::stream::decode_all(&qm_bytes[..]).unwrap();
    let qm_json: Value = serde_json::from_slice(&qm_decompressed).unwrap();
    assert!(!qm_json.as_array().unwrap().is_empty());

    for post_st in [
        ("/api/scene/findByAppId", json!({"appId": "travel-ota"})),
        ("/api/storage/dedup/clear?appId=travel-ota", json!({})),
        (
            "/api/storage/edit/add/Rolling/",
            json!({"appId": "travel-ota", "traceId": "trace-roll-1", "categoryType": "Servlet", "operationName": "GET /ping"}),
        ),
        (
            "/api/storage/edit/pinned/update/",
            json!({"id": "m-cs-1", "appId": "travel-ota", "traceId": "trace-cs-01", "categoryType": "Servlet", "operationName": "POST /api/book"}),
        ),
        (
            "/api/storage/edit/pinned/trace-cs-01/trace-cs-clone/",
            json!({}),
        ),
        (
            "/api/storage/edit/update/",
            json!({"id": "m-cs-1", "appId": "travel-ota", "traceId": "trace-cs-01", "categoryType": "Servlet", "operationName": "POST /api/book"}),
        ),
        (
            "/api/storage/record/batchQueryMockers",
            json!({"items": []}),
        ),
        (
            "/api/storage/record/batchQueryMockersTest",
            json!({"items": []}),
        ),
        (
            "/api/storage/record/batchSaveReplayResult",
            json!({"items": []}),
        ),
        (
            "/api/storage/record/dropDetails",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/storage/record/dropStats",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/storage/record/invalidCase",
            json!({"appId": "travel-ota", "traceId": "t-inv"}),
        ),
        (
            "/api/storage/record/invalidIncompleteRecord",
            json!({"appId": "travel-ota", "traceId": "t-inc"}),
        ),
        (
            "/api/storage/record/queryBodyByFingerprint",
            json!({"fingerprint": "fp-1"}),
        ),
        (
            "/api/storage/record/queryMockersTest",
            json!({"appId": "travel-ota", "traceId": "trace-cs-01"}),
        ),
        (
            "/api/storage/replay/diagnostics",
            json!([{"replayId": "rpl-diag-1", "appId": "travel-ota", "type": "MOCK_MISS"}]),
        ),
        (
            "/api/storage/replay/query/countByOperationName",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/storage/replay/query/replayCase",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/storage/visualization/query",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/storage/visualization/view",
            json!({"appId": "travel-ota", "traceId": "trace-cs-01"}),
        ),
        (
            "/api/traces/attr-rule-hourly-buckets",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/traces/attr-rule-statistics",
            json!({"appId": "travel-ota"}),
        ),
        (
            "/api/traces/find-by-attr",
            json!({"appId": "travel-ota", "key": "env", "value": "prod"}),
        ),
        ("/v1/metrics", json!({"resourceMetrics": []})),
        ("/vi/storage/monitor/test-event", json!({"event": "ping"})),
        ("/api/storage/edit/removeBy/", json!({"id": "non-existent"})),
    ] {
        let r = s
            .client
            .post(format!("{}{}", s.base_url, post_st.0))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&post_st.1)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "POST {}", post_st.0);
        if let Ok(jb) = r.json::<Value>().await {
            if let Some(rc) = jb.pointer("/responseStatusType/responseCode") {
                assert_eq!(rc, 0, "POST {}: {jb}", post_st.0);
            }
        }
    }

    for get_st in [
        "/api/recorder/logs/schema",
        "/api/recorder/metrics/schema",
        "/api/recorder/logs?trace_id=trace-cs-01&since=2026-01-01T00:00:00Z&until=2026-12-31T23:59:59Z",
        "/api/recorder/metrics?metric_name=sp.requests&since=2026-01-01T00:00:00Z&until=2026-12-31T23:59:59Z",
        "/api/replay-db-stats?replayId=rpl-diag-1",
        "/api/scene/clearRecordingPool/travel-ota",
        "/api/scene/clearReplayPool/travel-ota",
        "/api/storage/edit/copy/?traceId=trace-roll-1",
        "/api/storage/edit/removeBy/status/",
        "/api/storage/record/completeness?traceId=trace-cs-01",
        "/api/storage/record/segment-completeness?traceId=trace-cs-01",
        "/api/storage/record/segment-completeness/incomplete?appId=travel-ota",
        "/api/storage/record/trace/trace-cs-01",
        "/api/storage/record/trace/trace-cs-01/children",
        "/api/storage/record/trace/spanDetail?traceId=trace-cs-01&spanId=span-cs-1",
        "/api/storage/replay/diagnostics/rpl-diag-1?appId=travel-ota",
        "/api/storage/replay/query/viewRecord/?traceId=trace-cs-01",
        "/api/storage/session/sess-cs-1?appId=travel-ota",
        "/api/traces/trace-cs-01/summary",
        "/vi/storage/diagnostics",
        "/api/storage/edit/remove/?id=non-existent",
        "/api/storage/edit/removeAll/?traceId=non-existent",
    ] {
        let r = s
            .client
            .get(format!("{}{get_st}", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK, "GET {get_st}");
        if let Ok(jb) = r.json::<Value>().await {
            if let Some(rc) = jb.pointer("/responseStatusType/responseCode") {
                assert_eq!(rc, 0, "GET {get_st}: {jb}");
            }
        }
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn storage_ext_endpoints_enforce_gated_sql_safety_export_410_claim_409_and_auth() {
    let s = shared_server().await;
    let (assert_a, _, ingest_only) = fresh_workspace_tokens();

    for ep in [
        "/api/storage/code/versions?appId=travel-ota",
        "/api/storage/caseDescription/settings?appId=travel-ota",
        "/api/recorder/logs/schema",
        "/api/replay-db-stats?replayId=r1",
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

    let gone = s
        .client
        .get(format!(
            "{}/api/storage/code/export?appId=travel-ota&version=missing-v99",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(gone.status(), StatusCode::GONE);

    let bad_max = s
        .client
        .get(format!(
            "{}/api/storage/code/export?appId=travel-ota&version=v1&maxBytes=0",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_max.status(), StatusCode::BAD_REQUEST);

    let traversal: Value = s
        .client
        .get(format!(
            "{}/api/storage/code/file?appId=travel-ota&version=v1&path=../etc/passwd",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(traversal["responseStatusType"]["responseCode"], 1);

    let stale_desc = s
        .client
        .put(format!(
            "{}/api/storage/caseDescription/travel-ota/unclaimed-trace",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"claimedAt": 999999, "text": "stale", "model": "m"}))
        .send()
        .await
        .unwrap();
    assert_eq!(stale_desc.status(), StatusCode::CONFLICT);

    for forbidden_sql in [
        "DROP TABLE traces",
        "SELECT * FROM read_text('/etc/hostname')",
    ] {
        let bad_sql: Value = s
            .client
            .post(format!("{}/api/recorder/query", s.base_url))
            .header(ASSERTION_HEADER, &assert_a)
            .json(&json!({
                "sql": forbidden_sql,
                "since": "2026-01-01T00:00:00Z",
                "until": "2026-01-02T00:00:00Z"
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(
            bad_sql["responseStatusType"]["responseCode"], 1,
            "{forbidden_sql}"
        );
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn storage_ext_endpoints_enforce_strict_workspace_isolation() {
    let s = shared_server().await;
    let (assert_a, assert_b, _) = fresh_workspace_tokens();

    let _ = s
        .client
        .post(format!(
            "{}/api/storage/code/manifest?appId=travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!({"codeVersion": "ws-a-ver-1", "files": {"com/a/Main.java": "class Main {}"}}))
        .send()
        .await
        .unwrap();

    let b_ver: Value = s
        .client
        .get(format!(
            "{}/api/storage/code/version?appId=travel-ota&version=ws-a-ver-1",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(b_ver["body"]["exists"], false);

    let b_exp = s
        .client
        .get(format!(
            "{}/api/storage/code/export?appId=travel-ota&version=ws-a-ver-1",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap();
    assert_eq!(b_exp.status(), StatusCode::GONE);

    let _ = s
        .client
        .post(format!("{}/api/storage/replay/diagnostics", s.base_url))
        .header(ASSERTION_HEADER, &assert_a)
        .json(&json!([{"replayId": "rpl-ws-a", "appId": "travel-ota", "type": "MOCK_MISS"}]))
        .send()
        .await
        .unwrap();

    let b_diag: Value = s
        .client
        .get(format!(
            "{}/api/storage/replay/diagnostics/rpl-ws-a?appId=travel-ota",
            s.base_url
        ))
        .header(ASSERTION_HEADER, &assert_b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(b_diag["body"].as_array().unwrap().is_empty());
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn hosted_recording_callbacks_require_trusted_credentials() {
    let s = shared_server().await;
    let observer = mint_assertion(RECORDING_WORKSPACE, Some("observer"), Some(&["ingest"]));
    let body = json!({"appId":"orders","traceId":"recording-43","codeVersion":"v43",
        "files":{"orders.java":"class Orders {}"}});
    for path in [
        "record/invalidCase",
        "record/invalidIncompleteRecord",
        "code/manifest?appId=orders",
        "code/blobs?appId=orders",
        "code/texts?appId=orders&codeVersion=v43",
        "code/seal?appId=orders&codeVersion=v43",
        "code/seen?appId=orders&codeVersion=v43",
    ] {
        let url = format!("{}/api/storage/{path}", s.base_url);
        let denied = s
            .client
            .post(&url)
            .header(ASSERTION_HEADER, &observer)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(denied.status(), StatusCode::FORBIDDEN, "{path}");
        let response = s
            .client
            .post(&url)
            .bearer_auth(RECORDING_TOKEN)
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{path}");
        let result: Value = response.json().await.unwrap();
        if path.starts_with("code/blobs") || path.starts_with("code/texts") {
            // The JSON body reaches the authenticated binary parser and is rejected as malformed.
            assert_eq!(
                result["responseStatusType"]["responseCode"], 1,
                "{path}: {result}"
            );
        } else {
            assert_eq!(
                result["responseStatusType"]["responseCode"], 0,
                "{path}: {result}"
            );
        }
        if path.starts_with("code/seen") {
            assert_eq!(result["body"]["known"], true, "{result}");
        }
    }
    let read = s
        .client
        .get(format!(
            "{}/api/storage/code/versions?appId=orders",
            s.base_url
        ))
        .bearer_auth(RECORDING_TOKEN)
        .send()
        .await
        .unwrap();
    assert!(matches!(
        read.status(),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    ));
}

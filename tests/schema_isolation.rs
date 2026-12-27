use chrono::Utc;
use serde_json::json;
use softprobe_server::domain::{
    CompareResult, DiffKind, DiffStatus, EntryCapture, FieldDiff, MockStub, PolicyKind,
    ReplayItemStatus, ReplayPlan, ReplayPlanConfig, ReplayPlanItem, ReplayPlanStatus, ReplayPolicy,
    ServiceName, TargetPayload, TestCase, TestCaseFilter, TestCasePayload, TestCaseSource,
    WorkspaceId,
};
use softprobe_server::repo::ArexRepository;
use sqlx::Row;
use std::collections::BTreeMap;
use std::str::FromStr;
use uuid::Uuid;

fn test_postgres_dsn() -> String {
    std::env::var("AREX_TEST_DATABASE_URL").expect("run make test-arex for isolated PostgreSQL")
}

async fn isolated_repo() -> (ArexRepository, String) {
    let schema = format!("arex_test_{}", Uuid::new_v4().simple());
    let repo = ArexRepository::connect_and_migrate(&test_postgres_dsn(), &schema, 4)
        .await
        .expect("connect and migrate isolated test schema");
    (repo, schema)
}

async fn drop_schema(repo: &ArexRepository, schema: &str) {
    let drop_stmt = format!("DROP SCHEMA IF EXISTS \"{schema}\" CASCADE");
    sqlx::query(&drop_stmt)
        .execute(repo.pool())
        .await
        .expect("drop isolated test schema");
}

fn sample_payload(body: &str) -> TestCasePayload {
    let mut req_attrs = BTreeMap::new();
    req_attrs.insert("HttpMethod".to_string(), json!("POST"));
    TestCasePayload {
        entry: EntryCapture {
            agent: None,
            payload_capture: None,
            method: "POST".to_string(),
            path: "/api/orders/checkout".to_string(),
            headers: BTreeMap::from([("content-type".to_string(), "application/json".to_string())]),
            request_body: Some(r#"{"flightId":"MU5101"}"#.to_string()),
            recorded_status: 200,
            recorded_headers: BTreeMap::from([(
                "content-type".to_string(),
                "application/json".to_string(),
            )]),
            recorded_body: Some(body.to_string()),
            segment_id: Some("0102030405060708".to_string()),
        },
        mocks: vec![MockStub {
            payload_capture: None,
            id: "mock-ndc-1".to_string(),
            category: "HttpClient".to_string(),
            operation_name: "/ndc/v21.3/airShopping".to_string(),
            sequence: 1,
            target_request: TargetPayload {
                body: Some("{\"origin\":\"SHA\"}".to_string()),
                attributes: req_attrs,
                payload_type: Some("java.lang.String".to_string()),
            },
            target_response: TargetPayload {
                body: Some(body.to_string()),
                attributes: BTreeMap::new(),
                payload_type: Some("java.lang.String".to_string()),
            },
        }],
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn schema_contains_exact_five_arex_tables_and_zero_legacy_tables_or_app_id() {
    let (repo, schema) = isolated_repo().await;

    let table_rows = sqlx::query(
        "SELECT table_name FROM information_schema.tables \
         WHERE table_schema = $1 AND table_name <> '_sqlx_migrations' \
         ORDER BY table_name ASC",
    )
    .bind(&schema)
    .fetch_all(repo.pool())
    .await
    .expect("query schema tables");

    let tables: Vec<String> = table_rows
        .iter()
        .map(|row| row.get::<String, _>("table_name"))
        .collect();
    assert_eq!(
        tables,
        vec![
            "agent_instance",
            "code_content",
            "code_manifest",
            "code_manifest_part",
            "compare_result",
            "control_config",
            "injection_catalog",
            "invalid_recording",
            "pinned_mocker",
            "recording_pseudonym_key",
            "replay_audit_event",
            "replay_plan",
            "replay_plan_item",
            "replay_policy",
            "replay_signing_key",
            "rolling_case_index",
            "service_registry",
            "test_case",
            "test_case_document",
            "test_case_link",
            "test_run_result",
        ]
    );

    let legacy_columns = sqlx::query(
        "SELECT table_name, column_name FROM information_schema.columns \
         WHERE table_schema = $1 AND column_name IN ('app_id', 'principal_id', 'fs_node_id')",
    )
    .bind(&schema)
    .fetch_all(repo.pool())
    .await
    .expect("query legacy columns");
    assert!(
        legacy_columns.is_empty(),
        "no legacy app_id or sp_control columns allowed, found {legacy_columns:?}"
    );

    let pk_rows = sqlx::query(
        "SELECT tc.table_name, kcu.column_name, kcu.ordinal_position \
         FROM information_schema.table_constraints tc \
         JOIN information_schema.key_column_usage kcu \
           ON tc.constraint_name = kcu.constraint_name \
          AND tc.table_schema = kcu.table_schema \
         WHERE tc.table_schema = $1 AND tc.constraint_type = 'PRIMARY KEY' \
           AND tc.table_name <> '_sqlx_migrations' \
         ORDER BY tc.table_name ASC, kcu.ordinal_position ASC",
    )
    .bind(&schema)
    .fetch_all(repo.pool())
    .await
    .expect("query composite primary keys");

    let pks: Vec<(String, String, i32)> = pk_rows
        .iter()
        .map(|row| {
            (
                row.get::<String, _>("table_name"),
                row.get::<String, _>("column_name"),
                row.get::<i32, _>("ordinal_position"),
            )
        })
        .collect();
    assert_eq!(
        pks,
        vec![
            ("agent_instance".into(), "workspace_id".into(), 1),
            ("agent_instance".into(), "id".into(), 2),
            ("code_content".into(), "workspace_id".into(), 1),
            ("code_content".into(), "service_name".into(), 2),
            ("code_content".into(), "sha256".into(), 3),
            ("code_manifest".into(), "workspace_id".into(), 1),
            ("code_manifest".into(), "service_name".into(), 2),
            ("code_manifest".into(), "code_version".into(), 3),
            ("code_manifest_part".into(), "workspace_id".into(), 1),
            ("code_manifest_part".into(), "service_name".into(), 2),
            ("code_manifest_part".into(), "upload_id".into(), 3),
            ("code_manifest_part".into(), "part_index".into(), 4),
            ("compare_result".into(), "workspace_id".into(), 1),
            ("compare_result".into(), "id".into(), 2),
            ("control_config".into(), "workspace_id".into(), 1),
            ("control_config".into(), "id".into(), 2),
            ("injection_catalog".into(), "workspace_id".into(), 1),
            ("invalid_recording".into(), "workspace_id".into(), 1),
            ("invalid_recording".into(), "trace_id".into(), 2),
            ("invalid_recording".into(), "service_name".into(), 3),
            ("invalid_recording".into(), "segment_id".into(), 4),
            ("pinned_mocker".into(), "workspace_id".into(), 1),
            ("pinned_mocker".into(), "id".into(), 2),
            ("recording_pseudonym_key".into(), "workspace_id".into(), 1),
            ("replay_audit_event".into(), "workspace_id".into(), 1),
            ("replay_audit_event".into(), "id".into(), 2),
            ("replay_plan".into(), "workspace_id".into(), 1),
            ("replay_plan".into(), "id".into(), 2),
            ("replay_plan_item".into(), "workspace_id".into(), 1),
            ("replay_plan_item".into(), "id".into(), 2),
            ("replay_policy".into(), "workspace_id".into(), 1),
            ("replay_policy".into(), "id".into(), 2),
            ("replay_signing_key".into(), "workspace_id".into(), 1),
            ("rolling_case_index".into(), "workspace_id".into(), 1),
            ("rolling_case_index".into(), "record_id".into(), 2),
            ("service_registry".into(), "workspace_id".into(), 1),
            ("service_registry".into(), "id".into(), 2),
            ("test_case".into(), "workspace_id".into(), 1),
            ("test_case".into(), "id".into(), 2),
            ("test_case_document".into(), "workspace_id".into(), 1),
            ("test_case_document".into(), "id".into(), 2),
            ("test_case_link".into(), "workspace_id".into(), 1),
            ("test_case_link".into(), "id".into(), 2),
            ("test_run_result".into(), "workspace_id".into(), 1),
            ("test_run_result".into(), "id".into(), 2),
        ]
    );

    drop_schema(&repo, &schema).await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL, run make test-arex"]
async fn two_workspaces_store_and_query_identical_service_and_ids_without_leakage() {
    let (repo, schema) = isolated_repo().await;

    let ws_a = WorkspaceId::from_str("11111111-1111-4111-8111-111111111111").unwrap();
    let ws_b = WorkspaceId::from_str("22222222-2222-4222-8222-222222222222").unwrap();
    let service = ServiceName::parse("travel-ota").unwrap();
    let now = Utc::now();

    let case_a = TestCase {
        workspace_id: ws_a,
        id: "case-shared-id".to_string(),
        service_name: service.clone(),
        operation_name: Some("POST /api/orders/checkout".to_string()),
        title: "Workspace A international checkout".to_string(),
        description: "Verifies baggage allowance calculation for workspace A".to_string(),
        labels: vec!["checkout".to_string(), "intl".to_string()],
        suite_name: Some("regression/checkout".to_string()),
        source: TestCaseSource::Pinned,
        source_trace_id: Some("trace-aaaa1111".to_string()),
        source_session_id: Some("sess-a".to_string()),
        environment: Some(0),
        version: Some("v1.3.1".to_string()),
        payload: sample_payload(r#"{"tenant":"A","status":"BOOKED"}"#),
        created_at: now,
        updated_at: now,
    };

    let case_b = TestCase {
        workspace_id: ws_b,
        id: "case-shared-id".to_string(),
        service_name: service.clone(),
        operation_name: Some("POST /api/orders/checkout".to_string()),
        title: "Workspace B domestic refund".to_string(),
        description: "Synthetic edge case for non-refundable fare".to_string(),
        labels: vec!["checkout".to_string(), "refund".to_string()],
        suite_name: Some("synthetic/refunds".to_string()),
        source: TestCaseSource::Synthetic,
        source_trace_id: None,
        source_session_id: None,
        environment: Some(1),
        version: Some("v1.3.1".to_string()),
        payload: sample_payload(r#"{"tenant":"B","status":"REFUND_DENIED"}"#),
        created_at: now,
        updated_at: now,
    };

    repo.upsert_test_case(&case_a).await.expect("insert case_a");
    repo.upsert_test_case(&case_b).await.expect("insert case_b");

    let fetched_a = repo
        .get_test_case(ws_a, "case-shared-id")
        .await
        .unwrap()
        .expect("case_a exists");
    let fetched_b = repo
        .get_test_case(ws_b, "case-shared-id")
        .await
        .unwrap()
        .expect("case_b exists");
    assert_eq!(fetched_a.title, "Workspace A international checkout");
    assert_eq!(fetched_b.title, "Workspace B domestic refund");
    assert_eq!(fetched_a.source, TestCaseSource::Pinned);
    assert_eq!(fetched_b.source, TestCaseSource::Synthetic);

    let a_checkout = repo
        .list_test_cases(
            ws_a,
            &TestCaseFilter {
                service_name: Some(service.clone()),
                labels: vec!["checkout".to_string()],
                limit: 50,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(a_checkout.len(), 1);
    assert_eq!(a_checkout[0].workspace_id, ws_a);
    assert_eq!(
        a_checkout[0].payload.entry.recorded_body.as_deref(),
        Some(r#"{"tenant":"A","status":"BOOKED"}"#)
    );

    let a_refund = repo
        .list_test_cases(
            ws_a,
            &TestCaseFilter {
                labels: vec!["refund".to_string()],
                limit: 50,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(
        a_refund.is_empty(),
        "workspace A must never see workspace B labels"
    );

    for (ws, status, diff_status) in [
        (ws_a, ReplayItemStatus::Passed, DiffStatus::Match),
        (ws_b, ReplayItemStatus::DiffFailed, DiffStatus::Mismatch),
    ] {
        repo.upsert_replay_policy(&ReplayPolicy {
            workspace_id: ws,
            id: "pol-shared".to_string(),
            service_name: service.clone(),
            kind: PolicyKind::IgnoreRule,
            operation_name: None,
            payload: json!({"paths": ["$.timestamp"]}),
            updated_at: now,
        })
        .await
        .unwrap();

        repo.upsert_replay_plan(&ReplayPlan {
            workspace_id: ws,
            id: "plan-shared".to_string(),
            service_name: service.clone(),
            status: ReplayPlanStatus::Completed,
            target_endpoint: "http://127.0.0.1:18080".to_string(),
            config: ReplayPlanConfig {
                plan_name: Some("nightly".to_string()),
                case_ids: vec!["case-shared-id".to_string()],
                ..Default::default()
            },
            created_at: now,
            updated_at: now,
        })
        .await
        .unwrap();

        repo.upsert_replay_plan_item(&ReplayPlanItem {
            workspace_id: ws,
            id: "item-shared".to_string(),
            plan_id: "plan-shared".to_string(),
            case_id: "case-shared-id".to_string(),
            status,
            replay_trace_id: Some(format!("replay-{ws}")),
            error_message: None,
            updated_at: now,
        })
        .await
        .unwrap();

        repo.insert_compare_result(&CompareResult {
            workspace_id: ws,
            id: "cmp-shared".to_string(),
            plan_id: "plan-shared".to_string(),
            item_id: "item-shared".to_string(),
            case_id: "case-shared-id".to_string(),
            diff_status,
            diffs: if diff_status == DiffStatus::Mismatch {
                vec![FieldDiff {
                    path: "$.status".to_string(),
                    kind: DiffKind::ValueMismatch,
                    expected: json!("REFUND_DENIED"),
                    actual: json!("REFUND_APPROVED"),
                }]
            } else {
                Vec::new()
            },
            created_at: now,
        })
        .await
        .unwrap();
    }

    let cmp_a = repo
        .list_compare_results(ws_a, Some("plan-shared"), None, 10)
        .await
        .unwrap();
    let cmp_b = repo
        .list_compare_results(ws_b, Some("plan-shared"), None, 10)
        .await
        .unwrap();
    assert_eq!(cmp_a.len(), 1);
    assert_eq!(cmp_a[0].diff_status, DiffStatus::Match);
    assert!(cmp_a[0].diffs.is_empty());

    assert_eq!(cmp_b.len(), 1);
    assert_eq!(cmp_b[0].diff_status, DiffStatus::Mismatch);
    assert_eq!(cmp_b[0].diffs.len(), 1);

    repo.delete_replay_policy(ws_b, "pol-shared").await.unwrap();
    assert_eq!(
        repo.list_replay_policies(ws_a, Some(&service), None)
            .await
            .unwrap()
            .len(),
        1
    );
    assert!(repo
        .list_replay_policies(ws_b, Some(&service), None)
        .await
        .unwrap()
        .is_empty());

    drop_schema(&repo, &schema).await;
}

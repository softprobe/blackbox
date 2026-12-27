//! SQL statement registry loaded from `.sql` files at compile time.

pub mod gateway;

pub const GET_INJECTION_CATALOG: &str = include_str!("get_injection_catalog.sql");

pub const CREATE_SCHEMA: &str = include_str!("create_schema.sql");
pub const SET_SEARCH_PATH: &str = include_str!("set_search_path.sql");

pub const UPSERT_TEST_CASE: &str = include_str!("upsert_test_case.sql");
pub const GET_TEST_CASE: &str = include_str!("get_test_case.sql");
pub const LIST_TEST_CASES: &str = include_str!("list_test_cases.sql");
pub const DELETE_TEST_CASE: &str = include_str!("delete_test_case.sql");

pub const UPSERT_REPLAY_PLAN: &str = include_str!("upsert_replay_plan.sql");
pub const UPDATE_REPLAY_PLAN_STATUS: &str = include_str!("update_replay_plan_status.sql");
pub const GET_REPLAY_PLAN: &str = include_str!("get_replay_plan.sql");
pub const LIST_REPLAY_PLANS: &str = include_str!("list_replay_plans.sql");

pub const UPSERT_REPLAY_PLAN_ITEM: &str = include_str!("upsert_replay_plan_item.sql");
pub const LIST_REPLAY_PLAN_ITEMS: &str = include_str!("list_replay_plan_items.sql");

pub const INSERT_COMPARE_RESULT: &str = include_str!("insert_compare_result.sql");
pub const LIST_COMPARE_RESULTS: &str = include_str!("list_compare_results.sql");

pub const UPSERT_REPLAY_POLICY: &str = include_str!("upsert_replay_policy.sql");
pub const LIST_REPLAY_POLICIES: &str = include_str!("list_replay_policies.sql");
pub const DELETE_REPLAY_POLICY: &str = include_str!("delete_replay_policy.sql");

pub const PING_DATABASE: &str = include_str!("ping_database.sql");

pub const UPSERT_SERVICE_REGISTRY: &str = include_str!("upsert_service_registry.sql");
pub const GET_SERVICE_REGISTRY: &str = include_str!("get_service_registry.sql");
pub const LIST_SERVICE_REGISTRY: &str = include_str!("list_service_registry.sql");
pub const DELETE_SERVICE_REGISTRY: &str = include_str!("delete_service_registry.sql");

pub const UPSERT_AGENT_INSTANCE: &str = include_str!("upsert_agent_instance.sql");
pub const LIST_AGENT_INSTANCES: &str = include_str!("list_agent_instances.sql");
pub const DELETE_AGENT_INSTANCES: &str = include_str!("delete_agent_instances.sql");

pub const UPSERT_CONTROL_CONFIG: &str = include_str!("upsert_control_config.sql");
pub const GET_CONTROL_CONFIG: &str = include_str!("get_control_config.sql");
pub const LIST_CONTROL_CONFIGS: &str = include_str!("list_control_configs.sql");
pub const DELETE_CONTROL_CONFIGS: &str = include_str!("delete_control_configs.sql");

pub const UPSERT_PINNED_MOCKER: &str = include_str!("upsert_pinned_mocker.sql");
pub const LIST_PINNED_MOCKERS: &str = include_str!("list_pinned_mockers.sql");
pub const UPDATE_PINNED_MOCKER_TAGS: &str = include_str!("update_pinned_mocker_tags.sql");
pub const DELETE_PINNED_MOCKERS: &str = include_str!("delete_pinned_mockers.sql");

pub const INSERT_REPLAY_AUDIT_EVENT: &str = include_str!("insert_replay_audit_event.sql");
pub const LIST_REPLAY_AUDIT_EVENTS: &str = include_str!("list_replay_audit_events.sql");

pub const UPSERT_TEST_CASE_DOCUMENT: &str = include_str!("upsert_test_case_document.sql");
pub const GET_TEST_CASE_DOCUMENT: &str = include_str!("get_test_case_document.sql");
pub const LIST_TEST_CASE_DOCUMENTS: &str = include_str!("list_test_case_documents.sql");
pub const DELETE_TEST_CASE_DOCUMENT: &str = include_str!("delete_test_case_document.sql");

pub const DELETE_TEST_CASE_LINKS_FOR_CASE: &str =
    include_str!("delete_test_case_links_for_case.sql");
pub const UPSERT_TEST_CASE_LINK: &str = include_str!("upsert_test_case_link.sql");
pub const LIST_TEST_CASE_LINKS: &str = include_str!("list_test_case_links.sql");

pub const INSERT_TEST_RUN_RESULT: &str = include_str!("insert_test_run_result.sql");
pub const GET_TEST_RUN_RESULT: &str = include_str!("get_test_run_result.sql");
pub const LIST_TEST_RUN_RESULTS_BY_RUN: &str = include_str!("list_test_run_results_by_run.sql");
pub const LIST_LATEST_TEST_RUN_RESULTS_BY_SERVICE: &str =
    include_str!("list_latest_test_run_results_by_service.sql");

pub const UPSERT_ROLLING_CASE_INDEX: &str = include_str!("upsert_rolling_case_index.sql");
pub const LIST_ROLLING_CASE_INDEX: &str = include_str!("list_rolling_case_index.sql");
pub const COUNT_ROLLING_CASE_INDEX: &str = include_str!("count_rolling_case_index.sql");
pub const DELETE_ROLLING_CASE_INDEX: &str = include_str!("delete_rolling_case_index.sql");
pub const COUNT_ROLLING_OPS: &str = include_str!("count_rolling_ops.sql");
pub const LIST_ROLLING_VERSIONS: &str = include_str!("list_rolling_versions.sql");
pub const UPDATE_ROLLING_CASE_TAGS: &str = include_str!("update_rolling_case_tags.sql");

pub const ASSEMBLE_CODE_MANIFEST: &str = include_str!("assemble_code_manifest.sql");
pub const CLAIM_DEDUP_SCENE: &str = include_str!("claim_dedup_scene.sql");
pub const COUNT_ACTIVE_CODE_UPLOADS: &str = include_str!("count_active_code_uploads.sql");
pub const DELETE_CODE_CONTENT: &str = include_str!("delete_code_content.sql");
pub const DELETE_CODE_MANIFEST: &str = include_str!("delete_code_manifest.sql");
pub const DELETE_CODE_MANIFEST_PART: &str = include_str!("delete_code_manifest_part.sql");
pub const DELETE_CODE_VERSIONS: &str = include_str!("delete_code_versions.sql");
pub const DELETE_EXPIRED_CODE_MANIFEST_PARTS: &str =
    include_str!("delete_expired_code_manifest_parts.sql");
pub const DELETE_INVALID_DEDUP_SCENES: &str = include_str!("delete_invalid_dedup_scenes.sql");
pub const DELETE_INVALID_PINNED_MOCKERS: &str = include_str!("delete_invalid_pinned_mockers.sql");
pub const DELETE_INVALID_ROLLING_ENTRIES: &str = include_str!("delete_invalid_rolling_entries.sql");
pub const GET_CODE_MANIFEST: &str = include_str!("get_code_manifest.sql");
pub const GET_CODE_MANIFEST_PART_STATS: &str = include_str!("get_code_manifest_part_stats.sql");
pub const GET_CODE_SETTINGS: &str = include_str!("get_code_settings.sql");
pub const GET_CODE_VERSION_METADATA: &str = include_str!("get_code_version_metadata.sql");
pub const GET_CODE_VERSION_TO_SEAL: &str = include_str!("get_code_version_to_seal.sql");
pub const GET_RECORDING_PSEUDONYM_KEY: &str = include_str!("get_recording_pseudonym_key.sql");
pub const INSERT_CODE_CONTENT: &str = include_str!("insert_code_content.sql");
pub const INSERT_CODE_MANIFEST_PART: &str = include_str!("insert_code_manifest_part.sql");
pub const INSERT_INVALID_RECORDING: &str = include_str!("insert_invalid_recording.sql");
pub const INSERT_RECORDING_PSEUDONYM_KEY: &str = include_str!("insert_recording_pseudonym_key.sql");
pub const IS_CODE_CONTENT_REQUESTED: &str = include_str!("is_code_content_requested.sql");
pub const IS_RECORDING_INVALID: &str = include_str!("is_recording_invalid.sql");
pub const LIST_INVALID_RECORDINGS: &str = include_str!("list_invalid_recordings.sql");
pub const LIST_MISSING_CODE_HASHES: &str = include_str!("list_missing_code_hashes.sql");
pub const LOCK_CODE_UPLOAD: &str = include_str!("lock_code_upload.sql");
pub const LOCK_RECORDING: &str = include_str!("lock_recording.sql");
pub const UPSERT_CODE_MANIFEST: &str = include_str!("upsert_code_manifest.sql");

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::Path;

    #[test]
    fn rust_sources_contain_zero_inline_sql_statements() {
        let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let patterns: &[(&str, &str)] = &[
            ("SELECT ", " FROM "),
            ("INSERT INTO ", "("),
            ("UPDATE ", " SET "),
            ("DELETE FROM ", "WHERE"),
            ("CREATE TABLE", "("),
            ("ALTER TABLE", " "),
            ("DROP TABLE", " "),
            ("STRPOS(", "CAST("),
            ("CAST(ATTRIBUTES[", "AS VARCHAR)"),
        ];

        fn collect_rs_files(dir: &Path, out: &mut Vec<std::path::PathBuf>) {
            for entry in fs::read_dir(dir).expect("read src dir") {
                let path = entry.expect("dir entry").path();
                if path.is_dir() {
                    collect_rs_files(&path, out);
                } else if path.extension().and_then(|s| s.to_str()) == Some("rs") {
                    out.push(path);
                }
            }
        }

        let mut rs_files = Vec::new();
        collect_rs_files(&src_dir, &mut rs_files);
        for path in rs_files {
            let content = fs::read_to_string(&path).expect("read rust source");
            let prod_part = content.split("#[cfg(test)]").next().unwrap_or(&content);
            for (lineno, line) in prod_part.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.starts_with("//") {
                    continue;
                }
                let upper = trimmed.to_ascii_uppercase();
                for (lead, follow) in patterns {
                    assert!(
                        !(upper.contains(lead) && upper.contains(follow) && trimmed.contains('"')),
                        "{}:{} embeds inline SQL `{}`; move query to src/sql/*.sql",
                        path.display(),
                        lineno + 1,
                        lead
                    );
                }
            }
        }
    }

    #[test]
    fn all_query_sql_templates_bind_workspace_id_as_first_parameter() {
        let sql_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/sql");
        for entry in fs::read_dir(&sql_dir).expect("read src/sql dir") {
            let path = entry.expect("sql entry").path();
            if path.extension().and_then(|s| s.to_str()) != Some("sql") {
                continue;
            }
            let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if matches!(file_name, "create_schema.sql" | "set_search_path.sql") {
                continue;
            }
            let sql_text = fs::read_to_string(&path).expect("read sql file");
            assert!(
                sql_text.contains("workspace_id") && sql_text.contains("$1"),
                "{} must scope queries by workspace_id bound at $1",
                file_name
            );
        }

        let gw_dir = sql_dir.join("gateway");
        for entry in fs::read_dir(&gw_dir).expect("read src/sql/gateway dir") {
            let path = entry.expect("gateway sql entry").path();
            if path.extension().and_then(|s| s.to_str()) != Some("sql") {
                continue;
            }
            let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            let sql_text = fs::read_to_string(&path).expect("read gateway sql file");
            let exempt_global_lookup = matches!(
                file_name,
                "bootstrap_tables.sql"
                    | "has_schema.sql"
                    | "has_supabase_auth_users_table.sql"
                    | "list_user_memberships.sql"
                    | "get_selected_workspace.sql"
                    | "upsert_selected_workspace.sql"
                    | "list_active_workspaces_by_ids.sql"
                    | "get_workspace_summary.sql"
                    | "check_user_created_workspaces.sql"
                    | "insert_workspace.sql"
                    | "ensure_local_workspace.sql"
                    | "lock_workspace_invite_email.sql"
                    | "delete_workspace.sql"
                    | "resolve_workspace_ingestion_key_by_hash.sql"
                    | "resolve_agent_ingestion_key_by_hash.sql"
                    | "find_invite_by_token_hash_for_update.sql"
            );
            if !exempt_global_lookup {
                assert!(
                    sql_text.contains("workspace_id") && sql_text.contains("$1"),
                    "gateway/{} must scope queries by workspace_id bound at $1",
                    file_name
                );
            }
        }
    }
}

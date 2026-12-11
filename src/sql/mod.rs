//! SQL statement registry loaded from `.sql` files at compile time.

pub mod gateway;

pub const CREATE_SCHEMA: &str = include_str!("create_schema.sql");
pub const SET_SEARCH_PATH: &str = include_str!("set_search_path.sql");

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

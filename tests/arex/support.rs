use softprobe_runtime::config::Config;
use softprobe_runtime::workspace_scope::WorkspaceScopeMode;
use std::path::Path;

pub fn lake_config(temp: &Path, dsn: &str, schema: &str, scope: WorkspaceScopeMode) -> Config {
    let mut config = Config::default();
    config.ingest.flush_interval_seconds = 0;
    config.maintenance.enabled = false;
    config.maintenance.metadata_enabled = false;
    config.shrink_pools_for_tests();
    config.query.cache_dir = Some(temp.join("cache").to_string_lossy().into_owned());
    let data = temp.join("ducklake/data");
    std::fs::create_dir_all(&data).expect("create DuckLake data directory");
    config.ducklake.metadata_path = dsn.to_owned();
    config.ducklake.metadata_schema = schema.to_owned();
    config.ducklake.data_path = format!("{}/", data.to_string_lossy());
    config.ducklake.extension_path = std::env::var("DUCKLAKE_EXTENSION_PATH")
        .expect("run make test-arex for the DuckLake extension");
    config.ducklake.workspace_scope_mode = scope;
    config
}

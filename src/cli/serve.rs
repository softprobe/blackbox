use crate::auth::{ArexAuthConfig, ArexAuthMode};
use crate::gateway::config::optional_env;
use crate::gateway::{GatewayConfig, GatewayRepository, GatewayState, ListenerRolesConfig};
use crate::replay::default_replay_http_client;
use crate::roles::ServerRoleSet;
use crate::routes::{
    create_blackbox_ui_app, create_thelake_blackbox_mcp_app, create_unified_app_with_repository,
};
use anyhow::Context;
use clap::Args;
use softprobe_runtime::api::{self, ControlPlaneRuntime};
use softprobe_runtime::authn::Resolver;
use softprobe_runtime::config::Config;
use softprobe_runtime::grpc_otlp;
use std::collections::HashSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinSet;
use tracing::info;

#[derive(Debug, Clone, Args, Default)]
pub struct ServeArgs {
    /// Comma-separated roles (all, api, worker, ingest, query, admin, mcp, session-summary, maintenance, ui)
    #[arg(long)]
    pub roles: Option<String>,
}

fn is_postgres_dsn(dsn: &str) -> bool {
    let t = dsn.trim();
    t.starts_with("postgres://")
        || t.starts_with("postgresql://")
        || t.contains("host=")
        || t.contains("dbname=")
}

pub fn resolve_serve_roles(args: &ServeArgs) -> anyhow::Result<ServerRoleSet> {
    if let Some(raw) = args.roles.as_deref() {
        return ServerRoleSet::parse(raw);
    }
    if let Ok(raw) = std::env::var("SOFTPROBE_ROLES") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return ServerRoleSet::parse(trimmed);
        }
    }
    Ok(ServerRoleSet::all())
}

pub fn resolve_serve_config(mut config: Config) -> Config {
    if !std::path::Path::new(&config.ducklake.extension_path).is_file() {
        if let Ok(resolved) = crate::cli::up::resolve_ducklake_extension_path() {
            config.ducklake.extension_path = resolved.to_string_lossy().into_owned();
        }
    }
    config
}

pub async fn run_serve(args: ServeArgs) -> anyhow::Result<()> {
    let server_roles = resolve_serve_roles(&args)?;
    info!(
        embedded_thelake_sha = crate::EMBEDDED_THELAKE_SHA,
        "Starting blackbox/softprobe-server v{} (roles={server_roles}, embedded_thelake_sha={})",
        env!("CARGO_PKG_VERSION"),
        crate::EMBEDDED_THELAKE_SHA
    );

    let config = Arc::new(resolve_serve_config(Config::load()?));
    let auth_config = ArexAuthConfig::from_env()?;

    let control_plane = control_plane_runtime_from_env()?;
    let thelake_roles = server_roles.to_thelake_roles();
    let listener_roles = ListenerRolesConfig::from_env(config.server.port)?;

    if !server_roles.has_http_roles() {
        let (health_router, state) =
            api::create_router_with_roles(config.clone(), Some(control_plane), &thelake_roles)
                .await?;

        if thelake_roles.has_maintenance() || thelake_roles.has_session_summary() {
            if let Some(_handle) =
                softprobe_runtime::compaction::scheduler::start_maintenance_scheduler_for_roles(
                    state.workspaces.clone(),
                    &thelake_roles,
                )
                .await?
            {
                info!("Maintenance scheduler started");
            }
        }
        let _session_summary_reducer = if thelake_roles.has_session_summary() {
            let handle = softprobe_runtime::session_summary::start_session_summary_reducer(
                state.workspaces.clone(),
            )
            .await?;
            info!("Session-summary reducer started");
            Some(handle)
        } else {
            None
        };

        let listen = listener_roles
            .unified_addr
            .unwrap_or_else(|| SocketAddr::from(([0, 0, 0, 0], config.server.port)));
        info!("softprobe-server worker health HTTP listening on {listen}");
        let listener = tokio::net::TcpListener::bind(listen).await?;
        axum::serve(listener, health_router).await?;
        return Ok(());
    }

    let is_local_auth = auth_config.mode == ArexAuthMode::Local;

    let mut gateway_config = GatewayConfig::from_env()?;
    gateway_config.auth_mode = auth_config.mode;
    gateway_config.local_workspace_id = auth_config.local_workspace_id;
    let http_client = default_replay_http_client()?;
    let mut gateway_state = GatewayState::new(gateway_config.clone(), http_client);
    let gw_dsn = gateway_config
        .gateway_database_url
        .clone()
        .or_else(|| optional_env("DATABASE_URL"))
        .unwrap_or_else(|| config.ducklake.metadata_path.clone());
    if is_postgres_dsn(&gw_dsn) {
        let gw_repo = GatewayRepository::connect_and_migrate(
            &gw_dsn,
            &gateway_config.workspace_db_schema,
            16,
        )
        .await?;
        if is_local_auth {
            gw_repo
                .ensure_local_workspace(
                    gateway_config.local_workspace_id.as_uuid(),
                    "Local Workspace",
                )
                .await?;
        }
        gateway_state = gateway_state.with_repo(gw_repo);
    }

    let repo = match optional_env("AREX_DATABASE_URL") {
        Some(dsn) if server_roles.has_query() || server_roles.has_ingest() => {
            let schema = optional_env("AREX_DATABASE_SCHEMA")
                .unwrap_or_else(|| crate::repo::DEFAULT_AREX_SCHEMA.to_owned());
            Some(crate::repo::ArexRepository::connect_and_migrate(&dsn, &schema, 16).await?)
        }
        _ => None,
    };
    let (unified_app, state, arex_state) = create_unified_app_with_repository(
        config.clone(),
        Some(control_plane),
        auth_config,
        Some(gateway_state),
        &server_roles,
        repo,
    )
    .await?;

    if thelake_roles.has_maintenance() || thelake_roles.has_session_summary() {
        if let Some(_handle) =
            softprobe_runtime::compaction::scheduler::start_maintenance_scheduler_for_roles(
                state.workspaces.clone(),
                &thelake_roles,
            )
            .await?
        {
            info!("Maintenance scheduler started");
        }
    }
    let _session_summary_reducer = if thelake_roles.has_session_summary() {
        let handle = softprobe_runtime::session_summary::start_session_summary_reducer(
            state.workspaces.clone(),
        )
        .await?;
        info!("Session-summary reducer started");
        Some(handle)
    } else {
        None
    };

    if thelake_roles.has_ingest()
        && !std::env::var("SOFTPROBE_GRPC_DISABLE")
            .map(|v| v == "1")
            .unwrap_or(is_local_auth)
    {
        let grpc_port: u16 = match optional_env("OTEL_GRPC_PORT") {
            Some(raw) => raw
                .parse()
                .with_context(|| format!("invalid OTEL_GRPC_PORT '{raw}' (expected u16 port)"))?,
            None => 4317,
        };
        let grpc_addr = SocketAddr::from(([0, 0, 0, 0], grpc_port));
        let st = state.clone();
        let pre_ingest = crate::otlp_bridge::blackbox_grpc_trace_pre_ingest_hook(st.clone(), None);
        tokio::spawn(async move {
            if let Err(e) = grpc_otlp::run_trace_grpc_server_with_hook(
                grpc_addr,
                st,
                Some(pre_ingest),
                std::future::pending(),
            )
            .await
            {
                tracing::error!("gRPC server exited: {e}");
            }
        });
    }

    if config.self_monitoring.enabled {
        let sm_state = state.clone();
        let sm_config = config.clone();
        tokio::spawn(async move {
            softprobe_runtime::self_monitoring::bootstrap(sm_state, sm_config).await;
        });
    }

    let max_body = config.server.max_body_size;
    let mut bound_addrs: HashSet<SocketAddr> = HashSet::new();
    let mut servers: JoinSet<anyhow::Result<()>> = JoinSet::new();

    let mut role_specs: Vec<(&str, Option<SocketAddr>, axum::Router)> =
        vec![("unified", listener_roles.unified_addr, unified_app)];
    if server_roles.has_ingest() || server_roles.has_query() || server_roles.has_mcp() {
        role_specs.push((
            "thelake-blackbox-mcp",
            listener_roles.thelake_addr,
            create_thelake_blackbox_mcp_app(arex_state.clone(), max_body),
        ));
    }
    if server_roles.has_ui() {
        role_specs.push((
            "blackbox-ui",
            listener_roles.blackbox_ui_addr,
            create_blackbox_ui_app(arex_state, max_body),
        ));
    }

    for (label, maybe_addr, router) in role_specs {
        let Some(addr) = maybe_addr else {
            continue;
        };
        if !bound_addrs.insert(addr) {
            continue;
        }
        info!("softprobe-server {label} HTTP listening on {addr}");
        let listener = tokio::net::TcpListener::bind(addr).await?;
        let name = label.to_string();
        servers.spawn(async move {
            axum::serve(listener, router)
                .await
                .map_err(|e| anyhow::anyhow!("{name} listener exited: {e}"))
        });
    }

    anyhow::ensure!(
        !servers.is_empty(),
        "no HTTP listeners configured (all listener addresses are disabled)"
    );

    if let Some(res) = servers.join_next().await {
        res??;
    }
    Ok(())
}

fn control_plane_runtime_from_env() -> anyhow::Result<ControlPlaneRuntime> {
    let auth_url = optional_env("SOFTPROBE_AUTH_URL")
        .unwrap_or_else(|| "http://127.0.0.1:8091/validate".to_string());
    let resolver = Resolver::new(auth_url, Duration::from_secs(60));
    Ok(ControlPlaneRuntime { resolver })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn resolve_serve_config_falls_back_when_extension_missing() {
        let dir = TempDir::new().expect("tempdir");
        let ext = dir.path().join("ducklake.duckdb_extension");
        std::fs::write(&ext, b"stub-extension").expect("write");

        let mut cfg = Config::default();
        cfg.ducklake.extension_path = "/nonexistent/ducklake.duckdb_extension".to_string();

        let prev = std::env::var_os("DUCKLAKE_EXTENSION_PATH");
        std::env::set_var("DUCKLAKE_EXTENSION_PATH", &ext);
        let resolved = resolve_serve_config(cfg);
        match prev {
            Some(v) => std::env::set_var("DUCKLAKE_EXTENSION_PATH", v),
            None => std::env::remove_var("DUCKLAKE_EXTENSION_PATH"),
        }

        assert_eq!(resolved.ducklake.extension_path, ext.to_string_lossy());
    }
}

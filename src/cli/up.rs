use crate::auth::{local_workspace_auth, ArexAuthConfig, DEFAULT_LOCAL_WORKSPACE_UUID};
use crate::cli::config::default_data_dir;
use crate::domain::WorkspaceId;
use crate::gateway::{GatewayConfig, GatewayState};
use crate::replay::default_replay_http_client;
use crate::roles::ServerRoleSet;
use crate::routes::{
    create_blackbox_ui_app, create_thelake_blackbox_mcp_app,
    create_unified_app_with_gateway_and_roles,
};
use anyhow::Context;
use clap::Args;
use opentelemetry_proto::tonic::collector::trace::v1::trace_service_server::{
    TraceService, TraceServiceServer,
};
use opentelemetry_proto::tonic::collector::trace::v1::{
    ExportTraceServiceRequest, ExportTraceServiceResponse,
};
use prost::Message;
use softprobe_runtime::api::ingest::process_traces_with_baggage;
use softprobe_runtime::api::AppState;
use softprobe_runtime::authn::WorkspaceAuth;
use softprobe_runtime::compaction::scheduler::start_maintenance_scheduler_for_roles;
use softprobe_runtime::config::Config;
use softprobe_runtime::payload_policy::IngestProvenance;
use softprobe_runtime::session_summary::start_session_summary_reducer;
use std::collections::HashSet;
use std::net::{SocketAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::Arc;
use tokio::task::JoinSet;
use tokio_stream::wrappers::TcpListenerStream;
use tonic::transport::Server as TonicServer;
use tonic::{Request as TonicRequest, Response as TonicResponse, Status as TonicStatus};
use tracing::{info, warn};

const LOCAL_ROLE_SPEC: &str = "ingest,query,admin,mcp,session-summary,maintenance,ui";

#[derive(Debug, Clone, Args)]
pub struct UpArgs {
    /// Directory for SQLite catalog, local Parquet warehouse, and CLI config (defaults to ~/.blackbox)
    #[arg(long)]
    pub data_dir: Option<PathBuf>,
    /// Bind host address
    #[arg(long, default_value = "127.0.0.1")]
    pub host: String,
    /// Primary HTTP port serving Explorer Web UI, API, and /mcp
    #[arg(long, default_value_t = 8090)]
    pub port: u16,
    /// OTLP/HTTP port serving /v1/traces, /v1/logs, and /v1/metrics (0 disables separate listener)
    #[arg(long, default_value_t = 4318)]
    pub otlp_http_port: u16,
    /// OTLP/gRPC TraceService port (0 disables)
    #[arg(long, default_value_t = 4317)]
    pub otlp_grpc_port: u16,
    /// Local directory for portable ReplayCase YAML files (defaults to ./.blackbox/cases)
    #[arg(long)]
    pub cases_dir: Option<PathBuf>,
    /// Local default workspace UUID
    #[arg(long, default_value = DEFAULT_LOCAL_WORKSPACE_UUID)]
    pub workspace_id: String,
}

fn candidate_ducklake_extension_paths(
    explicit_path: Option<&str>,
    exe_dir: Option<&Path>,
    cwd: Option<&Path>,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(path) = explicit_path.map(str::trim).filter(|path| !path.is_empty()) {
        candidates.push(PathBuf::from(path));
    }
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("ducklake.duckdb_extension"));
        candidates.push(dir.join("../lib/ducklake.duckdb_extension"));
        // Cargo dev/test binaries live under target/<profile>/ or target/<profile>/deps/
        candidates.push(dir.join("../../../thelake/dist/ducklake.duckdb_extension"));
        candidates.push(dir.join("../../../../thelake/dist/ducklake.duckdb_extension"));
        candidates.push(dir.join("../../ducklake-extension/ducklake.duckdb_extension"));
    }
    if let Some(dir) = cwd {
        candidates.push(dir.join("thelake/dist/ducklake.duckdb_extension"));
        candidates.push(dir.join("thelake/target/ducklake-extension/ducklake.duckdb_extension"));
        candidates.push(dir.join("target/ducklake-extension/ducklake.duckdb_extension"));
        candidates.push(dir.join("dist/ducklake.duckdb_extension"));
    }
    candidates
}

pub fn resolve_ducklake_extension_path() -> anyhow::Result<PathBuf> {
    let exe_path = std::env::current_exe().ok();
    let canonical_exe = exe_path
        .as_deref()
        .and_then(|p| std::fs::canonicalize(p).ok());
    let exe_dir = exe_path.as_deref().and_then(Path::parent);
    let canonical_dir = canonical_exe.as_deref().and_then(Path::parent);
    let cwd = std::env::current_dir().ok();

    let explicit_path = std::env::var("DUCKLAKE_EXTENSION_PATH").ok();
    let mut candidates = candidate_ducklake_extension_paths(
        explicit_path.as_deref(),
        canonical_dir.or(exe_dir),
        cwd.as_deref(),
    );
    if canonical_dir.is_some() && canonical_dir != exe_dir {
        candidates.extend(candidate_ducklake_extension_paths(None, exe_dir, None));
    }
    for candidate in &candidates {
        if candidate.is_file() {
            return Ok(candidate.to_path_buf());
        }
    }
    let searched = candidates
        .iter()
        .map(|p| p.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    anyhow::bail!(
        "ducklake.duckdb_extension not found; set DUCKLAKE_EXTENSION_PATH or place it next to the executable (searched: {searched})"
    );
}

fn check_native_core_extensions(ducklake_path: &Path) -> anyhow::Result<()> {
    let Some(core) = ducklake_path
        .parent()
        .map(|dir| dir.join("duckdb-core"))
        .filter(|dir| dir.is_dir())
    else {
        return Ok(());
    };

    for extension in ["httpfs.duckdb_extension", "sqlite_scanner.duckdb_extension"] {
        let path = core.join(extension);
        std::fs::File::open(&path).with_context(|| {
            format!(
                "Cannot read the bundled DuckDB extension {}. Unpack the complete Blackbox archive again.",
                path.display()
            )
        })?;
    }
    Ok(())
}

fn resolve_bind_addr(host: &str, port: u16) -> anyhow::Result<SocketAddr> {
    let target = format!("{}:{port}", host.trim());
    target
        .to_socket_addrs()
        .with_context(|| format!("resolve bind address '{target}'"))?
        .next()
        .ok_or_else(|| anyhow::anyhow!("no socket address resolved for '{target}'"))
}

struct LocalGrpcTraceService {
    state: AppState,
    default_ws: WorkspaceAuth,
}

#[tonic::async_trait]
impl TraceService for LocalGrpcTraceService {
    async fn export(
        &self,
        request: TonicRequest<ExportTraceServiceRequest>,
    ) -> Result<TonicResponse<ExportTraceServiceResponse>, TonicStatus> {
        let metadata = request.metadata().clone();
        let inner = request.into_inner();
        let body_size = inner.encoded_len();
        let baggage_headers: Vec<String> = metadata
            .get_all("baggage")
            .iter()
            .filter_map(|v| v.to_str().ok().map(str::to_owned))
            .collect();
        process_traces_with_baggage(
            self.state.clone(),
            inner,
            body_size,
            Some(self.default_ws.clone()),
            &baggage_headers,
            IngestProvenance::Observation,
        )
        .await
        .map_err(|e| {
            if let Some(val_err) =
                e.downcast_ref::<softprobe_runtime::models::span::SpanValidationError>()
            {
                return TonicStatus::invalid_argument(val_err.to_string());
            }
            let msg = e.to_string();
            if msg.contains("payload exceeds") || msg.contains("max_spans_per_request") {
                return TonicStatus::resource_exhausted(msg);
            }
            TonicStatus::unavailable(msg)
        })?;
        Ok(TonicResponse::new(ExportTraceServiceResponse::default()))
    }
}

async fn run_trace_grpc_server_local(
    listener: tokio::net::TcpListener,
    state: AppState,
    default_ws: WorkspaceAuth,
) -> anyhow::Result<()> {
    let svc = LocalGrpcTraceService { state, default_ws };
    let incoming = TcpListenerStream::new(listener);
    TonicServer::builder()
        .add_service(TraceServiceServer::new(svc))
        .serve_with_incoming(incoming)
        .await?;
    Ok(())
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

pub async fn run_up(args: UpArgs) -> anyhow::Result<()> {
    let data_dir = match args.data_dir {
        Some(dir) => dir,
        None => default_data_dir()?,
    };
    let data_warehouse = data_dir.join("data");
    std::fs::create_dir_all(&data_warehouse)
        .with_context(|| format!("create local data directory {}", data_warehouse.display()))?;
    let data_dir = std::fs::canonicalize(&data_dir).unwrap_or(data_dir);
    let data_warehouse = data_dir.join("data");

    let extension_path = resolve_ducklake_extension_path()?;
    check_native_core_extensions(&extension_path)?;
    let workspace_id = WorkspaceId::from_str(args.workspace_id.trim())
        .with_context(|| format!("invalid workspace UUID '{}'", args.workspace_id))?;

    let mut config = Config::default();
    if let Some(pg_dsn) = non_empty_env("DUCKLAKE_METADATA_PATH")
        .or_else(|| non_empty_env("THELAKE_PG_DSN"))
        .or_else(|| non_empty_env("AREX_TEST_DATABASE_URL"))
    {
        config.ducklake.metadata_path = pg_dsn;
    }
    if let Some(schema) = non_empty_env("THELAKE_METADATA_SCHEMA") {
        config.ducklake.metadata_schema = schema;
    }
    config.ducklake.data_path = format!("{}/", data_warehouse.to_string_lossy());
    config.ducklake.extension_path = extension_path.to_string_lossy().into_owned();
    config.ingest.flush_interval_seconds = 0;
    config.session_summary.reducer_interval_ms = 1_000;
    let config = Arc::new(config);

    let server_roles = ServerRoleSet::parse(LOCAL_ROLE_SPEC)?;
    let thelake_roles = server_roles.to_thelake_roles();
    let cases_dir = match args.cases_dir {
        Some(dir) => dir,
        None => std::env::current_dir()
            .unwrap_or_else(|_| data_dir.clone())
            .join(".blackbox/cases"),
    };
    let auth_config = ArexAuthConfig::local_with(workspace_id).with_local_cases_dir(&cases_dir);

    let gateway_config = GatewayConfig::local_default(workspace_id);
    let http_client = default_replay_http_client()?;
    let gateway_state = GatewayState::new(gateway_config, http_client);

    let (_, state, arex_state) = create_unified_app_with_gateway_and_roles(
        config.clone(),
        None,
        auth_config,
        Some(gateway_state),
        &server_roles,
    )
    .await?;

    if let Some(_handle) =
        start_maintenance_scheduler_for_roles(state.workspaces.clone(), &thelake_roles).await?
    {
        info!("Local maintenance scheduler started");
    }
    let _session_summary_reducer =
        Some(start_session_summary_reducer(state.workspaces.clone()).await?);
    info!("Local session-summary reducer started");

    let max_body = config.server.max_body_size;
    let primary_addr = resolve_bind_addr(&args.host, args.port)?;
    let primary_listener = tokio::net::TcpListener::bind(primary_addr)
        .await
        .with_context(|| format!("bind Blackbox UI/API listener on {primary_addr}"))?;
    let primary_bound = primary_listener.local_addr()?;

    let mut bound_addrs: HashSet<SocketAddr> = HashSet::new();
    bound_addrs.insert(primary_bound);

    let mut otlp_http_bound: Option<SocketAddr> = None;
    let mut otlp_http_listener = None;
    if args.otlp_http_port != 0 {
        let addr = resolve_bind_addr(&args.host, args.otlp_http_port)?;
        if !bound_addrs.contains(&addr) {
            let listener = tokio::net::TcpListener::bind(addr)
                .await
                .with_context(|| format!("bind OTLP/HTTP listener on {addr}"))?;
            let actual = listener.local_addr()?;
            bound_addrs.insert(actual);
            otlp_http_bound = Some(actual);
            otlp_http_listener = Some(listener);
        } else {
            otlp_http_bound = Some(primary_bound);
        }
    }

    let mut otlp_grpc_bound: Option<SocketAddr> = None;
    let mut otlp_grpc_listener = None;
    if args.otlp_grpc_port != 0 {
        let addr = resolve_bind_addr(&args.host, args.otlp_grpc_port)?;
        let listener = tokio::net::TcpListener::bind(addr)
            .await
            .with_context(|| format!("bind OTLP/gRPC listener on {addr}"))?;
        let actual = listener.local_addr()?;
        otlp_grpc_bound = Some(actual);
        otlp_grpc_listener = Some(listener);
    }

    let mut tasks: JoinSet<anyhow::Result<()>> = JoinSet::new();

    let ui_app = create_blackbox_ui_app(arex_state.clone(), max_body);
    tasks.spawn(async move {
        axum::serve(primary_listener, ui_app)
            .await
            .map_err(|e| anyhow::anyhow!("Blackbox UI/API listener exited: {e}"))
    });

    if let Some(listener) = otlp_http_listener {
        let otlp_app = create_thelake_blackbox_mcp_app(arex_state.clone(), max_body);
        tasks.spawn(async move {
            axum::serve(listener, otlp_app)
                .await
                .map_err(|e| anyhow::anyhow!("OTLP/HTTP listener exited: {e}"))
        });
    }

    if let Some(listener) = otlp_grpc_listener {
        let st = state.clone();
        let default_ws = local_workspace_auth(workspace_id);
        tasks.spawn(async move {
            run_trace_grpc_server_local(listener, st, default_ws)
                .await
                .map_err(|e| anyhow::anyhow!("OTLP/gRPC listener exited: {e}"))
        });
    }

    println!(
        "Blackbox local server ready (thelake={})",
        crate::EMBEDDED_THELAKE_SHA
    );
    info!(
        embedded_thelake_sha = crate::EMBEDDED_THELAKE_SHA,
        "Blackbox local server ready"
    );
    println!("  UI & API : http://{primary_bound}");
    println!("  MCP      : http://{primary_bound}/mcp");
    if let Some(http_addr) = otlp_http_bound {
        println!("  OTLP HTTP: http://{http_addr}/v1/traces");
    }
    if let Some(grpc_addr) = otlp_grpc_bound {
        println!("  OTLP gRPC: http://{grpc_addr}");
    }
    println!("  Workspace: {workspace_id}");
    println!("  Catalog  : {}", config.ducklake.metadata_schema);
    println!("  Cases    : {}", cases_dir.display());
    let _ = std::io::Write::flush(&mut std::io::stdout());

    tokio::select! {
        res = tasks.join_next() => {
            if let Some(res) = res {
                res??;
            }
        }
        sig = tokio::signal::ctrl_c() => {
            if let Err(e) = sig {
                warn!("ctrl_c handler error: {e}");
            }
            info!("Shutting down local Blackbox server");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn reports_the_missing_native_extension_before_starting() {
        let dir = TempDir::new().expect("tempdir");
        let ducklake_path = dir.path().join("ducklake.duckdb_extension");
        let core = dir.path().join("duckdb-core");
        std::fs::create_dir(&core).expect("core extensions directory");
        std::fs::write(core.join("httpfs.duckdb_extension"), b"stub").expect("httpfs fixture");

        let error = check_native_core_extensions(&ducklake_path).expect_err("missing sqlite");
        assert!(error.to_string().contains(
            &core
                .join("sqlite_scanner.duckdb_extension")
                .to_string_lossy()
                .into_owned()
        ));
    }

    #[test]
    fn finds_ducklake_extension_next_to_executable() {
        let dir = TempDir::new().expect("tempdir");
        let ext = dir.path().join("ducklake.duckdb_extension");
        std::fs::write(&ext, b"stub").expect("write");

        let candidates = candidate_ducklake_extension_paths(None, Some(dir.path()), None);
        assert_eq!(candidates.first().map(|p| p.as_path()), Some(ext.as_path()));
    }
}

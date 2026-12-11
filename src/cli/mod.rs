pub mod config;
pub mod mcp;
pub mod pull;
pub mod query;
pub mod replay;
pub mod run;
pub mod serve;
pub mod up;

use clap::{Parser, Subcommand};
use std::ffi::OsString;
use tracing::Level;
use tracing_subscriber::FmtSubscriber;

#[derive(Debug, Parser)]
#[command(
    name = "blackbox",
    version,
    about = "Blackbox observability and deterministic trace replay server and CLI"
)]
pub struct Cli {
    /// Emit structured JSON output for CLI query/profile commands
    #[arg(long, global = true)]
    pub json: bool,

    /// Override active CLI profile from ~/.blackbox/config.toml
    #[arg(long, global = true)]
    pub profile: Option<String>,

    /// Override Blackbox server URL for client commands
    #[arg(long, global = true)]
    pub url: Option<String>,

    /// Override Bearer token for client commands
    #[arg(long, global = true)]
    pub token: Option<String>,

    #[command(subcommand)]
    pub command: Option<Command>,
}

#[derive(Debug, Clone, Subcommand)]
pub enum Command {
    /// Start zero-auth local Blackbox daemon (SQLite DuckLake + local Parquet + Explorer UI + /mcp)
    Up(up::UpArgs),
    /// Start multi-role hosted/cluster Blackbox server
    Serve(serve::ServeArgs),
    /// Query captured sessions from active Blackbox profile
    Sessions(query::SessionsArgs),
    /// Query captured traces from active Blackbox profile
    Traces(query::TracesArgs),
    /// Query captured logs from active Blackbox profile
    Logs(query::LogsArgs),
    /// Save a hosted/cloud profile in ~/.blackbox/config.toml
    Login(config::LoginArgs),
    /// Switch active CLI profile between local and cloud
    Use(config::UseArgs),
    /// Promote a captured trace into a portable .blackbox/cases/*.yaml ReplayCase
    Pull(pull::PullArgs),
    /// Execute portable ReplayCase YAML files against a target HTTP service
    Replay(replay::ReplayArgs),
    /// Bridge stdio MCP JSON-RPC frames to the active Blackbox /mcp server
    Mcp(mcp::McpArgs),
    /// Execute a command with OTLP export and automatic agent caching/attachment
    Run(run::RunArgs),
}

fn known_subcommands() -> &'static [&'static str] {
    &[
        "up", "serve", "sessions", "traces", "logs", "pull", "replay", "login", "use", "mcp",
        "run", "help",
    ]
}

fn parse_cli_from<I, T>(args: I) -> Result<Cli, clap::Error>
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let raw: Vec<OsString> = args.into_iter().map(Into::into).collect();
    // Preserve compatibility for container/Helm entrypoints that invoke
    // `softprobe-server` directly or with `--roles <list>` without `serve`.
    let needs_legacy_serve_prefix = raw.get(1).and_then(|s| s.to_str()).is_some_and(|first| {
        !known_subcommands().contains(&first)
            && (first == "--roles" || first.starts_with("--roles="))
    });
    if needs_legacy_serve_prefix && !raw.is_empty() {
        let mut rewritten = Vec::with_capacity(raw.len() + 1);
        rewritten.push(raw[0].clone());
        rewritten.push(OsString::from("serve"));
        rewritten.extend_from_slice(&raw[1..]);
        Cli::try_parse_from(rewritten)
    } else {
        Cli::try_parse_from(raw)
    }
}

fn init_server_tracing() -> anyhow::Result<()> {
    let subscriber = FmtSubscriber::builder()
        .with_max_level(Level::DEBUG)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
                "softprobe_server=info,softprobe_runtime=info,tower_http=info".into()
            }),
        )
        .finish();
    tracing::subscriber::set_global_default(subscriber)?;
    Ok(())
}

fn build_tokio_runtime(worker_threads: Option<usize>) -> anyhow::Result<tokio::runtime::Runtime> {
    let mut builder = tokio::runtime::Builder::new_multi_thread();
    builder.enable_all();
    if let Some(n) = worker_threads {
        let n = n.max(1);
        builder.worker_threads(n);
        builder.max_blocking_threads(n.max(4));
    }
    Ok(builder.build()?)
}

async fn dispatch_client_command(cli: &Cli, command: Command) -> anyhow::Result<()> {
    let path = config::default_config_path()?;
    let target = config::resolve_client_target_from(
        Some(&path),
        cli.profile.as_deref(),
        cli.url.as_deref(),
        cli.token.as_deref(),
    )?;
    match command {
        Command::Sessions(args) => query::run_sessions(&target, args, cli.json).await,
        Command::Traces(args) => query::run_traces(&target, args, cli.json).await,
        Command::Logs(args) => query::run_logs(&target, args, cli.json).await,
        Command::Pull(args) => pull::run_pull(&target, args, cli.json).await,
        Command::Replay(args) => replay::run_replay(&target, args, cli.json).await,
        Command::Mcp(args) => mcp::run_mcp(&target, args).await,
        _ => Ok(()),
    }
}

pub fn run() -> anyhow::Result<()> {
    let cli = parse_cli_from(std::env::args_os()).unwrap_or_else(|e| e.exit());
    let command = cli
        .command
        .clone()
        .unwrap_or_else(|| Command::Serve(serve::ServeArgs::default()));

    match command {
        Command::Up(args) => {
            init_server_tracing()?;
            let rt = build_tokio_runtime(None)?;
            rt.block_on(up::run_up(args))
        }
        Command::Serve(args) => {
            init_server_tracing()?;
            let auth_cfg = crate::auth::ArexAuthConfig::from_env()?;
            if auth_cfg.mode == crate::auth::ArexAuthMode::Local
                && crate::gateway::config::optional_env("SOFTPROBE_ADMIN_API_KEY").is_none()
            {
                // Set single-threaded before starting worker threads.
                std::env::set_var("SOFTPROBE_ADMIN_API_KEY", "local-admin-key");
            }
            let cfg = softprobe_runtime::config::Config::load()?;
            let rt = build_tokio_runtime(cfg.server.worker_threads)?;
            rt.block_on(serve::run_serve(args))
        }
        Command::Login(args) => {
            let path = config::default_config_path()?;
            config::run_login_at(&path, &args, cli.json)
        }
        Command::Use(args) => {
            let path = config::default_config_path()?;
            config::run_use_at(&path, &args, cli.json)
        }
        Command::Sessions(_) | Command::Traces(_) | Command::Logs(_) | Command::Mcp(_) => {
            build_tokio_runtime(Some(1))?.block_on(dispatch_client_command(&cli, command))
        }
        Command::Pull(_) | Command::Replay(_) => {
            build_tokio_runtime(None)?.block_on(dispatch_client_command(&cli, command))
        }
        Command::Run(args) => {
            let path = config::default_config_path()?;
            let target = config::resolve_client_target_from(
                Some(&path),
                cli.profile.as_deref(),
                cli.url.as_deref(),
                cli.token.as_deref(),
            )?;
            let code = build_tokio_runtime(Some(1))?.block_on(run::execute_run(&target, args))?;
            if code != 0 {
                std::process::exit(code);
            }
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_legacy_roles_flags_as_serve() {
        let cli = parse_cli_from(["softprobe-server", "--roles", "ingest,query"]).expect("parse");
        match cli.command {
            Some(Command::Serve(args)) => {
                assert_eq!(args.roles.as_deref(), Some("ingest,query"));
            }
            other => panic!("expected Serve, got {other:?}"),
        }

        let cli_eq = parse_cli_from(["blackbox", "--roles=worker"]).expect("parse");
        match cli_eq.command {
            Some(Command::Serve(args)) => {
                assert_eq!(args.roles.as_deref(), Some("worker"));
            }
            other => panic!("expected Serve, got {other:?}"),
        }
    }

    #[test]
    fn parses_up_and_query_subcommands_with_global_json() {
        let cli = parse_cli_from(["blackbox", "up", "--port", "9090", "--otlp-grpc-port", "0"])
            .expect("parse up");
        match cli.command {
            Some(Command::Up(up)) => {
                assert_eq!(up.port, 9090);
                assert_eq!(up.otlp_grpc_port, 0);
            }
            other => panic!("expected Up, got {other:?}"),
        }

        let cli_q = parse_cli_from(["blackbox", "traces", "search", "--json", "--service", "app"])
            .expect("parse traces search");
        assert!(cli_q.json);
        match cli_q.command {
            Some(Command::Traces(t)) => match t.command {
                query::TracesCommand::Search(s) => {
                    assert_eq!(s.service.as_deref(), Some("app"));
                }
                other => panic!("expected Search, got {other:?}"),
            },
            other => panic!("expected Traces, got {other:?}"),
        }
    }

    #[test]
    fn parses_run_with_flags_and_trailing_command() {
        let cli = parse_cli_from([
            "blackbox",
            "run",
            "--service",
            "api",
            "--agent",
            "otel",
            "--",
            "python3",
            "-m",
            "uvicorn",
        ])
        .expect("parse run");
        match cli.command {
            Some(Command::Run(args)) => {
                assert_eq!(args.service.as_deref(), Some("api"));
                assert_eq!(args.agent, run::AgentMode::Otel);
                assert_eq!(args.command, vec!["python3", "-m", "uvicorn"]);
            }
            other => panic!("expected Run, got {other:?}"),
        }
    }
}

use crate::auth::DEFAULT_LOCAL_WORKSPACE_UUID;
use crate::cli::config::ClientTarget;
use crate::cli::query::{build_endpoint_url, build_http_client, send_json_request};
use crate::domain::{
    validate_target_endpoint, DiffKind, ReplayItemStatus, ReplayPolicy, WorkspaceId,
};
use crate::mocker::ReplaySessionStore;
use crate::replay::{
    default_replay_http_client, execute_portable_cases, PortableReplayCaseInput,
    PortableReplayRequest, ReplayExecutionReport,
};
use crate::replay_store::{load_replay_cases_from_paths, ReplayCaseDocument};
use crate::routes::build_standalone_mocker_router;
use anyhow::{anyhow, bail, Context};
use clap::Args;
use serde_json::json;
use std::fs;
use std::path::PathBuf;
use std::str::FromStr;

#[derive(Debug, Clone, Args)]
pub struct ReplayArgs {
    /// YAML file(s) or directory paths containing ReplayCase definitions (defaults to .blackbox/cases)
    #[arg(value_name = "PATH")]
    pub paths: Vec<PathBuf>,
    /// Target HTTP base URL of the service under test (e.g. http://127.0.0.1:8080)
    #[arg(long)]
    pub target: String,
    /// Start an embedded SpMocker HTTP listener (HOST:PORT) during standalone execution
    #[arg(long)]
    pub mock_listen: Option<String>,
    /// Optional YAML file with workspace ReplayPolicy rules applied during standalone replay
    #[arg(long)]
    pub policies: Option<PathBuf>,
    /// Execute cases through active Blackbox server (POST /v1/replay/execute) instead of standalone CLI
    #[arg(long)]
    pub via_server: bool,
    /// Ignore unrecorded outbound dependency calls during comparison
    #[arg(long)]
    pub ignore_dependencies: bool,
    /// Workspace UUID used for standalone mock session isolation
    #[arg(long, default_value = DEFAULT_LOCAL_WORKSPACE_UUID)]
    pub workspace_id: String,
}

fn load_optional_policies(path: Option<&PathBuf>) -> anyhow::Result<Vec<ReplayPolicy>> {
    let Some(p) = path else {
        return Ok(Vec::new());
    };
    let raw =
        fs::read_to_string(p).with_context(|| format!("read policies file {}", p.display()))?;
    if raw.trim().is_empty() {
        return Ok(Vec::new());
    }
    serde_yaml::from_str::<Vec<ReplayPolicy>>(&raw)
        .with_context(|| format!("parse policies YAML {}", p.display()))
}

fn diff_kind_label(kind: DiffKind) -> &'static str {
    match kind {
        DiffKind::StatusMismatch => "status_mismatch",
        DiffKind::MissingField => "missing_field",
        DiffKind::ExtraField => "extra_field",
        DiffKind::ValueMismatch => "value_mismatch",
        DiffKind::TypeMismatch => "type_mismatch",
        DiffKind::UnrecordedDependency => "unrecorded_dependency",
    }
}

pub async fn run_replay(
    client_target: &ClientTarget,
    args: ReplayArgs,
    json_out: bool,
) -> anyhow::Result<()> {
    let workspace_id = WorkspaceId::from_str(args.workspace_id.trim())
        .with_context(|| format!("invalid --workspace-id UUID '{}'", args.workspace_id))?;
    let paths = if args.paths.is_empty() {
        vec![PathBuf::from(".blackbox/cases")]
    } else {
        args.paths
    };
    let loaded = load_replay_cases_from_paths(&paths, workspace_id)?;
    if loaded.is_empty() {
        let joined = paths
            .iter()
            .map(|p| p.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        bail!("no ReplayCase YAML files found in {joined}");
    }
    let extra_policies = load_optional_policies(args.policies.as_ref())?;

    let report: ReplayExecutionReport = if args.via_server {
        if args.mock_listen.is_some() {
            bail!("--mock-listen cannot be combined with --via-server (the server hosts its own mocker)");
        }
        let default_ws = WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID)
            .context("parse default local workspace UUID")?;
        if workspace_id != default_ws {
            bail!("--workspace-id applies only to standalone replay; --via-server uses the authenticated server workspace");
        }
        let docs: Vec<ReplayCaseDocument> = loaded.into_iter().map(|c| c.document).collect();
        let client = build_http_client()?;
        let url = build_endpoint_url(&client_target.url, &["v1", "replay", "execute"])?;
        let val = send_json_request(
            client.post(url).json(&json!({
                "cases": docs,
                "targetEndpoint": args.target,
                "policies": extra_policies,
                "ignoreDependencies": args.ignore_dependencies,
            })),
            client_target,
        )
        .await?;
        serde_json::from_value(val).context("decode server /v1/replay/execute response")?
    } else {
        let target_endpoint =
            validate_target_endpoint(&args.target, true).map_err(|e| anyhow!("{e}"))?;
        let sessions = ReplaySessionStore::new();
        let http_client = default_replay_http_client()?;

        let mocker_task = if let Some(bind_addr) = args.mock_listen.as_deref() {
            let listener = tokio::net::TcpListener::bind(bind_addr.trim())
                .await
                .with_context(|| format!("bind --mock-listen on '{bind_addr}'"))?;
            let actual_addr = listener.local_addr()?;
            if !json_out {
                eprintln!(
                    "Blackbox mocker listening on http://{actual_addr}/api/storage/record/query"
                );
            }
            let router = build_standalone_mocker_router(sessions.clone(), workspace_id);
            Some(tokio::spawn(async move {
                let _ = axum::serve(listener, router).await;
            }))
        } else {
            None
        };

        let cases = loaded
            .into_iter()
            .map(|c| PortableReplayCaseInput {
                test_case: c.test_case,
                policies: c.policies,
                cel: c.cel,
            })
            .collect();

        let res = execute_portable_cases(
            &sessions,
            &http_client,
            workspace_id,
            PortableReplayRequest {
                cases,
                target_endpoint,
                policies: extra_policies,
                ignore_dependencies: args.ignore_dependencies,
                mock_settings: Default::default(),
                allow_private_targets: true,
            },
        )
        .await;

        if let Some(handle) = mocker_task {
            handle.abort();
        }
        res?
    };

    let total = report.items.len();
    let passed = report
        .items
        .iter()
        .filter(|i| i.status == ReplayItemStatus::Passed)
        .count();
    let failed = total.saturating_sub(passed);
    let all_passed = total > 0 && failed == 0;

    if json_out {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        println!(
            "Replay finished: {passed}/{total} passed (target={})",
            report.plan.target_endpoint
        );
        for item in &report.items {
            let status_tag = match item.status {
                ReplayItemStatus::Passed => "PASS",
                ReplayItemStatus::DiffFailed => "FAIL",
                ReplayItemStatus::Error => "ERROR",
                ReplayItemStatus::Pending => "PENDING",
                ReplayItemStatus::Running => "RUNNING",
            };
            println!("  [{status_tag}] {}", item.case_id);
            if let Some(err) = &item.error_message {
                println!("         error: {err}");
            }
            if let Some(cmp) = report.results.iter().find(|r| r.item_id == item.id) {
                for diff in &cmp.diffs {
                    println!(
                        "         diff [{}] {} expected={} actual={}",
                        diff_kind_label(diff.kind),
                        diff.path,
                        diff.expected,
                        diff.actual
                    );
                }
            }
        }
    }

    if !all_passed {
        bail!("replay failed for {failed}/{total} case(s)");
    }
    Ok(())
}

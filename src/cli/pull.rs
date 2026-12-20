use crate::auth::DEFAULT_LOCAL_WORKSPACE_UUID;
use crate::cli::config::ClientTarget;
use crate::cli::query::{build_endpoint_url, build_http_client, send_json_request};
use crate::domain::{validate_record_id, ServiceName, WorkspaceId};
use crate::mocker::{
    prepare_trace_spans_for_promotion, promote_trace_spans_to_test_case, PromoteTraceInput,
};
use crate::replay_store::{validate_safe_case_id, write_replay_case_file, ReplayCaseDocument};
use anyhow::{anyhow, bail, Context};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use clap::Args;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::str::FromStr;

#[derive(Debug, Clone, Args)]
pub struct PullArgs {
    /// Blackbox trace ID to convert into a portable ReplayCase YAML
    pub trace_id: String,
    /// Stable case name used for metadata.name and <name>.yaml
    #[arg(long)]
    pub name: Option<String>,
    /// Output directory for <name>.yaml (defaults to .blackbox/cases)
    #[arg(long, default_value = ".blackbox/cases")]
    pub dir: PathBuf,
    /// Explicit YAML file path (overrides --dir/<name>.yaml)
    #[arg(long)]
    pub out: Option<PathBuf>,
    /// Optional OpenTelemetry service.name override
    #[arg(long)]
    pub service: Option<String>,
    /// Optional human-readable test case title
    #[arg(long)]
    pub title: Option<String>,
    /// Optional description
    #[arg(long, default_value = "")]
    pub description: String,
    /// Semantic labels (repeat flag for multiple)
    #[arg(long)]
    pub label: Vec<String>,
    /// Optional suite grouping name
    #[arg(long)]
    pub suite: Option<String>,
    /// Optional ISO-8601 UTC start timestamp hint for trace lookup
    #[arg(long)]
    pub from: Option<String>,
    /// Optional ISO-8601 UTC end timestamp hint for trace lookup
    #[arg(long)]
    pub to: Option<String>,
    /// Optional session ID hint when fetching the trace
    #[arg(long)]
    pub session_id: Option<String>,
    /// Workspace UUID encoded into the promoted TestCase (defaults to local workspace UUID)
    #[arg(long, default_value = DEFAULT_LOCAL_WORKSPACE_UUID)]
    pub workspace_id: String,
}

fn resolve_pull_window(
    from: Option<&str>,
    to: Option<&str>,
) -> anyhow::Result<(DateTime<Utc>, DateTime<Utc>)> {
    let end = match to {
        Some(raw) => DateTime::parse_from_rfc3339(raw)
            .with_context(|| format!("invalid --to timestamp '{raw}' (expected RFC3339)"))?
            .with_timezone(&Utc),
        None => Utc::now() + ChronoDuration::minutes(5),
    };
    let start = match from {
        Some(raw) => DateTime::parse_from_rfc3339(raw)
            .with_context(|| format!("invalid --from timestamp '{raw}' (expected RFC3339)"))?
            .with_timezone(&Utc),
        None => end - ChronoDuration::days(30),
    };
    anyhow::ensure!(start <= end, "--from must be <= --to");
    Ok((start, end))
}

pub async fn run_pull(target: &ClientTarget, args: PullArgs, json_out: bool) -> anyhow::Result<()> {
    let trace_id =
        validate_record_id("trace_id", &args.trace_id, 255).map_err(|e| anyhow!("{e}"))?;
    let case_id_raw = args
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("trace-{trace_id}"));
    let case_id = validate_safe_case_id(&case_id_raw)?;
    let service_override = args
        .service
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ServiceName::parse)
        .transpose()
        .map_err(|e| anyhow!("{e}"))?;
    let workspace_id = WorkspaceId::from_str(args.workspace_id.trim())
        .with_context(|| format!("invalid --workspace-id UUID '{}'", args.workspace_id))?;
    let (from_dt, to_dt) = resolve_pull_window(args.from.as_deref(), args.to.as_deref())?;

    let client = build_http_client()?;
    let url = build_endpoint_url(&target.url, &["v1", "traces", &trace_id])?;
    let mut query_params = vec![
        ("from", from_dt.to_rfc3339()),
        ("to", to_dt.to_rfc3339()),
        ("limit", "1000".to_string()),
    ];
    if let Some(raw_sid) = args.session_id.as_deref() {
        let Some(sid) = crate::payload_resolver::validate_raw_session_id(raw_sid) else {
            bail!("invalid --session-id: must be 1..=128 printable non-whitespace ASCII bytes");
        };
        query_params.push(("session_id", sid.to_string()));
    }
    let detail = send_json_request(client.get(url).query(&query_params), target).await?;

    let raw_spans: Vec<Value> = detail
        .get("spans")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| anyhow!("trace response missing 'spans' array for trace {trace_id}"))?;
    if raw_spans.is_empty() {
        bail!("trace {trace_id} returned 0 spans from {}", target.url);
    }

    let prepared_spans = prepare_trace_spans_for_promotion(raw_spans);
    let title = args
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("Captured {trace_id}"));

    let test_case = promote_trace_spans_to_test_case(
        PromoteTraceInput {
            workspace_id,
            case_id: case_id.clone(),
            trace_id: trace_id.clone(),
            title,
            description: args.description,
            labels: args.label,
            suite_name: args
                .suite
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string),
            service_override,
        },
        &prepared_spans,
    )?;

    let mut doc = ReplayCaseDocument::from_test_case(&test_case, &[], &[]);
    let out_path = args
        .out
        .unwrap_or_else(|| args.dir.join(format!("{case_id}.yaml")));
    if out_path.is_file() {
        let existing_raw = std::fs::read_to_string(&out_path)
            .with_context(|| format!("read existing replay case YAML {}", out_path.display()))?;
        let existing: ReplayCaseDocument = serde_yaml::from_str(&existing_raw)
            .with_context(|| format!("parse existing replay case YAML {}", out_path.display()))?;
        doc.assertions = existing.assertions;
    }
    write_replay_case_file(&out_path, &doc)?;

    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "path": out_path.display().to_string(),
                "traceId": trace_id,
                "caseId": case_id,
                "mockCount": doc.mocks.len(),
                "case": doc,
            }))?
        );
    } else {
        println!(
            "Pulled trace {} -> {} (service={}, {} {}, {} mock stub(s))",
            trace_id,
            out_path.display(),
            doc.metadata.service,
            doc.request.method,
            doc.request.path,
            doc.mocks.len()
        );
    }
    Ok(())
}

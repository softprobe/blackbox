use crate::cli::config::ClientTarget;
use anyhow::Context;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use clap::{Args, Subcommand};
use serde_json::{json, Value};

#[derive(Debug, Clone, Args)]
pub struct SessionsArgs {
    #[command(subcommand)]
    pub command: SessionsCommand,
}

#[derive(Debug, Clone, Subcommand)]
pub enum SessionsCommand {
    /// Search captured sessions
    Search(SessionsSearchArgs),
    /// Fetch session summary and spans
    Get { session_id: String },
    /// Fetch browser/session recording batches
    Recording {
        session_id: String,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
}

#[derive(Debug, Clone, Args)]
pub struct SessionsSearchArgs {
    /// Filter by agent name
    #[arg(long)]
    pub agent: Option<String>,
    /// Filter by model name
    #[arg(long)]
    pub model: Option<String>,
    /// Keep only sessions with errors
    #[arg(long)]
    pub errors: bool,
    /// ISO-8601 start timestamp (defaults to 24h ago)
    #[arg(long)]
    pub from: Option<String>,
    /// ISO-8601 end timestamp (defaults to now)
    #[arg(long)]
    pub to: Option<String>,
    /// Maximum results
    #[arg(long, default_value_t = 20)]
    pub limit: usize,
}

#[derive(Debug, Clone, Args)]
pub struct TracesArgs {
    #[command(subcommand)]
    pub command: TracesCommand,
}

#[derive(Debug, Clone, Subcommand)]
pub enum TracesCommand {
    /// Search traces across DuckLake
    Search(TracesSearchArgs),
    /// Get trace summary and spans by trace ID
    Get {
        trace_id: String,
        #[arg(long)]
        session_id: Option<String>,
    },
}

#[derive(Debug, Clone, Args)]
pub struct TracesSearchArgs {
    /// Filter by service name
    #[arg(long)]
    pub service: Option<String>,
    /// ISO-8601 start timestamp (defaults to 24h ago)
    #[arg(long)]
    pub from: Option<String>,
    /// ISO-8601 end timestamp (defaults to now)
    #[arg(long)]
    pub to: Option<String>,
    /// Maximum results
    #[arg(long, default_value_t = 20)]
    pub limit: usize,
}

#[derive(Debug, Clone, Args)]
pub struct LogsArgs {
    #[command(subcommand)]
    pub command: LogsCommand,
}

#[derive(Debug, Clone, Subcommand)]
pub enum LogsCommand {
    /// Search logs via LogQL (/loki/api/v1/query_range)
    Search(LogsSearchArgs),
}

#[derive(Debug, Clone, Args)]
pub struct LogsSearchArgs {
    /// LogQL selector / pipeline expression
    #[arg(long, default_value = "{service_name=~\".+\"}")]
    pub query: String,
    /// Maximum log entries
    #[arg(long, default_value_t = 50)]
    pub limit: usize,
    /// ISO-8601 start timestamp (defaults to 24h ago)
    #[arg(long)]
    pub from: Option<String>,
    /// ISO-8601 end timestamp (defaults to now)
    #[arg(long)]
    pub to: Option<String>,
}

fn validate_cli_session_id(raw: &str) -> anyhow::Result<&str> {
    crate::payload_resolver::validate_raw_session_id(raw).ok_or_else(|| {
        anyhow::anyhow!(
            "invalid session_id: must be 1..=128 printable non-whitespace ASCII bytes without trimming"
        )
    })
}

pub(crate) fn build_endpoint_url(base: &str, segments: &[&str]) -> anyhow::Result<url::Url> {
    let mut url = url::Url::parse(base).with_context(|| format!("invalid server URL '{base}'"))?;
    {
        let mut path_segments = url
            .path_segments_mut()
            .map_err(|_| anyhow::anyhow!("server URL '{base}' cannot be a base URL"))?;
        path_segments.pop_if_empty();
        for seg in segments {
            path_segments.push(seg);
        }
    }
    Ok(url)
}

fn resolve_window(
    from: Option<&str>,
    to: Option<&str>,
) -> anyhow::Result<(DateTime<Utc>, DateTime<Utc>)> {
    let now = Utc::now() + ChronoDuration::minutes(1);
    let end = match to {
        Some(raw) => DateTime::parse_from_rfc3339(raw)
            .with_context(|| format!("invalid --to timestamp '{raw}' (expected RFC3339)"))?
            .with_timezone(&Utc),
        None => now,
    };
    let start = match from {
        Some(raw) => DateTime::parse_from_rfc3339(raw)
            .with_context(|| format!("invalid --from timestamp '{raw}' (expected RFC3339)"))?
            .with_timezone(&Utc),
        None => end - ChronoDuration::hours(24),
    };
    anyhow::ensure!(
        start <= end,
        "--from ({}) must be <= --to ({})",
        start.to_rfc3339(),
        end.to_rfc3339()
    );
    Ok((start, end))
}

pub(crate) fn build_http_client() -> anyhow::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .context("build Blackbox CLI HTTP client")
}

pub(crate) async fn send_json_request(
    req: reqwest::RequestBuilder,
    target: &ClientTarget,
) -> anyhow::Result<Value> {
    let req = if let Some(tok) = target.token.as_deref() {
        req.bearer_auth(tok)
    } else {
        req
    };
    let resp = req.send().await.context("connect to Blackbox server")?;
    let status = resp.status();
    let body = resp.text().await.context("read server response body")?;
    if !status.is_success() {
        anyhow::bail!("server returned HTTP {}: {}", status.as_u16(), body);
    }
    serde_json::from_str(&body).with_context(|| format!("decode JSON response: {body}"))
}

fn print_output(
    value: &Value,
    json_out: bool,
    formatter: impl FnOnce(&Value),
) -> anyhow::Result<()> {
    if json_out {
        println!("{}", serde_json::to_string_pretty(value)?);
    } else {
        formatter(value);
    }
    Ok(())
}

pub async fn run_sessions(
    target: &ClientTarget,
    args: SessionsArgs,
    json_out: bool,
) -> anyhow::Result<()> {
    let client = build_http_client()?;
    match args.command {
        SessionsCommand::Search(q) => {
            let (from, to) = resolve_window(q.from.as_deref(), q.to.as_deref())?;
            let payload = json!({
                "from": from.to_rfc3339(),
                "to": to.to_rfc3339(),
                "agent_name": q.agent,
                "model_name": q.model,
                "has_errors": if q.errors { Some(true) } else { None::<bool> },
                "limit": q.limit,
            });
            let url = build_endpoint_url(&target.url, &["v1", "sessions", "search"])?;
            let res = send_json_request(client.post(url).json(&payload), target).await?;
            print_output(&res, json_out, |v| {
                let items = v.get("items").and_then(Value::as_array);
                if let Some(rows) = items {
                    for row in rows {
                        println!(
                            "{}\tspans={}\terrors={}\tstart={}",
                            row.get("session_id").and_then(Value::as_str).unwrap_or("-"),
                            row.get("span_count").and_then(Value::as_i64).unwrap_or(0),
                            row.get("error_count").and_then(Value::as_i64).unwrap_or(0),
                            row.get("start_time").and_then(Value::as_str).unwrap_or("-"),
                        );
                    }
                    if rows.is_empty() {
                        println!("No sessions found.");
                    }
                } else {
                    println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
                }
            })
        }
        SessionsCommand::Get { session_id } => {
            let sid = validate_cli_session_id(&session_id)?;
            let url = build_endpoint_url(&target.url, &["v1", "sessions", sid])?;
            let res = send_json_request(client.get(url), target).await?;
            print_output(&res, json_out, |v| {
                println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
            })
        }
        SessionsCommand::Recording { session_id, limit } => {
            let sid = validate_cli_session_id(&session_id)?;
            let url = build_endpoint_url(&target.url, &["v1", "sessions", sid, "recording"])?;
            let res = send_json_request(client.get(url).query(&[("limit", limit)]), target).await?;
            print_output(&res, json_out, |v| {
                println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
            })
        }
    }
}

pub async fn run_traces(
    target: &ClientTarget,
    args: TracesArgs,
    json_out: bool,
) -> anyhow::Result<()> {
    let client = build_http_client()?;
    match args.command {
        TracesCommand::Search(q) => {
            let (from, to) = resolve_window(q.from.as_deref(), q.to.as_deref())?;
            let filter = q.service.as_deref().map(|svc| {
                json!({
                    "field": "service.name",
                    "op": "eq",
                    "value": svc,
                })
            });
            let payload = json!({
                "version": 1,
                "scope": "traces",
                "timeRange": {
                    "from": from.to_rfc3339(),
                    "to": to.to_rfc3339(),
                },
                "filter": filter,
                "limit": q.limit,
            });
            let url = build_endpoint_url(&target.url, &["v1", "traces", "search"])?;
            let res = send_json_request(client.post(url).json(&payload), target).await?;
            print_output(&res, json_out, |v| {
                let items = v
                    .get("rows")
                    .or_else(|| v.get("items"))
                    .and_then(Value::as_array);
                if let Some(rows) = items {
                    for row in rows {
                        let summary = row.get("summary");
                        let cells = row.get("cells");
                        let tid = summary
                            .and_then(|s| s.get("traceId"))
                            .or_else(|| cells.and_then(|c| c.get("trace_id")))
                            .or_else(|| row.get("trace_id"))
                            .and_then(Value::as_str)
                            .unwrap_or("-");
                        let services = summary
                            .and_then(|s| s.get("services"))
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .collect::<Vec<_>>()
                                    .join(",")
                            })
                            .filter(|s| !s.is_empty())
                            .or_else(|| {
                                row.get("service_name")
                                    .and_then(Value::as_str)
                                    .map(str::to_string)
                            })
                            .unwrap_or_else(|| "-".to_string());
                        let spans = summary
                            .and_then(|s| s.get("spanCount"))
                            .and_then(Value::as_i64)
                            .unwrap_or(0);
                        println!("{tid}\tservice={services}\tspans={spans}");
                    }
                    if rows.is_empty() {
                        println!("No traces found.");
                    }
                } else {
                    println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
                }
            })
        }
        TracesCommand::Get {
            trace_id,
            session_id,
        } => {
            let url = build_endpoint_url(&target.url, &["v1", "traces", &trace_id])?;
            let mut req = client.get(url);
            if let Some(ref sid) = session_id {
                let valid_sid = validate_cli_session_id(sid)?;
                req = req.query(&[("session_id", valid_sid)]);
            }
            let res = send_json_request(req, target).await?;
            print_output(&res, json_out, |v| {
                println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
            })
        }
    }
}

pub async fn run_logs(target: &ClientTarget, args: LogsArgs, json_out: bool) -> anyhow::Result<()> {
    let client = build_http_client()?;
    match args.command {
        LogsCommand::Search(q) => {
            let (from, to) = resolve_window(q.from.as_deref(), q.to.as_deref())?;
            let start_ns = from
                .timestamp_nanos_opt()
                .ok_or_else(|| anyhow::anyhow!("--from timestamp out of nanosecond range"))?
                .to_string();
            let end_ns = to
                .timestamp_nanos_opt()
                .ok_or_else(|| anyhow::anyhow!("--to timestamp out of nanosecond range"))?
                .to_string();
            let url = build_endpoint_url(&target.url, &["loki", "api", "v1", "query_range"])?;
            let res = send_json_request(
                client.get(url).query(&[
                    ("query", q.query.as_str()),
                    ("start", start_ns.as_str()),
                    ("end", end_ns.as_str()),
                    ("limit", &q.limit.to_string()),
                ]),
                target,
            )
            .await?;
            print_output(&res, json_out, |v| {
                let streams = v
                    .pointer("/data/result")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                let mut count = 0_usize;
                for stream in &streams {
                    if let Some(values) = stream.get("values").and_then(Value::as_array) {
                        for entry in values {
                            if let Some(pair) = entry.as_array() {
                                let ts = pair.first().and_then(Value::as_str).unwrap_or("-");
                                let line = pair.get(1).and_then(Value::as_str).unwrap_or("");
                                println!("{ts}\t{line}");
                                count += 1;
                            }
                        }
                    }
                }
                if count == 0 {
                    println!("No logs found.");
                }
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_endpoint_url_percent_encodes_untrusted_ids() {
        let built = build_endpoint_url("http://127.0.0.1:8090/", &["v1", "sessions", "a/b?x=1#y"])
            .expect("url");
        assert_eq!(
            built.as_str(),
            "http://127.0.0.1:8090/v1/sessions/a%2Fb%3Fx=1%23y"
        );
    }

    #[test]
    fn resolve_window_rejects_inverted_range() {
        let err = resolve_window(Some("2026-01-02T00:00:00Z"), Some("2026-01-01T00:00:00Z"))
            .expect_err("from > to should fail");
        assert!(err.to_string().contains("--from"));
    }

    #[test]
    fn validate_cli_session_id_enforces_raw_grammar_without_trimming() {
        assert_eq!(validate_cli_session_id("session+1").unwrap(), "session+1");
        assert!(validate_cli_session_id(" session+1 ").is_err());
        assert!(validate_cli_session_id("").is_err());
    }
}

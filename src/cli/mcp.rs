use crate::cli::config::ClientTarget;
use crate::cli::query::build_endpoint_url;
use anyhow::Context;
use clap::Args;
use serde_json::{json, Value};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

#[derive(Debug, Clone, Args)]
pub struct McpArgs {}

fn build_mcp_http_client() -> anyhow::Result<reqwest::Client> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(300))
        .build()
        .context("build Blackbox MCP HTTP client")
}

fn build_mcp_http_url(base_url: &str) -> anyhow::Result<url::Url> {
    let mut url = url::Url::parse(base_url.trim())
        .with_context(|| format!("invalid Blackbox target URL `{base_url}`"))?;
    let trimmed_path = url.path().trim_end_matches('/');
    let normalized = trimmed_path
        .strip_suffix("/mcp")
        .unwrap_or(trimmed_path)
        .to_string();
    url.set_path(&normalized);
    build_endpoint_url(url.as_str(), &["mcp"])
}

async fn write_rpc_line<W: AsyncWrite + Unpin>(
    writer: &mut W,
    value: &Value,
) -> anyhow::Result<()> {
    let encoded = serde_json::to_string(value).context("serialize JSON-RPC response line")?;
    writer.write_all(encoded.as_bytes()).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await?;
    Ok(())
}

pub(crate) async fn bridge_stdio<R, W>(
    reader: R,
    mut writer: W,
    client: &reqwest::Client,
    mcp_url: &url::Url,
    token: Option<&str>,
) -> anyhow::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let mut lines = BufReader::new(reader).lines();
    while let Some(line) = lines
        .next_line()
        .await
        .context("read JSON-RPC line from stdin")?
    {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req_val = serde_json::from_str::<Value>(trimmed).ok();
        let req_id = req_val
            .as_ref()
            .and_then(|v| v.get("id").filter(|id| !id.is_null()).cloned());
        let is_notification = req_val.as_ref().is_some_and(|v| v.get("id").is_none());

        let mut req = client
            .post(mcp_url.clone())
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(reqwest::header::ACCEPT, "application/json")
            .body(trimmed.to_string());
        if let Some(tok) = token {
            req = req.bearer_auth(tok);
        }

        let resp = match req.send().await {
            Ok(r) => r,
            Err(err) => {
                eprintln!("blackbox mcp transport error: {err}");
                if let Some(id) = req_id {
                    write_rpc_line(
                        &mut writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": {
                                "code": -32603,
                                "message": format!("Failed to reach Blackbox MCP at {mcp_url}: {err}"),
                            }
                        }),
                    )
                    .await?;
                }
                continue;
            }
        };

        let status = resp.status();
        let body = match resp.text().await {
            Ok(text) => text,
            Err(err) => {
                eprintln!("blackbox mcp read error: {err}");
                if let Some(id) = req_id {
                    write_rpc_line(
                        &mut writer,
                        &json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "error": {
                                "code": -32603,
                                "message": format!("Failed reading MCP response body: {err}"),
                            }
                        }),
                    )
                    .await?;
                }
                continue;
            }
        };

        let body_trimmed = body.trim();
        if status == reqwest::StatusCode::ACCEPTED {
            continue;
        }
        if body_trimmed.is_empty() {
            if is_notification && status.is_success() {
                continue;
            }
            eprintln!(
                "blackbox mcp unexpected empty HTTP {} response",
                status.as_u16()
            );
            if let Some(id) = req_id {
                write_rpc_line(
                    &mut writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32603,
                            "message": format!("Blackbox MCP returned HTTP {} empty body", status.as_u16()),
                        }
                    }),
                )
                .await?;
            }
            continue;
        }

        if let Ok(mut parsed) = serde_json::from_str::<Value>(body_trimmed) {
            if is_notification && status.is_success() && parsed.get("error").is_none() {
                continue;
            }
            if let Some(id) = req_id {
                if parsed.get("id").is_none_or(Value::is_null) {
                    if let Some(obj) = parsed.as_object_mut() {
                        obj.insert("id".to_string(), id);
                    }
                }
            }
            write_rpc_line(&mut writer, &parsed).await?;
        } else {
            eprintln!(
                "blackbox mcp unexpected HTTP {}: {}",
                status.as_u16(),
                body_trimmed
            );
            if let Some(id) = req_id {
                write_rpc_line(
                    &mut writer,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {
                            "code": -32603,
                            "message": format!("Blackbox MCP returned HTTP {} non-JSON body", status.as_u16()),
                        }
                    }),
                )
                .await?;
            }
        }
    }
    Ok(())
}

pub async fn run_mcp(target: &ClientTarget, _args: McpArgs) -> anyhow::Result<()> {
    let client = build_mcp_http_client()?;
    let mcp_url = build_mcp_http_url(&target.url)?;
    bridge_stdio(
        tokio::io::stdin(),
        tokio::io::stdout(),
        &client,
        &mcp_url,
        target.token.as_deref(),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;
    use axum::{Json, Router};

    #[tokio::test]
    async fn bridge_stdio_forwards_requests_bearer_auth_and_skips_accepted_notifications() {
        let app = Router::new().route(
            "/mcp",
            post(|headers: HeaderMap, body: String| async move {
                assert_eq!(
                    headers.get("authorization").and_then(|v| v.to_str().ok()),
                    Some("Bearer secret-tok")
                );
                let val: Value = serde_json::from_str(&body).expect("json body");
                if val["method"] == "notifications/initialized" {
                    return StatusCode::ACCEPTED.into_response();
                }
                use axum::response::IntoResponse;
                (
                    StatusCode::OK,
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": val["id"],
                        "result": { "echo": val["method"] }
                    })),
                )
                    .into_response()
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let input = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n",
            "\n",
            "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n"
        );
        let mut out = Vec::new();
        let client = build_mcp_http_client().unwrap();
        let mcp_url = build_endpoint_url(&format!("http://{addr}"), &["mcp"]).unwrap();

        bridge_stdio(
            input.as_bytes(),
            &mut out,
            &client,
            &mcp_url,
            Some("secret-tok"),
        )
        .await
        .expect("bridge_stdio");

        let rendered = String::from_utf8(out).expect("utf8 stdout");
        let lines: Vec<&str> = rendered.lines().collect();
        assert_eq!(lines.len(), 2, "expected 2 response lines, got: {rendered}");
        let r1: Value = serde_json::from_str(lines[0]).unwrap();
        let r2: Value = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(r1["id"], 1);
        assert_eq!(r1["result"]["echo"], "initialize");
        assert_eq!(r2["id"], 2);
        assert_eq!(r2["result"]["echo"], "tools/list");

        server.abort();
    }

    #[tokio::test]
    async fn bridge_stdio_preserves_request_id_on_empty_errors_and_unauthorized_json() {
        use axum::response::IntoResponse;

        let app = Router::new().route(
            "/mcp",
            post(|body: String| async move {
                let val: Value = serde_json::from_str(&body).expect("json body");
                if val["method"] == "empty_err" {
                    return StatusCode::BAD_GATEWAY.into_response();
                }
                (
                    StatusCode::UNAUTHORIZED,
                    Json(json!({
                        "jsonrpc": "2.0",
                        "id": Value::Null,
                        "error": { "code": -32001, "message": "Missing Bearer token" }
                    })),
                )
                    .into_response()
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let input = concat!(
            "{\"jsonrpc\":\"2.0\",\"id\":10,\"method\":\"empty_err\"}\n",
            "{\"jsonrpc\":\"2.0\",\"id\":11,\"method\":\"tools/list\"}\n"
        );
        let mut out = Vec::new();
        let client = build_mcp_http_client().unwrap();
        let mcp_url = build_mcp_http_url(&format!("http://{addr}/mcp")).unwrap();
        assert_eq!(mcp_url.path(), "/mcp");

        bridge_stdio(input.as_bytes(), &mut out, &client, &mcp_url, None)
            .await
            .expect("bridge_stdio");

        let rendered = String::from_utf8(out).expect("utf8 stdout");
        let lines: Vec<&str> = rendered.lines().collect();
        assert_eq!(lines.len(), 2, "expected 2 error lines, got: {rendered}");
        let r1: Value = serde_json::from_str(lines[0]).unwrap();
        let r2: Value = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(r1["id"], 10);
        assert_eq!(r1["error"]["code"], -32603);
        assert_eq!(r2["id"], 11);
        assert_eq!(r2["error"]["code"], -32001);

        server.abort();
    }
}

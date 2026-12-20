use super::proxy::{forward_http, mint_system_workspace_assertion};
use super::ExtensionHost;
use axum::body::Bytes;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method};
use serde_json::json;
use softprobe_runtime::ingest::{CommitWrite, SpanCommitHook};
use softprobe_runtime::models::Span;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock};
use tokio::sync::mpsc;
use tracing::warn;

const SPAN_HOOK_QUEUE_CAPACITY: usize = 256;

#[derive(Clone)]
pub struct ExtensionSpanHook {
    host: ExtensionHost,
    tx: Arc<OnceLock<mpsc::Sender<Vec<Span>>>>,
    assertion_secret: Option<String>,
}

impl ExtensionSpanHook {
    pub fn new(host: ExtensionHost, assertion_secret: Option<String>) -> Self {
        Self {
            host,
            tx: Arc::new(OnceLock::new()),
            assertion_secret,
        }
    }

    pub fn enqueue_spans(&self, spans: Vec<Span>) {
        if spans.is_empty() || !self.host.has_configured_extensions() {
            return;
        }
        let sender = self.ensure_worker();
        if let Err(err) = sender.try_send(spans) {
            warn!("extension span hook queue saturated or closed; dropping batch: {err}");
        }
    }

    fn ensure_worker(&self) -> mpsc::Sender<Vec<Span>> {
        self.tx
            .get_or_init(|| {
                let (tx, mut rx) = mpsc::channel::<Vec<Span>>(SPAN_HOOK_QUEUE_CAPACITY);
                let host = self.host.clone();
                let secret = self.assertion_secret.clone();
                let http = host.http_client().clone();
                tokio::spawn(async move {
                    while let Some(spans) = rx.recv().await {
                        dispatch_span_batch(&host, &http, secret.as_deref(), spans).await;
                    }
                });
                tx
            })
            .clone()
    }
}

impl SpanCommitHook for ExtensionSpanHook {
    fn prepare(&self, batches: &[Vec<Span>]) -> Option<CommitWrite> {
        let total: usize = batches.iter().map(Vec::len).sum();
        if total == 0 || !self.host.has_configured_extensions() {
            return None;
        }
        let mut flat = Vec::with_capacity(total);
        for batch in batches {
            flat.extend(batch.iter().cloned());
        }
        let sender = self.ensure_worker();
        Some(Box::pin(async move {
            if let Err(err) = sender.try_send(flat) {
                warn!("extension span hook queue saturated or closed; dropping batch: {err}");
            }
        }))
    }
}

async fn dispatch_span_batch(
    host: &ExtensionHost,
    http: &reqwest::Client,
    assertion_secret: Option<&str>,
    spans: Vec<Span>,
) {
    let targets = host.span_hook_targets().await;
    if targets.is_empty() {
        return;
    }

    let mut by_workspace: BTreeMap<String, Vec<Span>> = BTreeMap::new();
    for span in spans {
        let ws = span.workspace_id.clone().unwrap_or_default();
        by_workspace.entry(ws).or_default().push(span);
    }

    for (workspace_id, ws_spans) in by_workspace {
        let payload = match serde_json::to_vec(&json!({
            "workspaceId": workspace_id,
            "spans": ws_spans,
        })) {
            Ok(bytes) => Bytes::from(bytes),
            Err(err) => {
                warn!("serialize extension span hook batch failed: {err}");
                continue;
            }
        };

        for (ext, hook_path) in &targets {
            let mut headers = HeaderMap::new();
            headers.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/json"),
            );
            if let Some(assertion) =
                mint_system_workspace_assertion(assertion_secret, &workspace_id)
            {
                if let Ok(hv) = HeaderValue::from_str(&assertion) {
                    headers.insert(HeaderName::from_static(ASSERTION_HEADER), hv);
                }
            }
            if let Err(err) = forward_http(
                http,
                &ext.endpoint,
                Method::POST,
                hook_path,
                headers,
                payload.clone(),
            )
            .await
            {
                warn!(
                    "extension `{}` span hook `{hook_path}` delivery failed: {err}",
                    ext.manifest.name
                );
            }
        }
    }
}

use crate::gateway::middleware::GatewayAppState;
use crate::mcp_jsonrpc::parse_traceparent;
use axum::http::HeaderMap;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_proto::tonic::trace::v1::{
    span::SpanKind, status::StatusCode, ResourceSpans, ScopeSpans, Span, Status,
};
use prost::Message;
use reqwest::{Client, RequestBuilder, Response};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;
use uuid::Uuid;

pub(super) struct GatewayHttp<'a> {
    client: &'a Client,
    trace: Option<TraceContext>,
}

impl<'a> GatewayHttp<'a> {
    pub(super) fn new(client: &'a Client) -> Self {
        Self {
            client,
            trace: None,
        }
    }

    pub(super) fn for_workspace(
        state: &'a GatewayAppState,
        workspace_id: Uuid,
        headers: &HeaderMap,
    ) -> Self {
        Self {
            client: &state.gateway.http_client,
            trace: TraceContext::from_request(state, workspace_id, headers),
        }
    }

    pub(super) fn client(&self) -> &Client {
        self.client
    }

    pub(super) async fn send(&self, request: RequestBuilder) -> reqwest::Result<Response> {
        self.send_observed(request, None).await
    }

    pub(super) async fn send_with_redacted_body(
        &self,
        request: RequestBuilder,
        redacted_body: String,
    ) -> reqwest::Result<Response> {
        self.send_observed(request, Some(redacted_body)).await
    }

    async fn send_observed(
        &self,
        request: RequestBuilder,
        redacted_body: Option<String>,
    ) -> reqwest::Result<Response> {
        if self.trace.is_none() && redacted_body.is_none() {
            return request.send().await;
        }

        let (client, request) = request.build_split();
        let request = request?;
        let method = request.method().clone();
        let mut url = request.url().clone();
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.set_query(None);
        url.set_fragment(None);

        if let Some(body) = &redacted_body {
            tracing::info!(
                channel = "softprobe.http.body.capture",
                method = %method,
                url = %url,
                request_body = %body,
                "sending gateway HTTP request"
            );
        }

        let start = unix_time_nanos();
        let response = client.execute(request).await;
        if let Some(trace) = self.trace.clone() {
            let status = response.as_ref().ok().map(|value| value.status().as_u16());
            tokio::spawn(trace.record(
                method,
                url,
                redacted_body,
                start,
                unix_time_nanos(),
                status,
            ));
        }
        response
    }
}

#[derive(Clone)]
struct TraceContext {
    thelake: softprobe_runtime::api::AppState,
    workspace_id: Uuid,
    trace_id: Vec<u8>,
    parent_span_id: Vec<u8>,
    baggage: Vec<String>,
}

impl TraceContext {
    fn from_request(
        state: &GatewayAppState,
        workspace_id: Uuid,
        headers: &HeaderMap,
    ) -> Option<Self> {
        let parent = parse_traceparent(headers.get("traceparent")?.to_str().ok()?)?;
        if u8::from_str_radix(&parent.flags, 16).ok()? & 1 == 0 {
            return None;
        }
        Some(Self {
            thelake: state.thelake.clone(),
            workspace_id,
            trace_id: hex::decode(parent.trace_id).ok()?,
            parent_span_id: hex::decode(parent.parent_span_id).ok()?,
            baggage: headers
                .get_all("baggage")
                .iter()
                .filter_map(|value| value.to_str().ok().map(str::to_owned))
                .collect(),
        })
    }

    async fn record(
        self,
        method: reqwest::Method,
        url: Url,
        redacted_body: Option<String>,
        start: u64,
        end: u64,
        status: Option<u16>,
    ) {
        let mut attributes = vec![
            trace_attribute(
                "http.request.method",
                any_value::Value::StringValue(method.to_string()),
            ),
            trace_attribute("url.full", any_value::Value::StringValue(url.to_string())),
        ];
        if let Some(body) = redacted_body {
            attributes.push(trace_attribute(
                "http.request.body.content",
                any_value::Value::StringValue(body),
            ));
        }
        if let Some(status) = status {
            attributes.push(trace_attribute(
                "http.response.status_code",
                any_value::Value::IntValue(i64::from(status)),
            ));
        }
        let span = Span {
            trace_id: self.trace_id,
            span_id: rand::random::<[u8; 8]>().to_vec(),
            parent_span_id: self.parent_span_id,
            name: format!("{} {}", method, url.path()),
            kind: SpanKind::Client as i32,
            start_time_unix_nano: start,
            end_time_unix_nano: end,
            attributes,
            status: Some(Status {
                code: if status.is_some_and(|code| (200..300).contains(&code)) {
                    StatusCode::Unset as i32
                } else {
                    StatusCode::Error as i32
                },
                ..Default::default()
            }),
            ..Default::default()
        };
        let request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: vec![trace_attribute(
                        "service.name",
                        any_value::Value::StringValue("blackbox".into()),
                    )],
                    ..Default::default()
                }),
                scope_spans: vec![ScopeSpans {
                    spans: vec![span],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let size = request.encoded_len();
        let auth = softprobe_runtime::authn::WorkspaceAuth {
            workspace_id: self.workspace_id.to_string(),
            bucket_name: "warehouse".into(),
            dataset_id: "default".into(),
            agent_id: None,
            agent_name: None,
        };
        if let Err(error) = softprobe_runtime::api::ingest::process_traces_with_baggage(
            self.thelake,
            request,
            size,
            Some(auth),
            &self.baggage,
        )
        .await
        {
            tracing::warn!(%error, "Unable to record gateway HTTP trace");
        }
    }
}

fn trace_attribute(key: &str, value: any_value::Value) -> KeyValue {
    KeyValue {
        key: key.into(),
        value: Some(AnyValue { value: Some(value) }),
    }
}

fn unix_time_nanos() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos() as u64
}

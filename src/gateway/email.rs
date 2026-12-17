use crate::gateway::config::{GatewayConfig, InviteEmailProvider};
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
use regex::Regex;
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;
use uuid::Uuid;

static INVITE_PATH_RE: OnceLock<Regex> = OnceLock::new();
static INVITE_ENCODED_RE: OnceLock<Regex> = OnceLock::new();

pub fn redact_invite_body_for_telemetry(raw_body: &str) -> String {
    let re_plain = INVITE_PATH_RE
        .get_or_init(|| Regex::new(r"/invite/[A-Za-z0-9_-]+").expect("invite path regex"));
    let re_encoded = INVITE_ENCODED_RE
        .get_or_init(|| Regex::new(r"(?i)%2Finvite%2F[A-Za-z0-9_-]+").expect("encoded regex"));
    let first = re_plain.replace_all(raw_body, "/invite/[REDACTED]");
    re_encoded
        .replace_all(&first, "%2Finvite%2F[REDACTED]")
        .into_owned()
}

#[derive(Debug, Clone)]
pub struct InviteEmailInput {
    pub email: String,
    pub workspace_name: String,
    pub role: String,
    pub token: String,
}

pub(super) struct InviteTrace {
    thelake: softprobe_runtime::api::AppState,
    workspace_id: Uuid,
    trace_id: Vec<u8>,
    parent_span_id: Vec<u8>,
    baggage: Vec<String>,
}

impl InviteTrace {
    pub(super) fn from_request(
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
        endpoint: String,
        redacted_body: String,
        start: u64,
        end: u64,
        status: Option<u16>,
    ) {
        let Ok(mut url) = Url::parse(&endpoint) else {
            return;
        };
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.set_query(None);
        url.set_fragment(None);

        let mut attributes = vec![
            trace_attribute(
                "http.request.method",
                any_value::Value::StringValue("POST".into()),
            ),
            trace_attribute("url.full", any_value::Value::StringValue(url.to_string())),
            trace_attribute(
                "http.request.body.content",
                any_value::Value::StringValue(redacted_body),
            ),
        ];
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
            name: format!("POST {}", url.path()),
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
            tracing::warn!(%error, "Unable to record invitation email trace");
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

#[derive(Debug, Clone)]
pub struct VerifiedAuthUser {
    pub email: String,
    pub verified: bool,
}

fn build_invite_url(config: &GatewayConfig, token: &str) -> Result<Url, String> {
    let app_url = config
        .explorer_public_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "Invitation email is not configured; missing: EXPLORER_PUBLIC_URL".to_string()
        })?;
    let parsed = Url::parse(app_url).map_err(|_| "Invitation app URL is invalid".to_string())?;
    let host = parsed.host_str().unwrap_or("");
    if parsed.scheme() != "https" && host != "localhost" && host != "127.0.0.1" {
        return Err("Invalid invitation origin".to_string());
    }
    let origin = parsed.origin().ascii_serialization();
    Url::parse(&format!("{origin}/invite/{token}"))
        .map_err(|_| "Invitation app URL is invalid".to_string())
}

fn escape_html(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn invite_bodies(input: &InviteEmailInput, invite_url: &Url) -> (String, String, String) {
    let safe_ws = escape_html(&input.workspace_name);
    let safe_role = escape_html(&input.role);
    let url_str = invite_url.as_str();
    let safe_url = escape_html(url_str);
    let subject = format!("You’re invited to join {}", input.workspace_name);
    let text = format!(
        "You’ve been invited to join {} as a {}. Open this link to sign in and join: {} (expires in 7 days)",
        input.workspace_name, input.role, url_str
    );
    let html = format!(
        "<p>You’ve been invited to join <strong>{safe_ws}</strong> as a {safe_role}.</p><p><a href=\"{safe_url}\">Sign in and join workspace</a></p><p>This invitation expires in 7 days.</p>"
    );
    (subject, text, html)
}

fn is_loopback_host(host: &str) -> bool {
    let normalized = host.trim().trim_start_matches('[').trim_end_matches(']');
    normalized.eq_ignore_ascii_case("localhost") || normalized == "127.0.0.1" || normalized == "::1"
}

pub(super) async fn send_invite_email(
    client: &Client,
    config: &GatewayConfig,
    input: &InviteEmailInput,
    trace: Option<InviteTrace>,
) -> Result<(), String> {
    match config.invite_email_provider {
        InviteEmailProvider::Resend => send_resend_invite_email(client, config, input, trace).await,
        InviteEmailProvider::EmailEngine => {
            send_emailengine_invite_email(client, config, input, trace).await
        }
    }
}

async fn send_emailengine_invite_email(
    client: &Client,
    config: &GatewayConfig,
    input: &InviteEmailInput,
    trace: Option<InviteTrace>,
) -> Result<(), String> {
    let api_url = config
        .emailengine_api_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let api_token = config
        .emailengine_api_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let account_id = config
        .emailengine_account_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("invite");
    let from = config
        .emailengine_from_email
        .as_deref()
        .or(Some(config.resend_from_email.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty());

    if api_url.is_none() || api_token.is_none() || from.is_none() {
        let mut missing = Vec::new();
        if api_url.is_none() {
            missing.push("EMAILENGINE_API_URL");
        }
        if api_token.is_none() {
            missing.push("EMAILENGINE_API_TOKEN");
        }
        if from.is_none() {
            missing.push("EMAILENGINE_FROM_EMAIL");
        }
        return Err(format!(
            "Invitation email is not configured; missing: {}",
            missing.join(", ")
        ));
    }

    let api_url = api_url.unwrap().trim_end_matches('/');
    let api_token = api_token.unwrap();
    let from_raw = from.unwrap();
    let invite_url = build_invite_url(config, &input.token)?;
    let (subject, text, html) = invite_bodies(input, &invite_url);

    let from_obj = if let Some((name, rest)) = from_raw.split_once('<') {
        let addr = rest.trim_end_matches('>').trim();
        let trimmed_name = name.trim();
        if trimmed_name.is_empty() {
            json!({ "address": addr })
        } else {
            json!({ "name": trimmed_name, "address": addr })
        }
    } else {
        json!({ "address": from_raw })
    };

    let target_url = format!("{api_url}/v1/account/{account_id}/submit");
    let serialized = serde_json::to_string(&json!({
        "from": from_obj,
        "to": [{ "address": input.email }],
        "subject": subject,
        "text": text,
        "html": html,
    }))
    .map_err(|e| e.to_string())?;

    deliver_invite(
        client,
        "EmailEngine",
        &target_url,
        api_token,
        serialized,
        trace,
    )
    .await
}

async fn send_resend_invite_email(
    client: &Client,
    config: &GatewayConfig,
    input: &InviteEmailInput,
    trace: Option<InviteTrace>,
) -> Result<(), String> {
    let api_key = config
        .resend_api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let from = Some(config.resend_from_email.trim()).filter(|s| !s.is_empty());
    if api_key.is_none() || from.is_none() {
        let mut missing = Vec::new();
        if api_key.is_none() {
            missing.push("RESEND_API_KEY");
        }
        if from.is_none() {
            missing.push("RESEND_FROM_EMAIL");
        }
        return Err(format!(
            "Invitation email is not configured; missing: {}",
            missing.join(", ")
        ));
    }
    let api_key = api_key.unwrap();
    let from = from.unwrap();
    let invite_url = build_invite_url(config, &input.token)?;
    let (subject, text, html) = invite_bodies(input, &invite_url);

    let configured_resend = config.resend_api_url.trim();
    let resend_url =
        if configured_resend == "https://api.resend.com" || configured_resend.is_empty() {
            "https://api.resend.com/emails".to_string()
        } else if configured_resend.ends_with("/emails") {
            configured_resend.to_string()
        } else {
            format!("{}/emails", configured_resend.trim_end_matches('/'))
        };

    if resend_url != "https://api.resend.com/emails" {
        let endpoint = Url::parse(&resend_url)
            .map_err(|_| "A custom invitation email endpoint is invalid".to_string())?;
        let supa_host = config
            .supabase_url
            .as_deref()
            .and_then(|u| Url::parse(u).ok())
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_default();
        if !is_loopback_host(endpoint.host_str().unwrap_or("")) || !is_loopback_host(&supa_host) {
            return Err(
                "A custom invitation email endpoint is allowed only with local Supabase"
                    .to_string(),
            );
        }
    }

    let serialized = serde_json::to_string(&json!({
        "from": from,
        "to": [input.email],
        "subject": subject,
        "text": text,
        "html": html,
    }))
    .map_err(|e| e.to_string())?;

    deliver_invite(client, "Resend", &resend_url, api_key, serialized, trace).await
}

async fn deliver_invite(
    client: &Client,
    provider: &str,
    endpoint: &str,
    credential: &str,
    request_body: String,
    trace: Option<InviteTrace>,
) -> Result<(), String> {
    let redacted = redact_invite_body_for_telemetry(&request_body);
    tracing::info!(
        channel = "softprobe.http.body.capture",
        method = "POST",
        url = %endpoint,
        request_body = %redacted,
        provider,
        "sending workspace invite email"
    );

    let start = unix_time_nanos();
    let response = client
        .post(endpoint)
        .bearer_auth(credential)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .body(request_body)
        .send()
        .await;
    if let Some(trace) = trace {
        let status = response.as_ref().ok().map(|value| value.status().as_u16());
        tokio::spawn(trace.record(
            endpoint.to_owned(),
            redacted,
            start,
            unix_time_nanos(),
            status,
        ));
    }

    let resp =
        response.map_err(|_| format!("{provider} rejected the invitation (network error)"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "{provider} rejected the invitation ({})",
            resp.status().as_u16()
        ));
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
struct SupabaseAdminUserBody {
    email: Option<String>,
    email_confirmed_at: Option<String>,
}

pub async fn fetch_supabase_admin_user(
    client: &Client,
    config: &GatewayConfig,
    user_id: &str,
) -> Result<VerifiedAuthUser, String> {
    let base = config
        .supabase_url
        .as_deref()
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase is not configured".to_string())?;
    let service_key = config
        .supabase_service_role_key
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase is not configured".to_string())?;
    let url = format!("{base}/auth/v1/admin/users/{user_id}");
    let resp = client
        .get(&url)
        .header("apikey", service_key)
        .bearer_auth(service_key)
        .send()
        .await
        .map_err(|_| "Could not verify the signed-in user".to_string())?;
    if !resp.status().is_success() {
        return Err("Could not verify the signed-in user".to_string());
    }
    let body: SupabaseAdminUserBody = resp
        .json()
        .await
        .map_err(|_| "Could not verify the signed-in user".to_string())?;
    Ok(VerifiedAuthUser {
        email: body.email.unwrap_or_default(),
        verified: body
            .email_confirmed_at
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty()),
    })
}

pub async fn delete_supabase_admin_user(
    client: &Client,
    config: &GatewayConfig,
    user_id: &str,
) -> Result<(), String> {
    let base = config
        .supabase_url
        .as_deref()
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase account deletion is not configured".to_string())?;
    let service_key = config
        .supabase_service_role_key
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase account deletion is not configured".to_string())?;
    let url = format!("{base}/auth/v1/admin/users/{user_id}");
    let resp = client
        .delete(&url)
        .header("apikey", service_key)
        .bearer_auth(service_key)
        .header("accept", "application/json")
        .send()
        .await
        .map_err(|_| "Supabase could not delete this account".to_string())?;
    if !resp.status().is_success() {
        return Err(format!(
            "Supabase could not delete this account ({})",
            resp.status().as_u16()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::DEFAULT_LOCAL_WORKSPACE_UUID;
    use std::io::Write;
    use std::sync::{Arc, Mutex};
    use tracing::instrument::WithSubscriber;
    use wiremock::matchers::{header, method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    struct CaptureWriter(Arc<Mutex<Vec<u8>>>);

    impl Write for CaptureWriter {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().unwrap().write(bytes)
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn redacts_invite_tokens_plain_and_url_encoded() {
        let raw = r#"{"text":"Open https://blackbox.softprobe.ai/invite/AbCd_123456-xyz and %2Finvite%2FSecretToken99"}"#;
        let out = redact_invite_body_for_telemetry(raw);
        assert!(!out.contains("AbCd_123456-xyz"));
        assert!(!out.contains("SecretToken99"));
        assert!(out.contains("/invite/[REDACTED]"));
        assert!(out.contains("%2Finvite%2F[REDACTED]"));
    }

    #[tokio::test]
    async fn emailengine_receives_invitation_and_telemetry_masks_the_link() {
        let relay = MockServer::start().await;
        let relay_token = "test-emailengine-token";
        Mock::given(method("POST"))
            .and(path("/v1/account/invite/submit"))
            .and(header("authorization", format!("Bearer {relay_token}")))
            .respond_with(
                ResponseTemplate::new(200).set_body_json(json!({ "messageId": "invite" })),
            )
            .expect(1)
            .mount(&relay)
            .await;

        let mut config =
            GatewayConfig::local_default(DEFAULT_LOCAL_WORKSPACE_UUID.parse().unwrap());
        config.invite_email_provider = InviteEmailProvider::EmailEngine;
        config.emailengine_api_url = Some(relay.uri());
        config.emailengine_api_token = Some(relay_token.to_string());
        config.emailengine_from_email = Some("Blackbox Test <invites@example.test>".to_string());
        config.explorer_public_url = Some("https://explorer.example.test".to_string());
        let input = InviteEmailInput {
            email: "person@example.test".to_string(),
            workspace_name: "Test Workspace".to_string(),
            role: "member".to_string(),
            token: "test-invitation-token".to_string(),
        };

        let captured = Arc::new(Mutex::new(Vec::new()));
        let writer = captured.clone();
        let subscriber = tracing_subscriber::fmt()
            .json()
            .with_writer(move || CaptureWriter(writer.clone()))
            .finish();
        send_invite_email(&Client::new(), &config, &input, None)
            .with_subscriber(subscriber)
            .await
            .unwrap();

        let requests = relay.received_requests().await.unwrap();
        let delivered: serde_json::Value = serde_json::from_slice(&requests[0].body).unwrap();
        assert_eq!(delivered["to"], json!([{ "address": input.email }]));
        let invite_link = format!("https://explorer.example.test/invite/{}", input.token);
        for field in ["text", "html"] {
            assert!(delivered[field].as_str().unwrap().contains(&invite_link));
        }

        let events = String::from_utf8(captured.lock().unwrap().clone()).unwrap();
        assert!(!events.contains(&input.token));
        assert!(!events.contains(relay_token));
        let event = events
            .lines()
            .find_map(|line| {
                let event: serde_json::Value = serde_json::from_str(line).ok()?;
                (event["fields"]["channel"] == "softprobe.http.body.capture").then_some(event)
            })
            .expect("capture event for the delivered invitation");
        let recorded: serde_json::Value =
            serde_json::from_str(event["fields"]["request_body"].as_str().unwrap()).unwrap();
        assert_eq!(recorded["to"], delivered["to"]);
        for field in ["text", "html"] {
            assert!(recorded[field]
                .as_str()
                .unwrap()
                .contains("/invite/[REDACTED]"));
        }
    }
}

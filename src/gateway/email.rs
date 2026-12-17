use crate::gateway::config::{GatewayConfig, InviteEmailProvider};
use regex::Regex;
use reqwest::Client;
use serde::Deserialize;
use serde_json::json;
use std::sync::OnceLock;
use url::Url;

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

pub async fn send_invite_email(
    client: &Client,
    config: &GatewayConfig,
    input: &InviteEmailInput,
) -> Result<(), String> {
    match config.invite_email_provider {
        InviteEmailProvider::Resend => send_resend_invite_email(client, config, input).await,
        InviteEmailProvider::EmailEngine => {
            send_emailengine_invite_email(client, config, input).await
        }
    }
}

async fn send_emailengine_invite_email(
    client: &Client,
    config: &GatewayConfig,
    input: &InviteEmailInput,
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

    let redacted = redact_invite_body_for_telemetry(&serialized);
    tracing::info!(
        channel = "softprobe.http.body.capture",
        method = "POST",
        url = %target_url,
        request_body = %redacted,
        "sending workspace invite email via EmailEngine"
    );

    let resp = client
        .post(&target_url)
        .bearer_auth(api_token)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .body(serialized)
        .send()
        .await
        .map_err(|_| "EmailEngine rejected the invitation (network error)".to_string())?;

    if !resp.status().is_success() {
        return Err(format!(
            "EmailEngine rejected the invitation ({})",
            resp.status().as_u16()
        ));
    }
    Ok(())
}

async fn send_resend_invite_email(
    client: &Client,
    config: &GatewayConfig,
    input: &InviteEmailInput,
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

    let redacted = redact_invite_body_for_telemetry(&serialized);
    tracing::info!(
        channel = "softprobe.http.body.capture",
        method = "POST",
        url = %resend_url,
        request_body = %redacted,
        "sending workspace invite email via Resend"
    );

    let resp = client
        .post(&resend_url)
        .bearer_auth(api_key)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .body(serialized)
        .send()
        .await
        .map_err(|_| "Resend rejected the invitation (network error)".to_string())?;

    if !resp.status().is_success() {
        return Err(format!(
            "Resend rejected the invitation ({})",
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
        send_invite_email(&Client::new(), &config, &input)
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

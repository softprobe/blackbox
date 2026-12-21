use crate::auth::ArexAuthMode;
use crate::crypto::{JwksCache, DEV_ASSERTION_SECRET};
use crate::domain::WorkspaceId;
use crate::gateway::repo::GatewayRepository;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::str::FromStr;
use std::sync::Arc;
use tokio::sync::RwLock;

pub const DEFAULT_LOCAL_WORKSPACE_UUID: &str = "00000000-0000-4000-8000-000000000001";
pub const DEMO_DEFAULT_WORKSPACE_UUID: &str = "00000000-0000-4000-8000-000000000002";
pub const FIXTURE_USER_UUID: &str = "11111111-1111-4111-8111-111111111111";
pub const FIXTURE_WORKSPACE_UUID: &str = "22222222-2222-4222-8222-222222222222";
pub const FIXTURE_BEARER_TOKEN: &str = "explorer-dev-fixture-token";

pub(crate) fn explorer_path_for_origin(origin: &str) -> &'static str {
    match origin.trim_end_matches('/') {
        "https://blackbox.softprobe.ai" | "https://blackbox-staging.softprobe.ai" => "/explorer",
        _ => "",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InviteEmailProvider {
    EmailEngine,
    Resend,
}

#[derive(Debug, Clone)]
pub struct ListenerRolesConfig {
    pub unified_addr: Option<SocketAddr>,
    pub thelake_addr: Option<SocketAddr>,
    pub blackbox_ui_addr: Option<SocketAddr>,
}

impl ListenerRolesConfig {
    pub fn from_env(default_port: u16) -> anyhow::Result<Self> {
        let parse_role =
            |name: &str, default: Option<SocketAddr>| -> anyhow::Result<Option<SocketAddr>> {
                let raw = std::env::var(name).unwrap_or_default();
                let trimmed = raw.trim();
                if trimmed.eq_ignore_ascii_case("off") || trimmed.eq_ignore_ascii_case("none") {
                    return Ok(None);
                }
                if trimmed.is_empty() {
                    return Ok(default);
                }
                let addr: SocketAddr = trimmed
                    .parse()
                    .map_err(|e| anyhow::anyhow!("invalid {name} `{trimmed}`: {e}"))?;
                Ok(Some(addr))
            };

        let unified_addr = parse_role(
            "SOFTPROBE_LISTEN_ADDR",
            Some(SocketAddr::from(([0, 0, 0, 0], default_port))),
        )?;
        let thelake_addr = parse_role("SOFTPROBE_THELAKE_LISTEN_ADDR", None)?;
        let blackbox_ui_addr = parse_role("SOFTPROBE_BLACKBOX_UI_LISTEN_ADDR", None)?;

        Ok(Self {
            unified_addr,
            thelake_addr,
            blackbox_ui_addr,
        })
    }
}

#[derive(Debug, Clone)]
pub struct GatewayConfig {
    pub auth_mode: ArexAuthMode,
    pub local_workspace_id: WorkspaceId,
    pub environment: String,
    pub workspace_db_schema: String,
    pub gateway_database_url: Option<String>,
    pub supabase_url: Option<String>,
    pub supabase_anon_key: Option<String>,
    pub supabase_service_role_key: Option<String>,
    pub supabase_jwt_secret: Option<String>,
    pub assertion_hmac_secret: String,
    pub ingestion_key_encryption_key: Option<String>,
    pub slack_token_encryption_key: Option<String>,
    pub eval_runner_hmac_secret: Option<String>,
    pub invite_email_provider: InviteEmailProvider,
    pub resend_api_key: Option<String>,
    pub resend_api_url: String,
    pub resend_from_email: String,
    pub emailengine_api_url: Option<String>,
    pub emailengine_api_token: Option<String>,
    pub emailengine_account_id: Option<String>,
    pub emailengine_from_email: Option<String>,
    pub explorer_public_url: Option<String>,
    pub slack_client_id: Option<String>,
    pub slack_client_secret: Option<String>,
    pub slack_oauth_redirect_url: Option<String>,
    pub slack_api_base: String,
    pub slack_bot_token: Option<String>,
    pub slack_channel_id: Option<String>,
    pub slack_team_id: Option<String>,
    pub thelake_metadata_schema: Option<String>,
    pub thelake_gcs_bucket: Option<String>,
    pub thelake_data_prefix: Option<String>,
    pub thelake_data_path: Option<String>,
    pub lisavm_base_url: Option<String>,
    pub lisavm_api_token: Option<String>,
    pub demo_workspace_id: WorkspaceId,
    pub demo_agent_ingestion_key: Option<String>,
    pub recording_ingest_token: Option<String>,
    pub recording_assertion_secret: Option<String>,
    pub recording_workspace_id: Option<WorkspaceId>,
    pub dev_fixtures: bool,
    pub policy_source_upload_dir: PathBuf,
}

impl GatewayConfig {
    pub fn from_env() -> anyhow::Result<Self> {
        let auth_mode = match optional_env("AUTH_MODE")
            .unwrap_or_else(|| "supabase".to_string())
            .to_ascii_lowercase()
            .as_str()
        {
            "local" => ArexAuthMode::Local,
            _ => ArexAuthMode::Supabase,
        };

        let raw_local = optional_env("LOCAL_WORKSPACE_ID")
            .unwrap_or_else(|| DEFAULT_LOCAL_WORKSPACE_UUID.to_string());
        let local_workspace_id = WorkspaceId::from_str(&raw_local)?;

        let environment = optional_env("ENVIRONMENT")
            .unwrap_or_else(|| "staging".to_string())
            .to_ascii_lowercase();
        let environment = if environment == "production" {
            "production".to_string()
        } else {
            "staging".to_string()
        };

        let workspace_db_schema = optional_env("WORKSPACE_DB_SCHEMA")
            .unwrap_or_else(|| format!("workspace_{environment}"));

        let gateway_database_url =
            optional_env("GATEWAY_DATABASE_URL").or_else(|| optional_env("DATABASE_URL"));

        let invite_email_provider = match optional_env("INVITE_EMAIL_PROVIDER")
            .unwrap_or_else(|| "emailengine".to_string())
            .to_ascii_lowercase()
            .as_str()
        {
            "resend" => InviteEmailProvider::Resend,
            _ => InviteEmailProvider::EmailEngine,
        };

        let demo_workspace_id = optional_env("DEMO_WORKSPACE_ID")
            .and_then(|v| WorkspaceId::from_str(&v).ok())
            .unwrap_or_else(|| {
                WorkspaceId::from_str(DEMO_DEFAULT_WORKSPACE_UUID)
                    .expect("valid default demo workspace UUID")
            });

        let policy_source_upload_dir = optional_env("POLICY_SOURCE_UPLOAD_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("softprobe-policy-uploads"));

        let dev_fixtures = optional_env("DEV_FIXTURES").as_deref() == Some("true");
        let assertion_hmac_secret = optional_env("ASSERTION_HMAC_SECRET").unwrap_or_else(|| {
            if auth_mode == ArexAuthMode::Local || dev_fixtures {
                DEV_ASSERTION_SECRET.to_string()
            } else {
                String::new()
            }
        });

        let recording_ingest_token = optional_env("SOFTPROBE_RECORDING_INGEST_TOKEN")
            .or_else(|| optional_env("SP_THELAKE_RECORDING_BEARER_TOKEN"))
            .or_else(|| optional_env("RECORDING_INGEST_TOKEN"));
        let recording_assertion_secret = optional_env("SOFTPROBE_RECORDING_ASSERTION_SECRET")
            .or_else(|| optional_env("RECORDING_ASSERTION_SECRET"))
            .or_else(|| optional_env("RECORDING_ASSERTION_HMAC_SECRET"));
        let recording_workspace_id = optional_env("SOFTPROBE_RECORDING_WORKSPACE_ID")
            .and_then(|v| WorkspaceId::from_str(&v).ok());

        Ok(Self {
            auth_mode,
            local_workspace_id,
            environment,
            workspace_db_schema,
            gateway_database_url,
            supabase_url: optional_env("SUPABASE_URL").map(|u| u.trim_end_matches('/').to_string()),
            supabase_anon_key: optional_env("SUPABASE_ANON_KEY"),
            supabase_service_role_key: optional_env("SUPABASE_SERVICE_ROLE_KEY"),
            supabase_jwt_secret: optional_env("SUPABASE_JWT_SECRET"),
            assertion_hmac_secret,
            ingestion_key_encryption_key: optional_env("INGESTION_KEY_ENCRYPTION_KEY"),
            slack_token_encryption_key: optional_env("SLACK_TOKEN_ENCRYPTION_KEY"),
            eval_runner_hmac_secret: optional_env("EVAL_RUNNER_HMAC_SECRET"),
            invite_email_provider,
            resend_api_key: optional_env("RESEND_API_KEY"),
            resend_api_url: optional_env("RESEND_API_URL")
                .unwrap_or_else(|| "https://api.resend.com".to_string())
                .trim_end_matches('/')
                .to_string(),
            resend_from_email: optional_env("RESEND_FROM_EMAIL")
                .unwrap_or_else(|| "Softprobe <noreply@softprobe.ai>".to_string()),
            emailengine_api_url: optional_env("EMAILENGINE_API_URL")
                .map(|u| u.trim_end_matches('/').to_string()),
            emailengine_api_token: optional_env("EMAILENGINE_API_TOKEN"),
            emailengine_account_id: optional_env("EMAILENGINE_ACCOUNT_ID"),
            emailengine_from_email: optional_env("EMAILENGINE_FROM_EMAIL"),
            explorer_public_url: optional_env("EXPLORER_PUBLIC_URL")
                .map(|u| u.trim_end_matches('/').to_string()),
            slack_client_id: optional_env("SLACK_CLIENT_ID"),
            slack_client_secret: optional_env("SLACK_CLIENT_SECRET"),
            slack_oauth_redirect_url: optional_env("SLACK_OAUTH_REDIRECT_URL"),
            slack_api_base: "https://slack.com".to_string(),
            slack_bot_token: optional_env("SLACK_BOT_TOKEN"),
            slack_channel_id: optional_env("SLACK_CHANNEL_ID"),
            slack_team_id: optional_env("SLACK_TEAM_ID"),
            thelake_metadata_schema: optional_env("THELAKE_METADATA_SCHEMA"),
            thelake_gcs_bucket: optional_env("THELAKE_GCS_BUCKET"),
            thelake_data_prefix: optional_env("THELAKE_DATA_PREFIX"),
            thelake_data_path: optional_env("THELAKE_DATA_PATH"),
            lisavm_base_url: optional_env("LISAVM_BASE_URL")
                .map(|u| u.trim_end_matches('/').to_string()),
            lisavm_api_token: optional_env("LISAVM_API_TOKEN"),
            demo_workspace_id,
            demo_agent_ingestion_key: optional_env("DEMO_AGENT_INGESTION_KEY"),
            recording_ingest_token,
            recording_assertion_secret,
            recording_workspace_id,
            dev_fixtures,
            policy_source_upload_dir,
        })
    }

    pub fn local_default(local_workspace_id: WorkspaceId) -> Self {
        Self {
            auth_mode: ArexAuthMode::Local,
            local_workspace_id,
            environment: "staging".to_string(),
            workspace_db_schema: "workspace_staging".to_string(),
            gateway_database_url: None,
            supabase_url: None,
            supabase_anon_key: None,
            supabase_service_role_key: None,
            supabase_jwt_secret: None,
            assertion_hmac_secret: DEV_ASSERTION_SECRET.to_string(),
            ingestion_key_encryption_key: None,
            slack_token_encryption_key: None,
            eval_runner_hmac_secret: None,
            invite_email_provider: InviteEmailProvider::EmailEngine,
            resend_api_key: None,
            resend_api_url: "https://api.resend.com".to_string(),
            resend_from_email: "Softprobe <noreply@softprobe.ai>".to_string(),
            emailengine_api_url: None,
            emailengine_api_token: None,
            emailengine_account_id: None,
            emailengine_from_email: None,
            explorer_public_url: None,
            slack_client_id: None,
            slack_client_secret: None,
            slack_oauth_redirect_url: None,
            slack_api_base: "https://slack.com".to_string(),
            slack_bot_token: None,
            slack_channel_id: None,
            slack_team_id: None,
            thelake_metadata_schema: None,
            thelake_gcs_bucket: None,
            thelake_data_prefix: None,
            thelake_data_path: None,
            lisavm_base_url: None,
            lisavm_api_token: None,
            demo_workspace_id: WorkspaceId::from_str(DEMO_DEFAULT_WORKSPACE_UUID)
                .expect("valid default demo workspace UUID"),
            demo_agent_ingestion_key: None,
            recording_ingest_token: None,
            recording_assertion_secret: None,
            recording_workspace_id: None,
            dev_fixtures: false,
            policy_source_upload_dir: std::env::temp_dir().join("softprobe-policy-uploads"),
        }
    }

    pub fn ingestion_key_encryption_secret(&self) -> anyhow::Result<&str> {
        if let Some(v) = self.ingestion_key_encryption_key.as_deref() {
            return Ok(v);
        }
        if let Some(v) = self.slack_token_encryption_key.as_deref() {
            return Ok(v);
        }
        if !self.assertion_hmac_secret.is_empty()
            && (self.dev_fixtures
                || self.auth_mode == ArexAuthMode::Local
                || self.assertion_hmac_secret != DEV_ASSERTION_SECRET)
        {
            return Ok(&self.assertion_hmac_secret);
        }
        if self.dev_fixtures || self.auth_mode == ArexAuthMode::Local {
            return Ok(DEV_ASSERTION_SECRET);
        }
        anyhow::bail!("INGESTION_KEY_ENCRYPTION_KEY is not configured")
    }

    pub fn warehouse_storage_hints(&self) -> anyhow::Result<Option<(String, String)>> {
        let has_any = self.thelake_metadata_schema.is_some()
            || self.thelake_data_path.is_some()
            || self.thelake_gcs_bucket.is_some()
            || self.thelake_data_prefix.is_some();
        if !has_any {
            return Ok(None);
        }
        let schema = self
            .thelake_metadata_schema
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                anyhow::anyhow!("THELAKE_METADATA_SCHEMA is required with storage hints")
            })?;
        let data_path = if let Some(path) = self
            .thelake_data_path
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            path.to_string()
        } else {
            let bucket = self
                .thelake_gcs_bucket
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "THELAKE_METADATA_SCHEMA and either THELAKE_DATA_PATH or both THELAKE_GCS_BUCKET and THELAKE_DATA_PREFIX are required"
                    )
                })?;
            let prefix = self
                .thelake_data_prefix
                .as_deref()
                .unwrap_or("")
                .trim_matches('/');
            if prefix.is_empty() {
                anyhow::bail!(
                    "THELAKE_METADATA_SCHEMA and either THELAKE_DATA_PATH or both THELAKE_GCS_BUCKET and THELAKE_DATA_PREFIX are required"
                );
            }
            format!("gs://{bucket}/{prefix}/")
        };
        Ok(Some((schema.to_string(), data_path)))
    }
}

/// Shared state backing Explorer's auth, control plane, Admin APIs, and Blackbox MCP in `softprobe-server`.
#[derive(Clone)]
pub struct GatewayState {
    pub config: GatewayConfig,
    pub repo: Option<GatewayRepository>,
    pub jwks_cache: JwksCache,
    pub http_client: reqwest::Client,
    pub supabase_user_cache: Arc<RwLock<std::collections::HashMap<String, CachedSupabaseUser>>>,
    pub ops_memory: Arc<RwLock<crate::gateway::ops::OpsMemoryStore>>,
    pub consumed_oauth_jtis: Arc<DashMap<String, i64>>,
}

#[derive(Debug, Clone)]
pub struct CachedSupabaseUser {
    pub id: String,
    pub email: Option<String>,
    pub expires_at: std::time::Instant,
}

impl GatewayState {
    pub fn new(config: GatewayConfig, http_client: reqwest::Client) -> Self {
        Self {
            config,
            repo: None,
            jwks_cache: JwksCache::new(http_client.clone(), std::time::Duration::from_secs(300)),
            http_client,
            supabase_user_cache: Arc::new(RwLock::new(std::collections::HashMap::new())),
            ops_memory: Arc::new(RwLock::new(crate::gateway::ops::OpsMemoryStore::seeded())),
            consumed_oauth_jtis: Arc::new(DashMap::new()),
        }
    }

    pub fn with_repo(mut self, repo: GatewayRepository) -> Self {
        self.repo = Some(repo);
        self
    }
}

pub(crate) fn optional_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warehouse_storage_hints_build_gcs_uri_when_bucket_and_prefix_set() {
        let mut cfg = GatewayConfig::local_default(
            WorkspaceId::from_str(DEFAULT_LOCAL_WORKSPACE_UUID).expect("uuid"),
        );
        assert_eq!(cfg.warehouse_storage_hints().expect("none"), None);
        cfg.thelake_metadata_schema = Some("ducklake_staging".to_string());
        cfg.thelake_gcs_bucket = Some("sp-bucket".to_string());
        cfg.thelake_data_prefix = Some("/staging/data/".to_string());
        assert_eq!(
            cfg.warehouse_storage_hints().expect("hints"),
            Some((
                "ducklake_staging".to_string(),
                "gs://sp-bucket/staging/data/".to_string()
            ))
        );
    }
}

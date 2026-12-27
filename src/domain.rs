//! Domain types for Arex test case management, mock stubs, replay plans, and diff results.

use crate::payload_resolver::HttpPayloadCaptureMeta;
use chrono::{DateTime, Utc};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt;
use std::net::IpAddr;
use std::str::FromStr;
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum DomainValidationError {
    #[error("workspace_id must be a valid UUID")]
    InvalidWorkspaceId,
    #[error("{field} must not be empty")]
    EmptyField { field: &'static str },
    #[error("{field} exceeds maximum length of {max} bytes")]
    TooLong { field: &'static str, max: usize },
    #[error("invalid enum variant `{value}` for {field}")]
    InvalidVariant { field: &'static str, value: String },
}

/// Canonical tenant boundary shared with Blackbox and Explorer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct WorkspaceId(Uuid);

impl WorkspaceId {
    pub fn from_uuid(id: Uuid) -> Self {
        Self(id)
    }

    pub fn as_uuid(&self) -> Uuid {
        self.0
    }
}

impl fmt::Display for WorkspaceId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

impl FromStr for WorkspaceId {
    type Err = DomainValidationError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        let parsed =
            Uuid::parse_str(raw.trim()).map_err(|_| DomainValidationError::InvalidWorkspaceId)?;
        Ok(Self(parsed))
    }
}

/// Validated OpenTelemetry `service.name` replacing legacy `app_id`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(try_from = "String", into = "String")]
pub struct ServiceName(String);

impl ServiceName {
    pub const MAX_LEN: usize = 255;

    pub fn parse(raw: impl AsRef<str>) -> Result<Self, DomainValidationError> {
        let trimmed = raw.as_ref().trim();
        if trimmed.is_empty() {
            return Err(DomainValidationError::EmptyField {
                field: "service_name",
            });
        }
        if trimmed.len() > Self::MAX_LEN {
            return Err(DomainValidationError::TooLong {
                field: "service_name",
                max: Self::MAX_LEN,
            });
        }
        Ok(Self(trimmed.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for ServiceName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl TryFrom<String> for ServiceName {
    type Error = DomainValidationError;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(value)
    }
}

impl From<ServiceName> for String {
    fn from(value: ServiceName) -> Self {
        value.0
    }
}

pub fn validate_record_id(
    field: &'static str,
    raw: &str,
    max: usize,
) -> Result<String, DomainValidationError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(DomainValidationError::EmptyField { field });
    }
    if trimmed.len() > max {
        return Err(DomainValidationError::TooLong { field, max });
    }
    Ok(trimmed.to_string())
}

fn strip_trailing_dns_dots(host: &str) -> &str {
    host.trim_matches(['[', ']']).trim_end_matches('.')
}

fn canonicalize_ip(raw_ip: IpAddr) -> IpAddr {
    match raw_ip {
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return IpAddr::V4(v4);
            }
            let segs = v6.segments();
            // Canonicalize deprecated IPv4-compatible `::a.b.c.d` (`::/96` excluding `::` and `::1`).
            if segs[..6] == [0; 6] && !v6.is_loopback() && !v6.is_unspecified() {
                return IpAddr::V4(std::net::Ipv4Addr::from(
                    ((segs[6] as u32) << 16) | (segs[7] as u32),
                ));
            }
            // Canonicalize NAT64 well-known prefix `64:ff9b::a.b.c.d`.
            if segs[0] == 0x0064 && segs[1] == 0x0ff9b && segs[2..6] == [0; 4] {
                return IpAddr::V4(std::net::Ipv4Addr::from(
                    ((segs[6] as u32) << 16) | (segs[7] as u32),
                ));
            }
            IpAddr::V6(v6)
        }
        IpAddr::V4(v4) => IpAddr::V4(v4),
    }
}

pub fn check_target_ip_allowed(raw_ip: IpAddr, allow_private_targets: bool) -> Result<(), String> {
    let ip = canonicalize_ip(raw_ip);
    if ip == IpAddr::V4(std::net::Ipv4Addr::new(169, 254, 169, 254)) {
        return Err("target_endpoint host is forbidden".to_string());
    }
    let always_forbidden = match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_link_local()
                || v4.is_unspecified()
                || o[0] == 0
                || v4.is_multicast()
                || v4.is_broadcast()
        }
        IpAddr::V6(v6) => {
            let seg0 = v6.segments()[0];
            v6.is_unicast_link_local()
                || (seg0 & 0xffc0) == 0xfe80
                || v6.is_unspecified()
                || v6.is_multicast()
        }
    };
    if always_forbidden {
        return Err("target_endpoint link-local or unspecified IP is forbidden".to_string());
    }
    if !allow_private_targets {
        let is_private_or_reserved = match ip {
            IpAddr::V4(v4) => {
                let o = v4.octets();
                let is_cgnat = o[0] == 100 && (o[1] & 0b1100_0000) == 64;
                let is_benchmarking = o[0] == 198 && (o[1] & 0xfe) == 18;
                let is_reserved_high = o[0] >= 240;
                v4.is_loopback()
                    || v4.is_private()
                    || is_cgnat
                    || is_benchmarking
                    || is_reserved_high
            }
            IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                let is_site_local = (seg0 & 0xffc0) == 0xfec0;
                v6.is_loopback() || v6.is_unique_local() || is_site_local
            }
        };
        if is_private_or_reserved {
            return Err(
                "target_endpoint private, loopback, or reserved IP is forbidden in cloud mode"
                    .to_string(),
            );
        }
    }
    Ok(())
}

pub fn validate_resolved_target_addrs(
    host: &str,
    addrs: &[std::net::SocketAddr],
    allow_private_targets: bool,
) -> Result<(), String> {
    if addrs.is_empty() {
        return Err(format!(
            "target_endpoint host `{host}` resolved to no IP addresses"
        ));
    }
    for addr in addrs {
        check_target_ip_allowed(addr.ip(), allow_private_targets)?;
    }
    Ok(())
}

pub fn validate_target_endpoint(raw: &str, allow_private_targets: bool) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("target_endpoint must not be empty".to_string());
    }
    if trimmed.len() > 2048 {
        return Err("target_endpoint exceeds 2048 bytes".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("invalid target_endpoint URL: {e}"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("target_endpoint scheme must be http or https".to_string());
    }
    let Some(host) = parsed.host_str() else {
        return Err("target_endpoint must include a host".to_string());
    };
    let lower_host = strip_trailing_dns_dots(host).to_ascii_lowercase();
    if lower_host.is_empty()
        || lower_host == "metadata.google.internal"
        || lower_host.ends_with(".metadata.google.internal")
        || lower_host == "metadata"
        || lower_host == "instance-data"
        || lower_host == "169.254.169.254"
    {
        return Err("target_endpoint host is forbidden".to_string());
    }
    if let Ok(raw_ip) = lower_host.parse::<IpAddr>() {
        check_target_ip_allowed(raw_ip, allow_private_targets)?;
    } else if !allow_private_targets
        && (lower_host == "localhost"
            || lower_host.ends_with(".localhost")
            || lower_host.ends_with(".internal")
            || lower_host.ends_with(".local"))
    {
        return Err("target_endpoint local hostname is forbidden in cloud mode".to_string());
    }
    Ok(trimmed.to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TestCaseSource {
    Pinned,
    Synthetic,
}

impl TestCaseSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pinned => "pinned",
            Self::Synthetic => "synthetic",
        }
    }
}

impl FromStr for TestCaseSource {
    type Err = DomainValidationError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim() {
            "pinned" => Ok(Self::Pinned),
            "synthetic" => Ok(Self::Synthetic),
            other => Err(DomainValidationError::InvalidVariant {
                field: "source",
                value: other.to_string(),
            }),
        }
    }
}

fn deserialize_null_btreemap<'de, D>(deserializer: D) -> Result<BTreeMap<String, Value>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Option::<BTreeMap<String, Value>>::deserialize(deserializer)?.unwrap_or_default())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TargetPayload {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    #[serde(
        default,
        deserialize_with = "deserialize_null_btreemap",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    pub attributes: BTreeMap<String, Value>,
    #[serde(rename = "type", default, skip_serializing_if = "Option::is_none")]
    pub payload_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentEntry {
    pub category: String,
    pub request_type: Option<String>,
    #[serde(default)]
    pub attributes: BTreeMap<String, String>,
}

impl AgentEntry {
    pub fn from_target(category: &str, target: &TargetPayload) -> Self {
        Self {
            category: category.to_owned(),
            request_type: target.payload_type.clone(),
            attributes: target
                .attributes
                .iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        v.as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| v.to_string()),
                    )
                })
                .collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryCapture {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentEntry>,
    pub method: String,
    pub path: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub request_body: Option<String>,
    #[serde(default = "default_ok_status")]
    pub recorded_status: u16,
    #[serde(default)]
    pub recorded_headers: BTreeMap<String, String>,
    #[serde(default)]
    pub recorded_body: Option<String>,
    #[serde(default)]
    pub segment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_capture: Option<HttpPayloadCaptureMeta>,
}

fn default_ok_status() -> u16 {
    200
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MockStub {
    pub id: String,
    pub category: String,
    pub operation_name: String,
    #[serde(default)]
    pub sequence: u32,
    #[serde(default)]
    pub target_request: TargetPayload,
    #[serde(default)]
    pub target_response: TargetPayload,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload_capture: Option<HttpPayloadCaptureMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnrecordedDependencyDetail {
    pub category: String,
    pub operation_name: String,
    pub sequence: u32,
    #[serde(default)]
    pub target_request: TargetPayload,
}

impl UnrecordedDependencyDetail {
    pub fn key(&self) -> String {
        format!("{}:{}", self.category, self.operation_name)
    }

    pub fn to_stub_template(&self) -> MockStub {
        MockStub {
            id: format!("stub-missing-{}", self.sequence.max(1)),
            category: self.category.clone(),
            operation_name: self.operation_name.clone(),
            sequence: self.sequence,
            target_request: self.target_request.clone(),
            target_response: TargetPayload {
                body: Some(String::new()),
                attributes: BTreeMap::new(),
                payload_type: Some("java.lang.String".to_string()),
            },
            payload_capture: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCasePayload {
    pub entry: EntryCapture,
    #[serde(default)]
    pub mocks: Vec<MockStub>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestCase {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub service_name: ServiceName,
    pub operation_name: Option<String>,
    pub title: String,
    pub description: String,
    pub labels: Vec<String>,
    pub suite_name: Option<String>,
    pub source: TestCaseSource,
    pub source_trace_id: Option<String>,
    pub source_session_id: Option<String>,
    pub environment: Option<i32>,
    pub version: Option<String>,
    pub payload: TestCasePayload,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default)]
pub struct TestCaseFilter {
    pub service_name: Option<ServiceName>,
    pub suite_name: Option<String>,
    pub operation_name: Option<String>,
    pub source: Option<TestCaseSource>,
    pub source_trace_id: Option<String>,
    pub labels: Vec<String>,
    pub query: Option<String>,
    pub limit: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplayPlanStatus {
    Pending,
    Running,
    Completed,
    Failed,
    Stopped,
}

impl ReplayPlanStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }
}

impl FromStr for ReplayPlanStatus {
    type Err = DomainValidationError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim() {
            "pending" => Ok(Self::Pending),
            "running" => Ok(Self::Running),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "stopped" => Ok(Self::Stopped),
            other => Err(DomainValidationError::InvalidVariant {
                field: "replay_plan.status",
                value: other.to_string(),
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ReplayPlanConfig {
    #[serde(default)]
    pub plan_name: Option<String>,
    #[serde(default)]
    pub case_ids: Vec<String>,
    #[serde(default)]
    pub suite_name: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default = "default_concurrency")]
    pub concurrency: usize,
    #[serde(default)]
    pub ignore_dependencies: bool,
    #[serde(flatten)]
    pub mock_settings: crate::mocker::MockSettings,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub case_operation_ids: BTreeMap<String, String>,
}

fn default_concurrency() -> usize {
    4
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayPlan {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub service_name: ServiceName,
    pub status: ReplayPlanStatus,
    pub target_endpoint: String,
    pub config: ReplayPlanConfig,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplayItemStatus {
    Pending,
    Running,
    Passed,
    DiffFailed,
    Error,
}

impl ReplayItemStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Passed => "passed",
            Self::DiffFailed => "diff_failed",
            Self::Error => "error",
        }
    }
}

impl FromStr for ReplayItemStatus {
    type Err = DomainValidationError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim() {
            "pending" => Ok(Self::Pending),
            "running" => Ok(Self::Running),
            "passed" => Ok(Self::Passed),
            "diff_failed" => Ok(Self::DiffFailed),
            "error" => Ok(Self::Error),
            other => Err(DomainValidationError::InvalidVariant {
                field: "replay_plan_item.status",
                value: other.to_string(),
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayPlanItem {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub plan_id: String,
    pub case_id: String,
    pub status: ReplayItemStatus,
    pub replay_trace_id: Option<String>,
    pub error_message: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffStatus {
    Match,
    Mismatch,
    Error,
}

impl DiffStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Match => "match",
            Self::Mismatch => "mismatch",
            Self::Error => "error",
        }
    }
}

impl FromStr for DiffStatus {
    type Err = DomainValidationError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim() {
            "match" => Ok(Self::Match),
            "mismatch" => Ok(Self::Mismatch),
            "error" => Ok(Self::Error),
            other => Err(DomainValidationError::InvalidVariant {
                field: "compare_result.diff_status",
                value: other.to_string(),
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiffKind {
    StatusMismatch,
    MissingField,
    ExtraField,
    ValueMismatch,
    TypeMismatch,
    UnrecordedDependency,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FieldDiff {
    pub path: String,
    pub kind: DiffKind,
    pub expected: Value,
    pub actual: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompareResult {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub plan_id: String,
    pub item_id: String,
    pub case_id: String,
    pub diff_status: DiffStatus,
    pub diffs: Vec<FieldDiff>,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyKind {
    IgnoreRule,
    TimeTolerance,
    MockRule,
    RecordingFallback,
}

impl PolicyKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::IgnoreRule => "ignore_rule",
            Self::TimeTolerance => "time_tolerance",
            Self::MockRule => "mock_rule",
            Self::RecordingFallback => "recording_fallback",
        }
    }
}

impl FromStr for PolicyKind {
    type Err = DomainValidationError;

    fn from_str(raw: &str) -> Result<Self, Self::Err> {
        match raw.trim() {
            "ignore_rule" => Ok(Self::IgnoreRule),
            "time_tolerance" => Ok(Self::TimeTolerance),
            "mock_rule" => Ok(Self::MockRule),
            "recording_fallback" => Ok(Self::RecordingFallback),
            other => Err(DomainValidationError::InvalidVariant {
                field: "replay_policy.kind",
                value: other.to_string(),
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayPolicy {
    pub workspace_id: WorkspaceId,
    pub id: String,
    pub service_name: ServiceName,
    pub kind: PolicyKind,
    pub operation_name: Option<String>,
    pub payload: Value,
    pub updated_at: DateTime<Utc>,
}

#[cfg(test)]
mod tests {
    use super::{validate_resolved_target_addrs, validate_target_endpoint};
    use std::net::{IpAddr, Ipv4Addr, SocketAddr};

    #[test]
    fn validate_target_endpoint_blocks_ipv4_mapped_ipv6_ssrf_literals() {
        assert!(validate_target_endpoint("http://[::ffff:169.254.169.254]/latest", false).is_err());
        assert!(validate_target_endpoint("http://[::ffff:169.254.169.254]/latest", true).is_err());
        assert!(validate_target_endpoint("http://[::169.254.169.254]/latest", false).is_err());
        assert!(
            validate_target_endpoint("http://[64:ff9b::169.254.169.254]/latest", true).is_err()
        );
        assert!(validate_target_endpoint("http://[64:ff9b::10.0.0.5]:8080/api", false).is_err());
        assert!(validate_target_endpoint("http://[::ffff:127.0.0.1]:8091/health", false).is_err());
        assert!(validate_target_endpoint("http://[::ffff:10.0.0.5]:8080/api", false).is_err());
        assert!(validate_target_endpoint("http://localhost.:8080/api", false).is_err());
        assert!(validate_target_endpoint("http://100.64.0.1:8080/api", false).is_err());
        assert!(validate_target_endpoint("http://198.18.0.1:8080/api", false).is_err());
        assert!(validate_target_endpoint("http://0.1.2.3:8080/api", false).is_err());
        assert!(validate_target_endpoint("http://255.255.255.255:8080/api", true).is_err());
        assert!(validate_target_endpoint("http://[fd00:ec2::254]/latest", false).is_err());
        assert!(validate_target_endpoint("http://[::ffff:127.0.0.1]:8091/health", true).is_ok());
        assert!(validate_target_endpoint("https://spair.softprobe.ai/v1", false).is_ok());

        let priv_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 8)), 80);
        let pub_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)), 443);
        assert!(validate_resolved_target_addrs("evil.example", &[priv_addr], false).is_err());
        assert!(
            validate_resolved_target_addrs("evil.example", &[pub_addr, priv_addr], false).is_err()
        );
        assert!(validate_resolved_target_addrs("example.com", &[pub_addr], false).is_ok());
    }
}

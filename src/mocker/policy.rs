use super::{lookup_mock_category, PolicyKind, ReplayPolicy, ServiceName, SpMocker, WorkspaceId};
use crate::repo::ArexRepository;
use anyhow::{bail, ensure, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};

/// Plan configuration persisted alongside the selected cases. Pinned application rules
/// are replaced on admission, never taken from a caller's request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MockSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    mock_policy: Option<Scope>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    action_mock_policies: BTreeMap<String, Scope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pinned_mock_policy: Option<Application>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sandbox_spec: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sandbox_launch: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    full_link_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    full_link_downstream_targets: Option<BTreeMap<String, Vec<String>>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Scope {
    mock_by_default: Option<bool>,
    operations: Operations,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Operations {
    force_mock: Vec<String>,
    skip_mock: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Application {
    rules: Scope,
    skip_operations: Vec<String>,
}

impl MockSettings {
    pub(crate) fn has_actions(&self) -> bool {
        !self.action_mock_policies.is_empty()
    }
    pub fn from_spec(spec: &Value) -> Result<Self> {
        let scope = Scope::read(spec)?;
        scope.validate()?;
        Ok(Self {
            mock_policy: Some(scope),
            ..Self::default()
        })
    }

    pub fn validate<'a>(
        &self,
        force_real: bool,
        actions: impl Iterator<Item = &'a str>,
    ) -> Result<()> {
        ensure!(
            self.pinned_mock_policy.is_none(),
            "pinnedMockPolicy is server-managed"
        );
        let has_overrides = self.mock_policy.is_some() || !self.action_mock_policies.is_empty();
        let strict = self.sandbox_spec.is_some() || self.sandbox_launch.is_some();
        let full = self.full_link_run_id.is_some() || self.full_link_downstream_targets.is_some();
        ensure!(
            !(force_real && (has_overrides || strict || full)),
            "Force Real cannot include mock overrides, sandbox or full-link routing"
        );
        ensure!(
            !((strict || full) && has_overrides),
            "Strict replay cannot override mock policy"
        );
        ensure!(
            !(strict && full),
            "Sandbox and full-link routing are mutually exclusive"
        );
        ensure!(
            self.sandbox_launch.is_none(),
            "Sandbox launch requires a sandbox controller"
        );
        if let Some(sandbox) = &self.sandbox_spec {
            ensure!(
                sandbox
                    .get("sandboxId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.trim().is_empty()),
                "Missing sandboxId"
            );
        }
        if full {
            ensure!(
                self.full_link_run_id
                    .as_deref()
                    .is_some_and(|id| !id.trim().is_empty()),
                "Missing fullLinkRunId"
            );
            ensure!(
                self.full_link_downstream_targets
                    .as_ref()
                    .is_none_or(|targets| targets.is_empty()),
                "A multi-service replay requires a full-link router"
            );
        }
        if let Some(plan) = &self.mock_policy {
            plan.validate()?;
        }
        let selected: HashSet<_> = actions.collect();
        for (id, policy) in &self.action_mock_policies {
            ensure!(
                !id.trim().is_empty() && selected.contains(id.as_str()),
                "Unselected operationId: {id}"
            );
            policy.validate()?;
        }
        Ok(())
    }

    pub async fn pin(
        &mut self,
        repo: &ArexRepository,
        workspace: WorkspaceId,
        service: &ServiceName,
    ) -> Result<()> {
        let policies = repo
            .list_replay_policies(workspace, Some(service), None)
            .await?;
        let mut app = Application::from_policies(&policies)?;
        let mut saved = repo
            .list_control_configs(workspace, "mock_policy", None)
            .await?;
        saved.sort_by_key(|rec| {
            rec.payload
                .get("priority")
                .and_then(Value::as_i64)
                .unwrap_or_default()
        });
        for rec in saved {
            if rec.payload.get("enabled") == Some(&Value::Bool(false))
                || !crate::policy_api::policy_matches_app_selector(
                    &rec.payload,
                    rec.service_name.as_deref(),
                    service.as_str(),
                )
            {
                continue;
            }
            let spec = rec.payload.get("spec").unwrap_or(&rec.payload);
            app.rules.merge(Scope::read(spec)?);
        }
        self.pinned_mock_policy = Some(app);
        Ok(())
    }

    pub(crate) fn pin_local(&mut self, policies: &[ReplayPolicy]) -> Result<()> {
        self.pinned_mock_policy = Some(Application::from_policies(policies)?);
        Ok(())
    }

    pub(super) fn bind(
        &self,
        operation_id: &str,
        force_real: bool,
        policies: &[ReplayPolicy],
    ) -> Result<BoundPolicy> {
        if self.sandbox_spec.is_some() || self.full_link_run_id.is_some() {
            return Ok(BoundPolicy::default());
        }
        let app = match &self.pinned_mock_policy {
            Some(pinned) => pinned.clone(),
            None => Application::from_policies(policies)?,
        };
        let scopes = [
            self.action_mock_policies.get(operation_id),
            self.mock_policy.as_ref(),
            Some(&app.rules),
        ]
        .into_iter()
        .flatten()
        .map(CompiledScope::new)
        .collect::<Result<_>>()?;
        Ok(BoundPolicy {
            scopes,
            force_real,
            skip_operations: app.skip_operations,
        })
    }
}

impl Application {
    fn from_policies(policies: &[ReplayPolicy]) -> Result<Self> {
        let mut app = Self::default();
        for policy in policies {
            match policy.kind {
                PolicyKind::MockRule => {
                    let spec = policy.payload.get("spec").unwrap_or(&policy.payload);
                    app.rules.merge(Scope::read(spec)?);
                    if let Some(ops) = spec.get("skipOperations").and_then(Value::as_array) {
                        app.skip_operations
                            .extend(ops.iter().filter_map(Value::as_str).map(str::to_owned));
                    }
                }
                PolicyKind::RecordingFallback => {
                    app.skip_operations.extend(policy.operation_name.clone())
                }
                _ => {}
            }
        }
        Ok(app)
    }
}

impl Scope {
    fn read(spec: &Value) -> Result<Self> {
        let mock_by_default = spec
            .get("mockByDefault")
            .or_else(|| spec.get("mustMock"))
            .map(|flag| serde_json::from_value(flag.clone()))
            .transpose()?;
        let operations = spec
            .get("operations")
            .map(|ops| serde_json::from_value(ops.clone()))
            .transpose()?
            .unwrap_or_default();
        Ok(Self {
            mock_by_default,
            operations,
        })
    }

    fn merge(&mut self, other: Self) {
        self.mock_by_default = other.mock_by_default.or(self.mock_by_default);
        self.operations
            .force_mock
            .extend(other.operations.force_mock);
        self.operations.skip_mock.extend(other.operations.skip_mock);
    }

    fn validate(&self) -> Result<()> {
        for skip in &self.operations.skip_mock {
            ensure!(
                !self.operations.force_mock.contains(skip),
                "Conflicting forceMock and skipMock: {skip}"
            );
            let category = skip.split(':').next().unwrap_or_default();
            ensure!(
                !never_released(category)
                    && !lookup_mock_category(category).is_some_and(|c| c.entry_point),
                "Cannot skip {category}"
            );
        }
        CompiledScope::new(self)?;
        Ok(())
    }
}

#[derive(Debug, Clone)]
struct Rule {
    category: String,
    glob: String,
    pattern: Regex,
    sql: bool,
}

impl Rule {
    fn compile(rule: &str) -> Result<Self> {
        let Some((category, glob)) = rule.split_once(':') else {
            bail!("Expected Category:operation pattern")
        };
        ensure!(
            !category.trim().is_empty()
                && !glob.trim().is_empty()
                && category.chars().all(|c| c.is_ascii_alphanumeric()),
            "Invalid mock rule: {rule}"
        );
        let sql = category == "Database" && glob.starts_with("sql=");
        let source = if sql {
            let text = normalize_sql(&glob[4..]);
            ensure!(!text.is_empty(), "Empty SQL rule");
            regex::escape(&text).replace(r"\*", ".*")
        } else if glob == "*" {
            ".*".to_string()
        } else {
            regex::escape(glob)
                .replace(r"\*\*", ".*")
                .replace(r"\*", "[^/]*")
                .replace(r"\?", ".")
        };
        Ok(Self {
            category: category.to_owned(),
            glob: glob.to_owned(),
            sql,
            pattern: Regex::new(&format!("^{source}$"))?,
        })
    }

    fn matches(&self, category: &str, operation: &str, sql: Option<&str>) -> bool {
        self.category == category
            && if self.sql {
                sql.is_some_and(|text| self.pattern.is_match(&normalize_sql(text)))
            } else {
                self.pattern.is_match(operation)
            }
    }
}

fn normalize_sql(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[derive(Debug, Clone, Default)]
struct CompiledScope {
    intercept: Option<bool>,
    force: Vec<Rule>,
    skip: Vec<Rule>,
}

impl CompiledScope {
    fn new(scope: &Scope) -> Result<Self> {
        let compile = |rules: &[String]| {
            rules
                .iter()
                .map(|rule| Rule::compile(rule))
                .collect::<Result<_>>()
        };
        Ok(Self {
            intercept: scope.mock_by_default,
            force: compile(&scope.operations.force_mock)?,
            skip: compile(&scope.operations.skip_mock)?,
        })
    }
}

fn never_released(category: &str) -> bool {
    matches!(category, "HsbConsumer" | "AmesbConsumer")
}

fn protected_prefix(category: &str, operation: &str) -> Option<&'static str> {
    let prefixes: &[&str] = match category {
        "HttpClient" => &[
            "Sftp.",
            "Ftp.",
            "Icap.",
            "Um.",
            "Iobs.",
            "ImClient.",
            "PafaEjb.",
        ],
        "DynamicClass" => &["UMQ.", "Sequence."],
        "Caffeine" => &["Pisces.", "Ubb.", "VehicleCache."],
        "QMessageProducer" => &["Mail."],
        _ => &[],
    };
    prefixes.iter().copied().find(|p| operation.starts_with(p))
}

#[derive(Debug, Clone, Default)]
pub(super) struct BoundPolicy {
    scopes: Vec<CompiledScope>,
    force_real: bool,
    skip_operations: Vec<String>,
}

impl BoundPolicy {
    pub(super) fn intercept(&self, request: &SpMocker) -> bool {
        self.decide(
            &request.category_type.name,
            &request.operation_name,
            request.target_request.body.as_deref(),
        )
    }

    fn decide(&self, category: &str, operation: &str, sql: Option<&str>) -> bool {
        if never_released(category) {
            return true;
        }
        if self.force_real {
            return false;
        }
        let prefix = protected_prefix(category, operation);
        let protected = prefix.is_some()
            || matches!(
                category,
                "QMessageProducer" | "IbmMQ" | "Seata" | "HsmClient" | "Sftp"
            );
        for scope in &self.scopes {
            if scope
                .force
                .iter()
                .any(|r| r.matches(category, operation, sql))
            {
                return true;
            }
            if scope.skip.iter().any(|r| {
                prefix.is_none_or(|p| r.glob.starts_with(p)) && r.matches(category, operation, sql)
            }) {
                return false;
            }
            if let Some(intercept) = scope.intercept {
                return intercept || protected;
            }
        }
        protected
            || !self
                .skip_operations
                .iter()
                .any(|op| op == "*" || op == operation)
    }
}

pub fn should_intercept_live(category: &str, operation: &str, targeted: bool) -> bool {
    static LIVE: std::sync::LazyLock<BoundPolicy> = std::sync::LazyLock::new(|| BoundPolicy {
        scopes: vec![CompiledScope {
            intercept: Some(false),
            ..Default::default()
        }],
        ..Default::default()
    });
    targeted || LIVE.decide(category, operation, None)
}

//! Java MqReplayPullService wire protocol. A command belongs to exactly one running plan item.
use crate::auth::ReplayCaller;
use crate::domain::{ReplayPlan, TestCase, WorkspaceId};
use crate::envelope::{common_err, common_ok};
use crate::routes::ArexState;
use axum::{extract::State, response::Response, Json};
use chrono::Utc;
use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, sync::Arc, time::Duration};
use tokio::sync::oneshot;
use uuid::Uuid;

// The first pickup can require a full 60-second heartbeat interval.
const PICKUP: Duration = Duration::from_secs(90);
const EXECUTION: Duration = Duration::from_secs(30);

pub(crate) fn target(endpoint: &str) -> Option<&str> {
    let (scheme, host) = endpoint.split_once("://")?;
    matches!(scheme, "agent" | "mq" | "inproc").then_some(host)
}

#[derive(Default, Clone)]
pub(crate) struct AgentDispatch {
    pending: Arc<DashMap<(WorkspaceId, String), Pending>>,
}

struct Claim {
    host: String,
    principal: String,
    drivers: Vec<String>,
}

struct Pending {
    app: String,
    plan: String,
    hosts: Vec<(String, String)>,
    driver: Option<String>,
    command: Value,
    expires: i64,
    claimed_by: Option<Claim>,
    reply: oneshot::Sender<Receipt>,
}

impl Pending {
    fn offered_to(&self, caller: &ReplayCaller, app: &str, host: &str) -> bool {
        self.app == app
            && self
                .hosts
                .iter()
                .any(|(h, principal)| h == host && principal == &caller.principal)
            && self.claimed_by.is_none()
            && self.expires > Utc::now().timestamp_millis()
    }
}

#[derive(Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Receipt {
    command_id: String,
    host: String,
    driver: Option<String>,
    delivered: bool,
    outcome: String,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Poll {
    app_id: String,
    host: String,
    max_commands: usize,
    drivers: Vec<String>,
}

fn compatible(driver: Option<&str>, name: &str) -> bool {
    match driver {
        Some(wanted) => wanted == name,
        None => !name.trim().is_empty() && !name.starts_with("entry:"),
    }
}

impl AgentDispatch {
    pub fn pending(&self, caller: &ReplayCaller, app: &str, host: &str) -> bool {
        self.pending
            .iter()
            .any(|p| p.key().0 == caller.workspace_id && p.offered_to(caller, app, host))
    }

    pub fn cancel(&self, workspace: WorkspaceId, plan: &str) {
        self.pending
            .retain(|(ws, _), cmd| *ws != workspace || cmd.plan != plan);
    }

    pub async fn send(
        &self,
        repo: &crate::repo::ArexRepository,
        plan: &ReplayPlan,
        case: &TestCase,
        headers: BTreeMap<String, String>,
    ) -> anyhow::Result<()> {
        let target = target(&plan.target_endpoint)
            .ok_or_else(|| anyhow::anyhow!("invalid replay target"))?;
        let app = plan.service_name.as_str();
        let workspace = plan.workspace_id;
        let entry = &case.payload.entry;
        let source = entry
            .agent
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("recorded entry category required"))?;
        let operation = case.operation_name.as_deref().unwrap_or_default();
        let is_mq = matches!(
            source.category.as_str(),
            "QMessageConsumer"
                | "KafkaMessageConsumer"
                | "RabbitmqConsumer"
                | "RocketmqConsumer"
                | "JmsConsumer"
        );
        let driver = (!is_mq).then(|| format!("entry:{}", source.category));
        let queue = is_mq.then(|| {
            source
                .attributes
                .get("Queue")
                .map(String::as_str)
                .filter(|q| !q.is_empty())
                .unwrap_or_else(|| {
                    operation
                        .split_once('_')
                        .filter(|(p, q)| !p.is_empty() && !q.is_empty())
                        .map_or(operation, |(_, q)| q)
                })
        });
        if is_mq {
            anyhow::ensure!(
                queue != Some("") && entry.request_body.as_deref().is_some_and(|b| !b.is_empty()),
                "recorded MQ queue and body required"
            );
        }
        let hosts = repo
            .list_agent_instances(workspace, app)
            .await?
            .into_iter()
            .filter(|inst| {
                (target == "*" || target == inst.host)
                    && inst.last_heartbeat > Utc::now() - chrono::Duration::seconds(150)
                    && inst.mq_drivers.as_array().is_some_and(|drivers| {
                        drivers
                            .iter()
                            .filter_map(Value::as_str)
                            .any(|name| compatible(driver.as_deref(), name))
                    })
            })
            .filter_map(|inst| Some((inst.host, inst.replay_principal?)))
            .collect::<Vec<_>>();
        anyhow::ensure!(
            !hosts.is_empty(),
            "no live replay host for {app} at {target} with {} driver",
            driver.as_deref().unwrap_or("MQ")
        );
        let created = Utc::now().timestamp_millis();
        let expires = created + PICKUP.as_millis() as i64;
        let id = Uuid::new_v4().simple().to_string();
        let tid = &headers["sp-record-id"];
        let rid = &headers["sp-replay-id"];
        let command = json!({
            "id":id,"appId":app,"targetHost":(target!="*").then_some(target),
            "driver":driver,"queue":queue,"recordedTraceId":tid,"replayId":rid,
            "planId":plan.id,"segmentId":entry.segment_id,"categoryType":source.category,
            "operationName":operation,"recordedBody":entry.request_body,
            "recordedRequestType":source.request_type,"recordedRequestAttributes":source.attributes,
            "replayHeaders":headers,"createdAtMillis":created,"expiresAtMillis":expires,
            "executionTimeoutMillis":EXECUTION.as_millis() as u64,
        });
        let (reply, rx) = oneshot::channel();
        let pending = Pending {
            app: app.into(),
            plan: plan.id.clone(),
            hosts,
            driver,
            command,
            expires,
            claimed_by: None,
            reply,
        };
        let ack = self
            .wait(
                (workspace, id),
                pending,
                rx,
                PICKUP + EXECUTION + Duration::from_secs(5),
            )
            .await?;
        repo.insert_replay_audit_event(
            workspace,
            &format!("mq_ack:{}", ack.command_id),
            "mq_replay_ack",
            Some(app),
            Some(rid),
            Some(tid),
            &json!(ack),
        )
        .await?;
        anyhow::ensure!(
            ack.delivered
                && ack
                    .outcome
                    .get(..10)
                    .is_some_and(|s| s.eq_ignore_ascii_case("delivered:")),
            "replay not delivered: {}",
            ack.outcome
        );
        Ok(())
    }

    async fn wait(
        &self,
        key: (WorkspaceId, String),
        pending: Pending,
        rx: oneshot::Receiver<Receipt>,
        timeout: Duration,
    ) -> anyhow::Result<Receipt> {
        self.pending.insert(key.clone(), pending);
        let result = tokio::time::timeout(timeout, rx).await;
        self.pending.remove(&key);
        result
            .map_err(|_| anyhow::anyhow!("timed out waiting for agent receipt"))?
            .map_err(|_| anyhow::anyhow!("agent replay cancelled"))
    }
}

pub(crate) async fn poll(
    State(state): State<ArexState>,
    bound: ReplayCaller,
    Json(req): Json<Poll>,
) -> Response {
    let app = req.app_id.trim();
    let host = req.host.trim();
    if app.is_empty() || host.is_empty() {
        return common_err("appId and host are required");
    }
    let mut commands = Vec::new();
    for mut p in state.agent_dispatch.pending.iter_mut() {
        if p.key().0 == bound.workspace_id
            && p.offered_to(&bound, app, host)
            && req
                .drivers
                .iter()
                .any(|d| compatible(p.driver.as_deref(), d))
        {
            p.claimed_by = Some(Claim {
                host: host.into(),
                principal: bound.principal.clone(),
                drivers: req.drivers.clone(),
            });
            commands.push(p.command.take());
            if commands.len() >= req.max_commands.clamp(1, 16) {
                break;
            }
        }
    }
    common_ok(json!({"commands":commands,"serverTimeMillis":Utc::now().timestamp_millis()}))
}

pub(crate) async fn ack(
    State(state): State<ArexState>,
    bound: ReplayCaller,
    Json(receipt): Json<Receipt>,
) -> Response {
    let key = (bound.workspace_id, receipt.command_id.clone());
    let owner = |_: &(WorkspaceId, String), p: &Pending| {
        p.claimed_by.as_ref().is_some_and(|claim| {
            claim.host == receipt.host.trim()
                && claim.principal == bound.principal
                && (!receipt.delivered
                    || receipt.driver.as_ref().is_some_and(|d| {
                        claim.drivers.contains(d) && compatible(p.driver.as_deref(), d)
                    }))
        })
    };
    if let Some((_, pending)) = state.agent_dispatch.pending.remove_if(&key, owner) {
        if pending.reply.send(receipt).is_ok() {
            return common_ok(true);
        }
    }
    common_err("unknown, expired or unowned replay command")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn timed_out_command_cannot_be_claimed_later() {
        let caller = ReplayCaller {
            workspace_id: WorkspaceId::from_uuid(Uuid::new_v4()),
            principal: "alice".into(),
        };
        let dispatch = AgentDispatch::default();
        let (reply, rx) = oneshot::channel();
        let pending = Pending {
            app: "app".into(),
            plan: "plan".into(),
            hosts: vec![("worker".into(), caller.principal.clone())],
            driver: None,
            command: json!({}),
            expires: i64::MAX,
            claimed_by: None,
            reply,
        };
        let result = dispatch
            .wait(
                (caller.workspace_id, "command".into()),
                pending,
                rx,
                Duration::from_millis(1),
            )
            .await;
        assert!(matches!(result,Err(e) if e.to_string().contains("timed out")));
        assert!(!dispatch.pending(&caller, "app", "worker"));
    }
}

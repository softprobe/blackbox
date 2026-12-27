use super::catalog::{Catalog, Operation, Route};
use super::wire::{decide, hex_id, now, response, text, Frame};
use crate::mocker::{should_intercept_live, SpMocker};
use anyhow::{bail, ensure, Context, Result};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use tokio::sync::oneshot;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Entry {
    pub session_id: String,
    trace_id: String,
    replay_id: String,
    parent_span_id: String,
    #[serde(flatten)]
    route: Route,
}

pub(super) enum Request {
    Enter(Entry),
    Query(Box<SpMocker>),
    Evidence(Frame),
}

pub(super) struct Command {
    pub service: Option<String>,
    pub request: Request,
    pub reply: oneshot::Sender<Value>,
}

struct Waiter {
    id: String,
    deadline: u64,
    reply: oneshot::Sender<Value>,
    query: Option<Box<SpMocker>>,
}

impl Waiter {
    fn send(self, answer: &Frame) -> Result<()> {
        let mut result = answer.clone();
        result.request_id = self.id;
        result.deadline_ms = self.deadline;
        let payload = if let Some(mut query) = self.query {
            query.target_request = Default::default();
            query.target_response = response(&result)?;
            serde_json::to_value(query)?
        } else {
            serde_json::to_value(result)?
        };
        let _ = self.reply.send(payload);
        Ok(())
    }
}

struct Exchange {
    request: Frame,
    deadline: u64,
    waiters: Vec<Waiter>,
    answer: Option<Frame>,
}

type Call = (String, String, String);
type Child = (String, String);

// One WebSocket task owns exactly one session generation. It serializes state
// transitions while HTTP requests wait for their own reply without a lock.
pub(super) struct Session<'a> {
    catalog: &'a Catalog,
    registration: Frame,
    generation: u64,
    expires: u64,
    targets: Vec<Operation>,
    roots: HashMap<String, Entry>,
    ended: HashSet<String>,
    children: HashMap<Child, Option<Frame>>,
    requests: HashMap<String, Frame>,
    exchanges: HashMap<Call, Exchange>,
    pending: HashMap<String, Call>,
    outstanding: HashSet<String>,
    seal: Option<Frame>,
    drained: Option<Frame>,
    invalid: bool,
    pub closed: bool,
}

impl<'a> Session<'a> {
    pub fn new(
        catalog: &'a Catalog,
        registration: Frame,
        targets: Vec<Operation>,
        generation: u64,
    ) -> Self {
        let expires = now() + registration.payload["ttlMs"].as_u64().unwrap_or_default();
        Self {
            catalog,
            registration,
            generation,
            expires,
            targets,
            roots: HashMap::new(),
            ended: HashSet::new(),
            children: HashMap::new(),
            requests: HashMap::new(),
            exchanges: HashMap::new(),
            pending: HashMap::new(),
            outstanding: HashSet::new(),
            seal: None,
            drained: None,
            invalid: false,
            closed: false,
        }
    }

    pub fn ready(&self) -> Frame {
        let mut reply = self.registration.reply(
            "READY",
            json!({"targets":self.registration.payload["targets"]}),
        );
        reply.generation = Some(self.generation);
        reply
    }

    pub fn next_deadline(&self) -> u64 {
        let drain = self
            .seal
            .as_ref()
            .filter(|_| self.drained.is_none())
            .map_or(self.expires, |s| {
                s.deadline_ms.min(self.expires).saturating_sub(50)
            });
        self.pending
            .values()
            .map(|k| self.exchanges[k].deadline)
            .min()
            .unwrap_or(drain)
            .min(drain)
    }

    pub fn tick(&mut self) -> Option<Frame> {
        let time = now();
        self.closed |= time >= self.expires;
        self.pending.retain(|_, k| {
            let ex = self.exchanges.get_mut(k).expect("pending exchange");
            if time >= ex.deadline {
                self.invalid = true;
                ex.waiters.clear();
                return false;
            }
            true
        });
        let seal = self.seal.as_ref()?;
        if self.drained.is_some() || self.closed {
            return None;
        }
        self.invalid |= time >= seal.deadline_ms.min(self.expires).saturating_sub(50);
        if !self.invalid
            && (self.ended.len() != self.roots.len()
                || self.children.values().any(Option::is_none)
                || !self.pending.is_empty()
                || !self.outstanding.is_empty())
        {
            return None;
        }
        let verdict = if self.invalid { "INVALID" } else { "COMPLETE" };
        self.drained = Some(seal.reply("DRAINED", json!({"verdict":verdict})));
        self.drained.clone()
    }

    fn root(&self, id: &str, trace: &str) -> Result<&Entry> {
        self.roots
            .get(id)
            .filter(|r| r.trace_id == trace)
            .context("unknown replay")
    }

    fn enter(&mut self, entry: Entry, service: Option<&str>) -> Result<Value> {
        ensure!(
            hex_id(&entry.replay_id, 32)
                && hex_id(&entry.trace_id, 32)
                && hex_id(&entry.parent_span_id, 16)
                && self.drained.is_none(),
            "invalid entry"
        );
        let mut lease = json!({"generation":self.generation,"deadlineMs":self.expires,
            "protectedBases":self.catalog.bases, "targets":[]});
        if let Some(service) = service {
            self.root(&entry.replay_id, &entry.trace_id)?;
            let key = (entry.replay_id.clone(), service.to_string());
            ensure!(
                self.catalog
                    .hops
                    .iter()
                    .any(|h| h.entry_service == service && entry.route == h.route)
                    && !self.ended.contains(&entry.replay_id)
                    && !self.children.contains_key(&key),
                "invalid child"
            );
            self.children.insert(key, None);
            lease["entryService"] = json!(service);
            lease["propagationOnly"] = json!(true);
        } else {
            ensure!(
                self.seal.is_none()
                    && !self.roots.contains_key(&entry.replay_id)
                    && entry.route.origin == self.catalog.origin
                    && entry.route.method == "POST"
                    && entry.route.path.starts_with('/')
                    && !entry.route.path.contains(['?', '#', '\\'])
                    && !entry.route.path.chars().any(char::is_whitespace),
                "invalid root"
            );
            lease["entryService"] = json!(self.catalog.entry_service);
            lease["targets"] = json!(self
                .targets
                .iter()
                .filter(|op| op.target.entry == entry.route.path)
                .collect::<Vec<_>>());
            if !self.catalog.hops.is_empty() {
                lease["trustedHops"] = json!(self
                    .catalog
                    .hops
                    .iter()
                    .map(|h| &h.route)
                    .collect::<Vec<_>>());
            }
            self.roots.insert(entry.replay_id.clone(), entry);
        }
        Ok(lease)
    }

    fn target(&self, m: &SpMocker, service: Option<&str>) -> Result<Option<&Operation>> {
        let rid = m.replay_id.as_deref().context("missing replay id")?;
        let root = self.root(rid, &m.trace_id)?;
        let attrs = &m.target_request.attributes;
        ensure!(
            self.drained.is_none() && !self.ended.contains(rid) && !m.category_type.name.is_empty(),
            "inactive owner"
        );
        if let Some(service) = service {
            ensure!(
                matches!(self.children.get(&(rid.into(), service.into())), Some(None)),
                "inactive child"
            );
            return Ok(None);
        }
        if m.category_type.name != "HttpClient"
            || (!attrs.contains_key("url") && !m.operation_name.is_empty())
        {
            return Ok(None);
        }
        let field = |key: &str| {
            attrs
                .get(key)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .context("missing target field")
        };
        let (url, client, method) = (field("url")?, field("client")?, field("HttpMethod")?);
        Ok(self.targets.iter().find(|op| {
            op.target.entry == root.route.path
                && op.client == client
                && method == "POST"
                && url.strip_prefix(&op.base_url) == Some(&op.target.path)
        }))
    }

    pub fn agent(&mut self, cmd: Command) -> Option<Frame> {
        // Only a failed exchange for the current owner can invalidate delivery.
        // A duplicate admission or a different agent's rejected evidence cannot.
        let generation = match &cmd.request {
            Request::Enter(_) => None,
            Request::Query(m) => m
                .target_request
                .attributes
                .get("generation")
                .and_then(Value::as_u64),
            Request::Evidence(f) => f.generation,
        };
        let entry = matches!(cmd.request, Request::Enter(_));
        if !entry && generation != Some(self.generation) {
            return None;
        }
        let owner_exchange = !entry && cmd.service.is_none();
        self.dispatch(cmd).unwrap_or_else(|_| {
            self.invalid |= owner_exchange;
            None
        })
    }

    fn dispatch(&mut self, cmd: Command) -> Result<Option<Frame>> {
        ensure!(!self.closed && now() < self.expires, "expired owner");
        let service = cmd.service.as_deref();
        let (frame, query) = match cmd.request {
            Request::Enter(entry) => {
                let _ = cmd.reply.send(self.enter(entry, service)?);
                return Ok(None);
            }
            Request::Query(mut m) => {
                let target = self.target(&m, service)?;
                let probe = m
                    .target_response
                    .attributes
                    .get("spRealCallProbe")
                    .is_some_and(|v| v == "1");
                ensure!(
                    probe
                        || (service.is_none()
                            && m.category_type.name == "HttpClient"
                            && m.target_response == Default::default()),
                    "unsupported query"
                );
                let intercept = should_intercept_live(
                    &m.category_type.name,
                    &m.operation_name,
                    target.is_some(),
                );
                if probe || !intercept {
                    if let Some(op) = target {
                        m.operation_name = op.operation.clone();
                    }
                    m.target_request = Default::default();
                    m.target_response = Default::default();
                    m.target_response.attributes.insert(
                        "spServerSkip".into(),
                        json!(if intercept { "0" } else { "1" }),
                    );
                    let _ = cmd.reply.send(serde_json::to_value(m)?);
                    return Ok(None);
                }
                let op = target
                    .filter(|op| op.operation == m.operation_name)
                    .context("no registered operation")?;
                (decide(&m, op, &self.catalog.entry_service)?, Some(m))
            }
            Request::Evidence(frame) => {
                frame.check_agent()?;
                self.root(
                    text(&frame.payload["replayId"])?,
                    text(&frame.payload["traceId"])?,
                )?;
                if let Some(service) = service {
                    let p = &frame.payload;
                    let key = (text(&p["replayId"])?.into(), service.into());
                    let child = self.children.get(&key).context("unknown child")?;
                    ensure!(
                        frame.kind == "ENTRY_END"
                            && p["service"] == service
                            && child.as_ref().is_none_or(|old| old == &frame),
                        "invalid child end"
                    );
                    self.track(&frame)?;
                    self.invalid |= p["pending"] != 0 || p["gap"] != false;
                    let _ = cmd.reply.send(serde_json::to_value(
                        frame.reply("ACK", json!({"forType":"ENTRY_END"})),
                    )?);
                    self.children.insert(key, Some(frame));
                    return Ok(None);
                }
                (frame, None)
            }
        };
        self.track(&frame)?;
        let p = &frame.payload;
        let rid = text(&p["replayId"])?;
        let id = match frame.kind.as_str() {
            "DECIDE" => text(&p["call"]["id"])?,
            "RECEIPT" => text(&p["callId"])?,
            _ => rid,
        };
        let waiter = Waiter {
            id: frame.request_id.clone(),
            deadline: frame.deadline_ms,
            reply: cmd.reply,
            query,
        };
        let key = (frame.kind.clone(), rid.into(), id.into());
        if let Some(old) = self.exchanges.get_mut(&key) {
            let mut facts = p.clone();
            if frame.kind == "DECIDE" {
                facts["budgetMs"] = old.request.payload["budgetMs"].clone();
            }
            ensure!(facts == old.request.payload, "conflicting retry");
            if let Some(answer) = &old.answer {
                waiter.send(answer)?;
            } else {
                ensure!(old.deadline > now(), "expired exchange");
                old.waiters.push(waiter);
            }
            return Ok(None);
        }
        ensure!(self.drained.is_none(), "already drained");
        let mut deadline = frame.deadline_ms.min(self.expires);
        match frame.kind.as_str() {
            "DECIDE" => {
                ensure!(
                    self.outstanding.insert(text(&p["operation"])?.into()),
                    "concurrent ordered operation"
                );
                deadline = deadline.min(now() + p["budgetMs"].as_u64().unwrap_or_default());
            }
            "RECEIPT" => {
                let answer = self
                    .exchanges
                    .get(&("DECIDE".into(), rid.into(), id.into()))
                    .and_then(|e| e.answer.as_ref())
                    .context("unknown call")?;
                ensure!(
                    answer.payload["selectedDigest"] == p["selectedDigest"],
                    "unknown decision"
                );
                let d = &answer.payload["decision"];
                let expected = match d["kind"].as_str() {
                    Some("timeout") => json!("timeout"),
                    Some("fail") => json!("blocked"),
                    _ => d["status"].clone(),
                };
                self.invalid |=
                    expected != p["outcome"] || p["selectedDigest"] != p["deliveredDigest"];
            }
            _ => {
                self.invalid |= p["pending"] != 0
                    || p["gap"] != false
                    || p["service"] != self.catalog.entry_service
            }
        }
        self.pending.insert(frame.request_id.clone(), key.clone());
        self.exchanges.insert(
            key,
            Exchange {
                request: frame.clone(),
                waiters: vec![waiter],
                deadline,
                answer: None,
            },
        );
        Ok(Some(frame))
    }

    fn track(&mut self, f: &Frame) -> Result<()> {
        ensure!(
            f.generation == Some(self.generation)
                && f.request_id != self.registration.request_id
                && self.requests.get(&f.request_id).is_none_or(|old| old == f),
            "request id conflict"
        );
        self.requests.insert(f.request_id.clone(), f.clone());
        Ok(())
    }

    pub fn driver(&mut self, frame: &Frame) -> Result<Option<Frame>> {
        frame.check()?;
        if frame == &self.registration {
            return Ok(Some(self.ready()));
        }
        ensure!(
            frame.session_id == self.registration.session_id
                && frame.generation == Some(self.generation)
                && now() < self.expires,
            "stale owner"
        );
        let p = &frame.payload;
        match frame.kind.as_str() {
            "SEAL" => {
                self.track(frame)?;
                ensure!(
                    p.as_object().is_some_and(|o| o.len() == 1)
                        && self.seal.as_ref().is_none_or(|s| s == frame),
                    "conflicting seal"
                );
                let mut ids = HashSet::new();
                for id in p["replayIds"].as_array().context("missing dispatch set")? {
                    let value = text(id)?;
                    ensure!(
                        hex_id(value, 32) && ids.insert(value),
                        "invalid dispatch id"
                    );
                }
                self.invalid |= self.roots.len() != ids.len()
                    || self.roots.keys().any(|id| !ids.contains(id.as_str()));
                self.seal = Some(frame.clone());
                Ok(self.drained.clone())
            }
            "CLOSE" => {
                self.track(frame)?;
                ensure!(p == &json!({}), "invalid close");
                self.closed = true;
                Ok(Some(frame.reply("REVOKED", json!({}))))
            }
            "DECISION" | "ACK" | "ERROR" => {
                self.complete(frame)?;
                Ok(None)
            }
            _ => bail!("unsupported driver message"),
        }
    }

    fn complete(&mut self, frame: &Frame) -> Result<()> {
        let key = self
            .pending
            .get(&frame.request_id)
            .context("no pending exchange")?
            .clone();
        let ex = &self.exchanges[&key];
        ensure!(
            ex.deadline > now() && ex.request.deadline_ms == frame.deadline_ms,
            "response deadline mismatch"
        );
        let p = &frame.payload;
        if frame.kind == "ERROR" {
            self.invalid = true;
            self.pending.remove(&frame.request_id);
            self.exchanges.remove(&key);
            return Ok(());
        }
        match key.0.as_str() {
            "DECIDE" => {
                ensure!(
                    frame.kind == "DECISION"
                        && p.as_object().is_some_and(|o| o.len() == 5)
                        && p["replayId"] == key.1
                        && p["traceId"] == ex.request.payload["traceId"]
                        && p["callId"] == key.2,
                    "decision mismatch"
                );
                response(frame)?;
            }
            kind => {
                ensure!(
                    frame.kind == "ACK" && p == &json!({"forType":kind}),
                    "invalid ack"
                );
                if kind == "ENTRY_END" {
                    self.ended.insert(key.1.clone());
                } else {
                    let decision =
                        &self.exchanges[&("DECIDE".into(), key.1.clone(), key.2.clone())];
                    self.outstanding
                        .remove(text(&decision.request.payload["operation"])?);
                }
            }
        }
        self.pending.remove(&frame.request_id);
        let entry = self.exchanges.get_mut(&key).context("unknown exchange")?;
        entry.answer = Some(frame.clone());
        for waiter in entry.waiters.drain(..) {
            waiter.send(frame)?;
        }
        Ok(())
    }
}

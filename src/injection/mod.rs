//! Each authenticated workspace owns an isolated catalog, session registry and agent pool.
mod catalog;
mod hosted;
mod session;
mod wire;

use self::catalog::Catalog;
pub(crate) use self::hosted::{hosted_routes, intercept, Hosted};
use self::session::{Command, Entry, Request, Session};
use self::wire::{hex_id, now, resolve, Frame, CAPABILITIES, MAX_BYTES, MAX_LEASE};
use crate::mocker::SpMocker;
use anyhow::{ensure, Context, Result};
use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        DefaultBodyLimit, Path, State,
    },
    http::{header, HeaderMap, Method, StatusCode, Uri},
    middleware::{from_fn_with_state, Next},
    response::{IntoResponse, Response},
    routing::{get, post},
    Extension, Json, Router,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{mpsc, oneshot};
use tokio::time::{sleep, timeout};

const DENIED: StatusCode = StatusCode::FORBIDDEN;
const MAX_QUERY_BYTES: usize = MAX_BYTES.div_ceil(3) * 4 + 4096;
type Http<T> = Result<T, StatusCode>;
type Deployment = Arc<Relay>;

#[derive(Clone, PartialEq, Eq)]
enum Role {
    Driver,
    Agent(Option<String>),
}

#[derive(Default)]
struct Registry {
    ready: HashMap<Option<String>, (u64, HashSet<String>)>,
    owners: HashMap<String, mpsc::Sender<Command>>,
    retired: HashMap<String, u64>,
    generation: u64,
}

struct Relay {
    catalog: Catalog,
    auth: HashMap<[u8; 32], Role>,
    registry: Mutex<Registry>,
}

impl Relay {
    fn new(catalog: Catalog, credential: impl Fn(&str) -> Result<String>) -> Result<Deployment> {
        let mut auth = HashMap::new();
        let mut add = |role, key: &str| -> Result<()> {
            let token = credential(key)?;
            ensure!(
                token.len() >= 32 && token.bytes().all(|c| c.is_ascii_graphic()),
                "invalid {key}"
            );
            let hash = Sha256::digest(format!("Bearer {token}")).into();
            ensure!(
                auth.insert(hash, role).is_none(),
                "each driver and agent requires its own credential"
            );
            Ok(())
        };
        add(Role::Driver, "SP_TOKEN")?;
        add(Role::Agent(None), "SP_INGESTION_KEY")?;
        for hop in &catalog.hops {
            add(
                Role::Agent(Some(hop.entry_service.clone())),
                &hop.credential,
            )?;
        }
        Ok(Self::with_credentials(catalog, auth))
    }

    fn with_credentials(catalog: Catalog, auth: HashMap<[u8; 32], Role>) -> Deployment {
        Arc::new(Self {
            catalog,
            auth,
            registry: Mutex::new(Registry {
                generation: now(),
                ..Default::default()
            }),
        })
    }

    fn local_caller(self: Arc<Self>, headers: &HeaderMap) -> Http<Caller> {
        let mut headers = headers.get_all(header::AUTHORIZATION).iter();
        let hash: [u8; 32] = Sha256::digest(headers.next().ok_or(DENIED)?.as_bytes()).into();
        let role = self
            .auth
            .get(&hash)
            .filter(|_| headers.next().is_none())
            .ok_or(DENIED)?
            .clone();
        Ok(Caller { relay: self, role })
    }
    fn ready(&self, service: Option<String>, body: Value) -> Http<Value> {
        let clients = body["clients"].as_array().ok_or(DENIED)?;
        let mut supported = HashSet::new();
        for client in clients {
            let name = client["client"].as_str().ok_or(DENIED)?;
            if name.is_empty()
                || !supported.insert(name.to_string())
                || client["version"].as_str().is_none_or(str::is_empty)
                || !CAPABILITIES.iter().all(|c| {
                    client["capabilities"]
                        .as_array()
                        .is_some_and(|v| v.iter().any(|s| s == c))
                })
            {
                return Err(DENIED);
            }
        }
        if service.is_none() && supported.is_empty() {
            return Err(DENIED);
        }
        let origin = self
            .catalog
            .hops
            .iter()
            .find(|h| Some(&h.entry_service) == service.as_ref())
            .map_or(&self.catalog.origin, |h| &h.route.origin);
        let value = json!({"entryService":service.as_ref().unwrap_or(&self.catalog.entry_service),"origin":origin});
        self.registry
            .lock()
            .unwrap()
            .ready
            .insert(service, (now() + 30_000, supported));
        Ok(value)
    }

    async fn submit(
        &self,
        session_id: &str,
        cmd: Request,
        service: Option<String>,
    ) -> Http<Json<Value>> {
        let tx = {
            let reg = self.registry.lock().unwrap();
            if service.is_some() && reg.ready.get(&service).is_none_or(|(t, _)| *t <= now()) {
                return Err(DENIED);
            }
            reg.owners.get(session_id).cloned().ok_or(DENIED)?
        };
        let (reply, result) = oneshot::channel();
        tx.try_send(Command {
            service,
            request: cmd,
            reply,
        })
        .map_err(|_| DENIED)?;
        result.await.map(Json).map_err(|_| DENIED)
    }

    fn register(
        &self,
        raw: &str,
        frame: &Frame,
        tx: mpsc::Sender<Command>,
    ) -> Result<Session<'_>, &'static str> {
        if frame.kind != "REGISTER" {
            return Err("INVALID_FRAME");
        }
        let targets = resolve(raw, frame, &self.catalog).map_err(|_| "INVALID_FRAME")?;
        let mut reg = self.registry.lock().unwrap();
        let time = now();
        reg.retired.retain(|_, until| *until > time);
        if reg.retired.contains_key(&frame.session_id) || reg.owners.contains_key(&frame.session_id)
        {
            return Err("STALE_OWNER");
        }
        if !reg.ready.get(&None).is_some_and(|(expires, clients)| {
            *expires > time && targets.iter().all(|op| clients.contains(&op.client))
        }) {
            return Err("OWNER_UNREACHABLE");
        }
        reg.generation += 1;
        reg.owners.insert(frame.session_id.clone(), tx);
        Ok(Session::new(
            &self.catalog,
            frame.clone(),
            targets,
            reg.generation,
        ))
    }

    async fn socket(self: Arc<Self>, mut socket: WebSocket) {
        let Ok(Some(Ok(Message::Text(raw)))) =
            timeout(Duration::from_secs(10), socket.recv()).await
        else {
            return;
        };
        let Ok(frame) = serde_json::from_str::<Frame>(&raw) else {
            return;
        };
        if frame.check().is_err() {
            return;
        }
        let (tx, mut rx) = mpsc::channel(128);
        let mut session = match self.register(&raw, &frame, tx) {
            Ok(session) => session,
            Err(code) => {
                let _ = send(&mut socket, frame.error(code)).await;
                return;
            }
        };
        if send(&mut socket, session.ready()).await.is_ok() {
            loop {
                if let Some(drained) = session.tick() {
                    if send(&mut socket, drained).await.is_err() {
                        break;
                    }
                }
                if session.closed {
                    break;
                }
                let deadline = Duration::from_millis(session.next_deadline().saturating_sub(now()));
                let outbound = tokio::select! {
                    _ = sleep(deadline) => continue,
                    input = socket.recv() => match input {
                        Some(Ok(Message::Text(raw))) => {
                            let Ok(next) = serde_json::from_str::<Frame>(&raw) else { break };
                            match session.driver(&next) {
                                Ok(out) => out,
                                Err(_) => {
                                    let _ = send(&mut socket, next.error("INVALID_FRAME")).await;
                                    break;
                                }
                            }
                        }
                        Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                        _ => break,
                    },
                    Some(cmd) = rx.recv() => session.agent(cmd),
                };
                if let Some(reply) = outbound {
                    if send(&mut socket, reply).await.is_err() {
                        break;
                    }
                }
            }
        }
        let mut reg = self.registry.lock().unwrap();
        reg.owners.remove(&frame.session_id);
        reg.retired.insert(frame.session_id, now() + MAX_LEASE);
    }
}

async fn send(socket: &mut WebSocket, frame: Frame) -> Result<()> {
    let raw = serde_json::to_string(&frame)?;
    ensure!(raw.len() <= MAX_BYTES, "oversize frame");
    timeout(
        Duration::from_secs(3),
        socket.send(Message::Text(raw.into())),
    )
    .await??;
    Ok(())
}

#[derive(Clone)]
struct Caller {
    relay: Deployment,
    role: Role,
}

impl Caller {
    fn driver(self) -> Http<Deployment> {
        match self.role {
            Role::Driver => Ok(self.relay),
            _ => Err(DENIED),
        }
    }

    fn agent(self) -> Http<(Deployment, Option<String>)> {
        match self.role {
            Role::Agent(service) => Ok((self.relay, service)),
            _ => Err(DENIED),
        }
    }
}

async fn connect(
    Extension(caller): Extension<Caller>,
    uri: Uri,
    upgrade: WebSocketUpgrade,
) -> Http<Response> {
    let relay = caller.driver()?;
    if uri.query().is_some() {
        return Err(DENIED);
    }
    Ok(upgrade
        .max_message_size(MAX_BYTES)
        .max_frame_size(MAX_BYTES)
        .on_upgrade(move |ws| relay.socket(ws)))
}

async fn inspect(Extension(caller): Extension<Caller>) -> Http<Json<Value>> {
    Ok(Json(caller.driver()?.catalog.inspect()))
}

async fn sample(
    Extension(caller): Extension<Caller>,
    Path(handle): Path<String>,
) -> Http<Json<Value>> {
    caller
        .driver()?
        .catalog
        .samples
        .get(&handle)
        .cloned()
        .map(Json)
        .ok_or(DENIED)
}

async fn config(Extension(caller): Extension<Caller>, uri: Uri, body: Bytes) -> Http<Json<Value>> {
    let (relay, service) = caller.agent()?;
    let service = service.unwrap_or_else(|| relay.catalog.entry_service.clone());
    if serde_json::from_slice::<Value>(&body).map_err(|_| DENIED)?["appId"] != service {
        return Err(DENIED);
    }
    if uri.path().ends_with("/agentStatus") {
        return Ok(Json(json!({})));
    }
    Ok(Json(
        json!({"body":{"resolvedAppId":service,"agentEnabled":true,"serviceCollectConfiguration":{"sampleRate":0}}}),
    ))
}

async fn agent(
    Extension(caller): Extension<Caller>,
    Path(action): Path<String>,
    body: Bytes,
) -> Http<Json<Value>> {
    let (relay, service) = caller.agent()?;
    let (id, cmd) = match action.as_str() {
        "ready" => {
            return relay
                .ready(service, serde_json::from_slice(&body).map_err(|_| DENIED)?)
                .map(Json)
        }
        "enter" => {
            let entry: Entry = serde_json::from_slice(&body).map_err(|_| DENIED)?;
            (entry.session_id.clone(), Request::Enter(entry))
        }
        "rpc" => {
            let frame: Frame = serde_json::from_slice(&body).map_err(|_| DENIED)?;
            (frame.session_id.clone(), Request::Evidence(frame))
        }
        _ => return Err(DENIED),
    };
    relay.submit(&id, cmd, service).await
}

// Only the marked live JSON transport may bypass the normal recorded mocker.
// A recorded execution remains independent of session baggage and relay state.
async fn query(
    caller: Http<Caller>,
    req: axum::extract::Request,
    next: Next,
    recorded: impl FnOnce(&str) -> bool,
) -> Http<Response> {
    if req.method() != Method::POST
        || !req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|t| {
                t.split(';')
                    .next()
                    .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/json"))
            })
    {
        return Ok(next.run(req).await);
    }
    let (parts, body) = req.into_parts();
    let bytes = to_bytes(body, crate::mocker::MAX_MOCKER_DECOMPRESSED_BYTES)
        .await
        .map_err(|_| DENIED)?;
    let request = if bytes.is_empty() || bytes.starts_with(&[0x28, 0xb5, 0x2f, 0xfd]) {
        None
    } else {
        let request: SpMocker = serde_json::from_slice(&bytes).map_err(|_| DENIED)?;
        let rid = request.replay_id.as_deref().unwrap_or_default();
        let attributes = &request.target_request.attributes;
        let marked = hex_id(rid, 32)
            || attributes.contains_key("generation")
            || attributes.contains_key("sessionId");
        (marked && !hex_id(rid, 16) && !recorded(rid)).then_some(request)
    };
    let Some(request) = request else {
        return Ok(next
            .run(axum::extract::Request::from_parts(parts, Body::from(bytes)))
            .await);
    };
    let (relay, service) = caller?.agent()?;
    if bytes.len() > MAX_QUERY_BYTES || !request.replay_id.as_deref().is_some_and(|r| hex_id(r, 32))
    {
        return Err(DENIED);
    }
    let id = request
        .target_request
        .attributes
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or(DENIED)?
        .to_owned();
    Ok(relay
        .submit(&id, Request::Query(Box::new(request)), service)
        .await?
        .into_response())
}

fn control_routes<S: Clone + Send + Sync + 'static>() -> Router<S> {
    Router::new()
        .route("/api/ws/inject/v1", get(connect))
        .route("/api/inject/v1/inspect", get(inspect))
        .route("/api/inject/v1/samples/{handle}", get(sample))
        .route("/api/inject/v1/agent/{action}", post(agent))
        .layer(DefaultBodyLimit::max(MAX_BYTES))
}

async fn local_auth(
    State(relay): State<Deployment>,
    mut req: axum::extract::Request,
    next: Next,
) -> Http<Response> {
    let caller = relay.local_caller(req.headers())?;
    req.extensions_mut().insert(caller);
    Ok(next.run(req).await)
}

fn routes(app: Router, relay: Deployment) -> Router {
    let control = control_routes()
        .route("/api/config/agent/load", post(config))
        .route("/api/config/agent/agentStatus", post(config))
        .layer(DefaultBodyLimit::max(MAX_BYTES))
        .route_layer(from_fn_with_state(relay.clone(), local_auth));
    app.route_layer(from_fn_with_state(relay, local_query))
        .merge(control)
}

async fn local_query(
    State(relay): State<Deployment>,
    req: axum::extract::Request,
    next: Next,
) -> Http<Response> {
    if req.uri().path() != "/api/storage/record/query" {
        return Ok(next.run(req).await);
    }
    query(relay.local_caller(req.headers()), req, next, |_| false).await
}

pub(crate) fn mount(app: Router, catalog: &std::path::Path) -> Result<Router> {
    let catalog = Catalog::parse(&std::fs::read(catalog)?)?;
    let relay = Relay::new(catalog, |key| {
        std::env::var(key).with_context(|| format!("missing {key}"))
    })?;
    Ok(routes(app, relay))
}

#[cfg(test)]
mod tests;

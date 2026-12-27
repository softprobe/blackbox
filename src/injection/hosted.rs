use super::*;
use crate::auth::ArexAuthMode;
use crate::domain::WorkspaceId;
use crate::gateway::middleware::GatewayIdentity;
use crate::routes::ArexState;
use axum::extract::Request as HttpRequest;
use serde::Deserialize;

#[derive(Default, Clone)]
pub(crate) struct Hosted(Arc<Mutex<HashMap<WorkspaceId, Arc<Workspace>>>>);

struct Workspace {
    relay: Deployment,
    agents: HashMap<String, Role>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    catalog: Value,
    agents: HashMap<String, String>,
}

impl Workspace {
    fn parse(payload: Value) -> Result<Self> {
        let Settings {
            catalog,
            mut agents,
        } = serde_json::from_value(payload)?;
        let catalog = Catalog::parse(&serde_json::to_vec(&catalog)?)?;
        let mut roles = HashMap::new();
        let mut bind = |name: &str, role: Role| -> Result<()> {
            let id = agents.remove(name).context("missing agent identity")?;
            ensure!(
                !id.trim().is_empty() && roles.insert(id, role).is_none(),
                "missing or reused agent identity"
            );
            Ok(())
        };
        bind(&catalog.entry_service, Role::Agent(None))?;
        for hop in &catalog.hops {
            bind(
                &hop.entry_service,
                Role::Agent(Some(hop.entry_service.clone())),
            )?;
        }
        ensure!(agents.is_empty(), "unexpected agent identity");
        Ok(Self {
            relay: Relay::with_credentials(catalog, HashMap::new()),
            agents: roles,
        })
    }

    fn caller(&self, identity: &GatewayIdentity) -> Http<Caller> {
        let role = if identity.is_ingestion_key() {
            if !identity.capabilities.iter().any(|cap| cap == "ingest") {
                return Err(DENIED);
            }
            let id = identity.agent_id.as_ref().ok_or(DENIED)?;
            self.agents.get(id).ok_or(DENIED)?.clone()
        } else {
            if identity.agent_name.is_some()
                || !identity.capabilities.is_empty()
                || !identity
                    .roles
                    .iter()
                    .any(|r| matches!(r.as_str(), "member" | "owner"))
            {
                return Err(DENIED);
            }
            Role::Driver
        };
        Ok(Caller {
            relay: self.relay.clone(),
            role,
        })
    }
}

impl Hosted {
    fn active(&self, id: WorkspaceId) -> Option<Arc<Workspace>> {
        self.0.lock().unwrap().get(&id).cloned()
    }

    async fn get(&self, state: &ArexState, id: WorkspaceId) -> Http<Option<Arc<Workspace>>> {
        if let Some(ws) = self.active(id) {
            return Ok(Some(ws));
        }
        let Some(repo) = state.arex_repo() else {
            return Ok(None);
        };
        let Some(payload) = sqlx::query_scalar(crate::sql::GET_INJECTION_CATALOG)
            .bind(id.as_uuid())
            .fetch_optional(repo.pool())
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        else {
            return Ok(None);
        };
        let workspace =
            Arc::new(Workspace::parse(payload).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?);
        Ok(Some(
            self.0
                .lock()
                .unwrap()
                .entry(id)
                .or_insert(workspace)
                .clone(),
        ))
    }
}

pub(crate) fn hosted_routes(state: &ArexState) -> Router<ArexState> {
    if state.auth_config.mode == ArexAuthMode::Supabase {
        control_routes()
    } else {
        Router::new()
    }
}

// Runs after gateway authentication. A dedicated test agent must not be able
// to opt another agent out of signed recorded replay via the request payload.
pub(crate) async fn intercept(
    state: &ArexState,
    mut req: HttpRequest,
    next: Next,
) -> Http<Response> {
    let path = req.uri().path();
    let control = path.starts_with("/api/inject/v1/") || path == "/api/ws/inject/v1";
    let query_path = path == "/api/storage/record/query";
    let config_path = matches!(
        path,
        "/api/config/agent/load" | "/api/config/agent/agentStatus"
    );
    if state.auth_config.mode != ArexAuthMode::Supabase
        || state.arex_repo().is_none()
        || (!control && !query_path && !config_path)
    {
        return Ok(next.run(req).await);
    }
    let identity = req.extensions().get::<GatewayIdentity>().ok_or(DENIED)?;
    if config_path && (req.method() != Method::POST || identity.agent_id.is_none()) {
        return Ok(next.run(req).await);
    }
    if req.headers().get_all(header::AUTHORIZATION).iter().count() > 1 {
        return Err(DENIED);
    }
    let id = WorkspaceId::from_uuid(identity.workspace_id.ok_or(DENIED)?);
    if query_path {
        // A live session requires registration first. A recorded query must
        // never read a catalog or wait for PostgreSQL to route the request.
        let caller = state
            .injection
            .active(id)
            .ok_or(DENIED)
            .and_then(|ws| ws.caller(identity));
        return query(caller, req, next, |rid| {
            state.sessions.contains_replay_session(id, rid)
        })
        .await;
    }
    let caller = state
        .injection
        .get(state, id)
        .await?
        .and_then(|ws| ws.caller(identity).ok());
    if control {
        req.extensions_mut().insert(caller.ok_or(DENIED)?);
        return Ok(next.run(req).await);
    }
    let Some(caller) = caller else {
        return Ok(next.run(req).await);
    };
    let (parts, body) = req.into_parts();
    let bytes = to_bytes(body, MAX_BYTES).await.map_err(|_| DENIED)?;
    Ok(config(Extension(caller), parts.uri, bytes)
        .await?
        .into_response())
}

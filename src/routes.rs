//! HTTP routes mounting `thelake`, Blackbox MCP, Explorer Gateway, portable replay,
//! and out-of-process `ExtensionHost` proxying onto one `axum::Router`.

use crate::auth::{
    local_workspace_auth, ArexAuthConfig, ArexAuthMode, BoundWorkspace, HasArexAuthConfig,
    WorkspaceContext,
};
use crate::blackbox_mcp::{blackbox_mcp_oauth_routes, unified_mcp_routes, UnifiedMcpState};
use crate::blackbox_ui::{blackbox_ui_spa_fallback, blackbox_ui_static_routes, explorer_is_hosted};
use crate::crypto::DEV_ASSERTION_SECRET;
use crate::domain::{
    validate_record_id, validate_target_endpoint, PolicyKind, ReplayPlan, ReplayPlanConfig,
    ReplayPlanStatus, ReplayPolicy, ServiceName, TestCase, TestCaseFilter, TestCasePayload,
    TestCaseSource, WorkspaceId,
};
use crate::extensions::{
    extension_proxy_fallback, load_extension_configs_from_env_and_files,
    proxy_explicit_extension_request, ExtensionHost, ExtensionSpanHook,
};
use crate::gateway::middleware::{
    authenticate_arex_request, authenticate_telemetry_request, DirectAuthOutcome, GatewayAppState,
};
use crate::gateway::{admin_api_routes_without_auth_config, GatewayConfig, GatewayState};
use crate::mocker::{
    decode_mocker_request, encode_zstd_json, prepare_trace_spans_for_promotion,
    promote_trace_spans_to_test_case, MockMatchStrategy, MockQueryDecision, PromoteTraceInput,
    ReplaySessionStore, SpMocker, EMPTY_INSTANCE_ZSTD_BYTES, HEADER_MOCK_STRATEGY_CODE,
    HEADER_MUST_MOCK, MAX_MOCKER_DECOMPRESSED_BYTES, REPLAY_SKIP_MOCK_ZSTD_BYTES,
};
use crate::replay::{
    default_replay_http_client, execute_portable_cases, execute_replay_plan_for_context,
    spawn_replay_plan_execution, PortableReplayCaseInput, PortableReplayRequest,
    ReplayExecutionReport,
};
use crate::replay_store::{
    LocalFileCaseStore, PostgresCaseStore, ReplayCaseDocument, ReplayCaseStore,
    UnavailableCaseStore,
};
use crate::repo::ArexRepository;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::middleware::from_fn_with_state;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use softprobe_runtime::api::auth::runtime_auth_middleware;
use softprobe_runtime::api::traces::DetailQuery;
use softprobe_runtime::api::{
    self, debug_sql, fields, health, ingest, scores, sessions, traces, AppState,
    ControlPlaneRuntime,
};
use softprobe_runtime::authn::WorkspaceAuth;
use softprobe_runtime::compat::{loki, stubs, tempo};
use softprobe_runtime::config::Config;
use softprobe_runtime::workspace::ScopeProvisioningRequest;
use std::str::FromStr;
use std::sync::Arc;
use tower::ServiceBuilder;
use tower_http::{cors::CorsLayer, decompression::RequestDecompressionLayer, trace::TraceLayer};
use uuid::Uuid;

#[derive(Clone)]
pub struct ArexState {
    pub thelake: AppState,
    pub thelake_router: Router,
    pub roles: crate::roles::ServerRoleSet,
    pub repo: Option<ArexRepository>,
    pub(crate) agent_dispatch: crate::agent_dispatch::AgentDispatch,
    pub tunnels: crate::schedule_api::TunnelRegistry,
    pub(crate) injection: crate::injection::Hosted,
    pub recent_traces: crate::otlp_bridge::RecentTraceIngestRegistry,
    pub case_store: Arc<dyn ReplayCaseStore>,
    pub sessions: ReplaySessionStore,
    pub extensions: ExtensionHost,
    pub auth_config: ArexAuthConfig,
    pub http_client: reqwest::Client,
    pub gateway: GatewayAppState,
}

impl ArexState {
    pub fn arex_repo(&self) -> Option<&ArexRepository> {
        self.repo.as_ref()
    }

    pub fn require_arex_repo(&self) -> anyhow::Result<&ArexRepository> {
        self.repo.as_ref().ok_or_else(|| {
            anyhow::anyhow!("AREX_DATABASE_URL is required when 'arex' role is enabled")
        })
    }

    pub fn repo_or_envelope(&self) -> Result<&ArexRepository, Box<Response>> {
        self.arex_repo().ok_or_else(|| {
            Box::new(crate::envelope::envelope_err(
                crate::envelope::RESPONSE_CODE_EXCEPTION,
                "Arex database is not configured",
            ))
        })
    }

    pub fn case_store(&self) -> &dyn ReplayCaseStore {
        &*self.case_store
    }

    pub async fn extensions_claim_arex(&self) -> bool {
        self.extensions.claims_route("/v1/arex").await
    }

    pub fn can_serve_local_arex_cases(&self) -> bool {
        self.auth_config.mode == ArexAuthMode::Local
    }

    pub fn include_arex_mcp_tools(&self) -> bool {
        self.auth_config.mode == ArexAuthMode::Local
    }
}

impl HasArexAuthConfig for ArexState {
    fn arex_auth_config(&self) -> &ArexAuthConfig {
        &self.auth_config
    }

    fn gateway_app_state(&self) -> Option<&GatewayAppState> {
        Some(&self.gateway)
    }
}

/// Build the unified `thelake` + Explorer Admin + Portable Replay router and shared state for one binary.
pub async fn create_unified_app(
    config: Arc<Config>,
    control_plane: Option<ControlPlaneRuntime>,
    repo: ArexRepository,
    auth_config: ArexAuthConfig,
) -> anyhow::Result<(Router, AppState, ArexState)> {
    create_unified_app_with_repository(
        config,
        control_plane,
        auth_config,
        None,
        &crate::roles::ServerRoleSet::all(),
        Some(repo),
    )
    .await
}

/// Build the unified router and shared state with an optional explicit [`GatewayState`].
pub async fn create_unified_app_with_gateway(
    config: Arc<Config>,
    control_plane: Option<ControlPlaneRuntime>,
    auth_config: ArexAuthConfig,
    gateway: Option<GatewayState>,
) -> anyhow::Result<(Router, AppState, ArexState)> {
    create_unified_app_with_gateway_and_roles(
        config,
        control_plane,
        auth_config,
        gateway,
        &crate::roles::ServerRoleSet::all(),
    )
    .await
}

async fn tempo_echo() -> &'static str {
    "echo"
}

async fn version_info() -> Json<Value> {
    Json(json!({
        "blackboxVersion": env!("CARGO_PKG_VERSION"),
        "embeddedThelakeSha": crate::EMBEDDED_THELAKE_SHA,
        "protocolSchemaVersion": softprobe_runtime::payload_policy::PROTOCOL_SCHEMA_VERSION,
    }))
}

fn recording_traces_ingest_router(state: ArexState) -> Router {
    Router::new()
        .route(
            "/v1/traces/recording",
            post(crate::otlp_bridge::otlp_recording_traces_ingest_handler),
        )
        .with_state(state)
}

fn thelake_query_routes() -> Router<AppState> {
    Router::new()
        .route("/v1/traces/search", post(traces::search_traces))
        .route("/v1/traces/details", post(traces::trace_details_post))
        .route("/v1/traces/{trace_id}", get(traces::get_trace))
        .route("/v1/spans/search", post(traces::search_spans))
        .route("/v1/spans/{span_id}", get(traces::get_span))
        .route("/v1/sessions/search", post(sessions::search_sessions))
        .route("/v1/sessions/details", post(sessions::session_details_post))
        .route(
            "/v1/sessions/summary/rebuild",
            post(sessions::rebuild_session_summary),
        )
        .route("/v1/sessions/{session_id}", get(sessions::get_session))
        .route(
            "/v1/sessions/{session_id}/recording",
            get(sessions::get_session_recording),
        )
        .route("/v1/fields", get(fields::fields))
        .route("/v1/fields/{field}/values", get(fields::field_values))
        .route("/v1/query/sql", post(debug_sql::execute_sql))
        .route("/api/echo", get(tempo_echo))
        .merge(tempo::tempo_routes())
        .merge(loki::loki_routes())
        .merge(stubs::compat_stub_routes())
}

/// Build the internal `thelake` query + Grafana compat router used by in-process callers
/// (`blackbox_mcp` and `gateway/ops`) regardless of which HTTP roles are exposed externally.
pub fn build_internal_thelake_query_router(state: AppState) -> Router {
    thelake_query_routes()
        .route(
            "/v1/score-configs",
            get(scores::list_score_configs).post(scores::create_score_config),
        )
        .with_state(state)
}

fn resolve_assertion_secret_from_gateway(gw: &GatewayConfig) -> Option<String> {
    let s = gw.assertion_hmac_secret.trim();
    if gw.auth_mode == ArexAuthMode::Local || gw.dev_fixtures {
        if s.is_empty() {
            Some(DEV_ASSERTION_SECRET.to_string())
        } else {
            Some(s.to_string())
        }
    } else if s.is_empty() || s == DEV_ASSERTION_SECRET {
        None
    } else {
        Some(s.to_string())
    }
}

/// Build the role-filtered unified router and shared state with extension discovery from config/env.
pub async fn create_unified_app_with_gateway_and_roles(
    config: Arc<Config>,
    control_plane: Option<ControlPlaneRuntime>,
    auth_config: ArexAuthConfig,
    gateway: Option<GatewayState>,
    roles: &crate::roles::ServerRoleSet,
) -> anyhow::Result<(Router, AppState, ArexState)> {
    create_unified_app_with_repository(config, control_plane, auth_config, gateway, roles, None)
        .await
}

pub async fn create_unified_app_with_repository(
    config: Arc<Config>,
    control_plane: Option<ControlPlaneRuntime>,
    auth_config: ArexAuthConfig,
    gateway: Option<GatewayState>,
    roles: &crate::roles::ServerRoleSet,
    repo: Option<ArexRepository>,
) -> anyhow::Result<(Router, AppState, ArexState)> {
    let http_client = default_replay_http_client()?;
    let ext_configs = load_extension_configs_from_env_and_files();
    let extensions = ExtensionHost::connect_from_entries(ext_configs, http_client.clone()).await?;
    create_unified_app_with_extensions_inner(
        config,
        control_plane,
        auth_config,
        gateway,
        roles,
        repo,
        extensions,
    )
    .await
}

/// Build the role-filtered unified router and shared state with an explicit [`ExtensionHost`].
pub async fn create_unified_app_with_extensions(
    config: Arc<Config>,
    control_plane: Option<ControlPlaneRuntime>,
    auth_config: ArexAuthConfig,
    gateway: Option<GatewayState>,
    roles: &crate::roles::ServerRoleSet,
    extensions: ExtensionHost,
) -> anyhow::Result<(Router, AppState, ArexState)> {
    create_unified_app_with_extensions_inner(
        config,
        control_plane,
        auth_config,
        gateway,
        roles,
        None,
        extensions,
    )
    .await
}

async fn create_unified_app_with_extensions_inner(
    config: Arc<Config>,
    control_plane: Option<ControlPlaneRuntime>,
    auth_config: ArexAuthConfig,
    gateway: Option<GatewayState>,
    roles: &crate::roles::ServerRoleSet,
    repo: Option<ArexRepository>,
    extensions: ExtensionHost,
) -> anyhow::Result<(Router, AppState, ArexState)> {
    let http_client = extensions.http_client().clone();
    let case_store: Arc<dyn ReplayCaseStore> = if let Some(pg) = &repo {
        Arc::new(PostgresCaseStore::new(pg.clone()))
    } else if auth_config.mode == ArexAuthMode::Local {
        let cases_dir = auth_config.local_cases_dir.clone().unwrap_or_else(|| {
            std::env::temp_dir().join(format!("blackbox-cases-{}", auth_config.local_workspace_id))
        });
        let policies_path = cases_dir
            .parent()
            .unwrap_or(&cases_dir)
            .join("policies.yaml");
        Arc::new(
            LocalFileCaseStore::new(cases_dir, policies_path)
                .with_workspace_id(auth_config.local_workspace_id),
        )
    } else {
        Arc::new(UnavailableCaseStore)
    };

    let gateway_state = match gateway {
        Some(mut gw) => {
            gw.config.auth_mode = auth_config.mode;
            gw.config.local_workspace_id = auth_config.local_workspace_id;
            gw
        }
        None => {
            let mut cfg = GatewayConfig::from_env()?;
            cfg.auth_mode = auth_config.mode;
            cfg.local_workspace_id = auth_config.local_workspace_id;
            GatewayState::new(cfg, http_client.clone())
        }
    };

    let assertion_secret = resolve_assertion_secret_from_gateway(&gateway_state.config);
    let span_hook: Arc<dyn softprobe_runtime::ingest::SpanCommitHook> =
        Arc::new(ExtensionSpanHook::new(extensions.clone(), assertion_secret));

    let thelake_roles = roles.to_thelake_roles();
    let mut runtime_roles = thelake_roles.clone();
    // MCP reads telemetry, and score writes read their configuration and deduplication keys.
    if roles.has_mcp() || roles.has_ingest() || roles.has_admin() {
        runtime_roles.insert(softprobe_runtime::roles::ThelakeRole::Query);
    }
    // The admin listener writes score definitions and promoted schemas.
    if roles.has_admin() {
        runtime_roles.insert(softprobe_runtime::roles::ThelakeRole::Ingest);
    }
    let (mut thelake_router, thelake_state) = api::create_router_with_runtime_roles_and_hooks(
        config.clone(),
        control_plane,
        &thelake_roles,
        &runtime_roles,
        vec![span_hook],
    )
    .await?;
    if roles.has_query() {
        thelake_router = thelake_router.route("/api/echo", get(tempo_echo));
    }

    if auth_config.mode == ArexAuthMode::Local {
        thelake_state
            .workspaces
            .provision_scope(ScopeProvisioningRequest {
                scope_id: auth_config.local_workspace_id.to_string(),
                metadata_schema: config.ducklake.effective_metadata_schema().to_string(),
                data_path: config.ducklake.data_path.clone(),
            })
            .await?;
        if roles.has_ingest() {
            let local_auth = local_workspace_auth(auth_config.local_workspace_id);
            let _ =
                crate::otlp_bridge::ensure_workspace_mocker_promotion(&thelake_state, &local_auth)
                    .await;
        }
    }

    let internal_thelake_router = build_internal_thelake_query_router(thelake_state.clone());
    let gateway_app = GatewayAppState::new(
        gateway_state,
        thelake_state.clone(),
        internal_thelake_router,
    );
    if auth_config.mode == ArexAuthMode::Local && (roles.has_admin() || roles.has_ui()) {
        let _ = gateway_app
            .ensure_local_workspace_row(auth_config.local_workspace_id.as_uuid())
            .await;
    }

    let arex_state = ArexState {
        thelake: thelake_state.clone(),
        thelake_router: thelake_router.clone(),
        roles: roles.clone(),
        case_store,
        sessions: ReplaySessionStore::for_server(repo.clone()),
        repo,
        agent_dispatch: Default::default(),
        tunnels: crate::schedule_api::TunnelRegistry::new(),
        injection: crate::injection::Hosted::default(),
        recent_traces: crate::otlp_bridge::RecentTraceIngestRegistry::default(),
        extensions,
        auth_config,
        http_client,
        gateway: gateway_app,
    };

    let max_body = config.server.max_body_size;
    let authed_thelake = thelake_router
        .route_layer(from_fn_with_state(
            (arex_state.clone(), max_body),
            unified_otlp_intercept_middleware,
        ))
        .route_layer(from_fn_with_state(
            arex_state.clone(),
            unified_thelake_auth_middleware,
        ))
        .route_layer(from_fn_with_state(
            arex_state.clone(),
            prefer_extension_before_thelake,
        ));

    let mut app = authed_thelake.merge(Router::new().route("/v1/version", get(version_info)));
    if roles.has_ingest() {
        let metrics_ingest = Router::new()
            .route(
                "/v1/metrics",
                post(crate::otlp_bridge::otlp_metrics_ingest_handler),
            )
            .with_state(arex_state.clone())
            .route_layer(from_fn_with_state(
                arex_state.clone(),
                unified_thelake_auth_middleware,
            ));
        app = app
            .merge(metrics_ingest)
            .merge(recording_traces_ingest_router(arex_state.clone()));
    }
    if roles.has_query() && arex_state.repo.is_some() {
        app = app.merge(persisted_arex_routes(arex_state.clone()));
    } else if arex_state.repo.is_none()
        && arex_state.auth_config.mode == ArexAuthMode::Local
        && (roles.has_query() || roles.has_mcp() || roles.has_ui())
    {
        app = app.merge(local_arex_or_extension_routes(arex_state.clone()));
    }
    if roles.has_query() || roles.has_mcp() || arex_state.auth_config.mode == ArexAuthMode::Local {
        app = app.merge(portable_replay_routes(arex_state.clone()));
    }
    if roles.has_admin() {
        app = app.merge(admin_api_routes_without_auth_config(
            arex_state.gateway.clone(),
        ));
    }
    if roles.has_mcp() {
        app = app
            .merge(blackbox_mcp_oauth_routes(arex_state.gateway.clone()))
            .merge(unified_mcp_routes(UnifiedMcpState {
                arex: arex_state.clone(),
                include_blackbox: true,
                include_arex: arex_state.include_arex_mcp_tools(),
            }));
    }
    if roles.has_admin() || roles.has_ui() {
        app = app.merge(
            Router::new()
                .route(
                    "/api/auth/config",
                    get(crate::gateway::middleware::auth_config_handler),
                )
                .with_state(arex_state.gateway.clone()),
        );
    }
    let app = app
        .fallback_service(
            Router::new()
                .fallback(extension_proxy_or_not_found)
                .with_state(arex_state.clone()),
        )
        .layer(
            ServiceBuilder::new()
                .layer(TraceLayer::new_for_http())
                .layer(CorsLayer::permissive())
                .layer(RequestDecompressionLayer::new())
                .layer(DefaultBodyLimit::max(max_body))
                .into_inner(),
        );

    Ok((app, thelake_state, arex_state))
}

/// Build the role-filtered `thelake` API + stateless Blackbox MCP listener.
pub fn create_thelake_blackbox_mcp_app(state: ArexState, max_body: usize) -> Router {
    let mut app = state
        .thelake_router
        .clone()
        .route_layer(from_fn_with_state(
            (state.clone(), max_body),
            unified_otlp_intercept_middleware,
        ))
        .route_layer(from_fn_with_state(
            state.clone(),
            unified_thelake_auth_middleware,
        ))
        .route_layer(from_fn_with_state(
            state.clone(),
            prefer_extension_before_thelake,
        ))
        .merge(Router::new().route("/v1/version", get(version_info)));

    if state.roles.has_ingest() {
        let metrics_ingest = Router::new()
            .route(
                "/v1/metrics",
                post(crate::otlp_bridge::otlp_metrics_ingest_handler),
            )
            .with_state(state.clone())
            .route_layer(from_fn_with_state(
                state.clone(),
                unified_thelake_auth_middleware,
            ));
        app = app
            .merge(metrics_ingest)
            .merge(recording_traces_ingest_router(state.clone()));
    }

    if state.roles.has_mcp()
        || state.roles.has_query()
        || state.auth_config.mode == ArexAuthMode::Local
    {
        app = app.merge(portable_replay_routes(state.clone()));
    }

    if state.roles.has_mcp() {
        app = app
            .merge(unified_mcp_routes(UnifiedMcpState {
                arex: state.clone(),
                include_blackbox: true,
                include_arex: state.include_arex_mcp_tools(),
            }))
            .merge(blackbox_mcp_oauth_routes(state.gateway.clone()));
    }

    app.fallback_service(
        Router::new()
            .fallback(extension_proxy_or_not_found)
            .with_state(state),
    )
    .layer(
        ServiceBuilder::new()
            .layer(TraceLayer::new_for_http())
            .layer(CorsLayer::permissive())
            .layer(RequestDecompressionLayer::new())
            .layer(DefaultBodyLimit::max(max_body))
            .into_inner(),
    )
}

/// Build the standalone Blackbox web app router (`blackbox.softprobe.ai`) with
/// direct OTLP/query endpoints, Explorer Admin API, Blackbox `/mcp`, and embedded SPA.
pub fn create_blackbox_ui_app(state: ArexState, max_body: usize) -> Router {
    let health_routes = Router::new()
        .route("/health", get(health::health_check))
        .route("/ready", get(health::ready_check))
        .route("/v1/version", get(version_info))
        .with_state(state.thelake.clone());

    let mut app = Router::new().merge(health_routes);

    if state.roles.has_ingest() {
        let direct_ingest = Router::new()
            .route("/v1/traces", post(ingest::ingest_traces))
            .route("/v1/logs", post(ingest::ingest_logs))
            .route("/v1/scores", post(scores::create_score))
            .with_state(state.thelake.clone())
            .route_layer(from_fn_with_state(
                (state.clone(), max_body),
                unified_otlp_intercept_middleware,
            ))
            .route_layer(from_fn_with_state(
                state.clone(),
                unified_thelake_auth_middleware,
            ));

        let metrics_ingest = Router::new()
            .route(
                "/v1/metrics",
                post(crate::otlp_bridge::otlp_metrics_ingest_handler),
            )
            .with_state(state.clone())
            .route_layer(from_fn_with_state(
                state.clone(),
                unified_thelake_auth_middleware,
            ));

        app = app
            .merge(direct_ingest)
            .merge(metrics_ingest)
            .merge(recording_traces_ingest_router(state.clone()));
    }

    if state.roles.has_query() {
        let direct_query = thelake_query_routes()
            .with_state(state.thelake.clone())
            .route_layer(from_fn_with_state(
                state.clone(),
                unified_thelake_auth_middleware,
            ))
            .route_layer(from_fn_with_state(
                state.clone(),
                prefer_extension_before_thelake,
            ));

        app = app.merge(direct_query);
    }

    if state.roles.has_admin() {
        let thelake_admin = Router::new()
            .route(
                "/v1/score-configs",
                get(scores::list_score_configs).post(scores::create_score_config),
            )
            .merge(api::control::admin_routes())
            .with_state(state.thelake.clone())
            .route_layer(from_fn_with_state(
                state.clone(),
                unified_thelake_auth_middleware,
            ));

        app = app
            .merge(thelake_admin)
            .merge(admin_api_routes_without_auth_config(state.gateway.clone()));
    }

    if state.roles.has_mcp() {
        app = app
            .merge(unified_mcp_routes(UnifiedMcpState {
                arex: state.clone(),
                include_blackbox: true,
                include_arex: state.include_arex_mcp_tools(),
            }))
            .merge(blackbox_mcp_oauth_routes(state.gateway.clone()));
    }

    if state.repo.is_none() && state.auth_config.mode == ArexAuthMode::Local {
        app = app.merge(local_arex_or_extension_routes(state.clone()));
    }
    if state.roles.has_query()
        || state.roles.has_mcp()
        || state.auth_config.mode == ArexAuthMode::Local
    {
        app = app.merge(portable_replay_routes(state.clone()));
    }

    if state.roles.has_admin() || state.roles.has_ui() {
        app = app.merge(
            Router::new()
                .route(
                    "/api/auth/config",
                    get(crate::gateway::middleware::auth_config_handler),
                )
                .with_state(state.gateway.clone()),
        );
    }

    app.merge(blackbox_ui_static_routes(state.gateway.clone()))
        .fallback_service(
            Router::new()
                .fallback(blackbox_ui_or_extension_fallback)
                .with_state(state),
        )
        .layer(
            ServiceBuilder::new()
                .layer(TraceLayer::new_for_http())
                .layer(CorsLayer::permissive())
                .layer(RequestDecompressionLayer::new())
                .layer(DefaultBodyLimit::max(max_body))
                .into_inner(),
        )
}

async fn extension_proxy_or_not_found(
    State(state): State<ArexState>,
    req: axum::extract::Request,
) -> Response {
    match extension_proxy_fallback(State(state), req).await {
        Some(resp) => resp,
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn blackbox_ui_or_extension_fallback(
    State(state): State<ArexState>,
    req: axum::extract::Request,
) -> Response {
    let method = req.method().clone();
    let uri = req.uri().clone();
    let hosted = explorer_is_hosted(&state.gateway);
    if let Some(resp) = extension_proxy_fallback(State(state), req).await {
        return resp;
    }
    blackbox_ui_spa_fallback(method, uri, hosted).await
}

async fn prefer_extension_for_arex_middleware(
    State(state): State<ArexState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = req.uri().path().to_string();
    if let Some((ext, m)) = state.extensions.match_route(&path).await {
        return proxy_explicit_extension_request(&state, ext, m.auth, m.upstream_path, req).await;
    }
    next.run(req).await
}

async fn prefer_extension_before_thelake(
    State(state): State<ArexState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = req.uri().path();
    // Tempo compat owns `GET /api/traces/{trace_id}`; non-GET extension endpoints such as
    // `POST /api/traces/find-by-attr` share that 3-segment shape and would otherwise hit Axum 405.
    if *req.method() != Method::GET && path.starts_with("/api/traces/") {
        if let Some((ext, m)) = state.extensions.match_route(path).await {
            return proxy_explicit_extension_request(&state, ext, m.auth, m.upstream_path, req)
                .await;
        }
    }
    next.run(req).await
}

async fn unified_thelake_auth_middleware(
    State(state): State<ArexState>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let has_body = crate::gateway::middleware::request_has_body_framing(req.headers());
    match unified_thelake_auth_inner(state, req, next).await {
        Ok(res) => res,
        Err(res) => {
            crate::gateway::middleware::with_connection_close_if_unread_body(has_body, *res)
        }
    }
}

async fn unified_thelake_auth_inner(
    state: ArexState,
    mut req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<Response, Box<Response>> {
    let path = req.uri().path().to_string();
    if req.method() == Method::OPTIONS
        || !softprobe_runtime::api::auth::requires_runtime_auth(req.method(), &path)
    {
        return Ok(next.run(req).await);
    }

    match authenticate_telemetry_request(&state.gateway, &state.auth_config, &mut req).await? {
        DirectAuthOutcome::Authenticated => Ok(next.run(req).await),
        DirectAuthOutcome::FallbackRuntimeAuth => {
            runtime_auth_middleware(State(state.thelake), req, next)
                .await
                .map_err(|status| Box::new(status.into_response()))
        }
    }
}

fn is_public_arex_route(method: &Method, path: &str) -> bool {
    if *method == Method::OPTIONS {
        return true;
    }
    *method == Method::GET && matches!(path, "/vi/health" | "/vi/status" | "/v1/arex/ui-config")
}

async fn arex_auth_middleware(
    State(state): State<ArexState>,
    mut req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let path = req.uri().path().to_string();
    if is_public_arex_route(req.method(), &path) {
        return next.run(req).await;
    }
    let has_body = crate::gateway::middleware::request_has_body_framing(req.headers());
    if matches!(
        path.as_str(),
        "/api/config/agent/load"
            | "/api/config/agent/agentStatus"
            | "/api/replay/mq/poll"
            | "/api/config/agent/replay-sig/jwks"
            | "/api/replay/mq/ack"
            | "/api/storage/record/query"
            | "/api/storage/record/mockDecision"
            | "/api/storage/record/queryMockers"
            | "/api/storage/replay/realCallResult"
            | "/api/storage/record/invalidCase"
            | "/api/storage/record/invalidIncompleteRecord"
            | "/api/storage/code/manifest"
            | "/api/storage/code/blobs"
            | "/api/storage/code/texts"
            | "/api/storage/code/seal"
            | "/api/storage/code/seen"
    ) {
        if let Ok(agent) = crate::auth::resolve_recording_ingest_workspace_from_headers(
            req.headers(),
            &state.auth_config,
            Some(&state.gateway),
        ) {
            req.extensions_mut().insert(agent.workspace_auth.clone());
            req.extensions_mut().insert(agent);
            return next.run(req).await;
        }
    }
    match authenticate_arex_request(&state.gateway, &state.auth_config, &mut req).await {
        Ok(()) => crate::injection::intercept(&state, req, next)
            .await
            .into_response(),
        Err(res) => {
            crate::gateway::middleware::with_connection_close_if_unread_body(has_body, *res)
        }
    }
}

async fn unified_otlp_intercept_middleware(
    State((state, max_body)): State<(ArexState, usize)>,
    req: axum::extract::Request,
    next: axum::middleware::Next,
) -> Result<Response, StatusCode> {
    if req.method() != axum::http::Method::POST {
        return Ok(next.run(req).await);
    }
    let path = req.uri().path();
    if path != "/v1/traces" && path != "/v1/logs" {
        return Ok(next.run(req).await);
    }

    if state.auth_config.mode == ArexAuthMode::Supabase && path == "/v1/logs" {
        let ct = req
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();
        if ct.contains("protobuf") {
            let resp = next.run(req).await;
            return Ok(if resp.status().is_success() {
                crate::otlp_bridge::otlp_logs_protobuf_ok_response()
            } else {
                resp
            });
        }
        let (parts, req_body) = req.into_parts();
        let body = axum::body::to_bytes(req_body, max_body)
            .await
            .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
        if serde_json::from_slice::<Value>(&body)
            .ok()
            .is_some_and(|v| v.get("resourceLogs").is_some())
        {
            let rebuilt = axum::extract::Request::from_parts(parts, axum::body::Body::from(body));
            return Ok(next.run(rebuilt).await);
        }
        let ws_auth = match parts
            .extensions
            .get::<softprobe_runtime::authn::WorkspaceAuth>()
            .cloned()
        {
            Some(auth) => auth,
            None => return Ok(StatusCode::UNAUTHORIZED.into_response()),
        };
        return Ok(crate::otlp_bridge::handle_otlp_logs_http(
            &state,
            ws_auth,
            &parts.headers,
            body,
        )
        .await);
    }

    let ws_auth = match req
        .extensions()
        .get::<softprobe_runtime::authn::WorkspaceAuth>()
        .cloned()
    {
        Some(auth) => auth,
        None if state.auth_config.mode == ArexAuthMode::Local => {
            local_workspace_auth(state.auth_config.local_workspace_id)
        }
        None => return Ok(StatusCode::UNAUTHORIZED.into_response()),
    };
    let headers = req.headers().clone();
    let is_traces = path == "/v1/traces";
    let body = axum::body::to_bytes(req.into_body(), max_body)
        .await
        .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;

    if is_traces {
        Ok(crate::otlp_bridge::handle_otlp_traces_http(&state, ws_auth, &headers, body).await)
    } else {
        Ok(crate::otlp_bridge::handle_otlp_logs_http(&state, ws_auth, &headers, body).await)
    }
}

async fn arex_ui_config_handler(State(state): State<ArexState>) -> Json<Value> {
    let auth_mode = match state.auth_config.mode {
        ArexAuthMode::Local => "local",
        ArexAuthMode::Supabase => "supabase",
    };
    let mut body = json!({
        "authMode": auth_mode,
    });
    if state.auth_config.mode == ArexAuthMode::Local {
        body["localWorkspaceId"] = json!(state.auth_config.local_workspace_id.to_string());
    }
    Json(body)
}

fn persisted_arex_routes(state: ArexState) -> Router {
    core_replay_routes_without_auth()
        .route("/v1/arex/ui-config", get(arex_ui_config_handler))
        .merge(crate::injection::hosted_routes(&state))
        .merge(crate::control_plane::control_plane_routes())
        .merge(crate::control_ext::control_ext_routes())
        .merge(crate::storage_routes::storage_and_trace_routes())
        .merge(crate::storage_ext::storage_ext_routes())
        .merge(crate::testcase_v1::testcase_v1_routes())
        .merge(crate::policy_api::compare_and_policy_routes())
        .merge(crate::schedule_api::schedule_and_tunnel_routes())
        .merge(crate::report_and_triage::report_and_triage_routes())
        .with_state(state.clone())
        .route_layer(from_fn_with_state(state, arex_auth_middleware))
}

/// Core portable `/v1/arex/*` routes backed by [`ReplayCaseStore`] (local YAML files), yielding to
/// an extension when registered.
pub fn local_arex_or_extension_routes(state: ArexState) -> Router {
    core_replay_routes_without_auth()
        .with_state(state.clone())
        .route_layer(from_fn_with_state(state.clone(), arex_auth_middleware))
        .route_layer(from_fn_with_state(
            state,
            prefer_extension_for_arex_middleware,
        ))
}

/// Core portable replay routes backed by [`ReplayCaseStore`] (`/v1/arex/*`, `/v1/replay/execute`,
/// `/api/storage/record/query`).
pub fn core_replay_routes(state: ArexState) -> Router {
    core_replay_routes_without_auth()
        .merge(agent_replay_routes())
        .with_state(state.clone())
        .route_layer(from_fn_with_state(state, arex_auth_middleware))
}

/// Use the bound execution for decisions, preloads and the final dependency query.
fn agent_replay_routes() -> Router<ArexState> {
    Router::new()
        .route(
            "/api/storage/replay/realCallResult",
            post(crate::storage_routes::real_call_result_handler),
        )
        .route("/v1/replay/execute", post(execute_portable_replay_handler))
        .route(
            "/api/storage/record/query",
            post(hybrid_mocker_query_handler),
        )
        .route(
            "/api/storage/record/mockDecision",
            post(crate::storage_routes::mock_decision_handler),
        )
        .route(
            "/api/storage/record/queryMockers",
            post(crate::storage_routes::query_mockers_zstd_handler),
        )
}

pub fn portable_replay_routes(state: ArexState) -> Router {
    agent_replay_routes()
        .with_state(state.clone())
        .route_layer(from_fn_with_state(state, arex_auth_middleware))
}

fn core_replay_routes_without_auth() -> Router<ArexState> {
    Router::new()
        .route(
            "/v1/arex/test-cases",
            get(list_test_cases_handler).post(upsert_test_case_handler),
        )
        .route(
            "/v1/arex/test-cases/from-trace",
            post(promote_trace_handler),
        )
        .route(
            "/v1/arex/test-cases/{id}",
            get(get_test_case_handler)
                .put(put_test_case_handler)
                .delete(delete_test_case_handler),
        )
        .route(
            "/v1/arex/policies",
            get(list_policies_handler).post(upsert_policy_handler),
        )
        .route("/v1/arex/policies/{id}", delete(delete_policy_handler))
        .route(
            "/v1/arex/replay-plans",
            get(list_replay_plans_handler).post(create_replay_plan_handler),
        )
        .route("/v1/arex/replay-plans/{id}", get(get_replay_plan_handler))
        .route(
            "/v1/arex/replay-plans/{id}/execute",
            post(execute_replay_plan_handler),
        )
        .route(
            "/v1/arex/compare-results",
            get(list_compare_results_handler),
        )
}

/// Build standalone HTTP mocker listener router (`POST /api/storage/record/query`) for `blackbox replay --mock-listen`.
pub fn build_standalone_mocker_router(
    sessions: ReplaySessionStore,
    workspace_id: WorkspaceId,
) -> Router {
    Router::new()
        .route(
            "/api/storage/record/query",
            post(
                |State((sessions, workspace_id)): State<(ReplaySessionStore, WorkspaceId)>,
                 headers: HeaderMap,
                 body: Bytes| async move {
                    handle_mocker_query_inner(&sessions, workspace_id, &headers, body)
                },
            ),
        )
        .with_state((sessions, workspace_id))
}

#[derive(Debug)]
pub struct HttpApiError {
    pub(crate) status: StatusCode,
    pub(crate) message: String,
}

impl HttpApiError {
    fn bad_request(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: msg.into(),
        }
    }

    fn not_found(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            message: msg.into(),
        }
    }

    fn forbidden(msg: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            message: msg.into(),
        }
    }

    fn internal(err: impl std::fmt::Display) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: err.to_string(),
        }
    }
}

impl IntoResponse for HttpApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({
                "error": self.message,
            })),
        )
            .into_response()
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertTestCaseRequest {
    pub id: Option<String>,
    pub service_name: String,
    pub operation_name: Option<String>,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub labels: Vec<String>,
    pub suite_name: Option<String>,
    #[serde(default = "default_synthetic_source")]
    pub source: TestCaseSource,
    pub source_trace_id: Option<String>,
    pub source_session_id: Option<String>,
    pub environment: Option<i32>,
    pub version: Option<String>,
    pub payload: TestCasePayload,
}

fn default_synthetic_source() -> TestCaseSource {
    TestCaseSource::Synthetic
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListTestCasesQuery {
    pub service_name: Option<String>,
    pub suite_name: Option<String>,
    pub operation_name: Option<String>,
    pub source: Option<String>,
    pub source_trace_id: Option<String>,
    /// Comma-separated semantic labels (`checkout,smoke`).
    pub labels: Option<String>,
    pub query: Option<String>,
    pub limit: Option<usize>,
}

async fn upsert_test_case_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<UpsertTestCaseRequest>,
) -> Result<(StatusCode, Json<TestCase>), HttpApiError> {
    let _ws = state
        .thelake
        .workspace_for_auth(&bound.workspace_auth)
        .await
        .map_err(HttpApiError::internal)?;

    let id = match req.id {
        Some(raw) => validate_record_id("id", &raw, 255)
            .map_err(|e| HttpApiError::bad_request(e.to_string()))?,
        None => format!("tc-{}", Uuid::new_v4().simple()),
    };
    let service_name = ServiceName::parse(&req.service_name)
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let title = validate_record_id("title", &req.title, 512)
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let now = Utc::now();

    let saved = state
        .case_store()
        .upsert_test_case(&TestCase {
            workspace_id: bound.workspace_id,
            id,
            service_name,
            operation_name: req.operation_name,
            title,
            description: req.description,
            labels: req.labels,
            suite_name: req.suite_name,
            source: req.source,
            source_trace_id: req.source_trace_id,
            source_session_id: req.source_session_id,
            environment: req.environment,
            version: req.version,
            payload: req.payload,
            created_at: now,
            updated_at: now,
        })
        .await
        .map_err(HttpApiError::internal)?;

    Ok((StatusCode::CREATED, Json(saved)))
}

async fn put_test_case_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
    Json(mut req): Json<UpsertTestCaseRequest>,
) -> Result<Json<TestCase>, HttpApiError> {
    req.id = Some(id);
    let (_, body) = upsert_test_case_handler(State(state), bound, Json(req)).await?;
    Ok(body)
}

async fn get_test_case_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Result<Json<TestCase>, HttpApiError> {
    let found = state
        .case_store()
        .get_test_case(bound.workspace_id, &id)
        .await
        .map_err(HttpApiError::internal)?
        .ok_or_else(|| HttpApiError::not_found(format!("test_case not found: {id}")))?;
    Ok(Json(found))
}

async fn list_test_cases_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<ListTestCasesQuery>,
) -> Result<Json<Value>, HttpApiError> {
    let service_name = query
        .service_name
        .as_deref()
        .map(ServiceName::parse)
        .transpose()
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let source = query
        .source
        .as_deref()
        .map(TestCaseSource::from_str)
        .transpose()
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let labels = query
        .labels
        .as_deref()
        .map(|s| {
            s.split(',')
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();

    let items = state
        .case_store()
        .list_test_cases(
            bound.workspace_id,
            &TestCaseFilter {
                service_name,
                suite_name: query.suite_name,
                operation_name: query.operation_name,
                source,
                source_trace_id: query.source_trace_id,
                labels,
                query: query.query,
                limit: query.limit.unwrap_or(100),
            },
        )
        .await
        .map_err(HttpApiError::internal)?;

    Ok(Json(json!({ "items": items })))
}

async fn delete_test_case_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Result<StatusCode, HttpApiError> {
    let deleted = state
        .case_store()
        .delete_test_case(bound.workspace_id, &id)
        .await
        .map_err(HttpApiError::internal)?;
    if deleted {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(HttpApiError::not_found(format!(
            "test_case not found: {id}"
        )))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromoteTraceRequest {
    pub id: Option<String>,
    pub trace_id: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub labels: Vec<String>,
    pub suite_name: Option<String>,
    pub service_name: Option<String>,
    pub from: Option<DateTime<Utc>>,
    pub to: Option<DateTime<Utc>>,
}

async fn promote_trace_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<PromoteTraceRequest>,
) -> Result<(StatusCode, Json<TestCase>), HttpApiError> {
    let trace_id = validate_record_id("trace_id", &req.trace_id, 255)
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let title = validate_record_id("title", &req.title, 512)
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let case_id = match req.id {
        Some(raw) => validate_record_id("id", &raw, 255)
            .map_err(|e| HttpApiError::bad_request(e.to_string()))?,
        None => format!("tc-{}", Uuid::new_v4().simple()),
    };
    let service_override = req
        .service_name
        .as_deref()
        .map(ServiceName::parse)
        .transpose()
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;

    let to_dt = req
        .to
        .unwrap_or_else(|| Utc::now() + ChronoDuration::minutes(5));
    let from_dt = req.from.unwrap_or_else(|| to_dt - ChronoDuration::days(30));

    let trace_detail = match traces::get_trace(
        State(state.thelake.clone()),
        Some(axum::Extension(bound.workspace_auth.clone())),
        Path(trace_id.clone()),
        Query(DetailQuery {
            from: Some(from_dt),
            to: Some(to_dt),
            limit: Some(1000),
            cursor: None,
            session_id: None,
        }),
    )
    .await
    {
        Ok(Json(detail)) => detail,
        Err(_) => {
            return Err(HttpApiError::not_found(format!(
                "trace not found in workspace: {trace_id}"
            )))
        }
    };

    let spans: Vec<Value> = trace_detail
        .spans
        .iter()
        .filter_map(|span| serde_json::to_value(span).ok())
        .collect();
    if spans.is_empty() {
        return Err(HttpApiError::not_found(format!(
            "trace not found in workspace: {trace_id}"
        )));
    }
    let spans = prepare_trace_spans_for_promotion(spans);

    let promoted = promote_trace_spans_to_test_case(
        PromoteTraceInput {
            workspace_id: bound.workspace_id,
            case_id,
            trace_id,
            title,
            description: req.description,
            labels: req.labels,
            suite_name: req.suite_name,
            service_override,
        },
        &spans,
    )
    .map_err(|e| HttpApiError::bad_request(e.to_string()))?;

    let saved = state
        .case_store()
        .upsert_test_case(&promoted)
        .await
        .map_err(HttpApiError::internal)?;
    Ok((StatusCode::CREATED, Json(saved)))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpsertPolicyRequest {
    pub id: Option<String>,
    pub service_name: String,
    pub kind: PolicyKind,
    pub operation_name: Option<String>,
    #[serde(default = "empty_json_object")]
    pub payload: Value,
}

fn empty_json_object() -> Value {
    json!({})
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListPoliciesQuery {
    pub service_name: Option<String>,
    pub kind: Option<String>,
}

async fn upsert_policy_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<UpsertPolicyRequest>,
) -> Result<(StatusCode, Json<ReplayPolicy>), HttpApiError> {
    let id = match req.id {
        Some(raw) => validate_record_id("id", &raw, 255)
            .map_err(|e| HttpApiError::bad_request(e.to_string()))?,
        None => format!("pol-{}", Uuid::new_v4().simple()),
    };
    let service_name = ServiceName::parse(&req.service_name)
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;

    let saved = state
        .case_store()
        .upsert_replay_policy(&ReplayPolicy {
            workspace_id: bound.workspace_id,
            id,
            service_name,
            kind: req.kind,
            operation_name: req.operation_name,
            payload: req.payload,
            updated_at: Utc::now(),
        })
        .await
        .map_err(HttpApiError::internal)?;
    Ok((StatusCode::CREATED, Json(saved)))
}

async fn list_policies_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<ListPoliciesQuery>,
) -> Result<Json<Value>, HttpApiError> {
    let service_name = query
        .service_name
        .as_deref()
        .map(ServiceName::parse)
        .transpose()
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let kind = query
        .kind
        .as_deref()
        .map(PolicyKind::from_str)
        .transpose()
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;

    let items = state
        .case_store()
        .list_replay_policies(bound.workspace_id, service_name.as_ref(), kind)
        .await
        .map_err(HttpApiError::internal)?;
    Ok(Json(json!({ "items": items })))
}

async fn delete_policy_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Result<StatusCode, HttpApiError> {
    let deleted = state
        .case_store()
        .delete_replay_policy(bound.workspace_id, &id)
        .await
        .map_err(HttpApiError::internal)?;
    if deleted {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(HttpApiError::not_found(format!(
            "replay_policy not found: {id}"
        )))
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateReplayPlanRequest {
    pub id: Option<String>,
    pub service_name: String,
    pub target_endpoint: String,
    #[serde(default)]
    pub config: ReplayPlanConfig,
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListReplayPlansQuery {
    pub service_name: Option<String>,
    pub limit: Option<usize>,
}

async fn create_replay_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<CreateReplayPlanRequest>,
) -> Result<(StatusCode, Json<ReplayPlan>), HttpApiError> {
    let id = match req.id {
        Some(raw) => validate_record_id("id", &raw, 255)
            .map_err(|e| HttpApiError::bad_request(e.to_string()))?,
        None => format!("plan-{}", Uuid::new_v4().simple()),
    };
    let service_name = ServiceName::parse(&req.service_name)
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let target_endpoint = validate_target_endpoint(
        &req.target_endpoint,
        state.auth_config.allow_private_targets,
    )
    .map_err(HttpApiError::bad_request)?;
    let now = Utc::now();

    let plan = ReplayPlan {
        workspace_id: bound.workspace_id,
        id,
        service_name,
        target_endpoint,
        status: ReplayPlanStatus::Pending,
        config: req.config,
        created_at: now,
        updated_at: now,
    };
    let saved = admit_replay_plan(&state, plan).await?;
    Ok((StatusCode::CREATED, Json(saved)))
}

pub(crate) async fn admit_replay_plan(
    state: &ArexState,
    mut plan: ReplayPlan,
) -> Result<ReplayPlan, HttpApiError> {
    // Only the schedule API binds operation IDs from operationCaseInfoList.
    plan.config.case_operation_ids.clear();
    let settings = &plan.config.mock_settings;
    if settings.has_actions() {
        let cases = crate::replay::load_plan_cases(state.case_store(), plan.workspace_id, &plan)
            .await
            .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
        settings
            .validate(
                plan.config.ignore_dependencies,
                cases.iter().filter_map(|c| c.operation_name.as_deref()),
            )
            .map_err(|err| HttpApiError::bad_request(err.to_string()))?;
    } else {
        settings
            .validate(plan.config.ignore_dependencies, std::iter::empty())
            .map_err(|err| HttpApiError::bad_request(err.to_string()))?;
    }
    if let Some(repo) = state.arex_repo() {
        plan.config
            .mock_settings
            .pin(repo, plan.workspace_id, &plan.service_name)
            .await
            .map_err(HttpApiError::internal)?;
    } else {
        let policies = state
            .case_store()
            .list_replay_policies(plan.workspace_id, Some(&plan.service_name), None)
            .await
            .map_err(HttpApiError::internal)?;
        plan.config
            .mock_settings
            .pin_local(&policies)
            .map_err(HttpApiError::internal)?;
    }
    state
        .case_store()
        .upsert_replay_plan(&plan)
        .await
        .map_err(HttpApiError::internal)
}

async fn get_replay_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
) -> Result<Json<Value>, HttpApiError> {
    let store = state.case_store();
    let plan = store
        .get_replay_plan(bound.workspace_id, &id)
        .await
        .map_err(HttpApiError::internal)?
        .ok_or_else(|| HttpApiError::not_found(format!("replay_plan not found: {id}")))?;
    let items = store
        .list_replay_plan_items(bound.workspace_id, &id)
        .await
        .map_err(HttpApiError::internal)?;
    Ok(Json(json!({
        "plan": plan,
        "items": items,
    })))
}

async fn list_replay_plans_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<ListReplayPlansQuery>,
) -> Result<Json<Value>, HttpApiError> {
    let service_name = query
        .service_name
        .as_deref()
        .map(ServiceName::parse)
        .transpose()
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let items = state
        .case_store()
        .list_replay_plans(
            bound.workspace_id,
            service_name.as_ref(),
            query.limit.unwrap_or(50),
        )
        .await
        .map_err(HttpApiError::internal)?;
    Ok(Json(json!({ "items": items })))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExecutePlanQuery {
    #[serde(default)]
    pub mode: Option<String>,
    #[serde(default)]
    pub async_execution: Option<bool>,
}

async fn execute_replay_plan_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Path(id): Path<String>,
    Query(query): Query<ExecutePlanQuery>,
) -> Result<Response, HttpApiError> {
    let run_async = query.async_execution == Some(true)
        || query
            .mode
            .as_deref()
            .is_some_and(|m| m.eq_ignore_ascii_case("async"));
    let store = state.case_store();
    if run_async {
        let Some(plan) = store
            .get_replay_plan(bound.workspace_id, &id)
            .await
            .map_err(HttpApiError::internal)?
        else {
            return Err(HttpApiError::not_found(format!(
                "replay_plan not found: {id}"
            )));
        };
        drop(spawn_replay_plan_execution(
            state.clone(),
            plan.workspace_id,
            plan.id.clone(),
        ));
        return Ok((
            StatusCode::ACCEPTED,
            Json(ReplayExecutionReport {
                plan,
                items: Vec::new(),
                results: Vec::new(),
            }),
        )
            .into_response());
    }

    let ctx = WorkspaceContext::from_bound_with_config(&bound, &state.auth_config);
    let report =
        execute_replay_plan_for_context(store, &state.sessions, &state.http_client, &ctx, &id)
            .await
            .map_err(HttpApiError::internal)?;
    Ok(Json(report).into_response())
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutePortableReplayHttpRequest {
    pub cases: Vec<ReplayCaseDocument>,
    pub target_endpoint: String,
    #[serde(default)]
    pub policies: Vec<ReplayPolicy>,
    #[serde(default)]
    pub ignore_dependencies: bool,
    #[serde(flatten)]
    pub mock_settings: crate::mocker::MockSettings,
}

async fn execute_portable_replay_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Json(req): Json<ExecutePortableReplayHttpRequest>,
) -> Result<Json<ReplayExecutionReport>, HttpApiError> {
    if req.cases.is_empty() {
        return Err(HttpApiError::bad_request(
            "at least one ReplayCase is required",
        ));
    }
    let target_endpoint = validate_target_endpoint(
        &req.target_endpoint,
        state.auth_config.allow_private_targets,
    )
    .map_err(HttpApiError::bad_request)?;

    let mut cases = Vec::with_capacity(req.cases.len());
    for doc in &req.cases {
        let (test_case, policies, cel) = doc
            .into_test_case(bound.workspace_id)
            .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
        cases.push(PortableReplayCaseInput {
            test_case,
            policies,
            cel,
        });
    }

    let mut workspace_policies = state
        .case_store()
        .list_replay_policies(bound.workspace_id, None, None)
        .await
        .map_err(HttpApiError::internal)?;
    for mut extra in req.policies {
        extra.workspace_id = bound.workspace_id;
        workspace_policies.push(extra);
    }

    let mock_settings = req.mock_settings;
    mock_settings
        .validate(
            req.ignore_dependencies,
            cases
                .iter()
                .filter_map(|c| c.test_case.operation_name.as_deref()),
        )
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    let report = execute_portable_cases(
        &state.sessions,
        &state.http_client,
        bound.workspace_id,
        PortableReplayRequest {
            cases,
            target_endpoint,
            policies: workspace_policies,
            ignore_dependencies: req.ignore_dependencies,
            mock_settings,
            allow_private_targets: state.auth_config.allow_private_targets,
        },
    )
    .await
    .map_err(HttpApiError::internal)?;
    Ok(Json(report))
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListCompareResultsQuery {
    pub plan_id: Option<String>,
    pub case_id: Option<String>,
    pub limit: Option<usize>,
}

async fn list_compare_results_handler(
    State(state): State<ArexState>,
    bound: BoundWorkspace,
    Query(query): Query<ListCompareResultsQuery>,
) -> Result<Json<Value>, HttpApiError> {
    let items = state
        .case_store()
        .list_compare_results(
            bound.workspace_id,
            query.plan_id.as_deref(),
            query.case_id.as_deref(),
            query.limit.unwrap_or(100),
        )
        .await
        .map_err(HttpApiError::internal)?;
    Ok(Json(json!({ "items": items })))
}

/// Zstd `SpMocker` endpoint compatible with `sp-obi` and `sp-agent-java` (`POST /api/storage/record/query`).
/// Checks local portable `ReplaySessionStore` first, otherwise delegates to a claimed extension.
async fn hybrid_mocker_query_handler(
    State(state): State<ArexState>,
    req: axum::extract::Request,
) -> Result<Response, HttpApiError> {
    let (parts, req_body) = req.into_parts();
    let ws_id = parts
        .extensions
        .get::<WorkspaceAuth>()
        .and_then(|auth| WorkspaceId::from_str(&auth.workspace_id).ok())
        .unwrap_or(state.auth_config.local_workspace_id);
    let body = axum::body::to_bytes(req_body, MAX_MOCKER_DECOMPRESSED_BYTES)
        .await
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;

    let is_local_session = if body.is_empty() {
        false
    } else if let Ok(decoded) = decode_mocker_request(&body, MAX_MOCKER_DECOMPRESSED_BYTES) {
        decoded
            .replay_id
            .as_deref()
            .is_some_and(|rid| state.sessions.contains_replay_session(ws_id, rid))
    } else {
        false
    };

    if is_local_session {
        return handle_mocker_query_inner(&state.sessions, ws_id, &parts.headers, body);
    }

    if let Some((ext, m)) = state
        .extensions
        .match_route("/api/storage/record/query")
        .await
    {
        let rebuilt = axum::extract::Request::from_parts(parts, Body::from(body));
        return Ok(
            proxy_explicit_extension_request(&state, ext, m.auth, m.upstream_path, rebuilt).await,
        );
    }

    handle_mocker_query_inner(&state.sessions, ws_id, &parts.headers, body)
}

fn handle_mocker_query_inner(
    sessions: &ReplaySessionStore,
    workspace_id: WorkspaceId,
    headers: &HeaderMap,
    body: Bytes,
) -> Result<Response, HttpApiError> {
    let strategy_code = headers
        .get(HEADER_MOCK_STRATEGY_CODE)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<i32>().ok())
        .unwrap_or(0);

    if body.is_empty() {
        return Ok(zstd_octet_response(
            EMPTY_INSTANCE_ZSTD_BYTES.to_vec(),
            false,
        ));
    }

    let mut request: SpMocker = decode_mocker_request(&body, MAX_MOCKER_DECOMPRESSED_BYTES)
        .map_err(|e| HttpApiError::bad_request(e.to_string()))?;
    if let Some(app) = headers
        .get("sp-app-id")
        .and_then(|v| v.to_str().ok())
        .filter(|a| !a.is_empty())
    {
        if request.app_id.as_deref().is_some_and(|body| body != app) {
            return Err(HttpApiError::forbidden("conflicting app id"));
        }
        request.app_id = Some(app.to_owned());
    }

    let decision = sessions
        .handle_query_checked(
            workspace_id,
            request,
            MockMatchStrategy::from_code(strategy_code),
        )
        .map_err(|status| match status {
            StatusCode::FORBIDDEN => {
                HttpApiError::forbidden("replay session or service scope mismatch")
            }
            _ => HttpApiError::bad_request("invalid replay scope"),
        })?;

    match decision {
        Some(MockQueryDecision::EntryRecorded(echo)) | Some(MockQueryDecision::Hit(echo)) => {
            let compressed = encode_zstd_json(&echo).map_err(HttpApiError::internal)?;
            Ok(zstd_octet_response(compressed, false))
        }
        Some(MockQueryDecision::SkipMock {
            real_call_id: Some(id),
        }) => {
            let marker =
                json!({"targetResponse":{"attributes":{"skipMock":true,"spRealCallId":id}}});
            Ok(zstd_octet_response(
                encode_zstd_json(&marker).map_err(HttpApiError::internal)?,
                false,
            ))
        }
        Some(MockQueryDecision::SkipMock { real_call_id: None }) => Ok(zstd_octet_response(
            REPLAY_SKIP_MOCK_ZSTD_BYTES.to_vec(),
            false,
        )),
        Some(MockQueryDecision::Miss) | None => Ok(zstd_octet_response(
            EMPTY_INSTANCE_ZSTD_BYTES.to_vec(),
            true,
        )),
    }
}

fn zstd_octet_response(compressed: Vec<u8>, must_mock: bool) -> Response {
    let mut resp = (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/octet-stream")],
        compressed,
    )
        .into_response();
    if must_mock {
        // The Java wire contract uses a presence-only marker.
        resp.headers_mut()
            .insert(HEADER_MUST_MOCK, axum::http::HeaderValue::from_static(""));
    }
    resp
}

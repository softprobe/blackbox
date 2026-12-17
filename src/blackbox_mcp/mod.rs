pub mod oauth;
pub mod prompts;
pub mod semantic_actions;
pub mod skills;
pub mod tools;

use crate::auth::{
    local_workspace_auth, verify_edge_assertion_with_secret, ArexAuthMode, BoundWorkspace,
};
use crate::extensions::{call_federated_mcp_tool, discover_extension_tools, ExtensionHost};
use crate::gateway::config::{FIXTURE_BEARER_TOKEN, FIXTURE_WORKSPACE_UUID};
use crate::gateway::middleware::{
    authenticate_user_bearer, bearer_token, is_softprobe_edge_assertion_token,
    resolve_user_workspace_id, AuthenticatedUser, GatewayIdentity,
};
use crate::mcp_jsonrpc::{
    mcp_tool_span, parse_rpc_request, rpc_err, rpc_err_with_data, rpc_method_not_found, rpc_ok,
    rpc_tool_result, JsonRpcRequest, ParsedRpc, RpcOptions, CODE_INVALID_PARAMS,
};
use crate::routes::ArexState;
use axum::body::Body;
use axum::extract::State;
use axum::http::header::{ALLOW, ORIGIN, VARY, WWW_AUTHENTICATE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, options, post};
use axum::Router;
use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde_json::{json, Map, Value};
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use std::collections::HashSet;
use tracing::Instrument;
use uuid::Uuid;

use self::oauth::{
    apply_mcp_cors, authorization_server_handler, is_allowed_redirect_uri, oauth_complete_handler,
    oauth_deny_handler, oauth_options_handler, oauth_register_handler, oauth_token_handler,
    protected_resource_handler, request_origin, www_authenticate_header,
};
use self::prompts::{get_mcp_prompt, mcp_prompts_list};
use self::skills::{read_skill_resource, skills_get, skills_list};
use self::tools::{
    client_supports_form_elicitation, execute_mcp_tool, mcp_tools_list_filtered, CallContext,
};

pub const BLACKBOX_MCP_VERSION: &str = "0.3.0";
const MCP_PROTOCOL_LEGACY: &str = "2025-03-26";
const MCP_PROTOCOL_STATELESS: &str = "2026-07-28";
const LIST_RESULT_TTL_MS: u64 = 3_600_000;
const META_PROTOCOL_VERSION: &str = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES: &str = "io.modelcontextprotocol/clientCapabilities";
const BLACKBOX_RPC_OPTIONS: RpcOptions = RpcOptions {
    invalid_request_status: StatusCode::BAD_REQUEST,
    missing_id_is_notification: false,
};

#[derive(Clone)]
pub struct UnifiedMcpState {
    pub arex: ArexState,
    pub include_blackbox: bool,
    pub include_arex: bool,
}

#[derive(Debug, Clone, Copy)]
struct McpSurfaceConfig {
    include_blackbox: bool,
    include_arex: bool,
    auth_mode: ArexAuthMode,
}

impl From<&UnifiedMcpState> for McpSurfaceConfig {
    fn from(state: &UnifiedMcpState) -> Self {
        Self {
            include_blackbox: state.include_blackbox,
            include_arex: state.include_arex,
            auth_mode: state.arex.auth_config.mode,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum McpEra {
    Legacy,
    Stateless,
}

enum McpDispatch {
    Response(Response),
    ToolCall(JsonRpcRequest),
}

enum McpAuthContext {
    Local(BoundWorkspace),
    Assertion(BoundWorkspace, Option<String>),
    BearerUser(AuthenticatedUser),
    Fixture,
}

fn forbidden_mcp_response(headers: &HeaderMap, detail: &str) -> Response {
    let mut res = (
        StatusCode::FORBIDDEN,
        axum::Json(json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": {
                "code": -32003,
                "message": detail,
            }
        })),
    )
        .into_response();
    apply_mcp_cors(res.headers_mut(), headers);
    res
}

fn unauthorized_mcp_response(origin: &str, headers: &HeaderMap, detail: &str) -> Response {
    let mut res = (
        StatusCode::UNAUTHORIZED,
        axum::Json(json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": {
                "code": -32001,
                "message": detail,
            }
        })),
    )
        .into_response();
    if let Ok(hv) = HeaderValue::from_str(&www_authenticate_header(origin)) {
        res.headers_mut().insert(WWW_AUTHENTICATE, hv);
    }
    apply_mcp_cors(res.headers_mut(), headers);
    res
}

fn header_value<'a>(headers: &'a HeaderMap, name: &'static str) -> Option<&'a str> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn decode_mcp_header_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let Some(inner) = trimmed.strip_prefix("=?base64?") else {
        return Some(trimmed.to_string());
    };
    let b64 = inner.strip_suffix("?=")?;
    let bytes = STANDARD.decode(b64).ok()?;
    String::from_utf8(bytes).ok()
}

fn is_legacy_protocol_version(version: &str) -> bool {
    matches!(
        version,
        "2024-11-05" | "2025-03-26" | "2025-06-18" | "2025-11-25"
    )
}

fn reject_disallowed_origin(headers: &HeaderMap) -> Option<Response> {
    let origin = headers.get(ORIGIN)?.to_str().ok()?;
    if is_allowed_redirect_uri(origin) {
        return None;
    }
    let mut res = (
        StatusCode::FORBIDDEN,
        axum::Json(json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": {
                "code": -32600,
                "message": "Forbidden origin",
            }
        })),
    )
        .into_response();
    res.headers_mut()
        .insert(VARY, HeaderValue::from_static("Origin"));
    Some(res)
}

fn meta_object(params: &Value) -> Option<&serde_json::Map<String, Value>> {
    params.get("_meta").and_then(Value::as_object)
}

fn decide_protocol_era(headers: &HeaderMap, req: &JsonRpcRequest) -> Result<McpEra, Box<Response>> {
    let header_ver = header_value(headers, "mcp-protocol-version");
    let meta_ver = meta_object(&req.params)
        .and_then(|meta| meta.get(META_PROTOCOL_VERSION))
        .and_then(Value::as_str);

    if let Some(header_ver) = header_ver {
        if header_ver == MCP_PROTOCOL_STATELESS || meta_ver == Some(MCP_PROTOCOL_STATELESS) {
            return Ok(McpEra::Stateless);
        }
        if is_legacy_protocol_version(header_ver) {
            return Ok(McpEra::Legacy);
        }
        return Err(Box::new(unsupported_protocol_version(
            req.id.clone(),
            header_ver,
            headers,
        )));
    }

    match meta_ver {
        Some(v) if v == MCP_PROTOCOL_STATELESS => Ok(McpEra::Stateless),
        Some(v) if is_legacy_protocol_version(v) => Ok(McpEra::Legacy),
        Some(v) => Err(Box::new(unsupported_protocol_version(
            req.id.clone(),
            v,
            headers,
        ))),
        None => Ok(McpEra::Legacy),
    }
}

fn unsupported_protocol_version(
    id: Option<Value>,
    requested: &str,
    headers: &HeaderMap,
) -> Response {
    rpc_err_with_data(
        id,
        -32022,
        "Unsupported protocol version",
        StatusCode::BAD_REQUEST,
        Some(json!({
            "supported": [MCP_PROTOCOL_STATELESS, MCP_PROTOCOL_LEGACY],
            "requested": requested,
        })),
        Some(headers),
    )
}

fn header_mismatch(id: Option<Value>, message: String, headers: &HeaderMap) -> Response {
    rpc_err(id, -32020, message, StatusCode::BAD_REQUEST, Some(headers))
}

fn missing_required_meta(id: Option<Value>, key: &str, headers: &HeaderMap) -> Response {
    rpc_err(
        id,
        CODE_INVALID_PARAMS,
        format!("Invalid params: missing params._meta[\"{key}\"]"),
        StatusCode::BAD_REQUEST,
        Some(headers),
    )
}

fn validate_stateless_request(
    headers: &HeaderMap,
    req: &JsonRpcRequest,
) -> Result<(), Box<Response>> {
    let meta = meta_object(&req.params);
    let protocol_version = meta
        .and_then(|m| m.get(META_PROTOCOL_VERSION))
        .and_then(Value::as_str);
    let Some(protocol_version) = protocol_version else {
        return Err(Box::new(missing_required_meta(
            req.id.clone(),
            META_PROTOCOL_VERSION,
            headers,
        )));
    };
    let capabilities = meta.and_then(|m| m.get(META_CLIENT_CAPABILITIES));
    if !capabilities.is_some_and(Value::is_object) {
        return Err(Box::new(missing_required_meta(
            req.id.clone(),
            META_CLIENT_CAPABILITIES,
            headers,
        )));
    }

    match header_value(headers, "mcp-protocol-version") {
        None => {
            return Err(Box::new(header_mismatch(
                req.id.clone(),
                "Header mismatch: missing required header MCP-Protocol-Version".to_string(),
                headers,
            )));
        }
        Some(header_ver) if header_ver != protocol_version => {
            return Err(Box::new(header_mismatch(
                req.id.clone(),
                format!(
                    "Header mismatch: MCP-Protocol-Version header value '{header_ver}' does not match body value '{protocol_version}'"
                ),
                headers,
            )));
        }
        Some(_) => {}
    }

    match header_value(headers, "mcp-method") {
        None => {
            return Err(Box::new(header_mismatch(
                req.id.clone(),
                "Header mismatch: missing required header Mcp-Method".to_string(),
                headers,
            )));
        }
        Some(header_method) if header_method != req.method => {
            return Err(Box::new(header_mismatch(
                req.id.clone(),
                format!(
                    "Header mismatch: Mcp-Method header value '{header_method}' does not match body value '{}'",
                    req.method
                ),
                headers,
            )));
        }
        Some(_) => {}
    }

    if matches!(req.method.as_str(), "tools/call" | "prompts/get") {
        let body_name = req.params.get("name").and_then(Value::as_str).unwrap_or("");
        match header_value(headers, "mcp-name").and_then(decode_mcp_header_value) {
            None => {
                return Err(Box::new(header_mismatch(
                    req.id.clone(),
                    "Header mismatch: missing required header Mcp-Name".to_string(),
                    headers,
                )));
            }
            Some(header_name) if header_name != body_name => {
                return Err(Box::new(header_mismatch(
                    req.id.clone(),
                    format!(
                        "Header mismatch: Mcp-Name header value '{header_name}' does not match body value '{body_name}'"
                    ),
                    headers,
                )));
            }
            Some(_) => {}
        }
    }

    Ok(())
}

fn with_list_result_fields(mut result: Value, era: McpEra) -> Value {
    if era == McpEra::Stateless {
        if let Some(obj) = result.as_object_mut() {
            obj.insert("resultType".into(), json!("complete"));
            obj.insert("ttlMs".into(), json!(LIST_RESULT_TTL_MS));
            obj.insert("cacheScope".into(), json!("public"));
        }
    }
    result
}

fn blackbox_capabilities() -> Value {
    json!({
        "tools": { "listChanged": false },
        "prompts": { "listChanged": false },
        "resources": { "listChanged": false },
        "extensions": {
            "io.modelcontextprotocol/skills": { "listChanged": false }
        }
    })
}

fn discover_result() -> Value {
    json!({
        "resultType": "complete",
        "supportedVersions": [MCP_PROTOCOL_STATELESS, MCP_PROTOCOL_LEGACY],
        "capabilities": blackbox_capabilities(),
        "_meta": {
            "io.modelcontextprotocol/serverInfo": {
                "name": "blackbox",
                "version": BLACKBOX_MCP_VERSION
            }
        },
        "ttlMs": LIST_RESULT_TTL_MS,
        "cacheScope": "public"
    })
}

async fn dispatch_blackbox_mcp(
    surface: McpSurfaceConfig,
    extensions: &ExtensionHost,
    headers: &HeaderMap,
    body: &str,
) -> McpDispatch {
    let req = match parse_rpc_request(body.as_bytes(), BLACKBOX_RPC_OPTIONS, Some(headers)) {
        ParsedRpc::Request(req) => req,
        ParsedRpc::Response(res) => return McpDispatch::Response(res),
    };

    let era = match decide_protocol_era(headers, &req) {
        Ok(era) => era,
        Err(res) => return McpDispatch::Response(*res),
    };
    if era == McpEra::Stateless {
        if let Err(res) = validate_stateless_request(headers, &req) {
            return McpDispatch::Response(*res);
        }
    }

    if req.method == "tools/call" {
        return McpDispatch::ToolCall(req);
    }

    let res = match req.method.as_str() {
        "initialize" => {
            let requested = req
                .params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let negotiated = if is_legacy_protocol_version(requested) {
                requested
            } else {
                MCP_PROTOCOL_LEGACY
            };
            let (server_name, capabilities) = if surface.include_blackbox {
                ("blackbox", blackbox_capabilities())
            } else {
                ("arex-mcp", json!({ "tools": { "listChanged": false } }))
            };
            rpc_ok(
                req.id,
                json!({
                    "protocolVersion": negotiated,
                    "capabilities": capabilities,
                    "serverInfo": {
                        "name": server_name,
                        "version": BLACKBOX_MCP_VERSION
                    }
                }),
                Some(headers),
            )
        }
        "server/discover" if surface.include_blackbox => {
            rpc_ok(req.id, discover_result(), Some(headers))
        }
        "ping" => rpc_ok(req.id, json!({}), Some(headers)),
        "tools/list" => {
            let ext_claims_arex = extensions.claims_route("/v1/arex").await;
            let include_local_arex = surface.include_arex
                && surface.auth_mode == ArexAuthMode::Local
                && !ext_claims_arex;
            let mut extra_tools = if include_local_arex {
                crate::mcp::tool_definitions()
            } else {
                Vec::new()
            };
            let local_arex_names: HashSet<&str> = extra_tools
                .iter()
                .filter_map(|t| t.get("name").and_then(Value::as_str))
                .collect();
            let federated = discover_extension_tools(extensions, &local_arex_names).await;
            extra_tools.extend(federated.into_iter().map(|t| t.definition));
            rpc_ok(
                req.id,
                with_list_result_fields(
                    mcp_tools_list_filtered(
                        surface.include_blackbox,
                        surface.auth_mode,
                        &extra_tools,
                    ),
                    era,
                ),
                Some(headers),
            )
        }
        "prompts/list" if surface.include_blackbox => rpc_ok(
            req.id,
            with_list_result_fields(mcp_prompts_list(), era),
            Some(headers),
        ),
        "skills/list" if surface.include_blackbox => rpc_ok(
            req.id,
            with_list_result_fields(skills_list(), era),
            Some(headers),
        ),
        "skills/get" if surface.include_blackbox => match skills_get(&req.params) {
            Ok(res) => rpc_ok(req.id, res, Some(headers)),
            Err(msg) => rpc_err(
                req.id,
                CODE_INVALID_PARAMS,
                msg,
                StatusCode::OK,
                Some(headers),
            ),
        },
        "resources/read" if surface.include_blackbox => match read_skill_resource(&req.params) {
            Ok(res) => rpc_ok(req.id, res, Some(headers)),
            Err(msg) => rpc_err(
                req.id,
                CODE_INVALID_PARAMS,
                msg,
                StatusCode::OK,
                Some(headers),
            ),
        },
        "prompts/get" if surface.include_blackbox => {
            let pname = req.params.get("name").and_then(Value::as_str).unwrap_or("");
            let pargs = req
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match get_mcp_prompt(pname, &pargs) {
                Ok(res) => rpc_ok(req.id, res, Some(headers)),
                Err(msg) => rpc_err(
                    req.id,
                    CODE_INVALID_PARAMS,
                    msg,
                    StatusCode::OK,
                    Some(headers),
                ),
            }
        }
        other => rpc_method_not_found(req.id, other, Some(headers)),
    };
    McpDispatch::Response(res)
}

pub async fn mcp_options_handler(headers: HeaderMap) -> Response {
    if let Some(res) = reject_disallowed_origin(&headers) {
        return res;
    }
    let mut res = Response::new(Body::empty());
    *res.status_mut() = StatusCode::NO_CONTENT;
    apply_mcp_cors(res.headers_mut(), &headers);
    res
}

pub async fn mcp_method_not_allowed(headers: HeaderMap) -> Response {
    if let Some(res) = reject_disallowed_origin(&headers) {
        return res;
    }
    let mut res = (
        StatusCode::METHOD_NOT_ALLOWED,
        axum::Json(json!({
            "jsonrpc": "2.0",
            "id": Value::Null,
            "error": { "code": -32601, "message": "Streamable HTTP GET SSE is disabled; use POST /mcp" }
        })),
    )
        .into_response();
    res.headers_mut()
        .insert(ALLOW, HeaderValue::from_static("POST, OPTIONS"));
    apply_mcp_cors(res.headers_mut(), &headers);
    res
}

fn fixture_bound_workspace() -> BoundWorkspace {
    let ws_uuid = Uuid::parse_str(FIXTURE_WORKSPACE_UUID).expect("fixture ws");
    let ws_id = crate::domain::WorkspaceId::from_uuid(ws_uuid);
    BoundWorkspace {
        workspace_id: ws_id,
        workspace_auth: local_workspace_auth(ws_id),
        is_guest: false,
        has_explicit_token: true,
    }
}

async fn authenticate_unified_mcp(
    state: &UnifiedMcpState,
    origin: &str,
    headers: &HeaderMap,
) -> Result<McpAuthContext, Box<Response>> {
    let gw = &state.arex.gateway;
    let token = bearer_token(headers);
    if token.starts_with("spk_") {
        return Err(Box::new(forbidden_mcp_response(
            headers,
            "Ingestion Keys cannot authenticate MCP sessions",
        )));
    }

    let assertion_secret = gw.try_assertion_secret();
    if let Some(raw_assertion) = header_value(headers, ASSERTION_HEADER) {
        let Some(secret) = assertion_secret else {
            return Err(Box::new(unauthorized_mcp_response(
                origin,
                headers,
                "Invalid Softprobe assertion",
            )));
        };
        let bound = match verify_edge_assertion_with_secret(raw_assertion, secret) {
            Ok(bw) => bw,
            Err(StatusCode::FORBIDDEN) => {
                return Err(Box::new(forbidden_mcp_response(
                    headers,
                    "Ingestion Keys cannot authenticate MCP sessions",
                )));
            }
            Err(_) => {
                return Err(Box::new(unauthorized_mcp_response(
                    origin,
                    headers,
                    "Invalid Softprobe assertion",
                )));
            }
        };
        return Ok(McpAuthContext::Assertion(
            bound,
            Some(raw_assertion.to_string()),
        ));
    }

    if !token.is_empty() && is_softprobe_edge_assertion_token(&token) {
        let Some(secret) = assertion_secret else {
            return Err(Box::new(unauthorized_mcp_response(
                origin,
                headers,
                "Invalid Softprobe assertion",
            )));
        };
        let bound = match verify_edge_assertion_with_secret(&token, secret) {
            Ok(bw) => bw,
            Err(StatusCode::FORBIDDEN) => {
                return Err(Box::new(forbidden_mcp_response(
                    headers,
                    "Ingestion Keys cannot authenticate MCP sessions",
                )));
            }
            Err(_) => {
                return Err(Box::new(unauthorized_mcp_response(
                    origin,
                    headers,
                    "Invalid Softprobe assertion",
                )));
            }
        };
        return Ok(McpAuthContext::Assertion(bound, None));
    }

    if gw.is_fixture_mode() && token == FIXTURE_BEARER_TOKEN {
        return Ok(McpAuthContext::Fixture);
    }

    if state.arex.auth_config.mode == ArexAuthMode::Local {
        let local_ws = state.arex.auth_config.local_workspace_id;
        return Ok(McpAuthContext::Local(BoundWorkspace {
            workspace_id: local_ws,
            workspace_auth: local_workspace_auth(local_ws),
            is_guest: false,
            has_explicit_token: !token.is_empty(),
        }));
    }

    if token.is_empty() {
        return Err(Box::new(unauthorized_mcp_response(
            origin,
            headers,
            "Missing Bearer token",
        )));
    }
    let Some(user) = authenticate_user_bearer(gw, &token, Some(origin)).await else {
        return Err(Box::new(unauthorized_mcp_response(
            origin,
            headers,
            "Invalid or expired Bearer token",
        )));
    };
    Ok(McpAuthContext::BearerUser(user))
}

async fn resolve_arex_bound_and_identity(
    state: &UnifiedMcpState,
    auth: &McpAuthContext,
) -> Result<(BoundWorkspace, Option<GatewayIdentity>), Value> {
    match auth {
        McpAuthContext::Local(bw) | McpAuthContext::Assertion(bw, _) => Ok((bw.clone(), None)),
        McpAuthContext::Fixture => Ok((fixture_bound_workspace(), None)),
        McpAuthContext::BearerUser(user) => {
            let (ws_uuid, pinned) = resolve_user_workspace_id(&state.arex.gateway, user)
                .await
                .map_err(|(_status, val)| val)?;
            let ws_id = crate::domain::WorkspaceId::from_uuid(ws_uuid);
            let bw = BoundWorkspace {
                workspace_id: ws_id,
                workspace_auth: local_workspace_auth(ws_id),
                is_guest: false,
                has_explicit_token: true,
            };
            let identity = GatewayIdentity {
                sub: user.id.clone(),
                email: user.email.clone(),
                workspace_id: Some(ws_uuid),
                agent_id: None,
                agent_name: None,
                capabilities: Vec::new(),
                roles: vec!["member".to_string()],
                workspace_pinned: pinned,
            };
            Ok((bw, Some(identity)))
        }
    }
}

pub async fn mcp_http_handler(
    State(state): State<UnifiedMcpState>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if let Some(res) = reject_disallowed_origin(&headers) {
        return res;
    }

    let origin = request_origin(&headers, &state.arex.gateway);
    let auth = match authenticate_unified_mcp(&state, &origin, &headers).await {
        Ok(auth) => auth,
        Err(res) => return *res,
    };

    let surface = McpSurfaceConfig::from(&state);
    match dispatch_blackbox_mcp(surface, &state.arex.extensions, &headers, &body).await {
        McpDispatch::Response(res) => res,
        McpDispatch::ToolCall(req) => {
            let Some(params) = req.params.as_object() else {
                return rpc_err(
                    req.id,
                    CODE_INVALID_PARAMS,
                    "tools/call requires params",
                    StatusCode::OK,
                    Some(&headers),
                );
            };
            let tool_name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if tool_name.is_empty() {
                return rpc_err(
                    req.id,
                    CODE_INVALID_PARAMS,
                    "Tool name is required",
                    StatusCode::OK,
                    Some(&headers),
                );
            }
            let tool_args = match params.get("arguments") {
                None | Some(Value::Null) => Value::Object(Map::new()),
                Some(obj @ Value::Object(_)) => obj.clone(),
                Some(_) => {
                    return rpc_err(
                        req.id,
                        CODE_INVALID_PARAMS,
                        "tools/call arguments must be an object",
                        StatusCode::OK,
                        Some(&headers),
                    );
                }
            };

            let ext_claims_arex = state.arex.extensions_claim_arex().await;
            let include_local_arex = state.include_arex
                && state.arex.auth_config.mode == ArexAuthMode::Local
                && !ext_claims_arex;
            let local_defs = if include_local_arex {
                crate::mcp::tool_definitions()
            } else {
                Vec::new()
            };
            let local_arex_names: HashSet<&str> = local_defs
                .iter()
                .filter_map(|t| t.get("name").and_then(Value::as_str))
                .collect();

            let federated_tools =
                discover_extension_tools(&state.arex.extensions, &local_arex_names).await;
            let matched_federated =
                if !crate::blackbox_mcp::tools::is_blackbox_core_tool_name(tool_name)
                    && !(include_local_arex && crate::mcp::is_arex_tool(tool_name))
                {
                    federated_tools
                        .into_iter()
                        .find(|t| t.exposed_name == tool_name)
                } else {
                    None
                };

            if let Some(ext_tool) = matched_federated {
                let (bound, identity) = match resolve_arex_bound_and_identity(&state, &auth).await {
                    Ok(pair) => pair,
                    Err(err_val) => {
                        return rpc_tool_result(req.id, false, err_val, Some(&headers));
                    }
                };
                return match call_federated_mcp_tool(
                    &state.arex.extensions,
                    &state.arex.gateway,
                    &state.arex.auth_config,
                    &bound.workspace_auth,
                    identity.as_ref(),
                    &ext_tool,
                    tool_args,
                )
                .instrument(mcp_tool_span(tool_name, &req.params))
                .await
                {
                    Ok((ok, payload)) => rpc_tool_result(req.id, ok, payload, Some(&headers)),
                    Err(message) => rpc_err(
                        req.id,
                        CODE_INVALID_PARAMS,
                        message,
                        StatusCode::OK,
                        Some(&headers),
                    ),
                };
            }

            if include_local_arex && crate::mcp::is_arex_tool(tool_name) {
                let (bound, _) = match resolve_arex_bound_and_identity(&state, &auth).await {
                    Ok(pair) => pair,
                    Err(err_val) => {
                        return rpc_tool_result(req.id, false, err_val, Some(&headers));
                    }
                };
                return match crate::mcp::execute_arex_tool(
                    &state.arex,
                    &bound,
                    tool_name,
                    tool_args,
                )
                .instrument(mcp_tool_span(tool_name, &req.params))
                .await
                {
                    Ok((ok, payload)) => rpc_tool_result(req.id, ok, payload, Some(&headers)),
                    Err(message) => rpc_err(
                        req.id,
                        CODE_INVALID_PARAMS,
                        message,
                        StatusCode::OK,
                        Some(&headers),
                    ),
                };
            }

            if !state.include_blackbox {
                return rpc_tool_result(
                    req.id,
                    false,
                    json!(format!("Unknown tool: {tool_name}")),
                    Some(&headers),
                );
            }

            let client_caps =
                meta_object(&req.params).and_then(|m| m.get(META_CLIENT_CAPABILITIES));
            let (authorization, bound_workspace, assertion) = match auth {
                McpAuthContext::Local(bw) => (None, Some(bw), None),
                McpAuthContext::Assertion(bw, raw_hdr) => (None, Some(bw), raw_hdr),
                McpAuthContext::BearerUser(_) | McpAuthContext::Fixture => (
                    headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .map(str::to_string),
                    None,
                    None,
                ),
            };
            let ctx = CallContext {
                authorization,
                assertion,
                bound_workspace,
                host: headers
                    .get("x-forwarded-host")
                    .or_else(|| headers.get(axum::http::header::HOST))
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string),
                proto: headers
                    .get("x-forwarded-proto")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string),
                origin,
                supports_form_elicitation: client_supports_form_elicitation(client_caps),
                workspace_override: None,
                input_responses: req.params.get("inputResponses").cloned(),
            };
            let (ok, payload) = execute_mcp_tool(&state.arex.gateway, &ctx, tool_name, &tool_args)
                .instrument(mcp_tool_span(tool_name, &req.params))
                .await;
            if payload.get("resultType").and_then(Value::as_str) == Some("input_required") {
                return rpc_ok(req.id, payload, Some(&headers));
            }
            rpc_tool_result(req.id, ok, payload, Some(&headers))
        }
    }
}

pub fn unified_mcp_routes(state: UnifiedMcpState) -> Router {
    Router::new()
        .route(
            "/mcp",
            post(mcp_http_handler)
                .get(mcp_method_not_allowed)
                .options(mcp_options_handler),
        )
        .with_state(state)
}

pub fn blackbox_mcp_oauth_routes(state: crate::gateway::middleware::GatewayAppState) -> Router {
    Router::new()
        .route(
            "/.well-known/oauth-protected-resource",
            get(protected_resource_handler).options(oauth_options_handler),
        )
        .route(
            "/.well-known/oauth-protected-resource/mcp",
            get(protected_resource_handler).options(oauth_options_handler),
        )
        .route(
            "/.well-known/oauth-authorization-server",
            get(authorization_server_handler).options(oauth_options_handler),
        )
        .route(
            "/oauth/register",
            post(oauth_register_handler).options(oauth_options_handler),
        )
        .route(
            "/oauth/complete",
            post(oauth_complete_handler).options(oauth_options_handler),
        )
        .route(
            "/oauth/deny",
            post(oauth_deny_handler).options(oauth_options_handler),
        )
        .route(
            "/oauth/token",
            post(oauth_token_handler).options(oauth_options_handler),
        )
        .route("/oauth/register/", options(oauth_options_handler))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{to_bytes, Body};
    use axum::http::Request;
    use tower::ServiceExt;

    fn protocol_router() -> Router {
        let surface = McpSurfaceConfig {
            include_blackbox: true,
            include_arex: false,
            auth_mode: ArexAuthMode::Supabase,
        };
        Router::new().route(
            "/mcp",
            post(move |headers: HeaderMap, body: String| async move {
                if let Some(res) = reject_disallowed_origin(&headers) {
                    return res;
                }
                let empty_ext = ExtensionHost::empty(reqwest::Client::new());
                match dispatch_blackbox_mcp(surface, &empty_ext, &headers, &body).await {
                    McpDispatch::Response(res) => res,
                    McpDispatch::ToolCall(req) => rpc_err(
                        req.id,
                        -32601,
                        "tools/call is not exercised in protocol tests",
                        StatusCode::OK,
                        Some(&headers),
                    ),
                }
            })
            .get(mcp_method_not_allowed)
            .options(mcp_options_handler),
        )
    }

    fn stateless_meta() -> Value {
        json!({
            "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_STATELESS,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
                "name": "protocol-test",
                "version": "0"
            }
        })
    }

    async fn post_mcp(headers: &[(&str, &str)], body: Value) -> (StatusCode, Value) {
        let mut builder = Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("content-type", "application/json");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        let req = builder
            .body(Body::from(body.to_string()))
            .expect("build POST /mcp");
        let res = protocol_router()
            .oneshot(req)
            .await
            .expect("infallible oneshot");
        let status = res.status();
        let bytes = to_bytes(res.into_body(), 1024 * 1024)
            .await
            .expect("read body");
        let json = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).expect("json body")
        };
        (status, json)
    }

    #[tokio::test]
    async fn legacy_initialize_returns_2025_03_26() {
        let (status, body) =
            post_mcp(&[], json!({"jsonrpc":"2.0","id":1,"method":"initialize"})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["result"]["protocolVersion"], MCP_PROTOCOL_LEGACY);
        assert_eq!(body["result"]["serverInfo"]["name"], "blackbox");
        assert!(body["result"].get("resultType").is_none());
        assert!(body["result"].get("ttlMs").is_none());
        assert!(body["result"].get("cacheScope").is_none());
        assert!(body["result"]["capabilities"]["tools"].is_object());
        assert!(body["result"]["capabilities"]["prompts"].is_object());
        assert!(body["result"]["capabilities"]["resources"].is_object());
        assert_eq!(
            body["result"]["capabilities"]["extensions"]["io.modelcontextprotocol/skills"]
                ["listChanged"],
            false
        );
        assert!(body["result"]["capabilities"]
            .get("io.modelcontextprotocol/skills")
            .is_none());
    }

    #[tokio::test]
    async fn server_discover_returns_supported_versions_and_capabilities() {
        let (status, body) = post_mcp(
            &[],
            json!({"jsonrpc":"2.0","id":1,"method":"server/discover"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let versions = body["result"]["supportedVersions"]
            .as_array()
            .expect("supportedVersions");
        assert!(versions
            .iter()
            .any(|v| v.as_str() == Some(MCP_PROTOCOL_STATELESS)));
        assert!(versions
            .iter()
            .any(|v| v.as_str() == Some(MCP_PROTOCOL_LEGACY)));
        assert_eq!(body["result"]["resultType"], "complete");
        assert_eq!(body["result"]["cacheScope"], "public");
        assert!(body["result"]["ttlMs"].as_u64().unwrap_or(0) > 0);
        assert!(body["result"]["capabilities"]["tools"].is_object());
        assert!(body["result"]["capabilities"]["prompts"].is_object());
        assert!(body["result"]["capabilities"]["resources"].is_object());
        assert_eq!(
            body["result"]["capabilities"]["extensions"]["io.modelcontextprotocol/skills"]
                ["listChanged"],
            false
        );
        assert!(body["result"]["capabilities"]
            .get("io.modelcontextprotocol/skills")
            .is_none());
        assert_eq!(
            body["result"]["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
            "blackbox"
        );
    }

    #[tokio::test]
    async fn stateless_request_missing_meta_returns_invalid_params() {
        let (status, body) = post_mcp(
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "ping"),
            ],
            json!({"jsonrpc":"2.0","id":1,"method":"ping"}),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], -32602);
        assert!(body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains(META_PROTOCOL_VERSION));
    }

    #[tokio::test]
    async fn stateless_request_missing_client_capabilities_returns_invalid_params() {
        let (status, body) = post_mcp(
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "ping"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "ping",
                "params": {
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_STATELESS
                    }
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], -32602);
        assert!(body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains(META_CLIENT_CAPABILITIES));
    }

    #[tokio::test]
    async fn header_method_mismatch_returns_header_mismatch() {
        let (status, body) = post_mcp(
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "tools/list"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "ping",
                "params": { "_meta": stateless_meta() }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], -32020);
        assert!(body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("Mcp-Method"));
    }

    #[tokio::test]
    async fn header_name_mismatch_returns_header_mismatch() {
        let (status, body) = post_mcp(
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "prompts/get"),
                ("Mcp-Name", "wrong_prompt"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "prompts/get",
                "params": {
                    "name": "generate_e2e_test",
                    "_meta": stateless_meta()
                }
            }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"]["code"], -32020);
        assert!(body["error"]["message"]
            .as_str()
            .unwrap_or("")
            .contains("Mcp-Name"));
    }

    #[tokio::test]
    async fn disallowed_origin_returns_403() {
        let (status, body) = post_mcp(
            &[("Origin", "http://evil.example")],
            json!({"jsonrpc":"2.0","id":1,"method":"initialize"}),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(body["error"]["message"], "Forbidden origin");
    }

    #[tokio::test]
    async fn list_results_include_cache_fields_only_in_stateless_era() {
        let (legacy_status, legacy_tools) =
            post_mcp(&[], json!({"jsonrpc":"2.0","id":1,"method":"tools/list"})).await;
        assert_eq!(legacy_status, StatusCode::OK);
        assert!(legacy_tools["result"]["tools"].as_array().is_some());
        assert!(legacy_tools["result"].get("resultType").is_none());
        assert!(legacy_tools["result"].get("ttlMs").is_none());
        assert!(legacy_tools["result"].get("cacheScope").is_none());

        let (legacy_prompts_status, legacy_prompts) =
            post_mcp(&[], json!({"jsonrpc":"2.0","id":2,"method":"prompts/list"})).await;
        assert_eq!(legacy_prompts_status, StatusCode::OK);
        assert!(legacy_prompts["result"].get("resultType").is_none());
        assert!(legacy_prompts["result"].get("ttlMs").is_none());

        let (modern_status, modern_tools) = post_mcp(
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "tools/list"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/list",
                "params": { "_meta": stateless_meta() }
            }),
        )
        .await;
        assert_eq!(modern_status, StatusCode::OK);
        assert_eq!(modern_tools["result"]["resultType"], "complete");
        assert_eq!(modern_tools["result"]["ttlMs"], LIST_RESULT_TTL_MS);
        assert_eq!(modern_tools["result"]["cacheScope"], "public");
        assert_eq!(
            modern_tools["result"]["tools"].as_array().map(|t| t.len()),
            legacy_tools["result"]["tools"].as_array().map(|t| t.len())
        );

        let (modern_prompts_status, modern_prompts) = post_mcp(
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "prompts/list"),
            ],
            json!({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "prompts/list",
                "params": { "_meta": stateless_meta() }
            }),
        )
        .await;
        assert_eq!(modern_prompts_status, StatusCode::OK);
        assert_eq!(modern_prompts["result"]["resultType"], "complete");
        assert_eq!(modern_prompts["result"]["ttlMs"], LIST_RESULT_TTL_MS);
        assert_eq!(modern_prompts["result"]["cacheScope"], "public");
    }

    #[tokio::test]
    async fn skills_and_skill_resources_are_served_over_mcp() {
        let (status, list) =
            post_mcp(&[], json!({"jsonrpc":"2.0","id":1,"method":"skills/list"})).await;
        assert_eq!(status, StatusCode::OK);
        assert!(list["result"].get("resultType").is_none());
        assert!(list["result"].get("ttlMs").is_none());
        assert!(list["result"].get("cacheScope").is_none());
        let skills = list["result"]["skills"].as_array().expect("skills");
        for required in ["blackbox", "ui-testing", "setup"] {
            let found = skills
                .iter()
                .find(|s| s["frontmatter"]["name"] == required)
                .expect("required skill");
            let skill_uri = format!("skill://{required}/SKILL.md");
            assert_eq!(found["uri"], skill_uri);
            let skill_md = found["resources"]
                .as_array()
                .expect("resources")
                .iter()
                .find(|resource| resource["uri"] == skill_uri)
                .expect("SKILL.md resource");
            assert!(skill_md["digest"].as_str().is_some_and(|digest| digest
                .starts_with("sha256:")
                && digest.len() > "sha256:".len()));
            assert!(skill_md["size"].as_u64().is_some_and(|size| size > 0));
        }

        let (get_status, get_skill) = post_mcp(
            &[],
            json!({
                "jsonrpc":"2.0",
                "id":2,
                "method":"skills/get",
                "params":{"uri":"skill://blackbox/SKILL.md"}
            }),
        )
        .await;
        assert_eq!(get_status, StatusCode::OK);
        assert_eq!(get_skill["result"]["frontmatter"]["name"], "blackbox");
        assert_eq!(get_skill["result"]["uri"], "skill://blackbox/SKILL.md");
        assert!(get_skill["result"].get("contents").is_none());

        let (read_status, read_skill) = post_mcp(
            &[],
            json!({
                "jsonrpc":"2.0",
                "id":3,
                "method":"resources/read",
                "params":{"uri":"skill://blackbox/SKILL.md"}
            }),
        )
        .await;
        assert_eq!(read_status, StatusCode::OK);
        assert_eq!(
            read_skill["result"]["contents"][0]["uri"],
            "skill://blackbox/SKILL.md"
        );
        assert_eq!(
            read_skill["result"]["contents"][0]["mimeType"],
            "text/markdown"
        );
        assert!(read_skill["result"]["contents"][0]["text"]
            .as_str()
            .is_some_and(|text| text.contains("# Softprobe Blackbox")));
        assert!(read_skill["result"]["contents"][0]
            .get("manifest")
            .is_none());
    }

    #[tokio::test]
    async fn preflight_allows_stateless_headers_and_requested_param_headers() {
        let req = Request::builder()
            .method("OPTIONS")
            .uri("/mcp")
            .header("origin", "https://claude.ai")
            .header("access-control-request-method", "POST")
            .header(
                "access-control-request-headers",
                "authorization, mcp-method, mcp-name, mcp-param-x, mcp-param-Region, x-evil",
            )
            .body(Body::empty())
            .expect("build OPTIONS /mcp");
        let res = protocol_router().oneshot(req).await.expect("oneshot");
        assert_eq!(res.status(), StatusCode::NO_CONTENT);
        let allowed = res
            .headers()
            .get("access-control-allow-headers")
            .and_then(|v| v.to_str().ok())
            .expect("allow-headers")
            .to_ascii_lowercase();
        let allowed: Vec<&str> = allowed.split(',').map(str::trim).collect();
        for name in [
            "mcp-method",
            "mcp-name",
            "mcp-session-id",
            "mcp-protocol-version",
            "authorization",
            "mcp-param-x",
            "mcp-param-region",
        ] {
            assert!(allowed.contains(&name), "{name} missing from {allowed:?}");
        }
        assert!(!allowed.contains(&"x-evil"));
    }

    #[tokio::test]
    async fn allowed_https_origin_still_reaches_legacy_initialize() {
        let (status, body) = post_mcp(
            &[("Origin", "https://claude.ai")],
            json!({"jsonrpc":"2.0","id":1,"method":"initialize"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["result"]["protocolVersion"], MCP_PROTOCOL_LEGACY);
    }

    #[tokio::test]
    async fn jsonrpc_envelope_errors_notifications_ping_and_unknown_method() {
        // Parse error (-32700)
        let req = Request::builder()
            .method("POST")
            .uri("/mcp")
            .header("content-type", "application/json")
            .body(Body::from("{invalid"))
            .expect("build bad json request");
        let res = protocol_router().oneshot(req).await.expect("oneshot");
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        assert!(res.headers().contains_key("access-control-allow-origin"));
        let bytes = to_bytes(res.into_body(), 1024 * 1024).await.unwrap();
        let body: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["jsonrpc"], "2.0");
        assert_eq!(body["id"], Value::Null);
        assert_eq!(body["error"]["code"], -32700);

        // Invalid jsonrpc version (-32600)
        let (status, body) = post_mcp(&[], json!({"jsonrpc":"1.0","id":7,"method":"ping"})).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["id"], 7);
        assert_eq!(body["error"]["code"], -32600);

        // Notification returns 202 Accepted with empty body
        let (status, body) = post_mcp(
            &[],
            json!({"jsonrpc":"2.0","method":"notifications/initialized"}),
        )
        .await;
        assert_eq!(status, StatusCode::ACCEPTED);
        assert_eq!(body, Value::Null);

        // Ping returns empty object result
        let (status, body) =
            post_mcp(&[], json!({"jsonrpc":"2.0","id":"p1","method":"ping"})).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["id"], "p1");
        assert_eq!(body["result"], json!({}));

        // Unknown method (-32601)
        let (status, body) = post_mcp(
            &[],
            json!({"jsonrpc":"2.0","id":9,"method":"no/such_method"}),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["id"], 9);
        assert_eq!(body["error"]["code"], -32601);
        assert_eq!(body["error"]["message"], "Method not found: no/such_method");
    }

    async fn spawn_protocol_tcp_listener() -> String {
        let app = protocol_router();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base = format!("http://{addr}");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        for _ in 0..50 {
            if tokio::net::TcpStream::connect(addr).await.is_ok() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        base
    }

    async fn post_mcp_tcp(
        client: &reqwest::Client,
        base: &str,
        headers: &[(&str, &str)],
        body: Value,
    ) -> (reqwest::StatusCode, Value) {
        let mut req = client
            .post(format!("{base}/mcp"))
            .header("content-type", "application/json");
        for (name, value) in headers {
            req = req.header(*name, *value);
        }
        let res = req.json(&body).send().await.expect("POST /mcp");
        let status = res.status();
        let json = res.json::<Value>().await.expect("json body");
        (status, json)
    }

    #[tokio::test]
    async fn live_tcp_proves_2026_07_28_blackbox_mcp() {
        let base = spawn_protocol_tcp_listener().await;
        let client = reqwest::Client::new();
        eprintln!("mcp_2026_live_tcp base={base}");

        let (status, init) = post_mcp_tcp(
            &client,
            &base,
            &[],
            json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::OK);
        assert_eq!(init["result"]["protocolVersion"], MCP_PROTOCOL_LEGACY);
        assert!(init["result"].get("resultType").is_none());
        eprintln!(
            "legacy initialize ok protocolVersion={}",
            init["result"]["protocolVersion"]
        );

        let (status, discover) = post_mcp_tcp(
            &client,
            &base,
            &[],
            json!({"jsonrpc":"2.0","id":2,"method":"server/discover"}),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::OK);
        let versions = discover["result"]["supportedVersions"]
            .as_array()
            .expect("supportedVersions");
        assert!(versions
            .iter()
            .any(|v| v.as_str() == Some(MCP_PROTOCOL_STATELESS)));
        assert!(versions
            .iter()
            .any(|v| v.as_str() == Some(MCP_PROTOCOL_LEGACY)));
        assert_eq!(discover["result"]["resultType"], "complete");
        assert_eq!(
            discover["result"]["capabilities"]["extensions"]["io.modelcontextprotocol/skills"]
                ["listChanged"],
            false
        );
        assert!(discover["result"]["capabilities"]
            .get("io.modelcontextprotocol/skills")
            .is_none());
        eprintln!(
            "server/discover ok versions={:?} skills_cap={}",
            versions,
            discover["result"]["capabilities"]["extensions"]["io.modelcontextprotocol/skills"]
        );

        let (status, missing_meta) = post_mcp_tcp(
            &client,
            &base,
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "tools/list"),
            ],
            json!({"jsonrpc":"2.0","id":3,"method":"tools/list"}),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::BAD_REQUEST);
        assert_eq!(missing_meta["error"]["code"], -32602);
        eprintln!(
            "missing _meta rejected code={}",
            missing_meta["error"]["code"]
        );

        let (status, mismatch) = post_mcp_tcp(
            &client,
            &base,
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "ping"),
            ],
            json!({
                "jsonrpc":"2.0",
                "id":4,
                "method":"tools/list",
                "params":{"_meta":stateless_meta()}
            }),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::BAD_REQUEST);
        assert_eq!(mismatch["error"]["code"], -32020);
        eprintln!(
            "header mismatch rejected code={}",
            mismatch["error"]["code"]
        );

        let (status, tools) = post_mcp_tcp(
            &client,
            &base,
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "tools/list"),
            ],
            json!({
                "jsonrpc":"2.0",
                "id":5,
                "method":"tools/list",
                "params":{"_meta":stateless_meta()}
            }),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::OK);
        assert_eq!(tools["result"]["resultType"], "complete");
        assert_eq!(tools["result"]["cacheScope"], "public");
        assert!(tools["result"]["ttlMs"].as_u64().unwrap_or(0) > 0);
        let tool_count = tools["result"]["tools"]
            .as_array()
            .map(|t| t.len())
            .unwrap_or(0);
        assert_eq!(tool_count, 26);
        eprintln!(
            "stateless tools/list ok count={tool_count} resultType={} ttlMs={}",
            tools["result"]["resultType"], tools["result"]["ttlMs"]
        );

        let (status, skills) = post_mcp_tcp(
            &client,
            &base,
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "skills/list"),
            ],
            json!({
                "jsonrpc":"2.0",
                "id":6,
                "method":"skills/list",
                "params":{"_meta":stateless_meta()}
            }),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::OK);
        assert_eq!(skills["result"]["resultType"], "complete");
        assert_eq!(skills["result"]["ttlMs"], LIST_RESULT_TTL_MS);
        assert_eq!(skills["result"]["cacheScope"], "public");
        let skill_names: Vec<&str> = skills["result"]["skills"]
            .as_array()
            .expect("skills")
            .iter()
            .filter_map(|s| s["frontmatter"]["name"].as_str())
            .collect();
        for required in ["blackbox", "ui-testing", "setup"] {
            assert!(
                skill_names.contains(&required),
                "missing skill {required} in {skill_names:?}"
            );
        }
        eprintln!("skills/list ok names={skill_names:?}");

        let (status, get_skill) = post_mcp_tcp(
            &client,
            &base,
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "skills/get"),
            ],
            json!({
                "jsonrpc":"2.0",
                "id":7,
                "method":"skills/get",
                "params":{"uri":"skill://blackbox/SKILL.md","_meta":stateless_meta()}
            }),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::OK);
        assert_eq!(get_skill["result"]["frontmatter"]["name"], "blackbox");
        assert_eq!(get_skill["result"]["uri"], "skill://blackbox/SKILL.md");
        let digest = get_skill["result"]["resources"]
            .as_array()
            .expect("resources")
            .iter()
            .find(|resource| resource["uri"] == "skill://blackbox/SKILL.md")
            .and_then(|resource| resource["digest"].as_str())
            .expect("SKILL.md digest");
        assert!(digest.starts_with("sha256:"));
        eprintln!("skills/get blackbox ok digest={digest}");

        let (status, read_skill) = post_mcp_tcp(
            &client,
            &base,
            &[
                ("MCP-Protocol-Version", MCP_PROTOCOL_STATELESS),
                ("Mcp-Method", "resources/read"),
            ],
            json!({
                "jsonrpc":"2.0",
                "id":8,
                "method":"resources/read",
                "params":{"uri":"skill://ui-testing/SKILL.md","_meta":stateless_meta()}
            }),
        )
        .await;
        assert_eq!(status, reqwest::StatusCode::OK);
        assert_eq!(
            read_skill["result"]["contents"][0]["uri"],
            "skill://ui-testing/SKILL.md"
        );
        assert_eq!(
            read_skill["result"]["contents"][0]["mimeType"],
            "text/markdown"
        );
        let body = read_skill["result"]["contents"][0]["text"]
            .as_str()
            .expect("markdown body");
        assert!(body.contains("# Softprobe UI Testing"));
        assert!(read_skill["result"]["contents"][0]
            .get("manifest")
            .is_none());
        eprintln!(
            "resources/read skill://ui-testing/SKILL.md ok bytes={}",
            body.len()
        );
    }
}

use super::manifest::{ExtensionEndpoint, ExtensionRouteAuth};
use super::{ExtensionHost, RegisteredExtension};
use crate::auth::{inspect_caller_headers, local_workspace_auth, ArexAuthConfig, ArexAuthMode};
use crate::gateway::middleware::{
    authenticate_arex_request, mint_gateway_assertion, strip_spoofable_headers, GatewayAppState,
    GatewayIdentity,
};
use anyhow::{anyhow, Result};
use axum::body::Bytes;
use axum::extract::ws::{
    CloseFrame as AxumCloseFrame, Message as AxumWsMsg, WebSocket, WebSocketUpgrade,
};
use axum::extract::{FromRequestParts, Request, State};
use axum::http::header::{HeaderName, HeaderValue};
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full};
use hyper_util::rt::TokioIo;
use serde_json::json;
use softprobe_runtime::authn::WorkspaceAuth;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use std::time::Duration;
use tokio::net::{TcpStream, UnixStream};
use tokio_tungstenite::tungstenite::{
    client::IntoClientRequest,
    protocol::{frame::coding::CloseCode, CloseFrame as WsCloseFrame},
    Message as WsMsg,
};
use tracing::warn;
use uuid::Uuid;

const PROXY_TIMEOUT: Duration = Duration::from_secs(60);

const STRIPPED_PROXY_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "host",
    "content-length",
    ASSERTION_HEADER,
];

fn is_hop_by_hop_or_spoofable(name: &HeaderName) -> bool {
    let lower = name.as_str().to_ascii_lowercase();
    STRIPPED_PROXY_HEADERS.iter().any(|h| *h == lower)
}

pub async fn forward_http(
    http: &reqwest::Client,
    endpoint: &ExtensionEndpoint,
    method: Method,
    path_and_query: &str,
    headers: HeaderMap,
    body: Bytes,
) -> Result<(StatusCode, HeaderMap, Bytes)> {
    let normalized_path = if path_and_query.starts_with('/') {
        path_and_query.to_string()
    } else {
        format!("/{path_and_query}")
    };

    match endpoint {
        ExtensionEndpoint::Http(base) => {
            let base_str = base.as_str().trim_end_matches('/');
            let target_url = format!("{base_str}{normalized_path}");
            let mut req = http.request(method, &target_url).timeout(PROXY_TIMEOUT);
            for (name, value) in &headers {
                if !is_hop_by_hop_or_spoofable(name)
                    || name.as_str().eq_ignore_ascii_case(ASSERTION_HEADER)
                {
                    req = req.header(name, value);
                }
            }
            if !body.is_empty() {
                req = req.body(body);
            }
            let resp = req.send().await?;
            let status = resp.status();
            let mut resp_headers = HeaderMap::new();
            for (name, value) in resp.headers() {
                if !is_hop_by_hop_or_spoofable(name) {
                    resp_headers.append(name.clone(), value.clone());
                }
            }
            let resp_bytes = resp.bytes().await?;
            Ok((status, resp_headers, resp_bytes))
        }
        ExtensionEndpoint::UnixSocket(sock_path) => {
            let stream = tokio::time::timeout(PROXY_TIMEOUT, UnixStream::connect(sock_path))
                .await
                .map_err(|_| anyhow!("connect unix socket timed out: {}", sock_path.display()))??;
            let io = TokioIo::new(stream);
            let (mut sender, conn) = hyper::client::conn::http1::handshake(io).await?;
            tokio::spawn(async move {
                if let Err(err) = conn.await {
                    warn!("extension unix-socket connection error: {err}");
                }
            });

            let mut builder = hyper::Request::builder()
                .method(method)
                .uri(normalized_path.as_str())
                .header(header::HOST, "localhost");
            for (name, value) in &headers {
                if !is_hop_by_hop_or_spoofable(name)
                    || name.as_str().eq_ignore_ascii_case(ASSERTION_HEADER)
                {
                    builder = builder.header(name, value);
                }
            }
            let req = builder.body(Full::new(body))?;
            let resp = tokio::time::timeout(PROXY_TIMEOUT, sender.send_request(req))
                .await
                .map_err(|_| anyhow!("unix socket request timed out"))??;
            let status = resp.status();
            let mut resp_headers = HeaderMap::new();
            for (name, value) in resp.headers() {
                if !is_hop_by_hop_or_spoofable(name) {
                    resp_headers.append(name.clone(), value.clone());
                }
            }
            let collected = tokio::time::timeout(PROXY_TIMEOUT, resp.into_body().collect())
                .await
                .map_err(|_| anyhow!("unix socket response body timed out"))??
                .to_bytes();
            Ok((status, resp_headers, collected))
        }
    }
}

pub fn build_outbound_extension_headers(
    incoming: &HeaderMap,
    minted_assertion: Option<&str>,
) -> HeaderMap {
    let mut out = incoming.clone();
    strip_spoofable_headers(&mut out);
    out.remove(ASSERTION_HEADER);
    out.remove(header::AUTHORIZATION);
    if let Some(assertion) = minted_assertion {
        if let Ok(hv) = HeaderValue::from_str(assertion) {
            out.insert(HeaderName::from_static(ASSERTION_HEADER), hv);
        }
    }
    out
}

pub fn mint_extension_assertion(
    gateway: &GatewayAppState,
    auth_config: &ArexAuthConfig,
    ws_auth: &WorkspaceAuth,
    identity: Option<&GatewayIdentity>,
) -> Option<String> {
    let secret = gateway.try_assertion_secret()?;
    let ws_uuid = identity
        .and_then(|id| id.workspace_id)
        .or_else(|| Uuid::parse_str(ws_auth.workspace_id.trim()).ok())
        .or(Some(auth_config.local_workspace_id.as_uuid()));
    let sub = identity
        .map(|id| id.sub.as_str())
        .unwrap_or("extension-caller");
    let email = identity.and_then(|id| id.email.as_deref());
    let roles = identity
        .map(|id| id.roles.clone())
        .unwrap_or_else(|| vec!["member".to_string()]);
    let caps = identity.and_then(|id| {
        if id.capabilities.is_empty() {
            None
        } else {
            Some(id.capabilities.clone())
        }
    });
    let agent_id = identity
        .and_then(|id| id.agent_id.as_deref())
        .or(ws_auth.agent_id.as_deref());
    let agent_name = identity
        .and_then(|id| id.agent_name.as_deref())
        .or(ws_auth.agent_name.as_deref());
    let pinned = identity.is_some_and(|id| id.workspace_pinned);

    mint_gateway_assertion(
        sub, ws_uuid, email, roles, caps, agent_id, agent_name, pinned, secret,
    )
    .ok()
}

pub fn mint_system_workspace_assertion(secret: Option<&str>, workspace_id: &str) -> Option<String> {
    let secret = secret?.trim();
    if secret.is_empty() {
        return None;
    }
    let ws_uuid = Uuid::parse_str(workspace_id.trim()).ok();
    mint_gateway_assertion(
        "blackbox-span-hook",
        ws_uuid,
        None,
        vec!["member".to_string()],
        Some(vec!["ingest".to_string()]),
        None,
        None,
        false,
        secret,
    )
    .ok()
}

fn is_websocket_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

fn bad_gateway(msg: impl Into<String>) -> Response {
    (
        StatusCode::BAD_GATEWAY,
        axum::Json(json!({ "message": msg.into() })),
    )
        .into_response()
}

pub async fn proxy_matched_extension_request(
    State(state): State<crate::routes::ArexState>,
    matched_ext: RegisteredExtension,
    route_auth: ExtensionRouteAuth,
    upstream_path: String,
    req: Request,
) -> Response {
    let (mut parts, body) = req.into_parts();
    let method = parts.method.clone();
    let query_suffix = parts
        .uri
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let upstream_path_and_query = format!("{upstream_path}{query_suffix}");

    let minted_assertion = if matches!(
        route_auth,
        ExtensionRouteAuth::Public | ExtensionRouteAuth::Ui
    ) || method == Method::OPTIONS
    {
        None
    } else {
        let (caller_has_explicit_token, caller_is_guest) = inspect_caller_headers(&parts.headers);
        let mut auth_req = Request::from_parts(parts, axum::body::Body::empty());
        if let Err(err_resp) =
            authenticate_arex_request(&state.gateway, &state.auth_config, &mut auth_req).await
        {
            return *err_resp;
        }
        let mut identity = auth_req.extensions().get::<GatewayIdentity>().cloned();
        let ws_auth = auth_req
            .extensions()
            .get::<WorkspaceAuth>()
            .cloned()
            .unwrap_or_else(|| local_workspace_auth(state.auth_config.local_workspace_id));

        let is_agent = identity
            .as_ref()
            .is_some_and(|id| id.agent_id.is_some() || !id.capabilities.is_empty());
        if route_auth == ExtensionRouteAuth::Workspace && is_agent {
            return (
                StatusCode::FORBIDDEN,
                axum::Json(
                    json!({ "message": "Ingestion keys cannot access workspace extension routes" }),
                ),
            )
                .into_response();
        }
        if !is_agent {
            if state.auth_config.mode == ArexAuthMode::Local && !caller_has_explicit_token {
                if let Some(ref mut id) = identity {
                    id.sub = "anonymous".to_string();
                    id.roles = vec!["anonymous".to_string()];
                }
            } else if caller_is_guest {
                if let Some(ref mut id) = identity {
                    id.roles = vec!["guest".to_string()];
                }
            }
        }
        let assertion = mint_extension_assertion(
            &state.gateway,
            &state.auth_config,
            &ws_auth,
            identity.as_ref(),
        );
        parts = auth_req.into_parts().0;
        assertion
    };

    let outbound_headers =
        build_outbound_extension_headers(&parts.headers, minted_assertion.as_deref());

    if is_websocket_upgrade(&parts.headers) {
        let mut ws_parts = parts;
        match WebSocketUpgrade::from_request_parts(&mut ws_parts, &()).await {
            Ok(ws) => {
                let endpoint = matched_ext.endpoint.clone();
                return ws.on_upgrade(move |client_ws| {
                    bridge_websocket_stream(
                        client_ws,
                        endpoint,
                        upstream_path_and_query,
                        outbound_headers,
                    )
                });
            }
            Err(err) => {
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(json!({ "message": format!("invalid websocket upgrade: {err}") })),
                )
                    .into_response();
            }
        }
    }

    let body_bytes = match axum::body::to_bytes(body, 64 * 1024 * 1024).await {
        Ok(b) => b,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(json!({ "message": format!("read request body failed: {err}") })),
            )
                .into_response();
        }
    };

    match forward_http(
        &state.http_client,
        &matched_ext.endpoint,
        method,
        &upstream_path_and_query,
        outbound_headers,
        body_bytes,
    )
    .await
    {
        Ok((status, resp_headers, resp_bytes)) => {
            let mut resp = Response::new(axum::body::Body::from(resp_bytes));
            *resp.status_mut() = status;
            *resp.headers_mut() = resp_headers;
            resp
        }
        Err(err) => bad_gateway(format!(
            "extension `{}` request failed: {err}",
            matched_ext.manifest.name
        )),
    }
}

async fn bridge_websocket_stream(
    client_ws: WebSocket,
    endpoint: ExtensionEndpoint,
    path_and_query: String,
    outbound_headers: HeaderMap,
) {
    let norm_path = if path_and_query.starts_with('/') {
        path_and_query
    } else {
        format!("/{path_and_query}")
    };

    let upstream_ws = match endpoint {
        ExtensionEndpoint::UnixSocket(sock_path) => {
            let ws_uri = format!("ws://localhost{norm_path}");
            let mut ws_req = match ws_uri.into_client_request() {
                Ok(r) => r,
                Err(e) => {
                    warn!("build unix websocket request failed: {e}");
                    return;
                }
            };
            apply_ws_headers(ws_req.headers_mut(), &outbound_headers);
            let stream = match UnixStream::connect(&sock_path).await {
                Ok(s) => s,
                Err(e) => {
                    warn!("connect extension unix socket for ws failed: {e}");
                    return;
                }
            };
            match tokio_tungstenite::client_async(ws_req, stream).await {
                Ok((ws, _)) => EitherWs::PlainUnix(ws),
                Err(e) => {
                    warn!("extension unix ws handshake failed: {e}");
                    return;
                }
            }
        }
        ExtensionEndpoint::Http(url) => {
            let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
            let host = match url.host_str() {
                Some(h) => h,
                None => return,
            };
            let port_part = url.port().map(|p| format!(":{p}")).unwrap_or_default();
            let base_path = url.path().trim_end_matches('/');
            let ws_uri = format!("{scheme}://{host}{port_part}{base_path}{norm_path}");
            let mut ws_req = match ws_uri.into_client_request() {
                Ok(r) => r,
                Err(e) => {
                    warn!("build extension ws request failed: {e}");
                    return;
                }
            };
            apply_ws_headers(ws_req.headers_mut(), &outbound_headers);
            if scheme == "ws" {
                let port = url.port().unwrap_or(80);
                let stream = match TcpStream::connect((host, port)).await {
                    Ok(s) => s,
                    Err(e) => {
                        warn!("connect extension tcp ws failed: {e}");
                        return;
                    }
                };
                match tokio_tungstenite::client_async(ws_req, stream).await {
                    Ok((ws, _)) => EitherWs::PlainTcp(ws),
                    Err(e) => {
                        warn!("extension tcp ws handshake failed: {e}");
                        return;
                    }
                }
            } else {
                match tokio_tungstenite::connect_async(ws_req).await {
                    Ok((ws, _)) => EitherWs::Tls(ws),
                    Err(e) => {
                        warn!("extension wss handshake failed: {e}");
                        return;
                    }
                }
            }
        }
    };

    match upstream_ws {
        EitherWs::PlainUnix(up) => pump_ws(client_ws, up).await,
        EitherWs::PlainTcp(up) => pump_ws(client_ws, up).await,
        EitherWs::Tls(up) => pump_ws(client_ws, up).await,
    }
}

enum EitherWs {
    PlainUnix(tokio_tungstenite::WebSocketStream<UnixStream>),
    PlainTcp(tokio_tungstenite::WebSocketStream<TcpStream>),
    Tls(tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>),
}

fn apply_ws_headers(target: &mut HeaderMap, outbound: &HeaderMap) {
    for (name, value) in outbound {
        let lower = name.as_str().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "connection"
                | "upgrade"
                | "host"
                | "sec-websocket-key"
                | "sec-websocket-version"
                | "sec-websocket-extensions"
        ) {
            continue;
        }
        target.append(name.clone(), value.clone());
    }
}

async fn pump_ws<S>(client_ws: WebSocket, upstream_ws: tokio_tungstenite::WebSocketStream<S>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut client_tx, mut client_rx) = client_ws.split();
    let (mut up_tx, mut up_rx) = upstream_ws.split();

    loop {
        tokio::select! {
            msg = client_rx.next() => {
                match msg {
                    Some(Ok(ax_msg)) => {
                        if let Some(ws_msg) = axum_to_tungstenite(ax_msg) {
                            let is_close = matches!(ws_msg, WsMsg::Close(_));
                            if up_tx.send(ws_msg).await.is_err() || is_close {
                                break;
                            }
                        }
                    }
                    _ => break,
                }
            }
            msg = up_rx.next() => {
                match msg {
                    Some(Ok(ws_msg)) => {
                        if let Some(ax_msg) = tungstenite_to_axum(ws_msg) {
                            let is_close = matches!(ax_msg, AxumWsMsg::Close(_));
                            if client_tx.send(ax_msg).await.is_err() || is_close {
                                break;
                            }
                        }
                    }
                    _ => break,
                }
            }
        }
    }
}

fn axum_to_tungstenite(msg: AxumWsMsg) -> Option<WsMsg> {
    match msg {
        AxumWsMsg::Text(t) => Some(WsMsg::Text(t.as_str().into())),
        AxumWsMsg::Binary(b) => Some(WsMsg::Binary(b)),
        AxumWsMsg::Ping(p) => Some(WsMsg::Ping(p)),
        AxumWsMsg::Pong(p) => Some(WsMsg::Pong(p)),
        AxumWsMsg::Close(frame) => Some(WsMsg::Close(frame.map(|f| WsCloseFrame {
            code: CloseCode::from(f.code),
            reason: f.reason.as_str().into(),
        }))),
    }
}

fn tungstenite_to_axum(msg: WsMsg) -> Option<AxumWsMsg> {
    match msg {
        WsMsg::Text(t) => Some(AxumWsMsg::Text(t.as_str().into())),
        WsMsg::Binary(b) => Some(AxumWsMsg::Binary(b)),
        WsMsg::Ping(p) => Some(AxumWsMsg::Ping(p)),
        WsMsg::Pong(p) => Some(AxumWsMsg::Pong(p)),
        WsMsg::Close(frame) => Some(AxumWsMsg::Close(frame.map(|f| AxumCloseFrame {
            code: f.code.into(),
            reason: f.reason.as_str().into(),
        }))),
        WsMsg::Frame(_) => None,
    }
}

pub async fn extension_proxy_fallback(
    State(state): State<crate::routes::ArexState>,
    req: Request,
) -> Option<Response> {
    let path = req.uri().path().to_string();
    let (ext, m) = state.extensions.match_route(&path).await?;
    Some(proxy_matched_extension_request(State(state), ext, m.auth, m.upstream_path, req).await)
}

#[allow(clippy::too_many_arguments)]
pub async fn proxy_explicit_extension_request(
    state: &crate::routes::ArexState,
    ext: RegisteredExtension,
    route_auth: ExtensionRouteAuth,
    upstream_path: String,
    req: Request,
) -> Response {
    proxy_matched_extension_request(State(state.clone()), ext, route_auth, upstream_path, req).await
}

pub async fn refresh_host_once(host: &ExtensionHost) -> bool {
    host.sync_missing_manifests().await
}

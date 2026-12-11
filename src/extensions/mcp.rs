use super::proxy::{forward_http, mint_extension_assertion};
use super::{ExtensionHost, RegisteredExtension};
use crate::auth::ArexAuthConfig;
use crate::blackbox_mcp::tools::is_blackbox_core_tool_name;
use crate::gateway::middleware::{GatewayAppState, GatewayIdentity};
use axum::body::Bytes;
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method};
use serde_json::{json, Value};
use softprobe_runtime::authn::WorkspaceAuth;
use softprobe_runtime::softprobe_assertion::ASSERTION_HEADER;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone)]
pub struct FederatedMcpTool {
    pub exposed_name: String,
    pub original_name: String,
    pub extension: RegisteredExtension,
    pub mcp_endpoint: String,
    pub definition: Value,
}

pub async fn discover_extension_tools(
    host: &ExtensionHost,
    exclude_names: &HashSet<&str>,
) -> Vec<FederatedMcpTool> {
    let extensions = host.snapshot_registered().await;
    let mut raw_entries: Vec<(RegisteredExtension, String, Value)> = Vec::new();
    let mut name_counts: HashMap<String, usize> = HashMap::new();

    for ext in extensions {
        let Some(mcp_ep) = ext.manifest.mcp_endpoint.as_deref() else {
            continue;
        };
        let defs = if !ext.manifest.mcp_tools.is_empty() {
            ext.manifest.mcp_tools.clone()
        } else {
            fetch_remote_mcp_tools(host.http_client(), &ext, mcp_ep).await
        };
        for def in defs {
            let Some(orig_name) = def
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            *name_counts.entry(orig_name.to_string()).or_insert(0) += 1;
            raw_entries.push((ext.clone(), mcp_ep.to_string(), def));
        }
    }

    let mut out = Vec::with_capacity(raw_entries.len());
    let mut used_exposed = HashSet::new();
    for (ext, mcp_ep, mut def) in raw_entries {
        let orig_name = def["name"].as_str().unwrap_or("").trim().to_string();
        let collides_with_core =
            is_blackbox_core_tool_name(&orig_name) || exclude_names.contains(orig_name.as_str());
        let collides_across_exts = name_counts.get(&orig_name).copied().unwrap_or(0) > 1;
        let mut exposed_name =
            if !collides_with_core && !collides_across_exts && !used_exposed.contains(&orig_name) {
                orig_name.clone()
            } else {
                format!("{}_{}", sanitize_tool_prefix(&ext.manifest.name), orig_name)
            };
        while used_exposed.contains(&exposed_name) || is_blackbox_core_tool_name(&exposed_name) {
            exposed_name = format!("{}_{}", exposed_name, used_exposed.len());
        }
        used_exposed.insert(exposed_name.clone());
        if let Some(obj) = def.as_object_mut() {
            obj.insert("name".to_string(), Value::String(exposed_name.clone()));
        }
        out.push(FederatedMcpTool {
            exposed_name,
            original_name: orig_name,
            extension: ext,
            mcp_endpoint: mcp_ep,
            definition: def,
        });
    }
    out
}

fn sanitize_tool_prefix(name: &str) -> String {
    name.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

async fn fetch_remote_mcp_tools(
    http: &reqwest::Client,
    ext: &RegisteredExtension,
    mcp_endpoint: &str,
) -> Vec<Value> {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let body = Bytes::from(
        serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": "ext-list",
            "method": "tools/list",
            "params": {}
        }))
        .unwrap_or_default(),
    );
    let Ok((status, _, resp_bytes)) = forward_http(
        http,
        &ext.endpoint,
        Method::POST,
        mcp_endpoint,
        headers,
        body,
    )
    .await
    else {
        return Vec::new();
    };
    if !status.is_success() {
        return Vec::new();
    }
    let Ok(parsed) = serde_json::from_slice::<Value>(&resp_bytes) else {
        return Vec::new();
    };
    parsed
        .get("result")
        .and_then(|r| r.get("tools"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

#[allow(clippy::too_many_arguments)]
pub async fn call_federated_mcp_tool(
    host: &ExtensionHost,
    gateway: &GatewayAppState,
    auth_config: &ArexAuthConfig,
    ws_auth: &WorkspaceAuth,
    identity: Option<&GatewayIdentity>,
    tool: &FederatedMcpTool,
    args: Value,
) -> Result<(bool, Value), String> {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if let Some(assertion) = mint_extension_assertion(gateway, auth_config, ws_auth, identity) {
        if let Ok(hv) = HeaderValue::from_str(&assertion) {
            headers.insert(HeaderName::from_static(ASSERTION_HEADER), hv);
        }
    }
    let rpc_body = serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": tool.original_name,
            "arguments": args,
        }
    }))
    .map_err(|e| format!("encode extension MCP request failed: {e}"))?;

    let (status, _, resp_bytes) = forward_http(
        host.http_client(),
        &tool.extension.endpoint,
        Method::POST,
        &tool.mcp_endpoint,
        headers,
        Bytes::from(rpc_body),
    )
    .await
    .map_err(|e| {
        format!(
            "extension `{}` MCP call failed: {e}",
            tool.extension.manifest.name
        )
    })?;

    let parsed: Value = serde_json::from_slice(&resp_bytes).map_err(|e| {
        format!(
            "extension `{}` returned invalid JSON-RPC (status {status}): {e}",
            tool.extension.manifest.name
        )
    })?;
    if let Some(err_obj) = parsed.get("error").filter(|v| !v.is_null()) {
        let msg = err_obj
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("extension MCP error");
        return Err(msg.to_string());
    }
    let Some(result) = parsed.get("result") else {
        return Err(format!(
            "extension `{}` returned MCP response without result or error",
            tool.extension.manifest.name
        ));
    };

    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if let Some(sc) = result.get("structuredContent").filter(|v| !v.is_null()) {
        return Ok((!is_error, sc.clone()));
    }
    if let Some(text) = result
        .get("content")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|c| c.get("text"))
        .and_then(Value::as_str)
    {
        if let Ok(json_payload) = serde_json::from_str::<Value>(text) {
            return Ok((!is_error, json_payload));
        }
        return Ok((!is_error, Value::String(text.to_string())));
    }
    Ok((!is_error, result.clone()))
}

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExtensionEndpoint {
    Http(reqwest::Url),
    UnixSocket(PathBuf),
}

impl ExtensionEndpoint {
    pub fn parse(raw: &str) -> Result<Self> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            bail!("extension endpoint cannot be empty");
        }
        if let Some(rest) = trimmed.strip_prefix("unix://") {
            let path = rest.trim();
            if path.is_empty() {
                bail!("unix socket extension endpoint missing path");
            }
            return Ok(Self::UnixSocket(PathBuf::from(path)));
        }
        if let Some(rest) = trimmed.strip_prefix("unix:") {
            let path = rest.trim();
            if path.is_empty() {
                bail!("unix socket extension endpoint missing path");
            }
            return Ok(Self::UnixSocket(PathBuf::from(path)));
        }
        if trimmed.starts_with('/') {
            return Ok(Self::UnixSocket(PathBuf::from(trimmed)));
        }
        let parsed = reqwest::Url::parse(trimmed)
            .with_context(|| format!("invalid extension endpoint URL `{trimmed}`"))?;
        match parsed.scheme() {
            "http" | "https" => Ok(Self::Http(parsed)),
            other => bail!("unsupported extension endpoint scheme `{other}`"),
        }
    }

    pub fn display_str(&self) -> String {
        match self {
            Self::Http(url) => url.as_str().trim_end_matches('/').to_string(),
            Self::UnixSocket(path) => format!("unix://{}", path.display()),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionConfig {
    pub name: String,
    pub endpoint: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct BlackboxTomlConfig {
    #[serde(default)]
    extensions: Vec<ExtensionConfig>,
}

fn default_manifest_version() -> String {
    "0.1.0".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionManifest {
    pub name: String,
    #[serde(default = "default_manifest_version")]
    pub version: String,
    #[serde(default)]
    pub route_prefixes: Vec<String>,
    #[serde(default)]
    pub agent_route_prefixes: Vec<String>,
    #[serde(default)]
    pub public_routes: Vec<String>,
    #[serde(default)]
    pub ui_mount: Option<String>,
    #[serde(default)]
    pub mcp_endpoint: Option<String>,
    #[serde(default)]
    pub span_hook_endpoint: Option<String>,
    #[serde(default)]
    pub mcp_tools: Vec<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtensionRouteAuth {
    Public,
    AgentOrWorkspace,
    Workspace,
    Ui,
}

#[derive(Debug, Clone)]
pub struct ExtensionRouteMatch {
    pub auth: ExtensionRouteAuth,
    pub upstream_path: String,
    pub matched_prefix_len: usize,
}

impl ExtensionManifest {
    pub fn match_route(&self, req_path: &str) -> Option<ExtensionRouteMatch> {
        let mut best: Option<ExtensionRouteMatch> = None;
        let mut consider = |prefix: &str, auth: ExtensionRouteAuth, upstream_path: String| {
            let score = normalize_prefix(prefix).len();
            let replace = match &best {
                None => true,
                Some(prev) => {
                    score > prev.matched_prefix_len
                        || (score == prev.matched_prefix_len && auth == ExtensionRouteAuth::Public)
                }
            };
            if replace {
                best = Some(ExtensionRouteMatch {
                    auth,
                    upstream_path,
                    matched_prefix_len: score,
                });
            }
        };

        for prefix in &self.route_prefixes {
            if path_matches_prefix(req_path, prefix) {
                consider(prefix, ExtensionRouteAuth::Workspace, req_path.to_string());
            }
        }
        for prefix in &self.agent_route_prefixes {
            if path_matches_prefix(req_path, prefix) {
                consider(
                    prefix,
                    ExtensionRouteAuth::AgentOrWorkspace,
                    req_path.to_string(),
                );
            }
        }
        for prefix in &self.public_routes {
            if path_matches_prefix(req_path, prefix) {
                consider(prefix, ExtensionRouteAuth::Public, req_path.to_string());
            }
        }
        if let Some(mount) = self.ui_mount.as_deref() {
            let norm_mount = normalize_prefix(mount);
            if !norm_mount.is_empty() && path_matches_prefix(req_path, &norm_mount) {
                let stripped = req_path.strip_prefix(&norm_mount).unwrap_or("");
                let upstream = if stripped.is_empty() {
                    "/".to_string()
                } else if stripped.starts_with('/') {
                    stripped.to_string()
                } else {
                    format!("/{stripped}")
                };
                consider(&norm_mount, ExtensionRouteAuth::Ui, upstream);
            }
        }

        best
    }
}

pub fn normalize_prefix(raw: &str) -> String {
    let trimmed = raw.trim();
    let without_glob = trimmed
        .strip_suffix("/*")
        .or_else(|| trimmed.strip_suffix('*'))
        .unwrap_or(trimmed);
    let clean = without_glob.trim_end_matches('/');
    if clean.is_empty() {
        String::new()
    } else if clean.starts_with('/') {
        clean.to_string()
    } else {
        format!("/{clean}")
    }
}

pub fn path_matches_prefix(req_path: &str, raw_prefix: &str) -> bool {
    let prefix = normalize_prefix(raw_prefix);
    if prefix.is_empty() {
        return false;
    }
    if req_path == prefix {
        return true;
    }
    req_path
        .strip_prefix(&prefix)
        .is_some_and(|rest| rest.starts_with('/'))
}

pub fn load_extension_configs_from_env_and_files() -> Vec<ExtensionConfig> {
    let mut configs = Vec::new();
    for path in candidate_blackbox_toml_paths() {
        if let Ok(raw) = std::fs::read_to_string(&path) {
            if let Ok(parsed) = toml::from_str::<BlackboxTomlConfig>(&raw) {
                configs.extend(parsed.extensions);
            }
        }
    }
    if let Ok(raw_env) = std::env::var("SOFTPROBE_EXTENSIONS") {
        let env_entries = parse_extensions_env(&raw_env);
        configs.extend(env_entries);
    }
    dedupe_configs(configs)
}

fn candidate_blackbox_toml_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Ok(explicit) = std::env::var("BLACKBOX_CONFIG") {
        let clean = explicit.trim();
        if !clean.is_empty() {
            paths.push(PathBuf::from(clean));
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        let p = Path::new(&home).join(".blackbox").join("blackbox.toml");
        if !paths.contains(&p) {
            paths.push(p);
        }
    }
    let cwd_cfg = PathBuf::from("blackbox.toml");
    if !paths.contains(&cwd_cfg) {
        paths.push(cwd_cfg);
    }
    paths
}

pub fn parse_extensions_env(raw: &str) -> Vec<ExtensionConfig> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('[') {
        if let Ok(list) = serde_json::from_str::<Vec<ExtensionConfig>>(trimmed) {
            return list;
        }
    }
    if trimmed.starts_with('{') {
        if let Ok(one) = serde_json::from_str::<ExtensionConfig>(trimmed) {
            return vec![one];
        }
    }
    let mut out = Vec::new();
    for (idx, part) in trimmed.split(',').enumerate() {
        let token = part.trim();
        if token.is_empty() {
            continue;
        }
        if let Some((name, endpoint)) = token.split_once('=') {
            let clean_name = name.trim();
            let clean_ep = endpoint.trim();
            if !clean_name.is_empty() && !clean_ep.is_empty() {
                out.push(ExtensionConfig {
                    name: clean_name.to_string(),
                    endpoint: clean_ep.to_string(),
                });
            }
        } else {
            out.push(ExtensionConfig {
                name: format!("ext-{idx}"),
                endpoint: token.to_string(),
            });
        }
    }
    out
}

fn dedupe_configs(entries: Vec<ExtensionConfig>) -> Vec<ExtensionConfig> {
    let mut by_name: HashMap<String, ExtensionConfig> = HashMap::new();
    let mut order = Vec::new();
    for entry in entries {
        let clean_name = entry.name.trim().to_string();
        let clean_ep = entry.endpoint.trim().to_string();
        if clean_name.is_empty() || clean_ep.is_empty() {
            continue;
        }
        if !by_name.contains_key(&clean_name) {
            order.push(clean_name.clone());
        }
        by_name.insert(
            clean_name.clone(),
            ExtensionConfig {
                name: clean_name,
                endpoint: clean_ep,
            },
        );
    }
    order
        .into_iter()
        .filter_map(|name| by_name.remove(&name))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_http_and_unix_endpoints_and_env_specs() {
        assert!(matches!(
            ExtensionEndpoint::parse("http://127.0.0.1:8091/").unwrap(),
            ExtensionEndpoint::Http(_)
        ));
        assert!(matches!(
            ExtensionEndpoint::parse("unix:///tmp/arex.sock").unwrap(),
            ExtensionEndpoint::UnixSocket(ref p) if p == Path::new("/tmp/arex.sock")
        ));

        let from_json = parse_extensions_env(r#"[{"name":"arex","endpoint":"http://arex:8091"}]"#);
        assert_eq!(from_json.len(), 1);
        assert_eq!(from_json[0].name, "arex");

        let from_kv =
            parse_extensions_env("arex=unix:///tmp/arex.sock,custom=http://127.0.0.1:9001");
        assert_eq!(from_kv.len(), 2);
        assert_eq!(from_kv[1].endpoint, "http://127.0.0.1:9001");
    }

    #[test]
    fn route_matching_respects_boundaries_and_precedence() {
        let manifest = ExtensionManifest {
            name: "arex".to_string(),
            version: "0.1.0".to_string(),
            route_prefixes: vec!["/v1/arex".to_string(), "/api/storage".to_string()],
            agent_route_prefixes: vec!["/api/storage/record/query".to_string()],
            public_routes: vec!["/v1/arex/ui-config".to_string()],
            ui_mount: Some("/arex".to_string()),
            mcp_endpoint: Some("/mcp".to_string()),
            span_hook_endpoint: Some("/hooks/spans".to_string()),
            mcp_tools: Vec::new(),
        };

        assert_eq!(
            manifest.match_route("/v1/arex/ui-config").unwrap().auth,
            ExtensionRouteAuth::Public
        );
        assert_eq!(
            manifest.match_route("/v1/arex/test-cases").unwrap().auth,
            ExtensionRouteAuth::Workspace
        );
        assert!(manifest.match_route("/v1/arex2/test-cases").is_none());
        assert_eq!(
            manifest
                .match_route("/api/storage/record/query")
                .unwrap()
                .auth,
            ExtensionRouteAuth::AgentOrWorkspace
        );
        let ui_hit = manifest.match_route("/arex/assets/app.js").unwrap();
        assert_eq!(ui_hit.auth, ExtensionRouteAuth::Ui);
        assert_eq!(ui_hit.upstream_path, "/assets/app.js");
    }
}

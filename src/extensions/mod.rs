pub mod manifest;
pub mod mcp;
pub mod proxy;
pub mod span_hook;

pub use manifest::{
    load_extension_configs_from_env_and_files, parse_extensions_env, ExtensionConfig,
    ExtensionEndpoint, ExtensionManifest, ExtensionRouteAuth, ExtensionRouteMatch,
};
pub use mcp::{call_federated_mcp_tool, discover_extension_tools, FederatedMcpTool};
pub use proxy::{
    extension_proxy_fallback, forward_http, proxy_explicit_extension_request,
    proxy_matched_extension_request,
};
pub use span_hook::ExtensionSpanHook;

use anyhow::Result;
use axum::body::Bytes;
use axum::http::{HeaderMap, Method};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, RwLock};
use tracing::{info, warn};

#[derive(Debug, Clone)]
pub struct RegisteredExtension {
    pub config_name: String,
    pub endpoint: ExtensionEndpoint,
    pub manifest: ExtensionManifest,
}

#[derive(Clone)]
pub struct ExtensionHost {
    configs: Arc<Vec<(String, ExtensionEndpoint)>>,
    registered: Arc<RwLock<Vec<RegisteredExtension>>>,
    sync_lock: Arc<Mutex<()>>,
    http_client: reqwest::Client,
}

impl ExtensionHost {
    pub fn empty(http_client: reqwest::Client) -> Self {
        Self {
            configs: Arc::new(Vec::new()),
            registered: Arc::new(RwLock::new(Vec::new())),
            sync_lock: Arc::new(Mutex::new(())),
            http_client,
        }
    }

    pub fn from_manifests(
        manifests: Vec<(ExtensionEndpoint, ExtensionManifest)>,
        http_client: reqwest::Client,
    ) -> Self {
        let mut configs = Vec::with_capacity(manifests.len());
        let mut regs = Vec::with_capacity(manifests.len());
        for (ep, manifest) in manifests {
            configs.push((manifest.name.clone(), ep.clone()));
            regs.push(RegisteredExtension {
                config_name: manifest.name.clone(),
                endpoint: ep,
                manifest,
            });
        }
        Self {
            configs: Arc::new(configs),
            registered: Arc::new(RwLock::new(regs)),
            sync_lock: Arc::new(Mutex::new(())),
            http_client,
        }
    }

    pub async fn connect_from_entries(
        entries: Vec<ExtensionConfig>,
        http_client: reqwest::Client,
    ) -> Result<Self> {
        let mut parsed_configs = Vec::with_capacity(entries.len());
        for entry in entries {
            let endpoint = ExtensionEndpoint::parse(&entry.endpoint)?;
            parsed_configs.push((entry.name, endpoint));
        }
        let host = Self {
            configs: Arc::new(parsed_configs),
            registered: Arc::new(RwLock::new(Vec::new())),
            sync_lock: Arc::new(Mutex::new(())),
            http_client,
        };
        if !host.configs.is_empty() {
            host.sync_missing_manifests().await;
            let bg = host.clone();
            tokio::spawn(async move {
                loop {
                    let missing = {
                        let regs = bg.registered.read().await;
                        regs.len() < bg.configs.len()
                    };
                    if !missing {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    bg.sync_missing_manifests().await;
                }
            });
        }
        Ok(host)
    }

    pub fn http_client(&self) -> &reqwest::Client {
        &self.http_client
    }

    pub fn has_configured_extensions(&self) -> bool {
        !self.configs.is_empty()
    }

    pub async fn snapshot_registered(&self) -> Vec<RegisteredExtension> {
        self.registered.read().await.clone()
    }

    pub async fn register_manifest(
        &self,
        endpoint: ExtensionEndpoint,
        manifest: ExtensionManifest,
    ) {
        let mut regs = self.registered.write().await;
        if let Some(existing) = regs
            .iter_mut()
            .find(|r| r.manifest.name == manifest.name || r.endpoint == endpoint)
        {
            existing.endpoint = endpoint;
            existing.manifest = manifest;
        } else {
            regs.push(RegisteredExtension {
                config_name: manifest.name.clone(),
                endpoint,
                manifest,
            });
        }
    }

    pub async fn sync_missing_manifests(&self) -> bool {
        if self.configs.is_empty() {
            return false;
        }
        let _guard = self.sync_lock.lock().await;
        let existing_names: HashSet<String> = {
            self.registered
                .read()
                .await
                .iter()
                .map(|r| r.config_name.clone())
                .collect()
        };
        let mut newly_added = false;
        for (cfg_name, ep) in self.configs.iter() {
            if existing_names.contains(cfg_name) {
                continue;
            }
            match fetch_manifest(&self.http_client, ep).await {
                Ok(mut manifest) => {
                    if manifest.name.trim().is_empty() {
                        manifest.name = cfg_name.clone();
                    }
                    info!(
                        "Loaded extension manifest `{}` (version={}, endpoint={})",
                        manifest.name,
                        manifest.version,
                        ep.display_str()
                    );
                    let mut regs = self.registered.write().await;
                    regs.push(RegisteredExtension {
                        config_name: cfg_name.clone(),
                        endpoint: ep.clone(),
                        manifest,
                    });
                    newly_added = true;
                }
                Err(err) => {
                    warn!(
                        "Extension `{cfg_name}` at `{}` did not return /manifest yet: {err}",
                        ep.display_str()
                    );
                }
            }
        }
        newly_added
    }

    pub async fn match_route(
        &self,
        req_path: &str,
    ) -> Option<(RegisteredExtension, ExtensionRouteMatch)> {
        let mut best: Option<(RegisteredExtension, ExtensionRouteMatch)> = None;
        {
            let regs = self.registered.read().await;
            for ext in regs.iter() {
                if let Some(m) = ext.manifest.match_route(req_path) {
                    let replace = match &best {
                        None => true,
                        Some((_, prev)) => m.matched_prefix_len > prev.matched_prefix_len,
                    };
                    if replace {
                        best = Some((ext.clone(), m));
                    }
                }
            }
        }
        if best.is_some() {
            return best;
        }
        if self.registered.read().await.len() < self.configs.len()
            && self.sync_missing_manifests().await
        {
            let regs = self.registered.read().await;
            for ext in regs.iter() {
                if let Some(m) = ext.manifest.match_route(req_path) {
                    let replace = match &best {
                        None => true,
                        Some((_, prev)) => m.matched_prefix_len > prev.matched_prefix_len,
                    };
                    if replace {
                        best = Some((ext.clone(), m));
                    }
                }
            }
        }
        best
    }

    pub async fn claims_route(&self, req_path: &str) -> bool {
        self.match_route(req_path).await.is_some()
    }

    pub async fn span_hook_targets(&self) -> Vec<(RegisteredExtension, String)> {
        if self.registered.read().await.len() < self.configs.len() {
            let _ = self.sync_missing_manifests().await;
        }
        self.registered
            .read()
            .await
            .iter()
            .filter_map(|ext| {
                ext.manifest
                    .span_hook_endpoint
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|ep| (ext.clone(), ep.to_string()))
            })
            .collect()
    }
}

async fn fetch_manifest(
    http: &reqwest::Client,
    endpoint: &ExtensionEndpoint,
) -> Result<ExtensionManifest> {
    let (status, _, bytes) = forward_http(
        http,
        endpoint,
        Method::GET,
        "/manifest",
        HeaderMap::new(),
        Bytes::new(),
    )
    .await?;
    if !status.is_success() {
        anyhow::bail!("GET /manifest returned HTTP {status}");
    }
    let manifest: ExtensionManifest = serde_json::from_slice(&bytes)?;
    Ok(manifest)
}

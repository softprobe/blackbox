use anyhow::{anyhow, Context};
use clap::Args;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

pub const DEFAULT_LOCAL_URL: &str = "http://127.0.0.1:8090";
pub const DEFAULT_CLOUD_URL: &str = "https://softprobe.ai";
pub const DEFAULT_LOCAL_PROFILE: &str = "local";
pub const DEFAULT_CLOUD_PROFILE: &str = "cloud";

#[derive(Debug, Clone, Args)]
pub struct LoginArgs {
    /// Target Blackbox server base URL (e.g. https://softprobe.ai)
    #[arg(long, default_value = DEFAULT_CLOUD_URL)]
    pub url: String,
    /// Bearer token (Supabase access token, JWT, or spk_ ingestion key)
    #[arg(long)]
    pub token: Option<String>,
    /// Name of the profile to save (defaults to 'cloud')
    #[arg(long, default_value = DEFAULT_CLOUD_PROFILE)]
    pub name: String,
}

#[derive(Debug, Clone, Args)]
pub struct UseArgs {
    /// Profile name to activate ('local', 'cloud', or a saved profile name)
    pub profile: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProfileConfig {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BlackboxCliConfig {
    #[serde(default = "default_active_profile")]
    pub active_profile: String,
    #[serde(default)]
    pub profiles: BTreeMap<String, ProfileConfig>,
}

fn default_active_profile() -> String {
    DEFAULT_LOCAL_PROFILE.to_string()
}

impl Default for BlackboxCliConfig {
    fn default() -> Self {
        Self {
            active_profile: default_active_profile(),
            profiles: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientTarget {
    pub profile_name: String,
    pub url: String,
    pub token: Option<String>,
}

pub fn default_data_dir() -> anyhow::Result<PathBuf> {
    let home = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .ok_or_else(|| anyhow!("HOME is not set; pass --data-dir explicitly"))?;
    Ok(home.join(".blackbox"))
}

pub fn default_config_path() -> anyhow::Result<PathBuf> {
    Ok(default_data_dir()?.join("config.toml"))
}

pub fn load_config_at(path: &Path) -> anyhow::Result<BlackboxCliConfig> {
    if !path.exists() {
        return Ok(BlackboxCliConfig::default());
    }
    let raw =
        fs::read_to_string(path).with_context(|| format!("read config at {}", path.display()))?;
    let parsed: BlackboxCliConfig =
        toml::from_str(&raw).with_context(|| format!("parse TOML at {}", path.display()))?;
    Ok(parsed)
}

pub fn save_config_at(path: &Path, cfg: &BlackboxCliConfig) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .with_context(|| format!("create config directory {}", parent.display()))?;
    }
    let rendered = toml::to_string_pretty(cfg).context("serialize Blackbox CLI config")?;
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut file = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .with_context(|| format!("open config at {}", path.display()))?;
        file.write_all(rendered.as_bytes())
            .with_context(|| format!("write config at {}", path.display()))?;
        file.sync_all()
            .with_context(|| format!("sync config at {}", path.display()))?;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .with_context(|| format!("chmod 0600 {}", path.display()))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(path, rendered).with_context(|| format!("write config at {}", path.display()))?;
    }
    Ok(())
}

fn validate_server_url(raw: &str) -> anyhow::Result<String> {
    let trimmed = raw.trim().trim_end_matches('/');
    anyhow::ensure!(!trimmed.is_empty(), "--url cannot be empty");
    let parsed = url::Url::parse(trimmed)
        .with_context(|| format!("invalid --url '{trimmed}' (expected http:// or https:// URL)"))?;
    anyhow::ensure!(
        matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some(),
        "invalid --url '{trimmed}' (expected http:// or https:// URL with host)"
    );
    Ok(trimmed.to_string())
}

pub fn resolve_client_target_from(
    cfg_path: Option<&Path>,
    profile_override: Option<&str>,
    url_override: Option<&str>,
    token_override: Option<&str>,
) -> anyhow::Result<ClientTarget> {
    let cfg = match cfg_path {
        Some(p) => load_config_at(p)?,
        None => BlackboxCliConfig::default(),
    };
    let explicit_profile = profile_override.map(str::trim).filter(|s| !s.is_empty());
    let chosen_profile = explicit_profile.unwrap_or(&cfg.active_profile).to_string();
    let trimmed_url_override = url_override.map(str::trim).filter(|s| !s.is_empty());

    let saved = cfg.profiles.get(&chosen_profile).cloned();
    let profile = match (saved, chosen_profile.as_str()) {
        (Some(p), _) => p,
        (None, DEFAULT_LOCAL_PROFILE) => ProfileConfig {
            url: DEFAULT_LOCAL_URL.to_string(),
            token: None,
        },
        (None, _) if explicit_profile.is_none() && trimmed_url_override.is_some() => {
            ProfileConfig {
                url: DEFAULT_LOCAL_URL.to_string(),
                token: None,
            }
        }
        (None, missing) => {
            anyhow::bail!(
                "profile '{missing}' is not configured; run 'blackbox login --url <url> --token <token>' or pass --url"
            );
        }
    };

    let url = match trimmed_url_override {
        Some(raw) => validate_server_url(raw)?,
        None => profile.url.trim_end_matches('/').to_string(),
    };
    let profile_url_norm = profile.url.trim_end_matches('/');
    let explicit_token = token_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    // Never forward a saved profile token to a different `--url` target unless `--token` was explicitly supplied.
    let token = explicit_token.or_else(|| {
        if url == profile_url_norm {
            profile.token
        } else {
            None
        }
    });

    Ok(ClientTarget {
        profile_name: chosen_profile,
        url,
        token,
    })
}

pub fn run_login_at(path: &Path, args: &LoginArgs, json_out: bool) -> anyhow::Result<()> {
    let url = validate_server_url(&args.url)?;
    let token = args
        .token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            std::env::var("SOFTPROBE_TOKEN")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .ok_or_else(|| {
            anyhow!("--token <token> (or SOFTPROBE_TOKEN env var) is required for 'blackbox login'")
        })?;
    let name = args.name.trim();
    anyhow::ensure!(!name.is_empty(), "--name cannot be empty");

    let mut cfg = load_config_at(path)?;
    cfg.active_profile = name.to_string();
    cfg.profiles.insert(
        name.to_string(),
        ProfileConfig {
            url: url.clone(),
            token: Some(token),
        },
    );
    save_config_at(path, &cfg)?;

    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "active_profile": cfg.active_profile,
                "url": url,
                "config_path": path.display().to_string(),
            }))?
        );
    } else {
        println!(
            "Logged in profile '{name}' -> {url} (saved to {})",
            path.display()
        );
    }
    Ok(())
}

pub fn run_use_at(path: &Path, args: &UseArgs, json_out: bool) -> anyhow::Result<()> {
    let target = args.profile.trim();
    anyhow::ensure!(!target.is_empty(), "profile name cannot be empty");
    let mut cfg = load_config_at(path)?;
    if target != DEFAULT_LOCAL_PROFILE && !cfg.profiles.contains_key(target) {
        anyhow::bail!(
            "profile '{target}' is not configured; run 'blackbox login --name {target} --url <url> --token <token>' first"
        );
    }
    if target == DEFAULT_LOCAL_PROFILE && !cfg.profiles.contains_key(DEFAULT_LOCAL_PROFILE) {
        cfg.profiles.insert(
            DEFAULT_LOCAL_PROFILE.to_string(),
            ProfileConfig {
                url: DEFAULT_LOCAL_URL.to_string(),
                token: None,
            },
        );
    }
    cfg.active_profile = target.to_string();
    save_config_at(path, &cfg)?;

    let url = cfg
        .profiles
        .get(target)
        .map(|p| p.url.as_str())
        .unwrap_or(DEFAULT_LOCAL_URL);
    if json_out {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "active_profile": cfg.active_profile,
                "url": url,
                "config_path": path.display().to_string(),
            }))?
        );
    } else {
        println!("Active Blackbox profile set to '{target}' ({url})");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn resolves_default_local_profile_without_config_file() {
        let dir = TempDir::new().expect("tempdir");
        let cfg_path = dir.path().join("config.toml");
        let target = resolve_client_target_from(Some(&cfg_path), None, None, None).expect("local");
        assert_eq!(target.profile_name, "local");
        assert_eq!(target.url, DEFAULT_LOCAL_URL);
        assert_eq!(target.token, None);
    }

    #[test]
    fn login_saves_cloud_profile_and_use_switches_back_to_local() {
        let dir = TempDir::new().expect("tempdir");
        let cfg_path = dir.path().join("config.toml");

        run_login_at(
            &cfg_path,
            &LoginArgs {
                url: "https://explorer-staging.softprobe.ai/".to_string(),
                token: Some("spk_test_secret".to_string()),
                name: "cloud".to_string(),
            },
            false,
        )
        .expect("login");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&cfg_path)
                .expect("metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let cloud = resolve_client_target_from(Some(&cfg_path), None, None, None).expect("cloud");
        assert_eq!(cloud.profile_name, "cloud");
        assert_eq!(cloud.url, "https://explorer-staging.softprobe.ai");
        assert_eq!(cloud.token.as_deref(), Some("spk_test_secret"));

        // Overriding `--url` to another host must not leak the active cloud profile's token.
        let different_url =
            resolve_client_target_from(Some(&cfg_path), None, Some("http://127.0.0.1:8090"), None)
                .expect("url override");
        assert_eq!(different_url.url, "http://127.0.0.1:8090");
        assert_eq!(different_url.token, None);

        // Explicit missing `--profile` must fail fast even if `--url` is provided.
        let missing_profile = resolve_client_target_from(
            Some(&cfg_path),
            Some("does-not-exist"),
            Some("http://127.0.0.1:8090"),
            None,
        )
        .expect_err("explicit missing profile must fail");
        assert!(missing_profile.to_string().contains("not configured"));

        // Invalid `--url` in login must be rejected.
        let bad_url = run_login_at(
            &cfg_path,
            &LoginArgs {
                url: "not-a-valid-url".to_string(),
                token: Some("tok".to_string()),
                name: "bad".to_string(),
            },
            false,
        )
        .expect_err("invalid url");
        assert!(bad_url.to_string().contains("http:// or https://"));

        run_use_at(
            &cfg_path,
            &UseArgs {
                profile: "local".to_string(),
            },
            false,
        )
        .expect("use local");
        let local = resolve_client_target_from(Some(&cfg_path), None, None, None).expect("local");
        assert_eq!(local.profile_name, "local");
        assert_eq!(local.url, DEFAULT_LOCAL_URL);
        assert_eq!(local.token, None);

        let override_target = resolve_client_target_from(
            Some(&cfg_path),
            Some("cloud"),
            Some("http://127.0.0.1:9999/"),
            Some("tok-override"),
        )
        .expect("override");
        assert_eq!(override_target.url, "http://127.0.0.1:9999");
        assert_eq!(override_target.token.as_deref(), Some("tok-override"));
    }

    #[test]
    fn use_unconfigured_cloud_profile_fails_fast() {
        let dir = TempDir::new().expect("tempdir");
        let cfg_path = dir.path().join("config.toml");
        let err = run_use_at(
            &cfg_path,
            &UseArgs {
                profile: "cloud".to_string(),
            },
            false,
        )
        .expect_err("missing profile should fail");
        assert!(err.to_string().contains("not configured"), "{err}");
    }
}

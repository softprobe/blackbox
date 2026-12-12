use crate::cli::config::{default_data_dir, ClientTarget};
use anyhow::{anyhow, bail, Context};
use clap::{Args, ValueEnum};
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tracing::{info, warn};

const AGENT_JAR_URL_DEFAULT: &str =
    "https://install.softprobe.ai/artifacts/agent/latest/sp-agent.jar";
const OBI_URL_BASE_DEFAULT: &str = "https://install.softprobe.ai/artifacts/obi/latest";

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum AgentMode {
    /// Detect JVM commands for sp-agent.jar and wire OTLP environment variables automatically
    Auto,
    /// Export OTLP environment variables only without attaching a native/JVM agent
    #[value(alias = "none")]
    Otel,
    /// Attach Softprobe Java Agent (sp-agent.jar) via -javaagent / JAVA_TOOL_OPTIONS
    Java,
    /// Attach Softprobe OBI eBPF profiler sidecar on Linux
    Obi,
}

#[derive(Debug, Clone, Args)]
pub struct RunArgs {
    /// Service name exported as OTEL_SERVICE_NAME (defaults to target binary/jar name)
    #[arg(long)]
    pub service: Option<String>,
    /// Instrumentation mode: auto, otel (none), java, or obi
    #[arg(long, default_value = "auto", value_enum)]
    pub agent: AgentMode,
    /// Override OTEL_EXPORTER_OTLP_ENDPOINT injected into the child process
    #[arg(long)]
    pub otlp_endpoint: Option<String>,
    /// Directory for cached instrumentation agents (defaults to ~/.blackbox/agents)
    #[arg(long)]
    pub agent_cache_dir: Option<PathBuf>,
    /// Use only already cached/local agents; do not download missing agents
    #[arg(long)]
    pub offline: bool,
    /// Command and arguments to execute (`blackbox run -- <cmd> [args...]`)
    #[arg(required = true, trailing_var_arg = true, allow_hyphen_values = true)]
    pub command: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreparedAgent {
    OtelOnly,
    Java { jar_path: PathBuf },
    Obi { bin_path: PathBuf },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedRun {
    pub program: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub agent: PreparedAgent,
    pub otlp_endpoint: String,
    pub service_name: String,
}

fn trim_non_empty(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn default_agent_cache_dir() -> anyhow::Result<PathBuf> {
    Ok(default_data_dir()?.join("agents"))
}

pub fn resolve_otlp_endpoint(
    explicit_otlp: Option<&str>,
    target: &ClientTarget,
) -> anyhow::Result<String> {
    if let Some(raw) = trim_non_empty(explicit_otlp) {
        let parsed = url::Url::parse(&raw)
            .with_context(|| format!("invalid --otlp-endpoint '{raw}' (expected http/https URL)"))?;
        anyhow::ensure!(
            matches!(parsed.scheme(), "http" | "https") && parsed.host_str().is_some(),
            "invalid --otlp-endpoint '{raw}' (expected http/https URL with host)"
        );
        return Ok(raw.trim_end_matches('/').to_string());
    }
    if let Some(env_ep) = trim_non_empty(std::env::var("BLACKBOX_OTLP_ENDPOINT").ok().as_deref()) {
        return Ok(env_ep.trim_end_matches('/').to_string());
    }

    let normalized = target.url.trim_end_matches('/');
    if target.profile_name == "local"
        && (normalized == "http://127.0.0.1:8090" || normalized == "http://localhost:8090")
    {
        return Ok("http://127.0.0.1:4318".to_string());
    }
    Ok(normalized.to_string())
}

fn command_basename(program: &str) -> &str {
    Path::new(program)
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or(program)
}

pub fn is_direct_java_binary(program: &str) -> bool {
    let base = command_basename(program).to_ascii_lowercase();
    matches!(base.as_str(), "java" | "java.exe" | "javaw" | "javaw.exe")
}

pub fn is_java_command(command: &[String]) -> bool {
    let Some(first) = command.first() else {
        return false;
    };
    if is_direct_java_binary(first) {
        return true;
    }
    command.windows(2).any(|w| {
        w[0] == "-jar" && w[1].to_ascii_lowercase().ends_with(".jar")
    })
}

pub fn derive_service_name(
    explicit_service: Option<&str>,
    parent_otel_service: Option<&str>,
    command: &[String],
) -> String {
    if let Some(s) = trim_non_empty(explicit_service) {
        return s;
    }
    if let Some(s) = trim_non_empty(parent_otel_service) {
        return s;
    }
    if let Some(pair) = command.windows(2).find(|w| w[0] == "-jar") {
        if let Some(stem) = Path::new(&pair[1]).file_stem().and_then(OsStr::to_str) {
            if !stem.trim().is_empty() {
                return stem.to_string();
            }
        }
    }
    command
        .first()
        .and_then(|p| Path::new(p).file_stem().and_then(OsStr::to_str))
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("blackbox-service")
        .to_string()
}

fn find_workspace_agent_jar(start_dir: &Path) -> Option<PathBuf> {
    let mut cur = Some(start_dir);
    while let Some(dir) = cur {
        let candidate = dir.join("sp-agent-java/sp-agent-jar/sp-agent.jar");
        if candidate.is_file() {
            return Some(candidate);
        }
        cur = dir.parent();
    }
    None
}

fn xdg_default_agent_jar() -> Option<PathBuf> {
    let base = trim_non_empty(std::env::var("XDG_DATA_HOME").ok().as_deref())
        .map(PathBuf::from)
        .or_else(|| {
            trim_non_empty(std::env::var("HOME").ok().as_deref())
                .map(|h| PathBuf::from(h).join(".local/share"))
        })?;
    let p = base.join("softprobe/agent/sp-agent.jar");
    p.is_file().then_some(p)
}

async fn download_to_cache(url: &str, dest: &Path, executable: bool) -> anyhow::Result<PathBuf> {
    let parent = dest
        .parent()
        .ok_or_else(|| anyhow!("invalid cache destination {}", dest.display()))?;
    fs::create_dir_all(parent)
        .with_context(|| format!("create agent cache directory {}", parent.display()))?;

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .context("build HTTP client for agent download")?;
    let resp = client
        .get(url)
        .send()
        .await
        .with_context(|| format!("download agent from {url}"))?;
    if !resp.status().is_success() {
        bail!("agent download from {url} failed with HTTP {}", resp.status());
    }
    let bytes = resp
        .bytes()
        .await
        .with_context(|| format!("read agent body from {url}"))?;
    if bytes.is_empty() {
        bail!("downloaded agent from {url} is empty");
    }

    let tmp_path = parent.join(format!(
        "{}.tmp.{}",
        dest.file_name()
            .and_then(OsStr::to_str)
            .unwrap_or("agent"),
        std::process::id()
    ));
    fs::write(&tmp_path, &bytes)
        .with_context(|| format!("write temporary agent {}", tmp_path.display()))?;
    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755))
            .with_context(|| format!("chmod +x {}", tmp_path.display()))?;
    }
    #[cfg(not(unix))]
    let _ = executable;

    fs::rename(&tmp_path, dest)
        .with_context(|| format!("persist cached agent at {}", dest.display()))?;
    Ok(dest.to_path_buf())
}

pub async fn resolve_or_cache_java_agent(
    cache_dir: &Path,
    offline: bool,
) -> anyhow::Result<PathBuf> {
    if let Some(explicit) = trim_non_empty(std::env::var("SP_AGENT_JAR").ok().as_deref()) {
        let p = PathBuf::from(&explicit);
        if p.is_file() {
            return Ok(p);
        }
        bail!("SP_AGENT_JAR points to missing file {}", p.display());
    }

    let cached = cache_dir.join("sp-agent.jar");
    if cached.is_file() {
        return Ok(cached);
    }

    if let Some(local) = std::env::current_dir()
        .ok()
        .and_then(|cwd| find_workspace_agent_jar(&cwd))
        .or_else(xdg_default_agent_jar)
    {
        fs::create_dir_all(cache_dir)
            .with_context(|| format!("create agent cache directory {}", cache_dir.display()))?;
        fs::copy(&local, &cached).with_context(|| {
            format!(
                "cache local agent jar {} -> {}",
                local.display(),
                cached.display()
            )
        })?;
        return Ok(cached);
    }

    let offline = offline || std::env::var("BLACKBOX_AGENT_OFFLINE").as_deref() == Ok("1");
    if offline {
        bail!(
            "sp-agent.jar not found in {} (set SP_AGENT_JAR or rerun without --offline)",
            cached.display()
        );
    }

    let url = trim_non_empty(std::env::var("BLACKBOX_AGENT_JAR_URL").ok().as_deref())
        .unwrap_or_else(|| AGENT_JAR_URL_DEFAULT.to_string());
    info!("Downloading sp-agent.jar into {}", cached.display());
    download_to_cache(&url, &cached, false).await
}

fn find_in_path(binary: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn obi_artifact_name_for_arch(arch: &str) -> anyhow::Result<&'static str> {
    match arch {
        "x86_64" | "amd64" => Ok("sp-obi-linux-amd64"),
        "aarch64" | "arm64" => Ok("sp-obi-linux-arm64"),
        other => bail!("unsupported architecture '{other}' for sp-obi"),
    }
}

pub async fn resolve_or_cache_obi(cache_dir: &Path, offline: bool) -> anyhow::Result<PathBuf> {
    if !cfg!(target_os = "linux") {
        bail!("--agent obi is only supported on Linux hosts; use --agent java or --agent otel");
    }
    if let Some(explicit) = trim_non_empty(std::env::var("SP_OBI_BIN").ok().as_deref()) {
        let p = PathBuf::from(&explicit);
        if p.is_file() {
            return Ok(p);
        }
        bail!("SP_OBI_BIN points to missing file {}", p.display());
    }

    let cached = cache_dir.join("sp-obi");
    if cached.is_file() {
        return Ok(cached);
    }
    if let Some(on_path) = find_in_path("sp-obi") {
        return Ok(on_path);
    }

    let offline = offline || std::env::var("BLACKBOX_AGENT_OFFLINE").as_deref() == Ok("1");
    if offline {
        bail!(
            "sp-obi not found in {} or PATH (set SP_OBI_BIN or rerun without --offline)",
            cached.display()
        );
    }

    let url = if let Some(explicit_url) =
        trim_non_empty(std::env::var("BLACKBOX_OBI_URL").ok().as_deref())
    {
        explicit_url
    } else {
        let artifact = obi_artifact_name_for_arch(std::env::consts::ARCH)?;
        format!("{OBI_URL_BASE_DEFAULT}/{artifact}")
    };
    info!("Downloading sp-obi into {}", cached.display());
    download_to_cache(&url, &cached, true).await
}

pub async fn prepare_run(target: &ClientTarget, args: &RunArgs) -> anyhow::Result<PreparedRun> {
    if args.command.is_empty() {
        bail!("missing command after `blackbox run --`");
    }
    let cache_dir = match args.agent_cache_dir.clone() {
        Some(dir) => dir,
        None => trim_non_empty(std::env::var("BLACKBOX_AGENTS_DIR").ok().as_deref())
            .map(PathBuf::from)
            .unwrap_or(default_agent_cache_dir()?),
    };

    let otlp_endpoint = resolve_otlp_endpoint(args.otlp_endpoint.as_deref(), target)?;
    let parent_service = std::env::var("OTEL_SERVICE_NAME").ok();
    let service_name = derive_service_name(
        args.service.as_deref(),
        parent_service.as_deref(),
        &args.command,
    );

    let agent = match args.agent {
        AgentMode::Otel => PreparedAgent::OtelOnly,
        AgentMode::Java => {
            let jar_path = resolve_or_cache_java_agent(&cache_dir, args.offline).await?;
            PreparedAgent::Java { jar_path }
        }
        AgentMode::Obi => {
            let bin_path = resolve_or_cache_obi(&cache_dir, args.offline).await?;
            PreparedAgent::Obi { bin_path }
        }
        AgentMode::Auto => {
            if is_java_command(&args.command) {
                match resolve_or_cache_java_agent(&cache_dir, args.offline).await {
                    Ok(jar_path) => PreparedAgent::Java { jar_path },
                    Err(err) => {
                        warn!(
                            "sp-agent.jar unavailable ({err}); continuing with OTLP environment variables"
                        );
                        PreparedAgent::OtelOnly
                    }
                }
            } else {
                PreparedAgent::OtelOnly
            }
        }
    };

    let program = args.command[0].clone();
    let mut final_args: Vec<String> = args.command[1..].to_vec();
    let mut env = BTreeMap::new();
    env.insert(
        "OTEL_EXPORTER_OTLP_ENDPOINT".to_string(),
        otlp_endpoint.clone(),
    );
    env.insert(
        "OTEL_EXPORTER_OTLP_PROTOCOL".to_string(),
        std::env::var("OTEL_EXPORTER_OTLP_PROTOCOL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "http/protobuf".to_string()),
    );
    env.insert("OTEL_SERVICE_NAME".to_string(), service_name.clone());
    env.insert(
        "OTEL_TRACES_SAMPLER".to_string(),
        std::env::var("OTEL_TRACES_SAMPLER")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "always_on".to_string()),
    );
    if let Some(tok) = target.token.as_deref().filter(|s| !s.trim().is_empty()) {
        if std::env::var("OTEL_EXPORTER_OTLP_HEADERS")
            .map(|s| s.trim().is_empty())
            .unwrap_or(true)
        {
            env.insert(
                "OTEL_EXPORTER_OTLP_HEADERS".to_string(),
                format!("Authorization=Bearer {tok}"),
            );
        }
    }

    if let PreparedAgent::Java { jar_path } = &agent {
        let jar_str = jar_path.to_string_lossy().into_owned();
        env.insert("SP_API_URL".to_string(), target.url.clone());
        env.insert("SOFTPROBE_BACKEND_URL".to_string(), target.url.clone());
        env.insert("BLACKBOX_AGENT_JAR".to_string(), jar_str.clone());
        let agent_arg = match args.agent {
            AgentMode::Auto => format!("-javaagent:{jar_str}=sp.disable.replay=true"),
            _ => format!("-javaagent:{jar_str}"),
        };
        let has_javaagent_flag = final_args.iter().any(|a| a.starts_with("-javaagent:"));
        if is_direct_java_binary(&program) && !has_javaagent_flag {
            final_args.insert(0, agent_arg);
        } else if !has_javaagent_flag {
            let existing = std::env::var("JAVA_TOOL_OPTIONS").unwrap_or_default();
            let merged = if existing.trim().is_empty() {
                agent_arg
            } else if existing.contains("-javaagent:") {
                existing
            } else {
                format!("{existing} {agent_arg}")
            };
            env.insert("JAVA_TOOL_OPTIONS".to_string(), merged);
        }
    }

    Ok(PreparedRun {
        program,
        args: final_args,
        env,
        agent,
        otlp_endpoint,
        service_name,
    })
}

fn spawn_obi_sidecar(
    obi_bin: &Path,
    child_pid: u32,
    otlp_endpoint: &str,
    service_name: &str,
) -> anyhow::Result<Child> {
    let exe_glob = format!("/proc/{child_pid}/exe");
    let target_exe = fs::read_link(&exe_glob)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "*".to_string());
    let mut cmd = Command::new(obi_bin);
    cmd.env("OTEL_EXPORTER_OTLP_ENDPOINT", otlp_endpoint)
        .env("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
        .env("OTEL_SERVICE_NAME", service_name)
        .env("OTEL_EBPF_EXECUTABLE_NAME", target_exe)
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    cmd.spawn()
        .with_context(|| format!("start sp-obi sidecar '{}'", obi_bin.display()))
}

pub async fn execute_run(target: &ClientTarget, args: RunArgs) -> anyhow::Result<i32> {
    let prepared = prepare_run(target, &args).await?;
    let mut cmd = Command::new(&prepared.program);
    cmd.args(&prepared.args)
        .envs(&prepared.env)
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());

    let mut child = cmd
        .spawn()
        .with_context(|| format!("launch command '{}'", prepared.program))?;

    let mut obi_sidecar = if let PreparedAgent::Obi { bin_path } = &prepared.agent {
        match spawn_obi_sidecar(
            bin_path,
            child.id(),
            &prepared.otlp_endpoint,
            &prepared.service_name,
        ) {
            Ok(proc) => Some(proc),
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(err);
            }
        }
    } else {
        None
    };

    let status = child
        .wait()
        .with_context(|| format!("wait for command '{}'", prepared.program))?;
    if let Some(mut sidecar) = obi_sidecar.take() {
        let _ = sidecar.kill();
        let _ = sidecar.wait();
    }

    Ok(status.code().unwrap_or(1))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::config::DEFAULT_LOCAL_URL;
    use tempfile::TempDir;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    fn local_target() -> ClientTarget {
        ClientTarget {
            profile_name: "local".to_string(),
            url: DEFAULT_LOCAL_URL.to_string(),
            token: None,
        }
    }

    #[test]
    fn resolves_local_otlp_port_4318_and_custom_urls() {
        let local = local_target();
        assert_eq!(
            resolve_otlp_endpoint(None, &local).expect("local endpoint"),
            "http://127.0.0.1:4318"
        );

        let cloud = ClientTarget {
            profile_name: "cloud".to_string(),
            url: "https://softprobe.ai/".to_string(),
            token: Some("spk_secret".to_string()),
        };
        assert_eq!(
            resolve_otlp_endpoint(None, &cloud).expect("cloud endpoint"),
            "https://softprobe.ai"
        );
        assert_eq!(
            resolve_otlp_endpoint(Some("http://127.0.0.1:14318/"), &cloud).expect("override"),
            "http://127.0.0.1:14318"
        );
    }

    #[test]
    fn detects_java_commands_and_derives_service_name() {
        assert!(is_java_command(&[
            "java".into(),
            "-jar".into(),
            "target/travel-ota.jar".into()
        ]));
        assert!(is_java_command(&["/usr/lib/jvm/bin/java".into()]));
        assert!(!is_java_command(&["python3".into(), "agent.py".into()]));

        assert_eq!(
            derive_service_name(
                None,
                None,
                &[
                    "java".into(),
                    "-jar".into(),
                    "/opt/apps/travel-ota.jar".into()
                ]
            ),
            "travel-ota"
        );
        assert_eq!(
            derive_service_name(Some("custom-svc"), Some("env-svc"), &["node".into()]),
            "custom-svc"
        );
    }

    #[tokio::test]
    async fn prepare_run_attaches_cached_java_agent_and_cloud_headers() {
        let dir = TempDir::new().expect("tempdir");
        let jar = dir.path().join("sp-agent.jar");
        fs::write(&jar, b"fake-jar").expect("write cached jar");

        let cloud = ClientTarget {
            profile_name: "cloud".to_string(),
            url: "https://softprobe.ai".to_string(),
            token: Some("spk_token_123".to_string()),
        };
        let args = RunArgs {
            service: Some("booking-svc".to_string()),
            agent: AgentMode::Auto,
            otlp_endpoint: None,
            agent_cache_dir: Some(dir.path().to_path_buf()),
            offline: true,
            command: vec![
                "java".to_string(),
                "-jar".to_string(),
                "/tmp/booking.jar".to_string(),
                "--port=8080".to_string(),
            ],
        };

        let prepared = prepare_run(&cloud, &args).await.expect("prepare");
        assert_eq!(prepared.program, "java");
        assert_eq!(
            prepared.args[0],
            format!("-javaagent:{}=sp.disable.replay=true", jar.display())
        );
        assert_eq!(&prepared.args[1..], &["-jar", "/tmp/booking.jar", "--port=8080"]);
        assert_eq!(
            prepared.env.get("OTEL_EXPORTER_OTLP_ENDPOINT").map(String::as_str),
            Some("https://softprobe.ai")
        );
        assert_eq!(
            prepared.env.get("OTEL_EXPORTER_OTLP_HEADERS").map(String::as_str),
            Some("Authorization=Bearer spk_token_123")
        );
        assert_eq!(
            prepared.env.get("OTEL_SERVICE_NAME").map(String::as_str),
            Some("booking-svc")
        );
        let explicit_args = RunArgs {
            agent: AgentMode::Java,
            ..args
        };
        let explicit = prepare_run(&cloud, &explicit_args)
            .await
            .expect("prepare explicit Java agent");
        assert_eq!(explicit.args[0], format!("-javaagent:{}", jar.display()));
    }

    #[tokio::test]
    async fn resolve_or_cache_java_agent_downloads_into_cache_dir() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/sp-agent.jar"))
            .respond_with(ResponseTemplate::new(200).set_body_bytes(b"mock-agent-bytes".to_vec()))
            .mount(&server)
            .await;

        let dir = TempDir::new().expect("tempdir");
        let cached = download_to_cache(
            &format!("{}/sp-agent.jar", server.uri()),
            &dir.path().join("sp-agent.jar"),
            false,
        )
        .await
        .expect("download");
        assert!(cached.is_file());
        assert_eq!(fs::read(&cached).expect("read"), b"mock-agent-bytes");

        // Subsequent lookup returns cached file offline without network.
        let again = resolve_or_cache_java_agent(dir.path(), true)
            .await
            .expect("cached offline lookup");
        assert_eq!(again, cached);
    }

    #[tokio::test]
    async fn execute_run_wires_otlp_env_and_propagates_child_exit_code() {
        let dir = TempDir::new().expect("tempdir");
        let out_file = dir.path().join("env.txt");
        let target = local_target();

        let code = execute_run(
            &target,
            RunArgs {
                service: Some("sample-worker".to_string()),
                agent: AgentMode::Otel,
                otlp_endpoint: Some("http://127.0.0.1:4318".to_string()),
                agent_cache_dir: Some(dir.path().to_path_buf()),
                offline: true,
                command: vec![
                    "sh".to_string(),
                    "-c".to_string(),
                    format!(
                        "printf '%s|%s|%s' \"$OTEL_EXPORTER_OTLP_ENDPOINT\" \"$OTEL_EXPORTER_OTLP_PROTOCOL\" \"$OTEL_SERVICE_NAME\" > {}; exit 7",
                        out_file.display()
                    ),
                ],
            },
        )
        .await
        .expect("execute_run");

        assert_eq!(code, 7);
        assert_eq!(
            fs::read_to_string(&out_file).expect("read env capture"),
            "http://127.0.0.1:4318|http/protobuf|sample-worker"
        );
    }
}

use softprobe_runtime::roles::{ThelakeRole, ThelakeRoleSet};
use std::collections::BTreeSet;
use std::fmt;

/// Individual execution roles supported by `softprobe-server`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ServerRole {
    Ingest,
    Query,
    Admin,
    Mcp,
    SessionSummary,
    Maintenance,
    Ui,
}

impl ServerRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ingest => "ingest",
            Self::Query => "query",
            Self::Admin => "admin",
            Self::Mcp => "mcp",
            Self::SessionSummary => "session-summary",
            Self::Maintenance => "maintenance",
            Self::Ui => "ui",
        }
    }
}

/// Composable set of roles enabled for a `softprobe-server` process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerRoleSet {
    roles: BTreeSet<ServerRole>,
}

impl Default for ServerRoleSet {
    fn default() -> Self {
        Self::all()
    }
}

impl ServerRoleSet {
    pub fn empty() -> Self {
        Self {
            roles: BTreeSet::new(),
        }
    }

    pub fn all() -> Self {
        let mut roles = BTreeSet::new();
        roles.insert(ServerRole::Ingest);
        roles.insert(ServerRole::Query);
        roles.insert(ServerRole::Admin);
        roles.insert(ServerRole::Mcp);
        roles.insert(ServerRole::SessionSummary);
        roles.insert(ServerRole::Maintenance);
        roles.insert(ServerRole::Ui);
        Self { roles }
    }

    pub fn insert(&mut self, role: ServerRole) {
        self.roles.insert(role);
    }

    pub fn parse(raw: &str) -> anyhow::Result<Self> {
        let mut set = Self::empty();
        for token in raw.split(',') {
            let trimmed = token.trim().to_ascii_lowercase();
            if trimmed.is_empty() {
                continue;
            }
            match trimmed.as_str() {
                "all" => return Ok(Self::all()),
                "api" => {
                    set.insert(ServerRole::Ingest);
                    set.insert(ServerRole::Query);
                    set.insert(ServerRole::Admin);
                    set.insert(ServerRole::Mcp);
                    set.insert(ServerRole::Ui);
                }
                "worker" | "workers" => {
                    set.insert(ServerRole::SessionSummary);
                    set.insert(ServerRole::Maintenance);
                }
                "ingest" => set.insert(ServerRole::Ingest),
                "query" => set.insert(ServerRole::Query),
                "admin" => set.insert(ServerRole::Admin),
                "mcp" => set.insert(ServerRole::Mcp),
                "session-summary" | "session_summary" => set.insert(ServerRole::SessionSummary),
                "maintenance" => set.insert(ServerRole::Maintenance),
                "ui" => set.insert(ServerRole::Ui),
                other => {
                    anyhow::bail!(
                        "unknown softprobe-server role '{other}' (expected one of: all, api, worker, ingest, query, admin, mcp, session-summary, maintenance, ui)"
                    );
                }
            }
        }
        if set.roles.is_empty() {
            anyhow::bail!("softprobe-server roles cannot be empty");
        }
        Ok(set)
    }

    /// Resolve roles from CLI (`--roles <val>` / `--roles=<val>`), then
    /// `SOFTPROBE_ROLES`, defaulting to `all`.
    pub fn from_cli_and_env<I, S>(args: I) -> anyhow::Result<Self>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut iter = args.into_iter().skip(1);
        let mut cli_roles: Option<String> = None;
        while let Some(arg) = iter.next() {
            let arg = arg.as_ref();
            if let Some(val) = arg.strip_prefix("--roles=") {
                cli_roles = Some(val.to_string());
            } else if arg == "--roles" {
                let val = iter
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("--roles requires a value"))?;
                cli_roles = Some(val.as_ref().to_string());
            }
        }

        if let Some(raw) = cli_roles {
            return Self::parse(&raw);
        }
        if let Ok(raw) = std::env::var("SOFTPROBE_ROLES") {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                return Self::parse(trimmed);
            }
        }
        Ok(Self::all())
    }

    pub fn has(&self, role: ServerRole) -> bool {
        self.roles.contains(&role)
    }

    pub fn has_ingest(&self) -> bool {
        self.has(ServerRole::Ingest)
    }

    pub fn has_query(&self) -> bool {
        self.has(ServerRole::Query)
    }

    pub fn has_admin(&self) -> bool {
        self.has(ServerRole::Admin)
    }

    pub fn has_mcp(&self) -> bool {
        self.has(ServerRole::Mcp)
    }

    pub fn has_session_summary(&self) -> bool {
        self.has(ServerRole::SessionSummary)
    }

    pub fn has_maintenance(&self) -> bool {
        self.has(ServerRole::Maintenance)
    }

    pub fn has_ui(&self) -> bool {
        self.has(ServerRole::Ui)
    }

    /// True when any HTTP-facing product role is enabled (as opposed to
    /// background-worker-only processes that only expose `/health` + `/ready`).
    pub fn has_http_roles(&self) -> bool {
        self.has_ingest() || self.has_query() || self.has_admin() || self.has_mcp() || self.has_ui()
    }

    pub fn to_thelake_roles(&self) -> ThelakeRoleSet {
        let mut out = ThelakeRoleSet::empty();
        if self.has_ingest() {
            out.insert(ThelakeRole::Ingest);
        }
        if self.has_query() {
            out.insert(ThelakeRole::Query);
        }
        if self.has_admin() {
            out.insert(ThelakeRole::Admin);
        }
        if self.has_session_summary() {
            out.insert(ThelakeRole::SessionSummary);
        }
        if self.has_maintenance() {
            out.insert(ThelakeRole::Maintenance);
        }
        out
    }
}

impl fmt::Display for ServerRoleSet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let names: Vec<&str> = self.roles.iter().map(|r| r.as_str()).collect();
        f.write_str(&names.join(","))
    }
}

#[cfg(test)]
mod tests {
    use super::{ServerRole, ServerRoleSet};

    #[test]
    fn parse_presets_and_maps_to_thelake_roles() {
        let all = ServerRoleSet::parse("all").expect("all");
        assert!(
            all.has_ingest()
                && all.has_query()
                && all.has_admin()
                && all.has_mcp()
                && all.has_session_summary()
                && all.has_maintenance()
                && all.has_ui()
        );

        let api = ServerRoleSet::parse("api").expect("api");
        assert!(api.has_http_roles());
        assert!(
            api.has_ingest() && api.has_query() && api.has_admin() && api.has_mcp() && api.has_ui()
        );
        assert!(!api.has_session_summary());
        assert!(!api.has_maintenance());
        let tl_api = api.to_thelake_roles();
        assert!(tl_api.has_ingest() && tl_api.has_query() && tl_api.has_admin());
        assert!(!tl_api.has_session_summary() && !tl_api.has_maintenance());

        let admin = ServerRoleSet::parse("admin").expect("admin");
        assert!(admin.has_http_roles() && admin.has_admin());
        let tl_admin = admin.to_thelake_roles();
        assert!(tl_admin.has_admin() && !tl_admin.has_ingest() && !tl_admin.has_query());

        let worker = ServerRoleSet::parse("worker").expect("worker");
        assert!(!worker.has_http_roles());
        let tl_worker = worker.to_thelake_roles();
        assert!(!tl_worker.has_ingest() && !tl_worker.has_query() && !tl_worker.has_admin());
        assert!(tl_worker.has_session_summary() && tl_worker.has_maintenance());

        let ingest = ServerRoleSet::parse("ingest").expect("ingest");
        assert!(ingest.has_http_roles());
        let tl_ingest = ingest.to_thelake_roles();
        assert!(tl_ingest.has_ingest() && !tl_ingest.has_query() && !tl_ingest.has_admin());

        let mcp = ServerRoleSet::parse("mcp").expect("mcp");
        assert!(mcp.has_http_roles() && mcp.has_mcp());
        let tl_mcp = mcp.to_thelake_roles();
        assert!(!tl_mcp.has_ingest() && !tl_mcp.has_query() && !tl_mcp.has_admin());

        assert!(ServerRoleSet::parse("arex").is_err());

        let custom = ServerRoleSet::parse("mcp,admin").expect("custom");
        assert!(custom.has(ServerRole::Mcp) && custom.has(ServerRole::Admin));
        let tl_custom = custom.to_thelake_roles();
        assert!(!tl_custom.has_ingest() && !tl_custom.has_query() && tl_custom.has_admin());

        assert!(ServerRoleSet::parse("gateway").is_err());
    }

    #[test]
    fn cli_flag_overrides_default() {
        let parsed =
            ServerRoleSet::from_cli_and_env(["softprobe-server", "--roles", "ingest,query"])
                .expect("cli roles");
        assert!(parsed.has_ingest() && parsed.has_query());
        assert!(!parsed.has_ui());

        let eq = ServerRoleSet::from_cli_and_env(["softprobe-server", "--roles=maintenance"])
            .expect("cli eq");
        assert!(eq.has_maintenance() && !eq.has_http_roles());
    }
}

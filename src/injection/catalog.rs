use super::wire::{digest, name, Target, CAPABILITIES};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use url::Url;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Config {
    tenant: String,
    app: String,
    build: String,
    origin: String,
    entry_service: String,
    services: HashMap<String, String>,
    operations: Vec<Definition>,
    #[serde(default)]
    samples: HashMap<String, Sample>,
    #[serde(default)]
    trusted_hops: Vec<Hop>,
}

#[derive(Deserialize)]
struct Definition {
    operation: String,
    #[serde(flatten)]
    target: Target,
    client: String,
    fields: Vec<String>,
}

#[derive(Deserialize)]
struct Sample {
    tenant: String,
    app: String,
    build: String,
    operation: String,
    fields: Vec<String>,
    body: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Hop {
    pub entry_service: String,
    pub credential: String,
    #[serde(flatten)]
    pub route: Route,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
pub(super) struct Route {
    pub origin: String,
    pub method: String,
    pub path: String,
}

#[derive(Clone, Serialize)]
pub(super) struct Operation {
    pub operation: String,
    #[serde(flatten)]
    pub target: Target,
    #[serde(rename = "baseURL")]
    pub base_url: String,
    pub client: String,
    pub fields: Vec<String>,
    capabilities: &'static [&'static str],
    samples: Vec<String>,
}

pub(super) struct Catalog {
    pub app: String,
    pub build: String,
    pub origin: String,
    pub entry_service: String,
    pub bases: Vec<String>,
    pub operations: Vec<Operation>,
    pub samples: HashMap<String, Value>,
    pub hops: Vec<Hop>,
}

fn path_ok(path: &str) -> bool {
    path.strip_prefix('/').is_some_and(|rest| {
        rest.split('/').all(|part| {
            !matches!(part, "" | "." | "..")
                && part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._~-".contains(&b))
        })
    })
}

fn base_ok(raw: &str, origin: bool) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let Some((_, tail)) = raw.split_once("://") else {
        return false;
    };
    matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && !raw.contains(['@', '\\', '?', '#'])
        && !raw.chars().any(char::is_whitespace)
        && url.port() != Some(0)
        && tail
            .find('/')
            .is_none_or(|p| !origin && path_ok(&tail[p..]))
}

fn fields_ok(fields: &[String]) -> bool {
    !fields.is_empty()
        && fields.iter().enumerate().all(|(i, field)| {
            !fields[..i].contains(field)
                && !field.starts_with(|c: char| c.is_ascii_digit())
                && field.split('.').all(|part| {
                    !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                })
                && !field
                    .rsplit('.')
                    .next()
                    .unwrap_or_default()
                    .bytes()
                    .all(|b| b.is_ascii_digit())
        })
}

// Rebuild the projection at the trust boundary. Never forward an extra leaf,
// a whole subtree, or the value of a presence-only field.
pub(super) fn project(body: &Value, fields: &[String], required: bool) -> Result<Value> {
    let mut out = json!({});
    for path in fields {
        let Some(leaf) = body.pointer(&format!("/{}", path.replace('.', "/"))) else {
            ensure!(!required, "missing sample field");
            continue;
        };
        ensure!(
            !leaf.is_object() && !leaf.is_array() && path != "cardLast4",
            "invalid projected value"
        );
        let mut node = &mut out;
        let mut source = body;
        for part in path.split('.') {
            if source.is_array() {
                let index = part.parse::<usize>()?;
                source = source.get(index).context("invalid array index")?;
                if node.is_null() {
                    *node = json!([]);
                }
                let items = node
                    .as_array_mut()
                    .context("overlapping projected fields")?;
                if items.len() <= index {
                    items.resize(index + 1, Value::Null);
                }
                node = &mut items[index];
            } else {
                source = &source[part];
                ensure!(
                    node.is_object() || node.is_null(),
                    "overlapping projected fields"
                );
                node = &mut node[part];
            }
        }
        ensure!(node.is_null(), "overlapping projected fields");
        *node = leaf.clone();
    }
    Ok(out)
}

impl Catalog {
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let cfg: Config = serde_json::from_slice(bytes)?;
        ensure!(
            [&cfg.app, &cfg.build, &cfg.tenant, &cfg.entry_service]
                .into_iter()
                .all(|v| name(v))
                && base_ok(&cfg.origin, true),
            "invalid deployment"
        );
        let bases = cfg.services.values().cloned().collect::<Vec<_>>();
        ensure!(
            bases.iter().collect::<HashSet<_>>().len() == bases.len()
                && bases.iter().all(|v| base_ok(v, false)),
            "invalid or ambiguous service bases"
        );
        let mut routes = HashSet::new();
        let mut services = HashSet::new();
        for hop in &cfg.trusted_hops {
            let r = &hop.route;
            ensure!(
                name(&hop.entry_service)
                    && hop.entry_service != cfg.entry_service
                    && services.insert(&hop.entry_service)
                    && routes.insert(r)
                    && base_ok(&r.origin, true)
                    && r.origin != cfg.origin
                    && path_ok(&r.path)
                    && !r.method.is_empty()
                    && r.method.bytes().all(|b| b.is_ascii_uppercase())
                    && !bases
                        .iter()
                        .any(|s| s == &r.origin || s.starts_with(&format!("{}/", r.origin)))
                    && hop.credential.starts_with("SP_")
                    && hop.credential.ends_with("_KEY")
                    && hop
                        .credential
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_'),
                "invalid trusted hop"
            );
        }
        let mut operations = Vec::new();
        let mut names = HashSet::new();
        let mut targets = HashSet::new();
        let mut destinations = HashSet::new();
        ensure!(!cfg.operations.is_empty(), "no injection operations");
        for row in cfg.operations {
            let target = row.target;
            let base_url = cfg
                .services
                .get(&target.service)
                .context("undefined service")?
                .clone();
            ensure!(
                name(&row.operation)
                    && name(&target.service)
                    && path_ok(&target.path)
                    && path_ok(&target.entry)
                    && matches!(
                        row.client.as_str(),
                        "resttemplate"
                            | "apache4"
                            | "okhttp"
                            | "feign"
                            | "webclient"
                            | "ning"
                            | "jdk"
                            | "apache3"
                            | "apache4async"
                    )
                    && names.insert(row.operation.clone())
                    && targets.insert(target.clone())
                    && destinations.insert((
                        target.entry.clone(),
                        format!("{base_url}{}", target.path),
                        row.client.clone()
                    ))
                    && fields_ok(&row.fields),
                "invalid or ambiguous operation"
            );
            operations.push(Operation {
                operation: row.operation,
                target,
                client: row.client,
                base_url,
                fields: row.fields,
                capabilities: CAPABILITIES,
                samples: vec![],
            });
        }
        let mut samples = HashMap::new();
        for (key, sample) in cfg.samples {
            ensure!(
                name(&key)
                    && !key.contains(['.', ':'])
                    && sample.app == cfg.app
                    && sample.tenant == cfg.tenant
                    && sample.build == cfg.build
                    && fields_ok(&sample.fields),
                "invalid sample"
            );
            let op = operations
                .iter_mut()
                .find(|o| o.operation == sample.operation)
                .context("undefined sample operation")?;
            let body = project(&sample.body, &sample.fields, true)?;
            op.samples.push(key.clone());
            samples.insert(key, json!({"digest":digest(body.to_string()),"body":body}));
        }
        Ok(Self {
            app: cfg.app,
            build: cfg.build,
            origin: cfg.origin,
            entry_service: cfg.entry_service,
            operations,
            samples,
            bases,
            hops: cfg.trusted_hops,
        })
    }

    pub fn inspect(&self) -> Value {
        json!({"app":self.app, "build":self.build, "entryService":self.entry_service,
            "origin":self.origin, "operations":self.operations})
    }
}

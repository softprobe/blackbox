use super::*;
use crate::policy_api::policy_matches_app_selector;
use crate::repo::ArexRepository;
use anyhow::{ensure, Context};
use ring::hmac;
use serde::Deserialize;
use url::form_urlencoded;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
struct Spec {
    field_name_rules: Vec<Rule>,
    content_rules: Vec<Rule>,
    regex_rules: Vec<Rule>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Rule {
    pattern: Option<String>,
    field_names: Vec<String>,
    field_name: Option<String>,
    #[serde(rename = "type", alias = "action")]
    kind: String,
    replacement: Option<String>,
}

struct Matcher {
    pattern: Regex,
    kind: String,
    replacement: Option<String>,
}

impl Matcher {
    fn compile(rule: Rule, field: bool) -> Result<Self> {
        let mut terms = Vec::new();
        if let Some(pattern) = rule.pattern {
            ensure!(!pattern.is_empty(), "empty sensitive pattern");
            terms.push(pattern);
        }
        if field {
            for name in rule.field_names.into_iter().chain(rule.field_name) {
                ensure!(!name.trim().is_empty(), "empty sensitive field");
                terms.push(format!("(?i:^{}$)", regex::escape(name.trim())));
            }
        }
        ensure!(!terms.is_empty(), "missing sensitive rule pattern");
        Ok(Self {
            pattern: Regex::new(&terms.join("|"))?,
            kind: rule.kind,
            replacement: rule.replacement,
        })
    }

    fn protect(&self, key: &hmac::Key, s: &str) -> String {
        if let Some(replacement) = &self.replacement {
            return replacement.clone();
        }
        if self.kind == "SUPPRESS" {
            return "[REDACTED]".into();
        }
        let digest = hmac::sign(key, s.as_bytes());
        let token = hex::encode(&digest.as_ref()[..16]);
        match self.kind.as_str() {
            "EMAIL" => format!("{token}@example.invalid"),
            "PHONE" | "ID_CARD" | "BANK_CARD" | "PASSPORT" => s
                .chars()
                .zip(digest.as_ref().iter().cycle())
                .map(|(ch, b)| {
                    if ch.is_ascii_alphabetic() {
                        char::from(b'A' + b % 26)
                    } else {
                        char::from(b'0' + b % 10)
                    }
                })
                .collect(),
            _ => format!("anon_{token}"),
        }
    }
}

#[derive(Default)]
struct Rules {
    fields: Vec<Matcher>,
    content: Vec<Matcher>,
}

impl Rules {
    fn add(&mut self, policy: &Value) -> Result<()> {
        let spec: Spec = serde_json::from_value(policy["spec"].clone())?;
        for rule in spec.field_name_rules {
            self.fields.push(Matcher::compile(rule, true)?);
        }
        for rule in spec.regex_rules.into_iter().chain(spec.content_rules) {
            self.content.push(Matcher::compile(rule, false)?);
        }
        Ok(())
    }
}

struct Protector<'a> {
    key: &'a hmac::Key,
    rules: &'a Rules,
}

impl Protector<'_> {
    fn field(&self, name: &str) -> Option<&Matcher> {
        self.rules
            .fields
            .iter()
            .find(|rule| rule.pattern.is_match(name))
    }

    fn json(&self, value: &mut Value, depth: usize) -> Result<()> {
        ensure!(depth < 48, "nested recording exceeds policy depth");
        match value {
            Value::Object(fields) => {
                for (name, child) in fields {
                    if let Some(rule) = self.field(name) {
                        *child = Value::String(rule.protect(self.key, &scalar(child)));
                    } else if let Value::String(s) = child {
                        *s = self.text(name, s, depth + 1)?;
                    } else {
                        self.json(child, depth + 1)?;
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.json(item, depth + 1)?;
                }
            }
            Value::String(s) => *s = self.text("", s, depth + 1)?,
            Value::Number(n) => {
                let raw = n.to_string();
                let masked = self.content(&raw);
                if masked != raw {
                    *value = Value::String(masked);
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn content(&self, s: &str) -> String {
        self.rules.content.iter().fold(s.to_owned(), |value, rule| {
            rule.pattern
                .replace_all(&value, |m: &regex::Captures| rule.protect(self.key, &m[0]))
                .into_owned()
        })
    }

    fn text(&self, name: &str, s: &str, depth: usize) -> Result<String> {
        ensure!(depth < 48, "nested recording exceeds policy depth");
        if s == "[REDACTED]" || s == "[MASKED]" {
            return Ok(s.to_owned());
        }
        if s.trim_start().starts_with(['{', '[']) {
            let mut value: Value = serde_json::from_str(s)?;
            self.json(&mut value, depth + 1)?;
            return Ok(value.to_string());
        }
        if matches!(name, "body" | "content") {
            let decoded = decode_servlet_request_body_for_replay(s);
            if decoded != s {
                let transformed = self.text("", &decoded, depth + 1)?;
                return Ok(if transformed == decoded {
                    s.to_owned()
                } else {
                    STANDARD.encode(transformed)
                });
            }
        }
        if let Some((lead, query)) = s
            .rsplit_once('?')
            .map(|(p, q)| (format!("{p}?"), q))
            .or_else(|| s.contains('=').then_some((String::new(), s)))
        {
            let mut result = form_urlencoded::Serializer::new(String::new());
            let mut changed = false;
            for (k, v) in form_urlencoded::parse(query.as_bytes()) {
                let protected = match self.field(&k) {
                    Some(rule) => rule.protect(self.key, &v),
                    None => self.content(&v),
                };
                changed |= protected != v;
                result.append_pair(&k, &protected);
            }
            if changed {
                return Ok(format!("{lead}{}", result.finish()));
            }
        }
        Ok(self.content(s))
    }

    fn attrs(&self, attrs: &mut [KeyValue]) -> Result<()> {
        for kv in attrs {
            let Some(v) = kv.value.as_mut().and_then(|v| v.value.as_mut()) else {
                continue;
            };
            let name = kv.key.rsplit('.').next().unwrap_or(&kv.key);
            self.attribute(name, v, 0)?;
        }
        Ok(())
    }

    fn attribute(&self, name: &str, v: &mut any_value::Value, depth: usize) -> Result<()> {
        use any_value::Value::*;
        ensure!(depth < 48, "nested attribute exceeds policy depth");
        if let Some(rule) = self.field(name) {
            let masked = match v {
                StringValue(s) => rule.protect(self.key, s),
                BytesValue(b) => rule.protect(self.key, std::str::from_utf8(b)?),
                _ => rule.protect(self.key, &format!("{v:?}")),
            };
            *v = StringValue(masked);
            return Ok(());
        }
        match v {
            StringValue(s) => *s = self.text(name, s, depth + 1)?,
            BytesValue(bytes) => {
                *bytes = self
                    .text(name, std::str::from_utf8(bytes)?, depth + 1)?
                    .into_bytes()
            }
            ArrayValue(a) => {
                for child in &mut a.values {
                    if let Some(v) = &mut child.value {
                        self.attribute(name, v, depth + 1)?;
                    }
                }
            }
            KvlistValue(o) => self.attrs(&mut o.values)?,
            _ => {}
        }
        Ok(())
    }
}

fn scalar(v: &Value) -> String {
    v.as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| v.to_string())
}

pub(super) async fn protect(
    repo: &ArexRepository,
    ws: WorkspaceId,
    batch: &mut ExportTraceServiceRequest,
) -> Result<()> {
    let Some(cfg) = repo.get_control_config(ws, "sys:pseudonymize").await? else {
        return Ok(());
    };
    if !cfg.payload["enabled"]
        .as_bool()
        .context("invalid pseudonymization switch")?
    {
        return Ok(());
    }
    let secret: Vec<u8> = sqlx::query_scalar(crate::sql::GET_RECORDING_PSEUDONYM_KEY)
        .bind(ws.as_uuid())
        .fetch_one(repo.pool())
        .await?;
    let key = hmac::Key::new(hmac::HMAC_SHA256, &secret);
    let policies = repo
        .list_control_configs(ws, "sensitive_policy", None)
        .await?;
    let defaults: Value = serde_yaml::from_str(include_str!(
        "../../config/default-global-sensitive-policy.yaml"
    ))?;
    let mut cache = HashMap::new();
    for rs in &mut batch.resource_spans {
        let service = rs
            .resource
            .as_ref()
            .and_then(|r| find_service_name_in_kvs(&r.attributes));
        let mut apps = BTreeSet::new();
        for span in rs.scope_spans.iter_mut().flat_map(|s| &mut s.spans) {
            if is_replay_artifact(&span.attributes) {
                continue;
            }
            let app = find_kv_str(&span.attributes, "sp_app_id")
                .or_else(|| find_service_name_in_kvs(&span.attributes))
                .or_else(|| service.clone())
                .context("no service for sensitive policy")?;
            apps.insert(app.clone());
            if !cache.contains_key(&app) {
                let mut rules = Rules::default();
                for rec in &policies {
                    if rec.payload["enabled"]
                        .as_bool()
                        .context("invalid policy switch")?
                        && policy_matches_app_selector(
                            &rec.payload,
                            rec.service_name.as_deref(),
                            &app,
                        )
                    {
                        rules.add(&rec.payload)?;
                    }
                }
                rules.add(&defaults)?;
                cache.insert(app.clone(), rules);
            }
            let protect = Protector {
                key: &key,
                rules: &cache[&app],
            };
            span.name = protect.text("", &span.name, 0)?;
            protect.attrs(&mut span.attributes)?;
            for event in &mut span.events {
                event.name = protect.text("", &event.name, 0)?;
                protect.attrs(&mut event.attributes)?;
            }
            for link in &mut span.links {
                protect.attrs(&mut link.attributes)?;
            }
            if let Some(status) = &mut span.status {
                status.message = protect.text("", &status.message, 0)?;
            }
        }
        if let Some(resource) = &mut rs.resource {
            for app in apps {
                Protector {
                    key: &key,
                    rules: &cache[&app],
                }
                .attrs(&mut resource.attributes)?;
            }
        }
    }
    Ok(())
}

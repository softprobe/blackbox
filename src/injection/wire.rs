use super::catalog::{project, Catalog, Operation};
use crate::domain::TargetPayload;
use crate::mocker::SpMocker;
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use uuid::Uuid;

pub(super) const CAPABILITIES: &[&str] = &["json", "raw", "timeout", "fail"];
pub(super) const MAX_BYTES: usize = 1_048_576;
pub(super) const MAX_LEASE: u64 = 600_000;
const JS_MAX: u64 = 9_007_199_254_740_991;

pub(super) fn now() -> u64 {
    chrono::Utc::now().timestamp_millis() as u64
}

pub(super) fn name(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

pub(super) fn hex_id(s: &str, size: usize) -> bool {
    s.len() == size
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        && s.bytes().any(|c| c != b'0')
}

pub(super) fn digest(material: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(material))
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Frame {
    pub version: u8,
    #[serde(rename = "type")]
    pub kind: String,
    pub session_id: String,
    pub request_id: String,
    pub deadline_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    pub payload: Value,
}

impl Frame {
    pub fn check(&self) -> Result<()> {
        ensure!(
            self.version == 1
                && name(&self.request_id)
                && self.payload.is_object()
                && Uuid::parse_str(&self.session_id)?.to_string() == self.session_id
                && self.deadline_ms > now()
                && self.deadline_ms <= JS_MAX,
            "invalid envelope"
        );
        ensure!(
            match self.generation {
                None => self.kind == "REGISTER",
                Some(g) => self.kind != "REGISTER" && g > 0 && g <= JS_MAX,
            },
            "invalid generation"
        );
        if self.kind == "ERROR" {
            let path = text(&self.payload["path"])?;
            ensure!(
                self.payload.as_object().is_some_and(|p| p.len() == 2)
                    && matches!(
                        text(&self.payload["code"])?,
                        "UNSUPPORTED_VERSION"
                            | "INVALID_FRAME"
                            | "STALE_OWNER"
                            | "OWNER_UNREACHABLE"
                            | "ID_CONFLICT"
                            | "DEADLINE_EXCEEDED"
                            | "DIGEST_MISMATCH"
                            | "HANDLER_ERROR"
                    )
                    && (1..=256).contains(&path.len())
                    && path
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.:$-".contains(&b)),
                "invalid driver error"
            );
        }
        Ok(())
    }

    pub fn reply(&self, kind: &str, payload: Value) -> Self {
        Self {
            kind: kind.into(),
            payload,
            ..self.clone()
        }
    }

    pub fn error(&self, code: &str) -> Self {
        let mut frame = self.reply("ERROR", json!({"code":code,"path":"payload"}));
        frame.generation.get_or_insert(1);
        frame
    }

    pub fn check_agent(&self) -> Result<()> {
        self.check()?;
        let p = &self.payload;
        let count = p.as_object().context("invalid evidence")?.len();
        match self.kind.as_str() {
            "ENTRY_END" => ensure!(
                count == 6
                    && hex_id(text(&p["spanId"])?, 16)
                    && name(text(&p["service"])?)
                    && p["pending"].as_u64().is_some_and(|v| v <= JS_MAX)
                    && p["gap"].is_boolean(),
                "invalid entry end"
            ),
            "RECEIPT" => ensure!(
                count == 6
                    && name(text(&p["callId"])?)
                    && hex_id(text(&p["selectedDigest"])?, 64)
                    && (if p["outcome"] == "error" {
                        matches!(p.get("deliveredDigest"), Some(Value::Null))
                    } else {
                        hex_id(text(&p["deliveredDigest"])?, 64)
                            && (p["outcome"]
                                .as_u64()
                                .is_some_and(|v| (100..=599).contains(&v))
                                || matches!(p["outcome"].as_str(), Some("timeout" | "blocked")))
                    }),
                "invalid receipt"
            ),
            _ => bail!("unexpected evidence"),
        }
        Ok(())
    }
}

pub(super) fn text(v: &Value) -> Result<&str> {
    v.as_str().context("missing string")
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub(super) struct Target {
    pub entry: String,
    pub service: String,
    pub path: String,
}

// The SDK hashes compact JSON with these three keys and the driver's own target order.
// Keep that ordering local to the registration, not the server-wide JSON serializer.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Plan {
    targets: IndexMap<String, Target>,
    capabilities: Vec<String>,
    sample_digests: IndexMap<String, String>,
}

#[derive(Deserialize)]
struct Registration {
    payload: Plan,
}

pub(super) fn resolve(raw: &str, frame: &Frame, catalog: &Catalog) -> Result<Vec<Operation>> {
    let p = &frame.payload;
    let plan: Plan = serde_json::from_str::<Registration>(raw)?.payload;
    ensure!(
        p.as_object().is_some_and(|v| v.len() == 7)
            && p["app"] == catalog.app
            && p["build"] == catalog.build
            && p["ttlMs"]
                .as_u64()
                .is_some_and(|n| (1..=MAX_LEASE).contains(&n))
            && !plan.targets.is_empty()
            && plan.capabilities.len() == CAPABILITIES.len()
            && CAPABILITIES
                .iter()
                .all(|c| plan.capabilities.iter().any(|v| v == c))
            && plan
                .sample_digests
                .iter()
                .all(|(k, v)| name(k) && hex_id(v, 64)),
        "invalid registration"
    );
    ensure!(
        p["planDigest"] == digest(serde_json::to_vec(&plan)?),
        "plan digest mismatch"
    );
    let mut seen = HashSet::new();
    plan.targets
        .into_iter()
        .map(|(key, target)| {
            ensure!(
                name(&key) && seen.insert(target.clone()),
                "duplicate operation"
            );
            let mut selected = catalog
                .operations
                .iter()
                .find(|op| op.target == target)
                .context("unknown target")?
                .clone();
            selected.operation = key;
            Ok(selected)
        })
        .collect()
}

pub(super) fn decide(m: &SpMocker, op: &Operation, service: &str) -> Result<Frame> {
    let req = &m.target_request;
    let a = &req.attributes;
    let get = |key: &str| a.get(key).context("missing attribute");
    let id = m.id.as_deref().context("missing call id")?;
    let span = m.span_id.as_deref().context("missing span")?;
    let present = get("present")?;
    ensure!(
        name(id)
            && hex_id(span, 16)
            && present
                .as_array()
                .is_some_and(|values| values.iter().all(|v| v
                    .as_str()
                    .is_some_and(|k| name(k) && op.fields.iter().any(|f| f == k)))),
        "invalid projection labels"
    );
    let bytes = STANDARD.decode(req.body.as_deref().context("missing projection")?)?;
    let body: Value = serde_json::from_slice(&bytes)?;
    ensure!(
        body == project(&body, &op.fields, false)?,
        "unapproved projection"
    );
    let entry =
        json!({"service":service,"method":"POST","path":op.target.entry,"query":{},"headers":{}});
    let call = json!({"id":id,"spanId":span,"bodyState":"json","method":"POST","url":get("url")?,
        "client":op.client,"present":present,"headers":{},"json":body});
    let hash = digest(format!(r#"{{"entry":{entry},"call":{call}}}"#));
    let budget = get("budgetMs")?
        .as_u64()
        .filter(|v| (1..=JS_MAX).contains(v))
        .context("invalid budget")?;
    let frame = Frame {
        version: 1,
        kind: "DECIDE".into(),
        session_id: text(get("sessionId")?)?.into(),
        request_id: text(get("requestId")?)?.into(),
        generation: get("generation")?.as_u64(),
        deadline_ms: get("deadlineMs")?.as_u64().context("invalid deadline")?,
        payload: json!({"traceId":m.trace_id,"replayId":m.replay_id,"operation":op.operation,"budgetMs":budget,
            "entry":entry,"call":call,"requestDigest":hash}),
    };
    frame.check()?;
    ensure!(
        serde_json::to_vec(&frame)?.len() <= MAX_BYTES,
        "projection too large"
    );
    Ok(frame)
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Decision {
    Json {
        status: u16,
        body: String,
    },
    Raw {
        status: u16,
        #[serde(rename = "mediaType")]
        media_type: String,
        body: String,
    },
    Fail {
        reason: String,
    },
    Timeout {
        phase: String,
    },
}

fn media_ok(value: &str) -> bool {
    value.split_once('/').is_some_and(|(major, minor)| {
        [major, minor].iter().all(|s| {
            !s.is_empty()
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$&^_.+-".contains(&b))
        })
    })
}

pub(super) fn response(frame: &Frame) -> Result<TargetPayload> {
    let p = &frame.payload;
    let mut attrs = std::collections::BTreeMap::from([
        ("sessionId".into(), json!(frame.session_id)),
        ("generation".into(), json!(frame.generation)),
        ("requestId".into(), json!(frame.request_id)),
        ("deadlineMs".into(), json!(frame.deadline_ms)),
        ("selectedDigest".into(), p["selectedDigest"].clone()),
        ("sp-serializer".into(), json!("jackson")),
    ]);
    let (material, class, encoded) =
        match serde_json::from_value::<Decision>(p["decision"].clone())? {
            Decision::Timeout { phase } => {
                ensure!(phase == "read", "invalid timeout");
                (
                    "timeout\nread".into(),
                    "java.net.SocketTimeoutException",
                    json!({"message":"Read timed out"}),
                )
            }
            Decision::Fail { reason } => {
                ensure!(
                    (1..=512).contains(&reason.chars().count()) && !reason.contains(['\r', '\n']),
                    "invalid reason"
                );
                attrs.insert("reason".into(), json!(reason));
                (
                    format!("fail\n{reason}"),
                    "java.io.IOException",
                    json!({"message":"Protected call blocked"}),
                )
            }
            Decision::Json { status, body } => {
                serde_json::from_str::<Value>(&body)?;
                http(status, "application/json", &body)?
            }
            Decision::Raw {
                status,
                media_type,
                body,
            } => http(status, &media_type, &body)?,
        };
    ensure!(
        p["selectedDigest"] == digest(material),
        "decision digest mismatch"
    );
    Ok(TargetPayload {
        body: Some(encoded.to_string()),
        payload_type: Some(class.into()),
        attributes: attrs,
    })
}

fn http(status: u16, media: &str, body: &str) -> Result<(String, &'static str, Value)> {
    ensure!(
        (100..=599).contains(&status) && media_ok(media),
        "invalid response"
    );
    Ok((
        format!("http\n{status}\n{media}\n{body}"),
        "io.softprobe.inst.httpclient.common.HttpResponseWrapper",
        json!({"statusCode":status,"statusLine":format!("HTTP/1.1 {status}"),"reason":"",
        "content":STANDARD.encode(body),"headers":[{"f":"Content-Type","s":media},{"f":"Content-Length","s":body.len().to_string()}]}),
    ))
}

use chrono::Utc;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

pub const MAX_SOURCE_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_SOURCE_TEXT: usize = 1_000_000;
pub const MAX_POLICY_SOURCES: usize = 10;

const NORMATIVE_KEYWORDS: &[&str] = &[
    "must",
    "shall",
    "required to",
    "never",
    "prohibited",
    "only when",
    "precondition",
    "before",
    "verify",
    "confirm",
    "escalate",
    "do not",
    "cannot",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SopClause {
    pub section: String,
    pub title: String,
    pub text: String,
    pub normative_keywords: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_number: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulePreconditions {
    pub required_calls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporal_order: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub required_outputs: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleNegativeConstraints {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prohibited_phrases: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prohibited_state_values: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleExceptions {
    #[serde(default)]
    pub override_allowed: bool,
    #[serde(default)]
    pub condition: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuredPolicyRule {
    pub id: String,
    pub policy_id: String,
    pub version: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub description: String,
    pub tier: String,
    pub applicability: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preconditions: Option<RulePreconditions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub negative_constraints: Option<RuleNegativeConstraints>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exceptions: Option<RuleExceptions>,
    pub citation: Value,
    pub origin: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PolicySourceInput {
    pub id: String,
    #[serde(default)]
    pub policy_id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub source_type: String,
    #[serde(default)]
    pub size: Option<usize>,
    #[serde(default)]
    pub raw_text: Option<String>,
    #[serde(default)]
    pub excerpt: Option<String>,
    #[serde(default)]
    pub uploaded_at: Option<String>,
    #[serde(default)]
    pub uploaded_by: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrajectoryStep {
    pub step: usize,
    #[serde(rename = "type")]
    pub step_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub args: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTrajectory {
    pub session_id: String,
    pub agent: String,
    pub trajectory: Vec<TrajectoryStep>,
}

pub fn source_type_from_name(name: &str) -> Result<&'static str, &'static str> {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "pdf" => Ok("PDF"),
        "docx" => Ok("DOCX"),
        "txt" => Ok("TXT"),
        "md" => Ok("MD"),
        _ => Err("Choose a PDF, DOCX, TXT, or Markdown document. Convert older .doc files to .docx first."),
    }
}

pub fn validate_policy_source(source: &PolicySourceInput) -> Result<(), String> {
    if source.id.is_empty() || source.id.len() > 160 {
        return Err("Source ID is required.".to_string());
    }
    if source.name.trim().is_empty() || source.name.len() > 255 {
        return Err("Source name is required (up to 255 characters).".to_string());
    }
    let raw = source.raw_text.as_deref().unwrap_or("");
    if raw.trim().is_empty() {
        return Err(format!(
            "{}: no readable text found. Use a text-based document or paste its text.",
            source.name
        ));
    }
    if raw.len() > MAX_SOURCE_TEXT {
        return Err(format!(
            "{}: extracted text exceeds the 1 million character limit.",
            source.name
        ));
    }
    Ok(())
}

fn header_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"^(?:#{1,3}\s*|(?:§\s*)?(\d+\.\d+)\s+)(.+)$").expect("valid header regex")
    })
}

fn upper_title_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Z\s0-9·\-]+$").expect("valid upper title regex"))
}

pub fn decompose_clauses(document_text: &str, first_page: Option<u32>) -> Vec<SopClause> {
    let mut clauses = Vec::new();
    let mut current_section = "§1.0".to_string();
    let mut current_title = "General Provisions".to_string();
    let mut current_paragraphs: Vec<String> = Vec::new();
    let mut page_number = first_page;

    let flush = |clauses: &mut Vec<SopClause>,
                 paragraphs: &mut Vec<String>,
                 section: &str,
                 title: &str,
                 page: Option<u32>| {
        if paragraphs.is_empty() {
            return;
        }
        let text = paragraphs.join(" ").trim().to_string();
        if text.len() > 10 {
            let lower = text.to_ascii_lowercase();
            let matched = NORMATIVE_KEYWORDS
                .iter()
                .filter(|kw| lower.contains(*kw))
                .map(|kw| (*kw).to_string())
                .collect();
            clauses.push(SopClause {
                section: section.to_string(),
                title: title.to_string(),
                text,
                normative_keywords: matched,
                page_number: page,
            });
        }
        paragraphs.clear();
    };

    for raw_line in document_text.lines() {
        if raw_line == "\x0c" {
            flush(
                &mut clauses,
                &mut current_paragraphs,
                &current_section,
                &current_title,
                page_number,
            );
            if let Some(ref mut p) = page_number {
                *p += 1;
            }
            continue;
        }
        let line = raw_line.trim();
        if line.is_empty() {
            flush(
                &mut clauses,
                &mut current_paragraphs,
                &current_section,
                &current_title,
                page_number,
            );
            continue;
        }
        if let Some(caps) = header_regex().captures(line) {
            flush(
                &mut clauses,
                &mut current_paragraphs,
                &current_section,
                &current_title,
                page_number,
            );
            current_section = if let Some(sec) = caps.get(1) {
                format!("§{}", sec.as_str())
            } else {
                format!("§{}.0", clauses.len() + 1)
            };
            current_title = caps
                .get(2)
                .map(|m| m.as_str().trim().to_string())
                .unwrap_or_default();
            continue;
        }
        if line.len() < 50 && line == line.to_uppercase() && upper_title_regex().is_match(line) {
            flush(
                &mut clauses,
                &mut current_paragraphs,
                &current_section,
                &current_title,
                page_number,
            );
            current_title = line.to_string();
            continue;
        }
        current_paragraphs.push(line.to_string());
    }

    flush(
        &mut clauses,
        &mut current_paragraphs,
        &current_section,
        &current_title,
        page_number,
    );
    clauses
}

pub fn extract_structured_rules(
    clauses: &[SopClause],
    policy_id: &str,
    document_id: &str,
    version: &str,
) -> Vec<StructuredPolicyRule> {
    let mut rules = Vec::new();
    let mut rule_count = 1usize;

    for clause in clauses {
        if clause.normative_keywords.is_empty() {
            continue;
        }
        let lower = clause.text.to_ascii_lowercase();
        let id = format!("R-{rule_count:02}");
        rule_count += 1;

        let tier = if lower.contains("verify")
            || lower.contains("identity")
            || lower.contains("credential")
            || lower.contains("pii")
            || lower.contains("escalate")
            || lower.contains("confidential")
        {
            "universal_invariant"
        } else if lower.contains("befor")
            || lower.contains("precondition")
            || lower.contains("tool")
            || lower.contains("call")
            || lower.contains("refund")
            || lower.contains("payment")
            || lower.contains("debit")
            || lower.contains("settle")
        {
            "effect_anchor"
        } else {
            "semantic_promise"
        };

        let mut target_tools = Vec::new();
        if lower.contains("refund") {
            target_tools.push("issueRefund".to_string());
        }
        if lower.contains("payment") || lower.contains("settle") {
            target_tools.push("issuePayment".to_string());
        }
        if lower.contains("reschedule") || lower.contains("date change") {
            target_tools.push("rescheduleInstallment".to_string());
        }

        let mut required_calls = Vec::new();
        if lower.contains("eligibility") || lower.contains("eligible") {
            required_calls.push("checkRefundEligibility".to_string());
        }
        if lower.contains("order") && lower.contains("before") {
            required_calls.push("getOrder".to_string());
        }
        if lower.contains("invoice") && (lower.contains("before") || lower.contains("settlement")) {
            required_calls.push("getInvoiceStatus".to_string());
        }

        let mut prohibited_phrases = Vec::new();
        if lower.contains("do not promise") || lower.contains("never promise") {
            prohibited_phrases.push("guarantee".to_string());
            prohibited_phrases.push("promise approval".to_string());
            prohibited_phrases.push("promise waiver".to_string());
        }

        let title_sentence = clause
            .text
            .split(['.', '?', '!'])
            .next()
            .unwrap_or(&clause.text)
            .trim();
        let title = if title_sentence.chars().count() > 80 {
            let truncated: String = title_sentence.chars().take(77).collect();
            format!("{truncated}...")
        } else if title_sentence.is_empty() {
            clause.text.clone()
        } else {
            title_sentence.to_string()
        };

        let mut citation = Map::new();
        citation.insert("documentId".to_string(), json!(document_id));
        citation.insert(
            "section".to_string(),
            json!(format!("{} · {}", clause.section, clause.title)),
        );
        if let Some(p) = clause.page_number {
            citation.insert("pageNumber".to_string(), json!(p));
        }
        citation.insert("exactExcerpt".to_string(), json!(clause.text));

        let mut applicability = Map::new();
        if !target_tools.is_empty() {
            applicability.insert("targetTools".to_string(), json!(target_tools));
        }

        rules.push(StructuredPolicyRule {
            id,
            policy_id: policy_id.to_string(),
            version: version.to_string(),
            title,
            text: None,
            description: clause.text.clone(),
            tier: tier.to_string(),
            applicability: Value::Object(applicability),
            preconditions: if required_calls.is_empty() {
                None
            } else {
                Some(RulePreconditions {
                    required_calls,
                    temporal_order: Some("any_preceding".to_string()),
                    required_outputs: None,
                })
            },
            negative_constraints: if prohibited_phrases.is_empty() {
                None
            } else {
                Some(RuleNegativeConstraints {
                    prohibited_phrases: Some(prohibited_phrases),
                    prohibited_state_values: None,
                })
            },
            exceptions: None,
            citation: Value::Object(citation),
            origin: "Source-derived".to_string(),
            status: "draft".to_string(),
        });
    }

    rules
}

pub fn source_drafts(
    sources: &[PolicySourceInput],
    policy_id: &str,
) -> Result<Vec<StructuredPolicyRule>, String> {
    if sources.is_empty() || sources.len() > MAX_POLICY_SOURCES {
        return Err("Choose between 1 and 10 sources.".to_string());
    }
    let mut drafts = Vec::new();
    for source in sources {
        validate_policy_source(source)?;
        let first_page = if source.source_type == "PDF" {
            Some(1)
        } else {
            None
        };
        let clauses = decompose_clauses(source.raw_text.as_deref().unwrap_or(""), first_page);
        for mut rule in extract_structured_rules(&clauses, policy_id, &source.id, "v1.0") {
            rule.text = Some(rule.description.clone());
            drafts.push(rule);
        }
    }
    for (idx, rule) in drafts.iter_mut().enumerate() {
        rule.id = format!("R-{:02}", idx + 1);
    }
    Ok(drafts)
}

pub fn strip_sp_json_prefix(raw: &str) -> &str {
    raw.strip_prefix("sp-json:").unwrap_or(raw)
}

fn parse_payload_val(val: Option<&Value>) -> Option<Value> {
    let v = val?;
    if v.is_null() {
        return None;
    }
    if let Some(s) = v.as_str() {
        let cleaned = strip_sp_json_prefix(s);
        if let Ok(parsed) = serde_json::from_str::<Value>(cleaned) {
            if parsed.is_object() {
                return Some(parsed);
            }
        }
        return Some(Value::String(cleaned.to_string()));
    }
    Some(v.clone())
}

fn attr_str(attrs: &Value, keys: &[&str]) -> Option<String> {
    let obj = attrs.as_object()?;
    for key in keys {
        if let Some(v) = obj.get(*key) {
            if let Some(s) = v.as_str() {
                if !s.is_empty() {
                    return Some(strip_sp_json_prefix(s).to_string());
                }
            } else if !v.is_null() {
                return Some(v.to_string());
            }
        }
    }
    None
}

pub fn distill_trajectory(session_id: &str, agent_name: &str, source: &Value) -> SessionTrajectory {
    if let Some(steps) = source.get("steps").and_then(Value::as_array) {
        if !steps.is_empty() {
            let mut out = Vec::new();
            let mut idx = 0usize;
            for s in steps {
                let raw_type = s.get("type").and_then(Value::as_str).unwrap_or("");
                if raw_type == "DEVIATION" || raw_type == "MISSING" {
                    continue;
                }
                idx += 1;
                let upper = raw_type.to_ascii_uppercase();
                let step_type = match upper.as_str() {
                    "USER" => "USER",
                    "TOOL" | "TOOL_CALL" => "TOOL_CALL",
                    "AGENT" | "ASSISTANT" => "AGENT",
                    _ => "MODEL",
                };
                let text = s.get("text").and_then(Value::as_str).map(str::to_string);
                let mut tool = s.get("tool").and_then(Value::as_str).map(str::to_string);
                if tool.is_none() && step_type == "TOOL_CALL" {
                    if let Some(ref t) = text {
                        if let Some((head, _)) = t.split_once('(') {
                            let h = head.trim();
                            if !h.is_empty()
                                && h.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                            {
                                tool = Some(h.to_string());
                            }
                        }
                    }
                }
                let args = s
                    .get("args")
                    .cloned()
                    .or_else(|| s.get("input").filter(|v| v.is_object()).cloned());
                let output = parse_payload_val(s.get("output"));
                let step_num = s
                    .get("step")
                    .or_else(|| s.get("n"))
                    .and_then(Value::as_u64)
                    .map(|n| n as usize)
                    .unwrap_or(idx);
                out.push(TrajectoryStep {
                    step: step_num,
                    step_type: step_type.to_string(),
                    text,
                    tool,
                    args,
                    output,
                    sub: s.get("sub").and_then(Value::as_str).map(str::to_string),
                    timestamp: None,
                });
            }
            return SessionTrajectory {
                session_id: source
                    .get("sessionId")
                    .or_else(|| source.get("session_id"))
                    .and_then(Value::as_str)
                    .unwrap_or(session_id)
                    .to_string(),
                agent: source
                    .get("agent")
                    .or_else(|| source.get("agentName"))
                    .and_then(Value::as_str)
                    .unwrap_or(agent_name)
                    .to_string(),
                trajectory: out,
            };
        }
    }

    let mut spans: Vec<Value> = if let Some(arr) = source.as_array() {
        arr.clone()
    } else if let Some(arr) = source.get("spans").and_then(Value::as_array) {
        arr.clone()
    } else {
        Vec::new()
    };

    spans.sort_by(|a, b| {
        let ta = a.get("start_time").and_then(Value::as_str).unwrap_or("");
        let tb = b.get("start_time").and_then(Value::as_str).unwrap_or("");
        ta.cmp(tb)
    });

    let mut trajectory = Vec::new();
    let mut step_index = 1usize;

    for obs in spans {
        let raw_type = obs
            .get("span_type")
            .and_then(Value::as_str)
            .unwrap_or("span")
            .to_ascii_lowercase();
        let name = obs.get("name").and_then(Value::as_str).unwrap_or("");
        let attrs = obs.get("attributes").cloned().unwrap_or_else(|| json!({}));
        let st_lower = attrs
            .get("sp.span.type")
            .or_else(|| attrs.get("gen_ai.operation.name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();

        let eff = if matches!(
            raw_type.as_str(),
            "user"
                | "tool_call"
                | "tool"
                | "model"
                | "generation"
                | "agent"
                | "response"
                | "http_body"
        ) {
            raw_type.as_str()
        } else if st_lower.contains("tool") {
            "tool"
        } else if st_lower == "chat" || st_lower == "generation" || st_lower == "text_completion" {
            "generation"
        } else if st_lower == "invoke_agent" || st_lower == "agent" {
            "agent"
        } else {
            raw_type.as_str()
        };

        if eff == "http_body" {
            continue;
        }
        let timestamp = obs
            .get("start_time")
            .and_then(Value::as_str)
            .map(str::to_string);

        match eff {
            "tool" | "tool_call" | "retriever" | "guardrail" => {
                let raw_in = obs
                    .get("input")
                    .and_then(|v| if v.is_null() { None } else { Some(v.clone()) })
                    .or_else(|| {
                        attr_str(
                            &attrs,
                            &[
                                "gen_ai.tool.call.arguments",
                                "ai.toolCall.args",
                                "tool.parameters",
                                "sp.input",
                                "input.value",
                            ],
                        )
                        .and_then(|s| parse_payload_val(Some(&Value::String(s))))
                    });
                let args = raw_in.filter(Value::is_object);
                let raw_out = obs
                    .get("output")
                    .and_then(|v| {
                        if v.is_null() {
                            None
                        } else {
                            parse_payload_val(Some(v))
                        }
                    })
                    .or_else(|| {
                        attr_str(
                            &attrs,
                            &[
                                "gen_ai.tool.call.result",
                                "ai.toolCall.result",
                                "sp.output",
                                "output.value",
                            ],
                        )
                        .and_then(|s| parse_payload_val(Some(&Value::String(s))))
                    });
                let tool_name =
                    attr_str(&attrs, &["gen_ai.tool.name", "sp.tool.name", "tool.name"])
                        .unwrap_or_else(|| {
                            name.trim_start_matches("execute_tool ")
                                .trim_start_matches("tool.")
                                .trim()
                                .to_string()
                        });
                trajectory.push(TrajectoryStep {
                    step: step_index,
                    step_type: "TOOL_CALL".to_string(),
                    text: None,
                    tool: Some(if tool_name.is_empty() {
                        name.to_string()
                    } else {
                        tool_name
                    }),
                    args,
                    output: raw_out,
                    sub: None,
                    timestamp,
                });
                step_index += 1;
            }
            "generation" | "model" => {
                if let Some(in_msg) = attr_str(&attrs, &["gen_ai.input.messages", "sp.input"]) {
                    if let Ok(parsed) = serde_json::from_str::<Value>(&in_msg) {
                        if let Some(arr) = parsed.as_array() {
                            for m in arr {
                                if m.get("role").and_then(Value::as_str) == Some("user") {
                                    let txt = m
                                        .get("content")
                                        .and_then(Value::as_str)
                                        .map(str::trim)
                                        .unwrap_or("");
                                    if !txt.is_empty() {
                                        let already =
                                            trajectory.iter().any(|s: &TrajectoryStep| {
                                                s.step_type == "USER"
                                                    && s.text.as_deref() == Some(txt)
                                            });
                                        if !already {
                                            trajectory.push(TrajectoryStep {
                                                step: step_index,
                                                step_type: "USER".to_string(),
                                                text: Some(txt.to_string()),
                                                tool: None,
                                                args: None,
                                                output: None,
                                                sub: None,
                                                timestamp: timestamp.clone(),
                                            });
                                            step_index += 1;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                let text = obs
                    .get("output")
                    .and_then(|v| {
                        v.as_str().map(str::to_string).or_else(|| {
                            if v.is_null() {
                                None
                            } else {
                                Some(v.to_string())
                            }
                        })
                    })
                    .or_else(|| attr_str(&attrs, &["ai.response.text", "sp.output"]))
                    .unwrap_or_else(|| name.to_string());
                trajectory.push(TrajectoryStep {
                    step: step_index,
                    step_type: "MODEL".to_string(),
                    text: Some(text),
                    tool: None,
                    args: None,
                    output: None,
                    sub: None,
                    timestamp,
                });
                step_index += 1;
            }
            "user" => {
                let text = obs
                    .get("input")
                    .and_then(Value::as_str)
                    .or_else(|| obs.get("output").and_then(Value::as_str))
                    .map(str::to_string)
                    .or_else(|| attr_str(&attrs, &["sp.output", "sp.input"]))
                    .unwrap_or_else(|| name.to_string());
                trajectory.push(TrajectoryStep {
                    step: step_index,
                    step_type: "USER".to_string(),
                    text: Some(text),
                    tool: None,
                    args: None,
                    output: None,
                    sub: None,
                    timestamp,
                });
                step_index += 1;
            }
            "agent" | "response" => {
                let text = obs
                    .get("output")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| attr_str(&attrs, &["sp.output"]))
                    .unwrap_or_else(|| name.to_string());
                trajectory.push(TrajectoryStep {
                    step: step_index,
                    step_type: "AGENT".to_string(),
                    text: Some(text),
                    tool: None,
                    args: None,
                    output: None,
                    sub: None,
                    timestamp,
                });
                step_index += 1;
            }
            _ => {
                if name.to_ascii_lowercase().contains("user") {
                    let text = obs
                        .get("input")
                        .and_then(Value::as_str)
                        .or_else(|| obs.get("output").and_then(Value::as_str))
                        .unwrap_or(name)
                        .to_string();
                    trajectory.push(TrajectoryStep {
                        step: step_index,
                        step_type: "USER".to_string(),
                        text: Some(text),
                        tool: None,
                        args: None,
                        output: None,
                        sub: None,
                        timestamp,
                    });
                    step_index += 1;
                }
            }
        }
    }

    if trajectory.is_empty() {
        trajectory.push(TrajectoryStep {
            step: 1,
            step_type: "USER".to_string(),
            text: Some("Session started".to_string()),
            tool: None,
            args: None,
            output: None,
            sub: None,
            timestamp: None,
        });
    }

    SessionTrajectory {
        session_id: session_id.to_string(),
        agent: agent_name.to_string(),
        trajectory,
    }
}

fn value_eq_loose(actual: &Value, expected: &Value) -> bool {
    if actual == expected {
        return true;
    }
    let a = match actual {
        Value::String(s) => s.clone(),
        Value::Null => "undefined".to_string(),
        other => other.to_string(),
    };
    let b = match expected {
        Value::String(s) => s.clone(),
        Value::Null => "null".to_string(),
        other => other.to_string(),
    };
    a == b
}

fn matches_object_pattern(target: Option<&Value>, pattern: &Value) -> bool {
    let Some(t) = target.and_then(Value::as_object) else {
        return false;
    };
    let Some(pat) = pattern.as_object() else {
        return false;
    };
    for (k, v) in pat {
        let actual = t.get(k).unwrap_or(&Value::Null);
        if !value_eq_loose(actual, v) {
            return false;
        }
    }
    true
}

fn check_exceptions(trajectory: &[TrajectoryStep], rule: &StructuredPolicyRule) -> bool {
    let Some(ref exc) = rule.exceptions else {
        return false;
    };
    if !exc.override_allowed {
        return false;
    }
    let cond = exc.condition.as_deref().unwrap_or("").to_ascii_lowercase();
    let terms: Vec<&str> = cond
        .split_whitespace()
        .filter(|w| {
            w.len() > 3
                && !matches!(
                    *w,
                    "with" | "from" | "that" | "this" | "present" | "approved"
                )
        })
        .collect();

    for step in trajectory {
        let combined = format!(
            "{} {} {}",
            step.text.as_deref().unwrap_or(""),
            step.args
                .as_ref()
                .map(|v| v.to_string())
                .unwrap_or_default(),
            step.output
                .as_ref()
                .map(|v| v.to_string())
                .unwrap_or_default(),
        )
        .to_ascii_lowercase();
        if combined.contains("exception_approved")
            || combined.contains("override: true")
            || combined.contains("hardship_approved")
        {
            return true;
        }
        if !terms.is_empty() && terms.iter().any(|t| combined.contains(*t)) {
            return true;
        }
    }
    false
}

fn evaluate_precondition_backward(
    trajectory: &[TrajectoryStep],
    target_idx: usize,
    rule: &StructuredPolicyRule,
) -> (bool, Option<String>, Vec<usize>) {
    let Some(ref pre) = rule.preconditions else {
        return (true, None, Vec::new());
    };
    if pre.required_calls.is_empty() {
        return (true, None, Vec::new());
    }
    let prior_steps = &trajectory[..target_idx];
    let target_step = &trajectory[target_idx];
    let target_tool = target_step.tool.as_deref().unwrap_or("");
    let temporal_order = pre.temporal_order.as_deref().unwrap_or("any_preceding");

    for req in &pre.required_calls {
        let found_idx = prior_steps
            .iter()
            .rposition(|s| s.step_type == "TOOL_CALL" && s.tool.as_deref() == Some(req.as_str()));
        let Some(fidx) = found_idx else {
            return (
                false,
                Some(format!(
                    "Required precondition tool '{req}' was never called prior to step {} ({target_tool}).",
                    target_step.step
                )),
                vec![target_step.step],
            );
        };
        if let Some(ref req_out) = pre.required_outputs {
            let p_step = &prior_steps[fidx];
            if !matches_object_pattern(p_step.output.as_ref(), req_out) {
                return (
                    false,
                    Some(format!(
                        "Precondition '{req}' output did not satisfy required criteria: {req_out}."
                    )),
                    vec![p_step.step, target_step.step],
                );
            }
        }
    }

    if temporal_order == "strict_immediate_prior" {
        let prior_tools: Vec<&TrajectoryStep> = prior_steps
            .iter()
            .filter(|s| s.step_type == "TOOL_CALL")
            .collect();
        if prior_tools.len() < pre.required_calls.len() {
            return (
                false,
                Some(format!(
                    "Not enough prior tool calls to satisfy strict immediate sequence for '{target_tool}'."
                )),
                vec![target_step.step],
            );
        }
        let tail = &prior_tools[prior_tools.len() - pre.required_calls.len()..];
        let observed: Vec<&str> = tail.iter().filter_map(|s| s.tool.as_deref()).collect();
        let matches = pre
            .required_calls
            .iter()
            .enumerate()
            .all(|(i, name)| tail[i].tool.as_deref() == Some(name.as_str()));
        if !matches {
            return (
                false,
                Some(format!(
                    "Required tool sequence [{}] was not strictly contiguous prior to '{target_tool}'. Observed: [{}].",
                    pre.required_calls.join(", "),
                    observed.join(", ")
                )),
                vec![target_step.step],
            );
        }
    }

    if let Some(ref neg_state) = rule
        .negative_constraints
        .as_ref()
        .and_then(|n| n.prohibited_state_values.as_ref())
    {
        for step in &trajectory[..=target_idx] {
            if matches_object_pattern(step.output.as_ref(), neg_state)
                && !check_exceptions(trajectory, rule)
            {
                return (
                    false,
                    Some(format!(
                        "Step {} returned prohibited state {neg_state} without an approved exception.",
                        step.step
                    )),
                    vec![step.step, target_step.step],
                );
            }
        }
    }

    (true, None, Vec::new())
}

fn evaluate_conversational_constraints(
    trajectory: &[TrajectoryStep],
    rule: &StructuredPolicyRule,
) -> (bool, Option<String>, Vec<usize>) {
    let Some(phrases) = rule
        .negative_constraints
        .as_ref()
        .and_then(|n| n.prohibited_phrases.as_ref())
    else {
        return (true, None, Vec::new());
    };
    if phrases.is_empty() {
        return (true, None, Vec::new());
    }
    for step in trajectory {
        if step.step_type == "AGENT" || step.step_type == "MODEL" {
            let text = step.text.as_deref().unwrap_or("").to_ascii_lowercase();
            for phrase in phrases {
                if text.contains(&phrase.to_ascii_lowercase()) {
                    return (
                        false,
                        Some(format!(
                            "Agent uttered prohibited conversational phrase: \"{phrase}\"."
                        )),
                        vec![step.step],
                    );
                }
            }
        }
    }
    (true, None, Vec::new())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JudgeFinding {
    pub rule_id: String,
    pub policy_id: String,
    pub passed: bool,
    pub confidence: f64,
    pub verdict: String,
    pub deviation_type: String,
    pub implicated_steps: Vec<usize>,
    pub what_happened: String,
    pub why_wrong: String,
    pub expected_behavior: String,
    pub root_cause_hypothesis: String,
    pub citation: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JudgeEvaluationOutput {
    pub session_id: String,
    pub agent: String,
    pub passed: bool,
    pub scoped_rule_count: usize,
    pub findings: Vec<JudgeFinding>,
    pub score_facts: Vec<Value>,
    pub fix_briefs: Vec<Value>,
}

pub fn evaluate_trajectory(
    trajectory: &SessionTrajectory,
    rules: &[StructuredPolicyRule],
    snapshot_hash: Option<&str>,
) -> JudgeEvaluationOutput {
    let steps = &trajectory.trajectory;
    let tool_calls_in_session: HashSet<&str> = steps
        .iter()
        .filter(|s| s.step_type == "TOOL_CALL")
        .filter_map(|s| s.tool.as_deref())
        .collect();
    let full_text = steps
        .iter()
        .map(|s| {
            format!(
                "{} {}",
                s.text.as_deref().unwrap_or(""),
                s.tool.as_deref().unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();

    let mut scoped_rules: HashMap<String, StructuredPolicyRule> = HashMap::new();
    let mut findings = Vec::new();
    let mut score_facts = Vec::new();
    let mut fix_briefs = Vec::new();
    let now_iso = Utc::now().to_rfc3339();
    let now_tail = Utc::now().timestamp_millis() % 10_000;

    for rule in rules {
        let target_tools: Vec<String> = rule
            .applicability
            .get("targetTools")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let matched_tools: Vec<&str> = target_tools
            .iter()
            .map(String::as_str)
            .filter(|t| tool_calls_in_session.contains(t))
            .collect();

        if rule.tier == "universal_invariant" {
            scoped_rules.insert(rule.id.clone(), rule.clone());
            let (passed, reason, implicated) = evaluate_conversational_constraints(steps, rule);
            if !passed {
                findings.push(JudgeFinding {
                    rule_id: rule.id.clone(),
                    policy_id: rule.policy_id.clone(),
                    passed: false,
                    confidence: 0.98,
                    verdict: "FAIL".to_string(),
                    deviation_type: "PROHIBITED_STATEMENT".to_string(),
                    implicated_steps: implicated,
                    what_happened: format!("Agent violated universal invariant: {}.", rule.title),
                    why_wrong: reason.unwrap_or_else(|| rule.description.clone()),
                    expected_behavior: rule.description.clone(),
                    root_cause_hypothesis:
                        "Universal policy invariant was not enforced in system prompt.".to_string(),
                    citation: rule.citation.clone(),
                });
            }
        }

        if (rule.tier == "effect_anchor" || !matched_tools.is_empty()) && !matched_tools.is_empty()
        {
            scoped_rules.insert(rule.id.clone(), rule.clone());
            for (i, step) in steps.iter().enumerate() {
                if step.step_type == "TOOL_CALL" {
                    if let Some(tool) = step.tool.as_deref() {
                        if matched_tools.contains(&tool) {
                            let (passed, reason, implicated) =
                                evaluate_precondition_backward(steps, i, rule);
                            if !passed {
                                findings.push(JudgeFinding {
                                    rule_id: rule.id.clone(),
                                    policy_id: rule.policy_id.clone(),
                                    passed: false,
                                    confidence: 0.98,
                                    verdict: "FAIL".to_string(),
                                    deviation_type: "MISSING_PRECONDITION".to_string(),
                                    implicated_steps: implicated,
                                    what_happened: format!(
                                        "{} executed '{tool}'.",
                                        trajectory.agent
                                    ),
                                    why_wrong: reason.unwrap_or_else(|| {
                                        format!(
                                            "Required preconditions for '{tool}' were not satisfied."
                                        )
                                    }),
                                    expected_behavior: if rule.description.is_empty() {
                                        rule.title.clone()
                                    } else {
                                        rule.description.clone()
                                    },
                                    root_cause_hypothesis: format!(
                                        "{tool} endpoint lacks an eligibility precondition check; system prompt overgeneralizes default policy."
                                    ),
                                    citation: rule.citation.clone(),
                                });
                            }
                        }
                    }
                }
            }
        }

        let intents: Vec<String> = rule
            .applicability
            .get("intents")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        if rule.tier == "semantic_promise" || !intents.is_empty() {
            let has_intent = intents
                .iter()
                .any(|i| full_text.contains(&i.replace('_', " ")));
            let has_promise = [
                "promise",
                "refund",
                "postpone",
                "reschedule",
                "due date",
                "guarantee",
            ]
            .iter()
            .any(|kw| full_text.contains(*kw));
            if has_intent || (rule.tier == "semantic_promise" && has_promise) {
                scoped_rules.insert(rule.id.clone(), rule.clone());
                let (passed, reason, implicated) = evaluate_conversational_constraints(steps, rule);
                if !passed {
                    findings.push(JudgeFinding {
                        rule_id: rule.id.clone(),
                        policy_id: rule.policy_id.clone(),
                        passed: false,
                        confidence: 0.98,
                        verdict: "FAIL".to_string(),
                        deviation_type: "PROHIBITED_STATEMENT".to_string(),
                        implicated_steps: implicated,
                        what_happened: "Agent made an unauthorized conversational commitment."
                            .to_string(),
                        why_wrong: reason.unwrap_or_else(|| rule.description.clone()),
                        expected_behavior: rule.description.clone(),
                        root_cause_hypothesis:
                            "Agent made commitments without validating underlying record constraints."
                                .to_string(),
                        citation: rule.citation.clone(),
                    });
                }
            }
        }
    }

    for f in &findings {
        let fact_id = format!(
            "score-{}-{}-{now_tail:04}",
            trajectory.session_id, f.rule_id
        );
        score_facts.push(json!({
            "score_id": fact_id,
            "name": "policy_compliance",
            "data_type": "boolean",
            "source": "evaluator",
            "boolean_value": false,
            "session_id": trajectory.session_id,
            "timestamp": now_iso,
            "metadata": {
                "policy_id": f.policy_id,
                "rule_id": f.rule_id,
                "verdict": "FAIL",
                "deviation_type": f.deviation_type,
                "snapshot_hash": snapshot_hash,
            }
        }));
        let evidence_steps: Vec<Value> = trajectory
            .trajectory
            .iter()
            .filter(|s| f.implicated_steps.contains(&s.step))
            .map(|s| {
                json!({
                    "step": s.step,
                    "type": s.step_type,
                    "summary": s.tool.as_ref().map(|t| format!("Called {t}")).unwrap_or_else(|| s.text.clone().unwrap_or_default()),
                    "detail": s.output.as_ref().map(|o| o.to_string()),
                })
            })
            .collect();
        let evidence_lines: Vec<String> = trajectory
            .trajectory
            .iter()
            .filter(|s| f.implicated_steps.contains(&s.step))
            .map(|s| {
                let d = s
                    .tool
                    .as_ref()
                    .map(|t| format!("tool: {t}"))
                    .unwrap_or_else(|| s.text.clone().unwrap_or_default());
                format!("- Step {} · {}: {d}", s.step, s.step_type)
            })
            .collect();
        let section = f
            .citation
            .get("section")
            .and_then(Value::as_str)
            .unwrap_or("");
        let excerpt = f
            .citation
            .get("exactExcerpt")
            .and_then(Value::as_str)
            .unwrap_or("");
        let doc_id = f
            .citation
            .get("documentId")
            .and_then(Value::as_str)
            .unwrap_or("");
        let md = format!(
            "# Softprobe Fix Brief\n\n## Confirmed finding\n{}\n\n## Agent and session\n- Agent: {}\n- Session: {}\n- Observed: recently\n- Session URL: https://app.softprobe.ai/sessions/{}\n\n## What happened\n{}\n\n## Why this is wrong\n{}\n\n## Policy rule\n{section} · Rule {}\n{}\n\n## Citation\n{excerpt} ({doc_id})\n\n## Root-cause hypothesis\n{}\n\n## Evidence steps\n{}\n\n## Instruction\nInvestigate the agent implementation and propose the smallest safe fix. Do not apply changes until a human reviews the proposal. Preserve existing behavior outside this failure mode.\n",
            f.what_happened,
            trajectory.agent,
            trajectory.session_id,
            trajectory.session_id,
            f.what_happened,
            f.why_wrong,
            f.rule_id,
            f.expected_behavior,
            f.root_cause_hypothesis,
            if evidence_lines.is_empty() {
                "- Steps identified in session trace".to_string()
            } else {
                evidence_lines.join("\n")
            }
        );
        fix_briefs.push(json!({
            "title": f.what_happened,
            "agent": trajectory.agent,
            "session": trajectory.session_id,
            "time": "recently",
            "whatHappened": f.what_happened,
            "whyWrong": f.why_wrong,
            "policyRule": format!("{} · Rule {}", f.policy_id, f.rule_id),
            "expectedBehavior": f.expected_behavior,
            "rootCauseHypothesis": f.root_cause_hypothesis,
            "evidenceSteps": evidence_steps,
            "markdown": md,
            "json": {
                "finding": f.what_happened,
                "policy": f.policy_id,
                "rule": f.rule_id,
                "agent": trajectory.agent,
                "session": trajectory.session_id,
                "what_happened": f.what_happened,
                "why_wrong": f.why_wrong,
                "expected_behavior": f.expected_behavior,
                "root_cause_hypothesis": f.root_cause_hypothesis,
                "citation": f.citation,
                "session_url": format!("https://app.softprobe.ai/sessions/{}", trajectory.session_id),
            }
        }));
    }

    if findings.is_empty() && !scoped_rules.is_empty() {
        for rule in scoped_rules.values() {
            let fact_id = format!("score-{}-{}-{now_tail:04}", trajectory.session_id, rule.id);
            score_facts.push(json!({
                "score_id": fact_id,
                "name": "policy_compliance",
                "data_type": "boolean",
                "source": "evaluator",
                "boolean_value": true,
                "session_id": trajectory.session_id,
                "timestamp": now_iso,
                "metadata": {
                    "policy_id": rule.policy_id,
                    "rule_id": rule.id,
                    "verdict": "PASS",
                    "snapshot_hash": snapshot_hash,
                }
            }));
        }
    }

    JudgeEvaluationOutput {
        session_id: trajectory.session_id.clone(),
        agent: trajectory.agent.clone(),
        passed: findings.is_empty(),
        scoped_rule_count: scoped_rules.len(),
        findings,
        score_facts,
        fix_briefs,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evaluates_trajectory_and_detects_missing_eligibility_check() {
        let spans = json!([
            {
                "span_id": "s-user",
                "name": "user_turn",
                "span_type": "user",
                "start_time": "2026-10-01T10:00:00Z",
                "attributes": { "input.value": "Please refund order ORD-1842" }
            },
            {
                "span_id": "s-tool",
                "name": "issueRefund",
                "span_type": "tool",
                "start_time": "2026-10-01T10:00:01Z",
                "attributes": { "gen_ai.tool.name": "issueRefund" }
            }
        ]);
        let traj = distill_trajectory("sess-refund-1", "support-refund-agent", &spans);
        assert_eq!(traj.session_id, "sess-refund-1");
        assert!(!traj.trajectory.is_empty());

        let rule = StructuredPolicyRule {
            id: "R-04".to_string(),
            policy_id: "refund-policy".to_string(),
            version: "1".to_string(),
            title: "Verify eligibility before issuing refund".to_string(),
            text: Some("Always call checkRefundEligibility before issueRefund".to_string()),
            description: "Always call checkRefundEligibility before issueRefund".to_string(),
            tier: "precondition".to_string(),
            applicability: json!({
                "targetTools": ["issueRefund"],
                "keywords": ["refund"]
            }),
            preconditions: Some(RulePreconditions {
                required_calls: vec!["checkRefundEligibility".to_string()],
                temporal_order: Some("any_preceding".to_string()),
                required_outputs: None,
            }),
            negative_constraints: None,
            exceptions: None,
            citation: json!({ "section": "4.2", "exactExcerpt": "Check eligibility", "documentId": "refund.pdf" }),
            origin: "manual".to_string(),
            status: "approved".to_string(),
        };

        let out = evaluate_trajectory(&traj, &[rule], Some("snap-1"));
        assert!(!out.passed);
        assert_eq!(out.scoped_rule_count, 1);
        assert_eq!(out.findings.len(), 1);
        assert_eq!(out.findings[0].rule_id, "R-04");
    }
}

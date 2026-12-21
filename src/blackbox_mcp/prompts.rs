use serde_json::{json, Value};

pub fn mcp_prompts_list() -> Value {
    json!({
        "prompts": [
            {
                "name": "generate_e2e_test",
                "description": "Return a concise test-authoring prompt (for a plain-English spec, recorded session, or failing trace) routed to the Softprobe ui-testing skill.",
                "arguments": [
                    {
                        "name": "goal",
                        "description": "Test goal, feature scenario, or plain-English behavior to verify",
                        "required": false
                    },
                    {
                        "name": "session_id",
                        "description": "Optional recorded Blackbox session ID (enables session-to-test flow)",
                        "required": false
                    },
                    {
                        "name": "trace_id",
                        "description": "Optional trace ID (focuses session flow or triggers regression-from-trace flow)",
                        "required": false
                    },
                    {
                        "name": "platform",
                        "description": "Target platform: web (default), ios, or android",
                        "required": false
                    },
                    {
                        "name": "target_url",
                        "description": "Optional target application URL",
                        "required": false
                    }
                ]
            }
        ]
    })
}

pub fn get_mcp_prompt(name: &str, args: &Value) -> Result<Value, String> {
    if name != "generate_e2e_test" {
        return Err(format!("Unknown prompt: {name}"));
    }
    let session_id = match args.get("session_id") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => match crate::payload_resolver::validate_raw_session_id(s) {
            Some(valid) => Some(valid),
            None => {
                return Err(
                    "Invalid session_id: must be 1..=128 printable non-whitespace ASCII bytes without trimming"
                        .to_string(),
                )
            }
        },
        _ => return Err("Invalid session_id: must be a string".to_string()),
    };
    let trace_id = args
        .get("trace_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let goal = args
        .get("goal")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_url = args
        .get("target_url")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let platform = args
        .get("platform")
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_else(|| "web".to_string());
    if !matches!(platform.as_str(), "web" | "ios" | "android") {
        return Err(format!(
            "Invalid platform: {platform}. Expected web, ios, or android."
        ));
    }

    let mut lines = Vec::new();
    lines.push("Start with MCP skill discovery via `skills/list`, then load `ui-testing` using `skills/get` or `resources/read` for `skill://ui-testing`.".to_string());
    lines.push(format!("Target platform: `{platform}`."));
    if let Some(u) = target_url {
        lines.push(format!("Target application URL: `{u}`."));
    }
    if let Some(sid) = session_id {
        lines.push(format!(
            "Start by calling `get_session_semantic_actions` for `session_id=\"{sid}\"` to retrieve UI interaction milestones and correlated backend trace IDs."
        ));
        if let Some(tid) = trace_id {
            lines.push(format!(
                "Focus on trace `{tid}` with `get_trace` and inspect linked assertions."
            ));
        }
    } else if let Some(tid) = trace_id {
        lines.push(format!(
            "Regression-from-trace workflow: inspect `trace_id=\"{tid}\"` via `get_trace` and `logs_by_trace`, identify the offending request or UI transition, and author a reproducible test."
        ));
    } else {
        lines.push("Plain-English test workflow: use the configured E2E driver to reproduce the user journey while Blackbox captures linked frontend and backend traces.".to_string());
    }
    if let Some(g) = goal {
        lines.push(format!("Goal: {g}"));
    }
    lines.push("Assert both observable UI state and correlated backend trace spans via `search_traces` / `get_trace` before finishing.".to_string());

    Ok(json!({
        "description": "Return a concise test-authoring prompt (for a plain-English spec, recorded session, or failing trace) routed to the Softprobe ui-testing skill.",
        "messages": [
            {
                "role": "user",
                "content": {
                    "type": "text",
                    "text": lines.join("\n\n"),
                }
            }
        ]
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompts_list_and_get_cover_session_trace_and_invalid_platform() {
        let listed = mcp_prompts_list();
        let prompts = listed["prompts"].as_array().expect("prompts array");
        assert_eq!(prompts.len(), 1);
        assert_eq!(prompts[0]["name"], "generate_e2e_test");

        let rendered = get_mcp_prompt(
            "generate_e2e_test",
            &json!({
                "goal": "Verify hotel search",
                "session_id": "sess-123",
                "trace_id": "trace-456",
                "platform": "web",
                "target_url": "http://127.0.0.1:8080"
            }),
        )
        .expect("prompt should render");
        let text = rendered["messages"][0]["content"]["text"]
            .as_str()
            .expect("prompt text");
        assert!(text.contains("skills/list"));
        assert!(text.contains("skill://ui-testing"));
        assert!(text.contains("get_session_semantic_actions"));
        assert!(text.contains("sess-123"));
        assert!(text.contains("trace-456"));
        assert!(text.contains("Verify hotel search"));

        assert!(get_mcp_prompt("unknown", &json!({})).is_err());
        assert!(get_mcp_prompt("generate_e2e_test", &json!({"platform": "roku"})).is_err());
        assert!(
            get_mcp_prompt("generate_e2e_test", &json!({"session_id": " session+1 "})).is_err(),
            "padded session_id must be rejected without trimming"
        );
        assert!(get_mcp_prompt("generate_e2e_test", &json!({"session_id": 123})).is_err());
    }
}

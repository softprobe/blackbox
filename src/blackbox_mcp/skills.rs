use crate::crypto::sha256_hex;
use rust_embed::Embed;
use serde_json::{json, Value};
use std::sync::OnceLock;

#[derive(Embed)]
#[folder = "mcp-skills/"]
struct BuiltinSkills;

#[derive(Debug, Clone)]
struct SkillEntry {
    name: String,
    title: String,
    description: String,
    uri: String,
    mime_type: &'static str,
    text: String,
    sha256: String,
    size_bytes: usize,
}

static SKILLS: OnceLock<Vec<SkillEntry>> = OnceLock::new();

fn stable_skills() -> &'static [SkillEntry] {
    SKILLS.get_or_init(build_skills).as_slice()
}

fn build_skills() -> Vec<SkillEntry> {
    let mut out = Vec::new();
    out.push(load_builtin(
        "blackbox",
        "blackbox/SKILL.md",
        "Blackbox telemetry triage and trace correlation.",
    ));
    out.push(load_builtin(
        "ui-testing",
        "ui-testing/SKILL.md",
        "Session- and trace-aware E2E test authoring guidance.",
    ));
    out.push(load_builtin(
        "setup",
        "setup.md",
        "MCP-first onboarding for workspace and telemetry setup.",
    ));

    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn load_builtin(name: &str, path: &str, description: &str) -> SkillEntry {
    let Some(file) = BuiltinSkills::get(path) else {
        return skill_entry(name, name, description, String::new());
    };
    let text = String::from_utf8(file.data.into_owned()).unwrap_or_default();
    skill_entry(name, name, description, text)
}

fn skill_entry(name: &str, title: &str, description: &str, text: String) -> SkillEntry {
    let sha256 = sha256_hex(text.as_bytes());
    let size_bytes = text.len();
    SkillEntry {
        name: name.to_string(),
        title: title.to_string(),
        description: description.to_string(),
        uri: format!("skill://{name}"),
        mime_type: "text/markdown",
        text,
        sha256,
        size_bytes,
    }
}

fn skill_summary(skill: &SkillEntry) -> Value {
    json!({
        "name": skill.name,
        "title": skill.title,
        "description": skill.description,
        "uri": skill.uri,
        "mimeType": skill.mime_type,
        "manifest": {
            "sha256": skill.sha256,
            "sizeBytes": skill.size_bytes,
        }
    })
}

pub fn skills_list() -> Value {
    let skills: Vec<Value> = stable_skills().iter().map(skill_summary).collect();
    json!({ "skills": skills })
}

pub fn skills_get(params: &Value) -> Result<Value, String> {
    let key = params
        .get("name")
        .and_then(Value::as_str)
        .or_else(|| params.get("uri").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "skills/get requires name or uri".to_string())?;
    let skill = find_skill(key).ok_or_else(|| format!("Unknown skill: {key}"))?;
    Ok(json!({
        "skill": skill_summary(skill),
        "contents": [{
            "uri": skill.uri,
            "mimeType": skill.mime_type,
            "text": skill.text,
        }]
    }))
}

pub fn read_skill_resource(params: &Value) -> Result<Value, String> {
    let uri = params
        .get("uri")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "resources/read requires uri".to_string())?;
    let skill = find_skill(uri).ok_or_else(|| format!("Unknown resource: {uri}"))?;
    Ok(json!({
        "contents": [{
            "uri": skill.uri,
            "mimeType": skill.mime_type,
            "text": skill.text,
            "manifest": {
                "sha256": skill.sha256,
                "sizeBytes": skill.size_bytes,
            }
        }]
    }))
}

fn find_skill(key: &str) -> Option<&'static SkillEntry> {
    let normalized = key.strip_prefix("skill://").unwrap_or(key);
    stable_skills()
        .iter()
        .find(|s| s.name == normalized || s.uri == key)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skills_manifest_exposes_minimum_set_with_digest_and_size() {
        let list = skills_list();
        let skills = list["skills"].as_array().expect("skills array");
        for required in ["blackbox", "ui-testing", "setup"] {
            let found = skills
                .iter()
                .find(|s| s["name"] == required)
                .expect("required skill");
            assert!(found["manifest"]["sha256"]
                .as_str()
                .is_some_and(|v| !v.is_empty()));
            assert!(found["manifest"]["sizeBytes"]
                .as_u64()
                .is_some_and(|v| v > 0));
            assert_eq!(found["uri"], format!("skill://{required}"));
        }
    }

    #[test]
    fn skills_get_and_resource_read_return_payload_and_manifest() {
        let got = skills_get(&json!({ "name": "blackbox" })).expect("skills/get");
        assert_eq!(got["skill"]["name"], "blackbox");
        assert_eq!(got["contents"][0]["uri"], "skill://blackbox");
        assert!(got["contents"][0]["text"]
            .as_str()
            .is_some_and(|v| !v.is_empty()));

        let read = read_skill_resource(&json!({ "uri": "skill://blackbox" })).expect("read");
        assert_eq!(read["contents"][0]["uri"], "skill://blackbox");
        assert!(read["contents"][0]["manifest"]["sha256"]
            .as_str()
            .is_some_and(|v| !v.is_empty()));
        assert!(read["contents"][0]["manifest"]["sizeBytes"]
            .as_u64()
            .is_some_and(|v| v > 0));
    }
}

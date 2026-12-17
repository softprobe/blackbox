use crate::crypto::sha256_hex;
use rust_embed::Embed;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::OnceLock;

#[derive(Embed)]
#[folder = "mcp-skills/"]
struct BuiltinSkills;

struct SkillFile {
    uri: String,
    digest: String,
    size: usize,
    text: String,
}

struct SkillEntry {
    uri: String,
    frontmatter: Value,
    files: Vec<SkillFile>,
}

static SKILLS: OnceLock<Vec<SkillEntry>> = OnceLock::new();

fn stable_skills() -> &'static [SkillEntry] {
    SKILLS.get_or_init(build_skills).as_slice()
}

fn build_skills() -> Vec<SkillEntry> {
    let mut by_name: BTreeMap<String, BTreeMap<String, SkillFile>> = BTreeMap::new();
    for path in BuiltinSkills::iter() {
        let path = path.replace('\\', "/");
        let Some((name, relative)) = path.split_once('/') else {
            continue;
        };
        if name.is_empty() || relative.is_empty() {
            continue;
        }
        let Some(file) = BuiltinSkills::get(&path) else {
            continue;
        };
        let text = String::from_utf8(file.data.into_owned()).unwrap_or_default();
        let size = text.len();
        let digest = format!("sha256:{}", sha256_hex(text.as_bytes()));
        by_name.entry(name.to_string()).or_default().insert(
            relative.to_string(),
            SkillFile {
                uri: format!("skill://{name}/{relative}"),
                digest,
                size,
                text,
            },
        );
    }

    by_name
        .into_iter()
        .filter_map(|(name, mut files)| {
            let skill_md = files.remove("SKILL.md")?;
            let frontmatter = parse_frontmatter(&skill_md.text);
            let mut files: Vec<SkillFile> = files.into_values().collect();
            files.push(skill_md);
            files.sort_by(|a, b| a.uri.cmp(&b.uri));
            Some(SkillEntry {
                uri: format!("skill://{name}/SKILL.md"),
                frontmatter,
                files,
            })
        })
        .collect()
}

fn frontmatter_yaml(text: &str) -> Option<&str> {
    let after_open = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))?;
    let end = after_open.find("\n---")?;
    let mut after = &after_open[end + "\n---".len()..];
    if let Some(rest) = after.strip_prefix('\r') {
        after = rest;
    }
    if after.is_empty() || after.starts_with('\n') {
        Some(&after_open[..end])
    } else {
        None
    }
}

fn parse_frontmatter(text: &str) -> Value {
    let Some(yaml) = frontmatter_yaml(text) else {
        return json!({});
    };
    let Ok(parsed) = serde_yaml::from_str::<serde_yaml::Value>(yaml) else {
        return json!({});
    };
    if !parsed.is_mapping() {
        return json!({});
    }
    serde_json::to_value(parsed).unwrap_or_else(|_| json!({}))
}

fn skill_summary(skill: &SkillEntry) -> Value {
    let resources: Vec<Value> = skill
        .files
        .iter()
        .map(|file| {
            json!({
                "uri": file.uri,
                "digest": file.digest,
                "size": file.size,
            })
        })
        .collect();
    json!({
        "uri": skill.uri,
        "frontmatter": skill.frontmatter,
        "resources": resources,
    })
}

pub fn skills_list() -> Value {
    let skills: Vec<Value> = stable_skills().iter().map(skill_summary).collect();
    json!({ "skills": skills })
}

pub fn skills_get(params: &Value) -> Result<Value, String> {
    let uri = params
        .get("uri")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "skills/get requires uri".to_string())?;
    let skill = find_skill(uri).ok_or_else(|| format!("Unknown skill: {uri}"))?;
    Ok(skill_summary(skill))
}

pub fn read_skill_resource(params: &Value) -> Result<Value, String> {
    let uri = params
        .get("uri")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "resources/read requires uri".to_string())?;
    let file = find_file(uri).ok_or_else(|| format!("Unknown resource: {uri}"))?;
    Ok(json!({
        "contents": [{
            "uri": file.uri,
            "mimeType": "text/markdown",
            "text": file.text,
        }]
    }))
}

fn find_skill(uri: &str) -> Option<&'static SkillEntry> {
    stable_skills().iter().find(|skill| skill.uri == uri)
}

fn find_file(uri: &str) -> Option<&'static SkillFile> {
    stable_skills()
        .iter()
        .flat_map(|skill| skill.files.iter())
        .find(|file| file.uri == uri)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill_named<'a>(skills: &'a [Value], name: &str) -> &'a Value {
        skills
            .iter()
            .find(|skill| skill["frontmatter"]["name"] == name)
            .unwrap_or_else(|| panic!("required skill {name}"))
    }

    fn resource_uris(skill: &Value) -> Vec<&str> {
        skill["resources"]
            .as_array()
            .expect("resources")
            .iter()
            .filter_map(|resource| resource["uri"].as_str())
            .collect()
    }

    #[test]
    fn skills_list_exposes_frontmatter_and_resource_digests() {
        let list = skills_list();
        let skills = list["skills"].as_array().expect("skills array");
        for required in ["blackbox", "ui-testing", "setup"] {
            let found = skill_named(skills, required);
            let skill_uri = format!("skill://{required}/SKILL.md");
            assert_eq!(found["uri"], skill_uri);
            assert!(found["frontmatter"]["description"]
                .as_str()
                .is_some_and(|description| !description.is_empty()));
            let skill_md = found["resources"]
                .as_array()
                .expect("resources")
                .iter()
                .find(|resource| resource["uri"] == skill_uri)
                .expect("SKILL.md resource");
            assert!(skill_md["digest"].as_str().is_some_and(|digest| digest
                .starts_with("sha256:")
                && digest.len() > "sha256:".len()));
            assert!(skill_md["size"].as_u64().is_some_and(|size| size > 0));
            assert!(skill_md.get("text").is_none());
        }

        let blackbox = skill_named(skills, "blackbox");
        let uris = resource_uris(blackbox);
        assert!(uris.contains(&"skill://blackbox/references/mcp-tools.md"));
        assert!(uris.contains(&"skill://blackbox/references/trajectory-capture.md"));

        let ui_testing = skill_named(skills, "ui-testing");
        assert!(
            resource_uris(ui_testing).contains(&"skill://ui-testing/references/test-authoring.md")
        );
    }

    #[test]
    fn skills_get_by_uri_and_resource_read_returns_markdown_body() {
        let uri = "skill://blackbox/SKILL.md";
        let got = skills_get(&json!({ "uri": uri })).expect("skills/get");
        assert_eq!(got["uri"], uri);
        assert_eq!(got["frontmatter"]["name"], "blackbox");
        assert!(got.get("contents").is_none());
        assert!(got["resources"]
            .as_array()
            .expect("resources")
            .iter()
            .all(|resource| resource.get("text").is_none()));

        let read = read_skill_resource(&json!({ "uri": uri })).expect("read");
        assert_eq!(read["contents"][0]["uri"], uri);
        assert_eq!(read["contents"][0]["mimeType"], "text/markdown");
        assert!(read["contents"][0]["text"]
            .as_str()
            .is_some_and(|text| text.contains("# Softprobe Blackbox")));
        assert!(read["contents"][0].get("manifest").is_none());
        assert!(read.get("manifest").is_none());

        let reference = "skill://blackbox/references/mcp-tools.md";
        let reference_read =
            read_skill_resource(&json!({ "uri": reference })).expect("read reference");
        assert_eq!(reference_read["contents"][0]["uri"], reference);
        assert_eq!(reference_read["contents"][0]["mimeType"], "text/markdown");
        assert!(reference_read["contents"][0]["text"]
            .as_str()
            .is_some_and(|text| text.contains("# Blackbox MCP tool reference")));
        assert!(reference_read["contents"][0].get("manifest").is_none());
    }
}

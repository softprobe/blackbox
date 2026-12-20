use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=Cargo.toml");
    println!("cargo:rerun-if-changed=Cargo.lock");
    println!("cargo:rerun-if-changed=config/softprobe-promotion.yaml");

    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string()));
    let cargo_toml_path = manifest_dir.join("Cargo.toml");
    let cargo_lock_path = manifest_dir.join("Cargo.lock");

    // Derive the embedded `thelake` SHA strictly from the dependency source declared in Cargo.toml:
    // - When `softprobe_runtime` uses a `path = "..."` dependency, resolve `git rev-parse HEAD`
    //   at that exact path and watch BOTH the worktree git dir HEAD AND the common git dir ref/packed-refs.
    // - When `softprobe_runtime` uses a `git = "..."` dependency (no `path`), read ONLY `Cargo.lock`
    //   and NEVER fall back to an unrelated adjacent local directory.
    let sha = match parse_softprobe_runtime_path_dep(&cargo_toml_path) {
        Some(rel_or_abs_path) => {
            let dep_dir = if rel_or_abs_path.is_absolute() {
                rel_or_abs_path
            } else {
                manifest_dir.join(rel_or_abs_path)
            };
            resolve_local_thelake_sha(&dep_dir).unwrap_or_else(|| "unknown".to_string())
        }
        None => resolve_cargo_lock_thelake_sha(&cargo_lock_path)
            .unwrap_or_else(|| "unknown".to_string()),
    };

    println!("cargo:rustc-env=SOFTPROBE_EMBEDDED_THELAKE_SHA={sha}");
}

fn parse_softprobe_runtime_path_dep(cargo_toml_path: &Path) -> Option<PathBuf> {
    let raw = fs::read_to_string(cargo_toml_path).ok()?;
    let mut section = String::new();
    for line in raw.lines() {
        let uncommented = line.split('#').next().unwrap_or("").trim();
        if uncommented.is_empty() {
            continue;
        }
        if uncommented.starts_with('[') && uncommented.ends_with(']') {
            section = uncommented[1..uncommented.len() - 1].trim().to_string();
            continue;
        }
        if section == "dependencies" && uncommented.starts_with("softprobe_runtime") {
            let Some(rest) = uncommented
                .strip_prefix("softprobe_runtime")
                .map(str::trim)
                .filter(|r| r.starts_with('='))
            else {
                continue;
            };
            if let Some(path) = extract_quoted_field(rest, "path") {
                return Some(PathBuf::from(path));
            }
            return None;
        }
        if section == "dependencies.softprobe_runtime" {
            if let Some(path) = extract_quoted_field(uncommented, "path") {
                return Some(PathBuf::from(path));
            }
        }
    }
    None
}

fn extract_quoted_field(line: &str, key: &str) -> Option<String> {
    let bytes = line.as_bytes();
    let key_bytes = key.as_bytes();
    let mut i = 0;
    while i + key_bytes.len() <= bytes.len() {
        if &bytes[i..i + key_bytes.len()] == key_bytes {
            let prev_ok = i == 0 || matches!(bytes[i - 1], b' ' | b'\t' | b'{' | b',');
            if prev_ok {
                let mut j = i + key_bytes.len();
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'=' {
                    j += 1;
                    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                        let quote = bytes[j];
                        j += 1;
                        let start = j;
                        while j < bytes.len() && bytes[j] != quote {
                            j += 1;
                        }
                        if j < bytes.len() && j > start {
                            return Some(line[start..j].trim().to_string());
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
}

fn git_stdout(repo_dir: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .args(args)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?.trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn resolve_git_path(repo_dir: &Path, raw: &str) -> PathBuf {
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        path
    } else {
        repo_dir.join(path)
    }
}

fn resolve_local_thelake_sha(thelake_dir: &Path) -> Option<String> {
    if !thelake_dir.is_dir() {
        return None;
    }

    // Properly handle both standard clones and linked Git worktrees:
    // - `git-dir` holds the worktree-specific `HEAD`
    // - `git-common-dir` holds `refs/heads/*` and `packed-refs`!
    let git_dir = git_stdout(thelake_dir, &["rev-parse", "--git-dir"])
        .map(|s| resolve_git_path(thelake_dir, &s));
    let common_dir = git_stdout(thelake_dir, &["rev-parse", "--git-common-dir"])
        .map(|s| resolve_git_path(thelake_dir, &s))
        .or_else(|| git_dir.clone());

    if let Some(ref gd) = git_dir {
        let head_path = gd.join("HEAD");
        if head_path.exists() {
            println!("cargo:rerun-if-changed={}", head_path.display());
        }
        if let Ok(head_contents) = fs::read_to_string(&head_path) {
            if let Some(ref_name) = head_contents.trim().strip_prefix("ref: ") {
                let ref_rel = ref_name.trim();
                let mut watched = false;
                if let Some(ref cd) = common_dir {
                    let common_ref = cd.join(ref_rel);
                    if common_ref.is_file() {
                        println!("cargo:rerun-if-changed={}", common_ref.display());
                        watched = true;
                    }
                    let common_packed = cd.join("packed-refs");
                    if common_packed.is_file() {
                        println!("cargo:rerun-if-changed={}", common_packed.display());
                    }
                }
                let local_ref = gd.join(ref_rel);
                if local_ref.is_file() && common_dir.as_ref() != Some(gd) {
                    println!("cargo:rerun-if-changed={}", local_ref.display());
                    watched = true;
                }
                if !watched {
                    if let Some(ref cd) = common_dir {
                        // Watch the ref's parent directory (or loose ref path) so creating the ref invalidates too.
                        let common_ref = cd.join(ref_rel);
                        println!("cargo:rerun-if-changed={}", common_ref.display());
                    }
                }
            }
        }
    }

    let sha = git_stdout(thelake_dir, &["rev-parse", "HEAD"])?;
    is_full_git_sha(&sha).then_some(sha)
}

fn resolve_cargo_lock_thelake_sha(lock_path: &Path) -> Option<String> {
    let content = fs::read_to_string(lock_path).ok()?;
    let mut in_thelake = false;
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed == "[[package]]" {
            in_thelake = false;
            continue;
        }
        if trimmed == "name = \"thelake\"" {
            in_thelake = true;
            continue;
        }
        if in_thelake && trimmed.starts_with("source = ") {
            if let Some(hash_idx) = trimmed.rfind('#') {
                let candidate = trimmed[hash_idx + 1..].trim_end_matches('"').trim();
                if is_full_git_sha(candidate) {
                    return Some(candidate.to_string());
                }
            }
        }
    }
    None
}

fn is_full_git_sha(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

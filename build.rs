use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=Cargo.toml");
    println!("cargo:rerun-if-changed=Cargo.lock");
    println!("cargo:rerun-if-changed=config/softprobe-promotion.yaml");

    let manifest_dir =
        PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap_or_else(|_| ".".to_string()));
    let local_thelake = manifest_dir.join("../wt-v1-thelake");
    let sha = resolve_local_thelake_sha(&local_thelake)
        .or_else(|| resolve_cargo_lock_thelake_sha(&manifest_dir.join("Cargo.lock")))
        .unwrap_or_else(|| "unknown".to_string());

    println!("cargo:rustc-env=SOFTPROBE_EMBEDDED_THELAKE_SHA={sha}");
}

fn resolve_local_thelake_sha(thelake_dir: &Path) -> Option<String> {
    if !thelake_dir.is_dir() {
        return None;
    }
    if let Some(git_dir) = resolve_git_dir(thelake_dir) {
        let head_path = git_dir.join("HEAD");
        println!("cargo:rerun-if-changed={}", head_path.display());
        if let Ok(head_contents) = fs::read_to_string(&head_path) {
            if let Some(ref_name) = head_contents.trim().strip_prefix("ref: ") {
                let ref_path = git_dir.join(ref_name.trim());
                if ref_path.is_file() {
                    println!("cargo:rerun-if-changed={}", ref_path.display());
                } else {
                    let packed_refs = git_dir.join("packed-refs");
                    if packed_refs.is_file() {
                        println!("cargo:rerun-if-changed={}", packed_refs.display());
                    }
                }
            }
        }
    }

    let output = Command::new("git")
        .arg("-C")
        .arg(thelake_dir)
        .args(["rev-parse", "HEAD"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let sha = String::from_utf8(output.stdout).ok()?.trim().to_string();
    if is_full_git_sha(&sha) {
        Some(sha)
    } else {
        None
    }
}

fn resolve_git_dir(repo_dir: &Path) -> Option<PathBuf> {
    let dot_git = repo_dir.join(".git");
    if dot_git.is_dir() {
        return Some(dot_git);
    }
    if dot_git.is_file() {
        let raw = fs::read_to_string(&dot_git).ok()?;
        let rest = raw.trim().strip_prefix("gitdir:")?.trim();
        let path = PathBuf::from(rest);
        return Some(if path.is_absolute() {
            path
        } else {
            repo_dir.join(path)
        });
    }
    None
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

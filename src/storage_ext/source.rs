use super::*;
use crate::crypto::sha256_hex;
use crate::sql;
use anyhow::{bail, ensure, Context, Result};
use flate2::read::GzDecoder;
use sqlx::PgConnection;
use std::collections::BTreeSet;
use std::io::Read;

const MIB: usize = 1 << 20;
const MAX_MANIFEST: usize = 15 * MIB;

pub(super) enum Upload {
    Manifest,
    Classes,
    Texts,
    Seal,
}

struct Manifest {
    version: String,
    classes: BTreeSet<String>,
    texts: BTreeSet<String>,
    complete: bool,
    files: Value,
}

fn inflate(bytes: &[u8], max: usize) -> Result<Vec<u8>> {
    let mut decoded = Vec::new();
    GzDecoder::new(bytes)
        .take((max + 1) as u64)
        .read_to_end(&mut decoded)?;
    ensure!(decoded.len() <= max, "oversized upload");
    Ok(decoded)
}

fn digest(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn relative(s: &str) -> bool {
    !s.contains(['\\', '\0']) && s.split('/').all(|p| !matches!(p, "" | "." | ".."))
}

fn excluded_paths(settings: &Value) -> Result<regex::RegexSet> {
    let Some(raw) = settings
        .pointer("/configPolicy/digestOnly")
        .or_else(|| settings.pointer("/config/digestOnly"))
    else {
        return Ok(regex::RegexSet::empty());
    };
    let list = raw.as_array().context("invalid exclusion list")?;
    ensure!(list.len() <= 32, "too many exclusions");
    let mut patterns = Vec::new();
    for item in list {
        let glob = item
            .as_str()
            .context("invalid exclusion")?
            .trim()
            .trim_start_matches('/');
        ensure!(!glob.is_empty() && glob.len() <= 200, "invalid exclusion");
        let mut pattern = String::from("(?i)^");
        if !glob.contains('/') {
            pattern.push_str("(?:.*/)?");
        }
        let mut chars = glob.chars().peekable();
        while let Some(ch) = chars.next() {
            match ch {
                '*' if chars.next_if_eq(&'*').is_some() => {
                    if chars.next_if_eq(&'/').is_some() {
                        pattern.push_str("(?:.*/)?");
                    } else {
                        pattern.push_str(".*");
                    }
                }
                '*' => pattern.push_str("[^/]*"),
                '?' => pattern.push_str("[^/]"),
                _ => pattern.push_str(&regex::escape(&ch.to_string())),
            }
        }
        pattern.push('$');
        patterns.push(pattern);
    }
    Ok(regex::RegexSet::new(patterns)?)
}

fn parse_manifest(bytes: &[u8], excluded: &regex::RegexSet) -> Result<Manifest> {
    ensure!(bytes.len() <= MAX_MANIFEST, "oversized manifest");
    if !bytes.starts_with(&[0x1f, 0x8b]) {
        let value: Value = serde_json::from_slice(bytes)?;
        let version = value["codeVersion"]
            .as_str()
            .context("missing codeVersion")?;
        let files = value["files"].as_object().context("missing files")?;
        ensure!(
            !version.trim().is_empty() && files.iter().all(|(k, v)| relative(k) && v.is_string()),
            "invalid inline manifest"
        );
        return Ok(Manifest {
            version: version.to_owned(),
            classes: Default::default(),
            texts: Default::default(),
            complete: true,
            files: value["files"].clone(),
        });
    }
    let raw = inflate(bytes, 256 * MIB)?;
    let text = std::str::from_utf8(&raw)?;
    let mut lines = text.lines();
    ensure!(lines.next() == Some("#code/1"), "unsupported manifest");
    let mut classes = Vec::new();
    let mut resources = Vec::new();
    let mut gaps = Vec::new();
    let mut ignored = BTreeSet::new();
    let mut text_paths = BTreeSet::new();
    let mut libraries = BTreeSet::new();
    for (i, line) in lines.enumerate() {
        ensure!(i < 1_000_000, "too many manifest lines");
        if line.starts_with('#') || line.is_empty() {
            continue;
        }
        let fields: Vec<_> = line.splitn(6, '\t').collect();
        match fields.as_slice() {
            [kind @ ("C" | "R"), container, entry, size, sha] => {
                ensure!(
                    relative(container) && relative(entry) && digest(sha),
                    "invalid entry"
                );
                let size = size.parse::<u64>()?;
                if *kind == "C" {
                    ensure!(entry.ends_with(".class"), "invalid class");
                    classes.push((*container, *entry, size, *sha));
                } else {
                    resources.push((*container, *entry, size, *sha));
                }
            }
            ["X", "class", _, _] => gaps.push(line),
            ["X", "class-content", _, name] => {
                ignored.insert(*name);
            }
            ["X", "resource-content", "text", name] => {
                text_paths.insert(*name);
            }
            ["X", "container-content", "third-party", name] => {
                libraries.insert(*name);
            }
            ["X", _, _, _] => {}
            ["J", container, _] if relative(container) => {}
            _ => bail!("malformed manifest"),
        }
    }
    classes.sort_by_key(|(c, e, _, _)| (*c, *e));
    let mut class_lines = String::new();
    let mut wanted = BTreeSet::new();
    for (c, e, size, hash) in classes {
        class_lines.push_str(&format!("{c}\t{e}\t{size}\t{hash}\n"));
        if !ignored.contains(format!("{c}!{e}").as_str()) && !libraries.contains(c) {
            wanted.insert(hash.to_owned());
        }
    }
    let mut version = format!("classes {}\n", sha256_hex(class_lines.as_bytes()));
    let mut texts = BTreeSet::new();
    let mut lines = Vec::new();
    for (c, e, size, hash) in resources {
        lines.push(format!("R\t{c}\t{e}\t{size}\t{hash}"));
        if c.starts_with("(config)/")
            && !excluded.is_match(e)
            && text_paths.contains(format!("{c}!{e}").as_str())
        {
            texts.insert(hash.to_owned());
        }
    }
    lines.sort();
    gaps.sort();
    for line in lines.iter().map(String::as_str).chain(gaps.iter().copied()) {
        version.push_str(line);
        version.push('\n');
    }
    Ok(Manifest {
        version: sha256_hex(version.as_bytes()),
        classes: wanted,
        texts,
        complete: gaps.is_empty(),
        files: json!({}),
    })
}

fn parse_batch(bytes: &[u8], text: bool) -> Result<Vec<(String, Vec<u8>)>> {
    ensure!(
        bytes.len() <= if text { 16 * MIB } else { 8 * MIB },
        "oversized batch"
    );
    let raw = inflate(bytes, 64 * MIB)?;
    let mut buf = raw.as_slice();
    let mut result = Vec::new();
    loop {
        let mut header = [0; 2];
        buf.read_exact(&mut header)?;
        let len = u16::from_be_bytes(header);
        if len == 0 {
            ensure!(buf.is_empty(), "trailing bytes");
            break;
        }
        ensure!(len == 64, "invalid digest");
        let sha = std::str::from_utf8(buf.split_off(..64).context("truncated digest")?)?;
        let mut size = [0; 4];
        buf.read_exact(&mut size)?;
        let size = u32::from_be_bytes(size) as usize;
        ensure!(
            size <= if text { 12 * MIB } else { 8 * MIB },
            "oversized item"
        );
        let data = buf.split_off(..size).context("truncated item")?;
        ensure!(sha256_hex(data) == sha, "digest mismatch");
        if text {
            std::str::from_utf8(data)?;
        } else {
            ensure!(data.starts_with(&[0xca, 0xfe, 0xba, 0xbe]), "invalid class");
        }
        result.push((sha.to_owned(), data.to_vec()));
    }
    Ok(result)
}

struct Store<'a> {
    db: &'a mut PgConnection,
    ws: Uuid,
    app: &'a str,
    excluded: regex::RegexSet,
}

impl Store<'_> {
    async fn assemble(&mut self, q: &CodeQuery, data: &[u8]) -> Result<Option<Vec<u8>>> {
        let (id, idx, total, sha) = match (&q.upload_id, q.part_index, q.part_total, &q.sha256) {
            (None, None, None, None) => return Ok(Some(data.to_vec())),
            (Some(id), Some(idx), Some(total), Some(sha)) => (id, idx, total, sha),
            _ => bail!("incomplete chunk metadata"),
        };
        ensure!(
            !id.is_empty()
                && id.len() <= 128
                && (1..=1024).contains(&total)
                && (0..total).contains(&idx)
                && digest(sha)
                && !data.is_empty()
                && data.len() <= 2 * MIB,
            "invalid chunk"
        );
        sqlx::query(sql::DELETE_EXPIRED_CODE_MANIFEST_PARTS)
            .bind(self.ws)
            .bind(self.app)
            .execute(&mut *self.db)
            .await?;
        let count: i64 = sqlx::query_scalar(sql::COUNT_ACTIVE_CODE_UPLOADS)
            .bind(self.ws)
            .bind(self.app)
            .bind(id)
            .fetch_one(&mut *self.db)
            .await?;
        ensure!(count < 16, "too many active uploads");
        let saved = sqlx::query(sql::INSERT_CODE_MANIFEST_PART)
            .bind(self.ws)
            .bind(self.app)
            .bind(id)
            .bind(idx)
            .bind(total)
            .bind(sha)
            .bind(data)
            .execute(&mut *self.db)
            .await?;
        ensure!(saved.rows_affected() == 1, "conflicting chunk");
        let (parts, size, consistent): (i64, i64, bool) =
            sqlx::query_as(sql::GET_CODE_MANIFEST_PART_STATS)
                .bind(self.ws)
                .bind(self.app)
                .bind(id)
                .bind(total)
                .bind(sha)
                .fetch_one(&mut *self.db)
                .await?;
        ensure!(
            consistent && size <= MAX_MANIFEST as i64,
            "invalid assembly"
        );
        if parts != total as i64 {
            return Ok(None);
        }
        let bytes: Vec<u8> = sqlx::query_scalar(sql::ASSEMBLE_CODE_MANIFEST)
            .bind(self.ws)
            .bind(self.app)
            .bind(id)
            .fetch_one(&mut *self.db)
            .await?;
        ensure!(sha256_hex(&bytes) == *sha, "manifest digest mismatch");
        Ok(Some(bytes))
    }

    async fn missing(&mut self, version: &str) -> Result<Vec<String>> {
        Ok(sqlx::query_scalar(sql::LIST_MISSING_CODE_HASHES)
            .bind(self.ws)
            .bind(self.app)
            .bind(version)
            .fetch_all(&mut *self.db)
            .await?)
    }

    async fn save(&mut self, version: &str, payload: &Value) -> Result<()> {
        sqlx::query(sql::UPSERT_CONTROL_CONFIG)
            .bind(self.ws)
            .bind(format!("code_ver:{}:{version}", self.app))
            .bind("code_version")
            .bind(self.app)
            .bind(version)
            .bind(payload)
            .execute(&mut *self.db)
            .await?;
        Ok(())
    }

    async fn manifest(&mut self, q: &CodeQuery, body: &[u8], content_off: bool) -> Result<Value> {
        let Some(bytes) = self.assemble(q, body).await? else {
            return Ok(
                json!({"state":"PART_RECEIVED","partIndex":q.part_index,"partTotal":q.part_total}),
            );
        };
        let manifest = parse_manifest(&bytes, &self.excluded)?;
        let version = &manifest.version;
        let current: Option<Value> = sqlx::query_scalar(sql::GET_CODE_VERSION_METADATA)
            .bind(self.ws)
            .bind(format!("code_ver:{}:{version}", self.app))
            .bind(self.app)
            .fetch_optional(&mut *self.db)
            .await?;
        let seen: BTreeSet<&str> = current
            .iter()
            .flat_map(|v| v["seenOn"].as_array())
            .flatten()
            .filter_map(Value::as_str)
            .chain(q.seen_on.as_deref())
            .collect();
        sqlx::query(sql::UPSERT_CODE_MANIFEST)
            .bind(self.ws)
            .bind(self.app)
            .bind(version)
            .bind(&bytes)
            .bind(manifest.classes.into_iter().collect::<Vec<_>>())
            .bind(manifest.texts.into_iter().collect::<Vec<_>>())
            .execute(&mut *self.db)
            .await?;
        let mut missing = self.missing(version).await?;
        let sealed = missing.is_empty();
        let state = if sealed { "SEALED" } else { "UPLOADING" };
        let metadata = json!({
            "appId":self.app, "codeVersion":version, "state":state,
            "missing":missing.len(), "complete":manifest.complete && missing.is_empty(),
            "manifestComplete":manifest.complete, "seenOn":seen,
            "files":manifest.files, "updatedAt":Utc::now()
        });
        self.save(version, &metadata).await?;
        if content_off {
            missing.clear();
        }
        for hash in &mut missing {
            hash.truncate(16);
        }
        Ok(json!({"codeVersion":version,"state":state,"missing":missing,"contentOff":content_off}))
    }

    async fn batch(&mut self, body: &[u8], text_version: Option<&str>) -> Result<Value> {
        let items = parse_batch(body, text_version.is_some())?;
        if let Some(version) = text_version {
            if !self.excluded.is_empty() {
                let raw: Vec<u8> = sqlx::query_scalar(sql::GET_CODE_MANIFEST)
                    .bind(self.ws)
                    .bind(self.app)
                    .bind(version)
                    .fetch_optional(&mut *self.db)
                    .await?
                    .context("unknown version")?;
                let declared = parse_manifest(&raw, &self.excluded)?.texts;
                ensure!(
                    items.iter().all(|(sha, _)| declared.contains(sha)),
                    "excluded text"
                );
            }
        }
        let mut stored = 0;
        for (sha, data) in items {
            let expected: bool = sqlx::query_scalar(sql::IS_CODE_CONTENT_REQUESTED)
                .bind(self.ws)
                .bind(self.app)
                .bind(text_version)
                .bind(&sha)
                .fetch_one(&mut *self.db)
                .await?;
            ensure!(expected, "unrequested content");
            stored += sqlx::query(sql::INSERT_CODE_CONTENT)
                .bind(self.ws)
                .bind(self.app)
                .bind(sha)
                .bind(data)
                .execute(&mut *self.db)
                .await?
                .rows_affected();
        }
        Ok(json!({"stored":stored}))
    }

    async fn seal(&mut self, version: &str, finished: bool) -> Result<Value> {
        let mut payload: Value = sqlx::query_scalar(sql::GET_CODE_VERSION_TO_SEAL)
            .bind(self.ws)
            .bind(self.app)
            .bind(version)
            .fetch_optional(&mut *self.db)
            .await?
            .context("unknown version")?;
        let missing = self.missing(version).await?.len();
        let state = if missing == 0 {
            "SEALED"
        } else if finished {
            "INCOMPLETE"
        } else {
            "UPLOADING"
        };
        payload["state"] = json!(state);
        payload["missing"] = json!(missing);
        payload["complete"] = json!(missing == 0 && payload["manifestComplete"] == true);
        self.save(version, &payload).await?;
        Ok(json!({"codeVersion":version,"state":state,"missing":missing}))
    }
}

async fn save_upload(
    repo: &crate::repo::ArexRepository,
    ws: Uuid,
    q: &CodeQuery,
    upload: Upload,
    body: &[u8],
) -> Result<Value> {
    let service = ServiceName::parse(q.app_id.as_deref().unwrap_or_default())?;
    let app = service.as_str();
    let mut tx = repo.pool().begin().await?;
    sqlx::query(sql::LOCK_CODE_UPLOAD)
        .bind(ws)
        .bind(app)
        .execute(&mut *tx)
        .await?;
    let settings: Value = sqlx::query_scalar(sql::GET_CODE_SETTINGS)
        .bind(ws)
        .bind(format!("code_settings:{app}"))
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or_default();
    let paused = settings["contentEnabled"] == false;
    if settings["versionEnabled"] == false
        || (paused && matches!(upload, Upload::Classes | Upload::Texts))
    {
        return Ok(json!({"state":"OFF"}));
    }
    let mut store = Store {
        db: &mut tx,
        ws,
        app,
        excluded: excluded_paths(&settings)?,
    };
    let version = || q.code_version.as_deref().context("missing codeVersion");
    let result = match upload {
        Upload::Manifest => store.manifest(q, body, paused).await?,
        Upload::Classes => store.batch(body, None).await?,
        Upload::Texts => store.batch(body, Some(version()?)).await?,
        Upload::Seal => store.seal(version()?, q.finished.unwrap_or(false)).await?,
    };
    tx.commit().await?;
    Ok(result)
}

pub(super) async fn handle(
    state: ArexState,
    auth: ReplayCaller,
    q: CodeQuery,
    upload: Upload,
    body: &[u8],
) -> Response {
    let repo = match state.repo_or_envelope() {
        Ok(r) => r,
        Err(resp) => return *resp,
    };
    match save_upload(repo, auth.workspace_id.as_uuid(), &q, upload, body).await {
        Ok(saved) => envelope_ok(saved),
        Err(err) if err.is::<sqlx::Error>() => {
            envelope_err(RESPONSE_CODE_EXCEPTION, "source storage failure")
        }
        Err(_) => envelope_err(RESPONSE_CODE_PARAM_INVALID, "invalid source upload"),
    }
}

pub(super) async fn delete_app(
    repo: &crate::repo::ArexRepository,
    ws: Uuid,
    app: &str,
) -> Result<u64> {
    let mut tx = repo.pool().begin().await?;
    sqlx::query(sql::LOCK_CODE_UPLOAD)
        .bind(ws)
        .bind(app)
        .execute(&mut *tx)
        .await?;
    for statement in [
        sql::DELETE_CODE_MANIFEST_PART,
        sql::DELETE_CODE_CONTENT,
        sql::DELETE_CODE_MANIFEST,
    ] {
        sqlx::query(statement)
            .bind(ws)
            .bind(app)
            .execute(&mut *tx)
            .await?;
    }
    let rows = sqlx::query(sql::DELETE_CODE_VERSIONS)
        .bind(ws)
        .bind(app)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(rows.rows_affected())
}

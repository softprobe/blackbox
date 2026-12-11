use anyhow::{bail, Context, Result};
use sqlx::postgres::{PgConnectOptions, PgSslMode};
use std::str::FromStr;

/// Validate a PostgreSQL schema identifier before interpolating into `search_path` DDL.
pub fn validate_pg_schema_ident(raw: &str) -> Result<String> {
    let ident = raw.trim();
    if ident.is_empty() || ident.len() > 63 {
        bail!("invalid PostgreSQL schema identifier length");
    }
    let mut chars = ident.chars();
    let Some(first) = chars.next() else {
        bail!("empty PostgreSQL schema identifier");
    };
    if !(first.is_ascii_lowercase() || first == '_') {
        bail!("PostgreSQL schema identifier must start with [a-z_]: {ident}");
    }
    if !chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_') {
        bail!("PostgreSQL schema identifier must match [a-z0-9_]: {ident}");
    }
    Ok(ident.to_string())
}

/// Parse either a `postgres://` URL or `thelake`'s libpq KV string (`host=... port=... dbname=...`).
pub fn parse_pg_connect_options(dsn: &str) -> Result<PgConnectOptions> {
    let trimmed = dsn.trim();
    if trimmed.is_empty() {
        bail!("empty PostgreSQL connection string");
    }
    if trimmed.starts_with("postgres://") || trimmed.starts_with("postgresql://") {
        return PgConnectOptions::from_str(trimmed)
            .context("parse PostgreSQL URL connection options");
    }

    let mut opts = PgConnectOptions::new();
    for token in split_kv_tokens(trimmed)? {
        let Some((key, value)) = token.split_once('=') else {
            bail!("invalid PostgreSQL connection token: {token}");
        };
        let key = key.trim();
        let value = unquote_kv_value(value.trim());
        opts = match key {
            "host" | "hostaddr" => opts.host(&value),
            "port" => {
                let port: u16 = value.parse().context("invalid PostgreSQL port")?;
                opts.port(port)
            }
            "user" => opts.username(&value),
            "password" => opts.password(&value),
            "dbname" => opts.database(&value),
            "sslmode" => {
                let mode = match value.as_str() {
                    "disable" => PgSslMode::Disable,
                    "allow" => PgSslMode::Allow,
                    "prefer" => PgSslMode::Prefer,
                    "require" => PgSslMode::Require,
                    "verify-ca" => PgSslMode::VerifyCa,
                    "verify-full" => PgSslMode::VerifyFull,
                    other => bail!("unsupported PostgreSQL sslmode: {other}"),
                };
                opts.ssl_mode(mode)
            }
            "application_name" => opts.application_name(&value),
            _ => opts,
        };
    }
    Ok(opts)
}

fn split_kv_tokens(input: &str) -> Result<Vec<String>> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\'' {
            in_quotes = !in_quotes;
            current.push(ch);
            continue;
        }
        if ch == '\\' && in_quotes {
            if let Some(escaped) = chars.next() {
                current.push(escaped);
            }
            continue;
        }
        if ch.is_whitespace() && !in_quotes {
            if !current.is_empty() {
                tokens.push(std::mem::take(&mut current));
            }
            continue;
        }
        current.push(ch);
    }
    if in_quotes {
        bail!("unterminated quote in PostgreSQL connection string");
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    Ok(tokens)
}

fn unquote_kv_value(raw: &str) -> String {
    if raw.len() >= 2 && raw.starts_with('\'') && raw.ends_with('\'') {
        raw[1..raw.len() - 1].to_string()
    } else {
        raw.to_string()
    }
}

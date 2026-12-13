use anyhow::{anyhow, bail, Result};
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use dashmap::DashMap;
use rand::RngCore;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::signature::{UnparsedPublicKey, ECDSA_P256_SHA256_FIXED, RSA_PKCS1_2048_8192_SHA256};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const DEV_ASSERTION_SECRET: &str = "sp-llm-dev-fixture-assertion";

pub fn is_workspace_uuid(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.len() != 36 {
        return false;
    }
    uuid::Uuid::parse_str(trimmed).is_ok()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct JwtHeader {
    pub alg: String,
    #[serde(default)]
    pub typ: Option<String>,
    #[serde(default)]
    pub kid: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum JwtAudience {
    One(String),
    Many(Vec<String>),
}

impl JwtAudience {
    pub fn contains(&self, expected: &str) -> bool {
        match self {
            JwtAudience::One(s) => s == expected,
            JwtAudience::Many(items) => items.iter().any(|s| s == expected),
        }
    }
}

pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hasher.finalize().into()
}

pub fn sha256_hex(data: &[u8]) -> String {
    hex::encode(sha256_bytes(data))
}

pub fn pkce_s256_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(sha256_bytes(verifier.as_bytes()))
}

pub fn hmac_sha256_verify_hex(secret: &str, data: &[u8], expected_hex: &str) -> bool {
    let normalized = expected_hex.trim();
    let hex_part = normalized.strip_prefix("sha256=").unwrap_or(normalized);
    let Ok(sig_bytes) = hex::decode(hex_part) else {
        return false;
    };
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    ring::hmac::verify(&key, data, &sig_bytes).is_ok()
}

pub fn mint_spk_ingestion_key() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("spk_{}", hex::encode(bytes))
}

pub fn spk_key_prefix(raw_key: &str) -> String {
    raw_key.chars().take(12).collect()
}

pub fn random_urlsafe_token(byte_len: usize) -> String {
    let mut buf = vec![0u8; byte_len];
    rand::thread_rng().fill_bytes(&mut buf);
    URL_SAFE_NO_PAD.encode(buf)
}

/// WebCrypto AES-256-GCM compatible helper matching Explorer's `slackCrypto.ts` (`v1:<b64url(iv)>:<b64url(ct||tag)>`).
pub fn encrypt_v1_aes_gcm(plaintext: &str, secret: &str) -> Result<String> {
    let key_bytes = sha256_bytes(secret.as_bytes());
    let (iv, sealed) = aes_256_gcm_seal(&key_bytes, plaintext.as_bytes())?;
    Ok(format!(
        "v1:{}:{}",
        URL_SAFE_NO_PAD.encode(iv),
        URL_SAFE_NO_PAD.encode(sealed)
    ))
}

/// Read the native v1 format and Explorer's legacy base64-packed WebCrypto format.
pub fn decrypt_v1_aes_gcm(ciphertext: &str, secret: &str) -> Result<String> {
    let key_bytes = sha256_bytes(secret.as_bytes());
    let plain = match ciphertext.strip_prefix("v1:") {
        Some(payload) => {
            let (iv, body) = payload
                .split_once(':')
                .ok_or_else(|| anyhow!("invalid v1 ciphertext format"))?;
            aes_256_gcm_open(
                &key_bytes,
                &decode_base64_any(iv)?,
                &decode_base64_any(body)?,
            )?
        }
        None => {
            let packed = STANDARD
                .decode(ciphertext)
                .map_err(|_| anyhow!("invalid legacy ciphertext format"))?;
            if packed.len() < NONCE_LEN + AES_256_GCM.tag_len() {
                bail!("legacy ciphertext too short");
            }
            let (iv, body) = packed.split_at(NONCE_LEN);
            aes_256_gcm_open(&key_bytes, iv, body)?
        }
    };
    String::from_utf8(plain).map_err(|e| anyhow!("invalid UTF-8 plaintext: {e}"))
}

/// WebCrypto AES-256-GCM compatible helper matching Explorer's `oauthCrypto.ts` (`sp1.<b64url(iv12 || ct || tag16)>`).
pub fn encrypt_sp1_aes_gcm(plaintext: &str, secret: &str) -> Result<String> {
    let derived = format!("softprobe-mcp-oauth-code-v1:{secret}");
    let key_bytes = sha256_bytes(derived.as_bytes());
    let (iv, sealed) = aes_256_gcm_seal(&key_bytes, plaintext.as_bytes())?;
    let mut packed = Vec::with_capacity(NONCE_LEN + sealed.len());
    packed.extend_from_slice(&iv);
    packed.extend_from_slice(&sealed);
    Ok(format!("sp1.{}", URL_SAFE_NO_PAD.encode(packed)))
}

pub fn decrypt_sp1_aes_gcm(ciphertext: &str, secret: &str) -> Result<String> {
    let rest = ciphertext
        .strip_prefix("sp1.")
        .ok_or_else(|| anyhow!("invalid sp1 ciphertext prefix"))?;
    let packed = decode_base64_any(rest)?;
    if packed.len() <= NONCE_LEN + 16 {
        bail!("sp1 ciphertext too short");
    }
    let (iv, sealed) = packed.split_at(NONCE_LEN);
    let derived = format!("softprobe-mcp-oauth-code-v1:{secret}");
    let key_bytes = sha256_bytes(derived.as_bytes());
    let plain = aes_256_gcm_open(&key_bytes, iv, sealed)?;
    String::from_utf8(plain).map_err(|e| anyhow!("invalid UTF-8 plaintext: {e}"))
}

fn aes_256_gcm_seal(key_bytes: &[u8; 32], plaintext: &[u8]) -> Result<([u8; NONCE_LEN], Vec<u8>)> {
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| anyhow!("failed to initialize AES-256-GCM key"))?;
    let key = LessSafeKey::new(unbound);
    let mut iv = [0u8; NONCE_LEN];
    rand::thread_rng().fill_bytes(&mut iv);
    let nonce = Nonce::assume_unique_for_key(iv);
    let mut in_out = plaintext.to_vec();
    key.seal_in_place_append_tag(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| anyhow!("AES-256-GCM encryption failed"))?;
    Ok((iv, in_out))
}

fn aes_256_gcm_open(key_bytes: &[u8; 32], iv: &[u8], sealed: &[u8]) -> Result<Vec<u8>> {
    if iv.len() != NONCE_LEN {
        bail!("invalid AES-GCM IV length");
    }
    let mut iv_arr = [0u8; NONCE_LEN];
    iv_arr.copy_from_slice(iv);
    let unbound = UnboundKey::new(&AES_256_GCM, key_bytes)
        .map_err(|_| anyhow!("failed to initialize AES-256-GCM key"))?;
    let key = LessSafeKey::new(unbound);
    let nonce = Nonce::assume_unique_for_key(iv_arr);
    let mut buf = sealed.to_vec();
    let plain = key
        .open_in_place(nonce, Aad::empty(), &mut buf)
        .map_err(|_| anyhow!("AES-256-GCM authentication failed"))?;
    Ok(plain.to_vec())
}

fn decode_base64_any(raw: &str) -> Result<Vec<u8>> {
    URL_SAFE_NO_PAD
        .decode(raw)
        .or_else(|_| STANDARD.decode(raw))
        .map_err(|e| anyhow!("invalid base64 payload: {e}"))
}

pub fn sign_jwt_hs256<T: Serialize>(claims: &T, secret: &str) -> Result<String> {
    let header_b64 = URL_SAFE_NO_PAD.encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let payload_json = serde_json::to_vec(claims)?;
    let payload_b64 = URL_SAFE_NO_PAD.encode(payload_json);
    let signing_input = format!("{header_b64}.{payload_b64}");
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    let sig = ring::hmac::sign(&key, signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(sig.as_ref());
    Ok(format!("{signing_input}.{sig_b64}"))
}

pub fn verify_jwt_hs256<T: DeserializeOwned>(
    token: &str,
    secret: &str,
    now_unix_sec: i64,
) -> Result<T> {
    let (header, signing_input, payload_bytes, sig_bytes) = split_jwt(token)?;
    if header.alg != "HS256" {
        bail!("unexpected JWT alg: {}", header.alg);
    }
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    ring::hmac::verify(&key, signing_input.as_bytes(), &sig_bytes)
        .map_err(|_| anyhow!("invalid JWT signature"))?;
    validate_time_claims(&payload_bytes, now_unix_sec)?;
    serde_json::from_slice(&payload_bytes).map_err(|e| anyhow!("invalid JWT claims: {e}"))
}

pub fn decode_jwt_header_unverified(token: &str) -> Result<JwtHeader> {
    let (header, _, _, _) = split_jwt(token)?;
    Ok(header)
}

pub fn decode_jwt_payload_unverified<T: DeserializeOwned>(token: &str) -> Result<T> {
    let (_, _, payload_bytes, _) = split_jwt(token)?;
    serde_json::from_slice(&payload_bytes).map_err(|e| anyhow!("invalid JWT payload: {e}"))
}

fn split_jwt(token: &str) -> Result<(JwtHeader, &str, Vec<u8>, Vec<u8>)> {
    let trimmed = token.trim();
    let mut parts = trimmed.split('.');
    let h_b64 = parts.next().ok_or_else(|| anyhow!("malformed JWT"))?;
    let p_b64 = parts.next().ok_or_else(|| anyhow!("malformed JWT"))?;
    let s_b64 = parts.next().ok_or_else(|| anyhow!("malformed JWT"))?;
    if parts.next().is_some() || h_b64.is_empty() || p_b64.is_empty() || s_b64.is_empty() {
        bail!("malformed JWT");
    }
    let split_idx = h_b64.len() + 1 + p_b64.len();
    let signing_input = &trimmed[..split_idx];
    let header_bytes = URL_SAFE_NO_PAD
        .decode(h_b64)
        .map_err(|_| anyhow!("invalid JWT header encoding"))?;
    let header: JwtHeader =
        serde_json::from_slice(&header_bytes).map_err(|_| anyhow!("invalid JWT header JSON"))?;
    let payload_bytes = URL_SAFE_NO_PAD
        .decode(p_b64)
        .map_err(|_| anyhow!("invalid JWT payload encoding"))?;
    let sig_bytes = URL_SAFE_NO_PAD
        .decode(s_b64)
        .map_err(|_| anyhow!("invalid JWT signature encoding"))?;
    Ok((header, signing_input, payload_bytes, sig_bytes))
}

fn validate_time_claims(payload_bytes: &[u8], now_unix_sec: i64) -> Result<()> {
    #[derive(Deserialize)]
    struct TimeClaims {
        #[serde(default)]
        exp: Option<i64>,
        #[serde(default)]
        nbf: Option<i64>,
    }
    let tc: TimeClaims = serde_json::from_slice(payload_bytes)?;
    let Some(exp) = tc.exp else {
        bail!("missing exp claim");
    };
    if exp <= now_unix_sec {
        bail!("token expired");
    }
    if let Some(nbf) = tc.nbf {
        if nbf > now_unix_sec + 30 {
            bail!("token not yet valid");
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
pub struct JwkKey {
    pub kty: String,
    #[serde(default)]
    pub kid: Option<String>,
    #[serde(default)]
    pub alg: Option<String>,
    #[serde(default)]
    pub crv: Option<String>,
    #[serde(default)]
    pub n: Option<String>,
    #[serde(default)]
    pub e: Option<String>,
    #[serde(default)]
    pub x: Option<String>,
    #[serde(default)]
    pub y: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct JwkSet {
    keys: Vec<JwkKey>,
}

#[derive(Clone)]
pub struct JwksCache {
    keys_by_url: Arc<DashMap<String, (Vec<JwkKey>, Instant)>>,
    client: reqwest::Client,
    ttl: Duration,
}

impl Default for JwksCache {
    fn default() -> Self {
        Self::new(
            reqwest::Client::builder()
                .timeout(Duration::from_secs(5))
                .build()
                .expect("jwks http client"),
            Duration::from_secs(300),
        )
    }
}

impl JwksCache {
    pub fn new(client: reqwest::Client, ttl: Duration) -> Self {
        Self {
            keys_by_url: Arc::new(DashMap::new()),
            client,
            ttl,
        }
    }

    pub async fn verify_jwt<T: DeserializeOwned>(
        &self,
        jwks_url: &str,
        token: &str,
        now_unix_sec: i64,
    ) -> Result<T> {
        let (header, signing_input, payload_bytes, sig_bytes) = split_jwt(token)?;
        let keys = self.fetch_keys(jwks_url, false).await?;
        if let Ok(claims) = verify_against_jwk_slice::<T>(
            &header,
            signing_input,
            &payload_bytes,
            &sig_bytes,
            &keys,
            now_unix_sec,
        ) {
            return Ok(claims);
        }
        // Key rotation may have published a new kid; bypass cache once before failing.
        let fresh = self.fetch_keys(jwks_url, true).await?;
        verify_against_jwk_slice::<T>(
            &header,
            signing_input,
            &payload_bytes,
            &sig_bytes,
            &fresh,
            now_unix_sec,
        )
    }

    async fn fetch_keys(&self, jwks_url: &str, force_refresh: bool) -> Result<Vec<JwkKey>> {
        if !force_refresh {
            if let Some(entry) = self.keys_by_url.get(jwks_url) {
                if entry.1.elapsed() < self.ttl {
                    return Ok(entry.0.clone());
                }
            }
        }
        let resp = self.client.get(jwks_url).send().await?;
        if !resp.status().is_success() {
            bail!("JWKS fetch failed with HTTP {}", resp.status());
        }
        let set: JwkSet = resp.json().await?;
        self.keys_by_url
            .insert(jwks_url.to_string(), (set.keys.clone(), Instant::now()));
        Ok(set.keys)
    }
}

fn verify_against_jwk_slice<T: DeserializeOwned>(
    header: &JwtHeader,
    signing_input: &str,
    payload_bytes: &[u8],
    sig_bytes: &[u8],
    keys: &[JwkKey],
    now_unix_sec: i64,
) -> Result<T> {
    let candidates: Vec<&JwkKey> = keys
        .iter()
        .filter(|k| match (&header.kid, &k.kid) {
            (Some(want), Some(have)) => want == have,
            (Some(_), None) => false,
            (None, _) => true,
        })
        .collect();
    if candidates.is_empty() {
        bail!("no matching JWK found");
    }

    let mut verified = false;
    for jwk in candidates {
        match header.alg.as_str() {
            "RS256" if jwk.kty == "RSA" => {
                if let (Some(n_b64), Some(e_b64)) = (&jwk.n, &jwk.e) {
                    if let (Ok(n), Ok(e)) =
                        (URL_SAFE_NO_PAD.decode(n_b64), URL_SAFE_NO_PAD.decode(e_b64))
                    {
                        let pkcs1 = encode_rsa_public_key_pkcs1(&n, &e);
                        let verifier = UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, &pkcs1);
                        if verifier.verify(signing_input.as_bytes(), sig_bytes).is_ok() {
                            verified = true;
                            break;
                        }
                    }
                }
            }
            "ES256" if jwk.kty == "EC" && jwk.crv.as_deref() == Some("P-256") => {
                if let (Some(x_b64), Some(y_b64)) = (&jwk.x, &jwk.y) {
                    if let (Ok(x), Ok(y)) =
                        (URL_SAFE_NO_PAD.decode(x_b64), URL_SAFE_NO_PAD.decode(y_b64))
                    {
                        if x.len() == 32 && y.len() == 32 {
                            let mut point = Vec::with_capacity(65);
                            point.push(0x04);
                            point.extend_from_slice(&x);
                            point.extend_from_slice(&y);
                            let verifier = UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, &point);
                            if verifier.verify(signing_input.as_bytes(), sig_bytes).is_ok() {
                                verified = true;
                                break;
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if !verified {
        bail!("JWKS signature verification failed");
    }
    validate_time_claims(payload_bytes, now_unix_sec)?;
    serde_json::from_slice(payload_bytes).map_err(|e| anyhow!("invalid JWT claims: {e}"))
}

fn encode_rsa_public_key_pkcs1(n: &[u8], e: &[u8]) -> Vec<u8> {
    let mut seq_body = Vec::new();
    push_der_integer(&mut seq_body, n);
    push_der_integer(&mut seq_body, e);
    let mut out = vec![0x30];
    push_der_length(&mut out, seq_body.len());
    out.extend_from_slice(&seq_body);
    out
}

fn push_der_integer(out: &mut Vec<u8>, bytes: &[u8]) {
    let mut trimmed = bytes;
    while trimmed.len() > 1 && trimmed[0] == 0 {
        trimmed = &trimmed[1..];
    }
    out.push(0x02);
    let needs_pad = trimmed.first().is_some_and(|b| b & 0x80 != 0);
    push_der_length(out, trimmed.len() + usize::from(needs_pad));
    if needs_pad {
        out.push(0x00);
    }
    out.extend_from_slice(trimmed);
}

fn push_der_length(out: &mut Vec<u8>, len: usize) {
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xff {
        out.push(0x81);
        out.push(len as u8);
    } else {
        out.push(0x82);
        out.push(((len >> 8) & 0xff) as u8);
        out.push((len & 0xff) as u8);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, ResponseTemplate};

    #[derive(Debug, Deserialize, Serialize, PartialEq)]
    struct SampleClaims {
        iss: String,
        sub: String,
        exp: i64,
    }

    #[test]
    fn v1_and_sp1_aes_gcm_roundtrip_and_tamper_fail() {
        let encrypted_v1 = encrypt_v1_aes_gcm("xoxb-secret-token", "enc-secret").unwrap();
        assert!(encrypted_v1.starts_with("v1:"));
        assert_eq!(
            decrypt_v1_aes_gcm(&encrypted_v1, "enc-secret").unwrap(),
            "xoxb-secret-token"
        );
        assert!(decrypt_v1_aes_gcm(&encrypted_v1, "wrong-secret").is_err());

        let encrypted_sp1 = encrypt_sp1_aes_gcm("{\"code\":\"123\"}", "oauth-secret").unwrap();
        assert!(encrypted_sp1.starts_with("sp1."));
        assert_eq!(
            decrypt_sp1_aes_gcm(&encrypted_sp1, "oauth-secret").unwrap(),
            "{\"code\":\"123\"}"
        );
        assert!(decrypt_sp1_aes_gcm(&encrypted_sp1, "wrong-secret").is_err());
    }

    #[test]
    fn decrypts_existing_explorer_secret_format() {
        let fixture =
            "AAECAwQFBgcICQoLMrf8e/fkXPmUzloIZMRfbGV7xhinjIx3ausLTpkP4qHrppV44VlI5ysjGd0WgQ==";
        assert_eq!(
            decrypt_v1_aes_gcm(fixture, "fixture-encryption-secret").unwrap(),
            "spk_existing_workspace_fixture"
        );
        assert!(decrypt_v1_aes_gcm(fixture, "wrong-secret").is_err());
    }

    #[test]
    fn hs256_jwt_sign_verify_and_expiry() {
        let now = 1_750_000_000;
        let claims = SampleClaims {
            iss: "softprobe-explorer-mcp".into(),
            sub: "user-1".into(),
            exp: now + 60,
        };
        let token = sign_jwt_hs256(&claims, "jwt-secret").unwrap();
        let parsed: SampleClaims = verify_jwt_hs256(&token, "jwt-secret", now).unwrap();
        assert_eq!(parsed, claims);
        assert!(verify_jwt_hs256::<SampleClaims>(&token, "bad-secret", now).is_err());
        assert!(verify_jwt_hs256::<SampleClaims>(&token, "jwt-secret", now + 60).is_err());
    }

    #[tokio::test]
    async fn jwks_cache_verifies_es256_token() {
        let rng = SystemRandom::new();
        let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &rng).unwrap();
        let kp = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, pkcs8.as_ref(), &rng)
            .unwrap();
        let pub_bytes = kp.public_key().as_ref();
        assert_eq!(pub_bytes[0], 0x04);
        let x = URL_SAFE_NO_PAD.encode(&pub_bytes[1..33]);
        let y = URL_SAFE_NO_PAD.encode(&pub_bytes[33..65]);

        let now = 1_750_000_000;
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"ES256","typ":"JWT","kid":"ec-1"}"#);
        let payload = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&SampleClaims {
                iss: "https://example.supabase.co/auth/v1".into(),
                sub: "user-ec".into(),
                exp: now + 300,
            })
            .unwrap(),
        );
        let signing_input = format!("{header}.{payload}");
        let sig = kp.sign(&rng, signing_input.as_bytes()).unwrap();
        let jwt = format!("{signing_input}.{}", URL_SAFE_NO_PAD.encode(sig.as_ref()));

        let srv = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/jwks.json"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "keys": [{
                    "kty": "EC",
                    "crv": "P-256",
                    "alg": "ES256",
                    "kid": "ec-1",
                    "x": x,
                    "y": y
                }]
            })))
            .mount(&srv)
            .await;

        let cache = JwksCache::default();
        let verified: SampleClaims = cache
            .verify_jwt(&format!("{}/jwks.json", srv.uri()), &jwt, now)
            .await
            .unwrap();
        assert_eq!(verified.sub, "user-ec");
    }

    #[test]
    fn spk_helpers_mint_prefix_and_hmac() {
        let secret = "test-hmac-sec";
        let payload = b"{\"type\":\"event_callback\"}";
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
        let mac = hex::encode(ring::hmac::sign(&key, payload).as_ref());
        assert!(hmac_sha256_verify_hex(
            secret,
            payload,
            &format!("sha256={mac}")
        ));
        assert!(!hmac_sha256_verify_hex("wrong", payload, &mac));

        let key = mint_spk_ingestion_key();
        assert!(key.starts_with("spk_"));
        assert_eq!(key.len(), 68);
        assert_eq!(spk_key_prefix(&key).len(), 12);
    }
}

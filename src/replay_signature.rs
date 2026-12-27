//! Java ReplaySignatureVerifier and ReplaySignatureConfig wire contracts.
use crate::auth::ReplayCaller;
use crate::domain::WorkspaceId;
use crate::repo::ArexRepository;
use crate::routes::ArexState;
use anyhow::{anyhow, ensure, Result};
use axum::{extract::State, http::StatusCode, Json};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine as _,
};
use ring::{
    rand::SystemRandom,
    signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING},
};
use serde_json::{json, Value};

pub(crate) const HEADER: &str = "X-SP-Replay-Sig";

pub(crate) struct ReplayKey {
    pair: EcdsaKeyPair,
    kid: String,
    workspace: WorkspaceId,
}

impl ArexRepository {
    pub(crate) async fn replay_key(&self, workspace: WorkspaceId) -> Result<ReplayKey> {
        let rng = SystemRandom::new();
        let fetch = || {
            sqlx::query_scalar::<_, Vec<u8>>(include_str!("sql/get_replay_signing_key.sql"))
                .bind(workspace.as_uuid())
        };
        let bytes = if let Some(existing) = fetch().fetch_optional(self.pool()).await? {
            existing
        } else {
            let new = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
                .map_err(|_| anyhow!("could not generate replay signing key"))?;
            sqlx::query(include_str!("sql/add_replay_signing_key.sql"))
                .bind(workspace.as_uuid())
                .bind(new.as_ref())
                .execute(self.pool())
                .await?;
            fetch().fetch_one(self.pool()).await?
        };
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &bytes, &rng)
            .map_err(|_| anyhow!("invalid stored replay signing key"))?;
        let kid = URL_SAFE_NO_PAD.encode(crate::crypto::sha256_bytes(pair.public_key().as_ref()));
        Ok(ReplayKey {
            pair,
            kid,
            workspace,
        })
    }
}

impl ReplayKey {
    pub(crate) fn sign(&self, rid: &str, tid: &str, app: &str) -> Result<String> {
        for field in [rid, tid, app] {
            ensure!(
                !field.is_empty() && field.bytes().all(|b| b.is_ascii_graphic() && b != b'|'),
                "invalid signed replay field"
            );
        }
        let expires = chrono::Utc::now().timestamp() + 1800;
        let canonical = format!("v1|{rid}|{tid}|replay|{}|{app}|{expires}", self.workspace);
        let sig = self
            .pair
            .sign(&SystemRandom::new(), canonical.as_bytes())
            .map_err(|_| anyhow!("could not sign recorded replay"))?;
        Ok(format!(
            "v1.{}.{expires}.{}",
            self.kid,
            URL_SAFE_NO_PAD.encode(sig.as_ref())
        ))
    }

    pub(crate) fn configure(&self, fields: &mut serde_json::Map<String, Value>) {
        // X.509 SubjectPublicKeyInfo for id-ecPublicKey, prime256v1 and a 65-byte SEC1 point.
        let prefix: &[u8] = &[
            0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06,
            0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
        ];
        let spki = STANDARD.encode([prefix, self.pair.public_key().as_ref()].concat());
        fields.insert("sp.replay.sig.mode".into(), json!("enforce"));
        fields.insert(
            "sp.replay.sig.keys".into(),
            json!(format!("{}:{spki}", self.kid)),
        );
        fields.insert("sp.replay.sig.envId".into(), json!(self.workspace));
    }

    fn jwks(&self) -> Value {
        let point = self.pair.public_key().as_ref();
        json!({
            "mode":"enforce","envId":self.workspace,"activeKid":self.kid,
            "keys":[{"kty":"EC","crv":"P-256","alg":"ES256","use":"sig","kid":self.kid,
                "x":URL_SAFE_NO_PAD.encode(&point[1..33]),"y":URL_SAFE_NO_PAD.encode(&point[33..])}]
        })
    }
}

pub(crate) async fn jwks(
    State(state): State<ArexState>,
    caller: ReplayCaller,
) -> Result<Json<Value>, StatusCode> {
    let repo = state.arex_repo().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let key = repo
        .replay_key(caller.workspace_id)
        .await
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    Ok(Json(key.jwks()))
}

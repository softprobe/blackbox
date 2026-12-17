use crate::gateway::config::GatewayConfig;
use crate::gateway::http::GatewayHttp;
use serde::Deserialize;

#[derive(Debug, Clone)]
pub(super) struct VerifiedAuthUser {
    pub email: String,
    pub verified: bool,
}

#[derive(Debug, Deserialize)]
struct SupabaseAdminUserBody {
    email: Option<String>,
    email_confirmed_at: Option<String>,
}

pub(super) async fn fetch_supabase_admin_user(
    http: &GatewayHttp<'_>,
    config: &GatewayConfig,
    user_id: &str,
) -> Result<VerifiedAuthUser, String> {
    let base = config
        .supabase_url
        .as_deref()
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase is not configured".to_string())?;
    let service_key = config
        .supabase_service_role_key
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase is not configured".to_string())?;
    let url = format!("{base}/auth/v1/admin/users/{user_id}");
    let request = http
        .client()
        .get(&url)
        .header("apikey", service_key)
        .bearer_auth(service_key);
    let resp = http
        .send(request)
        .await
        .map_err(|_| "Could not verify the signed-in user".to_string())?;
    if !resp.status().is_success() {
        return Err("Could not verify the signed-in user".to_string());
    }
    let body: SupabaseAdminUserBody = resp
        .json()
        .await
        .map_err(|_| "Could not verify the signed-in user".to_string())?;
    Ok(VerifiedAuthUser {
        email: body.email.unwrap_or_default(),
        verified: body
            .email_confirmed_at
            .as_deref()
            .is_some_and(|s| !s.trim().is_empty()),
    })
}

pub(super) async fn delete_supabase_admin_user(
    http: &GatewayHttp<'_>,
    config: &GatewayConfig,
    user_id: &str,
) -> Result<(), String> {
    let base = config
        .supabase_url
        .as_deref()
        .map(|s| s.trim_end_matches('/'))
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase account deletion is not configured".to_string())?;
    let service_key = config
        .supabase_service_role_key
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Supabase account deletion is not configured".to_string())?;
    let url = format!("{base}/auth/v1/admin/users/{user_id}");
    let request = http
        .client()
        .delete(&url)
        .header("apikey", service_key)
        .bearer_auth(service_key)
        .header("accept", "application/json");
    let resp = http
        .send(request)
        .await
        .map_err(|_| "Supabase could not delete this account".to_string())?;
    if !resp.status().is_success() {
        return Err(format!(
            "Supabase could not delete this account ({})",
            resp.status().as_u16()
        ));
    }
    Ok(())
}

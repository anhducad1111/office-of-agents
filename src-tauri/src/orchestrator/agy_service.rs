use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LsConnectionInfo {
    pub available: bool,
    pub source: String,
    pub ls_address: Option<String>,
}

/// Strictly inspects environment variables (`ANTIGRAVITY_LS_ADDRESS` & `ANTIGRAVITY_CSRF_TOKEN`).
/// Never scans daemon `hub_*.json` or extracts tokens from local files.
pub fn get_ls_connection_info() -> LsConnectionInfo {
    let addr = std::env::var("ANTIGRAVITY_LS_ADDRESS")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let csrf = std::env::var("ANTIGRAVITY_CSRF_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    match (addr, csrf) {
        (Some(a), Some(_)) => LsConnectionInfo {
            available: true,
            source: "env".to_string(),
            ls_address: Some(a),
        },
        _ => LsConnectionInfo {
            available: false,
            source: "none".to_string(),
            ls_address: None,
        },
    }
}

pub struct AgyConversationService {
    client: reqwest::Client,
}

impl Default for AgyConversationService {
    fn default() -> Self {
        Self::new()
    }
}

impl AgyConversationService {
    pub fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(15))
                .build()
                .unwrap_or_else(|_| reqwest::Client::new()),
        }
    }

    pub async fn call_rpc(&self, method: &str, body: Value) -> Result<Value, String> {
        let addr = std::env::var("ANTIGRAVITY_LS_ADDRESS")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "ANTIGRAVITY_LS_ADDRESS is not configured".to_string())?;
        let csrf = std::env::var("ANTIGRAVITY_CSRF_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "ANTIGRAVITY_CSRF_TOKEN is not configured".to_string())?;

        let base = if addr.starts_with("http://") || addr.starts_with("https://") {
            addr
        } else {
            format!("http://{}", addr)
        };
        let url = format!("{}/exa.language_server_pb.LanguageServerService/{}", base.trim_end_matches('/'), method);

        let resp = self
            .client
            .post(url)
            .header("x-codeium-csrf-token", csrf)
            .header("content-type", "application/json")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Antigravity LS RPC request failed: {}", e))?;

        let status = resp.status();
        let parsed: Value = resp
            .json()
            .await
            .unwrap_or_else(|_| json!({ "ok": status.is_success() }));
        if !status.is_success() {
            return Err(format!("Antigravity LS RPC returned {}: {}", status, parsed));
        }
        Ok(parsed)
    }

    pub async fn list_conversations(&self) -> Result<Value, String> {
        self.call_rpc("GetAllCascadeTrajectories", json!({})).await
    }

    pub async fn get_conversation(&self, cascade_id: &str) -> Result<Value, String> {
        self.call_rpc("GetCascadeTrajectory", json!({ "cascadeId": cascade_id }))
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn get_ls_connection_info_requires_env_vars_only() {
        let prev_a = std::env::var("ANTIGRAVITY_LS_ADDRESS").ok();
        let prev_t = std::env::var("ANTIGRAVITY_CSRF_TOKEN").ok();
        std::env::remove_var("ANTIGRAVITY_LS_ADDRESS");
        std::env::remove_var("ANTIGRAVITY_CSRF_TOKEN");

        let info = get_ls_connection_info();
        assert!(!info.available);
        assert_eq!(info.source, "none");
        assert!(info.ls_address.is_none());

        if let Some(a) = prev_a {
            std::env::set_var("ANTIGRAVITY_LS_ADDRESS", a);
        }
        if let Some(t) = prev_t {
            std::env::set_var("ANTIGRAVITY_CSRF_TOKEN", t);
        }
    }
}

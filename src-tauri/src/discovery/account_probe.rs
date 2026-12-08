use crate::discovery::helpers::{home_dir, resolve_executable_on_path};
use crate::models::{ActiveAccountIdentity, ActiveAccountMap, AgentProvider};
use base64::Engine;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

pub fn probe_active_accounts() -> ActiveAccountMap {
    ActiveAccountMap {
        claude: probe_claude_account(),
        codex: probe_codex_account(),
        gemini: probe_gemini_account(),
    }
}

pub fn probe_claude_account() -> ActiveAccountIdentity {
    let config_path = home_dir().join(".claude.json");
    let raw = fs::read_to_string(&config_path).ok();
    let parsed: Option<Value> = raw.and_then(|s| serde_json::from_str(&s).ok());
    let has_cli = resolve_executable_on_path("claude").is_some();

    let has_api_key = std::env::var("ANTHROPIC_API_KEY")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);

    if let Some(ref val) = parsed {
        if let Some(oauth) = val.get("oauthAccount") {
            let email = oauth
                .get("emailAddress")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let org_name = oauth
                .get("organizationName")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let account_id = oauth
                .get("accountUuid")
                .or_else(|| oauth.get("organizationUuid"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let rate_limit_tier = oauth
                .get("organizationRole")
                .and_then(|v| v.as_str())
                .map(str::to_string);
            let detail = match (&email, &org_name) {
                (Some(e), Some(o)) => format!("OAuth account {} ({})", e, o),
                (Some(e), None) => format!("OAuth account {}", e),
                _ => "Active Claude OAuth session".to_string(),
            };
            return ActiveAccountIdentity {
                provider: AgentProvider::Claude,
                account_id,
                email,
                org_name,
                rate_limit_tier,
                auth_source: "claude-oauth".to_string(),
                dispatch_ready: has_cli,
                detail,
            };
        }
    }

    if has_api_key {
        return ActiveAccountIdentity {
            provider: AgentProvider::Claude,
            account_id: None,
            email: None,
            org_name: None,
            rate_limit_tier: None,
            auth_source: "api-key".to_string(),
            dispatch_ready: has_cli,
            detail: "ANTHROPIC_API_KEY configured".to_string(),
        };
    }

    ActiveAccountIdentity {
        provider: AgentProvider::Claude,
        account_id: None,
        email: None,
        org_name: None,
        rate_limit_tier: None,
        auth_source: if has_cli { "cli-detected" } else { "unauthenticated" }.to_string(),
        dispatch_ready: has_cli,
        detail: if has_cli {
            "Claude CLI detected on PATH".to_string()
        } else {
            "Claude CLI not found".to_string()
        },
    }
}

pub fn probe_codex_account() -> ActiveAccountIdentity {
    let auth_path = home_dir().join(".codex").join("auth.json");
    let has_cli = resolve_executable_on_path("codex").is_some();
    let has_api_key = std::env::var("OPENAI_API_KEY")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);

    if let Ok(raw) = fs::read_to_string(&auth_path) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            if let Some(tokens) = parsed.get("tokens") {
                if let Some(id_token) = tokens.get("id_token").and_then(|v| v.as_str()) {
                    let claims = decode_jwt_payload_claims(id_token);
                    let email = claims
                        .as_ref()
                        .and_then(|c| c.get("email").and_then(|v| v.as_str()))
                        .map(str::to_string);
                    let account_id = tokens
                        .get("account_id")
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    let auth_claims = claims
                        .as_ref()
                        .and_then(|c| c.get("https://api.openai.com/auth"));
                    let rate_limit_tier = auth_claims
                        .and_then(|a| a.get("chatgpt_plan_type"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string);
                    let org_name = auth_claims
                        .and_then(|a| a.get("organization_id"))
                        .and_then(|v| v.as_str())
                        .map(str::to_string);

                    return ActiveAccountIdentity {
                        provider: AgentProvider::Codex,
                        account_id,
                        email: email.clone(),
                        org_name,
                        rate_limit_tier,
                        auth_source: "codex-oauth".to_string(),
                        dispatch_ready: has_cli,
                        detail: email
                            .map(|e| format!("Codex OAuth {}", e))
                            .unwrap_or_else(|| "Active Codex OAuth session".to_string()),
                    };
                }
            }
            if parsed
                .get("OPENAI_API_KEY")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty())
            {
                return ActiveAccountIdentity {
                    provider: AgentProvider::Codex,
                    account_id: None,
                    email: None,
                    org_name: None,
                    rate_limit_tier: None,
                    auth_source: "api-key".to_string(),
                    dispatch_ready: has_cli,
                    detail: "Codex auth.json API key configured".to_string(),
                };
            }
        }
    }

    if has_api_key {
        return ActiveAccountIdentity {
            provider: AgentProvider::Codex,
            account_id: None,
            email: None,
            org_name: None,
            rate_limit_tier: None,
            auth_source: "api-key".to_string(),
            dispatch_ready: has_cli,
            detail: "OPENAI_API_KEY configured".to_string(),
        };
    }

    ActiveAccountIdentity {
        provider: AgentProvider::Codex,
        account_id: None,
        email: None,
        org_name: None,
        rate_limit_tier: None,
        auth_source: if has_cli { "cli-detected" } else { "unauthenticated" }.to_string(),
        dispatch_ready: has_cli,
        detail: if has_cli {
            "Codex CLI detected on PATH".to_string()
        } else {
            "Codex CLI not found".to_string()
        },
    }
}

/// Probes Antigravity (AGY) availability strictly from documented CLI presence,
/// `AGY_DATA_DIR` / workspace paths, and environment variables (`ANTIGRAVITY_LS_ADDRESS`,
/// `ANTIGRAVITY_CSRF_TOKEN`). Never inspects or extracts daemon `hub_*.json` files.
pub fn probe_gemini_account() -> ActiveAccountIdentity {
    let has_agy_cli = resolve_executable_on_path("agy").is_some();
    let has_ls_env = std::env::var("ANTIGRAVITY_LS_ADDRESS")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
        && std::env::var("ANTIGRAVITY_CSRF_TOKEN")
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);

    let data_dir = resolve_agy_data_dir();
    let has_data_dir = data_dir.as_ref().is_some_and(|p| p.exists());

    let detail = if has_ls_env && has_agy_cli {
        "AGY CLI + environment language server configured".to_string()
    } else if has_agy_cli {
        "AGY CLI ready".to_string()
    } else if has_ls_env {
        "Antigravity LS environment configured".to_string()
    } else if has_data_dir {
        "Antigravity local summaries detected (read-only)".to_string()
    } else {
        "Antigravity CLI not found".to_string()
    };

    ActiveAccountIdentity {
        provider: AgentProvider::Gemini,
        account_id: None,
        email: None,
        org_name: None,
        rate_limit_tier: None,
        auth_source: if has_ls_env {
            "antigravity-ls-env"
        } else if has_agy_cli {
            "agy-cli"
        } else {
            "local-state"
        }
        .to_string(),
        dispatch_ready: has_agy_cli || has_ls_env,
        detail,
    }
}

pub fn resolve_agy_data_dir() -> Option<PathBuf> {
    if let Ok(override_dir) = std::env::var("AGY_DATA_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    let home = home_dir();
    let candidates = [
        home.join(".gemini").join("antigravity"),
        home.join(".gemini").join("antigravity-cli"),
    ];
    for c in candidates {
        if c.exists() {
            return Some(c);
        }
    }
    Some(home.join(".gemini").join("antigravity"))
}

fn decode_jwt_payload_claims(jwt: &str) -> Option<Value> {
    let payload_b64 = jwt.split('.').nth(1)?;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload_b64.as_bytes())
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(payload_b64.as_bytes()))
        .ok()?;
    serde_json::from_slice(&decoded).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jwt_decoder_extracts_non_secret_claims_without_leaking_token() {
        // {"email":"dev@example.com","https://api.openai.com/auth":{"chatgpt_plan_type":"pro"}}
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            br#"{"email":"dev@example.com","https://api.openai.com/auth":{"chatgpt_plan_type":"pro"}}"#,
        );
        let fake_jwt = format!("eyJhbGciOiJub25lIn0.{}.sig", payload);
        let claims = decode_jwt_payload_claims(&fake_jwt).expect("decoded JWT");
        assert_eq!(claims["email"], "dev@example.com");
        assert_eq!(
            claims["https://api.openai.com/auth"]["chatgpt_plan_type"],
            "pro"
        );
    }
}

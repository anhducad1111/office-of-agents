use crate::discovery::helpers::safe_iso_ms;
use crate::models::{AgentProvider, ProviderSafetyStatus, SafetyPolicySnapshot, SafetyProviderMap};
use regex::Regex;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone)]
pub struct SafetyConfig {
    pub oauth_max_concurrent: usize,
    pub oauth_cooldown_ms: u64,
    pub api_key_max_concurrent: usize,
    pub api_key_cooldown_ms: u64,
    pub circuit_breaker_ms: u64,
}

impl Default for SafetyConfig {
    fn default() -> Self {
        Self {
            oauth_max_concurrent: 2,
            oauth_cooldown_ms: 5_000,
            api_key_max_concurrent: 5,
            api_key_cooldown_ms: 1_000,
            circuit_breaker_ms: 300_000,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DispatchGateCheck {
    pub allowed: bool,
    pub code: Option<&'static str>,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbuseInspectionResult {
    pub tripped: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Default)]
struct ProviderTrackState {
    last_dispatch_ms: Option<i64>,
    circuit_open_until_ms: Option<i64>,
    circuit_reason: Option<String>,
    last_auth_mode: Option<String>,
    last_active_count: usize,
}

fn rate_limit_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(http\s*429|rate[_\s-]*limit|too many requests|recertif|quota exceeded|unauthorized|invalid[_\s-]*token|session expired)")
            .unwrap()
    })
}

pub struct SafetyPolicyGuard {
    config: SafetyConfig,
    human_approval_required: Mutex<bool>,
    tracks: Mutex<HashMap<AgentProvider, ProviderTrackState>>,
}

impl Default for SafetyPolicyGuard {
    fn default() -> Self {
        Self::new(SafetyConfig::default())
    }
}

impl SafetyPolicyGuard {
    pub fn new(config: SafetyConfig) -> Self {
        Self {
            config,
            human_approval_required: Mutex::new(true),
            tracks: Mutex::new(HashMap::new()),
        }
    }

    pub fn human_approval_required(&self) -> bool {
        *self.human_approval_required.lock().unwrap()
    }

    pub fn set_human_approval_required(&self, required: bool) {
        *self.human_approval_required.lock().unwrap() = required;
    }

    pub fn check_dispatch_allowed(
        &self,
        provider: AgentProvider,
        auth_mode: &str,
        active_working_count: usize,
        is_new_spawn: bool,
        now_ms: i64,
    ) -> DispatchGateCheck {
        let mut tracks = self.tracks.lock().unwrap();
        let entry = tracks.entry(provider).or_default();
        entry.last_auth_mode = Some(auth_mode.to_string());
        entry.last_active_count = active_working_count;

        if let Some(until) = entry.circuit_open_until_ms {
            if now_ms < until {
                return DispatchGateCheck {
                    allowed: false,
                    code: Some("circuit_open"),
                    detail: Some(
                        entry
                            .circuit_reason
                            .clone()
                            .unwrap_or_else(|| "Provider circuit breaker is open".to_string()),
                    ),
                };
            }
            entry.circuit_open_until_ms = None;
            entry.circuit_reason = None;
        }

        let is_api_key = auth_mode == "api_key";
        let max_concurrent = if is_api_key {
            self.config.api_key_max_concurrent
        } else {
            self.config.oauth_max_concurrent
        };
        let cooldown_ms = if is_api_key {
            self.config.api_key_cooldown_ms
        } else {
            self.config.oauth_cooldown_ms
        };

        if active_working_count >= max_concurrent {
            return DispatchGateCheck {
                allowed: false,
                code: Some("concurrency_limit"),
                detail: Some(format!(
                    "{} concurrency cap reached ({}/{})",
                    provider.as_str(),
                    active_working_count,
                    max_concurrent
                )),
            };
        }

        if is_new_spawn {
            if let Some(last) = entry.last_dispatch_ms {
                let elapsed = (now_ms - last).max(0) as u64;
                if elapsed < cooldown_ms {
                    return DispatchGateCheck {
                        allowed: false,
                        code: Some("cooldown"),
                        detail: Some(format!(
                            "Provider dispatch cooldown active ({}ms remaining)",
                            cooldown_ms - elapsed
                        )),
                    };
                }
            }
        }

        DispatchGateCheck {
            allowed: true,
            code: None,
            detail: None,
        }
    }

    pub fn record_dispatch_start(&self, provider: AgentProvider, now_ms: i64) {
        let mut tracks = self.tracks.lock().unwrap();
        let entry = tracks.entry(provider).or_default();
        entry.last_dispatch_ms = Some(now_ms);
    }

    pub fn inspect_output_for_abuse_or_rate_limit(
        &self,
        provider: AgentProvider,
        output: &str,
        exit_code: i32,
        now_ms: i64,
    ) -> AbuseInspectionResult {
        if let Some(m) = rate_limit_re().find(output) {
            let reason = format!(
                "Safety circuit tripped on {} output match '{}' (exit {})",
                provider.as_str(),
                m.as_str(),
                exit_code
            );
            let mut tracks = self.tracks.lock().unwrap();
            let entry = tracks.entry(provider).or_default();
            entry.circuit_open_until_ms = Some(now_ms + self.config.circuit_breaker_ms as i64);
            entry.circuit_reason = Some(reason.clone());
            return AbuseInspectionResult {
                tripped: true,
                reason: Some(reason),
            };
        }

        AbuseInspectionResult {
            tripped: false,
            reason: None,
        }
    }

    pub fn reset_circuit_breaker(&self, provider: AgentProvider) {
        let mut tracks = self.tracks.lock().unwrap();
        if let Some(entry) = tracks.get_mut(&provider) {
            entry.circuit_open_until_ms = None;
            entry.circuit_reason = None;
        }
    }

    pub fn snapshot(&self, now_ms: i64) -> SafetyPolicySnapshot {
        let tracks = self.tracks.lock().unwrap();
        let build_status = |provider: AgentProvider| {
            let st = tracks.get(&provider);
            let auth_mode = st
                .and_then(|s| s.last_auth_mode.clone())
                .unwrap_or_else(|| "oauth_consumer".to_string());
            let is_api = auth_mode == "api_key";
            let max_concurrent = if is_api {
                self.config.api_key_max_concurrent
            } else {
                self.config.oauth_max_concurrent
            };
            let cooldown_ms = if is_api {
                self.config.api_key_cooldown_ms
            } else {
                self.config.oauth_cooldown_ms
            };
            let cooldown_remaining_ms = st
                .and_then(|s| s.last_dispatch_ms)
                .map(|last| cooldown_ms.saturating_sub((now_ms - last).max(0) as u64))
                .unwrap_or(0);
            let until = st.and_then(|s| s.circuit_open_until_ms).filter(|&u| now_ms < u);
            ProviderSafetyStatus {
                provider,
                auth_mode,
                max_concurrent,
                active_count: st.map(|s| s.last_active_count).unwrap_or(0),
                cooldown_ms,
                cooldown_remaining_ms,
                circuit_open: until.is_some(),
                circuit_open_until: until.map(safe_iso_ms),
                circuit_reason: until.and_then(|_| st.and_then(|s| s.circuit_reason.clone())),
            }
        };

        SafetyPolicySnapshot {
            human_approval_required: self.human_approval_required(),
            providers: SafetyProviderMap {
                claude: build_status(AgentProvider::Claude),
                codex: build_status(AgentProvider::Codex),
                gemini: build_status(AgentProvider::Gemini),
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guard_enforces_concurrency_cooldown_and_circuit_breaker() {
        let guard = SafetyPolicyGuard::new(SafetyConfig {
            oauth_max_concurrent: 2,
            oauth_cooldown_ms: 5_000,
            api_key_max_concurrent: 5,
            api_key_cooldown_ms: 1_000,
            circuit_breaker_ms: 60_000,
        });

        let t0 = 1_700_000_000_000_i64;
        assert!(guard
            .check_dispatch_allowed(AgentProvider::Claude, "oauth_consumer", 1, true, t0)
            .allowed);
        guard.record_dispatch_start(AgentProvider::Claude, t0);

        let cd = guard.check_dispatch_allowed(
            AgentProvider::Claude,
            "oauth_consumer",
            1,
            true,
            t0 + 2_000,
        );
        assert!(!cd.allowed);
        assert_eq!(cd.code, Some("cooldown"));

        let cap = guard.check_dispatch_allowed(
            AgentProvider::Claude,
            "oauth_consumer",
            2,
            false,
            t0 + 6_000,
        );
        assert!(!cap.allowed);
        assert_eq!(cap.code, Some("concurrency_limit"));

        assert!(guard
            .check_dispatch_allowed(AgentProvider::Claude, "api_key", 3, false, t0 + 6_000)
            .allowed);

        let trip = guard.inspect_output_for_abuse_or_rate_limit(
            AgentProvider::Gemini,
            "HTTP 429: Please recertify your Antigravity usage limits",
            1,
            t0 + 6_000,
        );
        assert!(trip.tripped);

        let blocked = guard.check_dispatch_allowed(
            AgentProvider::Gemini,
            "oauth_consumer",
            0,
            false,
            t0 + 7_000,
        );
        assert!(!blocked.allowed);
        assert_eq!(blocked.code, Some("circuit_open"));

        guard.reset_circuit_breaker(AgentProvider::Gemini);
        assert!(guard
            .check_dispatch_allowed(AgentProvider::Gemini, "oauth_consumer", 0, false, t0 + 8_000)
            .allowed);
    }
}

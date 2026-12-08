use crate::discovery::account_probe::probe_active_accounts;
use crate::discovery::helpers::{build_command, now_iso, resolve_executable_on_path};
use crate::models::{
    AgentProvider, ProviderCliStatus, ProviderCliStatusMap, ProviderHealthReport,
    ProviderModelCatalog, ProviderModelOption, ProviderSourceMap,
};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::{OnceLock, RwLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
struct CatalogCache {
    catalog: ProviderModelCatalog,
    cached_at: Instant,
}

static MODEL_CACHE: OnceLock<RwLock<Option<CatalogCache>>> = OnceLock::new();
const CACHE_TTL: Duration = Duration::from_secs(300);

fn ansi_escape_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").unwrap())
}

fn effort_suffix_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)-(low|medium|high)$").unwrap())
}

fn label_effort_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\s*\((low|medium|high)\)\s*$").unwrap())
}

pub fn fallback_models(provider: AgentProvider) -> Vec<ProviderModelOption> {
    match provider {
        AgentProvider::Claude => vec![
            ProviderModelOption {
                id: "default".into(),
                label: "Default (CLI auto)".into(),
                supports_effort: true,
                section: None,
            },
            ProviderModelOption {
                id: "sonnet".into(),
                label: "Claude Sonnet".into(),
                supports_effort: true,
                section: None,
            },
            ProviderModelOption {
                id: "opus".into(),
                label: "Claude Opus".into(),
                supports_effort: true,
                section: None,
            },
            ProviderModelOption {
                id: "haiku".into(),
                label: "Claude Haiku".into(),
                supports_effort: true,
                section: None,
            },
        ],
        AgentProvider::Codex => vec![
            ProviderModelOption {
                id: "gpt-5.4".into(),
                label: "GPT-5.4".into(),
                supports_effort: true,
                section: None,
            },
            ProviderModelOption {
                id: "gpt-5.3-codex".into(),
                label: "GPT-5.3 Codex".into(),
                supports_effort: true,
                section: None,
            },
            ProviderModelOption {
                id: "o4-mini".into(),
                label: "o4-mini".into(),
                supports_effort: true,
                section: None,
            },
        ],
        AgentProvider::Gemini => vec![
            ProviderModelOption {
                id: "gemini-2.5-pro".into(),
                label: "Gemini 2.5 Pro".into(),
                supports_effort: true,
                section: Some("main".into()),
            },
            ProviderModelOption {
                id: "gemini-2.5-flash".into(),
                label: "Gemini 2.5 Flash".into(),
                supports_effort: true,
                section: Some("main".into()),
            },
        ],
    }
}

pub struct CliHealthProbeInput<'a> {
    pub provider: AgentProvider,
    pub binary_path: Option<&'a str>,
    pub version_ok: bool,
    pub version_output: Option<&'a str>,
    pub version_error: Option<&'a str>,
    pub authenticated: bool,
}

pub fn evaluate_provider_cli_health(input: CliHealthProbeInput<'_>) -> ProviderCliStatus {
    let (label, install_hint) = match input.provider {
        AgentProvider::Claude => ("Claude Code CLI", "npm install -g @anthropic-ai/claude-code"),
        AgentProvider::Codex => ("OpenAI Codex CLI", "npm install -g @openai/codex"),
        AgentProvider::Gemini => ("Antigravity (agy) CLI", "Install Antigravity IDE + CLI tools"),
    };

    let installed = input.binary_path.is_some();
    let version = input
        .version_output
        .and_then(|s| s.lines().next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    if !installed {
        return ProviderCliStatus {
            provider: input.provider,
            label: label.to_string(),
            installed: false,
            runnable: false,
            ready: false,
            binary_path: None,
            version: None,
            status: "not_installed".to_string(),
            detail: format!("Binary not found on PATH. {}", install_hint),
            install_hint: install_hint.to_string(),
        };
    }

    if !input.version_ok {
        return ProviderCliStatus {
            provider: input.provider,
            label: label.to_string(),
            installed: true,
            runnable: false,
            ready: false,
            binary_path: input.binary_path.map(str::to_string),
            version,
            status: "broken".to_string(),
            detail: input
                .version_error
                .unwrap_or("Failed to execute CLI --version")
                .to_string(),
            install_hint: install_hint.to_string(),
        };
    }

    if !input.authenticated {
        return ProviderCliStatus {
            provider: input.provider,
            label: label.to_string(),
            installed: true,
            runnable: true,
            ready: false,
            binary_path: input.binary_path.map(str::to_string),
            version,
            status: "needs_auth".to_string(),
            detail: format!("{} is installed but not authenticated.", label),
            install_hint: install_hint.to_string(),
        };
    }

    ProviderCliStatus {
        provider: input.provider,
        label: label.to_string(),
        installed: true,
        runnable: true,
        ready: true,
        binary_path: input.binary_path.map(str::to_string),
        version,
        status: "ready".to_string(),
        detail: "Ready".to_string(),
        install_hint: install_hint.to_string(),
    }
}

pub fn parse_agy_models_output(raw: &str) -> Vec<ProviderModelOption> {
    let cleaned = ansi_escape_re().replace_all(raw, "");
    let mut ordered_ids: Vec<String> = Vec::new();
    let mut by_id: HashMap<String, ProviderModelOption> = HashMap::new();

    for segment in cleaned.split(['\r', '\n']) {
        let line = segment.trim();
        if line.is_empty()
            || line.to_lowercase().contains("fetching available models")
            || line.starts_with('-')
            || line.starts_with('=')
        {
            continue;
        }
        // Strip leading spinner glyphs before splitting id & display label
        let stripped = line.trim_start_matches(|c: char| !c.is_ascii_alphanumeric());
        let mut split_idx: Option<usize> = None;
        for (i, ch) in stripped.char_indices() {
            if ch.is_whitespace() {
                split_idx = Some(i);
                break;
            }
        }
        let Some(idx) = split_idx else { continue };
        let raw_id = stripped[..idx].trim();
        let raw_label = stripped[idx..].trim();
        if raw_id.is_empty() || raw_label.is_empty() {
            continue;
        }
        if !raw_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            continue;
        }

        let has_effort_suffix = effort_suffix_re().is_match(raw_id);
        let base_id = if has_effort_suffix {
            effort_suffix_re().replace(raw_id, "").to_string()
        } else {
            raw_id.to_string()
        };
        let base_label = if has_effort_suffix {
            label_effort_re().replace(raw_label, "").trim().to_string()
        } else {
            raw_label.to_string()
        };

        let section = if base_id.to_lowercase().contains("gemini")
            || base_id.to_lowercase().contains("orchestrator")
        {
            Some("main".to_string())
        } else {
            Some("more".to_string())
        };

        if let Some(existing) = by_id.get_mut(&base_id) {
            if has_effort_suffix {
                existing.supports_effort = true;
            }
        } else {
            ordered_ids.push(base_id.clone());
            by_id.insert(
                base_id.clone(),
                ProviderModelOption {
                    id: base_id,
                    label: base_label,
                    supports_effort: has_effort_suffix,
                    section,
                },
            );
        }
    }

    ordered_ids
        .into_iter()
        .filter_map(|id| by_id.remove(&id))
        .collect()
}

pub fn resolve_agy_model_args(model: Option<&str>, effort: Option<&str>) -> Vec<String> {
    let Some(raw_model) = model.map(str::trim).filter(|s| !s.is_empty()) else {
        return Vec::new();
    };
    let clean_effort = effort.map(str::trim).filter(|s| !s.is_empty());

    // Orchestrator models do not accept --effort
    if raw_model.to_lowercase().contains("orchestrator") {
        return vec!["--model".to_string(), raw_model.to_string()];
    }

    if let Some(eff) = clean_effort {
        let base = effort_suffix_re().replace(raw_model, "").to_string();
        return vec![
            "--model".to_string(),
            base,
            "--effort".to_string(),
            eff.to_lowercase(),
        ];
    }

    vec!["--model".to_string(), raw_model.to_string()]
}

fn probe_cli_version(bin_name: &str) -> (Option<String>, bool, Option<String>, Option<String>) {
    let Some(path) = resolve_executable_on_path(bin_name) else {
        return (None, false, None, None);
    };
    let bin_str = path.to_string_lossy().to_string();
    match build_command(&path, &["--version".to_string()]).output() {
        Ok(out) => {
            let stdout = String::from_utf8_lossy(&out.stdout).to_string();
            let stderr = String::from_utf8_lossy(&out.stderr).to_string();
            let text = if stdout.trim().is_empty() {
                stderr.trim().to_string()
            } else {
                stdout.trim().to_string()
            };
            if out.status.success() {
                (Some(bin_str), true, Some(text), None)
            } else {
                (
                    Some(bin_str),
                    false,
                    None,
                    Some(if text.is_empty() {
                        "CLI exited with non-zero status".to_string()
                    } else {
                        text
                    }),
                )
            }
        }
        Err(err) => (Some(bin_str), false, None, Some(err.to_string())),
    }
}

pub fn discover_provider_models(force_refresh: bool) -> ProviderModelCatalog {
    let cache_lock = MODEL_CACHE.get_or_init(|| RwLock::new(None));
    if !force_refresh {
        if let Ok(guard) = cache_lock.read() {
            if let Some(ref c) = *guard {
                if c.cached_at.elapsed() < CACHE_TTL {
                    return c.catalog.clone();
                }
            }
        }
    }

    let accounts = probe_active_accounts();
    let (claude_bin, claude_ok, claude_ver, claude_err) = probe_cli_version("claude");
    let claude_status = evaluate_provider_cli_health(CliHealthProbeInput {
        provider: AgentProvider::Claude,
        binary_path: claude_bin.as_deref(),
        version_ok: claude_ok,
        version_output: claude_ver.as_deref(),
        version_error: claude_err.as_deref(),
        authenticated: accounts.claude.auth_source != "unauthenticated",
    });

    let (codex_bin, codex_ok, codex_ver, codex_err) = probe_cli_version("codex");
    let codex_status = evaluate_provider_cli_health(CliHealthProbeInput {
        provider: AgentProvider::Codex,
        binary_path: codex_bin.as_deref(),
        version_ok: codex_ok,
        version_output: codex_ver.as_deref(),
        version_error: codex_err.as_deref(),
        authenticated: accounts.codex.auth_source != "unauthenticated",
    });

    let (agy_bin, agy_ok, agy_ver, agy_err) = probe_cli_version("agy");
    let gemini_status = evaluate_provider_cli_health(CliHealthProbeInput {
        provider: AgentProvider::Gemini,
        binary_path: agy_bin.as_deref(),
        version_ok: agy_ok,
        version_output: agy_ver.as_deref(),
        version_error: agy_err.as_deref(),
        authenticated: accounts.gemini.dispatch_ready,
    });

    let mut gemini_source = "fallback".to_string();
    let gemini_models = if let Some(ref path) = agy_bin {
        if let Ok(out) =
            build_command(std::path::Path::new(path), &["models".to_string()]).output()
        {
            if out.status.success() {
                let parsed = parse_agy_models_output(&String::from_utf8_lossy(&out.stdout));
                if !parsed.is_empty() {
                    gemini_source = "agy-cli".to_string();
                    parsed
                } else {
                    fallback_models(AgentProvider::Gemini)
                }
            } else {
                fallback_models(AgentProvider::Gemini)
            }
        } else {
            fallback_models(AgentProvider::Gemini)
        }
    } else {
        fallback_models(AgentProvider::Gemini)
    };

    // Merge known codex cache models if present
    let (codex_models, codex_source) = discover_codex_models_from_cache();

    let catalog = ProviderModelCatalog {
        claude: fallback_models(AgentProvider::Claude),
        codex: codex_models,
        gemini: gemini_models,
        cli_status: ProviderCliStatusMap {
            claude: claude_status,
            codex: codex_status,
            gemini: gemini_status,
        },
        sources: ProviderSourceMap {
            claude: "builtin".to_string(),
            codex: codex_source,
            gemini: gemini_source,
        },
        refreshed_at: now_iso(),
    };

    if let Ok(mut guard) = cache_lock.write() {
        *guard = Some(CatalogCache {
            catalog: catalog.clone(),
            cached_at: Instant::now(),
        });
    }
    catalog
}

fn discover_codex_models_from_cache() -> (Vec<ProviderModelOption>, String) {
    let cache_path = crate::discovery::helpers::home_dir()
        .join(".codex")
        .join("models_cache.json");
    if let Ok(raw) = std::fs::read_to_string(cache_path) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(arr) = val.get("models").and_then(|v| v.as_array()) {
                let mut seen = HashSet::new();
                let mut out = Vec::new();
                for item in arr {
                    let Some(id) = item
                        .get("slug")
                        .or_else(|| item.get("id"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    if !seen.insert(id.to_string()) {
                        continue;
                    }
                    let label = item
                        .get("display_name")
                        .or_else(|| item.get("name"))
                        .and_then(|v| v.as_str())
                        .unwrap_or(id)
                        .to_string();
                    out.push(ProviderModelOption {
                        id: id.to_string(),
                        label,
                        supports_effort: true,
                        section: None,
                    });
                }
                if !out.is_empty() {
                    return (out, "codex-cache".to_string());
                }
            }
        }
    }
    (fallback_models(AgentProvider::Codex), "fallback".to_string())
}

pub fn check_all_providers_health(force_refresh: bool) -> ProviderHealthReport {
    let catalog = discover_provider_models(force_refresh);
    let list = [
        &catalog.cli_status.claude,
        &catalog.cli_status.codex,
        &catalog.cli_status.gemini,
    ];
    let ready_count = list.iter().filter(|s| s.ready).count();
    let installed_count = list.iter().filter(|s| s.installed).count();
    ProviderHealthReport {
        ok: true,
        all_ready: ready_count == list.len(),
        ready_count,
        installed_count,
        total_count: list.len(),
        providers: catalog.cli_status,
        checked_at: now_iso(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_agy_models_output_strips_ansi_and_collapses_effort_variants() {
        let sample = [
            "\r\x1b[2K⠋ Fetching available models...\rgemini-4-neon-high\tGemini 4 Neon (High)",
            "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
            "gemini-4-neon-low              Gemini 4 Neon (Low)",
            "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
            "claude-opus-5-5-high           Claude Opus 5.5 (High)",
        ]
        .join("\n");

        let parsed = parse_agy_models_output(&sample);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].id, "gemini-4-neon");
        assert_eq!(parsed[0].label, "Gemini 4 Neon");
        assert!(parsed[0].supports_effort);
        assert_eq!(parsed[0].section.as_deref(), Some("main"));

        assert_eq!(parsed[1].id, "gemini-pro-orchestrator-neon");
        assert_eq!(parsed[1].label, "Orchestrator (Neon)");
        assert!(!parsed[1].supports_effort);
        assert_eq!(parsed[1].section.as_deref(), Some("main"));

        assert_eq!(parsed[2].id, "claude-opus-5-5");
        assert_eq!(parsed[2].label, "Claude Opus 5.5");
        assert!(parsed[2].supports_effort);
        assert_eq!(parsed[2].section.as_deref(), Some("more"));
    }

    #[test]
    fn resolve_agy_model_args_prevents_conflicting_effort_flags() {
        assert_eq!(
            resolve_agy_model_args(Some("gemini-4-neon"), Some("high")),
            vec!["--model", "gemini-4-neon", "--effort", "high"]
        );
        assert_eq!(
            resolve_agy_model_args(Some("gemini-4-neon-medium"), Some("low")),
            vec!["--model", "gemini-4-neon", "--effort", "low"]
        );
        assert_eq!(
            resolve_agy_model_args(Some("gemini-4-neon-medium"), None),
            vec!["--model", "gemini-4-neon-medium"]
        );
        assert_eq!(
            resolve_agy_model_args(Some("gemini-pro-orchestrator-neon"), Some("high")),
            vec!["--model", "gemini-pro-orchestrator-neon"]
        );
    }

    #[test]
    fn evaluate_provider_cli_health_classifies_all_states() {
        let missing = evaluate_provider_cli_health(CliHealthProbeInput {
            provider: AgentProvider::Codex,
            binary_path: None,
            version_ok: false,
            version_output: None,
            version_error: None,
            authenticated: false,
        });
        assert!(!missing.installed);
        assert_eq!(missing.status, "not_installed");

        let broken = evaluate_provider_cli_health(CliHealthProbeInput {
            provider: AgentProvider::Claude,
            binary_path: Some("/usr/local/bin/claude"),
            version_ok: false,
            version_output: None,
            version_error: Some("spawn EACCES"),
            authenticated: false,
        });
        assert!(broken.installed);
        assert!(!broken.runnable);
        assert_eq!(broken.status, "broken");

        let needs_auth = evaluate_provider_cli_health(CliHealthProbeInput {
            provider: AgentProvider::Codex,
            binary_path: Some("/usr/local/bin/codex"),
            version_ok: true,
            version_output: Some("codex-cli 0.172.0\n"),
            version_error: None,
            authenticated: false,
        });
        assert_eq!(needs_auth.status, "needs_auth");
        assert_eq!(needs_auth.version.as_deref(), Some("codex-cli 0.172.0"));

        let ready = evaluate_provider_cli_health(CliHealthProbeInput {
            provider: AgentProvider::Gemini,
            binary_path: Some("/Users/test/.gemini/bin/agy"),
            version_ok: true,
            version_output: Some("1.5.20\n"),
            version_error: None,
            authenticated: true,
        });
        assert!(ready.ready);
        assert_eq!(ready.status, "ready");
        assert_eq!(ready.version.as_deref(), Some("1.5.20"));
    }

    #[test]
    fn resolve_executable_returns_none_for_missing_binary() {
        assert!(resolve_executable_on_path("definitely-not-installed-agent-cli-xyz").is_none());
    }
}

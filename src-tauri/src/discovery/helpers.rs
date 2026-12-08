use crate::models::QuotaAccessMode;
use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnSpec {
    pub program: String,
    pub args: Vec<String>,
}

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("."))
    })
}

pub fn expand_home(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home_dir().to_string_lossy().to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return home_dir().join(rest).to_string_lossy().to_string();
    }
    trimmed.to_string()
}

pub fn normalize_workspace_path(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let sep = if cfg!(windows) { '\\' } else { '/' };
    let replaced = if cfg!(windows) {
        trimmed.replace('/', "\\")
    } else {
        trimmed.replace('\\', "/")
    };
    let is_windows_drive_root = replaced.len() == 3
        && replaced.as_bytes()[0].is_ascii_alphabetic()
        && replaced.as_bytes()[1] == b':'
        && (replaced.as_bytes()[2] == b'/' || replaced.as_bytes()[2] == b'\\');
    if replaced == "/" || replaced == "\\" || is_windows_drive_root {
        return normalize_drive_letter(&replaced, sep);
    }
    let trimmed_end = replaced.trim_end_matches(['/', '\\']);
    if trimmed_end.len() == 2 && trimmed_end.ends_with(':') {
        return normalize_drive_letter(&format!("{}{}", trimmed_end, sep), sep);
    }
    normalize_drive_letter(trimmed_end, sep)
}

fn normalize_drive_letter(p: &str, sep: char) -> String {
    let bytes = p.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let upper = (bytes[0] as char).to_ascii_uppercase();
        if p.len() == 3 && (bytes[2] == b'/' || bytes[2] == b'\\') {
            return format!("{}:{}", upper, sep);
        }
        return format!("{}{}", upper, &p[1..]);
    }
    p.to_string()
}

pub fn workspace_path_key(raw: &str) -> String {
    let normalized = normalize_workspace_path(raw);
    if cfg!(windows) {
        normalized.to_lowercase()
    } else {
        normalized
    }
}

pub fn dedupe_workspace_paths(paths: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for p in paths {
        let norm = normalize_workspace_path(p);
        if norm.is_empty() {
            continue;
        }
        let key = workspace_path_key(&norm);
        if seen.insert(key) {
            out.push(norm);
        }
    }
    out
}

pub fn normalize_file_uri(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if !trimmed.starts_with("file://") {
        let norm = normalize_workspace_path(trimmed);
        return if norm.is_empty() { None } else { Some(norm) };
    }
    let parsed = reqwest::Url::parse(trimmed).ok()?;
    let path_str = percent_decode(parsed.path());
    // Convert `/c:/foo` -> `C:/foo` on Windows-like drive URIs
    let cleaned = if path_str.len() >= 3
        && path_str.starts_with('/')
        && path_str.as_bytes()[1].is_ascii_alphabetic()
        && path_str.as_bytes()[2] == b':'
    {
        path_str[1..].to_string()
    } else {
        path_str
    };
    let norm = normalize_workspace_path(&cleaned);
    if norm.is_empty() {
        None
    } else {
        Some(norm)
    }
}

fn percent_decode(raw: &str) -> String {
    let mut out = Vec::with_capacity(raw.len());
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

pub fn repo_name_from_path(cwd: &str) -> String {
    let norm = normalize_workspace_path(cwd);
    if norm.is_empty() {
        return "workspace".to_string();
    }
    Path::new(&norm)
        .file_name()
        .and_then(|s| s.to_str())
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "workspace".to_string())
}

pub fn read_file_head(path: &Path, max_bytes: usize) -> Option<String> {
    let mut f = File::open(path).ok()?;
    let mut buf = vec![0u8; max_bytes];
    let n = f.read(&mut buf).ok()?;
    buf.truncate(n);
    Some(String::from_utf8_lossy(&buf).to_string())
}

pub fn read_file_tail(path: &Path, max_bytes: usize) -> Option<String> {
    let mut f = File::open(path).ok()?;
    let len = f.metadata().ok()?.len() as usize;
    let start = len.saturating_sub(max_bytes);
    f.seek(SeekFrom::Start(start as u64)).ok()?;
    let mut buf = Vec::with_capacity(len - start);
    f.read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).to_string())
}

pub fn truncate(raw: &str, max_chars: usize) -> String {
    let clean = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let count = clean.chars().count();
    if count <= max_chars {
        return clean;
    }
    if max_chars <= 3 {
        return clean.chars().take(max_chars).collect();
    }
    let prefix: String = clean.chars().take(max_chars - 3).collect();
    format!("{}...", prefix.trim_end())
}

pub fn truncate_markdown(raw: &str, max_chars: usize) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    if max_chars <= 3 {
        return trimmed.chars().take(max_chars).collect();
    }
    let prefix: String = trimmed.chars().take(max_chars - 3).collect();
    format!("{}...", prefix.trim_end())
}

pub fn safe_iso_ms(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn safe_iso_secs(secs: i64) -> String {
    Utc.timestamp_opt(secs, 0)
        .single()
        .unwrap_or_else(Utc::now)
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn parse_iso_timestamp_ms(raw: Option<&str>) -> Option<i64> {
    let s = raw?.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.timestamp_millis());
    }
    // Handle SQLite datetime strings like "2026-12-08 05:28:04.194098+00:00" or "2026-12-08 05:28:04"
    let normalized = if s.len() >= 19 && s.as_bytes()[10] == b' ' {
        format!("{}T{}", &s[..10], &s[11..])
    } else {
        s.to_string()
    };
    if let Ok(dt) = DateTime::parse_from_rfc3339(&normalized) {
        return Some(dt.timestamp_millis());
    }
    let with_z = if !normalized.ends_with('Z') && !normalized.contains('+') {
        format!("{}Z", normalized)
    } else {
        normalized
    };
    DateTime::parse_from_rfc3339(&with_z)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn inactive_hours_since(iso: &str) -> f64 {
    let now = Utc::now().timestamp_millis();
    let Some(then) = parse_iso_timestamp_ms(Some(iso)) else {
        return 9999.0;
    };
    ((now - then).max(0) as f64) / 3_600_000.0
}

pub fn file_mtime_iso(path: &Path) -> String {
    if let Ok(meta) = fs::metadata(path) {
        if let Ok(modified) = meta.modified() {
            let dt: DateTime<Utc> = modified.into();
            return dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        }
    }
    now_iso()
}

pub fn extra_path_dirs() -> Vec<PathBuf> {
    let home = home_dir();
    let mut dirs_list = Vec::new();
    if let Ok(path_var) = std::env::var("PATH") {
        for p in std::env::split_paths(&path_var) {
            if !p.as_os_str().is_empty() {
                dirs_list.push(p);
            }
        }
    }
    dirs_list.push(home.join(".local").join("bin"));
    dirs_list.push(home.join(".cargo").join("bin"));
    if cfg!(windows) {
        if let Ok(appdata) = std::env::var("APPDATA") {
            dirs_list.push(PathBuf::from(appdata).join("npm"));
        }
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            dirs_list.push(PathBuf::from(&local).join("Programs").join("Antigravity").join("bin"));
            dirs_list.push(PathBuf::from(local).join("Antigravity").join("bin"));
        }
        dirs_list.push(PathBuf::from(r"C:\Program Files\Antigravity\bin"));
    } else {
        dirs_list.push(PathBuf::from("/opt/homebrew/bin"));
        dirs_list.push(PathBuf::from("/usr/local/bin"));
    }
    dirs_list
}

pub fn resolve_executable_on_path(bin: &str) -> Option<PathBuf> {
    let trimmed = bin.trim();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = Path::new(trimmed);
    if candidate.components().count() > 1 && candidate.is_file() {
        return Some(candidate.to_path_buf());
    }

    let exts: Vec<&str> = if cfg!(windows) {
        vec!["", ".cmd", ".exe", ".bat", ".ps1"]
    } else {
        vec![""]
    };

    for dir in extra_path_dirs() {
        for ext in &exts {
            let filename = if ext.is_empty() || trimmed.to_lowercase().ends_with(ext) {
                trimmed.to_string()
            } else {
                format!("{}{}", trimmed, ext)
            };
            let full = dir.join(filename);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

pub fn resolve_python_bin() -> Option<PathBuf> {
    let exts: Vec<&str> = if cfg!(windows) {
        vec![".exe", ""]
    } else {
        vec![""]
    };
    for name in ["python3", "python", "py"] {
        for dir in extra_path_dirs() {
            let dir_lower = dir.to_string_lossy().to_lowercase();
            if dir_lower.contains("\\microsoft\\windowsapps") {
                continue;
            }
            for ext in &exts {
                let fname = format!("{}{}", name, ext);
                let full = dir.join(fname);
                if full.is_file() {
                    return Some(full);
                }
            }
        }
    }
    None
}

pub fn build_spawn_spec(bin_path: &Path, args: &[String]) -> SpawnSpec {
    let bin_str = bin_path.to_string_lossy().to_string();
    let lower = bin_str.to_lowercase();
    if cfg!(windows) && (lower.ends_with(".cmd") || lower.ends_with(".bat")) {
        let mut cmd_args = vec![
            "/d".to_string(),
            "/s".to_string(),
            "/c".to_string(),
            bin_str,
        ];
        cmd_args.extend(args.iter().cloned());
        SpawnSpec {
            program: "cmd.exe".to_string(),
            args: cmd_args,
        }
    } else {
        SpawnSpec {
            program: bin_str,
            args: args.to_vec(),
        }
    }
}

pub fn build_command(bin_path: &Path, args: &[String]) -> std::process::Command {
    let spec = build_spawn_spec(bin_path, args);
    let mut cmd = std::process::Command::new(&spec.program);
    cmd.args(&spec.args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn build_tokio_command(bin_path: &Path, args: &[String]) -> tokio::process::Command {
    let spec = build_spawn_spec(bin_path, args);
    let mut cmd = tokio::process::Command::new(&spec.program);
    cmd.args(&spec.args);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub fn default_quota_mode(can_dispatch: bool) -> QuotaAccessMode {
    if can_dispatch {
        QuotaAccessMode::ActiveAccountDispatch
    } else {
        QuotaAccessMode::LocalReadOnly
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_dedupes_workspace_paths() {
        let sep = if cfg!(windows) { '\\' } else { '/' };
        assert_eq!(
            normalize_workspace_path(r"c:\repos\personal\"),
            format!("C:{}repos{}personal", sep, sep)
        );
        assert_eq!(normalize_workspace_path("C:\\"), format!("C:{}", sep));
        let deduped = dedupe_workspace_paths(&[
            "c:\\repos\\APP\\".to_string(),
            "C:/repos/app".to_string(),
            "/opt/other".to_string(),
        ]);
        if cfg!(windows) {
            assert_eq!(deduped.len(), 2);
        } else {
            assert!(deduped.len() >= 2);
        }
    }

    #[test]
    fn converts_file_uri_and_truncates_text() {
        let sep = if cfg!(windows) { '\\' } else { '/' };
        assert_eq!(
            normalize_file_uri("file:///c%3A/repos/sensa-app").as_deref(),
            Some(format!("C:{}repos{}sensa-app", sep, sep).as_str())
        );
        assert_eq!(truncate("hello   world   from rust", 14), "hello world...");
        if let Some(py) = resolve_python_bin() {
            assert!(!py
                .to_string_lossy()
                .to_lowercase()
                .contains("\\microsoft\\windowsapps\\"));
        }
    }
}

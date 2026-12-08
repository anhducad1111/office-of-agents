use axum::http::{HeaderMap, HeaderValue};
use rand::RngCore;
use std::collections::HashMap;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeCliOptions {
    pub port: u16,
    pub bridge_mode: bool,
    pub token: Option<String>,
    pub ui_url: Option<String>,
    pub extra_origins: Vec<String>,
    pub open_browser: bool,
}

fn generate_hex_token(bytes_len: usize) -> String {
    let mut bytes = vec![0u8; bytes_len];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn parse_bridge_cli_args(
    argv: &[String],
    env: &HashMap<String, String>,
) -> BridgeCliOptions {
    let mut port: u16 = env
        .get("PORT")
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or(4310);
    let mut bridge_mode = env
        .get("BRIDGE_MODE")
        .map(|s| s == "1" || s == "true")
        .unwrap_or(false);
    let mut explicit_token = env
        .get("BRIDGE_TOKEN")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut no_auth = false;
    let mut ui_url = env
        .get("OFFICE_OF_AGENTS_UI_URL")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let mut open_browser = false;
    let mut extra_origins: Vec<String> = env
        .get("ALLOWED_ORIGINS")
        .map(|s| {
            s.split(',')
                .map(|x| x.trim().to_string())
                .filter(|x| !x.is_empty())
                .collect()
        })
        .unwrap_or_default();

    let mut i = 0;
    while i < argv.len() {
        let arg = argv[i].as_str();
        match arg {
            "--bridge" => bridge_mode = true,
            "--no-auth" => no_auth = true,
            "--open" => open_browser = true,
            "--no-open" => open_browser = false,
            "--port" if i + 1 < argv.len() => {
                i += 1;
                if let Ok(p) = argv[i].trim().parse::<u16>() {
                    if p > 0 {
                        port = p;
                    }
                }
            }
            "--token" if i + 1 < argv.len() => {
                i += 1;
                let t = argv[i].trim().to_string();
                explicit_token = if t.is_empty() { None } else { Some(t) };
            }
            "--ui" if i + 1 < argv.len() => {
                i += 1;
                let u = argv[i].trim().to_string();
                ui_url = if u.is_empty() { None } else { Some(u) };
            }
            "--allow-origin" if i + 1 < argv.len() => {
                i += 1;
                for item in argv[i]
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    extra_origins.push(item);
                }
            }
            _ => {}
        }
        i += 1;
    }

    if let Some(ref u) = ui_url {
        if let Some(origin) = extract_origin(u) {
            if !extra_origins.contains(&origin) {
                extra_origins.push(origin);
            }
        }
    }

    let token = if no_auth {
        None
    } else {
        explicit_token.or_else(|| {
            if bridge_mode {
                Some(generate_hex_token(16))
            } else {
                None
            }
        })
    };

    BridgeCliOptions {
        port,
        bridge_mode,
        token,
        ui_url,
        extra_origins,
        open_browser,
    }
}

fn extract_origin(raw_url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(raw_url.trim()).ok()?;
    let scheme = parsed.scheme();
    let host = parsed.host_str()?;
    match parsed.port() {
        Some(port) => Some(format!("{}://{}:{}", scheme, host, port)),
        None => Some(format!("{}://{}", scheme, host)),
    }
}

pub fn is_allowed_bridge_origin(origin: Option<&str>, extra_origins: &[String]) -> bool {
    let Some(origin_str) = origin.map(str::trim).filter(|s| !s.is_empty()) else {
        return true;
    };

    let Ok(parsed) = reqwest::Url::parse(origin_str) else {
        return false;
    };

    let scheme = parsed.scheme();
    let host = parsed.host_str().unwrap_or("").to_lowercase();

    if extra_origins.iter().any(|o| o == origin_str) {
        return true;
    }

    // Native Tauri WebView origins
    if (scheme == "tauri" || scheme == "http" || scheme == "https")
        && (host == "tauri.localhost" || (scheme == "tauri" && host == "localhost"))
    {
        return true;
    }

    if (scheme == "http" || scheme == "https")
        && (host == "localhost" || host == "127.0.0.1" || host == "[::1]")
    {
        return true;
    }

    if scheme == "https" && (host == "vercel.app" || host.ends_with(".vercel.app")) {
        return true;
    }

    false
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn extract_token_from_request(headers: &HeaderMap, query: Option<&str>) -> String {
    if let Some(auth_val) = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
    {
        let lower = auth_val.to_lowercase();
        if lower.starts_with("bearer ") {
            let trimmed = auth_val[7..].trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }

    if let Some(q) = query {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                if k == "token" {
                    let trimmed = v.trim();
                    if !trimmed.is_empty() {
                        return url_decode_simple(trimmed);
                    }
                }
            }
        }
    }

    String::new()
}

fn url_decode_simple(raw: &str) -> String {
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
        if bytes[i] == b'+' {
            out.push(b' ');
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

pub fn is_authorized_bridge_request(
    expected_token: Option<&str>,
    headers: &HeaderMap,
    query: Option<&str>,
) -> bool {
    let Some(expected) = expected_token.filter(|s| !s.is_empty()) else {
        return true;
    };
    let provided = extract_token_from_request(headers, query);
    if provided.is_empty() {
        return false;
    }
    constant_time_eq(provided.as_bytes(), expected.as_bytes())
}

pub fn build_paired_ui_url(ui_url: &str, bridge_url: &str, token: Option<&str>) -> String {
    let clean_ui = ui_url.split('#').next().unwrap_or(ui_url);
    let mut parts = vec![format!("bridge={}", encode_component(bridge_url))];
    if let Some(t) = token.filter(|s| !s.is_empty()) {
        parts.push(format!("token={}", encode_component(t)));
    }
    format!("{}#{}", clean_ui, parts.join("&"))
}

fn encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

pub fn apply_cors_headers(
    out_headers: &mut HeaderMap,
    origin: Option<&str>,
    ask_pna: bool,
    extra_origins: &[String],
) {
    if let Some(orig) = origin {
        if is_allowed_bridge_origin(Some(orig), extra_origins) {
            if let Ok(val) = HeaderValue::from_str(orig) {
                out_headers.insert(axum::http::header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
                out_headers.insert(
                    axum::http::header::VARY,
                    HeaderValue::from_static("Origin"),
                );
                out_headers.insert(
                    axum::http::header::ACCESS_CONTROL_ALLOW_METHODS,
                    HeaderValue::from_static("GET,POST,PATCH,DELETE,OPTIONS"),
                );
                out_headers.insert(
                    axum::http::header::ACCESS_CONTROL_ALLOW_HEADERS,
                    HeaderValue::from_static("Content-Type, Authorization"),
                );
                if ask_pna {
                    out_headers.insert(
                        axum::http::header::HeaderName::from_static(
                            "access-control-allow-private-network",
                        ),
                        HeaderValue::from_static("true"),
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_bridge_cli_args_handles_flags_and_env() {
        let env = HashMap::from([
            ("PORT".into(), "4310".into()),
            ("BRIDGE_MODE".into(), "0".into()),
        ]);
        let opts = parse_bridge_cli_args(
            &[
                "--bridge".into(),
                "--token".into(),
                "secret-123".into(),
                "--ui".into(),
                "https://preview.example.com/app".into(),
                "--port".into(),
                "4999".into(),
            ],
            &env,
        );
        assert_eq!(opts.port, 4999);
        assert!(opts.bridge_mode);
        assert_eq!(opts.token.as_deref(), Some("secret-123"));
        assert!(opts
            .extra_origins
            .contains(&"https://preview.example.com".to_string()));

        let no_auth = parse_bridge_cli_args(&["--bridge".into(), "--no-auth".into()], &env);
        assert_eq!(no_auth.token, None);
    }

    #[test]
    fn is_allowed_bridge_origin_checks_local_tauri_vercel_and_blocks_evil() {
        assert!(is_allowed_bridge_origin(Some("http://localhost:5173"), &[]));
        assert!(is_allowed_bridge_origin(Some("http://127.0.0.1:4310"), &[]));
        assert!(is_allowed_bridge_origin(Some("http://tauri.localhost"), &[]));
        assert!(is_allowed_bridge_origin(Some("tauri://localhost"), &[]));
        assert!(is_allowed_bridge_origin(
            Some("https://office-of-agents-ui.vercel.app"),
            &[]
        ));
        assert!(is_allowed_bridge_origin(
            Some("https://custom.internal"),
            &["https://custom.internal".into()]
        ));
        assert!(!is_allowed_bridge_origin(Some("https://evil.com"), &[]));
        assert!(!is_allowed_bridge_origin(
            Some("http://office-of-agents.vercel.app"),
            &[]
        ));
    }

    #[test]
    fn is_authorized_bridge_request_checks_bearer_and_query_token() {
        let mut h = HeaderMap::new();
        h.insert(
            axum::http::header::AUTHORIZATION,
            HeaderValue::from_static("Bearer topsecret"),
        );
        assert!(is_authorized_bridge_request(Some("topsecret"), &h, None));
        assert!(!is_authorized_bridge_request(Some("wrong"), &h, None));

        let empty = HeaderMap::new();
        assert!(is_authorized_bridge_request(
            Some("topsecret"),
            &empty,
            Some("foo=1&token=topsecret")
        ));
        assert!(!is_authorized_bridge_request(
            Some("topsecret"),
            &empty,
            Some("token=wrong")
        ));
        assert!(is_authorized_bridge_request(None, &empty, None));
    }

    #[test]
    fn build_paired_ui_url_places_token_in_hash_fragment() {
        let built = build_paired_ui_url(
            "https://office-of-agents.vercel.app/#old",
            "http://127.0.0.1:4310",
            Some("tok_abc"),
        );
        assert!(built.starts_with("https://office-of-agents.vercel.app/#"));
        assert!(built.contains("token=tok_abc"));
        let before_hash = built.split('#').next().unwrap();
        assert!(!before_hash.contains("tok_abc"));
    }
}

use crate::models::UploadedImageAttachment;
use base64::Engine;
use rand::RngCore;
use regex::Regex;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const MAX_UPLOAD_BYTES: usize = 10 * 1024 * 1024;

fn data_url_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)^data:(image/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$")
            .unwrap()
    })
}

fn safe_filename_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^[A-Za-z0-9._-]+$").unwrap())
}

fn attached_path_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\[Attached image file:\s*([^\]]+)\]").unwrap())
}

pub fn get_uploads_dir(base_data_dir: Option<&Path>) -> PathBuf {
    if let Ok(override_dir) = std::env::var("OFFICE_OF_AGENTS_DATA_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed).join("uploads");
        }
    }
    if let Some(dir) = base_data_dir {
        return dir.join("uploads");
    }
    std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("data")
        .join("uploads")
}

pub fn save_uploaded_image(
    name: Option<&str>,
    data_url: &str,
    uploads_dir: &Path,
) -> Result<UploadedImageAttachment, String> {
    let raw = data_url.trim();
    let caps = data_url_re()
        .captures(raw)
        .ok_or_else(|| "Invalid image payload. Supported formats: PNG, JPEG, WEBP, GIF.".to_string())?;

    let mime_raw = caps.get(1).unwrap().as_str().to_lowercase();
    let mime_type = if mime_raw == "image/jpg" {
        "image/jpeg".to_string()
    } else {
        mime_raw
    };
    let ext = match mime_type.as_str() {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/webp" => "webp",
        "image/gif" => "gif",
        _ => "png",
    };

    let b64_clean: String = caps
        .get(2)
        .unwrap()
        .as_str()
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(b64_clean.as_bytes())
        .map_err(|_| "Invalid base64 image payload.".to_string())?;

    if decoded.is_empty() {
        return Err("Uploaded image is empty.".to_string());
    }
    if decoded.len() > MAX_UPLOAD_BYTES {
        return Err("Uploaded image exceeds the 10 MB limit.".to_string());
    }

    fs::create_dir_all(uploads_dir)
        .map_err(|e| format!("Failed to create uploads dir: {}", e))?;

    let mut rand_bytes = [0u8; 6];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let id: String = rand_bytes.iter().map(|b| format!("{:02x}", b)).collect();
    let stamp = chrono::Utc::now().timestamp_millis();
    let filename = format!("{}-{}.{}", stamp, id, ext);
    let file_path = uploads_dir.join(&filename);
    fs::write(&file_path, &decoded)
        .map_err(|e| format!("Failed to persist image upload: {}", e))?;

    let display_name = name
        .and_then(|n| {
            let trimmed = n.trim();
            if trimmed.is_empty() {
                None
            } else {
                Path::new(trimmed)
                    .file_name()
                    .and_then(|f| f.to_str())
                    .map(|s| s.chars().take(120).collect::<String>())
            }
        })
        .unwrap_or_else(|| filename.clone());

    Ok(UploadedImageAttachment {
        id,
        filename: filename.clone(),
        name: display_name,
        mime_type,
        size_bytes: decoded.len(),
        url: format!("/api/uploads/{}", filename),
        file_path: file_path.to_string_lossy().to_string(),
    })
}

pub fn resolve_safe_upload_path(
    filename: &str,
    uploads_dir: &Path,
) -> Option<(PathBuf, &'static str)> {
    let clean = filename.trim();
    if clean.is_empty() || clean.contains("..") || !safe_filename_re().is_match(clean) {
        return None;
    }
    let dir_canon = fs::canonicalize(uploads_dir).ok()?;
    let candidate = uploads_dir.join(clean);
    let file_canon = fs::canonicalize(&candidate).ok()?;
    if !file_canon.starts_with(&dir_canon) || !file_canon.is_file() {
        return None;
    }
    let ext = file_canon
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => return None,
    };
    Some((file_canon, mime))
}

pub fn extract_attached_image_paths(text: &str, uploads_dir: &Path) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    let Ok(dir_canon) = fs::canonicalize(uploads_dir) else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for caps in attached_path_re().captures_iter(text) {
        let raw_path = caps.get(1).map(|m| m.as_str().trim()).unwrap_or("");
        if raw_path.is_empty() {
            continue;
        }
        if let Ok(resolved) = fs::canonicalize(raw_path) {
            if resolved.starts_with(&dir_canon) && resolved.is_file() {
                let s = resolved.to_string_lossy().to_string();
                if seen.insert(s.clone()) {
                    out.push(s);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn save_resolve_extract_and_block_traversal() {
        let tmp = tempfile::tempdir().expect("temp dir");
        let uploads_dir = tmp.path().join("uploads");
        let one_px_png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
        let saved = save_uploaded_image(Some("shot.png"), one_px_png, &uploads_dir)
            .expect("upload succeeds");
        assert!(saved.url.starts_with("/api/uploads/"));
        assert!(Path::new(&saved.file_path).exists());

        let (resolved, mime) =
            resolve_safe_upload_path(&saved.filename, &uploads_dir).expect("safe resolve");
        assert_eq!(mime, "image/png");
        assert!(resolved.exists());

        assert!(resolve_safe_upload_path("../secret.png", &uploads_dir).is_none());
        assert!(resolve_safe_upload_path("..\\secret.png", &uploads_dir).is_none());
        assert!(resolve_safe_upload_path("bad/name.png", &uploads_dir).is_none());

        let prompt = format!(
            "Check this screenshot:\n![shot.png]({})\n[Attached image file: {}]\n[Attached image file: C:\\Windows\\win.ini]",
            saved.url, saved.file_path
        );
        let extracted = extract_attached_image_paths(&prompt, &uploads_dir);
        assert_eq!(extracted.len(), 1);
    }
}

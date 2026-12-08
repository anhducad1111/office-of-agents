import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UploadedImageAttachment } from '../shared/types.js';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\r\n]+)$/i;
const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const ATTACHED_PATH_RE = /\[Attached image file:\s*([^\]]+)\]/gi;

export function getUploadsDir(): string {
  const dataDir = process.env.OFFICE_OF_AGENTS_DATA_DIR
    ? path.resolve(process.env.OFFICE_OF_AGENTS_DATA_DIR)
    : path.resolve(process.cwd(), 'data');
  return path.join(dataDir, 'uploads');
}

/**
 * Validate and persist a base64 image data URL into `<DATA_DIR>/uploads/`
 * so both the browser UI and local CLI agents (via `--add-dir` / `-i`) can inspect it.
 */
export function saveUploadedImage(params: {
  name?: string;
  dataUrl: string;
}): UploadedImageAttachment {
  const raw = (params.dataUrl || '').trim();
  const match = DATA_URL_RE.exec(raw);
  if (!match) {
    throw new Error('Invalid image payload. Supported formats: PNG, JPEG, WEBP, GIF.');
  }

  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const ext = MIME_TO_EXT[mimeType] || 'png';
  const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  if (buf.length === 0) {
    throw new Error('Uploaded image is empty.');
  }
  if (buf.length > MAX_UPLOAD_BYTES) {
    throw new Error('Uploaded image exceeds the 10 MB limit.');
  }

  const dir = getUploadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const id = crypto.randomBytes(6).toString('hex');
  const filename = `${Date.now()}-${id}.${ext}`;
  const filePath = path.join(dir, filename);
  fs.writeFileSync(filePath, buf);

  const rawName = path.basename((params.name || '').trim() || filename);
  const safeDisplayName = rawName.slice(0, 120) || filename;

  return {
    id,
    filename,
    name: safeDisplayName,
    mimeType,
    sizeBytes: buf.length,
    url: `/api/uploads/${filename}`,
    filePath,
  };
}

/**
 * Resolve a requested upload filename safely within `getUploadsDir()` (blocks path traversal).
 */
export function resolveSafeUploadPath(
  filename: string
): { filePath: string; mimeType: string } | null {
  const clean = (filename || '').trim();
  if (!clean || !SAFE_FILENAME_RE.test(clean) || clean.includes('..')) {
    return null;
  }
  const uploadsDir = path.resolve(getUploadsDir());
  const resolved = path.resolve(uploadsDir, clean);
  if (!resolved.startsWith(uploadsDir + path.sep) && resolved !== uploadsDir) {
    return null;
  }
  if (!fs.existsSync(resolved)) {
    return null;
  }
  const ext = path.extname(resolved).toLowerCase();
  const mimeType = EXT_TO_MIME[ext];
  if (!mimeType) return null;
  return { filePath: resolved, mimeType };
}

/**
 * Extract valid uploaded image file paths referenced via `[Attached image file: <path>]`.
 */
export function extractAttachedImagePaths(text: string): string[] {
  if (!text) return [];
  const uploadsDir = path.resolve(getUploadsDir());
  const seen = new Set<string>();
  const results: string[] = [];
  for (const match of text.matchAll(ATTACHED_PATH_RE)) {
    const rawPath = (match[1] || '').trim();
    if (!rawPath) continue;
    const resolved = path.resolve(rawPath);
    if (
      (resolved.startsWith(uploadsDir + path.sep) || resolved === uploadsDir) &&
      !seen.has(resolved) &&
      fs.existsSync(resolved)
    ) {
      seen.add(resolved);
      results.push(resolved);
    }
  }
  return results;
}

import React, { useRef } from 'react';
import { ImagePlus, Loader2, X } from 'lucide-react';
import type { UploadedImageAttachment } from '../../shared/types';
import { resolveApiAssetUrl, roomApi } from '../api/roomClient';

const ALLOWED_IMAGE_RE = /^image\/(png|jpeg|jpg|webp|gif)$/i;

export function extractImageFilesFromClipboard(e: React.ClipboardEvent): File[] {
  const items = e.clipboardData?.items;
  if (!items) return [];
  const files: File[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === 'file' && ALLOWED_IMAGE_RE.test(item.type)) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  return files;
}

export function extractImageFilesFromDrop(e: React.DragEvent): File[] {
  const list = e.dataTransfer?.files;
  if (!list || list.length === 0) return [];
  const files: File[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const f = list[i];
    if (ALLOWED_IMAGE_RE.test(f.type)) {
      files.push(f);
    }
  }
  return files;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error(`Could not read image "${file.name}"`));
      }
    };
    reader.onerror = () => reject(new Error(`Could not read image "${file.name}"`));
    reader.readAsDataURL(file);
  });
}

export async function uploadImageFileList(
  files: File[],
  onError?: (msg: string) => void
): Promise<UploadedImageAttachment[]> {
  const uploaded: UploadedImageAttachment[] = [];
  for (const file of files) {
    if (!ALLOWED_IMAGE_RE.test(file.type)) {
      onError?.(`Unsupported image format: ${file.name || file.type}`);
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const res = await roomApi.uploadImage(file.name || 'pasted-image.png', dataUrl);
      if (res.ok && res.attachment) {
        uploaded.push(res.attachment);
      }
    } catch (err) {
      onError?.(err instanceof Error ? err.message : `Failed to upload ${file.name}`);
    }
  }
  return uploaded;
}

/**
 * Append Markdown thumbnails and local file paths so both ChatMessageBody UI
 * and CLI agents (Claude / AGY / Codex) can inspect attached screenshots.
 */
export function composeMessageWithAttachments(
  text: string,
  attachments: UploadedImageAttachment[]
): string {
  const cleanText = text.trim();
  if (attachments.length === 0) return cleanText;
  const blocks = attachments.map((a) => {
    const safeAlt = (a.name || a.filename || 'image').replace(/[\[\]()]/g, '_');
    return `![${safeAlt}](${a.url})\n[Attached image file: ${a.filePath}]`;
  });
  return cleanText ? `${cleanText}\n\n${blocks.join('\n')}` : blocks.join('\n');
}

export const ImageAttachButton: React.FC<{
  disabled?: boolean;
  uploading?: boolean;
  onFiles: (files: File[]) => void;
  title?: string;
}> = ({ disabled = false, uploading = false, onFiles, title = 'Attach image(s) or paste with Ctrl+V' }) => {
  const fileRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={fileRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const picked = Array.from(e.target.files || []);
          if (picked.length > 0) onFiles(picked);
          e.target.value = '';
        }}
      />
      <button
        type="button"
        className="attach-img-btn"
        disabled={disabled || uploading}
        title={title}
        aria-label="Attach images"
        onClick={() => fileRef.current?.click()}
      >
        {uploading ? <Loader2 size={13} className="spin" /> : <ImagePlus size={13} />}
      </button>
    </>
  );
};

export const ImageAttachPreviewStrip: React.FC<{
  attachments: UploadedImageAttachment[];
  onRemove: (id: string) => void;
}> = ({ attachments, onRemove }) => {
  if (attachments.length === 0) return null;
  return (
    <div className="attach-preview-strip">
      {attachments.map((item) => (
        <div key={item.id} className="attach-thumb-chip" title={item.name}>
          <img
            src={resolveApiAssetUrl(item.url)}
            alt={item.name}
            className="attach-thumb-img"
          />
          <button
            type="button"
            className="attach-thumb-remove"
            aria-label={`Remove ${item.name}`}
            onClick={() => onRemove(item.id)}
          >
            <X size={11} />
          </button>
        </div>
      ))}
    </div>
  );
};

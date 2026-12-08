import React, { useEffect, useState } from 'react';
import { Bot, Terminal } from 'lucide-react';
import type { AgentProvider, AgentSession, UploadedImageAttachment } from '../../shared/types';
import { roomApi } from '../api/roomClient';
import { ModalDialog } from './ModalDialog';
import {
  composeMessageWithAttachments,
  extractImageFilesFromClipboard,
  extractImageFilesFromDrop,
  ImageAttachButton,
  ImageAttachPreviewStrip,
  uploadImageFileList,
} from './ImageAttachStrip';

interface SpawnAgentModalProps {
  open: boolean;
  defaultCwd: string;
  recentWorkspaces: string[];
  parentAgent?: AgentSession | null;
  onClose: () => void;
  onAgentSpawned?: (agent: AgentSession) => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

export const SpawnAgentModal: React.FC<SpawnAgentModalProps> = ({
  open,
  defaultCwd,
  recentWorkspaces,
  parentAgent = null,
  onClose,
  onAgentSpawned,
  onNotify,
}) => {
  const [provider, setProvider] = useState<AgentProvider>('claude');
  const [launchMode, setLaunchMode] = useState<'managed' | 'terminal'>('managed');
  const [name, setName] = useState('');
  const [role, setRole] = useState('Software Engineer');
  const [cwd, setCwd] = useState(defaultCwd);
  const [prompt, setPrompt] = useState('');
  const [spawning, setSpawning] = useState(false);
  const [attachments, setAttachments] = useState<UploadedImageAttachment[]>([]);
  const [uploadingImages, setUploadingImages] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  useEffect(() => {
    if (open) {
      if (parentAgent) {
        setProvider(parentAgent.provider);
        setCwd(parentAgent.cwd || defaultCwd);
        setRole('Junior Subagent');
      } else if (!cwd) {
        setCwd(defaultCwd);
      }
    } else {
      setAttachments([]);
      setDragOver(false);
    }
  }, [open, defaultCwd, cwd, parentAgent]);

  const handleAttachFiles = async (files: File[]) => {
    if (files.length === 0) return;
    setUploadingImages(true);
    try {
      const added = await uploadImageFileList(files, (msg) => onNotify('warn', msg));
      if (added.length > 0) {
        setAttachments((prev) => [...prev, ...added]);
      }
    } finally {
      setUploadingImages(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (spawning || uploadingImages) return;
    const fullPrompt = composeMessageWithAttachments(prompt, attachments);
    if (launchMode === 'managed' && !fullPrompt) {
      onNotify('warn', 'Enter an initial task/prompt or attach an image for a managed session.');
      return;
    }
    setSpawning(true);
    try {
      const res = await roomApi.spawnAgent({
        provider,
        launchMode,
        name: name.trim() || `${provider}-${parentAgent ? 'junior' : 'agent'}`,
        role: role.trim() || (parentAgent ? 'Junior Subagent' : 'Engineer'),
        cwd: cwd.trim() || defaultCwd,
        prompt: fullPrompt,
        tier: parentAgent ? 3 : 2,
        parentId: parentAgent?.id,
      });
      if (res.agent && onAgentSpawned) {
        onAgentSpawned(res.agent);
      } else {
        onNotify(
          'success',
          res.detail ||
            `Started new ${provider.toUpperCase()} session "${name.trim() || provider}"`
        );
      }
      setName('');
      setPrompt('');
      setAttachments([]);
      onClose();
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to create session');
    } finally {
      setSpawning(false);
    }
  };

  return (
    <ModalDialog
      open={open}
      title={parentAgent ? `Spawn Junior Under ${parentAgent.name}` : 'Create New AI Session'}
      subtitle={
        parentAgent
          ? `Delegates a Tier 3 Junior worker linked to ${parentAgent.name} (${parentAgent.role})`
          : 'Launch a named Claude Code, Codex, or Gemini/Antigravity session right into the office'
      }
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="spawn-form">
        <div className="provider-toggle">
          {(['claude', 'codex', 'gemini'] as AgentProvider[]).map((p) => (
            <button
              key={p}
              type="button"
              className={`provider-choice p-${p} ${provider === p ? 'is-active' : ''}`}
              onClick={() => setProvider(p)}
            >
              {p === 'claude' ? 'Claude Code' : p === 'codex' ? 'Codex' : 'Gemini / Antigravity'}
            </button>
          ))}
        </div>

        <div className="launch-mode-row">
          <button
            type="button"
            className={`mode-card ${launchMode === 'managed' ? 'is-active' : ''}`}
            onClick={() => setLaunchMode('managed')}
          >
            <strong>Inside Room (Managed)</strong>
            <span>Runs directly in Office of Agents with multi-turn follow-ups & live transcript</span>
          </button>
          <button
            type="button"
            className={`mode-card ${launchMode === 'terminal' ? 'is-active' : ''}`}
            onClick={() => setLaunchMode('terminal')}
          >
            <strong>Open in Terminal (Interactive)</strong>
            <span>Opens a live macOS Terminal window that automatically appears in this room</span>
          </button>
        </div>

        <div className="two-col">
          <label className="field">
            <span>Display Name (Overhead Label)</span>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Cory, Ben, API Lead"
              maxLength={32}
              autoFocus
            />
          </label>
          <label className="field">
            <span>Role</span>
            <input
              type="text"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              placeholder="e.g. Backend, Frontend, Reviewer"
            />
          </label>
        </div>

        <label className="field">
          <span>Workspace Directory</span>
          <input
            type="text"
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder="/path/to/your/repo"
          />
        </label>

        {recentWorkspaces.length > 0 && (
          <div className="quick-prompts">
            {recentWorkspaces.slice(0, 5).map((dir) => {
              const label = dir.split('/').filter(Boolean).pop() || dir;
              return (
                <button
                  key={dir}
                  type="button"
                  className="chip"
                  title={dir}
                  onClick={() => setCwd(dir)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        )}

        <div
          className={`field ${dragOver ? 'is-drag-over' : ''}`}
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes('Files')) {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            const files = extractImageFilesFromDrop(e);
            if (files.length > 0) {
              e.preventDefault();
              setDragOver(false);
              void handleAttachFiles(files);
            } else {
              setDragOver(false);
            }
          }}
        >
          <div className="spawn-prompt-label-row">
            <span>
              Initial Task / Prompt{launchMode === 'terminal' ? ' (optional)' : ''}
            </span>
            <ImageAttachButton
              disabled={spawning}
              uploading={uploadingImages}
              onFiles={(files) => void handleAttachFiles(files)}
            />
          </div>
          <ImageAttachPreviewStrip
            attachments={attachments}
            onRemove={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
          />
          <textarea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onPaste={(e) => {
              const files = extractImageFilesFromClipboard(e);
              if (files.length > 0) {
                e.preventDefault();
                void handleAttachFiles(files);
              }
            }}
            placeholder={
              launchMode === 'terminal'
                ? 'Optional opening prompt — leave blank to open an interactive prompt...'
                : 'Describe what this session should investigate, review, or build… (Ctrl+V to paste image)'
            }
          />
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={
              spawning ||
              uploadingImages ||
              (launchMode === 'managed' && !prompt.trim() && attachments.length === 0)
            }
          >
            {launchMode === 'terminal' ? <Terminal size={14} /> : <Bot size={14} />}
            {spawning
              ? 'Creating…'
              : launchMode === 'terminal'
                ? 'Open in Terminal'
                : 'Start Session at Desk'}
          </button>
        </div>
      </form>
    </ModalDialog>
  );
};

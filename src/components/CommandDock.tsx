import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Briefcase,
  Check,
  Flame,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Loader2,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type {
  AgentProvider,
  AgentSession,
  ProviderCliStatus,
  UploadedImageAttachment,
} from '../../shared/types';
import {
  buildRolePersonaPrompt,
  formatRoleModelLabel,
  type RoleProfile,
} from '../config/roleProfiles';
import { PROVIDER_COLORS } from '../scene/roomLayout';
import {
  basenameOfWorkspacePath,
  dedupeWorkspacePaths,
  normalizeWorkspacePath,
  workspacePathKey,
} from '../../shared/pathUtils';
import { roomApi } from '../api/roomClient';
import { AutoModeToggle, EditAccessToggle } from './EditAccessToggle';
import { HudSelect } from './HudSelect';
import {
  composeMessageWithAttachments,
  extractImageFilesFromClipboard,
  extractImageFilesFromDrop,
  ImageAttachButton,
  ImageAttachPreviewStrip,
  uploadImageFileList,
} from './ImageAttachStrip';

interface CommandDockProps {
  roleProfiles: RoleProfile[];
  cliStatus?: Record<AgentProvider, ProviderCliStatus>;
  hasRightDrawer?: boolean;
  defaultCwd: string;
  recentWorkspaces: string[];
  onOpenRoleSetup: () => void;
  onAgentSpawned: (agent: AgentSession) => void;
  onNotify: (level: 'info' | 'success' | 'warn' | 'error', text: string) => void;
}

const CUSTOM_FOLDERS_KEY = 'office-of-agents-custom-folders-v1';
const ADD_FOLDER_SENTINEL = '__ADD_NEW_FOLDER__';

function loadSavedFolders(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CUSTOM_FOLDERS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const deduped = dedupeWorkspacePaths(
      parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    );
    return deduped;
  } catch {
    return [];
  }
}

function saveCustomFolders(list: string[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      CUSTOM_FOLDERS_KEY,
      JSON.stringify(dedupeWorkspacePaths(list).slice(0, 24))
    );
  } catch {
    // ignore storage errors
  }
}

function shortRepoLabel(cwd: string): string {
  return basenameOfWorkspacePath(cwd) || cwd || '~';
}

export const CommandDock: React.FC<CommandDockProps> = ({
  roleProfiles,
  cliStatus,
  hasRightDrawer = false,
  defaultCwd,
  recentWorkspaces,
  onOpenRoleSetup,
  onAgentSpawned,
  onNotify,
}) => {
  const [selectedRoleId, setSelectedRoleId] = useState<string>(
    () => roleProfiles[0]?.id || ''
  );
  const [cwd, setCwd] = useState(defaultCwd);
  const [customFolders, setCustomFolders] = useState<string[]>(() => loadSavedFolders());
  const [addingFolder, setAddingFolder] = useState(false);
  const [newFolderInput, setNewFolderInput] = useState('');
  const [createIfMissing, setCreateIfMissing] = useState(true);
  const [folderBusy, setFolderBusy] = useState(false);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);

  // Keep selectedRoleId valid if user deletes/resets role profiles
  const activeProfile = useMemo<RoleProfile>(
    () =>
      roleProfiles.find((p) => p.id === selectedRoleId) ||
      roleProfiles[0] || {
        id: 'role-dev',
        role: 'Dev',
        shortLabel: 'Developer',
        intro: 'Senior software developer focused on clean production code.',
        skills: ['Feature Implementation'],
        provider: 'claude',
        model: 'sonnet',
        effort: 'medium',
      },
    [roleProfiles, selectedRoleId]
  );

  useEffect(() => {
    if (!roleProfiles.some((p) => p.id === selectedRoleId) && roleProfiles[0]) {
      setSelectedRoleId(roleProfiles[0].id);
    }
  }, [roleProfiles, selectedRoleId]);

  useEffect(() => {
    if ((!cwd || cwd === '~') && defaultCwd && defaultCwd !== '~') {
      setCwd(defaultCwd);
    }
  }, [defaultCwd, cwd]);

  const workspaceChoices = useMemo(() => {
    return dedupeWorkspacePaths([...customFolders, ...recentWorkspaces, defaultCwd, cwd]);
  }, [customFolders, recentWorkspaces, defaultCwd, cwd]);

  const rememberAndSelectFolder = (resolvedPath: string) => {
    const canonical = normalizeWorkspacePath(resolvedPath);
    const canonicalKey = workspacePathKey(canonical);
    setCwd(canonical);
    setCustomFolders((prev) => {
      const next = [canonical, ...prev.filter((p) => workspacePathKey(p) !== canonicalKey)];
      saveCustomFolders(next);
      return next;
    });
    setNewFolderInput('');
    setAddingFolder(false);
  };

  const handleAddFolder = async () => {
    const raw = newFolderInput.trim();
    if (!raw || folderBusy) return;
    setFolderBusy(true);
    try {
      const res = await roomApi.ensureFolder(raw, createIfMissing);
      if (res.ok && res.path) {
        rememberAndSelectFolder(res.path);
        onNotify(
          'success',
          res.created
            ? `Created & selected folder ${shortRepoLabel(res.path)}`
            : `Added folder ${shortRepoLabel(res.path)}`
        );
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not add folder');
    } finally {
      setFolderBusy(false);
    }
  };

  const handleBrowseFolder = async () => {
    if (folderBusy) return;
    setFolderBusy(true);
    try {
      const res = await roomApi.pickFolder();
      if (res.ok && res.path) {
        rememberAndSelectFolder(res.path);
        onNotify('success', `Selected folder ${shortRepoLabel(res.path)}`);
      } else if (!res.canceled && res.detail) {
        onNotify('warn', res.detail);
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not open folder picker');
    } finally {
      setFolderBusy(false);
    }
  };

  const [allowEdits, setAllowEdits] = useState(true);
  const [autoMode, setAutoMode] = useState(false);
  const [attachments, setAttachments] = useState<UploadedImageAttachment[]>([]);
  const [uploadingImages, setUploadingImages] = useState(false);
  const [dragOver, setDragOver] = useState(false);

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
    const cleanPrompt = prompt.trim();
    if ((!cleanPrompt && attachments.length === 0) || busy || uploadingImages) return;

    const sentAttachments = [...attachments];
    const fullPrompt = composeMessageWithAttachments(cleanPrompt, sentAttachments);

    // Launch a brand-new specialist using the exact AI Engine, Model, Effort & Persona bound to the selected Role!
    setBusy(true);
    try {
      const res = await roomApi.spawnAgent({
        provider: activeProfile.provider,
        model: activeProfile.model.trim() || undefined,
        effort: activeProfile.effort,
        persona: buildRolePersonaPrompt(activeProfile),
        role: activeProfile.role,
        name: '',
        cwd: cwd || defaultCwd,
        prompt: fullPrompt,
        launchMode: 'managed',
        allowEdits: allowEdits || autoMode,
        autoMode,
      });
      if (res.ok && res.agent) {
        setPrompt('');
        setAttachments([]);
        onAgentSpawned(res.agent);
      } else {
        onNotify('warn', res.detail || 'Could not launch new agent session');
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to start new session');
    } finally {
      setBusy(false);
    }
  };

  const activePalette = PROVIDER_COLORS[activeProfile.provider];
  const activeCli = cliStatus?.[activeProfile.provider];
  const activeCliUnavailable = Boolean(activeCli && (!activeCli.installed || !activeCli.runnable));
  const modelDisplay = formatRoleModelLabel(activeProfile);
  const effortDisplay =
    activeProfile.effort[0].toUpperCase() + activeProfile.effort.slice(1);

  const cliReadyCount = cliStatus
    ? (['claude', 'codex', 'gemini'] as AgentProvider[]).filter((p) => cliStatus[p]?.ready).length
    : null;
  const cliHealthTone =
    cliReadyCount === null
      ? ''
      : cliReadyCount === 3
        ? 'is-ok'
        : cliReadyCount > 0
          ? 'is-warn'
          : 'is-err';
  const cliHealthTitle = cliStatus
    ? `CLI Health: ${cliReadyCount}/3 ready (${(['claude', 'codex', 'gemini'] as AgentProvider[])
        .map((p) => `${cliStatus[p].label}: ${cliStatus[p].status.replace('_', ' ')}`)
        .join(' · ')}) — click to configure roles or run healthcheck`
    : 'Configure Roles, AI engines, models, and run CLI healthcheck';

  return (
    <section
      className={`command-dock ${hasRightDrawer ? 'has-right-drawer' : ''}`}
      aria-label="Start New Agent Session or Chat"
    >
      {/* Top Role-First Selector Bar */}
      <div className="command-dock-bar">
        {/* Primary Role Selector */}
        <HudSelect
          className="dock-role-primary"
          ariaLabel="Role"
          title="Select specialist role"
          icon={<Briefcase size={12} />}
          value={activeProfile.id}
          dropUp
          options={roleProfiles.map((p) => ({
            value: p.id,
            label: p.role,
          }))}
          onChange={(nextId) => setSelectedRoleId(nextId)}
        />

        {/* Auto-Bound AI Engine + Exact Model + Effort Badge (click to customize role mapping) */}
        <button
          type="button"
          className={`dock-bound-model-pill ${activeCliUnavailable ? 'is-unavailable' : ''}`}
          title={
            activeCliUnavailable
              ? `${activeCli?.detail} — click to switch AI engine or run healthcheck`
              : `${activeProfile.role} runs on ${activePalette.label} (${modelDisplay}, ${effortDisplay} effort) — click to edit role models`
          }
          onClick={onOpenRoleSetup}
        >
          {activeCliUnavailable ? (
            <>
              <AlertTriangle size={11} />
              <strong>{activePalette.label}</strong>
              <span className="dock-bound-sep">·</span>
              <span>Not installed</span>
            </>
          ) : (
            <>
              <span className="dot" style={{ background: activePalette.primary }} />
              <strong>{activePalette.label}</strong>
              <span className="dock-bound-sep">·</span>
              <span className="dock-bound-model mono">{modelDisplay}</span>
              <span className="dock-bound-sep">·</span>
              <span className="dock-bound-effort">
                <Flame size={10} />
                {effortDisplay}
              </span>
            </>
          )}
        </button>

        {/* Configure Role-Model Mappings & CLI Healthcheck */}
        <button
          type="button"
          className="dock-mini-btn"
          title={cliHealthTitle}
          onClick={onOpenRoleSetup}
        >
          <SlidersHorizontal size={12} />
          <span>Roles</span>
          {cliReadyCount !== null && (
            <span className={`roles-health-dot ${cliHealthTone}`} aria-label={`${cliReadyCount} of 3 CLIs ready`} />
          )}
        </button>

        <EditAccessToggle allowed={allowEdits || autoMode} onChange={(v) => { setAllowEdits(v); if (!v) setAutoMode(false); }} compact scope="the next session" />
        <AutoModeToggle allowed={autoMode} onChange={(v) => { setAutoMode(v); if (v) setAllowEdits(true); }} scope="the next session" />

        {/* Folder Picker + Quick Add New Folder */}
        <div className="dock-folder-group">
          <HudSelect
            ariaLabel="Workspace Folder"
            title={cwd || defaultCwd}
            icon={<FolderGit2 size={12} />}
            value={cwd}
            dropUp
            menuAlign="right"
            options={[
              ...workspaceChoices.map((dir) => ({
                value: dir,
                label: shortRepoLabel(dir),
                title: dir,
              })),
              {
                value: ADD_FOLDER_SENTINEL,
                label: '+ Add / Browse Folder...',
                dividerBefore: true,
                accent: true,
              },
            ]}
            onChange={(nextVal) => {
              if (nextVal === ADD_FOLDER_SENTINEL) {
                setAddingFolder(true);
                window.setTimeout(() => folderInputRef.current?.focus(), 0);
                return;
              }
              setCwd(nextVal);
            }}
          />
          <button
            type="button"
            className={`dock-folder-add-btn ${addingFolder ? 'is-active' : ''}`}
            title="Add or create a new working folder"
            aria-label="Add working folder"
            onClick={() => {
              setAddingFolder((v) => !v);
              window.setTimeout(() => folderInputRef.current?.focus(), 0);
            }}
          >
            <FolderPlus size={12} />
          </button>
        </div>
      </div>

      {/* Inline Add / Create / Browse Working Folder Row */}
      {addingFolder && (
        <div className="dock-add-folder-row">
          <input
            ref={folderInputRef}
            type="text"
            className="dock-folder-input mono"
            value={newFolderInput}
            onChange={(e) => setNewFolderInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleAddFolder();
              } else if (e.key === 'Escape') {
                setAddingFolder(false);
              }
            }}
            placeholder="Type folder path (e.g. ~/projects/new-app)…"
            disabled={folderBusy}
          />
          <label
            className="dock-create-toggle"
            title="Create the directory on disk if it does not exist yet"
          >
            <input
              type="checkbox"
              checked={createIfMissing}
              onChange={(e) => setCreateIfMissing(e.target.checked)}
            />
            <span>Create if new</span>
          </label>
          <button
            type="button"
            className="dock-mini-btn"
            disabled={folderBusy}
            title="Pick a folder using native Finder dialog"
            onClick={() => void handleBrowseFolder()}
          >
            <FolderOpen size={12} /> Browse
          </button>
          <button
            type="button"
            className="dock-mini-btn is-accent"
            disabled={folderBusy || !newFolderInput.trim()}
            onClick={() => void handleAddFolder()}
          >
            <Check size={12} /> Add
          </button>
          <button
            type="button"
            className="dock-folder-close-btn"
            aria-label="Cancel add folder"
            onClick={() => setAddingFolder(false)}
          >
            <X size={12} />
          </button>
        </div>
      )}

      <ImageAttachPreviewStrip
        attachments={attachments}
        onRemove={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
      />

      {/* Prompt Composer Row */}
      <form
        className={`command-dock-form ${dragOver ? 'is-drag-over' : ''}`}
        onSubmit={handleSubmit}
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
        <ImageAttachButton
          disabled={busy || activeCliUnavailable}
          uploading={uploadingImages}
          onFiles={(files) => void handleAttachFiles(files)}
        />
        <textarea
          ref={inputRef}
          rows={1}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onPaste={(e) => {
            const files = extractImageFilesFromClipboard(e);
            if (files.length > 0) {
              e.preventDefault();
              void handleAttachFiles(files);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void handleSubmit(e);
            }
          }}
          placeholder={
            activeCliUnavailable
              ? `${activePalette.label} CLI is not installed on this PC — click Roles to switch AI engine…`
              : `Ask ${activeProfile.role} (${activePalette.label} · ${modelDisplay}) to start a task in ${shortRepoLabel(cwd || defaultCwd)}… (Ctrl+V for image)`
          }
          disabled={busy || activeCliUnavailable}
        />
        <button
          type="submit"
          className="dock-send-btn"
          disabled={
            busy ||
            uploadingImages ||
            activeCliUnavailable ||
            (!prompt.trim() && attachments.length === 0)
          }
          title={
            activeCliUnavailable
              ? `${activePalette.label} CLI is not installed on this PC`
              : `Launch ${activeProfile.role} using ${activePalette.label} (${modelDisplay})`
          }
        >
          {busy ? <Loader2 size={15} className="spin" /> : <ArrowUp size={15} />}
          <span>{busy ? 'Starting…' : 'Run'}</span>
        </button>
      </form>
    </section>
  );
};

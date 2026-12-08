# 4-Tier Local Multi-Agent Office — `/goal` Architecture Blueprint

**Author:** Duke Nguyen (`duc.nguyen@onethesis.com`)  
**Date:** 2026-12-07  
**Repository:** `office-of-agents` (`main`)  
**Scope:** End-to-end engineering blueprint for adapting this standalone repository into a Windows-compatible, account-agnostic, 4-tier visual workflow monitor and orchestrator for **Antigravity (`agy`)** and **Claude Code**.

---

## 1. System Overview

### 1.1 Organizational Hierarchy (4 Tiers)
1. **Tier 0 — Director (`Duke Nguyen`)**: Strategic oversight at the GM/Command Corner, floor-wide visibility, manual overrides, and approval authority.
2. **Tier 1 — Two Pinned Senior Coordinators (`Claude Main`, `AGY Main`)**: Permanent command desks positioned directly below the Director Corner. Each Senior searches and recalls historical local sessions, extracts context locally without spending tokens, decomposes objectives, and delegates work to Middle Executors.
3. **Tier 2 — Middle Executors (Main Conversations)**: Top-level Antigravity conversations (`nesting_depth = 0`) and Claude Code main threads (`!isSidechain`) that retain domain/feature context and spawn or supervise Junior Subagents.
4. **Tier 3 — Junior Workers (Subagents)**: Child Antigravity trajectories (`parent_conversation_id != ''` / `nesting_depth >= 1`) and Claude Code subagents (`subagents/agent-*.jsonl` + `.meta.json` or inline `isSidechain` / `Agent` / `Task` tool invocations) executing scoped tasks and reporting results back to their parent desk.

### 1.2 Account-Agnostic Local Read vs. Active-Account Dispatch
All local observation, hierarchy reconstruction, historical search, and context summarization **must remain 100% account-agnostic** so switching between multiple Antigravity or Claude accounts never disrupts visibility:

| Layer | Local Data Sources | Quota / Account Dependency |
| :--- | :--- | :--- |
| **Read / Recall / Hierarchy** | `%USERPROFILE%\.gemini\antigravity\conversation_summaries.db`, `brain\<id>\.system_generated\logs\transcript.jsonl`, `annotations\*.pbtxt`, `%USERPROFILE%\.claude\history.jsonl`, `%USERPROFILE%\.claude\projects\*\*.jsonl`, `%USERPROFILE%\.claude\sessions\*.json`, `%USERPROFILE%\.codex\state_5.sqlite` | **Zero quota, account-agnostic.** |
| **Active Account Probe** | `%USERPROFILE%\.claude.json` (`oauthAccount` display metadata only), `ANTHROPIC_API_KEY`, `~/.codex/auth.json`, `agy models`, `daemon\hub_*.json` | **Zero LLM turn quota.** Never expose tokens/credentials in API/WS payloads. |
| **Dispatch / Resume Turns** | `claude --resume`, `agy --conversation <id> -p`, `codex exec`, `ConversationService/CreateConversation` (with non-empty prompt) | **Consumes active-account quota** via `assertQuotaDispatchGate()`. |

---

## 2. Verified Local Storage Contracts

### 2.1 Antigravity (`%USERPROFILE%\.gemini\antigravity`)
Verified directly against `conversation_summaries.db` (WAL mode, 21 columns, no account/email column):
- **Core columns**: `conversation_id`, `title`, `preview`, `step_count`, `last_modified_time`, `workspace_uris`, `status`, `source`, `project_id`, `agent_name`, `parent_conversation_id`, `nesting_depth`, `not_fully_idle`, `killed`, `last_user_input_time`, `group_id`.
- **Full-text search**: `conversations_fts` FTS5 virtual table indexing `title`, `workspace`, `project`, `user_body`, `agent_body`.
- **Brain transcript (`brain/<id>/.system_generated/logs/transcript.jsonl`)**: Uses `created_at` (not `timestamp`/`createdAt`), `type: 'USER_INPUT' | 'PLANNER_RESPONSE' | 'GENERIC' | 'SYSTEM_MESSAGE' | 'CHECKPOINT'`, `model`, `tool_calls: [{ name, args }]`, `content`, and `thinking`.
- **Local Language Server (`ConversationService`)**: Exposed on `ANTIGRAVITY_LS_ADDRESS` (`x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN`) or discovered via live PIDs in `daemon/hub_*.json` (`{ pid, httpPort, csrfToken }`). Supports `ListConversations`, `GetConversation`, `CreateConversation`, `UpdateConversation` (note: resuming an existing conversation with a new prompt uses `agy --conversation <id> -p`).

### 2.2 Claude Code (`%USERPROFILE%\.claude`)
Verified directly against local project logs:
- **Main session logs**: `projects/<project-slug>/<sessionId>.jsonl` (observed up to **218 MB** — **must** use bounded head `32 KB` + tail `128 KB` reads + `(mtimeMs, size)` cache, never `fs.readFileSync` on the full file).
- **Subagent artifacts**: `projects/<project-slug>/<sessionId>/subagents/agent-<agentId>.meta.json` (`{ agentType, isBuiltIn, description, toolUseId, spawnDepth, model, pickedEffortModel, finished }`) paired with `agent-<agentId>.jsonl` (`parentUuid`, `isSidechain: true`, `agentId`, `slug`, `cwd`, `gitBranch`).
- **Live sessions**: `sessions/<pid>.json` + `claude agents --json` (returns Windows backslashes in `cwd`).

---

## 3. Target 4-Tier Data Model (`shared/types.ts`)

Extend `shared/types.ts` backward-compatibly:

```ts
export type AgentTier = 0 | 1 | 2 | 3; // 0: Director, 1: Senior, 2: Middle, 3: Junior
export type SeniorSlot = 'claude-main' | 'agy-main';
export type QuotaAccessMode = 'local-read-only' | 'active-account-dispatch';

export interface AgentHierarchyMeta {
  tier: AgentTier;
  seniorSlot?: SeniorSlot;
  parentAgentId?: string;
  parentRawId?: string;
  rootAgentId?: string;
  rootSeniorId?: string;
  nestingDepth: number;
  subagentIds?: string[];
  subagentCount?: number;
  subagentType?: string;
  resumable: boolean;
  resumeKind: 'claude-resume' | 'agy-conversation' | 'agy-ls-service' | 'codex-resume' | 'managed-turn' | 'none';
}

export interface AgentSession {
  // ...existing fields...
  hierarchy?: AgentHierarchyMeta;
  isPinnedSenior?: boolean;
  isHistorical?: boolean;
  isSubagent?: boolean;
  squadColor?: string;
  gitBranch?: string;
  stepCount?: number;
  recalledFromSessionId?: string;
  quotaMode?: QuotaAccessMode;
}

export interface PinnedSeniorBinding {
  slot: SeniorSlot;
  provider: 'claude' | 'gemini';
  agentId: string;
  cliSessionId?: string;
  cwd: string;
  model?: string;
  effort?: ReasoningEffort;
  pinnedAt: string;
  autoResumeOnBoot: boolean;
}

export interface HistoricalConversationSummary {
  id: string;
  rawId: string;
  provider: AgentProvider;
  title: string;
  preview: string;
  agentName?: string;
  cwd: string;
  repoName: string;
  updatedAt: string;
  stepCount?: number;
  nestingDepth: number;
  parentRawId?: string;
  subagentCount: number;
  matchSnippet?: string;
  model?: string;
  resumable: boolean;
  quotaMode: 'local-read-only';
}

export interface HistoricalContextDigest {
  id: string;
  rawId: string;
  provider: AgentProvider;
  title: string;
  cwd: string;
  updatedAt: string;
  userPrompts: string[];
  assistantOutputs: string[];
  touchedFilesOrTools: string[];
  subagents: Array<{ id: string; rawId: string; agentType?: string; summary: string; updatedAt: string }>;
  digestMarkdown: string;
  quotaMode: 'local-read-only';
}

export interface DelegationAssignment {
  id: string;
  fromTier: AgentTier;
  fromAgentId: string;
  toTier: AgentTier;
  toAgentId: string;
  targetSessionRawId?: string;
  taskTitle: string;
  prompt: string;
  cwd: string;
  allowEdits: boolean;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  dispatchMode: 'new-session' | 'resume-middle' | 'live-inbox' | 'ls-conversation';
  resultSummary?: string;
  errorDetail?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ActiveAccountIdentity {
  provider: AgentProvider;
  accountId?: string;
  email?: string;
  orgName?: string;
  rateLimitTier?: string;
  authSource: 'oauth' | 'api_key' | 'cli_session' | 'ls_daemon' | 'none';
  dispatchReady: boolean;
  detail: string;
}
```

Extend `RoomSnapshot` with:
- `pinnedSeniors: Partial<Record<SeniorSlot, PinnedSeniorBinding>>`
- `assignments: DelegationAssignment[]`
- `activeAccounts: Record<AgentProvider, ActiveAccountIdentity>`
- `handoffs?: Array<{ id: string; fromAgentId: string; toAgentId: string; chain?: string[]; label?: string; startedAt: string }>`

Extend `ServerWsEvent` with `'assignment:updated'`.

---

## 4. Phased Implementation Roadmap

### Phase 1: Windows Compatibility & Subagent Discovery

**Target Files:**
- `shared/types.ts`
- `server/discovery/helpers.ts`
- `server/discovery/geminiAdapter.ts`
- `server/discovery/claudeAdapter.ts`
- `server/discovery/codexAdapter.ts`
- `server/discovery/modelCatalog.ts`
- `server/discovery/historyRecall.ts` *(new)*

**Deliverables:**
1. **Cross-Platform Helpers (`server/discovery/helpers.ts`)**:
   - Add `normalizeFileUri(uri)` using `node:url` `fileURLToPath` to fix `file:///c%3A/...` and `/C:/...` on `win32`.
   - Update `repoNameFromPath()` (`line 18`) regex from `/\/+$/` to `/[\\/]+$/`.
   - Update `resolveExecutable()` and `resolveExecutableOnPath()` to probe `PATHEXT` (`.EXE;.CMD;.BAT;.COM`) and Windows candidate paths (`%LOCALAPPDATA%\agy\bin\agy.exe`, `%USERPROFILE%\.local\bin\claude.exe`, `%APPDATA%\npm\*.cmd`).
   - Add `resolvePythonBin()` explicitly skipping `\\Microsoft\\WindowsApps\\` Store stubs.
   - Add `buildSpawnSpec()` / `execFileCrossPlatform()` with `windowsHide: true` and `.cmd`/`.bat` handling (avoiding `EINVAL` on Node 22+ Windows and avoiding shell corruption on multiline prompts).
2. **Antigravity Subagents & Transcript Fixes (`server/discovery/geminiAdapter.ts`)**:
   - Switch `getAgyBin()` to `resolveExecutableOnPath`.
   - Remove the `parent_conversation_id` exclusion filter (`lines 240-249`), query active/recent rows up to `LIMIT 100` with `PRAGMA busy_timeout = 1500;`, inherit parent `workspace_uris` when empty, and populate `hierarchy` (`tier: 2` vs `tier: 3`, `parentAgentId`, `nestingDepth`, `subagentType`).
   - Fix `parseAgyTranscript()` (`lines 90-173`) to read `ev.created_at`, `ev.type === 'PLANNER_RESPONSE'`, `ev.model`, and `ev.tool_calls`, and reject sentinel `0001-01-01` timestamps.
   - Replace `ps` in `detectTerminalGeminiProcesses()` on `win32` with PowerShell CIM/process inspection.
3. **Claude Subagents & Bounded `.jsonl` Indexing (`server/discovery/claudeAdapter.ts`)**:
   - Fix `/.claude-mem/` and `/observer-sessions/` filter (`lines 279-280`) to normalize backslashes.
   - Read `<projectDir>/<sessionId>/subagents/agent-*.meta.json` + bounded `96 KB` tail of `agent-*.jsonl` to emit live/recent Tier 3 subagent sessions (`id: "claude:<sessionId>:sub:<agentId>"`).
   - Track inline `isSidechain` and `Agent`/`Task` `tool_use` blocks as fallback.
   - Implement bounded head (`32 KB`) + tail (`128 KB`) scanning with `(mtimeMs, size)` cache for large `.jsonl` files (up to 218 MB+).
4. **Codex Windows Check (`server/discovery/codexAdapter.ts`)**:
   - Replace `pgrep` in `isCodexProcessRunning()` (`lines 164-171`) with `tasklist` / PowerShell process check on `win32`.
5. **Unrestricted Historical Recall Service (`server/discovery/historyRecall.ts`)**:
   - `searchHistoricalConversations()`: FTS5 query on `conversations_fts` joined to `conversation_summaries` (Antigravity), cached head/tail scan on `~/.claude/history.jsonl` & `projects/*/*.jsonl` (Claude), and `state_5.sqlite` (Codex).
   - `summarizeHistoricalConversation()`: zero-token extractive digest producing `HistoricalContextDigest`.

---

### Phase 2: 4-Tier Backend & Senior Recall Orchestration

**Target Files:**
- `server/scrum/roomStore.ts`
- `server/orchestrator/managedAgents.ts`
- `server/orchestrator/dispatcher.ts`
- `server/orchestrator/agyConversationService.ts` *(new)*
- `server/discovery/accountProbe.ts` *(new)*
- `server/index.ts`

**Deliverables:**
1. **Persistence & State Schema (`server/scrum/roomStore.ts`)**:
   - Upgrade `PersistedState` (`version: 2`) with `pinnedSeniors`, `assignments` (capped at 100), `agentSeniorOverrides`, and `resumedMiddleSessions`.
   - On `loadState()`, recover crashed `running` assignments to `failed`, and rehydrate pinned Senior standby records without spawning CLI turns on boot.
   - In `getAgents()`, exempt `isPinnedSenior` and active assigned Middle sessions from `MAX_IDLE_HOURS = 4` eviction; compute `tier`, `subagentIds`, `subagentCount`, and `rootSeniorId`.
2. **Managed Process & Dispatcher Fixes (`managedAgents.ts`, `dispatcher.ts`)**:
   - Fix `agy` `autoMode` bug (`managedAgents.ts:569`: replace invalid `--mode auto` with `--dangerously-skip-permissions`).
   - Support attaching existing historical `cliSessionId` (`resumeExisting: true`) for `claude --resume <id>` and `agy --conversation <id> -p` (checking `liveSessions` lock first to route via `claude_msg.py` if already open, and guarding `ANTIGRAVITY_CONVERSATION_ID` to avoid recursive deadlock).
   - On `win32`, terminate child trees via `taskkill /PID <pid> /T /F` in `killProc` / `dispose`, and use `resolvePythonBin()` in `dispatcher.ts`.
3. **Antigravity Language Server Bridge (`server/orchestrator/agyConversationService.ts`)**:
   - Discover active LS via `ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN` or live `daemon/hub_*.json` PIDs.
   - Expose read (`ListConversations`, `GetConversation`) and IDE-synced write (`CreateConversation`, `UpdateConversation`) methods while enforcing `assertQuotaDispatchGate()`.
4. **REST & WS Endpoints (`server/index.ts`)**:
   - `GET /api/hierarchy`, `GET /api/accounts/status`
   - `POST /api/seniors/pin`, `DELETE /api/seniors/:slot`
   - `GET /api/history/conversations`, `GET /api/history/conversations/:provider/:rawId/summary`
   - `GET /api/agy/ls/conversations`, `POST /api/agy/ls/conversations`
   - `POST /api/middle/resume`, `POST /api/delegate`, `GET /api/assignments`, `POST /api/assignments/:id/cancel`
   - `PATCH /api/agents/:id/parent`
   - Broadcast `assignment:updated` over `/ws`.

---

### Phase 3: 3D 4-Tier Office & Hierarchy UI

**Target Files:**
- `src/api/roomClient.ts`
- `src/scene/roomLayout.ts`
- `src/scene/StudioEnvironment.tsx`
- `src/scene/GMCorner.tsx`
- `src/scene/Workstation.tsx`
- `src/scene/AgentAvatar.tsx`
- `src/scene/HierarchyLinks.tsx` *(new)*
- `src/scene/CameraRig.tsx`
- `src/scene/AgentRoomScene.tsx`
- `src/components/OrgTreeSidebar.tsx` *(new)*
- `src/components/HistoricalRecallDrawer.tsx` *(new)*
- `src/components/AgentInspector.tsx`
- `src/App.tsx`
- `src/styles.css`

**Deliverables:**
1. **4-Tier Spatial Floorplan (`roomLayout.ts`, `StudioEnvironment.tsx`, `GMCorner.tsx`, `CameraRig.tsx`)**:
   - **Tier 0**: Executive plinth + `"Duke · Director"` nameplate in `GMCorner.tsx`.
   - **Tier 1**: Always-rendered pinned Senior desks (`Claude Main` at `x=0.2, z=-3.8` `#d97757`; `AGY Main` at `x=4.1, z=-3.8` `#6b95e8`).
   - **Tier 2**: Middle Workfloor lanes aligned under Senior leads (`z ∈ [-0.2, 3.6]`).
   - **Tier 3**: Dynamic Junior Pod Bay (`z ∈ [5.4, 8.2]`) + Southward Cutaway Floor Extension (`z > 11.8` in 5-pod rows). **Remove `.slice(0, ACTIVE_DESK_POSITIONS.length)` 10-desk cap.** Return `floorBounds` to dynamically expand `StudioEnvironment` floor slab and `CameraRig` pan bounds.
   - Add `command` and `juniors` camera presets + `focusSquadBySeniorId()`.
2. **Hierarchy Visuals & Animated Multi-Hop Handoffs (`HierarchyLinks.tsx`, `Workstation.tsx`, `AgentAvatar.tsx`)**:
   - Render squad-colored Bezier floor conduits (`Senior -> Middle -> Junior`) with `'selected' | 'all' | 'off'` toggle.
   - Animate `InstancedMesh` handoff pulses along delegation chains without pulling avatars out of their pods.
   - Add `Workstation` variants (`senior`, `standard`, `junior-pod`) with squad color trim, and tier micro-tags (`SR`, `MID`, `JR`) on `AgentAvatar`.
3. **React UI Controls (`OrgTreeSidebar.tsx`, `HistoricalRecallDrawer.tsx`, `AgentInspector.tsx`, `App.tsx`)**:
   - `OrgTreeSidebar`: `Tree | Flat | Meet` switcher inside `.roster-rail`, squad filter chips, collapse/expand, `[Focus Squad]`, and `[Recall]` actions on both Seniors.
   - `HistoricalRecallDrawer`: Search past sessions across all accounts, preview local context digest, assign as Middle Specialist or Junior Subagent, optionally inject Senior briefing prompt, and deploy to floor.
   - `AgentInspector`: Clickable ancestor breadcrumb chain (`Director -> Senior -> Middle -> Junior`), direct child subagent pills, `"Spawn Junior Under"` shortcut, and parent reassignment selector.
4. **3D Performance Optimizations (>10 Concurrent Agents)**:
   - Virtualize `<Html>` portals (render `<Html>` only for `selected`, `hovered`, `waiting`, `senior`, `director`, or active handoff; use WebGL `<Text>` for remaining Tier 3/4 desks when `>10` agents).
   - Share static `THREE.BoxGeometry` / `THREE.CylinderGeometry` and materials across `AgentAvatar` and `Workstation`.
   - Zero per-frame `Vector3` allocations in `useFrame`.
   - Restrict `castShadow` to primary meshes; cap `dpr={[1, 1.5]}` and `shadow-mapSize` at `1024` when `agents.length > 16`.
   - Wrap `Workstation`, `AgentAvatar`, and `HierarchyLinks` in `React.memo` ignoring `streamingText` and `recentActivity`.

---

### Phase 4: Automated Verification & Acceptance Criteria

**Verification Commands (run after each phase from the repository root):**
```powershell
npm install
npm run typecheck
npm run build
npm test
```

**Test & Acceptance Matrix:**
1. **Unit & Integration Tests (`server/__tests__/`)**:
   - Fix existing Windows path bug in `server/__tests__/roomStore.test.mjs:81` (`path.basename` instead of `split('/')`) and mock CLI dependency in `modelCatalog.test.mjs` when running offline.
   - Add `historyRecall.test.mjs`: verify `normalizeFileUri('file:///c%3A/repos/app')`, bounded head/tail parsing on large mock `.jsonl`, FTS5 sanitization, and `conversation_summaries.db` `parent_conversation_id` tree construction.
   - Add `hierarchyStore.test.mjs`: verify 4-tier assignment state transitions, `MAX_IDLE_HOURS` exemption for pinned Seniors, and `assertQuotaDispatchGate()` blocking dispatch when `dryRun=false` & unauthenticated while allowing all read/recall routes.
2. **Windows Live Discovery Smoke Check**:
   - Start `npm run dev` on Windows (`Node >= 22.5.0`), open `http://localhost:5173`.
   - Confirm `GET /api/history/conversations` returns historical Antigravity (`parent_conversation_id` trees included) and Claude Code sessions regardless of active account.
   - Confirm `GET /api/accounts/status` displays active provider status with zero leaked OAuth tokens or CSRF secrets.
3. **3D Office & Scalability Acceptance**:
   - Simulate/load **20+ concurrent agents** (`2` Seniors + `6` Middle + `12+` Junior pods): zero truncation, zero desk/wall collisions, dynamic floor expansion verified.
   - React Profiler confirms `streamingText` updates cause `0` re-renders on `AgentAvatar` / `Workstation`, and frame rate remains `>= 50 FPS`.
   - End-to-end recall test (`dryRun: true` then live): Senior recalls a historical Middle conversation, delegates task with local digest, Junior subagent appears linked under Middle desk, and handoff pulse animates along `Senior -> Middle -> Junior`.

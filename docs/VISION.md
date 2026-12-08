# Multi-Agent Visual Office & Hierarchical Workflow Specification

**Author:** Duke Nguyen (`duc.nguyen@onethesis.com`)  
**Date:** 2026-12-07  
**Status:** Draft (Goal & Discovery Baseline)

---

## 1. Vision & Problem Statement

Build or adapt a **local-first visual workflow monitor and hierarchical multi-agent orchestrator** for **Antigravity (`agy`)** and **Claude Code** on Windows.

Primary objectives:
1. Visualize live agent and subagent execution in real time inside an interactive office/graph view rather than opaque terminal logs.
2. Read all session state and history directly from **local disk storage** so switching between multiple Antigravity accounts does not break visibility or continuity.
3. Enforce a clear **4-tier organizational hierarchy** where a human Director oversees two Senior Coordinators (`Claude Main`, `AGY Main`), who recall historical conversations as Middle Executors and delegate leaf tasks to Junior Subagents.

---

## 2. Account-Agnostic Local Data Architecture

### 2.1 Antigravity (`agy`) Local Storage
Verified locally at `%USERPROFILE%\.gemini\antigravity`:
- **Index DB:** `conversation_summaries.db` (`conversation_summaries` table).
  - Verified columns: `conversation_id`, `title`, `preview`, `step_count`, `last_modified_time`, `workspace_uris`, `status`, `source`, `project_id`, `agent_name`, `parent_conversation_id`, `nesting_depth`, `battle_id`, `winning_conversation_id`, `not_fully_idle`, `killed`, `last_user_input_time`, `last_user_input_step_index`, `app_data_dir`, `raw_summary`, `group_id`.
  - **Key finding:** There is no user account or email column in `conversation_summaries`. All conversations and subagent parent-child links (`parent_conversation_id`, `nesting_depth`) are stored locally on disk regardless of which Antigravity account is signed in.
- **Transcripts:** `%USERPROFILE%\.gemini\antigravity\brain\<conversation_id>\.system_generated\logs\transcript.jsonl` (and `transcript_full.jsonl`).
- **Account-switching impact:** Reading, visualizing, and indexing past/active sessions is 100% account-independent. Only **active prompt execution/dispatch** (`agy --conversation <id> -p ...` or local `ConversationService`) consumes the quota of whichever account is currently authenticated.

### 2.2 Claude Code Local Storage
Verified locally at `%USERPROFILE%\.claude`:
- **Transcripts:** `%USERPROFILE%\.claude\projects\*\<sessionId>.jsonl` (includes `parentUuid`, `isSidechain`, tool calls, model metadata).
- **Live session metadata:** `%USERPROFILE%\.claude\sessions\<pid>.json` (`sessionId`, `entrypoint`, `messagingSocketPath`, `name`, `cwd`) and `claude agents --json`.
- **Account-switching impact:** Transcripts and session files remain on local disk under `~/.claude`, enabling seamless local observation and `claude --resume <id>` dispatch.

---

## 3. Target 4-Tier Organizational Hierarchy

```text
Tier 0: Director (Duke Nguyen)
  └── Strategic intent, workspace approvals, full-floor visibility
        │
        ├── Tier 1A: Senior Coordinator — Claude Main
        │     └── Recalls/resumes past Claude sessions, decomposes tasks, assigns to Middle
        │
        └── Tier 1B: Senior Coordinator — AGY Main
              └── Recalls/resumes past Antigravity sessions, decomposes tasks, assigns to Middle
                    │
                    ├── Tier 2: Middle Executors (Main Conversations)
                    │     ├── Antigravity: parent_conversation_id IS NULL / nesting_depth = 0
                    │     ├── Claude Code: top-level session threads
                    │     └── Holds domain/feature context; delegates subtasks down
                    │           │
                    │           └── Tier 3: Junior Workers (Subagents)
                    │                 ├── Antigravity: parent_conversation_id != NULL / nesting_depth >= 1
                    │                 ├── Claude Code: sidechain / subagent tool invocations (parentUuid / isSidechain)
                    │                 └── Scoped execution; reports results back to Middle parent
```

### Role Responsibilities
- **Tier 0 — Director (Duke Nguyen):** Sets goals, chooses active Senior or squad, reviews outputs, approves changes.
- **Tier 1 — Senior Coordinators (`Claude Main`, `AGY Main`):** Persistent orchestrator sessions per engine. Responsible for searching/recalling relevant old conversations (`claude --resume <id>`, `agy --conversation <id>`, or Antigravity `ConversationService`), breaking down missions, and routing work to Middle sessions.
- **Tier 2 — Middle Executors (Main Conversations):** Domain-specific sessions (e.g., Auth module, UI refactor, Firmware bridge) that retain long-lived context and invoke Junior subagents for parallel exploration, implementation, or verification.
- **Tier 3 — Junior Workers (Subagents):** Short-lived, isolated child workers spawned by Middle sessions (or Seniors) that execute targeted tasks and visually report back to their parent desk on completion.

---

## 4. Market Benchmark (Existing Open-Source Repositories)

No existing repository satisfies all requirements out of the box (specifically: simultaneous Antigravity + Claude Code local reading, live subagent hierarchy visualization, 4-tier Senior recall workflow, and Windows compatibility).

| Repository | Visual Model | Supported Providers | Subagent Visibility | Hierarchy / Recall Orchestration | Key Gaps vs. Target |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Prior flat 3D office baselines | 3D isometric office (React Three Fiber) | Claude Code, Codex, Antigravity (`agy`) | Filtered out subagents; Claude `.jsonl` subagents not parsed | Flat desk layout without 4-tier Senior recall model | Missing subagent trees, Senior -> Middle -> Junior orchestration, and Windows compatibility |
| `keysforthewin/thisoffice` | 3D office (Docker Compose) | Claude Code (`~/.claude/projects/`) | Yes (subagents assigned own desks) | Flat Boss + Employee desks; no Antigravity | Claude-only; no Antigravity support; no Senior recall tier |
| `paulrobello/claude-office` | 2D pixel office (Next.js + PixiJS + FastAPI) | Claude Code (hooks + WebSocket) | Yes (main boss + subagent employees) | Boss → Subagent only | Claude-only; relies on hooks; no Antigravity SQLite reader |
| `pixel-agents-hq/pixel-agents` | 2D pixel office (`npx` / VS Code) | Claude Code / terminal CLI agents | Yes (subagents/teammates rendered as characters) | Flat floor / teammate view | No Antigravity DB integration; no 4-tier Senior historical recall |
| `DFearing/multi-agent-flow` | Interactive node graph | Claude Code, Codex (`.jsonl` / HTTP hooks) | Yes (branching & tool call graph) | Execution graph only | No Antigravity; no virtual office; no orchestrator dispatch |
| `crafter-station/jsonl-debug` | Forensic tree & flamecharts | Claude Code (`.jsonl`) | Yes (`parentUuid`, `isSidechain`) | Read-only forensic viewer | No live orchestration; no Antigravity; not an office UI |
| `claude-antigravity-agents` / `midego1/claude-orchestrate` | None (CLI / templates) | Claude Code + Antigravity (`agy`) | CLI/prompt delegation patterns | Foreman/worker delegation | No visual UI; no historical session recall dashboard |

---

## 5. Recommended Engineering Direction

**Target architecture (`office-of-agents`):** Build a bespoke square architectural command loft combining local readers for `conversation_summaries.db` (Antigravity), `~/.claude` (Claude Code), and `~/.codex/` (Codex), paired with a Tauri v2 + Rust desktop runtime and live 4-tier orchestration.

Required modifications to reach the target workflow:
1. **Enable Subagent Discovery & Parent Links:**
   - Remove the `parent_conversation_id` exclusion filter in `server/discovery/geminiAdapter.ts`, expose `parentId` and `nestingDepth` on `AgentSession` (`shared/types.ts`), and map `agent_name` for Junior subagents.
   - Parse Claude Code subagent / sidechain records (`isSidechain`, `parentUuid`, `Agent`/`Task` tool calls) from `~/.claude/projects/*/*.jsonl` in `server/discovery/claudeAdapter.ts`.
2. **Implement 4-Tier Hierarchy & Visual Grouping:**
   - Pin Director (GM Corner), two Senior Desks (`Claude Main`, `AGY Main`), Middle Main-Conversation Desks, and clustered/linked Junior Subagent Desks (or expandable desk pods exceeding the current 10-desk cap).
   - Trigger desk-to-desk handoff animations and visual links along `parentId` relationships.
3. **Senior Coordinator Historical Recall:**
   - Add a searchable local history index over `conversation_summaries.db` (removing the 4-hour cutoff / `LIMIT 10` for recall search) and `~/.claude/projects/` so `Claude Main` and `AGY Main` can pick old conversations, resume them (`--resume` / `--conversation`), and assign tasks.
4. **Windows Compatibility Fixes:**
   - Fix `file:///C:/...` URI parsing in `geminiAdapter.ts`, replace `pgrep`/`ps`/`python3` assumptions with Windows-compatible alternatives, and handle `.cmd`/`.exe` resolution cleanly in `managedAgents.ts`.

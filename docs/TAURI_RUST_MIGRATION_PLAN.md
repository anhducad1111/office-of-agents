# Tauri v2 + Rust Backend Migration Plan (`office-of-agents`)

**Author:** Duke Nguyen (<duc.nguyen@onethesis.com>)
**Repository:** Office of Agents (`office-of-agents`)
**Target Branch:** `feat/tauri-rust-backend`

---

## 1. Objective & Scope

Package `office-of-agents` into a lightweight, cross-platform native desktop application using **Tauri v2** and a **Rust backend** (`src-tauri/`) while keeping the existing **React + Three.js (`src/`)** frontend intact (~98% unchanged).

### Verified Baseline & Host Toolchain
- **Source Backend Baseline:** 20 TypeScript files totaling 12,923 LOC under `server/` plus `shared/types.ts` (608+ lines) and `shared/pathUtils.ts`.
- **Frontend Baseline:** Vite + React 18 + Three.js / React Three Fiber (`dist/`).
- **Host Environment (Verified):**
  - `rustc 1.100.1` (`20ddd0171`), `cargo 1.100.1`, `rustup 1.29.3` (installed in `%USERPROFILE%\.cargo\bin`)
  - Microsoft Edge WebView2 Runtime `158.0.4370.61`
  - `Visual Studio Community 2022` (MSVC linker & Windows SDK)
- **Authoritative Safety & CLI Standards (MUST be preserved 1:1 in Rust):**
  - [`docs/CLI_COMMAND_REFERENCE.md`](./CLI_COMMAND_REFERENCE.md)
  - [`docs/SAFE_INVOCATION_RULES.md`](./SAFE_INVOCATION_RULES.md)

---

## 2. Architecture Decisions (ADRs)

### ADR-01: Embedded `axum` Loopback HTTP + WebSocket Server inside Tauri
Instead of rewriting all 58 REST endpoints and live WebSocket streams into ad-hoc Tauri IPC handlers, the Rust backend spawns an in-process `axum` HTTP/WebSocket server on `127.0.0.1:0` (dynamic port in Desktop mode, or `--port <N>` / `--bridge` in standalone bridge mode) with a per-launch random Bearer token.
- Tauri exposes one primary bootstrap command: `get_bootstrap_config() -> { url, token, isDesktop, osUser }`.
- `src/api/roomClient.ts` detects `window.__TAURI_INTERNALS__`, fetches `{ url, token }` once at startup, and routes all HTTP/WebSocket calls seamlessly through the existing client layer.
- `tower-http` / `axum` handles CORS, Chrome Private Network Access (PNA), `/api/uploads/:filename`, `/ws` (60ms coalesced snapshots), and embedded `dist/` fallback.

### ADR-02: Native OS Lifecycle, Storage, & Process Tree Hygiene
- **Writable Data Directory:** Never write under `app_dir` / `resources` / `process.cwd()`. Desktop mode MUST store `room-state.json`, `room-state.json.bak`, `meeting-notes/`, and `uploads/` inside Tauri's `app.path().app_data_dir()` (respecting `OFFICE_OF_AGENTS_DATA_DIR` override for tests/CLI mode).
- **Native Folder Picker:** Desktop mode uses `tauri-plugin-dialog` via IPC (`pick_folder`) or routes `/api/system/pick-folder` to Tauri's native OS dialog instead of spawning PowerShell/osascript.
- **Zero Orphaned CLI Processes:** Every managed CLI child (`claude`, `agy`, `codex`) is launched via `tokio::process::Command` with `CREATE_NO_WINDOW` (Windows) and bound to a **Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)** or POSIX process group (`killpg`), ensuring clicking Stop or closing the Tauri window kills the entire process tree immediately.
- **Portable User `PATH` Resolution:** macOS/Linux GUI launches do not inherit shell `.zshrc`/`.bashrc` `PATH`; `helpers.rs` probes a login shell once plus standard CLI install directories (`~/.local/bin`, `%LOCALAPPDATA%\agy\bin`, `%APPDATA%\npm`, `/opt/homebrew/bin`).

### ADR-03: Strangler-Fig Migration & Schema Parity
- Execute all work on a dedicated branch (`feat/tauri-rust-backend`) off latest `main`/`feat/4-tier-multi-agent-office`.
- Do NOT delete `server/` TypeScript sources until Phase 5 completes and all Rust parity tests + desktop smoke tests pass.
- Preserve exact `camelCase` JSON keys matching `shared/types.ts` and `data/room-state.json` v2 so existing user state restores cleanly.

---

## 3. Target Directory & Module Mapping (`12,923 LOC` -> Rust)

### Recommended Crates (`src-tauri/Cargo.toml`)
- **Desktop & Plugins:** `tauri = "2"`, `tauri-plugin-dialog = "2"`, `tauri-plugin-opener = "2"`
- **Async & Server:** `tokio` (`full`), `tokio-util` (CancellationToken), `axum` (`ws`), `tower-http` (`cors`, `fs`)
- **Serialization & Utilities:** `serde` (`derive`), `serde_json`, `uuid` (`v4`), `chrono`, `regex`, `dirs`, `base64`, `rand`
- **SQLite & File Watching:** `rusqlite` (`bundled`, `fts5`), `notify`, `notify-debouncer-mini`
- **Windows Process Control:** `windows-sys` (`Win32_System_JobObjects`, `Win32_System_Threading`)

### 1-to-1 File Migration Map

| Legacy TypeScript Source (`server/`) | Target Rust Module (`src-tauri/src/`) | Key Responsibilities |
| --- | --- | --- |
| `shared/types.ts` | `models.rs` | Serde `camelCase` structs (`AgentSession`, `RoomSnapshot`, `AgentTraceDetails`, `UploadedImageAttachment`, etc.) |
| `bridgeAuth.ts` | `auth.rs` | Bearer / `?token=` extraction, constant-time token check, origin allowlist |
| `uploads.ts` | `uploads.rs` | `10 MB` PNG/JPEG/WEBP/GIF validation, path-traversal-safe read, `[Attached image file: ...]` extraction |
| `index.ts` | `api/{mod.rs, routes.rs, ws.rs}` | `axum` router (58 `/api/*` endpoints + `/ws` broadcast channel + `dist/` static SPA fallback) |
| `discovery/helpers.ts` | `discovery/helpers.rs` | Windows drive-letter normalization, bounded head/tail read (`64 KB` / `512 KB`), CLI executable probe |
| `discovery/accountProbe.ts` | `discovery/account_probe.rs` | Read-only active account metadata (`claude auth status`, `~/.codex/auth.json`, `~/.gemini/antigravity`) |
| `discovery/modelCatalog.ts` | `discovery/model_catalog.rs` | CLI healthcheck (`ready`, `needs_auth`, `broken`, `not_installed`) & `agy models` parser |
| `discovery/claudeAdapter.ts` | `discovery/claude_adapter.rs` | `~/.claude/projects/**/*.jsonl` + subagents scanner |
| `discovery/codexAdapter.ts` | `discovery/codex_adapter.rs` | `~/.codex/state_5.sqlite` + rollout JSONL scanner |
| `discovery/geminiAdapter.ts` | `discovery/gemini_adapter.rs` | `~/.gemini/antigravity` & `~/.gemini/antigravity-cli` SQLite/brain scanner |
| `discovery/historyRecall.ts` | `discovery/history_recall.rs` | Unified local search + `rusqlite` FTS5 index + context digest builder |
| `discovery/traceInspector.ts` | `discovery/trace_inspector.rs` | `classifyToolAction` (`pwsh`, Bash, Analyze/Edit/Create), `extractToolResultText`, `cleanCoordinatorWrapper` |
| `discovery/liveWatcher.ts` | `discovery/live_watcher.rs` | Debounced `notify` filesystem watcher for real-time transcript updates |
| `discovery/index.ts` | `discovery/mod.rs` | Concurrent multi-provider session aggregation & health summary |
| `orchestrator/cliCommandBuilder.ts` | `orchestrator/cli_builder.rs` | Verified arg builders (`claude` `stream-json`, `agy --mode auto`, `codex` mutual exclusion, `claude_session_exists_for_cwd`) |
| `orchestrator/safetyPolicy.ts` | `orchestrator/safety_policy.rs` | Consumer OAuth max 2 concurrent, 5s cooldown, 5m `429`/auth circuit breaker |
| `orchestrator/seniorOrchestrator.ts` | `orchestrator/senior_prompt.rs` | Tier 1 Senior Coordinator context wrapper & fenced `orchestrate` parser |
| `orchestrator/agyConversationService.ts` | `orchestrator/agy_service.rs` | Explicit env-only AGY LS metadata (zero `daemon/hub_*.json` scraping) |
| `orchestrator/dispatcher.ts` | `orchestrator/dispatcher.rs` | External session messaging (`claude_msg`, `codex queue`, `agy`, `claude --resume`) |
| `orchestrator/managedAgents.ts` | `orchestrator/managed_agents.rs` | `ManagedAgentPool`, real-time NDJSON streaming, Job Object tree kill |
| `scrum/roomStore.ts` (3,762 LOC) | `state/{persistence.rs, room_store.rs, hierarchy.rs, approvals.rs, meetings.rs, tasks.rs}` | Modular store, atomic `room-state.json` persistence, 4-tier hierarchy, approval queue, roundtable, sprint tasks |

---

## 4. Complete API Contract Inventory (58 REST Endpoints + `/ws`)

All routes below MUST remain compatible in `src-tauri/src/api/routes.rs` and `src-tauri/src/api/ws.rs`:

- **System & Snapshot (5):**
  `GET /api/health`, `GET /api/snapshot`, `POST /api/refresh`, `POST /api/system/ensure-folder`, `POST /api/system/pick-folder`
- **Providers & Accounts (3):**
  `GET /api/providers/models`, `GET /api/providers/health`, `GET /api/accounts/status`
- **Agents & Managed Turns (9):**
  `POST /api/agents/dispatch`, `POST /api/agents/spawn`, `PATCH /api/agents/:id`, `POST /api/agents/:id/allow-edits`, `POST /api/agents/:id/auto-mode`, `POST /api/agents/:id/stop`, `DELETE /api/agents/:id`, `POST /api/agents/restore-dismissed`, `POST /api/agents/dismiss-resting`
- **Meetings & Execution Schedule (14):**
  `POST /api/meeting/start`, `POST /api/meeting/resume`, `GET /api/meeting/conclusion-draft`, `PATCH /api/meeting/participants`, `POST /api/meeting/broadcast`, `POST /api/meeting/roundtable`, `POST /api/meeting/mute/:id`, `POST /api/meeting/roundtable/stop`, `POST /api/meeting/execute`, `POST /api/meeting/execute/stop`, `POST /api/meeting/execute/step/:agentId/retry`, `POST /api/meeting/execute/step/:agentId/skip`, `POST /api/meeting/end`, `DELETE /api/meeting/history/:id`
- **Sprint Tasks (6):**
  `POST /api/tasks`, `PATCH /api/tasks/:id`, `POST /api/tasks/:id/run`, `POST /api/tasks/:id/revise`, `POST /api/tasks/:id/approve`, `DELETE /api/tasks/:id`
- **4-Tier Hierarchy, Safety, & Approvals (10):**
  `GET /api/hierarchy`, `POST /api/seniors/pin`, `DELETE /api/seniors/:slot`, `PATCH /api/agents/:id/parent`, `PATCH /api/agents/:id/cwd`, `GET /api/safety/status`, `POST /api/approvals/:id/approve`, `POST /api/approvals/:id/reject`, `POST /api/safety/reset/:provider`, `POST /api/delegate`
- **Assignments, Recall, Traces, & Antigravity LS (9):**
  `GET /api/assignments`, `POST /api/assignments/:id/cancel`, `GET /api/history/conversations`, `GET /api/history/conversations/:provider/:rawId/summary`, `GET /api/history/conversations/:provider/:rawId/trace`, `GET /api/agents/:id/trace`, `POST /api/middle/resume`, `GET /api/agy/ls/conversations`, `POST /api/agy/ls/conversations`
- **Uploads (2):**
  `POST /api/uploads/image`, `GET /api/uploads/:filename`
- **SPA Fallback & WebSocket:**
  `GET *` (serves `index.html` outside `/api` & `/ws`) and `/ws` (`snapshot`, `meeting:message`, `agent:output`, `assignment:updated`, `toast`).

---

## 5. Multi-Phase Execution Plan & Exit Gates

### Phase 0 — Tauri v2 Scaffold & WebView2 Smoke Check
- Create branch `feat/tauri-rust-backend` and install `@tauri-apps/cli` + `@tauri-apps/api`.
- Scaffold `src-tauri/` (`Cargo.toml`, `build.rs`, `tauri.conf.json`, icons, capabilities).
- Implement `main.rs` + `lib.rs` with `get_bootstrap_config` and `pick_folder` (via `tauri-plugin-dialog`).
- Configure `devUrl: "http://localhost:5173"` and `frontendDist: "../dist"`.
- **Exit Gate:** `cargo tauri dev` opens the native desktop window rendering the Three.js 3D office smoothly with zero WebGL errors; `cargo check` passes cleanly.

### Phase 1 — Core Models, Persistence, Uploads, & Embedded `axum` Server
- Implement `models.rs`, `auth.rs`, `uploads.rs`, `state/persistence.rs`, and `api/{mod.rs, routes.rs, ws.rs}`.
- Verify atomic write (`room-state.json.tmp` -> `rename` + `.bak` recovery) in `app_data_dir`.
- Wire `POST /api/uploads/image` (15 MB JSON body cap, 10 MB image cap) and `GET /api/uploads/:filename` (strict filename allowlist, path-traversal guard).
- **Exit Gate:** Unit tests for JSON schema parity against `shared/types.ts`, upload traversal rejection, and bearer token validation pass via `cargo test`; frontend connects to Rust `/api/snapshot` & `/ws` cleanly.

### Phase 2 — Local Discovery, SQLite Recall, Trace Inspector, & Watcher
- Port `discovery/helpers.rs` (Windows drive-letter casing, login-shell `PATH`), `account_probe.rs`, `model_catalog.rs`.
- Port `claude_adapter.rs`, `codex_adapter.rs`, `gemini_adapter.rs`, and `history_recall.rs` using `rusqlite` (`PRAGMA busy_timeout = 1500;`, bundled `fts5`).
- Port `trace_inspector.rs` including `pwsh` verb mapping, `extractToolResultText`, `cleanCoordinatorWrapper`, managed on-disk `.jsonl` trace lookup, and compact `<SYSTEM_MESSAGE>` filtering.
- Port `live_watcher.rs` using `notify` + debouncer.
- **Exit Gate:** Rust test suites mirror all discovery/recall/model/trace tests (`historyRecall`, `traceInspector`, `modelCatalog`, `discovery`) and pass 100% against real/fixture transcripts.

### Phase 3 — CLI Command Builder, Safety Policy, & Live Streaming Subprocesses
- Port `cli_builder.rs` matching [`docs/CLI_COMMAND_REFERENCE.md`](./CLI_COMMAND_REFERENCE.md):
  - `claude`: `--session-id` / `--resume` guarded by `claude_session_exists_for_cwd`, `--add-dir` (deduplicated + uploads dir), `--permission-mode auto|acceptEdits`, `--permission-prompts none`, `--output-format stream-json --verbose --include-partial-messages`, full `parse_claude_stream_line` (`init`, `text_delta`, `tool_use`, `tool_result` with `output`, `assistant_text`, `result`).
  - `agy`: `--mode auto` (NEVER `--dangerously-skip-permissions`), `--output-format json` + `parse_agy_json_envelope`.
  - `codex`: `exec` mutual exclusion between `--approve-for-me` and `--sandbox` / `-c sandbox_mode=...`, global flags before `resume`, `-i` image flags.
- Port `safety_policy.rs`, `senior_prompt.rs` (including agent `currentTask` / session title in the `Active office agents` table for accurate name lookup), `dispatcher.rs`, and `managed_agents.rs` with Windows Job Objects / POSIX process group cleanup.
- **Exit Gate:** Rust tests mirror `cliCommandBuilder.test.mjs`, `safetyPolicy.test.mjs`, and `seniorOrchestrator.test.mjs`; live desktop test verifies `Claude Main` streaming progress (`Steps & Tools` + collapsible `pwsh`/`Bash` `IN/OUT`) and `AGY Main` follow-up continuity.

### Phase 4 — Complete RoomStore State Machine, Meetings, & Multi-User Polish
- Port `state/{room_store.rs, hierarchy.rs, approvals.rs, meetings.rs, tasks.rs}` with `tokio::sync::RwLock` + `CancellationToken`.
- Wire all remaining REST endpoints in `api/routes.rs`.
- Replace personal hardcodes (`"Director (Duke)"` / `"Director Duke's message"`) with configurable `directorName` persisted in user settings and defaulting to `os_user`.
- Remove unnecessary Node scripts/sidecar assumptions from Tauri runtime path.
- **Exit Gate:** Rust tests mirror `roomStore.test.mjs` and `hierarchyStore.test.mjs`; end-to-end QA validates 4-tier Senior pinning, Human-in-the-Loop approvals, Meeting Roundtable debate rounds, Sprint Tasks, and Historical Recall.

### Phase 5 — Frontend Tauri Integration, Release Packaging, & Cleanups
- Update `src/api/roomClient.ts` for `__TAURI_INTERNALS__` bootstrap discovery (`invoke('get_bootstrap_config')`) and native `pickFolder()`.
- Finalize `src-tauri/tauri.conf.json` bundling (NSIS `.exe` and `.msi` on Windows; `.dmg`/`.AppImage` targets ready for CI).
- Add GitHub Actions release workflow (optional cross-OS matrix `windows-latest`, `macos-latest`, `ubuntu-latest`) building signed/unsigned artifacts cleanly.
- Remove any temporary migration shims while keeping `npm run dev` working if browser dev workflow is still desired (or switch `package.json` `dev:tauri` cleanly).
- **Exit Gate (Full V-Model):**
  - `npm run typecheck` -> exit `0`
  - `npm run build:client` -> exit `0`
  - `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` -> exit `0`
  - `cargo test --manifest-path src-tauri/Cargo.toml` -> 100% pass
  - `cargo tauri build` -> produces clean NSIS `.exe` installer (~10–20 MB)
  - Smoke test installed `.exe` cleanly without terminal, verify CLI spawn + Stop kills Job Object tree + exit cleanly.

---

## 6. Automated Test Parity Matrix

Every legacy test suite under `server/__tests__/*.test.mjs` maps to a mandatory Rust test module:

| Legacy Test Suite (Node.js) | Target Rust Test Module | Verification Scope |
| --- | --- | --- |
| `bridgeAuth.test.mjs` | `auth::tests` | CLI args, origin allowlist, Bearer / query token check |
| `cliCommandBuilder.test.mjs` | `orchestrator::cli_builder::tests` & `uploads::tests` | `claude`/`agy`/`codex` args, slug casing, stream-json NDJSON, Codex flag mutex, upload traversal |
| `safetyPolicy.test.mjs` | `orchestrator::safety_policy::tests` & `state::approvals::tests` | OAuth cap/cooldown/breaker, approval queue gating, zero `--dangerously-skip-permissions` |
| `seniorOrchestrator.test.mjs` | `orchestrator::senior_prompt::tests` | Context prompt & fenced `orchestrate` action parsing |
| `traceInspector.test.mjs` | `discovery::trace_inspector::tests` | `pwsh`/Bash `IN/OUT`, `cleanCoordinatorWrapper`, Antigravity/Claude/managed traces, compact system logs |
| `historyRecall.test.mjs` | `discovery::history_recall::tests` & `live_watcher::tests` | Bounded JSONL reader, FTS5 query sanitizer, debounced watcher |
| `modelCatalog.test.mjs` | `discovery::model_catalog::tests` | `agy models` ANSI stripping, effort flags, CLI health states |
| `roomStore.test.mjs` | `state::meetings::tests` & `state::tasks::tests` | Roundtable/broadcast lifecycle, sprint task create/revise/approve |
| `hierarchyStore.test.mjs` | `state::hierarchy::tests` | 4-tier auto-boot Seniors, `set_cwd`, delegation & quota gate |
| `roomLayout.test.mjs` | `npm test` / shared TS tests | Keeps frontend 3D placement math tested cleanly via Node/Vitest |

---

## 7. Non-Negotiable Engineering Rules

1. **Author Identity & Clean Commits:** Every commit MUST use `Duke Nguyen <duc.nguyen@onethesis.com>` with zero AI co-author tags.
2. **Strict English Codebase:** All Rust/TS source files, comments, docstrings, docs, and commit messages MUST be English only.
3. **Zero Raw Emojis in UI:** Use `lucide-react` vector icons exclusively.
4. **CLI & ToS Compliance:** Adhere strictly to [`docs/CLI_COMMAND_REFERENCE.md`](./CLI_COMMAND_REFERENCE.md) and [`docs/SAFE_INVOCATION_RULES.md`](./SAFE_INVOCATION_RULES.md) at every spawn site.

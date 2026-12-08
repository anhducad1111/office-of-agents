# Office of Agents

**Local-first 3D architectural command studio for orchestrating Claude Code, Codex, and Antigravity / Gemini agents in real time.**

Built with **React + Three.js (React Three Fiber)**, an embedded **Tauri v2 + Rust (`axum` + `rusqlite`)** desktop runtime, and a local Web runtime — zero cloud dependency, zero telemetry, 100% local execution.

---

## Architecture Overview

```text
+-------------------------------------------------------------------------+
|  Office of Agents Frontend (React 18 + Three.js / R3F + OLED Command HUD) |
+-----------------------------------+-------------------------------------+
                                    | HTTP REST + WebSocket (/ws)
                 +------------------+------------------+
                 |                                     |
    +------------v------------+           +------------v------------+
    |  Tauri v2 Desktop App   |           |   Local Web Runtime     |
    |  Rust + Axum + SQLite   |           |  Node.js + Express      |
    |  127.0.0.1:<ephemeral>  |           |  127.0.0.1:4310         |
    +------------+------------+           +------------+------------+
                 |                                     |
                 +------------------+------------------+
                                    |
        +---------------------------+---------------------------+
        |                           |                           |
  Claude Code CLI             Antigravity / Gemini          Codex CLI
  (`claude agents --json`,    (`conversation_summaries.db`, (`codex exec`,
   `stream-json`, `--resume`)  `brain/*/transcript.jsonl`)   `state_5.sqlite`)
```

---

## Key Capabilities

### 1. Square 24x24 Architectural Command Loft (3D Studio)
- **Split-Level Director Command Deck (`+0.52m`):** Elevated walnut-and-steel command deck with triple curved telemetry monitors, illuminated stairs, wall telemetry board, and NOC server racks.
- **Glass War Room Pavilion:** Transparent steel-framed conference room with interactive Sprint & Architecture board and structured multi-agent meeting seating.
- **4-Tier Organizational Hierarchy:**
  - **Tier 0 — Director:** Configurable display name (defaults to OS username) with inline rename and floor oversight.
  - **Tier 1 — Pinned Senior Coordinators (`Claude Main`, `AGY Main`):** Dedicated command desks positioned between the War Room and Command Deck with historical recall and approval-gated delegation.
  - **Tier 2 — Middle Executors (`2 x 6` Grid):** 12 pre-spawned workstations for active repository conversations with live overhead status pills (`currentAction`, `Working`, `Waiting`, `Idle`).
  - **Tier 3 — Junior Lab Pods (`3 x 8` Grid):** 24 pre-spawned compact pods for subagents and delegated workers with parent-child visual links (shown exclusively for desk-seated active agents) and dynamic overflow expansion.
- **Open Atrium Rest Lounge & Espresso Bar:** Open-plan oak decking where idle agents (`< 4h`) automatically step away from desks; Review Bay perimeter alerts agents awaiting user input.

### 2. Local Discovery & Historical Recall
- **Real-Time Live Watching:** Debounced filesystem watchers over `~/.gemini/antigravity` (`conversation_summaries.db` + `brain/`), `~/.claude/sessions` & `projects/`, and `~/.codex/`.
- **Transcript-Aware Liveness:** Combines SQLite timestamps with `transcript.jsonl` mtime (`90s` live write detection), 120-minute `not_fully_idle` support for long-running subagents, and parent-of-active-subagent promotion.
- **Zero-Token FTS5 History Recall:** Search past conversations across Claude, Codex, and Antigravity locally and resume into an active desk session on demand.
- **Deep Trace Inspector:** Inspect live tool calls (`Read`, `Edit`, `pwsh`/`Bash` IN/OUT pairs, diffs, token counts, and durations) without switching windows.

### 3. Safe CLI Orchestration & Multi-Agent Meetings
- **Human-in-the-Loop Approvals:** Senior delegation proposals (`spawn_middle`, `resume_middle`) queue in the Approval Queue before spawning any external CLI.
- **Per-Session Permission Controls:** Independent `Edits` and `Auto` toggles mapped cleanly to each CLI's native flags, plus concurrency limits, cooldowns, and rate-limit circuit breakers.
- **Structured Team Meetings:** Assemble role-based specialists (Dev, QA, Tester, DevOps, Security, or custom roles) for multi-round proposal and cross-critique sessions with `@mention` routing and archived Markdown meeting notes.
- **Process Tree Isolation:** Managed desktop agents run inside Windows Job Objects (or POSIX process groups) so every child process terminates cleanly on stop or app exit.

---

## Requirements

- **Node.js** `>= 22.5.0`
- **Rust + Cargo** (for Tauri v2 desktop builds; on Windows, Visual Studio 2022 MSVC C++ Build Tools + WebView2)
- At least one local agent CLI installed (`claude`, `agy`, or `codex`)

---

## Quick Start

### Windows Launcher (`01_run.bat`)

Run `01_run.bat` for an interactive launcher menu, or pass a mode directly:

```bat
01_run.bat web     :: Launch Web UI (http://localhost:5173) + Node server (:4310)
01_run.bat dev     :: Launch Tauri v2 Desktop app in hot-reload dev mode
01_run.bat build   :: Compile release desktop binary (.exe) and Windows installers (.exe / .msi)
01_run.bat run     :: Launch built desktop binary (src-tauri/target/release/office-of-agents-desktop.exe)
01_run.bat test    :: Run both Rust and Node test suites
```

### Manual Commands (Windows / macOS / Linux)

```bash
# Install dependencies
npm install

# Run Web UI + local API server
npm run dev

# Run Tauri v2 Desktop app in dev mode
npm run dev:tauri

# Build production desktop bundles (.exe / .msi / .dmg / .AppImage)
npm run build:tauri
```

---

## Verification & Testing

```bash
# TypeScript type-check (frontend + Node server)
npm run typecheck

# Production client + server build
npm run build

# Node backend & layout test suite (45 tests)
npm test

# Rust strict clippy & unit test suite (47 tests)
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## Project Structure

```text
office-of-agents/
├── src/                  # React 18 + Three.js / R3F 3D studio & OLED HUD
│   ├── api/              # Unified HTTP/WS client + Tauri IPC bootstrap
│   ├── components/       # CommandDock, AgentInspector, OrgTreeSidebar, Modals, RoomCustomizer
│   ├── config/           # Specialist role profiles & model bindings
│   └── scene/            # StudioEnvironment, Workstation, AgentAvatar, GMCorner, MeetingRoom, HierarchyLinks
├── shared/               # Shared domain types, path utilities, and 3D room layout math
├── src-tauri/            # Tauri v2 + Rust backend (Axum router, SQLite FTS5, discovery, process pool)
├── server/               # Local Node.js + TypeScript backend & test suites
├── docs/                 # Architecture specs, CLI command reference, and safety invocation rules
└── 01_run.bat            # Windows toolchain & Web/Desktop launcher
```

---

## Privacy & Local Security

- **Zero Telemetry:** No analytics, no external servers, no account sign-in required.
- **Loopback Binding:** Both the Tauri embedded server and local Web bridge bind strictly to `127.0.0.1` with constant-time Bearer token validation and strict Origin checks.
- **Local Storage Only:** Session state, meeting notes, and uploaded images stay strictly on your machine (`data/` in Web mode, OS app-data directory in Desktop mode, configurable via `OFFICE_OF_AGENTS_DATA_DIR`).

---

## License

MIT License — Copyright (c) 2026 **Duke Nguyen** (`duc.nguyen@onethesis.com`). See [LICENSE](LICENSE).

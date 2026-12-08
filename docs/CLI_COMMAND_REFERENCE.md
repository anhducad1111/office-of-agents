# Verified CLI Command Reference (Claude Code, Antigravity `agy`, Codex)

**Author:** Duke Nguyen (<duc.nguyen@onethesis.com>)
**Repository:** Office of Agents (`office-of-agents`)

---

## 1. Purpose

This document is the single authoritative command-line reference for agents and runtime orchestrators in `office-of-agents`. All programmatic invocations MUST follow the verified builder functions in [`server/orchestrator/cliCommandBuilder.ts`](../server/orchestrator/cliCommandBuilder.ts) and the safety limits in [`docs/SAFE_INVOCATION_RULES.md`](./SAFE_INVOCATION_RULES.md).

---

## 2. Claude Code CLI (`claude`)

Verified official flags for non-interactive headless execution (`claude -p`):

| Flag | Purpose | Rule / Constraint |
| --- | --- | --- |
| `-p, --print` | Non-interactive execution returning result to stdout and exiting | Required for managed CLI turns |
| `--session-id <uuid>` | Bind new session transcript to a deterministic UUID | MUST be valid RFC 4122 UUID |
| `-r, --resume <id>` | Continue an existing Claude conversation by session UUID | Mutually distinct from fresh `--session-id` |
| `-n, --name <name>` | Set human-readable session title | Fresh session turns |
| `--add-dir <dir>` | Grant workspace directory read/edit scope | Always pass resolved repo `cwd` |
| `--permission-mode <mode>` | `auto`, `acceptEdits`, `plan`, `dontAsk`, `default` | Use `auto` or `acceptEdits` cleanly; never `--dangerously-skip-permissions` |
| `--permission-prompts none` | Prevent headless `-p` from blocking on interactive TTY permission dialogs | Always include on `-p` subprocesses without an interactive TTY |
| `--model <slug>` | Official alias (`sonnet`, `opus`, `haiku`) or model slug | Never pass UI display labels (`"Claude Code CLI"`, `"Default"`) |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh`, `max` | Omit for unsupported models (e.g. `claude-haiku-4-5`) |
| `--output-format <fmt>` | `text`, `json`, `stream-json` | Managed turns use `stream-json --verbose --include-partial-messages` for real-time tool progress & streaming tokens |
| `CLAUDE_CONFIG_DIR` | Environment variable isolating separate personal/work accounts | Manual separation only; never auto-rotate |

### Canonical Claude Commands
- Fresh turn:
  ```sh
  claude --session-id <uuid> --name "<name>" --add-dir "<cwd>" --permission-mode auto --permission-prompts none -p "<prompt>" --output-format text
  ```
- Resume turn:
  ```sh
  claude --resume <session-uuid> --add-dir "<cwd>" --permission-mode auto --permission-prompts none -p "<prompt>" --output-format text
  ```

---

## 3. Antigravity CLI (`agy`)

Verified official flags for Antigravity headless turns (`agy -p`):

| Flag | Purpose | Rule / Constraint |
| --- | --- | --- |
| `-p, --print` | Headless single-turn print execution | Required for CLI invocation |
| `--conversation <id>` | Continue a specific Antigravity conversation ID | Use captured `conversation_id` from previous `--output-format json` response |
| `--add-dir <dir>` | Add workspace directory scope | Pass resolved repo `cwd` |
| `--mode <mode>` | `accept-edits`, `auto`, `plan` | Use `--mode auto` so safe inspection commands (e.g. `git log`) are not soft-denied/canceled in `-p` mode; NEVER `--dangerously-skip-permissions` |
| `--model <slug>` | Model base slug from `agy models` | Use `resolveAgyModelArgs(sanitizeCliModelArg(model), effort)` |
| `--effort <level>` | `low`, `medium`, `high`, `xhigh`, `max` | Only pass when base model supports effort |
| `--output-format <fmt>` | `text`, `json`, `stream-json` | Managed turns use `json` to capture `conversation_id`, `status`, and `response` |
| `--print-timeout <dur>` | Timeout ceiling (e.g. `45s`, `0s`) | Bounded per turn |

### JSON Envelope (`--output-format json`)
`agy -p "..." --output-format json` returns a JSON envelope containing:
- `conversation_id`: real on-disk brain UUID (`~/.gemini/antigravity-cli/brain/<conversation_id>` or `~/.gemini/antigravity/brain/<conversation_id>`)
- `status`: `"SUCCESS"`, `"ERROR"`, or `"CANCELED"`
- `response`: assistant reply text

### Canonical Antigravity Commands
- Fresh managed turn:
  ```sh
  agy --add-dir "<cwd>" --mode auto -p "<prompt>" --output-format json
  ```
- Follow-up / external conversation turn:
  ```sh
  agy --add-dir "<cwd>" --conversation <conversation_id> --mode auto -p "<prompt>" --output-format json
  ```

---

## 4. OpenAI Codex CLI (`codex`)

Verified official flags for `codex exec`:

| Flag | Purpose | Rule / Constraint |
| --- | --- | --- |
| `codex exec` | Headless non-interactive execution | Entry point for new turns |
| `codex exec resume <id>` | Resume an existing thread using captured `thread_id` | Global flags precede `resume` |
| `--json` | Emit JSONL events (`thread.started`, `item.completed`, `turn.completed`) | Required to capture `thread_id` and stream messages |
| `--skip-git-repo-check` | Allow folders outside `.git` worktrees | Always include for non-git workspaces |
| `-C <dir>` | Set working directory for fresh `exec` | Fresh turns only (resume restores thread cwd unless passed before `resume`) |
| `--approve-for-me` | Auto-approve edits/commands in `workspace-write` sandbox | **CONFLICT RULE:** NEVER pass `--sandbox` or `-c sandbox_mode=...` together with `--approve-for-me` (Codex rejects the combination) |
| `--sandbox <mode>` | `read-only` or `workspace-write` (when NOT using `--approve-for-me`) | Omit whenever `--approve-for-me` is set |
| `-m <slug>` | Model identifier | Validated via `sanitizeCliModelArg` |
| `-c model_reasoning_effort="<lvl>"` | `low`, `medium`, `high` | Quote TOML string value cleanly |

### Canonical Codex Commands
- Fresh turn (safe read-only or workspace-write, NO `--approve-for-me`):
  ```sh
  codex exec --json --sandbox workspace-write --skip-git-repo-check -C "<cwd>" "<prompt>"
  ```
- Fresh turn with `--approve-for-me` (MUST omit `--sandbox`):
  ```sh
  codex exec --json --approve-for-me --skip-git-repo-check -C "<cwd>" "<prompt>"
  ```
- Resume turn with `--approve-for-me` (flags BEFORE `resume`, omit `sandbox_mode`):
  ```sh
  codex exec --approve-for-me resume <thread_id> --json --skip-git-repo-check "<prompt>"
  ```

---

## 5. Audited Bugs Fixed by `cliCommandBuilder.ts`

1. **`--dangerously-skip-permissions` on `agy`**: Replaced with official `--mode auto`.
2. **Placeholder UI strings in `--model` / `-m`**: Filtered `"Claude Code CLI"`, `"Antigravity / Gemini"`, `"Codex CLI"`, and `"Default"` via `sanitizeCliModelArg()`.
3. **`codex exec --sandbox ... --approve-for-me` hard CLI error**: Enforced mutual exclusion so `--sandbox` and `-c sandbox_mode=...` are omitted whenever `--approve-for-me` is active.
4. **Missing `conversation_id` capture on `agy` managed turns**: Switched managed `agy` turns to `--output-format json` + `parseAgyJsonEnvelope()` so Turn 2+ resumes the real conversation thread cleanly and live trace links to its `.gemini/antigravity-cli/brain/<id>` log.
5. **Headless `claude -p` missing `--permission-prompts none` / `--add-dir`**: Added `--add-dir` and `--permission-prompts none` cleanly.
6. **Stale / cross-repo `claude --resume <id>` failures (`No conversation found with session ID`)**: Added `claudeSessionExistsForCwd()` to verify `<CLAUDE_HOME>/projects/<slug>/<sessionId>.jsonl` exists before passing `--resume`, resetting stale or switched-repo sessions automatically.

---

## 6. Senior Coordinator Orchestration Block Format

Tier 1 Senior Coordinators (`Claude Main`, `AGY Main`) may emit fenced ```` ```orchestrate ``` ```` JSON blocks ONLY when proposing work for Director Duke's approval queue:

```orchestrate
{"action":"spawn_middle","provider":"claude","name":"Worker","role":"Specialist","cwd":"C:\\repos\\app","allowEdits":true,"prompt":"Inspect module X"}
```

```orchestrate
{"action":"resume_middle","provider":"gemini","rawId":"<conversation-uuid>","cwd":"C:\\repos\\app","allowEdits":true,"prompt":"Continue verification"}
```

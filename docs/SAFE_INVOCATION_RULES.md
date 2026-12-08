# Safe Programmatic Invocation Rules (Claude Code & Antigravity)

**Author:** Duke Nguyen (<duc.nguyen@onethesis.com>)
**Repository:** Office of Agents (`office-of-agents`)

---

## 1. Purpose & Risk Boundary

Both **Anthropic (Claude Code)** and **Google (Antigravity / `agy`)** draw a strict enforcement line between:

1. **Interactive / Operator-Controlled Local CLI Usage**: Running unmodified official CLI binaries (`claude`, `agy`) locally under explicit human supervision.
2. **Prohibited Credential Abuse**: Extracting consumer subscription OAuth tokens, proxying consumer entitlements into external loops, pooling/rotating multiple consumer accounts to evade quota windows, or running unattended background polling daemons.

Violating these rules risks immediate account suspension or permanent loss of Antigravity / Claude access.

---

## 2. Hard Prohibitions (Strictly Enforced by Code)

1. **Zero OAuth Token Extraction or Proxying**
   - Never read or forward tokens from `.credentials.json`, `.claude.json`, Keychain, or Antigravity auth storage.
   - `accountProbe.ts` inspects display metadata only (`email`, `orgName`, CLI presence).
2. **Zero Daemon Hub Scraping**
   - `agyConversationService.ts` MUST only connect via official environment variables (`ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN`). Reading internal `daemon/hub_*.json` files for CSRF tokens is forbidden.
3. **Zero Automatic Account Rotation**
   - Never rotate consumer accounts programmatically to bypass 5-hour or weekly rate-limit windows.
   - Multiple personal/work accounts may only be kept separate manually via `CLAUDE_CONFIG_DIR` or native IDE sign-in.
4. **Zero Unattended Multi-Spawn Loops from Orchestrations**
   - Tier 1 Senior Coordinators (`Claude Main`, `AGY Main`) CANNOT spawn Tier 2 Middle sessions or recall historical conversations automatically. Every `spawn_middle` or `resume_middle` proposal enters `pendingApprovals` and waits for explicit human confirmation (`Approve & Run`).
5. **Strict Ban on `--dangerously-skip-permissions` Bypass Flags**
   - `--dangerously-skip-permissions` is banned across the entire codebase.
   - Operator-approved Seniors and Middle workers use official built-in safe auto modes (`--permission-mode auto` for Claude Code and `--mode auto` for Antigravity CLI), never raw permission-bypass flags.
6. **Zero Automatic Retries on Rate-Limit or Account Warnings**
   - Any CLI failure containing `429`, `rate limit`, `too many requests`, `quota exceeded`, `usage limit`, `unauthorized`, `suspended`, `recertify`, `account disabled`, `forbidden`, or `invalid token` trips the provider circuit breaker immediately without retrying.

---

## 3. Enforced Technical Guardrails (`SafetyPolicyGuard`)

| Guardrail | Consumer OAuth Safe Mode | API Key Mode (`ANTHROPIC_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY`) |
| --- | --- | --- |
| **Max Concurrent CLI Processes / Provider** | `2` | `5` |
| **New Spawn Cooldown / Provider** | `5,000 ms` | `1,000 ms` |
| **429 / Auth / Quota Circuit Breaker** | `5 min` lockout (manual reset or expiry) | `5 min` lockout (manual reset or expiry) |
| **Senior Orchestration Execution** | Mandatory Human Approval Queue | Mandatory Human Approval Queue |
| **Local History Search & Trace Inspection** | 0 LLM tokens, read-only local disk | 0 LLM tokens, read-only local disk |

---

## 4. Operator Workflow

1. Point `Claude Main` or `AGY Main` at a target repository via `Repo Access`.
2. Send an architectural or delegation instruction.
3. When a Senior proposes child tasks (`spawn_middle` / `resume_middle`), the top-bar notification halo pulses amber and `AgentInspector` displays the inline approval banner.
4. Inspect `provider`, `action`, `cwd`, and `prompt`, then click **Approve & Run** or **Reject**.
5. If heavy automated batch runs are needed without consumer quota throttling, configure official `ANTHROPIC_API_KEY` or `GEMINI_API_KEY` instead of consumer OAuth.

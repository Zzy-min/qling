# Qling (轻灵)

<!-- source-version: 2.0.0 | published-version: 1.5.0 -->
Source version (`main`): **2.0.0** (unpublished on external package channels). The latest verified published release is **`v1.5.0`** across GitHub Release, npm, WinGet, and the public Scoop bucket. Actual per-channel state is in [Distribution status](#distribution-status).

[![Node](https://img.shields.io/badge/Node-%E2%89%A522-339933?logo=node.js&logoColor=white)](#install)
[![GitHub Release](https://img.shields.io/github/v/release/Zzy-min/qling?label=release)](https://github.com/Zzy-min/qling/releases/latest)
[![npm](https://img.shields.io/npm/v/@qlingzzy/qling?label=npm)](https://www.npmjs.com/package/@qlingzzy/qling)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[中文说明](README.md) · [Install guide](docs/install.md) · [60-second demo](docs/demo.md) · [CHANGELOG](CHANGELOG.md)

**A local-first AI Agent workbench (CLI / TUI / Qling Desktop) with credential-aware model routing and inspectable workflows.**

Qling brings chat, tool execution, permissions, memory, recovery, background work, desktop automation, and a native desktop workbench into one control surface. It does not treat “the model said it is done” as success: every run has an explicit outcome, tool calls have a timeline, domain-aware verification checks artifacts, failures can pause with context intact, and long-running missions can survive the terminal session.

> Runtime state and diagnostics stay local by default. Model requests go only to the Provider you configure; with Ollama, the model can stay local too.

[Download the latest release](https://github.com/Zzy-min/qling/releases/latest) · [Install](docs/install.md) · [Report an issue](https://github.com/Zzy-min/qling/issues)

## Why Qling

Most agent CLIs solve “let the model call tools.” Qling focuses on what happens after the tool call: where state lives, whether failure is reported honestly, what happens when the terminal disconnects, whether cost data is complete, and whether you can inspect a reviewable evidence chain.

| Principle | What Qling does | Inspect it with |
|---|---|---|
| **Local-first, with an explicit network boundary** | Sessions, checkpoints, memory, missions, traces, and diagnostics default to `~/.qling/`; remote Provider boundaries remain visible. | `qling privacy`, `qling storage`, `qling doctor` |
| **Truthful outcomes** | Runs end as `succeeded`, `paused`, `exhausted`, `failed`, or `canceled`; unfinished work is never reported as success. | `qling run ... --json`, Dashboard |
| **An evidence chain** | Tool start/end events, failure categories, recovery actions, usage sources, and run state are structured and locally inspectable. | `/trace`, `/usage`, `qling dashboard start` |
| **Recovery by design** | Checkpoints, session resume, workflow resume, and Missions preserve the run context needed to continue. | `/checkpoint`, `/resume`, `qling mission` |
| **Terminal-native UX** | Slash discovery, completion, multiline editing, history search, managed scrollback, and Chinese aliases. | `qling`, `/help`, `qling shortcuts` |
| **Explainable safety** | Permission rules, guards, write sandboxing, secret redaction, and daemon authentication are visible controls. | `/permissions explain`, `/config`, `/hooks` |
| **Controlled extensibility** | Local Markdown skills, MCP, lifecycle Hooks, signed-manifest plugins, ACP, and a Node SDK. | `/skill`, `qling mcp`, `qling acp` |
| **Credential-aware model routing** | Inspired by Codex Router with readiness badges, grouped folding, real-time alias search, and safe cross-provider switching across modern LLMs. | `/model`, `/model list`, `qling models` |
| **Qling Desktop Workbench** | Electron + React desktop app featuring Codex-style dual sidebars (project-grouped threads on the left, collapsible Diff Review accordion and timeline on the right), an in-app document reader, and an embedded multi-tab browser (`Ctrl+Shift+B`). | `npm run desktop`, `qling desktop` |
| **Computer Use v3 and live preview** | Inline `auto_capture`, multi-step `batch` macros, non-stealing `restore_window`, and a live Mini PiP plus canvas with a virtual AI cursor and click ripples that never hijack foreground mouse control. | Desktop Mini PiP / Computer Use canvas |
| **Result Judgment v3 and Efficiency Guard v2** | Domain-aware progress and completion gates (`coding`, `computer_use`, `research`, `document`) with OOXML/PDF/image structural verification, plus persisted `agent`/`plan`/`auto`/`turbo` modes. | Continuous loop, Desktop mode selector |

## Runtime shape

```mermaid
flowchart LR
    A["TUI / Headless / ACP / Mission"] --> B["Agent Runtime"]
    B --> C["Provider Gateway"]
    B --> D["Tools / MCP / Skills"]
    D --> E["Guard + Permissions + Verification"]
    B --> F["RunOutcome + Recovery"]
    E --> G["Local state / traces / memory"]
    F --> G
    G --> H["Dashboard / resume / recap"]
```

One kernel serves the interactive TUI, scripted NDJSON, editor ACP, and background Missions. Provider, MCP registry, memory, and the tool dispatcher are bound to the active agent so concurrent agents cannot cross wires; critical JSON state uses atomic writes with backup recovery.

## Install

The four entry points differ only in packaging; the runtime kernel is identical.

### Windows portable release

Download `qling-win-x64.zip` from [GitHub Releases](https://github.com/Zzy-min/qling/releases/latest) and run `qling.exe`. Bundled Node v22.23.3 — no system Node required.

### WinGet (Windows)

```powershell
winget install --id Zzy-min.qling -e
```

The official source carries `1.3.1`, `1.4.1`, and **`1.5.0`** ([PR #494170](https://github.com/microsoft/winget-pkgs/pull/494170) merged and published). Run `winget source update` first if your local index has not refreshed.

### npm

```bash
npm install -g @qlingzzy/qling
qling --version
```

npm `latest` is **1.5.0** (if a mirror has not synced yet, pass `--registry=https://registry.npmjs.org/`).

### Source

```bash
git clone https://github.com/Zzy-min/qling.git
cd qling
npm install
npm run build
node dist/index.js --version   # prints qling/2.0.0
```

`npm run build` cleans `dist/`, compiles TypeScript, then builds the Dashboard. The desktop app additionally needs `npm run desktop:build` (which builds the backend first).

## Configure a model

Fastest path:

```bash
qling setup
```

Running `qling` with no configured connection opens an interactive picker for a ChatGPT account, a Grok account, an API key, or a local model. The choice applies in the same process; `qling setup` reconfigures later. API keys are entered with hidden input. Non-secret connection profiles and credential references live under `auth/` in the state directory. Qling-stored API keys and ChatGPT credentials are encrypted with the current user's DPAPI on Windows and protected by a private directory plus `0600` file permissions on macOS/Linux — this is not OS keychain encryption. Grok credentials are owned and stored by the official CLI; Qling keeps only a connection reference. Existing `.env` files and advanced settings are never replaced.

`qling login [chatgpt|grok]` / `/login` reauthorizes. `qling logout [provider]` / `/logout` disconnects Qling without ending the global Grok CLI session, and keeps the signed-out account metadata so a restart cannot silently fall back to API billing. Grok accounts require the [official Grok Build CLI](https://x.ai/cli); Qling does not install it. `qling auth status` / `/authstatus` only inspects local state — it never refreshes or sends a model request. If the account catalog fails you can type a model manually and mark it unverified; a successful login does not prove subscription entitlement or working inference.

The default Goal Evaluator follows the active connection, and switching or logging out takes effect immediately. A standalone evaluator service needs its own key. In account mode, dream consolidation and session-graph summaries degrade locally; semantic vectors require separate `QLING_MEMORY_SEMANTIC_ENDPOINT` and `QLING_MEMORY_SEMANTIC_API_KEY`, and vision requires separate `QLING_VISION_PROVIDER` and `QLING_VISION_API_KEY`. These auxiliary paths never reuse a previous connection's key or send an account reference as a token.

No TTY, piped input, and `run --json` never open a wizard; a missing connection returns `LLM_CONNECTION_REQUIRED` with `qling setup` guidance. Existing environment variables still work, and provider-specific variables take precedence over a stored profile key. Account mode never falls back to API billing. You can also set variables manually:

```powershell
[Environment]::SetEnvironmentVariable('QLING_LLM_API_KEY', '<your-key>', 'User')
```

### Configuration precedence

With no new connection profile selected, low to high:

1. Built-in defaults
2. Workspace `qling.config.{yaml,yml,json}` or `--config <path>`
3. `QLING_LLM_*` environment variables
4. CLI `--provider` / `--model` / `--endpoint` / `--api-key`
5. In-process `/model` session switch (never written back to the config file)

If only `--provider` or `QLING_LLM_PROVIDER` is given and endpoint/model are still defaults, that provider's presets fill in the endpoint and model. `QLING_LLM_API_KEY` belongs to the provider active at startup and is never reused as the new provider's key after a switch.

Provider-specific variables:

| Provider | Variable | Notes |
| --- | --- | --- |
| deepseek | `DEEPSEEK_API_KEY` | DeepSeek official series |
| dashscope | `DASHSCOPE_API_KEY` | Alibaba Cloud Bailian (Qwen, Qwen-Coder) |
| zhipu | `ZHIPU_API_KEY` | Zhipu GLM series |
| moonshot (kimi) | `MOONSHOT_API_KEY` | Moonshot Kimi series |
| minimax | `MINIMAX_API_KEY` | MiniMax series |
| mimo | `MIMO_API_KEY` | Xiaomi MiMo series |
| siliconflow | `SILICONFLOW_API_KEY` | SiliconFlow hosted compute |
| mistral | `MISTRAL_API_KEY` | Mistral AI / Vibe Code keys |
| openai | `OPENAI_API_KEY` | OpenAI official series |
| anthropic | `ANTHROPIC_API_KEY` | Anthropic Claude series |
| gemini | `GEMINI_API_KEY` | Google Gemini series |
| xai | `XAI_API_KEY` | xAI API (Grok) |
| openrouter | `OPENROUTER_API_KEY` | OpenRouter aggregation |
| ollama | *(no key)* | Local offline models (defaults to `http://localhost:11434/v1`) |
| chatgpt / grok-account | *(CLI/OAuth session)* | Official account auth (Grok sessions get client version headers to avoid HTTP 426) |

Concrete model names come from the runtime output of `qling models` and `/model list`; this document does not freeze a model catalog.

### Interactive model picker and routing (`/model`)

Qling ships a multi-level, credential-aware model picker modeled on Codex Router:

- **Readiness badges**:
  - `★ active` — the model and provider active in this session;
  - `✓ ready` — the matching API key is present, so switching is immediate;
  - `⚡ keyless` — local models (Ollama) or unauthenticated endpoints;
  - `🔒 account` — ChatGPT / Grok sessions managed by the official CLI;
  - `○ needs key` — no key yet; the picker names the exact missing variable (for example `MOONSHOT_API_KEY`).
- **Grouped sections**: domestic providers, international flagships, local engines, and account connections, each labeled with its model count.
- **Live filtering and aliases**: typing inside `/model` filters in place; built-in vendor aliases (`ds`, `qwen`, `kimi`, `claude`, `gpt`, `glm`, `grok`, …) jump straight to the vendor.
- **Context awareness and isolation**:
  - Shows each model's context window (for example `1M ctx · 131k out`);
  - Enforces single-provider key isolation: `/model use <preset>` refuses to switch to a vendor whose key is absent, so a previous key is never sent to a new endpoint;
  - Lists only the current vendor's presets by default; `qling models --all` or `/model list --all` expands to every preset, still without calling other vendors or reading their keys.

Common subcommands:

```text
/model                  # open the interactive picker in the TUI (prints grouped lists otherwise)
/model list [--all]     # list models with credential readiness (--current limits to this vendor)
/model list --remote    # live-probe the current vendor's /models endpoint
/model status           # active model, vendor, context window, and suggestions
/model use <preset>     # switch provider base (for example /model use qwen)
/model <model_name>     # switch model within the current provider
/model help             # full model help
```

Then, in a fresh terminal:

```bash
qling doctor
qling run "Analyze this repository and list the three most worthwhile fixes"
```

Qling supports OpenAI-compatible providers, and can run local models once Ollama is installed and running:

```text
/model use ollama
```

## 60-second path

```bash
qling doctor
qling
```

Inside the TUI:

```text
/help
/plan on
Analyze this repository: propose a plan first, then run the checks
/trace
/usage
```

What you get:

1. `doctor` reads only local state and loopback services, and never calls a model.
2. `/` opens a visible command panel; commands are not hidden behind prompts.
3. Tool execution forms a timeline instead of a single “done” sentence.
4. Controlled failures move into recovery or a paused state with the failure context preserved.
5. `qling mission start` hands long work to the local daemon so it survives closing the terminal.

A full recording script is in [docs/demo.md](docs/demo.md).

## Truthful execution semantics

Qling distinguishes five run outcomes:

| Outcome | Meaning | Headless exit code |
|---|---|---:|
| `succeeded` | Task completed with a final answer | `0` |
| `paused` | The workflow kept failure context and waits for recovery or a decision | `2` |
| `exhausted` | The iteration budget ran out with work unfinished | `2` |
| `failed` | Structured terminal failure | `1` |
| `canceled` | Canceled by the user or the host runtime | `130` |

Scripts and CI can read versioned NDJSON:

```bash
qling run "Inspect the project and report a conclusion" --json
```

Output carries `schemaVersion: 1`, execution events, the final `outcome`, and usage. When provider usage, pricing, or subagent usage is incomplete, Qling marks `costIsPartial` / `usageIsIncomplete` instead of presenting an estimate as an exact bill.

Recovery entry points:

```text
/checkpoint before-refactor
/sessions
/resume latest
/recover status
/rewind
```

```bash
qling --continue
qling --resume <session-id>
qling workflow resume <workflow-id>
```

A repeating action produces a single `loop_detected` stop signal; a failed compaction keeps the original history and emits `compaction_failed` instead of retrying forever.

## TUI and recovery

`qling` enters the TUI by default. `/` opens command candidates, a prefix filters them, and `Tab` completes without executing. The status line shows model, session, branch, permission mode, goal, background tasks, and usage.

Common slash commands (a selection from 189 registered commands):

| Area | Commands |
|---|---|
| Sessions | `/checkpoint`, `/sessions`, `/resume`, `/rewind`, `/fork`, `/export`, `/exports` |
| Execution | `/plan`, `/goal`, `/verify`, `/recover`, `/trace`, `/diff`, `/loop`, `/refine` |
| Context | `/context`, `/usage`, `/compact`, `/repomap`, `/clear` |
| Local knowledge | `/skill`, `/memory`, `/dream`, `/distill`, `/knowledge` |
| Safety and diagnostics | `/privacy`, `/permissions`, `/doctor`, `/config`, `/mcp`, `/hooks`, `/sandbox`, `/trust` |
| Background work | `/mission`, `/agents`, `/tasks`, `/dashboard`, `/mode` |
| Models and accounts | `/model`, `/login`, `/logout`, `/auth` |

The complete list is defined by `/help` in the TUI or `qling help`; the registry is checked in CI by `scripts/entry-consistency.mjs`.

<details>
<summary>Keyboard shortcuts (kept in sync with the code)</summary>

| Key | Behavior |
|---|---|
| `Enter` | Send the current input. |
| `Tab` | With empty input and turns present, enter managed scrollback; with no turns, open `/agents`; complete a slash prefix; otherwise keep the draft and hint. |
| `Shift+Tab` | Cycle normal → plan → auto(always-approve) → normal, keeping the draft. |
| `Ctrl+N` | Insert a newline and keep editing a multiline prompt. |
| `Ctrl+R` | Search this session's input history; a miss keeps the draft. |
| `Ctrl+A / Ctrl+E` | Move to the start / end of input. |
| `Ctrl+U / Ctrl+K` | Delete input before / after the cursor. |
| `Ctrl+L` | Clear the terminal view and redraw the input bar without losing the draft. |
| `Ctrl+C` | Clear non-empty input; with empty input, a second `Ctrl+C` confirms exit. |
| `Ctrl+Z` | Restore the local draft cleared by the last `Ctrl+C`. |
| `Ctrl+D` | Exit on empty input; keep the draft and hint otherwise. |
| `Esc` | Close overlays, restore focus and draft; never submits. |
| `↑ / ↓` | Navigate overlays; in the input area, walk history and restore unsent drafts. |
| `Ctrl+O` | Toggle expand/collapse for subsequent long tool output. |
| `Ctrl+\` | Open/close the session switcher. |
| `PgUp / PgDn` | Page within the current turn of managed scrollback. |

The full list is authoritative via `qling shortcuts` or `/shortcuts`.

</details>

Experimental token streaming is off by default. Enable it for the interactive TUI only:

```yaml
experimental:
  streaming_chat: true
```

You can also set `QLING_EXPERIMENTAL_STREAMING_CHAT=true`. Headless, Mission, and ACP continue to use full responses; providers without streaming support fall back once without duplicating the request.

## Qling Desktop Workbench

```bash
npm run desktop:build   # build backend and desktop renderer
npm run desktop         # launch Qling Desktop (same as qling desktop)
npm run desktop:test    # desktop unit tests (currently 13 files / 45 cases)
npm run desktop:smoke   # Electron smoke launch
```

- **Codex-style dual sidebars**: the left rail groups threads by project directory with pinning, on-demand search, multi-dimension filters, and a fixed settings entry at the bottom; the right side provides a capsule nav bar, a collapsible code-change Diff Review accordion with dual-column line numbers, a vertical rail timeline, and a visual context-usage bar.
- **Built-in document reader**: preview Markdown, PDF (page-rendered), DOCX, PPTX, XLSX, CSV, JSON, images, and code in-app, and open files produced by the conversation in the sidebar with one click. Large files are read as a bounded prefix and marked as truncated rather than loaded whole into memory.
- **Built-in browser and web search**: `Ctrl+Shift+B` opens an isolated multi-tab `<webview>` browser with keyword search, back/forward/reload, and one-click quoting of the current page summary into the conversation context.
- **Computer Use live preview**: when GUI actions run in the background (inline captures, multi-step `batch` macros, non-stealing window restore), a collapsible Mini PiP and full canvas replay the virtual cursor, click ripples, and drag paths without taking focus from the foreground mouse.
- **Persisted modes and Turbo**: `agent` / `plan` / `auto` / `turbo` modes persist across restarts.

> `npm run desktop` is equivalent to `qling desktop`, but the npm package and the portable ZIP do not ship the `desktop/` runtime directory. Running `qling desktop` from an installed package reports that clearly and points at the desktop release or `npm run desktop:build` instead of failing silently.

## Missions and local Dashboard

```bash
qling daemon start
qling mission start "Review the repository and produce a report"
qling mission list
qling mission attach <id>
qling dashboard start
```

Missions support `start`, `list`, `show`, `logs`, `attach`, `pause`, `resume`, `cancel`, and `retry`, with `stop` / `terminate` / `respawn` as intuitive aliases. A paused mission persists the session, message context, and `runId`; the daemon can resume from the saved run state after a restart.

The daemon listens on `127.0.0.1` only and generates a local bearer token. Any non-loopback listener must both explicitly allow remote binding and keep authentication enabled.

## Skills, MCP, and integrations

### Local skills

Markdown skills can live in built-in, user, or workspace directories and are discovered and invoked with:

```text
/skill list
/skill search test
/skill fix-failing-test
/fix-failing-test
```

Built-in slash commands take precedence over same-named skills so extensions cannot shadow the core control surface. Writes to skill support files (`references/`, `templates/`, `scripts/`) are validated against physical paths: if one of those directories is a symlink pointing outside the skill folder, the write is rejected. See [docs/skills.md](docs/skills.md).

### MCP

```bash
qling mcp
qling mcp presets
qling mcp add ...
```

MCP supports stdio and HTTP transports. Eager exposure remains the compatible default; an on-demand `search_tool` / `use_tool` catalog can be enabled. Output is limited by UTF-8 byte count with truncation metadata, and HTTP errors are never delivered as ordinary tool messages.

### Other entry points

- `qling acp`: ACP v1 NDJSON over stdio for editor integration.
- `@qlingzzy/qling` SDK: reuses AgentLoop and structured `RunOutcome`; see [docs/sdk.md](docs/sdk.md).
- JSON lifecycle Hooks: `SessionStart/End`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`.
- Local plugin sources: constrained by signed manifests and managed via `/plugin`.
- Channels: console, Telegram, and Slack; unconfigured channels only warn in `doctor`.

## Local data and security

The default state directory is `~/.qling/`, overridable with `--file-state-dir`. Typical contents:

- sessions, checkpoints, exports
- workspace and global memory with WAL
- mission, workflow, goal, and loop-task state
- redacted run traces and local audit artifacts
- daemon token, plugin index, and channel state

Quick inspection:

```bash
qling privacy
qling storage
qling config
qling permissions
qling doctor
```

Security defaults:

- API keys never enter prompts, traces, logs, or error bodies.
- `setup` never writes API keys into `.env`.
- Write tools are constrained by the workspace sandbox, permission policy, and guards.
- The daemon defaults to loopback plus bearer auth with a 1 MiB request-body limit.
- OTEL is off by default; when explicitly enabled it stays metadata-only and never exports conversation content.
- Corrupted memory is restored from backup and degraded to read-only rather than overwritten with empty data.
- Desktop approval audit records redacted arguments only, written with `0600` permissions.
- Switching workspaces retracts environment variables injected by the previous project, so `.env` files cannot leak across projects.

## Development and quality gates

```bash
npm install
npm run build          # clean + tsc + dashboard:build
npm test               # full unit suite
npm run test:smoke     # process-level smoke tests
npm run desktop:build  # backend + desktop renderer
npm run desktop:test   # desktop unit tests
npm run ci:check       # full gate
```

`ci:check` runs, in order: dashboard tests → build → entry consistency (command registry vs help) → unit tests → smoke tests → core evaluations (eval-smoke / tasks / anchored-edit / harness / context / memory / long-run / multi-agent) → packaging manifest validation → strict dependency-layer validation.

Individual evaluations:

```bash
npm run eval:smoke
npm run eval:recovery
npm run eval:tasks
npm run eval:anchored
npm run eval:llm            # requires a real provider
npm run eval:agent-repo     # requires a real provider
npm run validate:packaging
npm run dep:layers -- --strict
npm run entry:check
```

When touching recovery, packaging, or experimental editing, run the matching evaluation separately and check `git diff --check`. Background periodic timers call `.unref()`, and the test suites also use `--test-force-exit` so lingering external handles cannot hang until the CI timeout; Linux CI additionally runs Desktop typecheck, tests, and build alongside `ci:check`.

## Distribution status

Verified on **2026-12-02**; channel pages remain the source of truth after that date.

| Channel | Verified state | How it was checked |
|---|---|---|
| Source (`main`) | **`2.0.0`** (aligned with `desktop/package.json`; unpublished on external channels) | `node dist/index.js --version` |
| GitHub Release | **`v1.5.0`** (latest release, with ZIP / TGZ / `SHA256SUMS`) | `releases/tag/v1.5.0` |
| npm `@qlingzzy/qling` | **`1.5.0`** (`latest`) | `npm view @qlingzzy/qling dist-tags --registry=https://registry.npmjs.org/` |
| WinGet | Official source carries **`1.3.1`**, **`1.4.1`**, and **`1.5.0`** ([PR #494170](https://github.com/microsoft/winget-pkgs/pull/494170) merged and published) | upstream manifest directories |
| Public `Zzy-min/scoop-qling` bucket | **`1.5.0`** (portable ZIP and hash aligned with the GitHub Release) | bucket `qling.json` |
| Scoop Extras | Not listed (PR #18307 belongs to an unrelated package) | — |

**`1.5.0` is the latest verified published installer release; `main` source is at `2.0.0` (unpublished on external channels).** Each channel runs on an independent cadence; do not infer one channel's state from another.

Install and verification commands are in [docs/install.md](docs/install.md).

## Known issues

Confirmed and handled during this full audit:

- The “Global flags” list in `qling --help` was missing `--provider` / `--model` / `--endpoint` / `--api-key`, although all four are parsed and honored in `src/cli/startup-contract.ts`. They are now listed.
- An earlier README advertised `/queue`, which is not in the command registry. It has been removed; use `/tasks`, `/agents`, or `/mission` for background work.
- The desktop npm package does not include the `desktop/` runtime directory, so `qling desktop` from an installed package prints clear guidance instead of failing silently.

## Current boundaries

- Model tasks require a configured OpenAI-compatible Provider or a running local Ollama instance.
- Token streaming, browser act, LSP, anchored edit, dynamic discovery, and parts of JSON lifecycle Hooks remain explicit opt-ins.
- Dashboard and daemon are local control surfaces; exposing them to the public internet requires additional security configuration.
- `browser_fetch` requires Playwright Chromium.
- Computer Use depends on an external `cua-driver` and is disabled by default.
- Desktop takeover can only cancel local waiting; whether a remote driver actually stopped input cannot be confirmed locally, and the UI states that uncertainty explicitly.
- GitHub Release, WinGet, npm, and Scoop may run on different cadences; trust the version each channel reports.

## Long runs: turns and tool counts

CLI/TUI, ACP, and the task service default to a continuous run loop. `runtime.max_steps` is a checkpoint window over model responses (default 50), not a tool-call count or a stopping condition; on reaching it, Qling saves a checkpoint and continues the same task, with no need to type “continue.” Stagnation hints do not reset executed tools, the change ledger, or verification state.

```yaml
runtime:
  iteration_policy: continuous
  max_steps: 20             # checkpoint every 20 model responses
  max_model_turns: 0        # no hard model-turn cap; cancellation, safety, and cost budgets still apply
```

Set `max_model_turns: 100` to pause a single execution or resume at that model-response budget while keeping the session; `iteration_policy: fixed` restores the old hard `max_steps` cap. The environment equivalents are `QLING_RUNTIME_ITERATION_POLICY` and `QLING_RUNTIME_MAX_MODEL_TURNS`, and `/config` shows the effective values. Continuous mode can run longer and consume more tokens, so set a hard budget where needed.

Agents and subagents created directly through the SDK still default to a fixed `maxIterations` budget; the SDK can opt in with `iterationPolicy: "continuous"` and `maxModelTurns`. Each model response may request zero, one, or many tools; tool timeouts, model-request retries, and tool stagnation are handled separately and must not be conflated with task failure.

## Documentation

- [Installation and removal](docs/install.md)
- [60-second demo](docs/demo.md)
- [SDK](docs/sdk.md)
- [Skills](docs/skills.md)
- [Docker](docs/docker.md)
- [Web and browser routing](docs/web-routing.md)
- [Computer Use (experimental, off by default)](docs/computer-use.md)
- [OTEL metadata boundary](docs/otel.md)
- [Architecture layers](docs/architecture-layers.md)
- [1.5.0 source status and release checklist](docs/release-1.5.0.md)
- [1.4.1 release record](docs/release-1.4.1.md)
- [Changelog](CHANGELOG.md)

## Design principles

- **Local-first** — important runtime state stays inspectable on the machine by default.
- **Evidence over optimism** — tool timelines, verification, and structured outcomes beat model self-reporting.
- **Recoverable by design** — interruption and failure must have a continuation path.
- **Honest boundaries** — unsupported, unconfigured, and incomplete states stay explicit.
- **Terminal-native** — rich TUI plus plain text, Headless, and protocol surfaces.

## License

[MIT](LICENSE)

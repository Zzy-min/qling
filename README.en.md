# Qling (轻灵)

<!-- release-1.5.0-status -->
Source version: **1.5.0**. Published installer manifests remain at **1.4.1**; source updates do not establish a new npm, GitHub Release, or Scoop publication.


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
| **Qling Desktop Workbench** | Electron + React desktop app featuring Codex-style dual sidebars (project-grouped threads on the left, collapsible Diff Review accordion & timeline on the right), an in-app sidebar Document Viewer, and an embedded multi-tab Browser (`Ctrl+Shift+B`). | `npm run desktop`, `qling desktop` |
| **Computer Use v3 & Live Preview** | Inline `auto_capture`, multi-step `batch` macros, non-stealing `restore_window`, and a Doubao-style live Mini PiP + canvas with virtual AI cursor and click ripples that never hijack foreground mouse control. | Desktop Mini PiP / Computer Use canvas |
| **Result Judgment v3 & Efficiency Guard v2** | Domain-aware progress & completion gates (`coding`, `computer_use`, `research`, `document`) with OOXML/PDF/image structural verification and persisted `agent`/`plan`/`auto`/`turbo` modes. | Continuous loop, Desktop mode selector |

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

The same runtime serves the interactive TUI, versioned NDJSON, editor ACP, and background Missions. Provider, MCP registry, Memory, and the tool dispatcher are scoped to each Agent; critical JSON state uses serialized atomic writes and backup recovery.

## Install

### Windows portable release

Download `qling-win-x64.zip` from [GitHub Releases](https://github.com/Zzy-min/qling/releases/latest), extract it, then run:

```powershell
.\qling-win-x64\qling.exe --version
.\qling-win-x64\qling.exe doctor
.\qling-win-x64\qling.exe setup
```

The archive embeds Node.js. It does not require a system Node installation.

### WinGet (Windows)

`Zzy-min.qling` is in the [official WinGet repository](https://github.com/microsoft/winget-pkgs/tree/master/manifests/z/Zzy-min/qling) (manifest `1.3.1`; [PR #402294](https://github.com/microsoft/winget-pkgs/pull/402294) merged):

```powershell
winget source update
winget search Zzy-min.qling
winget install --id Zzy-min.qling -e
qling --version
qling doctor
qling setup
```

If your local source is stale, run `winget source update` again, or use the portable ZIP above. A missing API key returns `QLING_API_KEY_MISSING` instead of a JavaScript stack trace.

### npm

```bash
npm install -g @qlingzzy/qling --registry https://registry.npmjs.org/
qling --version
qling bootstrap
```

GitHub Releases, WinGet, and npm may publish on different schedules. Check the [release page](https://github.com/Zzy-min/qling/releases/latest), `winget show Zzy-min.qling`, and `npm view @qlingzzy/qling version` when an exact version matters.

### Source

Requires Node.js 22+ and npm 9+:

```bash
git clone https://github.com/Zzy-min/qling.git
cd qling
npm run bootstrap
npm link
```

Optional browser support:

```bash
npm run bootstrap -- --with-browser
```

`bootstrap` checks the local environment, installs dependencies, builds Qling, initializes its state directory, and points to `doctor` / `setup`. It does not silently enable the Dashboard, semantic memory, or dynamic discovery.

## Configure a model

```bash
qling setup
```

Run `qling` in an interactive terminal: a missing connection opens an account-first wizard (ChatGPT, Grok, API key, or local model). Saving continues into chat in the same process. `qling setup` reopens it. Keys use hidden input. Qling-owned API keys and ChatGPT credentials are stored under the configured state directory's `auth/`: Windows uses current-user DPAPI; macOS/Linux use a private directory and 0600 files, not an OS keychain. Grok credentials remain in the official CLI store; Qling saves only a connection reference. Existing `.env` and advanced settings are preserved.

Use `qling login [chatgpt|grok]` or `/login` to authorize again. Grok account mode requires the user-installed [official CLI](https://x.ai/cli); Qling does not install it. `qling logout [provider]` or `/logout` signs out Qling only, leaving the official Grok session intact. Detached account metadata remains selected to prevent automatic API billing fallback after restart. `qling auth status` or `/authstatus` checks local readiness without refresh or inference. Model catalogs can fail; manual models and inference remain explicitly unverified. Account mode never falls back to API billing.

The default Goal Evaluator follows the current connection, including switches and logout; a dedicated evaluator service requires its own key. In account mode, memory dreams and session graph summaries use local fallbacks. Embeddings require independent `QLING_MEMORY_SEMANTIC_ENDPOINT` and `QLING_MEMORY_SEMANTIC_API_KEY` settings; vision requires an independent `QLING_VISION_PROVIDER` and `QLING_VISION_API_KEY`. These helpers never send an account reference as a bearer token or reuse retired API credentials.

Pipes, non-TTY input, and `run --json` never prompt; missing credentials return `LLM_CONNECTION_REQUIRED` with setup guidance. Existing provider-specific environment variables remain supported and take precedence over stored API keys. Optional manual environment configuration:

```powershell
[Environment]::SetEnvironmentVariable('QLING_LLM_API_KEY', '<your-key>', 'User')
```

For manual environment changes, open a new terminal. The wizard itself requires no restart. Sending a task below invokes the selected model:

```bash
qling doctor
qling run "analyze this repository and identify three high-impact issues"
```

Qling supports OpenAI-compatible endpoints. After starting Ollama, choose the local preset with `/model use ollama`.

## 60-second path

```bash
qling doctor
qling
```

Inside the TUI:

```text
/help
/plan on
Analyze this repository. Plan first, then run checks.
/trace
/usage
```

This demonstrates local diagnostics, visible slash commands, a tool timeline, structured failure/recovery context, and usage completeness. For a background task:

```bash
qling daemon start
qling mission start "review this repository and prepare a report"
qling dashboard start
```

See [docs/demo.md](docs/demo.md) for the recording checklist.

## Truthful execution semantics

| Outcome | Meaning | Headless exit code |
|---|---|---:|
| `succeeded` | The task completed with final text | `0` |
| `paused` | Failure context was preserved for recovery or a human decision | `2` |
| `exhausted` | The iteration limit was reached before completion | `2` |
| `failed` | The run ended with a structured failure | `1` |
| `canceled` | The user or host canceled the run | `130` |

Use versioned NDJSON in scripts and CI:

```bash
qling run "inspect the project" --json
```

The stream includes `schemaVersion: 1`, execution events, the final `outcome`, and usage. When Provider usage, model pricing, or subagent usage is incomplete, Qling marks `costIsPartial` / `usageIsIncomplete` instead of displaying an estimate as an exact bill.

## TUI and recovery

Press `/` to open command candidates. Type a prefix and press `Tab` to complete without executing it. Common controls:

```text
/checkpoint before-refactor
/sessions
/resume latest
/recover status
/trace
/verify
/privacy
/permissions explain bash
/skill list
/memory status
```

`Shift+Tab` cycles normal → plan → auto(Always-approve) while preserving the current draft. Run `qling shortcuts` or `/shortcuts` for the current complete key map.

Experimental token streaming is off by default and only affects interactive chat when enabled:

```yaml
experimental:
  streaming_chat: true
```

Headless, Mission, and ACP keep complete responses by default. Unsupported streaming falls back once without duplicating the request.

## Qling Desktop Workbench

```bash
npm run desktop:build   # Build backend and desktop renderer
npm run desktop         # Launch Qling Desktop (equivalent to qling desktop)
npm run desktop:test    # Run desktop unit tests
```

- **Codex-style Dual Sidebars**: Left sidebar groups threads by project folder with collapse/expand, pinning, on-demand search/filtering, and pinned footer settings; right sidebar adds pill navigation, a collapsible Diff Review accordion with dual-column line numbers, a vertical timeline rail, and a visual context bar.
- **In-App Sidebar Document Viewer**: Preview Markdown, PDF (page-by-page rendering), DOCX, PPTX, XLSX, CSV, JSON, images, and source code natively inside the sidebar, with one-click open from generated chat artifacts.
- **Sidebar Embedded Browser & Web Search**: Press `Ctrl+Shift+B` to open an isolated multi-tab `<webview>` browser with direct web search, navigation controls, and one-click citation into the active conversation.
- **Doubao-style Computer Use Live Visualization**: Runs background GUI actions (`auto_capture`, multi-step `batch` macros, non-focus-stealing `restore_window`) while streaming a live Mini PiP and full canvas with virtual AI cursor, click ripples, and drag trails without interfering with foreground mouse input.
- **Persisted Modes & Turbo Mode**: Remembers `agent`, `plan`, `auto`, and `turbo` modes across restarts.

## Missions and local Dashboard

```bash
qling daemon start
qling mission start "complete the repository review"
qling mission list
qling mission attach <id>
qling dashboard start
```

Missions support pause, resume, cancel, retry, and read-only attach. A paused Mission saves the session, message context, and `runId` so the daemon can continue from persisted run state.

The daemon listens on `127.0.0.1` by default and creates a local bearer token. Non-loopback binding requires explicit remote permission and authentication cannot be disabled remotely.

## Skills, MCP, and integrations

Skills are loaded progressively from workspace, user, and bundled directories. Reference examples such as `repo-triage`, `fix-failing-test`, `add-function`, and `pr-summary` live under `skills/examples/`; copy one into a workspace or user skill directory before using it.

```text
/skill list
/skill search test
/fix-failing-test
```

See [docs/skills.md](docs/skills.md) for precedence and compatibility directories.

MCP supports stdio and HTTP transports. Eager exposure remains the compatibility default; optional `search_tool` / `use_tool` catalog mode reduces the initial tool schema. UTF-8 output limits carry truncation metadata, and HTTP errors are rejected instead of being delivered as normal MCP messages.

Other surfaces:

- `qling acp`: ACP v1 NDJSON stdio for editor integration.
- `@qlingzzy/qling` SDK: AgentLoop, `RunOutcome`, Provider errors, config, presets, and tool dispatch; see [docs/sdk.md](docs/sdk.md).
- JSON lifecycle Hooks: `SessionStart/End`, `PreToolUse`, `PostToolUse`, and `PostToolUseFailure`.
- Local plugins: signed manifests by default, with an explicit reviewed-local override for unsigned sources.
- Channels: console, Telegram, and Slack.

## Local data and security

Qling stores runtime state under `~/.qling/` by default; `--file-state-dir` overrides it. Typical data includes sessions, checkpoints, exports, memory/WAL, missions, workflows, goals, local tasks, redacted run traces, audit artifacts, daemon credentials, and plugin/channel state.

```bash
qling privacy
qling storage
qling config
qling permissions
qling doctor
```

Security defaults:

- API keys are excluded from prompts, traces, logs, and displayed error bodies.
- Write tools are governed by workspace sandboxing, permission policy, and guards.
- Daemon routes use loopback binding, bearer auth, and a 1 MiB default request limit.
- OTEL is off by default and, when doubly enabled, exports metadata only—not conversation content.
- Corrupted memory/state prefers backup recovery and read-only degradation over destructive empty writes.

## Development and quality gates

```bash
npm install
npm run build
npm test
npm run test:smoke
npm run desktop:build
npm run desktop:test
npm run ci:check
```

Focused local evaluations:

```bash
npm run eval:smoke
npm run eval:recovery
npm run eval:tasks
npm run eval:anchored
npm run validate:packaging
npm run dep:layers -- --strict
```

`ci:check` covers build, unit tests, smoke tests, core evaluations, packaging declarations, and strict dependency layers.

## Distribution status

Verified on **2026-11-05**; channel pages remain the source of truth after that date.

| Channel | Verified state |
|---|---|
| Source / GitHub Release | `v1.4.1`; Windows portable ZIP is published |
| **WinGet** | **[PR #402294](https://github.com/microsoft/winget-pkgs/pull/402294) merged**; package ID `Zzy-min.qling`, manifest `1.3.1` in [winget-pkgs](https://github.com/microsoft/winget-pkgs/tree/master/manifests/z/Zzy-min/qling/1.3.1)；[1.4.1 更新待审核](https://github.com/microsoft/winget-pkgs/pull/471445) |
| npm `@qlingzzy/qling` | **`1.4.1` published** (`npm view @qlingzzy/qling version`) |
| Public `Zzy-min/scoop-qling` bucket | **`1.4.1`** (portable ZIP + hash aligned with GitHub Release) |
| Scoop Extras | PR #18307 closed without merge |

Do not infer that every channel carries the same version. See [docs/install.md](docs/install.md) for install commands and verification.

## Current boundaries

- Model tasks require a configured OpenAI-compatible Provider or a running local Ollama instance.
- Token streaming, browser act, LSP, anchored edit, dynamic discovery, and parts of JSON lifecycle Hooks remain explicit opt-ins.
- Dashboard and daemon are local control surfaces; do not expose them directly to the public internet.
- `browser_fetch` requires Playwright Chromium.

## Documentation

- [Installation and removal](docs/install.md)
- [60-second demo](docs/demo.md)
- [SDK](docs/sdk.md)
- [Skills](docs/skills.md)
- [Docker](docs/docker.md)
- [Web/browser routing](docs/web-routing.md)
- [OTEL metadata boundary](docs/otel.md)
- [Architecture layers](docs/architecture-layers.md)
- [Changelog](CHANGELOG.md)

## Design principles

- **Local-first** — important runtime state stays inspectable on the machine by default.
- **Evidence over optimism** — tool timelines, verification, and structured outcomes beat model self-reporting.
- **Recoverable by design** — interruption and failure must have a continuation path.
- **Honest boundaries** — unsupported, unconfigured, and incomplete states stay explicit.
- **Terminal-native** — rich TUI plus plain text, Headless, and protocol surfaces.

## License

[MIT](LICENSE)

# agent-ctx-doctor

[![CI](https://github.com/shuaigeshangba/agent-ctx-doctor/actions/workflows/ci.yml/badge.svg)](https://github.com/shuaigeshangba/agent-ctx-doctor/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/agent-ctx-doctor.svg)](https://www.npmjs.com/package/agent-ctx-doctor)
[![npm downloads](https://img.shields.io/npm/dt/agent-ctx-doctor.svg)](https://www.npmjs.com/package/agent-ctx-doctor)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-007ec6.svg)](https://github.com/shuaigeshangba/agent-ctx-doctor/releases)
[![Node.js >= 18](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](./package.json)
[![Glama MCP](https://glama.ai/mcp/servers/shuaigeshangba/agent-ctx-doctor/badges/score.svg)](https://glama.ai/mcp/servers/shuaigeshangba/agent-ctx-doctor)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

> **Dual-Dimension Real-Time Health Monitor, Anti-Degradation ("Context-Rot") Detector & Auto-Healer for AI Coding Agents (`Codex CLI`, `Claude Code`, `Cursor`, `Gemini CLI`) and Host Machines.**

[English](./README.md) | [简体中文](./README.zh-CN.md) | [Changelog](./CHANGELOG.md) | [Security](./SECURITY.md) | [Contributing](./CONTRIBUTING.md) | [MIT License](./LICENSE)

<p align="center">
  <img src="https://raw.githubusercontent.com/shuaigeshangba/agent-ctx-doctor/main/docs/terminal-preview.svg" alt="agent-ctx-doctor dual-dimension diagnostic output" width="880" />
</p>

Ever notice your AI coding agent suddenly **"dumbing down"** mid-session—forgetting rules from `AGENTS.md`, repeating the exact same broken edit 4 times in a row, burning through your weekly token quota in hours, or stalling on simple test runs?

In real engineering workflows, perceived agent degradation comes from **two coupled dimensions**:

1. **Dimension 1 — Agent Cognitive & Context Rot**: Silent `AGENTS.md` truncation (`32 KiB` hard cutoff in Codex CLI), contradictory prompt directives, unignored lockfiles or build directories destroying your Signal-to-Noise Ratio (SNR), downgraded `reasoning_effort`, or saturated 100k+ token session histories poisoned by failed diffs.
2. **Dimension 2 — Host Machine Bottlenecks**: SSD swap thrashing, saturated CPU cores, tight disk headroom, high API gateway latency, or orphaned MCP / LSP / headless browser processes starving local tool execution.

**`agent-ctx-doctor`** diagnoses **both dimensions in real time** and **cures context degradation in one command**—built with **zero external runtime dependencies** (`Node.js >= 18`).

## Key Capabilities

### 1. Agent Cognitive & Anti-Degradation Radar
- **Silent Truncation Pinpointing**: Detects exact line cutoffs when `AGENTS.md` exceeds Codex CLI's `32 KiB` (`32,768 B`) limit, plus unclosed Markdown code fences and contradictory directives.
- **Context Signal-to-Noise (SNR) Audit**: Calculates workspace token signal vs. noise and catches unignored build/engine caches (`dist/`, `node_modules/`, Unity `Library/`, oversized lockfiles).
- **"Dumb-Down" & Loop Detection**: Flags accidental `reasoning_effort = "low"` config downgrades, high temperature settings, 100k+ token context rot, and repeated error/apology spirals in session transcripts.
- **Live Canary Sanity Probe (`probe`)**: Runs a deterministic multi-constraint JSON + arithmetic + negative-constraint micro-benchmark against your configured API key (`OPENAI_API_KEY` or `ANTHROPIC_API_KEY`) to separate genuine model endpoint degradation from local context rot.

### 2. Host Machine & Hardware Lifespan Telemetry
- **True Instantaneous CPU Load & Die Temperature (`°C`)**: Dual-point CPU time-slice sampling plus real Apple Silicon `IOHIDEventSystemClient` die temperatures (zero `sudo` required) and thermal throttling state.
- **Live GPU Core, VRAM & Temperature Radar**: Monitors GPU core utilization %, active VRAM allocation, and GPU die temperature across Apple Silicon (`IOAccelerator` + `IOHIDEventSystemClient`), Windows (`nvidia-smi` for NVIDIA RTX/GTX + WMI `GPUPerformanceCounters` & ACPI thermal zones for AMD/Intel), and Linux.
- **Accurate Memory, Swap & SSD Lifespan / Write-Amplification Index**: Parses native `vm_stat` + `sysctl vm.swapusage` on macOS, `Win32_PageFileUsage` on Windows, and `MemAvailable` on Linux; verifies SSD SMART health & NVMe wear (`Get-StorageReliabilityCounter` / `IOBlockStorageDriver`), measures NAND flash temperature + daily write volume (`GiB/day`), and alerts when heavy Swap + >90% full disk triggers destructive NAND write amplification.
- **New in `v0.5.0` — Read-Only Developer Disk Cache Radar (`npx agent-ctx-doctor caches` / HUD `🧹 Disk Caches`)**: Safely measures 20+ notorious SSD space hogs across macOS, Windows, and Linux (`Xcode DerivedData`, Unity `Library/` & `Asset Store`, `npm`/`pnpm`/`pip`/`uv`, `HuggingFace`/`Ollama` weights, `Playwright` browsers, `Gradle`/`Cargo`) with 1-click guarded reveal in Finder / Explorer (never auto-deletes files) plus live Hardware & RAM SVG mini-sparklines.
- **AI / MCP / LSP Process Footprint Radar & Safe Cleaner**: Tracks RAM/CPU across active `codex`, `claude`, `mcp`, `tsserver`, `pyright`, `rust-analyzer`, `OmniSharp`, and headless browsers with guarded `SIGTERM` cleanup.
- **Optional AI Gateway Latency Check (`--net`)**: Measures live HTTPS handshake latency to OpenAI, Anthropic, and GitHub gateways.

### 3. One-Command Auto-Heal (`fix`, `handoff`) & Git Pre-Commit Anti-Rot Guard (`guard` — New in `v0.4.1`)
- **New in `v0.4.1` — Ultra-Fast (`<0.05s`) Git `pre-commit` Guard (`npx agent-ctx-doctor guard --install`)**: Installs a non-destructive `.git/hooks/pre-commit` guard (preserving existing Husky/team hooks; one-command `--uninstall`) that screens `AGENTS.md` / `CLAUDE.md` before every `git commit`—blocking `>32 KiB` silent truncation cutoffs, contradictory rules, and unclosed Markdown code fences before they poison your repo.
- Auto-generates tailored `.codexignore` and `.claudeignore` shields against detected token hogs.
- Safely modularizes oversized `AGENTS.md` files into `docs/agent-rules/*` with an on-demand routing index (saving `AGENTS.backup.md` automatically).
- Generates a compact `~1,200-token` **`CONTEXT_HANDOFF.md`** anchor capturing active Git branch, recent commits, dirty files, verified commands, and directory map—letting you open a fresh, full-IQ session with zero amnesia.

### 4. Native macOS (`.app`) & Windows (`.exe`) Always-on-Top Floating HUD, Visual GUI (`ui`) & MCP Server (`mcp`)
- **New in `v0.4.0` — Native Windows Always-on-Top Floating HUD & System Tray App (`npm run build:win` / Releases `windows-x64-app.zip`)**: Zero-dependency Win32 `HWND_TOPMOST` + `NotifyIcon` bottom-right System Tray executable (`AIHealthDoctor.exe` / `AI健康小医生.exe`) paired with full Windows NVIDIA/AMD/Intel GPU utilization, die temperature, PageFile Swap, and NVMe SMART wear/lifespan telemetry.
- **Native macOS Always-on-Top Floating HUD & Menu Bar App (`npm run build:mac` / Releases `macos-arm64-app.zip`)**: Compiled native `AppKit` + `WebKit` floating desktop widget (`NSWindow.Level.floating`) with macOS top Menu Bar live score badge (`🩺 95`), native `NSOpenPanel` folder picker, and **progressive-disclosure minimal HUD**—calm and compact when healthy, pulsing to expand full prescriptions and one-click cures only when urgent issues arise.
- **Surgical Game-Engine Shields (`Unity`, `Godot`, `Unreal`)**: Shields binary textures/audio/meshes and `Library/` caches while preserving `.unity`, `.prefab`, and `.meta` GUID script-reference searchability.
- Launch via browser/chromeless window anywhere with `npx agent-ctx-doctor ui`, watch in terminal via `npx agent-ctx-doctor live`, or attach `agent-ctx-doctor mcp` over standard JSON-RPC 2.0 `stdio`.

<p align="center">
  <img src="https://raw.githubusercontent.com/shuaigeshangba/agent-ctx-doctor/main/docs/gui-preview.svg" alt="agent-ctx-doctor v0.2.0 Visual GUI Cockpit" width="880" />
</p>

## Quick Start

```bash
# 1. Run full dual-dimension health diagnostic on current workspace
npx agent-ctx-doctor

# 2. Launch the local Visual GUI Application Cockpit in your browser (100% offline 127.0.0.1)
npx agent-ctx-doctor ui

# 3. Launch real-time live terminal monitor (refreshes every 2s)
npx agent-ctx-doctor live

# 4. Auto-cure context bloat, modularize truncated AGENTS.md, and build clean session handoff
npx agent-ctx-doctor fix --init-agents

# 5. Scan heavy developer/engine/AI caches in read-only mode to reclaim SSD headroom
npx agent-ctx-doctor caches

# 6. Install <0.05s Git pre-commit guard to block >32 KiB cutoffs, contradictions & unclosed fences
npx agent-ctx-doctor guard --install

# 7. Run anti-degradation Canary Sanity Probe
npx agent-ctx-doctor probe

# 8. Generate a fresh-session recovery snapshot whenever an agent starts looping
npx agent-ctx-doctor handoff --note "Finish webhook retry tests"

# 9. Export a privacy-redacted Markdown diagnostic summary (with optional CI score gate)
npx agent-ctx-doctor check --markdown --fail-under 70
```

## MCP Server Configuration

Add to your project `.codex/config.toml`:

```toml
[mcp_servers.ctx_doctor]
command = "npx"
args = ["-y", "agent-ctx-doctor", "mcp"]
```

Or add to `mcp.json` (Claude Code / Cursor):

```json
{
  "mcpServers": {
    "agent-ctx-doctor": {
      "command": "npx",
      "args": ["-y", "agent-ctx-doctor", "mcp"]
    }
  }
}
```

**Exposed MCP Tools:**
- `check_dual_health`: Structured JSON scores and findings for both Agent Cognitive Health and Host Machine Health.
- `heal_workspace_context`: Shields unignored token hogs, modularizes oversized `AGENTS.md`, and creates `CONTEXT_HANDOFF.md`.
- `create_fresh_handoff`: Writes a compact `CONTEXT_HANDOFF.md` state anchor before resetting a degraded session.

### Glama MCP Directory & Online Inspector

You can also browse `agent-ctx-doctor`'s tool schemas, check its server quality score on [Glama (`shuaigeshangba/agent-ctx-doctor`)](https://glama.ai/mcp/servers/shuaigeshangba/agent-ctx-doctor), or test the server online via [Glama MCP Inspector](https://glama.ai/mcp/inspector).

## CLI Reference

| Command | Description |
| :--- | :--- |
| `agent-ctx-doctor check` | One-shot dual-dimension diagnostic report (default). Supports `--json` and `--net`. |
| `agent-ctx-doctor ui` | Launch 100% local offline Visual GUI Cockpit in browser (`--port 4789`, `--no-open`). |
| `agent-ctx-doctor live` | Real-time updating terminal dashboard (`--interval 2`, `--net`). |
| `agent-ctx-doctor fix` | Auto-shield `.codexignore`/`.claudeignore`, modularize `>30 KiB` `AGENTS.md`, and emit `CONTEXT_HANDOFF.md` (`--dry-run`, `--init-agents`). |
| `agent-ctx-doctor guard` | `<0.05s` Git `pre-commit` anti-rot guard blocking `>32 KiB` cutoffs, contradictions & unclosed fences (`--install`, `--uninstall`, `--status`, `--strict`). |
| `agent-ctx-doctor probe` | Diagnose session thrashing (`--session-log <path>`) and run live multi-constraint Canary Sanity Probe. |
| `agent-ctx-doctor handoff` | Generate a compact `CONTEXT_HANDOFF.md` (`--note "<objective>"`) to cure long-session context rot in a fresh chat. |
| `agent-ctx-doctor mcp` | Start JSON-RPC 2.0 `stdio` Model Context Protocol server. |

## Development & Testing

```bash
npm test
node ./bin/cli.js check
```

## License

MIT — see [LICENSE](./LICENSE).

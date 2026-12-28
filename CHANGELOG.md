# Changelog

All notable changes to `agent-ctx-doctor` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.2] - 2026-12-28

### Added
- Automatic discovery and validation for Cursor project rule files (`.cursor/rules/*.mdc`, `.cursor/rules/*.md`) and Windsurf `.windsurfrules` in `inspectInstructionFiles` and `guard`.
- `--fail-under <score>` CLI flag for `agent-ctx-doctor check`, exiting with code `1` when the overall health score falls below the specified threshold (`0`-`100`) in CI pipelines.

### Fixed
- Replaced regex line-counting in Markdown code fence detection with a CommonMark-aware fence scanner (`scanMarkdownStructure`), eliminating false unclosed-fence alerts on nested 4-backtick outer examples and preventing `#` comments inside code blocks from being flagged as duplicate section headings.

## [0.5.1] - 2026-12-22

### Added
- Privacy-redacted Markdown diagnostic report exporter (`renderMarkdownReport`), accessible via `npx agent-ctx-doctor check --markdown`, `--report <file.md>`, and `GET /api/report.md` in the local dashboard (automatically replaces user home paths with `~` for safe sharing in CI summaries and issues).
- Standard `-v` / `--version` CLI flag and `version` subcommand.
- Project governance and contributor templates: `CHANGELOG.md`, `SECURITY.md`, GitHub YAML Issue Forms (`bug_report.yml`, `feature_request.yml`), and `PULL_REQUEST_TEMPLATE.md`.

## [0.5.0] - 2026-12-21

### Added
- Read-only developer disk cache scanner (`npx agent-ctx-doctor caches`, dashboard `POST /api/caches`, and `scan_disk_caches` MCP tool) measuring 20+ common cache directories across macOS, Windows, and Linux (`Xcode DerivedData`, Unity `Library/` and `Asset Store`, `npm`/`pnpm`/`pip`/`uv`, `HuggingFace`/`Ollama`, `Playwright`, `Gradle`, `Cargo`, and `Homebrew`).
- Allowlist-validated native file manager reveal (`POST /api/reveal-cache`) to highlight cache folders in macOS Finder, Windows Explorer, or Linux file managers without auto-deleting user files.
- Rolling inline SVG trend sparklines for CPU/temperature and memory usage in the expanded hardware drawer.

## [0.4.1] - 2026-12-18

### Added
- Fast (`<0.05s`) Git `pre-commit` hook command (`npx agent-ctx-doctor guard --install`, `--uninstall`, `--status`, `--strict`) to catch `>32 KiB` `AGENTS.md` / `CLAUDE.md` truncation cutoffs, contradictory package-manager or typing directives, and unclosed Markdown code fences before commit while preserving existing team hooks.
- GitHub Actions OIDC Trusted Publisher release pipeline with npm SLSA Provenance attestation.

## [0.4.0] - 2026-12-17

### Added
- Native Windows Always-on-Top Floating HUD and System Tray executable (`AIHealthDoctor.exe` / `AI健康小医生.exe`) compiled with built-in `.NET Framework csc.exe` (`user32.dll` `HWND_TOPMOST` + `NotifyIcon` + `/api/native-bridge`).
- Windows GPU, thermal, Swap, and NVMe reliability telemetry (`nvidia-smi` fast path, WMI `GPUPerformanceCounters`, ACPI thermal zones, `Win32_PageFileUsage`, and `Get-StorageReliabilityCounter`).
- Expanded GitHub Actions CI matrix across `ubuntu-latest`, `macos-latest`, and `windows-latest` (Node.js 20 and 22) plus automated multi-OS desktop release packaging.

## [0.3.0] - 2026-12-16

### Added
- Native macOS Always-on-Top Floating HUD and Menu Bar app (`AI健康小医生.app`) built with Swift `AppKit` + `WebKit` and progressive-disclosure compact UI.
- Zero-`sudo` Apple Silicon CPU, GPU, and NAND die temperature reader (`IOHIDEventSystemClient`), `IOAccelerator` GPU utilization/VRAM metrics, and SSD SMART + daily write-amplification scoring (`IOBlockStorageDriver`).
- Game-engine-aware ignore rules for Unity, Godot, and Unreal projects (ignoring binary textures, audio, and `Library/` caches while keeping `.unity`, `.prefab`, and `.meta` GUID references searchable).

## [0.2.0] - 2026-12-16

### Added
- Offline local web dashboard (`npx agent-ctx-doctor ui`) bound strictly to `127.0.0.1` with per-session CSRF token validation and `Host` header DNS-rebinding checks.
- Double-click desktop launcher scripts for macOS (`.command`) and Windows (`.bat`), 20-turn token waste estimates, and guarded `SIGTERM` cleanup for hung AI/MCP/LSP processes.

## [0.1.0] - 2026-12-14

### Added
- Initial CLI (`check`, `live`, `fix`, `probe`, `handoff`) and JSON-RPC 2.0 `stdio` MCP server (`mcp`) built with zero external runtime dependencies (`Node.js >= 18`).
- `AGENTS.md` / `CLAUDE.md` `32 KiB` truncation line detection, workspace Signal-to-Noise Ratio (SNR) analysis, `.codexignore` / `.claudeignore` generation, instruction modularization with automatic `.backup` preservation, and compact `CONTEXT_HANDOFF.md` snapshots.

[0.5.2]: https://github.com/shuaigeshangba/agent-ctx-doctor/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/shuaigeshangba/agent-ctx-doctor/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/shuaigeshangba/agent-ctx-doctor/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/shuaigeshangba/agent-ctx-doctor/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/shuaigeshangba/agent-ctx-doctor/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/shuaigeshangba/agent-ctx-doctor/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/shuaigeshangba/agent-ctx-doctor/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/shuaigeshangba/agent-ctx-doctor/releases/tag/v0.1.0

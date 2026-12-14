# AGENTS.md — agent-ctx-doctor

## Commands
- Run full test suite: `npm test` (`node --test test/*.test.js`)
- Run dual-dimension health diagnostic: `node ./bin/cli.js check`
- Launch live real-time dashboard: `node ./bin/cli.js live`

## Architecture & Guardrails
- **Zero runtime dependencies**: Use only built-in `node:*` standard library modules (`node >= 18`) so `npx agent-ctx-doctor` runs instantaneously with zero supply-chain risk.
- **Two mandatory health dimensions**:
  1. `src/analyzers/agent-health.js`: Instruction truncation (`32 KiB` Codex limit), contradictions, context bloat SNR, and session thrashing/degradation signals.
  2. `src/analyzers/host-health.js`: True instantaneous CPU sampling, cross-platform RAM/Swap pressure (`vm_stat` on macOS, `/proc/meminfo` on Linux), disk headroom, and runaway AI/MCP/LSP process radar.
- Keep this file under 8 KiB.

# Contributing to `agent-ctx-doctor`

Thank you for helping keep AI coding agents sharp and developer machines healthy!

## Design Principles

1. **Zero Runtime Dependencies**: Keep `dependencies` empty in `package.json`. Use built-in `node:*` APIs (`Node >= 18`) so `npx agent-ctx-doctor` remains instant and supply-chain safe.
2. **Actionable Diagnostics Only**: Every new warning or critical finding should point to a concrete root cause and, wherever safe, an automated or one-line remediation.
3. **Non-Destructive Healing**: Any `fix` operation that rewrites user-authored files (such as `AGENTS.md`) MUST write a `.backup.md` copy first and respect `--dry-run`.

## Pull Request Checklist

1. Run `npm test` and confirm all unit and MCP protocol tests pass.
2. Run `node ./bin/cli.js check` on the repo itself and verify an overall score `>= 85`.
3. Add test coverage in `test/` for new degradation detectors, OS health parsers, or healers.

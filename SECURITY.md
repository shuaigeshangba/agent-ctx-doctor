# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.5.x` | Yes |
| `< 0.5.0` | Upgrade to `0.5.x` recommended |

## Security & Local Privacy Design

`agent-ctx-doctor` is built around strict local-only defaults:

1. **Zero External Runtime Dependencies**: Uses only built-in Node.js (`>= 18`) standard library modules plus native OS compilers (`swiftc` on macOS, `.NET csc.exe` on Windows), eliminating transitive npm supply-chain risk. Published packages include npm OIDC SLSA Provenance attestations.
2. **Offline Loopback Binding**: The `ui` dashboard binds exclusively to `127.0.0.1` (never `0.0.0.0`), validates `Host` headers against DNS-rebinding attacks, and requires a per-session cryptographic `x-doctor-token` header on all state-changing `POST` endpoints.
3. **Non-Destructive Operations**: File modifications (`fix` and `guard --install`) back up existing instruction files (`AGENTS.backup.md`) and preserve existing Git hooks. Process termination (`terminateAgentProcess`) and cache directory reveal (`revealCacheDirectory`) enforce strict allowlists.

## Reporting a Vulnerability

Please report suspected security issues privately through [GitHub Private Vulnerability Reporting](https://github.com/shuaigeshangba/agent-ctx-doctor/security/advisories/new) rather than opening a public issue. Include reproduction steps and affected OS / Node.js versions. We aim to acknowledge reports within 48 hours.

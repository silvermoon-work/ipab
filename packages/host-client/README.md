# `@ipab/host-client`

Zero-dependency local IPC client, `HostApi` / `WorkbenchClient` contracts,
deterministic L1 endpoint derivation, error types, and user configuration
utilities for IPAB L1 hosts.

## Scope

- Zero `@ipab/kernel` or `@ipab/kernel-client` runtime dependencies.
- Zero Node HTTP server or SQLite dependencies.
- Local-only UDS / Windows Named Pipe IPC client (`L1IpcClient`), semantic
  `WorkbenchClient` facade (`createL1WorkbenchClient`, `withWorkbench`),
  endpoint derivation (`deriveL1Endpoint`, `ensureSecureDirectory`), and
  configuration helpers (`readConfig`, `writeConfig`, `diagnoseUserConfig`).
- `withWorkbench(target, fn, options)` is strictly connect-only: it connects to
  an already-running local L1 host (UDS / Windows Named Pipe) or explicit remote
  mTLS Gateway, eagerly probes `hostStatus()`, and throws
  `HostError("HOST_NOT_RUNNING")` when no local host is listening (never
  implicitly spawning a temporary host).

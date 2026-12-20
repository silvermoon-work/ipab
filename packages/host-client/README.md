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
- `withWorkbench(..., "ensure")` requires an explicit `createLocalHost` factory
  when no host is currently listening, decoupling client code from host
  implementations.

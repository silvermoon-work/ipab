# `@ipab/host`

Local L1 host runtime for IPAB: manages the L0 `ipab-kernel` process, 7-table
SQLite L1 state store, watchdog, snapshot/cursor reconciler, trust stop-loss
monitor, service manager, activity manager, CAS handoff notes, local UDS /
Windows Named Pipe IPC server, OS service spec generator, device doctor, and
optional built-in `GatewayController` lifecycle slot.

## Scope

- The sole package in the IPAB monorepo declaring production dependencies on
  `@ipab/kernel` and `@ipab/kernel-client`.
- Depends on `@ipab/host-client` for shared DTOs, error envelopes, endpoint
  derivation, and configuration utilities.
- Exposes the optional built-in gateway boundary both from the root export and
  via `@ipab/host/gateway` (disabled by default, zero network listeners).

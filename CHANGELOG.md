# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-17

### Added

- **App-declared singleton `exec` sessions**: Apps can declare
  `session: { singleton: true }` (emitted to `resources/ipab-session.v1.json`)
  so `ipab exec` reuses an active singleton session instead of spawning
  duplicate instances.

### Fixed

- **Hub security & closure hardening**:
  - Bound idempotency keys to operation digests, persisted idempotency records
    atomically, and enforced `/v1/info` anti-rollback checks.
  - Returned `409 PATH_CONFLICT` on directory-vs-file collisions.
  - Tracked Artifact and App JSON CID closure, hardened `putBlocksCar` and `gc`
    locking, and lazy-loaded `@ipab/bundle` in `@ipab/hub-protocol` to preserve
    the CLI cold-start boundary.
  - Hardened `NonceReplayCache`, isolated join nonces, restricted
    `CF-Connecting-IP` trust, bound bootstrap auth scope host, and switched
    `joinCode` verification to constant-time comparison.
  - Protected `fs publish` with CAS checks even when `--expect` is omitted.
- **Content Store & Local Swarm lock/retention hardening**:
  - Hardened SQLite lock handling, lock-free `observe`, and out-of-lock
    `onRetained` callbacks.
  - Restored cross-process `mutex.sqlite` coordination on the shared Content
    Store and unified Daemon mutex keys.
  - Prevented reconcile from upgrading staged blocks to pin-pending and from
    overwriting Local Swarm HEAD with stale values.
  - Eliminated `retainDaemonRoots` GC vacuum, reconciled `direct_owners`,
    stopped leaking Local Swarm publication owners, and pruned empty owner rows.
  - Self-healed corrupted regular block files on publication while keeping reads
    fail-closed, reaped stale `.pending-*` and `.gc-trash-*` temp files during
    `gc()`, isolated `readBlock()` singleflight deduplication per source, and
    unified `.gc-trash-*` rename-before-unlink deletion to prevent Windows
    delete-pending races (`ARCH-029`).
- **Daemon & CLI stability, security, and UX**:
  - Hardened Daemon shutdown ordering, lock retry, Windows `stateDir`
    normalization, detached handle isolation, single `IpfsStore` reuse, and
    bounded log rotation.
  - Bounded `sessions.json` retention, throttled heartbeat persistence, synced
    open drafts, bounded managed App logs with backpressure/close handling,
    normalized Windows cache keys, and reaped idle MCP viewports.
  - Made process-tree termination async, POSIX-detached, and consistent.
  - Required Bearer authentication on `/api/status`, capped `beforeShutdown`
    request body size, and enforced the Loopback HTTP CSP sandbox with strict
    CSP domain sanitization.
  - Console filesystem lists, details, and search results display the current
    Artifact content's title and preview instead of version-wrapper metadata,
    while preserving the Artifact CID and history. Untitled content uses the
    path basename; unreadable current content is explicitly unavailable.
  - Accepted `ipfs://<CID>` URIs in `store inspect` and MCP `fs_get`.
  - Resolved registered App short names and caller-CWD paths in `open --app` and
    `exec`.
  - Mapped `NOTE_VERSION_CONFLICT` and `SESSION_ID_CONFLICT` to exit code `3`.
  - Skipped Hub swarms gracefully during `fs search --all-swarms`.
  - Replaced `window.confirm()` with inline DOM confirmation in the `open-app`
    template.
  - Aligned root `engines.node`, made the `prepare` git-hook setup non-blocking
    in custom-hook or non-git environments, and aligned bundled Skill docs,
    templates, and CLI help text.
  - Removed dynamic `Add-Type` C# compilation from Windows state storage ACL
    repairs (using empty-directory `SetAccessControl` with a non-propagating
    `System32\cacls.exe /P` fallback) and guarded `SystemRoot` resolution
    (`ARCH-060`).
  - Rejected Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`,
    `COM0`–`COM9`, `LPT0`–`LPT9`) and case-colliding or overlapping paths before
    creating files on export and scaffold (`ARCH-056`).

### Removed

- Retired `ExplorerHost` and `explorerRead` IPC surfaces from `@ipab/cli`.
- Unused `@noble/curves` dependency from `@ipab/cli`.
- Broken `examples/embedded-view-demo/` example and unused build configuration.

## [0.1.0] - 2026-12-16

### Added

- **Seven core deliverable packages**:
  - `@ipab/app-protocol`: Authoritative IPAB application ABI types, IPC frames,
    errors, and validation.
  - `@ipab/ipfs-store`: Verified bounded UnixFS content acquisition and shared
    local block storage (zero-Kubo).
  - `@ipab/bundle`: Validated UnixFS Content Bundles, single-block DAG-CBOR
    schemas, and Swarm state / pointer contracts.
  - `@ipab/bundle-builder`: Deterministic bounded UnixFS Bundle CAR
    construction.
  - `@ipab/hub-protocol`: Shared Swarm Hub wire protocol, cryptographic signing,
    CAR helpers, and path-level UnixFS tree mutations.
  - `@ipab/hub`: Standalone self-hosted headless IPAB Swarm Hub server and CLI
    (`ipab-hub`) with two-step initialization, membership requests, and
    path-level optimistic concurrency with three-way merge metadata.
  - `@ipab/cli`: Unified 15-command CLI, background Daemon, local SQLite
    session/run store, and stdio MCP Server (`ipab mcp`).
- **Zero-Kubo local & self-hosted Hub workflow**: Built-in single-machine
  `local` Swarm works out of the box without IPFS Kubo; seamless expansion to
  self-hosted `@ipab/hub` with verified offline read-only cache fallback.
- **MCP Apps & Open App lifecycle**: Native MCP Apps session host
  (`ui://ipab/session-host`) with seamless fallback to local Web UI and plain
  text; explicit `save` checkpointing and graceful `ipab session close`
  negotiation with Hot Exit draft suspension; Run-UUID-backed sessions and
  editable lifecycle handoff notes (`ipab session note`).
- **Offline bundled Agent Skill**: `skills/ipab` bundled directly with
  `@ipab/cli` and installed via `ipab doctor --fix --yes` without requiring
  network access.
- **Decoupled System Console**: Optional `builtin://console` configured via
  `console.cid` from externally imported bundles (e.g., `app.console.car` from
  `silvermoon-work/ipab-apps`).
- **Performance & security hardening**: Bounded CAR/UnixFS verification,
  strictly allowlisted `session.embed` capability gating by App CID, and
  path-level optimistic locking (`--expect` CAS).

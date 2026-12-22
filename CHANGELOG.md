# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-23

### Changed

- Promote the `0.2.0` release line to stable GA across all seven core packages
  (`@ipab/app-protocol`, `@ipab/ipfs-store`, `@ipab/bundle`,
  `@ipab/bundle-builder`, `@ipab/hub-protocol`, `@ipab/hub`, `@ipab/cli`) and
  four template CLI defaults, retaining the independently published SDK version
  mapping.
- Consolidate all `0.2.0-rc.0`, `0.2.0-rc.1`, and `0.2.0-rc.2` protocol
  streamlining, on-demand preview CSP `viewGrant`, Windows subprocess window
  hiding, multi-generation SQLite WAL validation, and `0.1.x` local/Hub
  compatibility hardening into the `0.2.0` stable release.

## [0.2.0-rc.2] - 2026-12-22

### Added

- Add `ipab/require-windows-hide` ESLint guard to enforce `windowsHide: true` on
  child process spawns across the repository (`BUG-036`, #46).
- Add compatibility for released `0.1.x` local Swarm roots, marker-gated POSIX
  permission tightening in `ipab doctor --fix`, and Windows quarantine
  remediation guidance (`GA-01X`, #54).

### Changed

- Freeze all seven core packages and four template CLI defaults at `0.2.0-rc.2`,
  retaining the independently published SDK version mapping.

### Fixed

- Eliminate child console window flashing on Windows by enforcing
  `windowsHide: true` across spawned subprocesses (`BUG-036`, #46).
- Remove the unsound `checkpointSeq` WAL history bound so multi-generation
  recycled SQLite WAL files validate reliably (`BUG-037`, #49).
- Normalize released `0.1.x` five-field Hub root metadata during remote Hub
  compatibility reads (`BUG-038`, #53).

## [0.2.0-rc.1] - 2026-12-22

### Breaking Changes

- Remove `fs publish`, `POST /v1/publish`, Artifact wrapper exports, implicit
  Artifact unwrapping, and version-chain traversal/retention in favor of direct
  `fs set` CID binding and CAS (`--expect` / `--replace`). Legacy wrapper
  Bundles are treated as ordinary Bundles with no automatic migration; blocks
  referenced only via JSON `value`/`previous` strings are no longer protected by
  GC, so back up or explicitly re-bind needed payloads before running
  `ipab store gc`.

### Added

- Add on-demand preview CSP `viewGrant` support for sandboxed static preview
  mounts (`ipab.static` / `/ui/s/`) so embedded preview views can load granted
  static resources without weakening default CSP isolation (#41).

### Changed

- Freeze all seven core packages and four template CLI defaults at `0.2.0-rc.1`,
  retaining the independently published SDK version mapping.

### Fixed

- Ensure composed `AbortSignal` listeners in `@ipab/ipfs-store` are cleaned up
  without leaking and allow queued `observeRetention` calls to cancel promptly
  (#21).
- Land 27 QA-verified fixes across CLI, Daemon, Hub, Bundle, and Store workflows
  (#25–#40), including `fs set` local block availability checks, Hub sync and
  CAS conflict handling, session/MCP edge cases, and error reporting.

## [0.2.0-rc.0] - 2026-12-18

### Breaking Changes

- System Console is a normal installed App; `builtin://` references are reserved
  for kernel schemas. Console privileges require an exact configured App CID.
- Retired Bundle pointer, open and data subpath exports are removed. Data
  utilities remain available from the Bundle root; shared cryptography and
  protected-file helpers are provided by Hub Protocol.
- SwarmRoot uses the current four-field contract and asynchronously initialized
  schema identity. App ABI handshakes require the exact supported ABI version.

### Added

- Session resource-pressure management, background retention and reclamation,
  opt-in singleton Apps and scoped child-session embedding.
- Consistent bare App-name resolution across CLI and MCP entry points, local and
  remote Artifact publication, and indexed Swarm content search.

### Changed

- Freeze all seven core packages and four template CLI defaults at `0.2.0-rc.0`,
  retaining the independently published SDK version mapping.
- Require successful exact-SHA CI and full release validation on dedicated
  `release/*` branches before npm Trusted Publishing; manual publication remains
  dry-run only, including the pnpm v12 lifecycle environment.

### Fixed

- Release owned Daemon resources on initialization failure without closing
  caller-provided State or Store. Preserve the original error even when cleanup
  or diagnostic reporting fails, and report secondary failures explicitly.
- Recognize split legacy SQLite schema B-trees and WAL pages through bounded,
  read-only inspection without opening SQLite or weakening storage permissions.
- Use verified account-only parent ACL inheritance for Windows atomic private
  writes, normalizing newly created elevated `BUILTIN\Administrators` file
  owners to the current user SID without sealing inherited DACLs, while
  retaining POSIX per-file protection and fail-closed validation.
- Reject impossible Artifact calendar dates while retaining the encoded schema
  identity, supported timezone offsets and fractional-second precision.
- Include the verified 0.1.1 CLI, template and documentation backports.
- Batch SQLite initialization and reuse Windows ACL workers; normalize only
  newly created elevated-account state files and use a module-free Windows
  memory probe. Stabilize fake-timer persistence and Windows test cleanup.
- Console filesystem lists, details and search results display the current
  Artifact content's title and preview instead of version-wrapper metadata,
  while preserving the Artifact CID and history. Untitled content uses the path
  basename; unreadable current content is explicitly unavailable.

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

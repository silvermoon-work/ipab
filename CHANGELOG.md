# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Align all seven core package versions and four template CLI dependency
  defaults on `main` at `0.2.0-rc.0`. npm publication remains exclusive to
  dedicated `release/*` branches.

### Fixed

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

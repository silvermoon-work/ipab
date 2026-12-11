# @ipab/cli

Node subprocess App host for IPAB (InterPlanetary Artifact Bundle). **Not a
sandbox**: only execute Apps you trust.

`0.1.0-rc.20` is prepared for the `rc` channel. Node >=22.20.0 is required.

Highlights in current `0.1.0-rc.20`:

- **Swarm & IPFS direct file reading (`ipab fs cat` / `ipfs://`)**:
  `ipab fs cat TARGET [--offset N] [--limit N] [--raw] [--refresh | --no-refresh]`
  streams file or raw IPLD block bytes to stdout (rejects `--json`, protects
  terminals from binary output unless `--raw` is passed). `fs ls`, `fs stat`,
  and `fs cat` all support immutable `ipfs://<CID>[/<subpath>]` addressing in
  addition to Swarm paths and `ipab://<swarm>/<path>` URIs.
- **Automatic run output mount & cleanup**: `ipab exec` and `ipab open` outputs
  are automatically mounted under
  `ipab://local/runs/<YYYY-MM-DD>/<runId>/output` by their start date in the
  execution device's local timezone. Runs crossing midnight stay under their
  start date; existing undated mounts are not moved. The path is shown as
  `Mounted:` after execution, `Mount:` in `history list|show`, and `outputPath`
  in MCP `fs_history`. `ipab history remove --delete-output` unmounts matching
  outputs with overwrite protection (mounts are preserved by default unless
  `--delete-output` is specified).
- **Resident Daemon MCP Server & zero-port `ipab.mcp` channel**: `ipab mcp`
  proxies stdio to the authenticated loopback Daemon `/mcp` endpoint with
  symmetric `fs_*` tools (including `fs_cat` for files/raw blocks alongside
  `fs_get` for Bundle inspection), `session_*` lifecycle tools, unified
  `ui://ipab/session-host` MCP Apps hosting, and Layer 0/1 zero-port `ipab.mcp`
  channel support (`@ipab/app-sdk` / `@ipab/mcp-apps-sdk`).
- **Built-in single-machine `local` Swarm & self-hosted Hub**: default `local`
  Swarm requires no external services or Kubo; self-hosted Hub (`ipab hub`)
  supports zero-Kubo cross-device collaboration with path-level optimistic
  locking.

Earlier RC history (`rc.11`, `rc.10`, `rc.8`):

- `0.1.0-rc.11` added the built-in single-machine `local` Swarm (see
  [local Swarm design](../../docs/local-swarm.md)), local Bundle directory
  snapshot opening, and Template Viewer / solo self-Pivot improvements.
- `0.1.0-rc.10` added v7 UnixFS Swarm roots, Config v3/Approval v2 role
  permissions, unified Pivot receipts and search, periodic daemon
  synchronization, and a loopback-only status WebUI.
- `0.1.0-rc.8` added private Pivot networking and a foreground coordinator,
  State v6/root-State references, local Swarm alias management, and aligned
  human-readable lists. See the [release scope](../../README.md#安装) and
  [networking limits](../../docs/swarm-networking.md).

## Explicit Bundle results (current source)

Apps may opt into the context's Bundle lifecycle without changing stdout:

```ts
await ipab.beginOpenSession(inputCid, { supportedTypes: exactTypeCids });
const checkpoint = await ipab.deriveBundle(inputCid, {
  "note.md": new TextEncoder().encode(updatedMarkdown),
});
await ipab.submitBundleResult(checkpoint);
```

All four lifecycle methods (`beginOpenSession`, `deriveBundle`,
`submitBundleResult`, `cancelOpenSession`) accept an optional `{ signal }`. The
host validates the actual input Bundle and its exact type against the App's
`supportedSchemas`. An optional `supportedTypes` array must have no duplicates
and match the App declaration's entire set, not just the input type.
`deriveBundle` accepts safe relative file paths and byte-array replacements,
keeps every untouched file's exact UnixFS CID, validates the resulting Bundle,
and rejects type changes. Replacements can add files but do not delete files;
they are limited to 4096 paths and 64 MiB total per call, with normal Bundle
validation limits also applying. Bytes travel over the existing advanced IPC
serialization, not stdout or a JSON result directory.

Checkpoints are protected against GC by the execution owner until execution
ends. Each derivation stages under its own recoverable temporary import owner,
then retains/confirms the checkpoint for the execution before releasing that
temporary owner. A failed save or transient result validation/retention failure
can be retried; it never creates a successful result by itself. Submission
selects the exact existing Bundle CID, not an enclosing output directory. Only a
zero-exit, uncancelled execution commits it as the history `outputCid`. History
retention takes ownership before execution ownership is released; ordinary
explicit pins remain independent holders. With history or its retention
disabled, checkpoints/results have no implicit permanent pin after execution.

An opted-in session that exits without submission, or calls
`cancelOpenSession()`, is cancelled with no output CID. An exception, nonzero
exit or process cancellation also prevents submission from becoming a successful
result. Ordinary output Space writes cannot be mixed with explicit Bundle
results. Apps that never opt in or submit keep their existing output Space and
stdio behavior. Stdout text is never interpreted as a result CID.

### Session status and exit attribution

Session state and its structured `reason` describe different observations:
`disconnected` means control was lost and the App may still be running;
`interrupted` means the session cannot continue without evidence of an App
failure; `crashed` requires an observed unexpected failure. A normal Daemon
shutdown or explicit cancellation finishes the Session with its cancellation
reason, not a crash. `finished` does not itself mean saved: inspect `saved`,
`outputCid` and the associated Run outcome.

The System Console keeps disconnected, interrupted and crashed records in
**Needs attention**, separate from **Active & Sessions**. Details retain the
reason, observation source and exit evidence. `session-only` means no Run
history, not another failure. Archiving a dead record does not kill a process,
publish content or delete checkpoints.

Session API/MCP results advertise `sessionStatusVersion: 2` on listing and
Daemon MCP status. `session_list` and `GET /v1/sessions` accept an optional
`status` filter; `includeCrashed: false` excludes only actual crashed records.
Use updated clients with these expanded status values. CLI waits return nonzero
on interrupted or disconnected sessions rather than reporting success or waiting
indefinitely.

Persisted Session state v2 reads v1 records, conservatively reclassifying known
restart/transport-loss records and reconciling available Run outcomes.
Unexplained old crashes retain `legacy_unknown`. Session summaries and
checkpoint references survive restart and explicit record archival; this does
not add permanent retention of their referenced content or recover unsaved
in-memory edits. Invalid state fails explicitly instead of being silently reset.

Current source replaces `setup` with `ipab doctor`: read-only inspection of
state/configuration, managed Kubo, HOME identity, local Swarm registration and
compatible updates, plus the bundled IPAB Skill for detected global Agents.
`ipab doctor --fix --yes` also authorizes bundled Skill installation/updates,
without requiring a Swarm; custom edits and Swarm-managed installations are
protected. It otherwise authorizes only safe missing components and compatible
stable Kubo upgrades within `^0.43.2`. Healthy current components require
neither prompting nor download; archives are automatically verified and cached
in the protected state directory. No daemon is contacted, started or stopped,
and damaged credentials/installations are never replaced. For existing
unverified Kubo, authorized repair downloads/caches the same-version official
archive and compares bytes without executing or reinstalling the program.
Matching bytes are reused; a mismatch is an error and never overwritten.
Independent CID/local Store use still does not require Kubo.

`0.1.0-rc.9` is published, with on-demand background Swarm management and
CLI-bundled IPAB Skill bootstrap through doctor. Install this RC:

```sh
npm install --global @ipab/cli@0.1.0-rc.9
ipab --version
ipab --help
```

Node.js 22.20.0 or newer is required for all commands. Shipped template CARs are
creation seeds; the Skill CAR also supports doctor bootstrap: new Swarms include
typed root State configuration, all four templates and ordinary
`ipab/skills/global/ipab` in their first HEAD. Runtime `builtin:skill.ipab` is
removed; cached exact CIDs remain usable offline. Upgrades never overwrite
existing Swarms.

Actual Swarm network activation starts a background IPAB daemon on demand, one
per state directory, and waits for authenticated loopback readiness. Concurrent
commands reuse it; launch failures are explicit. Logs are in
`swarm-daemon/daemon.log`. No OS service or login task is registered; after a
reboot, the device stays offline until its next network operation. Help/version,
doctor, local operations and status/members inspections do not start the
manager. `ipab daemon` remains a foreground alternative when no manager already
owns the state directory.

`ipab daemon` always manages all registered Swarms (does not accept `--swarm`)
with three core responsibilities: maintaining membership and network topology,
forcibly refreshing HEAD/State/Names/name-following pins, and automatically
syncing Skills (to `universal`), Templates and Registry App Bundles into the
local Store. Sync runs on startup for each activated Swarm, then every 60
seconds after the preceding sync finishes (`swarm.syncInterval` /
`IPAB_SWARM_SYNC_INTERVAL`, 1–86400 seconds; restart daemon to apply). Syncs
never overlap within a Swarm. Local edits, unmanaged content and cross-source
collisions remain protected; failures are logged and retried next interval.
Removed Skill sources are not automatically uninstalled.

`ipab skills list` discovers the selected Swarm's Global Skills
(`<skillPath>/global/*`) and Type Skills (`<skillPath>/types/<schemaCid>`) via
root skillPath (legacy v2/v3/v4 use Meta.skillPath) and reports shared Names,
payload CIDs and installation status. `ipab skills show SCHEMA_OR_CONTENT`
resolves the Skill associated with a schema CID, content Bundle CID, Swarm URI,
or local `.car`/Bundle directory. `ipab skills set` and `ipab skills remove`
atomically manage `--global` and `--type` associations in a single HEAD CAS.
`ipab skills sync [NAMES...]` scans `<skillPath>/global/*` only using the pinned
official `npx skills@1.9.1` installer; NAMES accept install identities
(`ipab code-review`) or full shared Names (`ipab/skills/global/ipab`), resolved
against the same verified snapshot. The installer runs globally with `--copy`;
repeat `--agent AGENT`, or default to `universal` (`~/.agents/skills`). Doctor
bootstrap separately targets detected global Agents and never enables overrides.
Skills operations require Node >=22.20.0. There is one selected Swarm per
invocation and no `--all`. `--dry-run` previews source, installer version,
agents, paths and file changes without npx. Noninteractive installation needs
`--yes`, which skips IPAB consent only. Explicit `--override-existing` permits
replacement of unmanaged content and local edits at selected targets;
cross-source ownership, unselected paths, concurrent changes and
symlink/junction protections remain enforced. Removed sources are not
automatically uninstalled. Account-wide attribution and pending recovery
preserve partial successes, which are reported with nonzero status. Skill
scripts/hooks do not run; the trusted installer is not a sandbox. Its telemetry,
remote audits and npm lifecycle scripts are disabled. Shipping or installing a
Skill does not configure automatic Agent loading. Old v5 State roots without
skillPath retain their exact type/configuration on ordinary writes and require a
new seeded Swarm with explicitly republished reviewed Names before Skills
operations. A user Name ipab never overrides root configuration. Only legacy
v2/v3/v4 standalone Meta can migrate by explicit new typed Meta publication with
`--expect`; both known standalone Meta types remain readable.

See the [user guide](https://github.com/silvermoon-work/ipab#readme) and
[command reference](https://github.com/silvermoon-work/ipab/blob/main/docs/reference.md)
for Store configuration, execution, pins, templates and App development.

The current CLI removes the Kubo RPC backend and legacy alias state. Use the
Local Store and `store.gateway`; reset old `store.rpc` configuration and rebuild
local named pins. Remote Kubo pins and retention are not automatically migrated
or released. This is an intentional prerelease compatibility change.

The rc.2 release adds shared swarm Names, authenticated five-minute HEAD
caching, local swarm registration/selection and named search. See the
[MVP implementation](../../docs/mvp-implementation.md) for force controls and
the migration from legacy creation/membership records.

The current source implements
[Scope / Variable onboarding](../../docs/onboarding.md): signed Request files,
trusted Owner fingerprints, encrypted nonexpiring exact-ID certificates, lazy
membership activation and checksum-verified managed Kubo within `^0.43.2`. Each
Swarm uses a separate protected repo, key and ports; daemons start on demand and
survive CLI exit. No Invite/Response/Join or old Swarm CID protocol fallback
exists.

Local naming and membership requests are separate:

```sh
ipab swarm set work CONFIG_URL
ipab swarm request work --output request.json
```

`set ALIAS CONFIG_URL` is offline and requires no identity or membership.
Retargeting an existing alias requires confirmation or `--yes`; the previous URL
remains registered without that alias, preserving credentials, caches and the
saved default URL. Each URL keeps at most one alias. Repeating the same mapping
is idempotent; the first registration sets the default only if none exists.
`request URL_OR_ALIAS` never changes registrations or aliases and can use a full
URL without prior `set`. The old `swarm add` and `request --alias` interfaces
return migration guidance.

Shared references use `ipab://ALIAS_OR_ENCODED_CONFIG_URL/PATH`; `ipab:///PATH`
selects `--swarm` or the saved `swarm.default`, in that order. URI swarm
authorities take precedence and local aliases are case-sensitive. Search text
uses local alias URIs when available, falling back to full configuration URLs.
JSON `reference` fields always use full configuration-URL-based URIs for sharing
across devices. Legacy `name:PATH` references are no longer supported.
`IPAB_SWARM` is ignored entirely: it neither selects a Swarm nor causes an
error. Use `--swarm` or `swarm use` to select a Swarm.

`search QUERY` searches only the current Swarm by default (`--swarm`, then the
saved default); missing selection is an error. Use `search QUERY --all` to
search every registered Swarm. `--all` conflicts with `--swarm` and `--current`;
`--current` remains an explicit spelling of the default scope. Valid caches
require no network requests. Expired or forced searches read public
configuration and HEAD without member Profile reads or Kubo activation; private
networking is activated only to obtain missing State or Name pin content. Search
matches shared Names, not built-in templates or Bundle metadata.

Owner uses `swarm update` for organization information and `swarm exclude` /
`swarm resume` for irreversible, resumable member removal. Members change only
their account-wide personal name/description using `ipab profile`, independently
of Swarm selection. Updates save protected public-key-bound HOME data first,
then synchronize all registered memberships, preserving each Swarm's addresses.
Partial failures exit nonzero with per-Swarm results; retry the update or
activate the failed membership normally. Future memberships adopt the same
profile. Legacy fields are reused only when unanimous; conflicts require
explicit choices. `swarm profile --address` is network-only. `swarm members`
publicly lists all members, including Owner, with full public keys; no identity
or node is needed. Existing Swarm operations use global `--swarm URL_OR_ALIAS`
or the saved default, never target positionals. `swarm create --name` still sets
the organization name. HEAD uses content-CID CAS, not a history revision.

Current-source protocol updates keep Variable JSON bodies raw and use
content-CID ETags for CAS. Each member reuses a single account Ed25519 key for
signing, managed Kubo node identity (deterministic `PeerID`), and X25519
Approval key agreement. Config v3 supports 256 members through flattened public
member entries (`publicKey`, `role`, `profileId`, `approvalId`) and Owner-only
2-field `{v:2,ciphertext}` dual-ECDH Approval v2 Variables (`2N + 1` live
Variables, with Owner `approvalId: null`); Request v2 is a 7-field offline-
signed JSON document (including `role: "ordinary" | "pivot"`); Pivot
certificates grant `[headId, profileId]` while Ordinary certificates grant only
`[profileId]` (requiring a Pivot/Owner `ScopeWriteReceipt` for HEAD writes).
Member-writable Profiles remain separate and readable without fetching any
Approval Variable. Existing Config v2/v1 and inline/linked State remain
readable. See [the protocol](../../docs/onboarding.md).

The current source adds a Swarm-only App registry (not included in rc.5), saving
exact type CID -> App CID + argv associations. `register list/set/remove`
without explicit `--swarm` uses the saved default Swarm; no selection is an
error with `--swarm` / `ipab swarm use` guidance. Use
`ipab register set TYPE_CID ipab:///apps/reader --swarm work --swarm team` to
register in multiple Swarms; an IPAB URI resolves independently for each target
and only the exact App CID is saved. Shared writes require HEAD write access and
commit sequentially, not atomically across Swarms. Failures identify completed
targets. Open uses only the content URI's Swarm, then explicit `--swarm`, then
the saved default; no selection is an error. Local associations and other Swarms
are never consulted; retrieval, compatibility and execution failures never
trigger fallback. `exec` remains the way to select an App directly. Existing
User registrations are preserved in-place as the inactive
`legacy_user_registrations` state-database table, never uploaded or deleted.
Register/Open warn with the archive location; review it and explicitly publish
only intended associations with `register set ... --swarm ...`.

`swarm status` reads public configuration, Scope, HEAD and verified State
content. Available content needs no HOME identity or managed node; missing
content may activate the registered Swarm's private source, with an explicit
diagnostic. Use `swarm status --local` for membership/Owner-interruption checks,
node connection, account-specific HEAD-cache updates and local PeerID/addresses.
Default JSON omits `peerId` and `addresses`; `--local` retains those fields.

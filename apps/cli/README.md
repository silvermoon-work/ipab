# @ipab/cli

Node subprocess App host and CLI for IPAB (InterPlanetary Artifact Bench), a
content-addressed workbench for human-agent co-creation. **Not a sandbox**: only
execute Apps you trust.

Node >=22.20.0 is required.

## Command Architecture (16 Top-Level Entrypoints)

All command groups use singular nouns and all removal actions use `rm`.
Top-level options are `-h/--help`, `--version`, and `--state-dir PATH`
(`--state-dir` is also accepted after subcommands, before `APP` for `exec`).
Command-scoped options `--swarm URL_OR_ALIAS` and `--json` are placed after the
subcommand (and before `APP` for `exec`, where IPAB option parsing stops at
`APP` so all subsequent arguments pass through verbatim):

- **Layer 1 — Shared Filesystem (`fs`)**: `fs ls|stat|cat|get|search|set|rm`
  - `fs cat TARGET [--offset N] [--bytes N] [--raw] [--refresh | --no-refresh]`
    streams file or raw IPLD block bytes to stdout (rejects `--json`, protects
    terminals from binary output unless `--raw` is passed).
  - `fs get TARGET [-o DIRECTORY] [--raw]` exports any Swarm path, ordinary
    UnixFS file/directory (such as `runs/.../output`), Bundle, `ipfs://` CID, or
    `builtin://schema/<name>` locally.
  - `fs set PATH (CID | --source SOURCE) [--expect OLD_CID | --replace]` binds
    CIDs or imports/binds local paths, CARs, or source URIs directly with
    path-level CAS (`--expect` and `--replace` are mutually exclusive; conflicts
    exit 3).
  - Content retention is handled by UnixFS trees and GC Roots (`local` tree,
    session output mounts, App `source.cid` dependencies, and Swarm caches); run
    `ipab store gc` to reclaim unreferenced blocks.
- **Layer 2 — Processes & Sessions (`open`, `exec`, `session`, `mcp`)**:
  - `ipab open CONTENT [--app APP] [--new] [--wait] [--browser | --no-browser] [--log] [--raw]`
  - `ipab exec [--wait] [--browser | --no-browser] [--log] APP [APP_ARGS...]`
  - **Unified App reference resolution** across `ipab exec`, `session_exec`,
    `ipab open --app`, `session_open(app)`, `ipab app inspect`, `app_inspect`,
    `ipab binding set`, and `binding_set`: explicit forms (`ipab://`,
    `ipfs://<CID>`, exact CID, and explicit local paths such as `./`, `../`,
    absolute paths, or `*.car`) are matched first; a valid bare `<name>`
    prioritizes `ipab/apps/<name>` (never hijacked by a same-named directory in
    the CLI cwd); for launch commands without an explicit `--swarm` / `swarm`,
    if the default Swarm is not `local` and does not contain `ipab/apps/<name>`,
    resolution falls back to the `local` Swarm's `ipab/apps/<name>`, then to a
    CLI cwd fallback directory if present.
  - `ipab session list [--all] | show | note get|set|clear|history | view | call | close | kill | rm`
    unifies live sessions and archived run history under the 8-state
    SessionStatus v2 model (`starting`, `active`, `detached`, `disconnected`,
    `closing`, `finished`, `interrupted`, `crashed`).
  - `ipab exec` and `ipab open` outputs are automatically mounted under
    `ipab://local/runs/<YYYY-MM-DD>/<runId>/output`.
    `ipab session rm --delete-output` unmounts matching outputs with overwrite
    protection.
  - `ipab mcp` proxies stdio to the authenticated loopback Daemon `/mcp`
    endpoint with symmetric `fs_*` and `session_*` tools, unified
    `ui://ipab/session-host` MCP Apps hosting, and zero-port `ipab.mcp` channel
    support (`@ipab/app-sdk` / `@ipab/mcp-apps-sdk`).
- **Layer 3 — Shared Swarms (`swarm`)**:
  `swarm list|use|join|connect|rm|status|sync|member list|set|rm|request list|approve|reject|authority update`
  - Built-in single-machine `local` Swarm works out of the box with zero
    external services or Kubo.
  - Legacy self-hosted Hub (`@ipab/hub` / `ipab-hub`), `@ipab/hub-protocol`, and
    `@ipab/ipfs-store` have retired from core repository source and npm delivery
    and are no longer recommended for new deployments (historical context and
    existing-deployment migration precautions live in
    [docs/self-hosted-hub.md](../../docs/self-hosted-hub.md); downstream
    decoupling and any existing Hub shutdown are tracked separately).
- **Layer 4 — Apps, Bindings, Templates, Skills, Bundles & Host**:
  - `app list|inspect|set|rm` (Swarm App registry under `ipab/apps/<name>`, with
    `-q|--query` scenario filtering and static discovery hints)
  - `binding list|inspect|resolve|set|rm` (Schema-to-App bindings under
    `ipab/bindings/<schemaCid>`, supporting `-q|--query`, `--all`,
    `builtin://schema/<name>`, bare App `<name>` via `ipab/apps/<name>`, CID,
    `ipab://` URI, or explicit local path)
  - `template list|show|publish|rm|render`
  - `skill list|resolve|set|rm [NAME] [--schema SCHEMA]...|sync [NAMES...] [--agent AGENT]... [--replace] [--dry-run] [--yes]`
  - `bundle build|assemble|inspect|diff|import`
  - `store usage|gc`
  - `profile show [--swarm SWARM]` /
    `profile set [--name NAME] [--description TEXT] [--swarm SWARM]`
    (account-wide by default; pass `--swarm <hub>` for a Hub Swarm member
    profile)
  - `config get|set|reset`
  - `doctor [--fix [--yes]]`
  - `daemon start|stop|restart|run|status` (bare `ipab daemon` prints help;
    install System Console as a normal App with
    `ipab app set console ./app.console.car --swarm local`, optionally authorize
    host control-plane privileges with `ipab config set console.cid <CID>`, and
    launch with `ipab exec console`)

`builtin://` URIs are strictly reserved for packaged kernel schemas
(`builtin://schema/node-app.v1`, `builtin://schema/project-template.v1`); any
`builtin://<app>` URI (including `builtin://console`) is rejected with
`INVALID_BUILTIN_URI`. System Console is distributed separately by
`silvermoon-work/ipab-apps` and installed as a normal App under
`ipab/apps/console` (`ipab app set console ./app.console.car --swarm local`),
then launched via `ipab exec console` or MCP
`session_exec({ app: "console", openBrowser: false })`. Local host config
`console.cid` (or `IPAB_CONSOLE_CID`) **only** authorizes local host
control-plane privileges (`daemon.observe`, `session.close`,
`session.note.edit`, and `privileged-console` `session.embed`) for that exact
canonical CID—`ipab/apps/console` alone never grants privileges. `skills/ipab`
is bundled offline inside `@ipab/cli`.

## Offline Bundle comparison

`ipab bundle diff BASE TARGET` compares old to new. Both inputs may be local
Bundle directories, `.car` files, or Bundle root CIDs in the selected
`--state-dir`. No running Host is required. Directory/CAR inputs need no store
and CID reads never fall back to another store or the network.

```sh
ipab bundle diff ./before ./after.car --json
```

Changes and no changes both exit `0`; runtime failures exit `1`, and syntax
errors exit `2`. See the
[Bundle diff reference](../../docs/reference.md#bundle-diff--离线版本对比) for
the v1 JSON schema, resource limits, and CID example.

## Explicit Bundle results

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
plus optional `previewPath` and `removals` (explicit file paths to delete),
keeps every untouched file's exact UnixFS CID, validates the resulting Bundle,
and rejects type changes. Replacements can add or overwrite files and `removals`
can delete existing non-protected files; combined replacement and removal paths
are limited to 4096 paths per call, without a cumulative content-byte ceiling.
Bundle validation retains parsing, per-block and depth protections but has no
default total byte or file-count limit. Ordinary App outputs likewise have no
cumulative byte or file-count ceiling. Replacement arrays still need to fit in
the caller's memory; large generated outputs should use chunked output writes.
Bytes travel over the existing advanced IPC serialization, not stdout or a JSON
result directory.

Checkpoints are protected against GC by the execution owner until execution
ends. Each derivation stages under its own recoverable temporary import owner,
then retains/confirms the checkpoint for the execution before releasing that
temporary owner. A failed save or transient result validation/retention failure
can be retried; it never creates a successful result by itself. Submission
selects the exact existing Bundle CID, not an enclosing output directory. Only a
zero-exit, uncancelled execution commits it as the run `outputCid`. History
retention takes ownership before execution ownership is released. With history
or its retention disabled, checkpoints/results have no implicit permanent
retention after execution.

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
failure (including `ipab session kill`); `crashed` requires an observed
unexpected failure. A normal Daemon shutdown or explicit cancellation finishes
the Session with its cancellation reason, not a crash. `finished` does not
itself mean saved: inspect `saved`, `outputCid` and the associated Run outcome.

The System Console (`ipab exec console`) keeps disconnected, interrupted and
crashed records in **Needs attention**, separate from **Active**. Details retain
the reason, observation source and exit evidence. `session-only` means no Run
history, not another failure. Archiving a dead record does not kill a process,
publish content or delete checkpoints.

Session API/MCP results advertise `sessionStatusVersion: 2` on listing and
Daemon MCP status. `session_list` and `GET /v1/sessions` accept an optional
`status` filter; `includeCrashed: false` excludes only actual crashed records.
CLI waits return nonzero on interrupted or disconnected sessions rather than
reporting success or waiting indefinitely.

## Quick Start

```sh
ipab --version
ipab --help
ipab doctor
ipab doctor --fix --yes
ipab daemon status
# After installing app.console.car (`ipab app set console ./app.console.car --swarm local`):
ipab exec console
```

See the [user guide](https://github.com/silvermoon-work/ipab#readme) and
[command reference](https://github.com/silvermoon-work/ipab/blob/main/docs/reference.md)
for Store configuration, execution, Swarm collaboration, templates, Skills, and
App development.

# Standard Open App v1

Open App is a protocol, not an SDK monopoly. Any trusted App implementing it can
be registered for an exact Bundle type. The recommended
[`@ipab/open-sdk`](../packages/open-sdk/README.md) implementation is a Layer 2
Open document domain framework built on Layer 0
[`@ipab/app-sdk`](../packages/app-sdk/README.md) and Layer 1
[`@ipab/mcp-apps-sdk`](../packages/mcp-apps-sdk/README.md). Open Apps run
single-track over the zero-port `openChannel("ipab.mcp")` IPC channel—with no
self-hosted loopback HTTP `/mcp` server, no `stdout OpenDescriptor`, and no
duplicate Web UI. Both MCP Agent Hosts (`ipab mcp`) and CLI users (`ipab open`
via the Daemon local browser pseudo Agent Host) share the exact same `ui://`
View and `OpenSession`.

## Input and registration

The sole business input is one **exact content Bundle CID**. IPAB resolves a
Name or shared URI before invoking the App. `ipab open .`, a `.car` file or a
quoted relative or absolute directory path snapshots a valid local Content
Bundle into the local Store first, then uses the selected Swarm's exact-type
registration and passes only that snapshot CID. `ipab exec` and
`ipab register set` accept local App `.car` files or assembled App Bundle
directories in the same way. Local directory snapshots honor `.bundle-ignore`
and validate the metadata, type and entry using the normal Bundle encoder. They
do not compile source, generate a CAR in the source directory, publish (except
explicit `register set`), automatically pin or write App edits back to the
directory. Temporary ownership protects the snapshot through execution or
registration and is then released; existing history retention rules apply.
`--raw` has no additional effect on a local snapshot; refresh flags still
control the Swarm registry lookup.

Browser preferences and cancellation signals are runtime controls, not
additional business inputs. Registration stays
`exact type CID → App Bundle CID`, in the selected Swarm's normal registry. One
App may support several exact types. No extension, version number or similar
Schema implies compatibility.

App authors declare **App → Editors → Formats**. Each Editor owns a model
parser, shared read/write Actions and its interfaces. Each Format declares its
complete Bundle type and loading logic; optional saving logic makes it writable.
Formats of one Editor share the model definition, never a global mutable model
instance. Each Session loads its own model. Duplicate type matches and
unsupported input are errors. The App's `supportedSchemas` CAR is generated from
the same Format definitions via `prepareApp({ supportedTypes })`, not a second
hand-maintained list. SDK startup also checks the actual App declaration against
these exact identities.

## Session semantics

The input Bundle and original CID stay immutable. A Session keeps an isolated
working model and a monotonic revision; Bundle files remain lazily readable.
Read Actions receive isolated snapshots. Write Actions execute in acceptance
order on isolated drafts; input, output and resulting model are
runtime-validated before commit. Failed or cancelled writes do not leak partial
model changes. External side effects in author Actions cannot be rolled back by
the SDK and must not be treated as part of this model transaction.

MCP tools and the `ui://` MCP App View invoke these same Actions. MCP exposure
is opt-in: no automatic filesystem, environment, identity, Store or host-tool
proxy. UI can subscribe to revision changes or poll a shared read Action; the
Note example polls and warns about remote edits while the user's local form is
dirty.

A Format without `save` is read-only. By default the opened Format is also the
saved Format. Old-type load into a modern model does **not** upgrade content.
Formats must reject unrepresentable edits instead of silently losing fields. The
current SDK provides no migration operation and rejects selecting another Format
for save; supporting both types alone is not a migration declaration. A future
migration must declare its direction, describe loss and obtain explicit
confirmation before a lossy operation.

## Checkpoint and retention

Checkpoint captures one ordered revision, derives a normal Bundle and returns
`{ bundleCid, revision }` only after successful save and target-type validation.
Concurrent edits cannot enter that snapshot. Save failure leaves the Session's
working model and revision available for retry. Checkpoint does not finish,
update a Swarm Name or publish anything.

Saving patches preserves untouched files by their original UnixFS links,
including control files and metadata; it never wraps just the entry in an
unrelated output directory. An unchanged model returns the original Bundle CID
(also after edits are reverted). The output is checked against the exact target
type.

**A CID is not a retention promise.** The standard IPAB adapter retains
successful Checkpoint Bundles under the execution owner until the App process
ends. On Finish, the final Bundle transfers to execution history retention if
history is enabled before temporary ownership is released. With history disabled
there is no durable final-result retention promise. Cancel/Close release
execution-owned Checkpoints; their blocks can remain as unprotected cache until
explicit GC. Use an independent ordinary `ipab pin CID` while the Session is
live if a Checkpoint must outlive cancellation, history deletion or disabled
history. Pin ownership is not removed by Session cleanup. No automatic GC runs
here. A custom storage adapter must document its retention/release policy and
complete retention before reporting a Checkpoint. Checkpoints restore document
content, not cursor positions, tabs or a suspended process image.

## Host protocols: zero-port `ipab.mcp` and final result

### Zero-port MCP transport (`openChannel("ipab.mcp")`)

Open Apps obtain their Layer 0 context via `getAppContext()` (requiring the
`open-session` extension) and connect their `McpServer` over the zero-port
`openChannel("ipab.mcp")` IPC channel via `@ipab/mcp-apps-sdk` (`startMcpApp` /
`runMcpApp`). The App process opens no TCP ports and does not emit an
`OpenDescriptor` on `stdout`; diagnostics go to `stderr`.

### Final result

The Node host `IpabOpenSessionExtension` provides these explicit IPC operations:

- `beginOpenSession(inputCid, { supportedTypes?, signal? })`: opt into explicit
  completion, validate input and (when supplied) equality with declared types.
- `deriveBundle(inputCid, replacements, { signal? })`: save byte replacements,
  retain untouched links, validate exact type and retain the result for this
  run.
- `submitBundleResult(cid, { signal? })`: select an actual valid result Bundle;
  it may be the original input. It is **not** stdout parsing or output wrapping.
- `cancelOpenSession()`: explicitly abandon successful completion.

The host commits a selected result only after a normal successful process exit.
A submitted candidate followed by an exception, nonzero exit, signal or caller
cancellation is not a successful result. Once opted in, exiting without Finish
is cancellation rather than an empty output-directory result. Different repeated
result submissions and mixing the final-Bundle protocol with ordinary output
writes are rejected. Ordinary Apps that do not opt in retain existing arbitrary
argv/stdin/stdout and output-space behavior.

## Lifecycle and browser host boundary

Finish stops admitting writes, drains accepted operations, saves and validates,
submits the exact Bundle CID, flushes the initiating JSON-RPC reply over the
`ipab.mcp` channel, and closes the channel. Save or submission failure is not
completion: state remains retryable. Cancel and Close have distinct non-success
Session outcomes; neither submits a result. Closing a browser tab does not
finish or stop the Session. SIGINT/SIGTERM, startup failures and exceptional
exit never imply Finish. Forced termination may lose uncheckpointed memory
edits.

When opened from the CLI (`ipab open <target>`, `ipab explore`, `ipab console`),
the IPAB Daemon serves a local loopback **Standalone MCP App Host** (pseudo
Agent Host) on `127.0.0.1` protected by Host/Origin checks and a per-session
`uiToken` (stripped from the URL via `history.replaceState` after establishing a
scoped `HttpOnly; SameSite=Strict` cookie). The App's `ui://` View runs inside a
sandboxed `<iframe sandbox="allow-scripts" srcdoc="...">` communicating over
postMessage and same-origin `/ui/sessions/<sessionId>/rpc`, which forwards
directly to the Session's `ipab.mcp` channel. No remote identity/authentication
system is implied; local clients share the user's trust boundary. IPAB Node Apps
are **not a sandbox**: only run trusted Apps.

## MCP Apps and `ipab mcp` stdio bridge

Open Apps expose interactive UIs using the MCP Apps (`2026-01-26`) extension:

- **`ui://` resources**: views are registered as `ui://...` resources with MIME
  type `text/html;profile=mcp-app`, self-contained inline HTML/JS/CSS assets
  read from the App Bundle, and offline-by-default `_meta.ui.csp` metadata.
- **`_meta.ui` tool binding**: tools declare `_meta.ui` (`resourceUri`,
  `visibility`: `model` / `app`) and emit legacy `_meta["ui/resourceUri"]` for
  host compatibility. Read-only Sessions omit write lifecycle tools
  (`checkpoint`, `finish`, `cancel`).
- **Plain-text fallback**: every tool still returns complete plain-text
  `content` (and optional `structuredContent`), so hosts without MCP Apps UI
  support work without loss of functionality.
- **Lifecycle decoupling**: `ui/resource-teardown` only cleans up view timers
  and listeners. Closing a chat panel, closing a browser tab, or tearing down a
  view never triggers `finish` or `cancel`; authoritative completion remains
  explicit via `finish`, `cancel`, or closing the Session.

For chat hosts that expect a fixed stdio MCP server (such as VS Code
`.vscode/mcp.json`), `ipab mcp` runs a fixed stdio bridge:

- Reserves `stdout` strictly for MCP JSON-RPC 2.0; all diagnostics and managed
  App output go to `stderr` (`--json` and positional arguments are rejected).
- Proxies to the authenticated loopback Daemon `/mcp` endpoint, discovering its
  port and token locally without embedding credentials in host configuration.
- Uses static `session_open`, `session_exec`, `session_list`, `session_inspect`,
  `session_call`, `session_view` and `session_close` tools rather than
  dynamically prefixed App tools. Disconnecting a host detaches its Sessions
  without saving or stopping their Apps; completion remains explicit.
- Launches the built-in interactive System Console (runs, sessions, connections,
  storage, diagnostics) via
  `session_exec({ app: "builtin:app.system-console", openBrowser: false })`
  inside the embedded MCP Apps UI (`daemon_status` returns read-only status data
  only).
- Presents App views through `ui://ipab/session-host`. The Shell forwards UI
  calls through app-only `session_ui_call`, preserving downstream results and
  app-only tools such as `session_state`; model calls use `session_call`.
- An iframe error, blocked `srcdoc`, or missing App initialization within 10
  seconds displays a fallback prompt directing users to `session_call` or the
  Daemon local browser host URL when available. This fallback does not require
  network access from the embedded frame.

## Example and verification

[Open Note](../bundles/open-note/README.md) is a runnable single-track
two-format Editor with one MCP App View, Agent tools, Checkpoint, Finish and
Cancel. Its build produces App, source and both Note Content CARs, without
importing, registering or publishing. SDK unit tests cover exact dispatch,
duplicate rejection, isolated Sessions, transaction ordering, consistent
snapshots, read-only formats, channel drain and retry. Real App Bundle tests
exercise shared actions, result selection and cleanup; these are `release-e2e`,
not disguised as daily unit tests.

```sh
pnpm exec turbo run build typecheck test --filter=@ipab/open-sdk --filter=@ipab/open-note
pnpm check
```

Root daily checks preserve the existing unit/mock scope; full coverage and real
integration checks remain explicit development/release verification.

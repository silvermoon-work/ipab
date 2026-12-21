# Standard Open App v1

Open App is a protocol, not an SDK monopoly. Any trusted App implementing it can
be registered for an exact Bundle type. The recommended
[`@ipab/open-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/open-sdk)
implementation is a Layer 2 Open document domain framework built on Layer 0
[`@ipab/app-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/app-sdk)
and Layer 1
[`@ipab/mcp-apps-sdk`](https://github.com/silvermoon-work/ipab-sdk/tree/main/packages/mcp-apps-sdk).
Open Apps run single-track over the zero-port `openChannel("ipab.mcp")` IPC
channel—with no self-hosted loopback HTTP `/mcp` server, no
`stdout OpenDescriptor`, and no duplicate Web UI. Both MCP Agent Hosts
(`ipab mcp`) and CLI users (`ipab open` via the Daemon local browser pseudo
Agent Host) share the exact same `ui://` View and `OpenSession`.

## Input and registration

The sole business input is one **exact content Bundle CID**. IPAB resolves a
Name or shared URI before invoking the App. `ipab open .`, a `.car` file or a
quoted relative or absolute directory path snapshots a valid local Content
Bundle into the local Store first, then uses the selected Swarm's exact-type
binding and passes only that snapshot CID. `ipab exec` and `ipab binding set`
accept local App `.car` files or assembled App Bundle directories in the same
way. All App reference entrypoints (`ipab exec`, `session_exec`,
`ipab open --app`, `session_open(app)`, `ipab app inspect`, `app_inspect`,
`ipab binding set`, and `binding_set`) share one unified resolution order:
explicit forms (`ipab://`, `ipfs://<CID>`, exact CID, and explicit local paths
such as `./`, `../`, absolute paths, or `*.car`) are classified first; a valid
bare `<name>` prioritizes `ipab/apps/<name>` (never hijacked by a same-named
directory in the CLI cwd); management commands (`app inspect`, `binding set`,
and MCP `app_*`/`binding_*`, which default to effective `swarm.default` when
`swarm` is omitted) stay strictly in the selected Swarm with no cross-Swarm or
cwd fallback; launch commands fall back to `local` and then (CLI only) a cwd
directory **only** when `--swarm` / `swarm` is not explicitly specified.
`builtin://` URIs are strictly reserved for packaged kernel schemas
(`builtin://schema/node-app.v1`, `builtin://schema/project-template.v1`); any
`builtin://<app>` URI (including `builtin://console`) is rejected with
`INVALID_BUILTIN_URI`. Local directory snapshots honor `.bundle-ignore` and
validate the metadata, type and entry using the normal Bundle encoder. They do
not compile source, generate a CAR in the source directory, publish (except
explicit `binding set`), or write App edits back to the directory. Temporary
ownership protects the snapshot through execution or registration and is then
released; existing history retention rules apply. `--raw` has no additional
effect on a local snapshot; refresh flags still control the Swarm registry
lookup.

Browser preferences and cancellation signals are runtime controls, not
additional business inputs. Registration stays
`exact type CID → App Bundle CID`, in the selected Swarm's normal registry. One
App may support several exact types. No extension, version number or similar
Schema implies compatibility.

App authors choose between two explicit tiers in `@ipab/open-sdk`:

- **Read-only Viewer (`@ipab/open-sdk/viewer` + `@ipab/open-sdk/viewer/view`)**:
  declare a Viewer via
  `defineViewer<Model>({ name, version, model, codecs, queries?, views? })` and
  run it with `runViewer({ viewer })`. `ViewerCodec<Model>` exposes only
  `{ type, load }` (no `save`). `runViewer` reuses the same `ipab.mcp` channel
  and draining lifecycle, registers only declared `queries`, `session_state`
  (returning `ViewerSessionMeta = { status, bundle }`), and `close` (directly
  submitting `inputCid` without `save`, `operators`, `session_suspend`, or draft
  tools). Browser Views boot via `bootViewerView` and receive a strictly
  narrowed `ViewerViewRuntime<Model>` (`{ current, subscribe, query, close }`).
- **Writable Editor (`@ipab/open-sdk/editor` + `@ipab/open-sdk/editor/view`,
  also re-exported from `@ipab/open-sdk` and `@ipab/open-sdk/mcp-apps/view`)**:
  declare an Editor via
  `defineEditor<Model>({ name, version, model, codecs, queries?, operators?, views? })`
  and run it with `runEditor({ editor })`:

- **Codec (`BundleCodec<Model>` extending `ViewerCodec<Model>`)**: declares an
  exact Bundle type and `load` / optional `save` conversion between a DAG Bundle
  and the in-memory `Model`. Multiple Codecs in one Editor share the same
  `Model` validator, never a global mutable model instance. A Codec without
  `save` is read-only.
- **Query (`EditorQuery<Model, Input>` / `ViewerQuery<Model, Input>`)**:
  read-only `(Model, Input) → CallToolResult` (automatically registered as a
  read-only MCP tool, optionally bound to a `viewUri`).
- **Operator (`EditorOperator<Model, Input>`)**: pure write state transition
  `(PrevModel, Input) → { model: NextModel, result?: CallToolResult }`
  (automatically serialized through the session queue and exposed only when the
  session is writable).
- **View (`EditorViewDeclaration` / `ViewerViewDeclaration`)**: declares an
  offline self-contained `ui://` HTML entry asset inside the App Bundle. In the
  browser, Editor Views boot via `bootEditorView({ appInfo, container, mount })`
  and receive `EditorViewRuntime<Model>` (superset of `ViewerViewRuntime<Model>`
  adding `apply` and `save`).

Each Session loads its own isolated `Model`. Duplicate type matches and
unsupported input are errors. The App's `supportedSchemas` CAR is generated from
the same Codec definitions via `supportedTypes(editor)` and
`prepareApp({ supportedTypes })`, not a second hand-maintained list. SDK startup
also checks the actual Editor declaration against these exact identities.

## Session semantics

The input Bundle and original CID stay immutable. `@ipab/open-sdk` owns the full
session lifecycle: an isolated working `model`, a monotonic in-memory `revision`
(the local memory sync watermark for uncommitted edits), `confirmedCid`
(initialized to `inputCid`, advanced only by successful `save`), and `dirty`
(whether the current `model` differs from `confirmedCid`). Bundle files remain
lazily readable. Queries receive isolated read snapshots; Operators execute in
acceptance order on isolated state and are runtime-validated before commit.
Failed or cancelled writes do not leak partial model changes.

Viewer and Editor queries receive `OpenQueryContext` as their third argument:
`{ signal?, sessionId: string | null, revision: number }`. The frozen context
and model copy are captured in the same serial execution slot, held through
asynchronous query completion. `sessionId` comes from the host-managed channel,
not the run/channel ID; older hosts expose `null`, never a synthesized ID.
`revision` identifies the in-memory model, including unsaved edits, and does not
advance on query or save. Applications requiring authoritative snapshot identity
must reject `null`, validate their own domain `viewId`, and render from that
supplied model rather than re-reading mutable state. Delayed results still
identify the captured revision, not the latest UI state. Cancellation rejects
the result without advancing revision. See the
[query context contract](https://github.com/silvermoon-work/ipab-sdk/blob/main/packages/open-sdk/README.md#authoritative-query-snapshot-context)
for concurrency, compatibility and consumption details.

### Native multimodal input/output

Query results and Operator `result` are complete native MCP results: explicit
`content` arrays (including actual image blocks), optional `structuredContent`,
`isError`, annotations and block/result `_meta` are preserved without automatic
JSON-text wrapping or Model injection. Omitted Operator results become
`{ content: [] }`. A valid `isError: true` result resolves intact and does not
commit its candidate. Invalid Model/result, non-JSON data, budget errors, and
precommit cancellation do not commit; validation precedes mutation.

Image inputs use native `ImageContentSchema` nested in ordinary JSON arguments.
The SDK neither invents an incoming content channel nor downloads image URIs or
decodes media. Arguments and entire native results each have a fixed 768 KiB
(786,432-byte) UTF-8 JSON budget, including metadata and all image copies; the
existing 1 MiB whole-channel-message cap remains authoritative. Results require
explicit `content`; accessors, custom `toJSON`, cycles, non-finite numbers and
other non-JSON values are rejected rather than silently serialized.

This is a breaking author API change, not heuristic compatibility: remove
Query's third generic, explicitly choose native content/structured fields, and
return an Operator envelope instead of a bare Model. Node apply now returns
`{ state, result }`. Browser query/apply return the full native result; use
`runtime.current` for state after successful apply. Browser apply performs a
separate app-only `session_state` read before resolving and orders this read
with local writes/save. Postcommit refresh failure is `OpenViewSyncError` with
the original `result` and `cause`; it does not replay the write or imply
rollback.

Daemon domain forwarding adds only the reserved versioned
`_meta["io.ipab/session-call"] = { version: 1, sessionId, tool }`. Known
open/exec/view system results use
`_meta["io.ipab/session-view"] = { version: 1 }`. Both keys are reserved against
application spoofing; Shell controllers and inline scripts recognize exact
versions instead of guessing from business `sessionId`, `model`, `result` or
`content` fields. App-only state visibility is unchanged. Business metadata is
not promoted into text or model context.

See the
[SDK examples and executable local protocol fixture](https://github.com/silvermoon-work/ipab-sdk/blob/main/packages/open-sdk/README.md#native-tool-results-and-image-arguments).
Actual Host attachment mapping, image rendering and model vision require
separate manual verification on a capable Host/model. Protocol tests do not
establish visual understanding or the user's final Deployment consensus.

`runEditor` automatically registers declared Views, Queries, Operators (when
writable), and built-in session lifecycle tools on the zero-port `ipab.mcp`
channel:

- `session_state` (`visibility: ["app"]`): returns `{ model, meta }`, where
  `meta` exposes
  `{ revision, confirmedCid, dirty, readOnly, status, target, pendingDraft }`.
- `save` (`visibility: ["model", "app"]`, writable sessions only): the sole
  confirmation signal; persists an immutable Checkpoint Bundle CID (and
  atomically CAS-writes to a bound writable Swarm Target URI when present),
  advances `confirmedCid`, and clears `dirty`.
- `close` (`visibility: ["app"]`): gracefully closes the Session and submits
  `confirmedCid` (or `inputCid` if never saved) as the authoritative
  `outputCid`. Unconfirmed dirty edits are never committed on `close`.
- `restore_draft` / `discard_draft` (`visibility: ["app"]`, registered when
  `pendingDraft !== null`): restores a local Hot Exit draft into memory via
  `Codec.load` (keeping `confirmedCid` unchanged and `dirty: true`) or discards
  it.

By default the opened Codec is also the saved Codec. Old-type load into a modern
model does **not** upgrade content. Codecs must reject unrepresentable edits
instead of silently losing fields. The current SDK provides no migration
operation and rejects selecting another Codec for save; supporting both types
alone is not a migration declaration. A future migration must declare its
direction, describe loss and obtain explicit confirmation before a lossy
operation.

## Active session auto-reuse, realtime sync and idle reclamation

Active session auto-reuse belongs strictly to the Layer 2 Open semantics (`open`
mode only). `ipab exec` and `session_exec` never participate in target reuse or
target URI write-back.

- **Reuse matching**: when `ipab open <target>` or MCP `session_open(target)`
  opens a target and an `active` or `detached` `open` Session (never `closed`,
  `aborted`, `crashed`, or `closing`) already matches it, the Daemon reuses /
  attaches to that existing Session instead of spawning a duplicate process and
  reports `reused: true` (concurrent opens for the same key are coalesced):
  - **Swarm URI (`ipab://<swarm>/<path>`) & explicit-Swarm path
    (`<path> --swarm <swarm>` / `session_open({ target: "<path>", swarm })`)**:
    normalized Swarm URL + normalized path + resolved App CID. Ordinary safe
    relative paths with an explicit `--swarm` / `swarm` resolve directly in that
    Swarm before any cwd lookup and normalize to the exact same canonical
    `ipab://` URI and reuse key; omitting `--swarm` keeps caller-cwd local
    snapshot semantics (use `./<path>` or `.\<path>` to force a local snapshot
    even when `--swarm` is also supplied for App resolution).
  - **Immutable Content Bundle CID (`<CID>` or `ipfs://<CID>`)**: canonical
    CIDv1 + resolved App CID (`openTarget: null`, no Swarm write-back, distinct
    from any named URI key even when bytes match). `ipfs://<CID>` accepts a
    Bundle root CID only (subpaths, trailing slashes, queries, and fragments are
    rejected with exit code `2` / `INVALID_ARGUMENT`).
  - **Local directory / `.car`**: normalized absolute path + snapshot Bundle
    CID + resolved App CID (modifying local files produces a new snapshot CID
    and starts a fresh Session).
  - Specifying a different `--app` / `app` resolves to a different App CID and
    does not reuse. Pass `--new` (CLI) or `newSession: true` (MCP) to explicitly
    bypass reuse and start an independent Session.
- **Realtime multi-client sync**: CLI browser views, MCP embedded views, and
  `session_call` share the single in-memory `OpenSession`. `revision` serves as
  the local memory sync watermark; the Daemon `SessionRegistry` tracks a
  per-session monotonic `eventSeq` and broadcasts changes (`revision`,
  `targetBaseCid`, `confirmedCid`, `dirty`, lifecycle transitions) over two
  channels:
  - **Browser Host**: same-origin SSE `GET /ui/sessions/:id/events` (with
    low-frequency `/status` polling fallback).
  - **MCP embedded shell (`ui://ipab/session-host`)**: app-only long-poll tool
    `session_ui_wait({ sessionId, afterSeq, timeoutMs })`.
  - Both hosts forward the unified JSON-RPC notification
    `ui/notifications/session-updated` into the App iframe. Views built with
    `bootEditorView` automatically subscribe to these updates and push fresh
    `{ model, meta }` snapshots to `EditorViewMount`.
- **`detached` idle timeout reclamation & local Hot Exit drafts**:
  - A Session's active client set tracks both MCP embedded viewports and Browser
    Host SSE clients (plus recent `session_call` / RPC activity). When no
    interactive clients remain attached, the Session transitions to `detached`.
  - After `IPAB_SESSION_IDLE_TIMEOUT_MS` (default 10 minutes; `0` disables), or
    during graceful Daemon shutdown, the Daemon passively suspends the detached
    Session:
    - If `dirty === false`: the Session closes cleanly and submits
      `confirmedCid` (or `inputCid`), releasing the child process.
    - If `dirty === true`: the Host signals `@ipab/open-sdk` internally to
      serialize the latest in-memory `model` via `Codec.save` + `deriveBundle`
      into a local draft DAG, mounts it symmetrically under the local Swarm
      system namespace:
      - Swarm URI → `ipab://local/.ipab/drafts/swarms/<swarmKey>/<path>`
      - Local dir / `.car` →
        `ipab://local/.ipab/drafts/local-fs/<normalizedPath>`
      - Bare CID → `ipab://local/.ipab/drafts/cids/<canonicalCid>` and then
        closes cleanly submitting `confirmedCid` (never publishing or committing
        the dirty draft).
  - Reopening the same target later detects the symmetric local draft and
    populates `meta.pendingDraft`
    (`{ baseCid, draftCid, remoteCid, updatedAt }`), allowing the user to
    restore (`restore_draft`) or discard (`discard_draft`) it. Successful `save`
    or explicit discard clears the local draft.
  - **Shutdown negotiation budget, refusal, and recovery**:
    - Non-force `ipab daemon stop` enforces a bounded **4 s negotiation + 2 s
      exit** per-session budget (`min(5000, 4000) ms` for negotiation response
      plus `min(3000, 2000) ms` for process exit). User-initiated
      `ipab session close` uses **5 s negotiation + 3 s process exit** (plus one
      bounded run-finalization window capped at the exit grace duration if the
      child process has already exited while host cleanup is still finishing).
    - If a dirty editor rejects shutdown or misses the negotiation cutoff
      (`timeoutPhase: "negotiation_response"`), non-force `daemon stop` refuses
      shutdown (`DAEMON_SHUTDOWN_REJECTED`, HTTP `409`, CLI exit `1`) without
      force-killing the child, preserving the live editor and IPC channel and
      never leaking an unconfirmed draft into final `outputCid`.
    - Recovery: retry graceful close (`ipab session close <id>` or
      `ipab daemon stop`), save explicitly via `session call <id> save`, or
      force-terminate explicitly via `ipab session kill <id>` /
      `ipab daemon stop --force`.

## Unified `save` (Checkpoint & Target CAS) and retention

`save` is the single confirmation action for both local Checkpoints and bound
writable Swarm Target URIs. Layer 0 `@ipab/app-sdk` and Layer 1
`@ipab/mcp-apps-sdk` remain unchanged.

- **Least-privilege Host primitives**: when an `open` Session is launched from a
  writable `ipab://<swarm>/<path>` URI, the Host binds that exact target to the
  Session and exposes optional `getOpenTarget()` and
  `saveOpenTarget({ cid, expectCid })` methods on the `open-session` extension.
  Apps cannot write to arbitrary Swarm paths. Bare CIDs and local
  directories/`.car` snapshots have `target: null` and never write back to a
  Swarm URI or the local filesystem.
- **Unified `save({ expectCid? })` semantics**:
  - Derives the normalized Content Bundle CID from the current `model` via
    `Codec.save` (preserving untouched files by their original UnixFS links,
    including control files and metadata).
  - When `target?.writable === true`, atomically CAS-writes that Content Bundle
    CID directly to the bound Swarm Path and updates `target.baseCid` on
    success. When `target` is absent or read-only, retains the local Checkpoint
    Bundle CID (`uri: null`).
  - Returns a discriminated `OpenSaveResult` with `isError: false`:
    - `saved`: `{ status: "saved", bundleCid, revision, uri }` — advances
      `confirmedCid` to `bundleCid`, clears `dirty`, clears any pending draft,
      records an observable Session checkpoint `(bundleCid, revision)`
      (deduplicated with explicit SDK checkpoint reports and persisted for
      `session show` / `session_inspect` across daemon restarts, retaining up to
      the latest 50 checkpoints), and keeps the Session open.
    - `unchanged`: `{ status: "unchanged", bundleCid, revision, uri }` — no
      changes since `confirmedCid`; does **not** append a Session checkpoint.
    - `conflict`:
      `{ status: "conflict", uri, baseCid, localCid, remoteCid, revision }` —
      returned on writable Target CAS mismatch; leaves the target untouched,
      does **not** advance `confirmedCid` or append a Session checkpoint, keeps
      `localCid` retained locally, and lets the View/Agent resolve the conflict
      (e.g. explicitly retrying with `save({ expectCid: remoteCid })`).
- **Graceful `close`**: stops admitting writes, drains in-flight operations,
  submits `confirmedCid` (or `inputCid` if never saved) as the authoritative
  `outputCid`, flushes the reply over `ipab.mcp`, and closes the channel.
  Unsaved dirty edits are never committed on `close`.

Saving patches preserves untouched files by their original UnixFS links,
including control files and metadata; it never wraps just the entry in an
unrelated output directory. An unchanged model returns the original Bundle CID
(also after edits are reverted). The output is checked against the exact target
type.

**A CID is not a retention promise.** The standard IPAB adapter retains
successful Checkpoint Bundles under the execution owner until the App process
ends. On graceful `close`, the submitted `confirmedCid` transfers to execution
history retention if history is enabled before temporary ownership is released.
With history disabled there is no durable final-result retention promise.
Aborting a Session (`SIGINT`/`SIGTERM`/fatal crash) releases execution-owned
Checkpoints without submitting an `outputCid`; their blocks can remain as
unprotected cache until explicit GC. Local Hot Exit drafts mounted under
`ipab://local/.ipab/drafts/...` are protected by the local Swarm tree head until
superseded by a newer draft, cleared by a successful `save`, or explicitly
discarded. Bind a Checkpoint CID to a path in your local Swarm via
`ipab fs set <path> <CID>` while the Session is live if it must outlive history
deletion or disabled history. Checkpoints restore document content, not cursor
positions, tabs or a suspended process image.

## Host protocols: zero-port `ipab.mcp` and final result

### Zero-port MCP transport (`openChannel("ipab.mcp")`)

Open Apps obtain their Layer 0 context via `getAppContext()` (requiring the
`open-session` extension) and connect their auto-generated `McpServer` over the
zero-port `openChannel("ipab.mcp")` IPC channel via `runEditor({ editor })`. The
App process opens no TCP ports and does not emit an `OpenDescriptor` on
`stdout`; diagnostics go to `stderr`.

### Final result

The Node host `IpabOpenSessionExtension` provides these explicit IPC operations:

- `beginOpenSession(inputCid, { supportedTypes?, signal? })`: opt into explicit
  completion, validate input and (when supplied) equality with declared types.
- `deriveBundle(inputCid, replacements, { previewPath?, removals?, signal? })`:
  save byte replacements and explicit file removals, retain untouched links,
  validate exact type and retain the result for this run. Replacements plus
  removals share an inclusive combined limit of `4096` paths (`MAX_PATHS`); any
  exceeding request fails atomically without mutating prior session state or
  recording derived provenance. Once `cancelOpenSession()` has been invoked for
  the run, subsequent or in-flight `deriveBundle` calls are terminally rejected
  with `OPERATION_ABORTED` across both child IPC and direct HTTP run IPC without
  recording provenance or leaking temporary ownership.
- `submitBundleResult(cid, { signal? })`: select the authoritative
  `confirmedCid` (which may be `inputCid` if never saved) on graceful `close`.
  It is **not** stdout parsing or output wrapping.
- `cancelOpenSession()`: explicitly abandon successful completion on abort or
  fatal error, and terminally cancel any further or in-flight `deriveBundle`
  work on the shared run `OutputSpace` (without cancelling read, shutdown, or
  cleanup RPCs).
- `getOpenTarget()` / `saveOpenTarget({ cid, expectCid })` (optional): inspect
  and perform atomic CAS write-back strictly to the opened writable Swarm URI.
- `saveOpenDraft({ baseCid, draftCid, revision })` / `getOpenDraft()` /
  `clearOpenDraft()` (optional, internal to `@ipab/open-sdk` ↔ Host): persist,
  inspect, and clear symmetric local Hot Exit drafts under
  `ipab://local/.ipab/drafts/...` without submitting `outputCid` or touching any
  shared Swarm target.

The host commits a selected result only after a normal successful process exit.
A submitted candidate followed by an exception, nonzero exit, signal or caller
cancellation is not a successful result. Once opted in, exiting without graceful
`close` is an abort rather than an empty output-directory result. Different
repeated result submissions and mixing the final-Bundle protocol with ordinary
output writes are rejected. Ordinary Apps that do not opt in retain existing
arbitrary argv/stdin/stdout and output-space behavior.

## Lifecycle and browser host boundary

Graceful `close` stops admitting writes, drains accepted operations, submits
`confirmedCid` (or `inputCid`), flushes the initiating JSON-RPC reply over the
`ipab.mcp` channel, and closes the channel. Closing a browser tab does not
immediately close or abort the Session (it only detaches the client; idle
timeout reclamation applies once all clients detach). `SIGINT`/`SIGTERM`,
startup failures, unexpected channel disconnects, and exceptional exits always
abort via `cancelOpenSession()` and never submit an `outputCid`.

When opened from the CLI (`ipab open <target>`, `ipab exec <app>`, e.g.
`ipab exec console`), both `ipab open` and `ipab exec` delegate to the IPAB
Daemon and **return immediately (exit code 0)** once the managed Session is
ready (printing `sessionId`, `webUrl`, `reused`, etc. and opening the browser
unless `--no-browser`). New managed Sessions directly reuse their Run UUID
(`sessionId === runId`, with no separate `sN` numbering); legacy `sN` IDs from
migrated state remain resolvable for backwards compatibility only, and
`GET /ui/sessions/:legacyId` returns a `302` redirect to
`/ui/sessions/<canonicalUuid>` after token validation. Pass `--wait` to block
until the managed Session closes and return its exit status and `outputCid`
(Ctrl+C during `--wait` only detaches the CLI without terminating the shared
Session). The Daemon serves a local loopback **Standalone MCP App Host** (pseudo
Agent Host) on `127.0.0.1` protected by Host/Origin checks and a per-session
`uiToken` (stripped from the URL via `history.replaceState` after establishing a
scoped `HttpOnly; SameSite=Strict` cookie). The Browser Host top bar provides a
unified **Close Session** button: when `dirty === false` it closes immediately;
when `dirty === true` it prompts for **Save & Close**, **Discard & Close**, or
**Cancel**. The App's `ui://` View runs inside a sandboxed
`<iframe sandbox="allow-scripts" srcdoc="...">` (without `allow-modals`,
matching standard MCP Apps hosts: native browser modal APIs such as
`window.alert()`, `window.confirm()`, and `window.prompt()` are silently blocked
/ return `false` by the HTML sandbox spec, so `ui://` Views must render inline
DOM confirmation flows instead of calling native modals) communicating over
postMessage, same-origin `/ui/sessions/<sessionId>/rpc`, and same-origin SSE
`/ui/sessions/<sessionId>/events`, which connect directly to the Session's
`ipab.mcp` channel and `SessionRegistry` event stream. The Daemon HTTP API also
exposes `GET /v1/sessions/:id/note`, `PUT /v1/sessions/:id/note` (requiring
`expectedNoteVersion`, returning `409 NOTE_VERSION_CONFLICT` on concurrent edit
mismatch), and `GET /v1/sessions/:id/note/history` to maintain SQLite-persisted
(`state.sqlite`) free-text handoff notes across the full Session/Run
lifecycle—including ended historical records—without affecting runtime state,
idle reclamation, reuse matching, or close/unsaved-data guards. No remote
identity/authentication system is implied; local clients share the user's trust
boundary. IPAB Node Apps are **not a sandbox**: only run trusted Apps.

## MCP Apps and `ipab mcp` stdio bridge

Open Apps expose interactive UIs using the MCP Apps (`2026-01-26`) extension:

- **`ui://` resources**: views declared in `defineEditor({ views })` are
  automatically registered as `ui://...` resources with MIME type
  `text/html;profile=mcp-app`, self-contained inline HTML/JS/CSS assets read
  from the App Bundle, and offline-by-default `_meta.ui.csp` metadata.
- **`_meta.ui` tool binding**: Queries and Operators declare `_meta.ui`
  (`resourceUri` when `viewUri` is set, `visibility`: `model` / `app`) and emit
  legacy `_meta["ui/resourceUri"]` for host compatibility. Read-only Sessions
  automatically omit Operators, `save`, and `restore_draft`.
- **Plain-text fallback**: every tool still returns complete plain-text
  `content` (and optional `structuredContent`), so hosts without MCP Apps UI
  support work without loss of functionality.
- **Lifecycle decoupling**: `ui/resource-teardown` only cleans up view timers
  and listeners. Closing a chat panel, closing a browser tab, or tearing down a
  view never commits or aborts the Session; authoritative completion remains
  explicit via `save` and `close` (or CLI/MCP `session_close`).

For chat hosts that expect a fixed stdio MCP server (such as VS Code
`.vscode/mcp.json`), `ipab mcp` runs a fixed stdio bridge:

- Reserves `stdout` strictly for MCP JSON-RPC 2.0; all diagnostics and managed
  App output go to `stderr` (`--json` and positional arguments are rejected).
- Proxies to the authenticated loopback Daemon `/mcp` endpoint, discovering its
  port and token locally without embedding credentials in host configuration.
- Uses static `session_open`, `session_exec`, `session_list`, `session_inspect`,
  `session_note_set`, `session_note_history`, `session_call`, `session_view` and
  `session_close` tools rather than dynamically prefixed App tools. Session IDs
  directly reuse the canonical Run UUID (`sessionId === runId`; legacy `sN` IDs
  are resolved for compatibility only). `session_list` and `session_inspect`
  include `{ note, noteUpdatedAt, noteVersion }`; `session_note_set` updates or
  clears (`note: null`) a retained Session or archived Run note with optimistic
  locking (`expectedNoteVersion` / `NOTE_VERSION_CONFLICT`), and
  `session_note_history` queries its append-only SQLite change history—strictly
  decoupled from runtime state, idle timers, and close guards.
  `session_close({ sessionId })` performs a unified graceful close submitting
  `confirmedCid` (or `inputCid`), never committing unsaved dirty drafts.
  Disconnecting a host detaches its Sessions without saving or stopping their
  Apps.
- Launches the interactive System Console (installed as a normal App via
  `ipab app set console ./app.console.car --swarm local`, with optional host
  control-plane privilege authorization via `ipab config set console.cid <CID>`
  or `IPAB_CONSOLE_CID`; covers runs, sessions, editable session notes & change
  history, connections, storage, diagnostics, and local Hot Exit drafts) via
  `session_exec({ app: "console", openBrowser: false })` inside the embedded MCP
  Apps UI (`daemon_status` returns read-only status data only).
- Presents App views through `ui://ipab/session-host`. Calling `session_open` or
  `session_exec` directly renders the embedded MCP Apps UI in the host
  (`openBrowser` defaults to `false`), so callers must not invoke `session_view`
  immediately afterward (which would render a duplicate card); `session_view` is
  only for re-attaching an existing session's UI later or switching `viewUri`.
  The Shell forwards UI calls through app-only `session_ui_call` and subscribes
  to live state changes via app-only `session_ui_wait`, forwarding
  `ui/notifications/session-updated` to the App iframe while preserving
  downstream results and app-only tools such as `session_state`; model calls use
  `session_call`.
- An iframe error, blocked `srcdoc`, or missing App initialization within 10
  seconds displays a fallback prompt directing users to `session_call` or the
  Daemon local browser host URL when available. This fallback does not require
  network access from the embedded frame.

## Static Discovery Metadata (`resources/ipab-discovery.v1.json`)

To make an App discoverable by humans and coding agents without spawning it, add
an optional top-level `discovery` block in `ipab.yaml`:

```yaml
discovery:
  mode: editor # "viewer" | "editor" | "tool"
  capabilities: [read, edit, collaborate]
  tags: [markdown, notes]
  summary: Collaborative Markdown editor with live preview
```

During packaging, the CLI compiles this block into the deterministic sidecar
resource `resources/ipab-discovery.v1.json` (`version: 1`) without modifying
`app.json` or the canonical `node-app.v1` Schema CID. External toolchains such
as `@ipab/open-sdk` can pass through the same `discovery` schema and
`supportedTypes` declarations so Swarm directory discovery (`ipab app list`,
`ipab binding list`, and MCP `app_list` / `binding_list`) indexes them
identically. For newly authored Bundle Types, include top-level JSON Schema
`title` and `description` fields so directory listings and keyword queries can
surface human-readable summaries.

## Embedding child Sessions

Ordinary Open Apps have scoped child-Session embedding (`scoped-app`) enabled by
default during an active run. Authors do **not** declare top-level
`capabilities` in `ipab.yaml` (the top-level `capabilities` field is no longer
supported), and hosts do **not** configure an allowlist or restart the Daemon
when an App is upgraded to a new CID.

Runtime safety boundaries remain strictly enforced for ordinary Apps:

- Only `kind: "target"` is allowed (attaching by arbitrary `sessionId` via
  `kind: "session"` is reserved for the locally authorized System Console whose
  canonical App CID matches `console.cid` / `IPAB_CONSOLE_CID`, and is otherwise
  rejected with `EMBED_FORBIDDEN`).
- Targets must be a readable immutable CID or an `ipab://` URI inside the
  parent's authorized Swarm; local file paths, arbitrary URLs, Console Apps,
  direct self-embedding, and multi-hop cycles are rejected.
- Concurrency quotas, sandboxed iframes, run-scoped `viewGrant` tokens, and
  cascade teardown when the parent run ends are always enforced. `viewGrant`
  tracks `allowEmbedFrames`, `allowPreviewImages`, and `ipab.static` prefixes
  independently: bare `/ui/r/` pages and ordinary Apps (including embedded child
  Views) never receive `/ui/preview/` `img-src` sources; only a top-level View
  belonging to an active run with a valid `daemon.observe` System Console grant
  (`console.cid` / `IPAB_CONSOLE_CID` exact canonical CID match) receives
  `/ui/preview/thumbnail/` and `/ui/preview/snapshot/` in `img-src`
  (`Cache-Control: private, no-cache`, or `private, no-store` when `ipab.static`
  is active; bare static assets remain `private, max-age=31536000, immutable`).
  Revoking a `viewGrant` (e.g., on `console.cid` change, channel change, or run
  exit) blocks future protected View navigations independently from
  `PreviewThumbnailRegistry` scope revocation (`403` once zero active scopes
  reference a content CID).
- Ordinary Apps (including any App registered under `ipab/apps/console` whose
  canonical CID does not match `console.cid` / `IPAB_CONSOLE_CID`) never receive
  System Console host control-plane privileges (`daemon.observe`,
  `session.close`, `session.note.edit`, `privileged-console` `session.embed`).

### Open, mount and detach

1. In the container's Node process, keep `ipab.mcp` for its own tools. Open a
   separate channel with
   `const channel = await context.openChannel("ipab.embed/v1")`. Install
   `channel.onMessage` and `channel.onClose` before sending requests. Match
   replies by unique ID; `send` only sends a frame. For example, with `target`
   set to the input Bundle CID:

   ```ts
   await channel.send({
     jsonrpc: "2.0",
     id: 1,
     method: "open",
     params: { kind: "target", target, readOnly: true },
   });
   ```

   Use a readable immutable CID or an `ipab://` URI in the parent's authorized
   Swarm. Omit `appCid` for type binding, or specify a readable compatible App
   CID. No local filenames, arbitrary URLs, Console Apps or attachment by
   Session ID. `newSession: true` skips reuse. Cycles and direct self-embedding
   are rejected.

2. Expose only attachment-scoped operations through this container's own
   App-visible MCP tools. Pass the `open` result to
   `createEmbeddedSessionHostBridge` from `@ipab/mcp-apps-sdk`. Route its `rpc`
   and `events` requests as the same-named channel methods, keeping `embedId`
   bound to this attachment. Use the returned `frameUrl` unchanged, including
   its query string: **never construct, log, share or cache a URL by asset
   CID**, even when two instances use identical files. Keep
   `sandbox="allow-scripts allow-forms"` and check the direct iframe's message
   source. The separate HTTP shell uses `ipab:embed/v1`; it is not a replacement
   for the direct URL or a reason to relax CSP.
3. On unmount, call `bridge.dispose()`, remove the iframe and send `detach` with
   `{ embedId: handle.embedId }`. Close the channel after its last use and
   cancel outstanding requests. Detaching does not save or necessarily stop a
   shared Session. A revoked handle cannot be reused.

Read-only attachments cannot save, finish, mutate drafts or call tools unless
explicitly read-only and non-destructive (`-32003` / `EMBED_READ_ONLY`).
Changing UI controls cannot lift this restriction. A writable attachment can
derive a new immutable version from a bare CID; writing a URI requires the
parent's own writable target and successful CAS.

For a successful standard `save`, read `structuredContent.bundleCid` when
`status === "saved"`. After handoff the parent can read that complete Bundle
through its own context, even after detach and child cleanup, until the parent
run ends. This is not a permanent pin or a write grant. The optional `events`
snapshot field `retainedBundleCid` identifies a handed-off version for that
attachment. Absence, `confirmedCid`, drafts, conflicts and unchanged results do
not prove a new handoff. On `EMBED_SAVE_FAILED` check events before retrying: an
already committed CAS was not rolled back.

### Troubleshooting and Console migration

Distinguish an outer channel failure from the inner JSON-RPC tool response.
`CHANNEL_UNSUPPORTED` or `CHANNEL_NOT_FOUND` can indicate an old host or
disabled transport. For `CHANNEL_FORBIDDEN`, verify the channel is opened from
an active ordinary run (the locally authorized System Console matching
`console.cid` / `IPAB_CONSOLE_CID` uses its own privileged port instead of
`ipab.embed/v1`). **Do not retry via Console.** `EMBED_FORBIDDEN` means scope or
ownership was denied; `EMBED_REVOKED` means the attachment or embedding scope
was revoked and is no longer usable; `EMBED_INIT_TIMEOUT` means `open` exceeded
its initialization budget (cold target spawns inherit the host's child startup
budget plus `initHandshakeTimeoutMs`, while attaching an existing session uses
`initHandshakeTimeoutMs`) without revoking the parent embedding scope—check
child startup health before retrying. Check type bindings for
`EMBED_NO_APP_BOUND`, the selected view for `EMBED_NO_UI`, and release unneeded
attachments for `EMBED_QUOTA_EXCEEDED` (or adjust the per-parent concurrent
embed limit via `embed.maxPerParent` / `IPAB_EMBED_MAX_PER_PARENT`, using `0` or
`unlimited` to disable the limit without restarting the Daemon; this resource
limit is independent of the `IPAB_SESSION_EMBED_ALLOWLIST` capability
authorization gate). New hosts do not impose a depth limit; old configuration
and errors are compatibility data only.

These names are **internal host grants for the locally authorized System
Console** (whose canonical App CID matches `console.cid` / `IPAB_CONSOLE_CID`),
not an author permission menu. Legacy spellings and mixed invalid arrays are
rejected. There are no persisted grant fields to migrate. The Console's
`session.embed` is checked independently against its active run, configured
`console.cid` canonical CID, and Daemon generation; `ipab/apps/console` alone
never grants privileges, and ordinary Apps never receive its privileged port.

| Rejected legacy name | Internal grant      | Checked operation                    |
| -------------------- | ------------------- | ------------------------------------ |
| `observe`            | `daemon.observe`    | Query and refresh                    |
| `close-session`      | `session.close`     | Close preview and confirmed commit   |
| `embed-session`      | `session.embed`     | Console open, RPC, events and detach |
| `edit-session-note`  | `session.note.edit` | Set Session note                     |

## Example and verification

[Open Note](https://github.com/silvermoon-work/ipab-apps/tree/main/bundles/open-note)
is a runnable single-track two-format Editor built with `defineEditor`,
`runEditor`, and `bootEditorView`. Its build produces App, source and both Note
Content CARs, without importing, registering or publishing. SDK unit tests cover
exact dispatch, duplicate rejection, isolated Sessions, transaction ordering,
unified `save` & `confirmedCid`, graceful `close`, passive suspend & local draft
recovery, read-only codecs, and channel drain. Real App Bundle tests exercise
shared queries/operators, `save`, `close`, and cleanup; these are `release-e2e`,
not disguised as daily unit tests.

```sh
pnpm exec turbo run build typecheck test --filter=@ipab/open-sdk --filter=@ipab/open-note
pnpm check
```

Root daily checks preserve the existing unit/mock scope; full coverage and real
integration checks remain explicit development/release verification.

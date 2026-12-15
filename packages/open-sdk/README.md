# @ipab/open-sdk

Layer 2 IPAB Open document domain framework built on `@ipab/app-sdk` (Layer 0)
and `@ipab/mcp-apps-sdk` (Layer 1). Open Viewers and Editors expose their MCP
tools over the zero-port `ipab.mcp` channel (`context.openChannel("ipab.mcp")`)
with no local HTTP listener and no `stdout` descriptor protocol.

## Embedding another Open App

Only the **container** needs the additional `ipab.embed/v1` channel. Declare
`capabilities: [session.embed]` at the top level of `ipab.yaml`, build the App,
then have the host approve its exact App CID in `IPAB_SESSION_EMBED_ALLOWLIST`
and restart the Daemon. Repeat approval for new versions. Each nested container
needs independent approval. Follow the
[Open App walkthrough](../../docs/open-app.md#embedding-child-sessions) to open
a readable target, mount the returned `frameUrl` unchanged and forward `rpc` and
`events` via the container's own tools. Dispose the bridge and send `detach` on
unmount. Never derive frame URLs from asset CIDs or retry a denied channel
through System Console.

Read-only attachments cannot save or mutate drafts. A writable Editor's
successful `save` result still carries `structuredContent.bundleCid`. The parent
can read handed-off Bundles after detach until its run ends; this is neither a
permanent pin nor authority to update a Swarm path. The optional `events`
snapshot `retainedBundleCid` reports handoff, not merely a dirty state change or
a `confirmedCid` update.

## Two-tier single-package architecture: Viewer / Editor

`@ipab/open-sdk` exposes two explicit subpath tiers in one package so read-only
Viewers and writable Editors stay cleanly separated at both the type and runtime
levels while sharing the underlying `ipab.mcp` channel, draining, and MCP Apps
handshake:

| Subpath                        | Side    | Purpose                                                                                                                                                                                                                                                                                                                      |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ipab/open-sdk/viewer`        | Node    | Read-only Viewer API: `ViewerCodec` (`{ type, load }` only), `ViewerQuery`, `ViewerViewDeclaration`, `ViewerDefinition`, `ViewerSessionOutcome`, `defineViewer`, `runViewer`, `supportedTypes`, `readOpenFile`. Never registers `save`, `operators`, `session_suspend`, or draft tools; `close` submits `inputCid` directly. |
| `@ipab/open-sdk/viewer/view`   | Browser | Read-only Viewer runtime: `ViewerSessionMeta` (`{ status, bundle }` only, no `dirty`/`confirmedCid`/`pendingDraft`), `ViewerViewState`, `ViewerViewRuntime` (`{ current, hostContext, subscribe, subscribeHostContext, scheduleModelContext, query, close }` only, no `apply`/`save`), `ViewerViewMount`, `bootViewerView`.  |
| `@ipab/open-sdk/editor`        | Node    | Writable Editor API: `BundleCodec` (extends `ViewerCodec`), `EditorQuery`, `EditorOperator`, `EditorViewDeclaration`, `EditorDefinition`, `OpenSaveResult`, `OpenSessionOutcome`, `defineEditor`, `runEditor`, `supportedTypes`, `readOpenFile`, plus `createOpenSession` / `createHostStorage`.                             |
| `@ipab/open-sdk/editor/view`   | Browser | Writable Editor runtime: `OpenSessionMeta`, `OpenSessionViewState`, `EditorViewRuntime` (extends `ViewerViewRuntime` with `apply` and `save`), `EditorViewMount`, `bootEditorView`, `subscribeOpenSessionUpdates`.                                                                                                           |
| `@ipab/open-sdk` (`.`)         | Node    | Combined root entrypoint exporting both Viewer and Editor Node APIs.                                                                                                                                                                                                                                                         |
| `@ipab/open-sdk/mcp-apps/view` | Browser | Combined browser entrypoint exporting both `bootViewerView` and `bootEditorView`.                                                                                                                                                                                                                                            |

### Read-only Viewer quick start (`@ipab/open-sdk/viewer` & `@ipab/open-sdk/viewer/view`)

```ts
import { z } from "zod";
import {
  defineViewer,
  readOpenFile,
  runViewer,
  supportedTypes,
} from "@ipab/open-sdk/viewer";

const docModel = z.object({ title: z.string() }).strict();

export const docViewer = defineViewer({
  name: "example-viewer",
  version: "0.1.0",
  model: docModel,
  codecs: [
    {
      type: { contentType: "application/json" },
      async load(bundle, { signal }) {
        const bytes = await readOpenFile(
          await bundle.readFile(bundle.manifest.entry, { signal }),
          1024 * 1024,
          signal,
        );
        return docModel.parse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
      },
    },
  ],
  queries: {
    read_doc: {
      description: "Read document summary",
      input: z.object({}).strict(),
      viewUri: "ui://example/viewer.html",
      execute: (model) => ({
        content: [],
        structuredContent: { title: model.title },
      }),
    },
  },
  views: [
    {
      name: "viewer",
      resourceUri: "ui://example/viewer.html",
      // Optional assetRoot overrides the default "resources/mcp" static asset root
      // (can also be set at the top level of defineViewer / defineEditor).
      entry: "resources/mcp/viewer.html",
    },
  ],
});

// await supportedTypes(docViewer);
const outcome = await runViewer({ viewer: docViewer });
```

```ts
import {
  bootViewerView,
  type ViewerViewMount,
} from "@ipab/open-sdk/viewer/view";

const mountViewer: ViewerViewMount<{ title: string }> = (
  container,
  runtime,
) => {
  const render = () => {
    const { model, meta } = runtime.current;
    container.textContent = `${model.title} (${meta.bundle.cid}, ${meta.status})`;
  };
  render();
  return runtime.subscribe(render);
};

await bootViewerView({
  appInfo: { name: "example-viewer", version: "0.1.0" },
  container: document.getElementById("app")!,
  mount: mountViewer,
});
```

## Editor author model: `Codec + Query + Operator + View`

```ts
import { z } from "zod";
import {
  defineEditor,
  readOpenFile,
  runEditor,
  supportedTypes,
} from "@ipab/open-sdk";

const noteModel = z.object({ text: z.string() }).strict();

export const noteEditor = defineEditor({
  name: "example-note",
  version: "0.1.0",
  model: noteModel,
  codecs: [
    {
      type: {
        contentType: "application/json",
        schema: {
          type: "object",
          required: ["text"],
          additionalProperties: false,
          properties: { text: { type: "string" } },
        },
      },
      async load(bundle, { signal }) {
        const bytes = await readOpenFile(
          await bundle.readFile(bundle.manifest.entry, { signal }),
          1024 * 1024,
          signal,
        );
        return noteModel.parse(
          JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
        );
      },
      save(value, { bundle }) {
        return {
          [bundle.manifest.entry]: new TextEncoder().encode(
            JSON.stringify(value),
          ),
        };
      },
    },
  ],
  queries: {
    read_note: {
      description: "Read the current note",
      input: z.object({}).strict(),
      viewUri: "ui://example/view.html",
      execute: (model) => ({
        content: [{ type: "text", text: model.text }],
      }),
    },
  },
  operators: {
    set_text: {
      description: "Update the note text",
      input: z.object({ text: z.string() }).strict(),
      apply: (_prev, input) => ({ model: { text: input.text } }),
    },
  },
  views: [
    {
      name: "main-view",
      resourceUri: "ui://example/view.html",
      entry: "resources/mcp/view.html",
    },
  ],
});

// Build-time exact Schema CIDs for prepareApp({ supportedTypes }):
// await supportedTypes(noteEditor);

// Runtime entry (context defaults to globalThis.ipab via getAppContext()):
const outcome = await runEditor({ editor: noteEditor });
```

### Authoritative query snapshot context

Both `ViewerQuery.execute` and `EditorQuery.execute` receive the same public,
read-only context (exported from the root, `/viewer`, and `/editor`):

```ts
interface OpenQueryContext {
  readonly signal?: AbortSignal;
  readonly sessionId: string | null;
  readonly revision: number;
}
```

`runViewer` and `runEditor` automatically use the host-managed session ID from
`IpabChannel.sessionId`. This is the identity used by the host's session tools,
not a channel ID, MCP connection ID, run ID, Bundle CID, or generated counter.
Older hosts and direct `createOpenSession` callers without an identity receive
`sessionId: null`. A custom trusted host can pass its actual `sessionId` to
`createOpenSession`; never substitute a consumer-generated identifier.

The frozen context and isolated model copy are captured together **when the
query reaches its execution slot**, not when it is requested. The existing
session queue serializes queries, writes, save, draft actions, and close, and
holds the slot until the asynchronous query finishes. Earlier writes are
visible; later writes/save cannot overtake the query. A delayed response still
describes that captured revision, not necessarily the latest UI revision when it
arrives. Compare identities/revisions before displaying it as current.

Revision starts at zero (and remains zero in a Viewer), advances on accepted
model-changing writes and successful draft restores (even if restored content is
equal), and does not advance on query, save, failed/no-op/cancelled writes, or
save conflicts. It identifies the in-memory model, including unsaved edits; it
is not a persisted CID or save count. It is local to this SDK session lifetime,
not a cross-restart version. Managed session IDs are scoped to their host/state
directory; a resumed SDK runtime starts its revision at zero again. Do not use
this pair as a durable cross-runtime or cross-host cache key. Cancellation is
checked before execution and after the callback returns: queued cancelled
queries never run, and in-flight cancelled results are rejected even if the
callback ignores its signal. Cancellation does not release the slot early or
advance revision. Query authors should honor `signal`.

For example, a domain snapshot query can return this exact application-defined
shape without changing the native MCP result envelope:

```ts
execute(model, { viewId }, ctx) {
  if (ctx.sessionId === null) {
    throw new Error("Snapshot requires a host with managed session identity");
  }
  const svg = renderSvg(model, viewId);
  return {
    content: [],
    structuredContent: {
      sessionId: ctx.sessionId,
      viewId,
      revision: ctx.revision,
      svg,
    },
  };
}
```

Here `viewId` must be validated and selected from the supplied model/input by
the application. The SDK cannot infer a domain view ID or the calling browser
viewport: a session may have several views/clients and queries may be headless.
Reuse the same geometry/rendering pipeline for UI/SVG/PNG; this context supplies
provenance, not rendering equivalence or acceptance evidence.

This additive API does not expose Editor operations to Viewers and needs no
`onSession` lifecycle hook. Existing callbacks ignoring the new fields and older
channel implementations remain valid. Callers that invoke a query's `execute`
directly must now supply the full context; standard session dispatch does so. To
consume after review, release the updated App SDK types, Open SDK and CLI
through the normal separately authorized release gates, then explicitly update
the application's SDK dependency and run under a CLI carrying the channel
identity passthrough. Upgrading only Open SDK on an older CLI yields `null`,
which identity-required snapshots must reject. No version, dist-tag, consumer,
or running Daemon is changed by this source update.

### Native tool results and image arguments

Queries return native MCP `CallToolResult`, not arbitrary business values.
Operators return `{ model, result? }`; omitted `result` means `{ content: [] }`.
Both candidate model and complete result are validated **before** mutation. A
valid `isError: true` result preserves the original state and resolves with the
complete error result. Invalid/non-JSON/oversized results and precommit
cancellation never commit. Tool results do not automatically include the Model
in text, `structuredContent`, or `_meta`, and do not trigger a save.

```ts
import { z } from "zod";
import {
  ImageContentSchema,
  type EditorOperator,
  type ViewerQuery,
} from "@ipab/open-sdk";

const imageArgs = z
  .object({
    image: ImageContentSchema,
    title: z.string(),
  })
  .strict();
type Args = z.infer<typeof imageArgs>;
type Model = { title: string };

const inspect: ViewerQuery<Model, Args> = {
  description: "Return an image preview",
  input: imageArgs,
  execute: (_model, input) => ({
    content: [
      { type: "text", text: "Preview" },
      input.image,
      { type: "text", text: "End" },
    ],
    _meta: { "example/preview": "original" },
  }),
};

const annotate: EditorOperator<Model, Args> = {
  description: "Update annotation metadata without saving",
  input: imageArgs,
  apply: (_prev, input) => ({
    model: { title: input.title },
    result: { content: [input.image] },
  }),
};
```

An image is ordinary JSON inside `tools/call.arguments`, for example
`{ image: { type: "image", data: "<bare-base64>", mimeType: "image/png" }, title: "Preview" }`.
This is **not** a new incoming MCP content channel. Node root, Viewer and Editor
entrypoints re-export `ImageContentSchema`, `ImageContent`, and
`CallToolResult`. The SDK does not extract Host attachments, fetch URIs, decode
images, validate pixel/MIME correspondence, or understand images on behalf of a
model. Host attachment mapping, rendering and model vision are separate
capabilities.

Arguments and the **whole** result each have a fixed 786,432-byte (768 KiB)
UTF-8 serialized JSON budget, shared by all images, text and metadata. The
existing 1,048,576-byte complete `ipab.mcp` frame limit still applies. Values
must be finite, acyclic, plain JSON data: no accessors, custom serialization,
sparse arrays, `undefined` values or binary objects. `content` must be
explicitly present, even for structured-only results. Native block order,
annotations, `_meta`, `structuredContent`, and explicit `isError: false` survive
forwarding. Business `_meta` stays metadata, not text; do not place secrets in
tool results.

Migration is explicit:

```ts
// Node: apply no longer returns the state directly.
const { state, result: nodeResult } = await session.apply("annotate", args);
// Browser: query/apply return the FULL native result, without an Output generic.
const result = await runtime.apply("annotate", args);
if (!result.isError) render(runtime.current);
const queried = await runtime.query("inspect", args);
```

The snippets above illustrate separate Node/browser call sites. In the browser,
successful apply (including draft restore/discard) refreshes app-only
`session_state` before resolving; do not infer state from business `model` or
`meta` fields. Apply-plus-refresh and save are ordered locally. Native
`isError: true` resolves intact. A postcommit refresh failure rejects
`OpenViewSyncError` (exported from the Editor browser entrypoint), with the
complete `result` and refresh `cause`; the SDK never automatically replays
writes. Transport failure or timeout does not prove a server-side rollback.

Daemon `session_call` forwards native results and adds only
`_meta["io.ipab/session-call"] = { version: 1, sessionId, tool }`. Built-in
session open/exec/view results use the distinct versioned `io.ipab/session-view`
marker. Both result-level keys are reserved: Layer 2 rejects author collisions
before commit, and the bridge rejects other-source collisions. Shell routing
uses these markers, never business field heuristics.

### Local protocol demo and manual vision acceptance

After building the CLI and its dependencies, the existing isolated real-process
fixture is executable without installing a package or restarting your Daemon:

```powershell
pnpm exec turbo run build --filter=@ipab/cli...
pnpm --filter @ipab/cli test test\daemon-mcp-apps-phase2.test.ts -t "TC-09: Host-initiated" --tags-filter release-e2e
```

It uses a genuine 69-byte PNG with actual Open SDK Viewer/Editor handlers and
Host-initiated zero-port handshake, then exercises Daemon, browser RPC and both
Shell implementations. It cleans up its sessions and isolated state; it is
protocol evidence, **not** visual/model acceptance or a persistent demo server.
For manual integration, render the existing `open-app` template, add the
`inspect`/`annotate` definitions above to its queries/operators (adapt the
candidate to its document Model), build the App, and connect your authorized MCP
Host to an isolated local IPAB trial environment. Supply a real authorized image
using that Host's supported JSON argument/attachment mapping. Independently
check handler input, actual rendered image, and a vision model's description
against ground truth not disclosed in text. Record Host/model versions and the
tested build. TC-12 remains manual user acceptance; a base64 comparison or a
non-vision Host cannot establish it.

### Lifecycle & Confirmation Semantics

- **`save` is the sole confirmation action**:
  - When bound to a writable Swarm Target URI, `save` derives a Checkpoint DAG
    and performs an atomic CAS write-back (`saveOpenTarget`). On remote conflict
    it returns `{ status: "conflict", ... }` without advancing `confirmedCid`.
  - Without a writable target (bare CID, local directory, or read-only target),
    `save` produces a local Checkpoint (`uri: null`) and advances
    `confirmedCid`.
  - When no changes exist, `save` returns `{ status: "unchanged", ... }`.
- **`close` is the sole normal exit**:
  - Never implicitly serializes dirty in-memory edits.
  - Submits `confirmedCid` (or `inputCid` if never saved) via
    `submitBundleResult`, returning `{ status: "closed", bundleCid, revision }`.
- **Abnormal termination (`SIGINT` / `SIGTERM` / `AbortSignal` / fatal error)**:
  - Calls `cancelOpenSession()` and returns `{ status: "aborted" }` without
    submitting an `outputCid`.
- **Read-only codecs** (omitting `codec.save`):
  - `meta.readOnly` is `true`; neither `operators` nor `save` are registered.

### Built-in MCP Tools

`runEditor` automatically registers:

- `session_state` (`visibility: ["app"]`): returns `{ model, meta }`.
- `save` (`visibility: ["model", "app"]`, writable sessions only): confirms
  edits and returns `OpenSaveResult` (`isError: false` on CAS conflict).
- `close` (`visibility: ["app"]`): gracefully closes and submits `confirmedCid`.
- `session_suspend` (`visibility: ["app"]`): internal host suspend hook for idle
  timeout / graceful daemon shutdown (persists dirty edits as a local draft when
  supported, then submits `confirmedCid`).
- `restore_draft` / `discard_draft` (`visibility: ["app"]`, when a pending local
  draft exists): restores a local draft via `codec.load` without advancing
  `confirmedCid`, or discards it.

## Browser View Runtime (`@ipab/open-sdk/mcp-apps/view`)

```ts
import {
  bootEditorView,
  type EditorViewMount,
} from "@ipab/open-sdk/mcp-apps/view";

const mountView: EditorViewMount<{ text: string }> = (container, runtime) => {
  const render = () => {
    const { model, meta } = runtime.current;
    container.textContent = `${model.text} (rev ${meta.revision}, dirty=${meta.dirty})`;
  };
  render();
  return runtime.subscribe(render);
};

await bootEditorView({
  appInfo: { name: "example-note", version: "0.1.0" },
  container: document.getElementById("app")!,
  mount: mountView,
});
```

## Validation and compatibility

```sh
pnpm exec turbo run build typecheck lint test --filter=@ipab/open-sdk
pnpm --filter @ipab/open-sdk test-coverage
```

Minimum Node is 22.20.0; development uses the root-pinned toolchain.

# @ipab/open-sdk

Layer 2 IPAB Open document domain framework built on `@ipab/app-sdk` (Layer 0)
and `@ipab/mcp-apps-sdk` (Layer 1). Open Viewers and Editors communicate
exclusively over the zero-port `ipab.mcp` channel
(`context.openChannel("ipab.mcp")`) with no local HTTP listener and no `stdout`
descriptor protocol.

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
      execute: (model) => ({ title: model.title }),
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
      execute: (model) => ({ text: model.text }),
    },
  },
  operators: {
    set_text: {
      description: "Update the note text",
      input: z.object({ text: z.string() }).strict(),
      apply: (_prev, input) => ({ text: input.text }),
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

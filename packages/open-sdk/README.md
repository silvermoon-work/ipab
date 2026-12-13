# @ipab/open-sdk

Layer 2 IPAB Open document domain framework built on `@ipab/app-sdk` (Layer 0)
and `@ipab/mcp-apps-sdk` (Layer 1). Open Editors communicate exclusively over
the zero-port `ipab.mcp` channel (`context.openChannel("ipab.mcp")`) with no
local HTTP listener and no `stdout` descriptor protocol.

## Author model: `Codec + Query + Operator + View`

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

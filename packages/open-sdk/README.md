# @ipab/open-sdk

`0.1.0-rc.0` is published on the `rc` channel. Node >=22.20.0 is required.

Recommended implementation of [Standard Open App v1](../../docs/open-app.md).
The protocol is independent of this SDK. Existing Apps and lower-level
`startOpenApp` remain compatible; opting into `runOpenApp` adds explicit Session
and final-result semantics. Nothing is published or registered automatically.

## Author model: App → Editors → Formats

```ts
import { z } from "zod";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
  runOpenApp,
  readOpenFile,
  supportedTypes,
} from "@ipab/open-sdk";

const model = z.object({ text: z.string() }).strict();
const format = defineFormat({
  model,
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
    return model.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
  },
  save(value, { bundle }) {
    return {
      [bundle.manifest.entry]: new TextEncoder().encode(JSON.stringify(value)),
    };
  },
});
const replace = defineAction({
  kind: "write",
  model,
  input: model,
  output: model,
  run({ model: draft, input }) {
    draft.text = input.text;
    return draft;
  },
});
const editor = defineEditor({
  id: "text",
  model,
  formats: [format],
  actions: { replace },
});
const app = defineOpenApp({ editors: [editor] });

// Explicit trusted build script, not runtime:
// await prepareApp(project, {
//   supportedTypes: (await supportedTypes(app)).map(item => item.type),
// });
// Do not also maintain supportedSchemas paths in ipab.yaml.

const running = await runOpenApp({
  app,
  context: ipab,
  // Default argv parsing accepts exactly one CID, plus runtime --no-open.
  // Alternatively supply bundleCid explicitly when embedding.
  web: (session) => makeYourWebInterface(session),
  mcp: (session) => makeYourOfficialMcpServer(session),
});
const outcome = await running.closed;
// finished / cancelled / closed are distinct; only Finish submits a result.
```

[Open Note](../../bundles/open-note/README.md) supplies the complete runnable
Web/MCP mappings, two exact Note formats, browser bridge and App CAR build. The
SDK does not require a frontend framework. UI and explicitly selected MCP
resources/tools call `session.invoke(name, input, signal?)`; input, output and
model validation and domain behavior are shared. Do not register all Actions by
default or expose arbitrary host/filesystem capabilities.

### Exact types, models and transactions

`defineFormat` takes a **complete Bundle type**, not a Schema fragment,
extension or version guess. The type CID includes its MIME and distinguishes
absent Schema from `true`. `supportedTypes(app)` derives identities and rejects
duplicate matches, including duplicates across Editors. Each Editor's Formats
and Actions must share one model parser, while different Editors can use
different models. A Format without a save function is read-only and writes are
rejected.

Each `createOpenSession` loads fresh model state. Queries run on isolated
copies; mutations run in acceptance order on isolated drafts and commit only
after all runtime validation succeeds. Failure or cancellation leaves the old
model and revision intact. Model getters return copies. `subscribe` notifies
changes; Web can also poll a read Action, as the Note example does. Model
transactions do not roll back external side effects in author code: keep Actions
domain-local.

### Saving and completion

- `checkpoint()` returns `{ bundleCid, revision }` for a consistent ordered
  snapshot. Later accepted edits wait in the same queue and cannot enter that
  snapshot.
- `finish()` stops new writes, drains accepted operations, saves, validates and
  calls the host's explicit `submitBundleResult`. Save/submission failure is
  retryable and does not finish. The runner flushes the reply then closes
  services.
- `cancel()` does not submit a final result. `close()` is a distinct abandoned
  Session outcome, not Finish. Both release service resources.
- The original Bundle CID stays fixed. Untouched or reverted models return it.
  Saved patches preserve all unedited files and metadata; output retains the
  opened exact type and must validate. No implicit upgrade or cross-format
  conversion is provided. Selecting another save format is explicitly rejected.
  Save/load roundtrip validation protects the complete current model; authors
  must preserve any entry information their own loader/parser intentionally
  omits.

`OpenStorage` is injectable for embedding/testing. Its lazy Bundle reader avoids
loading all file bytes; `save` derives from the input, `checkpoint` establishes
retention, and `submit` hands a valid Bundle to the host. A custom adapter must
implement and document retention before returning success. The standard
`createHostStorage` uses narrow context IPC, not ambient Store configuration.

**Retention:** Checkpoints are protected by the running execution owner only.
Finish hands the final result to enabled history before releasing that owner.
History disabled means no permanent final protection. Cancel/Close release
Checkpoint ownership; independent `ipab pin CID` survives cleanup. Pin a
Checkpoint before process exit if it must remain available. No Name update,
publication or GC is automatic. A CID alone is not proof of durable retention.

## Web/MCP discovery and security

The default runner starts the requested Web and official MCP interfaces over one
Session. At least one must be explicitly supplied. Single-interface Apps are
allowed; Note starts both. MCP factories return a fresh server per stateless
request, never a fresh business model. Request JSON is bounded to 1 MiB and at
most 32 requests are active. Official Streamable HTTP clients receive POST/SSE
replies; GET/DELETE are not a persistent event stream.

Only after all requested listeners are ready does stdout receive one Descriptor:

```json
{
  "version": 1,
  "appCid": "<exact App CID>",
  "bundleCid": "<exact input Bundle CID>",
  "interfaces": {
    "web": { "url": "http://127.0.0.1:23456/" },
    "mcp": {
      "transport": "streamable-http",
      "url": "http://127.0.0.1:12345/mcp"
    }
  }
}
```

`@ipab/bundle/open` owns independent `OpenDescriptor` / `parseOpenDescriptor`.
The Descriptor is temporary access information, not a result or persistence
receipt. Printing a CID is never final-result submission. `onDescriptor` lets an
embedding host consume discovery without stdout; diagnostics default to stderr.

Both listeners bind loopback/random ports. Web reuses `@ipab/web-app-sdk`'s
opaque iframe, explicit typed handlers and Host/Origin checks; MCP validates
Host and Origin too. No environment, identity, Store settings or generic host
tools are exported. Local clients share the user's trust boundary; trusted Node
Apps are **not sandboxed**, and this is not remote authentication.

SIGINT/SIGTERM and optional runtime cancellation close the Session without a
successful result. Closing a tab leaves MCP alive. A forced kill can lose memory
changes. Browser auto-launch is a runtime option (`openBrowser:false` or
`--no-open`); listener readiness does not mean browser hydration.

## Validation and compatibility

```sh
pnpm exec turbo run build typecheck test --filter=@ipab/open-note --filter=@ipab/open-sdk
pnpm --filter @ipab/open-sdk test-coverage
pnpm --filter @ipab/open-note test-coverage
pnpm check
```

Unit/mock tests exercise dispatch, isolation, snapshots, rollback and retry;
real HTTP, App CAR, host submission and signal tests are `release-e2e`. Existing
strict TypeScript, type-aware lint, root checks and four 90% coverage gates are
unchanged. These packages remain private, not npm delivery opt-ins. The official
MCP/Zod catalog dependencies are unchanged. Minimum Node is 22.20.0; development
uses the root-pinned toolchain.

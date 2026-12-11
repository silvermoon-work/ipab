# Open Note: single-track MCP App Open editor

Private usable example, not an npm release. One declarative Open editor supports
two **exact** Bundle types: v1 `{title,text}` and v2
`{version:2,title,body:{text}}`. Both load into the same validated
`{title,text}` model and use the same `read_entry` / `update_note` Actions. Type
matching is by complete type CID, never MIME or structural guesswork. There is
no migration: saving a v1 input writes v1, and saving v2 writes v2.

Formats read only the entry with a 1 MiB UTF-8 limit and validate its shape. The
SDK bounds and validates control files. Save returns only the replacement entry;
the session retains every other original file, including the manifest, exact
type, and `companion.txt`. Inputs are immutable. Checkpoints and finish produce
new ordinary Content Bundles, not an `output/` wrapper and not edits to the
original CID.

## Single-track MCP App architecture

Open Note runs purely on the single-track `@ipab/open-sdk` and
`@ipab/open-sdk/mcp-apps` stack over the zero-port `openChannel("ipab.mcp")`
channel (no loopback HTTP `/mcp` server, no `OpenDescriptor` on stdout, and no
separate `@ipab/web-app-sdk` Web UI).

- **MCP Server**: `runMcpApp({ app: noteApp, mcpApp: noteMcpApp })` resolves the
  Layer 0 `IpabAppContext` (`globalThis.ipab`), opens `ipab.mcp`, and serves
  both model/app tools and the interactive `ui://ipab-open-note/editor` view
  from `resources/mcp/editor.html`.
- **MCP App View**: `src/mcp-view.ts` connects via `connectMcpAppView` and
  subscribes to live session updates via `subscribeOpenSessionUpdates` from
  `@ipab/open-sdk/mcp-apps/view`, invokes session tools directly by name (no
  `toolMap`), renders Markdown blocks with focus-context resonance, preserves
  dirty local drafts on remote updates, conditionally renders a **Save** button
  for writable Swarm URI targets, and displays an inline CAS conflict banner
  with overwrite (`expectCid: remoteCid`) or dismiss actions.

## Build

From the repository root with the specified Node/pnpm and installed
dependencies:

```sh
pnpm --filter @ipab/open-note build
```

The build imports the **pure** declarative App definition, derives supported
exact types with `supportedTypes`, and passes them to `prepareApp`. There is no
second schema path list in `ipab.yaml`. Trusted prebuild bundles the Node entry
(`app.cjs`) and the self-contained offline inline MCP App view
(`mcp/editor.html`). Outputs are `dist/app.car`, `dist/app.source.car`,
`dist/note.car` and `dist/note-v2.car` in this directory. Build does not
register, publish, pin, or import into your Store.

## MCP interface

MCP exposes the interactive editor view (`ui://ipab-open-note/editor`), the
shared model as the `entry` resource, and fixed input Bundle metadata as
`metadata`, plus these explicit tools:

| Tool            | Visibility     | Input                                   | Effect                                                                     |
| --------------- | -------------- | --------------------------------------- | -------------------------------------------------------------------------- |
| `show_note`     | `model`, `app` | `{}`                                    | Open the interactive editor view and return a plain-text summary           |
| `read_entry`    | `model`, `app` | `{}`                                    | Read current `{title,text}`                                                |
| `update_note`   | `model`, `app` | `{title,text,expectedRevision?,force?}` | Validate and replace shared model with optimistic concurrency check        |
| `save`          | `model`, `app` | `{expectCid?}`                          | Opt-in (writable URI target only): CAS write-back to opened URI, stay open |
| `session_state` | `app`          | `{}`                                    | Read current session snapshot, revision, target info, and bundle metadata  |
| `checkpoint`    | `model`, `app` | `{}`                                    | Persist immutable snapshot Bundle CID, keep session open                   |
| `finish`        | `model`, `app` | `{}`                                    | Persist final result Bundle CID, submit, and close session                 |
| `cancel`        | `model`, `app` | `{}`                                    | End session without submitting a final result                              |

No arbitrary path, CID, Store, or secret is exposed.

## Shared routing (separate explicit action)

`register` and `open` require a selected Swarm and never use local associations.
Inspect either note to obtain its exact type CID, then explicitly register both
formats if desired:

```powershell
ipab register set TYPE_CID APP_CID --swarm URL_OR_ALIAS
ipab open CONTENT_CID --swarm URL_OR_ALIAS
```

Registration writes shared Names. Custom registration argv is **not supported**;
Open passes only the content CID.

## Validation and boundaries

```sh
pnpm --filter @ipab/open-note build
pnpm --filter @ipab/open-note typecheck
pnpm --filter @ipab/open-note test-ci
pnpm --filter @ipab/open-note test
```

Unit/mock tests exercise exact dual-format loading, bounded reads, invalid data,
cancellation, entry-only saves, shared Actions, optimistic concurrency
conflicts, MCP App View rendering/interaction, and `runMcpApp` over
`openChannel("ipab.mcp")`. Release E2E tests verify the built App CAR and note
CARs over real `child.js` + `ContextServer` IPC and `openChannel("ipab.mcp")`.

See [Open SDK](../../packages/open-sdk/README.md) for the declarative API and
result lifecycle.

# Open Note: minimal single-track MCP App Open editor

Private usable example, not an npm release. One declarative Open editor supports
two **exact** Bundle types: v1 `{title,text}` and v2
`{version:2,title,body:{text}}`. Both load into the same validated
`{title,text}` model and share the same `show_note` / `read_entry` Queries and
`update_note` Operator. Type matching is by complete type CID, never MIME or
structural guesswork. There is no migration: saving a v1 input writes v1, and
saving v2 writes v2.

Codecs read only the entry with a 1 MiB UTF-8 limit and validate its shape. The
SDK bounds and validates control files. Save returns only the replacement entry;
the session retains every other original file, including the manifest, exact
type, and `companion.txt`. Inputs are immutable. `save` produces new ordinary
Content Bundles (Checkpoints), and `close` submits the last confirmed Checkpoint
CID (`confirmedCid`, or `inputCid` if never saved)—never unsaved dirty edits.

## Minimal Editor architecture (`Codec + Query + Operator + View`)

Open Note runs on the minimal `@ipab/open-sdk/editor` and
`@ipab/open-sdk/editor/view` stack over the zero-port `openChannel("ipab.mcp")`
channel (no loopback HTTP `/mcp` server, no `OpenDescriptor` on stdout, and no
lifecycle boilerplate):

- **Server**: `src/app.ts` declares
  `noteEditor = defineEditor<NoteModel>({ name, version, model, codecs: [noteV1, noteV2], queries: { show_note, read_entry }, operators: { update_note }, views: [{ resourceUri, name, description, entry }] })`.
  `src/main.ts` starts it in one line:
  `await runEditor({ editor: noteEditor })`.
- **View**: `src/mcp-view.ts` boots via `bootEditorView` from
  `@ipab/open-sdk/editor/view` and mounts `EditorViewMount<NoteModel>`,
  displaying `meta.revision`, `meta.dirty`, `meta.confirmedCid`, and
  `meta.target`, rendering Markdown blocks, preserving dirty local drafts on
  remote updates, automatically synchronizing edits to the in-memory session
  without persisting them, and providing a single **Save** button with inline
  CAS conflict resolution (`runtime.save({ expectCid: remoteCid })`), and
  surfacing `meta.pendingDraft` restore/discard banners when a local Hot Exit
  draft exists. Save waits for pending edits before confirming a Checkpoint;
  typing does not require an Apply action. Synchronization errors retain the
  local draft and appear in the status message. Browser Host Close Session waits
  for pending View tool calls before deciding whether to show the
  unsaved-changes dialog.

## Build

From the repository root with the specified Node/pnpm and installed
dependencies:

```sh
pnpm --filter @ipab/open-note build
```

The build imports the **pure** declarative `noteEditor` definition, derives
supported exact types with `supportedTypes(noteEditor)`, and passes them to
`prepareApp`. There is no second schema path list in `ipab.yaml`. Trusted
prebuild bundles the Node entry (`app.cjs`) and the self-contained offline
inline MCP App view (`mcp/editor.html`). Outputs are `dist/app.car`,
`dist/app.source.car`, `dist/note.car` and `dist/note-v2.car` in this directory.
Build does not register, publish, pin, or import into your Store.

## MCP interface

`runEditor` automatically registers the declared view
(`ui://ipab-open-note/editor`), queries, operators (when writable), and built-in
session lifecycle tools:

| Tool            | Visibility     | Input          | Effect                                                                                 |
| --------------- | -------------- | -------------- | -------------------------------------------------------------------------------------- |
| `show_note`     | `model`, `app` | `{}`           | Open the interactive editor view and return a plain-text summary with blocks           |
| `read_entry`    | `model`, `app` | `{}`           | Read current `{title,text}`                                                            |
| `update_note`   | `model`, `app` | `{title,text}` | Writable only: validate and update shared model in memory                              |
| `session_state` | `app`          | `{}`           | Read `{ model, meta }` (`revision`, `confirmedCid`, `dirty`, `target`, `pendingDraft`) |
| `save`          | `model`, `app` | `{expectCid?}` | Writable only: persist Checkpoint CID (CAS write-back to writable target URI)          |
| `close`         | `app`          | `{}`           | Gracefully close session and submit `confirmedCid` (or `inputCid` if never saved)      |
| `restore_draft` | `app`          | `{}`           | Conditional (when `pendingDraft` exists & writable): load local draft into memory      |
| `discard_draft` | `app`          | `{}`           | Conditional (when `pendingDraft` exists): discard pending local draft                  |

No arbitrary path, CID, Store, or secret is exposed.

## Shared routing (separate explicit action)

`register` and `open` require a selected Swarm and never use local associations.
Inspect either note to obtain its exact type CID, then explicitly register both
formats if desired:

```powershell
ipab binding set TYPE_CID APP_CID --swarm URL_OR_ALIAS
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

Unit/mock tests exercise exact dual-format codecs, bounded reads, invalid data,
cancellation, entry-only saves, queries & operators, `save` Checkpoint & CAS
conflict handling, `pendingDraft` recovery, `bootEditorView` UI rendering, and
`runEditor` over `openChannel("ipab.mcp")`. Release E2E tests verify the built
App CAR and note CARs over real `child.js` + `ContextServer` IPC and
`openChannel("ipab.mcp")`.

See [Open SDK](../../packages/open-sdk/README.md) for the declarative API and
result lifecycle.

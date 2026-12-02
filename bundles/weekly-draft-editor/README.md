# Weekly Draft Editor

Private Open App Bundle for one portable contribution draft. Web and MCP edit
the same validated model; nothing contacts Weekly, uploads files, or publishes.
The body is **plain text**, not a claim of Weekly Markdown support.

## Build and open

From the repository root, using the pinned Node and pnpm:

```powershell
pnpm install
pnpm exec turbo run build --filter=@ipab/weekly-draft-editor
```

Import the generated CARs, then run with the App CID and content CID:

```powershell
$app = (node apps\cli\dist\main.js --json bundle import .\bundles\weekly-draft-editor\dist\app.car | ConvertFrom-Json).cid
$draft = (node apps\cli\dist\main.js --json bundle import .\bundles\weekly-draft-editor\dist\draft.car | ConvertFrom-Json).cid
node apps\cli\dist\main.js exec $app $draft
```

The browser opens a writing workspace. Apply changes shares edits with MCP; Save
snapshot returns a new content CID. Pin that CID while the app is running if it
must survive cancellation or history deletion. Finish returns the final Bundle
through execution history when enabled; closing a tab does not finish the MCP
session. Trusted Node app, loopback only, **not a sandbox**.

Outputs are `dist/app.car`, `dist/app.source.car`, and a blank `dist/draft.car`.
Build does not import, pin, register, or publish. Register the content's exact
type CID to the App CID in a selected Swarm to use `ipab open`.

## Format and authoring

The manifest selects `draft.json`. The complete type comes from
`schemas/contribution.json`; build generates the sample's pure type from it.
Required fields are `kind: "weekly-contribution"`, `version: 1`, `title`,
`body`. Optional fields: ordered `authors`, HTTP(S) `externalLink`,
`attachments`. Empty title/body can be saved but fail submission checks. Authors
omitted means unspecified/preserve existing; `[]` means explicitly clear, never
inferred.

Existing attachments must use safe unique `assets/` paths and unique IDs, with
`mediaType` PNG/JPEG/WebP/MP4. The loader checks existence and file signatures
(not full media decoding), with a 16 MiB per-file read budget. Attachment
references are read-only in this first editor; add files using author tooling
and rebuild the Bundle. The UI lists their descriptions, not an inline media
player. Untouched files retain their original links on save.

## Agent interface

Use the Streamable HTTP MCP URL from stdout's Open Descriptor.

- `read_draft`: returns `{draft,hash}` from one snapshot.
- `update_draft`: `{expectedModelHash,draft}`; queued hash checks reject stale
  writes. Web uses these same actions.
- `validate_submission`: errors, warnings, Unicode character counts.
- `prepare_contribution`: working-copy fields and attachment list, no network.
- `checkpoint`, `finish`, `cancel`: standard Open App lifecycle.

For actual supply: checkpoint, independently retain, read that **exact saved
CID**, confirm destination/attribution, then use an outer Agent's Weekly MCP
connection. Read the latest remote revision before `save_content`; attachments
require separate authorization/export/upload. This App neither possesses nor
proxies the host Agent's Weekly connection. Dropping a link locally does not
establish how Weekly clears an existing remote link.

## Validation

```powershell
pnpm --filter @ipab/weekly-draft-editor typecheck
pnpm --filter @ipab/weekly-draft-editor test
pnpm check
```

See [Open App](../../docs/open-app.md) for immutable inputs, exact-type routing,
snapshot retention and completion semantics.

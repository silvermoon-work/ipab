# Office Opener

A private Node App Bundle that opens an Office document with the operating
system's default application. It supports six **exact Bundle types** from
[`src/formats.json`](src/formats.json): docx, xlsx, pptx, doc, xls and ppt. Each
type contains only `contentType`, without a Schema. The same definitions
generate the App's support declaration and validate runtime input.

The App accepts one exact content Bundle CID, streams its entry bytes into a new
local copy under `~/.ipab/office-documents/document-*/document.<extension>`,
prints the absolute path and asks Windows (`Start-Process`), macOS (`open`) or
Linux (`xdg-open`) to open it. Filenames are generated from the verified type,
not the untrusted entry's extension. Each invocation gets its own copy so it
does not overwrite previous edits. Bundle resource files are not exported.

**This is an external-app launcher, not an editable Open SDK session.** It does
not parse Office files, wait for the user to finish editing, checkpoint, return
edited content or publish anything. Successful handoff does not prove that the
external application rendered the document. Local copies remain after exit,
including on launch failure; remove them manually when no longer needed. Failed
exports remove only their own incomplete directory.

An application association must already exist on each device. Office, WPS,
LibreOffice or another suitable application can be the default; this Bundle does
not install applications or change file associations. Only open trusted
documents: an external application can process active content and IPAB is not a
sandbox.

## Build and validate

From the repository root:

```sh
pnpm exec turbo run build typecheck test --filter=@ipab/office-opener
pnpm --filter @ipab/office-opener test-coverage
pnpm check
```

Build writes `dist/app.car` and a source CAR without importing into the device
Store or publishing to a Swarm.

## Publish and register explicitly

```sh
ipab --json --swarm DAMoE fs set apps/office-opener --source bundles/office-opener/dist/app.car
ipab --swarm DAMoE register set TYPE_CID ipab:///apps/office-opener
ipab --swarm DAMoE register list
ipab --swarm DAMoE open CONTENT_CID
```

Repeat `register set` for the six exact type CIDs computed from the format
definitions. Existing associations must be reviewed before explicitly replacing
them; rebuilding or updating the App Name does not update registry CIDs. For raw
Office files, create a Content Bundle with a manifest whose `entry` points to
the file and whose `type` points to the appropriate complete type definition. An
arbitrary Office MIME type plus an extra `schema` field is a different type and
is deliberately not registered.

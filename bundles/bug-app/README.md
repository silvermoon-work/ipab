# Bug desk / IPAB Bug v1

A private, editable Open App for portable Bug reports. The exact complete type
is defined in [schemas/bug.json](schemas/bug.json). No npm publication,
automatic Swarm writes, external media hosting or issue-tracker integration is
involved.

## Contract

The manifest points to a JSON entry and the complete pure type definition:

```yaml
title: Draft disappears when switching products
entry: bug.json
type: bug-type.json
```

The entry has required `version: 1`, `title`, ordered `reproSteps` (1–24),
`expected` and `actual`. Each step/result is `{text, media: []}`. Text is plain
UTF-8, not HTML or executable Markdown. Optional metadata:

- `product: {name, version?}`: the affected product, not the reporting app.
- `priority`: P0 immediate, P1 next, P2 planned, P3 backlog, P4 optional.
  Priority represents scheduling, not impact; absence means not triaged.
- `severity`: blocker (cannot proceed), critical (severe impact), major (core
  function broken), minor (limited impact), trivial (cosmetic). Absence means
  not assessed; no automatic priority/severity conversion.
- `environment`: OS, browser, device, configuration and other reproduction
  context.

Each section can reference up to 8 media files:

```json
{
  "text": "The submit button has disappeared.",
  "media": [
    {
      "path": "media/after-submit.png",
      "contentType": "image/png",
      "alt": "The report form after submit, with no action buttons",
      "caption": "Actual result after the second reproduction step"
    },
    {
      "path": "media/reproduction.webm",
      "contentType": "video/webm",
      "alt": "Recording of the complete reproduction sequence"
    }
  ]
}
```

Paths are flat, safe Bundle-local files under `media/`; external URLs, SVG,
scripts, absolute paths and traversal are not supported. Supported declarations:
PNG, JPEG, GIF, WebP, MP4, WebM. `alt` is required; `caption` is optional. Video
codec availability depends on the browser. Declarations do not prove file
encoding; decode failures are visible in the UI. Reusing the same path requires
the same content type. Unknown entry fields are rejected, not silently dropped.
The type validates entry structure; the App additionally checks referenced
files, nonempty media, aggregate sizes and content-type consistency.

App budgets: compact encoded entry at most 24 KiB; original entry bytes also at
most 24 KiB; unique media at most 32 MiB total. Media stays in separate UnixFS
files, never embedded as base64 in the Bug JSON. Transfer uses bounded 24 KiB
chunks within the existing 64 KiB browser bridge. Local browser Blob URLs enable
image/video playback without granting remote network access. Playback is loaded
on demand, has no autoplay and reports unsupported formats. Uploaded file names
become editable accessible descriptions; stored paths use SHA-256 names.

## Use in a Swarm

After explicit publication and registration (below), with the target Swarm
selected:

```sh
ipab templates render bug "Draft disappears" ./my-bug
ipab bundle build ./my-bug
ipab open CONTENT_CID
```

The form edits title, product/version, priority, severity, environment, ordered
steps and expected/actual results. Each section supports attaching and removing
images/videos and editing descriptions/captions. Apply changes shares the draft
within this App session. Save checkpoint saves a new immutable Bundle and shows
its CID. Save and finish submits the final Bundle and closes the service. Saving
applies the current text draft first. Stale multi-tab writes are rejected;
Reload report explicitly discards local changes after confirmation.

No automatic publication or Name update occurs. A checkpoint is retained only
while the execution lives; explicitly `ipab pin CID` before closing if needed.
Finish retention follows enabled execution history. Cancel, closing a tab and
terminating the process are not Finish. Input Bundles remain unchanged;
unmodified resources/metadata retain their original links. Removed media can
remain as unreferenced files because the Open SDK patch API preserves other
files. Do not treat removal from a report as erasure of published historical
evidence.

## Build and explicit delivery

```sh
pnpm exec turbo run build --filter=@ipab/bug-app
pnpm --filter @ipab/bug-app typecheck
pnpm --filter @ipab/bug-app test-ci
pnpm check
```

Build creates `dist/app.car`, `dist/app.source.car`, `dist/bug-example.car`,
`dist/bug-template.car` and `dist/bug-contract.car`, without importing into the
device Store. The template and example get the authoritative type directly from
the App schema, not a parallel hand-maintained definition. The template uses the
standard exact Template type. App support is generated from its Format.

Authorized operators can explicitly publish and register:

```sh
ipab --swarm DAMoE fs set apps/bug --source ./bundles/bug-app/dist/app.car
ipab --swarm DAMoE publish types/bug ./bundles/bug-app/dist/bug-contract.car
ipab --swarm DAMoE publish ipab/template/bug ./bundles/bug-app/dist/bug-template.car
ipab --swarm DAMoE publish examples/bug ./bundles/bug-app/dist/bug-example.car
ipab register set BUG_TYPE_CID APP_CID --swarm DAMoE
```

Use the Swarm's configured template prefix if it differs from `ipab/template`.
Inspect the example to get its exact Bug type CID; the `types/bug` content CID
identifies the documentation Bundle, **not** the Bug type itself. Occupied Names
require inspecting the current target and explicit `--expect OLD_TARGET_CID`; do
not blindly overwrite existing content.

The App deliberately exposes one Web interface, no generic filesystem/CID proxy
or MCP server. Agents can author the documented Bundle directly. It uses the
standard Open SDK final-Bundle protocol and loopback opaque-frame browser
bridge. Trusted Node execution is not a sandbox.

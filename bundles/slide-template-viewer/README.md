# Slide Template Viewer App

Private read-only IPAB App Bundle for inspecting `slide-template` v1 Bundles
defined by `@ipab/slides-spec`.

It displays template metadata, Agent selection guidance (`whenToUse`), a live
16:9 reveal.js-styled preview of the template's `example` payload with Light and
Dark theme switching, the JSON Schema and example payload, an interactive
client-side JSON payload validator, and the template's implementation source.

## Build and use

From the repository root, using the configured Node and pnpm versions:

```powershell
pnpm exec turbo run build --filter=@ipab/slide-template-viewer
node apps\cli\dist\main.js bundle import bundles\slide-template-viewer\dist\app.car
node apps\cli\dist\main.js exec <viewer-app-cid> <template-cid-or-folder> --no-open
```

The App accepts one `slide-template` Bundle CID or local folder (`--folder PATH`
is also supported). Folder mode uses the standard Bundle Viewer live preview;
CID mode is immutable.

## Limits

- `implementation.entry` is bounded to 2 MiB of valid UTF-8.
- Each stylesheet in `implementation.styles` is bounded to 512 KiB of valid
  UTF-8.

## Validation

```powershell
pnpm --filter @ipab/slide-template-viewer typecheck
pnpm --filter @ipab/slide-template-viewer test-ci
pnpm --filter @ipab/slide-template-viewer test-coverage
```

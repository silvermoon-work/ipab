# `@ipab/slides-app`

Open App Bundle for presenting and collaboratively editing self-contained IPAB
slide-deck Bundles (`slideDeckType`) with `reveal.js` and MCP.

## Features

- **Format (`slideDeckFormat`)**: Loads `deck.yaml` and mounted templates under
  `templates/<alias>/template.yaml`, validates slide data against each
  template's JSON Schema, and writes updated `deck.yaml` back while preserving
  mounted templates and assets.
- **Shared Actions**: `readDeck`, `renderDeck`, `listTemplates`,
  `updateDeckMeta`, `upsertSlide`, `deleteSlide`, `reorderSlides`.
- **MCP Interface**: Exposes `read_deck`, `list_templates`, `update_deck_meta`,
  `upsert_slide`, `delete_slide`, `reorder_slides`, `checkpoint_deck`, and
  `finish_deck`.
- **Web Interface**: Bundled offline `reveal.js` presentation viewer with Notes
  plugin, live polling sync on revision changes, inline data-URI asset
  resolution, standalone HTML export, checkpoint, and finish controls.

## Scripts

- `pnpm build` — Build frontend and server bundle, run `prepareApp` with derived
  `supportedTypes`, and package `dist/app.car`.
- `pnpm typecheck` — Run strict TypeScript checking.
- `pnpm test` / `pnpm test-ci` / `pnpm test-coverage` — Run Vitest test suites.

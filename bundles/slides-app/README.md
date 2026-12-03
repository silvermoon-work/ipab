# `@ipab/slides-app`

Open App Bundle for presenting and collaboratively editing self-contained IPAB
slide-deck Bundles (`slideDeckType`) with `reveal.js` and MCP.

## Features

- **Format (`slideDeckFormat`)**: Loads `deck.yaml` (`version: 2` with
  `sections` and optional deck/section/slide `plan` notes) and mounted templates
  under `templates/<alias>/template.yaml`, validates slide data against each
  template's JSON Schema, and writes updated `deck.yaml` back while preserving
  mounted templates and assets.
- **Shared Actions**: `readDeck`, `renderDeck`, `listTemplates`,
  `updateDeckMeta`, `upsertSection`, `deleteSection`, `reorderSections`,
  `upsertSlide`, `deleteSlide`, `reorderSlides`.
- **MCP Interface**: Exposes `read_deck`, `list_templates`, `update_deck_meta`,
  `upsert_section`, `delete_section`, `reorder_sections`, `upsert_slide`,
  `delete_slide`, `reorder_slides`, `checkpoint_deck`, and `finish_deck`.
- **Web Interface**: Bundled offline `reveal.js` presentation viewer with
  section-aware HUD, read-only collapsible Plan & Outline drawer, Notes plugin,
  0-slide outline support, live polling sync on revision changes, inline
  data-URI asset resolution, standalone HTML export (excluding authoring `plan`
  notes), checkpoint, and finish controls.

## Scripts

- `pnpm build` — Build frontend and server bundle, run `prepareApp` with derived
  `supportedTypes`, and package `dist/app.car`.
- `pnpm typecheck` — Run strict TypeScript checking.
- `pnpm test` / `pnpm test-ci` / `pnpm test-coverage` — Run Vitest test suites.

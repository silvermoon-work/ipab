# @ipab/bundle-preview-ui

Framework-agnostic Web Component (`<ipab-bundle-snapshots>`) and optional React
wrapper (`<BundleSnapshotsView />`) for rendering IPAB Bundle preview snapshots
and fallback thumbnails.

## Highlights

- **Zero runtime dependencies**: core entry `@ipab/bundle-preview-ui` uses
  standard Custom Elements and Shadow DOM.
- **Strict `<img>`-only rendering**: all raster images and Safe Static SVGs
  render exclusively via `<img loading="lazy" decoding="async">`. No inline SVG
  DOM, `innerHTML`, `<object>`, `<embed>`, or `<iframe>` is ever created.
- **Three display modes**: `gallery` (interactive pager + tabs/select + keyboard
  navigation), `single` (single snapshot embed with configurable
  `missingPolicy`), and `strip` (horizontal scrollable filmstrip).
- **Host-agnostic theming**: styled via CSS custom properties
  (`--ipab-snapshot-bg`, `--ipab-snapshot-surface`, `--ipab-snapshot-border`,
  `--ipab-snapshot-fg`, `--ipab-snapshot-muted`, `--ipab-snapshot-accent`,
  `--ipab-snapshot-radius`, `--ipab-snapshot-svg-bg`).

## Usage

### Web Component

```ts
import { registerBundleSnapshotsElement } from "@ipab/bundle-preview-ui";

registerBundleSnapshotsElement();

const el = document.createElement("ipab-bundle-snapshots");
el.mode = "gallery";
el.snapshots = [
  {
    id: "state-order",
    title: "Order State Machine",
    src: "/ui/preview/snapshot/bafy.../state-order",
    mimeType: "image/svg+xml",
    width: 1200,
    height: 800,
  },
];
```

### React Wrapper

```tsx
import { BundleSnapshotsView } from "@ipab/bundle-preview-ui/react";

<BundleSnapshotsView
  mode="gallery"
  snapshots={snapshots}
  thumbnail={thumbnail}
  onSelect={(snapshotId) => console.log(snapshotId)}
/>;
```

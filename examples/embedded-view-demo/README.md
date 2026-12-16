# Embedded View Showcase Demo & Craft Migration Guide

This self-contained demo runs a real zero-port IPAB MCP App inside the Daemon
Browser Host to showcase sandboxed `srcdoc` embedded views
(`ipab.embedded-view/v1`).

## Prerequisites

Build the workspace once from the repository root:

```bash
pnpm build
```

## Running the Demo

```bash
node examples/embedded-view-demo/run-demo.mjs
```

Options:

- `--no-browser` — print the live Web UI URL without automatically opening a
  browser tab.
- `--port <port>` — bind the isolated Daemon Browser Host to a specific loopback
  port (default: automatic ephemeral port).

Press `Ctrl+C` to stop the session, shut down the isolated Daemon, and remove
the temporary state directory.

## User Acceptance Walkthrough

Once the Web UI opens in your browser, verify each scenario below:

1. **Host Capability Detection**
   - Confirm the sidebar badge displays `embeddedViews: supported`.
2. **Level 0 — Vision (`viewer.html`, `mode: "html"`)**
   - Inspect the rendered cards and confirm the iframe's own `body` background
     does not leak into the container sidebar.
   - Click **Sample** / **Content** in the top bar and confirm `renders`
     increments while `boot` stays identical (zero iframe reload hot-update).
   - Click **Run Sandbox & CSP Self-Test** inside the iframe and confirm both
     checks report blocked:
     - `window.parent.document` → blocked by opaque sandbox (`SecurityError`).
     - `fetch('https://example.com')` → blocked by child CSP
       (`connect-src 'none'`).
3. **Level 1 — Architecture (`viewer.mjs`, `mode: "module"`)**
   - Select **Level 1 — Architecture (ESM)** in the sidebar.
   - Confirm the viewer boots via native `<script type="module">` with top-level
     `await` (`bootTimestamp` is populated asynchronously).
   - Type a filter query and increment **Local State Counter**.
   - Toggle **Content** / **Sample** in the top bar and confirm `renderCount`
     increments while `bootTimestamp`, filter text, and counter state remain
     intact (zero reload hot-update).
4. **Level 2 — Broken Viewer (`broken.mjs`, `mode: "module"`)**
   - Select **Level 2 — Broken Viewer**.
   - Confirm the status strip shows a clear isolated error message for the
     top-level `await` crash while the sidebar, mode toggle, and switching back
     to Level 0 / Level 1 remain completely responsive.
5. **Cache & Rapid-Switch Race Guard**
   - Switch back to Level 0 and Level 1 and observe `cache: HIT` in **Host
     Telemetry**.
   - Click **Rapid-Switch Stress Test (0→1→2→0)** and confirm the final mounted
     view settles cleanly on Level 0 with monotonic `mountSeq`.
6. **Security Self-Test Panel**
   - Click **Test Unauthorized CID** → calls `ipab_embedded_view_load` with a
     real CID imported into the local Store that is **not** in
     `createEmbeddedViewRegistry()` → returns `DENIED`.
   - Click **Test Path Traversal** → probes `../secret.txt` and
     `%2e%2e%2fsecret.txt` → both return `DENIED`.

---

## Craft Migration Guide (`bundles/craft-app`)

This section outlines how `bundles/craft-app` migrates from legacy
`@ipab/web-app-sdk` (`createViewer({ React })` + dynamic HTTP ESM routes) to
zero-port MCP Apps embedded views (`@ipab/mcp-apps-sdk` / `@ipab/open-sdk`).

> **Minimum Package Versions**: Exact semver minimums for `@ipab/mcp-apps-sdk`,
> `@ipab/open-sdk`, and `@ipab/cli` will be filled upon release.

### 1. App Server Side (`@ipab/open-sdk/mcp-apps` or `@ipab/mcp-apps-sdk`)

Replace custom viewer HTTP endpoints with a session-scoped whitelist registry
and the built-in app-only tool:

```ts
import {
  createEmbeddedViewRegistry,
  createEmbeddedViewTool,
  defineMcpApp,
} from "@ipab/open-sdk/mcp-apps";

// 1. Maintain an explicit (cid, entry, mode?) whitelist for the active session.
const viewerRegistry = createEmbeddedViewRegistry({
  initialEntries: craftLevels.map((level) => ({
    cid: level.viewerCid,
    entry: level.viewerEntry, // e.g. "viewer.mjs" or "index.html"
    mode: level.viewerMode, // optional; defaults to "module" for .mjs/.js
  })),
});

// 2. Expose the app-only loader tool (visibility: ["app"], readOnlyHint: true).
const embeddedViewTool = createEmbeddedViewTool({
  context: appContext,
  registry: viewerRegistry,
});

// 3. Register alongside Craft's existing MCP App tools.
const mcpApp = defineMcpApp({
  serverInfo: { name: "craft-app", version: "1.0.0" },
  views: [craftMainView],
  tools: [...craftTools, embeddedViewTool],
});

// 4. Revoke the registry when the session ends.
onSessionDispose(() => viewerRegistry.revoke());
```

### 2. Container View Side (`@ipab/open-sdk/mcp-apps/view` or `@ipab/mcp-apps-sdk/view`)

Replace `import()` / `createViewer({ React })` dynamic script mounting with
`createEmbeddedViewHost`:

```ts
import {
  connectMcpAppView,
  createEmbeddedViewHost,
  detectEmbeddedViewSupport,
} from "@ipab/open-sdk/mcp-apps/view";

const client = await connectMcpAppView({
  appInfo: { name: "craft-ui", version: "1.0.0" },
});

const support = detectEmbeddedViewSupport(client.hostCapabilities);
const host = createEmbeddedViewHost({
  client,
  container: previewContainerEl,
  onStateChange(state) {
    // Update Craft loading / error / cache indicators locally.
  },
});

// Mount or switch levels (lazy-loaded, LRU cached, mountSeq race-safe):
await host.mount({
  cid: level.viewerCid,
  entry: level.viewerEntry,
  payload: { mode: "content", artifact },
});

// Hot-update same viewer without reloading the iframe:
host.update({ mode: "sample", artifact });
```

### 3. Viewer Bundle Authoring

- **HTML Viewers (`mode: "html"`)**: Use `connectEmbeddedView({ onRender })`
  from `@ipab/mcp-apps-sdk/view` (or the `ipab.embedded-view/v1` `postMessage`
  contract) to receive `render` payloads and report `ready` / `resize` /
  `error`.
- **Standalone ESM Viewers (`mode: "module"`)**: Register via
  `window.ipabEmbeddedView.connect(({ container, payload, reportHeight }) => ...)`
  in a single self-contained `.mjs` file. Native top-level `await` works out of
  the box inside the sandboxed `srcdoc` iframe with zero CSP relaxation.

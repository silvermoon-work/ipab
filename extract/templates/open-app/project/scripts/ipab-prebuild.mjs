import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";

const output = process.env.IPAB_BUILD_DIR;
if (!output) {
  throw new Error(
    "Run the project prepare-app script to provide IPAB_BUILD_DIR.",
  );
}

await build({
  entryPoints: ["src/server/main.ts"],
  outfile: join(output, "app.cjs"),
  platform: "node",
  format: "cjs",
  target: "node22.20",
  bundle: true,
});

const viewBuild = await build({
  entryPoints: ["src/web/main.ts"],
  platform: "browser",
  format: "iife",
  target: "es2022",
  bundle: true,
  write: false,
});

const rawScript = viewBuild.outputFiles[0]?.text ?? "";
const safeScript = rawScript.replace(/<\/script/gi, "<\\/script");

const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Open App Editor</title>
    <style>
      :root {
        color-scheme: light dark;
        --bg: #ffffff;
        --fg: #1f2328;
        --muted: #59636e;
        --border: #d0d7de;
        --accent: #0969da;
        --surface: #f6f8fa;
      }
      :root[data-theme="dark"] {
        --bg: #0d1117;
        --fg: #e6edf3;
        --muted: #8b949e;
        --border: #30363d;
        --accent: #58a6ff;
        --surface: #161b22;
      }
      * {
        box-sizing: border-box;
      }
      body {
        margin: 0;
        padding: 16px;
        font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: var(--bg);
        color: var(--fg);
      }
      main {
        max-width: 680px;
        margin: 0 auto;
        padding: 16px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--surface);
      }
      header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        flex-wrap: wrap;
        margin-bottom: 12px;
      }
      h1 {
        margin: 0;
        font-size: 18px;
      }
      .meta {
        font-size: 12px;
        color: var(--muted);
      }
      label {
        display: block;
        font-size: 12px;
        color: var(--muted);
        margin-bottom: 4px;
      }
      input,
      textarea {
        width: 100%;
        padding: 8px 10px;
        margin-bottom: 12px;
        border: 1px solid var(--border);
        border-radius: 6px;
        background: var(--bg);
        color: var(--fg);
        font: inherit;
      }
      textarea {
        min-height: 180px;
        resize: vertical;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
      }
      .actions {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
      }
      button {
        padding: 7px 12px;
        border: 1px solid var(--border);
        border-radius: 6px;
        background: var(--bg);
        color: var(--fg);
        cursor: pointer;
        font: inherit;
      }
      button.primary {
        background: var(--accent);
        border-color: var(--accent);
        color: #ffffff;
      }
      button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .status {
        margin: 12px 0 0;
        font-size: 12px;
        color: var(--muted);
      }
      .confirm-bar {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
        margin-top: 12px;
        padding: 10px 12px;
        border: 1px solid var(--border);
        border-radius: 6px;
        background: var(--bg);
        font-size: 12px;
      }
      .confirm-bar[hidden] {
        display: none;
      }
      .confirm-actions {
        display: flex;
        gap: 6px;
      }
    </style>
  </head>
  <body>
    <main id="open-app">
      <header>
        <h1>Open Document Editor</h1>
        <span id="session-meta" class="meta">Connecting...</span>
      </header>
      <label for="doc-title">Title</label>
      <input id="doc-title" type="text" disabled />
      <label for="doc-text">Content</label>
      <textarea id="doc-text" disabled></textarea>
      <div class="actions">
        <button id="apply-btn" type="button" class="primary" disabled>
          Apply changes
        </button>
        <button id="save-btn" type="button" disabled>Save Checkpoint</button>
        <button id="close-btn" type="button" disabled>Close</button>
      </div>
      <div
        id="confirm-bar"
        class="confirm-bar"
        role="alertdialog"
        aria-live="polite"
        hidden
      >
        <span id="confirm-message"></span>
        <div class="confirm-actions">
          <button id="confirm-accept-btn" type="button" class="primary">
            Confirm
          </button>
          <button id="confirm-cancel-btn" type="button">Cancel</button>
        </div>
      </div>
      <p id="status" class="status" role="status">Loading document...</p>
    </main>
    <script>${safeScript}</script>
  </body>
</html>
`;

await mkdir(join(output, "mcp"), { recursive: true });
await writeFile(join(output, "mcp", "editor.html"), html, "utf8");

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
    <title>MCP App</title>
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
        max-width: 560px;
        margin: 0 auto;
        padding: 16px;
        border: 1px solid var(--border);
        border-radius: 8px;
        background: var(--surface);
      }
      h1 {
        margin: 0 0 8px;
        font-size: 18px;
      }
      p {
        margin: 0 0 12px;
        color: var(--muted);
      }
      form {
        display: flex;
        gap: 8px;
        margin-bottom: 12px;
      }
      input {
        flex: 1;
        padding: 8px 10px;
        border: 1px solid var(--border);
        border-radius: 6px;
        background: var(--bg);
        color: var(--fg);
        font: inherit;
      }
      button {
        padding: 8px 14px;
        border: 1px solid var(--accent);
        border-radius: 6px;
        background: var(--accent);
        color: #ffffff;
        cursor: pointer;
        font: inherit;
      }
      button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      .status {
        margin: 8px 0 0;
        color: var(--fg);
      }
      .meta {
        margin: 4px 0 0;
        font-size: 12px;
        color: var(--muted);
      }
    </style>
  </head>
  <body>
    <main id="app">
      <h1>MCP App</h1>
      <p>Zero-port MCP App communicating over the IPAB ipab.mcp channel.</p>
      <form id="greet-form">
        <input
          id="name-input"
          name="name"
          type="text"
          placeholder="Enter a name"
          maxlength="80"
          required
        />
        <button id="submit-btn" type="submit" disabled>Greet</button>
      </form>
      <p id="reply" class="status" role="status">Connecting to host...</p>
      <p id="counter" class="meta"></p>
    </main>
    <script>${safeScript}</script>
  </body>
</html>
`;

await mkdir(join(output, "mcp"), { recursive: true });
await writeFile(join(output, "mcp", "index.html"), html, "utf8");

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";

const output = process.env.IPAB_BUILD_DIR;
if (!output) throw new Error("Use prepareApp to provide IPAB_BUILD_DIR.");
await build({
  entryPoints: ["src/main.ts"],
  outfile: join(output, "app.cjs"),
  platform: "node",
  format: "cjs",
  target: "node22.15",
  bundle: true,
});
await build({
  entryPoints: ["src/browser.ts"],
  outfile: join(output, "web", "note.js"),
  platform: "browser",
  format: "iife",
  target: "es2022",
  bundle: true,
});
const mcpBuild = await build({
  entryPoints: ["src/mcp-view.ts"],
  platform: "browser",
  format: "iife",
  target: "es2022",
  bundle: true,
  write: false,
});
const rawScript = mcpBuild.outputFiles[0]?.text ?? "";
const safeScript = rawScript.replace(/<\/script/gi, "<\\/script");
const editorHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Open Note</title>
<style>
:root{color-scheme:light dark;--bg:#ffffff;--fg:#1f2328;--muted:#59636e;--border:#d0d7de;--accent:#0969da;--accent-bg:#ddf4ff;--warn-bg:#fff8c5;--warn-border:#d4a72c;--surface:#f6f8fa;}
:root[data-theme="dark"]{--bg:#0d1117;--fg:#e6edf3;--muted:#8b949e;--border:#30363d;--accent:#58a6ff;--accent-bg:#13233a;--warn-bg:#2d2306;--warn-border:#9e6a03;--surface:#161b22;}
*{box-sizing:border-box;}
body{margin:0;padding:12px;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:var(--bg);color:var(--fg);}
.header{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;}
.header h1{margin:0;font-size:16px;}
.meta{display:flex;align-items:center;gap:8px;font-size:12px;color:var(--muted);}
.badge{padding:2px 6px;border:1px solid var(--border);border-radius:999px;background:var(--surface);}
.conflict{display:none;padding:10px;margin-bottom:10px;border:1px solid var(--warn-border);border-radius:6px;background:var(--warn-bg);}
.conflict.visible{display:block;}
.conflict-actions{display:flex;gap:8px;margin-top:8px;flex-wrap:wrap;}
.layout{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:12px;}
@media (max-width:640px){.layout{grid-template-columns:1fr;}}
.panel{border:1px solid var(--border);border-radius:6px;padding:10px;background:var(--surface);}
.panel h2{margin:0 0 8px;font-size:13px;color:var(--muted);}
.blocks{display:flex;flex-direction:column;gap:6px;max-height:360px;overflow:auto;}
.block-item{text-align:left;width:100%;padding:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);cursor:pointer;font:inherit;}
.block-item[aria-pressed="true"]{border-color:var(--accent);background:var(--accent-bg);}
.block-kind{font-size:11px;text-transform:uppercase;color:var(--muted);margin-right:6px;}
.block-excerpt{display:block;margin-top:2px;font-size:13px;white-space:pre-wrap;word-break:break-word;}
label{display:block;font-size:12px;color:var(--muted);margin-bottom:4px;}
input,textarea{width:100%;padding:6px 8px;margin-bottom:8px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit;}
textarea{min-height:200px;resize:vertical;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;}
.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;}
button{padding:6px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);cursor:pointer;font:inherit;}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff;}
button:disabled{opacity:0.5;cursor:not-allowed;}
.status{margin-top:10px;font-size:12px;color:var(--muted);}
</style>
</head>
<body>
<div id="open-note-root"></div>
<script>${safeScript}</script>
</body>
</html>
`;
await mkdir(join(output, "mcp"), { recursive: true });
await writeFile(join(output, "mcp", "editor.html"), editorHtml, "utf8");

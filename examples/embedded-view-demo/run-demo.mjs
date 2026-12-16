import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build as esbuild } from "../../apps/cli/node_modules/esbuild/lib/main.js";
import {
  encodeBundleCar,
  memoryTree,
} from "../../packages/bundle-builder/dist/index.js";

const execFileAsync = promisify(execFile);

const DEMO_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(DEMO_DIR, "../..");
const CLI_ENTRY = join(REPO_ROOT, "apps/cli/dist/main.js");
const APP_SDK_URL = pathToFileURL(
  join(REPO_ROOT, "packages/app-sdk/dist/index.js"),
).href;
const MCP_APPS_SDK_URL = pathToFileURL(
  join(REPO_ROOT, "packages/mcp-apps-sdk/dist/index.js"),
).href;
const ZOD_URL = pathToFileURL(
  join(REPO_ROOT, "apps/cli/node_modules/zod/index.js"),
).href;

const APP_SCHEMA = {
  contentType: "application/json",
  schema: {
    $id: "urn:ipab:node-app.v1",
    type: "object",
    additionalProperties: false,
    required: ["name", "version", "entry"],
    properties: {
      name: { type: "string" },
      version: { type: "string" },
      description: { type: "string" },
      entry: { type: "string" },
      source: {
        type: "object",
        additionalProperties: false,
        required: ["cid"],
        properties: { cid: { type: "string" } },
      },
      supportedSchemas: { type: "string" },
      author: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: { name: { type: "string" }, email: { type: "string" } },
      },
      license: { type: "string" },
      icon: { type: "string" },
      i18n: {
        type: "object",
        additionalProperties: {
          type: "object",
          additionalProperties: false,
          properties: {
            name: { type: "string" },
            description: { type: "string" },
          },
        },
      },
    },
  },
};

function parseArgs(argv) {
  let noOpen = false;
  let port = 0;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--no-browser") {
      noOpen = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(
        [
          "Usage: node examples/embedded-view-demo/run-demo.mjs [options]",
          "",
          "Options:",
          "  --no-browser    Print the Web UI URL without launching a browser",
          "  --port <port>   Bind the isolated Daemon Browser Host to a specific loopback port",
          "  --help, -h      Show this help text",
          "",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const raw = arg === "--port" ? argv[++i] : arg.slice("--port=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error(`Invalid --port value: ${String(raw)}`);
      }
      port = parsed;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { noOpen, port };
}

async function readStreamToBuffer(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function buildBundleCarToFile(files, outPath) {
  const encoder = new TextEncoder();
  const entries = new Map(
    Object.entries(files).map(([path, content]) => [
      path,
      typeof content === "string" ? encoder.encode(content) : content,
    ]),
  );
  const encoded = await encodeBundleCar(memoryTree(entries));
  try {
    const bytes = await readStreamToBuffer(encoded.stream);
    await writeFile(outPath, bytes);
    return encoded.cid.toString();
  } finally {
    await encoded.close();
  }
}

function escapeInlineScript(source) {
  return source.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

async function bundleBrowserModule(contents, globalName) {
  const result = await esbuild({
    stdin: {
      contents,
      resolveDir: REPO_ROOT,
      loader: "js",
    },
    bundle: true,
    format: "iife",
    globalName,
    platform: "browser",
    target: "es2022",
    write: false,
  });
  const output = result.outputFiles?.[0]?.text;
  if (!output) {
    throw new Error(`esbuild produced no output for ${globalName}.`);
  }
  return output;
}

async function loadBrowserViewSdkBundles() {
  const [containerSdkBundle, level0SdkBundle] = await Promise.all([
    bundleBrowserModule(
      `export { connectMcpAppView, detectEmbeddedViewSupport, createEmbeddedViewHost } from "./packages/mcp-apps-sdk/dist/view.js";`,
      "__demoViewSdk",
    ),
    bundleBrowserModule(
      `export { connectEmbeddedView } from "./packages/mcp-apps-sdk/dist/embedded-view-host.js";`,
      "__demoChildSdk",
    ),
  ]);
  return { containerSdkBundle, level0SdkBundle };
}

function buildLevel0HtmlViewer(connectEmbeddedViewBundle) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Level 0 — Vision (HTML Viewer)</title>
  <style>
    /* Intentionally bold body styling to verify style isolation from the parent container */
    body {
      margin: 0;
      padding: 20px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: linear-gradient(135deg, #f8fafc 0%, #eef2ff 100%);
      color: #0f172a;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 14px;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: #dbeafe;
      color: #1d4ed8;
    }
    .meta {
      font-size: 12px;
      color: #475569;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 12px;
      margin: 14px 0;
    }
    .card {
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      padding: 14px;
      box-shadow: 0 1px 2px rgba(15, 23, 42, 0.05);
    }
    .card h3 {
      margin: 0 0 6px;
      font-size: 14px;
      color: #1e293b;
    }
    .card p {
      margin: 0;
      font-size: 13px;
      line-height: 1.5;
      color: #334155;
    }
    .security-box {
      margin-top: 16px;
      padding: 14px;
      border-radius: 10px;
      background: #fffbeb;
      border: 1px solid #fcd34d;
    }
    .security-box h4 {
      margin: 0 0 8px;
      font-size: 13px;
      color: #92400e;
    }
    button {
      border: 0;
      border-radius: 8px;
      padding: 8px 14px;
      font-size: 13px;
      font-weight: 600;
      background: #1d4ed8;
      color: #ffffff;
      cursor: pointer;
    }
    button:hover { background: #1e40af; }
    .results {
      margin-top: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
      white-space: pre-wrap;
      color: #0f172a;
    }
  </style>
</head>
<body>
  <div id="root">Waiting for render payload...</div>
  <script type="module">
${escapeInlineScript(connectEmbeddedViewBundle)}
const { connectEmbeddedView } = __demoChildSdk;

const root = document.getElementById("root");
const bootedAt = new Date().toISOString();
let renderCount = 0;
let lastProbeOutput = "Click the button to verify opaque sandbox & child CSP enforcement inside this iframe.";

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function renderView(payload) {
  renderCount += 1;
  const mode = payload && payload.mode === "sample" ? "sample" : "content";
  const doc = payload && payload.document ? payload.document : {};
  const cards = Array.isArray(doc.cards) ? doc.cards : [];

  root.innerHTML =
    '<div class="header">' +
      '<div>' +
        '<span class="pill">Level 0 · HTML Mode (' + escapeHtml(mode) + ')</span>' +
        '<h2 style="margin:8px 0 4px;font-size:18px;">' + escapeHtml(doc.title || "Vision") + '</h2>' +
      '</div>' +
      '<div class="meta">boot: ' + escapeHtml(bootedAt) + '<br>renders: ' + String(renderCount) + '</div>' +
    '</div>' +
    '<p style="margin:0 0 12px;font-size:13px;color:#334155;">' + escapeHtml(doc.summary || "") + '</p>' +
    '<div class="grid">' +
      cards.map((card) =>
        '<article class="card"><h3>' + escapeHtml(card.heading) + '</h3><p>' + escapeHtml(card.body) + '</p></article>'
      ).join("") +
    '</div>' +
    '<section class="security-box">' +
      '<h4>In-Iframe Sandbox &amp; CSP Self-Test</h4>' +
      '<button id="run-probe" type="button">Run Sandbox &amp; CSP Self-Test</button>' +
      '<div id="probe-results" class="results">' + escapeHtml(lastProbeOutput) + '</div>' +
    '</section>';

  const btn = document.getElementById("run-probe");
  const out = document.getElementById("probe-results");
  if (btn && out) {
    btn.addEventListener("click", async () => {
      const lines = [];
      try {
        const parentTitle = window.parent.document.title;
        lines.push("UNEXPECTED: read window.parent.document.title = " + String(parentTitle));
      } catch (err) {
        lines.push("1. window.parent.document -> BLOCKED by opaque sandbox (" + (err && err.name ? err.name : "Error") + ")");
      }
      try {
        await fetch("https://example.com/probe");
        lines.push("UNEXPECTED: fetch succeeded");
      } catch (err) {
        lines.push("2. fetch('https://example.com') -> BLOCKED by child CSP (" + (err && err.message ? err.message : String(err)) + ")");
      }
      lastProbeOutput = lines.join("\\n");
      out.textContent = lastProbeOutput;
      client.reportHeight(document.documentElement.scrollHeight);
    });
  }
}

const client = connectEmbeddedView({
  autoResize: true,
  onRender(payload) {
    renderView(payload);
  },
});
  </script>
</body>
</html>`;
}

function buildLevel1EsmViewer() {
  return `// Native ESM Module Viewer with top-level await (mode: "module")
const bootTimestamp = await Promise.resolve().then(
  () => new Promise((resolve) => setTimeout(() => resolve(new Date().toISOString()), 20)),
);

let renderCount = 0;
let clickCount = 0;
let filterText = "";
let lastPayload = null;

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function paint(container, reportHeight) {
  const mode = lastPayload && lastPayload.mode === "sample" ? "sample" : "content";
  const doc = lastPayload && lastPayload.document ? lastPayload.document : {};
  const components = Array.isArray(doc.components) ? doc.components : [];
  const query = filterText.trim().toLowerCase();
  const visible = query
    ? components.filter(
        (c) =>
          c.name.toLowerCase().includes(query) ||
          c.role.toLowerCase().includes(query),
      )
    : components;

  container.innerHTML =
    '<div style="padding:20px;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;background:#0f172a;color:#e2e8f0;min-height:280px;">' +
      '<div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:14px;">' +
        '<div>' +
          '<span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;background:#1e3a8a;color:#bfdbfe;">Level 1 · ESM Module (top-level await) · ' + escapeHtml(mode) + '</span>' +
          '<h2 style="margin:8px 0 4px;font-size:18px;color:#f8fafc;">' + escapeHtml(doc.title || "Architecture") + '</h2>' +
          '<p style="margin:0;font-size:13px;color:#94a3b8;">' + escapeHtml(doc.summary || "") + '</p>' +
        '</div>' +
        '<div style="text-align:right;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#38bdf8;background:#1e293b;padding:8px 12px;border-radius:8px;border:1px solid #334155;">' +
          '<div>bootTimestamp: <strong>' + escapeHtml(bootTimestamp) + '</strong></div>' +
          '<div>renderCount: <strong id="render-count">' + String(renderCount) + '</strong> (hot-update!)</div>' +
        '</div>' +
      '</div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-bottom:14px;">' +
        '<input id="arch-filter" type="text" value="' + escapeHtml(filterText) + '" placeholder="Filter components..." style="flex:1 1 200px;padding:7px 10px;border-radius:8px;border:1px solid #475569;background:#1e293b;color:#f8fafc;font-size:13px;" />' +
        '<button id="arch-counter" type="button" style="border:0;border-radius:8px;padding:8px 14px;background:#0284c7;color:#ffffff;font-weight:600;font-size:13px;cursor:pointer;">Local State Counter: ' + String(clickCount) + '</button>' +
      '</div>' +
      '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;">' +
        visible.map((item) =>
          '<div style="background:#1e293b;border:1px solid #334155;border-radius:8px;padding:12px;">' +
            '<div style="font-weight:600;font-size:13px;color:#f8fafc;margin-bottom:4px;">' + escapeHtml(item.name) + '</div>' +
            '<div style="font-size:12px;color:#cbd5e1;line-height:1.45;">' + escapeHtml(item.role) + '</div>' +
          '</div>'
        ).join("") +
      '</div>' +
    '</div>';

  const input = container.querySelector("#arch-filter");
  if (input) {
    input.addEventListener("input", (ev) => {
      filterText = ev.target.value;
      paint(container, reportHeight);
      const nextInput = container.querySelector("#arch-filter");
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(filterText.length, filterText.length);
      }
    });
  }
  const btn = container.querySelector("#arch-counter");
  if (btn) {
    btn.addEventListener("click", () => {
      clickCount += 1;
      paint(container, reportHeight);
    });
  }
  reportHeight(container.scrollHeight);
}

window.ipabEmbeddedView.connect(({ container, payload, reportHeight }) => {
  renderCount += 1;
  lastPayload = payload;
  paint(container, reportHeight);
});
`;
}

function buildLevel2BrokenViewer() {
  return `// Level 2 — Intentionally broken ESM viewer with async top-level await failure
await Promise.resolve();
throw new Error(
  "Simulated top-level await crash in Level 2 viewer (proves local error isolation without breaking the host container).",
);
`;
}

function buildUnauthorizedViewer() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Secret</title></head>
<body><h1>UNAUTHORIZED SECRET BUNDLE — SHOULD NEVER BE READ</h1></body>
</html>`;
}

function buildContainerViewHtml(viewSdkBundle) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>IPAB Embedded View Showcase</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --fg: #0f172a;
      --muted: #64748b;
      --accent: #2563eb;
      --ok-bg: #dcfce7;
      --ok-fg: #166534;
      --warn-bg: #fef3c7;
      --warn-fg: #92400e;
      --err-bg: #fee2e2;
      --err-fg: #991b1b;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--fg);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .layout {
      display: grid;
      grid-template-columns: 280px minmax(0, 1fr);
      min-height: 100vh;
    }
    .sidebar {
      background: var(--surface);
      border-right: 1px solid var(--border);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .brand h1 {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
    }
    .brand p {
      margin: 4px 0 0;
      font-size: 12px;
      color: var(--muted);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
    }
    .badge.supported { background: var(--ok-bg); color: var(--ok-fg); }
    .badge.unknown { background: var(--warn-bg); color: var(--warn-fg); }
    .badge.unsupported { background: var(--err-bg); color: var(--err-fg); }
    .section-title {
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: var(--muted);
      margin: 0 0 8px;
    }
    .level-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .level-btn {
      text-align: left;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .level-btn:hover { border-color: #93c5fd; }
    .level-btn.active {
      border-color: var(--accent);
      background: #eff6ff;
    }
    .level-btn strong { font-size: 13px; }
    .level-btn span { font-size: 11px; color: var(--muted); }
    .panel {
      background: #f8fafc;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px;
      font-size: 12px;
    }
    .stats-grid {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 4px 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
    }
    .stats-grid dt { color: var(--muted); }
    .stats-grid dd { margin: 0; font-weight: 600; }
    .btn-row {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .action-btn {
      padding: 7px 10px;
      border-radius: 7px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--fg);
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      text-align: left;
    }
    .action-btn:hover { border-color: var(--accent); color: var(--accent); }
    .sec-log {
      margin-top: 8px;
      padding: 8px;
      border-radius: 6px;
      background: #0f172a;
      color: #e2e8f0;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 150px;
      overflow: auto;
    }
    .main {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 18px;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
    }
    .mode-group {
      display: inline-flex;
      border: 1px solid var(--border);
      border-radius: 8px;
      overflow: hidden;
    }
    .mode-btn {
      border: 0;
      padding: 6px 14px;
      font-size: 13px;
      font-weight: 600;
      background: var(--surface);
      color: var(--muted);
      cursor: pointer;
    }
    .mode-btn.active {
      background: var(--accent);
      color: #ffffff;
    }
    .preview-area {
      flex: 1;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .status-strip {
      font-size: 12px;
      padding: 8px 12px;
      border-radius: 8px;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .status-strip.error {
      background: var(--err-bg);
      border-color: #fca5a5;
      color: var(--err-fg);
      font-weight: 600;
    }
    .preview-frame-host {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      min-height: 220px;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.06);
    }
  </style>
</head>
<body>
  <div class="layout">
    <aside class="sidebar">
      <div class="brand">
        <h1>Craft Embedded View Demo</h1>
        <p>Zero-port MCP App + Sandboxed srcdoc</p>
      </div>

      <div>
        <span id="cap-badge" class="badge unknown">embeddedViews: checking...</span>
      </div>

      <div>
        <h2 class="section-title">Artifact Levels</h2>
        <div id="level-list" class="level-list"></div>
      </div>

      <div class="panel">
        <h2 class="section-title">Host Telemetry</h2>
        <dl class="stats-grid">
          <dt>status</dt><dd id="stat-status">idle</dd>
          <dt>mountSeq</dt><dd id="stat-seq">0</dd>
          <dt>cache</dt><dd id="stat-cache">-</dd>
          <dt>hits/miss</dt><dd id="stat-counts">0 / 0</dd>
          <dt>height</dt><dd id="stat-height">-</dd>
        </dl>
        <div class="btn-row" style="margin-top:8px;">
          <button id="btn-stress" class="action-btn" type="button">Rapid-Switch Stress Test (0→1→2→0)</button>
        </div>
      </div>

      <div class="panel">
        <h2 class="section-title">Security Self-Test</h2>
        <div class="btn-row">
          <button id="btn-unauth" class="action-btn" type="button">Test Unauthorized CID</button>
          <button id="btn-traversal" class="action-btn" type="button">Test Path Traversal (../ &amp; %2e%2e)</button>
        </div>
        <div id="sec-log" class="sec-log">Ready to run security probes.</div>
      </div>
    </aside>

    <main class="main">
      <header class="topbar">
        <div>
          <strong id="active-title">Initializing...</strong>
          <div id="active-subtitle" style="font-size:12px;color:#64748b;"></div>
        </div>
        <div class="mode-group" role="group" aria-label="Render mode">
          <button id="mode-content" class="mode-btn active" type="button">Content</button>
          <button id="mode-sample" class="mode-btn" type="button">Sample</button>
        </div>
      </header>

      <section class="preview-area">
        <div id="status-strip" class="status-strip">Connecting to IPAB MCP App host...</div>
        <div id="preview-host" class="preview-frame-host"></div>
      </section>
    </main>
  </div>

  <script type="module">
${escapeInlineScript(viewSdkBundle)}
const { connectMcpAppView, detectEmbeddedViewSupport, createEmbeddedViewHost } = __demoViewSdk;

const capBadge = document.getElementById("cap-badge");
const levelList = document.getElementById("level-list");
const activeTitle = document.getElementById("active-title");
const activeSubtitle = document.getElementById("active-subtitle");
const statusStrip = document.getElementById("status-strip");
const previewHost = document.getElementById("preview-host");
const statStatus = document.getElementById("stat-status");
const statSeq = document.getElementById("stat-seq");
const statCache = document.getElementById("stat-cache");
const statCounts = document.getElementById("stat-counts");
const statHeight = document.getElementById("stat-height");
const secLog = document.getElementById("sec-log");
const modeContentBtn = document.getElementById("mode-content");
const modeSampleBtn = document.getElementById("mode-sample");

let demoState = null;
let selectedLevelId = null;
let activeMode = "content";
let cacheHits = 0;
let cacheMisses = 0;
let lastCountedSeq = 0;
let embeddedHost = null;
let mcpClient = null;

function setStatusStrip(text, isError) {
  statusStrip.textContent = text;
  statusStrip.classList.toggle("error", Boolean(isError));
}

function appendSecLog(line) {
  secLog.textContent = line;
}

function getSelectedLevel() {
  if (!demoState) return null;
  return demoState.levels.find((lvl) => lvl.id === selectedLevelId) || demoState.levels[0];
}

function payloadFor(level) {
  return {
    mode: activeMode,
    levelId: level.id,
    document: activeMode === "sample" ? level.sample : level.content,
  };
}

function renderSidebar() {
  if (!demoState) return;
  levelList.innerHTML = "";
  for (const level of demoState.levels) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "level-btn" + (level.id === selectedLevelId ? " active" : "");
    btn.innerHTML =
      "<strong>" + level.label + "</strong>" +
      "<span>" + level.entry + " · mode: " + level.mode + "</span>";
    btn.addEventListener("click", () => {
      void selectLevel(level.id);
    });
    levelList.appendChild(btn);
  }
}

async function selectLevel(levelId) {
  if (!demoState || !embeddedHost) return;
  selectedLevelId = levelId;
  const level = getSelectedLevel();
  if (!level) return;
  renderSidebar();
  activeTitle.textContent = level.label;
  activeSubtitle.textContent = "CID: " + level.cid + " · entry: " + level.entry;
  await embeddedHost.mount({
    cid: level.cid,
    entry: level.entry,
    payload: payloadFor(level),
  });
}

function setMode(nextMode) {
  activeMode = nextMode;
  modeContentBtn.classList.toggle("active", activeMode === "content");
  modeSampleBtn.classList.toggle("active", activeMode === "sample");
  const level = getSelectedLevel();
  if (!level || !embeddedHost) return;
  if (embeddedHost.state.status === "ready") {
    embeddedHost.update(payloadFor(level));
  } else {
    void embeddedHost.mount({
      cid: level.cid,
      entry: level.entry,
      payload: payloadFor(level),
    });
  }
}

modeContentBtn.addEventListener("click", () => setMode("content"));
modeSampleBtn.addEventListener("click", () => setMode("sample"));

document.getElementById("btn-stress").addEventListener("click", () => {
  if (!demoState || !embeddedHost) return;
  const sequence = ["level-0", "level-1", "level-2", "level-0"];
  setStatusStrip("Running rapid-switch race test: 0 → 1 → 2 → 0 ...", false);
  for (const id of sequence) {
    void selectLevel(id);
  }
});

document.getElementById("btn-unauth").addEventListener("click", async () => {
  if (!mcpClient || !demoState) return;
  appendSecLog("Probing unauthorized CID " + demoState.unauthorized.cid + " ...");
  try {
    const res = await mcpClient.callTool("ipab_embedded_view_load", {
      cid: demoState.unauthorized.cid,
      entry: demoState.unauthorized.entry,
    });
    const text = res && Array.isArray(res.content) && res.content[0] ? res.content[0].text : JSON.stringify(res);
    appendSecLog((res && res.isError ? "DENIED (expected): " : "UNEXPECTED ALLOW: ") + text);
  } catch (err) {
    appendSecLog("DENIED (expected): " + (err && err.message ? err.message : String(err)));
  }
});

document.getElementById("btn-traversal").addEventListener("click", async () => {
  if (!mcpClient || !demoState) return;
  const level0 = demoState.levels[0];
  const probes = ["../secret.txt", "%2e%2e%2fsecret.txt"];
  const lines = [];
  for (const entry of probes) {
    try {
      const res = await mcpClient.callTool("ipab_embedded_view_load", {
        cid: level0.cid,
        entry,
      });
      const text = res && Array.isArray(res.content) && res.content[0] ? res.content[0].text : JSON.stringify(res);
      lines.push(entry + " -> " + (res && res.isError ? "DENIED: " : "UNEXPECTED: ") + text);
    } catch (err) {
      lines.push(entry + " -> DENIED: " + (err && err.message ? err.message : String(err)));
    }
  }
  appendSecLog(lines.join("\\n"));
});

async function boot() {
  mcpClient = await connectMcpAppView({
    appInfo: { name: "embedded-view-demo-ui", version: "0.1.0" },
  });

  const cap = detectEmbeddedViewSupport(mcpClient.hostCapabilities);
  capBadge.className = "badge " + cap.status;
  capBadge.textContent =
    "embeddedViews: " + cap.status + (cap.nestedLevel ? " (L" + String(cap.nestedLevel) + ")" : "");

  embeddedHost = createEmbeddedViewHost({
    client: mcpClient,
    container: previewHost,
    timeoutMs: 5000,
    onStateChange(state) {
      statStatus.textContent = state.status;
      statSeq.textContent = String(state.mountSeq);
      statCache.textContent = state.status === "idle" ? "-" : state.cacheHit ? "HIT" : "MISS";
      statHeight.textContent = state.height ? String(state.height) + "px" : "-";
      if ((state.status === "mounting" || state.status === "ready") && state.mountSeq !== lastCountedSeq) {
        lastCountedSeq = state.mountSeq;
        if (state.cacheHit) cacheHits += 1;
        else cacheMisses += 1;
        statCounts.textContent = String(cacheHits) + " / " + String(cacheMisses);
      }
      if (state.status === "loading" || state.status === "mounting") {
        setStatusStrip("Loading embedded view (" + state.status + ", seq=" + String(state.mountSeq) + ")...", false);
      } else if (state.status === "ready") {
        setStatusStrip(
          "Preview ready · cache=" + (state.cacheHit ? "HIT" : "MISS") + " · seq=" + String(state.mountSeq),
          false,
        );
      } else if (state.status === "error" || state.status === "unsupported") {
        setStatusStrip("Local preview error (isolated): " + (state.error || "Unknown error"), true);
      }
    },
  });

  const stateRes = await mcpClient.callTool("demo_state", {});
  demoState = stateRes.structuredContent;
  await selectLevel(demoState.levels[0].id);
}

boot().catch((err) => {
  setStatusStrip("Failed to initialize demo UI: " + (err && err.message ? err.message : String(err)), true);
});
  </script>
</body>
</html>`;
}

function buildDemoAppSource({
  level0Cid,
  level1Cid,
  level2Cid,
  unauthorizedCid,
  containerHtml,
}) {
  return `
(async () => {
  const { getAppContext } = await import(${JSON.stringify(APP_SDK_URL)});
  const {
    createEmbeddedViewRegistry,
    createEmbeddedViewTool,
    defineMcpApp,
    startMcpApp,
  } = await import(${JSON.stringify(MCP_APPS_SDK_URL)});
  const { z } = await import(${JSON.stringify(ZOD_URL)});

  const ctx = getAppContext({ minAbiVersion: 1 });
  const containerHtml = ${JSON.stringify(containerHtml)};

  const levels = [
    {
      id: "level-0",
      label: "Level 0 — Vision (HTML)",
      cid: ${JSON.stringify(level0Cid)},
      entry: "viewer.html",
      mode: "html",
      content: {
        title: "Product Vision — Content Mode",
        summary: "Rendered inside a sandboxed srcdoc iframe using the ipab.embedded-view/v1 protocol.",
        cards: [
          {
            heading: "Zero-Port Architecture",
            body: "Viewer HTML is fetched via app-only tools/call over ipab.mcp with zero extra HTTP ports.",
          },
          {
            heading: "Strict Isolation",
            body: "Opaque sandbox origin + child <meta CSP> blocks parent DOM access and external network fetches.",
          },
          {
            heading: "CSS Independence",
            body: "Notice this iframe styles its own body background without leaking into the host sidebar.",
          },
        ],
      },
      sample: {
        title: "Product Vision — Sample Mode (Hot-Updated)",
        summary: "Switched to sample data via postMessage without reloading the iframe!",
        cards: [
          {
            heading: "Sample Hypothesis",
            body: "Verify that boot timestamp stays unchanged while render count increments.",
          },
          {
            heading: "Offline First",
            body: "All viewer bundles are resolved directly from the local content-addressed IPFS Store.",
          },
        ],
      },
    },
    {
      id: "level-1",
      label: "Level 1 — Architecture (ESM)",
      cid: ${JSON.stringify(level1Cid)},
      entry: "viewer.mjs",
      mode: "module",
      content: {
        title: "System Architecture — Content Mode",
        summary: "Native <script type='module'> with top-level await. Toggle Content/Sample to prove zero iframe reload.",
        components: [
          { name: "EmbeddedViewRegistry", role: "Session-scoped (cid, entry, mode) whitelist with revoke()." },
          { name: "createEmbeddedViewTool", role: "App-only MCP tool enforcing CID/path validation, byte caps, and CSP." },
          { name: "createEmbeddedViewHost", role: "Browser host with LRU cache, mountSeq race guard, and hot-update." },
          { name: "Daemon Browser Host", role: "Advertises hostCapabilities.embeddedViews = { srcdoc: true }." },
        ],
      },
      sample: {
        title: "System Architecture — Sample Mode (Hot-Updated)",
        summary: "Observe bootTimestamp staying identical while renderCount increments and your counter/filter state survives.",
        components: [
          { name: "Craft Container", role: "Migrates from web-app-sdk createViewer() to createEmbeddedViewHost()." },
          { name: "Nested srcdoc Sandbox", role: "Runs untrusted viewer modules safely with zero blob: or unsafe-eval." },
        ],
      },
    },
    {
      id: "level-2",
      label: "Level 2 — Broken Viewer",
      cid: ${JSON.stringify(level2Cid)},
      entry: "broken.mjs",
      mode: "module",
      content: { title: "Broken Viewer" },
      sample: { title: "Broken Viewer (Sample)" },
    },
  ];

  // Register ONLY the 3 authorized viewers (unauthorizedCid is intentionally excluded!)
  const registry = createEmbeddedViewRegistry({
    initialEntries: levels.map((lvl) => ({
      cid: lvl.cid,
      entry: lvl.entry,
      mode: lvl.mode,
    })),
  });

  const embeddedViewTool = createEmbeddedViewTool({
    context: ctx,
    registry,
  });

  const demoStateTool = {
    name: "demo_state",
    description: "Return demo levels and unauthorized test CID for the showcase UI.",
    inputSchema: z.object({}).strict(),
    visibility: ["app", "model"],
    viewUri: "ui://embedded-view-demo/main",
    annotations: { readOnlyHint: true },
    handler: () => {
      const payload = {
        levels,
        unauthorized: {
          cid: ${JSON.stringify(unauthorizedCid)},
          entry: "secret.html",
        },
      };
      return {
        content: [{ type: "text", text: "Loaded embedded-view demo state." }],
        structuredContent: payload,
      };
    },
  };

  const mcpApp = defineMcpApp({
    serverInfo: { name: "embedded-view-demo", version: "0.1.0" },
    views: [
      {
        resourceUri: "ui://embedded-view-demo/main",
        name: "Embedded View Showcase",
        description: "Interactive Craft-style container demonstrating sandboxed embedded views",
        prefersBorder: true,
        renderHtml: () => containerHtml,
      },
    ],
    tools: [demoStateTool, embeddedViewTool],
  });

  const running = await startMcpApp({ context: ctx, mcpApp });
  const shutdown = () => {
    registry.revoke();
    void running.close("SIGTERM");
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  await running.closed;
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
`;
}

async function runCli(stateDir, args, extraEnv = {}) {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [CLI_ENTRY, "--state-dir", stateDir, ...args],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, ...extraEnv },
      maxBuffer: 10 * 1024 * 1024,
    },
  );
  return { stdout, stderr };
}

function openInBrowser(url) {
  if (process.platform === "win32") {
    spawn("cmd", ["/c", "start", "", url], {
      stdio: "ignore",
      detached: true,
    }).unref();
  } else if (process.platform === "darwin") {
    spawn("open", [url], { stdio: "ignore", detached: true }).unref();
  } else {
    spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
  }
}

async function main() {
  const { noOpen, port } = parseArgs(process.argv.slice(2));
  const workDir = await mkdtemp(join(DEMO_DIR, ".demo-state-"));
  const stateDir = join(workDir, "state");
  const carsDir = join(workDir, "cars");
  let daemonStarted = false;
  let sessionId = null;
  let cleaningUp = false;
  let resolveShutdown = null;

  const cleanup = async () => {
    if (cleaningUp) return;
    cleaningUp = true;
    if (daemonStarted && sessionId) {
      await runCli(stateDir, ["session", "close", sessionId]).catch(() => {});
    }
    if (daemonStarted) {
      await runCli(stateDir, ["daemon", "stop"]).catch(() => {});
    }
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  const requestShutdown = () => {
    if (resolveShutdown) {
      resolveShutdown();
      resolveShutdown = null;
    } else {
      void cleanup().finally(() => process.exit(0));
    }
  };

  process.on("SIGINT", requestShutdown);
  process.on("SIGTERM", requestShutdown);

  try {
    const { containerSdkBundle, level0SdkBundle } =
      await loadBrowserViewSdkBundles();
    const { mkdir } = await import("node:fs/promises");
    await mkdir(carsDir, { recursive: true });

    const level0Car = join(carsDir, "level0-html.car");
    const level1Car = join(carsDir, "level1-esm.car");
    const level2Car = join(carsDir, "level2-broken.car");
    const unauthCar = join(carsDir, "unauthorized.car");
    const appCar = join(carsDir, "demo-app.car");

    const level0Cid = await buildBundleCarToFile(
      {
        ".bundle.yaml": JSON.stringify({
          title: "Level 0 Vision HTML Viewer",
          description: "HTML embedded viewer demo",
          entry: "viewer.html",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/html" }),
        "viewer.html": buildLevel0HtmlViewer(level0SdkBundle),
      },
      level0Car,
    );

    const level1Cid = await buildBundleCarToFile(
      {
        ".bundle.yaml": JSON.stringify({
          title: "Level 1 Architecture ESM Viewer",
          description: "ESM module embedded viewer demo",
          entry: "viewer.mjs",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/javascript" }),
        "viewer.mjs": buildLevel1EsmViewer(),
      },
      level1Car,
    );

    const level2Cid = await buildBundleCarToFile(
      {
        ".bundle.yaml": JSON.stringify({
          title: "Level 2 Broken ESM Viewer",
          description: "Broken ESM viewer for error isolation demo",
          entry: "broken.mjs",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/javascript" }),
        "broken.mjs": buildLevel2BrokenViewer(),
      },
      level2Car,
    );

    const unauthorizedCid = await buildBundleCarToFile(
      {
        ".bundle.yaml": JSON.stringify({
          title: "Unauthorized Secret Bundle",
          description: "Real bundle not whitelisted in demo registry",
          entry: "secret.html",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify({ contentType: "text/html" }),
        "secret.html": buildUnauthorizedViewer(),
      },
      unauthCar,
    );

    const appSource = buildDemoAppSource({
      level0Cid,
      level1Cid,
      level2Cid,
      unauthorizedCid,
      containerHtml: buildContainerViewHtml(containerSdkBundle),
    });

    const appCid = await buildBundleCarToFile(
      {
        ".bundle.yaml": JSON.stringify({
          title: "Embedded View Showcase Demo",
          description: "Interactive demo for sandboxed srcdoc embedded views",
          entry: "app.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(APP_SCHEMA),
        "app.json": JSON.stringify({
          name: "embedded-view-demo",
          version: "0.1.0",
          description: "Interactive demo for sandboxed srcdoc embedded views",
          entry: "resources/app.cjs",
        }),
        "resources/app.cjs": appSource,
      },
      appCar,
    );

    const daemonEnv = port > 0 ? { IPAB_DAEMON_UI_PORT: String(port) } : {};
    await runCli(stateDir, ["daemon", "start"], daemonEnv);
    daemonStarted = true;

    for (const carPath of [
      level0Car,
      level1Car,
      level2Car,
      unauthCar,
      appCar,
    ]) {
      await runCli(stateDir, ["bundle", "import", carPath]);
    }

    const { stdout: execOut } = await runCli(stateDir, [
      "exec",
      "--no-browser",
      "--json",
      appCid,
    ]);
    const launched = JSON.parse(execOut);
    sessionId = launched.sessionId ?? null;
    const url = launched.webUrl;
    if (!url || typeof url !== "string") {
      throw new Error(
        `Demo App launched without a Browser Host webUrl: ${execOut}`,
      );
    }

    process.stdout.write(
      [
        "",
        "==============================================================",
        "  IPAB Embedded View Showcase Demo is running!",
        "==============================================================",
        `  Web UI URL:  ${url}`,
        `  Session ID:  ${String(sessionId)}`,
        `  Demo App:    ${appCid}`,
        `  Level 0:     ${level0Cid} (viewer.html, mode: html)`,
        `  Level 1:     ${level1Cid} (viewer.mjs, mode: module)`,
        `  Level 2:     ${level2Cid} (broken.mjs, mode: module)`,
        `  Unauth CID:  ${unauthorizedCid} (secret.html, NOT whitelisted)`,
        "",
        "  Press Ctrl+C to stop the demo and clean up temporary state.",
        "==============================================================",
        "",
      ].join("\n"),
    );

    if (!noOpen) {
      openInBrowser(url);
    }

    const keepAlive = setInterval(() => {}, 60_000);
    try {
      await new Promise((resolveDone) => {
        resolveShutdown = resolveDone;
      });
    } finally {
      clearInterval(keepAlive);
    }
  } finally {
    await cleanup();
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});

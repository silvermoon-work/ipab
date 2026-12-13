/**
 * Generates the self-contained HTML5 MCP App (`text/html;profile=mcp-app`)
 * for the MCP Apps Capability Probe & Benchmark Suite (Experiments A–E).
 *
 * Zero external network dependencies: all CSS and JS are inlined so the UI
 * renders reliably even under the strictest `default-src 'none'` CSP.
 */

export function renderProbeHtml(options = {}) {
  const profileLabel = options.profileLabel ?? "strict";
  const loopbackOrigin = options.loopbackOrigin ?? "";
  const declaredCsp = options.declaredCsp ?? {
    connectDomains: [],
    resourceDomains: [],
    frameDomains: [],
    baseUriDomains: [],
  };

  const configJson = JSON.stringify({
    profileLabel,
    loopbackOrigin,
    declaredCsp,
    protocolVersion: "2026-01-26",
  })
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="light dark" />
<title>MCP Apps Capability Probe (${escapeHtml(profileLabel)})</title>
<style>
  :root {
    --bg: var(--color-background-primary, light-dark(#ffffff, #14171c));
    --bg-sub: var(--color-background-secondary, light-dark(#f4f6f9, #1c2129));
    --fg: var(--color-text-primary, light-dark(#14171f, #e8edf5));
    --fg-sub: var(--color-text-secondary, light-dark(#525c6c, #9ba6b8));
    --border: var(--color-border-primary, light-dark(#d8dee8, #2d3542));
    --accent: #2563eb;
    --pass-bg: light-dark(#dcfce7, #113522);
    --pass-fg: light-dark(#166534, #86efac);
    --block-bg: light-dark(#fee2e2, #3d1417);
    --block-fg: light-dark(#991b1b, #fca5a5);
    --warn-bg: light-dark(#fef3c7, #3b2a0c);
    --warn-fg: light-dark(#92400e, #fcd34d);
    --idle-bg: light-dark(#e5e7eb, #2a303c);
    --idle-fg: light-dark(#374151, #cbd5e1);
    --font-sans: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
    --font-mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
    --radius: var(--border-radius-md, 8px);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: var(--font-sans);
    font-size: 13px;
    line-height: 1.45;
  }
  .wrap {
    padding: 14px;
    max-width: 1120px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  header.top {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 12px 14px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-sub);
  }
  .title-block h1 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }
  .title-block p {
    margin: 2px 0 0;
    color: var(--fg-sub);
    font-size: 12px;
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
  }
  button {
    font: inherit;
    font-size: 12px;
    font-weight: 500;
    padding: 6px 11px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--fg);
    cursor: pointer;
  }
  button.primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  button:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
  .summary-bar {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: 8px;
  }
  .stat {
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-sub);
  }
  .stat .label {
    font-size: 11px;
    color: var(--fg-sub);
  }
  .stat .value {
    font-size: 14px;
    font-weight: 600;
    font-family: var(--font-mono);
    margin-top: 2px;
    word-break: break-all;
  }
  details.panel {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    background: var(--bg-sub);
    overflow: hidden;
  }
  details.panel > summary {
    padding: 9px 12px;
    cursor: pointer;
    font-weight: 600;
    user-select: none;
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  details.panel > summary::-webkit-details-marker { display: none; }
  .panel-body {
    padding: 10px 12px;
    border-top: 1px solid var(--border);
    background: var(--bg);
  }
  pre.code {
    margin: 0;
    padding: 8px 10px;
    border-radius: 6px;
    background: var(--bg-sub);
    border: 1px solid var(--border);
    font-family: var(--font-mono);
    font-size: 11.5px;
    overflow: auto;
    max-height: 220px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .group {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .group-head {
    padding: 9px 12px;
    background: var(--bg-sub);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .group-head h2 {
    margin: 0;
    font-size: 13.5px;
    font-weight: 600;
  }
  .probe-row {
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    display: grid;
    grid-template-columns: 78px 1fr auto;
    gap: 10px;
    align-items: start;
  }
  .probe-row:last-child { border-bottom: 0; }
  .badge {
    display: inline-block;
    text-align: center;
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 700;
    padding: 3px 6px;
    border-radius: 5px;
    letter-spacing: 0.03em;
  }
  .badge.IDLE { background: var(--idle-bg); color: var(--idle-fg); }
  .badge.RUNNING { background: var(--warn-bg); color: var(--warn-fg); }
  .badge.PASS { background: var(--pass-bg); color: var(--pass-fg); }
  .badge.BLOCKED { background: var(--block-bg); color: var(--block-fg); }
  .badge.WARN { background: var(--warn-bg); color: var(--warn-fg); }
  .probe-title {
    font-weight: 600;
    font-size: 13px;
  }
  .probe-desc {
    color: var(--fg-sub);
    font-size: 12px;
    margin-top: 2px;
  }
  .probe-detail {
    margin-top: 6px;
    font-family: var(--font-mono);
    font-size: 11.5px;
    background: var(--bg-sub);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 6px 8px;
    white-space: pre-wrap;
    word-break: break-word;
    display: none;
  }
  .probe-detail.visible { display: block; }
  .probe-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    white-space: nowrap;
  }
  .ms {
    font-family: var(--font-mono);
    font-size: 11.5px;
    color: var(--fg-sub);
  }
  #sandbox-mount {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  #sandbox-mount iframe {
    border: 1px solid var(--border);
    border-radius: 6px;
    width: 100%;
    height: 44px;
    background: var(--bg);
  }
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div class="title-block">
      <h1>MCP Apps Capability Probe &amp; Benchmark Suite</h1>
      <p>Profile: <code id="profile-label">${escapeHtml(profileLabel)}</code> · Origin: <code id="origin-label">detecting...</code> · Host: <code id="host-label">connecting...</code></p>
    </div>
    <div class="toolbar">
      <button id="btn-run-all" class="primary" type="button">Run All Probes (A–E)</button>
      <button id="btn-copy-json" type="button">Copy JSON Report</button>
      <button id="btn-send-ctx" type="button">Send to Model Context</button>
    </div>
  </header>

  <section class="summary-bar">
    <div class="stat"><div class="label">PASS</div><div class="value" id="stat-pass">0</div></div>
    <div class="stat"><div class="label">BLOCKED</div><div class="value" id="stat-blocked">0</div></div>
    <div class="stat"><div class="label">WARN</div><div class="value" id="stat-warn">0</div></div>
    <div class="stat"><div class="label">CSP Violations</div><div class="value" id="stat-csp">0</div></div>
    <div class="stat"><div class="label">MCP Handshake</div><div class="value" id="stat-rpc">pending</div></div>
  </section>

  <details class="panel">
    <summary><span>Host Fingerprint, Capabilities, Context &amp; Effective CSP</span><span class="ms" id="fp-hint">click to inspect</span></summary>
    <div class="panel-body">
      <pre class="code" id="fingerprint-json">Initializing...</pre>
    </div>
  </details>

  <details class="panel">
    <summary><span>Captured SecurityPolicyViolation Events</span><span class="ms" id="csp-log-count">0 events</span></summary>
    <div class="panel-body">
      <pre class="code" id="csp-events-json">No CSP violations captured yet.</pre>
    </div>
  </details>

  <div id="groups-root"></div>

  <details class="panel">
    <summary><span>Live Probe DOM / Nested Iframe Scratchpad</span><span class="ms">mounted probes</span></summary>
    <div class="panel-body">
      <div id="sandbox-mount"></div>
    </div>
  </details>
</div>

<!-- Experiment A1 Sentinel: dedicated inline module testing top-level await -->
<script type="module">
  try {
    const t0 = performance.now();
    const resolved = await Promise.resolve("top-level-await-ok");
    window.__probeA1 = {
      ok: true,
      value: resolved,
      ms: +(performance.now() - t0).toFixed(2),
    };
  } catch (err) {
    window.__probeA1 = {
      ok: false,
      error: err && err.message ? err.message : String(err),
    };
  }
</script>

<script>
(function () {
  "use strict";

  const PROBE_CONFIG = ${configJson};
  const cspViolations = [];
  const probeResults = {};
  const mountRoot = document.getElementById("sandbox-mount");

  window.addEventListener("securitypolicyviolation", function (ev) {
    cspViolations.push({
      ts: new Date().toISOString(),
      effectiveDirective: ev.effectiveDirective,
      violatedDirective: ev.violatedDirective,
      blockedURI: ev.blockedURI,
      disposition: ev.disposition,
      sourceFile: ev.sourceFile,
      lineNumber: ev.lineNumber,
      originalPolicy: ev.originalPolicy,
    });
    updateSummary();
  });

  // ---- Minimal MCP Apps JSON-RPC 2.0 Client over postMessage ----
  let rpcNextId = 1;
  const rpcPending = new Map();
  let hostInitResult = null;
  let hostContext = {};
  let hostCapabilities = {};
  let latestToolInput = null;
  let latestToolResult = null;
  let loopbackOrigin = PROBE_CONFIG.loopbackOrigin || "";

  function postToHost(msg) {
    window.parent.postMessage(msg, "*");
  }

  function sendRpc(method, params, timeoutMs) {
    const id = rpcNextId++;
    const limit = timeoutMs || 15000;
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        rpcPending.delete(id);
        reject(new Error('RPC "' + method + '" timed out after ' + limit + "ms"));
      }, limit);
      rpcPending.set(id, { resolve: resolve, reject: reject, timer: timer });
      postToHost({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    });
  }

  window.addEventListener("message", function (event) {
    const data = event.data;
    if (!data || typeof data !== "object" || data.jsonrpc !== "2.0") return;
    if (event.source !== window.parent) return;

    const hasId = Object.prototype.hasOwnProperty.call(data, "id") && data.id !== undefined;
    if (hasId && typeof data.method !== "string") {
      const entry = rpcPending.get(data.id);
      if (!entry) return;
      rpcPending.delete(data.id);
      clearTimeout(entry.timer);
      if (data.error) {
        entry.reject(new Error((data.error.code || -32000) + ": " + (data.error.message || "RPC error")));
      } else {
        entry.resolve(data.result);
      }
      return;
    }

    if (typeof data.method !== "string") return;
    const params = data.params && typeof data.params === "object" ? data.params : {};
    if (data.method === "ui/notifications/host-context-changed") {
      hostContext = Object.assign({}, hostContext, params);
      applyThemeFromContext(hostContext);
      renderFingerprint();
    } else if (data.method === "ui/notifications/tool-input") {
      latestToolInput = params;
      renderFingerprint();
    } else if (data.method === "ui/notifications/tool-result") {
      latestToolResult = params;
      if (params.structuredContent && typeof params.structuredContent.loopbackOrigin === "string") {
        loopbackOrigin = params.structuredContent.loopbackOrigin;
      }
      renderFingerprint();
    } else if (hasId && data.method === "ui/resource-teardown") {
      postToHost({ jsonrpc: "2.0", id: data.id, result: {} });
    }
  });

  function applyThemeFromContext(ctx) {
    if (!ctx || typeof ctx !== "object") return;
    if (ctx.theme === "dark" || ctx.theme === "light") {
      document.documentElement.style.colorScheme = ctx.theme;
    }
    if (ctx.styles && ctx.styles.variables && typeof ctx.styles.variables === "object") {
      for (const [k, v] of Object.entries(ctx.styles.variables)) {
        if (typeof v === "string" && k.startsWith("--")) {
          document.documentElement.style.setProperty(k, v);
        }
      }
    }
  }

  function notifyResize() {
    const h = Math.ceil(document.documentElement.scrollHeight);
    const w = Math.ceil(document.documentElement.scrollWidth);
    postToHost({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { width: w, height: h },
    });
  }

  if (typeof ResizeObserver === "function") {
    const ro = new ResizeObserver(function () {
      notifyResize();
    });
    ro.observe(document.body);
  }

  async function initMcpHandshake() {
    const statRpc = document.getElementById("stat-rpc");
    const hostLabel = document.getElementById("host-label");
    try {
      const t0 = performance.now();
      const res = await sendRpc("ui/initialize", {
        protocolVersion: PROBE_CONFIG.protocolVersion,
        appInfo: { name: "mcp-apps-capability-probe", version: "0.1.0" },
        appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
      }, 6000);
      const ms = (performance.now() - t0).toFixed(1);
      hostInitResult = res;
      hostCapabilities = (res && res.hostCapabilities) || {};
      hostContext = (res && res.hostContext) || {};
      applyThemeFromContext(hostContext);
      postToHost({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
      const hName = (res && res.hostInfo && res.hostInfo.name) || "unknown-host";
      const hVer = (res && res.hostInfo && res.hostInfo.version) || "";
      hostLabel.textContent = hVer ? hName + " " + hVer : hName;
      statRpc.textContent = "OK (" + ms + "ms)";
    } catch (err) {
      hostLabel.textContent = "standalone / no-host";
      statRpc.textContent = "NO HOST";
      hostInitResult = { error: err && err.message ? err.message : String(err) };
    }
    renderFingerprint();
    notifyResize();
  }

  function getMetaCsp() {
    const meta = document.querySelector('meta[http-equiv="Content-Security-Policy" i]');
    return meta ? meta.getAttribute("content") : null;
  }

  function collectFingerprint() {
    return {
      profile: PROBE_CONFIG.profileLabel,
      declaredCsp: PROBE_CONFIG.declaredCsp,
      loopbackOrigin: loopbackOrigin || null,
      browser: {
        origin: window.origin,
        locationHref: window.location.href,
        isSecureContext: window.isSecureContext,
        crossOriginIsolated: Boolean(window.crossOriginIsolated),
        userAgent: navigator.userAgent,
        metaCspTag: getMetaCsp(),
        windowParentEqualsSelf: window.parent === window,
      },
      hostInitResult: hostInitResult,
      hostCapabilities: hostCapabilities,
      hostContext: hostContext,
      latestToolInput: latestToolInput,
    };
  }

  function renderFingerprint() {
    document.getElementById("origin-label").textContent = window.origin;
    document.getElementById("fingerprint-json").textContent = JSON.stringify(collectFingerprint(), null, 2);
  }

  function recentCspSince(startIndex) {
    return cspViolations.slice(startIndex);
  }

  // ---- Probe Definitions (Experiments A - E) ----
  const GROUPS = [
    {
      id: "A",
      title: "Experiment A — Inline ESM + Top-Level await + Shadow DOM / Web Components",
      probes: [
        {
          id: "A1",
          title: "Inline <script type=module> + top-level await",
          desc: "Checks whether the inline ESM sentinel executed top-level await without CSP or parser errors.",
          run: async function () {
            await new Promise(function (r) { setTimeout(r, 30); });
            if (window.__probeA1 && window.__probeA1.ok) {
              return { status: "PASS", detail: "Sentinel resolved: " + JSON.stringify(window.__probeA1) };
            }
            return {
              status: "BLOCKED",
              detail: window.__probeA1
                ? "Sentinel threw: " + window.__probeA1.error
                : "Inline <script type=module> sentinel did not execute (blocked by CSP or older runtime).",
            };
          },
        },
        {
          id: "A2",
          title: "Shadow DOM Encapsulation & CSS Variable Inheritance",
          desc: "Attaches an open ShadowRoot with scoped styles and checks whether host CSS custom properties pierce through.",
          run: async function () {
            const host = document.createElement("div");
            const shadow = host.attachShadow({ mode: "open" });
            shadow.innerHTML = '<style>.box{padding:4px 8px;border:1px solid var(--border);color:var(--fg);font-size:11px;}</style><div class="box">Shadow OK</div>';
            mountRoot.appendChild(host);
            const box = shadow.querySelector(".box");
            const computed = getComputedStyle(box);
            const ok = Boolean(box && computed.paddingLeft === "8px");
            host.remove();
            return {
              status: ok ? "PASS" : "BLOCKED",
              detail: "attachShadow(open) succeeded; computed paddingLeft=" + computed.paddingLeft + ", color=" + computed.color,
            };
          },
        },
        {
          id: "A3",
          title: "Web Components (50x Custom Elements + Shadow DOM Benchmark)",
          desc: "Defines a custom element and mounts 50 isolated Shadow DOM blocks to simulate high-density document content blocks.",
          run: async function () {
            const tag = "probe-dense-block";
            if (!customElements.get(tag)) {
              class ProbeDenseBlock extends HTMLElement {
                constructor() {
                  super();
                  const root = this.attachShadow({ mode: "open" });
                  root.innerHTML = '<style>:host{display:inline-block;margin:2px;padding:2px 6px;border:1px solid var(--border);border-radius:4px;font-size:11px;}</style><span id="lbl"></span>';
                }
                connectedCallback() {
                  this.shadowRoot.getElementById("lbl").textContent = this.getAttribute("data-label") || "";
                }
              }
              customElements.define(tag, ProbeDenseBlock);
            }
            const container = document.createElement("div");
            const t0 = performance.now();
            const frag = document.createDocumentFragment();
            for (let i = 0; i < 50; i++) {
              const el = document.createElement(tag);
              el.setAttribute("data-label", "#" + (i + 1));
              frag.appendChild(el);
            }
            container.appendChild(frag);
            mountRoot.appendChild(container);
            const rect = container.getBoundingClientRect();
            const elapsed = +(performance.now() - t0).toFixed(2);
            container.remove();
            return {
              status: rect.height > 0 ? "PASS" : "WARN",
              detail: "Mounted 50 custom elements with Shadow DOM in " + elapsed + "ms (layout height=" + Math.round(rect.height) + "px).",
            };
          },
        },
      ],
    },
    {
      id: "B",
      title: "Experiment B — Dynamic import() via blob: / data: URL & eval/Function",
      probes: [
        {
          id: "B1",
          title: "Dynamic import() via blob: URL (from MCP resources/read or tools/call)",
          desc: "Fetches ESM source from MCP server (or inline fallback) and executes import(URL.createObjectURL(blob)).",
          run: async function () {
            const cspStart = cspViolations.length;
            let source = 'export function compute(a, b) { return a + b; } export const origin = "fallback";';
            let sourceFrom = "inline-fallback";
            try {
              const res = await sendRpc("resources/read", { uri: "probe://modules/math-widget.js" }, 5000);
              if (res && Array.isArray(res.contents) && res.contents[0] && typeof res.contents[0].text === "string") {
                source = res.contents[0].text;
                sourceFrom = "mcp:resources/read";
              }
            } catch (_e1) {
              try {
                const toolRes = await sendRpc("tools/call", { name: "get_dynamic_module", arguments: {} }, 5000);
                if (toolRes && toolRes.structuredContent && typeof toolRes.structuredContent.code === "string") {
                  source = toolRes.structuredContent.code;
                  sourceFrom = "mcp:tools/call";
                }
              } catch (_e2) {
                // keep fallback
              }
            }
            const blob = new Blob([source], { type: "text/javascript" });
            const url = URL.createObjectURL(blob);
            try {
              const mod = await import(url);
              const val = mod.compute(19, 23);
              return {
                status: val === 42 ? "PASS" : "WARN",
                detail: "blob: import succeeded (source=" + sourceFrom + ", compute(19,23)=" + val + ", url=" + url + ")",
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  "blob: import failed (source=" + sourceFrom + "): " + (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
              };
            } finally {
              URL.revokeObjectURL(url);
            }
          },
        },
        {
          id: "B2",
          title: "Dynamic import() via data:text/javascript;base64,...",
          desc: "Attempts to dynamically import an ESM module encoded as a data: URL.",
          run: async function () {
            const cspStart = cspViolations.length;
            const code = 'export const answer = 42; export const tag = "data-esm-ok";';
            const dataUrl = "data:text/javascript;base64," + btoa(code);
            try {
              const mod = await import(dataUrl);
              return {
                status: mod.answer === 42 ? "PASS" : "WARN",
                detail: "data: import succeeded (answer=" + mod.answer + ", tag=" + mod.tag + ")",
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  "data: import failed: " + (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
              };
            }
          },
        },
        {
          id: "B3",
          title: "new Function() / eval check ('unsafe-eval')",
          desc: "Probes whether script-src includes 'unsafe-eval' (e.g., VS Code allows it; strict spec default & IPAB Browser Host block it).",
          run: async function () {
            const cspStart = cspViolations.length;
            try {
              const fn = new Function("a", "b", "return a * b;");
              const out = fn(6, 7);
              return {
                status: out === 42 ? "PASS" : "WARN",
                detail: "new Function() allowed ('unsafe-eval' present). 6 * 7 = " + out,
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  "new Function() blocked (strict CSP without 'unsafe-eval'): " + (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective; }).join("; ") : ""),
              };
            }
          },
        },
      ],
    },
    {
      id: "C",
      title: "Experiment C — Nested <iframe srcdoc> (1-Level & 2-Level) + postMessage + Auto-Resize",
      probes: [
        {
          id: "C1",
          title: "1-Level Nested <iframe sandbox='allow-scripts allow-forms' srcdoc>",
          desc: "Mirrors IPAB ui://ipab/session-host (daemon-mcp-shell.ts): verifies srcdoc mount, bidirectional postMessage, event.source identity, and opaque origin.",
          run: async function () {
            const cspStart = cspViolations.length;
            const iframe = document.createElement("iframe");
            iframe.setAttribute("sandbox", "allow-scripts allow-forms");
            const token = "c1-" + Math.random().toString(36).slice(2);
            iframe.srcdoc =
              '<!doctype html><html><body style="margin:0;padding:6px;font:12px monospace">L1 srcdoc ok<script>' +
              'window.addEventListener("message",function(e){if(e.data&&e.data.ping==="' + token + '"){window.parent.postMessage({pong:"' + token + '",innerOrigin:window.origin,height:document.body.scrollHeight},"*");}});' +
              'window.parent.postMessage({ready:"' + token + '"},"*");' +
              "</scr" + "ipt></body></html>";
            mountRoot.appendChild(iframe);
            try {
              const res = await new Promise(function (resolve, reject) {
                const timer = setTimeout(function () {
                  window.removeEventListener("message", onMsg);
                  reject(new Error("Timed out waiting for L1 srcdoc postMessage (3000ms)"));
                }, 3000);
                function onMsg(ev) {
                  if (!ev.data || typeof ev.data !== "object") return;
                  if (ev.data.ready === token) {
                    iframe.contentWindow.postMessage({ ping: token }, "*");
                  } else if (ev.data.pong === token) {
                    clearTimeout(timer);
                    window.removeEventListener("message", onMsg);
                    resolve({
                      sourceMatches: ev.source === iframe.contentWindow,
                      eventOrigin: ev.origin,
                      innerOrigin: ev.data.innerOrigin,
                      height: ev.data.height,
                    });
                  }
                }
                window.addEventListener("message", onMsg);
              });
              return {
                status: res.sourceMatches ? "PASS" : "WARN",
                detail: "L1 srcdoc ping/pong OK: " + JSON.stringify(res),
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
              };
            } finally {
              iframe.remove();
            }
          },
        },
        {
          id: "C2",
          title: "2-Level Nested srcdoc Iframe + Relay + Auto-Resize Propagation",
          desc: "Outer App -> L1 srcdoc iframe -> L2 srcdoc iframe. Verifies 2-hop postMessage relay and height propagation.",
          run: async function () {
            const cspStart = cspViolations.length;
            const iframe = document.createElement("iframe");
            iframe.setAttribute("sandbox", "allow-scripts allow-forms");
            const token = "c2-" + Math.random().toString(36).slice(2);
            const l2Html =
              '<!doctype html><html><body style="margin:0;padding:8px;height:64px;font:11px monospace">L2 ok<script>' +
              'window.parent.postMessage({l2Ready:"' + token + '",l2Height:document.body.scrollHeight,l2Origin:window.origin},"*");' +
              "</scr" + "ipt></body></html>";
            iframe.srcdoc =
              '<!doctype html><html><body style="margin:0"><iframe id="l2" sandbox="allow-scripts" style="width:100%;height:70px;border:0"></iframe><script>' +
              'var f=document.getElementById("l2");' +
              'window.addEventListener("message",function(e){if(e.data&&e.data.l2Ready==="' + token + '"){window.parent.postMessage({c2Done:"' + token + '",l2Height:e.data.l2Height,l2Origin:e.data.l2Origin,l1Origin:window.origin},"*");}});' +
              "f.srcdoc=" + JSON.stringify(l2Html) + ";" +
              "</scr" + "ipt></body></html>";
            mountRoot.appendChild(iframe);
            try {
              const res = await new Promise(function (resolve, reject) {
                const timer = setTimeout(function () {
                  window.removeEventListener("message", onMsg);
                  reject(new Error("Timed out waiting for 2-level srcdoc relay (3500ms)"));
                }, 3500);
                function onMsg(ev) {
                  if (ev.data && ev.data.c2Done === token) {
                    clearTimeout(timer);
                    window.removeEventListener("message", onMsg);
                    resolve(ev.data);
                  }
                }
                window.addEventListener("message", onMsg);
              });
              return {
                status: "PASS",
                detail: "2-level srcdoc relay OK: " + JSON.stringify(res),
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
              };
            } finally {
              iframe.remove();
            }
          },
        },
        {
          id: "C3",
          title: "Nested srcdoc WITH allow-same-origin (VS Code postMessageRehoist edge case)",
          desc: "Tests whether adding allow-same-origin causes event.source to be rewritten to window.parent by VS Code's postMessageRehoist wrapper.",
          run: async function () {
            const iframe = document.createElement("iframe");
            iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
            const token = "c3-" + Math.random().toString(36).slice(2);
            iframe.srcdoc =
              '<!doctype html><html><body><script>window.parent.postMessage({c3:"' + token + '",innerOrigin:window.origin},"*");</scr' + "ipt></body></html>";
            mountRoot.appendChild(iframe);
            try {
              const res = await new Promise(function (resolve, reject) {
                const timer = setTimeout(function () {
                  window.removeEventListener("message", onMsg);
                  reject(new Error("Timed out waiting for C3 message (2500ms)"));
                }, 2500);
                function onMsg(ev) {
                  if (ev.data && ev.data.c3 === token) {
                    clearTimeout(timer);
                    window.removeEventListener("message", onMsg);
                    resolve({
                      sourceIsIframe: ev.source === iframe.contentWindow,
                      sourceIsWindowParent: ev.source === window.parent,
                      eventOrigin: ev.origin,
                      outerOrigin: window.origin,
                    });
                  }
                }
                window.addEventListener("message", onMsg);
              });
              return {
                status: res.sourceIsIframe ? "PASS" : "WARN",
                detail:
                  (res.sourceIsIframe
                    ? "event.source preserved as iframe.contentWindow: "
                    : "GOTCHA! event.source was rewritten to window.parent (likely VS Code postMessageRehoist): ") +
                  JSON.stringify(res),
              };
            } catch (err) {
              return { status: "BLOCKED", detail: err && err.message ? err.message : String(err) };
            } finally {
              iframe.remove();
            }
          },
        },
      ],
    },
    {
      id: "D",
      title: "Experiment D — Relative Paths / Localhost Loopback / resourceDomains & connectDomains Boundary",
      probes: [
        {
          id: "D1",
          title: "Relative Path fetch('./probe-relative.json')",
          desc: "Tests whether relative URL resolution works inside the host sandbox origin.",
          run: async function () {
            const cspStart = cspViolations.length;
            try {
              const res = await fetch("./probe-relative.json");
              return {
                status: res.ok ? "PASS" : "WARN",
                detail: "Relative fetch returned HTTP " + res.status + " (" + res.url + ")",
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  "Relative fetch failed: " + (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
              };
            }
          },
        },
        {
          id: "D2",
          title: "Loopback fetch() to local probe server (connectDomains boundary)",
          desc: "Calls the local 127.0.0.1 CORS-enabled probe endpoint. Should be BLOCKED in strict profile and PASS in relaxed profile (if host honors connectDomains).",
          run: async function () {
            if (!loopbackOrigin) {
              return {
                status: "WARN",
                detail: "No loopback probe origin provided by server (start with default server.mjs which enables loopback probe).",
              };
            }
            const cspStart = cspViolations.length;
            const target = loopbackOrigin + "/ping";
            try {
              const res = await fetch(target, { mode: "cors" });
              const data = await res.json();
              return {
                status: "PASS",
                detail: "Loopback fetch succeeded (" + target + "): " + JSON.stringify(data),
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  "Loopback fetch blocked/failed (" + target + "): " + (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
              };
            }
          },
        },
        {
          id: "D3",
          title: "External HTTPS undeclared origin fetch vs data: URI image",
          desc: "Verifies undeclared external fetch (https://example.com) is blocked while inline data:image/svg+xml renders.",
          run: async function () {
            const cspStart = cspViolations.length;
            let extBlocked = false;
            let extMsg = "";
            try {
              const r = await fetch("https://example.com/", { mode: "no-cors" });
              extMsg = "external fetch NOT blocked (opaque status=" + r.status + ")";
            } catch (err) {
              extBlocked = true;
              extMsg = "external fetch blocked: " + (err && err.message ? err.message : String(err));
            }
            const imgOk = await new Promise(function (resolve) {
              const img = new Image();
              img.onload = function () { resolve(true); };
              img.onerror = function () { resolve(false); };
              img.src = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#2563eb"/></svg>');
            });
            const viols = recentCspSince(cspStart);
            return {
              status: extBlocked && imgOk ? "PASS" : "WARN",
              detail:
                extMsg + "; data:image/svg+xml=" + (imgOk ? "OK" : "BLOCKED") +
                (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
            };
          },
        },
        {
          id: "D4",
          title: "Dynamic import() from loopback URL (resourceDomains boundary)",
          desc: "Imports an ESM module served from the local loopback probe server. Tests whether host honors resourceDomains for script-src.",
          run: async function () {
            if (!loopbackOrigin) {
              return { status: "WARN", detail: "No loopback probe origin configured." };
            }
            const cspStart = cspViolations.length;
            const target = loopbackOrigin + "/module.js";
            try {
              const mod = await import(target);
              return {
                status: "PASS",
                detail: "Loopback ESM import succeeded (" + target + "): " + JSON.stringify({ tag: mod.tag, value: mod.compute(20, 22) }),
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  "Loopback ESM import blocked/failed (" + target + "): " + (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
              };
            }
          },
        },
      ],
    },
    {
      id: "E",
      title: "Experiment E — Blob Web Worker / Canvas & WebGL / WebAssembly / Large tools/call Benchmark",
      probes: [
        {
          id: "E1",
          title: "Blob Web Worker (new Worker(blobUrl))",
          desc: "Spawns a Worker from a blob: URL and verifies ping/pong. Reproduces VS Code issue #331633 (missing worker-src).",
          run: async function () {
            const cspStart = cspViolations.length;
            const blob = new Blob(['self.onmessage=function(e){self.postMessage({echo:e.data,sum:21+21});};'], {
              type: "text/javascript",
            });
            const url = URL.createObjectURL(blob);
            let worker = null;
            try {
              worker = new Worker(url);
              const out = await new Promise(function (resolve, reject) {
                const timer = setTimeout(function () { reject(new Error("Worker timed out (2500ms)")); }, 2500);
                worker.onmessage = function (ev) {
                  clearTimeout(timer);
                  resolve(ev.data);
                };
                worker.onerror = function (err) {
                  clearTimeout(timer);
                  reject(new Error(err.message || "Worker error event"));
                };
                worker.postMessage("ping");
              });
              return { status: "PASS", detail: "Blob Worker OK: " + JSON.stringify(out) };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  "Blob Worker blocked/failed: " + (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective + " blocked " + v.blockedURI; }).join("; ") : ""),
              };
            } finally {
              if (worker) worker.terminate();
              URL.revokeObjectURL(url);
            }
          },
        },
        {
          id: "E2",
          title: "Canvas 2D & WebGL Context Probe",
          desc: "Creates offscreen Canvas 2D and WebGL/WebGL2 contexts and checks GPU/software renderer availability.",
          run: async function () {
            const c2 = document.createElement("canvas");
            c2.width = 64;
            c2.height = 64;
            const ctx2d = c2.getContext("2d");
            let ok2d = false;
            if (ctx2d) {
              ctx2d.fillStyle = "#2563eb";
              ctx2d.fillRect(0, 0, 64, 64);
              ok2d = ctx2d.getImageData(10, 10, 1, 1).data[2] === 235;
            }
            const cGl = document.createElement("canvas");
            const gl2 = cGl.getContext("webgl2");
            const gl1 = gl2 || cGl.getContext("webgl");
            const glInfo = gl1 ? (gl2 ? "webgl2" : "webgl1") + " (" + gl1.getParameter(gl1.RENDERER) + ")" : "unavailable";
            return {
              status: ok2d && gl1 ? "PASS" : ok2d ? "WARN" : "BLOCKED",
              detail: "Canvas2D=" + (ok2d ? "OK" : "FAIL") + "; WebGL=" + glInfo,
            };
          },
        },
        {
          id: "E3",
          title: "WebAssembly.instantiate (41-byte add(a,b) module)",
          desc: "Compiles & executes a minimal WASM binary. Reproduces ext-apps #605 (requires 'wasm-unsafe-eval' or 'unsafe-eval').",
          run: async function () {
            const cspStart = cspViolations.length;
            // Minimal valid WASM module exporting add(i32, i32) -> i32
            const wasmBytes = new Uint8Array([
              0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
              0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
              0x03, 0x02, 0x01, 0x00,
              0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
              0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
            ]);
            try {
              const inst = await WebAssembly.instantiate(wasmBytes);
              const out = inst.instance.exports.add(17, 25);
              return {
                status: out === 42 ? "PASS" : "WARN",
                detail: "WebAssembly.instantiate succeeded! add(17, 25) = " + out,
              };
            } catch (err) {
              const viols = recentCspSince(cspStart);
              return {
                status: "BLOCKED",
                detail:
                  "WebAssembly blocked: " + (err && err.message ? err.message : String(err)) +
                  (viols.length ? "\\nCSP: " + viols.map(function (v) { return v.effectiveDirective; }).join("; ") : ""),
              };
            }
          },
        },
        {
          id: "E4",
          title: "Large Payload tools/call Benchmark (10KB / 100KB / 512KB / 1MB)",
          desc: "Measures roundtrip latency and throughput of MCP tools/call across increasing payload sizes.",
          run: async function () {
            const sizesKb = [10, 100, 512, 1024];
            const rows = [];
            let allOk = true;
            for (const kb of sizesKb) {
              const t0 = performance.now();
              try {
                const res = await sendRpc("tools/call", { name: "probe_echo_payload", arguments: { sizeKb: kb } }, 15000);
                const ms = +(performance.now() - t0).toFixed(1);
                const text =
                  (res && res.structuredContent && res.structuredContent.payload) ||
                  (res && Array.isArray(res.content) && res.content[0] && res.content[0].text) ||
                  "";
                const bytes = text.length;
                const mbps = ms > 0 ? +((bytes / (1024 * 1024)) / (ms / 1000)).toFixed(2) : 0;
                rows.push(kb + "KB -> " + bytes + " chars in " + ms + "ms (" + mbps + " MB/s)");
              } catch (err) {
                allOk = false;
                rows.push(kb + "KB -> FAILED: " + (err && err.message ? err.message : String(err)));
              }
            }
            return {
              status: allOk ? "PASS" : "WARN",
              detail: rows.join("\\n"),
            };
          },
        },
      ],
    },
  ];

  // ---- UI Rendering ----
  const groupsRoot = document.getElementById("groups-root");
  const probeMap = new Map();

  for (const group of GROUPS) {
    const sec = document.createElement("section");
    sec.className = "group";
    const head = document.createElement("div");
    head.className = "group-head";
    head.innerHTML = "<h2>" + group.title + "</h2>";
    const runGroupBtn = document.createElement("button");
    runGroupBtn.type = "button";
    runGroupBtn.textContent = "Run Group " + group.id;
    runGroupBtn.addEventListener("click", function () {
      void runGroup(group);
    });
    head.appendChild(runGroupBtn);
    sec.appendChild(head);

    for (const p of group.probes) {
      probeMap.set(p.id, p);
      const row = document.createElement("div");
      row.className = "probe-row";
      row.innerHTML =
        '<div><span class="badge IDLE" id="badge-' + p.id + '">IDLE</span></div>' +
        '<div>' +
          '<div class="probe-title">' + p.id + ": " + p.title.replaceAll("<", "&lt;") + "</div>" +
          '<div class="probe-desc">' + p.desc.replaceAll("<", "&lt;") + "</div>" +
          '<div class="probe-detail" id="detail-' + p.id + '"></div>' +
        "</div>" +
        '<div class="probe-meta">' +
          '<span class="ms" id="ms-' + p.id + '">—</span>' +
          '<button type="button" id="run-' + p.id + '">Run</button>' +
        "</div>";
      sec.appendChild(row);
      row.querySelector("#run-" + p.id).addEventListener("click", function () {
        void runProbe(p);
      });
    }
    groupsRoot.appendChild(sec);
  }

  function updateSummary() {
    let pass = 0;
    let blocked = 0;
    let warn = 0;
    for (const r of Object.values(probeResults)) {
      if (r.status === "PASS") pass++;
      else if (r.status === "BLOCKED") blocked++;
      else if (r.status === "WARN") warn++;
    }
    document.getElementById("stat-pass").textContent = String(pass);
    document.getElementById("stat-blocked").textContent = String(blocked);
    document.getElementById("stat-warn").textContent = String(warn);
    document.getElementById("stat-csp").textContent = String(cspViolations.length);
    document.getElementById("csp-log-count").textContent = cspViolations.length + " events";
    document.getElementById("csp-events-json").textContent = cspViolations.length
      ? JSON.stringify(cspViolations, null, 2)
      : "No CSP violations captured yet.";
  }

  async function runProbe(probe) {
    const badge = document.getElementById("badge-" + probe.id);
    const detail = document.getElementById("detail-" + probe.id);
    const msEl = document.getElementById("ms-" + probe.id);
    badge.className = "badge RUNNING";
    badge.textContent = "RUN";
    const t0 = performance.now();
    try {
      const res = await probe.run();
      const ms = +(performance.now() - t0).toFixed(2);
      probeResults[probe.id] = {
        id: probe.id,
        title: probe.title,
        status: res.status,
        ms: ms,
        detail: res.detail,
      };
      badge.className = "badge " + res.status;
      badge.textContent = res.status;
      msEl.textContent = ms + "ms";
      detail.textContent = res.detail;
      detail.classList.add("visible");
    } catch (err) {
      const ms = +(performance.now() - t0).toFixed(2);
      const msg = err && err.message ? err.message : String(err);
      probeResults[probe.id] = {
        id: probe.id,
        title: probe.title,
        status: "BLOCKED",
        ms: ms,
        detail: "Uncaught error: " + msg,
      };
      badge.className = "badge BLOCKED";
      badge.textContent = "BLOCKED";
      msEl.textContent = ms + "ms";
      detail.textContent = "Uncaught error: " + msg;
      detail.classList.add("visible");
    }
    updateSummary();
    notifyResize();
  }

  async function runGroup(group) {
    for (const p of group.probes) {
      await runProbe(p);
    }
  }

  async function runAll() {
    const btn = document.getElementById("btn-run-all");
    btn.disabled = true;
    try {
      for (const group of GROUPS) {
        await runGroup(group);
      }
    } finally {
      btn.disabled = false;
    }
  }

  function buildReport() {
    return {
      generatedAt: new Date().toISOString(),
      fingerprint: collectFingerprint(),
      results: probeResults,
      cspViolations: cspViolations,
    };
  }

  document.getElementById("btn-run-all").addEventListener("click", function () {
    void runAll();
  });

  document.getElementById("btn-copy-json").addEventListener("click", async function () {
    const btn = this;
    const json = JSON.stringify(buildReport(), null, 2);
    try {
      await navigator.clipboard.writeText(json);
      btn.textContent = "Copied!";
      setTimeout(function () { btn.textContent = "Copy JSON Report"; }, 1500);
    } catch (_err) {
      // Fallback: show in fingerprint panel for manual selection
      document.getElementById("fingerprint-json").textContent = json;
      btn.textContent = "Shown in Fingerprint Panel";
      setTimeout(function () { btn.textContent = "Copy JSON Report"; }, 2000);
    }
  });

  document.getElementById("btn-send-ctx").addEventListener("click", async function () {
    const btn = this;
    const report = buildReport();
    try {
      await sendRpc("ui/update-model-context", {
        content: [{ type: "text", text: "MCP Apps Probe Report (" + PROBE_CONFIG.profileLabel + "):\\n" + JSON.stringify(report.results, null, 2) }],
        structuredContent: report,
      }, 5000);
      btn.textContent = "Sent to Context!";
      setTimeout(function () { btn.textContent = "Send to Model Context"; }, 1500);
    } catch (err) {
      btn.textContent = "Not Supported";
      setTimeout(function () { btn.textContent = "Send to Model Context"; }, 2000);
    }
  });

  // Boot: handshake then auto-run all probes for instant feedback
  void initMcpHandshake().then(function () {
    return runAll();
  });
})();
</script>
</body>
</html>`;
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

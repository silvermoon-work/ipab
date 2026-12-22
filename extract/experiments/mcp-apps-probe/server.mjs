#!/usr/bin/env node
/**
 * Zero-dependency MCP Apps Capability Probe & Benchmark Server.
 *
 * Usage:
 *   node extract/experiments/mcp-apps-probe/server.mjs              # stdio MCP server (for VS Code / Claude Desktop)
 *   node extract/experiments/mcp-apps-probe/server.mjs --http 3947  # Streamable HTTP (/mcp) + Multi-Host CSP Simulator (/)
 */

import http from "node:http";
import readline from "node:readline";
import { renderProbeHtml } from "./probe-html.mjs";

const MCP_APPS_MIME = "text/html;profile=mcp-app";
const MCP_APPS_EXT_ID = "io.modelcontextprotocol/ui";
const SERVER_INFO = { name: "mcp-apps-capability-probe", version: "0.1.0" };

const DYNAMIC_MODULE_SOURCE = `
export const tag = "mcp-probe-esm-v1";
export function compute(a, b) {
  return Number(a) + Number(b);
}
export function createBadge(label) {
  return "[probe:" + String(label) + "]";
}
`.trim();

/**
 * Starts a tiny local CORS-enabled HTTP server on 127.0.0.1:0 so Experiment D
 * can test connectDomains / resourceDomains without external internet access.
 */
function startLoopbackProbeServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const corsHeaders = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-headers": "*",
        "cache-control": "no-store",
      };
      if (req.method === "OPTIONS") {
        res.writeHead(204, corsHeaders).end();
        return;
      }
      if (url.pathname === "/ping") {
        res
          .writeHead(200, {
            ...corsHeaders,
            "content-type": "application/json; charset=utf-8",
          })
          .end(
            JSON.stringify({
              ok: true,
              source: "loopback-probe-server",
              ts: new Date().toISOString(),
            }),
          );
        return;
      }
      if (url.pathname === "/module.js") {
        res
          .writeHead(200, {
            ...corsHeaders,
            "content-type": "text/javascript; charset=utf-8",
          })
          .end(DYNAMIC_MODULE_SOURCE);
        return;
      }
      res
        .writeHead(404, {
          ...corsHeaders,
          "content-type": "text/plain; charset=utf-8",
        })
        .end("Not Found");
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        server,
        origin: `http://127.0.0.1:${String(port)}`,
      });
    });
  });
}

function createMcpHandlers(loopbackOrigin) {
  const strictCsp = {
    connectDomains: [],
    resourceDomains: [],
    frameDomains: [],
    baseUriDomains: [],
  };
  const relaxedCsp = {
    connectDomains: [loopbackOrigin],
    resourceDomains: [loopbackOrigin],
    frameDomains: [loopbackOrigin],
    baseUriDomains: [],
  };

  const resources = [
    {
      uri: "ui://probe/strict",
      name: "MCP Apps Capability Probe (Strict CSP)",
      description:
        "Runs Experiments A-E under empty CSP arrays (connectDomains=[], resourceDomains=[], frameDomains=[]).",
      mimeType: MCP_APPS_MIME,
      _meta: { ui: { csp: strictCsp, prefersBorder: true } },
    },
    {
      uri: "ui://probe/relaxed",
      name: "MCP Apps Capability Probe (Relaxed CSP)",
      description:
        "Runs Experiments A-E with the local loopback probe server declared in connectDomains/resourceDomains/frameDomains.",
      mimeType: MCP_APPS_MIME,
      _meta: { ui: { csp: relaxedCsp, prefersBorder: true } },
    },
    {
      uri: "probe://modules/math-widget.js",
      name: "Dynamic ESM Probe Module",
      description: "Sample ESM JavaScript module for Experiment B.",
      mimeType: "text/javascript",
    },
  ];

  const tools = [
    {
      name: "open_capability_probe",
      description:
        "Open the MCP Apps Capability Probe & Benchmark Suite (Strict CSP profile: empty CSP domains).",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: {
          resourceUri: "ui://probe/strict",
          visibility: ["model", "app"],
        },
        "ui/resourceUri": "ui://probe/strict",
      },
    },
    {
      name: "open_relaxed_probe",
      description:
        "Open the MCP Apps Capability Probe & Benchmark Suite (Relaxed CSP profile: declares local loopback origin in connectDomains/resourceDomains/frameDomains).",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: {
          resourceUri: "ui://probe/relaxed",
          visibility: ["model", "app"],
        },
        "ui/resourceUri": "ui://probe/relaxed",
      },
    },
    {
      name: "get_dynamic_module",
      description:
        "Return an ESM JavaScript module string for Experiment B (dynamic import via blob:/data:).",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["model", "app"] },
      },
    },
    {
      name: "probe_echo_payload",
      description:
        "Return a deterministic payload of requested sizeKb (1..4096) to benchmark MCP tools/call throughput.",
      inputSchema: {
        type: "object",
        properties: {
          sizeKb: {
            type: "number",
            description: "Payload size in KiB (1 to 4096).",
            default: 100,
          },
        },
        additionalProperties: false,
      },
      _meta: {
        ui: { visibility: ["model", "app"] },
      },
    },
  ];

  function handleJsonRpc(msg) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
      return {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
      };
    }

    const hasId =
      Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    const id = msg.id;
    const method = msg.method;
    const params =
      msg.params && typeof msg.params === "object" ? msg.params : {};

    if (!hasId) {
      // Notification (e.g., notifications/initialized) — no response
      return null;
    }

    if (method === "initialize") {
      const requestedVersion =
        typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : "2025-03-26";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
            extensions: {
              [MCP_APPS_EXT_ID]: { mimeTypes: [MCP_APPS_MIME] },
            },
          },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "resources/list") {
      return { jsonrpc: "2.0", id, result: { resources } };
    }

    if (method === "resources/read") {
      const uri = typeof params.uri === "string" ? params.uri : "";
      if (uri === "ui://probe/strict") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: MCP_APPS_MIME,
                text: renderProbeHtml({
                  profileLabel: "strict",
                  loopbackOrigin,
                  declaredCsp: strictCsp,
                }),
                _meta: { ui: { csp: strictCsp, prefersBorder: true } },
              },
            ],
          },
        };
      }
      if (uri === "ui://probe/relaxed") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: MCP_APPS_MIME,
                text: renderProbeHtml({
                  profileLabel: "relaxed",
                  loopbackOrigin,
                  declaredCsp: relaxedCsp,
                }),
                _meta: { ui: { csp: relaxedCsp, prefersBorder: true } },
              },
            ],
          },
        };
      }
      if (uri === "probe://modules/math-widget.js") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            contents: [
              {
                uri,
                mimeType: "text/javascript",
                text: DYNAMIC_MODULE_SOURCE,
              },
            ],
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32002, message: `Resource not found: ${uri}` },
      };
    }

    if (method === "tools/list") {
      return { jsonrpc: "2.0", id, result: { tools } };
    }

    if (method === "tools/call") {
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object"
          ? params.arguments
          : {};

      if (name === "open_capability_probe") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `Opened MCP Apps Capability Probe (strict CSP). Loopback probe server: ${loopbackOrigin}`,
              },
            ],
            structuredContent: {
              profile: "strict",
              loopbackOrigin,
              csp: strictCsp,
            },
          },
        };
      }

      if (name === "open_relaxed_probe") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `Opened MCP Apps Capability Probe (relaxed CSP). Loopback probe server: ${loopbackOrigin}`,
              },
            ],
            structuredContent: {
              profile: "relaxed",
              loopbackOrigin,
              csp: relaxedCsp,
            },
          },
        };
      }

      if (name === "get_dynamic_module") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: DYNAMIC_MODULE_SOURCE }],
            structuredContent: {
              mimeType: "text/javascript",
              code: DYNAMIC_MODULE_SOURCE,
            },
          },
        };
      }

      if (name === "probe_echo_payload") {
        const rawKb = typeof args.sizeKb === "number" ? args.sizeKb : 100;
        const sizeKb = Math.max(1, Math.min(4096, Math.floor(rawKb)));
        const targetBytes = sizeKb * 1024;
        const payload = "A".repeat(targetBytes);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: `Generated ${String(targetBytes)} byte payload (${String(sizeKb)} KiB).`,
              },
            ],
            structuredContent: {
              sizeKb,
              bytes: targetBytes,
              payload,
            },
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Unknown tool: ${name}` },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    };
  }

  return { handleJsonRpc, strictCsp, relaxedCsp };
}

function buildSimulatedCsp(hostMode, csp) {
  const rd = (csp.resourceDomains || []).join(" ");
  const cd = (csp.connectDomains || []).join(" ");
  const fd = (csp.frameDomains || []).join(" ");
  const bd = (csp.baseUriDomains || []).join(" ");

  if (hostMode === "vscode") {
    return [
      "default-src 'none'",
      `script-src 'self' 'unsafe-inline' 'unsafe-eval' ${rd}`.trim(),
      `style-src 'self' 'unsafe-inline' 'unsafe-eval' ${rd}`.trim(),
      `connect-src 'self' ${cd}`.trim(),
      `img-src 'self' data: ${rd}`.trim(),
      `font-src 'self' ${rd}`.trim(),
      `media-src 'self' data: ${rd}`.trim(),
      `frame-src ${fd || "'none'"}`,
      "object-src 'none'",
      `base-uri ${bd || "'self'"}`,
    ].join("; ");
  }

  if (hostMode === "ipab-browser") {
    const extra = rd ? ` ${rd}` : "";
    return [
      "default-src 'none'",
      `script-src 'unsafe-inline'${extra}`,
      `style-src 'unsafe-inline'${extra}`,
      `img-src data: blob:${extra}`,
      `font-src data:${extra}`,
      `media-src data: blob:${extra}`,
      `connect-src ${cd || "'none'"}`,
      `frame-src ${fd || "'none'"}`,
      `base-uri ${bd || "'none'"}`,
      "form-action 'none'",
      "frame-ancestors 'self'",
    ].join("; ");
  }

  if (hostMode === "basic-host") {
    return [
      "default-src 'self' 'unsafe-inline'",
      `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${rd}`.trim(),
      `style-src 'self' 'unsafe-inline' blob: data: ${rd}`.trim(),
      `img-src 'self' data: blob: ${rd}`.trim(),
      `font-src 'self' data: blob: ${rd}`.trim(),
      `media-src 'self' data: blob: ${rd}`.trim(),
      `connect-src 'self' ${cd}`.trim(),
      `worker-src 'self' blob: ${rd}`.trim(),
      `frame-src ${fd || "'none'"}`,
      "object-src 'none'",
      `base-uri ${bd || "'none'"}`,
    ].join("; ");
  }

  // spec-default (SEP-1865 2026-01-26)
  return [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' ${rd}`.trim(),
    `style-src 'self' 'unsafe-inline' ${rd}`.trim(),
    `connect-src 'self' ${cd}`.trim(),
    `img-src 'self' data: ${rd}`.trim(),
    `font-src 'self' ${rd}`.trim(),
    `media-src 'self' data: ${rd}`.trim(),
    `frame-src ${fd || "'none'"}`,
    "object-src 'none'",
    `base-uri ${bd || "'self'"}`,
  ].join("; ");
}

function renderSimulatorHostPage() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>MCP Apps Multi-Host CSP Simulator</title>
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1217; color: #e6ebf2; }
  .shell { display: flex; flex-direction: column; height: 100%; }
  .bar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 10px 14px; background: #171c24; border-bottom: 1px solid #2b3342; font-size: 13px; }
  select, button { font: inherit; font-size: 12px; padding: 5px 9px; border-radius: 6px; border: 1px solid #334155; background: #0f172a; color: #e6ebf2; cursor: pointer; }
  button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  .csp-preview { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #94a3b8; padding: 6px 14px; background: #11161f; border-bottom: 1px solid #232b38; word-break: break-all; }
  iframe { flex: 1 1 auto; width: 100%; border: 0; background: #14171c; }
</style>
</head>
<body>
<div class="shell">
  <div class="bar">
    <strong>MCP Apps Host Simulator</strong>
    <label>Host Policy:
      <select id="host-mode">
        <option value="ipab-browser">IPAB Browser Host (daemon-browser-host.ts)</option>
        <option value="vscode">VS Code (chatMcpAppModel.ts)</option>
        <option value="spec-default">MCP Apps Spec Default (2026-01-26)</option>
        <option value="basic-host">ext-apps basic-host (serve.ts)</option>
      </select>
    </label>
    <label>Resource Profile:
      <select id="resource-profile">
        <option value="strict">ui://probe/strict (empty CSP)</option>
        <option value="relaxed">ui://probe/relaxed (loopback declared)</option>
      </select>
    </label>
    <button id="btn-reload" class="primary" type="button">Load View</button>
  </div>
  <div class="csp-preview" id="csp-preview">CSP: loading...</div>
  <iframe id="sim-frame" sandbox="allow-scripts allow-forms"></iframe>
</div>
<script>
(function () {
  const frame = document.getElementById("sim-frame");
  const modeSel = document.getElementById("host-mode");
  const profSel = document.getElementById("resource-profile");
  const cspEl = document.getElementById("csp-preview");

  function loadView() {
    const mode = modeSel.value;
    const profile = profSel.value;
    // Match real sandbox attributes per host
    if (mode === "ipab-browser") {
      frame.setAttribute("sandbox", "allow-scripts allow-forms");
    } else {
      frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
    }
    const url = "/sim/view?mode=" + encodeURIComponent(mode) + "&profile=" + encodeURIComponent(profile) + "&t=" + Date.now();
    fetch("/sim/csp?mode=" + encodeURIComponent(mode) + "&profile=" + encodeURIComponent(profile))
      .then(function (r) { return r.json(); })
      .then(function (d) { cspEl.textContent = "Sandbox: [" + frame.getAttribute("sandbox") + "] | CSP: " + d.csp; });
    frame.src = url;
  }

  window.addEventListener("message", async function (event) {
    if (event.source !== frame.contentWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;
    if (!hasId) return;

    if (msg.method === "ui/initialize") {
      frame.contentWindow.postMessage({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "simulator-" + modeSel.value, version: "0.1.0" },
          hostCapabilities: {
            serverTools: {},
            serverResources: {},
            updateModelContext: {},
          },
          hostContext: { theme: "dark", displayMode: "inline" },
        },
      }, "*");
      return;
    }

    if (msg.method === "ui/update-model-context") {
      frame.contentWindow.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
      return;
    }

    if (msg.method === "tools/call" || msg.method === "resources/read") {
      const res = await fetch("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(msg),
      });
      const json = await res.json();
      frame.contentWindow.postMessage(json, "*");
      return;
    }

    frame.contentWindow.postMessage({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "Unsupported method: " + msg.method },
    }, "*");
  });

  document.getElementById("btn-reload").addEventListener("click", loadView);
  loadView();
})();
</script>
</body>
</html>`;
}

async function runStdio(handleJsonRpc) {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }) + "\n",
      );
      return;
    }
    const response = handleJsonRpc(parsed);
    if (response !== null) {
      process.stdout.write(JSON.stringify(response) + "\n");
    }
  });
}

async function runHttp(port, handlers, loopbackOrigin) {
  const { handleJsonRpc, strictCsp, relaxedCsp } = handlers;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", `http://127.0.0.1:${String(port)}`);

    if (req.method === "GET" && url.pathname === "/") {
      res
        .writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        })
        .end(renderSimulatorHostPage());
      return;
    }

    if (req.method === "GET" && url.pathname === "/sim/csp") {
      const mode = url.searchParams.get("mode") || "spec-default";
      const profile = url.searchParams.get("profile") || "strict";
      const cspObj = profile === "relaxed" ? relaxedCsp : strictCsp;
      res
        .writeHead(200, { "content-type": "application/json; charset=utf-8" })
        .end(
          JSON.stringify({
            mode,
            profile,
            csp: buildSimulatedCsp(mode, cspObj),
          }),
        );
      return;
    }

    if (req.method === "GET" && url.pathname === "/sim/view") {
      const mode = url.searchParams.get("mode") || "spec-default";
      const profile = url.searchParams.get("profile") || "strict";
      const cspObj = profile === "relaxed" ? relaxedCsp : strictCsp;
      const html = renderProbeHtml({
        profileLabel: `${profile} (sim:${mode})`,
        loopbackOrigin,
        declaredCsp: cspObj,
      });
      res
        .writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": buildSimulatedCsp(mode, cspObj),
        })
        .end(html);
      return;
    }

    if (req.method === "POST" && url.pathname === "/mcp") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        let parsed;
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          res
            .writeHead(400, {
              "content-type": "application/json; charset=utf-8",
            })
            .end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: { code: -32700, message: "Parse error" },
              }),
            );
          return;
        }
        const response = handleJsonRpc(parsed);
        if (response === null) {
          res.writeHead(202).end();
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json; charset=utf-8" })
          .end(JSON.stringify(response));
      });
      return;
    }

    res
      .writeHead(404, { "content-type": "text/plain; charset=utf-8" })
      .end("Not Found");
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  console.error(
    `[mcp-apps-probe] Multi-Host Simulator: http://127.0.0.1:${String(port)}/`,
  );
  console.error(
    `[mcp-apps-probe] Streamable HTTP MCP:  http://127.0.0.1:${String(port)}/mcp`,
  );
  console.error(`[mcp-apps-probe] Loopback Probe Origin: ${loopbackOrigin}`);
}

async function main() {
  const args = process.argv.slice(2);
  const httpIdx = args.indexOf("--http");
  const { origin: loopbackOrigin } = await startLoopbackProbeServer();
  const handlers = createMcpHandlers(loopbackOrigin);

  if (httpIdx !== -1) {
    const portArg = args[httpIdx + 1];
    const port = portArg ? Number.parseInt(portArg, 10) : 3947;
    await runHttp(
      Number.isFinite(port) ? port : 3947,
      handlers,
      loopbackOrigin,
    );
  } else {
    await runStdio(handlers.handleJsonRpc);
  }
}

void main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

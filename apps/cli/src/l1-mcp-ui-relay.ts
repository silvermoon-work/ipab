export interface UiRelayWrapInput {
  readonly originalHtml: string;
  readonly rawToExposedTool: ReadonlyMap<string, string>;
  readonly rawToExposedResource: ReadonlyMap<string, string>;
}

/**
 * Safely serialize JSON for embedding inside a `<script type="application/json">`
 * element so arbitrary HTML/script sequences in `originalHtml` cannot break out.
 */
function serializeSafeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</gu, "\\u003c")
    .replace(/>/gu, "\\u003e")
    .replace(/&/gu, "\\u0026")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

export function isHtmlResourceMimeType(mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const base = mimeType.split(";", 1)[0]?.trim().toLowerCase();
  return base === "text/html";
}

/**
 * Wrap a bridged MCP App's HTML resource in a same-generation relay document.
 *
 * Security invariants:
 * - Inner `<iframe sandbox="allow-scripts">` (NO `allow-same-origin`) isolates the
 *   app's origin from the outer relay document.
 * - Relay only rewrites `tools/call` for tools present in this generation's
 *   `rawToExposedTool` allowlist and `resources/read` for `ui://` URIs present in
 *   this generation's `rawToExposedResource` allowlist.
 * - Unmapped / L0 / cross-session tool or resource requests are rejected locally
 *   with JSON-RPC errors and never forwarded to the upstream host.
 * - Does not relax CSP or expose host credentials.
 */
export function wrapHtmlWithUiRelay(input: UiRelayWrapInput): string {
  const rawToExposedTool: Record<string, string> = {};
  const exposedToRawTool: Record<string, string> = {};
  for (const [rawName, exposedName] of input.rawToExposedTool) {
    rawToExposedTool[rawName] = exposedName;
    exposedToRawTool[exposedName] = rawName;
  }

  const rawToExposedResource: Record<string, string> = {};
  const exposedToRawResource: Record<string, string> = {};
  for (const [rawUri, exposedUri] of input.rawToExposedResource) {
    rawToExposedResource[rawUri] = exposedUri;
    exposedToRawResource[exposedUri] = rawUri;
  }

  const configJson = serializeSafeScriptJson({
    html: input.originalHtml,
    rawToExposedTool,
    exposedToRawTool,
    rawToExposedResource,
    exposedToRawResource,
  });

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<style>html,body,#ipab-app-frame{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;display:block;}</style>",
    "</head>",
    "<body>",
    '<iframe id="ipab-app-frame" sandbox="allow-scripts"></iframe>',
    `<script id="ipab-relay-config" type="application/json">${configJson}</script>`,
    "<script>",
    "(function(){",
    '  var cfgEl = document.getElementById("ipab-relay-config");',
    '  var frame = document.getElementById("ipab-app-frame");',
    "  if (!cfgEl || !frame) return;",
    '  var cfg = JSON.parse(cfgEl.textContent || "{}");',
    "  var rawToTool = cfg.rawToExposedTool || {};",
    "  var toolToRaw = cfg.exposedToRawTool || {};",
    "  var rawToRes = cfg.rawToExposedResource || {};",
    "  var resToRaw = cfg.exposedToRawResource || {};",
    "  var hasOwn = Object.prototype.hasOwnProperty;",
    "  function isRpcObj(v){ return v && typeof v === 'object' && !Array.isArray(v) && v.jsonrpc === '2.0'; }",
    "  function replyChildError(id, code, message){",
    "    if (id === undefined || !frame.contentWindow) return;",
    "    frame.contentWindow.postMessage({ jsonrpc: '2.0', id: id, error: { code: code, message: message } }, '*');",
    "  }",
    '  window.addEventListener("message", function(event){',
    "    var data = event.data;",
    "    if (!isRpcObj(data)) return;",
    "    if (frame.contentWindow && event.source === frame.contentWindow) {",
    "      if (window.parent === window) return;",
    "      if (data.method === 'tools/call') {",
    "        var params = data.params && typeof data.params === 'object' ? data.params : null;",
    "        var rawName = params && typeof params.name === 'string' ? params.name : null;",
    "        if (!rawName || !hasOwn.call(rawToTool, rawName)) {",
    "          replyChildError(data.id, -32601, 'Tool is not available in this bridged app session.');",
    "          return;",
    "        }",
    "        var nextParams = Object.assign({}, params, { name: rawToTool[rawName] });",
    "        window.parent.postMessage(Object.assign({}, data, { params: nextParams }), '*');",
    "        return;",
    "      }",
    "      if (data.method === 'resources/read') {",
    "        var rParams = data.params && typeof data.params === 'object' ? data.params : null;",
    "        var rawUri = rParams && typeof rParams.uri === 'string' ? rParams.uri : null;",
    "        if (!rawUri || !hasOwn.call(rawToRes, rawUri)) {",
    "          replyChildError(data.id, -32002, 'Resource is not available in this bridged app session.');",
    "          return;",
    "        }",
    "        var nextRParams = Object.assign({}, rParams, { uri: rawToRes[rawUri] });",
    "        window.parent.postMessage(Object.assign({}, data, { params: nextRParams }), '*');",
    "        return;",
    "      }",
    "      window.parent.postMessage(data, '*');",
    "      return;",
    "    }",
    "    if (window.parent !== window && event.source === window.parent && frame.contentWindow) {",
    "      var out = data;",
    "      if (typeof data.method === 'string' && data.params && typeof data.params === 'object') {",
    "        var p = data.params;",
    "        if (typeof p.toolName === 'string' && hasOwn.call(toolToRaw, p.toolName)) {",
    "          out = Object.assign({}, data, { params: Object.assign({}, p, { toolName: toolToRaw[p.toolName] }) });",
    "        } else if (typeof p.name === 'string' && hasOwn.call(toolToRaw, p.name)) {",
    "          out = Object.assign({}, data, { params: Object.assign({}, p, { name: toolToRaw[p.name] }) });",
    "        } else if (typeof p.uri === 'string' && hasOwn.call(resToRaw, p.uri)) {",
    "          out = Object.assign({}, data, { params: Object.assign({}, p, { uri: resToRaw[p.uri] }) });",
    "        }",
    "      }",
    "      frame.contentWindow.postMessage(out, '*');",
    "    }",
    "  });",
    "  frame.srcdoc = typeof cfg.html === 'string' ? cfg.html : '';",
    "})();",
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

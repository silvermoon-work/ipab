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
    "  var CHILD_ALLOWED_REQUESTS = {",
    "    'ui/initialize': true,",
    "    'ui/open-link': true,",
    "    'ui/message': true,",
    "    'ui/update-model-context': true,",
    "    'ui/request-display-mode': true,",
    "    'ping': true",
    "  };",
    "  var CHILD_ALLOWED_NOTIFICATIONS = {",
    "    'ui/notifications/initialized': true,",
    "    'ui/notifications/size-changed': true,",
    "    'ui/size-change': true,",
    "    'notifications/initialized': true,",
    "    'notifications/message': true,",
    "    'notifications/cancelled': true",
    "  };",
    "  var PARENT_ALLOWED_REQUESTS = {",
    "    'ui/resource-teardown': true,",
    "    'ping': true",
    "  };",
    "  var PARENT_ALLOWED_NOTIFICATIONS = {",
    "    'ui/notifications/tool-input': true,",
    "    'ui/notifications/tool-input-partial': true,",
    "    'ui/notifications/tool-result': true,",
    "    'ui/notifications/tool-cancelled': true,",
    "    'ui/notifications/host-context-changed': true,",
    "    'ui/notifications/size-changed': true,",
    "    'notifications/cancelled': true",
    "  };",
    "  var MAX_PENDING = 256;",
    "  var pendingChild = Object.create(null);",
    "  var pendingChildOrder = [];",
    "  var pendingParent = Object.create(null);",
    "  var pendingParentOrder = [];",
    "  function isRpcObj(v){ return v && typeof v === 'object' && !Array.isArray(v) && v.jsonrpc === '2.0'; }",
    "  function hasValidId(v){ return v !== undefined && (v === null || typeof v === 'string' || (typeof v === 'number' && isFinite(v))); }",
    "  function idKey(v){ return (typeof v) + ':' + String(v); }",
    "  function trackPending(map, order, key, entry){",
    "    if (!map[key]) { order.push(key); }",
    "    map[key] = entry;",
    "    while (order.length > MAX_PENDING) {",
    "      var oldest = order.shift();",
    "      if (oldest !== undefined) delete map[oldest];",
    "    }",
    "  }",
    "  function takePending(map, order, key){",
    "    var entry = map[key];",
    "    if (!entry) return null;",
    "    delete map[key];",
    "    var idx = order.indexOf(key);",
    "    if (idx !== -1) order.splice(idx, 1);",
    "    return entry;",
    "  }",
    "  function isResponseMsg(data){",
    "    if (typeof data.method === 'string' || !hasValidId(data.id)) return false;",
    "    var hasRes = hasOwn.call(data, 'result');",
    "    var hasErr = hasOwn.call(data, 'error');",
    "    return hasRes !== hasErr;",
    "  }",
    "  function replyChildError(id, code, message){",
    "    if (!hasValidId(id) || !frame.contentWindow) return;",
    "    frame.contentWindow.postMessage({ jsonrpc: '2.0', id: id, error: { code: code, message: message } }, '*');",
    "  }",
    "  function restoreReadResponse(data, pending){",
    "    if (!hasOwn.call(data, 'result') || !data.result || typeof data.result !== 'object' || !Array.isArray(data.result.contents)) return data;",
    "    var changed = false;",
    "    var nextContents = data.result.contents.map(function(item){",
    "      if (!item || typeof item !== 'object' || typeof item.uri !== 'string') return item;",
    "      var restored = hasOwn.call(resToRaw, item.uri) ? resToRaw[item.uri] : (item.uri === pending.exposedUri ? pending.rawUri : item.uri);",
    "      if (restored === item.uri) return item;",
    "      changed = true;",
    "      return Object.assign({}, item, { uri: restored });",
    "    });",
    "    if (!changed) return data;",
    "    return Object.assign({}, data, { result: Object.assign({}, data.result, { contents: nextContents }) });",
    "  }",
    "  function onMessage(event){",
    "    var data = event.data;",
    "    if (!isRpcObj(data)) return;",
    "    if (frame.contentWindow && event.source === frame.contentWindow) {",
    "      if (window.parent === window) return;",
    "      if (typeof data.method === 'string') {",
    "        var isReq = hasOwn.call(data, 'id');",
    "        if (isReq && !hasValidId(data.id)) return;",
    "        if (data.method === 'tools/call') {",
    "          if (!isReq) return;",
    "          var params = data.params && typeof data.params === 'object' ? data.params : null;",
    "          var rawName = params && typeof params.name === 'string' ? params.name : null;",
    "          if (!rawName || !hasOwn.call(rawToTool, rawName)) {",
    "            replyChildError(data.id, -32601, 'Tool is not available in this bridged app session.');",
    "            return;",
    "          }",
    "          trackPending(pendingChild, pendingChildOrder, idKey(data.id), { method: 'tools/call' });",
    "          var nextParams = Object.assign({}, params, { name: rawToTool[rawName] });",
    "          window.parent.postMessage(Object.assign({}, data, { params: nextParams }), '*');",
    "          return;",
    "        }",
    "        if (data.method === 'resources/read') {",
    "          if (!isReq) return;",
    "          var rParams = data.params && typeof data.params === 'object' ? data.params : null;",
    "          var rawUri = rParams && typeof rParams.uri === 'string' ? rParams.uri : null;",
    "          if (!rawUri || !hasOwn.call(rawToRes, rawUri)) {",
    "            replyChildError(data.id, -32002, 'Resource is not available in this bridged app session.');",
    "            return;",
    "          }",
    "          var exposedUri = rawToRes[rawUri];",
    "          trackPending(pendingChild, pendingChildOrder, idKey(data.id), { method: 'resources/read', rawUri: rawUri, exposedUri: exposedUri });",
    "          var nextRParams = Object.assign({}, rParams, { uri: exposedUri });",
    "          window.parent.postMessage(Object.assign({}, data, { params: nextRParams }), '*');",
    "          return;",
    "        }",
    "        if (isReq) {",
    "          if (!hasOwn.call(CHILD_ALLOWED_REQUESTS, data.method)) {",
    "            replyChildError(data.id, -32601, 'Method is not allowed by bridged app UI relay.');",
    "            return;",
    "          }",
    "          trackPending(pendingChild, pendingChildOrder, idKey(data.id), { method: data.method });",
    "          window.parent.postMessage(data, '*');",
    "          return;",
    "        }",
    "        if (hasOwn.call(CHILD_ALLOWED_NOTIFICATIONS, data.method)) {",
    "          window.parent.postMessage(data, '*');",
    "        }",
    "        return;",
    "      }",
    "      if (isResponseMsg(data)) {",
    "        var matchedParent = takePending(pendingParent, pendingParentOrder, idKey(data.id));",
    "        if (matchedParent) {",
    "          window.parent.postMessage(data, '*');",
    "        }",
    "      }",
    "      return;",
    "    }",
    "    if (window.parent !== window && event.source === window.parent && frame.contentWindow) {",
    "      if (typeof data.method === 'string') {",
    "        var isParentReq = hasOwn.call(data, 'id');",
    "        if (isParentReq) {",
    "          if (!hasValidId(data.id) || !hasOwn.call(PARENT_ALLOWED_REQUESTS, data.method)) return;",
    "          trackPending(pendingParent, pendingParentOrder, idKey(data.id), { method: data.method });",
    "          frame.contentWindow.postMessage(data, '*');",
    "          return;",
    "        }",
    "        if (!hasOwn.call(PARENT_ALLOWED_NOTIFICATIONS, data.method)) return;",
    "        var out = data;",
    "        if (data.params && typeof data.params === 'object') {",
    "          var p = data.params;",
    "          if (typeof p.toolName === 'string' && hasOwn.call(toolToRaw, p.toolName)) {",
    "            out = Object.assign({}, data, { params: Object.assign({}, p, { toolName: toolToRaw[p.toolName] }) });",
    "          } else if (typeof p.name === 'string' && hasOwn.call(toolToRaw, p.name)) {",
    "            out = Object.assign({}, data, { params: Object.assign({}, p, { name: toolToRaw[p.name] }) });",
    "          } else if (typeof p.uri === 'string' && hasOwn.call(resToRaw, p.uri)) {",
    "            out = Object.assign({}, data, { params: Object.assign({}, p, { uri: resToRaw[p.uri] }) });",
    "          }",
    "        }",
    "        frame.contentWindow.postMessage(out, '*');",
    "        return;",
    "      }",
    "      if (isResponseMsg(data)) {",
    "        var matchedChild = takePending(pendingChild, pendingChildOrder, idKey(data.id));",
    "        if (!matchedChild) return;",
    "        var reply = matchedChild.method === 'resources/read' ? restoreReadResponse(data, matchedChild) : data;",
    "        frame.contentWindow.postMessage(reply, '*');",
    "      }",
    "    }",
    "  }",
    "  function cleanup(){",
    '    window.removeEventListener("message", onMessage);',
    "    pendingChild = Object.create(null);",
    "    pendingChildOrder = [];",
    "    pendingParent = Object.create(null);",
    "    pendingParentOrder = [];",
    "  }",
    '  window.addEventListener("message", onMessage);',
    '  window.addEventListener("pagehide", cleanup);',
    '  window.addEventListener("unload", cleanup);',
    "  frame.srcdoc = typeof cfg.html === 'string' ? cfg.html : '';",
    "})();",
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

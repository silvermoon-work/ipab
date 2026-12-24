export const WEB_HOST_SHELL_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>IPAB Activity</title>
  <link rel="stylesheet" href="/assets/shell.css" />
</head>
<body>
  <header class="shell-bar">
    <div class="shell-brand">
      <span class="shell-title">IPAB</span>
      <span id="activity-label" class="shell-activity"></span>
    </div>
    <div class="shell-controls">
      <select id="resource-select" class="shell-select" hidden aria-label="Select UI Resource"></select>
      <span id="status-pill" class="shell-pill shell-pill-pending">Connecting</span>
      <button id="reload-btn" class="shell-btn" type="button">Reload</button>
    </div>
  </header>
  <main class="shell-main">
    <section id="status-panel" class="shell-status" hidden>
      <h2 id="status-heading" class="shell-status-heading"></h2>
      <p id="status-message" class="shell-status-message"></p>
      <button id="retry-btn" class="shell-btn" type="button" hidden>Retry</button>
    </section>
    <iframe
      id="app-frame"
      class="shell-frame"
      sandbox="allow-scripts"
      referrerpolicy="no-referrer"
      title="MCP App"
      hidden
    ></iframe>
  </main>
  <script type="module" src="/assets/shell.js"></script>
</body>
</html>
`;

export const WEB_HOST_SHELL_CSS = `:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #111827;
  --muted: #6b7280;
  --border: #e5e7eb;
  --bar-bg: #f9fafb;
  --ok-bg: #dcfce7;
  --ok-fg: #166534;
  --warn-bg: #fef3c7;
  --warn-fg: #92400e;
  --err-bg: #fee2e2;
  --err-fg: #991b1b;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0f172a;
    --fg: #f8fafc;
    --muted: #94a3b8;
    --border: #1e293b;
    --bar-bg: #1e293b;
    --ok-bg: #14532d;
    --ok-fg: #bbf7d0;
    --warn-bg: #78350f;
    --warn-fg: #fde68a;
    --err-bg: #7f1d1d;
    --err-fg: #fecaca;
  }
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--bg);
  color: var(--fg);
  font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
  font-size: 14px;
}
body {
  display: flex;
  flex-direction: column;
}
.shell-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 14px;
  background: var(--bar-bg);
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.shell-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.shell-title {
  font-weight: 600;
  letter-spacing: 0.02em;
}
.shell-activity {
  color: var(--muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.shell-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}
.shell-pill {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
}
.shell-pill-ok { background: var(--ok-bg); color: var(--ok-fg); }
.shell-pill-pending { background: var(--warn-bg); color: var(--warn-fg); }
.shell-pill-err { background: var(--err-bg); color: var(--err-fg); }
.shell-btn, .shell-select {
  padding: 4px 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--fg);
  font-size: 12px;
  cursor: pointer;
}
.shell-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  position: relative;
}
.shell-status {
  max-width: 560px;
  margin: 48px auto;
  padding: 20px 24px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--bar-bg);
}
.shell-status-heading {
  margin: 0 0 8px 0;
  font-size: 16px;
}
.shell-status-message {
  margin: 0 0 14px 0;
  color: var(--muted);
  line-height: 1.5;
  white-space: pre-wrap;
}
.shell-frame {
  flex: 1;
  width: 100%;
  border: 0;
  background: var(--bg);
}
`;

export const WEB_HOST_SHELL_JS = `(() => {
  const activityLabel = document.getElementById("activity-label");
  const statusPill = document.getElementById("status-pill");
  const statusPanel = document.getElementById("status-panel");
  const statusHeading = document.getElementById("status-heading");
  const statusMessage = document.getElementById("status-message");
  const retryBtn = document.getElementById("retry-btn");
  const reloadBtn = document.getElementById("reload-btn");
  const resourceSelect = document.getElementById("resource-select");
  const appFrame = document.getElementById("app-frame");

  const match = /^\\/a\\/([^/]+)$/.exec(window.location.pathname);
  const activityId = match ? decodeURIComponent(match[1]) : "";
  const cap = window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";

  if (activityLabel) {
    activityLabel.textContent = activityId ? activityId.slice(0, 12) : "";
  }

  let frameGeneration = 0;
  let bootstrapGeneration = 0;
  let bootstrapInFlight = false;
  let frameLoading = false;
  let tabId = null;
  let attachAbort = null;
  let attachState = "idle";
  let terminated = false;
  let eventQueue = Promise.resolve();

  function setPill(text, tone) {
    statusPill.textContent = text;
    statusPill.className = "shell-pill shell-pill-" + tone;
  }

  function syncLivePill() {
    if (terminated || !statusPanel.hidden) return;
    if (bootstrapInFlight || frameLoading) {
      setPill("Loading", "pending");
      return;
    }
    if (attachState === "connected") {
      setPill("Connected", "ok");
    } else if (attachState === "reconnecting") {
      setPill("Reconnecting", "pending");
    } else if (attachState === "connecting") {
      setPill("Connecting", "pending");
    }
  }

  function markFrameReady(gen) {
    if (terminated || bootstrapInFlight || gen !== frameGeneration || appFrame.hidden) return;
    if (!frameLoading) return;
    frameLoading = false;
    syncLivePill();
  }

  function showStatus(heading, message, canRetry) {
    frameGeneration += 1;
    frameLoading = false;
    appFrame.hidden = true;
    appFrame.removeAttribute("src");
    statusPanel.hidden = false;
    statusHeading.textContent = heading;
    statusMessage.textContent = message;
    retryBtn.hidden = !canRetry;
  }

  function showFrame(sandboxUrl) {
    statusPanel.hidden = true;
    frameGeneration += 1;
    frameLoading = true;
    appFrame.hidden = false;
    appFrame.src = sandboxUrl;
  }

  function teardown(reason) {
    terminated = true;
    bootstrapInFlight = false;
    frameLoading = false;
    frameGeneration += 1;
    if (attachAbort) {
      attachAbort.abort();
      attachAbort = null;
    }
    attachState = "idle";
    setPill("Terminated", "err");
    showStatus(
      "Activity Ended",
      "This activity has terminated (reason: " + (reason || "unknown") + "). Open a new activity from the CLI to continue.",
      false
    );
  }

  async function apiPost(action, body, signal) {
    const res = await fetch("/api/a/" + encodeURIComponent(activityId) + "/" + action, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "IpabCap " + cap,
      },
      body: JSON.stringify(body === undefined ? {} : body),
      cache: "no-store",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      signal,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { error: text || "Invalid server response" };
    }
    return { ok: res.ok, status: res.status, data };
  }

  async function startAttachStream() {
    if (terminated) return;
    if (attachAbort) {
      attachAbort.abort();
    }
    const controller = new AbortController();
    attachAbort = controller;
    if (attachState !== "reconnecting") {
      attachState = "connecting";
    }
    try {
      const res = await fetch("/api/a/" + encodeURIComponent(activityId) + "/attach", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": "IpabCap " + cap,
        },
        body: "{}",
        cache: "no-store",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        if (res.status === 403 || res.status === 404) {
          if (attachAbort === controller) {
            attachAbort = null;
          }
          attachState = "unavailable";
          setPill("Unavailable", "err");
          showStatus("Activity Unavailable", "This link is invalid, expired, or from a previous Host session.", false);
          return;
        }
        throw new Error("Attach failed (" + res.status + ")");
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\\n")) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line) continue;
          let frame;
          try { frame = JSON.parse(line); } catch { continue; }
          if (frame.type === "ready") {
            tabId = frame.tabId || null;
            attachState = "connected";
            syncLivePill();
          } else if (frame.type === "terminal") {
            teardown(frame.reason);
            return;
          }
        }
      }
      if (!terminated && attachAbort === controller) {
        attachState = "reconnecting";
        syncLivePill();
        setTimeout(() => { void startAttachStream(); }, 500);
      }
    } catch (err) {
      if (terminated || controller.signal.aborted) return;
      attachState = "reconnecting";
      syncLivePill();
      setTimeout(() => { void startAttachStream(); }, 500);
    }
  }

  async function bootstrap(resourceUri) {
    if (terminated) return;
    if (!activityId || !cap) {
      setPill("Unavailable", "err");
      showStatus("Activity Unavailable", "Missing activity identifier or capability token.", false);
      return;
    }
    bootstrapGeneration += 1;
    const myBootstrap = bootstrapGeneration;
    bootstrapInFlight = true;
    frameLoading = true;
    setPill("Loading", "pending");
    try {
      const payload = resourceUri ? { resourceUri } : {};
      const res = await apiPost("bootstrap", payload);
      if (myBootstrap !== bootstrapGeneration || terminated) return;
      bootstrapInFlight = false;
      if (res.status === 403 || res.status === 404) {
        frameLoading = false;
        setPill("Unavailable", "err");
        showStatus("Activity Unavailable", "This link is invalid, expired, or from a previous Host session.", false);
        return;
      }
      if (!res.ok || !res.data) {
        frameLoading = false;
        setPill("Error", "err");
        showStatus("Connection Error", (res.data && res.data.error) || "Failed to load activity.", true);
        return;
      }
      const info = res.data;
      if (info.status === "terminated") {
        teardown(info.reason);
        return;
      }
      if (info.status === "no_ui" || info.status === "non_mcp" || info.status === "protocol_error") {
        frameLoading = false;
        setPill(info.status === "no_ui" ? "No UI" : "Unavailable", "pending");
        showStatus(
          info.status === "no_ui" ? "No UI Declared" : info.status === "non_mcp" ? "Non-MCP Session" : "Protocol Error",
          info.message || "This session does not expose a browser UI. The headless session remains running.",
          true
        );
        return;
      }
      const resources = Array.isArray(info.uiResources) ? info.uiResources : [];
      if (resources.length > 1) {
        resourceSelect.innerHTML = "";
        for (const r of resources) {
          const opt = document.createElement("option");
          opt.value = r.uri;
          opt.textContent = r.name || r.uri;
          if (info.selectedResource && r.uri === info.selectedResource.uri) {
            opt.selected = true;
          }
          resourceSelect.appendChild(opt);
        }
        resourceSelect.hidden = false;
      } else {
        resourceSelect.hidden = true;
      }
      if (info.selectedResource && typeof info.selectedResource.sandboxUrl === "string") {
        showFrame(info.selectedResource.sandboxUrl);
        if (!attachAbort) {
          void startAttachStream();
        }
      } else {
        frameLoading = false;
        setPill("No UI", "pending");
        showStatus("No UI Available", "No HTML UI resource could be loaded.", true);
      }
    } catch (err) {
      if (myBootstrap !== bootstrapGeneration || terminated) return;
      bootstrapInFlight = false;
      frameLoading = false;
      setPill("Disconnected", "err");
      showStatus("Host Unreachable", "Could not reach the local IPAB Host. Ensure 'ipab host run' is active and reopen the activity.", true);
    }
  }

  function postToFrame(generation, msg) {
    if (generation !== frameGeneration || !appFrame.contentWindow) return;
    appFrame.contentWindow.postMessage(msg, "*");
  }

  function replyResult(generation, id, result) {
    postToFrame(generation, { jsonrpc: "2.0", id, result });
  }

  function replyError(generation, id, code, message) {
    postToFrame(generation, { jsonrpc: "2.0", id, error: { code, message } });
  }

  function submitCollaborationEvent(kind, payload) {
    const submissionId = typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : String(Date.now()) + "-" + Math.random().toString(16).slice(2);
    const task = eventQueue.then(async () => {
      let lastErr = "Failed to record event";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const res = await apiPost("event", { kind, payload, submissionId });
          if (res.ok && res.data && res.data.ok) {
            return res.data;
          }
          lastErr = (res.data && res.data.error) || ("HTTP " + res.status);
          if (res.status >= 400 && res.status < 500) {
            throw new Error(lastErr);
          }
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          if (attempt === 1) throw new Error(lastErr);
        }
      }
      throw new Error(lastErr);
    });
    eventQueue = task.catch(() => {});
    return task;
  }

  window.addEventListener("message", (event) => {
    if (event.source !== appFrame.contentWindow) return;
    const msg = event.data;
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return;
    }
    const gen = frameGeneration;
    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined;

    if (msg.method === "ui/initialize") {
      markFrameReady(gen);
      const dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      if (hasId) {
        replyResult(gen, msg.id, {
          protocolVersion: "2026-01-26",
          hostInfo: { name: "ipab-web-host", version: "0.1.0" },
          hostCapabilities: {
            serverTools: {},
            serverResources: {},
            message: { text: {} },
            updateModelContext: { text: {} },
          },
          hostContext: {
            theme: dark ? "dark" : "light",
            displayMode: "inline",
          },
        });
      }
      return;
    }

    if (msg.method === "ui/notifications/initialized") {
      markFrameReady(gen);
      return;
    }

    if (msg.method === "ui/notifications/size-changed") {
      const h = msg.params && typeof msg.params.height === "number" ? msg.params.height : null;
      if (h !== null && Number.isFinite(h) && h > 0 && h <= 20000) {
        appFrame.style.minHeight = Math.ceil(h) + "px";
      }
      return;
    }

    if (msg.method === "ui/message" || msg.method === "ui/update-model-context") {
      const kind = msg.method === "ui/message" ? "message" : "context";
      void submitCollaborationEvent(kind, msg.params === undefined ? {} : msg.params).then(
        () => {
          if (hasId) replyResult(gen, msg.id, {});
        },
        (err) => {
          if (hasId) replyError(gen, msg.id, -32000, err instanceof Error ? err.message : String(err));
        }
      );
      return;
    }

    if (msg.method === "tools/call" || msg.method === "resources/read") {
      void apiPost("rpc", {
        method: msg.method,
        params: msg.params === undefined ? {} : msg.params,
        tabId: tabId || "default",
      }).then(
        (res) => {
          if (!hasId) return;
          if (res.ok && res.data && res.data.ok) {
            replyResult(gen, msg.id, res.data.result);
          } else {
            const code = (res.data && typeof res.data.code === "number") ? res.data.code : -32000;
            const message = (res.data && res.data.error) || ("RPC failed (" + res.status + ")");
            replyError(gen, msg.id, code, message);
          }
        },
        (err) => {
          if (hasId) replyError(gen, msg.id, -32000, err instanceof Error ? err.message : String(err));
        }
      );
      return;
    }

    if (hasId) {
      replyError(gen, msg.id, -32601, "Method not allowed: " + msg.method);
    }
  });

  appFrame.addEventListener("load", () => {
    if (!appFrame.hidden && appFrame.getAttribute("src")) {
      markFrameReady(frameGeneration);
    }
  });

  resourceSelect.addEventListener("change", () => {
    void bootstrap(resourceSelect.value);
  });

  reloadBtn.addEventListener("click", () => {
    void bootstrap(resourceSelect.hidden ? undefined : resourceSelect.value);
  });

  retryBtn.addEventListener("click", () => {
    void bootstrap(resourceSelect.hidden ? undefined : resourceSelect.value);
  });

  void bootstrap();
})();
`;

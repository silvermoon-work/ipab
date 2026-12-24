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
  <div id="status-banner" class="shell-banner" role="status" aria-live="polite">
    <span id="status-pill" class="shell-pill shell-pill-pending">Connecting</span>
    <span id="banner-message" class="shell-banner-message" hidden></span>
    <button id="banner-reload-btn" class="shell-btn" type="button" hidden>Reload</button>
  </div>
  <aside id="resource-switcher" class="shell-switcher" hidden aria-label="UI Resource Switcher">
    <div id="switcher-drawer" class="shell-switcher-drawer" hidden>
      <select id="resource-select" class="shell-select" hidden aria-label="Select UI Resource"></select>
      <button id="reload-btn" class="shell-btn" type="button">Reload</button>
    </div>
    <button
      id="switcher-toggle"
      class="shell-switcher-toggle"
      type="button"
      aria-expanded="false"
      aria-controls="switcher-drawer"
    >Views</button>
  </aside>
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
  --shadow: 0 4px 16px rgba(15, 23, 42, 0.14);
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
    --shadow: 0 4px 18px rgba(0, 0, 0, 0.45);
    --ok-bg: #14532d;
    --ok-fg: #bbf7d0;
    --warn-bg: #78350f;
    --warn-fg: #fde68a;
    --err-bg: #7f1d1d;
    --err-fg: #fecaca;
  }
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
html, body {
  margin: 0;
  padding: 0;
  width: 100%;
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
.shell-banner {
  position: fixed;
  top: 10px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 30;
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: calc(100vw - 24px);
  padding: 6px 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bar-bg);
  box-shadow: var(--shadow);
}
.shell-banner-message {
  color: var(--muted);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.shell-switcher {
  position: fixed;
  right: 12px;
  bottom: 12px;
  z-index: 20;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}
.shell-switcher-drawer {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--bar-bg);
  box-shadow: var(--shadow);
}
.shell-switcher-toggle {
  padding: 4px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bar-bg);
  color: var(--fg);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: var(--shadow);
}
.shell-pill {
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  flex-shrink: 0;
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
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
  position: relative;
}
.shell-status {
  max-width: 560px;
  margin: 64px auto;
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
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: var(--bg);
}
`;

export const WEB_HOST_SHELL_JS = `(() => {
  const statusBanner = document.getElementById("status-banner");
  const statusPill = document.getElementById("status-pill");
  const bannerMessage = document.getElementById("banner-message");
  const bannerReloadBtn = document.getElementById("banner-reload-btn");
  const resourceSwitcher = document.getElementById("resource-switcher");
  const switcherToggle = document.getElementById("switcher-toggle");
  const switcherDrawer = document.getElementById("switcher-drawer");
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

  let frameGeneration = 0;
  let bootstrapGeneration = 0;
  let bootstrapInFlight = false;
  let frameLoading = false;
  let tabId = null;
  let attachAbort = null;
  let attachState = "idle";
  let terminated = false;
  let eventQueue = Promise.resolve();

  function setSwitcherExpanded(expanded) {
    if (switcherDrawer) {
      switcherDrawer.hidden = !expanded;
    }
    if (switcherToggle && typeof switcherToggle.setAttribute === "function") {
      switcherToggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    }
  }

  function hideSwitcher() {
    setSwitcherExpanded(false);
    if (resourceSwitcher) {
      resourceSwitcher.hidden = true;
    }
    resourceSelect.hidden = true;
  }

  function setBanner(visible, detail, showReload) {
    if (statusBanner) {
      statusBanner.hidden = !visible;
    }
    if (bannerMessage) {
      bannerMessage.textContent = detail || "";
      bannerMessage.hidden = !detail;
    }
    if (bannerReloadBtn) {
      bannerReloadBtn.hidden = !showReload;
    }
  }

  function setPill(text, tone, opts) {
    statusPill.textContent = text;
    statusPill.className = "shell-pill shell-pill-" + tone;
    const visible = opts && typeof opts.bannerVisible === "boolean" ? opts.bannerVisible : true;
    const detail = opts && typeof opts.detail === "string" ? opts.detail : "";
    const showReload = Boolean(opts && opts.showReload);
    setBanner(visible, detail, showReload);
  }

  function syncLivePill() {
    if (terminated || !statusPanel.hidden) return;
    if (bootstrapInFlight || frameLoading) {
      setPill("Loading", "pending", { bannerVisible: true });
      return;
    }
    if (attachState === "connected") {
      setPill("Connected", "ok", { bannerVisible: false });
    } else if (attachState === "reconnecting") {
      setPill("Reconnecting", "pending", {
        bannerVisible: true,
        detail: "Connection to Host interrupted.",
        showReload: true,
      });
    } else if (attachState === "connecting") {
      setPill("Connecting", "pending", { bannerVisible: true });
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
    hideSwitcher();
    setPill("Terminated", "err", { bannerVisible: true });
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
          hideSwitcher();
          setPill("Unavailable", "err", { bannerVisible: true });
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
      hideSwitcher();
      setPill("Unavailable", "err", { bannerVisible: true });
      showStatus("Activity Unavailable", "Missing activity identifier or capability token.", false);
      return;
    }
    bootstrapGeneration += 1;
    const myBootstrap = bootstrapGeneration;
    bootstrapInFlight = true;
    frameLoading = true;
    setPill("Loading", "pending", { bannerVisible: true });
    try {
      const payload = resourceUri ? { resourceUri } : {};
      const res = await apiPost("bootstrap", payload);
      if (myBootstrap !== bootstrapGeneration || terminated) return;
      bootstrapInFlight = false;
      if (res.status === 403 || res.status === 404) {
        frameLoading = false;
        hideSwitcher();
        setPill("Unavailable", "err", { bannerVisible: true });
        showStatus("Activity Unavailable", "This link is invalid, expired, or from a previous Host session.", false);
        return;
      }
      if (!res.ok || !res.data) {
        frameLoading = false;
        hideSwitcher();
        setPill("Error", "err", { bannerVisible: true });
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
        hideSwitcher();
        setPill(info.status === "no_ui" ? "No UI" : "Unavailable", "pending", { bannerVisible: true });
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
        if (resourceSwitcher) {
          resourceSwitcher.hidden = false;
        }
        if (switcherToggle) {
          switcherToggle.textContent = "Views (" + resources.length + ")";
        }
      } else {
        hideSwitcher();
      }
      if (info.selectedResource && typeof info.selectedResource.sandboxUrl === "string") {
        showFrame(info.selectedResource.sandboxUrl);
        if (!attachAbort) {
          void startAttachStream();
        }
      } else {
        frameLoading = false;
        hideSwitcher();
        setPill("No UI", "pending", { bannerVisible: true });
        showStatus("No UI Available", "No HTML UI resource could be loaded.", true);
      }
    } catch (err) {
      if (myBootstrap !== bootstrapGeneration || terminated) return;
      bootstrapInFlight = false;
      frameLoading = false;
      hideSwitcher();
      setPill("Disconnected", "err", { bannerVisible: true });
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

  if (switcherToggle) {
    switcherToggle.addEventListener("click", () => {
      const nextExpanded = switcherDrawer ? switcherDrawer.hidden : false;
      setSwitcherExpanded(nextExpanded);
    });
  }

  if (typeof document.addEventListener === "function") {
    document.addEventListener("keydown", (event) => {
      if (event && event.key === "Escape" && switcherDrawer && !switcherDrawer.hidden) {
        setSwitcherExpanded(false);
      }
    });
  }

  resourceSelect.addEventListener("change", () => {
    setSwitcherExpanded(false);
    void bootstrap(resourceSelect.value);
  });

  reloadBtn.addEventListener("click", () => {
    void bootstrap(resourceSelect.hidden ? undefined : resourceSelect.value);
  });

  if (bannerReloadBtn) {
    bannerReloadBtn.addEventListener("click", () => {
      void bootstrap(resourceSelect.hidden ? undefined : resourceSelect.value);
    });
  }

  retryBtn.addEventListener("click", () => {
    void bootstrap(resourceSelect.hidden ? undefined : resourceSelect.value);
  });

  void bootstrap();
})();
`;

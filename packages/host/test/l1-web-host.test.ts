import http from "node:http";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { L1ActivityEventLog } from "../src/l1-activity-event-log.js";
import { createL1HostApi } from "../src/l1-host-api.js";
import { L1Store } from "../src/l1-store.js";
import {
  WEB_HOST_SHELL_CSS,
  WEB_HOST_SHELL_HTML,
  WEB_HOST_SHELL_JS,
} from "../src/l1-web-host-assets.js";
import { L1WebHost, WebHostError } from "../src/l1-web-host.js";

function b64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

function unb64(data: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
}

function parseCap(webUrl: string): {
  origin: string;
  activityId: string;
  cap: string;
} {
  const u = new URL(webUrl);
  const activityId = u.pathname.replace(/^\/a\//, "");
  const cap = u.hash.replace(/^#/, "");
  return { origin: u.origin, activityId, cap };
}

function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
}

function rawHttpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

describe("L1WebHost", { tags: ["unit"] }, () => {
  let store: L1Store;
  let eventLog: L1ActivityEventLog;
  let webHost: L1WebHost;
  let attachedCalls: string[];
  let detachedCalls: string[];
  let rpcHandler: (activityId: string, rpc: Record<string, unknown>) => unknown;
  let notifyLog: Array<{ activityId: string; rpc: Record<string, unknown> }>;

  function seedActivity(activityId: string): void {
    store.createActivity({
      activityId,
      appCid: "bafyapp1",
      targetId: "/docs/a.md",
      lifecycle: "active",
      processState: "running",
      linkState: "detached",
    });
  }

  function seedRun(activityId: string, runId: string, runGeneration = 1): void {
    const run = store.createRunIntent({
      runId,
      ownerKind: "activity",
      ownerId: activityId,
      runGeneration,
      appCid: "bafyapp1",
      argv: [],
      approvedEpoch: "1",
      approvedBarrier: "b1",
    });
    store.updateRun(run.runId, { status: "running", sessionId: "sess-1" });
  }

  function seedRunningActivity(activityId = "act-1", runId = "run-1"): void {
    seedActivity(activityId);
    seedRun(activityId, runId);
  }

  function browser(activity = "act-1", run = "run-1") {
    const { origin, activityId, cap } = parseCap(
      webHost.issueUrl(activity, run),
    );
    const headers = {
      Origin: origin,
      "Content-Type": "application/json",
      Authorization: `IpabCap ${cap}`,
    };
    return {
      origin,
      async post(
        action: string,
        body: unknown = {},
        overrides: RequestInit = {},
      ) {
        return await fetch(`${origin}/api/a/${activityId}/${action}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          ...overrides,
        });
      },
    };
  }

  async function expectJson(res: Response, status: number, body: object) {
    expect(res.status).toBe(status);
    expect(await res.json()).toMatchObject(body);
  }

  async function sandboxPath(res: Response): Promise<string> {
    expect(res.status).toBe(200);
    const { status, selectedResource } = (await res.json()) as {
      status: string;
      selectedResource: { sandboxUrl: string };
    };
    expect(status).toBe("ready");
    expect(selectedResource.sandboxUrl).toMatch(/^\/sandbox\/[A-Za-z0-9_-]+$/);
    return selectedResource.sandboxUrl;
  }

  beforeEach(() => {
    store = new L1Store(":memory:");
    eventLog = new L1ActivityEventLog({ store });
    attachedCalls = [];
    detachedCalls = [];
    notifyLog = [];
    rpcHandler = (_activityId, rpc) => {
      if (rpc.method === "initialize") {
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: "2025-11-25",
            serverInfo: { name: "demo-app", version: "1.0.0" },
            capabilities: { tools: {}, resources: {} },
          },
        };
      }
      if (rpc.method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              {
                name: "open_editor",
                description: "Open editor UI",
                inputSchema: { type: "object" },
                _meta: {
                  ui: {
                    resourceUri: "ui://demo/editor.html",
                    visibility: ["model", "app"],
                  },
                },
              },
              {
                name: "secret_model_only",
                description: "Model only tool",
                inputSchema: { type: "object" },
                _meta: { ui: { visibility: ["model"] } },
              },
            ],
          },
        };
      }
      if (rpc.method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resources: [
              {
                uri: "ui://demo/editor.html",
                name: "Editor",
                mimeType: "text/html;profile=mcp-app",
              },
            ],
          },
        };
      }
      if (rpc.method === "resources/read") {
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            contents: [
              {
                uri: "ui://demo/editor.html",
                mimeType: "text/html;profile=mcp-app",
                text: "<!doctype html><html><head><title>Editor</title></head><body><h1>Hello</h1></body></html>",
              },
            ],
          },
        };
      }
      if (rpc.method === "tools/call") {
        const params = rpc.params as { name?: string; arguments?: unknown };
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            content: [{ type: "text", text: `called:${params.name ?? ""}` }],
          },
        };
      }
      return {
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32601, message: "Method not found" },
      };
    };

    webHost = new L1WebHost({
      store,
      activityManager: {
        inspect: (activityId) => {
          const activity = store.getActivity(activityId);
          if (!activity) {
            throw new Error(`Activity not found: ${activityId}`);
          }
          const runs = store.listRunsByOwner("activity", activityId);
          const activeRun =
            runs.find(
              (r) => r.status === "running" || r.status === "starting",
            ) ?? null;
          return { activity, activeRun, attachments: [] };
        },
        request: async (activityId, payload) => {
          const rpc = unb64(payload.data);
          const reply = await rpcHandler(activityId, rpc);
          return { data: b64(reply) };
        },
        notify: (activityId, payload) => {
          notifyLog.push({ activityId, rpc: unb64(payload.data) });
          return Promise.resolve();
        },
        markBrowserAttached: (activityId) => {
          attachedCalls.push(activityId);
          return store.updateActivity(activityId, {
            linkState: "attached",
            detachedSince: null,
          });
        },
        markBrowserDetached: (activityId) => {
          detachedCalls.push(activityId);
          return store.updateActivity(activityId, {
            linkState: "detached",
            detachedSince: new Date().toISOString(),
          });
        },
      },
      eventLog,
      reconnectGraceMs: 120,
      heartbeatIntervalMs: 500,
      maxConcurrentRpcPerTab: 2,
    });
  });

  afterEach(async () => {
    await webHost.stop();
    eventLog.dispose();
    store.close();
  });

  it("shares concurrent listener startup and closes live streams on shutdown", async () => {
    seedRunningActivity();
    const [first, second] = await Promise.all([
      webHost.ensureStarted(),
      webHost.ensureStarted(),
    ]);
    expect(second).toBe(first);
    const tab = await browser().post("attach");
    expect(tab.headers.get("x-accel-buffering")).toBe("no");
    const frames = tab.text();
    await webHost.stop();
    const lines = (await frames).trimEnd().split("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({ type: "ready" });
    expect(JSON.parse(lines.at(-1)!)).toEqual({
      type: "terminal",
      reason: "host_shutdown",
    });
    expect(webHost.hasBrowserAttachment("act-1")).toBe(false);
    await expect(webHost.ensureStarted()).rejects.toMatchObject({
      code: "WEB_HOST_STOPPED",
    });
  });

  it("serves static assets and declines unknown routes, methods and unauthorized runs", async () => {
    seedRunningActivity();
    seedActivity("no-run");
    await webHost.ensureStarted();
    const client = browser();

    for (const [path, mediaType, contents] of [
      ["shell.js", "text/javascript", WEB_HOST_SHELL_JS],
      ["shell.css", "text/css", WEB_HOST_SHELL_CSS],
    ] as const) {
      const asset = await fetch(`${client.origin}/assets/${path}`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toContain(mediaType);
      expect(await asset.text()).toBe(contents);
    }
    await expectJson(await fetch(`${client.origin}/assets/missing`), 404, {
      error: "Not found",
    });
    await expectJson(await client.post("missing"), 404, { error: "Not found" });
    await expectJson(
      await client.post("bootstrap", {}, { method: "PUT" }),
      405,
      { error: "Method not allowed" },
    );

    await expectJson(
      await client.post(
        "bootstrap",
        {},
        {
          headers: {
            Origin: client.origin,
            "Content-Type": "application/json",
          },
        },
      ),
      403,
      { error: "Activity unavailable" },
    );
    for (const unauthorized of [
      browser("no-run"),
      browser("act-1", "old-run"),
    ]) {
      await expectJson(await unauthorized.post("bootstrap"), 403, {
        error: "Activity unavailable",
      });
    }
  });

  it("rejects malformed JSON before processing actions and bounds attach bodies independently", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    await expectJson(await client.post("bootstrap", {}, { body: "{" }), 400, {
      code: "INVALID_INPUT",
      error: "Invalid JSON body.",
    });
    for (const body of [null, false, []]) {
      await expectJson(await client.post("bootstrap", body), 400, {
        code: "INVALID_INPUT",
        error: "JSON body must be an object.",
      });
    }
    await expectJson(
      await client.post("attach", { padding: "x".repeat(4096) }),
      413,
      {
        code: "PAYLOAD_TOO_LARGE",
      },
    );
    expect(attachedCalls).toEqual([]);
    await expectJson(await client.post("bootstrap", {}, { body: " " }), 200, {
      status: "ready",
    });
  });

  it("reports a missing session and consistently refuses actions after lifecycle termination", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    store.updateRun("run-1", { sessionId: null });
    await expectJson(await client.post("bootstrap"), 200, {
      status: "protocol_error",
      message: "Activity has no active L0 session.",
    });
    await expectJson(await client.post("rpc"), 409, { code: -32000 });

    for (const [lifecycle, reason] of [
      ["blocked_trust", "trust_revoked"],
      ["stopped", "exited"],
    ] as const) {
      store.updateActivity("act-1", { lifecycle });
      await expectJson(await client.post("bootstrap"), 200, {
        status: "terminated",
        reason,
        selectedResource: null,
      });
      await expectJson(await client.post("rpc"), 409, {
        ok: false,
        code: -32000,
      });
      await expectJson(await client.post("event"), 409, {
        code: "ACTIVITY_TERMINATED",
      });
      const tab = await client.post("attach");
      expect(tab.status).toBe(200);
      expect(await tab.text()).toBe(
        `${JSON.stringify({ type: "terminal", reason })}\n`,
      );
    }
    expect(attachedCalls).toEqual([]);
    expect(notifyLog).toEqual([]);
  });

  it("validates event input and deduplicates submission IDs after trimming", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    await expectJson(
      await client.post("event", { kind: "terminal", submissionId: "x" }),
      400,
      {
        code: "INVALID_INPUT",
        error: 'Event kind must be "message" or "context".',
      },
    );
    await expectJson(
      await client.post("event", { kind: "context", submissionId: "  " }),
      400,
      {
        code: "INVALID_INPUT",
        error: "submissionId must be a non-empty string.",
      },
    );
    await expectJson(
      await client.post("event", { kind: "context", submissionId: "  ctx " }),
      200,
      {
        seq: 1,
        idempotentReplay: false,
      },
    );
    await expectJson(
      await client.post("event", {
        kind: "context",
        submissionId: "ctx",
        payload: { changed: true },
      }),
      200,
      {
        seq: 1,
        idempotentReplay: true,
      },
    );
    const { events } = await eventLog.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 0,
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "context", payload: {} });
  });

  it("returns a conflict when the event log seals after request authentication", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const appendEvent = eventLog.appendEvent.bind(eventLog);
    vi.spyOn(eventLog, "appendEvent").mockImplementationOnce((input) => {
      store.appendTerminalActivityEvent({
        activityId: input.activityId,
        reason: "killed",
      });
      return appendEvent(input);
    });
    await expectJson(
      await browser().post("event", { kind: "message", submissionId: "late" }),
      409,
      { ok: false, code: "ACTIVITY_NOT_RUNNING" },
    );
    const { events } = await eventLog.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 0,
    });
    expect(events.map(({ kind, reason }) => [kind, reason])).toEqual([
      ["terminal", "killed"],
    ]);
  });

  it("invalidates expired, superseded and terminal sandbox tickets without affecting another activity", async () => {
    seedRunningActivity();
    seedRunningActivity("other", "other-run");
    await webHost.ensureStarted();
    const client = browser();
    const expired = await sandboxPath(await client.post("bootstrap"));
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    try {
      const res = await fetch(`${client.origin}${expired}`);
      expect(res.status).toBe(404);
      expect(await res.text()).toBe("Sandbox document expired.");
    } finally {
      clock.mockRestore();
    }

    const stale = await sandboxPath(await client.post("bootstrap"));
    seedRun("act-1", "run-2", 2);
    const staleRes = await fetch(`${client.origin}${stale}`);
    expect(staleRes.status).toBe(404);
    expect(await staleRes.text()).toBe("Activity is no longer active.");

    const current = browser("act-1", "run-2");
    const terminal = await sandboxPath(await current.post("bootstrap"));
    const other = await sandboxPath(
      await browser("other", "other-run").post("bootstrap"),
    );
    store.appendTerminalActivityEvent({
      activityId: "act-1",
      reason: "killed",
    });
    const terminalRes = await fetch(`${client.origin}${terminal}`);
    expect(terminalRes.status).toBe(404);
    expect(await terminalRes.text()).toBe("Activity is no longer active.");
    await expectJson(await current.post("bootstrap"), 200, {
      status: "terminated",
      reason: "killed",
    });

    webHost.onActivityTerminated("act-1", "killed");
    const otherRes = await fetch(`${client.origin}${other}`);
    expect(otherRes.status).toBe(200);
    expect(await otherRes.text()).toContain("<h1>Hello</h1>");
  });

  it("prunes expired sandbox tickets and evicts only the oldest live ticket at capacity", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    const mint = async () => sandboxPath(await client.post("bootstrap"));
    const expired = await mint();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    try {
      const oldest = await mint();
      const second = await mint();
      const expiredResponse = await fetch(`${client.origin}${expired}`);
      expect(expiredResponse.status).toBe(404);
      expect(await expiredResponse.text()).toBe(
        "Sandbox document expired or already consumed.",
      );
      // Fill the remaining 126 slots, then mint once more to exceed the limit.
      for (let i = 0; i < 127; i++) {
        await mint();
      }
      const evicted = await fetch(`${client.origin}${oldest}`);
      expect(evicted.status).toBe(404);
      expect(await evicted.text()).toBe(
        "Sandbox document expired or already consumed.",
      );
      const retained = await fetch(`${client.origin}${second}`);
      expect(retained.status).toBe(200);
      expect(await retained.text()).toContain("<h1>Hello</h1>");
    } finally {
      clock.mockRestore();
    }
  });

  it("retries a rejected initialization and retains resource declarations when a later page fails", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    const baseHandler = rpcHandler;
    let attempts = 0;
    const cursors: unknown[] = [];
    rpcHandler = (activity, rpc) => {
      if (rpc.method === "initialize" && ++attempts === 1) {
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          error: { code: -32603, message: "Not ready yet" },
        };
      }
      if (rpc.method === "tools/list") {
        return { jsonrpc: "2.0", id: rpc.id, result: null };
      }
      if (rpc.method === "resources/list") {
        const { cursor } = rpc.params as { cursor?: unknown };
        cursors.push(cursor);
        return cursor
          ? {
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32603, message: "Page unavailable" },
            }
          : {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                resources: [
                  { uri: "ui://demo/editor.html", mimeType: "text/html" },
                ],
                nextCursor: "next",
              },
            };
      }
      return baseHandler(activity, rpc);
    };
    const read = {
      method: "resources/read",
      params: { uri: "ui://demo/editor.html" },
    };
    await expectJson(await client.post("rpc"), 403, {
      ok: false,
      code: -32601,
    });
    expect(attempts).toBe(0);
    await expectJson(await client.post("rpc", read), 409, {
      ok: false,
      error: "MCP UI session is not ready.",
    });
    expect(notifyLog).toEqual([]);
    await expectJson(await client.post("bootstrap"), 200, {
      status: "ready",
      selectedResource: { uri: "ui://demo/editor.html" },
    });
    await expectJson(await client.post("rpc", read), 200, { ok: true });
    expect(attempts).toBe(2);
    expect(cursors).toEqual([undefined, "next"]);
    expect(notifyLog.map(({ rpc }) => rpc.method)).toEqual([
      "notifications/initialized",
    ]);
  });

  it("uses deduplicated tool UI declarations when listing resources is unusable", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    const uri = "ui://demo/editor.html";
    const baseHandler = rpcHandler;
    rpcHandler = (activity, rpc) => {
      if (rpc.method === "tools/list") {
        const { cursor } = rpc.params as { cursor?: unknown };
        return cursor
          ? {
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32603, message: "Page unavailable" },
            }
          : {
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [
                  { name: "open_editor", _meta: { ui: { resourceUri: uri } } },
                  { name: "another_editor", _meta: { "ui/resourceUri": uri } },
                ],
                nextCursor: "next",
              },
            };
      }
      if (rpc.method === "resources/list") {
        return { jsonrpc: "2.0", id: rpc.id, result: false };
      }
      return baseHandler(activity, rpc);
    };
    await expectJson(await client.post("bootstrap"), 200, {
      status: "ready",
      uiResources: [{ uri, name: "open_editor" }],
    });
    await expectJson(
      await client.post("rpc", { method: "tools/call", params: {} }),
      403,
      { ok: false, code: -32602 },
    );
    await expectJson(
      await client.post("rpc", {
        method: "tools/call",
        params: { name: "another_editor" },
      }),
      200,
      { ok: true, result: { content: [{ text: "called:another_editor" }] } },
    );
  });

  it("merges paginated MCP declarations and serves a selected HTML blob after prior initialization", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    const editor = "ui://demo/editor.html";
    const preview = "ui://demo/preview.html";
    const help = "ui://demo/help.html";
    const notes = "file:///notes.txt";
    const pages: unknown[] = [];
    const html = "<main>Preview ✓</main>";
    const baseHandler = rpcHandler;
    rpcHandler = (activity, rpc) => {
      const params = rpc.params as Record<string, unknown>;
      const respond = (result: unknown) => ({
        jsonrpc: "2.0",
        id: rpc.id,
        result,
      });
      switch (rpc.method) {
        case "initialize":
          return {
            jsonrpc: "2.0",
            id: rpc.id,
            error: {
              code: -32600,
              message: "Server has already been initialized",
            },
          };
        case "tools/list":
          pages.push([rpc.method, params.cursor]);
          return respond(
            params.cursor === "more-tools"
              ? {
                  tools: [
                    {
                      name: "preview",
                      _meta: {
                        ui: { resourceUri: preview },
                        "ui/resourceUri": preview,
                      },
                    },
                    { _meta: { "ui/resourceUri": help } },
                  ],
                }
              : {
                  tools: [
                    null,
                    { name: "plain" },
                    { name: "editor", _meta: { "ui/resourceUri": editor } },
                  ],
                  nextCursor: "more-tools",
                },
          );
        case "resources/list":
          pages.push([rpc.method, params.cursor]);
          return respond(
            params.cursor === "more-resources"
              ? {
                  resources: [
                    false,
                    {},
                    { uri: preview, name: "Other name", mimeType: "text/html" },
                    { uri: "ui://demo/auto.html" },
                  ],
                }
              : {
                  resources: [
                    { uri: notes, mimeType: "text/plain" },
                    { uri: "ui://demo/plain.txt", mimeType: "text/plain" },
                  ],
                  nextCursor: "more-resources",
                },
          );
        case "resources/read":
          return respond({
            contents:
              params.uri === notes
                ? [{ uri: notes, text: "notes", mimeType: "text/plain" }]
                : [
                    null,
                    { uri: preview, mimeType: "text/plain", text: "skip" },
                    {
                      uri: preview,
                      blob: Buffer.from(html).toString("base64"),
                    },
                  ],
          });
        default:
          return baseHandler(activity, rpc);
      }
    };
    const response = await client.post("bootstrap", { resourceUri: preview });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      selectedResource: { sandboxUrl: string };
    };
    expect(body).toMatchObject({
      status: "ready",
      uiResources: [
        { uri: editor, name: "editor", mimeType: "text/html;profile=mcp-app" },
        { uri: preview, name: "preview", mimeType: "text/html" },
        { uri: help, name: help, mimeType: "text/html;profile=mcp-app" },
        {
          uri: "ui://demo/auto.html",
          name: "ui://demo/auto.html",
          mimeType: "text/html",
        },
      ],
      selectedResource: { uri: preview, mimeType: "text/html" },
    });
    expect(pages).toEqual([
      ["tools/list", undefined],
      ["tools/list", "more-tools"],
      ["resources/list", undefined],
      ["resources/list", "more-resources"],
    ]);
    expect(notifyLog).toEqual([]);
    const document = await fetch(
      `${client.origin}${body.selectedResource.sandboxUrl}`,
    );
    expect(document.status).toBe(200);
    expect(await document.text()).toBe(html);
    await expectJson(
      await client.post("rpc", {
        method: "tools/call",
        params: { name: "plain" },
      }),
      200,
      { ok: true },
    );
    await expectJson(
      await client.post("rpc", {
        method: "resources/read",
        params: { uri: notes },
      }),
      200,
      {
        ok: true,
        result: { contents: [{ text: "notes" }] },
      },
    );
    await expectJson(
      await client.post("rpc", {
        method: "resources/read",
        params: { uri: "file:///unknown.txt" },
      }),
      403,
      { code: -32602 },
    );
    await expectJson(
      await client.post("rpc", { method: "resources/read", params: [] }),
      403,
      { code: -32602 },
    );
    await expectJson(
      await client.post("bootstrap", { resourceUri: notes }),
      400,
      {
        error: `Requested UI resource "${notes}" is not declared by this activity.`,
      },
    );
  });

  it("reports failed MCP reads and allows retry without discarding successful negotiation", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    const baseHandler = rpcHandler;
    const reads = [
      { error: { code: -32603, message: "temporarily unavailable" } },
      { result: null },
      { result: { contents: [] } },
      { result: { contents: [{ mimeType: "text/html" }] } },
    ];
    rpcHandler = (activity, rpc) => {
      if (rpc.method !== "resources/read") return baseHandler(activity, rpc);
      const read = reads.shift();
      if (read) return { jsonrpc: "2.0", id: rpc.id, ...read };
      throw new Error("read transport interrupted");
    };
    await expectJson(await client.post("bootstrap"), 200, {
      status: "protocol_error",
      message:
        'Failed to read UI resource "ui://demo/editor.html": temporarily unavailable',
      selectedResource: null,
    });
    for (let i = 0; i < 3; i++) {
      await expectJson(await client.post("bootstrap"), 200, {
        status: "protocol_error",
        message:
          'UI resource "ui://demo/editor.html" did not return valid HTML content.',
        selectedResource: null,
      });
    }
    await expectJson(await client.post("bootstrap"), 200, {
      status: "protocol_error",
      message: "read transport interrupted",
    });
    rpcHandler = baseHandler;
    await expectJson(await client.post("bootstrap"), 200, { status: "ready" });
    expect(notifyLog.map(({ rpc }) => rpc.method)).toEqual([
      "notifications/initialized",
    ]);
  });

  it("limits concurrency per tab and drops late RPC results after trust revocation", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    await expectJson(await client.post("bootstrap"), 200, { status: "ready" });
    const first = gate();
    const second = gate();
    const bothStarted = gate();
    let starts = 0;
    const baseHandler = rpcHandler;
    rpcHandler = async (activity, rpc) => {
      const params = rpc.params as { arguments?: { slot?: number } };
      if (rpc.method === "tools/call" && params.arguments?.slot) {
        starts++;
        if (starts === 2) bothStarted.release();
        await (params.arguments.slot === 1 ? first.opened : second.opened);
      }
      return baseHandler(activity, rpc);
    };
    const call = (tabId: string, slot = 0) =>
      client.post("rpc", {
        method: "tools/call",
        params: { name: "open_editor", arguments: { slot } },
        tabId,
      });
    const pendingFirst = call("a", 1);
    const pendingSecond = call("a", 2);
    try {
      await Promise.race([
        bothStarted.opened,
        ...[pendingFirst, pendingSecond].map(async (pending) => {
          const res = await pending;
          throw new Error(
            `RPC ended before both reached the session (${res.status.toString()})`,
          );
        }),
      ]);
      await expectJson(await call("a"), 429, { ok: false, code: -32000 });
      await expectJson(await call("b"), 200, { ok: true });
      first.release();
      await expectJson(await pendingFirst, 200, { ok: true });
      await expectJson(await call("a"), 200, { ok: true });
      store.updateActivity("act-1", { lifecycle: "blocked_trust" });
      second.release();
      await expectJson(await pendingSecond, 409, {
        ok: false,
        error: "Activity terminated before RPC completed.",
      });
    } finally {
      first.release();
      second.release();
      await Promise.allSettled([pendingFirst, pendingSecond]);
    }
  });

  it("maps MCP frame errors and transport failures without exhausting tab capacity", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const client = browser();
    const baseHandler = rpcHandler;
    let forwarded = 0;
    rpcHandler = (activity, rpc) => {
      if (rpc.method !== "tools/call") return baseHandler(activity, rpc);
      forwarded++;
      const { arguments: args } = rpc.params as {
        arguments?: { scenario?: string };
      };
      switch (args?.scenario) {
        case "big-response":
          return { jsonrpc: "2.0", id: rpc.id, result: "x".repeat(65_536) };
        case "bad-envelope":
          return [];
        case "incomplete-error":
          return { jsonrpc: "2.0", id: rpc.id, error: { code: "unknown" } };
        case "disconnect":
          throw new Error("MCP transport disconnected");
        default:
          return baseHandler(activity, rpc);
      }
    };
    const call = (args: Record<string, unknown>) =>
      client.post("rpc", {
        method: "tools/call",
        params: { name: "open_editor", arguments: args },
      });
    await expectJson(await call({ value: "✓".repeat(23_000) }), 200, {
      ok: false,
      code: -32600,
      error: "MCP request exceeds Kernel single-frame limit (65536 bytes).",
    });
    expect(forwarded).toBe(0);
    for (const [scenario, status, error] of [
      [
        "big-response",
        200,
        "MCP response exceeds Kernel single-frame limit (65536 bytes).",
      ],
      ["bad-envelope", 200, "Session reply is not a JSON-RPC object."],
      ["incomplete-error", 200, "MCP error response"],
      ["disconnect", 502, "MCP transport disconnected"],
    ] as const) {
      await expectJson(await call({ scenario }), status, {
        ok: false,
        code: -32000,
        error,
      });
    }
    await expectJson(await call({}), 200, { ok: true });
  });

  it("binds lazily on 127.0.0.1, enforces security headers, Host, Origin, CORS, and capability", async () => {
    seedRunningActivity();
    const { port } = await webHost.ensureStarted();
    expect(port).toBeGreaterThan(0);

    const url = webHost.issueUrl("act-1", "run-1");
    const { origin, activityId, cap } = parseCap(url);
    expect(origin).toBe(`http://127.0.0.1:${String(port)}`);
    expect(cap).toMatch(/^v1\./);

    // 1. GET /a/:id returns shell with strict security headers
    const shellRes = await fetch(`${origin}/a/${activityId}`);
    expect(shellRes.status).toBe(200);
    expect(shellRes.headers.get("cache-control")).toBe("no-store");
    expect(shellRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(shellRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(shellRes.headers.get("x-frame-options")).toBe("DENY");
    expect(shellRes.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );

    // 2. OPTIONS is rejected with 403
    const optRes = await rawHttpRequest({
      port,
      method: "OPTIONS",
      path: `/api/a/${activityId}/bootstrap`,
      headers: { Host: `127.0.0.1:${String(port)}` },
    });
    expect(optRes.status).toBe(403);

    // 3. Mismatched Host header is rejected with 403 (DNS rebinding guard)
    const badHostRes = await rawHttpRequest({
      port,
      method: "GET",
      path: `/a/${activityId}`,
      headers: { Host: "evil.example.com" },
    });
    expect(badHostRes.status).toBe(403);

    // 4. Wrong Origin on data plane -> 403 generic
    const badOriginRes = await fetch(
      `${origin}/api/a/${activityId}/bootstrap`,
      {
        method: "POST",
        headers: {
          Origin: "http://evil.example.com",
          "Content-Type": "application/json",
          Authorization: `IpabCap ${cap}`,
        },
        body: "{}",
      },
    );
    expect(badOriginRes.status).toBe(403);
    expect(await badOriginRes.json()).toEqual({
      error: "Activity unavailable",
    });

    // 5. Wrong capability or nonexistent activity both return identical 403
    const badCapRes = await fetch(`${origin}/api/a/${activityId}/bootstrap`, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        Authorization: "IpabCap v1.wrongtoken",
      },
      body: "{}",
    });
    expect(badCapRes.status).toBe(403);
    expect(await badCapRes.json()).toEqual({ error: "Activity unavailable" });

    const missingActRes = await fetch(`${origin}/api/a/nonexistent/bootstrap`, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        Authorization: `IpabCap ${cap}`,
      },
      body: "{}",
    });
    expect(missingActRes.status).toBe(403);
    expect(await missingActRes.json()).toEqual({
      error: "Activity unavailable",
    });

    // 6. Wrong Content-Type -> 415
    const badCtRes = await fetch(`${origin}/api/a/${activityId}/bootstrap`, {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "text/plain",
        Authorization: `IpabCap ${cap}`,
      },
      body: "{}",
    });
    expect(badCtRes.status).toBe(415);
  });

  it("negotiates MCP Apps UI, injects sandbox CSP, filters model-only tools, and proxies RPC", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const { origin, activityId, cap } = parseCap(
      webHost.issueUrl("act-1", "run-1"),
    );

    const headers = {
      Origin: origin,
      "Content-Type": "application/json",
      Authorization: `IpabCap ${cap}`,
    };

    const bootRes = await fetch(`${origin}/api/a/${activityId}/bootstrap`, {
      method: "POST",
      headers,
      body: "{}",
    });
    expect(bootRes.status).toBe(200);
    const boot = (await bootRes.json()) as {
      status: string;
      uiResources: Array<{ uri: string; name: string }>;
      selectedResource: { uri: string; sandboxUrl: string } | null;
    };
    expect(boot.status).toBe("ready");
    expect(boot.selectedResource?.uri).toBe("ui://demo/editor.html");
    expect(boot.selectedResource?.sandboxUrl).toMatch(
      /^\/sandbox\/[A-Za-z0-9_-]+$/,
    );

    // Fetch the isolated sandbox document via one-time ticket (Bug #41)
    const sandboxUrl = `${origin}${boot.selectedResource?.sandboxUrl ?? ""}`;
    const sandboxRes = await fetch(sandboxUrl);
    expect(sandboxRes.status).toBe(200);
    expect(sandboxRes.headers.get("content-type")).toBe(
      "text/html; charset=utf-8",
    );
    expect(sandboxRes.headers.get("x-frame-options")).toBe("SAMEORIGIN");
    expect(sandboxRes.headers.get("cache-control")).toBe("no-store");
    expect(sandboxRes.headers.get("referrer-policy")).toBe("no-referrer");
    const sandboxCsp = sandboxRes.headers.get("content-security-policy") ?? "";
    expect(sandboxCsp).toContain(
      "script-src 'unsafe-inline' 'unsafe-eval' blob: data:",
    );
    expect(sandboxCsp).toContain("style-src 'unsafe-inline' blob: data:");
    expect(sandboxCsp).toContain("connect-src 'none'");
    expect(sandboxCsp).toContain("frame-ancestors 'self'");
    const sandboxBody = await sandboxRes.text();
    expect(sandboxBody).toContain("<h1>Hello</h1>");
    expect(sandboxBody).not.toContain('http-equiv="Content-Security-Policy"');

    // Ticket is strictly one-time: second fetch must return 404
    const replayRes = await fetch(sandboxUrl);
    expect(replayRes.status).toBe(404);

    // Ticket minted before termination is purged when activity terminates
    const boot2Res = await fetch(`${origin}/api/a/${activityId}/bootstrap`, {
      method: "POST",
      headers,
      body: "{}",
    });
    const boot2 = (await boot2Res.json()) as {
      selectedResource: { sandboxUrl: string } | null;
    };
    const purgedSandboxUrl = `${origin}${boot2.selectedResource?.sandboxUrl ?? ""}`;
    webHost.onActivityTerminated(activityId, "killed");
    const afterTermRes = await fetch(purgedSandboxUrl);
    expect(afterTermRes.status).toBe(404);

    // Unknown ticket returns 404
    const unknownTicketRes = await fetch(
      `${origin}/sandbox/nonexistent-ticket`,
    );
    expect(unknownTicketRes.status).toBe(404);

    // notifications/initialized was sent
    expect(
      notifyLog.some((n) => n.rpc.method === "notifications/initialized"),
    ).toBe(true);

    // Allowed app tool call succeeds
    const callOk = await fetch(`${origin}/api/a/${activityId}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "open_editor", arguments: {} },
      }),
    });
    expect(callOk.status).toBe(200);
    const callOkJson = (await callOk.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(callOkJson.result.content[0]?.text).toBe("called:open_editor");

    // Model-only tool call is rejected with 403
    const callModelOnly = await fetch(`${origin}/api/a/${activityId}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "secret_model_only", arguments: {} },
      }),
    });
    expect(callModelOnly.status).toBe(403);

    // Non-allowlisted method is rejected with 403
    const badMethod = await fetch(`${origin}/api/a/${activityId}/rpc`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "sampling/createMessage",
        params: {},
      }),
    });
    expect(badMethod.status).toBe(403);
  });

  it("handles no_ui, non_mcp, and uncached transient protocol_error states", async () => {
    seedRunningActivity("act-noui", "run-noui");
    seedRunningActivity("act-nonmcp", "run-nonmcp");
    seedRunningActivity("act-retry", "run-retry");
    await webHost.ensureStarted();

    let retryAttempt = 0;
    const baseHandler = rpcHandler;
    rpcHandler = (activityId, rpc) => {
      if (activityId === "act-noui") {
        if (rpc.method === "tools/list") {
          return { jsonrpc: "2.0", id: rpc.id, result: { tools: [] } };
        }
        if (rpc.method === "resources/list") {
          return { jsonrpc: "2.0", id: rpc.id, result: { resources: [] } };
        }
        return baseHandler(activityId, rpc);
      }
      if (activityId === "act-nonmcp") {
        return { notJsonRpc: true };
      }
      if (activityId === "act-retry") {
        retryAttempt += 1;
        if (retryAttempt === 1) {
          throw new Error("transient kernel timeout");
        }
        return baseHandler(activityId, rpc);
      }
      return baseHandler(activityId, rpc);
    };

    const postBoot = async (actId: string, runId: string) => {
      const { origin, cap } = parseCap(webHost.issueUrl(actId, runId));
      const res = await fetch(`${origin}/api/a/${actId}/bootstrap`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          Authorization: `IpabCap ${cap}`,
        },
        body: "{}",
      });
      return (await res.json()) as { status: string };
    };

    expect((await postBoot("act-noui", "run-noui")).status).toBe("no_ui");
    expect((await postBoot("act-nonmcp", "run-nonmcp")).status).toBe("non_mcp");

    // Transient error is reported as protocol_error and NOT cached
    expect((await postBoot("act-retry", "run-retry")).status).toBe(
      "protocol_error",
    );
    expect((await postBoot("act-retry", "run-retry")).status).toBe("ready");
  });

  it("submits events with submissionId idempotency and 64 KiB cap", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const { origin, activityId, cap } = parseCap(
      webHost.issueUrl("act-1", "run-1"),
    );
    const headers = {
      Origin: origin,
      "Content-Type": "application/json",
      Authorization: `IpabCap ${cap}`,
    };

    // Submit message event with submissionId
    const ev1 = await fetch(`${origin}/api/a/${activityId}/event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "message",
        payload: {
          role: "user",
          content: [{ type: "text", text: "Save done" }],
        },
        submissionId: "sub-1",
      }),
    });
    expect(ev1.status).toBe(200);
    const ev1Body = (await ev1.json()) as {
      seq: number;
      idempotentReplay: boolean;
    };
    expect(ev1Body.seq).toBe(1);
    expect(ev1Body.idempotentReplay).toBe(false);

    // Retry same submissionId -> idempotentReplay, no new event
    const ev1Dup = await fetch(`${origin}/api/a/${activityId}/event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "message",
        payload: {
          role: "user",
          content: [{ type: "text", text: "Save done" }],
        },
        submissionId: "sub-1",
      }),
    });
    expect(ev1Dup.status).toBe(200);
    const ev1DupBody = (await ev1Dup.json()) as {
      seq: number;
      idempotentReplay: boolean;
    };
    expect(ev1DupBody.seq).toBe(1);
    expect(ev1DupBody.idempotentReplay).toBe(true);

    // Exact 65536-byte JSON payload -> 200
    const exactWrapperBytes = Buffer.byteLength(
      JSON.stringify({ blob: "" }),
      "utf8",
    );
    const exactRes = await fetch(`${origin}/api/a/${activityId}/event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "message",
        submissionId: "sub-exact-64k",
        payload: { blob: "a".repeat(65_536 - exactWrapperBytes) },
      }),
    });
    expect(exactRes.status).toBe(200);
    const exactBody = (await exactRes.json()) as {
      ok: boolean;
      seq: number;
      idempotentReplay: boolean;
    };
    expect(exactBody).toEqual({ ok: true, seq: 2, idempotentReplay: false });

    // Oversized payload by 1 byte (65537 bytes > 64 KiB) -> 413 with PAYLOAD_TOO_LARGE code
    const bigRes = await fetch(`${origin}/api/a/${activityId}/event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "message",
        submissionId: "sub-big-64k-plus-1",
        payload: { blob: "x".repeat(65_537 - exactWrapperBytes) },
      }),
    });
    expect(bigRes.status).toBe(413);
    const bigBody = (await bigRes.json()) as {
      ok: boolean;
      code?: string;
      error: string;
      details?: { byteLength: number; maxBytes: number };
    };
    expect(bigBody.ok).toBe(false);
    expect(bigBody.code).toBe("PAYLOAD_TOO_LARGE");
    expect(bigBody.error).toContain("65537 bytes");
    expect(bigBody.details).toEqual({ byteLength: 65_537, maxBytes: 65_536 });

    // Oversized HTTP request body (> 128 KiB) -> 413 with PAYLOAD_TOO_LARGE code
    const hugeRes = await fetch(`${origin}/api/a/${activityId}/event`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "context",
        submissionId: "sub-huge",
        payload: { blob: "y".repeat(140_000) },
      }),
    });
    expect(hugeRes.status).toBe(413);
    const hugeBody = (await hugeRes.json()) as {
      ok: boolean;
      code?: string;
      error: string;
    };
    expect(hugeBody.ok).toBe(false);
    expect(hugeBody.code).toBe("PAYLOAD_TOO_LARGE");

    // Verify eventLog has exactly 2 events (no oversize append)
    const waited = await eventLog.wait({
      activityId: "act-1",
      afterSeq: 0,
      timeoutMs: 0,
    });
    expect(waited.events).toHaveLength(2);
    expect(waited.events[0]?.kind).toBe("message");
    expect(waited.events[1]?.seq).toBe(2);
  });

  it("manages multi-tab browser attach, reconnect grace, detach, and terminal teardown", async () => {
    seedRunningActivity();
    await webHost.ensureStarted();
    const { origin, activityId, cap } = parseCap(
      webHost.issueUrl("act-1", "run-1"),
    );

    const openTab = async () => {
      const controller = new AbortController();
      const res = await fetch(`${origin}/api/a/${activityId}/attach`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          Authorization: `IpabCap ${cap}`,
        },
        body: "{}",
        signal: controller.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      const readResult = (await reader.read()) as {
        done: boolean;
        value?: Uint8Array;
      };
      const line = Buffer.from(readResult.value!).toString("utf8").trim();
      const frame = JSON.parse(line) as { type: string; tabId?: string };
      return { controller, reader, frame };
    };

    const tab1 = await openTab();
    expect(tab1.frame.type).toBe("ready");
    expect(attachedCalls).toEqual(["act-1"]);
    expect(webHost.hasBrowserAttachment("act-1")).toBe(true);

    const tab2 = await openTab();
    expect(tab2.frame.type).toBe("ready");
    expect(attachedCalls).toEqual(["act-1"]); // still 1 transition
    expect(webHost.hasBrowserAttachment("act-1")).toBe(true);

    // Closing tab1 does NOT detach because tab2 is still open
    tab1.controller.abort();
    await new Promise((r) => setTimeout(r, 180));
    expect(detachedCalls).toEqual([]);
    expect(webHost.hasBrowserAttachment("act-1")).toBe(true);

    // Closing tab2 starts reconnect grace; opening tab3 before grace expires cancels detach
    tab2.controller.abort();
    await new Promise((r) => setTimeout(r, 40));
    expect(webHost.hasBrowserAttachment("act-1")).toBe(true);
    const tab3 = await openTab();
    await new Promise((r) => setTimeout(r, 160));
    expect(detachedCalls).toEqual([]);
    expect(webHost.hasBrowserAttachment("act-1")).toBe(true);

    // Terminal notification sends terminal frame and closes tab3
    webHost.onActivityTerminated("act-1", "killed");
    expect(webHost.hasBrowserAttachment("act-1")).toBe(false);
    const termRead = (await tab3.reader.read()) as {
      done: boolean;
      value?: Uint8Array;
    };
    const termLine = Buffer.from(termRead.value!).toString("utf8").trim();
    expect(JSON.parse(termLine)).toEqual({
      type: "terminal",
      reason: "killed",
    });

    // Closing last tab when activity is still active triggers markBrowserDetached after grace
    seedRunningActivity("act-2", "run-2");
    const {
      origin: o2,
      activityId: a2,
      cap: c2,
    } = parseCap(webHost.issueUrl("act-2", "run-2"));
    const ctrl2 = new AbortController();
    const res2 = await fetch(`${o2}/api/a/${a2}/attach`, {
      method: "POST",
      headers: {
        Origin: o2,
        "Content-Type": "application/json",
        Authorization: `IpabCap ${c2}`,
      },
      body: "{}",
      signal: ctrl2.signal,
    });
    const rdr2 = res2.body!.getReader();
    await rdr2.read();
    expect(attachedCalls).toContain("act-2");
    expect(webHost.hasBrowserAttachment("act-2")).toBe(true);
    ctrl2.abort();
    await new Promise((r) => setTimeout(r, 200));
    expect(detachedCalls).toContain("act-2");
    expect(webHost.hasBrowserAttachment("act-2")).toBe(false);
  });

  it("throws WEB_HOST_BIND_FAILED when bindHost is invalid and omits webUrl for remote open", async () => {
    const badHost = new L1WebHost({
      store,
      activityManager: {
        inspect: () => {
          throw new Error("unused");
        },
        request: () => Promise.resolve({ data: "" }),
        notify: () => Promise.resolve(),
        markBrowserAttached: () => null,
        markBrowserDetached: () => null,
      },
      eventLog,
      bindHost: "256.256.256.256",
    });
    await expect(badHost.ensureStarted()).rejects.toBeInstanceOf(WebHostError);
    await expect(badHost.ensureStarted()).rejects.toMatchObject({
      code: "WEB_HOST_BIND_FAILED",
    });

    // Verify local open returns webUrl while remote open omits webUrl
    seedRunningActivity();
    const ensureSpy = vi.spyOn(webHost, "ensureStarted");
    const api = createL1HostApi({
      getStatus: () => ({}) as never,
      requestShutdown: () => undefined,
      isStopping: () => false,
      getKernelClient: () => ({}) as never,
      getDeviceId: () => "dev-1",
      serviceManager: {} as never,
      activityManager: {
        open: () =>
          Promise.resolve({
            activityId: "act-1",
            sessionId: "sess-1",
            attachmentId: null,
            disposition: "created" as const,
            activity: store.getActivity("act-1")!,
          }),
        inspect: (id: string) => ({
          activity: store.getActivity(id)!,
          activeRun: store.listRunsByOwner("activity", id)[0] ?? null,
          attachments: [],
        }),
      } as never,
      handoffNote: {} as never,
      webHost,
    });

    const controller = new AbortController();
    const remoteRes = await api.activities.open(
      { appCid: "bafyapp1" },
      {
        source: "remote",
        principal: { subject: "remote-test", scope: "remote" } as never,
        signal: controller.signal,
      },
    );
    expect(remoteRes.webUrl).toBeUndefined();
    expect(ensureSpy).not.toHaveBeenCalled();

    const localRes = await api.activities.open(
      { appCid: "bafyapp1" },
      { source: "local", signal: controller.signal },
    );
    expect(localRes.webUrl).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/a\/act-1#v1\./,
    );
    expect(ensureSpy).toHaveBeenCalledTimes(1);
  });

  it("clears the Loading badge after Reload, ui/initialize, resource switch, and overlapping reloads", async () => {
    seedRunningActivity();
    const baseHandler = rpcHandler;
    rpcHandler = (activityId, rpc) => {
      if (rpc.method === "resources/list") {
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            resources: [
              {
                uri: "ui://demo/editor.html",
                name: "Demo Editor",
                mimeType: "text/html;profile=mcp-app",
              },
              {
                uri: "ui://demo/settings.html",
                name: "Settings",
                mimeType: "text/html;profile=mcp-app",
              },
            ],
          },
        };
      }
      if (rpc.method === "resources/read") {
        const uri =
          (rpc.params as { uri?: string } | undefined)?.uri ??
          "ui://demo/editor.html";
        return {
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            contents: [
              {
                uri,
                mimeType: "text/html;profile=mcp-app",
                text: `<html><body><h1>${uri}</h1></body></html>`,
              },
            ],
          },
        };
      }
      return baseHandler(activityId, rpc);
    };

    await webHost.ensureStarted();
    const webUrl = webHost.issueUrl("act-1", "run-1");
    const parsedUrl = new URL(webUrl);

    type Listener = (event: unknown) => void;
    interface MockElement {
      textContent: string;
      className: string;
      hidden: boolean;
      value: string;
      innerHTML: string;
      selected?: boolean;
      children: MockElement[];
      src: string;
      attrs: Record<string, string>;
      contentWindow: {
        postMessage: (msg: unknown, targetOrigin: string) => void;
      };
      addEventListener: (type: string, fn: Listener) => void;
      dispatch: (type: string, event?: unknown) => void;
      appendChild: (child: MockElement) => MockElement;
      setAttribute: (name: string, value: string) => void;
      getAttribute: (name: string) => string | null;
      removeAttribute: (name: string) => void;
    }

    const postedToFrame: unknown[] = [];
    const makeEl = (): MockElement => {
      const listeners = new Map<string, Listener[]>();
      let srcAttr: string | null = null;
      const el: MockElement = {
        textContent: "",
        className: "",
        hidden: false,
        value: "",
        innerHTML: "",
        children: [],
        attrs: {},
        get src() {
          return srcAttr ?? "";
        },
        set src(v: string) {
          srcAttr = v;
        },
        contentWindow: {
          postMessage(msg: unknown) {
            postedToFrame.push(msg);
          },
        },
        addEventListener(type: string, fn: Listener) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch(type: string, event?: unknown) {
          for (const fn of listeners.get(type) ?? []) {
            fn(event ?? {});
          }
        },
        appendChild(child: MockElement) {
          el.children.push(child);
          if (child.selected) {
            el.value = child.value;
          }
          return child;
        },
        setAttribute(name: string, value: string) {
          el.attrs[name] = value;
        },
        getAttribute(name: string) {
          if (name === "src") return srcAttr;
          return el.attrs[name] ?? null;
        },
        removeAttribute(name: string) {
          if (name === "src") {
            srcAttr = null;
          } else {
            delete el.attrs[name];
          }
        },
      };
      return el;
    };

    const elements: Record<string, MockElement> = {
      "status-banner": makeEl(),
      "status-pill": makeEl(),
      "banner-message": makeEl(),
      "banner-reload-btn": makeEl(),
      "resource-switcher": makeEl(),
      "switcher-toggle": makeEl(),
      "switcher-drawer": makeEl(),
      "resource-select": makeEl(),
      "reload-btn": makeEl(),
      "retry-btn": makeEl(),
      "app-frame": makeEl(),
      "status-panel": makeEl(),
      "status-heading": makeEl(),
      "status-message": makeEl(),
    };
    elements["banner-message"]!.hidden = true;
    elements["banner-reload-btn"]!.hidden = true;
    elements["resource-switcher"]!.hidden = true;
    elements["switcher-drawer"]!.hidden = true;
    elements["status-panel"]!.hidden = true;
    elements["resource-select"]!.hidden = true;
    elements["retry-btn"]!.hidden = true;

    const windowListeners = new Map<string, Listener[]>();
    const documentListeners = new Map<string, Listener[]>();
    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

    let attachFetchCount = 0;
    let bootstrapInterceptor:
      ((run: () => Promise<Response>) => Promise<Response>) | null = null;
    let activeAttachCancel: (() => void) | null = null;

    const shellFetch = (
      input: string | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const rawUrl = typeof input === "string" ? input : input.toString();
      const targetUrl = rawUrl.startsWith("/")
        ? `${parsedUrl.origin}${rawUrl}`
        : rawUrl;
      const headers = new Headers(init?.headers);
      headers.set("Origin", parsedUrl.origin);
      const run = () => fetch(targetUrl, { ...init, headers });

      if (rawUrl.endsWith("/bootstrap") && bootstrapInterceptor) {
        const interceptor = bootstrapInterceptor;
        bootstrapInterceptor = null;
        return interceptor(run);
      }

      if (rawUrl.endsWith("/attach")) {
        attachFetchCount += 1;
        return run().then((res) => {
          if (!res.body) return res;
          const upstream = res.body.getReader();
          const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              try {
                const chunk = (await upstream.read()) as {
                  done: boolean;
                  value?: Uint8Array;
                };
                if (chunk.done || !chunk.value) {
                  controller.close();
                  return;
                }
                controller.enqueue(chunk.value);
              } catch {
                try {
                  controller.close();
                } catch {
                  // already closed
                }
              }
            },
            cancel() {
              void upstream.cancel();
            },
          });
          activeAttachCancel = () => {
            void upstream.cancel();
          };
          return new Response(stream, {
            status: res.status,
            headers: res.headers,
          });
        });
      }

      return run();
    };

    const waitFor = async (
      predicate: () => boolean,
      timeoutMs = 2000,
    ): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for condition (pill=${elements["status-pill"]!.textContent})`,
          );
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const locationObj = {
      pathname: parsedUrl.pathname,
      hash: parsedUrl.hash,
    };

    const context = {
      window: {
        location: locationObj,
        matchMedia: () => ({ matches: false }),
        addEventListener(type: string, fn: Listener) {
          const list = windowListeners.get(type) ?? [];
          list.push(fn);
          windowListeners.set(type, list);
        },
      },
      document: {
        getElementById(id: string) {
          return elements[id] ?? null;
        },
        createElement() {
          return makeEl();
        },
        addEventListener(type: string, fn: Listener) {
          const list = documentListeners.get(type) ?? [];
          list.push(fn);
          documentListeners.set(type, list);
        },
      },
      history: {
        replaceState(_s: unknown, _t: string, url: string) {
          locationObj.pathname = url;
          locationObj.hash = "";
        },
      },
      fetch: shellFetch,
      AbortController,
      TextDecoder,
      encodeURIComponent,
      setTimeout: (fn: () => void, ms?: number) => {
        const t = setTimeout(() => {
          pendingTimers.delete(t);
          fn();
        }, ms);
        pendingTimers.add(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => {
        pendingTimers.delete(t);
        clearTimeout(t);
      },
    };

    try {
      vm.runInNewContext(WEB_HOST_SHELL_JS, context);

      // 1. Initial load: bootstrap -> showFrame -> attach ready + iframe load -> Connected
      await waitFor(() => elements["app-frame"]!.src.startsWith("/sandbox/"));
      const initialSrc = elements["app-frame"]!.src;
      expect(elements["status-pill"]!.textContent).toBe("Loading");
      expect(elements["status-banner"]!.hidden).toBe(false);
      expect(elements["resource-switcher"]!.hidden).toBe(false);
      expect(elements["switcher-drawer"]!.hidden).toBe(true);
      expect(elements["switcher-toggle"]!.textContent).toBe("Views (2)");
      elements["app-frame"]!.dispatch("load");
      await waitFor(() => elements["status-pill"]!.textContent === "Connected");
      expect(elements["status-pill"]!.className).toBe(
        "shell-pill shell-pill-ok",
      );
      expect(elements["status-banner"]!.hidden).toBe(true);
      expect(attachFetchCount).toBe(1);

      // Collapsible switcher expands on toggle click and collapses on Escape
      elements["switcher-toggle"]!.dispatch("click");
      expect(elements["switcher-drawer"]!.hidden).toBe(false);
      expect(elements["switcher-toggle"]!.getAttribute("aria-expanded")).toBe(
        "true",
      );
      for (const fn of documentListeners.get("keydown") ?? []) {
        fn({ key: "Escape" });
      }
      expect(elements["switcher-drawer"]!.hidden).toBe(true);
      expect(elements["switcher-toggle"]!.getAttribute("aria-expanded")).toBe(
        "false",
      );

      // 2. Click Reload while attached: pill goes Loading -> Connected after iframe load (no second /attach)
      elements["reload-btn"]!.dispatch("click");
      expect(elements["status-pill"]!.textContent).toBe("Loading");
      expect(elements["status-banner"]!.hidden).toBe(false);
      await waitFor(
        () =>
          elements["app-frame"]!.src.startsWith("/sandbox/") &&
          elements["app-frame"]!.src !== initialSrc,
      );
      const reloadedSrc1 = elements["app-frame"]!.src;
      expect(attachFetchCount).toBe(1);
      expect(elements["status-pill"]!.textContent).toBe("Loading");
      elements["app-frame"]!.dispatch("load");
      expect(elements["status-pill"]!.textContent).toBe("Connected");
      expect(elements["status-pill"]!.className).toBe(
        "shell-pill shell-pill-ok",
      );
      expect(elements["status-banner"]!.hidden).toBe(true);

      // 3. Second Reload: MCP App ui/initialize also clears Loading -> Connected
      elements["reload-btn"]!.dispatch("click");
      expect(elements["status-pill"]!.textContent).toBe("Loading");
      await waitFor(
        () =>
          elements["app-frame"]!.src.startsWith("/sandbox/") &&
          elements["app-frame"]!.src !== reloadedSrc1,
      );
      const reloadedSrc2 = elements["app-frame"]!.src;
      for (const fn of windowListeners.get("message") ?? []) {
        fn({
          source: elements["app-frame"]!.contentWindow,
          data: { jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} },
        });
      }
      expect(elements["status-pill"]!.textContent).toBe("Connected");
      expect(elements["status-banner"]!.hidden).toBe(true);
      expect(postedToFrame).toHaveLength(1);

      // 4. Switching resourceSelect collapses drawer and clears Loading -> Connected on iframe load
      elements["switcher-toggle"]!.dispatch("click");
      expect(elements["switcher-drawer"]!.hidden).toBe(false);
      elements["resource-select"]!.value = "ui://demo/settings.html";
      elements["resource-select"]!.dispatch("change");
      expect(elements["switcher-drawer"]!.hidden).toBe(true);
      expect(elements["status-pill"]!.textContent).toBe("Loading");
      await waitFor(
        () =>
          elements["app-frame"]!.src.startsWith("/sandbox/") &&
          elements["app-frame"]!.src !== reloadedSrc2,
      );
      const switchedSrc = elements["app-frame"]!.src;
      elements["app-frame"]!.dispatch("load");
      expect(elements["status-pill"]!.textContent).toBe("Connected");
      expect(elements["status-banner"]!.hidden).toBe(true);

      // 5. Overlapping Reload clicks: stale first bootstrap response is ignored
      let releaseFirstBootstrap: (() => void) | null = null;
      const firstBootstrapGate = new Promise<void>((resolve) => {
        releaseFirstBootstrap = resolve;
      });
      bootstrapInterceptor = async (run) => {
        const res = await run();
        await firstBootstrapGate;
        return res;
      };
      elements["reload-btn"]!.dispatch("click");
      expect(elements["status-pill"]!.textContent).toBe("Loading");
      elements["reload-btn"]!.dispatch("click");
      await waitFor(
        () =>
          elements["app-frame"]!.src.startsWith("/sandbox/") &&
          elements["app-frame"]!.src !== switchedSrc,
      );
      const newerSrc = elements["app-frame"]!.src;
      releaseFirstBootstrap!();
      await new Promise((r) => setTimeout(r, 40));
      expect(elements["app-frame"]!.src).toBe(newerSrc);
      expect(elements["status-pill"]!.textContent).toBe("Loading");
      elements["app-frame"]!.dispatch("load");
      expect(elements["status-pill"]!.textContent).toBe("Connected");
      expect(elements["status-banner"]!.hidden).toBe(true);

      // 6. Attach stream disconnect shows Host Reconnecting banner with Reload, then hides on recovery
      activeAttachCancel!();
      await waitFor(
        () => elements["status-pill"]!.textContent === "Reconnecting",
      );
      expect(elements["status-banner"]!.hidden).toBe(false);
      expect(elements["banner-reload-btn"]!.hidden).toBe(false);
      await waitFor(
        () =>
          attachFetchCount >= 2 &&
          elements["status-pill"]!.textContent === "Connected",
      );
      expect(elements["status-banner"]!.hidden).toBe(true);
      expect(elements["banner-reload-btn"]!.hidden).toBe(true);
    } finally {
      for (const t of pendingTimers) {
        clearTimeout(t);
      }
      for (const fn of windowListeners.get("pagehide") ?? []) {
        fn({});
      }
    }
  });

  it("renders chromeless full-bleed shell for single-resource apps and shows Host banner/panel on termination", async () => {
    // Verify Option C markup & CSS invariants
    expect(WEB_HOST_SHELL_HTML).not.toContain('class="shell-bar"');
    expect(WEB_HOST_SHELL_HTML).toContain('id="status-banner"');
    expect(WEB_HOST_SHELL_HTML).toContain('id="resource-switcher"');
    expect(WEB_HOST_SHELL_HTML).toContain('sandbox="allow-scripts"');
    expect(WEB_HOST_SHELL_CSS).toContain(
      "[hidden] { display: none !important; }",
    );

    seedRunningActivity();
    await webHost.ensureStarted();
    const webUrl = webHost.issueUrl("act-1", "run-1");
    const parsedUrl = new URL(webUrl);

    type Listener = (event: unknown) => void;
    interface MockEl {
      textContent: string;
      className: string;
      hidden: boolean;
      value: string;
      innerHTML: string;
      src: string;
      attrs: Record<string, string>;
      contentWindow: { postMessage: () => void };
      addEventListener: (type: string, fn: Listener) => void;
      dispatch: (type: string, event?: unknown) => void;
      appendChild: (child: MockEl) => MockEl;
      setAttribute: (name: string, value: string) => void;
      getAttribute: (name: string) => string | null;
      removeAttribute: (name: string) => void;
    }

    const makeEl = (): MockEl => {
      const listeners = new Map<string, Listener[]>();
      let srcAttr: string | null = null;
      const el: MockEl = {
        textContent: "",
        className: "",
        hidden: false,
        value: "",
        innerHTML: "",
        attrs: {},
        get src() {
          return srcAttr ?? "";
        },
        set src(v: string) {
          srcAttr = v;
        },
        contentWindow: { postMessage: () => undefined },
        addEventListener(type: string, fn: Listener) {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
        dispatch(type: string, event?: unknown) {
          for (const fn of listeners.get(type) ?? []) {
            fn(event ?? {});
          }
        },
        appendChild(child: MockEl) {
          return child;
        },
        setAttribute(name: string, value: string) {
          el.attrs[name] = value;
        },
        getAttribute(name: string) {
          return name === "src" ? srcAttr : (el.attrs[name] ?? null);
        },
        removeAttribute(name: string) {
          if (name === "src") srcAttr = null;
        },
      };
      return el;
    };

    const elements: Record<string, MockEl> = {
      "status-banner": makeEl(),
      "status-pill": makeEl(),
      "banner-message": makeEl(),
      "banner-reload-btn": makeEl(),
      "resource-switcher": makeEl(),
      "switcher-toggle": makeEl(),
      "switcher-drawer": makeEl(),
      "resource-select": makeEl(),
      "reload-btn": makeEl(),
      "retry-btn": makeEl(),
      "app-frame": makeEl(),
      "status-panel": makeEl(),
      "status-heading": makeEl(),
      "status-message": makeEl(),
    };
    elements["banner-message"]!.hidden = true;
    elements["banner-reload-btn"]!.hidden = true;
    elements["resource-switcher"]!.hidden = true;
    elements["switcher-drawer"]!.hidden = true;
    elements["status-panel"]!.hidden = true;
    elements["resource-select"]!.hidden = true;
    elements["retry-btn"]!.hidden = true;

    const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
    const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out (pill=${elements["status-pill"]!.textContent})`,
          );
        }
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    const context = {
      window: {
        location: { pathname: parsedUrl.pathname, hash: parsedUrl.hash },
        matchMedia: () => ({ matches: false }),
        addEventListener: () => undefined,
      },
      document: {
        getElementById: (id: string) => elements[id] ?? null,
        createElement: () => makeEl(),
        addEventListener: () => undefined,
      },
      fetch: (input: string | URL, init?: RequestInit) => {
        const rawUrl = typeof input === "string" ? input : input.toString();
        const targetUrl = rawUrl.startsWith("/")
          ? `${parsedUrl.origin}${rawUrl}`
          : rawUrl;
        const headers = new Headers(init?.headers);
        headers.set("Origin", parsedUrl.origin);
        return fetch(targetUrl, { ...init, headers });
      },
      AbortController,
      TextDecoder,
      encodeURIComponent,
      setTimeout: (fn: () => void, ms?: number) => {
        const t = setTimeout(() => {
          pendingTimers.delete(t);
          fn();
        }, ms);
        pendingTimers.add(t);
        return t;
      },
      clearTimeout: (t: ReturnType<typeof setTimeout>) => {
        pendingTimers.delete(t);
        clearTimeout(t);
      },
    };

    try {
      vm.runInNewContext(WEB_HOST_SHELL_JS, context);

      // Single-resource app: frame loads -> Connected -> both status-banner and resource-switcher hidden
      await waitFor(() => elements["app-frame"]!.src.startsWith("/sandbox/"));
      elements["app-frame"]!.dispatch("load");
      await waitFor(() => elements["status-pill"]!.textContent === "Connected");
      expect(elements["status-banner"]!.hidden).toBe(true);
      expect(elements["resource-switcher"]!.hidden).toBe(true);
      expect(elements["app-frame"]!.hidden).toBe(false);

      // Activity termination -> Host banner + status panel shown, iframe hidden & cleared
      webHost.onActivityTerminated("act-1", "exited");
      await waitFor(
        () => elements["status-pill"]!.textContent === "Terminated",
      );
      expect(elements["status-banner"]!.hidden).toBe(false);
      expect(elements["status-panel"]!.hidden).toBe(false);
      expect(elements["status-heading"]!.textContent).toBe("Activity Ended");
      expect(elements["status-message"]!.textContent).toContain("exited");
      expect(elements["app-frame"]!.hidden).toBe(true);
      expect(elements["app-frame"]!.getAttribute("src")).toBeNull();
    } finally {
      for (const t of pendingTimers) {
        clearTimeout(t);
      }
    }
  });
});

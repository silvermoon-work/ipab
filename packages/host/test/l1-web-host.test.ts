import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { L1ActivityEventLog } from "../src/l1-activity-event-log.js";
import { createL1HostApi } from "../src/l1-host-api.js";
import { L1Store } from "../src/l1-store.js";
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
  let dir: string;
  let store: L1Store;
  let eventLog: L1ActivityEventLog;
  let webHost: L1WebHost;
  let attachedCalls: string[];
  let detachedCalls: string[];
  let rpcHandler: (activityId: string, rpc: Record<string, unknown>) => unknown;
  let notifyLog: Array<{ activityId: string; rpc: Record<string, unknown> }>;

  function seedRunningActivity(activityId = "act-1", runId = "run-1"): void {
    store.createActivity({
      activityId,
      appCid: "bafyapp1",
      targetId: "/docs/a.md",
      lifecycle: "active",
      processState: "running",
      linkState: "detached",
    });
    const run = store.createRunIntent({
      runId,
      ownerKind: "activity",
      ownerId: activityId,
      runGeneration: 1,
      appCid: "bafyapp1",
      argv: [],
      approvedEpoch: "1",
      approvedBarrier: "b1",
    });
    store.updateRun(run.runId, { status: "running", sessionId: "sess-1" });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ipab-web-host-"));
    store = new L1Store(join(dir, "state.db"));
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
        request: (activityId, payload) => {
          const rpc = unb64(payload.data);
          const reply = rpcHandler(activityId, rpc);
          return Promise.resolve({ data: b64(reply) });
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
    });
  });

  afterEach(async () => {
    await webHost.stop();
    eventLog.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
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
});

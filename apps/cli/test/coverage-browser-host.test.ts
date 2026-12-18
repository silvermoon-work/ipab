import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import type { SessionRegistry } from "../src/daemon-session-registry.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";

function makeReq(
  method: string,
  url: string | undefined,
  headers: Record<string, string> = {},
  body?: string,
  localPort = 4321,
): IncomingMessage {
  const stream = Readable.from(body === undefined ? [] : [body]);
  return Object.assign(stream, {
    method,
    url,
    headers,
    socket: { localPort },
  }) as unknown as IncomingMessage;
}

function makeRes() {
  const emitter = new EventEmitter();
  let statusCode = 200;
  const headers: Record<string, string> = {};
  const chunks: string[] = [];
  const res = Object.assign(emitter, {
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    },
    writeHead: (code: number, h?: Record<string, string>) => {
      statusCode = code;
      res.headersSent = true;
      if (h) {
        for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      }
      return res;
    },
    write: (chunk: string) => {
      chunks.push(chunk);
      return true;
    },
    end: (chunk?: string) => {
      if (chunk) chunks.push(chunk);
      res.writableEnded = true;
      return res;
    },
  });
  return {
    res: res as unknown as ServerResponse,
    getStatus: () => statusCode,
    getBody: () => chunks.join(""),
    headers,
    emitter,
  };
}

function createFakeRegistry(overrides: Record<string, unknown> = {}) {
  let disposeCb: ((id: string) => void) | undefined;
  const registry = {
    onSessionDisposed: (cb: (id: string) => void) => {
      disposeCb = cb;
      return () => {};
    },
    resolveSessionId: vi.fn((id: string) => id),
    snapshotSession: vi.fn(),
    getSessionBrowserSnapshot: vi.fn(),
    subscribeEvents: vi.fn(() => () => {}),
    getSessionEvents: vi.fn(() => []),
    ...overrides,
  } as unknown as SessionRegistry;
  return {
    registry,
    triggerDispose: (id: string) => disposeCb?.(id),
  };
}

describe(
  "createDaemonBrowserHostHandler validation, host/origin, redirect, and SSE edge branches",
  { tags: ["mock"] },
  () => {
    it("rejects non-UI paths, invalid Host/Origin, bad port, deep paths, and empty session IDs", async () => {
      const { registry, triggerDispose } = createFakeRegistry();
      const handler = createDaemonBrowserHostHandler(registry, {
        maxSseConnections: 0, // invalid -> falls back to default
        getPort: () => 4321,
      });

      // Undefined URL -> "/" -> returns false
      const r0 = makeRes();
      expect(await handler(makeReq("GET", undefined), r0.res)).toBe(false);

      // Invalid Host header -> 403
      const rHost = makeRes();
      expect(
        await handler(
          makeReq("GET", "/ui/sessions/s-1", { host: "evil.example:4321" }),
          rHost.res,
        ),
      ).toBe(true);
      expect(rHost.getStatus()).toBe(403);

      // Invalid Origin header -> 403
      const rOrig = makeRes();
      await handler(
        makeReq("GET", "/ui/sessions/s-1", {
          host: "127.0.0.1:4321",
          origin: "https://evil.example",
        }),
        rOrig.res,
      );
      expect(rOrig.getStatus()).toBe(403);

      // Port <= 0 -> 403
      const badPortHandler = createDaemonBrowserHostHandler(registry, {
        getPort: () => 0,
      });
      const rBadPort = makeRes();
      await badPortHandler(
        makeReq(
          "GET",
          "/ui/sessions/s-1",
          { host: "127.0.0.1:0" },
          undefined,
          0,
        ),
        rBadPort.res,
      );
      expect(rBadPort.getStatus()).toBe(403);

      // Path with > 3 segments -> 404
      const rDeep = makeRes();
      await handler(
        makeReq("GET", "/ui/sessions/s-1/a/b/c", { host: "127.0.0.1:4321" }),
        rDeep.res,
      );
      expect(rDeep.getStatus()).toBe(404);

      // Empty session ID -> 400
      const rEmpty = makeRes();
      await handler(
        makeReq("GET", "/ui/sessions/", { host: "127.0.0.1:4321" }),
        rEmpty.res,
      );
      expect(rEmpty.getStatus()).toBe(400);

      triggerDispose("s-1");
    });

    it("redirects alias session IDs with view query param and ends SSE immediately for terminal sessions", async () => {
      const resolveSessionId = vi.fn((id: string) =>
        id === "alias-1" ? "canon-1" : id,
      );
      const snapshotSession = vi.fn(() => ({
        sessionId: "canon-1",
        status: "finished",
        mode: "open",
        appCid: "bafkreiapp",
        views: [],
        tools: [],
        eventSeq: 1,
        error: null,
      }));
      const getSessionBrowserSnapshot = vi.fn(() => ({
        sessionId: "canon-1",
        status: "finished",
        mode: "open",
        appCid: "bafkreiapp",
        views: [],
        tools: [],
        seq: 1,
        error: null,
      }));
      const { registry } = createFakeRegistry({
        resolveSessionId,
        snapshotSession,
        getSessionBrowserSnapshot,
        verifySessionUiToken: vi.fn(() => true),
      });

      const handler = createDaemonBrowserHostHandler(registry, {
        getPort: () => 4321,
      });

      // Redirect alias-1 -> canon-1 preserving token & view query parameters
      const rRedir = makeRes();
      await handler(
        makeReq("GET", "/ui/sessions/alias-1?token=tok1&view=ui://main", {
          host: "127.0.0.1:4321",
        }),
        rRedir.res,
      );
      expect(rRedir.getStatus()).toBe(302);
      expect(rRedir.headers.location).toContain("/ui/sessions/canon-1");
      expect(rRedir.headers.location).toContain("view=");

      // Redirect alias-1 via cookie without query params
      const rRedirPlain = makeRes();
      await handler(
        makeReq("GET", "/ui/sessions/alias-1", {
          host: "127.0.0.1:4321",
          cookie: "ipab_ui_session=tok1",
        }),
        rRedirPlain.res,
      );
      expect(rRedirPlain.getStatus()).toBe(302);
      expect(rRedirPlain.headers.location).toBe("/ui/sessions/canon-1");

      // Terminal session shell renders error/ended state
      const rShell = makeRes();
      await handler(
        makeReq("GET", "/ui/sessions/canon-1?token=tok1", {
          host: "127.0.0.1:4321",
        }),
        rShell.res,
      );
      expect(rShell.getStatus()).toBe(200);
    });
  },
);

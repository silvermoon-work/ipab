import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import * as authoringModule from "../src/authoring.js";
import {
  DaemonHttpRouter,
  type DaemonHttpRouterHost,
} from "../src/daemon-service/http-router.js";

function createMockReq(
  method: string | undefined,
  url: string | undefined,
  body?: unknown,
  headers: Record<string, string> = {},
): IncomingMessage {
  const payload = body === undefined ? [] : [JSON.stringify(body)];
  const stream = Readable.from(payload);
  return Object.assign(stream, {
    method,
    url,
    headers,
  }) as unknown as IncomingMessage;
}

function createMockRes(
  opts: {
    writableNeedDrain?: boolean;
    writableLength?: number;
  } = {},
) {
  const emitter = new EventEmitter();
  let statusCode = 200;
  let headersSent = false;
  const headers: Record<string, string> = {};
  const chunks: string[] = [];
  const res = Object.assign(emitter, {
    headersSent,
    writableEnded: false,
    destroyed: false,
    writableNeedDrain: opts.writableNeedDrain ?? false,
    writableLength: opts.writableLength ?? 0,
    setHeader: (k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    },
    writeHead: (code: number, h?: Record<string, string>) => {
      statusCode = code;
      headersSent = true;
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
    destroy: () => {
      res.destroyed = true;
      return res;
    },
  });
  return {
    res: res as unknown as ServerResponse,
    getStatus: () => statusCode,
    getBody: () => chunks.join(""),
    headers,
  };
}

function createRouterHostMocks() {
  const activeRequests = new Map<AbortController, Promise<void>>();
  const activeRuns = new Map<string, unknown>();
  const requestShutdown = vi.fn();
  const snapshotSessions = vi.fn(() => []);
  const getPressureSnapshot = vi.fn(() =>
    Promise.resolve({
      maxSessions: 8,
      activeSlots: 0,
      normalActiveSlots: 0,
      consoleReservedActive: false,
      tierCounts: {
        foreground: 0,
        backgroundRetained: 0,
        backgroundReclaimable: 0,
      },
      memoryPressure: { state: "normal" },
      recentReclaims: [],
      quotaCandidates: [],
      memoryCandidates: [],
    }),
  );
  const hubResolve = vi.fn();
  const hubRemove = vi.fn();
  const hubList = vi.fn(() => Promise.resolve([]));
  const registerCliSession = vi.fn(() => ({ sessionId: "s-1" }));
  const openSession = vi.fn(() =>
    Promise.resolve({
      session: { sessionId: "s-open-1" },
      tools: [],
      views: [],
      reused: false,
    }),
  );
  const getSessionBrowserHostPath = vi.fn(() => "/ui/sessions/s-open-1");
  const requestGracefulShutdown = vi.fn();
  const callTool = vi.fn();
  const resolveSessionId = vi.fn();
  const applyStoreGatewayConfig = vi.fn(() => Promise.resolve());
  const setConfig = vi.fn();
  const resetConfig = vi.fn();
  const effectiveItems = vi.fn<
    () => Array<{
      key: string;
      value: string | number | boolean | null;
      source: string;
    }>
  >(() => [
    { key: "store.gateway", value: null, source: "default" },
    { key: "history.limit", value: 20, source: "default" },
  ]);

  const host = {
    stateDir: "D:\\fake-state",
    startedAt: "invalid-date",
    daemonPort: null,
    activeRequests,
    activeRuns,
    telemetry: {
      runWithContext: <T>(_ctx: unknown, fn: () => T) => fn(),
    },
    state: {
      allSwarms: () => [{ cid: LOCAL_SWARM_URL, alias: "local", local: true }],
      config: () => ({}),
      setConfig,
      resetConfig,
      removeSwarm: vi.fn(),
    },
    hubManager: {
      resolve: hubResolve,
      remove: hubRemove,
      list: hubList,
    },
    sessionRegistry: {
      snapshotSessions,
      getPressureSnapshot,
      registerCliSession,
      openSession,
      getSessionBrowserHostPath,
      requestGracefulShutdown,
      callTool,
      resolveSessionId,
    },
    applyStoreGatewayConfig,
    effectiveItems,
    requestShutdown,
    onSwarmChange: vi.fn(),
  } as unknown as DaemonHttpRouterHost;

  const router = new DaemonHttpRouter(host);
  return {
    router,
    host,
    activeRuns,
    requestShutdown,
    hubResolve,
    hubRemove,
    registerCliSession,
    openSession,
    getSessionBrowserHostPath,
    requestGracefulShutdown,
    callTool,
    resolveSessionId,
    applyStoreGatewayConfig,
    setConfig,
    resetConfig,
    effectiveItems,
  };
}

describe(
  "DaemonHttpRouter route edge, shutdown, status, CLI registration, and session close/call branches",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("handles default method/url, empty route params, daemon status null port/invalid startedAt, and shutdown rejection summary", async () => {
      const m = createRouterHostMocks();

      // Default method/url (unmatched GET /)
      const r0 = createMockRes();
      expect(
        await m.router.handleRequest(
          createMockReq(undefined, undefined),
          r0.res,
        ),
      ).toBe(false);

      // Empty encoded ref/id routes return false (unmatched)
      for (const [method, path] of [
        ["GET", "/v1/swarms//meta"],
        ["GET", "/v1/sessions/"],
        ["GET", "/v1/sessions//note"],
        ["PUT", "/v1/sessions//note"],
        ["DELETE", "/v1/sessions//retention"],
        ["POST", "/v1/sessions//close"],
      ] as const) {
        const r = createMockRes();
        expect(
          await m.router.handleRequest(createMockReq(method, path), r.res),
        ).toBe(false);
      }

      // GET /v1/daemon/status with daemonPort=null and invalid startedAt -> port: 0, uptimeMs: 0
      const rStatus = createMockRes();
      expect(
        await m.router.handleRequest(
          createMockReq("GET", "/v1/daemon/status"),
          rStatus.res,
        ),
      ).toBe(true);
      expect(JSON.parse(rStatus.getBody())).toMatchObject({
        port: 0,
        uptimeMs: 0,
      });

      // POST /v1/daemon/shutdown rejected with missing appCode and appReason
      m.requestShutdown.mockResolvedValueOnce({
        accepted: false,
        rejectedSessions: [{ sessionId: "s1", outcome: "rejected" }],
        timedOutSessions: [{ sessionId: "s2", outcome: "timed_out" }],
      });
      const rShut = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/daemon/shutdown", {}),
        rShut.res,
      );
      expect(rShut.getStatus()).toBe(409);
      expect(rShut.getBody()).toContain("no reason");

      // POST /v1/swarms/remove for hub when hubManager.remove returns undefined -> fallback to hubEntry.alias
      m.hubResolve.mockResolvedValueOnce({
        alias: "myhub",
        url: "https://myhub.example",
      });
      m.hubRemove.mockResolvedValueOnce(undefined);
      const rRm = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/swarms/remove", { swarm: "myhub" }),
        rRm.res,
      );
      expect(JSON.parse(rRm.getBody())).toMatchObject({
        removed: "myhub",
        hub: true,
      });
    });

    it("rejects conflicting CLI session registration and formats session close/call fallback branches", async () => {
      const m = createRouterHostMocks();

      // Active run with managed=true -> SESSION_ID_CONFLICT
      m.activeRuns.set("run-1", {
        managed: true,
        finished: false,
        record: { origin: "open", appCid: "bafkrei1" },
        inputCid: "bafkreiin",
      });
      const rConf = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/register", {
          mode: "open",
          runId: "run-1",
          appCid: "bafkrei1",
        }),
        rConf.res,
      );
      expect(rConf.getStatus()).toBe(400);
      expect(rConf.getBody()).toContain("SESSION_ID_CONFLICT");

      // Active run valid -> forwards active appCid/bundleCid/target
      m.activeRuns.set("run-2", {
        managed: false,
        finished: false,
        record: { origin: "open", appCid: "bafkrei1" },
        inputCid: "bafkreiin",
      });
      const rOk = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/register", {
          mode: "open",
          runId: "run-2",
          appCid: "bafkrei1",
        }),
        rOk.res,
      );
      expect(rOk.getStatus()).toBe(200);
      expect(m.registerCliSession).toHaveBeenCalledWith(
        expect.objectContaining({
          appCid: "bafkrei1",
          bundleCid: "bafkreiin",
        }),
      );

      // POST /v1/sessions/:id/close rejected with null appReason
      m.requestGracefulShutdown.mockResolvedValueOnce({
        status: "active",
        negotiation: { outcome: "rejected", appReason: null },
      });
      const rRej = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/s-1/close", {}),
        rRej.res,
      );
      expect(rRej.getStatus()).toBe(409);
      expect(rRej.getBody()).toContain("rejected graceful shutdown");

      // POST /v1/sessions/:id/close timed_out with null appReason & null timeoutPhase
      m.requestGracefulShutdown.mockResolvedValueOnce({
        status: "active",
        negotiation: {
          outcome: "timed_out",
          appReason: null,
          timeoutPhase: null,
        },
      });
      const rTo = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/s-1/close", {}),
        rTo.res,
      );
      expect(rTo.getStatus()).toBe(409);
      expect(rTo.getBody()).toContain("(unknown)");

      // POST /v1/sessions/:id/call with resolveSessionId returning null -> falls back to id
      m.callTool.mockResolvedValueOnce({
        result: { isError: false, content: [{ type: "text", text: "ok" }] },
      });
      m.resolveSessionId.mockReturnValueOnce(null);
      const rCall = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/s-raw/call", { tool: "ping" }),
        rCall.res,
      );
      expect(JSON.parse(rCall.getBody())).toMatchObject({
        sessionId: "s-raw",
        tool: "ping",
      });
    });

    it("routes PUT and DELETE /v1/host/config/store.gateway through applyStoreGatewayConfig while leaving other keys on state", async () => {
      const m = createRouterHostMocks();

      // PUT store.gateway delegates to applyStoreGatewayConfig (not direct state.setConfig)
      m.effectiveItems.mockReturnValueOnce([
        {
          key: "store.gateway",
          value: "http://127.0.0.1:8080/",
          source: "user",
        },
      ]);
      const rPutGw = createMockRes();
      await m.router.handleRequest(
        createMockReq("PUT", "/v1/host/config/store.gateway", {
          value: "http://127.0.0.1:8080",
          fromString: true,
        }),
        rPutGw.res,
      );
      expect(rPutGw.getStatus()).toBe(200);
      expect(m.applyStoreGatewayConfig).toHaveBeenCalledWith({
        action: "set",
        value: "http://127.0.0.1:8080/",
      });
      expect(m.setConfig).not.toHaveBeenCalled();
      expect(JSON.parse(rPutGw.getBody())).toMatchObject({
        key: "store.gateway",
        value: "http://127.0.0.1:8080/",
        effectiveSource: "user",
        effectiveValue: "http://127.0.0.1:8080/",
      });

      // DELETE store.gateway delegates to applyStoreGatewayConfig({ action: "reset" })
      m.effectiveItems.mockReturnValueOnce([
        { key: "store.gateway", value: null, source: "default" },
      ]);
      const rDelGw = createMockRes();
      await m.router.handleRequest(
        createMockReq("DELETE", "/v1/host/config/store.gateway"),
        rDelGw.res,
      );
      expect(rDelGw.getStatus()).toBe(200);
      expect(m.applyStoreGatewayConfig).toHaveBeenLastCalledWith({
        action: "reset",
      });
      expect(m.resetConfig).not.toHaveBeenCalled();
      expect(JSON.parse(rDelGw.getBody())).toMatchObject({
        key: "store.gateway",
        value: null,
        source: "default",
      });

      // Failed applyStoreGatewayConfig returns error status and never reports success
      m.applyStoreGatewayConfig.mockRejectedValueOnce(
        new Error("gateway prepare failed"),
      );
      const rPutFail = createMockRes();
      await m.router.handleRequest(
        createMockReq("PUT", "/v1/host/config/store.gateway", {
          value: "http://127.0.0.1:8081",
          fromString: true,
        }),
        rPutFail.res,
      );
      expect(rPutFail.getStatus()).toBeGreaterThanOrEqual(400);
      expect(rPutFail.getBody()).toContain("gateway prepare failed");

      // Non-gateway keys continue using state.setConfig / state.resetConfig directly
      m.effectiveItems.mockReturnValueOnce([
        { key: "history.limit", value: 15, source: "user" },
      ]);
      const rPutOther = createMockRes();
      await m.router.handleRequest(
        createMockReq("PUT", "/v1/host/config/history.limit", {
          value: "15",
          fromString: true,
        }),
        rPutOther.res,
      );
      expect(rPutOther.getStatus()).toBe(200);
      expect(m.setConfig).toHaveBeenCalledWith("history.limit", 15);
    });

    it("enforces Open document grammar for POST /v1/sessions/open before local probing (BUG-014 & BUG-015)", async () => {
      const m = createRouterHostMocks();
      const localProbeSpy = vi.spyOn(
        authoringModule,
        "resolveLocalBundleInput",
      );
      const digest = await sha256.digest(
        new TextEncoder().encode("http-router-open-cid"),
      );
      const cidV0 = CID.createV0(digest).toString();
      const cidV1 = CID.createV0(digest).toV1().toString();

      // 1. Valid ipfs:// (both lowercase and uppercase, CIDv0 and CIDv1) without swarm bypasses local probe
      for (const uri of [`ipfs://${cidV1}`, `IPFS://${cidV0}`]) {
        const res = createMockRes();
        await m.router.handleRequest(
          createMockReq("POST", "/v1/sessions/open", { target: uri }),
          res.res,
        );
        expect(res.getStatus()).toBe(200);
        expect(m.openSession).toHaveBeenLastCalledWith(
          expect.objectContaining({ target: uri, swarmExplicit: false }),
        );
      }
      expect(localProbeSpy).not.toHaveBeenCalled();

      // 2. Malformed / subpath / query / fragment / case-variant ipfs: rejected with 400 before local probe
      for (const badIpfs of [
        "ipfs://",
        "IPFS://bad-cid",
        `ipfs:${cidV1}`,
        `ipfs://${cidV1}/`,
        `ipfs://${cidV1}/subpath`,
        `IPFS://${cidV1}?x=1`,
        `ipfs://${cidV1}#frag`,
      ]) {
        const res = createMockRes();
        await m.router.handleRequest(
          createMockReq("POST", "/v1/sessions/open", { target: badIpfs }),
          res.res,
        );
        expect(res.getStatus(), badIpfs).toBe(400);
        expect(JSON.parse(res.getBody()), badIpfs).toMatchObject({
          code: "INVALID_ARGUMENT",
          exitCode: 2,
        });
      }
      expect(localProbeSpy).not.toHaveBeenCalled();

      // 3. Explicit swarm + relative Swarm path forwards directly without local probe
      const resExplicitRel = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/open", {
          target: "notes/a",
          swarm: "local",
        }),
        resExplicitRel.res,
      );
      expect(resExplicitRel.getStatus()).toBe(200);
      expect(m.openSession).toHaveBeenLastCalledWith(
        expect.objectContaining({
          target: "notes/a",
          swarm: "local",
          swarmExplicit: true,
        }),
      );
      expect(localProbeSpy).not.toHaveBeenCalled();

      // 4. Relative Swarm path with swarmExplicit:true but missing swarm returns 400 without local probe
      const resMissingSwarmRel = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/open", {
          target: "notes/a",
          swarmExplicit: true,
        }),
        resMissingSwarmRel.res,
      );
      expect(resMissingSwarmRel.getStatus()).toBe(400);
      expect(localProbeSpy).not.toHaveBeenCalled();

      // 5. Unnamed ipab:/// without swarm returns 400 without local probe
      const resUnnamedUri = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/open", {
          target: "ipab:///notes/a",
        }),
        resUnnamedUri.res,
      );
      expect(resUnnamedUri.getStatus()).toBe(400);
      expect(localProbeSpy).not.toHaveBeenCalled();

      // 6. Explicit local path without swarm probes local filesystem and returns local ENOENT error
      localProbeSpy.mockRejectedValueOnce(
        new Error("Local bundle input does not exist: ./missing-dir."),
      );
      const resMissingLocal = createMockRes();
      await m.router.handleRequest(
        createMockReq("POST", "/v1/sessions/open", {
          target: "./missing-dir",
        }),
        resMissingLocal.res,
      );
      expect(resMissingLocal.getStatus()).toBeGreaterThanOrEqual(400);
      expect(localProbeSpy).toHaveBeenCalledWith("./missing-dir");
      localProbeSpy.mockRestore();
    });

    it("maps oversized split-chunk JSON requests to HTTP 413 without dispatching and keeps NDJSON in-band error framing", async () => {
      const m = createRouterHostMocks();
      const half = 8 * 1024 * 1024;
      const makeOversizeReq = (headers: Record<string, string> = {}) =>
        Object.assign(
          Readable.from([Buffer.alloc(half, 32), Buffer.alloc(half + 1, 32)]),
          {
            method: "POST",
            url: "/v1/daemon/shutdown",
            headers,
          },
        ) as unknown as IncomingMessage;

      const jsonRes = createMockRes();
      await m.router.handleRequest(makeOversizeReq(), jsonRes.res);
      expect(jsonRes.getStatus()).toBe(413);
      expect(JSON.parse(jsonRes.getBody())).toEqual({
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body exceeds maximum allowed size.",
        exitCode: 2,
        phase: "daemon",
      });
      expect(m.requestShutdown).not.toHaveBeenCalled();
      expect(m.host.activeRequests.size).toBe(0);

      const ndjsonRes = createMockRes();
      await m.router.handleRequest(
        makeOversizeReq({ accept: "application/x-ndjson" }),
        ndjsonRes.res,
      );
      expect(ndjsonRes.getStatus()).toBe(200);
      expect(ndjsonRes.headers["content-type"]).toContain(
        "application/x-ndjson",
      );
      const frames = ndjsonRes
        .getBody()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(frames).toEqual([
        {
          type: "error",
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds maximum allowed size.",
          exitCode: 2,
          phase: "daemon",
        },
      ]);
      expect(m.requestShutdown).not.toHaveBeenCalled();
      expect(m.host.activeRequests.size).toBe(0);
    });
  },
);

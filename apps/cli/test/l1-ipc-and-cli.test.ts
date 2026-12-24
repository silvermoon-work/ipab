import { existsSync } from "node:fs";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSidHash, computeStateHash } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import { deriveL1Endpoint, type DeriveL1EndpointDeps } from "@ipab/host";
import { isL1TransportUnavailableError, withL1HostClient } from "@ipab/host";
import { L1IpcClient, L1IpcError, L1IpcServer } from "@ipab/host";
import { createL1McpServer } from "../src/l1-mcp.js";
import { getL1StorePath, L1Store } from "@ipab/host";

const FAST_WIN_ENDPOINT_DEPS: DeriveL1EndpointDeps | undefined =
  process.platform === "win32"
    ? {
        deriveKernelEndpointFn: (dir) =>
          `\\\\.\\pipe\\ipab-${computeSidHash("test-sid")}-${computeStateHash(dir)}`,
        canonicalize: (dir) => dir,
      }
    : undefined;

function createCapturedIO() {
  const outLines: string[] = [];
  const errLines: string[] = [];
  const io: IO = {
    out: (text: string) => {
      outLines.push(text);
    },
    err: (text: string) => {
      errLines.push(text);
    },
    tty: false,
    confirm: () => Promise.resolve(true),
  };
  return { io, outLines, errLines };
}

describe(
  "l1-ipc UDS/Named Pipe server+client, CLI L1 command groups, and MCP control shell",
  { tags: ["mock"] },
  () => {
    it("performs HTTP/1.1 JSON round-trips and structured error mapping over local UDS/Named Pipe", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-l1-ipc-test-"));
      const { endpoint } = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS);

      const server = new L1IpcServer({
        endpoint,
        verifyDirectory: false,
        handler: (method, routePath, body) => {
          if (method === "GET" && routePath === "/v1/host/status") {
            return Promise.resolve({
              stateDir: dir,
              stateHash: "abc",
              endpoint,
              workbenchRunId: "wb-1",
              deviceId: "dev-1",
              kernel: null,
              watchdog: {
                state: "healthy",
                stateDir: dir,
                endpoint: null,
                pid: null,
                info: null,
                restartCount: 0,
                shutdownFence: false,
              },
              trustUnavailable: false,
              shutdownFence: false,
            });
          }
          if (method === "POST" && routePath === "/v1/notes/set") {
            if (body.expectedVersion === 99) {
              return Promise.reject(
                new L1IpcError("note_conflict", "version mismatch", 409, {
                  currentVersion: 1,
                }),
              );
            }
            return Promise.resolve({
              note: {
                activityId: body.activityId,
                version: 1,
                text: body.text,
                author: "user",
                operationId: body.operationId,
                updatedAt: "2026-12-20T00:00:00.000Z",
              },
              idempotentReplay: false,
            });
          }
          if (method === "POST" && routePath === "/v1/boom") {
            return Promise.reject(new Error("unexpected crash"));
          }
          if (method === "POST" && routePath === "/v1/boom-str") {
            // Exercise non-Error thrown value handling in L1IpcServer
            return new Promise((_resolve, reject) => {
              (reject as (reason: unknown) => void)("raw failure");
            });
          }
          if (method === "POST" && routePath === "/v1/echo") {
            return Promise.resolve({ received: body });
          }
          if (method === "POST" && routePath === "/v1/huge-response") {
            return Promise.resolve({
              blob: "x".repeat(2 * 1024 * 1024 + 128),
            });
          }
          return Promise.reject(
            new L1IpcError("NOT_FOUND", `No route ${routePath}`, 404),
          );
        },
      });

      await server.start();
      const client = new L1IpcClient({ endpoint });

      try {
        const status = await client.hostStatus();
        expect(status.endpoint).toBe(endpoint);
        expect(status.deviceId).toBe("dev-1");

        const noteRes = await client.noteSet({
          activityId: "act-1",
          expectedVersion: 0,
          text: "hello over ipc",
          operationId: "op-1",
        });
        expect(noteRes.note.text).toBe("hello over ipc");

        // Structured 409 conflict error with details
        await expect(
          client.noteSet({
            activityId: "act-1",
            expectedVersion: 99,
            text: "stale",
            operationId: "op-2",
          }),
        ).rejects.toMatchObject({
          code: "note_conflict",
          statusCode: 409,
          details: { currentVersion: 1 },
        });

        // 404 unknown route
        await expect(
          client.request("POST", "/v1/does-not-exist", {}),
        ).rejects.toMatchObject({
          code: "NOT_FOUND",
          statusCode: 404,
        });

        // 500 internal error (Error and non-Error rejection)
        await expect(
          client.request("POST", "/v1/boom", {}),
        ).rejects.toMatchObject({
          code: "INTERNAL_ERROR",
          statusCode: 500,
        });
        await expect(
          client.request("POST", "/v1/boom-str", {}),
        ).rejects.toMatchObject({
          code: "INTERNAL_ERROR",
          message: "raw failure",
          statusCode: 500,
        });

        // Default statusCode=500 on L1IpcError and POST request with undefined body
        expect(new L1IpcError("DEFAULT_ERR", "default status").statusCode).toBe(
          500,
        );
        expect(await client.request("POST", "/v1/echo")).toEqual({
          received: {},
        });

        // Exercise L1IpcServer.start() error rejection via onError:
        // on Windows, binding a second server to the active named pipe fails with EADDRINUSE;
        // on POSIX, L1IpcServer unlinks stale socket files before bind, so binding directly to
        // an existing directory path triggers a reliable EADDRINUSE across all Node/libuv versions
        // without clobbering the active server's socket.
        const badEndpoint = process.platform === "win32" ? endpoint : dir;
        const dupServer = new L1IpcServer({
          endpoint: badEndpoint,
          verifyDirectory: false,
          handler: () => Promise.resolve({}),
        });
        await expect(dupServer.start()).rejects.toThrow();

        // Raw invalid JSON and JSON array bodies return 400 INVALID_JSON
        const sendRaw = (rawBody: string, label = "raw") =>
          new Promise<{ statusCode: number; body: string }>(
            (resolve, reject) => {
              let settled = false;
              let responseReceived = false;
              let writeError: Error | null = null;
              const settleResolve = (value: {
                statusCode: number;
                body: string;
              }) => {
                if (settled) return;
                settled = true;
                resolve(value);
              };
              const settleReject = (stage: string, err: unknown) => {
                if (settled) return;
                settled = true;
                const base =
                  err instanceof Error ? err : new Error(String(err));
                reject(
                  new Error(
                    `sendRaw[${label}] failed at ${stage}: ${base.message}`,
                    { cause: base },
                  ),
                );
              };
              const req = http.request(
                {
                  socketPath: endpoint,
                  method: "POST",
                  path: "/v1/notes/set",
                  agent: false,
                  headers: {
                    Host: "localhost",
                    Connection: "close",
                    "Content-Type": "application/json",
                    "Content-Length": String(Buffer.byteLength(rawBody)),
                  },
                },
                (res) => {
                  responseReceived = true;
                  let resEnded = false;
                  const chunks: Buffer[] = [];
                  res.on("data", (c: Buffer) => chunks.push(c));
                  res.on("error", (err) => {
                    settleReject("response-read", err);
                  });
                  res.on("close", () => {
                    if (!resEnded && !res.complete) {
                      settleReject(
                        "response-truncated",
                        new Error("response closed before end"),
                      );
                    }
                  });
                  res.on("end", () => {
                    resEnded = true;
                    if (!req.writableEnded && !req.destroyed) {
                      req.destroy();
                    }
                    settleResolve({
                      statusCode: res.statusCode ?? 0,
                      body: Buffer.concat(chunks).toString("utf8"),
                    });
                  });
                },
              );
              req.on("error", (err) => {
                if (responseReceived) return;
                writeError ??= err;
                if (req.closed) {
                  settleReject("request-write", writeError);
                }
              });
              req.once("close", () => {
                if (!responseReceived) {
                  settleReject(
                    "before-response",
                    writeError ?? new Error("socket closed before response"),
                  );
                }
              });
              req.flushHeaders();
              req.end(rawBody);
            },
          );

        const badJson = await sendRaw("{invalid", "badJson");
        expect(badJson.statusCode).toBe(400);
        expect(badJson.body).toContain("INVALID_JSON");

        const arrJson = await sendRaw("[]", "arrJson");
        expect(arrJson.statusCode).toBe(400);
        expect(arrJson.body).toContain("INVALID_JSON");

        const emptyJson = await sendRaw("", "emptyJson");
        expect(emptyJson.statusCode).toBe(200);

        // Oversized request (> 2 MiB) returns 413 PAYLOAD_TOO_LARGE
        const huge = await sendRaw(
          `{"x":"${"a".repeat(2 * 1024 * 1024 + 64)}"}`,
          "huge-413",
        );
        expect(huge.statusCode).toBe(413);
        expect(huge.body).toContain("PAYLOAD_TOO_LARGE");

        // Idempotent start() on already-listening server
        await server.start();

        // Client with explicit AbortSignal
        const viaSignal = await client.hostStatus({
          signal: AbortSignal.timeout(5_000),
        });
        expect(viaSignal.deviceId).toBe("dev-1");

        // Oversized response (> 2 MiB) throws RESPONSE_TOO_LARGE
        await expect(
          client.request("POST", "/v1/huge-response", {}),
        ).rejects.toMatchObject({
          code: "RESPONSE_TOO_LARGE",
          statusCode: 502,
        });

        // Non-envelope 500 JSON response falls back to IPC_ERROR with default message
        const fallbackDir = await mkdtemp(path.join(tmpdir(), "ipab-l1-fb-"));
        const fallbackEp = deriveL1Endpoint(
          fallbackDir,
          FAST_WIN_ENDPOINT_DEPS,
        ).endpoint;
        const rawSrv = http.createServer((_req, res) => {
          const buf = Buffer.from("{}", "utf8");
          res.writeHead(500, {
            "Content-Type": "application/json",
            "Content-Length": String(buf.length),
          });
          res.end(buf);
        });
        await new Promise<void>((resolve) => {
          rawSrv.listen(fallbackEp, resolve);
        });
        try {
          const fbClient = new L1IpcClient({ endpoint: fallbackEp });
          await expect(
            fbClient.request("GET", "/v1/host/status"),
          ).rejects.toMatchObject({ code: "IPC_ERROR", statusCode: 500 });
        } finally {
          await new Promise<void>((resolve) => {
            rawSrv.close(() => {
              resolve();
            });
          });
          await rm(fallbackDir, { recursive: true, force: true });
        }
      } finally {
        await server.stop();
        // Idempotent stop
        await server.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("exercises all L1IpcClient typed methods over local UDS/Named Pipe", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-l1-ipc-all-"));
      const { endpoint } = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS);
      const seenPaths: string[] = [];

      const server = new L1IpcServer({
        endpoint,
        handler: (_method, routePath) => {
          seenPaths.push(routePath);
          return Promise.resolve({ ok: true, routePath });
        },
      });
      // stop() before start() is a clean no-op
      await server.stop();

      await server.start();
      const client = new L1IpcClient({
        stateDir: dir,
        ...(FAST_WIN_ENDPOINT_DEPS
          ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
          : {}),
      });
      try {
        await client.hostShutdown();
        await client.serviceRegister({ serviceId: "s1", appCid: "bafy1" });
        await client.serviceList();
        await client.serviceInspect("s1");
        await client.serviceEnable("s1");
        await client.serviceAuthorize("s1");
        await client.serviceDisable("s1");
        await client.serviceStart("s1");
        await client.serviceStop("s1");
        await client.serviceRestart("s1");
        await client.serviceUpdate("s1", { restartPolicy: "always" });
        await client.serviceRemove("s1");
        await client.serviceResetFailed("s1");
        await client.activityOpen({ appCid: "bafy1" });
        await client.activityList();
        await client.activityInspect("a1");
        await client.activityAttach({ activityId: "a1", participantId: "p1" });
        await client.activityHeartbeat({ attachmentId: "att1" });
        await client.activityDetach("att1");
        await client.activitySuspend("a1");
        await client.activityKill("a1");
        await client.activityRequest({
          activityId: "a1",
          payload: { data: "AA" },
        });
        await client.activityNotify({
          activityId: "a1",
          payload: { data: "AA" },
        });
        await client.activityLogs({ activityId: "a1" });
        await client.noteGet("a1");
        await client.noteHistory("a1");
        await client.trustInspect();
        await client.trustEvaluate({ appCid: "bafy1" });
        await client.trustList({
          appCid: "bafy1",
          deviceId: null,
          after: null,
          limit: 10,
        });
        await client.trustInstall({ roster: "jws" });
        await client.trustApply({ decision: "jws" });

        expect(seenPaths).toHaveLength(31);
      } finally {
        await server.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("routes CLI host/service/session/note/trust commands via injected L1IpcClient and builds MCP server", async () => {
      const mockL1 = {
        endpoint: "mock://l1",
        hostStatus: vi.fn().mockResolvedValue({
          stateDir: "/tmp/s",
          stateHash: "h1",
          endpoint: "mock://l1",
          workbenchRunId: "wb-1",
          deviceId: "dev-1",
          kernel: null,
          watchdog: { state: "healthy" },
          trustUnavailable: false,
          shutdownFence: false,
          gateway: {
            enabled: false,
            state: "disabled",
            reason: null,
            listening: false,
          },
        }),
        serviceRegister: vi.fn().mockResolvedValue({
          service: {
            serviceId: "svc-1",
            configRevision: 1,
            appCid: "bafyapp1",
            argvTemplate: [],
            restartPolicy: "on-failure",
            contractVersion: "1",
            enabled: false,
            desired: "stopped",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
          runtime: {
            serviceId: "svc-1",
            runGeneration: 0,
            status: "stopped",
            failureWindowStartedAt: null,
            consecutiveFailures: 0,
            totalRestarts: 0,
            nextRetryAt: null,
            lastError: null,
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
          activeRun: null,
          activeGrant: null,
        }),
        serviceList: vi.fn().mockResolvedValue({ services: [] }),
        serviceAuthorize: vi.fn().mockResolvedValue({
          service: { serviceId: "svc-1" },
          runtime: { status: "stopped" },
          activeRun: null,
          activeGrant: { grantId: "g-1" },
        }),
        activityList: vi.fn().mockResolvedValue({ activities: [] }),
        activityAttach: vi.fn().mockResolvedValue({
          attachmentId: "att-1",
          activityId: "act-1",
          participantId: "cli",
          expiresAt: "2026-12-20T01:00:00.000Z",
        }),
        activityHeartbeat: vi.fn().mockResolvedValue({
          attachmentId: "att-1",
          activityId: "act-1",
          participantId: "cli",
          expiresAt: "2026-12-20T02:00:00.000Z",
        }),
        activityRequest: vi.fn().mockResolvedValue({
          data: Buffer.from("pong-reply", "utf8").toString("base64url"),
        }),
        activityNotify: vi.fn().mockResolvedValue({}),
        noteGet: vi.fn().mockResolvedValue({
          activityId: "act-1",
          version: 1,
          text: "handoff text",
          author: "user",
          operationId: "op-1",
          updatedAt: "2026-12-20T00:00:00.000Z",
        }),
        noteSet: vi.fn().mockResolvedValue({
          note: {
            activityId: "act-1",
            version: 2,
            text: "updated",
            author: "user",
            operationId: "op-2",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
          idempotentReplay: false,
        }),
        noteHistory: vi.fn().mockResolvedValue({ entries: [] }),
        trustInspect: vi.fn().mockResolvedValue({
          root: "k1",
          generation: "1",
          epoch: "1",
          roster: null,
        }),
        trustEvaluate: vi.fn().mockResolvedValue({
          trusted: false,
          epoch: "1",
          barrier: "b1",
        }),
        trustInstall: vi.fn().mockResolvedValue({
          root: "k1",
          generation: "2",
          epoch: "1",
          roster: null,
        }),
        trustApply: vi.fn().mockResolvedValue({
          changed: true,
        }),
      } as unknown as L1IpcClient;

      // host status --json
      const cap1 = createCapturedIO();
      expect(
        await runCli(["--json", "host", "status"], cap1.io, process.env, {
          l1Client: mockL1,
        }),
      ).toBe(0);
      expect(
        (JSON.parse(cap1.outLines[0]!) as { deviceId: string }).deviceId,
      ).toBe("dev-1");

      // service register
      const cap2 = createCapturedIO();
      expect(
        await runCli(
          ["service", "register", "svc-1", "bafyapp1"],
          cap2.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      expect(cap2.outLines[0]).toContain("Registered service svc-1");

      // session note get / set / history
      const cap3 = createCapturedIO();
      expect(
        await runCli(
          ["session", "note", "get", "act-1"],
          cap3.io,
          process.env,
          {
            l1Client: mockL1,
          },
        ),
      ).toBe(0);
      expect(cap3.outLines[0]).toContain("handoff text");

      const cap4 = createCapturedIO();
      expect(
        await runCli(
          [
            "session",
            "note",
            "set",
            "act-1",
            "updated",
            "--expected-version",
            "1",
            "--operation-id",
            "op-2",
          ],
          cap4.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      expect(cap4.outLines[0]).toContain("Note v2 saved");

      // trust evaluate
      const cap5 = createCapturedIO();
      expect(
        await runCli(["trust", "evaluate", "bafyapp1"], cap5.io, process.env, {
          l1Client: mockL1,
        }),
      ).toBe(0);
      expect(cap5.outLines[0]).toContain("Trusted: false");

      // service authorize
      const capAuth = createCapturedIO();
      expect(
        await runCli(
          ["service", "authorize", "svc-1"],
          capAuth.io,
          process.env,
          {
            l1Client: mockL1,
          },
        ),
      ).toBe(0);
      expect(capAuth.outLines[0]).toContain("Authorized service svc-1");

      // trust install & apply (inline JWS)
      const capInstall = createCapturedIO();
      expect(
        await runCli(
          ["trust", "install", "inline.roster.jws", "--json"],
          capInstall.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      expect(JSON.parse(capInstall.outLines[0]!)).toMatchObject({
        generation: "2",
      });

      const capApply = createCapturedIO();
      expect(
        await runCli(
          ["trust", "apply", "inline.decision.jws"],
          capApply.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      expect(capApply.outLines[0]).toContain("changed=true");

      // session attach --lease-ttl-ms, heartbeat, request, notify
      const capAttach = createCapturedIO();
      expect(
        await runCli(
          ["session", "attach", "act-1", "--lease-ttl-ms", "5000"],
          capAttach.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      expect(capAttach.outLines[0]).toContain("Attached att-1");

      const capHb = createCapturedIO();
      expect(
        await runCli(
          ["session", "heartbeat", "att-1", "--lease-ttl-ms", "9000"],
          capHb.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      expect(capHb.outLines[0]).toContain("Renewed att-1");

      const capReq = createCapturedIO();
      expect(
        await runCli(
          ["session", "request", "act-1", "ping-1", "--timeout", "5000"],
          capReq.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      expect(capReq.outLines[0]).toBe("pong-reply");

      const capNotif = createCapturedIO();
      expect(
        await runCli(
          ["session", "notify", "act-1", "hello-note"],
          capNotif.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      expect(capNotif.outLines[0]).toContain("Notified act-1");

      // MCP server builds cleanly with WorkbenchClient
      const mcpServer = createL1McpServer({ client: mockL1 });
      expect(mcpServer).toBeDefined();
    });

    it("propagates L1IpcError codes and details through withL1HostClient and runCli without launching a second host (ISS-009)", async () => {
      expect(isL1TransportUnavailableError(new L1IpcError("X", "m", 409))).toBe(
        false,
      );
      expect(isL1TransportUnavailableError(null)).toBe(false);
      expect(isL1TransportUnavailableError({ code: "ENOENT" })).toBe(true);
      expect(isL1TransportUnavailableError({ code: "ECONNREFUSED" })).toBe(
        true,
      );
      expect(
        isL1TransportUnavailableError({ cause: { code: "ECONNREFUSED" } }),
      ).toBe(true);
      expect(isL1TransportUnavailableError({ code: "ETIMEDOUT" })).toBe(false);

      const dir = await mkdtemp(path.join(tmpdir(), "ipab-l1-err-prop-"));
      const { endpoint } = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS);

      const errorRoutes: Record<
        string,
        {
          code: string;
          message: string;
          status: number;
          details?: Record<string, unknown>;
        }
      > = {
        "/v1/services/start": {
          code: "TRUST_DENIED",
          message: 'No active launch grant for service "svc-1".',
          status: 403,
          details: { reason: "no_grant" },
        },
        "/v1/services/restart": {
          code: "CIRCUIT_OPEN",
          message: 'Service "svc-1" is in failed state.',
          status: 409,
        },
        "/v1/activities/attach": {
          code: "ACTIVITY_NOT_RUNNING",
          message: 'Activity "act-1" is not running.',
          status: 409,
          details: {
            activityId: "act-1",
            lifecycle: "stopped",
            processState: "exited",
          },
        },
        "/v1/notes/set": {
          code: "note_conflict",
          message: "Expected version 1, got 2.",
          status: 409,
          details: { currentVersion: 2, currentText: "v2-b" },
        },
        "/v1/activities/open": {
          code: "SINGLETON_FORCE_NEW_REJECTED",
          message: "Singleton rejects forceNew.",
          status: 409,
        },
        "/v1/services/enable": {
          code: "idempotency_conflict",
          message: "Conflicting operation parameters.",
          status: 409,
          details: { operationId: "op-1" },
        },
      };

      const server = new L1IpcServer({
        endpoint,
        verifyDirectory: false,
        handler: (method, routePath) => {
          if (method === "GET" && routePath === "/v1/host/status") {
            return Promise.resolve({
              stateDir: dir,
              stateHash: "abc",
              endpoint,
              workbenchRunId: "wb-1",
              deviceId: "dev-1",
              kernel: null,
              watchdog: {
                state: "healthy",
                stateDir: dir,
                endpoint: null,
                pid: null,
                info: null,
                restartCount: 0,
                shutdownFence: false,
              },
              trustUnavailable: false,
              shutdownFence: false,
            });
          }
          const spec = errorRoutes[routePath];
          if (spec) {
            return Promise.reject(
              new L1IpcError(
                spec.code,
                spec.message,
                spec.status,
                spec.details,
              ),
            );
          }
          return Promise.reject(new L1IpcError("NOT_FOUND", "missing", 404));
        },
      });

      await server.start();
      try {
        // Direct withL1HostClient propagation (no fallback host launch)
        const endpointOpt = FAST_WIN_ENDPOINT_DEPS
          ? { endpointDeps: FAST_WIN_ENDPOINT_DEPS }
          : {};
        const cliEndpointOpt = FAST_WIN_ENDPOINT_DEPS
          ? { l1EndpointDeps: FAST_WIN_ENDPOINT_DEPS }
          : {};
        await expect(
          withL1HostClient({ stateDir: dir, ...endpointOpt }, (client) =>
            client.serviceStart("svc-1"),
          ),
        ).rejects.toMatchObject({
          code: "TRUST_DENIED",
          statusCode: 403,
          details: { reason: "no_grant" },
        });
        await expect(
          withL1HostClient({ stateDir: dir, ...endpointOpt }, (client) =>
            client.activityOpen({
              appCid: "bafyapp",
              singleton: true,
              forceNew: true,
            }),
          ),
        ).rejects.toMatchObject({
          code: "SINGLETON_FORCE_NEW_REJECTED",
          statusCode: 409,
        });

        // Real CLI JSON propagation without injected l1Client
        const cliCases: Array<{
          argv: string[];
          expectedCode: string;
          expectedDetails?: Record<string, unknown>;
        }> = [
          {
            argv: ["--json", "--state-dir", dir, "service", "start", "svc-1"],
            expectedCode: "TRUST_DENIED",
            expectedDetails: { reason: "no_grant" },
          },
          {
            argv: ["--json", "--state-dir", dir, "service", "restart", "svc-1"],
            expectedCode: "CIRCUIT_OPEN",
          },
          {
            argv: ["--json", "--state-dir", dir, "service", "enable", "svc-1"],
            expectedCode: "idempotency_conflict",
            expectedDetails: { operationId: "op-1" },
          },
          {
            argv: ["--json", "--state-dir", dir, "session", "attach", "act-1"],
            expectedCode: "ACTIVITY_NOT_RUNNING",
            expectedDetails: {
              activityId: "act-1",
              lifecycle: "stopped",
              processState: "exited",
            },
          },
          {
            argv: [
              "--json",
              "--state-dir",
              dir,
              "session",
              "note",
              "set",
              "act-1",
              "draft",
              "--expected-version",
              "1",
              "--operation-id",
              "op-2",
            ],
            expectedCode: "note_conflict",
            expectedDetails: { currentVersion: 2, currentText: "v2-b" },
          },
        ];

        for (const tc of cliCases) {
          const cap = createCapturedIO();
          const exitCode = await runCli(
            tc.argv,
            cap.io,
            process.env,
            cliEndpointOpt,
          );
          expect(exitCode).toBe(1);
          const parsed = JSON.parse(cap.outLines[0]!) as {
            error: {
              code: string;
              message: string;
              details?: Record<string, unknown>;
            };
          };
          expect(parsed.error.code).toBe(tc.expectedCode);
          if (tc.expectedDetails) {
            expect(parsed.error.details).toEqual(tc.expectedDetails);
          }
        }

        // Human-readable CLI output also reports L1IpcError message cleanly
        const capHuman = createCapturedIO();
        expect(
          await runCli(
            ["--state-dir", dir, "service", "start", "svc-1"],
            capHuman.io,
            process.env,
            cliEndpointOpt,
          ),
        ).toBe(1);
        expect(capHuman.errLines[0]).toContain("No active launch grant");
        // Verify no workbench lock was ever created by a spurious fallback host start
        expect(existsSync(path.join(dir, "l1-host.lock"))).toBe(false);
      } finally {
        await server.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("keeps host status and host stop strictly direct/read-only without spawning a new host when stopped (ISS-016)", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-l1-host-readonly-"));
      const cliEndpointOpt = FAST_WIN_ENDPOINT_DEPS
        ? { l1EndpointDeps: FAST_WIN_ENDPOINT_DEPS }
        : {};
      try {
        // 1. Fresh directory with no running host
        const capStatus = createCapturedIO();
        expect(
          await runCli(
            ["--json", "--state-dir", dir, "host", "status"],
            capStatus.io,
            process.env,
            cliEndpointOpt,
          ),
        ).toBe(1);
        const statusErr = JSON.parse(capStatus.outLines[0]!) as {
          error: { code: string; details?: Record<string, unknown> };
        };
        expect(statusErr.error.code).toBe("HOST_NOT_RUNNING");
        expect(statusErr.error.details).toMatchObject({ stateDir: dir });
        expect(existsSync(path.join(dir, "l1-host.lock"))).toBe(false);
        expect(existsSync(getL1StorePath(dir))).toBe(false);

        const capStop = createCapturedIO();
        expect(
          await runCli(
            ["--json", "--state-dir", dir, "host", "stop"],
            capStop.io,
            process.env,
            cliEndpointOpt,
          ),
        ).toBe(1);
        expect(
          (JSON.parse(capStop.outLines[0]!) as { error: { code: string } })
            .error.code,
        ).toBe("HOST_NOT_RUNNING");

        // 2. Stopped workspace with shutdownFence=true: host status must NOT overwrite shutdownFence
        const store = new L1Store(getL1StorePath(dir));
        store.bindWorkspace({
          stateHash: "abc",
          deviceId: "dev-1",
          workbenchRunId: "wb-1",
          kernelBoot: "boot-1",
        });
        store.updateWorkspaceState({ shutdownFence: true });
        store.close();

        const capPostStop = createCapturedIO();
        expect(
          await runCli(
            ["--json", "--state-dir", dir, "host", "status"],
            capPostStop.io,
            process.env,
            cliEndpointOpt,
          ),
        ).toBe(1);
        expect(
          (JSON.parse(capPostStop.outLines[0]!) as { error: { code: string } })
            .error.code,
        ).toBe("HOST_NOT_RUNNING");

        const verifyStore = new L1Store(getL1StorePath(dir));
        expect(verifyStore.getWorkspace()?.shutdownFence).toBe(true);
        verifyStore.close();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("filters cleanly terminated stopped sessions from session list by default and includes them with -a/--all (WI-73)", async () => {
      const makeView = (
        activityId: string,
        overrides: {
          lifecycle?:
            "active" | "idle" | "stopping" | "stopped" | "blocked_trust";
          processState?:
            "absent" | "starting" | "running" | "stopping" | "exited" | "lost";
          linkState?: "detached" | "attached" | "degraded";
          operationState?: "idle" | "busy" | "failed";
          attachments?: Array<{
            attachmentId: string;
            activityId: string;
            participantId: string;
            expiresAt: string;
            createdAt: string;
          }>;
        } = {},
      ) => ({
        activity: {
          activityId,
          appCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          targetId: null,
          lifecycle: overrides.lifecycle ?? "active",
          processState: overrides.processState ?? "running",
          linkState: overrides.linkState ?? "attached",
          operationState: overrides.operationState ?? "idle",
          detachedSince: null,
          lastInteractionAt: "2026-12-20T00:00:00.000Z",
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
        activeRun: null,
        attachments: overrides.attachments ?? [],
      });

      const mixedActivities = [
        makeView("act-active", {
          lifecycle: "active",
          processState: "running",
        }),
        makeView("act-idle", {
          lifecycle: "idle",
          processState: "running",
          linkState: "detached",
        }),
        makeView("act-stopping", {
          lifecycle: "stopping",
          processState: "stopping",
          linkState: "detached",
        }),
        makeView("act-blocked", {
          lifecycle: "blocked_trust",
          processState: "absent",
          linkState: "detached",
          operationState: "failed",
        }),
        makeView("act-lost", {
          lifecycle: "stopped",
          processState: "lost",
          linkState: "detached",
          operationState: "idle",
        }),
        makeView("act-failed-op", {
          lifecycle: "stopped",
          processState: "exited",
          linkState: "detached",
          operationState: "failed",
        }),
        makeView("act-still-starting", {
          lifecycle: "stopped",
          processState: "starting",
          linkState: "detached",
          operationState: "idle",
        }),
        makeView("act-still-attached", {
          lifecycle: "stopped",
          processState: "exited",
          linkState: "attached",
          operationState: "idle",
          attachments: [
            {
              attachmentId: "att-leftover",
              activityId: "act-still-attached",
              participantId: "cli",
              expiresAt: "2026-12-20T01:00:00.000Z",
              createdAt: "2026-12-20T00:00:00.000Z",
            },
          ],
        }),
        makeView("act-stopped-exited", {
          lifecycle: "stopped",
          processState: "exited",
          linkState: "detached",
          operationState: "idle",
        }),
        makeView("act-stopped-absent", {
          lifecycle: "stopped",
          processState: "absent",
          linkState: "detached",
          operationState: "idle",
        }),
      ];

      const mockL1 = {
        activityList: vi.fn().mockResolvedValue({
          activities: mixedActivities,
        }),
      } as unknown as L1IpcClient;

      // Default --json hides only cleanly stopped exited/absent sessions
      const capDefaultJson = createCapturedIO();
      expect(
        await runCli(
          ["session", "list", "--json"],
          capDefaultJson.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      const defaultIds = (
        JSON.parse(capDefaultJson.outLines[0]!) as {
          activities: Array<{ activity: { activityId: string } }>;
        }
      ).activities.map((v) => v.activity.activityId);
      expect(defaultIds).toEqual([
        "act-active",
        "act-idle",
        "act-stopping",
        "act-blocked",
        "act-lost",
        "act-failed-op",
        "act-still-starting",
        "act-still-attached",
      ]);

      // Default human table omits cleanly stopped sessions
      const capDefaultTable = createCapturedIO();
      expect(
        await runCli(["session", "list"], capDefaultTable.io, process.env, {
          l1Client: mockL1,
        }),
      ).toBe(0);
      const defaultTableText = capDefaultTable.outLines.join("\n");
      expect(defaultTableText).toContain("act-active");
      expect(defaultTableText).toContain("act-blocked");
      expect(defaultTableText).toContain("act-lost");
      expect(defaultTableText).not.toContain("act-stopped-exited");
      expect(defaultTableText).not.toContain("act-stopped-absent");

      // -a --json includes all historical stopped sessions
      const capShortAllJson = createCapturedIO();
      expect(
        await runCli(
          ["session", "list", "-a", "--json"],
          capShortAllJson.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      const shortAllIds = (
        JSON.parse(capShortAllJson.outLines[0]!) as {
          activities: Array<{ activity: { activityId: string } }>;
        }
      ).activities.map((v) => v.activity.activityId);
      expect(shortAllIds).toHaveLength(mixedActivities.length);
      expect(shortAllIds).toContain("act-stopped-exited");
      expect(shortAllIds).toContain("act-stopped-absent");

      // --all human table includes all historical stopped sessions
      const capLongAllTable = createCapturedIO();
      expect(
        await runCli(
          ["session", "list", "--all"],
          capLongAllTable.io,
          process.env,
          { l1Client: mockL1 },
        ),
      ).toBe(0);
      const longAllTableText = capLongAllTable.outLines.join("\n");
      expect(longAllTableText).toContain("act-stopped-exited");
      expect(longAllTableText).toContain("act-stopped-absent");

      // When only stopped sessions exist, default table explains how to view them
      const stoppedOnlyL1 = {
        activityList: vi.fn().mockResolvedValue({
          activities: [
            makeView("act-old-1", {
              lifecycle: "stopped",
              processState: "exited",
              linkState: "detached",
            }),
            makeView("act-old-2", {
              lifecycle: "stopped",
              processState: "absent",
              linkState: "detached",
            }),
          ],
        }),
      } as unknown as L1IpcClient;

      const capStoppedOnlyTable = createCapturedIO();
      expect(
        await runCli(["session", "list"], capStoppedOnlyTable.io, process.env, {
          l1Client: stoppedOnlyL1,
        }),
      ).toBe(0);
      expect(capStoppedOnlyTable.outLines[0]).toBe(
        "No active interactive activities (2 stopped hidden; pass -a/--all to include).",
      );

      const capStoppedOnlyJson = createCapturedIO();
      expect(
        await runCli(
          ["session", "list", "--json"],
          capStoppedOnlyJson.io,
          process.env,
          { l1Client: stoppedOnlyL1 },
        ),
      ).toBe(0);
      expect(JSON.parse(capStoppedOnlyJson.outLines[0]!)).toEqual({
        activities: [],
      });

      // Truly empty list preserves standard empty message
      const emptyL1 = {
        activityList: vi.fn().mockResolvedValue({ activities: [] }),
      } as unknown as L1IpcClient;
      const capEmpty = createCapturedIO();
      expect(
        await runCli(["session", "list"], capEmpty.io, process.env, {
          l1Client: emptyL1,
        }),
      ).toBe(0);
      expect(capEmpty.outLines[0]).toBe("No interactive activities.");

      // --help documents -a, --all and default filtering
      const capHelp = createCapturedIO();
      expect(
        await runCli(["session", "list", "--help"], capHelp.io, process.env),
      ).toBe(0);
      const helpText = capHelp.outLines.join("\n");
      expect(helpText).toContain("-a, --all");
      expect(helpText).toContain("stopped");

      // Boolean option rejects inline values
      const capBad = createCapturedIO();
      expect(
        await runCli(["session", "list", "--all=true"], capBad.io, process.env),
      ).toBe(2);
    });
  },
);

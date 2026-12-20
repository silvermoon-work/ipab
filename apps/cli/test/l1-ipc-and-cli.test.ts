import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSidHash, computeStateHash } from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import {
  deriveL1Endpoint,
  type DeriveL1EndpointDeps,
} from "../src/l1-endpoint.js";
import { L1IpcClient, L1IpcError, L1IpcServer } from "../src/l1-ipc.js";
import { createL1McpServer } from "../src/l1-mcp.js";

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
        // on POSIX, L1IpcServer unlinks stale socket paths before bind, so use an overlong sun_path
        // to trigger a synchronous listen error without clobbering the active server's socket.
        const badEndpoint =
          process.platform === "win32"
            ? endpoint
            : path.join(tmpdir(), `${"a".repeat(200)}.sock`);
        const dupServer = new L1IpcServer({
          endpoint: badEndpoint,
          verifyDirectory: false,
          handler: () => Promise.resolve({}),
        });
        await expect(dupServer.start()).rejects.toThrow();

        // Raw invalid JSON and JSON array bodies return 400 INVALID_JSON
        const sendRaw = (rawBody: string) =>
          new Promise<{ statusCode: number; body: string }>(
            (resolve, reject) => {
              const req = http.request(
                {
                  socketPath: endpoint,
                  method: "POST",
                  path: "/v1/notes/set",
                  headers: {
                    Host: "localhost",
                    "Content-Type": "application/json",
                    "Content-Length": String(Buffer.byteLength(rawBody)),
                  },
                },
                (res) => {
                  const chunks: Buffer[] = [];
                  res.on("data", (c: Buffer) => chunks.push(c));
                  res.on("end", () => {
                    resolve({
                      statusCode: res.statusCode ?? 0,
                      body: Buffer.concat(chunks).toString("utf8"),
                    });
                  });
                },
              );
              req.on("error", reject);
              req.end(rawBody);
            },
          );

        const badJson = await sendRaw("{invalid");
        expect(badJson.statusCode).toBe(400);
        expect(badJson.body).toContain("INVALID_JSON");

        const arrJson = await sendRaw("[]");
        expect(arrJson.statusCode).toBe(400);
        expect(arrJson.body).toContain("INVALID_JSON");

        const emptyJson = await sendRaw("");
        expect(emptyJson.statusCode).toBe(200);

        // Oversized request (> 2 MiB) returns 413 PAYLOAD_TOO_LARGE
        const huge = await sendRaw(
          `{"x":"${"a".repeat(2 * 1024 * 1024 + 64)}"}`,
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

        expect(seenPaths).toHaveLength(30);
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
        activityList: vi.fn().mockResolvedValue({ activities: [] }),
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

      // MCP server builds cleanly with L1 client
      const mcpServer = createL1McpServer({ l1Client: mockL1 });
      expect(mcpServer).toBeDefined();
    });
  },
);

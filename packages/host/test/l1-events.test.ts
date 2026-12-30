import http from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HostFailureError } from "@ipab/host-client";
import {
  computeSidHash,
  computeStateHash,
  type KernelClient,
} from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  openKernelCarWithRange,
  openKernelEventStream,
} from "../src/kernel-event-source.js";
import {
  deriveL1Endpoint,
  type DeriveL1EndpointDeps,
} from "../src/l1-endpoint.js";
import { createL1HostApi } from "../src/l1-host-api.js";
import { L1IpcClient, L1IpcServer } from "../src/l1-ipc.js";

const FAST_WIN_ENDPOINT_DEPS: DeriveL1EndpointDeps | undefined =
  process.platform === "win32"
    ? {
        deriveKernelEndpointFn: (dir) =>
          `\\\\.\\pipe\\ipab-${computeSidHash("test-sid")}-${computeStateHash(dir)}`,
        canonicalize: (dir) => dir,
      }
    : undefined;

describe(
  "Independent SSE passthrough state machine (/v1/events) (PC-09)",
  { tags: ["mock"] },
  () => {
    it("validates the first split frame against the requested watermark", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-event-watermark-"));
      const endpoint = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS).endpoint;
      const boot = "11111111-1111-4111-8111-111111111111";
      const oldBoot = "22222222-2222-4222-8222-222222222222";
      const head =
        "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
      const previousHead =
        "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
      const checkpoint = (id: string) =>
        `id: ${id}\nevent: events.checkpoint\ndata: {}\n\n`;
      const change = (id: string) =>
        `id: ${id}\nevent: content.headChanged\ndata: ${JSON.stringify({ rootId: "main", previousHead, headCid: head })}\n\n`;
      let payload = "";
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(payload.slice(0, 50));
        setImmediate(() => res.end(payload.slice(50)));
      });
      await new Promise<void>((resolve) => server.listen(endpoint, resolve));
      const flags = { topics: "*", sessions: "*" };
      const resume = { ...flags, lastEventId: `${boot}:10` };
      try {
        for (const [filter, frame] of [
          [flags, change(`${boot}:11`)],
          [resume, change(`${oldBoot}:15`)],
          [resume, checkpoint(`${boot}:9`)],
          [resume, change(`${boot}:10`)],
          [flags, ""],
        ] as const) {
          payload = frame;
          const stream = await openKernelEventStream(
            endpoint,
            filter,
            AbortSignal.timeout(2_000),
          );
          await expect
            .soft(stream.bytes[Symbol.asyncIterator]().next())
            .rejects.toThrow();
          stream.cancel();
        }
        payload = checkpoint(`${boot}:10`) + change(`${boot}:15`);
        const stream = await openKernelEventStream(
          endpoint,
          resume,
          AbortSignal.timeout(2_000),
        );
        const frames: string[] = [];
        for await (const bytes of stream.bytes) {
          frames.push(Buffer.from(bytes).toString());
        }
        expect(frames).toEqual([
          checkpoint(`${boot}:10`),
          `id: ${boot}:15\nevent: content.headChanged\ndata: ${JSON.stringify({ previousHead, headCid: head })}\n\n`,
        ]);
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("closes the L0 stream instead of exposing mismatched and malformed head events", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-event-roots-"));
      const endpoint = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS).endpoint;
      const cid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
      const head =
        "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
      const server = http.createServer((req, res) => {
        const root = req.url?.includes("sessions=%2A")
          ? { rootId: "22222222-2222-4222-8222-000000000001" }
          : {};
        const data = JSON.stringify({
          ...root,
          previousHead: cid,
          headCid: head,
        });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          "id: 11111111-1111-4111-8111-111111111111:10\nevent: content.head",
        );
        res.end(`Changed\ndata: ${data}\n\n`);
      });
      await new Promise<void>((resolve) => server.listen(endpoint, resolve));
      try {
        for (const sessions of ["*", "22222222-2222-4222-8222-222222222222"]) {
          const stream = await openKernelEventStream(
            endpoint,
            {
              topics: "*",
              sessions,
              lastEventId: "11111111-1111-4111-8111-111111111111:9",
            },
            AbortSignal.timeout(2_000),
          );
          await expect(
            stream.bytes[Symbol.asyncIterator]().next(),
          ).rejects.toThrow();
        }
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("flushes 200 SSE headers before first frame, projects SSE & forwards Last-Event-ID, preserves 400/409/502/504, and cleans up on cancel/stop", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-l1-events-"));
      const kernelDir = path.join(dir, "k");
      const hostDir = path.join(dir, "h");
      await mkdir(kernelDir, { recursive: true });
      await mkdir(hostDir, { recursive: true });
      const mockKernelEp = deriveL1Endpoint(
        kernelDir,
        FAST_WIN_ENDPOINT_DEPS,
      ).endpoint;
      const hostEp = deriveL1Endpoint(hostDir, FAST_WIN_ENDPOINT_DEPS).endpoint;

      let upstreamClosedCount = 0;
      const activeUpstreamRes = new Set<http.ServerResponse>();
      const seenPaths: string[] = [];
      const seenLastEventIds: (string | undefined)[] = [];

      const mockKernelServer = http.createServer((req, res) => {
        const rawUrl = req.url ?? "/";
        seenPaths.push(rawUrl);
        seenLastEventIds.push(
          req.headers["last-event-id"] as string | undefined,
        );

        if (rawUrl.includes("topics=&")) {
          const body = Buffer.from(
            JSON.stringify({
              error: {
                code: "protocol.invalidRequest",
                message: "topics must not be empty",
                detail: { kind: "field", pointer: "/topics" },
              },
            }),
            "utf8",
          );
          res.writeHead(400, {
            "Content-Type": "application/json",
            "Content-Length": String(body.length),
          });
          res.end(body);
          return;
        }

        if (req.headers["last-event-id"] === "oldboot:99") {
          const body = Buffer.from(
            JSON.stringify({
              error: {
                code: "events.invalidCursor",
                message: "cursor out of window",
                detail: {
                  kind: "cursor",
                  earliest: "11111111-1111-4111-8111-111111111111:1",
                  current: "11111111-1111-4111-8111-111111111111:5",
                },
              },
            }),
            "utf8",
          );
          res.writeHead(409, {
            "Content-Type": "application/json",
            "Content-Length": String(body.length),
          });
          res.end(body);
          return;
        }

        if (rawUrl.includes("sessions=22222222-2222-4222-8222-000000000002")) {
          res.writeHead(200, { "Content-Type": "text/plain" });
          res.end("not sse");
          return;
        }

        if (rawUrl.includes("sessions=22222222-2222-4222-8222-000000000003")) {
          // Deliberately never write headers to trigger handshake timeout (504)
          activeUpstreamRes.add(res);
          res.on("close", () => {
            activeUpstreamRes.delete(res);
            upstreamClosedCount += 1;
          });
          return;
        }

        // Healthy SSE: flush 200 headers immediately, do NOT send first frame yet
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "close",
        });
        res.flushHeaders();
        activeUpstreamRes.add(res);
        res.on("close", () => {
          activeUpstreamRes.delete(res);
          upstreamClosedCount += 1;
        });

        if (rawUrl.includes("sessions=22222222-2222-4222-8222-000000000001")) {
          // Emit raw comment, split UTF-8/frame bytes, and checkpoint
          setTimeout(() => {
            if (res.destroyed) return;
            res.write(": keepalive\n");
            res.write(
              "id: 11111111-1111-4111-8111-111111111111:10\nevent: events.check",
            );
            setTimeout(() => {
              if (res.destroyed) return;
              res.write("point\ndata: {}\n\n");
              res.end();
            }, 25);
          }, 25);
        }
      });

      await new Promise<void>((resolve) => {
        mockKernelServer.listen(mockKernelEp, resolve);
      });

      const hostApi = createL1HostApi({
        getStatus: () => ({
          stateDir: dir,
          stateHash: "h1",
          endpoint: hostEp,
          workbenchRunId: "wb-1",
          deviceId: "dev-1",
          kernel: null,
          watchdog: {
            state: "healthy",
            stateDir: dir,
            endpoint: mockKernelEp,
            pid: 1,
            info: null,
            restartCount: 0,
            shutdownFence: false,
          },
          trustUnavailable: false,
          shutdownFence: false,
          gateway: {
            enabled: false,
            state: "disabled",
            reason: null,
            listening: false,
          },
        }),
        requestShutdown: vi.fn(),
        isStopping: () => false,
        getKernelClient: () =>
          ({ endpoint: mockKernelEp }) as unknown as KernelClient,
        getDeviceId: () => "dev-1",
        serviceManager: {} as never,
        activityManager: {} as never,
        handoffNote: {} as never,
        openEventStream: (ep, filter, signal) =>
          openKernelEventStream(ep, filter, signal, 200),
      });

      const server = new L1IpcServer({
        endpoint: hostEp,
        verifyDirectory: false,
        hostApi,
      });
      await server.start();
      const client = new L1IpcClient({ endpoint: hostEp });

      try {
        // 1. Headers arrive immediately BEFORE first frame
        const idleStream = await client.openEvents({
          topics: ["content.headChanged"],
          sessions: ["*"],
          lastEventId: "11111111-1111-4111-8111-111111111111:1",
        });
        expect(seenPaths.at(-1)).toBe(
          "/v2/events?topics=content.headChanged&sessions=%2A&roots=main",
        );
        expect(seenLastEventIds.at(-1)).toBe(
          "11111111-1111-4111-8111-111111111111:1",
        );
        expect(server.getActiveRequestCount()).toBe(1);
        idleStream.cancel();
        await new Promise((r) => setTimeout(r, 80));
        expect(server.getActiveRequestCount()).toBe(0);
        expect(upstreamClosedCount).toBeGreaterThanOrEqual(1);

        // 2. Split SSE frame is reassembled; checkpoints retain their cursor
        const dataStream = await client.openEvents({
          topics: ["content.headChanged"],
          sessions: ["22222222-2222-4222-8222-000000000001"],
        });
        const chunks: Buffer[] = [];
        for await (const chunk of dataStream.bytes) {
          chunks.push(Buffer.from(chunk));
        }
        expect(Buffer.concat(chunks).toString("utf8")).toBe(
          "id: 11111111-1111-4111-8111-111111111111:10\nevent: events.checkpoint\ndata: {}\n\n",
        );
        expect(server.getActiveRequestCount()).toBe(0);

        // 3. 409 events.invalidCursor preserved with cursor detail (no 200 written)
        try {
          await client.openEvents({
            topics: ["content.headChanged"],
            sessions: ["*"],
            lastEventId: "oldboot:99",
          });
          expect.unreachable("should reject 409");
        } catch (err) {
          expect(err).toBeInstanceOf(HostFailureError);
          const apiErr = err as HostFailureError;
          expect(apiErr.httpStatus).toBe(409);
          expect(apiErr.code).toBe("events.invalidCursor");
          expect(apiErr.detail).toEqual({
            kind: "cursor",
            earliest: "11111111-1111-4111-8111-111111111111:1",
            current: "11111111-1111-4111-8111-111111111111:5",
          });
        }

        // 4. 400 invalid filter preserved (empty topics NOT rewritten to *)
        await expect(
          client.openEvents({ topics: "", sessions: "*" }),
        ).rejects.toMatchObject({
          code: "INVALID_INPUT",
          statusCode: 400,
        });

        // 5. Wrong upstream media type -> 502 BAD_GATEWAY
        await expect(
          client.openEvents({
            topics: ["content.headChanged"],
            sessions: ["22222222-2222-4222-8222-000000000002"],
          }),
        ).rejects.toMatchObject({
          code: "BAD_GATEWAY",
          statusCode: 502,
        });

        // 6. Handshake timeout -> 504 GATEWAY_TIMEOUT
        await expect(
          client.openEvents({
            topics: ["content.headChanged"],
            sessions: ["22222222-2222-4222-8222-000000000003"],
          }),
        ).rejects.toMatchObject({
          code: "GATEWAY_TIMEOUT",
          statusCode: 504,
        });

        // 7. server.stop() cleanly aborts open SSE stream
        const stopStream = await client.openEvents({
          topics: ["content.headChanged"],
          sessions: ["*"],
        });
        expect(server.getActiveRequestCount()).toBe(1);
        await server.stop();
        expect(server.getActiveRequestCount()).toBe(0);
        stopStream.cancel();
      } finally {
        await server.stop();
        for (const r of activeUpstreamRes) {
          r.destroy();
        }
        await new Promise<void>((resolve) => {
          mockKernelServer.close(() => {
            resolve();
          });
        });
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers openKernelEventStream and openKernelCarWithRange error, abort, and header validation paths", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-ev-edge-"));
      const ep = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS).endpoint;
      const srv = http.createServer((req, res) => {
        const url = req.url ?? "/";
        if (url.startsWith("/v2/content/car")) {
          if (req.headers.range === "bytes=0-10") {
            res.writeHead(200, {
              "Content-Type": "application/vnd.ipld.car; version=1",
              "IPAB-Root-Cid": "bafyroot",
              "IPAB-Node-Cid": "bafynode",
            });
            res.end(Buffer.from("car-ok"));
            return;
          }
          if (req.headers.range === "bytes=bad-headers") {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("bad");
            return;
          }
          if (req.headers.range === "bytes=bad-json") {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("not json");
            return;
          }
          const body = Buffer.from(
            JSON.stringify({
              error: {
                code: "protocol.invalidRange",
                message: "car range unsupported",
                detail: null,
              },
            }),
          );
          res.writeHead(400, {
            "Content-Type": "application/json",
            "Content-Length": String(body.length),
          });
          res.end(body);
          return;
        }
        if (url.includes("sessions=22222222-2222-4222-8222-000000000004")) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end("x".repeat(20 * 1024));
          return;
        }
        if (url.includes("sessions=22222222-2222-4222-8222-000000000005")) {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("oops");
          return;
        }
        if (url.includes("sessions=22222222-2222-4222-8222-000000000006")) {
          return;
        }
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.flushHeaders();
      });
      await new Promise<void>((resolve) => srv.listen(ep, resolve));
      try {
        // Pre-aborted signals
        const preAborted = new AbortController();
        preAborted.abort();
        await expect(
          openKernelEventStream(
            ep,
            { topics: "*", sessions: "*" },
            preAborted.signal,
          ),
        ).rejects.toMatchObject({ code: "ABORTED" });
        await expect(
          openKernelCarWithRange(
            ep,
            { rootId: "main", path: "/" },
            "bytes=0-1",
            preAborted.signal,
          ),
        ).rejects.toMatchObject({ code: "ABORTED" });

        // Connection error to nonexistent endpoint
        const missingDir = path.join(dir, "missing");
        await mkdir(missingDir, { recursive: true });
        const badEp = deriveL1Endpoint(
          missingDir,
          FAST_WIN_ENDPOINT_DEPS,
        ).endpoint;
        await expect(
          openKernelEventStream(
            badEp,
            { topics: "*", sessions: "*" },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
        await expect(
          openKernelCarWithRange(
            badEp,
            { rootId: "main", path: "/" },
            "bytes=0-1",
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

        // Oversized and malformed error bodies on SSE
        await expect(
          openKernelEventStream(
            ep,
            { topics: "*", sessions: "22222222-2222-4222-8222-000000000004" },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
        await expect(
          openKernelEventStream(
            ep,
            { topics: "*", sessions: "22222222-2222-4222-8222-000000000005" },
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

        // Abort during SSE handshake
        const midAbort = new AbortController();
        setTimeout(() => {
          midAbort.abort();
        }, 30);
        await expect(
          openKernelEventStream(
            ep,
            { topics: "*", sessions: "22222222-2222-4222-8222-000000000006" },
            midAbort.signal,
            2_000,
          ),
        ).rejects.toMatchObject({ code: "ABORTED" });

        // openKernelCarWithRange: 200 ok, 400 KernelApiError, bad headers 502, malformed err 502
        const carOk = await openKernelCarWithRange(
          ep,
          { rootId: "main", path: "/x" },
          "bytes=0-10",
          new AbortController().signal,
        );
        expect(carOk.rootCid).toBe("bafyroot");
        const chunks: Buffer[] = [];
        for await (const c of carOk.bytes) chunks.push(Buffer.from(c));
        expect(Buffer.concat(chunks).toString("utf8")).toBe("car-ok");
        carOk.cancel();

        await expect(
          openKernelCarWithRange(
            ep,
            { rootId: "main", path: "/x" },
            "bytes=99-100",
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({
          code: "protocol.invalidRange",
          httpStatus: 400,
        });
        await expect(
          openKernelCarWithRange(
            ep,
            { rootId: "main", path: "/x" },
            "bytes=bad-headers",
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
        await expect(
          openKernelCarWithRange(
            ep,
            { rootId: "main", path: "/x" },
            "bytes=bad-json",
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
      } finally {
        await new Promise<void>((resolve) => {
          srv.close(() => {
            resolve();
          });
          srv.closeAllConnections();
        });
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);

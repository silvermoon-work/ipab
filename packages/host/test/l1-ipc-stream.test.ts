import { createHash } from "node:crypto";
import http from "node:http";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import {
  computeSidHash,
  computeStateHash,
  KernelApiError,
  type KernelClient,
} from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  deriveL1Endpoint,
  type DeriveL1EndpointDeps,
} from "../src/l1-endpoint.js";
import { createL1HostApi } from "../src/l1-host-api.js";
import { parseContentTargetQuery, sendJson } from "../src/l1-ipc-stream.js";
import { L1IpcClient, L1IpcServer } from "../src/l1-ipc.js";
import { invalidContentQueries } from "./helpers/content-query-fixtures.js";

const CAR_ROOT_CID =
  "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

const FAST_WIN_ENDPOINT_DEPS: DeriveL1EndpointDeps | undefined =
  process.platform === "win32"
    ? {
        deriveKernelEndpointFn: (dir) =>
          `\\\\.\\pipe\\ipab-${computeSidHash("test-sid")}-${computeStateHash(dir)}`,
        canonicalize: (dir) => dir,
      }
    : undefined;

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function drainReadable(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

describe(
  "L1 IPC binary streams, Range, early rejection, cancellation, and atomic fsGet (PC-07/08)",
  { tags: ["mock"] },
  () => {
    it("drains the shutdown acknowledgement when teardown starts during the request", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-ipc-shutdown-"));
      const { endpoint } = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS);
      let stop: Promise<void> | undefined;
      const server = new L1IpcServer({
        endpoint,
        verifyDirectory: false,
        hostApi: createL1HostApi({
          getStatus: vi.fn(),
          requestShutdown: async () => {
            // Model the intent monitor observing the pause before the handler returns.
            stop = server.stop();
            await setImmediate();
          },
          isStopping: () => false,
          getKernelClient: vi.fn(),
          getDeviceId: vi.fn(),
          serviceManager: {} as never,
          activityManager: {} as never,
          handoffNote: {} as never,
        }),
      });
      try {
        await server.start();
        const client = new L1IpcClient({ endpoint });
        await expect(client.hostShutdown()).resolves.toEqual({
          stopping: true,
        });
      } finally {
        await (stop ?? server.stop());
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("strictly parses content target queries (+ stays +, rejects duplicates and bad encodings)", () => {
      expect(parseContentTargetQuery("?root=head&path=%2Fa%2Bb")).toEqual({
        root: null,
        path: "/a+b",
      });
      expect(parseContentTargetQuery("?root=bafy123&path=%2F")).toEqual({
        root: "bafy123",
        path: "/",
      });
      expect(() => parseContentTargetQuery("")).toThrow();
      expect(() =>
        parseContentTargetQuery("?root=head&root=head&path=%2F"),
      ).toThrow();
      expect(() =>
        parseContentTargetQuery("?root=head&path=%2F&path=%2Fa"),
      ).toThrow();
      expect(() => parseContentTargetQuery("?root=head&path=%ZZ")).toThrow();
    });

    it("rejects malformed raw File/CAR queries on the local IPC socket before content calls", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-ipc-content-query-"));
      const { endpoint } = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS);
      const api = createL1HostApi({
        getStatus: vi.fn(),
        requestShutdown: vi.fn(),
        isStopping: () => false,
        getKernelClient: vi.fn(),
        getDeviceId: vi.fn(),
        serviceManager: {} as never,
        activityManager: {} as never,
        handoffNote: {} as never,
      });
      const file = vi.spyOn(api.content, "getFile");
      const car = vi.spyOn(api.content, "getCar");
      const uploadFile = vi.spyOn(api.content, "putFile");
      const uploadCar = vi.spyOn(api.content, "putCar");
      const server = new L1IpcServer({
        endpoint,
        verifyDirectory: false,
        hostApi: api,
      });
      try {
        await server.start();
        for (const query of invalidContentQueries) {
          expect(() => parseContentTargetQuery(query)).toThrow();
          for (const route of ["file", "car"]) {
            const socket = net.createConnection(endpoint);
            socket.setTimeout(5_000, () =>
              socket.destroy(new Error("IPC response timed out")),
            );
            socket.write(
              `GET /v1/content/${route}?${query} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`,
            );
            try {
              const response = (await drainReadable(socket)).toString("utf8");
              expect(response, `${route}?${query}`).toMatch(/^HTTP\/1\.1 400 /);
              expect(response).toContain('"code":"INVALID_INPUT"');
            } finally {
              socket.destroy();
            }
          }
        }
        expect(file).not.toHaveBeenCalled();
        expect(car).not.toHaveBeenCalled();
        for (const [route, mediaType] of [
          ["file", "application/octet-stream"],
          ["car", "application/vnd.ipld.car; version=1"],
        ]) {
          for (const [query, status, code] of [
            ["rootId=main", 400, "INVALID_INPUT"],
            ["roots=main&roots=other", 400, "INVALID_INPUT"],
            ["space=private", 400, "PRIVATE_SCOPE_OVERRIDE"],
            ["fromSpace=private", 403, "PRIVATE_BIND_FORBIDDEN"],
          ]) {
            const response = await new Promise<http.IncomingMessage>(
              (resolve, reject) => {
                const req = http.request(
                  {
                    socketPath: endpoint,
                    method: "POST",
                    path: `/v1/content/${route}?${query}`,
                    headers: { "content-type": mediaType, "content-length": 1 },
                    signal: AbortSignal.timeout(5_000),
                    agent: false,
                  },
                  resolve,
                );
                req.on("error", reject);
                req.end("x");
              },
            );
            expect(response.statusCode, `${route}?${query}`).toBe(status);
            expect((await drainReadable(response)).toString()).toContain(
              `"code":"${code}"`,
            );
          }
        }
        expect(uploadFile).not.toHaveBeenCalled();
        expect(uploadCar).not.toHaveBeenCalled();
      } finally {
        await server.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });
    it("streams >3 MiB File & CAR uploads/downloads, Range 206/416/400, early 4xx reject, and cleans up active streams on cancel & stop", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-ipc-stream-"));
      const { endpoint } = deriveL1Endpoint(dir, FAST_WIN_ENDPOINT_DEPS);

      // 3 MiB + 257 bytes deterministic non-repeating payload
      const bigLen = 3 * 1024 * 1024 + 257;
      const bigPayload = Buffer.alloc(bigLen);
      for (let i = 0; i < bigLen; i++) {
        bigPayload[i] = (i * 31 + (i >> 8)) & 0xff;
      }
      const bigHash = sha256(bigPayload);

      let uploadedHash = "";
      const activePausedStreams: PassThrough[] = [];
      let cancelCalled = false;

      const uploadCarSpy = vi.fn(async (src: Readable) => {
        const h = createHash("sha256");
        for await (const c of src) {
          h.update(c as Uint8Array);
        }
        return {
          cid: `bafycar-${h.digest("hex").slice(0, 8)}`,
          protectedUntil: "2026-12-20T05:00:00Z",
        };
      });

      const kernelClient = {
        endpoint: "mock://kernel",
        uploadFile: vi.fn(async (src: Readable) => {
          const h = createHash("sha256");
          for await (const c of src) {
            h.update(c as Uint8Array);
          }
          uploadedHash = h.digest("hex");
          return {
            cid: "bafybigfile",
            protectedUntil: "2026-12-20T05:00:00Z",
          };
        }),
        uploadCar: uploadCarSpy,
        downloadFile: vi.fn(
          (opts: {
            target: { root: string | null; path: string };
            range?: string;
          }) => {
            if (opts.target.path === "/slow") {
              const pt = new PassThrough();
              activePausedStreams.push(pt);
              pt.on("close", () => {
                cancelCalled = true;
              });
              pt.write(Buffer.from("first-chunk"));
              return Promise.resolve({
                status: 200 as const,
                rootCid: "bafyhead",
                nodeCid: "bafyslow",
                etag: '"bafyslow"',
                acceptRanges: "bytes",
                contentLength: 1024,
                contentRange: null,
                stream: pt,
              });
            }
            if (opts.range === `bytes=${String(bigLen)}-`) {
              return Promise.reject(
                new KernelApiError({
                  code: "content.unsatisfiedRange",
                  message: "range not satisfiable",
                  httpStatus: 416,
                  detail: null,
                  contentRange: `bytes */${String(bigLen)}`,
                }),
              );
            }
            if (opts.range === "bytes=0-1,2-3") {
              return Promise.reject(
                new KernelApiError({
                  code: "protocol.invalidRange",
                  message: "multi-range unsupported",
                  httpStatus: 400,
                  detail: null,
                }),
              );
            }
            if (opts.range === "bytes=1024-4095") {
              const slice = bigPayload.subarray(1024, 4096);
              return Promise.resolve({
                status: 206 as const,
                rootCid: "bafyhead",
                nodeCid: "bafybigfile",
                etag: '"bafybigfile"',
                acceptRanges: "bytes",
                contentLength: slice.length,
                contentRange: `bytes 1024-4095/${String(bigLen)}`,
                stream: Readable.from([slice]),
              });
            }
            // Stream bigPayload in 64 KiB chunks
            function* chunks() {
              for (let off = 0; off < bigPayload.length; off += 65536) {
                yield bigPayload.subarray(off, off + 65536);
              }
            }
            return Promise.resolve({
              status: 200 as const,
              rootCid: "bafyhead",
              nodeCid: "bafybigfile",
              etag: '"bafybigfile"',
              acceptRanges: "bytes",
              contentLength: bigLen,
              contentRange: null,
              stream: Readable.from(chunks()),
            });
          },
        ),
        downloadCar: vi.fn(() =>
          Promise.resolve({
            rootCid: "bafyhead",
            nodeCid: CAR_ROOT_CID,
            stream: Readable.from([bigPayload.subarray(0, 128 * 1024)]),
          }),
        ),
      } as unknown as KernelClient;

      const hostApi = createL1HostApi({
        getStatus: () => ({
          stateDir: dir,
          stateHash: "h1",
          endpoint,
          workbenchRunId: "wb-1",
          deviceId: "dev-1",
          kernel: null,
          watchdog: {
            state: "healthy",
            stateDir: dir,
            endpoint: "mock://kernel",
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
        getKernelClient: () => kernelClient,
        getDeviceId: () => "dev-1",
        serviceManager: {} as never,
        activityManager: {} as never,
        handoffNote: {} as never,
      });

      const server = new L1IpcServer({
        endpoint,
        verifyDirectory: false,
        hostApi,
      });
      await server.start();
      const client = new L1IpcClient({ endpoint });

      try {
        // 1. >3 MiB File upload (chunked stream) & fixed-length Buffer
        const receipt1 = await client.uploadFile(
          Readable.from([
            bigPayload.subarray(0, 1024 * 1024),
            bigPayload.subarray(1024 * 1024),
          ]),
        );
        expect(receipt1.cid).toBe("bafybigfile");
        expect(uploadedHash).toBe(bigHash);

        const receipt2 = await client.uploadFile(bigPayload);
        expect(receipt2.cid).toBe("bafybigfile");
        expect(uploadedHash).toBe(bigHash);

        // 2. >3 MiB File download with + path encoding
        const dlFull = await client.downloadFile({
          target: { root: null, path: "/a+b" },
        });
        expect(dlFull.status).toBe(200);
        expect(dlFull.contentLength).toBe(bigLen);
        expect(dlFull.etag).toBe('"bafybigfile"');
        expect(sha256(await drainReadable(dlFull.stream))).toBe(bigHash);

        // 3. Range 206, 416 (+ Content-Range), 400
        const dlRange = await client.downloadFile({
          target: { root: null, path: "/a+b" },
          range: { start: 1024, end: 4095 },
        });
        expect(dlRange.status).toBe(206);
        expect(dlRange.contentRange).toBe(`bytes 1024-4095/${String(bigLen)}`);
        expect(dlRange.contentLength).toBe(3072);
        expect(
          (await drainReadable(dlRange.stream)).equals(
            bigPayload.subarray(1024, 4096),
          ),
        ).toBe(true);

        await expect(
          client.downloadFile({
            target: { root: null, path: "/a+b" },
            range: `bytes=${String(bigLen)}-`,
          }),
        ).rejects.toMatchObject({
          code: "content.unsatisfiedRange",
          httpStatus: 416,
          contentRange: `bytes */${String(bigLen)}`,
        });

        await expect(
          client.downloadFile({
            target: { root: null, path: "/a+b" },
            range: "bytes=0-1,2-3",
          }),
        ).rejects.toMatchObject({
          code: "protocol.invalidRange",
          httpStatus: 400,
        });

        // 4. CAR upload & download + wrong media type 415 + early 4xx rejection
        const carReceipt = await client.uploadCar(
          bigPayload.subarray(0, 65536),
        );
        expect(carReceipt.cid).toContain("bafycar-");

        const carDl = await client.downloadCar({
          target: { root: CAR_ROOT_CID, path: "/" },
        });
        expect(carDl.rootCid).toBe("bafyhead");
        expect(carDl.nodeCid).toBe(CAR_ROOT_CID);
        expect((await drainReadable(carDl.stream)).length).toBe(128 * 1024);

        // Wrong media type on /v1/content/car -> 415
        const badMediaStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              socketPath: endpoint,
              method: "POST",
              path: "/v1/content/car",
              headers: {
                Host: "localhost",
                "Content-Type": "application/octet-stream",
                "Content-Length": "4",
              },
              agent: false,
            },
            (res) => {
              res.resume();
              res.on("end", () => {
                resolve(res.statusCode ?? 0);
              });
            },
          );
          req.on("error", reject);
          req.end("1234");
        });
        expect(badMediaStatus).toBe(415);

        // Early 4xx rejection while uploading stream preserves KernelApiError cleanly
        uploadCarSpy.mockRejectedValueOnce(
          new KernelApiError({
            code: "content.invalidGraph",
            message: "truncated car",
            httpStatus: 422,
            detail: null,
          }),
        );
        const slowSource = new Readable({
          read() {
            this.push(Buffer.alloc(4096, 1));
          },
        });
        await expect(client.uploadCar(slowSource)).rejects.toMatchObject({
          code: "content.invalidGraph",
          httpStatus: 422,
        });

        // 5. Client mid-stream cancel cleans up upstream & active registry returns to 0
        //    while sibling status call succeeds concurrently
        const slowDl = await client.downloadFile({
          target: { root: null, path: "/slow" },
        });
        expect(server.getActiveRequestCount()).toBe(1);
        expect((await client.hostStatus()).deviceId).toBe("dev-1");
        slowDl.stream.destroy();
        await new Promise((r) => setTimeout(r, 80));
        expect(cancelCalled).toBe(true);
        expect(server.getActiveRequestCount()).toBe(0);
        for (const s of activePausedStreams) s.destroy();

        // 6. Active stream present during server.stop() drains cleanly without hanging
        const hangingDl = await client.downloadFile({
          target: { root: null, path: "/slow" },
        });
        expect(server.getActiveRequestCount()).toBe(1);
        await server.stop();
        expect(server.getActiveRequestCount()).toBe(0);
        hangingDl.stream.destroy();
      } finally {
        await server.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("handles uploadStream early-reject races, broken pipe, cancellation, source error, and truncated response", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-ipc-early-"));
      const makeContinuousSource = () => {
        let closed = false;
        const src = new Readable({
          read() {
            this.push(Buffer.alloc(4096, 1));
          },
        });
        src.on("close", () => {
          closed = true;
        });
        return { src, isClosed: () => closed };
      };

      try {
        // 1. Write-error arrives before response event while a complete 422 response is readable:
        //    the readable structured error response must win and stop the source.
        const epRace = deriveL1Endpoint(
          await mkdtemp(path.join(dir, "r-")),
          FAST_WIN_ENDPOINT_DEPS,
        ).endpoint;
        const raceSockets = new Set<net.Socket>();
        const raceServer = http.createServer((req, res) => {
          raceSockets.add(req.socket);
          req.socket.once("close", () => {
            raceSockets.delete(req.socket);
          });
          req.pause();
          const body = Buffer.from(
            JSON.stringify({
              error: {
                code: "content.invalidGraph",
                message: "race car",
                detail: null,
              },
            }),
            "utf8",
          );
          res.shouldKeepAlive = true;
          res.writeHead(422, {
            "Content-Type": "application/json",
            "Content-Length": String(body.length),
          });
          res.end(body, () => {
            res.socket?.end();
          });
        });
        await new Promise<void>((resolve) => {
          raceServer.listen(epRace, resolve);
        });
        try {
          const origRequest = http.request.bind(http);
          const spy = vi
            .spyOn(http, "request")
            .mockImplementation((...args: unknown[]) => {
              const req = (
                origRequest as (...a: unknown[]) => http.ClientRequest
              )(...args);
              const origEmit = req.emit.bind(req);
              let injected = false;
              req.emit = ((event: string | symbol, ...eArgs: unknown[]) => {
                if (event === "response" && !injected) {
                  injected = true;
                  const epipe = Object.assign(new Error("write EPIPE"), {
                    code: "EPIPE",
                  });
                  origEmit("error", epipe);
                }
                return origEmit(event, ...eArgs);
              }) as typeof req.emit;
              return req;
            });
          try {
            const client = new L1IpcClient({ endpoint: epRace });
            const { src, isClosed } = makeContinuousSource();
            await expect(client.uploadCar(src)).rejects.toMatchObject({
              code: "content.invalidGraph",
              httpStatus: 422,
            });
            expect(isClosed() || src.destroyed).toBe(true);
          } finally {
            spy.mockRestore();
          }
        } finally {
          for (const s of raceSockets) s.destroy();
          await new Promise<void>((resolve) => {
            raceServer.close(() => {
              resolve();
            });
          });
        }

        // 2. True broken pipe with no HTTP response rejects with real transport error and stops source
        const epDrop = deriveL1Endpoint(
          await mkdtemp(path.join(dir, "d-")),
          FAST_WIN_ENDPOINT_DEPS,
        ).endpoint;
        const dropServer = net.createServer((socket) => {
          socket.once("data", () => {
            socket.destroy();
          });
        });
        await new Promise<void>((resolve) => {
          dropServer.listen(epDrop, resolve);
        });
        try {
          const client = new L1IpcClient({ endpoint: epDrop });
          const { src, isClosed } = makeContinuousSource();
          await expect(client.uploadFile(src)).rejects.toThrow();
          expect(isClosed() || src.destroyed).toBe(true);
        } finally {
          await new Promise<void>((resolve) => {
            dropServer.close(() => {
              resolve();
            });
          });
        }

        // 3. AbortSignal cancellation and source error propagate cleanly without hanging
        const epHang = deriveL1Endpoint(
          await mkdtemp(path.join(dir, "h-")),
          FAST_WIN_ENDPOINT_DEPS,
        ).endpoint;
        const hangSockets = new Set<net.Socket>();
        const hangServer = http.createServer((req) => {
          hangSockets.add(req.socket);
          req.socket.once("close", () => {
            hangSockets.delete(req.socket);
          });
          req.resume();
        });
        await new Promise<void>((resolve) => {
          hangServer.listen(epHang, resolve);
        });
        try {
          const client = new L1IpcClient({ endpoint: epHang });

          const ac = new AbortController();
          const { src: cancelSrc, isClosed: cancelClosed } =
            makeContinuousSource();
          const cancelPromise = client.uploadCar(cancelSrc, {
            signal: ac.signal,
          });
          ac.abort(new Error("upload-cancelled"));
          await expect(cancelPromise).rejects.toThrow();
          expect(cancelClosed() || cancelSrc.destroyed).toBe(true);

          const errSrc = new Readable({
            read() {
              this.destroy(new Error("source-boom"));
            },
          });
          await expect(client.uploadFile(errSrc)).rejects.toThrow(
            "source-boom",
          );
        } finally {
          for (const s of hangSockets) s.destroy();
          await new Promise<void>((resolve) => {
            hangServer.close(() => {
              resolve();
            });
          });
        }

        // 4. Truncated error response rejects instead of hanging or forging a structured error
        const epTrunc = deriveL1Endpoint(
          await mkdtemp(path.join(dir, "t-")),
          FAST_WIN_ENDPOINT_DEPS,
        ).endpoint;
        const truncSockets = new Set<net.Socket>();
        const truncServer = net.createServer((socket) => {
          truncSockets.add(socket);
          socket.once("close", () => {
            truncSockets.delete(socket);
          });
          socket.once("data", () => {
            socket.pause();
            socket.end(
              "HTTP/1.1 422 Unprocessable Entity\r\n" +
                "Content-Type: application/json\r\n" +
                "Content-Length: 200\r\n\r\n" +
                '{"error":{"code":"content.invalid',
              () => {
                // Windows Named Pipes do not support OS-level half-close; destroy after
                // flushing the truncated response so the peer observes EOF even with
                // unread request bytes buffered on the paused server socket.
                if (process.platform === "win32") {
                  socket.destroy();
                }
              },
            );
          });
        });
        await new Promise<void>((resolve) => {
          truncServer.listen(epTrunc, resolve);
        });
        try {
          const client = new L1IpcClient({ endpoint: epTrunc });
          const { src, isClosed } = makeContinuousSource();
          await expect(client.uploadCar(src)).rejects.toThrow(
            /closed before completion|aborted|socket|reset/i,
          );
          expect(isClosed() || src.destroyed).toBe(true);
        } finally {
          for (const s of truncSockets) s.destroy();
          await new Promise<void>((resolve) => {
            truncServer.close(() => {
              resolve();
            });
          });
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("enforces writeJsonAndClose 256 KiB drain cap before 1000ms grace timer for streaming peers (REG-05)", async () => {
      const readHttpFrame = (
        sock: net.Socket,
        maxBytes = 64 * 1024,
      ): Promise<{
        statusCode: number;
        contentLength: number;
        body: Buffer;
      }> =>
        new Promise((resolve, reject) => {
          let buf = Buffer.alloc(0);
          let settled = false;
          let frameComplete = false;

          const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            sock.off("data", onData);
            sock.off("end", onEnd);
            sock.off("close", onClose);
            reject(err);
          };

          const onData = (chunk: Buffer | string) => {
            if (settled) return;
            const part =
              typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            if (buf.length + part.length > maxBytes) {
              fail(
                new Error(`HTTP response exceeded ${String(maxBytes)} bytes`),
              );
              return;
            }
            buf = Buffer.concat([buf, part]);
            const headerEnd = buf.indexOf("\r\n\r\n");
            if (headerEnd === -1) return;
            const headerText = buf.subarray(0, headerEnd).toString("latin1");
            const lines = headerText.split("\r\n");
            const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(
              lines[0] ?? "",
            );
            if (!statusMatch) {
              fail(new Error(`Invalid HTTP status line: ${lines[0] ?? ""}`));
              return;
            }
            const clLine = lines
              .slice(1)
              .find((l) => l.toLowerCase().startsWith("content-length:"));
            if (!clLine) {
              fail(new Error("Missing Content-Length header in HTTP frame"));
              return;
            }
            const contentLength = Number.parseInt(
              clLine.slice(clLine.indexOf(":") + 1).trim(),
              10,
            );
            if (!Number.isInteger(contentLength) || contentLength < 0) {
              fail(new Error(`Invalid Content-Length header: ${clLine}`));
              return;
            }
            const bodyStart = headerEnd + 4;
            if (buf.length - bodyStart < contentLength) return;
            frameComplete = true;
            settled = true;
            sock.off("data", onData);
            sock.off("end", onEnd);
            sock.off("close", onClose);
            resolve({
              statusCode: Number.parseInt(statusMatch[1]!, 10),
              contentLength,
              body: buf.subarray(bodyStart, bodyStart + contentLength),
            });
          };

          const onEnd = () => {
            if (!frameComplete) {
              fail(new Error("Socket ended before complete HTTP frame"));
            }
          };

          const onClose = () => {
            if (!frameComplete) {
              fail(new Error("Socket closed before complete HTTP frame"));
            }
          };

          sock.on("error", (err: NodeJS.ErrnoException) => {
            if (!frameComplete) {
              fail(err);
              return;
            }
            if (err.code !== "EPIPE" && err.code !== "ECONNRESET") {
              throw err;
            }
          });
          sock.on("data", onData);
          sock.once("end", onEnd);
          sock.once("close", onClose);
        });

      const writeChunkWithBackpressure = async (
        sock: net.Socket,
        chunk: Buffer,
      ): Promise<boolean> => {
        if (sock.destroyed || !sock.writable) return false;
        const ok = sock.write(chunk);
        if (!ok) {
          await new Promise<void>((resolve) => {
            const done = () => {
              sock.off("drain", done);
              sock.off("close", done);
              sock.off("error", done);
              resolve();
            };
            sock.once("drain", done);
            sock.once("close", done);
            sock.once("error", done);
          });
        }
        return sock.writable;
      };

      const dir = await mkdtemp(path.join(tmpdir(), "ipab-ipc-drain-cap-"));
      try {
        for (const mode of ["same-batch", "headers-then-body"] as const) {
          const ep = deriveL1Endpoint(
            await mkdtemp(path.join(dir, `${mode}-`)),
            FAST_WIN_ENDPOINT_DEPS,
          ).endpoint;

          let serverClosedResolve:
            ((info: { closedAt: number; bytesRead: number }) => void) | null =
            null;
          const activeSockets = new Set<net.Socket>();
          const srv = http.createServer((req, res) => {
            const sock = req.socket;
            activeSockets.add(sock);
            sock.once("close", () => {
              activeSockets.delete(sock);
              const closedAt = performance.now();
              const bytesRead = sock.bytesRead;
              serverClosedResolve?.({ closedAt, bytesRead });
              serverClosedResolve = null;
            });
            sendJson(res, 422, {
              error: {
                code: "content.invalidGraph",
                message: `early reject drain cap (${mode})`,
                detail: null,
              },
            });
          });

          await new Promise<void>((resolve) => {
            srv.listen(ep, resolve);
          });

          let drainSock: net.Socket | null = null;
          try {
            const drainClosed = new Promise<{
              closedAt: number;
              bytesRead: number;
            }>((resolve) => {
              serverClosedResolve = resolve;
            });
            drainSock = net.connect({ path: ep });
            const framePromise = readHttpFrame(drainSock);

            await new Promise<void>((resolve) => {
              drainSock!.once("connect", resolve);
            });
            let t0 = performance.now();
            drainSock.write(
              "POST /upload HTTP/1.1\r\n" +
                "Host: localhost\r\n" +
                "Content-Type: application/octet-stream\r\n" +
                "Content-Length: 4194304\r\n\r\n",
            );

            if (mode === "headers-then-body") {
              await framePromise;
              t0 = performance.now();
            }

            // Stream > 1 MiB (96 * 16 KiB = 1.5 MiB) without sleeping so drain cap trips far before 1000ms.
            const chunk16k = Buffer.alloc(16 * 1024, 0x61);
            for (let i = 0; i < 96; i++) {
              const cont = await writeChunkWithBackpressure(
                drainSock,
                chunk16k,
              );
              if (!cont) break;
            }

            const frame = await framePromise;
            const { closedAt, bytesRead } = await drainClosed;
            const elapsed = closedAt - t0;

            expect(frame.statusCode).toBe(422);
            expect(frame.body.length).toBe(frame.contentLength);
            const parsed = JSON.parse(frame.body.toString("utf8")) as {
              error: { code: string };
            };
            expect(parsed.error.code).toBe("content.invalidGraph");
            // Must close via 256 KiB drain cap well before the 1000ms grace timer.
            expect(elapsed).toBeLessThan(500);
            // Bounded by 256 KiB drain cap + reasonable HTTP/socket chunking tolerance.
            expect(bytesRead).toBeGreaterThanOrEqual(256 * 1024);
            expect(bytesRead).toBeLessThanOrEqual(512 * 1024);
          } finally {
            drainSock?.destroy();
            for (const s of activeSockets) s.destroy();
            await new Promise<void>((resolve) => {
              srv.close(() => {
                resolve();
              });
            });
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("enforces writeJsonAndClose 1000ms grace timer, early EOF, boundary crossing, pipelining isolation, and real L1IpcClient error delivery (REG-05)", async () => {
      const readHttpFrame = (
        sock: net.Socket,
        maxBytes = 64 * 1024,
      ): Promise<{
        statusCode: number;
        contentLength: number;
        body: Buffer;
      }> =>
        new Promise((resolve, reject) => {
          let buf = Buffer.alloc(0);
          let settled = false;
          let frameComplete = false;

          const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            sock.off("data", onData);
            sock.off("end", onEnd);
            sock.off("close", onClose);
            reject(err);
          };

          const onData = (chunk: Buffer | string) => {
            if (settled) return;
            const part =
              typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
            if (buf.length + part.length > maxBytes) {
              fail(
                new Error(`HTTP response exceeded ${String(maxBytes)} bytes`),
              );
              return;
            }
            buf = Buffer.concat([buf, part]);
            const headerEnd = buf.indexOf("\r\n\r\n");
            if (headerEnd === -1) return;
            const headerText = buf.subarray(0, headerEnd).toString("latin1");
            const lines = headerText.split("\r\n");
            const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(
              lines[0] ?? "",
            );
            if (!statusMatch) {
              fail(new Error(`Invalid HTTP status line: ${lines[0] ?? ""}`));
              return;
            }
            const clLine = lines
              .slice(1)
              .find((l) => l.toLowerCase().startsWith("content-length:"));
            if (!clLine) {
              fail(new Error("Missing Content-Length header in HTTP frame"));
              return;
            }
            const contentLength = Number.parseInt(
              clLine.slice(clLine.indexOf(":") + 1).trim(),
              10,
            );
            if (!Number.isInteger(contentLength) || contentLength < 0) {
              fail(new Error(`Invalid Content-Length header: ${clLine}`));
              return;
            }
            const bodyStart = headerEnd + 4;
            if (buf.length - bodyStart < contentLength) return;
            frameComplete = true;
            settled = true;
            sock.off("data", onData);
            sock.off("end", onEnd);
            sock.off("close", onClose);
            resolve({
              statusCode: Number.parseInt(statusMatch[1]!, 10),
              contentLength,
              body: buf.subarray(bodyStart, bodyStart + contentLength),
            });
          };

          const onEnd = () => {
            if (!frameComplete) {
              fail(new Error("Socket ended before complete HTTP frame"));
            }
          };

          const onClose = () => {
            if (!frameComplete) {
              fail(new Error("Socket closed before complete HTTP frame"));
            }
          };

          sock.on("error", (err: NodeJS.ErrnoException) => {
            if (!frameComplete) {
              fail(err);
              return;
            }
            if (err.code !== "EPIPE" && err.code !== "ECONNRESET") {
              throw err;
            }
          });
          sock.on("data", onData);
          sock.once("end", onEnd);
          sock.once("close", onClose);
        });

      const dir = await mkdtemp(path.join(tmpdir(), "ipab-ipc-grace-timer-"));
      try {
        // 1) Idle 4 KiB without EOF -> 1000ms grace timer closes boundedly
        {
          const ep = deriveL1Endpoint(
            await mkdtemp(path.join(dir, "idle-")),
            FAST_WIN_ENDPOINT_DEPS,
          ).endpoint;
          let serverClosedResolve:
            ((info: { closedAt: number; bytesRead: number }) => void) | null =
            null;
          const activeSockets = new Set<net.Socket>();
          const srv = http.createServer((req, res) => {
            const sock = req.socket;
            activeSockets.add(sock);
            sock.once("close", () => {
              activeSockets.delete(sock);
              const closedAt = performance.now();
              const bytesRead = sock.bytesRead;
              serverClosedResolve?.({ closedAt, bytesRead });
              serverClosedResolve = null;
            });
            sendJson(res, 422, {
              error: {
                code: "content.invalidGraph",
                message: "early reject grace timer",
                detail: null,
              },
            });
          });
          await new Promise<void>((resolve) => {
            srv.listen(ep, resolve);
          });
          let graceSock: net.Socket | null = null;
          try {
            const graceClosed = new Promise<{
              closedAt: number;
              bytesRead: number;
            }>((resolve) => {
              serverClosedResolve = resolve;
            });
            graceSock = net.connect({ path: ep });
            const framePromise = readHttpFrame(graceSock);
            await new Promise<void>((resolve) => {
              graceSock!.once("connect", resolve);
            });
            const t0 = performance.now();
            graceSock.write(
              "POST /upload HTTP/1.1\r\n" +
                "Host: localhost\r\n" +
                "Content-Type: application/octet-stream\r\n" +
                "Content-Length: 65536\r\n\r\n",
            );
            graceSock.write(Buffer.alloc(4 * 1024, 0x62));

            const frame = await framePromise;
            const { closedAt, bytesRead } = await graceClosed;
            const elapsed = closedAt - t0;

            expect(frame.statusCode).toBe(422);
            expect(
              (
                JSON.parse(frame.body.toString("utf8")) as {
                  error: { code: string };
                }
              ).error.code,
            ).toBe("content.invalidGraph");
            expect(bytesRead).toBeLessThan(256 * 1024);
            expect(elapsed).toBeGreaterThanOrEqual(800);
            expect(elapsed).toBeLessThan(5_000);
          } finally {
            graceSock?.destroy();
            for (const s of activeSockets) s.destroy();
            await new Promise<void>((resolve) => {
              srv.close(() => {
                resolve();
              });
            });
          }
        }

        // 2) Early EOF before cap + cross-chunk 256 KiB boundary
        for (const scenario of ["early-eof", "cross-chunk"] as const) {
          const ep = deriveL1Endpoint(
            await mkdtemp(path.join(dir, `${scenario}-`)),
            FAST_WIN_ENDPOINT_DEPS,
          ).endpoint;
          let serverClosedResolve:
            ((info: { closedAt: number; bytesRead: number }) => void) | null =
            null;
          const activeSockets = new Set<net.Socket>();
          const srv = http.createServer((req, res) => {
            const sock = req.socket;
            activeSockets.add(sock);
            sock.once("close", () => {
              activeSockets.delete(sock);
              const closedAt = performance.now();
              const bytesRead = sock.bytesRead;
              serverClosedResolve?.({ closedAt, bytesRead });
              serverClosedResolve = null;
            });
            sendJson(res, 422, {
              error: {
                code: "content.invalidGraph",
                message: `early reject (${scenario})`,
                detail: null,
              },
            });
          });
          await new Promise<void>((resolve) => {
            srv.listen(ep, resolve);
          });
          let sock: net.Socket | null = null;
          try {
            const closed = new Promise<{ closedAt: number; bytesRead: number }>(
              (resolve) => {
                serverClosedResolve = resolve;
              },
            );
            sock = net.connect({ path: ep });
            const framePromise = readHttpFrame(sock);
            await new Promise<void>((resolve) => {
              sock!.once("connect", resolve);
            });
            const t0 = performance.now();
            if (scenario === "early-eof") {
              sock.write(
                "POST /upload HTTP/1.1\r\n" +
                  "Host: localhost\r\n" +
                  "Content-Type: application/octet-stream\r\n" +
                  "Content-Length: 4096\r\n\r\n",
              );
              sock.end(Buffer.alloc(1024, 0x63));
            } else {
              sock.write(
                "POST /upload HTTP/1.1\r\n" +
                  "Host: localhost\r\n" +
                  "Content-Type: application/octet-stream\r\n" +
                  "Content-Length: 524288\r\n\r\n",
              );
              sock.write(Buffer.alloc(250 * 1024, 0x64));
              sock.write(Buffer.alloc(10 * 1024, 0x65));
            }
            const frame = await framePromise;
            const { closedAt, bytesRead } = await closed;
            expect(frame.statusCode).toBe(422);
            expect(closedAt - t0).toBeLessThan(500);
            if (scenario === "early-eof") {
              expect(bytesRead).toBeLessThan(4096);
            } else {
              expect(bytesRead).toBeGreaterThanOrEqual(256 * 1024);
              expect(bytesRead).toBeLessThanOrEqual(512 * 1024);
            }
          } finally {
            sock?.destroy();
            for (const s of activeSockets) s.destroy();
            await new Promise<void>((resolve) => {
              srv.close(() => {
                resolve();
              });
            });
          }
        }

        // 3) Truncated frame must reject in readHttpFrame
        {
          const ep = deriveL1Endpoint(
            await mkdtemp(path.join(dir, "trunc-")),
            FAST_WIN_ENDPOINT_DEPS,
          ).endpoint;
          const truncSrv = net.createServer((s) => {
            s.once("data", () => {
              s.write(
                'HTTP/1.1 422 Unprocessable Entity\r\nContent-Length: 100\r\n\r\n{"partial":true',
              );
              s.destroy();
            });
          });
          await new Promise<void>((resolve) => {
            truncSrv.listen(ep, resolve);
          });
          let sock: net.Socket | null = null;
          try {
            sock = net.connect({ path: ep });
            const framePromise = readHttpFrame(sock);
            await new Promise<void>((resolve) => {
              sock!.once("connect", resolve);
            });
            sock.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
            await expect(framePromise).rejects.toThrow(
              /before complete HTTP frame|reset|ECONNRESET/i,
            );
          } finally {
            sock?.destroy();
            await new Promise<void>((resolve) => {
              truncSrv.close(() => {
                resolve();
              });
            });
          }
        }

        // 4) Pipelined second request on early-closing L1IpcServer socket must not invoke second handler
        {
          const ep = deriveL1Endpoint(
            await mkdtemp(path.join(dir, "pipe-")),
            FAST_WIN_ENDPOINT_DEPS,
          ).endpoint;
          const calls: string[] = [];
          const mockStatus = {
            stateDir: dir,
            stateHash: "0".repeat(32),
            endpoint: ep,
            workbenchRunId: "wb-pipe",
            deviceId: "dev-pipe",
            kernel: null,
            watchdog: {
              state: "healthy" as const,
              stateDir: dir,
              endpoint: "mock://kernel",
              pid: 1,
              info: null,
              restartCount: 0,
              shutdownFence: false,
            },
            trustUnavailable: false,
            shutdownFence: false,
            gateway: {
              enabled: false,
              state: "disabled" as const,
              reason: null,
              listening: false as const,
            },
          };
          const baseApi = createL1HostApi({
            getStatus: () => mockStatus,
            requestShutdown: vi.fn(),
            isStopping: () => false,
            getKernelClient: () => ({}) as unknown as KernelClient,
            getDeviceId: () => "dev-pipe",
            serviceManager: {} as never,
            activityManager: {} as never,
            handoffNote: {} as never,
          });
          const ipcSrv = new L1IpcServer({
            endpoint: ep,
            verifyDirectory: false,
            hostApi: {
              ...baseApi,
              content: {
                ...baseApi.content,
                putFile: () => {
                  calls.push("putFile");
                  return Promise.reject(
                    new KernelApiError({
                      code: "content.invalidGraph",
                      message: "early reject pipelined",
                      httpStatus: 422,
                      detail: null,
                    }),
                  );
                },
              },
              host: {
                ...baseApi.host,
                status: () => {
                  calls.push("hostStatus");
                  return Promise.resolve(mockStatus);
                },
              },
            },
          });
          await ipcSrv.start();
          let sock: net.Socket | null = null;
          try {
            sock = net.connect({ path: ep });
            const framePromise = readHttpFrame(sock);
            await new Promise<void>((resolve) => {
              sock!.once("connect", resolve);
            });
            // Send first early-rejected request + pipelined second request in the same packet
            sock.write(
              "POST /v1/content/file HTTP/1.1\r\n" +
                "Host: localhost\r\n" +
                "Content-Type: application/octet-stream\r\n" +
                "Content-Length: 4\r\n\r\n" +
                "abcd" +
                "GET /v1/host/status HTTP/1.1\r\n" +
                "Host: localhost\r\n\r\n",
            );
            const frame = await framePromise;
            expect(frame.statusCode).toBe(422);
            expect(
              (
                JSON.parse(frame.body.toString("utf8")) as {
                  error: { code: string };
                }
              ).error.code,
            ).toBe("content.invalidGraph");
            // Give the event loop a tick to confirm the pipelined GET was never dispatched.
            await new Promise<void>((resolve) => {
              sock!.once("close", () => {
                resolve();
              });
              setTimeout(resolve, 100);
            });
            expect(calls).toEqual(["putFile"]);
          } finally {
            sock?.destroy();
            await ipcSrv.stop();
          }
        }

        // 5) Real L1IpcClient receives business error on early-rejected streaming upload
        {
          const ep = deriveL1Endpoint(
            await mkdtemp(path.join(dir, "real-client-")),
            FAST_WIN_ENDPOINT_DEPS,
          ).endpoint;
          const baseApi = createL1HostApi({
            getStatus: () => ({
              stateDir: dir,
              stateHash: "0".repeat(32),
              endpoint: ep,
              workbenchRunId: "wb-client",
              deviceId: "dev-client",
              kernel: null,
              watchdog: {
                state: "healthy",
                stateDir: dir,
                endpoint: "mock://kernel",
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
            getKernelClient: () => ({}) as unknown as KernelClient,
            getDeviceId: () => "dev-client",
            serviceManager: {} as never,
            activityManager: {} as never,
            handoffNote: {} as never,
          });
          const ipcSrv = new L1IpcServer({
            endpoint: ep,
            verifyDirectory: false,
            hostApi: {
              ...baseApi,
              content: {
                ...baseApi.content,
                putFile: () =>
                  Promise.reject(
                    new KernelApiError({
                      code: "content.invalidGraph",
                      message: "early reject streaming upload",
                      httpStatus: 422,
                      detail: null,
                    }),
                  ),
              },
            },
          });
          await ipcSrv.start();
          try {
            const client = new L1IpcClient({ endpoint: ep });
            const bigStream = Readable.from(
              Array.from({ length: 64 }, () => Buffer.alloc(16 * 1024, 0x7a)),
            );
            await expect(client.uploadFile(bigStream)).rejects.toMatchObject({
              code: "content.invalidGraph",
            });
          } finally {
            await ipcSrv.stop();
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);

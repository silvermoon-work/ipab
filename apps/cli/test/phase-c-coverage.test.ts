import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { KernelApiError } from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  HostApiError,
  HostFailureError,
  stateLocation,
  writeUserConfig,
  type HostApi,
} from "@ipab/host-client";
import {
  GatewayLifecycle,
  type GatewayController,
} from "../src/gateway-controller.js";
import {
  openKernelCarWithRange,
  openKernelEventStream,
} from "../src/kernel-event-source.js";
import {
  ActiveStreamRegistry,
  assertMediaType,
  attachDisconnectAbort,
  createCallController,
  L1IpcError,
  MAX_IPC_BODY_BYTES,
  MEDIA_TYPE_CAR_V1,
  MEDIA_TYPE_JSON,
  MEDIA_TYPE_OCTET_STREAM,
  MEDIA_TYPE_SSE,
  parseContentTargetQuery,
  pumpBytesToResponse,
  readBoundedJsonBody,
  sendHostError,
  sendJson,
} from "../src/l1-ipc-stream.js";
import { dispatchHostApiRequest } from "../src/l1-ipc-routes.js";
import { L1IpcClient } from "../src/l1-ipc.js";
import { withWorkbench } from "../src/workbench-client.js";

function makeTempPipeEndpoint(prefix: string): string {
  const id = randomUUID().replace(/-/g, "").slice(0, 16);
  return process.platform === "win32"
    ? `\\\\.\\pipe\\ipab-cov-${prefix}-${id}`
    : path.join(tmpdir(), `c-${prefix.slice(0, 1)}-${id}`);
}

async function withMockPipeServer<T>(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (endpoint: string) => Promise<T>,
): Promise<T> {
  const endpoint = makeTempPipeEndpoint("srv");
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    return await fn(endpoint);
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => {
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await rm(endpoint, { force: true }).catch(() => {});
    }
  }
}

class FakeRes extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  chunks: Buffer[] = [];
  headersSent = false;
  destroyed = false;
  writableEnded = false;
  private writeReturn = true;

  writeHead(code: number, h: Record<string, string> = {}) {
    this.statusCode = code;
    this.headers = { ...h };
    this.headersSent = true;
    return this;
  }

  flushHeaders() {
    this.headersSent = true;
  }

  write(chunk: Buffer | Uint8Array | string) {
    this.chunks.push(Buffer.from(chunk));
    return this.writeReturn;
  }

  end(chunk?: Buffer | Uint8Array | string) {
    if (chunk !== undefined) this.chunks.push(Buffer.from(chunk));
    this.writableEnded = true;
    this.emit("finish");
    return this;
  }

  destroy() {
    this.destroyed = true;
    this.emit("close");
    return this;
  }

  setWriteReturn(v: boolean) {
    this.writeReturn = v;
  }

  getResult() {
    return {
      statusCode: this.statusCode,
      headers: this.headers,
      body: Buffer.concat(this.chunks).toString("utf8"),
    };
  }
}

function makeFakeRes() {
  return new FakeRes() as unknown as ServerResponse & FakeRes;
}

describe(
  "Phase C infrastructure coverage (streams, routes, event-source, gateway, config, ipc, workbench)",
  { tags: ["unit"] },
  () => {
    it("covers l1-ipc-stream edge cases (registry, controllers, disconnect, sendJson/Error, media types, query, pump)", async () => {
      // ActiveStreamRegistry: cleanup throws, double release, empty abortAllAndWait
      const reg = new ActiveStreamRegistry();
      await reg.abortAllAndWait(50);
      const ac = new AbortController();
      const release = reg.register(ac, () => {
        throw new Error("cleanup boom");
      });
      expect(reg.activeCount).toBe(1);
      await reg.abortAllAndWait(50);
      release();
      release();
      expect(reg.activeCount).toBe(0);

      // createCallController: already-aborted parent, timeout abort, double dispose
      const abortedParent = new AbortController();
      abortedParent.abort("pre-aborted");
      const cc1 = createCallController([undefined, abortedParent.signal], 100);
      expect(cc1.controller.signal.aborted).toBe(true);
      cc1.dispose();
      cc1.dispose();

      const liveParent = new AbortController();
      const cc2 = createCallController([liveParent.signal], 15);
      await new Promise((r) => setTimeout(r, 40));
      expect(cc2.controller.signal.aborted).toBe(true);
      cc2.dispose();

      // attachDisconnectAbort: streaming body premature req.close & req.aborted & double detach
      const reqEm = Object.assign(new EventEmitter(), { complete: false });
      const resEm = makeFakeRes();
      const discAc = new AbortController();
      const detach = attachDisconnectAbort(
        reqEm as unknown as IncomingMessage,
        resEm,
        discAc,
        { isStreamingBody: true },
      );
      reqEm.emit("close");
      expect(discAc.signal.aborted).toBe(true);
      detach();
      detach();

      const reqEm2 = Object.assign(new EventEmitter(), { complete: false });
      const resEm2 = makeFakeRes();
      const discAc2 = new AbortController();
      attachDisconnectAbort(
        reqEm2 as unknown as IncomingMessage,
        resEm2,
        discAc2,
        { isStreamingBody: false },
      );
      reqEm2.emit("aborted");
      expect(discAc2.signal.aborted).toBe(true);

      // sendJson: headersSent destroys, oversized payload returns 502 RESPONSE_TOO_LARGE
      const sentRes = makeFakeRes();
      sentRes.headersSent = true;
      sendJson(sentRes, 200, { ok: true });
      expect(sentRes.destroyed).toBe(true);

      const bigRes = makeFakeRes();
      sendJson(bigRes, 200, { blob: "x".repeat(MAX_IPC_BODY_BYTES + 32) });
      expect(bigRes.getResult().statusCode).toBe(502);
      expect(bigRes.getResult().body).toContain("RESPONSE_TOO_LARGE");

      // sendHostError: headersSent destroys, KernelApiError with allow & contentRange
      const errSentRes = makeFakeRes();
      errSentRes.headersSent = true;
      sendHostError(errSentRes, new Error("late"));
      expect(errSentRes.destroyed).toBe(true);

      const kErrRes = makeFakeRes();
      sendHostError(
        kErrRes,
        new KernelApiError({
          code: "protocol.invalidRange",
          message: "protocol.invalidRange (HTTP 416): out of range",
          httpStatus: 416,
          detail: null,
          allow: "GET",
          contentRange: "bytes */10",
        }),
      );
      expect(kErrRes.getResult().statusCode).toBe(416);
      expect(kErrRes.getResult().headers.Allow).toBe("GET");
      expect(kErrRes.getResult().headers["Content-Range"]).toBe("bytes */10");

      const hErrRes = makeFakeRes();
      sendHostError(
        hErrRes,
        new HostApiError("CONFLICT", "conflict", 409, { k: 1 }),
      );
      expect(hErrRes.getResult().statusCode).toBe(409);

      // assertMediaType: json missing content-type with body/chunked, wrong octet-stream, wrong car
      expect(() => {
        assertMediaType(
          { headers: { "content-length": "10" } } as unknown as IncomingMessage,
          "json",
        );
      }).toThrow(L1IpcError);
      expect(() => {
        assertMediaType(
          {
            headers: { "transfer-encoding": "chunked" },
          } as unknown as IncomingMessage,
          "json",
        );
      }).toThrow(L1IpcError);
      expect(() => {
        assertMediaType(
          {
            headers: { "content-type": "text/plain" },
          } as unknown as IncomingMessage,
          "json",
        );
      }).toThrow(L1IpcError);
      expect(() => {
        assertMediaType(
          {
            headers: { "content-type": "text/plain" },
          } as unknown as IncomingMessage,
          "octet-stream",
        );
      }).toThrow(L1IpcError);
      expect(() => {
        assertMediaType(
          {
            headers: { "content-type": "application/vnd.ipld.car" },
          } as unknown as IncomingMessage,
          "car",
        );
      }).toThrow(L1IpcError);

      // readBoundedJsonBody: declared oversized, streamed oversized, strict invalid JSON, non-object JSON, whitespace-only
      const mkReq = (
        chunks: Buffer[],
        headers: Record<string, string> = {},
      ) => {
        const s = Readable.from(chunks);
        return Object.assign(s, { headers }) as unknown as IncomingMessage;
      };
      await expect(
        readBoundedJsonBody(
          mkReq([], { "content-length": String(MAX_IPC_BODY_BYTES + 1) }),
        ),
      ).rejects.toMatchObject({ statusCode: 413 });
      await expect(
        readBoundedJsonBody(
          mkReq([Buffer.alloc(MAX_IPC_BODY_BYTES + 1, 0x61)]),
        ),
      ).rejects.toMatchObject({ statusCode: 413 });
      await expect(
        readBoundedJsonBody(mkReq([Buffer.from("{bad")]), true),
      ).rejects.toMatchObject({ code: "INVALID_JSON", statusCode: 400 });
      await expect(
        readBoundedJsonBody(mkReq([Buffer.from("{bad")]), false),
      ).rejects.toMatchObject({ code: "INVALID_JSON", statusCode: 400 });
      await expect(
        readBoundedJsonBody(mkReq([Buffer.from("[1,2]")]), false),
      ).rejects.toMatchObject({ code: "INVALID_JSON", statusCode: 400 });
      expect(await readBoundedJsonBody(mkReq([Buffer.from("   ")]))).toEqual(
        {},
      );
      expect(await readBoundedJsonBody(mkReq([]))).toEqual({});

      // parseContentTargetQuery edge cases
      expect(() => parseContentTargetQuery("?root=%E0%A4%A&path=/")).toThrow(
        L1IpcError,
      );
      expect(() =>
        parseContentTargetQuery("?root=head&root=head&path=/"),
      ).toThrow(L1IpcError);
      expect(() =>
        parseContentTargetQuery("?root=head&path=/a&path=/b"),
      ).toThrow(L1IpcError);
      expect(() => parseContentTargetQuery("?path=/a")).toThrow(L1IpcError);
      expect(() => parseContentTargetQuery("?root=head")).toThrow(L1IpcError);
      expect(parseContentTargetQuery("?root=head&&flag&path=/a")).toEqual({
        root: null,
        path: "/a",
      });

      // pumpBytesToResponse: pre-aborted, empty chunk, backpressure drain, backpressure abort, stream error
      const cancel1 = vi.fn();
      const res1 = makeFakeRes();
      const ab1 = new AbortController();
      ab1.abort();
      await pumpBytesToResponse(
        { bytes: Readable.from([Buffer.from("a")]), cancel: cancel1 },
        res1,
        ab1.signal,
      );
      expect(cancel1).toHaveBeenCalled();

      const res2 = makeFakeRes();
      res2.setWriteReturn(false);
      const ab2 = new AbortController();
      setTimeout(() => {
        res2.emit("drain");
      }, 10);
      await pumpBytesToResponse(
        {
          bytes: Readable.from([Buffer.alloc(0), Buffer.from("ok")]),
          cancel: vi.fn(),
        },
        res2,
        ab2.signal,
      );
      expect(res2.getResult().body).toBe("ok");

      const res3 = makeFakeRes();
      res3.setWriteReturn(false);
      const ab3 = new AbortController();
      const cancel3 = vi.fn();
      setTimeout(() => {
        ab3.abort();
      }, 10);
      await pumpBytesToResponse(
        { bytes: Readable.from([Buffer.from("slow")]), cancel: cancel3 },
        res3,
        ab3.signal,
      );
      expect(cancel3).toHaveBeenCalled();

      const res4 = makeFakeRes();
      const cancel4 = vi.fn();
      async function* failingGen(): AsyncGenerator<Uint8Array> {
        await Promise.resolve();
        yield Buffer.from("x");
        throw new Error("boom");
      }
      await pumpBytesToResponse(
        { bytes: failingGen(), cancel: cancel4 },
        res4,
        new AbortController().signal,
      );
      expect(cancel4).toHaveBeenCalled();
    });

    it("covers l1-ipc-routes validation errors and post-open abort branches", async () => {
      const dummyCancel = vi.fn();
      const fakeHostApi = {
        content: {
          snapshot: vi.fn(),
          inspect: vi.fn(),
          list: vi.fn(),
          probe: vi.fn(),
          commit: vi.fn(),
          putFile: vi.fn(),
          putCar: vi.fn(),
          getFile: vi
            .fn()
            .mockImplementation(
              (_t: unknown, _r: unknown, ctx: { signal: AbortSignal }) => {
                ctx.signal.throwIfAborted();
                return Promise.resolve({
                  status: 200,
                  rootCid: "r",
                  nodeCid: "n",
                  etag: '"e"',
                  acceptRanges: "bytes",
                  contentLength: 1,
                  contentRange: null,
                  bytes: Readable.from([Buffer.from("a")]),
                  cancel: dummyCancel,
                });
              },
            ),
          getCar: vi.fn().mockResolvedValue({
            rootCid: "r",
            nodeCid: "n",
            bytes: Readable.from([Buffer.from("a")]),
            cancel: dummyCancel,
          }),
        },
        openEvents: vi.fn().mockResolvedValue({
          bytes: Readable.from([Buffer.from("event: x\n\n")]),
          cancel: dummyCancel,
        }),
      } as unknown as HostApi;

      const sendReq = async (
        method: string,
        url: string,
        body?: unknown,
        headers: Record<string, string | string[]> = {},
      ) => {
        const buf =
          body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
        const req = Object.assign(Readable.from(buf ? [buf] : []), {
          method,
          url,
          complete: true,
          headers: {
            ...(buf
              ? {
                  "content-type": MEDIA_TYPE_JSON,
                  "content-length": String(buf.length),
                }
              : {}),
            ...headers,
          },
        }) as unknown as IncomingMessage;
        const res = makeFakeRes();
        await dispatchHostApiRequest(
          req,
          res,
          fakeHostApi,
          new ActiveStreamRegistry(),
          new AbortController().signal,
        );
        return res.getResult();
      };

      // Invalid content inspect/list/probe/commit bodies
      expect(
        (await sendReq("POST", "/v1/content/inspect", { target: null }))
          .statusCode,
      ).toBe(400);
      expect(
        (
          await sendReq("POST", "/v1/content/inspect", {
            target: { root: 123, path: "/" },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await sendReq("POST", "/v1/content/inspect", {
            target: { root: null, path: 42 },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await sendReq("POST", "/v1/content/list", {
            target: { root: null, path: "/" },
            after: 123,
            limit: 10,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await sendReq("POST", "/v1/content/list", {
            target: { root: null, path: "/" },
            after: null,
            limit: 1.5,
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (await sendReq("POST", "/v1/content/probe", { cids: [123] }))
          .statusCode,
      ).toBe(400);
      expect(
        (
          await sendReq("POST", "/v1/content/commit", {
            expectedHead: 123,
            changes: [],
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await sendReq("POST", "/v1/content/commit", {
            expectedHead: null,
            changes: "nope",
          })
        ).statusCode,
      ).toBe(400);

      // Unknown route 404 and wrong method 405
      expect((await sendReq("GET", "/v1/does-not-exist")).statusCode).toBe(404);
      expect((await sendReq("GET", "/v1/content/commit")).statusCode).toBe(405);

      // Events route with array last-event-id and destroyed res -> cancel called
      const reqEv = Object.assign(Readable.from([]), {
        method: "GET",
        url: "/v1/events?topics=*&&bare&sessions=*",
        complete: true,
        headers: { "last-event-id": ["boot:1", "boot:2"] },
      }) as unknown as IncomingMessage;
      const resEv = makeFakeRes();
      resEv.destroy();
      await dispatchHostApiRequest(
        reqEv,
        resEv,
        fakeHostApi,
        new ActiveStreamRegistry(),
        new AbortController().signal,
      );
      expect(dummyCancel).toHaveBeenCalled();

      // File and CAR GET with destroyed res -> cancel called
      for (const u of [
        "/v1/content/file?root=head&path=/a",
        "/v1/content/car?root=head&path=/a",
      ]) {
        const r = Object.assign(Readable.from([]), {
          method: "GET",
          url: u,
          complete: true,
          headers: {},
        }) as unknown as IncomingMessage;
        const w = makeFakeRes();
        w.destroy();
        await dispatchHostApiRequest(
          r,
          w,
          fakeHostApi,
          new ActiveStreamRegistry(),
          new AbortController().signal,
        );
      }
      expect(dummyCancel.mock.calls.length).toBeGreaterThanOrEqual(3);
    });

    it("covers kernel-event-source (SSE & CAR with Range) error, timeout, abort, and header validation paths", async () => {
      // Pre-aborted signals
      const preAbort = new AbortController();
      preAbort.abort();
      await expect(
        openKernelEventStream(
          "mock",
          { topics: "*", sessions: "*" },
          preAbort.signal,
        ),
      ).rejects.toMatchObject({ code: "ABORTED", statusCode: 499 });
      await expect(
        openKernelCarWithRange(
          "mock",
          { root: null, path: "/" },
          "bytes=0-1",
          preAbort.signal,
        ),
      ).rejects.toMatchObject({ code: "ABORTED", statusCode: 499 });

      // Connection error -> 502 BAD_GATEWAY
      const missingEndpoint = makeTempPipeEndpoint("missing");
      await expect(
        openKernelEventStream(
          missingEndpoint,
          { topics: "*", sessions: "*" },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
      await expect(
        openKernelCarWithRange(
          missingEndpoint,
          { root: null, path: "/" },
          "bytes=0-1",
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

      // Mock server exercising all HTTP responses
      await withMockPipeServer(
        (req, res) => {
          const url = req.url ?? "";
          if (url.includes("mode=timeout")) {
            // Hang without responding
            return;
          }
          if (url.includes("mode=kernel-err")) {
            res.writeHead(409, { "Content-Type": MEDIA_TYPE_JSON });
            res.end(
              JSON.stringify({
                error: {
                  code: "events.invalidCursor",
                  message: "stale cursor",
                  detail: null,
                },
              }),
            );
            return;
          }
          if (url.includes("mode=bad-err")) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("not json");
            return;
          }
          if (url.includes("mode=huge-err")) {
            res.writeHead(500, { "Content-Type": MEDIA_TYPE_JSON });
            res.end("x".repeat(70_000));
            return;
          }
          if (url.includes("mode=bad-ct")) {
            res.writeHead(200, { "Content-Type": "text/plain" });
            res.end("wrong");
            return;
          }
          if (url.startsWith("/v1/content/car")) {
            if (req.headers.range === "bytes=err") {
              res.writeHead(400, { "Content-Type": MEDIA_TYPE_JSON });
              res.end(
                JSON.stringify({
                  error: {
                    code: "protocol.invalidRequest",
                    message: "bad range",
                    detail: null,
                  },
                }),
              );
              return;
            }
            if (req.headers.range === "bytes=badjson") {
              res.writeHead(500, { "Content-Type": "text/plain" });
              res.end("oops");
              return;
            }
            if (req.headers.range === "bytes=badhdr") {
              res.writeHead(200, { "Content-Type": "text/plain" });
              res.end("missing headers");
              return;
            }
            res.writeHead(200, {
              "Content-Type": MEDIA_TYPE_CAR_V1,
              "IPAB-Root-Cid": "bafyroot",
              "IPAB-Node-Cid": "bafynode",
            });
            res.end(Buffer.from("car-bytes"));
            return;
          }
          res.writeHead(200, { "Content-Type": MEDIA_TYPE_SSE });
          res.write("event: ping\ndata: {}\n\n");
          res.end();
        },
        async (endpoint) => {
          // Handshake timeout -> 504
          await expect(
            openKernelEventStream(
              endpoint,
              { topics: "*", sessions: "*", rawQuery: "mode=timeout" },
              new AbortController().signal,
              30,
            ),
          ).rejects.toMatchObject({ code: "GATEWAY_TIMEOUT", statusCode: 504 });

          // Abort during handshake -> 499
          const midAbort = new AbortController();
          setTimeout(() => {
            midAbort.abort();
          }, 15);
          await expect(
            openKernelEventStream(
              endpoint,
              { topics: "*", sessions: "*", rawQuery: "mode=timeout" },
              midAbort.signal,
              5_000,
            ),
          ).rejects.toMatchObject({ code: "ABORTED", statusCode: 499 });

          // KernelApiError preserved
          await expect(
            openKernelEventStream(
              endpoint,
              {
                topics: "*",
                sessions: "*",
                rawQuery: "mode=kernel-err",
                lastEventId: "old:1",
              },
              new AbortController().signal,
            ),
          ).rejects.toBeInstanceOf(KernelApiError);

          // Malformed error body -> 502
          await expect(
            openKernelEventStream(
              endpoint,
              { topics: "*", sessions: "*", rawQuery: "mode=bad-err" },
              new AbortController().signal,
            ),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

          // Oversized error body -> 502
          await expect(
            openKernelEventStream(
              endpoint,
              { topics: "*", sessions: "*", rawQuery: "mode=huge-err" },
              new AbortController().signal,
            ),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

          // Wrong media type on 200 -> 502
          await expect(
            openKernelEventStream(
              endpoint,
              { topics: "*", sessions: "*", rawQuery: "mode=bad-ct" },
              new AbortController().signal,
            ),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

          // Valid SSE stream + idempotent cancel
          const okSse = await openKernelEventStream(
            endpoint,
            { topics: "*", sessions: "*" },
            new AbortController().signal,
          );
          okSse.cancel();
          okSse.cancel();

          // openKernelCarWithRange error & success paths
          await expect(
            openKernelCarWithRange(
              endpoint,
              { root: null, path: "/" },
              "bytes=err",
              new AbortController().signal,
            ),
          ).rejects.toBeInstanceOf(KernelApiError);
          await expect(
            openKernelCarWithRange(
              endpoint,
              { root: null, path: "/" },
              "bytes=badjson",
              new AbortController().signal,
            ),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
          await expect(
            openKernelCarWithRange(
              endpoint,
              { root: null, path: "/" },
              "bytes=badhdr",
              new AbortController().signal,
            ),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

          const okCar = await openKernelCarWithRange(
            endpoint,
            { root: null, path: "/" },
            "bytes=0-3",
            new AbortController().signal,
          );
          expect(okCar.rootCid).toBe("bafyroot");
          okCar.cancel();
          okCar.cancel();
        },
      );
    });

    it("covers GatewaySlot edge cases (sync throw in stop, non-Error throw, status sanitize, double stop, CONFIG_IO)", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-gw-cov-"));
      try {
        await writeFile(
          path.join(dir, "config.json"),
          JSON.stringify({
            "gateway.enabled": true,
            "gateway.host": "127.0.0.1",
            "gateway.port": 4123,
            "gateway.identityRef": "ref:main",
          }),
          "utf8",
        );

        // Controller whose start() succeeds, status() returns custom status, and stop() throws synchronously
        const ctrl1: GatewayController = {
          start: () => Promise.resolve(),
          stop: () => {
            throw new Error("sync stop fail");
          },
          status: () => ({
            enabled: true,
            state: "unavailable",
            reason: null,
            listening: false,
          }),
        };
        const slot1 = new GatewayLifecycle({
          controller: ctrl1,
          initTimeoutMs: 500,
        });
        await slot1.startAsync(dir);
        expect(slot1.getStatus().listening).toBe(false);
        // Double stop returns same promise
        const p1 = slot1.stop();
        const p2 = slot1.stop();
        await Promise.all([p1, p2]);

        // Controller whose start() throws non-Error string synchronously
        const ctrl2: GatewayController = {
          start: () => {
            // eslint-disable-next-line @typescript-eslint/only-throw-error
            throw "raw-string-error";
          },
          stop: () => Promise.resolve(),
        };
        const slot2 = new GatewayLifecycle({
          controller: ctrl2,
          initTimeoutMs: 500,
        });
        await slot2.startAsync(dir);
        expect(slot2.getStatus().reason).toBe("GATEWAY_FAILED");
        await slot2.stop();

        // Controller whose start() rejects with non-Error
        const ctrl3: GatewayController = {
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          start: () => Promise.reject("rejected-string"),
          stop: () => Promise.reject(new Error("async stop fail")),
        };
        const slot3 = new GatewayLifecycle({
          controller: ctrl3,
          initTimeoutMs: 500,
        });
        await slot3.startAsync(dir);
        expect(slot3.getStatus().reason).toBe("GATEWAY_FAILED");
        await slot3.stop();

        // Controller whose status() throws on live query
        let throwStatus = false;
        const ctrl4: GatewayController = {
          start: () => Promise.resolve(),
          stop: () => Promise.resolve(),
          status: () => {
            if (throwStatus) throw new Error("status boom");
            return {
              enabled: true,
              state: "unavailable",
              reason: "CUSTOM_REASON",
              listening: false,
            };
          },
        };
        const slot4 = new GatewayLifecycle({
          controller: ctrl4,
          initTimeoutMs: 500,
        });
        await slot4.startAsync(dir);
        expect(slot4.getStatus().reason).toBe("CUSTOM_REASON");
        throwStatus = true;
        expect(slot4.getStatus().reason).toBe("GATEWAY_FAILED");
        await slot4.stop();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers config.ts stateLocation fallbacks and writeUserConfigFile error cleanup", async () => {
      // Empty stateDir -> syntax error
      expect(() => stateLocation({ json: false, stateDir: "   " }, {})).toThrow(
        /nonempty/i,
      );
      // Env IPAB_STATE_DIR
      const envLoc = stateLocation(
        { json: false },
        { IPAB_STATE_DIR: "/custom/ipab" },
      );
      expect(envLoc.source).toBe("env");
      // Default fallback without LOCALAPPDATA / XDG_DATA_HOME, with HOME & without HOME
      const homeLoc = stateLocation({ json: false }, { HOME: "/fake/home" });
      expect(homeLoc.source).toBe("default");
      const noHomeLoc = stateLocation({ json: false }, {});
      expect(noHomeLoc.source).toBe("default");

      // writeUserConfigFile failure cleanup when config.json is a directory
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-cfg-cov-"));
      try {
        await mkdir(path.join(dir, "config.json"));
        await expect(
          writeUserConfig(dir, { "gateway.enabled": false }),
        ).rejects.toThrow();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers L1IpcClient streaming upload/download/events error and edge paths", async () => {
      await withMockPipeServer(
        (req, res) => {
          const url = req.url ?? "";
          if (url === "/v1/content/file" && req.method === "POST") {
            const chunks: Buffer[] = [];
            req.on("data", (c: Buffer) => chunks.push(c));
            req.on("end", () => {
              const body = Buffer.concat(chunks).toString("utf8");
              if (body === "fail400") {
                res.writeHead(400, { "Content-Type": MEDIA_TYPE_JSON });
                res.end(
                  JSON.stringify({
                    error: {
                      code: "protocol.invalidRequest",
                      message: "bad upload",
                      detail: null,
                    },
                  }),
                );
                return;
              }
              res.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
              res.end(JSON.stringify({ cid: "bafy-up", protectedUntil: "t" }));
            });
            return;
          }
          if (url.startsWith("/v1/content/file") && req.method === "GET") {
            if (url.includes("badhdr")) {
              res.writeHead(200, { "Content-Type": "text/plain" });
              res.end("x");
              return;
            }
            if (url.includes("err404")) {
              res.writeHead(404, { "Content-Type": MEDIA_TYPE_JSON });
              res.end(
                JSON.stringify({
                  error: {
                    code: "content.notFound",
                    message: "missing",
                    detail: null,
                  },
                }),
              );
              return;
            }
            res.writeHead(200, {
              "Content-Type": MEDIA_TYPE_OCTET_STREAM,
              "IPAB-Root-Cid": "bafyr",
              "IPAB-Node-Cid": "bafyn",
              ETag: '"e"',
              "Accept-Ranges": "bytes",
              "Content-Length": "2",
            });
            res.end("hi");
            return;
          }
          if (url.startsWith("/v1/content/car") && req.method === "GET") {
            if (url.includes("badhdr")) {
              res.writeHead(200, { "Content-Type": "text/plain" });
              res.end("x");
              return;
            }
            if (url.includes("err404")) {
              res.writeHead(404, { "Content-Type": MEDIA_TYPE_JSON });
              res.end(
                JSON.stringify({
                  error: {
                    code: "content.notFound",
                    message: "missing car",
                    detail: null,
                  },
                }),
              );
              return;
            }
            res.writeHead(200, {
              "Content-Type": MEDIA_TYPE_CAR_V1,
              "IPAB-Root-Cid": "bafyr",
              "IPAB-Node-Cid": "bafyn",
            });
            res.end("car");
            return;
          }
          if (url.startsWith("/v1/events")) {
            if (url.includes("err400")) {
              res.writeHead(400, { "Content-Type": MEDIA_TYPE_JSON });
              res.end(
                JSON.stringify({
                  error: {
                    code: "protocol.invalidRequest",
                    message: "bad topics",
                    detail: null,
                  },
                }),
              );
              return;
            }
            if (url.includes("badct")) {
              res.writeHead(200, { "Content-Type": "text/plain" });
              res.end("not sse");
              return;
            }
            res.writeHead(200, { "Content-Type": MEDIA_TYPE_SSE });
            res.write("data: ok\n\n");
            res.end();
            return;
          }
          res.writeHead(404, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(
            JSON.stringify({ error: { code: "NOT_FOUND", message: "no" } }),
          );
        },
        async (endpoint) => {
          const client = new L1IpcClient({ endpoint });

          // uploadFile with Readable stream (empty chunk + data)
          const rOk = await client.uploadFile(
            Readable.from([Buffer.alloc(0), Buffer.from("hello")]),
          );
          expect(rOk.cid).toBe("bafy-up");

          // uploadFile 400 HostFailureError
          await expect(
            client.uploadFile(Buffer.from("fail400")),
          ).rejects.toBeInstanceOf(HostFailureError);

          // uploadFile with failing Readable stream
          const errStream = new PassThrough();
          const upPromise = client.uploadFile(errStream);
          errStream.emit("error", new Error("source boom"));
          await expect(upPromise).rejects.toThrow(/source boom/);
          await new Promise((r) => setTimeout(r, 20));

          // downloadFile: bad headers 502, 404 HostFailureError, valid 200
          await expect(
            client.downloadFile({ target: { root: null, path: "/badhdr" } }),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
          await expect(
            client.downloadFile({ target: { root: null, path: "/err404" } }),
          ).rejects.toBeInstanceOf(HostFailureError);
          const dlFile = await client.downloadFile({
            target: { root: null, path: "/ok" },
          });
          expect(dlFile.contentLength).toBe(2);
          for await (const _chunk of dlFile.stream) {
            void _chunk;
          }

          // downloadCar: bad headers 502, 404 HostFailureError, valid 200
          await expect(
            client.downloadCar({ target: { root: null, path: "/badhdr" } }),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
          await expect(
            client.downloadCar({ target: { root: null, path: "/err404" } }),
          ).rejects.toBeInstanceOf(HostFailureError);
          const dlCar = await client.downloadCar({
            target: { root: null, path: "/ok" },
          });
          expect(dlCar.rootCid).toBe("bafyr");
          for await (const _chunk of dlCar.stream) {
            void _chunk;
          }

          // openEvents: pre-aborted, 400 HostFailureError, bad content-type 502, valid with lastEventId & array topics
          const ab = new AbortController();
          ab.abort();
          await expect(
            client.openEvents({
              topics: "*",
              sessions: "*",
              signal: ab.signal,
            }),
          ).rejects.toMatchObject({ code: "ABORTED", statusCode: 499 });
          await expect(
            client.openEvents({ topics: "err400", sessions: "*" }),
          ).rejects.toBeInstanceOf(HostFailureError);
          await expect(
            client.openEvents({ topics: "badct", sessions: "*" }),
          ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
          const ev = await client.openEvents({
            topics: ["content.headChanged"],
            sessions: ["*"],
            lastEventId: "b:1",
          });
          for await (const _chunk of ev.bytes) {
            void _chunk;
          }
          ev.cancel();
          ev.cancel();
        },
      );
    });

    it("covers workbench-client lock contention and non-transport error paths", async () => {
      // Non-transport error in ensure probe rethrows directly
      await expect(
        withWorkbench(
          { kind: "local", stateDir: "/tmp/non-transport" },
          "ensure",
          () => Promise.resolve("never"),
          {
            createLocalClient: () =>
              ({
                hostStatus: () =>
                  Promise.reject(new L1IpcError("INTERNAL", "boom", 500)),
              }) as never,
          },
        ),
      ).rejects.toMatchObject({ code: "INTERNAL" });

      // Lock contention retry fails -> rethrows original startErr
      const lockErr = Object.assign(new Error("lock held"), {
        code: "WORKBENCH_LOCKED",
      });
      await expect(
        withWorkbench(
          { kind: "local", stateDir: "/tmp/lock-fail" },
          "ensure",
          () => Promise.resolve("never"),
          {
            createLocalClient: () =>
              ({
                hostStatus: () =>
                  Promise.reject(
                    Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
                  ),
              }) as never,
            createLocalHost: () => ({
              endpoint: "mock://ep",
              start: () => Promise.reject(lockErr),
              stop: () => Promise.resolve(),
            }),
          },
        ),
      ).rejects.toBe(lockErr);

      // Non-lock start error rethrows
      await expect(
        withWorkbench(
          { kind: "local", stateDir: "/tmp/start-fail" },
          "ensure",
          () => Promise.resolve("never"),
          {
            createLocalClient: () =>
              ({
                hostStatus: () =>
                  Promise.reject(
                    Object.assign(new Error("ENOENT"), { code: "ENOENT" }),
                  ),
              }) as never,
            createLocalHost: () => ({
              endpoint: "mock://ep",
              start: () => Promise.reject(new Error("disk full")),
              stop: () => Promise.resolve(),
            }),
          },
        ),
      ).rejects.toThrow("disk full");
    });
  },
);

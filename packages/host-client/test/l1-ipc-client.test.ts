import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough, Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  HostFailureError,
  HostProtocolError,
  L1IpcClient,
  L1IpcError,
  MAX_IPC_BODY_BYTES,
  MEDIA_TYPE_CAR_V1,
  MEDIA_TYPE_JSON,
  MEDIA_TYPE_OCTET_STREAM,
  MEDIA_TYPE_SSE,
} from "../src/index.js";

async function withMockIpcServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  fn: (endpoint: string) => Promise<void>,
): Promise<void> {
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\ipab-hc-test-${randomUUID()}`
      : path.join(tmpdir(), `ipab-hc-${randomUUID().slice(0, 8)}.sock`);
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(endpoint, () => {
      server.off("error", reject);
      resolve();
    });
  });
  try {
    await fn(endpoint);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await rm(endpoint, { force: true }).catch(() => {});
    }
  }
}

describe("L1IpcClient unit tests", { tags: ["unit"] }, () => {
  it("does not turn unsupported or malformed temporary root creation into a main root client", async () => {
    const calls: string[] = [];
    await withMockIpcServer(
      (req, res) => {
        calls.push(req.url ?? "");
        res.writeHead(calls.length === 1 ? 404 : 200, {
          "Content-Type": MEDIA_TYPE_JSON,
        });
        res.end(
          calls.length === 1
            ? JSON.stringify({
                error: { code: "NOT_FOUND", message: "Unknown route" },
              })
            : JSON.stringify({
                expiresAt: "2030-01-01T00:00:00Z",
                protectedUntil: "2030-01-01T01:00:00Z",
              }),
        );
      },
      async (endpoint) => {
        const client = new L1IpcClient({ endpoint });
        await expect(
          client.createTemporaryRoot({ cid: "base" }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          client.createTemporaryRoot({ cid: "base" }),
        ).rejects.toBeInstanceOf(HostProtocolError);
      },
    );
    expect(calls).toEqual([
      "/v1/temporary-roots/create",
      "/v1/temporary-roots/create",
    ]);
  });

  it("passes null in both scoped factories and keeps the newest lease on delayed renewals", async () => {
    const calls: { path: string; body: unknown; handle: string | undefined }[] =
      [];
    const initial = "2030-01-01T00:00:00Z";
    const older = "2030-01-01T00:00:10Z";
    const newer = "2030-01-01T00:00:20Z";
    let delayed: ServerResponse | undefined;
    await withMockIpcServer(
      (req, res) => {
        const path = req.url ?? "";
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
        });
        req.once("end", () => {
          const handle = req.headersDistinct["ipab-temporary-root"]?.[0];
          calls.push({ path, body: JSON.parse(body) as unknown, handle });
          const send = (
            target: ServerResponse,
            expiresAt: string,
            token?: string,
          ) => {
            target.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
            target.end(
              JSON.stringify({
                expiresAt,
                protectedUntil: expiresAt,
                handle: token,
              }),
            );
          };
          if (path.endsWith("/create")) {
            const prefix = path.includes("/private/") ? "private." : "";
            send(res, initial, prefix + "x".repeat(43));
          } else if (delayed) {
            send(res, newer);
            send(delayed, older);
          } else {
            delayed = res;
          }
        });
      },
      async (endpoint) => {
        const client = new L1IpcClient({ endpoint });
        const shared = await client.createTemporaryRoot({ cid: null });
        const draft = await client.localContent.private.createTemporaryRoot({
          cid: null,
          ttlMs: 1000,
        });
        expect(Object.keys(shared.client).sort()).toEqual([
          "content",
          "downloadCar",
          "downloadFile",
          "uploadCar",
          "uploadFile",
        ]);
        const short = draft.renew(10_000);
        const long = draft.renew(20_000);
        await expect(long).resolves.toMatchObject({ expiresAt: newer });
        await expect(short).resolves.toEqual(draft.lease);
      },
    );
    expect(calls.slice(0, 2)).toEqual([
      {
        path: "/v1/temporary-roots/create",
        body: { cid: null },
        handle: undefined,
      },
      {
        path: "/v1/local/private/temporary-roots/create",
        body: { cid: null, ttlMs: 1000 },
        handle: undefined,
      },
    ]);
    expect(calls.slice(2).map(({ path, handle }) => [path, handle])).toEqual(
      Array.from({ length: 2 }, () => [
        "/v1/local/private/temporary-roots/renew",
        `private.${"x".repeat(43)}`,
      ]),
    );
  });

  it("covers requestJson, framing limits, error envelopes, and all semantic RPC routes", async () => {
    const seen: Array<{ method: string; url: string }> = [];
    await withMockIpcServer(
      (req, res) => {
        const url = req.url ?? "";
        const method = req.method ?? "GET";
        seen.push({ method, url });

        if (url === "/v1/oversized-response") {
          res.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(Buffer.alloc(MAX_IPC_BODY_BYTES + 16, 0x61));
          return;
        }
        if (url === "/v1/malformed-json") {
          res.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
          res.end("{broken");
          return;
        }
        if (url === "/v1/malformed-error") {
          res.writeHead(500, { "Content-Type": MEDIA_TYPE_JSON });
          res.end("not-json");
          return;
        }
        if (url === "/v1/ipc-error") {
          res.writeHead(409, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(
            JSON.stringify({
              error: {
                code: "NOTE_CONFLICT",
                message: "version mismatch",
                details: { currentVersion: 2 },
              },
            }),
          );
          return;
        }
        if (url === "/v1/ipc-error-minimal") {
          res.writeHead(500, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(JSON.stringify({}));
          return;
        }
        if (url === "/v1/abi-error") {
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
        if (url === "/v1/dup-key-error") {
          res.writeHead(404, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(
            '{"error":{"code":"content.notFound","message":"a","message":"b","detail":null}}',
          );
          return;
        }
        if (url === "/v1/oversized-error-17k") {
          res.writeHead(400, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(
            JSON.stringify({
              error: {
                code: "protocol.invalidRequest",
                message: "x".repeat(17 * 1024),
                detail: null,
              },
            }),
          );
          return;
        }
        if (url === "/v1/abrupt-close") {
          res.writeHead(200, { "Content-Length": "100" });
          res.write("part", () => {
            res.socket?.destroy();
          });
          return;
        }
        res.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
        res.end(
          JSON.stringify(
            url === "/v1/content/probe"
              ? { states: ["complete"], protectedUntil: "2030-01-01T01:00:00Z" }
              : { ok: true, url },
          ),
        );
      },
      async (endpoint) => {
        const client = new L1IpcClient({ endpoint });

        // Client-side 2 MiB request body guard
        await expect(
          client.request("POST", "/v1/big", {
            data: "x".repeat(MAX_IPC_BODY_BYTES + 1),
          }),
        ).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", statusCode: 413 });

        await expect(
          client.requestJson("GET", "/v1/oversized-response"),
        ).rejects.toMatchObject({
          code: "RESPONSE_TOO_LARGE",
          statusCode: 502,
        });
        await expect(
          client.requestJson("GET", "/v1/malformed-json"),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
        await expect(
          client.requestJson("GET", "/v1/malformed-error"),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
        await expect(
          client.requestJson("GET", "/v1/ipc-error"),
        ).rejects.toMatchObject({
          code: "NOTE_CONFLICT",
          statusCode: 409,
          details: { currentVersion: 2 },
        });
        await expect(
          client.requestJson("GET", "/v1/ipc-error-minimal"),
        ).rejects.toMatchObject({ code: "IPC_ERROR", statusCode: 500 });
        await expect(
          client.requestJson("GET", "/v1/abi-error"),
        ).rejects.toBeInstanceOf(HostFailureError);
        const dupErr = await client
          .requestJson("GET", "/v1/dup-key-error")
          .catch((e: unknown) => e);
        expect(dupErr).not.toBeInstanceOf(HostFailureError);
        expect(dupErr).toBeInstanceOf(L1IpcError);
        expect(dupErr).toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });
        const over17kErr = await client
          .requestJson("GET", "/v1/oversized-error-17k")
          .catch((e: unknown) => e);
        expect(over17kErr).not.toBeInstanceOf(HostFailureError);
        expect(over17kErr).toBeInstanceOf(L1IpcError);
        expect(over17kErr).toMatchObject({
          code: "RESPONSE_TOO_LARGE",
          statusCode: 502,
        });
        await expect(
          client.requestJson("GET", "/v1/abrupt-close"),
        ).rejects.toThrow(/closed before completion|socket hang up|aborted/i);

        // Call every semantic method to verify route wiring
        await client.hostStatus();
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
        await client.noteSet({
          activityId: "a1",
          expectedVersion: 0,
          text: "hello",
          operationId: "op1",
        });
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
        await client.content.snapshot();
        await client.content.inspect({ target: { root: null, path: "/" } });
        await client.content.list({
          target: { root: null, path: "/" },
          after: null,
          limit: 10,
        });
        await expect(
          client.content.probe({ cids: ["bafy1"] }),
        ).resolves.toEqual({
          states: ["complete"],
          protectedUntil: "2030-01-01T01:00:00Z",
        });
        await expect(
          client.content.probe({ cids: ["bafy1", "bafy2"] }),
        ).rejects.toBeInstanceOf(HostProtocolError);
        await client.content.commit({ expectedHead: null, changes: [] });

        expect(seen.some((s) => s.url === "/v1/host/status")).toBe(true);
        expect(seen.some((s) => s.url === "/v1/content/commit")).toBe(true);
        expect(seen.some((s) => s.url === "/v1/trust/apply")).toBe(true);
      },
    );
  });

  it("covers uploadFile, uploadCar, downloadFile, downloadCar, and openEvents streaming paths", async () => {
    await withMockIpcServer(
      (req, res) => {
        const url = req.url ?? "";
        if (
          (url === "/v1/content/file" || url === "/v1/content/car") &&
          req.method === "POST"
        ) {
          const chunks: Buffer[] = [];
          req.on("data", (c: Buffer) => chunks.push(c));
          req.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            if (text === "fail400") {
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
            if (text === "badjson") {
              res.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
              res.end("{not-json");
              return;
            }
            res.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
            res.end(
              JSON.stringify({
                cid: "bafy-up",
                protectedUntil: "2026-12-21T00:00:00.000Z",
              }),
            );
          });
          return;
        }
        if (url.startsWith("/v1/content/file?") && req.method === "GET") {
          if (url.includes("badhdr")) {
            res.writeHead(200, { "Content-Type": MEDIA_TYPE_OCTET_STREAM });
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
          const isRange = typeof req.headers.range === "string";
          res.writeHead(isRange ? 206 : 200, {
            "Content-Type": MEDIA_TYPE_OCTET_STREAM,
            "Content-Length": "2",
            "IPAB-Root-CID": "bafyr",
            "IPAB-Node-CID": "bafyn",
            ETag: '"bafyn"',
            "Accept-Ranges": "bytes",
            ...(isRange ? { "Content-Range": "bytes 0-1/4" } : {}),
          });
          res.end("ok");
          return;
        }
        if (url.startsWith("/v1/content/car?") && req.method === "GET") {
          if (url.includes("badhdr")) {
            res.writeHead(200, { "Content-Type": MEDIA_TYPE_CAR_V1 });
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
            "IPAB-Root-CID": "bafyr",
            "IPAB-Node-CID": "bafyn",
          });
          res.end("car");
          return;
        }
        if (url.startsWith("/v1/events?")) {
          if (url.includes("slow")) {
            // Keep open until client aborts
            req.once("close", () => {
              if (!res.writableEnded) res.end();
            });
            return;
          }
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
        if (url === "/v1/host/shutdown") {
          res.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(JSON.stringify({ stopping: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (endpoint) => {
        const client = new L1IpcClient({ endpoint });

        const r1 = await client.uploadFile(
          Readable.from([Buffer.alloc(0), Buffer.from("hello")]),
        );
        expect(r1.cid).toBe("bafy-up");

        const r2 = await client.uploadCar(Buffer.from("car-bytes"));
        expect(r2.cid).toBe("bafy-up");

        await expect(
          client.uploadFile(Buffer.from("fail400")),
        ).rejects.toBeInstanceOf(HostFailureError);
        await expect(
          client.uploadFile(Buffer.from("badjson")),
        ).rejects.toThrow();

        const badSrc = new PassThrough();
        const upP = client.uploadFile(badSrc);
        badSrc.emit("error", new Error("stream fail"));
        await expect(upP).rejects.toThrow(/stream fail/);

        // downloadFile
        await expect(
          client.downloadFile({ target: { root: null, path: "/badhdr" } }),
        ).rejects.toBeInstanceOf(L1IpcError);
        await expect(
          client.downloadFile({ target: { root: null, path: "/err404" } }),
        ).rejects.toBeInstanceOf(HostFailureError);
        const dl200 = await client.downloadFile({
          target: { root: null, path: "/ok" },
        });
        expect(dl200.status).toBe(200);
        for await (const _ of dl200.stream) void _;
        const dl206 = await client.downloadFile({
          target: { root: null, path: "/ok" },
          range: { start: 0, end: 1 },
        });
        expect(dl206.status).toBe(206);
        expect(dl206.contentRange).toBe("bytes 0-1/4");
        for await (const _ of dl206.stream) void _;

        // downloadCar
        await expect(
          client.downloadCar({ target: { root: null, path: "/badhdr" } }),
        ).rejects.toBeInstanceOf(L1IpcError);
        await expect(
          client.downloadCar({ target: { root: null, path: "/err404" } }),
        ).rejects.toBeInstanceOf(HostFailureError);
        const car = await client.downloadCar({
          target: { root: null, path: "/ok" },
        });
        expect(car.rootCid).toBe("bafyr");
        for await (const _ of car.stream) void _;

        // openEvents
        const ab = new AbortController();
        ab.abort();
        await expect(
          client.openEvents({ topics: "*", sessions: "*", signal: ab.signal }),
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
        for await (const _ of ev.bytes) void _;
        ev.cancel();
        ev.cancel();

        // openEvents with signal abort after open + mixed string/array topics
        const evAbort = new AbortController();
        const ev2 = await client.openEvents({
          topics: "content.headChanged",
          sessions: ["*"],
          signal: evAbort.signal,
        });
        evAbort.abort();
        ev2.cancel();

        // L1IpcClient constructed with stateDir + signal passed to requestJson/upload/download
        const ac = new AbortController();
        const fakeStateDir = await mkdtemp(
          path.join(tmpdir(), "ipab-hc-statedir-"),
        );
        try {
          const byStateDir = new L1IpcClient({
            stateDir: fakeStateDir,
            endpointDeps: {
              platform: "linux",
              canonicalize: () => "/tmp/ipab-hc-state",
              geteuid: () => 1000,
              pathExists: () => false,
            },
          });
          expect(byStateDir.endpoint).toContain("-host.sock");
        } finally {
          await rm(fakeStateDir, { recursive: true, force: true });
        }
        await client.requestJson("POST", "/v1/host/shutdown", undefined, {
          signal: ac.signal,
        });
        await client.uploadFile(Buffer.from("ok"), { signal: ac.signal });
        const dlSig = await client.downloadFile({
          target: { root: null, path: "/ok" },
          signal: ac.signal,
        });
        for await (const _ of dlSig.stream) void _;
        // openEvents abort before response arrives
        const slowServerAbort = new AbortController();
        const slowPromise = client.openEvents({
          topics: "slow",
          sessions: "*",
          signal: slowServerAbort.signal,
        });
        slowServerAbort.abort();
        await expect(slowPromise).rejects.toMatchObject({
          code: "ABORTED",
          statusCode: 499,
        });

        // uploadFile with string chunk + large Readable stream to exercise backpressure drain
        const rStr = await client.uploadFile(
          Readable.from(["text-chunk", Buffer.alloc(256 * 1024, 0x78)]),
        );
        expect(rStr.cid).toBe("bafy-up");

        // uploadFile to dead socket exercises req error/close without response
        const deadEndpoint =
          process.platform === "win32"
            ? `\\\\.\\pipe\\ipab-hc-dead-${randomUUID()}`
            : path.join(tmpdir(), `ipab-hc-dead-${randomUUID()}.sock`);
        const deadClient = new L1IpcClient({
          endpoint: deadEndpoint,
        });
        await expect(deadClient.uploadFile(Buffer.from("x"))).rejects.toThrow();
        await expect(
          deadClient.downloadFile({ target: { root: null, path: "/x" } }),
        ).rejects.toThrow();
        await expect(
          deadClient.downloadCar({ target: { root: null, path: "/x" } }),
        ).rejects.toThrow();
        await expect(
          deadClient.openEvents({ topics: "*", sessions: "*" }),
        ).rejects.toThrow();
      },
    );
  });

  it("handles malformed error envelopes, oversized error bodies, early upload rejection, and non-null root downloads", async () => {
    await withMockIpcServer(
      (req, res) => {
        const url = req.url ?? "";
        if (url === "/v1/err/non-json") {
          res.writeHead(500, { "Content-Type": "text/plain" });
          res.end("not-json");
          return;
        }
        if (url === "/v1/err/array-json") {
          res.writeHead(503, { "Content-Type": MEDIA_TYPE_JSON });
          res.end("[]");
          return;
        }
        if (url === "/v1/err/custom") {
          res.writeHead(422, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(
            JSON.stringify({
              error: {
                code: "CUSTOM_ERR",
                message: "custom failure",
                details: { field: "name" },
              },
            }),
          );
          return;
        }
        if (url === "/v1/err/huge") {
          res.writeHead(500, { "Content-Type": MEDIA_TYPE_JSON });
          res.end("x".repeat(32 * 1024));
          return;
        }
        if (url === "/v1/err/truncated") {
          res.writeHead(200, {
            "Content-Type": MEDIA_TYPE_JSON,
            "Content-Length": "100",
          });
          res.write('{"partial":');
          res.socket?.destroy();
          return;
        }
        if (url === "/v1/ok/no-ct") {
          res.writeHead(200);
          res.end('{"ok":true}');
          return;
        }
        if (url === "/v1/content/file" && req.method === "POST") {
          // Immediately reject before reading the stream body
          res.writeHead(413, { "Content-Type": MEDIA_TYPE_JSON });
          res.end(
            JSON.stringify({
              error: { code: "TOO_BIG", message: "early reject" },
            }),
          );
          return;
        }
        if (url === "/v1/content/car" && req.method === "POST") {
          req.resume();
          req.on("end", () => {
            res.writeHead(200, { "Content-Type": MEDIA_TYPE_JSON });
            res.end(JSON.stringify({ cid: "bafycar", size: 5 }));
          });
          return;
        }
        if (url.startsWith("/v1/events?")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(": ok\n\n");
          return;
        }
        if (url.startsWith("/v1/content/file?") && req.method === "GET") {
          res.writeHead(200, {
            "Content-Type": MEDIA_TYPE_OCTET_STREAM,
            "Content-Length": "2",
            "Accept-Ranges": "bytes",
            "IPAB-Root-CID": "bafyr",
            "IPAB-Node-CID": "bafyn",
            ETag: '"bafyn"',
          });
          res.end("ok");
          return;
        }
        if (url.startsWith("/v1/content/car?") && req.method === "GET") {
          if (url.includes("badct")) {
            res.writeHead(200, {
              "IPAB-Root-CID": "bafyr",
              "IPAB-Node-CID": "bafyn",
            });
            res.end("ok");
            return;
          }
          res.writeHead(200, {
            "Content-Type": "application/vnd.ipld.car; version=1",
            "IPAB-Root-CID": "bafyr",
            "IPAB-Node-CID": "bafyn",
          });
          res.end("ok");
          return;
        }
        res.writeHead(404);
        res.end();
      },
      async (endpoint) => {
        const client = new L1IpcClient({ endpoint });

        await expect(
          client.requestJson("GET", "/v1/err/non-json"),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

        await expect(
          client.requestJson("GET", "/v1/err/array-json"),
        ).rejects.toMatchObject({ code: "IPC_ERROR", statusCode: 503 });

        await expect(
          client.requestJson("GET", "/v1/err/custom"),
        ).rejects.toMatchObject({
          code: "CUSTOM_ERR",
          statusCode: 422,
          details: { field: "name" },
        });

        await expect(
          client.requestJson("GET", "/v1/err/huge"),
        ).rejects.toMatchObject({
          code: "RESPONSE_TOO_LARGE",
          statusCode: 502,
        });

        await expect(
          client.requestJson("GET", "/v1/err/truncated"),
        ).rejects.toThrow();

        // Early server rejection while Readable stream is still open
        const slowStream = new PassThrough();
        slowStream.write("chunk1");
        await expect(client.uploadFile(slowStream)).rejects.toMatchObject({
          code: "TOO_BIG",
          statusCode: 413,
        });
        slowStream.destroy();

        // Non-null root on downloadFile and downloadCar
        const dlFile = await client.downloadFile({
          target: { root: "bafyroot1", path: "/a" },
        });
        for await (const _ of dlFile.stream) void _;
        const ac = new AbortController();
        const dlCar = await client.downloadCar({
          target: { root: "bafyroot1", path: "/a" },
          signal: ac.signal,
        });
        for await (const _ of dlCar.stream) void _;

        // Missing Content-Type on CAR response -> BAD_GATEWAY
        await expect(
          client.downloadCar({
            target: { root: "bafyroot1", path: "/badct" },
          }),
        ).rejects.toMatchObject({ code: "BAD_GATEWAY", statusCode: 502 });

        // Missing Content-Type on JSON response -> mediaTypeBase(undefined)
        expect(await client.requestJson("GET", "/v1/ok/no-ct")).toEqual({
          ok: true,
        });

        // Upload CAR via Readable yielding empty chunk + string chunk
        const strStream = Readable.from(["", "hello"]);
        const carReceipt = await client.uploadCar(strStream);
        expect(carReceipt).toMatchObject({ cid: "bafycar" });

        // Upload CAR via Readable that emits an error
        const errStream = new PassThrough();
        queueMicrotask(() => errStream.destroy(new Error("source-boom")));
        await expect(client.uploadCar(errStream)).rejects.toThrow(
          /source-boom/,
        );

        // openEvents with mixed array topics + string sessions
        const ev = await client.openEvents({
          topics: ["host"],
          sessions: "all",
        });
        for await (const _ of ev.bytes) void _;
      },
    );
  });
});

import { createServer, type RequestListener, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../src/daemon-client.js";
import { HostError } from "../src/host-error.js";

describe("DaemonClient stream and error branches", { tags: ["unit"] }, () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) =>
        server!.close(() => {
          resolve();
        }),
      );
      server = undefined;
    }
  });

  async function channelClient(handler: RequestListener) {
    server = createServer(handler);
    await new Promise<void>((resolve) =>
      server!.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Expected TCP address");
    return new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      endpoint: {
        port: address.port,
        token: "channel-token",
        pid: process.pid,
        url: `http://127.0.0.1:${address.port}`,
        stateDir: "/tmp/unused",
      },
    });
  }

  it("authenticates channel streams and decodes split UTF-8, malformed lines, and an unterminated final frame", async () => {
    const first = { text: "\u4e2d" };
    const last = { kind: "channel.close", reason: "finished" };
    const client = await channelClient((req, res) => {
      expect(req.url).toBe("/v1/runs/run%2Fone/channels/channel%20one/stream");
      expect(req.headers.authorization).toBe("Bearer channel-token");
      expect(req.headers.accept).toBe("application/x-ndjson");
      res.writeHead(200);
      const bytes = Buffer.from(`${JSON.stringify(first)}\n`);
      const split = bytes.indexOf(Buffer.from("\u4e2d")) + 1;
      res.write(bytes.subarray(0, split));
      setImmediate(() => {
        res.end(
          Buffer.concat([
            bytes.subarray(split),
            Buffer.from(` \nnot-json\n${JSON.stringify(last)}`),
          ]),
        );
      });
    });
    const onFrame = vi.fn();
    const onClose = vi.fn();
    const stream = await client.runs.channelStream("run/one", "channel one", {
      onFrame,
      onClose,
    });
    await stream.done;
    expect(onFrame.mock.calls).toEqual([[first], [last]]);
    expect(onClose).toHaveBeenCalledExactlyOnceWith();
    stream.close();
    stream.close();
  });

  it.each([
    {
      body: JSON.stringify({
        message: "Channel missing",
        code: "NOT_FOUND",
        exitCode: 1,
        phase: "execution",
      }),
      expected: { message: "Channel missing", code: "NOT_FOUND" },
    },
    {
      body: "unavailable",
      expected: {
        message: "Daemon request failed with HTTP 503.",
        code: "DAEMON_ERROR",
      },
    },
    {
      body: "",
      expected: {
        message: "Daemon request failed with HTTP 503.",
        code: "DAEMON_ERROR",
      },
    },
  ])(
    "rejects unsuccessful channel streams: $body",
    async ({ body, expected }) => {
      const client = await channelClient((_req, res) => {
        res.writeHead(503);
        res.end(body);
      });
      const onFrame = vi.fn();
      await expect(
        client.runs.channelStream("run", "channel", { onFrame }),
      ).rejects.toMatchObject(expected);
      expect(onFrame).not.toHaveBeenCalled();
    },
  );

  it("cancels a channel stream before headers and closes an established stream idempotently", async () => {
    const pending = new AbortController();
    const client = await channelClient((req, res) => {
      if (req.url?.includes("/pending/")) {
        pending.abort();
        return;
      }
      res.writeHead(200);
      res.flushHeaders();
    });
    const before = new AbortController();
    before.abort();
    await expect(
      client.runs.channelStream("pending", "channel", {
        signal: before.signal,
        onFrame: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: "CANCELLED", exitCode: 130 });
    await expect(
      client.runs.channelStream("pending", "channel", {
        signal: pending.signal,
        onFrame: vi.fn(),
      }),
    ).rejects.toMatchObject({ code: "CANCELLED", exitCode: 130 });

    for (const cancel of ["close", "abort"] as const) {
      const controller = new AbortController();
      const onClose = vi.fn();
      const stream = await client.runs.channelStream("running", "channel", {
        signal: controller.signal,
        onFrame: vi.fn(),
        onClose,
      });
      if (cancel === "close") {
        stream.close();
        stream.close();
      }
      controller.abort();
      await stream.done;
      expect(onClose).not.toHaveBeenCalled();
    }
  });

  it("reports connection failures before headers and notifies once on a disconnected stream", async () => {
    const client = await channelClient((_req, res) => {
      res.writeHead(200);
      res.flushHeaders();
      res.write('{"ready":true}\n');
      setImmediate(() => res.destroy());
    });
    const onClose = vi.fn();
    const stream = await client.runs.channelStream("run", "channel", {
      onFrame: vi.fn(),
      onClose,
    });
    await stream.done;
    expect(onClose).toHaveBeenCalledExactlyOnceWith();
    await new Promise<void>((resolve) =>
      server!.close(() => {
        resolve();
      }),
    );
    server = undefined;
    await expect(
      client.runs.channelStream("run", "channel", { onFrame: vi.fn() }),
    ).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
  });

  it("throws DAEMON_UNAVAILABLE when autoStart is false and no endpoint exists", async () => {
    const client = new DaemonClient({
      stateDir: "/nonexistent-ipab-state-dir-for-unit-test",
      autoStart: false,
    });
    await expect(client.resolveEndpoint()).rejects.toMatchObject({
      code: "DAEMON_UNAVAILABLE",
    });
    client.invalidateEndpoint();
  });

  it("handles customFetcher requestStream success, empty body, malformed headers, abort, and HTTP errors", async () => {
    const encoder = new TextEncoder();
    const okFetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("chunk-1-"));
            controller.enqueue(encoder.encode("chunk-2"));
            controller.close();
          },
        }),
        {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "x-ipab-cid": "bafkreitest",
            "x-ipab-kind": "raw",
            "x-ipab-size": "15",
            "x-ipab-path": "%E0%A4%A",
            "x-ipab-swarm": "%E0%A4%A",
          },
        },
      ),
    );
    const client = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      endpoint: {
        port: 12345,
        token: "tok",
        pid: 1,
        url: "http://127.0.0.1:12345",
        stateDir: "/tmp/unused",
      },
      fetch: okFetcher,
    });

    const controller = new AbortController();
    const res = await client.requestStream(
      "/v1/swarms/fs/cat",
      { target: "a.txt" },
      { signal: controller.signal },
    );
    expect(res.cid).toBe("bafkreitest");
    expect(res.kind).toBe("raw");
    expect(res.size).toBe(15);
    expect(res.path).toBe("%E0%A4%A");
    expect(res.swarm).toBe("%E0%A4%A");
    const chunks: Uint8Array[] = [];
    for await (const chunk of res.stream) {
      chunks.push(chunk);
    }
    expect(Buffer.concat(chunks).toString("utf8")).toBe("chunk-1-chunk-2");
    res.abort();

    // Empty body response
    okFetcher.mockResolvedValueOnce(new Response(null, { status: 200 }));
    const emptyRes = await client.requestStream("/v1/swarms/fs/cat");
    expect(emptyRes.cid).toBe("");
    expect(emptyRes.kind).toBe("other");
    expect(emptyRes.size).toBe(0);
    expect(emptyRes.swarm).toBeNull();
    const emptyChunks: Uint8Array[] = [];
    for await (const chunk of emptyRes.stream) {
      emptyChunks.push(chunk);
    }
    expect(emptyChunks).toEqual([]);

    // Non-OK JSON error response
    okFetcher.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          message: "Path missing",
          exitCode: 1,
          code: "PATH_NOT_FOUND",
          phase: "state",
        }),
        { status: 404, headers: { "content-type": "application/json" } },
      ),
    );
    await expect(
      client.requestStream("/v1/swarms/fs/cat", { target: "missing" }),
    ).rejects.toMatchObject({
      code: "PATH_NOT_FOUND",
      message: "Path missing",
    });

    // Non-OK plain text error fallback
    okFetcher.mockResolvedValueOnce(
      new Response("internal failure", { status: 500 }),
    );
    await expect(
      client.requestStream("/v1/swarms/fs/cat", { target: "boom" }),
    ).rejects.toBeInstanceOf(HostError);
  });

  it("handles loopback HTTP requestStream success, pre-aborted signal, and HTTP 404 error", async () => {
    server = createServer((req, res) => {
      if (req.url === "/v1/swarms/fs/cat-ok") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "x-ipab-cid": "bafkreiloopback",
          "x-ipab-kind": "file",
          "x-ipab-size": "5",
          "x-ipab-path": encodeURIComponent("runs/r1/output/a.txt"),
          "x-ipab-swarm": encodeURIComponent("local"),
        });
        res.end("hello");
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          message: "Not found",
          code: "NOT_FOUND",
          exitCode: 1,
        }),
      );
    });
    await new Promise<void>((resolve) =>
      server!.listen(0, "127.0.0.1", () => {
        resolve();
      }),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP addr");

    const client = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      endpoint: {
        port: addr.port,
        token: "tok",
        pid: 1,
        url: `http://127.0.0.1:${addr.port}`,
        stateDir: "/tmp/unused",
      },
    });

    // Pre-aborted signal with Error reason and non-Error reason
    const abortedErr = new AbortController();
    abortedErr.abort(new Error("custom abort"));
    await expect(
      client.requestStream("/v1/swarms/fs/cat-ok", undefined, {
        signal: abortedErr.signal,
      }),
    ).rejects.toThrow("custom abort");

    const abortedPlain = new AbortController();
    abortedPlain.abort("string-reason");
    await expect(
      client.requestStream("/v1/swarms/fs/cat-ok", undefined, {
        signal: abortedPlain.signal,
      }),
    ).rejects.toMatchObject({ code: "CANCELLED" });

    // Successful loopback stream
    const ok = await client.requestStream("/v1/swarms/fs/cat-ok", {
      target: "a.txt",
    });
    expect(ok.cid).toBe("bafkreiloopback");
    expect(ok.path).toBe("runs/r1/output/a.txt");
    expect(ok.swarm).toBe("local");
    const bufs: Uint8Array[] = [];
    for await (const chunk of ok.stream) bufs.push(chunk);
    expect(Buffer.concat(bufs).toString("utf8")).toBe("hello");
    ok.abort();

    // Error loopback response
    await expect(
      client.requestStream("/v1/swarms/fs/cat-404", { target: "missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // sessions.list with includeArchived: true (daemon-client L1486)
    const fetchList = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], nextBefore: null }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const listClient = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      endpoint: {
        port: addr.port,
        token: "tok",
        pid: 1,
        url: `http://127.0.0.1:${addr.port}`,
        stateDir: "/tmp/unused",
      },
      fetch: fetchList,
    });
    await listClient.sessions.list({ includeArchived: true, all: true });
    expect(String(fetchList.mock.calls[0]?.[0])).toContain(
      "includeArchived=true",
    );

    // Non-OK empty body fallback (daemon-client L478)
    fetchList.mockResolvedValueOnce(new Response("", { status: 502 }));
    await expect(
      listClient.requestStream("/v1/swarms/fs/cat", { target: "empty-err" }),
    ).rejects.toThrow(/HTTP 502/);
  });

  it("enforces NDJSON line size caps and rejects abruptly closed NDJSON responses without hanging", async () => {
    const client = await channelClient((req, res) => {
      if (req.url === "/v1/oversized-ndjson") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`{"type":"diagnostic","text":"${"x".repeat(256)}"}`);
        res.end();
        return;
      }
      if (req.url === "/v1/abrupt-ndjson") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.flushHeaders();
        res.write('{"type":"diagnostic","text":"partial"}\n');
        setImmediate(() => {
          res.socket?.destroy();
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.flushHeaders();
      res.write(`${"a".repeat(256)}`);
    });
    const boundedClient = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      maxNdjsonLineBytes: 128,
      endpoint: await client.resolveEndpoint(),
    });

    await expect(
      boundedClient.request("GET", "/v1/oversized-ndjson", undefined, {
        ndjson: true,
      }),
    ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

    await expect(
      boundedClient.request("GET", "/v1/abrupt-ndjson", undefined, {
        ndjson: true,
      }),
    ).rejects.toBeInstanceOf(Error);

    const onClose = vi.fn();
    const stream = await boundedClient.runs.channelStream("r1", "c1", {
      onFrame: vi.fn(),
      onClose,
    });
    await stream.done;
    expect(onClose).toHaveBeenCalledExactlyOnceWith();
  });

  it("handles invalid maxNdjsonLineBytes fallback, missing content-type on custom fetch, requestStream abort reasons, oversized newline frames, and force shutdown", async () => {
    const receivedBodies: unknown[] = [];
    const client = await channelClient((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/v1/daemon/shutdown") {
          receivedBodies.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")),
          );
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (req.url === "/v1/hang-stream") {
          // Intentionally keep open so client abort triggers onAbort
          return;
        }
        if (req.url === "/v1/empty-text-fail") {
          res.writeHead(500, { "content-type": "text/plain" });
          res.end("not-json");
          return;
        }
        if (req.url?.includes("/channels/oversized-nl/stream")) {
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          res.write(`${"b".repeat(200)}\n`);
          res.end();
          return;
        }
        res.writeHead(200);
        res.end("{}");
      });
    });

    const endpoint = await client.resolveEndpoint();

    // NaN maxNdjsonLineBytes falls back to default, and custom fetch without content-type header parses JSON
    const customFetchClient = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      maxNdjsonLineBytes: Number.NaN,
      endpoint,
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: 1 }), { status: 200 }),
        ),
    });
    await expect(
      customFetchClient.request<{ ok: number }>("GET", "/v1/ping"),
    ).resolves.toEqual({ ok: 1 });

    // Non-JSON error text on custom fetch
    const customErrClient = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      endpoint,
      fetch: () => Promise.resolve(new Response("   ", { status: 503 })),
    });
    await expect(
      customErrClient.request("GET", "/v1/fail"),
    ).rejects.toMatchObject({ code: "DAEMON_ERROR" });

    // requestStream abort with Error reason vs non-Error string reason
    const errAbort = new AbortController();
    const onAbortSpy = vi.fn();
    const streamClient = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      endpoint,
      onAbortRequest: onAbortSpy,
    });
    const p1 = streamClient.requestStream("/v1/hang-stream", undefined, {
      signal: errAbort.signal,
    });
    setTimeout(() => {
      errAbort.abort(new Error("custom-abort-err"));
    }, 20);
    await expect(p1).rejects.toThrow("custom-abort-err");

    const strAbort = new AbortController();
    const p2 = streamClient.requestStream("/v1/hang-stream", undefined, {
      signal: strAbort.signal,
    });
    setTimeout(() => {
      strAbort.abort("non-error-reason");
    }, 20);
    await expect(p2).rejects.toMatchObject({ code: "CANCELLED" });
    expect(onAbortSpy).toHaveBeenCalledTimes(2);

    // channelStream line exceeding maxNdjsonLineBytes with newline delimiter
    const cappedClient = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      maxNdjsonLineBytes: 64,
      endpoint,
    });
    const onClose = vi.fn();
    const ch = await cappedClient.runs.channelStream("r1", "oversized-nl", {
      onFrame: vi.fn(),
      onClose,
    });
    await ch.done;
    expect(onClose).toHaveBeenCalledExactlyOnceWith();

    // daemon.shutdown with force: true and default {}
    await client.daemon.shutdown({ force: true });
    // Re-seed cached endpoint via fresh client to exercise non-force branch
    const client2 = new DaemonClient({
      stateDir: "/tmp/unused",
      autoStart: false,
      endpoint,
    });
    await client2.daemon.shutdown();
    expect(receivedBodies).toEqual([{ force: true }, {}]);
  });
});

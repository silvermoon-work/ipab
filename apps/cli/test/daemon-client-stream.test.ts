import { createServer, type Server } from "node:http";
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
  });
});

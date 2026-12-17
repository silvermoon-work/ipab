import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { PassThrough } from "node:stream";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DAEMON_RESTARTED_RETRYABLE_CODE,
  McpStdioProxy,
  isIdempotentMcpMessage,
  parseSsePayloads,
  runMcpStdioBridge,
  runMcpStdioProxy,
} from "../src/mcp-bridge.js";
import { HostError } from "../src/host-error.js";
import {
  daemonClientEndpoint,
  type DaemonClientEndpointInfo,
} from "../src/daemon.js";
import { startHarness, type Harness } from "./daemon-mcp-harness.js";

let upstream: FakeUpstream | undefined;
let harness: Harness | undefined;

afterEach(async () => {
  await upstream?.stop();
  upstream = undefined;
  await harness?.close();
  harness = undefined;
});

interface RecordedRequest {
  readonly method: string;
  readonly sessionId: string | undefined;
  readonly authorization: string | undefined;
  readonly body: string;
}

/**
 * A controllable Daemon `/mcp` endpoint: lets tests script 404/401 responses,
 * dropped connections and session rotation to exercise proxy reconnect logic.
 */
class FakeUpstream {
  readonly requests: RecordedRequest[] = [];
  /** Session ids handed out, in order. */
  readonly issuedSessions: string[] = [];
  /** Tool calls that reached the "Daemon". */
  readonly toolCalls: string[] = [];
  mode:
    | "normal"
    | "session-expired"
    | "unauthorized"
    | "drop-write"
    | "payload-too-large" = "normal";
  private server: Server | undefined;
  port = 0;
  private counter = 0;

  async start(): Promise<this> {
    const server = createServer((request, response) => {
      void this.handle(request, response);
    });
    this.server = server;
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    this.port = (server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>((done) =>
      server.close(() => {
        done();
      }),
    );
  }

  endpoint(): DaemonClientEndpointInfo {
    return {
      pid: process.pid,
      port: this.port,
      token: "upstream-token",
      url: `http://127.0.0.1:${this.port}`,
      stateDir: process.cwd(),
    };
  }

  private async handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const sessionHeader = request.headers["mcp-session-id"];
    this.requests.push({
      method: request.method ?? "GET",
      sessionId: typeof sessionHeader === "string" ? sessionHeader : undefined,
      authorization: request.headers.authorization,
      body,
    });

    if (request.method === "DELETE") {
      response.writeHead(202).end();
      return;
    }

    let message: { id?: unknown; method?: unknown; params?: unknown } = {};
    try {
      message = JSON.parse(body) as typeof message;
    } catch {
      response.writeHead(400).end();
      return;
    }
    const method = typeof message.method === "string" ? message.method : "";

    if (method === "initialize") {
      this.counter += 1;
      const sessionId = `session-${this.counter}`;
      this.issuedSessions.push(sessionId);
      response
        .writeHead(200, {
          "content-type": "application/json",
          "mcp-session-id": sessionId,
        })
        .end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "fake-upstream", version: "0" },
            },
          }),
        );
      return;
    }

    if (method === "notifications/initialized") {
      response.writeHead(202).end();
      return;
    }

    // Session validation for everything after the handshake.
    const provided =
      typeof sessionHeader === "string" ? sessionHeader : undefined;
    if (this.mode === "session-expired" || !provided) {
      // Model a single stale-session rejection, then recover as a restarted
      // daemon would for the freshly negotiated session.
      this.mode = "normal";
      response.writeHead(404).end();
      return;
    }
    if (this.mode === "unauthorized") {
      response.writeHead(401).end();
      return;
    }

    if (this.mode === "payload-too-large") {
      // The real daemon replies 413 with a JSON-RPC error body carrying
      // `id: null`, so the proxy must bind it back to the requesting id.
      response.writeHead(413, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          error: { code: -32700, message: "Maximum size exceeded." },
          id: null,
        }),
      );
      return;
    }

    if (method === "tools/list") {
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: [{ name: "swarm_list", inputSchema: { type: "object" } }],
          },
        }),
      );
      return;
    }

    if (method === "tools/call") {
      const params = (message.params ?? {}) as { name?: string };
      const toolName = params.name ?? "";
      if (toolName === "session_open" && this.mode === "drop-write") {
        this.mode = "normal";
        request.socket.destroy();
        return;
      }
      this.toolCalls.push(toolName);
      response.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            content: [{ type: "text", text: `${toolName} done` }],
            structuredContent: { tool: toolName },
          },
        }),
      );
      return;
    }

    response.writeHead(202).end();
  }
}

/** Collect newline-delimited JSON-RPC frames written by the proxy. */
function collectFrames(stream: PassThrough): Record<string, unknown>[] {
  const frames: Record<string, unknown>[] = [];
  let buffer = "";
  stream.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index === -1) break;
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      frames.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  return frames;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("Timed out waiting for proxy condition.");
}

function proxyFor(options: {
  readonly endpoint?: DaemonClientEndpointInfo;
  readonly stateDir?: string;
  readonly resolveEndpoint?: () => Promise<DaemonClientEndpointInfo>;
}): {
  proxy: McpStdioProxy;
  stdin: PassThrough;
  stdout: PassThrough;
  frames: Record<string, unknown>[];
} {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const frames = collectFrames(stdout);
  const created = new McpStdioProxy({
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
    ...(options.stateDir ? { stateDir: options.stateDir } : {}),
    ...(options.resolveEndpoint
      ? { resolveEndpoint: options.resolveEndpoint }
      : {}),
    env: { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE },
    stdin,
    stdout,
    stderr,
    registerSignals: false,
    shutdownTimeoutMs: 200,
  });
  void created.run();
  return { proxy: created, stdin, stdout, frames };
}

function initializeLine(id = 1): string {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "proxy-test", version: "0" },
    },
  })}\n`;
}

const initializedLine = `${JSON.stringify({
  jsonrpc: "2.0",
  method: "notifications/initialized",
})}\n`;

function toolsListLine(id = 2): string {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/list",
    params: {},
  })}\n`;
}

function callLine(id: number, name: string): string {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: {} },
  })}\n`;
}

describe(
  "TC-40: cold start and credential discovery",
  { tags: ["unit"] },
  () => {
    it("discovers the protected endpoint, forwards the Bearer token and reuses Mcp-Session-Id", async () => {
      harness = await startHarness();
      const endpoint = await daemonClientEndpoint(harness.stateDir);
      expect(endpoint).not.toBeNull();

      const {
        proxy: current,
        stdin,
        frames,
      } = proxyFor({
        stateDir: harness.stateDir,
      });
      stdin.write(initializeLine());
      stdin.write(initializedLine);
      stdin.write(toolsListLine());

      await waitFor(() => frames.some((frame) => frame.id === 2));
      await waitFor(() => current.getSessionId() !== undefined);

      const toolsResult = frames.find((frame) => frame.id === 2) as {
        result: { tools: Array<{ name?: string }> };
      };
      expect(toolsResult.result.tools.length).toBeGreaterThan(30);
      expect(current.getSessionId()).toBeTypeOf("string");
    });
  },
);

describe(
  "TC-41: transparent reconnect after daemon restart",
  { tags: ["unit"] },
  () => {
    it(
      "re-discovers the endpoint, replays initialize and retries one idempotent request",
      { timeout: 20_000 },
      async () => {
        upstream = await new FakeUpstream().start();
        const { stdin, frames } = proxyFor({
          resolveEndpoint: () => Promise.resolve(upstream!.endpoint()),
        });

        stdin.write(initializeLine());
        stdin.write(initializedLine);
        await waitFor(() => frames.some((frame) => frame.id === 1));
        expect(upstream.issuedSessions).toHaveLength(1);

        // The Daemon "restarts": the old MCP session id is no longer valid.
        upstream.mode = "session-expired";
        stdin.write(toolsListLine(2));

        await waitFor(() => frames.some((frame) => frame.id === 2));
        const retried = frames.find((frame) => frame.id === 2) as {
          result?: { tools?: unknown[] };
          error?: unknown;
        };
        expect(retried.error).toBeUndefined();
        expect(retried.result?.tools?.length).toBeGreaterThan(0);
        // A fresh MCP session was negotiated during the reconnect.
        expect(upstream.issuedSessions.length).toBeGreaterThanOrEqual(2);
      },
    );
  },
);

describe(
  "TC-42: non-idempotent writes are never silently retried",
  { tags: ["unit"] },
  () => {
    it(
      "returns DAEMON_RESTARTED_RETRYABLE instead of replaying the write",
      { timeout: 20_000 },
      async () => {
        upstream = await new FakeUpstream().start();
        const { stdin, frames } = proxyFor({
          resolveEndpoint: () => Promise.resolve(upstream!.endpoint()),
        });

        stdin.write(initializeLine());
        stdin.write(initializedLine);
        await waitFor(() => frames.some((frame) => frame.id === 1));

        upstream.mode = "drop-write";
        stdin.write(callLine(3, "session_open"));

        await waitFor(() => frames.some((frame) => frame.id === 3));
        const payload = frames.find((frame) => frame.id === 3) as {
          result?: {
            isError?: boolean;
            structuredContent?: { code?: string; retried?: boolean };
          };
        };
        expect(payload.result?.isError).toBe(true);
        expect(payload.result?.structuredContent?.code).toBe(
          DAEMON_RESTARTED_RETRYABLE_CODE,
        );
        expect(payload.result?.structuredContent?.retried).toBe(false);
        // The write reached the Daemon at most once and was not replayed.
        expect(
          upstream.toolCalls.filter((name) => name === "session_open").length,
        ).toBeLessThanOrEqual(1);
      },
    );

    it(
      "transparently reconnects and runs a non-idempotent write once when the old Daemon port refuses TCP connect (ECONNREFUSED)",
      { timeout: 20_000 },
      async () => {
        const firstUpstream = await new FakeUpstream().start();
        const secondUpstream = await new FakeUpstream().start();
        let activeUpstream = firstUpstream;
        const { stdin, frames } = proxyFor({
          resolveEndpoint: () => Promise.resolve(activeUpstream.endpoint()),
        });

        try {
          stdin.write(initializeLine());
          stdin.write(initializedLine);
          await waitFor(
            () =>
              frames.some((frame) => frame.id === 1) &&
              firstUpstream.requests.length >= 2,
          );

          // Simulate `ipab daemon restart`: old port stops listening before
          // the next non-idempotent tool call is sent.
          await firstUpstream.stop();
          activeUpstream = secondUpstream;

          stdin.write(callLine(4, "session_exec"));
          await waitFor(() => frames.some((frame) => frame.id === 4));

          const payload = frames.find((frame) => frame.id === 4) as {
            result?: {
              isError?: boolean;
              structuredContent?: { ok?: boolean; tool?: string };
            };
          };
          expect(payload.result?.isError).not.toBe(true);
          expect(payload.result?.structuredContent).toEqual({
            tool: "session_exec",
          });
          expect(
            secondUpstream.toolCalls.filter((name) => name === "session_exec")
              .length,
          ).toBe(1);
        } finally {
          await firstUpstream.stop();
          await secondUpstream.stop();
        }
      },
    );
  },
);

describe(
  "TC-43: stdin close sends DELETE /mcp and exits",
  { tags: ["unit"] },
  () => {
    it("notifies the daemon that the viewport disconnected before resolving", async () => {
      upstream = await new FakeUpstream().start();
      const {
        proxy: current,
        stdin,
        frames,
      } = proxyFor({
        resolveEndpoint: () => Promise.resolve(upstream!.endpoint()),
      });

      stdin.write(initializeLine());
      stdin.write(initializedLine);
      await waitFor(() => current.getSessionId() !== undefined);
      const sessionId = current.getSessionId();
      expect(sessionId).toBeTypeOf("string");

      stdin.end();
      await waitFor(() =>
        upstream!.requests.some((request) => request.method === "DELETE"),
      );
      const deleted = upstream.requests.find(
        (request) => request.method === "DELETE",
      );
      expect(deleted?.sessionId).toBe(sessionId);
      await waitFor(() => frames.length > 0);
    });

    it("closes a session viewport so the daemon marks it detached", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      const endpoint = await daemonClientEndpoint(harness.stateDir);
      const { stdin } = proxyFor({ endpoint: endpoint! });

      stdin.write(initializeLine());
      stdin.write(initializedLine);
      await new Promise((done) => setTimeout(done, 300));
      stdin.end();
      await new Promise((done) => setTimeout(done, 200));
      // The proxy exited cleanly; a later daemon viewport query sees no session.
      expect(harness.registry.listSessions()).toHaveLength(0);
    });
  },
);

describe(
  "TC-41/TC-43: proxy error-binding and shutdown robustness",
  { tags: ["unit"] },
  () => {
    it(
      "binds a daemon error body carrying id:null to the requesting id",
      { timeout: 20_000 },
      async () => {
        upstream = await new FakeUpstream().start();
        const { stdin, frames } = proxyFor({
          resolveEndpoint: () => Promise.resolve(upstream!.endpoint()),
        });

        stdin.write(initializeLine());
        stdin.write(initializedLine);
        await waitFor(() => frames.some((frame) => frame.id === 1));

        upstream.mode = "payload-too-large";
        stdin.write(toolsListLine(9));

        await waitFor(() => frames.some((frame) => frame.id === 9));
        const bound = frames.find((frame) => frame.id === 9) as {
          error?: { data?: { code?: string } };
        };
        expect(bound).toBeDefined();
        expect(bound.error?.data?.code).toBe("UPSTREAM_HTTP_ERROR");
      },
    );

    it("resolves run() even when the shutdown cleanup hook throws", async () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.resume();
      stderr.resume();

      const proxy = new McpStdioProxy({
        resolveEndpoint: () =>
          Promise.resolve({
            pid: process.pid,
            port: 1,
            token: "t",
            url: "http://127.0.0.1:1",
            stateDir: process.cwd(),
          }),
        fetch: () => Promise.resolve(new Response("", { status: 202 })),
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        onShutdown: () => {
          throw new Error("cleanup failed");
        },
      });
      const running = proxy.run();
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
      );
      await new Promise((done) => setTimeout(done, 50));
      stdin.end();

      const settled = await Promise.race([
        running.then(() => "resolved"),
        new Promise((done) =>
          setTimeout(() => {
            done("pending");
          }, 1_000),
        ),
      ]);
      expect(settled).toBe("resolved");
    });
  },
);

describe("proxy helpers", { tags: ["unit"] }, () => {
  it("classifies idempotent versus non-idempotent MCP messages", () => {
    expect(isIdempotentMcpMessage(null)).toBe(false);
    expect(isIdempotentMcpMessage("ping")).toBe(false);
    expect(isIdempotentMcpMessage([])).toBe(false);
    expect(isIdempotentMcpMessage({})).toBe(false);
    expect(isIdempotentMcpMessage({ method: 123 })).toBe(false);
    expect(
      isIdempotentMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ).toBe(true);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "fs_stat" },
      }),
    ).toBe(true);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "session_open" },
      }),
    ).toBe(false);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "session_list", arguments: { includeArchived: true } },
      }),
    ).toBe(true);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "session_kill", arguments: { sessionId: "s1" } },
      }),
    ).toBe(false);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "fs_pin" },
      }),
    ).toBe(false);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: "invalid",
      }),
    ).toBe(false);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: 99 },
      }),
    ).toBe(false);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "unknown_tool" },
      }),
    ).toBe(false);
    expect(
      isIdempotentMcpMessage({ jsonrpc: "2.0", method: "notifications/x" }),
    ).toBe(false);
  });

  it("parses SSE payloads including multi-line data, CRLF, and skips control frames", () => {
    const body = [
      "event: message",
      'data: {"jsonrpc":"2.0","id":1,"result":{}}',
      "",
      ": keep-alive",
      "",
      'data:{"jsonrpc":"2.0","id":2,"result":"no-space"}',
      "",
      "data:    ",
      "",
      "data: not-valid-json",
      "",
      "data: [1,2]",
      "",
    ].join("\r\n");
    expect(parseSsePayloads(body)).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: 2, result: "no-space" },
      1,
      2,
    ]);
    expect(parseSsePayloads("")).toEqual([]);
  });
});

function stubEndpoint(port = 1, token = "t"): DaemonClientEndpointInfo {
  return {
    pid: process.pid,
    port,
    token,
    url: `http://127.0.0.1:${port}`,
    stateDir: process.cwd(),
  };
}

function parseInitBody(init?: RequestInit): {
  id?: unknown;
  method?: string;
} {
  const raw = typeof init?.body === "string" ? init.body : "{}";
  return JSON.parse(raw) as { id?: unknown; method?: string };
}

describe(
  "McpStdioProxy configuration, framing and lifecycle",
  { tags: ["unit"] },
  () => {
    it("throws VALIDATION_ERROR when constructed without stateDir, endpoint or resolveEndpoint", () => {
      expect(() => new McpStdioProxy({ registerSignals: false })).toThrowError(
        HostError,
      );
      try {
        new McpStdioProxy({ registerSignals: false });
      } catch (cause) {
        expect(cause).toBeInstanceOf(HostError);
        expect((cause as HostError).code).toBe("VALIDATION_ERROR");
      }
    });

    it("supports runMcpStdioProxy and runMcpStdioBridge entrypoints including signal registration cleanup", async () => {
      const methods: string[] = [];
      const makeFetch = (): typeof fetch => (_input, init) => {
        methods.push(init?.method ?? "GET");
        if (init?.method === "DELETE") {
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "sess-entry",
            },
          }),
        );
      };

      const stdin1 = new PassThrough();
      const stdout1 = new PassThrough();
      const stderr1 = new PassThrough();
      const frames1 = collectFrames(stdout1);
      const run1 = runMcpStdioProxy({
        endpoint: stubEndpoint(),
        fetch: makeFetch(),
        stdin: stdin1,
        stdout: stdout1,
        stderr: stderr1,
        registerSignals: true,
        shutdownTimeoutMs: 100,
      });
      stdin1.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
      );
      await waitFor(() => frames1.some((f) => f.id === 1));
      stdin1.end();
      await run1;

      const stdin2 = new PassThrough();
      const stdout2 = new PassThrough();
      const stderr2 = new PassThrough();
      const frames2 = collectFrames(stdout2);
      const run2 = runMcpStdioBridge({
        endpoint: stubEndpoint(),
        fetch: makeFetch(),
        stdin: stdin2,
        stdout: stdout2,
        stderr: stderr2,
        registerSignals: false,
        shutdownTimeoutMs: 100,
      });
      stdin2.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
      );
      await waitFor(() => frames2.some((f) => f.id === 1));
      stdin2.end();
      await run2;

      expect(methods).toContain("DELETE");
    });

    it("handles string chunks, CRLF, trailing line on EOF, batches, invalid JSON and non-records", async () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);

      const proxy = new McpStdioProxy({
        endpoint: stubEndpoint(),
        fetch: (_input, init) => {
          const parsed = parseInitBody(init);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id ?? null,
                result: { ok: true },
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 200,
      });
      const running = proxy.run();

      // Emit a raw string chunk directly to cover typeof chunk === "string"
      stdin.emit("data", "\r\n   \r\nnot-json\r\n123\r\n");
      // Batch containing valid records and non-record entries
      stdin.write(
        `${JSON.stringify([
          { jsonrpc: "2.0", id: 10, method: "ping" },
          "ignored-primitive",
          { jsonrpc: "2.0", id: 11, method: "ping" },
        ])}\n`,
      );
      // Trailing line without newline, flushed on stdin end
      stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 12, method: "ping" }));
      stdin.end();
      await running;

      expect(
        frames.some(
          (f) =>
            f.id === null &&
            (f.error as { code?: number } | undefined)?.code === -32700,
        ),
      ).toBe(true);
      expect(frames.some((f) => f.id === 10)).toBe(true);
      expect(frames.some((f) => f.id === 11)).toBe(true);
      expect(frames.some((f) => f.id === 12)).toBe(true);
    });

    it("is idempotent on repeated shutdown(), respects immediate shutdown, grace timeout and swallows DELETE errors", async () => {
      const diagnostics: string[] = [];
      let releaseSlowRequest: (() => void) | undefined;

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.resume();
      stderr.resume();

      let deleteCalls = 0;
      const proxy = new McpStdioProxy({
        endpoint: stubEndpoint(),
        fetch: (_input, init) => {
          if (init?.method === "DELETE") {
            deleteCalls += 1;
            return Promise.reject(new Error("delete network error"));
          }
          const body = parseInitBody(init);
          if (body.method === "initialize") {
            return Promise.resolve(
              new Response(
                JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": "sess-shutdown",
                  },
                },
              ),
            );
          }
          return new Promise<Response>((resolve) => {
            releaseSlowRequest = () => {
              resolve(
                new Response(
                  JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                ),
              );
            };
          });
        },
        stdin,
        stdout,
        stderr,
        onDiagnostic: (text) => diagnostics.push(text),
        registerSignals: false,
        shutdownTimeoutMs: 40,
      });

      const running = proxy.run();
      stdin.write(initializeLine(1));
      await waitFor(() => proxy.getSessionId() === "sess-shutdown");

      // Start an in-flight request that will outlive shutdownTimeoutMs
      stdin.write(toolsListLine(2));
      await waitFor(() => releaseSlowRequest !== undefined);

      // End stdout before shutdown completes to exercise writeStdoutMessage guard
      stdout.end();

      await Promise.all([proxy.shutdown(false), proxy.shutdown(false)]);
      await running;
      expect(deleteCalls).toBe(1);
      expect(proxy.getSessionId()).toBeUndefined();

      // Release hung request so no dangling promises remain
      releaseSlowRequest?.();
      expect(diagnostics).toEqual([]);
    });

    it("supports immediate shutdown(true) without waiting for in-flight requests", async () => {
      let sawRequest = false;
      let release: (() => void) | undefined;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdout.resume();
      stderr.resume();

      const proxy = new McpStdioProxy({
        endpoint: stubEndpoint(),
        fetch: () => {
          sawRequest = true;
          return new Promise<Response>((resolve) => {
            release = () => {
              resolve(new Response(null, { status: 204 }));
            };
          });
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 5_000,
      });

      const running = proxy.run();
      stdin.write(toolsListLine(1));
      await waitFor(() => sawRequest);

      const started = Date.now();
      await proxy.shutdown(true);
      await running;
      expect(Date.now() - started).toBeLessThan(500);
      release?.();
    });
  },
);

describe("McpStdioProxy upstream response handling", { tags: ["unit"] }, () => {
  it("handles SSE responses, notification-only SSE streams, JSON arrays, 204, non-JSON and empty errors", async () => {
    const responses: Response[] = [
      // 1. 204 No Content
      new Response(null, { status: 204 }),
      // 2. SSE containing the response for id=2
      new Response(
        'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"jsonrpc":"2.0","id":2,"result":{"ok":true}}\n\n',
        {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "mcp-session-id": "sess-sse",
          },
        },
      ),
      // 3. SSE with only notifications (missing answer for id=3) -> UPSTREAM_HTTP_ERROR
      new Response(
        'data: {"jsonrpc":"2.0","method":"notifications/ping"}\n\n',
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      ),
      // 4. JSON array response for id=4
      new Response(
        JSON.stringify([{ jsonrpc: "2.0", id: 4, result: { arr: true } }]),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
      // 5. Non-JSON 500 error body for id=5 -> UPSTREAM_HTTP_ERROR
      new Response("Internal Server Error", {
        status: 500,
        headers: { "content-type": "text/plain" },
      }),
      // 6. Empty 502 error body for id=6 -> UPSTREAM_HTTP_ERROR
      new Response("", { status: 502 }),
      // 7. Empty 500 for notification (no id) -> silent
      new Response("", { status: 500 }),
      // 8. DELETE on shutdown
      new Response("", { status: 202 }),
    ];

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const frames = collectFrames(stdout);

    const proxy = new McpStdioProxy({
      endpoint: stubEndpoint(),
      fetch: () => {
        const next = responses.shift();
        return Promise.resolve(next ?? new Response("", { status: 202 }));
      },
      stdin,
      stdout,
      stderr,
      registerSignals: false,
      shutdownTimeoutMs: 100,
    });
    const running = proxy.run();

    // Send sequentially so response queue aligns deterministically
    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`,
    );
    await waitFor(() => responses.length === 7);

    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`,
    );
    await waitFor(() => frames.some((f) => f.id === 2));

    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "ping" })}\n`,
    );
    await waitFor(() => frames.some((f) => f.id === 3));

    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "ping" })}\n`,
    );
    await waitFor(() => frames.some((f) => f.id === 4));

    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "ping" })}\n`,
    );
    await waitFor(() => frames.some((f) => f.id === 5));

    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "ping" })}\n`,
    );
    await waitFor(() => frames.some((f) => f.id === 6));

    stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/test" })}\n`,
    );
    await waitFor(() => responses.length === 1);

    stdin.end();
    await running;

    expect(frames.some((f) => f.id === 1)).toBe(false);
    expect(
      (frames.find((f) => f.id === 2) as { result?: unknown }).result,
    ).toEqual({
      ok: true,
    });
    expect(
      (
        frames.find((f) => f.id === 3) as {
          error?: { data?: { code?: string } };
        }
      ).error?.data?.code,
    ).toBe("UPSTREAM_HTTP_ERROR");
    expect(
      (frames.find((f) => f.id === 4) as { result?: unknown }).result,
    ).toEqual({
      arr: true,
    });
    expect(
      (
        frames.find((f) => f.id === 5) as {
          error?: { data?: { code?: string } };
        }
      ).error?.data?.code,
    ).toBe("UPSTREAM_HTTP_ERROR");
    expect(
      (
        frames.find((f) => f.id === 6) as {
          error?: { data?: { code?: string } };
        }
      ).error?.data?.code,
    ).toBe("UPSTREAM_HTTP_ERROR");
  });

  it("aborts custom fetch when timeoutMs expires during DELETE shutdown", async () => {
    let aborted = false;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const frames = collectFrames(stdout);

    const proxy = new McpStdioProxy({
      endpoint: stubEndpoint(),
      fetch: (_input, init) => {
        if (init?.method === "DELETE") {
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(
                Object.assign(new Error("aborted"), { name: "AbortError" }),
              );
            });
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "mcp-session-id": "sess-timeout",
            },
          }),
        );
      },
      stdin,
      stdout,
      stderr,
      registerSignals: false,
      shutdownTimeoutMs: 30,
    });
    const running = proxy.run();
    stdin.write(initializeLine(1));
    await waitFor(() => frames.some((f) => f.id === 1));
    stdin.end();
    await running;
    expect(aborted).toBe(true);
  });

  it("times out native httpRequest when upstream hangs during DELETE shutdown", async () => {
    const sockets = new Set<Socket>();
    const hangingServer = createServer((req, res) => {
      if (req.method === "DELETE") {
        // Intentionally hang until proxy's shutdownTimeoutMs fires
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          id?: unknown;
        };
        res
          .writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": "sess-hang",
          })
          .end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: {} }));
      });
    });
    hangingServer.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((done) =>
      hangingServer.listen(0, "127.0.0.1", done),
    );
    const port = (hangingServer.address() as AddressInfo).port;

    try {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);
      const proxy = new McpStdioProxy({
        endpoint: stubEndpoint(port),
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 40,
      });
      const running = proxy.run();
      stdin.write(initializeLine(1));
      await waitFor(() => frames.some((f) => f.id === 1));
      stdin.end();
      await running;
      expect(proxy.getSessionId()).toBeUndefined();
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((done) =>
        hangingServer.close(() => {
          done();
        }),
      );
    }
  });
});

describe(
  "McpStdioProxy reconnect, deduplication and error classification",
  { tags: ["unit"] },
  () => {
    it("reports DAEMON_UNAVAILABLE when endpoint discovery fails (including non-Error causes) and stays silent for notifications", async () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);

      let calls = 0;
      const proxy = new McpStdioProxy({
        resolveEndpoint: () => {
          calls += 1;
          if (calls === 2) {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            return Promise.reject("string-failure");
          }
          return Promise.reject(new Error("daemon down"));
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 100,
      });
      const running = proxy.run();

      // Request with id -> DAEMON_UNAVAILABLE (non-Error string cause)
      stdin.write(toolsListLine(1));
      await waitFor(() => frames.some((f) => f.id === 1));
      // Notification without id -> silent
      stdin.write(initializedLine);
      await new Promise((done) => setTimeout(done, 30));

      stdin.end();
      await running;

      const err = frames.find((f) => f.id === 1) as {
        error?: { message?: string; data?: { code?: string } };
      };
      expect(err.error?.data?.code).toBe("DAEMON_UNAVAILABLE");
      expect(err.error?.message).toContain("string-failure");
      expect(frames).toHaveLength(1);
    });

    it("returns UPSTREAM_ERROR without reconnecting for CANCELLED, AbortError, non-reconnectable Error, and non-object throws", async () => {
      const failures: unknown[] = [
        new HostError("cancelled by user", 1, "CANCELLED"),
        Object.assign(new Error("aborted"), { name: "AbortError" }),
        new Error("unexpected protocol failure"),
        "primitive-error",
        new Error("notification-error"),
      ];
      let resolveCount = 0;

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);

      const proxy = new McpStdioProxy({
        resolveEndpoint: () => {
          resolveCount += 1;
          return Promise.resolve(stubEndpoint());
        },
        fetch: () => {
          const next = failures.shift();
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return Promise.reject(next);
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 100,
      });
      const running = proxy.run();

      for (const id of [1, 2, 3, 4]) {
        stdin.write(toolsListLine(id));
        await waitFor(() => frames.some((f) => f.id === id));
      }
      // Notification hitting non-reconnectable error stays silent
      stdin.write(initializedLine);
      await waitFor(() => failures.length === 0);

      stdin.end();
      await running;

      expect(resolveCount).toBe(1);
      for (const id of [1, 2, 3, 4]) {
        const frame = frames.find((f) => f.id === id) as {
          error?: { data?: { code?: string } };
        };
        expect(frame.error?.data?.code).toBe("UPSTREAM_ERROR");
      }
      expect(frames).toHaveLength(4);
    });

    it("reconnects on 403, ECONNREFUSED, nested cause, and fetch failed messages, and retries idempotent requests", async () => {
      const faults: Array<
        { kind: "status"; status: number } | { kind: "throw"; error: Error }
      > = [
        { kind: "status", status: 403 },
        {
          kind: "throw",
          error: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }),
        },
        {
          kind: "throw",
          error: new Error("outer wrapper", {
            cause: Object.assign(new Error("inner"), { code: "ECONNRESET" }),
          }),
        },
        { kind: "throw", error: new Error("TypeError: fetch failed") },
      ];
      let sessionCounter = 0;
      const faultedIds = new Set<unknown>();

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);

      const proxy = new McpStdioProxy({
        resolveEndpoint: () => Promise.resolve(stubEndpoint()),
        fetch: (_input, init) => {
          if (init?.method === "DELETE") {
            return Promise.resolve(new Response("", { status: 202 }));
          }
          const msg = parseInitBody(init);
          if (msg.method === "initialize") {
            sessionCounter += 1;
            return Promise.resolve(
              new Response(
                JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": `s-${sessionCounter}`,
                  },
                },
              ),
            );
          }
          if (msg.method === "notifications/initialized") {
            return Promise.resolve(new Response("", { status: 202 }));
          }
          if (!faultedIds.has(msg.id)) {
            const fault = faults.shift();
            if (fault) {
              faultedIds.add(msg.id);
              if (fault.kind === "status") {
                return Promise.resolve(
                  new Response("", { status: fault.status }),
                );
              }
              return Promise.reject(fault.error);
            }
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { ok: true },
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 100,
      });
      const running = proxy.run();

      stdin.write(initializeLine(1));
      stdin.write(initializedLine);
      await waitFor(() => frames.some((f) => f.id === 1));

      for (const id of [2, 3, 4, 5]) {
        stdin.write(toolsListLine(id));
        await waitFor(() => frames.some((f) => f.id === id));
      }

      stdin.end();
      await running;

      expect(sessionCounter).toBe(5);
      for (const id of [2, 3, 4, 5]) {
        expect(
          (frames.find((f) => f.id === id) as { result?: unknown }).result,
        ).toEqual({ ok: true });
      }
    });

    it("deduplicates concurrent reconnects and handles non-idempotent non-tool requests, notifications, and retry failures", async () => {
      let sessionCounter = 0;
      let reconnectCalls = 0;
      let failNextTwoWith401 = true;
      let failNotification = false;
      let failCustomWrite = false;
      let failRetryAfterReconnect = false;

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);

      const proxy = new McpStdioProxy({
        resolveEndpoint: async (forceRefresh) => {
          if (forceRefresh) {
            reconnectCalls += 1;
            await new Promise((done) => setTimeout(done, 25));
          }
          return stubEndpoint(100 + reconnectCalls);
        },
        fetch: (_input, init) => {
          if (init?.method === "DELETE") {
            return Promise.resolve(new Response("", { status: 202 }));
          }
          const msg = parseInitBody(init);
          if (msg.method === "initialize") {
            sessionCounter += 1;
            return Promise.resolve(
              new Response(
                JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": `s-${sessionCounter}`,
                  },
                },
              ),
            );
          }
          if (msg.method === "notifications/initialized") {
            return Promise.resolve(new Response("", { status: 202 }));
          }
          if (msg.method === "notifications/custom" && failNotification) {
            failNotification = false;
            return Promise.resolve(new Response("", { status: 404 }));
          }
          if (msg.method === "custom/mutate" && failCustomWrite) {
            failCustomWrite = false;
            return Promise.resolve(new Response("", { status: 404 }));
          }
          if (failNextTwoWith401 && (msg.id === 2 || msg.id === 3)) {
            if (msg.id === 3) failNextTwoWith401 = false;
            return Promise.resolve(new Response("", { status: 401 }));
          }
          if (msg.id === 6 && failRetryAfterReconnect) {
            // First attempt triggers reconnect; second attempt (on new session) fails
            if (
              init?.headers &&
              (init.headers as Record<string, string>)["mcp-session-id"] ===
                `s-${sessionCounter}`
            ) {
              if (sessionCounter === 4) {
                return Promise.resolve(new Response("", { status: 404 }));
              }
              failRetryAfterReconnect = false;
              return Promise.reject(new Error("retry socket failed"));
            }
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { ok: true },
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 100,
      });
      const running = proxy.run();

      stdin.write(initializeLine(1));
      stdin.write(initializedLine);
      await waitFor(() => frames.some((f) => f.id === 1));

      // Two concurrent requests hit 401 simultaneously -> single reconnect
      stdin.write(toolsListLine(2));
      stdin.write(toolsListLine(3));
      await waitFor(
        () => frames.some((f) => f.id === 2) && frames.some((f) => f.id === 3),
      );
      expect(reconnectCalls).toBe(1);

      // Notification hitting 404 triggers reconnect and produces no stdout error
      failNotification = true;
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/custom" })}\n`,
      );
      await waitFor(() => sessionCounter === 3);

      // Non-idempotent non-tools/call request returns JSON-RPC -32002 error
      failCustomWrite = true;
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "custom/mutate" })}\n`,
      );
      await waitFor(() => frames.some((f) => f.id === 5));
      const mutateErr = frames.find((f) => f.id === 5) as {
        error?: { code?: number; data?: { code?: string; retried?: boolean } };
      };
      expect(mutateErr.error?.code).toBe(-32002);
      expect(mutateErr.error?.data?.code).toBe(DAEMON_RESTARTED_RETRYABLE_CODE);
      expect(mutateErr.error?.data?.retried).toBe(false);

      // Idempotent retry failing after reconnect returns UPSTREAM_ERROR
      failRetryAfterReconnect = true;
      stdin.write(toolsListLine(6));
      await waitFor(() => frames.some((f) => f.id === 6));
      const retryErr = frames.find((f) => f.id === 6) as {
        error?: { message?: string; data?: { code?: string } };
      };
      expect(retryErr.error?.data?.code).toBe("UPSTREAM_ERROR");
      expect(retryErr.error?.message).toContain(
        "Retry after daemon reconnect failed",
      );

      stdin.end();
      await running;
    });

    it("reports DAEMON_UNAVAILABLE when silent re-initialize returns HTTP 500, and retries initialize itself on 404", async () => {
      let attempt = 0;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);

      const proxy = new McpStdioProxy({
        resolveEndpoint: () => Promise.resolve(stubEndpoint()),
        fetch: (_input, init) => {
          if (init?.method === "DELETE") {
            return Promise.resolve(new Response("", { status: 202 }));
          }
          const msg = parseInitBody(init);
          attempt += 1;
          // 1st call: initial initialize gets 404 -> triggers reconnect with skipReplayInitialize=true, then retries initialize
          if (attempt === 1 && msg.method === "initialize") {
            return Promise.resolve(new Response("", { status: 404 }));
          }
          // 2nd call: retried initialize succeeds
          if (attempt === 2 && msg.method === "initialize") {
            return Promise.resolve(
              new Response(
                JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": "s-ok",
                  },
                },
              ),
            );
          }
          // 3rd call: tools/list gets ECONNRESET -> triggers reconnect
          if (msg.method === "tools/list") {
            return Promise.reject(
              Object.assign(new Error("reset"), { code: "ECONNRESET" }),
            );
          }
          // 4th call: silent re-initialize returns 500 -> DAEMON_RECONNECT_FAILED -> DAEMON_UNAVAILABLE
          if (msg.method === "initialize") {
            return Promise.resolve(new Response("boom", { status: 500 }));
          }
          return Promise.resolve(new Response("", { status: 202 }));
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 100,
      });
      const running = proxy.run();

      stdin.write(initializeLine(1));
      await waitFor(() => frames.some((f) => f.id === 1));
      expect(
        (frames.find((f) => f.id === 1) as { result?: unknown }).result,
      ).toEqual({});

      stdin.write(toolsListLine(2));
      await waitFor(() => frames.some((f) => f.id === 2));
      const reconnectErr = frames.find((f) => f.id === 2) as {
        error?: { message?: string; data?: { code?: string } };
      };
      expect(reconnectErr.error?.data?.code).toBe("DAEMON_UNAVAILABLE");
      expect(reconnectErr.error?.message).toContain(
        "Silent MCP re-initialize failed with HTTP 500",
      );

      stdin.end();
      await running;
    });

    it("reuses a fixed endpoint on reconnect when constructed with endpoint only", async () => {
      let calls = 0;
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);

      const proxy = new McpStdioProxy({
        endpoint: stubEndpoint(),
        fetch: () => {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve(new Response("", { status: 404 }));
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 100,
      });
      const running = proxy.run();
      stdin.write(toolsListLine(1));
      await waitFor(() => frames.some((f) => f.id === 1));
      stdin.end();
      await running;

      expect(calls).toBe(2);
      expect(
        (frames.find((f) => f.id === 1) as { result?: unknown }).result,
      ).toEqual({ ok: true });
    });

    it("handles truncated native HTTP response stream errors and retries idempotent requests", async () => {
      let attempt = 0;
      const truncatedServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          attempt += 1;
          if (attempt === 1) {
            // Send headers promising 100 bytes then abruptly destroy socket so client res emits "error"
            res.writeHead(200, {
              "content-type": "application/json",
              "content-length": "100",
            });
            res.write('{"partial":');
            res.socket?.destroy();
            return;
          }
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            id?: unknown;
          };
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              result: { recovered: true },
            }),
          );
        });
      });
      await new Promise<void>((done) =>
        truncatedServer.listen(0, "127.0.0.1", done),
      );
      const port = (truncatedServer.address() as AddressInfo).port;

      try {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const frames = collectFrames(stdout);
        const proxy = new McpStdioProxy({
          endpoint: stubEndpoint(port),
          stdin,
          stdout,
          stderr,
          registerSignals: false,
          shutdownTimeoutMs: 100,
        });
        const running = proxy.run();
        stdin.write(toolsListLine(1));
        await waitFor(() => frames.some((f) => f.id === 1));
        stdin.end();
        await running;

        expect(attempt).toBe(2);
        expect(
          (frames.find((f) => f.id === 1) as { result?: unknown }).result,
        ).toEqual({ recovered: true });
      } finally {
        await new Promise<void>((done) =>
          truncatedServer.close(() => {
            done();
          }),
        );
      }
    });

    it("catches unexpected forwarding failures during handshake and reports diagnostics without poisoning initGatePromise", async () => {
      const diagnostics: string[] = [];
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const originalWrite = stdout.write.bind(stdout);
      let throwOnce = true;
      stdout.write = ((...args: Parameters<typeof stdout.write>) => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error("stdout write boom");
        }
        return originalWrite(...args);
      }) as typeof stdout.write;
      const frames = collectFrames(stdout);

      const proxy = new McpStdioProxy({
        endpoint: stubEndpoint(),
        fetch: (_input, init) => {
          const parsed = parseInitBody(init);
          if (parsed.id === 1) {
            return Promise.resolve(
              new Response(
                `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n\n`,
                {
                  status: 200,
                  headers: { "content-type": "text/event-stream" },
                },
              ),
            );
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: parsed.id,
                result: { ok: true },
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        },
        stdin,
        stdout,
        stderr,
        onDiagnostic: (text) => diagnostics.push(text),
        registerSignals: false,
        shutdownTimeoutMs: 100,
      });
      const running = proxy.run();

      // Handshake write throws -> caught by initGatePromise.catch and tracked.catch
      stdin.write(initializeLine(1));
      await waitFor(() => diagnostics.length > 0);
      // Subsequent request still proceeds because initGatePromise recovered
      stdin.write(toolsListLine(2));
      await waitFor(() => frames.some((f) => f.id === 2));

      stdin.end();
      await running;

      expect(diagnostics[0]).toContain("stdout write boom");
      expect(
        (frames.find((f) => f.id === 2) as { result?: unknown }).result,
      ).toEqual({ ok: true });
    });

    it("covers resolveEndpoint returning null, notification without id, default env/registerSignals, and reconnect error formatting", async () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);

      // resolveEndpoint returns null -> DAEMON_UNAVAILABLE error for request and silent for notification
      const proxyNull = new McpStdioProxy({
        resolveEndpoint: () =>
          Promise.resolve(null as unknown as DaemonClientEndpointInfo),
        stdin,
        stdout,
        stderr,
        shutdownTimeoutMs: 50,
      });
      const runNull = proxyNull.run();
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/test" })}\n`,
      );
      stdin.write(toolsListLine(42));
      await waitFor(() => frames.some((f) => f.id === 42));
      stdin.end();
      await runNull;
      expect(frames.some((f) => f.id === 42 && "error" in f)).toBe(true);

      // Reconnect failure with HTTP 503 (firstResponse status branch)
      const stdin2 = new PassThrough();
      const stdout2 = new PassThrough();
      const stderr2 = new PassThrough();
      const frames2 = collectFrames(stdout2);
      let callNum = 0;
      const proxy503 = new McpStdioProxy({
        resolveEndpoint: () => Promise.resolve(stubEndpoint()),
        fetch: (_input, init) => {
          callNum += 1;
          const body = parseInitBody(init);
          if (body.method === "initialize" && callNum === 1) {
            return Promise.resolve(
              new Response(
                JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": "s-503",
                  },
                },
              ),
            );
          }
          return Promise.resolve(
            new Response("session not found", { status: 404 }),
          );
        },
        stdin: stdin2,
        stdout: stdout2,
        stderr: stderr2,
        registerSignals: false,
        shutdownTimeoutMs: 50,
      });
      const run503 = proxy503.run();
      stdin2.write(initializeLine(1));
      await waitFor(() => frames2.some((f) => f.id === 1));
      stdin2.write(toolsListLine(2));
      await waitFor(() => frames2.some((f) => f.id === 2));
      stdin2.end();
      await run503;
      expect(frames2.some((f) => f.id === 2 && "error" in f)).toBe(true);
    });

    it("covers AggregateError ECONNREFUSED reconnect, empty JSON body, non-idempotent non-tool call, and non-Error fetch rejection", async () => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const frames = collectFrames(stdout);
      let call = 0;
      let refusedOnce = false;

      const proxy = new McpStdioProxy({
        resolveEndpoint: () => Promise.resolve(stubEndpoint()),
        fetch: (_input, init) => {
          call += 1;
          const body = parseInitBody(init);
          if (body.method === "initialize") {
            return Promise.resolve(
              new Response(
                JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
                {
                  status: 200,
                  headers: {
                    "content-type": "application/json",
                    "mcp-session-id": `s-${call}`,
                  },
                },
              ),
            );
          }
          if (body.method === "notifications/empty-ok") {
            // Empty 200 JSON body exercises parseJsonPayloads empty-string branch
            return Promise.resolve(
              new Response("   ", {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (body.method === "custom/non-idempotent" && !refusedOnce) {
            refusedOnce = true;
            // AggregateError of ECONNREFUSED triggers isConnectRefusedError array branch -> safe automatic retry
            const e1 = Object.assign(new Error("refused 1"), {
              code: "ECONNREFUSED",
            });
            const e2 = Object.assign(new Error("refused 2"), {
              code: "ECONNREFUSED",
            });
            return Promise.reject(
              new AggregateError([e1, e2], "ECONNREFUSED connect failed"),
            );
          }
          if (body.method === "custom/non-idempotent-404") {
            // 404 after bytes reached daemon -> reconnects and returns DAEMON_RESTARTED_RETRYABLE (-32002)
            return Promise.resolve(
              new Response("session expired", { status: 404 }),
            );
          }
          if (body.method === "custom/non-object-err") {
            // Non-object rejection exercises isConnectRefusedError / isReconnectableNetworkError fallback
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Intentionally tests non-Error rejection handling.
            return Promise.reject("string-failure");
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { ok: true },
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            ),
          );
        },
        stdin,
        stdout,
        stderr,
        registerSignals: false,
        shutdownTimeoutMs: 50,
      });

      const runPromise = proxy.run();
      stdin.write(initializeLine(1));
      await waitFor(() => frames.some((f) => f.id === 1));

      // Empty JSON 200 response for notification
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/empty-ok" })}\n`,
      );

      // AggregateError(ECONNREFUSED) -> never reached daemon -> reconnects & retries automatically
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "custom/non-idempotent", params: {} })}\n`,
      );
      await waitFor(() => frames.some((f) => f.id === 2));
      expect(frames.find((f) => f.id === 2)).toMatchObject({
        id: 2,
        result: { ok: true },
      });

      // Non-idempotent non-tools/call request hitting 404 -> re-establishes session & returns -32002 DAEMON_RESTARTED_RETRYABLE
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "custom/non-idempotent-404", params: {} })}\n`,
      );
      await waitFor(() => frames.some((f) => f.id === 4));
      const frame4 = frames.find((f) => f.id === 4) as
        | {
            error?: {
              code?: number;
              data?: { code?: string; reconnected?: boolean };
            };
          }
        | undefined;
      expect(frame4?.error?.code).toBe(-32002);
      expect(frame4?.error?.data).toMatchObject({
        code: DAEMON_RESTARTED_RETRYABLE_CODE,
        reconnected: true,
      });

      // Non-object rejection -> JSON-RPC error response
      stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "custom/non-object-err", params: {} })}\n`,
      );
      await waitFor(() => frames.some((f) => f.id === 3));
      expect(frames.some((f) => f.id === 3 && "error" in f)).toBe(true);

      stdin.end();
      await runPromise;
    });
  },
);

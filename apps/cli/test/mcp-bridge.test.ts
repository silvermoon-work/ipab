import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { PassThrough } from "node:stream";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  DAEMON_RESTARTED_RETRYABLE_CODE,
  McpStdioProxy,
  isIdempotentMcpMessage,
  parseSsePayloads,
} from "../src/mcp-bridge.js";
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
        params: { name: "fs_pin", arguments: { action: "list" } },
      }),
    ).toBe(true);
    expect(
      isIdempotentMcpMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "fs_pin", arguments: { action: "pin" } },
      }),
    ).toBe(false);
    expect(
      isIdempotentMcpMessage({ jsonrpc: "2.0", method: "notifications/x" }),
    ).toBe(false);
  });

  it("parses SSE payloads including multi-line data and skips control frames", () => {
    const body = [
      "event: message",
      'data: {"jsonrpc":"2.0","id":1,"result":{}}',
      "",
      ": keep-alive",
      "",
      "data: [1,2]",
      "",
    ].join("\n");
    expect(parseSsePayloads(body)).toEqual([
      { jsonrpc: "2.0", id: 1, result: {} },
      1,
      2,
    ]);
    expect(parseSsePayloads("")).toEqual([]);
  });
});

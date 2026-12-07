import { EventEmitter } from "node:events";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import { runCli, type IO } from "../src/cli.js";
import {
  MAX_OPEN_DESCRIPTOR_LINE_BYTES,
  startManagedPreparedApp,
  type ManagedPreparedApp,
} from "../src/cli-daemon.js";
import type { PreparedRun } from "../src/daemon-client.js";
import {
  createMcpBridge,
  injectMcpAppConfigHtml,
  MCP_APPS_MIME_TYPE,
  parsePrefixedToolName,
  parseUpstreamUiUri,
  prefixToolName,
  rewriteUiUriToUpstream,
  runMcpStdioBridge,
  serializeSafeInlineJson,
  type DownstreamMcpClient,
  type McpBridgeDaemonClient,
} from "../src/mcp-bridge.js";

const APP_CID_1 = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const BUNDLE_CID_1 =
  "bafyreig6xv5w6b3p7v3y7b7e5p3s5u5v5w5x5y5z5a5b5c5d5e5f5g5h5i";
const APP_CID_2 = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const BUNDLE_CID_2 =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

/**
 * Client-side JSON-RPC line transport over PassThrough streams so we can
 * connect the official MCP Client to StdioServerTransport in-memory and
 * inspect every single raw byte written to bridge stdout and stderr.
 */
class StreamJsonRpcTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onerror?: (error: Error) => void;
  onclose?: () => void;
  private buffer = "";

  constructor(
    private readonly input: PassThrough,
    private readonly output: PassThrough,
  ) {}

  start(): Promise<void> {
    this.input.on("data", (chunk: Buffer | string) => {
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (;;) {
        const idx = this.buffer.indexOf("\n");
        if (idx === -1) break;
        const line = this.buffer.slice(0, idx).replace(/\r$/, "");
        this.buffer = this.buffer.slice(idx + 1);
        if (!line.trim()) continue;
        try {
          this.onmessage?.(JSON.parse(line) as JSONRPCMessage);
        } catch (error) {
          this.onerror?.(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      }
    });
    this.input.once("close", () => {
      this.onclose?.();
    });
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    this.output.write(`${JSON.stringify(message)}\n`);
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.output.end();
    this.onclose?.();
    return Promise.resolve();
  }
}

interface FakeChildHandle {
  readonly child: ChildProcess;
  readonly stdout: PassThrough;
  readonly stderr: PassThrough;
  readonly signals: NodeJS.Signals[];
  readonly sentFrames: unknown[];
  readonly argv: readonly string[];
  emitClose(code: number | null, signal?: NodeJS.Signals | null): void;
  emitIpcRequest(frame: unknown): void;
}

function createFakeChild(
  argv: readonly string[],
  options: { readonly ignoreSigterm?: boolean } = {},
): FakeChildHandle {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const signals: NodeJS.Signals[] = [];
  const sentFrames: unknown[] = [];

  const child = Object.assign(emitter, {
    stdout,
    stderr,
    stdin: null,
    pid: 42424,
    connected: true,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    send(frame: unknown, callback?: (error: Error | null) => void) {
      sentFrames.push(frame);
      callback?.(null);
      return true;
    },
    kill(signal: NodeJS.Signals = "SIGTERM") {
      signals.push(signal);
      if (signal === "SIGKILL" || !options.ignoreSigterm) {
        if (child.exitCode === null && child.signalCode === null) {
          (child as { signalCode: NodeJS.Signals | null }).signalCode = signal;
          stdout.end();
          stderr.end();
          queueMicrotask(() => {
            child.emit("close", null, signal);
          });
        }
      }
      return true;
    },
  }) as unknown as ChildProcess;

  return {
    child,
    stdout,
    stderr,
    signals,
    sentFrames,
    argv,
    emitClose(code, signal = null) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      (child as { exitCode: number | null }).exitCode = code;
      (child as { signalCode: NodeJS.Signals | null }).signalCode = signal;
      stdout.end();
      stderr.end();
      child.emit("close", code, signal);
    },
    emitIpcRequest(frame: unknown) {
      child.emit("message", frame);
    },
  };
}

interface MockDaemonHarness {
  readonly client: McpBridgeDaemonClient;
  readonly prepareCalls: Array<Record<string, unknown>>;
  readonly finishCalls: Array<{
    readonly runId: string;
    readonly params: Record<string, unknown>;
  }>;
  readonly ipcCalls: Array<{
    readonly runId: string;
    readonly operation: string;
    readonly args: unknown;
  }>;
}

function createMockDaemonClient(
  overrides: {
    readonly onPrepare?: (
      params: Record<string, unknown>,
      onDiagnostic?: (text: string, progress?: boolean) => void,
    ) => void;
    readonly onIpc?: (
      runId: string,
      operation: string,
      args: unknown,
      signal?: AbortSignal,
    ) => Promise<unknown>;
  } = {},
): MockDaemonHarness {
  const prepareCalls: Array<Record<string, unknown>> = [];
  const finishCalls: Array<{
    readonly runId: string;
    readonly params: Record<string, unknown>;
  }> = [];
  const ipcCalls: Array<{
    readonly runId: string;
    readonly operation: string;
    readonly args: unknown;
  }> = [];
  let nextRun = 1;

  const client: McpBridgeDaemonClient = {
    runs: {
      prepare: (params, reqOptions) => {
        prepareCalls.push(params);
        overrides.onPrepare?.(params, reqOptions?.onDiagnostic);
        const runId = `run-${nextRun++}`;
        const prepared: PreparedRun = {
          runId,
          origin: "open",
          appCid: APP_CID_1,
          entryPath: "/fake/app.cjs",
          argv: [BUNDLE_CID_1],
          supportedSchemas: [],
          logConfig: { enabled: false },
        };
        return Promise.resolve(prepared);
      },
      ipc: async (runId, operation, args, reqOptions) => {
        ipcCalls.push({ runId, operation, args });
        if (overrides.onIpc) {
          return await overrides.onIpc(
            runId,
            operation,
            args,
            reqOptions?.signal,
          );
        }
        return { ok: true };
      },
      finish: (runId, params) => {
        finishCalls.push({
          runId,
          params,
        });
        return Promise.resolve({
          exitCode: params.code ?? (params.cancellation || 0),
          record: {} as never,
        });
      },
    },
  };

  return { client, prepareCalls, finishCalls, ipcCalls };
}

interface RealDownstreamAppServer {
  readonly url: string;
  readonly receivedToolCalls: Array<{
    readonly name: string;
    readonly args: Record<string, unknown>;
  }>;
  readonly receivedResourceReads: string[];
  close(): Promise<void>;
}

async function startRealStreamableHttpApp(config: {
  readonly name: string;
  readonly viewUri: `ui://${string}`;
  readonly html: string;
  readonly showToolName: string;
  readonly extraTools?: ReadonlyArray<{
    readonly name: string;
    readonly visibility?: readonly ("model" | "app")[];
    readonly readOnlyHint?: boolean;
  }>;
  readonly csp?: {
    readonly connectDomains: readonly string[];
    readonly resourceDomains: readonly string[];
    readonly frameDomains: readonly string[];
    readonly baseUriDomains: readonly string[];
  };
}): Promise<RealDownstreamAppServer> {
  const receivedToolCalls: Array<{
    readonly name: string;
    readonly args: Record<string, unknown>;
  }> = [];
  const receivedResourceReads: string[] = [];

  const createServerInstance = () => {
    const mcp = new McpServer({ name: config.name, version: "1.0.0" });

    mcp.registerResource(
      `${config.name}-view`,
      config.viewUri,
      {
        mimeType: MCP_APPS_MIME_TYPE,
        description: `${config.name} UI view`,
      },
      (uri) => {
        receivedResourceReads.push(uri.href);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: MCP_APPS_MIME_TYPE,
              text: config.html,
              _meta: {
                ui: {
                  csp: config.csp ?? {
                    connectDomains: [],
                    resourceDomains: [],
                    frameDomains: [],
                    baseUriDomains: [],
                  },
                  prefersBorder: true,
                },
              },
            },
          ],
        };
      },
    );

    mcp.registerTool(
      config.showToolName,
      {
        description: `Render ${config.name}`,
        inputSchema: { query: z.string().optional() },
        annotations: { readOnlyHint: true },
        _meta: {
          ui: {
            resourceUri: config.viewUri,
            visibility: ["model", "app"],
          },
          "ui/resourceUri": config.viewUri,
        },
      },
      (args) => {
        receivedToolCalls.push({
          name: config.showToolName,
          args,
        });
        return {
          content: [
            {
              type: "text",
              text: `${config.name}:${config.showToolName}:${String(args.query ?? "")}`,
            },
          ],
        };
      },
    );

    for (const extra of config.extraTools ?? []) {
      mcp.registerTool(
        extra.name,
        {
          description: `Tool ${extra.name}`,
          inputSchema: { payload: z.string().optional() },
          ...(extra.readOnlyHint !== undefined
            ? { annotations: { readOnlyHint: extra.readOnlyHint } }
            : {}),
          ...(extra.visibility
            ? { _meta: { ui: { visibility: [...extra.visibility] } } }
            : {}),
        },
        (args) => {
          receivedToolCalls.push({
            name: extra.name,
            args,
          });
          return {
            content: [{ type: "text", text: `${config.name}:${extra.name}` }],
          };
        },
      );
    }

    return mcp;
  };

  const httpServer: HttpServer = createServer((req, res) => {
    void (async () => {
      if (req.url !== "/mcp") {
        res.writeHead(404).end();
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const rawChunk of req as AsyncIterable<Buffer | string>) {
        chunks.push(
          typeof rawChunk === "string" ? Buffer.from(rawChunk) : rawChunk,
        );
      }
      const body = JSON.parse(
        Buffer.concat(chunks).toString("utf8"),
      ) as unknown;
      const transport = new StreamableHTTPServerTransport({
        enableJsonResponse: true,
      });
      const mcp = createServerInstance();
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    })();
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });

  const address = httpServer.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    receivedToolCalls,
    receivedResourceReads,
    close: () =>
      new Promise<void>((resolve, reject) => {
        httpServer.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

function createMockDownstreamClient(
  name: string,
  options: {
    readonly viewUri?: `ui://${string}`;
    readonly hangCall?: boolean;
    readonly hangRead?: boolean;
    readonly readOnly?: boolean;
  } = {},
): DownstreamMcpClient {
  const viewUri = options.viewUri ?? `ui://${name}/view`;
  return {
    listTools: () =>
      Promise.resolve({
        tools: [
          {
            name: `show_${name}`,
            description: `Show ${name}`,
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: options.readOnly ?? true },
            _meta: {
              ui: { resourceUri: viewUri, visibility: ["model", "app"] },
              "ui/resourceUri": viewUri,
            },
          },
          {
            name: "session_state",
            description: "Session state",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
            _meta: { ui: { visibility: ["app"] } },
          },
        ],
      }),
    listResources: () =>
      Promise.resolve({
        resources: [
          {
            uri: viewUri,
            name: `${name}-view`,
            mimeType: MCP_APPS_MIME_TYPE,
          },
        ],
      }),
    callTool: (_params, callOptions) => {
      if (options.hangCall) {
        return new Promise((_resolve, reject) => {
          callOptions?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      }
      return Promise.resolve({
        content: [{ type: "text", text: `ok:${name}` }],
      });
    },
    readResource: ({ uri }, readOptions) => {
      if (options.hangRead) {
        return new Promise((_resolve, reject) => {
          readOptions?.signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      }
      return Promise.resolve({
        contents: [
          {
            uri,
            mimeType: MCP_APPS_MIME_TYPE,
            text: `<html><head></head><body>${name}</body></html>`,
          },
        ],
      });
    },
    close: () => Promise.resolve(),
  };
}

const cleanupCallbacks: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop()!;
    await fn();
  }
});

describe("MCP bridge pure helpers", { tags: ["unit"] }, () => {
  it("prefixes/parses tool names and rewrites ui:// URIs cleanly", () => {
    expect(prefixToolName("s1", "show_note")).toBe("s1__show_note");
    expect(parsePrefixedToolName("s1__show_note")).toEqual({
      sessionId: "s1",
      toolName: "show_note",
    });
    expect(parsePrefixedToolName("ipab_open")).toBeUndefined();

    expect(rewriteUiUriToUpstream("s1", "ui://open-note/editor")).toBe(
      "ui://s1--open-note/editor",
    );
    expect(rewriteUiUriToUpstream("s1", "ipab://bundle/cid")).toBe(
      "ipab://bundle/cid",
    );
    expect(parseUpstreamUiUri("ui://s1--open-note/editor")).toEqual({
      sessionId: "s1",
      downstreamUri: "ui://open-note/editor",
    });
    expect(parseUpstreamUiUri("ui://open-note/editor")).toBeUndefined();
  });

  it("safely escapes </script and injects config into HTML variants", () => {
    const serialized = serializeSafeInlineJson({
      toolMap: { "a</script><b": "s1__a</script><b" },
    });
    expect(serialized).not.toContain("</script");
    expect(serialized).toContain("\\u003c");
    expect(JSON.parse(serialized)).toEqual({
      toolMap: { "a</script><b": "s1__a</script><b" },
    });

    const withHead = injectMcpAppConfigHtml(
      "<html><head><title>T</title></head><body>hi</body></html>",
      { show: "s1__show" },
    );
    expect(withHead).toContain(
      '<script id="ipab-mcp-app-config" type="application/json">{"toolMap":{"show":"s1__show"}}</script></head>',
    );

    const withBodyOnly = injectMcpAppConfigHtml("<body>hi</body>", {
      show: "s1__show",
    });
    expect(withBodyOnly).toContain(
      '<body><script id="ipab-mcp-app-config" type="application/json">{"toolMap":{"show":"s1__show"}}</script>hi</body>',
    );
  });
});

describe(
  "TC-13: stdio protocol cleanliness and first-line OpenDescriptor capture",
  { tags: ["unit", "mock"] },
  () => {
    it("isolates stray stdout/stderr and daemon diagnostics from bridge stdout, and enforces 64 KiB + descriptor validation", async () => {
      const clientToBridge = new PassThrough();
      const bridgeToClient = new PassThrough();
      const bridgeStderr = new PassThrough();

      const rawStdoutChunks: string[] = [];
      const rawStderrChunks: string[] = [];
      bridgeToClient.on("data", (chunk: Buffer | string) => {
        rawStdoutChunks.push(
          typeof chunk === "string" ? chunk : chunk.toString("utf8"),
        );
      });
      bridgeStderr.on("data", (chunk: Buffer | string) => {
        rawStderrChunks.push(
          typeof chunk === "string" ? chunk : chunk.toString("utf8"),
        );
      });

      const spawnedChildren: FakeChildHandle[] = [];
      let scenario: "valid" | "oversize" | "invalid" = "valid";

      const daemon = createMockDaemonClient({
        onPrepare: (_params, onDiagnostic) => {
          onDiagnostic?.("Daemon diagnostic: resolving bundle");
        },
      });

      const bridgePromise = runMcpStdioBridge({
        client: daemon.client,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        stdin: clientToBridge,
        stdout: bridgeToClient,
        stderr: bridgeStderr,
        registerSignals: false,
        graceMs: 50,
        startManagedApp: (client, prepared, opts) =>
          startManagedPreparedApp(client as never, prepared, {
            ...opts,
            spawnChild: (_cmd, args) => {
              const fake = createFakeChild(args);
              spawnedChildren.push(fake);
              queueMicrotask(() => {
                if (scenario === "valid") {
                  fake.stdout.write(
                    `${JSON.stringify({
                      version: 1,
                      appCid: APP_CID_1,
                      bundleCid: BUNDLE_CID_1,
                      interfaces: {
                        mcp: {
                          transport: "streamable-http",
                          url: "http://127.0.0.1:41001/mcp",
                        },
                        web: { url: "http://127.0.0.1:41001/" },
                      },
                    })}\n`,
                  );
                  fake.stdout.write("debug line 1 from child stdout\n");
                  fake.stdout.write("debug line 2 from child stdout\n");
                  fake.stderr.write("warning from child stderr\n");
                } else if (scenario === "oversize") {
                  fake.stdout.write(
                    "x".repeat(MAX_OPEN_DESCRIPTOR_LINE_BYTES + 1),
                  );
                } else {
                  fake.stdout.write("not-valid-json-descriptor\n");
                }
              });
              return fake.child;
            },
          }),
        createDownstreamClient: () =>
          Promise.resolve(createMockDownstreamClient("note")),
      });

      const client = new Client(
        { name: "tc13-client", version: "1.0.0" },
        { capabilities: {} },
      );
      const clientTransport = new StreamJsonRpcTransport(
        bridgeToClient,
        clientToBridge,
      );
      await client.connect(clientTransport);

      // Scenario A: valid OpenDescriptor + stray stdout/stderr + daemon diagnostic
      scenario = "valid";
      const resA = await client.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      expect(resA.isError).toBeFalsy();
      // Default --no-open is appended when openBrowser is not true
      expect(spawnedChildren[0]!.argv).toContain("--no-open");

      // Scenario B: first line > 64 KiB
      scenario = "oversize";
      const resB = await client.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      expect(resB.isError).toBe(true);
      expect((resB.content as Array<{ text: string }>)[0]!.text).toContain(
        "65536",
      );
      expect(spawnedChildren[1]!.signals).toContain("SIGTERM");

      // Scenario C: invalid JSON / OpenDescriptor
      scenario = "invalid";
      const resC = await client.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      expect(resC.isError).toBe(true);
      expect((resC.content as Array<{ text: string }>)[0]!.text).toContain(
        "Invalid OpenDescriptor",
      );

      // Bridge remains alive after B and C
      const listRes = await client.callTool({
        name: "ipab_list_sessions",
        arguments: {},
      });
      expect(listRes.isError).toBeFalsy();

      await client.close();
      clientToBridge.end();
      await bridgePromise;

      // Verify bridge stdout is 100% clean JSON-RPC 2.0 frames
      const allStdout = rawStdoutChunks.join("");
      const frames = allStdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      expect(frames.length).toBeGreaterThan(0);
      for (const frame of frames) {
        const parsed = JSON.parse(frame) as Record<string, unknown>;
        expect(parsed.jsonrpc).toBe("2.0");
      }
      expect(allStdout).not.toContain("debug line 1 from child stdout");
      expect(allStdout).not.toContain("warning from child stderr");
      expect(allStdout).not.toContain("Daemon diagnostic: resolving bundle");

      // Verify stray stdout, stderr, and daemon diagnostics were routed to bridge stderr with prefix
      const allStderr = rawStderrChunks.join("");
      expect(allStderr).toContain(
        "[ipab-mcp][s1] debug line 1 from child stdout",
      );
      expect(allStderr).toContain(
        "[ipab-mcp][s1] debug line 2 from child stdout",
      );
      expect(allStderr).toContain("[ipab-mcp][s1] warning from child stderr");
      expect(allStderr).toContain("Daemon diagnostic: resolving bundle");
    });
  },
);

describe(
  "TC-14: concurrency state machine, 8-slot atomic reservation, timeouts and exactly-once cleanup",
  { tags: ["unit", "mock"] },
  () => {
    it("atomically reserves 8 slots across starting + active, rejects 9th without spawning, and frees on close", async () => {
      const daemon = createMockDaemonClient();
      const children: FakeChildHandle[] = [];
      let spawnCount = 0;

      const bridge = createMcpBridge({
        client: daemon.client,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        startupTimeoutMs: 5_000,
        graceMs: 50,
        stderr: new PassThrough(),
        startManagedApp: (client, prepared, opts) =>
          startManagedPreparedApp(client as never, prepared, {
            ...opts,
            spawnChild: (_cmd, args) => {
              spawnCount += 1;
              const idx = spawnCount;
              const fake = createFakeChild(args);
              children.push(fake);
              // First 4 stay in `starting`; 5..8 become `active` immediately
              if (idx >= 5) {
                queueMicrotask(() => {
                  fake.stdout.write(
                    `${JSON.stringify({
                      version: 1,
                      appCid: APP_CID_1,
                      bundleCid: BUNDLE_CID_1,
                      interfaces: {
                        mcp: {
                          transport: "streamable-http",
                          url: `http://127.0.0.1:${42000 + idx}/mcp`,
                        },
                      },
                    })}\n`,
                  );
                });
              }
              return fake.child;
            },
          }),
        createDownstreamClient: () =>
          Promise.resolve(createMockDownstreamClient("slot")),
      });

      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: "tc14-slots", version: "1.0.0" },
        { capabilities: {} },
      );
      await bridge.connect(serverTransport);
      await client.connect(clientTransport);
      cleanupCallbacks.push(async () => {
        await client.close();
        await bridge.shutdown();
      });

      // Fire 9 concurrent ipab_open calls
      const calls = Array.from({ length: 9 }, (_, i) =>
        client.callTool({
          name: "ipab_open",
          arguments: { target: `${BUNDLE_CID_1}#${i}` },
        }),
      );

      // The 9th call must be rejected immediately without spawning a 9th child
      const ninth = await calls[8]!;
      expect(ninth.isError).toBe(true);
      const ninthText = (ninth.content as Array<{ text: string }>)[0]!.text;
      expect(ninthText).toContain("ipab_list_sessions");
      expect(ninthText).toContain("ipab_close_session");
      expect(spawnCount).toBe(8);

      // Wait for the 4 active ones (indices 4..7) to finish startup
      const activeResults = await Promise.all(calls.slice(4, 8));
      for (const res of activeResults) {
        expect(res.isError).toBeFalsy();
      }
      expect(bridge.listSessions().length).toBe(8);

      // Close s5 (one of the active ones) to free a slot
      const closed = await client.callTool({
        name: "ipab_close_session",
        arguments: { sessionId: "s5" },
      });
      expect(closed.isError).toBeFalsy();

      // Now a new ipab_open succeeds (spawnCount becomes 9)
      const tenth = await client.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      expect(tenth.isError).toBeFalsy();
      expect(spawnCount).toBe(9);

      // Shut down cleanly (terminating the 4 still-starting children too)
      await bridge.shutdown();
      await Promise.allSettled(calls.slice(0, 4));
      expect(bridge.listSessions().length).toBe(0);
    });

    it("enforces startup handshake timeout, downstream call/read timeout, and exactly-once cleanup on concurrent exit + close", async () => {
      let ipcAborted = false;
      const daemon = createMockDaemonClient({
        onIpc: (_runId, _op, _args, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              ipcAborted = true;
              reject(new Error("ipc drained"));
            });
          }),
      });

      let mode: "hang-descriptor" | "hang-downstream" | "early-exit" =
        "hang-descriptor";
      let latestChild: FakeChildHandle | undefined;

      const bridge = createMcpBridge({
        client: daemon.client,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        startupTimeoutMs: 150,
        downstreamTimeoutMs: 150,
        graceMs: 40,
        stderr: new PassThrough(),
        startManagedApp: (client, prepared, opts) =>
          startManagedPreparedApp(client as never, prepared, {
            ...opts,
            spawnChild: (_cmd, args) => {
              const fake = createFakeChild(args);
              latestChild = fake;
              if (mode !== "hang-descriptor") {
                queueMicrotask(() => {
                  fake.stdout.write(
                    `${JSON.stringify({
                      version: 1,
                      appCid: APP_CID_1,
                      bundleCid: BUNDLE_CID_1,
                      interfaces: {
                        mcp: {
                          transport: "streamable-http",
                          url: "http://127.0.0.1:43001/mcp",
                        },
                      },
                    })}\n`,
                  );
                });
              }
              return fake.child;
            },
          }),
        createDownstreamClient: () =>
          Promise.resolve(
            createMockDownstreamClient("timeout", {
              hangCall: mode === "hang-downstream",
              hangRead: mode === "hang-downstream",
            }),
          ),
      });

      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: "tc14-timeouts", version: "1.0.0" },
        { capabilities: {} },
      );
      await bridge.connect(serverTransport);
      await client.connect(clientTransport);
      cleanupCallbacks.push(async () => {
        await client.close();
        await bridge.shutdown();
      });

      // 1. Startup timeout
      mode = "hang-descriptor";
      const timeoutRes = await client.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      expect(timeoutRes.isError).toBe(true);
      expect(
        (timeoutRes.content as Array<{ text: string }>)[0]!.text,
      ).toContain("timed out");
      expect(bridge.listSessions().length).toBe(0);

      // 2. Downstream callTool & readResource timeouts
      mode = "hang-downstream";
      const openHanging = await client.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      expect(openHanging.isError).toBeFalsy();

      const callTimeout = await client.callTool({
        name: "s2__show_timeout",
        arguments: {},
      });
      expect(callTimeout.isError).toBe(true);
      expect(
        (callTimeout.content as Array<{ text: string }>)[0]!.text,
      ).toContain("timed out");

      await expect(
        client.readResource({ uri: "ui://s2--timeout/view" }),
      ).rejects.toThrow(/timed out/i);

      // 3. Early exit + concurrent close -> exactly-once runs.finish & IPC drain
      mode = "early-exit";
      const openEarly = await client.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      expect(openEarly.isError).toBeFalsy();
      const earlyChild = latestChild!;
      // Start an in-flight IPC request on this child
      earlyChild.emitIpcRequest({ version: 1, id: 7, operation: "readFile" });
      await new Promise((r) => setTimeout(r, 15));

      const finishesBefore = daemon.finishCalls.filter(
        (call) => call.runId === "run-3",
      ).length;
      expect(finishesBefore).toBe(0);

      // Trigger non-zero exit concurrently with explicit close
      const closePromise = client.callTool({
        name: "ipab_close_session",
        arguments: { sessionId: "s3" },
      });
      earlyChild.emitClose(1, null);
      await closePromise;
      await new Promise((r) => setTimeout(r, 25));

      expect(ipcAborted).toBe(true);
      const run3Finishes = daemon.finishCalls.filter(
        (call) => call.runId === "run-3",
      );
      expect(run3Finishes).toHaveLength(1);
    });

    it("reclaims prepared.runId via runs.finish when close or shutdown occurs during runs.prepare", async () => {
      const finishCalls: Array<{
        readonly runId: string;
        readonly params: Record<string, unknown>;
      }> = [];
      let resolvePrepare!: (prepared: PreparedRun) => void;
      let nextRun = 1;

      const makePrepared = (): PreparedRun => ({
        runId: `prep-run-${nextRun++}`,
        origin: "open",
        appCid: APP_CID_1,
        entryPath: "/fake/app.cjs",
        argv: [BUNDLE_CID_1],
        supportedSchemas: [],
        logConfig: { enabled: false },
      });

      const clientApi: McpBridgeDaemonClient = {
        runs: {
          prepare: () =>
            new Promise<PreparedRun>((resolve) => {
              resolvePrepare = resolve;
            }),
          ipc: () => Promise.resolve({ ok: true }),
          finish: (runId, params) => {
            finishCalls.push({ runId, params });
            return Promise.resolve({ exitCode: 130, record: {} as never });
          },
        },
      };

      const startManagedAppSpy = vi.fn();

      // Case A: ipab_close_session while runs.prepare is in flight
      const bridgeA = createMcpBridge({
        client: clientApi,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        stderr: new PassThrough(),
        startManagedApp: startManagedAppSpy as never,
        createDownstreamClient: () =>
          Promise.resolve(createMockDownstreamClient("prep")),
      });

      const [clientTransportA, serverTransportA] =
        InMemoryTransport.createLinkedPair();
      const clientA = new Client(
        { name: "tc14-prepare-close", version: "1.0.0" },
        { capabilities: {} },
      );
      await bridgeA.connect(serverTransportA);
      await clientA.connect(clientTransportA);
      cleanupCallbacks.push(async () => {
        await clientA.close();
        await bridgeA.shutdown();
      });

      const openA = clientA.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      // Wait for handleOpen to reach runs.prepare
      await new Promise((r) => setTimeout(r, 15));

      const closeA = await clientA.callTool({
        name: "ipab_close_session",
        arguments: { sessionId: "s1", mode: "cancel" },
      });
      expect(closeA.isError).toBeFalsy();

      // Now resolve runs.prepare after finalizeSession already settled
      resolvePrepare(makePrepared());
      const openARes = await openA;
      expect(openARes.isError).toBe(true);
      expect(startManagedAppSpy).not.toHaveBeenCalled();
      expect(finishCalls).toHaveLength(1);
      expect(finishCalls[0]!.runId).toBe("prep-run-1");
      expect(finishCalls[0]!.params.cancellation).toBe(130);

      // Case B: bridge.shutdown() while runs.prepare is in flight
      const bridgeB = createMcpBridge({
        client: clientApi,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        stderr: new PassThrough(),
        startManagedApp: startManagedAppSpy as never,
        createDownstreamClient: () =>
          Promise.resolve(createMockDownstreamClient("prep")),
      });

      const [clientTransportB, serverTransportB] =
        InMemoryTransport.createLinkedPair();
      const clientB = new Client(
        { name: "tc14-prepare-shutdown", version: "1.0.0" },
        { capabilities: {} },
      );
      await bridgeB.connect(serverTransportB);
      await clientB.connect(clientTransportB);
      cleanupCallbacks.push(async () => {
        await clientB.close();
        await bridgeB.shutdown();
      });

      const openB = clientB.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });
      await new Promise((r) => setTimeout(r, 15));

      const shutdownPromise = bridgeB.shutdown();
      // Resolve runs.prepare after shutdown has started
      resolvePrepare(makePrepared());
      await shutdownPromise;
      await Promise.allSettled([openB]);
      await new Promise((r) => setTimeout(r, 15));

      expect(startManagedAppSpy).not.toHaveBeenCalled();
      expect(
        finishCalls.filter((call) => call.runId === "prep-run-2"),
      ).toHaveLength(1);
    });

    it("holds the 8-session slot and blocks shutdown until closing cleanup settles while rejecting closing session calls", async () => {
      const daemon = createMockDaemonClient();
      const closeGates = new Map<string, () => void>();
      let openCounter = 0;

      const bridge = createMcpBridge({
        client: daemon.client,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        stderr: new PassThrough(),
        startManagedApp: (_client, _prepared, opts): ManagedPreparedApp => {
          openCounter += 1;
          const idx = openCounter;
          return {
            ready: Promise.resolve({
              version: 1,
              appCid: APP_CID_1,
              bundleCid: BUNDLE_CID_1,
              interfaces: {
                mcp: {
                  transport: "streamable-http",
                  url: `http://127.0.0.1:${46000 + idx}/mcp`,
                },
              },
            }),
            exited: new Promise(() => {}),
            close: () => {
              if (opts.sessionId === "s1" || opts.sessionId === "s2") {
                return new Promise<void>((resolve) => {
                  closeGates.set(opts.sessionId, resolve);
                });
              }
              return Promise.resolve();
            },
          };
        },
        createDownstreamClient: () =>
          Promise.resolve(createMockDownstreamClient("slot")),
      });

      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: "tc14-closing-slot", version: "1.0.0" },
        { capabilities: {} },
      );
      await bridge.connect(serverTransport);
      await client.connect(clientTransport);
      cleanupCallbacks.push(async () => {
        for (const release of closeGates.values()) {
          release();
        }
        await client.close();
        await bridge.shutdown();
      });

      // Fill all 8 slots
      for (let i = 0; i < 8; i += 1) {
        const res = await client.callTool({
          name: "ipab_open",
          arguments: { target: `${BUNDLE_CID_1}#${i}` },
        });
        expect(res.isError).toBeFalsy();
      }
      expect(bridge.listSessions()).toHaveLength(8);

      // Start closing s1 whose managedApp.close() stays pending
      const closingS1 = client.callTool({
        name: "ipab_close_session",
        arguments: { sessionId: "s1" },
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(closeGates.has("s1")).toBe(true);

      // While s1 is closing:
      // 1. 9th open MUST still be rejected (slot not released prematurely)
      const ninthWhileClosing = await client.callTool({
        name: "ipab_open",
        arguments: { target: `${BUNDLE_CID_1}#9` },
      });
      expect(ninthWhileClosing.isError).toBe(true);
      expect(
        (ninthWhileClosing.content as Array<{ text: string }>)[0]!.text,
      ).toContain("Maximum concurrent managed sessions");

      // 2. ipab_list_sessions / tools/list / resources/list omit closing s1
      const listRes = await client.callTool({
        name: "ipab_list_sessions",
        arguments: {},
      });
      const listedIds = (
        JSON.parse((listRes.content as Array<{ text: string }>)[0]!.text) as {
          sessions: Array<{ sessionId: string }>;
        }
      ).sessions.map((s) => s.sessionId);
      expect(listedIds).not.toContain("s1");
      expect(listedIds).toHaveLength(7);

      const { tools } = await client.listTools();
      expect(tools.some((t) => t.name.startsWith("s1__"))).toBe(false);
      const { resources } = await client.listResources();
      expect(resources.some((r) => r.uri.startsWith("ui://s1--"))).toBe(false);

      // 3. Prefixed tool call and resource read for closing s1 fail immediately
      const callClosing = await client.callTool({
        name: "s1__show_slot",
        arguments: {},
      });
      expect(callClosing.isError).toBe(true);
      await expect(
        client.readResource({ uri: "ui://s1--slot/view" }),
      ).rejects.toThrow(/s1/);

      // Release s1 close gate -> slot is now freed and a new open succeeds
      closeGates.get("s1")!();
      closeGates.delete("s1");
      expect((await closingS1).isError).toBeFalsy();

      const afterS1Closed = await client.callTool({
        name: "ipab_open",
        arguments: { target: `${BUNDLE_CID_1}#reopened` },
      });
      expect(afterS1Closed.isError).toBeFalsy();

      // Now start closing s2 (also gated) and call shutdown() while s2 is closing
      const closingS2 = client.callTool({
        name: "ipab_close_session",
        arguments: { sessionId: "s2" },
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(closeGates.has("s2")).toBe(true);

      let shutdownSettled = false;
      const shutdownPromise = bridge.shutdown().then(() => {
        shutdownSettled = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      // shutdown() MUST wait for s2's in-flight managedApp.close()
      expect(shutdownSettled).toBe(false);

      closeGates.get("s2")!();
      closeGates.delete("s2");
      await shutdownPromise;
      expect(shutdownSettled).toBe(true);
      await Promise.allSettled([closingS2]);
      expect(bridge.listSessions()).toHaveLength(0);
    });
  },
);

describe(
  "TC-15 & TC-16: real StreamableHTTPServerTransport multi-session routing, bidirectional URI rewriting, toolMap injection, list_changed and closed-session rejection",
  { tags: ["unit", "mock"] },
  () => {
    it("routes two real HTTP MCP apps with prefixed tools, reverse-rewrites contents[].uri, escapes </script in toolMap, emits list_changed, and rejects closed session prefixes", async () => {
      const app1 = await startRealStreamableHttpApp({
        name: "open-note",
        viewUri: "ui://ipab-open-note/editor",
        html: "<html><head></head><body>app1</body></html>",
        showToolName: "show_note",
        extraTools: [
          {
            name: "update_note",
            visibility: ["model", "app"],
            readOnlyHint: false,
          },
          { name: "session_state", visibility: ["app"], readOnlyHint: true },
        ],
      });
      const app2 = await startRealStreamableHttpApp({
        name: "testcase-viewer",
        viewUri: "ui://ipab-testcase-viewer/viewer",
        html: "<html><head></head><body>app2</body></html>",
        showToolName: "show_testcase",
        extraTools: [
          { name: "session_state", visibility: ["app"], readOnlyHint: true },
          {
            name: "inspect_</script><x>",
            visibility: ["model"],
            readOnlyHint: true,
          },
        ],
      });
      cleanupCallbacks.push(async () => {
        await app1.close();
        await app2.close();
      });

      const daemon = createMockDaemonClient();
      const childrenByTarget = new Map<string, FakeChildHandle>();

      const bridge = createMcpBridge({
        client: daemon.client,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        graceMs: 50,
        stderr: new PassThrough(),
        startManagedApp: (client, prepared, opts) =>
          startManagedPreparedApp(client as never, prepared, {
            ...opts,
            spawnChild: (_cmd, args) => {
              const fake = createFakeChild(args);
              const isApp1 = opts.sessionId === "s1";
              childrenByTarget.set(opts.sessionId, fake);
              queueMicrotask(() => {
                fake.stdout.write(
                  `${JSON.stringify({
                    version: 1,
                    appCid: isApp1 ? APP_CID_1 : APP_CID_2,
                    bundleCid: isApp1 ? BUNDLE_CID_1 : BUNDLE_CID_2,
                    interfaces: {
                      mcp: {
                        transport: "streamable-http",
                        url: isApp1 ? app1.url : app2.url,
                      },
                      web: {
                        url: isApp1
                          ? "http://127.0.0.1:41111/"
                          : "http://127.0.0.1:42222/",
                      },
                    },
                  })}\n`,
                );
              });
              return fake.child;
            },
          }),
      });

      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: "tc15-16-client", version: "1.0.0" },
        { capabilities: {} },
      );

      let toolListChangedCount = 0;
      let resourceListChangedCount = 0;
      client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
        toolListChangedCount += 1;
      });
      client.setNotificationHandler(
        ResourceListChangedNotificationSchema,
        () => {
          resourceListChangedCount += 1;
        },
      );

      await bridge.connect(serverTransport);
      await client.connect(clientTransport);
      cleanupCallbacks.push(async () => {
        await client.close();
        await bridge.shutdown();
      });

      // Verify initialize capabilities declare listChanged
      const caps = client.getServerCapabilities();
      expect(caps?.tools?.listChanged).toBe(true);
      expect(caps?.resources?.listChanged).toBe(true);

      // Open App 1 -> s1
      const open1 = await client.callTool({
        name: "ipab_open",
        arguments: { target: "note-target" },
      });
      expect(open1.isError).toBeFalsy();
      const open1Data = JSON.parse(
        (open1.content as Array<{ text: string }>)[0]!.text,
      ) as Record<string, unknown>;
      expect(open1Data.sessionId).toBe("s1");
      expect(open1Data.viewTool).toBe("s1__show_note");
      expect(open1Data.resourceUri).toBe("ui://s1--ipab-open-note/editor");
      expect(String(open1Data.nextStep)).toContain("s1__show_note");

      // Open App 2 -> s2
      const open2 = await client.callTool({
        name: "ipab_open",
        arguments: { target: "testcase-target" },
      });
      expect(open2.isError).toBeFalsy();
      const open2Data = JSON.parse(
        (open2.content as Array<{ text: string }>)[0]!.text,
      ) as Record<string, unknown>;
      expect(open2Data.sessionId).toBe("s2");
      expect(open2Data.viewTool).toBe("s2__show_testcase");
      expect(open2Data.resourceUri).toBe(
        "ui://s2--ipab-testcase-viewer/viewer",
      );

      expect(toolListChangedCount).toBe(2);
      expect(resourceListChangedCount).toBe(2);

      // Inspect tools/list
      const { tools } = await client.listTools();
      const toolNames = tools.map((t) => t.name);
      expect(toolNames).toEqual(
        expect.arrayContaining([
          "ipab_open",
          "ipab_list_sessions",
          "ipab_close_session",
          "s1__show_note",
          "s1__update_note",
          "s1__session_state",
          "s2__show_testcase",
          "s2__session_state",
        ]),
      );

      const s1Show = tools.find((t) => t.name === "s1__show_note")!;
      const s1ShowMeta = s1Show._meta as
        | { ui?: { resourceUri?: string }; "ui/resourceUri"?: string }
        | undefined;
      expect(s1ShowMeta?.ui?.resourceUri).toBe(
        "ui://s1--ipab-open-note/editor",
      );
      expect(s1ShowMeta?.["ui/resourceUri"]).toBe(
        "ui://s1--ipab-open-note/editor",
      );

      const s1State = tools.find((t) => t.name === "s1__session_state")!;
      const s1StateMeta = s1State._meta as
        { ui?: { visibility?: string[] } } | undefined;
      expect(s1StateMeta?.ui?.visibility).toEqual(["app"]);

      // Inspect resources/list
      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri)).toEqual(
        expect.arrayContaining([
          "ui://s1--ipab-open-note/editor",
          "ui://s2--ipab-testcase-viewer/viewer",
        ]),
      );

      // Call s1__show_note and s2__show_testcase -> verify isolated downstream routing
      const call1 = await client.callTool({
        name: "s1__show_note",
        arguments: { query: "alpha" },
      });
      const call2 = await client.callTool({
        name: "s2__show_testcase",
        arguments: { query: "beta" },
      });
      expect((call1.content as Array<{ text: string }>)[0]!.text).toBe(
        "open-note:show_note:alpha",
      );
      expect((call2.content as Array<{ text: string }>)[0]!.text).toBe(
        "testcase-viewer:show_testcase:beta",
      );
      expect(app1.receivedToolCalls).toEqual([
        { name: "show_note", args: { query: "alpha" } },
      ]);
      expect(app2.receivedToolCalls).toEqual([
        { name: "show_testcase", args: { query: "beta" } },
      ]);

      // Read resources -> verify downstream unprefixed URI, upstream reverse-rewritten contents[].uri, CSP, and safe toolMap injection
      const read1 = await client.readResource({
        uri: "ui://s1--ipab-open-note/editor",
      });
      expect(app1.receivedResourceReads).toEqual([
        "ui://ipab-open-note/editor",
      ]);
      const item1 = read1.contents[0] as {
        uri: string;
        mimeType?: string;
        text: string;
        _meta?: { ui?: { csp?: Record<string, unknown> } };
      };
      expect(item1.uri).toBe("ui://s1--ipab-open-note/editor");
      expect(item1.mimeType).toBe(MCP_APPS_MIME_TYPE);
      expect(item1._meta?.ui?.csp).toEqual({
        connectDomains: [],
        resourceDomains: [],
        frameDomains: [],
        baseUriDomains: [],
      });

      const match1 =
        /<script id="ipab-mcp-app-config" type="application\/json">([\s\S]*?)<\/script>/.exec(
          item1.text,
        );
      expect(match1).not.toBeNull();
      expect(JSON.parse(match1![1]!)).toEqual({
        toolMap: {
          show_note: "s1__show_note",
          update_note: "s1__update_note",
          session_state: "s1__session_state",
        },
      });

      // Read App 2 -> verify </script escaping in injected JSON
      const read2 = await client.readResource({
        uri: "ui://s2--ipab-testcase-viewer/viewer",
      });
      expect(app2.receivedResourceReads).toEqual([
        "ui://ipab-testcase-viewer/viewer",
      ]);
      const item2 = read2.contents[0] as { uri: string; text: string };
      expect(item2.uri).toBe("ui://s2--ipab-testcase-viewer/viewer");
      const match2 =
        /<script id="ipab-mcp-app-config" type="application\/json">([\s\S]*?)<\/script>/.exec(
          item2.text,
        );
      expect(match2).not.toBeNull();
      expect(match2![1]).not.toContain("</script");
      expect(match2![1]).toContain("\\u003c");
      const parsed2 = JSON.parse(match2![1]!) as {
        toolMap: Record<string, string>;
      };
      expect(parsed2.toolMap["inspect_</script><x>"]).toBe(
        "s2__inspect_</script><x>",
      );
      expect(parsed2.toolMap.show_note).toBeUndefined();

      // TC-16: trigger s1 exit -> verify list_changed, removal from lists, closed-session rejection, and s2 survival
      childrenByTarget.get("s1")!.emitClose(0, null);
      await new Promise((r) => setTimeout(r, 40));

      expect(toolListChangedCount).toBe(3);
      expect(resourceListChangedCount).toBe(3);

      const { tools: afterTools } = await client.listTools();
      expect(afterTools.some((t) => t.name.startsWith("s1__"))).toBe(false);
      expect(afterTools.some((t) => t.name === "s2__show_testcase")).toBe(true);

      const { resources: afterResources } = await client.listResources();
      expect(afterResources.some((r) => r.uri.startsWith("ui://s1--"))).toBe(
        false,
      );
      expect(
        afterResources.some(
          (r) => r.uri === "ui://s2--ipab-testcase-viewer/viewer",
        ),
      ).toBe(true);

      // Closed s1 calls fail immediately
      const closedToolCall = await client.callTool({
        name: "s1__show_note",
        arguments: {},
      });
      expect(closedToolCall.isError).toBe(true);
      expect(
        (closedToolCall.content as Array<{ text: string }>)[0]!.text,
      ).toContain("s1");

      await expect(
        client.readResource({ uri: "ui://s1--ipab-open-note/editor" }),
      ).rejects.toThrow(/s1/);

      // Active s2 continues working
      const s2StillOk = await client.callTool({
        name: "s2__show_testcase",
        arguments: { query: "still-alive" },
      });
      expect(s2StillOk.isError).toBeFalsy();
      const s2ReadStillOk = await client.readResource({
        uri: "ui://s2--ipab-testcase-viewer/viewer",
      });
      expect(s2ReadStillOk.contents[0]!.uri).toBe(
        "ui://s2--ipab-testcase-viewer/viewer",
      );
    });
  },
);

describe(
  "TC-17: ipab_list_sessions, ipab_close_session, and host disconnect cleanup (stdin EOF, onclose, SIGINT/SIGTERM)",
  { tags: ["unit", "mock"] },
  () => {
    it("lists sessions, cancels s1, rejects unknown session, and SIGKILLs hung s2 after grace period on stdin EOF", async () => {
      const daemon = createMockDaemonClient();
      const children: FakeChildHandle[] = [];
      const onShutdown = vi.fn();
      const clientToBridge = new PassThrough();
      const bridgeToClient = new PassThrough();

      const bridgePromise = runMcpStdioBridge({
        client: daemon.client,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        stdin: clientToBridge,
        stdout: bridgeToClient,
        stderr: new PassThrough(),
        registerSignals: false,
        graceMs: 60,
        onShutdown,
        startManagedApp: (client, prepared, opts) =>
          startManagedPreparedApp(client as never, prepared, {
            ...opts,
            spawnChild: (_cmd, args) => {
              // s2 ignores SIGTERM to exercise grace-period SIGKILL
              const fake = createFakeChild(args, {
                ignoreSigterm: opts.sessionId === "s2",
              });
              children.push(fake);
              queueMicrotask(() => {
                fake.stdout.write(
                  `${JSON.stringify({
                    version: 1,
                    appCid: APP_CID_1,
                    bundleCid: BUNDLE_CID_1,
                    interfaces: {
                      mcp: {
                        transport: "streamable-http",
                        url: `http://127.0.0.1:${44000 + children.length}/mcp`,
                      },
                      web: {
                        url: `http://127.0.0.1:${44000 + children.length}/`,
                      },
                    },
                  })}\n`,
                );
              });
              return fake.child;
            },
          }),
        createDownstreamClient: () =>
          Promise.resolve(createMockDownstreamClient("app")),
      });

      const client = new Client(
        { name: "tc17-client", version: "1.0.0" },
        { capabilities: {} },
      );
      const clientTransport = new StreamJsonRpcTransport(
        bridgeToClient,
        clientToBridge,
      );
      await client.connect(clientTransport);

      await client.callTool({
        name: "ipab_open",
        arguments: { target: "target-1" },
      });
      await client.callTool({
        name: "ipab_open",
        arguments: { target: "target-2" },
      });

      // Verify ipab_list_sessions metadata
      const listRes = await client.callTool({
        name: "ipab_list_sessions",
        arguments: {},
      });
      const listPayload = JSON.parse(
        (listRes.content as Array<{ text: string }>)[0]!.text,
      ) as { sessions: Array<Record<string, unknown>> };
      expect(listPayload.sessions).toHaveLength(2);
      expect(listPayload.sessions[0]).toMatchObject({
        sessionId: "s1",
        target: "target-1",
        bundleCid: BUNDLE_CID_1,
        appCid: APP_CID_1,
        status: "active",
        viewTool: "s1__show_app",
        readOnly: true,
      });
      expect(typeof listPayload.sessions[0]!.openedAt).toBe("string");
      expect(typeof listPayload.sessions[0]!.webUrl).toBe("string");

      // Close s1 with mode="cancel"
      const cancelS1 = await client.callTool({
        name: "ipab_close_session",
        arguments: { sessionId: "s1", mode: "cancel" },
      });
      expect(cancelS1.isError).toBeFalsy();
      expect(daemon.finishCalls[0]!.params.cancellation).toBe(130);

      // Closing non-existent session returns isError: true
      const closeMissing = await client.callTool({
        name: "ipab_close_session",
        arguments: { sessionId: "s_not_exist" },
      });
      expect(closeMissing.isError).toBe(true);

      // Only s2 remains
      const listAfter = await client.callTool({
        name: "ipab_list_sessions",
        arguments: {},
      });
      const afterPayload = JSON.parse(
        (listAfter.content as Array<{ text: string }>)[0]!.text,
      ) as { sessions: Array<{ sessionId: string }> };
      expect(afterPayload.sessions.map((s) => s.sessionId)).toEqual(["s2"]);

      // Trigger stdin EOF -> bridge enters closing, sends SIGTERM then SIGKILL to hung s2, finishes run, calls onShutdown
      clientToBridge.end();
      await bridgePromise;

      expect(children[1]!.signals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(daemon.finishCalls).toHaveLength(2);
      expect(onShutdown).toHaveBeenCalledTimes(1);
    });

    it("rejects new ipab_open when closing and cleans up on Server.onclose", async () => {
      const daemon = createMockDaemonClient();
      const onShutdown = vi.fn();
      const closeSpy = vi.fn(() => Promise.resolve());

      const bridge = createMcpBridge({
        client: daemon.client,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        resolveTarget: (t) => Promise.resolve(t),
        stderr: new PassThrough(),
        onShutdown,
        startManagedApp: (): ManagedPreparedApp => ({
          ready: Promise.resolve({
            version: 1,
            appCid: APP_CID_1,
            bundleCid: BUNDLE_CID_1,
            interfaces: {
              mcp: {
                transport: "streamable-http",
                url: "http://127.0.0.1:45001/mcp",
              },
            },
          }),
          exited: new Promise(() => {}),
          close: closeSpy,
        }),
        createDownstreamClient: () =>
          Promise.resolve(createMockDownstreamClient("onclose")),
      });

      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const client = new Client(
        { name: "tc17-onclose", version: "1.0.0" },
        { capabilities: {} },
      );
      await bridge.connect(serverTransport);
      await client.connect(clientTransport);

      await client.callTool({
        name: "ipab_open",
        arguments: { target: BUNDLE_CID_1 },
      });

      // Closing client transport triggers Server.onclose -> bridge.shutdown()
      await client.close();
      await new Promise((r) => setTimeout(r, 30));

      expect(bridge.isClosing()).toBe(true);
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(onShutdown).toHaveBeenCalledTimes(1);
    });

    it("cleans up on SIGINT signal when registerSignals is enabled", async () => {
      const daemon = createMockDaemonClient();
      const onShutdown = vi.fn();
      const clientToBridge = new PassThrough();
      const bridgeToClient = new PassThrough();

      const bridgePromise = runMcpStdioBridge({
        client: daemon.client,
        defaultSwarm: "local",
        resolveSwarm: (ref) => ref,
        stdin: clientToBridge,
        stdout: bridgeToClient,
        stderr: new PassThrough(),
        registerSignals: true,
        onShutdown,
      });

      await new Promise((r) => setTimeout(r, 20));
      process.emit("SIGINT");
      await bridgePromise;

      expect(onShutdown).toHaveBeenCalledTimes(1);
    });
  },
);

describe("ipab mcp CLI command guards", { tags: ["unit"] }, () => {
  const createCaptureIO = () => {
    const out: string[] = [];
    const err: string[] = [];
    const io: IO = {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      tty: false,
      confirm: () => Promise.resolve(false),
    };
    return { io, out, err };
  };

  it("prints help for ipab mcp --help and rejects --json and extra positional arguments", async () => {
    const helpCap = createCaptureIO();
    expect(await runCli(["mcp", "--help"], helpCap.io)).toBe(0);
    expect(helpCap.out.join("\n")).toContain(
      "Usage: ipab [GLOBAL_OPTIONS] mcp",
    );

    const jsonCap = createCaptureIO();
    expect(await runCli(["--json", "mcp"], jsonCap.io)).toBe(2);
    expect(jsonCap.err.join("\n")).toContain("--json is not supported for mcp");

    const posCap = createCaptureIO();
    expect(await runCli(["mcp", "unexpected"], posCap.io)).toBe(2);
    expect(posCap.err.join("\n")).toContain("Error:");
  });
});

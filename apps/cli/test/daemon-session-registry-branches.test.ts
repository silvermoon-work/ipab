import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  ErrorCode,
  McpError,
  type CallToolResult,
  type ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MAX_OPEN_DESCRIPTOR_LINE_BYTES } from "../src/cli-daemon.js";
import { HostError } from "../src/host-error.js";
import {
  DEFAULT_MAX_MANAGED_SESSIONS,
  defaultCreateDownstreamClient,
  defaultIsProcessAlive,
  SESSIONS_PERSIST_FILE,
  SessionRegistry,
  summarizeToolsForInline,
  validateJsonSchema,
  type DownstreamMcpClient,
  type ManagedDaemonApp,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { MCP_APPS_MIME_TYPE } from "../src/daemon-mcp-shell.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import {
  FAKE_APP_CID,
  FAKE_BUNDLE_CID,
  FAKE_VIEW_URI,
  FakeDownstreamApp,
  FakeSessionRunHost,
  fakeManagedApp,
} from "./daemon-mcp-harness.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function makeTempDir(prefix = "dsr-branch"): Promise<string> {
  const dir = resolve(".test-work", `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res));
  });
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", () => {
      res();
    });
  });
  cleanups.push(
    () =>
      new Promise<void>((res) => {
        server.close(() => {
          res();
        });
      }),
  );
  const addr = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${addr.port}/mcp` };
}

function makeSimpleClient(
  overrides: Partial<DownstreamMcpClient> = {},
): DownstreamMcpClient {
  return {
    listTools: () => Promise.resolve({ tools: [] }),
    listResources: () => Promise.resolve({ resources: [] }),
    callTool: () =>
      Promise.resolve({
        content: [{ type: "text", text: "ok" }],
      } as CallToolResult),
    readResource: () => Promise.resolve({ contents: [] } as ReadResourceResult),
    close: () => Promise.resolve(),
    ...overrides,
  };
}

describe("owned legacy App startup failures", { tags: ["unit"] }, () => {
  it.each([
    {
      name: "invalid descriptor",
      script:
        'process.stdout.write("not-json\\n"); setInterval(() => {}, 1000);',
      message: "Invalid OpenDescriptor",
    },
    {
      name: "oversized unterminated descriptor",
      script: `process.stdout.write("x".repeat(${String(MAX_OPEN_DESCRIPTOR_LINE_BYTES + 1)})); setInterval(() => {}, 1000);`,
      message: "descriptor line exceeded",
    },
    {
      name: "oversized complete descriptor",
      script: `process.stdout.write("x".repeat(${String(MAX_OPEN_DESCRIPTOR_LINE_BYTES + 1)}) + "\\n"); setInterval(() => {}, 1000);`,
      message: "descriptor line exceeded",
    },
    {
      name: "invalid IPC frame",
      script: 'process.send("invalid-frame"); setInterval(() => {}, 1000);',
      message: "Invalid IPAB context frame",
    },
    {
      name: "duplicate pending request",
      script:
        'const frame = { version: 1, id: 100, operation: "wait" }; process.send(frame); process.send(frame); setInterval(() => {}, 1000);',
      message: "capacity or identity violation",
    },
    {
      name: "request capacity exceeded",
      script:
        'for (let id = 100; id < 133; id++) process.send({ version: 1, id, operation: "wait" }); setInterval(() => {}, 1000);',
      message: "capacity or identity violation",
    },
    {
      name: "early process exit",
      script: "process.exit(7);",
      message: "App exited before emitting OpenDescriptor",
    },
    {
      name: "classified IPC error",
      script: `
        const assert = require("node:assert/strict");
        process.channel.ref();
        process.on("message", (frame) => {
          if (frame.id !== 100) return;
          assert.equal(frame.errorCode, "FIXTURE_REJECTED");
          process.exit(7);
        });
        process.send({ version: 1, id: 100, operation: "reject" });
      `,
      message: "App exited before emitting OpenDescriptor",
    },
  ])(
    "rejects $name and finalizes only its owned run",
    { timeout: 10_000 },
    async ({ script, message }) => {
      const stateDir = await makeTempDir("legacy-startup");
      const entryPath = join(stateDir, "app.cjs");
      await writeFile(entryPath, script);
      const backing = new FakeSessionRunHost({ descriptor: { entryPath } });
      const runHost: SessionRunHost = {
        prepareRun: (params) => backing.prepareRun(params),
        runIpc: (_runId, operation, _args, signal) => {
          if (operation === "handshake") {
            return Promise.resolve({
              abiVersion: 1,
              appCid: FAKE_APP_CID,
              capabilities: ["vfs", "output", "raw-block"],
            });
          }
          if (operation === "reject") {
            return Promise.reject(
              new HostError("Request rejected", 1, "FIXTURE_REJECTED"),
            );
          }
          if (operation === "wait") {
            return new Promise((_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  reject(new Error("Request cancelled"));
                },
                { once: true },
              );
            });
          }
          return Promise.resolve(FAKE_APP_CID);
        },
        finishRun: (runId, params) => backing.finishRun(runId, params),
        cancelRun: (runId, params) => backing.cancelRun(runId, params),
      };
      const registry = new SessionRegistry({
        stateDir,
        runHost,
        startupTimeoutMs: 5_000,
        graceMs: 50,
      });
      cleanups.push(() => registry.shutdown());
      await expect(registry.execSession({ app: FAKE_APP_CID })).rejects.toThrow(
        message,
      );
      expect(registry.listSessions()).toEqual([]);
      const finalized = [...backing.finished, ...backing.cancelled];
      expect(finalized).toHaveLength(1);
      expect(finalized[0]?.runId).toBe(backing.prepared[0]?.runId);
    },
  );
});

describe("session registry utility helpers", { tags: ["unit"] }, () => {
  it("defaultIsProcessAlive handles invalid PIDs, alive/dead PIDs, and EPERM", () => {
    expect(defaultIsProcessAlive(0)).toBe(false);
    expect(defaultIsProcessAlive(-10)).toBe(false);
    expect(defaultIsProcessAlive(1.5)).toBe(false);
    expect(defaultIsProcessAlive(Number.NaN)).toBe(false);
    expect(defaultIsProcessAlive(process.pid)).toBe(true);
    expect(defaultIsProcessAlive(999_999_999)).toBe(false);

    const killSpy = vi.spyOn(process, "kill");
    killSpy.mockImplementationOnce(() => {
      const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    });
    expect(defaultIsProcessAlive(4242)).toBe(true);

    killSpy.mockImplementationOnce(() => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw "non-object error";
    });
    expect(defaultIsProcessAlive(4243)).toBe(false);
  });

  it("parses maxSessions from explicit option, env var, and default fallback", async () => {
    const stateDir = await makeTempDir("max-sessions");
    expect(new SessionRegistry({ stateDir, maxSessions: 3 }).maxSessions).toBe(
      3,
    );
    expect(
      new SessionRegistry({
        stateDir,
        maxSessions: 0,
        env: { IPAB_MAX_MANAGED_SESSIONS: "5" },
      }).maxSessions,
    ).toBe(5);
    expect(
      new SessionRegistry({
        stateDir,
        env: { IPAB_MAX_MANAGED_SESSIONS: "not-a-number" },
      }).maxSessions,
    ).toBe(DEFAULT_MAX_MANAGED_SESSIONS);
    expect(
      new SessionRegistry({
        stateDir,
        env: { IPAB_MAX_MANAGED_SESSIONS: "  " },
      }).maxSessions,
    ).toBe(DEFAULT_MAX_MANAGED_SESSIONS);
  });

  it("summarizeToolsForInline switches from full schema to parameter names above 8 tools", () => {
    const makeTool = (i: number, withProps = true) => ({
      name: `t${i}`,
      description: `tool ${i}`,
      inputSchema: withProps
        ? { type: "object", properties: { a: { type: "string" } } }
        : { type: "object" },
      visibility: ["model"],
    });

    const small = summarizeToolsForInline([makeTool(1)]);
    expect(small[0]!.inputSchema).toBeDefined();
    expect(small[0]!.parameters).toBeUndefined();

    const large = summarizeToolsForInline(
      Array.from({ length: 9 }, (_, idx) => makeTool(idx, idx !== 0)),
    );
    expect(large[0]!.parameters).toEqual([]);
    expect(large[0]!.inputSchema).toBeUndefined();
    expect(large[1]!.parameters).toEqual(["a"]);
  });

  it("validateJsonSchema covers types, const, enum, string/number/array/object constraints, and combinators", () => {
    // const & enum
    expect(validateJsonSchema({ const: "x" }, "x").valid).toBe(true);
    expect(validateJsonSchema({ const: "x" }, "y").valid).toBe(false);
    expect(validateJsonSchema({ enum: [1, "a"] }, "a").valid).toBe(true);
    expect(validateJsonSchema({ enum: [1, "a"] }, 2).valid).toBe(false);

    // primitive & union types
    expect(validateJsonSchema({ type: "null" }, null).valid).toBe(true);
    expect(validateJsonSchema({ type: "null" }, 0).valid).toBe(false);
    expect(validateJsonSchema({ type: "boolean" }, true).valid).toBe(true);
    expect(validateJsonSchema({ type: "number" }, 1.5).valid).toBe(true);
    expect(validateJsonSchema({ type: "number" }, Number.NaN).valid).toBe(
      false,
    );
    expect(validateJsonSchema({ type: "integer" }, 4).valid).toBe(true);
    expect(validateJsonSchema({ type: "integer" }, 4.2).valid).toBe(false);
    expect(validateJsonSchema({ type: "array" }, [1]).valid).toBe(true);
    expect(validateJsonSchema({ type: "object" }, {}).valid).toBe(true);
    expect(validateJsonSchema({ type: "object" }, []).valid).toBe(false);
    expect(validateJsonSchema({ type: "custom-unknown" }, 123).valid).toBe(
      true,
    );
    expect(validateJsonSchema({ type: ["string", "null"] }, null).valid).toBe(
      true,
    );
    expect(validateJsonSchema({ type: ["string", "null"] }, 42).valid).toBe(
      false,
    );

    // string constraints including invalid regex ignored
    const strSchema = {
      type: "string",
      minLength: 2,
      maxLength: 4,
      pattern: "^[a-z]+$",
    };
    expect(validateJsonSchema(strSchema, "abc").valid).toBe(true);
    const badStr = validateJsonSchema(strSchema, "1");
    expect(badStr.valid).toBe(false);
    expect(badStr.errors.length).toBeGreaterThanOrEqual(2);
    expect(validateJsonSchema(strSchema, "abcdef").valid).toBe(false);
    expect(
      validateJsonSchema({ type: "string", pattern: "[" }, "abc").valid,
    ).toBe(true);

    // number constraints
    const numSchema = {
      type: "number",
      minimum: 1,
      maximum: 10,
      exclusiveMinimum: 1,
      exclusiveMaximum: 10,
    };
    expect(validateJsonSchema(numSchema, 5).valid).toBe(true);
    expect(validateJsonSchema(numSchema, 0).errors.length).toBe(2);
    expect(validateJsonSchema(numSchema, 11).errors.length).toBe(2);
    expect(validateJsonSchema(numSchema, 1).errors.length).toBe(1);
    expect(validateJsonSchema(numSchema, 10).errors.length).toBe(1);

    // array constraints
    const arrSchema = {
      type: "array",
      minItems: 1,
      maxItems: 2,
      items: { type: "integer" },
    };
    expect(validateJsonSchema(arrSchema, [1, 2]).valid).toBe(true);
    expect(validateJsonSchema(arrSchema, []).valid).toBe(false);
    expect(validateJsonSchema(arrSchema, [1, 2, 3]).valid).toBe(false);
    expect(validateJsonSchema(arrSchema, [1, "bad"]).valid).toBe(false);

    // object additionalProperties schema vs false
    const objSchema = {
      type: "object",
      required: ["a"],
      properties: { a: { type: "string" } },
      additionalProperties: { type: "integer" },
    };
    expect(validateJsonSchema(objSchema, { a: "ok", extra: 3 }).valid).toBe(
      true,
    );
    expect(validateJsonSchema(objSchema, { a: "ok", extra: "no" }).valid).toBe(
      false,
    );
    expect(
      validateJsonSchema(
        { type: "object", properties: {}, additionalProperties: false },
        { extra: 1 },
      ).valid,
    ).toBe(false);

    // allOf, anyOf, oneOf
    expect(
      validateJsonSchema(
        {
          allOf: [{ type: "number", minimum: 2 }, { maximum: 5 }],
        },
        3,
      ).valid,
    ).toBe(true);
    expect(
      validateJsonSchema(
        {
          allOf: [{ type: "number", minimum: 2 }, { maximum: 5 }],
        },
        6,
      ).valid,
    ).toBe(false);
    expect(
      validateJsonSchema(
        { anyOf: [{ type: "string" }, { type: "integer" }] },
        true,
      ).valid,
    ).toBe(false);
    expect(
      validateJsonSchema(
        { oneOf: [{ type: "number", minimum: 0 }, { type: "integer" }] },
        2,
      ).valid,
    ).toBe(false);
    expect(
      validateJsonSchema(
        { oneOf: [{ type: "string" }, { type: "boolean" }] },
        "ok",
      ).valid,
    ).toBe(true);
  });
});

describe(
  "defaultCreateDownstreamClient over loopback HTTP",
  { tags: ["unit"] },
  () => {
    it("connects, lists tools/resources, calls tools, reads resources, and closes", async () => {
      const { url } = await startHttpServer(async (req, res) => {
        const mcpServer = new McpServer({ name: "tiny-app", version: "1.0.0" });
        mcpServer.registerTool(
          "echo",
          {
            description: "Echo input",
            inputSchema: { text: z.string().optional() },
          },
          ({ text }) => ({
            content: [{ type: "text", text: text ?? "empty" }],
          }),
        );
        mcpServer.registerResource(
          "main-view",
          FAKE_VIEW_URI,
          { mimeType: MCP_APPS_MIME_TYPE },
          () => ({
            contents: [
              {
                uri: FAKE_VIEW_URI,
                mimeType: MCP_APPS_MIME_TYPE,
                text: "<html>ok</html>",
              },
            ],
          }),
        );
        const transport = new StreamableHTTPServerTransport({});
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res);
        await mcpServer.close();
      });

      const controller = new AbortController();
      const client = await defaultCreateDownstreamClient(
        url,
        {},
        { signal: controller.signal, timeoutMs: 2_000 },
      );
      cleanups.push(() => client.close());

      const tools = await client.listTools({ signal: controller.signal });
      expect(tools.tools.map((t) => t.name)).toEqual(["echo"]);

      const resources = await client.listResources({
        signal: controller.signal,
      });
      expect(resources.resources.map((r) => r.uri)).toEqual([FAKE_VIEW_URI]);

      const withArgs = await client.callTool(
        { name: "echo", arguments: { text: "hello" } },
        { signal: controller.signal, timeoutMs: 2_000 },
      );
      expect(withArgs.content[0]).toMatchObject({
        type: "text",
        text: "hello",
      });

      const withoutArgs = await client.callTool({ name: "echo" });
      expect(withoutArgs.content[0]).toMatchObject({
        type: "text",
        text: "empty",
      });

      const view = await client.readResource(
        { uri: FAKE_VIEW_URI },
        { signal: controller.signal, timeoutMs: 2_000 },
      );
      expect(view.contents[0]).toMatchObject({ text: "<html>ok</html>" });

      await client.close();
    });

    it("returns empty resources on MethodNotFound and rethrows other listResources errors", async () => {
      let resourceErrorCode: number = ErrorCode.MethodNotFound;
      const { url } = await startHttpServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req as AsyncIterable<Buffer | string>) {
          chunks.push(
            typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk,
          );
        }
        const raw = Buffer.concat(chunks).toString("utf8");
        const msg = raw
          ? (JSON.parse(raw) as { id?: number; method?: string })
          : {};
        if (req.method === "GET") {
          res.writeHead(405).end();
          return;
        }
        if (msg.method === "initialize") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: {},
                serverInfo: { name: "mock-rpc", version: "1.0.0" },
              },
            }),
          );
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === "resources/list") {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: resourceErrorCode, message: "resources error" },
            }),
          );
          return;
        }
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      });

      const client = await defaultCreateDownstreamClient(url, {}, {});
      cleanups.push(() => client.close());

      expect(await client.listResources()).toEqual({ resources: [] });

      resourceErrorCode = ErrorCode.InternalError;
      await expect(client.listResources()).rejects.toBeInstanceOf(McpError);
    });
  },
);

describe(
  "SessionRegistry init persistence and recovery",
  { tags: ["unit"] },
  () => {
    it("handles missing, malformed, and mixed persisted session records", async () => {
      const stateDir = await makeTempDir("init-recovery");

      // 1. Missing file -> empty
      const emptyReg = new SessionRegistry({ stateDir });
      await emptyReg.init();
      expect(emptyReg.listSessions()).toEqual([]);

      const daemonDir = await privateDirectory(stateDir, "swarm-daemon");

      // 2. Non-record file
      await writePrivate(daemonDir, SESSIONS_PERSIST_FILE, "not-an-object");
      const badRoot = new SessionRegistry({ stateDir });
      await expect(badRoot.init()).rejects.toMatchObject({
        code: "INVALID_SESSION_STATE",
      });

      // 3. Non-array sessions with nextSessionNumber
      await writePrivate(daemonDir, SESSIONS_PERSIST_FILE, {
        v: 1,
        nextSessionNumber: 12,
        sessions: "oops",
      });
      const nonArray = new SessionRegistry({ stateDir });
      await expect(nonArray.init()).rejects.toMatchObject({
        code: "INVALID_SESSION_STATE",
      });

      for (const invalid of [
        null,
        { sessionId: 123 },
        { sessionId: "s1", status: "invalid" },
      ]) {
        await writePrivate(daemonDir, SESSIONS_PERSIST_FILE, {
          v: 2,
          sessions: [invalid],
        });
        await expect(
          new SessionRegistry({ stateDir }).init(),
        ).rejects.toMatchObject({ code: "INVALID_SESSION_STATE" });
      }

      // 4. Rich mixed records
      await writePrivate(daemonDir, SESSIONS_PERSIST_FILE, {
        v: 1,
        nextSessionNumber: 2,
        sessions: [
          {
            sessionId: "s1",
            mode: "open",
            origin: "daemon",
            status: "finished",
          },
          {
            sessionId: "s2",
            mode: "open",
            origin: "daemon",
            status: "active",
            pid: 1001,
            mcpUrl: "http://127.0.0.1:1/mcp",
            checkpoints: [
              { bundleCid: FAKE_BUNDLE_CID, revision: 1 },
              { invalid: true },
            ],
          },
          {
            sessionId: "s3",
            mode: "exec",
            origin: "daemon",
            status: "active",
            pid: 1002,
            mcpUrl: "",
          },
          {
            sessionId: "s4",
            mode: "open",
            origin: "daemon",
            status: "active",
            pid: 9999,
          },
          {
            sessionId: "s5",
            mode: "open",
            origin: "cli",
            status: "active",
            pid: 1003,
            target: FAKE_BUNDLE_CID,
            bundleCid: FAKE_BUNDLE_CID,
            appCid: FAKE_APP_CID,
            runId: "run-5",
            readOnly: true,
            webUrl: "http://127.0.0.1:5/",
            mcpUrl: "http://127.0.0.1:5/mcp",
            viewUri: FAKE_VIEW_URI,
            revision: 7,
            openedAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:01:00.000Z",
          },
          {
            sessionId: "s20",
            mode: "open",
            origin: "cli",
            status: "crashed",
            pid: null,
            error: "prior crash",
          },
        ],
      });

      const alivePids = new Set([1001, 1002, 1003]);
      const reg = new SessionRegistry({
        stateDir,
        isProcessAlive: (pid) => alivePids.has(pid),
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      await reg.init();

      const listed = reg.listSessions();
      expect(listed.map((s) => `${s.sessionId}:${s.status}`)).toEqual([
        "s2:disconnected",
        "s3:disconnected",
        "s4:interrupted",
        "s5:disconnected",
        "s20:crashed",
      ]);
      expect(
        reg.listSessions({ includeCrashed: false }).map((s) => s.sessionId),
      ).toEqual(["s2", "s3", "s4", "s5"]);
      expect(reg.counts()).toEqual({
        activeSessions: 0,
        detachedSessions: 0,
        crashedSessions: 1,
        disconnectedSessions: 3,
        interruptedSessions: 1,
      });
      expect(reg.hasActiveWork()).toBe(false);

      // Next allocated ID advances past s20
      const next = await reg.registerCliSession({ mode: "exec" });
      expect(next.sessionId).toBe("s21");
    });

    it("logs a diagnostic if persisting sessions.json fails", async () => {
      const dir = await makeTempDir("persist-fail");
      // Place a regular file at swarm-daemon so writePrivate cannot create a directory there
      await writeFile(join(dir, "swarm-daemon"), "blocker", "utf8");
      const diagnostics: string[] = [];
      const reg = new SessionRegistry({
        stateDir: dir,
        onDiagnostic: (text) => diagnostics.push(text),
      });
      await reg.registerCliSession({ mode: "exec" });
      expect(
        diagnostics.some((d) => d.includes("Failed to persist sessions.json")),
      ).toBe(true);
    });
  },
);

describe(
  "SessionRegistry downstream connection, discovery, and visibility",
  { tags: ["unit"] },
  () => {
    it("handles SESSION_CLOSED, SESSION_NO_MCP, concurrent connect coalescing, and discovery races", async () => {
      const stateDir = await makeTempDir("downstream-conn");

      // 1. SESSION_NO_MCP
      const noMcpReg = new SessionRegistry({ stateDir });
      const sNoMcp = await noMcpReg.registerCliSession({ mode: "exec" });
      await expect(
        noMcpReg.callTool(sNoMcp.sessionId, "any"),
      ).rejects.toMatchObject({
        code: "SESSION_NO_MCP",
      });

      // 2. Concurrent connect coalescing + tool/resource metadata parsing
      let connectCalls = 0;
      let resolveConnect!: (client: DownstreamMcpClient) => void;
      const client = makeSimpleClient({
        listTools: () =>
          Promise.resolve({
            tools: [
              {
                name: "writable_tool",
                inputSchema: "invalid-schema" as unknown as {
                  type: "object";
                },
                annotations: { readOnlyHint: false },
                _meta: { ui: { visibility: [123] } },
              },
              {
                name: "app_only",
                description: "app internal",
                inputSchema: { type: "object", properties: {} },
                _meta: { ui: { visibility: ["app"] } },
              },
            ],
          }),
        listResources: () =>
          Promise.resolve({
            resources: [
              {
                uri: "file:///ignored.txt",
                name: "ignored",
              },
              {
                uri: FAKE_VIEW_URI,
                name: "Main",
                description: "Main view",
                mimeType: MCP_APPS_MIME_TYPE,
              },
            ],
          }),
      });
      const reg = new SessionRegistry({
        stateDir,
        createDownstreamClient: () => {
          connectCalls += 1;
          return new Promise<DownstreamMcpClient>((res) => {
            resolveConnect = res;
          });
        },
      });
      // Register without mcpUrl first, then add mcpUrl via heartbeat so we control concurrent calls
      const s1 = await reg.registerCliSession({ mode: "open" });
      await reg.heartbeatCliSession(s1.sessionId, {
        mcpUrl: "http://127.0.0.1:99/mcp",
      });
      const p1 = reg.inspectSession(s1.sessionId);
      const p2 = reg.inspectSession(s1.sessionId);
      resolveConnect(client);
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(connectCalls).toBe(1);
      expect(r1.session.readOnly).toBe(false);
      expect(r1.tools.map((t) => t.name)).toEqual(["writable_tool"]);
      expect(r2.views).toEqual([
        {
          uri: FAKE_VIEW_URI,
          name: "Main",
          description: "Main view",
          mimeType: MCP_APPS_MIME_TYPE,
        },
      ]);

      // 3. Status transitions to crashed while connecting -> closes newly created client
      let closedOnRace = 0;
      let resolveRaceConnect!: (c: DownstreamMcpClient) => void;
      const raceReg = new SessionRegistry({
        stateDir,
        createDownstreamClient: () =>
          new Promise<DownstreamMcpClient>((res) => {
            resolveRaceConnect = res;
          }),
      });
      const s2 = await raceReg.registerCliSession({ mode: "open" });
      await raceReg.heartbeatCliSession(s2.sessionId, {
        mcpUrl: "http://127.0.0.1:100/mcp",
      });
      const connectRace = raceReg.inspectSession(s2.sessionId);
      await raceReg.unregisterCliSession(s2.sessionId, { crashed: true });
      resolveRaceConnect(
        makeSimpleClient({
          close: () => {
            closedOnRace += 1;
            return Promise.resolve();
          },
        }),
      );
      await expect(connectRace).rejects.toMatchObject({
        code: "SESSION_CLOSED",
      });
      expect(closedOnRace).toBe(1);

      // 4. Status transitions to crashed during listTools discovery -> closes client
      let closedOnDiscoveryRace = 0;
      let resolveTools!: (v: { tools: [] }) => void;
      const discRaceReg = new SessionRegistry({
        stateDir,
        createDownstreamClient: () =>
          Promise.resolve(
            makeSimpleClient({
              listTools: () =>
                new Promise((res) => {
                  resolveTools = res;
                }),
              close: () => {
                closedOnDiscoveryRace += 1;
                return Promise.resolve();
              },
            }),
          ),
      });
      const s3 = await discRaceReg.registerCliSession({ mode: "open" });
      await discRaceReg.heartbeatCliSession(s3.sessionId, {
        mcpUrl: "http://127.0.0.1:101/mcp",
      });
      const discRace = discRaceReg.inspectSession(s3.sessionId);
      await new Promise((r) => setTimeout(r, 15));
      await discRaceReg.unregisterCliSession(s3.sessionId, { crashed: true });
      resolveTools({ tools: [] });
      await expect(discRace).rejects.toMatchObject({ code: "SESSION_CLOSED" });
      expect(closedOnDiscoveryRace).toBe(1);

      // 5. Timeout during connect triggers withTimeout rejection
      const timeoutReg = new SessionRegistry({
        stateDir,
        startupTimeoutMs: 30,
        createDownstreamClient: (_url, _caps, opts) =>
          new Promise<DownstreamMcpClient>((_res, rej) => {
            opts.signal?.addEventListener("abort", () => {
              const reason: unknown = opts.signal?.reason;
              rej(reason instanceof Error ? reason : new Error("aborted"));
            });
          }),
      });
      const s4 = await timeoutReg.registerCliSession({ mode: "open" });
      await timeoutReg.heartbeatCliSession(s4.sessionId, {
        mcpUrl: "http://127.0.0.1:102/mcp",
      });
      await expect(timeoutReg.inspectSession(s4.sessionId)).rejects.toThrow(
        /timed out/i,
      );
    });
  },
);

describe(
  "SessionRegistry open, exec, capacity, and launch failure cleanup",
  { tags: ["unit"] },
  () => {
    it("throws DAEMON_UNAVAILABLE when runHost is missing", async () => {
      const stateDir = await makeTempDir("no-runhost");
      const reg = new SessionRegistry({ stateDir });
      await expect(
        reg.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
      await expect(
        reg.execSession({ app: FAKE_APP_CID }),
      ).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });
    });

    it("supports web-only openSession, descriptor overrides, app/swarm/refresh/openBrowser options, and capacity slots", async () => {
      const stateDir = await makeTempDir("open-options");
      const runHost = new FakeSessionRunHost();
      const reg = new SessionRegistry({
        stateDir,
        maxSessions: 2,
        runHost,
        resolveTarget: (input) => Promise.resolve(`resolved:${input}`),
        startManagedApp: () => ({
          pid: 5555,
          ready: Promise.resolve({
            version: 1,
            appCid:
              "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
            bundleCid: FAKE_BUNDLE_CID,
            interfaces: {
              web: { url: "http://127.0.0.1:8080/" },
            },
          }),
          exited: new Promise(() => {}),
          close: () => Promise.resolve(),
        }),
      });

      // Pre-register "s1" so allocateSessionId must skip it
      await reg.registerCliSession({ sessionId: " s1 ", mode: "exec" });

      const opened = await reg.openSession(
        {
          target: "my-target",
          app: "my-app",
          swarm: "local",
          refresh: true,
          openBrowser: true,
        },
        "vp-1",
      );
      expect(opened.session.sessionId).toBe("s2");
      expect(opened.session.webUrl).toBe("http://127.0.0.1:8080/");
      expect(opened.tools).toEqual([]);
      expect(runHost.prepared[0]).toMatchObject({
        origin: "open",
        targetCid: "resolved:my-target",
      });

      // Capacity reached
      await expect(reg.execSession({ app: "other-app" })).rejects.toMatchObject(
        { code: "MAX_SESSIONS_REACHED" },
      );

      await reg.shutdown();
    });

    it("cleans up on startManagedApp throw, ready rejection, and prepareRun failure", async () => {
      const stateDir = await makeTempDir("launch-cleanup");
      const runHost = new FakeSessionRunHost();

      // 1. startManagedApp throws synchronously -> runHost.cancelRun called
      const regSyncThrow = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => {
          throw new Error("spawn boom");
        },
      });
      await expect(
        regSyncThrow.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toThrow("spawn boom");
      expect(runHost.cancelled).toHaveLength(1);
      expect(regSyncThrow.listSessions()).toEqual([]);

      // 2. ready rejects -> managedApp.close({ cancel: true }) called
      let closedWithCancel = false;
      const regReadyFail = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => ({
          pid: 123,
          ready: Promise.reject(new Error("ready failed")),
          exited: Promise.resolve({
            code: 1,
            signal: null,
            exitCode: 1,
            cancelled: true,
            outputCid: null,
          }),
          close: (opts) => {
            closedWithCancel = opts?.cancel === true;
            return Promise.resolve();
          },
        }),
      });
      await expect(
        regReadyFail.execSession({
          app: FAKE_APP_CID,
          swarm: "local",
          argv: ["--x"],
          refresh: true,
          openBrowser: false,
        }),
      ).rejects.toThrow("ready failed");
      expect(closedWithCancel).toBe(true);
      expect(regReadyFail.listSessions()).toEqual([]);

      // 3. prepareRun rejects -> capacity slot released and hasActiveWork is false
      const failingRunHost: SessionRunHost = {
        ...runHost,
        prepareRun: () => Promise.reject(new Error("prepare failed")),
        runIpc: () => Promise.resolve({}),
        finishRun: runHost.finishRun.bind(runHost),
        cancelRun: runHost.cancelRun.bind(runHost),
      };
      const regPrepFail = new SessionRegistry({
        stateDir,
        runHost: failingRunHost,
        resolveTarget: (x) => Promise.resolve(x),
      });
      await expect(
        regPrepFail.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toThrow("prepare failed");
      expect(regPrepFail.hasActiveWork()).toBe(false);
    });
  },
);

describe(
  "SessionRegistry CLI sessions, viewports, viewSession, fetchViewHtml, and callTool",
  { tags: ["unit"] },
  () => {
    it("exercises CLI registration, deferred discovery diagnostic, heartbeat, and unregister", async () => {
      const stateDir = await makeTempDir("cli-sessions");
      const diagnostics: string[] = [];
      const reg = new SessionRegistry({
        stateDir,
        onDiagnostic: (text) => diagnostics.push(text),
        createDownstreamClient: () =>
          Promise.reject(new Error("not ready yet")),
      });

      const s = await reg.registerCliSession({
        mode: "open",
        mcpUrl: "http://127.0.0.1:1/mcp",
        webUrl: "http://127.0.0.1:1/",
        pid: process.pid,
      });
      expect(
        diagnostics.some((d) =>
          d.includes("Deferred downstream MCP discovery"),
        ),
      ).toBe(true);

      const hb = await reg.heartbeatCliSession(s.sessionId, {
        revision: 4,
        webUrl: "http://127.0.0.1:2/",
        mcpUrl: "http://127.0.0.1:2/mcp",
        checkpoint: { bundleCid: FAKE_BUNDLE_CID, revision: 4 },
      });
      expect(hb).toEqual({ ok: true, status: "active", closeRequest: null });

      const unreg = await reg.unregisterCliSession(s.sessionId, {
        saved: true,
        outputCid: FAKE_BUNDLE_CID,
      });
      expect(unreg.status).toBe("finished");
      expect(unreg.saved).toBe(true);
      expect(unreg.outputCid).toBe(FAKE_BUNDLE_CID);

      const sCrash = await reg.registerCliSession({ mode: "exec" });
      const crashed = await reg.unregisterCliSession(sCrash.sessionId, {
        crashed: true,
      });
      expect(crashed.status).toBe("crashed");
      expect(crashed.error).toContain("exited abnormally");
    });

    it("exercises attachViewport, onViewportDisconnected, viewSession, fetchViewHtml, and callTool", async () => {
      const stateDir = await makeTempDir("views-and-tools");
      const runHost = new FakeSessionRunHost();
      const app = new FakeDownstreamApp()
        .addView({
          uri: FAKE_VIEW_URI,
          html: "<html><body>hello</body></html>",
        })
        .addView({
          uri: "ui://fake-app/plain",
          html: "plain text fallback",
          mimeType: "text/plain",
        })
        .addTool({
          name: "app_only_tool",
          visibility: ["app"],
          inputSchema: { type: "object", properties: {} },
        })
        .addTool({
          name: "checkpoint",
          inputSchema: {
            type: "object",
            properties: { note: { type: "string" } },
            additionalProperties: false,
          },
          handler: () => ({
            content: [{ type: "text", text: "cp" }],
            structuredContent: { bundleCid: FAKE_BUNDLE_CID, revision: 5 },
          }),
        })
        .addTool({
          name: "err_tool",
          inputSchema: { type: "object", properties: {} },
          handler: () => ({
            isError: true,
            content: [{ type: "text", text: "boom" }],
            structuredContent: { revision: 99 },
          }),
        })
        .addTool({
          name: "no_struct",
          inputSchema: { type: "object", properties: {} },
          handler: () => ({
            content: [{ type: "text", text: "ok" }],
          }),
        });

      const managed = fakeManagedApp({ outputCid: FAKE_BUNDLE_CID });
      const reg = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managed,
        createDownstreamClient: () => {
          const base = app.asClient();
          return Promise.resolve({
            ...base,
            readResource: async (params) => {
              if (params.uri === "ui://fake-app/blob-only") {
                return {
                  contents: [
                    {
                      uri: params.uri,
                      mimeType: "application/octet-stream",
                      blob: "AAAA",
                    },
                  ],
                };
              }
              return base.readResource(params);
            },
          });
        },
      });

      const opened = await reg.openSession({ target: FAKE_BUNDLE_CID }, "vp-a");
      const sid = opened.session.sessionId;

      // attachViewport ignores unknown id, adds second viewport on known id
      reg.attachViewport("missing", "vp-x");
      reg.attachViewport(sid, "vp-b");
      await reg.onViewportDisconnected("vp-a");
      expect(reg.listSessions()[0]!.status).toBe("active");

      // disconnecting last viewport detaches daemon session
      await reg.onViewportDisconnected("vp-b");
      expect(reg.listSessions()[0]!.status).toBe("detached");

      // viewSession re-activates detached session & validates explicit viewUri
      await expect(
        reg.viewSession(sid, "ui://fake-app/missing"),
      ).rejects.toMatchObject({ code: "VIEW_NOT_FOUND" });
      const viewed = await reg.viewSession(sid, FAKE_VIEW_URI, "vp-c");
      expect(viewed.status).toBe("active");
      expect(viewed.viewUri).toBe(FAKE_VIEW_URI);
      expect(viewed.summary).toContain("Web UI:");

      // fetchViewHtml: text/html, text/plain fallback, blob-only failure
      const htmlRes = await reg.fetchViewHtml(sid);
      expect(htmlRes.html).toContain("hello");
      const plainRes = await reg.fetchViewHtml(sid, "ui://fake-app/plain");
      expect(plainRes.html).toBe("plain text fallback");
      await expect(
        reg.fetchViewHtml(sid, "ui://fake-app/blob-only"),
      ).rejects.toMatchObject({ code: "VIEW_NOT_FOUND" });

      // callTool: caller="model" blocked on app-only, caller="app" allowed
      await expect(
        reg.callTool(sid, "app_only_tool", {}, { caller: "model" }),
      ).rejects.toMatchObject({ code: "TOOL_NOT_FOUND" });
      const appCall = await reg.callTool(
        sid,
        "app_only_tool",
        {},
        { caller: "app", viewportId: "vp-d" },
      );
      expect(appCall.tool).toBe("app_only_tool");

      // callTool: checkpoint deduplication, isError ignored, no structuredContent ignored
      await reg.callTool(sid, "checkpoint", { note: "first" });
      await reg.callTool(sid, "checkpoint", { note: "dup" });
      await reg.callTool(sid, "err_tool", {});
      await reg.callTool(sid, "no_struct", {});
      const detail = await reg.inspectSession(sid);
      expect(detail.session.revision).toBe(5);
      expect(detail.session.checkpoints).toHaveLength(1);

      // Unexpected crash transitions active -> crashed; view/fetch/call rejected
      managed.crash();
      await new Promise((r) => setTimeout(r, 20));
      await expect(reg.viewSession(sid)).rejects.toMatchObject({
        code: "SESSION_NOT_CALLABLE",
      });
      await expect(reg.fetchViewHtml(sid)).rejects.toMatchObject({
        code: "SESSION_NOT_CALLABLE",
      });
      await expect(reg.callTool(sid, "checkpoint")).rejects.toMatchObject({
        code: "SESSION_NOT_CALLABLE",
      });

      // fetchViewHtml on session with no views
      const noViewReg = new SessionRegistry({
        stateDir,
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const sNoView = await noViewReg.registerCliSession({
        mode: "exec",
        mcpUrl: "http://127.0.0.1:1/mcp",
      });
      await expect(
        noViewReg.fetchViewHtml(sNoView.sessionId),
      ).rejects.toMatchObject({ code: "VIEW_NOT_FOUND" });
    });
  },
);

describe(
  "SessionRegistry closeSession and shutdown branches",
  { tags: ["unit"] },
  () => {
    it("handles daemon finish/cancel tools, grace timeout fallback, publishOutput, concurrent close, and idempotent finished close", async () => {
      const stateDir = await makeTempDir("close-daemon");
      const runHost = new FakeSessionRunHost();
      const diagnostics: string[] = [];

      // 1. Daemon editable session with finish tool + publishOutput + exits within graceMs
      const appWithFinish = new FakeDownstreamApp().addTool({
        name: "finish",
        inputSchema: { type: "object", properties: {} },
        handler: () => ({
          content: [{ type: "text", text: "finished" }],
          structuredContent: { bundleCid: FAKE_BUNDLE_CID },
        }),
      });
      const managedAutoExit = fakeManagedApp({
        outputCid: FAKE_BUNDLE_CID,
        exitAfterMs: 15,
      });
      const reg1 = new SessionRegistry({
        stateDir,
        graceMs: 200,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managedAutoExit,
        createDownstreamClient: () => Promise.resolve(appWithFinish.asClient()),
        onDiagnostic: (t) => diagnostics.push(t),
      });
      const s1 = (
        await reg1.openSession({ target: FAKE_BUNDLE_CID, swarm: "local" })
      ).session.sessionId;

      // Editable open without save throws VALIDATION_ERROR
      await expect(reg1.closeSession({ sessionId: s1 })).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
      });

      // Concurrent closeSession calls share closingPromise immediately without duplicate publishOutput
      const close1 = reg1.closeSession({
        sessionId: s1,
        save: true,
        publishTarget: "my-doc",
      });
      const close2 = reg1.closeSession({
        sessionId: s1,
        save: true,
        publishTarget: "my-doc",
      });
      const [c1, c2] = await Promise.all([close1, close2]);
      expect(c1).toEqual(c2);
      expect(c1.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(c1.published).toEqual({ target: "my-doc", cid: FAKE_BUNDLE_CID });
      expect(runHost.published).toHaveLength(1);

      // Idempotent close on already finished session
      const c3 = await reg1.closeSession({ sessionId: s1 });
      expect(c3).toEqual(c1);

      // 2. Daemon editable session where cancel tool throws and graceMs expires on save
      const appThrowingFinish = new FakeDownstreamApp()
        .addTool({
          name: "finish",
          inputSchema: { type: "object", properties: {} },
          handler: () => Promise.reject(new Error("finish exploded")),
        })
        .addTool({
          name: "cancel",
          inputSchema: { type: "object", properties: {} },
          handler: () => Promise.reject(new Error("cancel exploded")),
        });
      const managedStuck = fakeManagedApp({ outputCid: null });
      const reg2 = new SessionRegistry({
        stateDir,
        graceMs: 30,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managedStuck,
        createDownstreamClient: () =>
          Promise.resolve(appThrowingFinish.asClient()),
        onDiagnostic: (t) => diagnostics.push(t),
      });
      const s2 = (await reg2.openSession({ target: FAKE_BUNDLE_CID })).session
        .sessionId;
      await expect(
        reg2.closeSession({ sessionId: s2, save: true }),
      ).rejects.toMatchObject({ code: "SESSION_SAVE_UNCONFIRMED" });
      expect(reg2.snapshotSession(s2)).toMatchObject({
        status: "finished",
        saved: false,
        outputCid: null,
      });
      expect(managedStuck.closeCount).toBe(1);
      expect(
        diagnostics.some((d) => d.includes("Downstream finish error")),
      ).toBe(true);

      // 3. Crashed session cleanup -> finished
      const managedCrash = fakeManagedApp();
      const reg3 = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managedCrash,
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const s3 = (await reg3.execSession({ app: FAKE_APP_CID })).session
        .sessionId;
      managedCrash.crash();
      await new Promise((r) => setTimeout(r, 20));
      const cleaned = await reg3.closeSession({ sessionId: s3 });
      expect(cleaned).toEqual({
        sessionId: s3,
        status: "finished",
        saved: false,
        outputCid: null,
      });

      // 4. Exec session preserves outputCid even without save flag
      const managedExec = fakeManagedApp({ outputCid: FAKE_BUNDLE_CID });
      const reg4 = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managedExec,
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const s4 = (await reg4.execSession({ app: FAKE_APP_CID })).session
        .sessionId;
      const closedExec = await reg4.closeSession({ sessionId: s4 });
      expect(closedExec.outputCid).toBe(FAKE_BUNDLE_CID);
    });

    it("handles CLI close with downstream finish/cancel tool, waiter wakeup, and timeout", async () => {
      const stateDir = await makeTempDir("close-cli");

      // 1. CLI session with finish tool that wakes via unregisterCliSession
      const appFinish = new FakeDownstreamApp().addTool({
        name: "finish",
        inputSchema: { type: "object", properties: {} },
        handler: () => ({
          content: [{ type: "text", text: "done" }],
          structuredContent: { bundleCid: FAKE_BUNDLE_CID },
        }),
      });
      const reg = new SessionRegistry({
        stateDir,
        graceMs: 80,
        createDownstreamClient: () => Promise.resolve(appFinish.asClient()),
      });
      const s1 = await reg.registerCliSession({
        mode: "open",
        mcpUrl: "http://127.0.0.1:1/mcp",
      });
      const closePromise = reg.closeSession({
        sessionId: s1.sessionId,
        save: true,
        publishTarget: "pub-target",
      });
      await new Promise((r) => setTimeout(r, 10));
      const hb = await reg.heartbeatCliSession(s1.sessionId);
      expect(hb.closeRequest?.save).toBe(true);
      expect(hb.closeRequest?.publishTarget).toBe("pub-target");
      await reg.unregisterCliSession(s1.sessionId, {
        saved: true,
        outputCid: FAKE_BUNDLE_CID,
      });
      const closed1 = await closePromise;
      expect(closed1.status).toBe("finished");
      expect(closed1.outputCid).toBe(FAKE_BUNDLE_CID);

      // 2. CLI session where downstream cancel throws and CLI never unregisters (graceMs timeout)
      const appCancelFail = new FakeDownstreamApp().addTool({
        name: "cancel",
        inputSchema: { type: "object", properties: {} },
        handler: () => Promise.reject(new Error("cancel fail")),
      });
      const reg2 = new SessionRegistry({
        stateDir,
        graceMs: 30,
        createDownstreamClient: () => Promise.resolve(appCancelFail.asClient()),
      });
      const s2 = await reg2.registerCliSession({
        mode: "open",
        readOnly: false,
        mcpUrl: "http://127.0.0.1:2/mcp",
      });
      await expect(
        reg2.closeSession({
          sessionId: s2.sessionId,
          save: false,
        }),
      ).rejects.toMatchObject({ code: "SESSION_CLOSE_UNCONFIRMED" });
      expect(reg2.snapshotSession(s2.sessionId)?.status).toBe("disconnected");
    });

    it("tolerates client.close, managedApp.close, and cancelRun rejections across cleanup paths", async () => {
      const stateDir = await makeTempDir("close-resilience");
      const failingClient = () =>
        makeSimpleClient({
          close: () => Promise.reject(new Error("client close failed")),
        });

      // 1. ensureDownstreamConnected failure where client.close() rejects
      const regDiscFail = new SessionRegistry({
        stateDir,
        createDownstreamClient: () =>
          Promise.resolve(
            makeSimpleClient({
              listTools: () => Promise.reject(new Error("listTools failed")),
              close: () => Promise.reject(new Error("close after fail")),
            }),
          ),
      });
      const sDisc = await regDiscFail.registerCliSession({ mode: "open" });
      await regDiscFail.heartbeatCliSession(sDisc.sessionId, {
        mcpUrl: "http://127.0.0.1:201/mcp",
      });
      await expect(regDiscFail.inspectSession(sDisc.sessionId)).rejects.toThrow(
        "listTools failed",
      );

      // 2. launchDaemonSession failure where startManagedApp throws & cancelRun rejects,
      //    and where ready rejects & managedApp.close rejects
      const baseHost = new FakeSessionRunHost();
      const failingCancelHost: SessionRunHost = {
        prepareRun: baseHost.prepareRun.bind(baseHost),
        runIpc: baseHost.runIpc.bind(baseHost),
        finishRun: baseHost.finishRun.bind(baseHost),
        cancelRun: () => Promise.reject(new Error("cancelRun failed")),
      };
      const regSyncFail = new SessionRegistry({
        stateDir,
        runHost: failingCancelHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => {
          throw new Error("sync start fail");
        },
      });
      await expect(
        regSyncFail.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toThrow("sync start fail");

      const regReadyReject = new SessionRegistry({
        stateDir,
        runHost: baseHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => ({
          pid: 1,
          ready: Promise.reject(new Error("ready boom")),
          exited: Promise.resolve({
            code: 1,
            signal: null,
            exitCode: 1,
            cancelled: true,
            outputCid: null,
          }),
          close: () => Promise.reject(new Error("app close boom")),
        }),
      });
      await expect(
        regReadyReject.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toThrow("ready boom");

      // 3. Daemon crash, daemon close, CLI unregister, CLI close, and shutdown with rejecting close()
      const managedCrash = fakeManagedApp();
      const regOps = new SessionRegistry({
        stateDir,
        graceMs: 20,
        runHost: baseHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managedCrash,
        createDownstreamClient: () => Promise.resolve(failingClient()),
      });
      const sCrash = (await regOps.execSession({ app: FAKE_APP_CID })).session
        .sessionId;
      managedCrash.crash();
      await new Promise((r) => setTimeout(r, 20));
      await regOps.closeSession({ sessionId: sCrash });

      const managedDaemon = fakeManagedApp();
      const regDaemonClose = new SessionRegistry({
        stateDir,
        graceMs: 20,
        runHost: baseHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managedDaemon,
        createDownstreamClient: () => Promise.resolve(failingClient()),
      });
      const sDaemon = (await regDaemonClose.execSession({ app: FAKE_APP_CID }))
        .session.sessionId;
      await regDaemonClose.closeSession({ sessionId: sDaemon });

      const sCliUnreg = await regDaemonClose.registerCliSession({
        mode: "exec",
        mcpUrl: "http://127.0.0.1:202/mcp",
      });
      await regDaemonClose.unregisterCliSession(sCliUnreg.sessionId);

      const sCliClose = await regDaemonClose.registerCliSession({
        mode: "exec",
        mcpUrl: "http://127.0.0.1:203/mcp",
      });
      await expect(
        regDaemonClose.closeSession({ sessionId: sCliClose.sessionId }),
      ).rejects.toMatchObject({ code: "SESSION_CLOSE_UNCONFIRMED" });

      // 4. shutdown() when both downstreamClient.close and managedApp.close reject
      const regShut = new SessionRegistry({
        stateDir,
        graceMs: 20,
        runHost: baseHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: (): ManagedDaemonApp => ({
          ...fakeManagedApp(),
          close: () => Promise.reject(new Error("shutdown app close failed")),
        }),
        createDownstreamClient: () => Promise.resolve(failingClient()),
      });
      await regShut.execSession({ app: FAKE_APP_CID });
      await expect(regShut.shutdown()).resolves.toBeUndefined();
    });

    it("covers closeSessionVerified across daemon and CLI save/discard/close branches", async () => {
      const stateDir = await makeTempDir("close-verified");
      const runHost = new FakeSessionRunHost();

      // 1. Daemon editable session without finish tool -> failed
      const regNoFinish = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => fakeManagedApp(),
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const sNoFin = (
        await regNoFinish.openSession({ target: FAKE_BUNDLE_CID })
      ).session.sessionId;
      const rNoFin = await regNoFinish.closeSessionVerified({
        sessionId: sNoFin,
        action: "save",
        waitTimeoutMs: 50,
      });
      expect(rNoFin.status).toBe("failed");

      // 2. Daemon editable session where finish returns isError -> failed
      const appErrFinish = new FakeDownstreamApp().addTool({
        name: "finish",
        inputSchema: { type: "object", properties: {} },
        handler: () => ({
          isError: true,
          content: [{ type: "text", text: "nope" }],
        }),
      });
      const regErrFinish = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => fakeManagedApp(),
        createDownstreamClient: () => Promise.resolve(appErrFinish.asClient()),
      });
      const sErrFin = (
        await regErrFinish.openSession({ target: FAKE_BUNDLE_CID })
      ).session.sessionId;
      const rErrFin = await regErrFinish.closeSessionVerified({
        sessionId: sErrFin,
        action: "save",
        waitTimeoutMs: 50,
      });
      expect(rErrFin.status).toBe("failed");

      // 3. Daemon editable session where finish throws -> failed
      const appThrowFinish = new FakeDownstreamApp().addTool({
        name: "finish",
        inputSchema: { type: "object", properties: {} },
        handler: () => Promise.reject(new Error("finish boom")),
      });
      const regThrowFinish = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => fakeManagedApp(),
        createDownstreamClient: () =>
          Promise.resolve(appThrowFinish.asClient()),
      });
      const sThrowFin = (
        await regThrowFinish.openSession({ target: FAKE_BUNDLE_CID })
      ).session.sessionId;
      const rThrowFin = await regThrowFinish.closeSessionVerified({
        sessionId: sThrowFin,
        action: "save",
        waitTimeoutMs: 50,
      });
      expect(rThrowFin.status).toBe("failed");

      // 4. Daemon editable session where finish succeeds with bundleCid, exited times out -> uncertain
      const appOkFinish = new FakeDownstreamApp()
        .addTool({
          name: "finish",
          inputSchema: { type: "object", properties: {} },
          handler: () => ({
            content: [{ type: "text", text: "ok" }],
            structuredContent: { bundleCid: FAKE_BUNDLE_CID },
          }),
        })
        .addTool({
          name: "cancel",
          inputSchema: { type: "object", properties: {} },
          handler: () => ({ content: [{ type: "text", text: "cancelled" }] }),
        });
      const regTimeout = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => fakeManagedApp({ outputCid: null }),
        createDownstreamClient: () => Promise.resolve(appOkFinish.asClient()),
      });
      const sTimeout = (
        await regTimeout.openSession({ target: FAKE_BUNDLE_CID })
      ).session.sessionId;
      const rTimeout = await regTimeout.closeSessionVerified({
        sessionId: sTimeout,
        action: "save",
        waitTimeoutMs: 40,
      });
      expect(rTimeout.status).toBe("uncertain");
      expect(rTimeout.candidateOutputCid).toBe(FAKE_BUNDLE_CID);

      // 5. Daemon editable session save -> exits cleanly with outputCid -> completed
      const regSaveOk = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () =>
          fakeManagedApp({ outputCid: FAKE_BUNDLE_CID, exitAfterMs: 10 }),
        createDownstreamClient: () => Promise.resolve(appOkFinish.asClient()),
      });
      const sSaveOk = (await regSaveOk.openSession({ target: FAKE_BUNDLE_CID }))
        .session.sessionId;
      const rSaveOk = await regSaveOk.closeSessionVerified({
        sessionId: sSaveOk,
        action: "save",
        waitTimeoutMs: 500,
      });
      expect(rSaveOk.status).toBe("completed");
      expect(rSaveOk.savedConfirmed).toBe(true);
      expect(rSaveOk.outputCid).toBe(FAKE_BUNDLE_CID);

      // 6. Daemon editable session save -> exits without outputCid -> failed
      const regSaveNoCid = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () =>
          fakeManagedApp({ outputCid: null, exitAfterMs: 10 }),
        createDownstreamClient: () => Promise.resolve(appOkFinish.asClient()),
      });
      const sSaveNoCid = (
        await regSaveNoCid.openSession({ target: FAKE_BUNDLE_CID })
      ).session.sessionId;
      const rSaveNoCid = await regSaveNoCid.closeSessionVerified({
        sessionId: sSaveNoCid,
        action: "save",
        waitTimeoutMs: 500,
      });
      expect(rSaveNoCid.status).toBe("failed");
      expect(rSaveNoCid.savedConfirmed).toBe(false);

      // 7. Daemon editable discard (calls cancel) & exec close (preserves outputCid)
      const regDiscard = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => fakeManagedApp({ outputCid: FAKE_BUNDLE_CID }),
        createDownstreamClient: () => Promise.resolve(appOkFinish.asClient()),
      });
      const sDiscard = (
        await regDiscard.openSession({ target: FAKE_BUNDLE_CID })
      ).session.sessionId;
      const rDiscard = await regDiscard.closeSessionVerified({
        sessionId: sDiscard,
        action: "discard",
        waitTimeoutMs: 200,
      });
      expect(rDiscard.status).toBe("completed");
      expect(rDiscard.outputCid).toBeNull();

      const sExec = (await regDiscard.execSession({ app: FAKE_APP_CID }))
        .session.sessionId;
      const rExec = await regDiscard.closeSessionVerified({
        sessionId: sExec,
        action: "close",
        waitTimeoutMs: 200,
      });
      expect(rExec.status).toBe("completed");
      expect(rExec.outputCid).toBe(FAKE_BUNDLE_CID);

      // 8. CLI session closeSessionVerified with downstream finish error, throw, and saved/unsaved unregister
      const regCliErr = new SessionRegistry({
        stateDir,
        createDownstreamClient: () => Promise.resolve(appErrFinish.asClient()),
      });
      const sCliErr = await regCliErr.registerCliSession({
        mode: "open",
        readOnly: false,
        mcpUrl: "http://127.0.0.1:301/mcp",
      });
      const rCliErr = await regCliErr.closeSessionVerified({
        sessionId: sCliErr.sessionId,
        action: "save",
        waitTimeoutMs: 50,
      });
      expect(rCliErr.status).toBe("failed");

      const regCliThrow = new SessionRegistry({
        stateDir,
        createDownstreamClient: () =>
          Promise.resolve(appThrowFinish.asClient()),
      });
      const sCliThrow = await regCliThrow.registerCliSession({
        mode: "open",
        readOnly: false,
        mcpUrl: "http://127.0.0.1:302/mcp",
      });
      const rCliThrow = await regCliThrow.closeSessionVerified({
        sessionId: sCliThrow.sessionId,
        action: "save",
        waitTimeoutMs: 50,
      });
      expect(rCliThrow.status).toBe("failed");

      const regCliOk = new SessionRegistry({
        stateDir,
        createDownstreamClient: () => Promise.resolve(appOkFinish.asClient()),
      });
      const sCliOk = await regCliOk.registerCliSession({
        mode: "open",
        readOnly: false,
        mcpUrl: "http://127.0.0.1:303/mcp",
      });
      const closeCliP = regCliOk.closeSessionVerified({
        sessionId: sCliOk.sessionId,
        action: "save",
        waitTimeoutMs: 300,
      });
      await new Promise((r) => setTimeout(r, 15));
      await regCliOk.unregisterCliSession(sCliOk.sessionId, {
        saved: true,
        outputCid: FAKE_BUNDLE_CID,
      });
      const rCliOk = await closeCliP;
      expect(rCliOk.status).toBe("completed");
      expect(rCliOk.savedConfirmed).toBe(true);

      const sCliUnsaved = await regCliOk.registerCliSession({
        mode: "open",
        readOnly: false,
        mcpUrl: "http://127.0.0.1:304/mcp",
      });
      const closeUnsavedP = regCliOk.closeSessionVerified({
        sessionId: sCliUnsaved.sessionId,
        action: "save",
        waitTimeoutMs: 300,
      });
      await new Promise((r) => setTimeout(r, 15));
      await regCliOk.unregisterCliSession(sCliUnsaved.sessionId, {
        saved: false,
        outputCid: null,
      });
      const rCliUnsaved = await closeUnsavedP;
      expect(rCliUnsaved.status).toBe("failed");
      expect(rCliUnsaved.savedConfirmed).toBe(false);

      // 9. closeSessionVerified error & throwing cancel paths + reportOpenSessionMetadata edge cases
      await expect(
        regCliOk.closeSessionVerified({
          sessionId: "does-not-exist",
          action: "close",
        }),
      ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });

      const appThrowCancel = new FakeDownstreamApp().addTool({
        name: "cancel",
        inputSchema: { type: "object", properties: {} },
        handler: () => Promise.reject(new Error("cancel boom")),
      });
      const regCancelThrow = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => fakeManagedApp({ outputCid: null }),
        createDownstreamClient: () =>
          Promise.resolve(appThrowCancel.asClient()),
      });
      const sCancelDaemon = (
        await regCancelThrow.openSession({ target: FAKE_BUNDLE_CID })
      ).session.sessionId;
      const rCancelDaemon = await regCancelThrow.closeSessionVerified({
        sessionId: sCancelDaemon,
        action: "discard",
        waitTimeoutMs: 100,
      });
      expect(rCancelDaemon.status).toBe("completed");

      const sCancelCli = await regCancelThrow.registerCliSession({
        mode: "open",
        readOnly: false,
        mcpUrl: "http://127.0.0.1:305/mcp",
      });
      const rCancelCli = await regCancelThrow.closeSessionVerified({
        sessionId: sCancelCli.sessionId,
        action: "discard",
        waitTimeoutMs: 40,
      });
      expect(rCancelCli.status).toBe("uncertain");

      // reportOpenSessionMetadata unknown runId & stale sequence rejected
      expect(
        regCancelThrow.reportOpenSessionMetadata("unknown-run", {
          sequence: 1,
          revision: 1,
          status: "open",
          inputCid: FAKE_BUNDLE_CID,
          lastSavedRevision: null,
          dirty: false,
          changedFromInput: false,
        }),
      ).toBe(false);
    });
  },
);

describe(
  "startInProcessManagedApp real child process lifecycle",
  { tags: ["unit"] },
  () => {
    async function writeChildScript(
      dir: string,
      name: string,
      code: string,
    ): Promise<string> {
      const file = join(dir, name);
      await writeFile(file, code, "utf8");
      return file;
    }

    function makeChildRunHost(
      entryPath: string,
      options: {
        readonly argv?: readonly string[];
        readonly onIpc?: (
          op: string,
          args: unknown,
          signal: AbortSignal,
        ) => Promise<unknown>;
        readonly finishOutputCid?: string | null;
        readonly failFinish?: boolean;
        readonly failCancel?: boolean;
      } = {},
    ): SessionRunHost & { readonly finished: FakeSessionRunHost["finished"] } {
      const host = new FakeSessionRunHost({
        descriptor: {
          entryPath,
          ...(options.argv ? { argv: [...options.argv] } : {}),
        },
      });
      return {
        finished: host.finished,
        prepareRun: (params) => host.prepareRun(params),
        runIpc: async (_runId, op, args, signal) => {
          if (op === "handshake") {
            return {
              abiVersion: 1,
              appCid: FAKE_APP_CID,
              capabilities: ["vfs", "output", "open-session", "raw-block"],
            };
          }
          if (op === "identity") return FAKE_APP_CID;
          if (options.onIpc) return options.onIpc(op, args, signal);
          return { ok: true, op, args };
        },
        finishRun: async (runId, params) => {
          if (options.failFinish) throw new Error("finishRun boom");
          const res = await host.finishRun(runId, params);
          return {
            exitCode: res.exitCode,
            record: {
              ...res.record,
              outputCid: options.finishOutputCid ?? null,
            },
          };
        },
        cancelRun: async (runId, params) => {
          if (options.failCancel) throw new Error("cancelRun boom");
          return host.cancelRun(runId, params);
        },
      };
    }

    it("handles IPC requests, errors, cancel, split descriptor stdout, stderr diagnostics, and clean finish", async () => {
      const dir = await makeTempDir("child-happy");
      const entry = await writeChildScript(
        dir,
        "happy.cjs",
        `
        // Send a failing IPC call and a cancel frame before emitting descriptor
        process.send({ version: 1, id: 100, operation: "fail_op", args: null });
        process.send({ version: 1, id: 101, operation: "slow_op", args: null });
        process.send({ version: 1, id: 102, operation: "cancel", args: 101 });
        process.stderr.write("child diagnostic line\\n");
        const desc = JSON.stringify({
          version: 1,
          appCid: ${JSON.stringify(FAKE_APP_CID)},
          bundleCid: ${JSON.stringify(FAKE_BUNDLE_CID)},
          interfaces: { web: { url: "http://127.0.0.1:4321/" } }
        });
        const half = Math.floor(desc.length / 2);
        process.stdout.write(desc.slice(0, half));
        setTimeout(() => {
          process.stdout.write(desc.slice(half) + "\\r\\nignored-second-line\\n");
        }, 10);
        process.on("SIGTERM", () => process.exit(0));
        setInterval(() => {}, 1000);
        `,
      );
      const diagnostics: string[] = [];
      let slowAborted = false;
      const runHost = makeChildRunHost(entry, {
        argv: ["--no-open"],
        finishOutputCid: FAKE_BUNDLE_CID,
        onIpc: (op, _args, signal) => {
          if (op === "fail_op") return Promise.reject(new Error("ipc failed"));
          if (op === "slow_op") {
            return new Promise((_res, rej) => {
              signal.addEventListener("abort", () => {
                slowAborted = true;
                rej(new Error("aborted"));
              });
            });
          }
          return Promise.resolve("ok");
        },
      });
      const reg = new SessionRegistry({
        stateDir: dir,
        graceMs: 100,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        onDiagnostic: (t) => diagnostics.push(t),
      });

      const opened = await reg.openSession({ target: FAKE_BUNDLE_CID });
      expect(opened.session.status).toBe("active");
      expect(opened.session.pid).toBeGreaterThan(0);
      expect(diagnostics.some((d) => d.includes("child diagnostic line"))).toBe(
        true,
      );
      expect(slowAborted).toBe(true);

      const closed = await reg.closeSession({
        sessionId: opened.session.sessionId,
        save: true,
      });
      expect(closed.status).toBe("finished");
      expect(closed.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(runHost.finished).toHaveLength(1);
    });

    it("rejects early exit, invalid JSON descriptor, and oversized descriptor lines", async () => {
      const dir = await makeTempDir("child-bad-desc");

      // 1. Early exit
      const earlyEntry = await writeChildScript(
        dir,
        "early.cjs",
        `process.exit(2);`,
      );
      const regEarly = new SessionRegistry({
        stateDir: dir,
        graceMs: 100,
        runHost: makeChildRunHost(earlyEntry),
        resolveTarget: (x) => Promise.resolve(x),
      });
      await expect(
        regEarly.openSession({ target: FAKE_BUNDLE_CID, openBrowser: true }),
      ).rejects.toMatchObject({ code: "APP_EXITED_EARLY" });

      // 2. Invalid JSON on first line
      const badJsonEntry = await writeChildScript(
        dir,
        "bad-json.cjs",
        `process.stdout.write("not-json\\n");`,
      );
      const regBadJson = new SessionRegistry({
        stateDir: dir,
        graceMs: 100,
        runHost: makeChildRunHost(badJsonEntry),
        resolveTarget: (x) => Promise.resolve(x),
      });
      await expect(
        regBadJson.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toMatchObject({ code: "INVALID_OPEN_DESCRIPTOR" });

      // 3. Oversized line without newline
      const bigNoNlEntry = await writeChildScript(
        dir,
        "big-no-nl.cjs",
        `process.stdout.write("x".repeat(${MAX_OPEN_DESCRIPTOR_LINE_BYTES + 16})); setInterval(() => {}, 1000);`,
      );
      const regBig1 = new SessionRegistry({
        stateDir: dir,
        graceMs: 100,
        runHost: makeChildRunHost(bigNoNlEntry),
        resolveTarget: (x) => Promise.resolve(x),
      });
      await expect(
        regBig1.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toMatchObject({ code: "DESCRIPTOR_TOO_LARGE" });

      // 4. Oversized line with newline
      const bigWithNlEntry = await writeChildScript(
        dir,
        "big-nl.cjs",
        `process.stdout.write("y".repeat(${MAX_OPEN_DESCRIPTOR_LINE_BYTES + 16}) + "\\n"); setInterval(() => {}, 1000);`,
      );
      const regBig2 = new SessionRegistry({
        stateDir: dir,
        graceMs: 100,
        runHost: makeChildRunHost(bigWithNlEntry),
        resolveTarget: (x) => Promise.resolve(x),
      });
      await expect(
        regBig2.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toMatchObject({ code: "DESCRIPTOR_TOO_LARGE" });
    });

    it("terminates child on invalid IPC frame, duplicate IPC id, and logs finish/cancelRun errors", async () => {
      const dir = await makeTempDir("child-ipc-violations");
      const diagnostics: string[] = [];

      // 1. Invalid IPC frame
      const badFrameEntry = await writeChildScript(
        dir,
        "bad-frame.cjs",
        `process.send({ bogus: true }); setInterval(() => {}, 1000);`,
      );
      const regBadFrame = new SessionRegistry({
        stateDir: dir,
        graceMs: 80,
        runHost: makeChildRunHost(badFrameEntry, {
          failFinish: true,
          failCancel: true,
        }),
        resolveTarget: (x) => Promise.resolve(x),
        onDiagnostic: (t) => diagnostics.push(t),
      });
      await expect(
        regBadFrame.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toThrow(/Invalid IPAB context frame/);
      expect(
        diagnostics.some((d) => d.includes("Failed to finalize run")),
      ).toBe(true);

      // 2. Duplicate IPC request id while first is in flight
      const dupIdEntry = await writeChildScript(
        dir,
        "dup-id.cjs",
        `
        process.send({ version: 1, id: 77, operation: "hang", args: null });
        process.send({ version: 1, id: 77, operation: "hang", args: null });
        setInterval(() => {}, 1000);
        `,
      );
      const regDup = new SessionRegistry({
        stateDir: dir,
        graceMs: 80,
        runHost: makeChildRunHost(dupIdEntry, {
          onIpc: (op, _args, signal) =>
            op === "hang"
              ? new Promise((_res, rej) => {
                  signal.addEventListener("abort", () => {
                    rej(new Error("aborted"));
                  });
                })
              : Promise.resolve("ok"),
        }),
        resolveTarget: (x) => Promise.resolve(x),
      });
      await expect(
        regDup.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toThrow(/capacity or identity violation/);

      // 3. SIGKILL escalation when child ignores SIGTERM + finishRun error diagnostic
      const stubbornEntry = await writeChildScript(
        dir,
        "stubborn.cjs",
        `
        process.on("SIGTERM", () => {});
        process.stdout.write(JSON.stringify({
          version: 1,
          appCid: ${JSON.stringify(FAKE_APP_CID)},
          bundleCid: ${JSON.stringify(FAKE_BUNDLE_CID)},
          interfaces: { web: { url: "http://127.0.0.1:4322/" } }
        }) + "\\n");
        setInterval(() => {}, 1000);
        `,
      );
      const regStubborn = new SessionRegistry({
        stateDir: dir,
        graceMs: 60,
        runHost: makeChildRunHost(stubbornEntry, { failFinish: true }),
        resolveTarget: (x) => Promise.resolve(x),
        onDiagnostic: (t) => diagnostics.push(t),
      });
      const opened = await regStubborn.openSession({ target: FAKE_BUNDLE_CID });
      await expect(
        regStubborn.closeSession({
          sessionId: opened.session.sessionId,
          save: true,
        }),
      ).rejects.toMatchObject({ code: "SESSION_SAVE_UNCONFIRMED" });
      expect(
        diagnostics.some((d) => d.includes("Failed to finalize run")),
      ).toBe(true);

      // 4. Read-only snapshots & reportOpenSessionMetadata validation guards
      expect(regStubborn.snapshotSession("nonexistent-session")).toBeNull();
      const allSnaps = regStubborn.snapshotSessions({ includeFinished: true });
      expect(allSnaps.length).toBeGreaterThanOrEqual(1);
      const activeOnlySnaps = regStubborn.snapshotSessions({
        includeFinished: false,
      });
      expect(activeOnlySnaps.every((s) => s.status !== "finished")).toBe(true);
      expect(
        regStubborn.reportOpenSessionMetadata("nonexistent-run", {
          sequence: 1,
          revision: 0,
          dirty: false,
          status: "open",
          inputCid: FAKE_BUNDLE_CID,
          lastSavedRevision: 0,
          changedFromInput: false,
        }),
      ).toBe(false);

      // readSessionResource on finished session throws SESSION_NOT_CALLABLE
      await expect(
        regStubborn.readSessionResource(
          opened.session.sessionId,
          "ui://test/view",
        ),
      ).rejects.toMatchObject({ code: "SESSION_NOT_CALLABLE" });
    });

    it("covers channel-mode open-v1 lifecycle, channel onClose, openBrowser diagnostic on error, and normal vs crashed exit", async () => {
      const dir = await makeTempDir("channel-open-v1");
      const diagnostics: string[] = [];
      const runHost = new FakeSessionRunHost();
      const app = new FakeDownstreamApp().addTool({
        name: "ping",
        inputSchema: { type: "object", properties: {} },
        handler: () => ({ content: [{ type: "text", text: "pong" }] }),
      });

      let onCloseHandler: (() => void) | undefined;
      type FakeExit = {
        code: number | null;
        exitCode: number;
        signal: NodeJS.Signals | null;
        cancelled: boolean;
        outputCid: string | null;
      };
      let resolveExit1: ((v: FakeExit) => void) | undefined;
      let resolveExit2: ((v: FakeExit) => void) | undefined;
      let callCount = 0;

      const reg = new SessionRegistry({
        stateDir: dir,
        graceMs: 100,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        getDaemonPort: () => 43210,
        openBrowserUrl: () => {
          throw new Error("browser launch failed");
        },
        createDownstreamClient: () => Promise.resolve(app.asClient()),
        createDownstreamClientFromChannel: () =>
          Promise.resolve(app.asClient()),
        onDiagnostic: (t) => diagnostics.push(t),
        startManagedApp: () => {
          callCount++;
          const isFirst = callCount === 1;
          const exited = new Promise<FakeExit>((res) => {
            if (isFirst) resolveExit1 = res;
            else resolveExit2 = res;
          });
          return {
            pid: isFirst ? 55001 : 55002,
            ready: Promise.resolve({
              kind: "channel" as const,
              metadata: { lifecycle: { kind: "open-v1" } },
              endpoint: {
                channelId: isFirst ? "ch-1" : "ch-2",
                name: "ipab.mcp",
                closed: false,
                send: () => Promise.resolve(),
                onMessage: () => () => {},
                onClose: (cb: () => void) => {
                  onCloseHandler = cb;
                  return () => {};
                },
                close: () => Promise.resolve(),
              },
            }),
            exited,
            close: () => Promise.resolve(),
            requestStop: () => {},
            forceKill: () => {},
          };
        },
      });

      // 1. Channel-mode open-v1 session with openBrowser: true (openBrowserUrl throws -> diagnostic logged)
      const s1 = await reg.openSession({
        target: FAKE_BUNDLE_CID,
        openBrowser: true,
      });
      expect(s1.session.status).toBe("active");
      expect(
        diagnostics.some((d) => d.includes("Failed to open browser host URL")),
      ).toBe(true);

      // Channel close callback while active clears channelEndpoint & downstreamClient
      onCloseHandler?.();
      // Normal code-0 exit transitions active session -> finished
      resolveExit1?.({
        code: 0,
        exitCode: 0,
        signal: null,
        cancelled: false,
        outputCid: FAKE_BUNDLE_CID,
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(reg.snapshotSession(s1.session.sessionId)?.status).toBe(
        "finished",
      );

      // 2. Second session exits abnormally -> transitions active -> crashed
      const s2 = await reg.openSession({ target: FAKE_BUNDLE_CID });
      resolveExit2?.({
        code: 1,
        exitCode: 1,
        signal: null,
        cancelled: false,
        outputCid: null,
      });
      await new Promise((r) => setTimeout(r, 15));
      expect(reg.snapshotSession(s2.session.sessionId)?.status).toBe("crashed");

      // 3. registerCliChannelSession (explicit + auto sessionId, open-v1 lifecycle, onClose), ensureSessionReady, and heartbeatCliSession
      let cliOnClose: (() => void) | undefined;
      const cliReg = await reg.registerCliChannelSession({
        sessionId: "  custom-cli-s1  ",
        runId: "run-cli-1",
        mode: "exec",
        target: FAKE_BUNDLE_CID,
        bundleCid: FAKE_BUNDLE_CID,
        appCid: FAKE_APP_CID,
        pid: 55100,
        metadata: { lifecycle: { kind: "open-v1" } },
        channelEndpoint: {
          channelId: "cli-ch-1",
          name: "ipab.mcp",
          closed: false,
          send: () => Promise.resolve(),
          onMessage: () => () => {},
          onClose: (cb: () => void) => {
            cliOnClose = cb;
            return () => {};
          },
          close: () => Promise.resolve(),
        },
      });
      expect(cliReg.session.sessionId).toBe("custom-cli-s1");
      await reg.ensureSessionReady("nonexistent-session");
      await reg.ensureSessionReady(s1.session.sessionId); // finished
      await reg.ensureSessionReady("custom-cli-s1"); // connects channel
      await reg.ensureSessionReady("custom-cli-s1"); // already toolsLoaded

      const hb = await reg.heartbeatCliSession("custom-cli-s1", {
        revision: 3,
        webUrl: "http://127.0.0.1:4444/",
        mcpUrl: "http://127.0.0.1:4445/mcp",
        checkpoint: { bundleCid: FAKE_BUNDLE_CID, revision: 3 },
      });
      expect(hb.ok).toBe(true);
      expect(reg.snapshotSession("custom-cli-s1")?.revision).toBe(3);

      cliOnClose?.();
      await reg.shutdown();
    });

    it("covers lifecycle status helpers, disconnectSession, and reconcileCliRun attribution branches", async () => {
      const {
        isSessionTerminal,
        isSessionUnavailable,
        isExternalInterruption,
        isSessionStatus,
      } = await import("../src/daemon-session-registry.js");

      expect(isSessionTerminal("finished")).toBe(true);
      expect(isSessionTerminal("interrupted")).toBe(true);
      expect(isSessionTerminal("crashed")).toBe(true);
      expect(isSessionTerminal("active")).toBe(false);

      expect(isSessionUnavailable("disconnected")).toBe(true);
      expect(isSessionUnavailable("closing")).toBe(true);
      expect(isSessionUnavailable("active")).toBe(false);

      expect(isExternalInterruption(3221225786, null)).toBe(true);
      expect(isExternalInterruption(-1073741510, null)).toBe(true);
      expect(isExternalInterruption(null, "SIGTERM")).toBe(true);
      expect(isExternalInterruption(null, "SIGSEGV")).toBe(false);
      expect(isExternalInterruption(1, null)).toBe(false);

      expect(isSessionStatus("active")).toBe(true);
      expect(isSessionStatus("disconnected")).toBe(true);
      expect(isSessionStatus("bogus")).toBe(false);
      expect(isSessionStatus(123)).toBe(false);

      const dir = await makeTempDir("reconcile-cli-run");
      const reg = new SessionRegistry({
        stateDir: dir,
        graceMs: 100,
        resolveTarget: (x) => Promise.resolve(x),
      });
      const mkChannel = (id: string) => ({
        channelId: id,
        name: "ipab.mcp" as const,
        closed: false,
        send: () => Promise.resolve(),
        onMessage: () => () => {},
        onClose: () => () => {},
        close: () => Promise.resolve(),
      });
      const mkRecord = (
        id: string,
        status: "succeeded" | "failed" | "cancelled",
        appExitCode: number | null,
        errMsg?: string,
      ) => ({
        id,
        origin: "open" as const,
        appCid: FAKE_APP_CID,
        argv: [FAKE_BUNDLE_CID],
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        status,
        outputCid: status === "succeeded" ? FAKE_BUNDLE_CID : null,
        appExitCode,
        error: errMsg
          ? { phase: "execution", code: "ERROR", message: errMsg }
          : null,
        retention: { owned: false, state: "none" as const },
      });

      // 1. disconnectSession on active session -> disconnected
      await reg.registerCliChannelSession({
        sessionId: "s-disc",
        runId: "r-disc",
        mode: "open",
        channelEndpoint: mkChannel("ch-disc"),
      });
      await reg.disconnectSession("s-disc", "stream closed");
      expect(reg.snapshotSession("s-disc")?.status).toBe("disconnected");

      // 2. reconcileCliRun -> succeeded (finished) + disconnectSession no-op on terminal
      await reg.reconcileCliRun(mkRecord("r-disc", "succeeded", 0));
      expect(reg.snapshotSession("s-disc")?.status).toBe("finished");
      await reg.disconnectSession("s-disc", "ignored after terminal");
      expect(reg.snapshotSession("s-disc")?.status).toBe("finished");

      // 3. reconcileCliRun -> daemon shutdown cancelled
      await reg.registerCliChannelSession({
        sessionId: "s-shut",
        runId: "r-shut",
        mode: "open",
        channelEndpoint: mkChannel("ch-shut"),
      });
      await reg.reconcileCliRun(
        mkRecord("r-shut", "cancelled", null, "Daemon shutting down."),
        { signal: "SIGTERM", cancelled: true },
      );
      expect(reg.snapshotSession("s-shut")?.status).toBe("finished");

      // 4. reconcileCliRun -> external interruption (Ctrl+C / SIGTERM)
      await reg.registerCliChannelSession({
        sessionId: "s-int",
        runId: "r-int",
        mode: "open",
        channelEndpoint: mkChannel("ch-int"),
      });
      await reg.reconcileCliRun(mkRecord("r-int", "cancelled", null), {
        signal: "SIGINT",
        cancelled: false,
      });
      expect(reg.snapshotSession("s-int")?.status).toBe("interrupted");

      // 5. reconcileCliRun -> application crash (failed / SIGSEGV)
      await reg.registerCliChannelSession({
        sessionId: "s-crash",
        runId: "r-crash",
        mode: "open",
        channelEndpoint: mkChannel("ch-crash"),
      });
      await reg.reconcileCliRun(
        mkRecord("r-crash", "failed", 1, "uncaught exception"),
        { signal: "SIGSEGV", cancelled: false },
      );
      expect(reg.snapshotSession("s-crash")?.status).toBe("crashed");

      await reg.shutdown();
    });

    it("covers validateJsonSchema edge cases, accessors, waitForSessionChange/Exit aborts, killSession/removeSession, and legacy ui/resourceUri", async () => {
      // 1. validateJsonSchema: null-prototype object & missing required property
      const nullProtoObj = Object.create(null) as Record<string, unknown>;
      nullProtoObj.a = "ok";
      expect(
        validateJsonSchema(nullProtoObj, {
          type: "object",
          required: ["a", "missingKey"],
          properties: { a: { type: "string" } },
        }),
      ).not.toBeNull();

      const dir = await makeTempDir("dsr-edge-misc");
      const runHost = new FakeSessionRunHost();

      // 2. startManagedApp without runHost throws
      const noRunHostReg = new SessionRegistry({
        stateDir: dir,
        resolveTarget: (x) => Promise.resolve(x),
      });
      await expect(
        noRunHostReg.openSession({ target: FAKE_BUNDLE_CID }),
      ).rejects.toThrow();

      // 3. Unknown session accessors & helpers
      expect(noRunHostReg.verifySessionUiToken("missing", "tok")).toBe(false);
      expect(noRunHostReg.getSessionUiToken("missing")).toBeNull();
      expect(noRunHostReg.getSessionBrowserHostPath("missing")).toBeNull();
      expect(noRunHostReg.getPreferredViewUri("missing")).toBeNull();
      expect(noRunHostReg.getSessionBrowserSnapshot("missing")).toBeNull();
      expect(noRunHostReg.getSessionStateEvent("missing")).toBeNull();
      expect(await noRunHostReg.removeSession("missing")).toEqual({
        removed: false,
        runId: null,
      });

      // 4. Legacy _meta["ui/resourceUri"] tool discovery + resource without mimeType + detached health summary
      const legacyClient: DownstreamMcpClient = {
        listTools: () =>
          Promise.resolve({
            tools: [
              {
                name: "legacy_tool",
                inputSchema: { type: "object", properties: {} },
                _meta: { "ui/resourceUri": "ui://legacy/view" },
              },
            ],
          }),
        listResources: () =>
          Promise.resolve({
            resources: [{ uri: "ui://legacy/view", name: "Legacy" }],
          }),
        callTool: () =>
          Promise.resolve({ content: [{ type: "text", text: "ok" }] }),
        readResource: () =>
          Promise.resolve({
            contents: [
              { uri: "ui://legacy/view", text: "<html>legacy</html>" },
            ],
          }),
        close: () => Promise.resolve(),
      };
      type FakeExit2 = {
        code: number | null;
        exitCode: number;
        signal: NodeJS.Signals | null;
        cancelled: boolean;
        outputCid: string | null;
        error?: string;
      };
      let resolveExitCancelled: ((v: FakeExit2) => void) | undefined;
      let resolveExitExternal: ((v: FakeExit2) => void) | undefined;
      let resolveExitSigabrt: ((v: FakeExit2) => void) | undefined;
      let startIdx = 0;

      const reg = new SessionRegistry({
        stateDir: dir,
        graceMs: 50,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        isProcessAlive: (pid) => pid === 77777,
        createDownstreamClient: () => Promise.resolve(legacyClient),
        startManagedApp: () => {
          startIdx += 1;
          const idx = startIdx;
          const exited = new Promise<FakeExit2>((res) => {
            if (idx === 1) resolveExitCancelled = res;
            else if (idx === 2) resolveExitExternal = res;
            else if (idx === 3) resolveExitSigabrt = res;
          });
          // Intentionally omit `kill` on idx === 4 to exercise killProcessTree fallback
          return {
            pid:
              idx === 1
                ? 77771
                : idx === 2
                  ? 77772
                  : idx === 3
                    ? 77773
                    : 999999999,
            ready: Promise.resolve({
              version: 1 as const,
              appCid: FAKE_APP_CID,
              bundleCid: FAKE_BUNDLE_CID,
              interfaces: {
                mcp: {
                  transport: "streamable-http" as const,
                  url: `http://127.0.0.1:${4100 + idx}/mcp`,
                },
              },
            }),
            exited,
            close: () => Promise.resolve(),
          };
        },
      });

      const s1 = (
        await reg.openSession({ target: FAKE_BUNDLE_CID }, "vp-legacy")
      ).session;
      expect(reg.getPreferredViewUri(s1.sessionId)).toBe("ui://legacy/view");
      expect(
        reg.listSessions({ status: "active" }).length,
      ).toBeGreaterThanOrEqual(1);
      expect(reg.listSessions({ status: "crashed" })).toHaveLength(0);

      // Detach s1 so counts() tracks detachedSessions
      await reg.onViewportDisconnected("vp-legacy");
      expect(reg.counts().detachedSessions).toBeGreaterThanOrEqual(1);

      // reportOpenSessionMetadata: revision regression rejected, targetBaseCid + finished accepted
      const runId1 = s1.runId!;
      expect(
        reg.reportOpenSessionMetadata(runId1, {
          sequence: 1,
          revision: 3,
          status: "open",
          inputCid: FAKE_BUNDLE_CID,
          targetBaseCid: FAKE_BUNDLE_CID,
          lastSavedRevision: 3,
          dirty: false,
          changedFromInput: true,
        }),
      ).toBe(true);
      expect(
        reg.reportOpenSessionMetadata(runId1, {
          sequence: 2,
          revision: 1, // regression < 3
          status: "open",
          inputCid: FAKE_BUNDLE_CID,
          lastSavedRevision: 1,
          dirty: false,
          changedFromInput: false,
        }),
      ).toBe(false);
      expect(
        reg.reportOpenSessionMetadata(runId1, {
          sequence: 3,
          revision: 4,
          status: "finished",
          inputCid: FAKE_BUNDLE_CID,
          lastSavedRevision: 4,
          dirty: false,
          changedFromInput: true,
          outcome: {
            status: "finished",
            bundleCid: FAKE_BUNDLE_CID,
            revision: 4,
          },
        }),
      ).toBe(true);

      // waitForSessionEvent / waitForSessionExit with pre-aborted & mid-wait aborted signals (Error & non-Error reason)
      const preAbortErr = new AbortController();
      preAbortErr.abort(new Error("pre-abort-err"));
      await expect(
        reg.waitForSessionEvent(s1.sessionId, 9999, 5000, preAbortErr.signal),
      ).resolves.toMatchObject({ changed: false });
      await expect(
        reg.waitForSessionExit(s1.sessionId, preAbortErr.signal),
      ).rejects.toThrow("pre-abort-err");

      const preAbortStr = new AbortController();
      preAbortStr.abort("non-error-reason");
      await expect(
        reg.waitForSessionExit(s1.sessionId, preAbortStr.signal),
      ).rejects.toThrow(/Wait aborted/i);

      const midAbort = new AbortController();
      const midWaitP = reg.waitForSessionExit(s1.sessionId, midAbort.signal);
      setTimeout(() => {
        midAbort.abort(new Error("mid-abort"));
      }, 10);
      await expect(midWaitP).rejects.toThrow("mid-abort");

      const midAbortStr = new AbortController();
      const midWaitStrP = reg.waitForSessionExit(
        s1.sessionId,
        midAbortStr.signal,
      );
      setTimeout(() => {
        midAbortStr.abort("mid-str");
      }, 10);
      await expect(midWaitStrP).rejects.toThrow(/Wait aborted/i);

      // Finalize s1 as cancelled, s2 as external interruption (SIGTERM), s3 as SIGABRT
      resolveExitCancelled?.({
        code: null,
        exitCode: 130,
        signal: "SIGINT",
        cancelled: true,
        outputCid: null,
      });
      const s2 = (await reg.openSession({ target: FAKE_BUNDLE_CID })).session;
      resolveExitExternal?.({
        code: null,
        exitCode: 143,
        signal: "SIGTERM",
        cancelled: false,
        outputCid: null,
      });
      const s3 = (await reg.openSession({ target: FAKE_BUNDLE_CID })).session;
      resolveExitSigabrt?.({
        code: 134,
        exitCode: 134,
        signal: "SIGABRT",
        cancelled: false,
        outputCid: null,
      });
      await new Promise((r) => setTimeout(r, 25));
      expect(["finished", "interrupted"]).toContain(
        reg.snapshotSession(s1.sessionId)?.status,
      );
      expect(reg.snapshotSession(s2.sessionId)?.status).toBe("interrupted");
      expect(reg.snapshotSession(s3.sessionId)?.status).toBe("crashed");

      // killSession on managedApp without .kill (falls back to killProcessTree)
      const s4 = (await reg.openSession({ target: FAKE_BUNDLE_CID })).session;
      const killed4 = await reg.killSession(s4.sessionId);
      expect(killed4.status).toBe("interrupted");

      // removeSession on disconnected with live pid (SESSION_PROCESS_ALIVE) vs dead pid (removed: true) vs active (SESSION_ACTIVE)
      const sLiveDisc = await reg.registerCliSession({
        mode: "open",
        pid: 77777,
        mcpUrl: "http://127.0.0.1:4201/mcp",
      });
      await reg.disconnectSession(sLiveDisc.sessionId, "disconnected");
      await expect(
        reg.removeSession(sLiveDisc.sessionId),
      ).rejects.toMatchObject({ code: "SESSION_PROCESS_ALIVE" });

      const sDeadDisc = await reg.registerCliSession({
        mode: "open",
        pid: 88888,
        mcpUrl: "http://127.0.0.1:4202/mcp",
      });
      await reg.disconnectSession(sDeadDisc.sessionId, "disconnected");
      expect(await reg.removeSession(sDeadDisc.sessionId)).toMatchObject({
        removed: true,
      });

      const sActiveRm = await reg.registerCliSession({
        mode: "open",
        pid: 88889,
        mcpUrl: "http://127.0.0.1:4203/mcp",
      });
      await expect(
        reg.removeSession(sActiveRm.sessionId),
      ).rejects.toMatchObject({ code: "SESSION_ACTIVE" });

      // 5. closeSessionVerified save exit variants: cancelled, external interruption (SIGTERM), non-zero crash
      for (const exitVariant of [
        {
          code: 130,
          exitCode: 130,
          signal: null,
          cancelled: true,
          outputCid: null,
        },
        {
          code: null,
          exitCode: 143,
          signal: "SIGTERM" as const,
          cancelled: false,
          outputCid: null,
        },
        {
          code: 1,
          exitCode: 1,
          signal: null,
          cancelled: false,
          outputCid: null,
        },
      ]) {
        const triggers: Array<() => void> = [];
        const finishApp = new FakeDownstreamApp()
          .addTool({
            name: "finish",
            inputSchema: { type: "object", properties: {} },
            handler: () => {
              setTimeout(() => {
                for (const t of triggers) t();
              }, 10);
              return {
                content: [{ type: "text", text: "ok" }],
                structuredContent: { bundleCid: FAKE_BUNDLE_CID },
              };
            },
          })
          .addView({
            uri: "ui://meta/v",
            html: "<html>meta</html>",
          });
        const regVar = new SessionRegistry({
          stateDir: dir,
          graceMs: 50,
          runHost,
          resolveTarget: (x) => Promise.resolve(x),
          createDownstreamClient: () => {
            const base = finishApp.asClient();
            return Promise.resolve({
              ...base,
              readResource: async (params: { uri: string }) => {
                const res = await base.readResource(params);
                return {
                  ...res,
                  _meta: { ui: { prefersBorder: true } },
                  contents: res.contents.map((c) => ({
                    ...c,
                    _meta: { ui: { prefersBorder: false } },
                  })),
                };
              },
            });
          },
          startManagedApp: () => ({
            pid: 66000,
            ready: Promise.resolve({
              version: 1 as const,
              appCid: FAKE_APP_CID,
              bundleCid: FAKE_BUNDLE_CID,
              interfaces: {
                mcp: {
                  transport: "streamable-http" as const,
                  url: "http://127.0.0.1:4399/mcp",
                },
              },
            }),
            exited: new Promise((res) => {
              triggers.push(() => {
                res(exitVariant);
              });
            }),
            close: () => Promise.resolve(),
          }),
        });
        const sv = (
          await regVar.openSession({ target: FAKE_BUNDLE_CID }, "vp-v")
        ).session.sessionId;
        if (exitVariant.cancelled) {
          // Exercise fetchViewHtml with both result._meta and entry._meta
          const htmlRes = await regVar.fetchViewHtml(sv, "ui://meta/v");
          expect(htmlRes.meta).toBeDefined();
          // Detach then reuse detached session with viewportId + openBrowser
          await regVar.onViewportDisconnected("vp-v");
          const reused = await regVar.openSession(
            { target: FAKE_BUNDLE_CID, openBrowser: false },
            "vp-v2",
          );
          expect(reused.session).toBeDefined();
        }
        const closedVar = await regVar.closeSessionVerified({
          sessionId: sv,
          action: "save",
          waitTimeoutMs: 500,
        });
        expect(closedVar.status).toBe("failed");
        await regVar.shutdown();
      }

      await reg.shutdown();
    });
  },
);

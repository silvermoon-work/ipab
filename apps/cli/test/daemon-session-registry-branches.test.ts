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

import { HostError } from "../src/host-error.js";
import {
  EmbedSessionError,
  type EmbedSessionTargetSpec,
} from "../src/daemon-embed-session.js";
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
  type ManagedDaemonAppExit,
  type SessionRunHost,
} from "../src/daemon-session-registry.js";
import { DEFAULT_DOWNSTREAM_TIMEOUT_MS } from "../src/session-registry/types.js";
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

describe("owned App startup failures", { tags: ["unit"] }, () => {
  it.each([
    {
      name: "invalid IPC frame",
      script: 'process.send("invalid-frame"); setInterval(() => {}, 1000);',
      message: "Invalid IPAB context frame",
    },
    {
      name: "duplicate pending request",
      script:
        'const frame = { version: 1, kind: "rpc.request", id: 100, operation: "wait" }; process.send(frame); process.send(frame); setInterval(() => {}, 1000);',
      message: "capacity or identity violation",
    },
    {
      name: "request capacity exceeded",
      script:
        'for (let id = 100; id < 133; id++) process.send({ version: 1, kind: "rpc.request", id, operation: "wait" }); setInterval(() => {}, 1000);',
      message: "capacity or identity violation",
    },
    {
      name: "early process exit",
      script: "process.exit(7);",
      message: "App exited before opening ipab.mcp channel",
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
        process.send({ version: 1, kind: "rpc.request", id: 100, operation: "reject" });
      `,
      message: "App exited before opening ipab.mcp channel",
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
      cleanups.push(async () => {
        await registry.shutdown();
      });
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
  it("preserves embed binding errors and explicit App resolution without hiding unrelated failures", async () => {
    const stateDir = await makeTempDir("embed-binding-errors");
    const spec: EmbedSessionTargetSpec = {
      kind: "target",
      target: FAKE_BUNDLE_CID,
      swarm: null,
      appCid: null,
      newSession: false,
      viewUri: null,
      readOnly: false,
    };
    await expect(
      new SessionRegistry({ stateDir }).resolveOpenTargetForEmbed(spec),
    ).rejects.toMatchObject({ code: "DAEMON_UNAVAILABLE" });

    const runHost: SessionRunHost = new FakeSessionRunHost();
    const resolveTarget = vi.fn((value: string) => Promise.resolve(value));
    const registry = new SessionRegistry({ stateDir, runHost, resolveTarget });
    await expect(registry.resolveOpenTargetForEmbed(spec)).resolves.toBeNull();
    const resolveOpenTarget =
      vi.fn<NonNullable<SessionRunHost["resolveOpenTarget"]>>();
    runHost.resolveOpenTarget = resolveOpenTarget;
    const resolved = {
      reuseKey: "embed-target",
      kind: "cid" as const,
      targetLabel: spec.target,
      normalizedTarget: spec.target,
      bundleCid: spec.target,
      appCid: FAKE_APP_CID,
      swarmUrl: null,
      openTarget: null,
    };
    for (const inputSchema of [undefined, FAKE_BUNDLE_CID]) {
      resolveOpenTarget.mockResolvedValueOnce({
        ...resolved,
        appCid: "",
        ...(inputSchema !== undefined ? { inputSchema } : {}),
      });
      await expect(
        registry.resolveOpenTargetForEmbed(spec),
      ).rejects.toMatchObject({
        code: "EMBED_NO_APP_BOUND",
        details: {
          target: spec.target,
          ...(inputSchema !== undefined ? { schemaCid: inputSchema } : {}),
        },
      });
    }
    for (const { failure, schemaCid } of [
      {
        failure: new HostError("Missing binding", 1, "NO_ASSOCIATION", "open", {
          schemaCid: FAKE_BUNDLE_CID,
        }),
        schemaCid: FAKE_BUNDLE_CID,
      },
      {
        failure: new HostError(
          `Schema ${FAKE_BUNDLE_CID} has no App`,
          1,
          "EMBED_NO_APP_BOUND",
        ),
        schemaCid: FAKE_BUNDLE_CID,
      },
      { failure: new HostError("Missing binding", 1, "NO_ASSOCIATION") },
    ]) {
      resolveOpenTarget.mockRejectedValueOnce(failure);
      await expect(
        registry.resolveOpenTargetForEmbed(spec),
      ).rejects.toMatchObject({
        code: "EMBED_NO_APP_BOUND",
        details: {
          target: spec.target,
          ...(schemaCid !== undefined ? { schemaCid } : {}),
        },
      });
    }
    for (const failure of [
      new EmbedSessionError("EMBED_FORBIDDEN", "Embedding denied"),
      new HostError("Store unavailable", 1, "CONTENT_UNAVAILABLE"),
      new Error("Store read failed"),
    ]) {
      resolveOpenTarget.mockRejectedValueOnce(failure);
      await expect(registry.resolveOpenTargetForEmbed(spec)).rejects.toBe(
        failure,
      );
    }
    for (const appCid of ["console", FAKE_APP_CID]) {
      resolveOpenTarget.mockResolvedValueOnce(resolved);
      await expect(
        registry.resolveOpenTargetForEmbed({
          ...spec,
          swarm: "local",
          appCid,
        }),
      ).resolves.toEqual(resolved);
      expect(resolveOpenTarget).toHaveBeenLastCalledWith({
        target: spec.target,
        swarm: "local",
        appCid,
      });
    }
    expect(resolveTarget).not.toHaveBeenCalledWith("console");
  });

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
      expect(reg.resolveSessionId("run-5")).toBe("s5");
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

      // Next registered CLI session without runId receives a canonical UUID
      const next = await reg.registerCliSession({ mode: "exec" });
      expect(next.sessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(next.runId).toBeNull();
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
          processExited: new Promise(() => {}),
          exited: new Promise(() => {}),
          close: () => Promise.resolve(),
        }),
      });

      // Pre-register an explicit UUID CLI session without runId
      const preUuid = "550e8400-e29b-41d4-a716-446655440099";
      const preReg = await reg.registerCliSession({
        sessionId: ` ${preUuid} `,
        mode: "exec",
      });
      expect(preReg.sessionId).toBe(preUuid);
      expect(preReg.runId).toBeNull();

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
      expect(opened.session.sessionId).toBe(opened.session.runId);
      expect(opened.session.sessionId).not.toBe(preUuid);
      expect(opened.session.webUrl).toBe("http://127.0.0.1:8080/");
      expect(opened.tools).toEqual([]);
      expect(runHost.prepared[0]).toMatchObject({
        origin: "open",
        targetCid: "ipab:///my-target",
      });

      // Capacity reached
      await expect(reg.execSession({ app: "other-app" })).rejects.toMatchObject(
        { code: "MAX_SESSIONS_REACHED" },
      );

      await reg.shutdown();

      // Explicit local paths still delegate to resolveTarget
      const regLocal = new SessionRegistry({
        stateDir,
        maxSessions: 2,
        runHost,
        resolveTarget: (input) => Promise.resolve(`resolved:${input}`),
        startManagedApp: () => ({
          pid: 5556,
          ready: Promise.resolve({
            version: 1,
            appCid:
              "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
            bundleCid: FAKE_BUNDLE_CID,
            interfaces: {
              web: { url: "http://127.0.0.1:8080/" },
            },
          }),
          processExited: new Promise(() => {}),
          exited: new Promise(() => {}),
          close: () => Promise.resolve(),
        }),
      });
      await regLocal.openSession({
        target: "./my-local-target",
        app: "my-app",
        swarm: "local",
      });
      expect(runHost.prepared[1]).toMatchObject({
        origin: "open",
        targetCid: "resolved:./my-local-target",
      });
      await regLocal.shutdown();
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
          processExited: Promise.resolve({ code: 1, signal: null }),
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

    it("enforces DEFAULT_DOWNSTREAM_TIMEOUT_MS for delayed success vs silent tool and unchanged resource deadlines", async () => {
      const stateDir = await makeTempDir("downstream-deadlines");
      const observedToolTimeouts: Array<number | undefined> = [];
      const observedResourceTimeouts: Array<number | undefined> = [];

      const delayedClient: DownstreamMcpClient = {
        listTools: () =>
          Promise.resolve({
            tools: [
              {
                name: "delayed_ok",
                description: "Completes before deadline",
                inputSchema: { type: "object" },
              },
              {
                name: "silent_hang",
                description: "Never responds",
                inputSchema: { type: "object" },
              },
            ],
          }),
        listResources: () =>
          Promise.resolve({
            resources: [
              {
                uri: FAKE_VIEW_URI,
                name: "view",
                mimeType: MCP_APPS_MIME_TYPE,
              },
            ],
          }),
        callTool: (params, options) => {
          observedToolTimeouts.push(options?.timeoutMs);
          if (params.name === "delayed_ok") {
            return new Promise<CallToolResult>((resolveCall) => {
              setTimeout(() => {
                resolveCall({
                  content: [{ type: "text", text: "completed-in-budget" }],
                  structuredContent: { ok: true },
                });
              }, DEFAULT_DOWNSTREAM_TIMEOUT_MS - 500);
            });
          }
          return new Promise<CallToolResult>(() => {});
        },
        readResource: (_params, options) => {
          observedResourceTimeouts.push(options?.timeoutMs);
          return new Promise<ReadResourceResult>(() => {});
        },
        close: () => Promise.resolve(),
      };

      const reg = new SessionRegistry({
        stateDir,
        createDownstreamClient: () => Promise.resolve(delayedClient),
      });
      const registered = await reg.registerCliSession({
        mode: "open",
        mcpUrl: "http://127.0.0.1:1/mcp",
      });
      // Populate live catalog before switching to fake timers.
      await reg.inspectSession(registered.sessionId);

      vi.useFakeTimers();
      try {
        // 1. Delayed tool completing just under 30s succeeds cleanly.
        const okPromise = reg.callTool(registered.sessionId, "delayed_ok", {});
        await vi.advanceTimersByTimeAsync(DEFAULT_DOWNSTREAM_TIMEOUT_MS - 500);
        const okRes = await okPromise;
        expect(okRes.result.structuredContent).toEqual({ ok: true });
        expect(observedToolTimeouts[0]).toBe(DEFAULT_DOWNSTREAM_TIMEOUT_MS);

        // 2. Silent tool hits DEFAULT_DOWNSTREAM_TIMEOUT_MS (30s) deadline.
        const hangPromise = reg.callTool(
          registered.sessionId,
          "silent_hang",
          {},
        );
        const hangExpect = expect(hangPromise).rejects.toThrow("timed out");
        await vi.advanceTimersByTimeAsync(DEFAULT_DOWNSTREAM_TIMEOUT_MS + 10);
        await hangExpect;
        expect(observedToolTimeouts[1]).toBe(DEFAULT_DOWNSTREAM_TIMEOUT_MS);

        // 3. Resource read retains the exact unchanged DEFAULT_DOWNSTREAM_TIMEOUT_MS deadline.
        const resPromise = reg.fetchViewHtml(registered.sessionId);
        const resExpect = expect(resPromise).rejects.toThrow("timed out");
        await vi.advanceTimersByTimeAsync(DEFAULT_DOWNSTREAM_TIMEOUT_MS + 10);
        await resExpect;
        expect(observedResourceTimeouts[0]).toBe(DEFAULT_DOWNSTREAM_TIMEOUT_MS);
      } finally {
        vi.useRealTimers();
      }
    });
  },
);

describe(
  "SessionRegistry closeSession and shutdown branches",
  { tags: ["unit"] },
  () => {
    it("handles daemon graceful close, publishOutput, concurrent single-flight close, crashed cleanup, and idempotent finished close", async () => {
      const stateDir = await makeTempDir("close-daemon");
      const runHost = new FakeSessionRunHost();

      // 1. Daemon session with shutdown negotiation + publishOutput + single-flight concurrent close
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
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const s1 = (
        await reg1.openSession({ target: FAKE_BUNDLE_CID, swarm: "local" })
      ).session.sessionId;

      // Legacy save:true is rejected with VALIDATION_ERROR
      await expect(
        reg1.closeSession({ sessionId: s1, save: true }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // Concurrent closeSession calls share closingPromise immediately without duplicate publishOutput
      const close1 = reg1.closeSession({
        sessionId: s1,
        publishTarget: "my-doc",
      });
      const close2 = reg1.closeSession({
        sessionId: s1,
        publishTarget: "my-doc",
      });
      const [c1, c2] = await Promise.all([close1, close2]);
      expect(c1).toEqual(c2);
      expect(c1.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(c1.published).toEqual({ target: "my-doc", cid: FAKE_BUNDLE_CID });
      expect(c1.negotiation.outcome).toBe("exited_gracefully");
      expect(runHost.published).toHaveLength(1);

      // Idempotent close on already finished session
      const c3 = await reg1.closeSession({ sessionId: s1 });
      expect(c3).toEqual(c1);

      // 2. Crashed session cleanup -> finished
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
      expect(cleaned).toMatchObject({
        sessionId: s3,
        status: "finished",
        saved: false,
        outputCid: null,
        negotiation: { outcome: "exited_gracefully" },
      });

      // 3. Exec session preserves outputCid on graceful close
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

    it("handles CLI close via heartbeat shutdownAck, authoritative unregister, and unresponsive timeout", async () => {
      const stateDir = await makeTempDir("close-cli");

      // 1. Modern CLI session wakes via heartbeat shutdownAck + unregisterCliSession
      const reg = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 120,
        graceMs: 120,
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const s1 = await reg.registerCliSession({
        mode: "open",
        mcpUrl: "http://127.0.0.1:1/mcp",
        capabilities: ["shutdown-negotiation"],
      });
      const closePromise = reg.closeSession({
        sessionId: s1.sessionId,
      });
      await new Promise((r) => setTimeout(r, 10));
      const hb = await reg.heartbeatCliSession(s1.sessionId);
      expect(hb.closeRequest?.reason).toBe("user_close");
      await reg.heartbeatCliSession(s1.sessionId, {
        shutdownAck: {
          requestId: hb.closeRequest!.requestId,
          decision: "accepted",
        },
      });
      await reg.unregisterCliSession(s1.sessionId, {
        saved: true,
        outputCid: FAKE_BUNDLE_CID,
        exitCode: 0,
        signal: null,
        cancelled: false,
      });
      const closed1 = await closePromise;
      expect(closed1.status).toBe("finished");
      expect(closed1.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(closed1.negotiation.outcome).toBe("exited_gracefully");

      // 2. Modern CLI session that never responds times out cleanly without killing
      const reg2 = new SessionRegistry({
        stateDir,
        shutdownNegotiationTimeoutMs: 40,
        graceMs: 40,
        isProcessAlive: () => true,
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const s2 = await reg2.registerCliSession({
        mode: "open",
        readOnly: false,
        pid: 41234,
        mcpUrl: "http://127.0.0.1:2/mcp",
        capabilities: ["shutdown-negotiation"],
      });
      const timedOut = await reg2.closeSession({
        sessionId: s2.sessionId,
      });
      expect(timedOut.negotiation.outcome).toBe("timed_out");
      expect(timedOut.negotiation.timeoutPhase).toBe("negotiation_response");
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
          processExited: Promise.resolve({ code: 1, signal: null }),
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
      const legacyCliClose = await regDaemonClose.closeSession({
        sessionId: sCliClose.sessionId,
      });
      expect(legacyCliClose.negotiation.outcome).toBe("rejected");
      expect(legacyCliClose.negotiation.appCode).toBe("LEGACY_CLI_UNSUPPORTED");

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
      await expect(regShut.shutdown({ force: true })).resolves.toMatchObject({
        accepted: true,
      });
    });

    it("covers closeSessionVerified across daemon and CLI close/cleanup branches", async () => {
      const stateDir = await makeTempDir("close-verified");
      const runHost = new FakeSessionRunHost();

      // 1. Daemon graceful close accepted -> completed with outputCid
      const regOk = new SessionRegistry({
        stateDir,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () =>
          fakeManagedApp({ outputCid: FAKE_BUNDLE_CID, exitAfterMs: 10 }),
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const sOk = (await regOk.openSession({ target: FAKE_BUNDLE_CID })).session
        .sessionId;
      const rOk = await regOk.closeSessionVerified({
        sessionId: sOk,
        action: "close",
        waitTimeoutMs: 300,
      });
      expect(rOk.status).toBe("completed");
      expect(rOk.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(rOk.negotiation?.outcome).toBe("exited_gracefully");

      // 2. Daemon exec close preserves outputCid
      const sExec = (await regOk.execSession({ app: FAKE_APP_CID })).session
        .sessionId;
      const rExec = await regOk.closeSessionVerified({
        sessionId: sExec,
        action: "close",
        waitTimeoutMs: 200,
      });
      expect(rExec.status).toBe("completed");
      expect(rExec.outputCid).toBe(FAKE_BUNDLE_CID);

      // 3. Modern CLI close verified with accepted + unregister -> completed
      const regCliOk = new SessionRegistry({
        stateDir,
        createDownstreamClient: () => Promise.resolve(makeSimpleClient()),
      });
      const sCliOk = await regCliOk.registerCliSession({
        mode: "open",
        readOnly: false,
        mcpUrl: "http://127.0.0.1:303/mcp",
        capabilities: ["shutdown-negotiation"],
      });
      const closeCliP = regCliOk.closeSessionVerified({
        sessionId: sCliOk.sessionId,
        action: "close",
        waitTimeoutMs: 300,
      });
      await new Promise((r) => setTimeout(r, 15));
      const hb = await regCliOk.heartbeatCliSession(sCliOk.sessionId);
      await regCliOk.heartbeatCliSession(sCliOk.sessionId, {
        shutdownAck: {
          requestId: hb.closeRequest!.requestId,
          decision: "accepted",
        },
      });
      await regCliOk.unregisterCliSession(sCliOk.sessionId, {
        saved: true,
        outputCid: FAKE_BUNDLE_CID,
        exitCode: 0,
      });
      const rCliOk = await closeCliP;
      expect(rCliOk.status).toBe("completed");
      expect(rCliOk.outputCid).toBe(FAKE_BUNDLE_CID);

      // 4. Not found + unknown-run reportOpenSessionMetadata
      await expect(
        regCliOk.closeSessionVerified({
          sessionId: "does-not-exist",
          action: "close",
        }),
      ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });

      expect(
        regCliOk.reportOpenSessionMetadata("unknown-run", {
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

    it("rejects early exit before opening ipab.mcp channel", async () => {
      const dir = await makeTempDir("child-bad-desc");

      // Early exit before opening channel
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
        process.send({ version: 1, kind: "rpc.request", id: 77, operation: "hang", args: null });
        process.send({ version: 1, kind: "rpc.request", id: 77, operation: "hang", args: null });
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

      // 3. Read-only snapshots & reportOpenSessionMetadata validation guards
      expect(regDup.snapshotSession("nonexistent-session")).toBeNull();
      const allSnaps = regDup.snapshotSessions({ includeFinished: true });
      expect(Array.isArray(allSnaps)).toBe(true);
      const activeOnlySnaps = regDup.snapshotSessions({
        includeFinished: false,
      });
      expect(activeOnlySnaps.every((s) => s.status !== "finished")).toBe(true);
      expect(
        regDup.reportOpenSessionMetadata("nonexistent-run", {
          sequence: 1,
          revision: 0,
          dirty: false,
          status: "open",
          inputCid: FAKE_BUNDLE_CID,
          lastSavedRevision: 0,
          changedFromInput: false,
        }),
      ).toBe(false);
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
            processExited: exited.then(({ code, signal }) => ({
              code,
              signal,
            })),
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

      // 3. registerCliChannelSession (explicit matching sessionId, open-v1 lifecycle, onClose), ensureSessionReady, and heartbeatCliSession
      let cliOnClose: (() => void) | undefined;
      const cliReg = await reg.registerCliChannelSession({
        sessionId: "  run-cli-1  ",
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
      expect(cliReg.session.sessionId).toBe("run-cli-1");
      await reg.ensureSessionReady("nonexistent-session");
      await reg.ensureSessionReady(s1.session.sessionId); // finished
      await reg.ensureSessionReady("run-cli-1"); // connects channel
      await reg.ensureSessionReady("run-cli-1"); // already toolsLoaded

      const hb = await reg.heartbeatCliSession("run-cli-1", {
        revision: 3,
        webUrl: "http://127.0.0.1:4444/",
        mcpUrl: "http://127.0.0.1:4445/mcp",
        checkpoint: { bundleCid: FAKE_BUNDLE_CID, revision: 3 },
      });
      expect(hb.ok).toBe(true);
      expect(reg.snapshotSession("run-cli-1")?.revision).toBe(3);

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
        runId: "r-disc",
        mode: "open",
        channelEndpoint: mkChannel("ch-disc"),
      });
      await reg.disconnectSession("r-disc", "stream closed");
      expect(reg.snapshotSession("r-disc")?.status).toBe("disconnected");

      // 2. reconcileCliRun -> succeeded (finished) + disconnectSession no-op on terminal
      await reg.reconcileCliRun(mkRecord("r-disc", "succeeded", 0));
      expect(reg.snapshotSession("r-disc")?.status).toBe("finished");
      await reg.disconnectSession("r-disc", "ignored after terminal");
      expect(reg.snapshotSession("r-disc")?.status).toBe("finished");

      // 3. reconcileCliRun -> daemon shutdown cancelled
      await reg.registerCliChannelSession({
        runId: "r-shut",
        mode: "open",
        channelEndpoint: mkChannel("ch-shut"),
      });
      await reg.reconcileCliRun(
        mkRecord("r-shut", "cancelled", null, "Daemon shutting down."),
        { signal: "SIGTERM", cancelled: true },
      );
      expect(reg.snapshotSession("r-shut")?.status).toBe("finished");

      // 4. reconcileCliRun -> external interruption (Ctrl+C / SIGTERM)
      await reg.registerCliChannelSession({
        runId: "r-int",
        mode: "open",
        channelEndpoint: mkChannel("ch-int"),
      });
      await reg.reconcileCliRun(mkRecord("r-int", "cancelled", null), {
        signal: "SIGINT",
        cancelled: false,
      });
      expect(reg.snapshotSession("r-int")?.status).toBe("interrupted");

      // 5. reconcileCliRun -> application crash (failed / SIGSEGV)
      await reg.registerCliChannelSession({
        runId: "r-crash",
        mode: "open",
        channelEndpoint: mkChannel("ch-crash"),
      });
      await reg.reconcileCliRun(
        mkRecord("r-crash", "failed", 1, "uncaught exception"),
        { signal: "SIGSEGV", cancelled: false },
      );
      expect(reg.snapshotSession("r-crash")?.status).toBe("crashed");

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
            processExited: exited.then(({ code, signal }) => ({
              code,
              signal,
            })),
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

      // 5. closeSessionVerified abnormal exit variants: cancelled, external interruption (SIGTERM), non-zero crash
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
        const viewApp = new FakeDownstreamApp().addView({
          uri: "ui://meta/v",
          html: "<html>meta</html>",
        });
        const regVar = new SessionRegistry({
          stateDir: dir,
          graceMs: 200,
          runHost,
          resolveTarget: (x) => Promise.resolve(x),
          createDownstreamClient: () => {
            const base = viewApp.asClient();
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
          startManagedApp: () => {
            const exited = new Promise<ManagedDaemonAppExit>((res) => {
              triggers.push(() => {
                res(exitVariant);
              });
            });
            return {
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
              processExited: exited.then(({ code, signal }) => ({
                code,
                signal,
              })),
              exited,
              requestShutdown: (params) => {
                setTimeout(() => {
                  for (const t of triggers) t();
                }, 10);
                return Promise.resolve({
                  version: 1,
                  kind: "lifecycle.shutdown.response",
                  requestId: params.requestId,
                  decision: "accepted",
                });
              },
              close: () => Promise.resolve(),
            };
          },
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
          action: "close",
          waitTimeoutMs: 500,
        });
        expect(closedVar.status).toBe("failed");
        expect(closedVar.negotiation?.outcome).toBe("exited_abnormally");
        await regVar.shutdown({ force: true });
      }

      await reg.shutdown({ force: true });
    });
  },
);

describe(
  "BUG-005: standard Open App save checkpoint observation",
  { tags: ["mock"] },
  () => {
    const CID_B = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    const CID_C = "bafybeihr44popgdmjmkomrpqpv527fclqiceplldw5s3q2man65j272hk4";

    it("records checkpoints for both bare and writable Open save results, deduplicates with SDK reports in either order, and ignores non-saved/invalid/exec calls", async () => {
      const dir = await makeTempDir("bug005-save-history");
      await privateDirectory(dir, "swarm-daemon");
      let currentMs = Date.parse("2026-12-19T10:00:00.000Z");
      const nextSaveResponses: Array<{
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      }> = [];

      const makeStubClient = (): DownstreamMcpClient => ({
        listTools: () =>
          Promise.resolve({
            tools: [
              {
                name: "update_document",
                inputSchema: { type: "object", properties: {} },
              },
              {
                name: "save",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          }),
        listResources: () => Promise.resolve({ resources: [] }),
        callTool: ({ name }) => {
          if (name === "update_document") {
            return Promise.resolve({
              content: [{ type: "text", text: "dirty" }],
              structuredContent: { revision: 1, dirty: true },
            });
          }
          const next = nextSaveResponses.shift() ?? {
            structuredContent: {
              status: "unchanged",
              bundleCid: CID_B,
              revision: 1,
              uri: null,
            },
          };
          return Promise.resolve({
            content: [{ type: "text", text: "save" }],
            ...(next.isError ? { isError: true } : {}),
            ...(next.structuredContent
              ? { structuredContent: next.structuredContent }
              : {}),
          });
        },
        readResource: () => Promise.resolve({ contents: [] }),
        close: () => Promise.resolve(),
      });

      const runHost = new FakeSessionRunHost();
      const reg = new SessionRegistry({
        stateDir: dir,
        now: () => currentMs,
        runHost,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => fakeManagedApp(),
        createDownstreamClient: () => Promise.resolve(makeStubClient()),
      });
      await reg.init();

      // 1. Bare CID Open session: save result first, then duplicate SDK checkpoint report -> single entry preserving first createdAt.
      const bareOpened = await reg.openSession({ target: FAKE_BUNDLE_CID });
      const bareSid = bareOpened.session.sessionId;
      const bareRunId = bareOpened.session.runId!;

      // Dirty edit must add zero checkpoints.
      await reg.callTool(bareSid, "update_document", {});
      expect(reg.getSessionDetail(bareSid)?.checkpoints).toEqual([]);

      // Invalid / non-saved results must add zero checkpoints.
      nextSaveResponses.push(
        {
          structuredContent: {
            status: "unchanged",
            bundleCid: CID_B,
            revision: 1,
            uri: null,
          },
        },
        {
          structuredContent: {
            status: "conflict",
            uri: "ipab://local/notes/a",
            baseCid: FAKE_BUNDLE_CID,
            localCid: CID_B,
            remoteCid: CID_C,
            revision: 1,
          },
        },
        {
          isError: true,
          structuredContent: {
            status: "saved",
            bundleCid: CID_B,
            revision: 1,
            uri: null,
          },
        },
        {
          structuredContent: {
            status: "saved",
            bundleCid: "not-a-valid-cid",
            revision: 1,
            uri: null,
          },
        },
        {
          structuredContent: {
            status: "saved",
            bundleCid: CID_B,
            revision: -1,
            uri: null,
          },
        },
        {
          structuredContent: {
            status: "saved",
            bundleCid: CID_B,
            revision: 1.5,
            uri: null,
          },
        },
        {
          structuredContent: {
            status: "saved",
            bundleCid: CID_B,
            revision: 1,
            uri: "https://example.invalid/notes/a",
          },
        },
        {
          structuredContent: {
            status: "saved",
            bundleCid: CID_B,
            revision: 1,
          },
        },
      );
      for (let i = 0; i < 8; i++) {
        await reg.callTool(bareSid, "save", {});
      }
      reg.notifyOpenTargetSaved(bareRunId, CID_B, CID_B);
      expect(reg.getSessionDetail(bareSid)?.checkpoints).toEqual([]);

      // Real bare save (uri: null) -> checkpoint recorded immediately & persisted before show.
      const firstTimestamp = new Date(currentMs).toISOString();
      nextSaveResponses.push({
        structuredContent: {
          status: "saved",
          bundleCid: CID_B,
          revision: 1,
          uri: null,
        },
      });
      await reg.callTool(bareSid, "save", {});
      const bareAfterFirst = reg.getSessionDetail(bareSid)!;
      expect(bareAfterFirst.checkpointsCount).toBe(1);
      expect(bareAfterFirst.checkpoints).toEqual([
        { bundleCid: CID_B, revision: 1, createdAt: firstTimestamp },
      ]);

      // Later duplicate SDK report for (CID_B, 1) must preserve original createdAt & count 1.
      currentMs += 5_000;
      reg.reportOpenSessionMetadata(bareRunId, {
        sequence: 1,
        revision: 1,
        status: "open",
        inputCid: FAKE_BUNDLE_CID,
        confirmedCid: CID_B,
        lastSavedRevision: 1,
        dirty: false,
        changedFromInput: true,
        checkpoint: { bundleCid: CID_B, revision: 1 },
      });
      expect(reg.getSessionDetail(bareSid)?.checkpoints).toEqual([
        { bundleCid: CID_B, revision: 1, createdAt: firstTimestamp },
      ]);

      // Distinct second save (CID_C, 2) -> appended in order.
      currentMs += 5_000;
      const secondTimestamp = new Date(currentMs).toISOString();
      nextSaveResponses.push({
        structuredContent: {
          status: "saved",
          bundleCid: CID_C,
          revision: 2,
          uri: null,
        },
      });
      await reg.callTool(bareSid, "save", {});
      expect(reg.getSessionDetail(bareSid)?.checkpoints).toEqual([
        { bundleCid: CID_B, revision: 1, createdAt: firstTimestamp },
        { bundleCid: CID_C, revision: 2, createdAt: secondTimestamp },
      ]);

      // 2. Writable URI Open session: SDK checkpoint report arrives FIRST, then save tool returns -> still 1 entry, independent of bare session.
      const writableOpened = await reg.openSession({
        target: "ipab://local/notes/a",
        swarm: "local",
      });
      const writableSid = writableOpened.session.sessionId;
      const writableRunId = writableOpened.session.runId!;
      expect(reg.getSessionDetail(writableSid)?.checkpoints).toEqual([]);

      reg.reportOpenSessionMetadata(writableRunId, {
        sequence: 1,
        revision: 1,
        status: "open",
        inputCid: FAKE_BUNDLE_CID,
        confirmedCid: CID_B,
        lastSavedRevision: 1,
        dirty: false,
        changedFromInput: true,
        checkpoint: { bundleCid: CID_B, revision: 1 },
      });
      const reportCreatedAt =
        reg.getSessionDetail(writableSid)!.checkpoints[0]!.createdAt;

      currentMs += 5_000;
      nextSaveResponses.push({
        structuredContent: {
          status: "saved",
          bundleCid: CID_B,
          revision: 1,
          uri: "ipab://local/notes/a",
        },
      });
      await reg.callTool(writableSid, "save", {});
      expect(reg.getSessionDetail(writableSid)?.checkpoints).toEqual([
        { bundleCid: CID_B, revision: 1, createdAt: reportCreatedAt },
      ]);

      // Writable save without prior SDK checkpoint report also records cleanly.
      currentMs += 5_000;
      const writableSecondTs = new Date(currentMs).toISOString();
      nextSaveResponses.push({
        structuredContent: {
          status: "saved",
          bundleCid: CID_C,
          revision: 2,
          uri: "ipab://local/notes/a",
        },
      });
      await reg.callTool(writableSid, "save", {});
      expect(reg.getSessionDetail(writableSid)?.checkpoints).toEqual([
        { bundleCid: CID_B, revision: 1, createdAt: reportCreatedAt },
        { bundleCid: CID_C, revision: 2, createdAt: writableSecondTs },
      ]);

      // 3. Unrelated exec session with a tool named "save" must NOT record Open checkpoints.
      const execSession = await reg.registerCliSession({
        mode: "exec",
        mcpUrl: "http://127.0.0.1:4999/mcp",
      });
      nextSaveResponses.push({
        structuredContent: {
          status: "saved",
          bundleCid: CID_B,
          revision: 1,
          uri: null,
        },
      });
      await reg.callTool(execSession.sessionId, "save", {});
      expect(reg.getSessionDetail(execSession.sessionId)?.checkpoints).toEqual(
        [],
      );

      // 4. Persisted checkpoints survive registry reload from disk.
      const reloaded = new SessionRegistry({
        stateDir: dir,
        isProcessAlive: () => false,
      });
      await reloaded.init();
      expect(reloaded.getSessionDetail(bareSid)?.checkpoints).toEqual([
        { bundleCid: CID_B, revision: 1, createdAt: firstTimestamp },
        { bundleCid: CID_C, revision: 2, createdAt: secondTimestamp },
      ]);
      expect(reloaded.getSessionDetail(writableSid)?.checkpoints).toEqual([
        { bundleCid: CID_B, revision: 1, createdAt: reportCreatedAt },
        { bundleCid: CID_C, revision: 2, createdAt: writableSecondTs },
      ]);

      await reg.shutdown({ force: true });
      await reloaded.shutdown({ force: true });
    });
  },
);

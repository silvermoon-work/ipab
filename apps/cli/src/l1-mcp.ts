import { HostError } from "@ipab/host-client";
import {
  rejectPrivateBinding,
  requireLocalContent,
  selectContent,
  transferContent,
} from "./private-content.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  appList,
  fsGet,
  fsLs,
  fsSet,
  fsStat,
  parseKernelTarget,
} from "./kernel-content.js";
import {
  McpAppBridgeRegistry,
  type McpAppBridgeRegistryOptions,
} from "./l1-mcp-bridge.js";
import {
  createDeferredLocalWorkbenchClient,
  createDeferredScopedWorkbenchClient,
  withWorkbench,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchTarget,
} from "./workbench-client.js";

export interface CreateL1McpServerOptions {
  readonly client: WorkbenchClient;
  readonly bridgeOptions?: Omit<
    McpAppBridgeRegistryOptions,
    "client" | "onCatalogChanged"
  >;
}

function jsonToolResult(data: unknown): CallToolResult {
  const isRecord =
    typeof data === "object" && data !== null && !Array.isArray(data);
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    ...(isRecord ? { structuredContent: data as Record<string, unknown> } : {}),
  };
}

function extractErrorCode(err: unknown): string {
  if (err instanceof z.ZodError) {
    return "VALIDATION_ERROR";
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    typeof (err as { code?: unknown }).code === "string" &&
    (err as { code: string }).code.length > 0
  ) {
    return (err as { code: string }).code;
  }
  return "TOOL_EXECUTION_ERROR";
}

function extractErrorMessage(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues
      .map((issue) =>
        issue.path.length > 0
          ? `${issue.path.join(".")}: ${issue.message}`
          : issue.message,
      )
      .join("; ");
  }
  const raw = err instanceof Error ? err.message : String(err);
  const firstLine = raw.split(/\r?\n/u, 1)[0] ?? "Tool execution failed.";
  return firstLine.slice(0, 500);
}

function errorToolResult(err: unknown): CallToolResult {
  const body = {
    error: {
      code: extractErrorCode(err),
      message: extractErrorMessage(err),
    },
  };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
  };
}

interface StaticToolDefinition<TSchema extends z.ZodType> {
  readonly spec: Tool;
  readonly schema: TSchema;
  readonly handler: (args: z.infer<TSchema>) => Promise<CallToolResult>;
}

const emptyObjectSchema = z.object({}).strict();
const emptyInputSchema: Tool["inputSchema"] = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

/**
 * Create the 0.3.0 MCP control shell backed exclusively by a single `WorkbenchClient`
 * (25 static L0/L1 tools unconditionally registered + dynamic MCP App tool/UI Resource
 * bridge for running interactive activities, zero raw KernelClient escape hatch).
 */
export function createL1McpServer(options: CreateL1McpServerOptions): Server {
  const { client } = options;
  const spaceDoc = { type: "string", enum: ["shared", "private"] };
  const spaceSchema = z.enum(["shared", "private"]);
  const server = new Server(
    {
      name: "ipab-l1-host",
      version: "0.3.0",
    },
    {
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: true },
      },
    },
  );

  const bridge = new McpAppBridgeRegistry({
    ...options.bridgeOptions,
    client,
    onCatalogChanged: ({ toolsChanged, resourcesChanged }) => {
      if (!server.transport) return;
      if (toolsChanged) {
        void server.sendToolListChanged().catch(() => {});
      }
      if (resourcesChanged) {
        void server.sendResourceListChanged().catch(() => {});
      }
    },
  });

  const staticTools: StaticToolDefinition<z.ZodType>[] = [];
  const staticToolMap = new Map<string, StaticToolDefinition<z.ZodType>>();

  function defineStaticTool<TSchema extends z.ZodType>(
    spec: Tool,
    schema: TSchema,
    handler: (args: z.infer<TSchema>) => Promise<CallToolResult>,
  ): void {
    const def: StaticToolDefinition<z.ZodType> = {
      spec,
      schema,
      handler: handler as (args: unknown) => Promise<CallToolResult>,
    };
    staticTools.push(def);
    staticToolMap.set(spec.name, def);
  }

  defineStaticTool(
    {
      name: "host_status",
      description: "Inspect L1 host shell and L0 kernel watchdog status.",
      inputSchema: emptyInputSchema,
    },
    emptyObjectSchema,
    async () => jsonToolResult(await client.hostStatus()),
  );

  defineStaticTool(
    {
      name: "service_list",
      description:
        "List registered resident services and their runtime states.",
      inputSchema: emptyInputSchema,
    },
    emptyObjectSchema,
    async () => jsonToolResult(await client.serviceList()),
  );

  defineStaticTool(
    {
      name: "service_inspect",
      description: "Inspect a single registered resident service.",
      inputSchema: {
        type: "object",
        properties: { serviceId: { type: "string", minLength: 1 } },
        required: ["serviceId"],
        additionalProperties: false,
      },
    },
    z.object({ serviceId: z.string().min(1) }).strict(),
    async ({ serviceId }) =>
      jsonToolResult(await client.serviceInspect(serviceId)),
  );

  defineStaticTool(
    {
      name: "service_authorize",
      description:
        "Explicitly authorize a registered resident service by issuing a fresh launch_grant locked to current L0 trust epoch/barrier.",
      inputSchema: {
        type: "object",
        properties: { serviceId: { type: "string", minLength: 1 } },
        required: ["serviceId"],
        additionalProperties: false,
      },
    },
    z.object({ serviceId: z.string().min(1) }).strict(),
    async ({ serviceId }) =>
      jsonToolResult(await client.serviceAuthorize(serviceId)),
  );

  defineStaticTool(
    {
      name: "service_start",
      description:
        "Start a registered resident service (enforces dual-gate trust).",
      inputSchema: {
        type: "object",
        properties: { serviceId: { type: "string", minLength: 1 } },
        required: ["serviceId"],
        additionalProperties: false,
      },
    },
    z.object({ serviceId: z.string().min(1) }).strict(),
    async ({ serviceId }) =>
      jsonToolResult(await client.serviceStart(serviceId)),
  );

  defineStaticTool(
    {
      name: "service_stop",
      description:
        "Stop a resident service via the single 5s L0 session.stop window.",
      inputSchema: {
        type: "object",
        properties: { serviceId: { type: "string", minLength: 1 } },
        required: ["serviceId"],
        additionalProperties: false,
      },
    },
    z.object({ serviceId: z.string().min(1) }).strict(),
    async ({ serviceId }) =>
      jsonToolResult(await client.serviceStop(serviceId)),
  );

  defineStaticTool(
    {
      name: "session_list",
      description: "List interactive activities and their active attachments.",
      inputSchema: emptyInputSchema,
    },
    emptyObjectSchema,
    async () => jsonToolResult(await client.activityList()),
  );

  defineStaticTool(
    {
      name: "session_inspect",
      description: "Inspect an interactive activity by activityId.",
      inputSchema: {
        type: "object",
        properties: { activityId: { type: "string", minLength: 1 } },
        required: ["activityId"],
        additionalProperties: false,
      },
    },
    z.object({ activityId: z.string().min(1) }).strict(),
    async ({ activityId }) =>
      jsonToolResult(await client.activityInspect(activityId)),
  );

  defineStaticTool(
    {
      name: "session_open",
      description:
        "Open or reuse an interactive activity session and discover any bridged MCP App tools and ui:// resources.",
      inputSchema: {
        type: "object",
        properties: {
          appCid: { type: "string", minLength: 1 },
          targetId: { type: ["string", "null"] },
          singleton: { type: "boolean" },
          forceNew: { type: "boolean" },
          participantId: { type: "string" },
          argv: { type: "array", items: { type: "string" } },
        },
        required: ["appCid"],
        additionalProperties: false,
      },
    },
    z
      .object({
        appCid: z.string().min(1),
        targetId: z.string().nullable().optional(),
        singleton: z.boolean().optional(),
        forceNew: z.boolean().optional(),
        participantId: z.string().optional(),
        argv: z.array(z.string()).optional(),
      })
      .strict(),
    async (args) => {
      const opened = await client.activityOpen({
        appCid: args.appCid,
        ...(args.targetId !== undefined ? { targetId: args.targetId } : {}),
        ...(args.singleton !== undefined ? { singleton: args.singleton } : {}),
        ...(args.forceNew !== undefined ? { forceNew: args.forceNew } : {}),
        ...(args.participantId !== undefined
          ? { participantId: args.participantId }
          : {}),
        ...(args.argv !== undefined ? { argv: args.argv } : {}),
      });
      const bridgeSummary = await bridge.syncActivityAfterOpen(
        opened.activityId,
        opened.sessionId,
      );
      return jsonToolResult({
        ...opened,
        bridge: bridgeSummary,
      });
    },
  );

  defineStaticTool(
    {
      name: "session_suspend",
      description: "Suspend an interactive activity via L0 session.stop.",
      inputSchema: {
        type: "object",
        properties: { activityId: { type: "string", minLength: 1 } },
        required: ["activityId"],
        additionalProperties: false,
      },
    },
    z.object({ activityId: z.string().min(1) }).strict(),
    async ({ activityId }) => {
      const result = await client.activitySuspend(activityId);
      bridge.teardownActivity(activityId);
      return jsonToolResult(result);
    },
  );

  defineStaticTool(
    {
      name: "session_kill",
      description: "Force-kill an interactive activity via L0 session.kill.",
      inputSchema: {
        type: "object",
        properties: { activityId: { type: "string", minLength: 1 } },
        required: ["activityId"],
        additionalProperties: false,
      },
    },
    z.object({ activityId: z.string().min(1) }).strict(),
    async ({ activityId }) => {
      const result = await client.activityKill(activityId);
      bridge.teardownActivity(activityId);
      return jsonToolResult(result);
    },
  );

  defineStaticTool(
    {
      name: "session_note_get",
      description: "Read the current versioned handoff note for an activity.",
      inputSchema: {
        type: "object",
        properties: { activityId: { type: "string", minLength: 1 } },
        required: ["activityId"],
        additionalProperties: false,
      },
    },
    z.object({ activityId: z.string().min(1) }).strict(),
    async ({ activityId }) => jsonToolResult(await client.noteGet(activityId)),
  );

  defineStaticTool(
    {
      name: "session_note_set",
      description:
        "Atomically update or clear (text=null) an activity handoff note with version CAS and operationId idempotency.",
      inputSchema: {
        type: "object",
        properties: {
          activityId: { type: "string", minLength: 1 },
          expectedVersion: { type: "integer", minimum: 0 },
          text: { type: ["string", "null"] },
          operationId: { type: "string", minLength: 1 },
          author: { type: "string" },
        },
        required: ["activityId", "expectedVersion", "text", "operationId"],
        additionalProperties: false,
      },
    },
    z
      .object({
        activityId: z.string().min(1),
        expectedVersion: z.number().int().min(0),
        text: z.string().nullable(),
        operationId: z.string().min(1),
        author: z.string().optional(),
      })
      .strict(),
    async (args) =>
      jsonToolResult(
        await client.noteSet({
          activityId: args.activityId,
          expectedVersion: args.expectedVersion,
          text: args.text,
          operationId: args.operationId,
          ...(args.author !== undefined ? { author: args.author } : {}),
        }),
      ),
  );

  defineStaticTool(
    {
      name: "session_note_history",
      description: "Read the append-only handoff note history for an activity.",
      inputSchema: {
        type: "object",
        properties: { activityId: { type: "string", minLength: 1 } },
        required: ["activityId"],
        additionalProperties: false,
      },
    },
    z.object({ activityId: z.string().min(1) }).strict(),
    async ({ activityId }) =>
      jsonToolResult(await client.noteHistory(activityId)),
  );

  defineStaticTool(
    {
      name: "trust_inspect",
      description: "Inspect the L0 trust authority state.",
      inputSchema: emptyInputSchema,
    },
    emptyObjectSchema,
    async () => jsonToolResult(await client.trustInspect()),
  );

  defineStaticTool(
    {
      name: "trust_evaluate",
      description:
        "Evaluate L0 trust verdict for an appCid on the local device.",
      inputSchema: {
        type: "object",
        properties: {
          appCid: { type: "string", minLength: 1 },
          deviceId: { type: "string" },
        },
        required: ["appCid"],
        additionalProperties: false,
      },
    },
    z
      .object({
        appCid: z.string().min(1),
        deviceId: z.string().optional(),
      })
      .strict(),
    async ({ appCid, deviceId }) =>
      jsonToolResult(
        await client.trustEvaluate({
          appCid,
          ...(deviceId !== undefined ? { deviceId } : {}),
        }),
      ),
  );

  defineStaticTool(
    {
      name: "app_list",
      description:
        "List registered App Bundles under /ipab/apps/ in the IPAB content tree.",
      inputSchema: emptyInputSchema,
    },
    emptyObjectSchema,
    async () => {
      const apps = await appList(client);
      return jsonToolResult({ apps });
    },
  );

  defineStaticTool(
    {
      name: "fs_ls",
      description:
        "List entries in a directory path (or ipfs:// CID directory) in the local IPAB content tree. Requires a directory target (default: /); use fs_stat to inspect a single file or Bundle.",
      inputSchema: {
        type: "object",
        properties: {
          target: {
            type: "string",
            description:
              "Literal directory tree path or ipfs://<cid>[/<subpath>] with percent-encoded URI segments (default: /).",
          },
          all: { type: "boolean" },
          recursive: { type: "boolean" },
          space: spaceDoc,
        },
        additionalProperties: false,
      },
    },
    z
      .object({
        target: z.string().optional(),
        all: z.boolean().optional(),
        recursive: z.boolean().optional(),
        space: spaceSchema.optional(),
      })
      .strict(),
    async ({ target, all, recursive, space }) => {
      const parsedTarget = parseKernelTarget(target, {
        allowRoot: true,
        allowEmpty: true,
      });
      const entries = await fsLs(selectContent(client, space), parsedTarget, {
        all: Boolean(all),
        recursive: Boolean(recursive),
      });
      return jsonToolResult({ entries });
    },
  );

  defineStaticTool(
    {
      name: "fs_stat",
      description:
        "Inspect metadata of a file, directory, Bundle, or CID in the IPAB content tree.",
      inputSchema: {
        type: "object",
        properties: {
          target: {
            type: "string",
            description:
              "Literal tree path or ipfs://<cid>[/<subpath>] with percent-encoded URI segments (default: /).",
          },
          space: spaceDoc,
        },
        additionalProperties: false,
      },
    },
    z
      .object({ target: z.string().optional(), space: spaceSchema.optional() })
      .strict(),
    async ({ target, space }) => {
      const parsedTarget = parseKernelTarget(target, {
        allowRoot: true,
        allowEmpty: true,
      });
      const stat = await fsStat(selectContent(client, space), parsedTarget);
      return jsonToolResult(stat);
    },
  );

  defineStaticTool(
    {
      name: "fs_set",
      description:
        "Bind a CID or import a local file/directory/CAR into a path in the IPAB content tree with optimistic locking.",
      inputSchema: {
        type: "object",
        properties: {
          path: {
            type: "string",
            minLength: 1,
            description:
              "Literal destination tree path (e.g. /docs/C#/%20literal.txt). Do not URI-encode.",
          },
          source: {
            type: "string",
            minLength: 1,
            description:
              "CID (bafy.../Qm...) or literal local file/directory/CAR path to import and bind.",
          },
          expect: {
            type: "string",
            minLength: 1,
            description:
              'Optimistic lock precondition: "absent", "any", or expected current CID (takes precedence over replace).',
          },
          replace: {
            type: "boolean",
            description:
              'When expect is omitted, true maps to expect="any" and false/omitted maps to expect="absent".',
          },
          space: spaceDoc,
          fromSpace: spaceDoc,
          expectedHead: { type: "string", minLength: 1 },
        },
        required: ["path", "source"],
        additionalProperties: false,
      },
    },
    z
      .object({
        path: z.string().min(1),
        source: z.string().min(1),
        expect: z.string().min(1).optional(),
        replace: z.boolean().optional(),
        space: spaceSchema.optional(),
        fromSpace: spaceSchema.optional(),
        expectedHead: z.string().min(1).optional(),
      })
      .strict(),
    async (args) => {
      if (args.fromSpace !== undefined) {
        const to = args.space ?? "shared";
        if (args.fromSpace === "private" && to === "shared")
          rejectPrivateBinding();
        if (args.fromSpace !== to)
          throw new HostError(
            "Use fs_copy to copy between content spaces.",
            2,
            "INVALID_INPUT",
          );
        return jsonToolResult(
          await transferContent(
            client,
            "copy",
            args.source,
            args.path,
            args.fromSpace,
            to,
            {
              ...(args.expectedHead !== undefined
                ? { expectedHead: args.expectedHead }
                : {}),
              ...(args.expect !== undefined ? { expect: args.expect } : {}),
              ...(args.replace !== undefined ? { replace: args.replace } : {}),
            },
          ),
        );
      }
      const setOpts: {
        replace?: boolean;
        expect?: string;
        expectedHead?: string;
      } = {};
      if (args.expectedHead !== undefined)
        setOpts.expectedHead = args.expectedHead;
      if (args.expect !== undefined) {
        if (args.expect === "any") {
          setOpts.replace = true;
        } else if (args.expect !== "absent") {
          setOpts.expect = args.expect;
        }
      } else if (args.replace) {
        setOpts.replace = true;
      }
      const result = await fsSet(
        selectContent(client, args.space),
        args.path,
        args.source,
        setOpts,
      );
      return jsonToolResult(result);
    },
  );

  defineStaticTool(
    {
      name: "fs_get",
      description:
        "Download/materialize a file, directory, or Bundle from the IPAB content tree to a new local path (never overwrites existing paths).",
      inputSchema: {
        type: "object",
        properties: {
          target: {
            type: "string",
            minLength: 1,
            description:
              "Literal tree path or ipfs://<cid>[/<subpath>] with percent-encoded URI segments.",
          },
          output: {
            type: "string",
            minLength: 1,
            description:
              "Explicit new local destination file or directory path (fails with DESTINATION_EXISTS if already present).",
          },
          space: spaceDoc,
          car: { type: "boolean" },
        },
        required: ["target", "output"],
        additionalProperties: false,
      },
    },
    z
      .object({
        target: z.string().min(1),
        output: z.string().min(1),
        space: spaceSchema.optional(),
        car: z.boolean().optional(),
      })
      .strict(),
    async ({ target, output, space, car }) => {
      const parsedTarget = parseKernelTarget(target, {
        allowRoot: true,
        allowEmpty: false,
      });
      const result = await fsGet(selectContent(client, space), parsedTarget, {
        output,
        car: Boolean(car),
      });
      return jsonToolResult(
        space === "private"
          ? {
              ...result,
              warning:
                "The exported copy is no longer protected by the private content space.",
            }
          : result,
      );
    },
  );

  defineStaticTool(
    {
      name: "fs_scope",
      description:
        "Query the effective space boundary of a local path without reading or creating it.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, space: spaceDoc },
        required: ["path"],
        additionalProperties: false,
      },
    },
    z
      .object({ path: z.string().min(1), space: spaceSchema.optional() })
      .strict(),
    async ({ path, space }) => {
      const target = parseKernelTarget(path, {
        allowRoot: true,
        allowEmpty: false,
      });
      if (target.root !== null)
        throw new HostError(
          "Scope queries require a path, not a CID.",
          2,
          "INVALID_INPUT",
        );
      return jsonToolResult(
        await requireLocalContent(client).scope({
          path: target.path,
          space: space ?? "shared",
        }),
      );
    },
  );
  defineStaticTool(
    {
      name: "fs_snapshot",
      description:
        "Read a content tree head and cursor; select private only over local IPC.",
      inputSchema: {
        type: "object",
        properties: { space: spaceDoc },
        additionalProperties: false,
      },
    },
    z.object({ space: spaceSchema.optional() }).strict(),
    async ({ space }) =>
      jsonToolResult(await selectContent(client, space).content.snapshot()),
  );

  for (const verb of ["copy", "move"] as const) {
    defineStaticTool(
      {
        name: `fs_${verb}`,
        description:
          verb === "copy"
            ? "Copy a fixed CID using destination CAS. Private-to-shared copy requires expose=true and cannot publish the entire private root. A known CID may already be readable."
            : "Atomically move a current path within a local content space; never crosses spaces.",
        inputSchema: {
          type: "object",
          properties: {
            source: { type: "string" },
            destination: { type: "string" },
            fromSpace: spaceDoc,
            toSpace: spaceDoc,
            expect: { type: "string" },
            expectedHead: { type: "string" },
            ...(verb === "copy" ? { expose: { type: "boolean" } } : {}),
          },
          required: ["source", "destination", "fromSpace", "toSpace"],
          additionalProperties: false,
        },
      },
      z
        .object({
          source: z.string().min(1),
          destination: z.string().min(1),
          fromSpace: spaceSchema,
          toSpace: spaceSchema,
          expect: z.string().optional(),
          expectedHead: z.string().optional(),
          expose:
            verb === "copy" ? z.boolean().optional() : z.never().optional(),
        })
        .strict(),
      async ({
        source,
        destination,
        fromSpace,
        toSpace,
        expect,
        expectedHead,
        expose,
      }) =>
        jsonToolResult(
          await transferContent(
            client,
            verb,
            source,
            destination,
            fromSpace,
            toSpace,
            {
              ...(expect !== undefined ? { expect } : {}),
              ...(expectedHead !== undefined ? { expectedHead } : {}),
              ...(expose !== undefined ? { expose } : {}),
            },
          ),
        ),
    );
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await bridge.ensureInitialSync();
    return {
      tools: [...staticTools.map((t) => t.spec), ...bridge.listTools()],
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: rawArgs } = request.params;
    const staticDef = staticToolMap.get(name);
    if (staticDef) {
      try {
        const parsed = staticDef.schema.parse(rawArgs ?? {});
        return await staticDef.handler(parsed);
      } catch (err) {
        return errorToolResult(err);
      }
    }
    return await bridge.callBridgedTool(name, rawArgs, extra.signal);
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    await bridge.ensureInitialSync();
    return {
      resources: [...bridge.listResources()],
    };
  });

  server.setRequestHandler(
    ReadResourceRequestSchema,
    async (request, extra) => {
      return await bridge.readBridgedResource(request.params.uri, extra.signal);
    },
  );

  const origConnect = server.connect.bind(server);
  server.connect = async (transport: Transport): Promise<void> => {
    await origConnect(transport);
    bridge.startPolling();
  };

  const origClose = server.close.bind(server);
  server.close = async (): Promise<void> => {
    bridge.close();
    await origClose();
  };

  return server;
}

export interface McpStdinStream {
  once(event: "end" | "close", listener: () => void): unknown;
  off(event: "end" | "close", listener: () => void): unknown;
  readonly readableEnded?: boolean;
  readonly destroyed?: boolean;
}

export interface RunL1McpStdioOptions {
  readonly target: WorkbenchTarget;
  readonly workbenchOptions?: WorkbenchConnectionOptions;
  readonly transport?: Transport;
  readonly stdin?: McpStdinStream;
  readonly closeTimeoutMs?: number;
  readonly withWorkbenchFn?: typeof withWorkbench;
}

async function serveL1McpStdioWithClient(
  client: WorkbenchClient,
  options: RunL1McpStdioOptions,
): Promise<void> {
  const closeTimeoutMs = options.closeTimeoutMs ?? 2_000;
  const server = createL1McpServer({ client });
  const transport = options.transport ?? new StdioServerTransport();
  const stdinStream: McpStdinStream | undefined =
    options.stdin ?? (options.transport ? undefined : process.stdin);

  const prevTransportOnClose = transport.onclose;
  const prevTransportOnError = transport.onerror;
  let prevCloseCalled = false;
  const notifyPrevClose = () => {
    if (prevCloseCalled) return;
    prevCloseCalled = true;
    prevTransportOnClose?.();
  };

  let closed = false;
  let resolveClosed: (() => void) | null = null;
  const donePromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const markDone = () => {
    if (closed) return;
    closed = true;
    notifyPrevClose();
    resolveClosed?.();
  };

  const prevServerOnClose = server.onclose;
  server.onclose = () => {
    prevServerOnClose?.();
    markDone();
  };
  const prevServerOnError = server.onerror;
  server.onerror = (err) => {
    prevServerOnError?.(err);
    markDone();
  };

  transport.onclose = () => {
    markDone();
  };
  transport.onerror = (err) => {
    prevTransportOnError?.(err);
    markDone();
  };

  if (stdinStream) {
    stdinStream.once("end", markDone);
    stdinStream.once("close", markDone);
    if (stdinStream.readableEnded || stdinStream.destroyed) {
      markDone();
    }
  }

  const isClosed = () => closed;
  try {
    await server.connect(transport);
    const connectedOnClose = transport.onclose;
    transport.onclose = () => {
      connectedOnClose();
      markDone();
    };
    const connectedOnError = transport.onerror;
    transport.onerror = (err) => {
      connectedOnError(err);
      markDone();
    };
    if (stdinStream && (stdinStream.readableEnded || stdinStream.destroyed)) {
      markDone();
    }
    if (!isClosed()) {
      await donePromise;
    }
  } finally {
    if (stdinStream) {
      stdinStream.off("end", markDone);
      stdinStream.off("close", markDone);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      server.close().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, closeTimeoutMs);
        timer.unref();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Run the stdio MCP server from before `server.connect` until stdin EOF,
 * transport close, or error (including close races).
 *
 * Local targets use a deferred `WorkbenchClient` so `initialize`, static
 * `tools/list`, and `resources/list` succeed even when the L1 host is offline
 * (and routed `tools/call` requests return MCP `isError: true` with
 * `HOST_NOT_RUNNING` without creating state files or implicitly launching the host).
 */
export async function runL1McpStdio(
  options: RunL1McpStdioOptions,
): Promise<void> {
  if (!options.withWorkbenchFn && options.target.kind === "local") {
    const client = createDeferredLocalWorkbenchClient(
      options.target.stateDir,
      options.workbenchOptions,
    );
    await serveL1McpStdioWithClient(client, options);
    return;
  }

  const openScope = options.withWorkbenchFn ?? withWorkbench;
  const scopeState = { started: false };
  try {
    await openScope(
      options.target,
      async (client) => {
        scopeState.started = true;
        await serveL1McpStdioWithClient(client, options);
      },
      options.workbenchOptions,
    );
  } catch (err) {
    if (
      !scopeState.started &&
      err instanceof HostError &&
      (err.code === "HOST_NOT_RUNNING" ||
        err.code === "REMOTE_UNAVAILABLE" ||
        (options.target.kind === "remote" &&
          err.code === "REMOTE_TRANSPORT_ERROR"))
    ) {
      const deferredClient = createDeferredScopedWorkbenchClient(
        options.target,
        openScope,
        options.workbenchOptions,
      );
      await serveL1McpStdioWithClient(deferredClient, options);
      return;
    }
    throw err;
  }
}

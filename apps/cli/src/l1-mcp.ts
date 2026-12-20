import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { fsLs, fsStat, parseKernelTarget } from "./kernel-content.js";
import {
  withWorkbench,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchTarget,
} from "./workbench-client.js";

export interface CreateL1McpServerOptions {
  readonly client: WorkbenchClient;
}

function jsonToolResult(data: unknown): {
  content: [{ type: "text"; text: string }];
} {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

/**
 * Create the 0.3.0 MCP control shell backed exclusively by a single `WorkbenchClient`
 * (all 18 tools unconditionally registered, zero raw KernelClient escape hatch).
 */
export function createL1McpServer(
  options: CreateL1McpServerOptions,
): McpServer {
  const { client } = options;
  const server = new McpServer({
    name: "ipab-l1-host",
    version: "0.3.0",
  });

  server.registerTool(
    "host_status",
    {
      description: "Inspect L1 host shell and L0 kernel watchdog status.",
    },
    async () => jsonToolResult(await client.hostStatus()),
  );

  server.registerTool(
    "service_list",
    {
      description:
        "List registered resident services and their runtime states.",
    },
    async () => jsonToolResult(await client.serviceList()),
  );

  server.registerTool(
    "service_inspect",
    {
      description: "Inspect a single registered resident service.",
      inputSchema: { serviceId: z.string().min(1) },
    },
    async ({ serviceId }) =>
      jsonToolResult(await client.serviceInspect(serviceId)),
  );

  server.registerTool(
    "service_authorize",
    {
      description:
        "Explicitly authorize a registered resident service by issuing a fresh launch_grant locked to current L0 trust epoch/barrier.",
      inputSchema: { serviceId: z.string().min(1) },
    },
    async ({ serviceId }) =>
      jsonToolResult(await client.serviceAuthorize(serviceId)),
  );

  server.registerTool(
    "service_start",
    {
      description:
        "Start a registered resident service (enforces dual-gate trust).",
      inputSchema: { serviceId: z.string().min(1) },
    },
    async ({ serviceId }) =>
      jsonToolResult(await client.serviceStart(serviceId)),
  );

  server.registerTool(
    "service_stop",
    {
      description:
        "Stop a resident service via the single 5s L0 session.stop window.",
      inputSchema: { serviceId: z.string().min(1) },
    },
    async ({ serviceId }) =>
      jsonToolResult(await client.serviceStop(serviceId)),
  );

  server.registerTool(
    "session_list",
    {
      description: "List interactive activities and their active attachments.",
    },
    async () => jsonToolResult(await client.activityList()),
  );

  server.registerTool(
    "session_inspect",
    {
      description: "Inspect an interactive activity by activityId.",
      inputSchema: { activityId: z.string().min(1) },
    },
    async ({ activityId }) =>
      jsonToolResult(await client.activityInspect(activityId)),
  );

  server.registerTool(
    "session_open",
    {
      description: "Open or reuse an interactive activity session.",
      inputSchema: {
        appCid: z.string().min(1),
        targetId: z.string().nullable().optional(),
        singleton: z.boolean().optional(),
        forceNew: z.boolean().optional(),
        participantId: z.string().optional(),
        argv: z.array(z.string()).optional(),
      },
    },
    async (args) =>
      jsonToolResult(
        await client.activityOpen({
          appCid: args.appCid,
          ...(args.targetId !== undefined ? { targetId: args.targetId } : {}),
          ...(args.singleton !== undefined
            ? { singleton: args.singleton }
            : {}),
          ...(args.forceNew !== undefined ? { forceNew: args.forceNew } : {}),
          ...(args.participantId !== undefined
            ? { participantId: args.participantId }
            : {}),
          ...(args.argv !== undefined ? { argv: args.argv } : {}),
        }),
      ),
  );

  server.registerTool(
    "session_suspend",
    {
      description: "Suspend an interactive activity via L0 session.stop.",
      inputSchema: { activityId: z.string().min(1) },
    },
    async ({ activityId }) =>
      jsonToolResult(await client.activitySuspend(activityId)),
  );

  server.registerTool(
    "session_kill",
    {
      description: "Force-kill an interactive activity via L0 session.kill.",
      inputSchema: { activityId: z.string().min(1) },
    },
    async ({ activityId }) =>
      jsonToolResult(await client.activityKill(activityId)),
  );

  server.registerTool(
    "session_note_get",
    {
      description: "Read the current versioned handoff note for an activity.",
      inputSchema: { activityId: z.string().min(1) },
    },
    async ({ activityId }) => jsonToolResult(await client.noteGet(activityId)),
  );

  server.registerTool(
    "session_note_set",
    {
      description:
        "Atomically update or clear (text=null) an activity handoff note with version CAS and operationId idempotency.",
      inputSchema: {
        activityId: z.string().min(1),
        expectedVersion: z.number().int().min(0),
        text: z.string().nullable(),
        operationId: z.string().min(1),
        author: z.string().optional(),
      },
    },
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

  server.registerTool(
    "session_note_history",
    {
      description: "Read the append-only handoff note history for an activity.",
      inputSchema: { activityId: z.string().min(1) },
    },
    async ({ activityId }) =>
      jsonToolResult(await client.noteHistory(activityId)),
  );

  server.registerTool(
    "trust_inspect",
    {
      description: "Inspect the L0 trust authority state.",
    },
    async () => jsonToolResult(await client.trustInspect()),
  );

  server.registerTool(
    "trust_evaluate",
    {
      description:
        "Evaluate L0 trust verdict for an appCid on the local device.",
      inputSchema: {
        appCid: z.string().min(1),
        deviceId: z.string().optional(),
      },
    },
    async ({ appCid, deviceId }) =>
      jsonToolResult(
        await client.trustEvaluate({
          appCid,
          ...(deviceId !== undefined ? { deviceId } : {}),
        }),
      ),
  );

  server.registerTool(
    "fs_ls",
    {
      description:
        "List entries in a directory path (or ipfs:// CID directory) in the local IPAB content tree. Requires a directory target (default: /); use fs_stat to inspect a single file or Bundle.",
      inputSchema: {
        target: z
          .string()
          .optional()
          .describe(
            "Directory path (e.g. /docs) or ipfs://<cid>[/<subpath>] directory target (default: /). Must be a directory, not a file.",
          ),
        all: z.boolean().optional(),
        recursive: z.boolean().optional(),
      },
    },
    async ({ target, all, recursive }) => {
      const parsedTarget = parseKernelTarget(target, {
        allowRoot: true,
        allowEmpty: true,
      });
      const entries = await fsLs(client, parsedTarget, {
        all: Boolean(all),
        recursive: Boolean(recursive),
      });
      return jsonToolResult({ entries });
    },
  );

  server.registerTool(
    "fs_stat",
    {
      description:
        "Inspect metadata of a file, directory, Bundle, or CID in the IPAB content tree.",
      inputSchema: {
        target: z
          .string()
          .optional()
          .describe(
            "Tree path (/path) or ipfs://<cid>[/<subpath>] (default: /).",
          ),
      },
    },
    async ({ target }) => {
      const parsedTarget = parseKernelTarget(target, {
        allowRoot: true,
        allowEmpty: true,
      });
      const stat = await fsStat(client, parsedTarget);
      return jsonToolResult(stat);
    },
  );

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

/**
 * Run the stdio MCP server holding a single `WorkbenchClient` scope from before
 * `server.connect` until stdin EOF, transport close, or error (including close races).
 */
export async function runL1McpStdio(
  options: RunL1McpStdioOptions,
): Promise<void> {
  const openScope = options.withWorkbenchFn ?? withWorkbench;
  const closeTimeoutMs = options.closeTimeoutMs ?? 2_000;
  await openScope(
    options.target,
    "ensure",
    async (client) => {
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

      const prevServerOnClose = server.server.onclose;
      server.server.onclose = () => {
        prevServerOnClose?.();
        markDone();
      };
      const prevServerOnError = server.server.onerror;
      server.server.onerror = (err) => {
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
        if (
          stdinStream &&
          (stdinStream.readableEnded || stdinStream.destroyed)
        ) {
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
    },
    options.workbenchOptions,
  );
}

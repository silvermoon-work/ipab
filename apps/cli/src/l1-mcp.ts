import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { KernelClient } from "@ipab/kernel-client";
import { z } from "zod";
import { fsLs, fsStat, parseKernelTarget } from "./kernel-content.js";
import type { DeriveL1EndpointDeps } from "./l1-endpoint.js";
import { withL1HostClient } from "./l1-host.js";
import type { L1IpcClient } from "./l1-ipc.js";

export interface CreateL1McpServerOptions {
  readonly l1Client: L1IpcClient;
  readonly withKernel?: <T>(
    fn: (client: KernelClient) => Promise<T>,
  ) => Promise<T>;
}

function jsonToolResult(data: unknown): {
  content: [{ type: "text"; text: string }];
} {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

/**
 * Create the 0.3.0 MCP control shell backed exclusively by L1 IPC (`L1IpcClient`)
 * and L0 `kernel-content` (zero 0.2.x legacy routes, zero TCP/Web host).
 */
export function createL1McpServer(
  options: CreateL1McpServerOptions,
): McpServer {
  const { l1Client, withKernel } = options;
  const server = new McpServer({
    name: "ipab-l1-host",
    version: "0.3.0",
  });

  server.registerTool(
    "host_status",
    {
      description: "Inspect L1 host shell and L0 kernel watchdog status.",
    },
    async () => jsonToolResult(await l1Client.hostStatus()),
  );

  server.registerTool(
    "service_list",
    {
      description:
        "List registered resident services and their runtime states.",
    },
    async () => jsonToolResult(await l1Client.serviceList()),
  );

  server.registerTool(
    "service_inspect",
    {
      description: "Inspect a single registered resident service.",
      inputSchema: { serviceId: z.string().min(1) },
    },
    async ({ serviceId }) =>
      jsonToolResult(await l1Client.serviceInspect(serviceId)),
  );

  server.registerTool(
    "service_authorize",
    {
      description:
        "Explicitly authorize a registered resident service by issuing a fresh launch_grant locked to current L0 trust epoch/barrier.",
      inputSchema: { serviceId: z.string().min(1) },
    },
    async ({ serviceId }) =>
      jsonToolResult(await l1Client.serviceAuthorize(serviceId)),
  );

  server.registerTool(
    "service_start",
    {
      description:
        "Start a registered resident service (enforces dual-gate trust).",
      inputSchema: { serviceId: z.string().min(1) },
    },
    async ({ serviceId }) =>
      jsonToolResult(await l1Client.serviceStart(serviceId)),
  );

  server.registerTool(
    "service_stop",
    {
      description:
        "Stop a resident service via the single 5s L0 session.stop window.",
      inputSchema: { serviceId: z.string().min(1) },
    },
    async ({ serviceId }) =>
      jsonToolResult(await l1Client.serviceStop(serviceId)),
  );

  server.registerTool(
    "session_list",
    {
      description: "List interactive activities and their active attachments.",
    },
    async () => jsonToolResult(await l1Client.activityList()),
  );

  server.registerTool(
    "session_inspect",
    {
      description: "Inspect an interactive activity by activityId.",
      inputSchema: { activityId: z.string().min(1) },
    },
    async ({ activityId }) =>
      jsonToolResult(await l1Client.activityInspect(activityId)),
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
        await l1Client.activityOpen({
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
      jsonToolResult(await l1Client.activitySuspend(activityId)),
  );

  server.registerTool(
    "session_kill",
    {
      description: "Force-kill an interactive activity via L0 session.kill.",
      inputSchema: { activityId: z.string().min(1) },
    },
    async ({ activityId }) =>
      jsonToolResult(await l1Client.activityKill(activityId)),
  );

  server.registerTool(
    "session_note_get",
    {
      description: "Read the current versioned handoff note for an activity.",
      inputSchema: { activityId: z.string().min(1) },
    },
    async ({ activityId }) =>
      jsonToolResult(await l1Client.noteGet(activityId)),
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
        await l1Client.noteSet({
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
      jsonToolResult(await l1Client.noteHistory(activityId)),
  );

  server.registerTool(
    "trust_inspect",
    {
      description: "Inspect the L0 trust authority state.",
    },
    async () => jsonToolResult(await l1Client.trustInspect()),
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
        await l1Client.trustEvaluate({
          appCid,
          ...(deviceId !== undefined ? { deviceId } : {}),
        }),
      ),
  );

  if (withKernel) {
    server.registerTool(
      "fs_ls",
      {
        description: "List entries at a path in the local IPAB content tree.",
        inputSchema: {
          target: z.string().optional(),
          all: z.boolean().optional(),
          recursive: z.boolean().optional(),
        },
      },
      async ({ target, all, recursive }) => {
        const parsedTarget = parseKernelTarget(target, {
          allowRoot: true,
          allowEmpty: true,
        });
        const entries = await withKernel((client) =>
          fsLs(client, parsedTarget, {
            all: Boolean(all),
            recursive: Boolean(recursive),
          }),
        );
        return jsonToolResult({ entries });
      },
    );

    server.registerTool(
      "fs_stat",
      {
        description:
          "Inspect metadata of a path or CID in the IPAB content tree.",
        inputSchema: {
          target: z.string().optional(),
        },
      },
      async ({ target }) => {
        const parsedTarget = parseKernelTarget(target, {
          allowRoot: true,
          allowEmpty: true,
        });
        const stat = await withKernel((client) => fsStat(client, parsedTarget));
        return jsonToolResult(stat);
      },
    );
  }

  return server;
}

/**
 * Run the stdio MCP server connected to the L1 host IPC endpoint.
 */
export async function runL1McpStdio(options: {
  readonly stateDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly endpointDeps?: DeriveL1EndpointDeps;
  readonly withKernel?: <T>(
    fn: (client: KernelClient) => Promise<T>,
  ) => Promise<T>;
  readonly transport?: Transport;
}): Promise<void> {
  await withL1HostClient(
    {
      stateDir: options.stateDir,
      ...(options.env ? { env: options.env } : {}),
      ...(options.endpointDeps ? { endpointDeps: options.endpointDeps } : {}),
    },
    async (l1Client) => {
      const server = createL1McpServer({
        l1Client,
        ...(options.withKernel ? { withKernel: options.withKernel } : {}),
      });
      const transport = options.transport ?? new StdioServerTransport();
      await server.connect(transport);
      await new Promise<void>((resolve) => {
        const prevOnClose = transport.onclose;
        transport.onclose = () => {
          prevOnClose?.();
          resolve();
        };
      });
    },
  );
}

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { computeSidHash, computeStateHash } from "@ipab/host-client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { deriveL1Endpoint, type DeriveL1EndpointDeps } from "@ipab/host";
import { L1IpcError, L1IpcServer } from "@ipab/host";
import { createL1McpServer, runL1McpStdio } from "../src/l1-mcp.js";
import type { WorkbenchClient } from "../src/workbench-client.js";

function parseToolJson(result: unknown): unknown {
  const items = (result as { content: { type: string; text: string }[] })
    .content;
  expect(items).toHaveLength(1);
  expect(items[0]!.type).toBe("text");
  return JSON.parse(items[0]!.text);
}

function createMockWorkbenchClient() {
  const rootCid = "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
  const fileCid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
  const client = {
    hostStatus: vi.fn().mockResolvedValue({
      stateDir: "/mock/state",
      stateHash: "hash-1",
      endpoint: "mock://l1-mcp",
      workbenchRunId: "wb-1",
      deviceId: "dev-1",
      kernel: null,
      watchdog: { state: "healthy" },
      trustUnavailable: false,
      shutdownFence: false,
      gateway: {
        enabled: false,
        state: "disabled",
        reason: null,
        listening: false,
      },
    }),
    serviceList: vi.fn().mockResolvedValue({ services: [{ id: "svc-1" }] }),
    serviceInspect: vi
      .fn()
      .mockResolvedValue({ service: { serviceId: "svc-1" } }),
    serviceAuthorize: vi
      .fn()
      .mockResolvedValue({ service: { serviceId: "svc-1" } }),
    serviceStart: vi.fn().mockResolvedValue({ runtime: { status: "running" } }),
    serviceStop: vi.fn().mockResolvedValue({ runtime: { status: "stopped" } }),
    activityList: vi.fn().mockResolvedValue({ activities: [{ id: "act-1" }] }),
    activityInspect: vi
      .fn()
      .mockResolvedValue({ activity: { activityId: "act-1" } }),
    activityOpen: vi.fn().mockResolvedValue({
      activityId: "act-1",
      sessionId: "sess-1",
      attachmentId: "att-1",
      disposition: "created",
    }),
    activitySuspend: vi
      .fn()
      .mockResolvedValue({ activity: { lifecycle: "stopped" } }),
    activityKill: vi
      .fn()
      .mockResolvedValue({ activity: { lifecycle: "stopped" } }),
    noteGet: vi.fn().mockResolvedValue({
      activityId: "act-1",
      version: 1,
      text: "hello",
    }),
    noteSet: vi.fn().mockResolvedValue({
      note: { activityId: "act-1", version: 2, text: "updated" },
      idempotentReplay: false,
    }),
    noteHistory: vi
      .fn()
      .mockResolvedValue({ entries: [{ version: 1, text: "hello" }] }),
    trustInspect: vi
      .fn()
      .mockResolvedValue({ root: "r1", generation: "1", epoch: "1" }),
    trustEvaluate: vi
      .fn()
      .mockResolvedValue({ trusted: true, epoch: "1", barrier: "b1" }),
    content: {
      snapshot: vi.fn().mockResolvedValue({ headCid: rootCid, cursor: "b:1" }),
      inspect: vi.fn().mockResolvedValue({
        rootCid,
        cid: rootCid,
        node: {
          kind: "directory",
          entries: "2",
          invalidManifest: false,
        },
      }),
      list: vi.fn().mockResolvedValue({
        rootCid,
        cid: rootCid,
        entries: [
          { name: "readme.md", kind: "file", cid: fileCid },
          { name: ".hidden", kind: "file", cid: fileCid },
        ],
        next: null,
      }),
      probe: vi.fn(),
      commit: vi.fn(),
    },
  };
  return client;
}

describe(
  "l1-mcp control shell tools and stdio runner",
  { tags: ["mock"] },
  () => {
    it("unconditionally registers all 21 static tools on a single WorkbenchClient and executes every tool", async () => {
      const mockL1 = createMockWorkbenchClient();

      const server = createL1McpServer({
        client: mockL1 as unknown as WorkbenchClient,
      });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({ name: "test-client", version: "1.0.0" });
      await Promise.all([
        server.connect(serverTransport),
        mcpClient.connect(clientTransport),
      ]);

      try {
        const { tools } = await mcpClient.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([
          "app_list",
          "fs_get",
          "fs_ls",
          "fs_set",
          "fs_stat",
          "host_status",
          "service_authorize",
          "service_inspect",
          "service_list",
          "service_start",
          "service_stop",
          "session_inspect",
          "session_kill",
          "session_list",
          "session_note_get",
          "session_note_history",
          "session_note_set",
          "session_open",
          "session_suspend",
          "trust_evaluate",
          "trust_inspect",
        ]);

        // Host
        expect(
          parseToolJson(
            await mcpClient.callTool({ name: "host_status", arguments: {} }),
          ),
        ).toMatchObject({ deviceId: "dev-1" });

        // Services
        expect(
          parseToolJson(
            await mcpClient.callTool({ name: "service_list", arguments: {} }),
          ),
        ).toEqual({ services: [{ id: "svc-1" }] });
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "service_inspect",
              arguments: { serviceId: "svc-1" },
            }),
          ),
        ).toEqual({ service: { serviceId: "svc-1" } });
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "service_authorize",
              arguments: { serviceId: "svc-1" },
            }),
          ),
        ).toEqual({ service: { serviceId: "svc-1" } });
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "service_start",
              arguments: { serviceId: "svc-1" },
            }),
          ),
        ).toEqual({ runtime: { status: "running" } });
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "service_stop",
              arguments: { serviceId: "svc-1" },
            }),
          ),
        ).toEqual({ runtime: { status: "stopped" } });

        // Sessions
        expect(
          parseToolJson(
            await mcpClient.callTool({ name: "session_list", arguments: {} }),
          ),
        ).toEqual({ activities: [{ id: "act-1" }] });
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "session_inspect",
              arguments: { activityId: "act-1" },
            }),
          ),
        ).toEqual({ activity: { activityId: "act-1" } });

        // session_open: minimal & full optional arguments
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "session_open",
              arguments: { appCid: "bafyapp1" },
            }),
          ),
        ).toMatchObject({ activityId: "act-1" });
        expect(mockL1.activityOpen).toHaveBeenLastCalledWith({
          appCid: "bafyapp1",
        });

        await mcpClient.callTool({
          name: "session_open",
          arguments: {
            appCid: "bafyapp1",
            targetId: "/docs/a.md",
            singleton: true,
            forceNew: false,
            participantId: "user-1",
            argv: ["--flag"],
          },
        });
        expect(mockL1.activityOpen).toHaveBeenLastCalledWith({
          appCid: "bafyapp1",
          targetId: "/docs/a.md",
          singleton: true,
          forceNew: false,
          participantId: "user-1",
          argv: ["--flag"],
        });

        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "session_suspend",
              arguments: { activityId: "act-1" },
            }),
          ),
        ).toEqual({ activity: { lifecycle: "stopped" } });
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "session_kill",
              arguments: { activityId: "act-1" },
            }),
          ),
        ).toEqual({ activity: { lifecycle: "stopped" } });

        // Handoff notes
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "session_note_get",
              arguments: { activityId: "act-1" },
            }),
          ),
        ).toMatchObject({ version: 1, text: "hello" });

        // session_note_set: with author and with text=null without author
        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "session_note_set",
              arguments: {
                activityId: "act-1",
                expectedVersion: 1,
                text: "updated",
                operationId: "op-1",
                author: "agent-a",
              },
            }),
          ),
        ).toMatchObject({ idempotentReplay: false });
        expect(mockL1.noteSet).toHaveBeenLastCalledWith({
          activityId: "act-1",
          expectedVersion: 1,
          text: "updated",
          operationId: "op-1",
          author: "agent-a",
        });

        await mcpClient.callTool({
          name: "session_note_set",
          arguments: {
            activityId: "act-1",
            expectedVersion: 2,
            text: null,
            operationId: "op-2",
          },
        });
        expect(mockL1.noteSet).toHaveBeenLastCalledWith({
          activityId: "act-1",
          expectedVersion: 2,
          text: null,
          operationId: "op-2",
        });

        expect(
          parseToolJson(
            await mcpClient.callTool({
              name: "session_note_history",
              arguments: { activityId: "act-1" },
            }),
          ),
        ).toEqual({ entries: [{ version: 1, text: "hello" }] });

        // Trust
        expect(
          parseToolJson(
            await mcpClient.callTool({ name: "trust_inspect", arguments: {} }),
          ),
        ).toMatchObject({ root: "r1" });

        await mcpClient.callTool({
          name: "trust_evaluate",
          arguments: { appCid: "bafyapp1" },
        });
        expect(mockL1.trustEvaluate).toHaveBeenLastCalledWith({
          appCid: "bafyapp1",
        });

        await mcpClient.callTool({
          name: "trust_evaluate",
          arguments: { appCid: "bafyapp1", deviceId: "dev-9" },
        });
        expect(mockL1.trustEvaluate).toHaveBeenLastCalledWith({
          appCid: "bafyapp1",
          deviceId: "dev-9",
        });

        // Content tools: fs_ls & fs_stat
        const lsRes = parseToolJson(
          await mcpClient.callTool({
            name: "fs_ls",
            arguments: { target: "/", all: true, recursive: false },
          }),
        ) as { entries: { entries: { path: string }[] } };
        expect(lsRes.entries.entries.length).toBe(2);

        const lsDefaultRes = parseToolJson(
          await mcpClient.callTool({
            name: "fs_ls",
            arguments: {},
          }),
        ) as { entries: { entries: { path: string }[] } };
        expect(lsDefaultRes.entries.entries.length).toBe(1);

        const statRes = parseToolJson(
          await mcpClient.callTool({
            name: "fs_stat",
            arguments: { target: "/" },
          }),
        ) as { kind: string };
        expect(statRes.kind).toBe("directory");

        // Parameter validation error paths (Zod rejects invalid inputs with isError: true)
        const invalidSvcRes = await mcpClient.callTool({
          name: "service_inspect",
          arguments: { serviceId: "" },
        });
        expect(invalidSvcRes.isError).toBe(true);

        const invalidNoteRes = await mcpClient.callTool({
          name: "session_note_set",
          arguments: {
            activityId: "act-1",
            expectedVersion: -1,
            text: "bad",
            operationId: "op-bad",
          },
        });
        expect(invalidNoteRes.isError).toBe(true);

        // Backend L1IpcError propagation returns MCP tool error result
        mockL1.serviceStart.mockRejectedValueOnce(
          new L1IpcError("TRUST_DENIED", "App is not trusted", 403),
        );
        const errRes = await mcpClient.callTool({
          name: "service_start",
          arguments: { serviceId: "svc-untrusted" },
        });
        expect(errRes.isError).toBe(true);
      } finally {
        await mcpClient.close();
        await server.close();
      }
    });

    it("runs runL1McpStdio against an existing L1 IPC server and exits cleanly when transport closes", async () => {
      const stateDir = await mkdtemp(path.join(tmpdir(), "ipab-l1-mcp-stdio-"));
      const endpointDeps: DeriveL1EndpointDeps | undefined =
        process.platform === "win32"
          ? {
              deriveKernelEndpointFn: (dir) =>
                `\\\\.\\pipe\\ipab-${computeSidHash("test-sid")}-${computeStateHash(dir)}`,
              canonicalize: (dir) => dir,
            }
          : undefined;
      const { endpoint } = deriveL1Endpoint(stateDir, endpointDeps);
      const ipcServer = new L1IpcServer({
        endpoint,
        verifyDirectory: false,
        handler: (method, routePath) => {
          if (method === "GET" && routePath === "/v1/host/status") {
            return Promise.resolve({
              stateDir,
              stateHash: "h-stdio",
              endpoint,
              workbenchRunId: "wb-stdio",
              deviceId: "dev-stdio",
              kernel: null,
              watchdog: { state: "healthy" },
              trustUnavailable: false,
              shutdownFence: false,
            });
          }
          return Promise.reject(
            new L1IpcError("NOT_FOUND", `Unknown ${routePath}`, 404),
          );
        },
      });
      await ipcServer.start();

      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      const mcpClient = new Client({
        name: "stdio-test-client",
        version: "1.0.0",
      });

      try {
        const runPromise = runL1McpStdio({
          target: { kind: "local", stateDir },
          workbenchOptions: {
            env: process.env,
            ...(endpointDeps ? { endpointDeps } : {}),
          },
          transport: serverTransport,
        });

        await mcpClient.connect(clientTransport);
        const res = await mcpClient.callTool({
          name: "host_status",
          arguments: {},
        });
        expect(parseToolJson(res)).toMatchObject({ deviceId: "dev-stdio" });

        await mcpClient.close();
        await serverTransport.close();
        await runPromise;

        // Also exercise runL1McpStdio with a pre-existing transport.onclose handler and verify all 18 tools are registered
        const [clientT2, serverT2] = InMemoryTransport.createLinkedPair();
        const prevCloseSpy = vi.fn();
        serverT2.onclose = prevCloseSpy;
        const runPromise2 = runL1McpStdio({
          target: { kind: "local", stateDir },
          workbenchOptions: {
            ...(endpointDeps ? { endpointDeps } : {}),
          },
          transport: serverT2,
        });
        const mcpClient2 = new Client({
          name: "stdio-test-client-2",
          version: "1.0.0",
        });
        await mcpClient2.connect(clientT2);
        const { tools } = await mcpClient2.listTools();
        expect(tools).toHaveLength(21);
        await mcpClient2.close();
        await runPromise2;
        expect(prevCloseSpy).toHaveBeenCalled();

        // ISS-024: stdin EOF resolves runL1McpStdio cleanly even if transport does not emit onclose
        const { PassThrough } = await import("node:stream");
        const fakeStdin = new PassThrough();
        const [clientT3, serverT3] = InMemoryTransport.createLinkedPair();
        const runPromise3 = runL1McpStdio({
          target: { kind: "local", stateDir },
          workbenchOptions: {
            ...(endpointDeps ? { endpointDeps } : {}),
          },
          transport: serverT3,
          stdin: fakeStdin,
        });
        const mcpClient3 = new Client({
          name: "stdio-test-client-3",
          version: "1.0.0",
        });
        await mcpClient3.connect(clientT3);
        const st3 = await mcpClient3.callTool({
          name: "host_status",
          arguments: {},
        });
        expect(parseToolJson(st3)).toMatchObject({ deviceId: "dev-stdio" });
        fakeStdin.resume();
        fakeStdin.end();
        await runPromise3;
        await mcpClient3.close().catch(() => {});

        // Already-ended stdin resolves immediately without hanging
        const endedStdin = new PassThrough();
        endedStdin.end();
        endedStdin.resume();
        await new Promise<void>((r) => endedStdin.once("end", r));
        const [, serverT4] = InMemoryTransport.createLinkedPair();
        await runL1McpStdio({
          target: { kind: "local", stateDir },
          workbenchOptions: {
            ...(endpointDeps ? { endpointDeps } : {}),
          },
          transport: serverT4,
          stdin: endedStdin,
        });
      } finally {
        await ipcServer.stop();
        await rm(stateDir, { recursive: true, force: true });
      }
    });
  },
);

import {
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  type IpabChannel,
  type IpabShutdownNegotiationExtension,
  type JsonRpcMessage,
  type ShutdownRequest,
  type ShutdownRequestHandler,
  type VfsNode,
} from "@ipab/app-sdk";
import { createMcpAppServer, IPAB_MCP_CHANNEL_NAME } from "@ipab/mcp-apps-sdk";
import type * as McpAppsSdk from "@ipab/mcp-apps-sdk";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type {
  ExplorerRuntimeContext,
  startExplorer,
} from "../src/server/app.js";
import { swarmStateSchema } from "@ipab/bundle/swarm-state";
import { swarmStateType } from "@ipab/bundle/swarm-state/contract";
import { record, text } from "../src/shared/model.js";
import type { ExplorerContext } from "../src/server/explorer.js";
import { cid, snapshot } from "./data.js";

vi.mock("@ipab/mcp-apps-sdk", async (original) => {
  const actual = await original<typeof McpAppsSdk>();
  return { ...actual, createMcpAppServer: vi.fn(actual.createMcpAppServer) };
});

function createMockChannel(): IpabChannel & {
  triggerClose: (reason?: string) => void;
} {
  let isClosed = false;
  const closeListeners = new Set<(reason?: string) => void>();
  const messageListeners = new Set<(message: JsonRpcMessage) => void>();
  return {
    channelId: "ch-explorer-1",
    name: IPAB_MCP_CHANNEL_NAME,
    get closed() {
      return isClosed;
    },
    send() {
      return Promise.resolve();
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => {
        messageListeners.delete(listener);
      };
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => {
        closeListeners.delete(listener);
      };
    },
    close(reason?: string) {
      if (!isClosed) {
        isClosed = true;
        for (const listener of [...closeListeners]) listener(reason);
      }
      return Promise.resolve();
    },
    triggerClose(reason?: string) {
      if (!isClosed) {
        isClosed = true;
        for (const listener of [...closeListeners]) listener(reason);
      }
    },
  };
}

const argv = process.argv;
const exitCode = process.exitCode;
const inspect = vi.fn<ExplorerContext["inspectBundle"]>();
const read = vi.fn<ExplorerContext["readFile"]>();
const openChannel = vi.fn<ExplorerRuntimeContext["openChannel"]>();
let mcpHtml = "";
let host: Parameters<typeof startExplorer>[0];

beforeAll(async () => {
  await import("../src/server/explorer.js");
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  process.argv = [process.execPath, "app.cjs", cid, "--no-open"];
  mcpHtml =
    "<!doctype html><html><body><div id='explorer'></div></body></html>";
  inspect.mockResolvedValue({
    cid,
    targetCid: cid,
    title: "State",
    description: "",
    entry: "state.json",
    contentType: "application/json",
    schemaCid: swarmStateSchema.cid.toString(),
    files: ["state.json"],
  });
  read.mockImplementation((_cid, path) =>
    Promise.resolve(
      new Response(
        path === ".bundle.yaml"
          ? JSON.stringify({
              title: "State",
              entry: "state.json",
              type: ".bundle-type.yaml",
            })
          : path === ".bundle-type.yaml"
            ? JSON.stringify(swarmStateType)
            : path === "state.json"
              ? JSON.stringify(snapshot.state)
              : mcpHtml,
      ).body!,
    ),
  );
  openChannel.mockImplementation(() => {
    const channel = createMockChannel();
    queueMicrotask(() => {
      channel.triggerClose("test-complete");
    });
    return Promise.resolve(channel);
  });
  host = {
    abiVersion: 1,
    appCid: cid,
    capabilities: new Set(["channels"]),
    get: (_rootCid, path): Promise<VfsNode> => {
      if (path === "resources/mcp/viewer.html") {
        return Promise.resolve({
          type: "file",
          cid,
          content: new Response(mcpHtml).body!,
        });
      }
      return Promise.reject(
        new Error(`Unexpected asset path: ${String(path)}`),
      );
    },
    put: vi.fn(),
    openChannel,
    inspectBundle: inspect,
    readFile: read,
    async explorerRead(
      request: unknown,
      options: { signal?: AbortSignal } = {},
    ) {
      const input = record(request);
      if (input.operation === "inspect")
        return inspect(text(input.cid), options);
      if (input.operation === "file")
        return new Uint8Array(
          await new Response(
            await read(text(input.cid), text(input.path), options),
          ).arrayBuffer(),
        );
      throw new Error("Unexpected bridge operation");
    },
  };
  vi.stubGlobal("ipab", host);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Explorer server startup", { tags: ["mock"] }, () => {
  it("serves native read-only tools over ipab.mcp and records cancellation before registration without closing the Session", async () => {
    const channel = createMockChannel();
    openChannel.mockResolvedValueOnce(channel);

    const { startExplorer } = await import("../src/server/app.js");
    const running = startExplorer(host, cid);

    await vi.waitFor(() => {
      expect(createMcpAppServer).toHaveBeenCalled();
    });

    const [definition] = vi.mocked(createMcpAppServer).mock.lastCall!;
    const tool = (name: string) =>
      definition.tools.find((item) => item.name === name)!;
    const call = { signal: new AbortController().signal };

    expect(
      (await tool("show_explorer").handler({}, call)).structuredContent,
    ).toMatchObject({ snapshot: { cid } });
    expect(
      (
        await tool("explorer_action").handler(
          { method: "state", input: null },
          {},
        )
      ).structuredContent,
    ).toMatchObject({ snapshot: { cid } });
    expect(definition.views[0]!.assetEntry).toBe("resources/mcp/viewer.html");
    expect(await definition.views[0]!.renderHtml!({})).toContain(
      "id='explorer'",
    );

    await tool("explorer_cancel").handler({ requestId: "early" }, call);
    await expect(
      tool("explorer_action").handler(
        { method: "state", input: null, requestId: "early" },
        call,
      ),
    ).rejects.toThrow("before it started");

    let pendingSignal: AbortSignal | undefined;
    host.explorerRead = async (_request, options) => {
      pendingSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => {
            reject(new Error("Explorer request cancelled"));
          },
          { once: true },
        );
      });
    };
    const pending = tool("explorer_action").handler(
      {
        method: "hub",
        input: JSON.stringify({ operation: "sources" }),
        requestId: "active",
      },
      call,
    );
    const rejected = expect(pending).rejects.toThrow("cancelled");
    await vi.waitFor(() => {
      expect(pendingSignal).toBeDefined();
    });
    await expect(
      tool("explorer_action").handler(
        { method: "state", input: null, requestId: "active" },
        call,
      ),
    ).rejects.toThrow("duplicate");
    await tool("explorer_cancel").handler({ requestId: "active" }, call);
    await rejected;
    expect(pendingSignal?.aborted).toBe(true);
    expect(channel.closed).toBe(false);

    channel.triggerClose("done");
    await running;
  });

  it("opens ipab.mcp channel from main entrypoint and aborts owned reads when serving ends", async () => {
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(openChannel).toHaveBeenCalledWith(
        IPAB_MCP_CHANNEL_NAME,
        expect.anything(),
      );
    });
    await vi.waitFor(() => {
      expect(inspect.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    });
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([[], ["one", "two"]])(
    "rejects incorrect positional arguments %j",
    async (...args) => {
      process.argv = [process.execPath, "app.cjs", ...args.flat()];
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(process.exitCode).toBe(1);
      });
      expect(openChannel).not.toHaveBeenCalled();
    },
  );

  it("rejects hosts without explorerRead capability", async () => {
    vi.stubGlobal("ipab", {
      abiVersion: 1,
      appCid: cid,
      capabilities: new Set(["channels"]),
      get: () => Promise.reject(new Error("unused")),
      put: () => Promise.reject(new Error("unused")),
      openChannel,
    });
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(console.error).toHaveBeenCalled();
  });

  it("reports channel open failures and still aborts owned reads", async () => {
    openChannel.mockRejectedValueOnce(new Error("Channel unavailable"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(inspect.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });

  it("TC-30: registers shutdown handler, respects aborted signal, aborts in-flight reads, and closes gracefully", async () => {
    const channel = createMockChannel();
    openChannel.mockResolvedValueOnce(channel);

    let registeredHandler: ShutdownRequestHandler | undefined;
    const disposeShutdown = vi.fn();
    const shutdownHost: ExplorerRuntimeContext &
      IpabShutdownNegotiationExtension = {
      ...host,
      capabilities: new Set(["channels", IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY]),
      onShutdownRequest(handler) {
        registeredHandler = handler;
        return disposeShutdown;
      },
    };

    const { startExplorer } = await import("../src/server/app.js");
    const running = startExplorer(shutdownHost, cid);

    await vi.waitFor(() => {
      expect(registeredHandler).toBeDefined();
      expect(createMcpAppServer).toHaveBeenCalled();
    });

    const [definition] = vi.mocked(createMcpAppServer).mock.lastCall!;
    const explorerAction = definition.tools.find(
      (item) => item.name === "explorer_action",
    )!;

    let pendingSignal: AbortSignal | undefined;
    shutdownHost.explorerRead = async (_request, options) => {
      pendingSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener(
          "abort",
          () => {
            reject(new Error("Explorer shutting down"));
          },
          { once: true },
        );
      });
    };

    const pending = explorerAction.handler(
      {
        method: "hub",
        input: JSON.stringify({ operation: "sources" }),
        requestId: "in-flight-read",
      },
      { signal: new AbortController().signal },
    );
    const pendingRejected = expect(pending).rejects.toThrow("shutting down");

    await vi.waitFor(() => {
      expect(pendingSignal).toBeDefined();
    });

    // If request.signal is aborted before finalize(), teardown must be skipped.
    const cancelledController = new AbortController();
    const cancelledRequest: ShutdownRequest = {
      requestId: "req-cancelled",
      reason: "user_close",
      graceMs: 5_000,
      requestedAt: new Date().toISOString(),
      signal: cancelledController.signal,
    };
    const cancelledDecision = await registeredHandler!(cancelledRequest);
    expect(cancelledDecision).toMatchObject({
      accepted: true,
      code: "CLEAN_CLOSE",
    });
    if (!cancelledDecision || !cancelledDecision.accepted) {
      throw new Error("Expected accepted shutdown decision");
    }
    cancelledController.abort(new Error("cancelled"));
    await cancelledDecision.finalize?.();
    expect(pendingSignal?.aborted).toBe(false);
    expect(channel.closed).toBe(false);
    expect(disposeShutdown).not.toHaveBeenCalled();

    // Normal Phase B finalize() aborts in-flight requests and closes server & channel cleanly.
    const activeController = new AbortController();
    const activeRequest: ShutdownRequest = {
      requestId: "req-close",
      reason: "user_close",
      graceMs: 5_000,
      requestedAt: new Date().toISOString(),
      signal: activeController.signal,
    };
    const decision = await registeredHandler!(activeRequest);
    expect(decision).toMatchObject({
      accepted: true,
      code: "CLEAN_CLOSE",
    });
    if (!decision || !decision.accepted) {
      throw new Error("Expected accepted shutdown decision");
    }
    await decision.finalize?.();

    await pendingRejected;
    await running;

    expect(pendingSignal?.aborted).toBe(true);
    expect(channel.closed).toBe(true);
    expect(disposeShutdown).toHaveBeenCalledTimes(1);
  });

  it("unregisters shutdown handler cleanly on normal channel close", async () => {
    const channel = createMockChannel();
    openChannel.mockResolvedValueOnce(channel);

    let registeredHandler: ShutdownRequestHandler | undefined;
    const disposeShutdown = vi.fn();
    const shutdownHost: ExplorerRuntimeContext &
      IpabShutdownNegotiationExtension = {
      ...host,
      capabilities: new Set(["channels", IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY]),
      onShutdownRequest(handler) {
        registeredHandler = handler;
        return disposeShutdown;
      },
    };

    const { startExplorer } = await import("../src/server/app.js");
    const running = startExplorer(shutdownHost, cid);

    await vi.waitFor(() => {
      expect(registeredHandler).toBeDefined();
    });
    expect(disposeShutdown).not.toHaveBeenCalled();

    channel.triggerClose("normal-close");
    await running;

    expect(disposeShutdown).toHaveBeenCalledTimes(1);
  });
});

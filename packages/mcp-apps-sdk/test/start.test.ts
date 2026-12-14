import {
  IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
  IpabAbiError,
  type IpabAppContext,
  type IpabChannel,
  type IpabShutdownNegotiationExtension,
  type JsonRpcMessage,
  type ShutdownRequest,
  type ShutdownRequestHandler,
} from "@ipab/app-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createIpabChannelTransport,
  defineMcpApp,
  IPAB_MCP_CHANNEL_NAME,
  startMcpApp,
} from "../src/index.js";

const originalIpab = globalThis.ipab;

function setGlobalIpab(value: unknown): void {
  (globalThis as { ipab: unknown }).ipab = value;
}

function createLinkedChannels(): {
  readonly appChannel: IpabChannel;
  readonly daemonChannel: IpabChannel;
} {
  const appMsg = new Set<(m: JsonRpcMessage) => void>();
  const daemonMsg = new Set<(m: JsonRpcMessage) => void>();
  const appClose = new Set<(r?: string) => void>();
  const daemonClose = new Set<(r?: string) => void>();
  let appClosed = false;
  let daemonClosed = false;

  const appChannel: IpabChannel = {
    channelId: "ch-app-1",
    name: IPAB_MCP_CHANNEL_NAME,
    get closed() {
      return appClosed;
    },
    send(message) {
      if (appClosed || daemonClosed) {
        return Promise.reject(new IpabAbiError("CHANNEL_CLOSED", "closed"));
      }
      queueMicrotask(() => {
        for (const fn of [...daemonMsg]) fn(message);
      });
      return Promise.resolve();
    },
    onMessage(fn) {
      appMsg.add(fn);
      return () => appMsg.delete(fn);
    },
    onClose(fn) {
      appClose.add(fn);
      return () => appClose.delete(fn);
    },
    close(reason) {
      if (appClosed) return Promise.resolve();
      appClosed = true;
      for (const fn of [...appClose]) fn(reason);
      if (!daemonClosed) {
        daemonClosed = true;
        for (const fn of [...daemonClose]) fn(reason);
      }
      return Promise.resolve();
    },
  };

  const daemonChannel: IpabChannel = {
    channelId: "ch-daemon-1",
    name: IPAB_MCP_CHANNEL_NAME,
    get closed() {
      return daemonClosed;
    },
    send(message) {
      if (daemonClosed || appClosed) {
        return Promise.reject(new IpabAbiError("CHANNEL_CLOSED", "closed"));
      }
      queueMicrotask(() => {
        for (const fn of [...appMsg]) fn(message);
      });
      return Promise.resolve();
    },
    onMessage(fn) {
      daemonMsg.add(fn);
      return () => daemonMsg.delete(fn);
    },
    onClose(fn) {
      daemonClose.add(fn);
      return () => daemonClose.delete(fn);
    },
    close(reason) {
      if (daemonClosed) return Promise.resolve();
      daemonClosed = true;
      for (const fn of [...daemonClose]) fn(reason);
      if (!appClosed) {
        appClosed = true;
        for (const fn of [...appClose]) fn(reason);
      }
      return Promise.resolve();
    },
  };

  return { appChannel, daemonChannel };
}

function createSampleApp() {
  return defineMcpApp({
    serverInfo: { name: "zero-port-app", version: "0.1.0" },
    views: [
      {
        resourceUri: "ui://zero-port/main",
        name: "Main",
        renderHtml: () => "<html><body>hello</body></html>",
      },
    ],
    tools: [
      {
        name: "ping",
        description: "Ping tool",
        inputSchema: z.object({ msg: z.string() }).strict(),
        viewUri: "ui://zero-port/main",
        handler: (input) => {
          const { msg } = input as { msg: string };
          return {
            content: [{ type: "text", text: `pong:${msg}` }],
            structuredContent: { reply: msg },
          };
        },
      },
    ],
  });
}

afterEach(() => {
  setGlobalIpab(originalIpab);
  vi.restoreAllMocks();
});

describe(
  "TC-03: startMcpApp zero-port startup and version/abort rollback",
  { tags: ["unit"] },
  () => {
    it("opens ipab.mcp channel without stdout output and serves MCP Client end-to-end", async () => {
      const stdoutSpy = vi.spyOn(process.stdout, "write");
      const { appChannel, daemonChannel } = createLinkedChannels();
      const openChannel = vi.fn().mockResolvedValue(appChannel);
      const context: IpabAppContext = {
        abiVersion: 1,
        appCid: "bafyapp",
        capabilities: new Set(["vfs", "output", "channels"]),
        get: vi.fn(),
        put: vi.fn(),
        openChannel,
      };

      const running = await startMcpApp({
        context,
        mcpApp: createSampleApp(),
        metadata: { kind: "general" },
      });

      expect(openChannel).toHaveBeenCalledWith(IPAB_MCP_CHANNEL_NAME, {
        metadata: { kind: "general" },
      });
      expect(stdoutSpy).not.toHaveBeenCalled();

      const client = new Client({ name: "daemon-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(daemonChannel));

      const tools = await client.listTools();
      expect(tools.tools.map((t) => t.name)).toEqual(["ping"]);

      const resources = await client.listResources();
      expect(resources.resources.map((r) => r.uri)).toEqual([
        "ui://zero-port/main",
      ]);

      const result = await client.callTool({
        name: "ping",
        arguments: { msg: "hi" },
      });
      expect(result.structuredContent).toEqual({ reply: "hi" });

      // Idempotent close resolves running.closed and closes channel
      await running.close("done");
      await running.close("done-again");
      await running.closed;
      expect(appChannel.closed).toBe(true);
      await client.close();
    });

    it("falls back to globalThis.ipab and resolves closed when remote closes channel", async () => {
      const { appChannel, daemonChannel } = createLinkedChannels();
      setGlobalIpab({
        abiVersion: 1,
        appCid: "bafyglobal",
        capabilities: new Set(["channels"]),
        get: vi.fn(),
        put: vi.fn(),
        openChannel: vi.fn().mockResolvedValue(appChannel),
      } satisfies IpabAppContext);

      const running = await startMcpApp({ mcpApp: createSampleApp() });
      await daemonChannel.close("remote-shutdown");
      await running.closed;
      expect(appChannel.closed).toBe(true);
    });

    it("throws IpabAbiError on abiVersion < 1, missing channels capability, or CHANNEL_UNSUPPORTED", async () => {
      const baseContext: IpabAppContext = {
        abiVersion: 0,
        appCid: "bafyold",
        capabilities: new Set(["vfs"]),
        get: vi.fn(),
        put: vi.fn(),
        openChannel: vi.fn(),
      };

      await expect(
        startMcpApp({ context: baseContext, mcpApp: createSampleApp() }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "ABI_UNSUPPORTED",
      });

      const noChannelsContext: IpabAppContext = {
        ...baseContext,
        abiVersion: 1,
        capabilities: new Set(["vfs", "output"]),
      };

      await expect(
        startMcpApp({ context: noChannelsContext, mcpApp: createSampleApp() }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "CHANNEL_UNSUPPORTED",
      });

      const rejectingOpenContext: IpabAppContext = {
        ...baseContext,
        abiVersion: 1,
        capabilities: new Set(["channels"]),
        openChannel: vi
          .fn()
          .mockRejectedValue(
            new IpabAbiError("CHANNEL_UNSUPPORTED", "disabled"),
          ),
      };

      await expect(
        startMcpApp({
          context: rejectingOpenContext,
          mcpApp: createSampleApp(),
        }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "CHANNEL_UNSUPPORTED",
      });
    });

    it("rolls back channel and server cleanly on pre-abort, post-open abort, or connect failure", async () => {
      const preAborted = new AbortController();
      preAborted.abort(new Error("already aborted"));
      const openChannel = vi.fn();
      const ctx: IpabAppContext = {
        abiVersion: 1,
        appCid: "bafyapp",
        capabilities: new Set(["channels"]),
        get: vi.fn(),
        put: vi.fn(),
        openChannel,
      };

      await expect(
        startMcpApp({
          context: ctx,
          mcpApp: createSampleApp(),
          signal: preAborted.signal,
        }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_ABORTED",
      });
      expect(openChannel).not.toHaveBeenCalled();

      // Abort right after openChannel resolves
      const postOpenAc = new AbortController();
      const { appChannel: ch1 } = createLinkedChannels();
      const ctxPostOpen: IpabAppContext = {
        ...ctx,
        openChannel: vi.fn(() => {
          postOpenAc.abort(new Error("aborted after open"));
          return Promise.resolve(ch1);
        }),
      };

      await expect(
        startMcpApp({
          context: ctxPostOpen,
          mcpApp: createSampleApp(),
          signal: postOpenAc.signal,
        }),
      ).rejects.toMatchObject({
        name: "IpabAbiError",
        code: "OPERATION_ABORTED",
      });
      expect(ch1.closed).toBe(true);

      // Simulate channel.onMessage throwing during transport.start() inside server.connect()
      const closeSpy = vi.fn().mockResolvedValue(undefined);
      let brokenClosed = false;
      const brokenChannel: IpabChannel = {
        channelId: "ch-broken",
        name: IPAB_MCP_CHANNEL_NAME,
        get closed() {
          return brokenClosed;
        },
        send: vi.fn(),
        onMessage: () => {
          throw new Error("transport start failed");
        },
        onClose: vi.fn().mockReturnValue(() => undefined),
        close: vi.fn(async (reason?: string) => {
          brokenClosed = true;
          await closeSpy(reason);
        }),
      };
      const ctxBroken: IpabAppContext = {
        ...ctx,
        openChannel: vi.fn().mockResolvedValue(brokenChannel),
      };

      await expect(
        startMcpApp({
          context: ctxBroken,
          mcpApp: createSampleApp(),
        }),
      ).rejects.toThrow("transport start failed");
      expect(brokenClosed).toBe(true);
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // Immediately closed channel after openChannel still resolves running.closed cleanly
      const { appChannel: preClosedCh } = createLinkedChannels();
      await preClosedCh.close("already-closed");
      const ctxPreClosed: IpabAppContext = {
        ...ctx,
        openChannel: vi.fn().mockResolvedValue(preClosedCh),
      };
      const runningClosed = await startMcpApp({
        context: ctxPreClosed,
        mcpApp: createSampleApp(),
        maxAssetBytes: 1024,
        signal: new AbortController().signal,
      });
      await runningClosed.closed;
    });
  },
);

function createShutdownTestContext(channel: IpabChannel): {
  readonly context: IpabAppContext & IpabShutdownNegotiationExtension;
  readonly getHandler: () => ShutdownRequestHandler;
  readonly disposeMock: ReturnType<typeof vi.fn<() => void>>;
} {
  let registered: ShutdownRequestHandler | undefined;
  const disposeMock = vi.fn<() => void>();
  const context: IpabAppContext & IpabShutdownNegotiationExtension = {
    abiVersion: 1,
    appCid: "bafyapp",
    capabilities: new Set([
      "vfs",
      "output",
      "channels",
      IPAB_SHUTDOWN_NEGOTIATION_CAPABILITY,
    ]),
    get: vi.fn(),
    put: vi.fn(),
    openChannel: vi.fn().mockResolvedValue(channel),
    onShutdownRequest(handler) {
      registered = handler;
      return disposeMock;
    },
  };
  return {
    context,
    getHandler: () => {
      if (!registered) {
        throw new Error("Expected shutdown handler to be registered.");
      }
      return registered;
    },
    disposeMock,
  };
}

function createShutdownRequest(signal: AbortSignal): ShutdownRequest {
  return {
    requestId: "req-shutdown-1",
    reason: "user_close",
    graceMs: 3_000,
    requestedAt: "2026-12-14T15:00:00.000Z",
    signal,
  };
}

describe(
  "TC-12: startMcpApp two-phase shutdown negotiation wiring",
  { tags: ["unit"] },
  () => {
    it("runs two-phase finalize to drain McpServer and channel, resolve closed, and auto-dispose", async () => {
      const { appChannel, daemonChannel } = createLinkedChannels();
      const { context, getHandler, disposeMock } =
        createShutdownTestContext(appChannel);

      const running = await startMcpApp({
        context,
        mcpApp: createSampleApp(),
      });
      const client = new Client({ name: "daemon-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(daemonChannel));

      const controller = new AbortController();
      const handler = getHandler();
      const decision = await handler(createShutdownRequest(controller.signal));

      expect(decision).toBeDefined();
      expect(decision?.accepted).toBe(true);
      if (!decision || !decision.accepted) {
        throw new Error("Expected accepted shutdown decision.");
      }
      expect(decision.code).toBe("CLEAN_CLOSE");
      expect(typeof decision.finalize).toBe("function");

      // Phase A must not close McpServer or channel prematurely.
      expect(appChannel.closed).toBe(false);
      expect(disposeMock).not.toHaveBeenCalled();
      const liveRes = await client.callTool({
        name: "ping",
        arguments: { msg: "phase-a-open" },
      });
      expect(liveRes.structuredContent).toEqual({ reply: "phase-a-open" });

      const events: string[] = [];
      const origServerClose = running.server.close.bind(running.server);
      vi.spyOn(running.server, "close").mockImplementation(async () => {
        events.push("server.close");
        await origServerClose();
      });

      await decision.finalize?.();
      await running.closed;

      expect(events).toEqual(["server.close"]);
      expect(appChannel.closed).toBe(true);
      expect(disposeMock).toHaveBeenCalledTimes(1);
      await client.close();
    });

    it("aborts finalize without closing when request.signal is cancelled after Phase A", async () => {
      const { appChannel, daemonChannel } = createLinkedChannels();
      const { context, getHandler, disposeMock } =
        createShutdownTestContext(appChannel);

      const running = await startMcpApp({
        context,
        mcpApp: createSampleApp(),
      });
      const client = new Client({ name: "daemon-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(daemonChannel));

      const controller = new AbortController();
      const decision = await getHandler()(
        createShutdownRequest(controller.signal),
      );
      if (!decision || !decision.accepted) {
        throw new Error("Expected accepted shutdown decision.");
      }

      controller.abort(new Error("Host cancelled shutdown request."));
      await decision.finalize?.();

      expect(appChannel.closed).toBe(false);
      expect(disposeMock).not.toHaveBeenCalled();
      const closedState = await Promise.race([
        running.closed.then(() => "closed"),
        new Promise<string>((resolve) => {
          setTimeout(() => {
            resolve("still-open");
          }, 20);
        }),
      ]);
      expect(closedState).toBe("still-open");

      const liveRes = await client.callTool({
        name: "ping",
        arguments: { msg: "after-cancel" },
      });
      expect(liveRes.structuredContent).toEqual({ reply: "after-cancel" });

      await running.close("cleanup");
      await running.closed;
      expect(disposeMock).toHaveBeenCalledTimes(1);
      await client.close();
    });

    it("passes through custom onShutdownRequest veto without closing server or channel", async () => {
      const { appChannel, daemonChannel } = createLinkedChannels();
      const { context, getHandler, disposeMock } =
        createShutdownTestContext(appChannel);

      const running = await startMcpApp({
        context,
        mcpApp: createSampleApp(),
        onShutdownRequest: () => ({
          accepted: false,
          code: "BUSY",
          reason: "running task",
        }),
      });
      const client = new Client({ name: "daemon-client", version: "1.0.0" });
      await client.connect(createIpabChannelTransport(daemonChannel));

      const controller = new AbortController();
      const decision = await getHandler()(
        createShutdownRequest(controller.signal),
      );

      expect(decision).toEqual({
        accepted: false,
        code: "BUSY",
        reason: "running task",
      });
      expect(appChannel.closed).toBe(false);
      expect(disposeMock).not.toHaveBeenCalled();

      const liveRes = await client.callTool({
        name: "ping",
        arguments: { msg: "still-busy" },
      });
      expect(liveRes.structuredContent).toEqual({ reply: "still-busy" });

      await running.close("cleanup");
      await running.closed;
      expect(disposeMock).toHaveBeenCalledTimes(1);
      await client.close();
    });

    it("chains custom finalize before SDK teardown and honors mid-finalize cancellation and void return", async () => {
      // Subcase A: custom accepted with code, reason, and finalize
      const { appChannel, daemonChannel } = createLinkedChannels();
      const { context, getHandler, disposeMock } =
        createShutdownTestContext(appChannel);
      const order: string[] = [];

      const running = await startMcpApp({
        context,
        mcpApp: createSampleApp(),
        onShutdownRequest: () => ({
          accepted: true,
          code: "CUSTOM_OK",
          reason: "flushed state",
          finalize: async () => {
            expect(appChannel.closed).toBe(false);
            order.push("customFinalize");
            await Promise.resolve();
          },
        }),
      });

      const origServerClose = running.server.close.bind(running.server);
      vi.spyOn(running.server, "close").mockImplementation(async () => {
        order.push("serverClose");
        await origServerClose();
      });

      const ac1 = new AbortController();
      const decision1 = await getHandler()(createShutdownRequest(ac1.signal));
      expect(decision1).toMatchObject({
        accepted: true,
        code: "CUSTOM_OK",
        reason: "flushed state",
      });
      if (!decision1 || !decision1.accepted) {
        throw new Error("Expected accepted decision.");
      }

      await decision1.finalize?.();
      await running.closed;
      expect(order).toEqual(["customFinalize", "serverClose"]);
      expect(appChannel.closed).toBe(true);
      expect(disposeMock).toHaveBeenCalledTimes(1);
      await daemonChannel.close();

      // Subcase B: request.signal aborted during customFinalize skips SDK close
      const { appChannel: ch2 } = createLinkedChannels();
      const ctx2 = createShutdownTestContext(ch2);
      const ac2 = new AbortController();
      const running2 = await startMcpApp({
        context: ctx2.context,
        mcpApp: createSampleApp(),
        onShutdownRequest: () => ({
          accepted: true,
          finalize: () => {
            ac2.abort(new Error("aborted mid-finalize"));
          },
        }),
      });

      const decision2 = await ctx2.getHandler()(
        createShutdownRequest(ac2.signal),
      );
      if (!decision2 || !decision2.accepted) {
        throw new Error("Expected accepted decision.");
      }
      await decision2.finalize?.();
      expect(ch2.closed).toBe(false);
      expect(ctx2.disposeMock).not.toHaveBeenCalled();

      await running2.close("cleanup");
      await running2.closed;
      expect(ctx2.disposeMock).toHaveBeenCalledTimes(1);

      // Subcase C: custom hook returning void falls back to CLEAN_CLOSE
      const { appChannel: ch3 } = createLinkedChannels();
      const ctx3 = createShutdownTestContext(ch3);
      const running3 = await startMcpApp({
        context: ctx3.context,
        mcpApp: createSampleApp(),
        onShutdownRequest: () => undefined,
      });

      const ac3 = new AbortController();
      const decision3 = await ctx3.getHandler()(
        createShutdownRequest(ac3.signal),
      );
      if (!decision3 || !decision3.accepted) {
        throw new Error("Expected accepted decision.");
      }
      expect(decision3.code).toBe("CLEAN_CLOSE");
      await decision3.finalize?.();
      await running3.closed;
      expect(ch3.closed).toBe(true);
      expect(ctx3.disposeMock).toHaveBeenCalledTimes(1);
    });

    it("disposes shutdown handler on post-connect setup failure and closes channel if server.close leaves it open", async () => {
      // Post-connect channel.onClose failure cleans up shutdown registration
      const closeSpy = vi.fn().mockResolvedValue(undefined);
      let brokenClosed = false;
      let onCloseCalls = 0;
      const brokenChannel: IpabChannel = {
        channelId: "ch-post-connect-fail",
        name: IPAB_MCP_CHANNEL_NAME,
        get closed() {
          return brokenClosed;
        },
        send: vi.fn().mockResolvedValue(undefined),
        onMessage: vi.fn().mockReturnValue(() => undefined),
        onClose: vi.fn(() => {
          onCloseCalls += 1;
          // First call is from transport.start(), second is from startMcpApp()
          if (onCloseCalls === 2) {
            throw new Error("onClose hook failed");
          }
          return () => undefined;
        }),
        close: vi.fn(async (reason?: string) => {
          brokenClosed = true;
          await closeSpy(reason);
        }),
      };

      const { context, disposeMock } = createShutdownTestContext(brokenChannel);
      await expect(
        startMcpApp({ context, mcpApp: createSampleApp() }),
      ).rejects.toThrow("onClose hook failed");
      expect(disposeMock).toHaveBeenCalledTimes(1);
      expect(brokenClosed).toBe(true);

      // Fallback channel.close("shutdown_negotiation") when server.close does not close channel
      const { appChannel: ch2 } = createLinkedChannels();
      const channelCloseSpy = vi.spyOn(ch2, "close");
      const ctx2 = createShutdownTestContext(ch2);
      const running2 = await startMcpApp({
        context: ctx2.context,
        mcpApp: createSampleApp(),
      });
      vi.spyOn(running2.server, "close").mockResolvedValue(undefined);

      const decision = await ctx2.getHandler()(
        createShutdownRequest(new AbortController().signal),
      );
      if (!decision || !decision.accepted) {
        throw new Error("Expected accepted decision.");
      }
      await decision.finalize?.();
      await running2.closed;

      expect(channelCloseSpy).toHaveBeenCalledWith("shutdown_negotiation");
      expect(ch2.closed).toBe(true);
      expect(ctx2.disposeMock).toHaveBeenCalledTimes(1);
    });
  },
);

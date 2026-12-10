import {
  IpabAbiError,
  type IpabAppContext,
  type IpabChannel,
  type JsonRpcMessage,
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

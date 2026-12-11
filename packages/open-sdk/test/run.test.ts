import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type {
  IpabAppContext,
  IpabChannel,
  JsonRpcMessage,
  VfsNode,
} from "@ipab/app-sdk";
import { createIpabChannelTransport } from "@ipab/mcp-apps-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
  parseOpenInput,
  runOpenApp,
  type OpenHostContext,
} from "../src/index.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const model = z.object({ text: z.string() });
const type = { contentType: "application/json" };
const format = defineFormat({
  model,
  type,
  load: () => ({ text: "original" }),
  save: () => ({ "entry.json": Buffer.from("{}") }),
});
const app = defineOpenApp({
  editors: [
    defineEditor({
      id: "note",
      model,
      formats: [format],
      actions: {
        read: defineAction({
          kind: "read",
          model,
          input: z.null(),
          output: model,
          run: ({ model }) => model,
        }),
      },
    }),
  ],
});

function createChannelPair(): {
  serverChannel: IpabChannel;
  clientChannel: IpabChannel;
} {
  const serverListeners = new Set<(m: JsonRpcMessage) => void>();
  const clientListeners = new Set<(m: JsonRpcMessage) => void>();
  const serverClose = new Set<(r?: string) => void>();
  const clientClose = new Set<(r?: string) => void>();
  let isClosed = false;

  const closeBoth = (reason?: string): Promise<void> => {
    if (isClosed) return Promise.resolve();
    isClosed = true;
    for (const l of [...serverClose]) l(reason);
    for (const l of [...clientClose]) l(reason);
    return Promise.resolve();
  };

  return {
    serverChannel: {
      channelId: "ch-run",
      name: "ipab.mcp",
      get closed() {
        return isClosed;
      },
      send(message) {
        if (isClosed) return Promise.reject(new Error("Closed"));
        for (const l of [...clientListeners]) l(message);
        return Promise.resolve();
      },
      onMessage(listener) {
        serverListeners.add(listener);
        return () => serverListeners.delete(listener);
      },
      onClose(listener) {
        serverClose.add(listener);
        return () => serverClose.delete(listener);
      },
      close: closeBoth,
    },
    clientChannel: {
      channelId: "ch-run",
      name: "ipab.mcp",
      get closed() {
        return isClosed;
      },
      send(message) {
        if (isClosed) return Promise.reject(new Error("Closed"));
        for (const l of [...serverListeners]) l(message);
        return Promise.resolve();
      },
      onMessage(listener) {
        clientListeners.add(listener);
        return () => clientListeners.delete(listener);
      },
      onClose(listener) {
        clientClose.add(listener);
        return () => clientClose.delete(listener);
      },
      close: closeBoth,
    },
  };
}

function createHostContext(serverChannel?: IpabChannel) {
  const pair = createChannelPair();
  const channel = serverChannel ?? pair.serverChannel;
  const files: Record<string, string> = {
    ".bundle.yaml": "title: Note\nentry: entry.json\ntype: type.json\n",
    "type.json": JSON.stringify(type),
    "entry.json": JSON.stringify({ text: "original" }),
  };
  const get = vi.fn((_target: string, path?: string): Promise<VfsNode> => {
    if (path === undefined) {
      return Promise.resolve({
        type: "directory",
        cid,
        entries: Object.keys(files).map((name) => ({
          name,
          type: "file" as const,
          cid,
        })),
      });
    }
    const content = files[path];
    if (content === undefined) {
      return Promise.reject(new Error(`Missing ${path}`));
    }
    return Promise.resolve({
      type: "file",
      cid,
      content: ReadableStream.from([Buffer.from(content)]),
    });
  });
  const put = vi.fn(() => Promise.resolve(cid));
  const openChannel = vi.fn(() => Promise.resolve(channel));
  const beginOpenSession = vi.fn(async () => {});
  const cancelOpenSession = vi.fn(async () => {});
  const deriveBundle = vi.fn(() => Promise.resolve(cid));
  const submitBundleResult = vi.fn(async () => {});
  const host: OpenHostContext = {
    abiVersion: 1,
    appCid: cid,
    capabilities: new Set(["channels", "open-session"]),
    get,
    put,
    openChannel,
    beginOpenSession,
    cancelOpenSession,
    deriveBundle,
    submitBundleResult,
  };
  return {
    host,
    clientChannel: pair.clientChannel,
    mocks: {
      get,
      put,
      openChannel,
      beginOpenSession,
      cancelOpenSession,
      deriveBundle,
      submitBundleResult,
    },
  };
}

afterEach(() => {
  delete (globalThis as { ipab?: unknown }).ipab;
  vi.restoreAllMocks();
});

describe("standard input", { tags: ["unit"] }, () => {
  it("accepts one exact CID and silently ignores --no-open", () => {
    expect(parseOpenInput([cid, "--no-open"])).toEqual({
      bundleCid: cid,
      openBrowser: false,
    });
    expect(parseOpenInput([cid])).toEqual({
      bundleCid: cid,
      openBrowser: true,
    });
    for (const input of [
      [],
      [cid, cid],
      ["name"],
      ["ipab://work/note"],
      [cid, "--type", cid],
      ["x".repeat(300)],
    ]) {
      expect(() => parseOpenInput(input)).toThrow();
    }
  });
});

describe("standard startup errors", { tags: ["mock"] }, () => {
  it("rejects ambiguous inputs, prior cancellation, and missing capabilities without contacting host", async () => {
    const { host, mocks } = createHostContext();
    await expect(
      runOpenApp({ app, context: host, bundleCid: cid, argv: [cid] }),
    ).rejects.toThrow("not both");
    await expect(
      runOpenApp({
        app,
        context: host,
        bundleCid: cid,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();

    // Missing open-session extension
    const plainContext: IpabAppContext = {
      abiVersion: 1,
      appCid: cid,
      capabilities: new Set(["channels"]),
      get: mocks.get,
      put: mocks.put,
      openChannel: mocks.openChannel,
    };
    await expect(
      runOpenApp({ app, context: plainContext, bundleCid: cid }),
    ).rejects.toThrow(/Open session extension/i);

    // Missing channels capability
    const noChannels: OpenHostContext = {
      ...host,
      capabilities: new Set(["open-session"]),
    };
    await expect(
      runOpenApp({ app, context: noChannels, bundleCid: cid }),
    ).rejects.toThrow(/channels/i);

    // abiVersion < 1
    const oldAbi: OpenHostContext = {
      ...host,
      abiVersion: 0,
    };
    await expect(
      runOpenApp({ app, context: oldAbi, bundleCid: cid }),
    ).rejects.toThrow(/ABI version/i);

    expect(mocks.beginOpenSession).not.toHaveBeenCalled();
  });

  it("cancels the host when MCP factory is missing", async () => {
    const { host, mocks } = createHostContext();
    await expect(
      runOpenApp({ app, context: host, bundleCid: cid }),
    ).rejects.toThrow("MCP server factory");
    expect(mocks.cancelOpenSession).toHaveBeenCalledOnce();
  });

  it("defaults context to globalThis.ipab via getAppContext() when omitted", async () => {
    const { host, mocks } = createHostContext();
    (globalThis as { ipab?: unknown }).ipab = host;
    const running = await runOpenApp({
      app,
      bundleCid: cid,
      mcp: () => new McpServer({ name: "global-ctx", version: "1" }),
    });
    expect(mocks.openChannel).toHaveBeenCalledWith("ipab.mcp", {});
    await running.close();
  });
});

describe("standard zero-port lifecycle", { tags: ["mock"] }, () => {
  it("opens ipab.mcp with zero stdout output, flushes finish reply, and submits result", async () => {
    const stdoutSpy = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const { host, clientChannel, mocks } = createHostContext();
    const running = await runOpenApp({
      app,
      context: host,
      argv: [cid, "--no-open"],
      onDiagnostic: () => {},
      mcp: (session) => {
        const server = new McpServer({ name: "standard", version: "1" });
        server.registerTool("finish", {}, async () => ({
          content: [
            { type: "text", text: JSON.stringify(await session.finish()) },
          ],
        }));
        return server;
      },
    });
    expect(stdoutSpy).not.toHaveBeenCalled();
    expect(running.channel.name).toBe("ipab.mcp");

    const client = new Client({ name: "test", version: "1" });
    try {
      await client.connect(createIpabChannelTransport(clientChannel));
      const reply = await client.callTool({ name: "finish" });
      expect(reply.isError).not.toBe(true);
      const contents = z
        .array(z.object({ type: z.literal("text"), text: z.string() }))
        .parse(reply.content);
      expect(contents[0]!.text).toContain(cid);
      expect(await running.closed).toMatchObject({
        status: "finished",
        bundleCid: cid,
      });
      expect(mocks.submitBundleResult).toHaveBeenCalledOnce();
      expect(mocks.cancelOpenSession).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await running.close();
    }
  });

  it.each(["cancel", "close"] as const)(
    "keeps %s distinct from Finish and cleans up signals",
    async (method) => {
      const { host, mocks } = createHostContext();
      const before = process.listenerCount("SIGINT");
      const running = await runOpenApp({
        app,
        context: host,
        bundleCid: cid,
        mcp: () => new McpServer({ name: "standard", version: "1" }),
      });
      const outcome = await running[method]();
      expect(outcome.status).toBe(method === "cancel" ? "cancelled" : "closed");
      expect(mocks.submitBundleResult).not.toHaveBeenCalled();
      expect(mocks.cancelOpenSession).toHaveBeenCalledOnce();
      expect(process.listenerCount("SIGINT")).toBe(before);
    },
  );
});

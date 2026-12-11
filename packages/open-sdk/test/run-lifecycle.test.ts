import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IpabChannel, JsonRpcMessage, VfsNode } from "@ipab/app-sdk";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  defineEditor,
  defineFormat,
  defineOpenApp,
} from "../src/declarations.js";
import type { OpenHostContext } from "../src/host.js";
import { runOpenApp } from "../src/run.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const type = { contentType: "application/json" };
const model = z.object({ text: z.string() });
const format = defineFormat({
  model,
  type,
  load: () => ({ text: "original" }),
});
const app = defineOpenApp({
  editors: [
    defineEditor({ id: "note", model, formats: [format], actions: {} }),
  ],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function createMockChannel() {
  const msgListeners = new Set<(m: JsonRpcMessage) => void>();
  const closeListeners = new Set<(r?: string) => void>();
  let isClosed = false;

  const closeMock = vi.fn((reason?: string) => {
    if (isClosed) return Promise.resolve();
    isClosed = true;
    for (const l of [...closeListeners]) l(reason);
    return Promise.resolve();
  });

  const channel: IpabChannel = {
    channelId: "ch-lifecycle",
    name: "ipab.mcp",
    get closed() {
      return isClosed;
    },
    send: vi.fn(() => Promise.resolve()),
    onMessage(listener) {
      msgListeners.add(listener);
      return () => msgListeners.delete(listener);
    },
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    close: closeMock,
  };

  function emitClose(reason?: string): void {
    isClosed = true;
    for (const l of [...closeListeners]) l(reason);
  }

  return { channel, closeMock, emitClose };
}

function fixture() {
  const { channel, closeMock, emitClose } = createMockChannel();
  const files: Record<string, string> = {
    ".bundle.yaml": "title: Note\nentry: entry.json\ntype: type.json\n",
    "type.json": JSON.stringify(type),
    "entry.json": JSON.stringify({ text: "original" }),
  };
  const openChannel = vi.fn(() => Promise.resolve(channel));
  const cancelOpenSession = vi.fn(() => Promise.resolve());
  const submitBundleResult = vi.fn(() => Promise.resolve());
  const context: OpenHostContext = {
    abiVersion: 1,
    appCid: cid,
    capabilities: new Set(["channels", "open-session"]),
    get: vi.fn((_target: string, path?: string): Promise<VfsNode> => {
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
    }),
    put: vi.fn(() => Promise.resolve(cid)),
    openChannel,
    beginOpenSession: vi.fn(() => Promise.resolve()),
    cancelOpenSession,
    deriveBundle: vi.fn(() => Promise.resolve(cid)),
    submitBundleResult,
  };
  return {
    context,
    channel,
    closeMock,
    emitClose,
    mocks: { openChannel, cancelOpenSession, submitBundleResult },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("runner ownership and failure boundary", { tags: ["mock"] }, () => {
  it("uses selected Editor mcp factory by default and forwards metadata", async () => {
    const { context, mocks } = fixture();
    const mcp = vi.fn(() => new McpServer({ name: "hooks", version: "1" }));
    const hooked = defineOpenApp({
      editors: [
        defineEditor({
          id: "hooks",
          model,
          formats: [format],
          actions: {},
          mcp,
        }),
      ],
    });
    const running = await runOpenApp({
      app: hooked,
      context,
      argv: [cid, "--no-open"],
      metadata: { source: "test" },
      onDiagnostic: () => {},
    });
    expect(mcp).toHaveBeenCalledOnce();
    expect(mocks.openChannel).toHaveBeenCalledWith("ipab.mcp", {
      metadata: { source: "test" },
    });
    await running.close();
  });

  it("defaults to process argv", async () => {
    const { context } = fixture();
    const original = process.argv;
    try {
      process.argv = ["node", "app", cid];
      const running = await runOpenApp({
        app,
        context,
        mcp: () => new McpServer({ name: "argv", version: "1" }),
      });
      await running.close();
    } finally {
      process.argv = original;
    }
  });

  it.each(["signal", "cancel"] as const)(
    "revokes a submitted candidate when %s arrives during channel close",
    async (mode) => {
      const { context, closeMock, mocks } = fixture();
      const closing = deferred<void>();
      const release = deferred<void>();
      closeMock.mockImplementation(async () => {
        closing.resolve();
        await release.promise;
      });
      const controller = new AbortController();
      const running = await runOpenApp({
        app,
        context,
        bundleCid: cid,
        signal: controller.signal,
        mcp: () => new McpServer({ name: "revoke", version: "1" }),
        onDiagnostic: () => {},
      });
      await running.finish();
      await closing.promise;
      let cancellation: Promise<unknown> | undefined;
      if (mode === "signal") controller.abort();
      else cancellation = running.cancel();
      release.resolve();
      await cancellation;
      expect(await running.closed).toEqual({ status: "cancelled" });
      expect(mocks.cancelOpenSession).toHaveBeenCalledOnce();
      await running.cancel();
      expect(mocks.cancelOpenSession).toHaveBeenCalledOnce();
    },
  );

  it("treats unexpected channel close as Close rather than Finish", async () => {
    const { context, emitClose, mocks } = fixture();
    const running = await runOpenApp({
      app,
      context,
      bundleCid: cid,
      mcp: () => new McpServer({ name: "unexpected", version: "1" }),
    });
    emitClose("peer-disconnected");
    expect(await running.closed).toEqual({ status: "closed" });
    expect(mocks.submitBundleResult).not.toHaveBeenCalled();
    expect(mocks.cancelOpenSession).toHaveBeenCalledOnce();
  });

  it("always revokes the host on channel close errors after Finish", async () => {
    const { context, closeMock, mocks } = fixture();
    closeMock.mockRejectedValue(new Error("close failed"));
    const running = await runOpenApp({
      app,
      context,
      bundleCid: cid,
      mcp: () => new McpServer({ name: "close-err", version: "1" }),
    });
    const rejected = expect(running.closed).rejects.toThrow("close failed");
    await running.finish();
    await rejected;
    expect(mocks.cancelOpenSession).toHaveBeenCalledOnce();
  });

  it("cleans up startup failures and retains cleanup causes", async () => {
    const { context, mocks } = fixture();
    mocks.openChannel.mockRejectedValue(new Error("channel failed"));
    mocks.cancelOpenSession.mockRejectedValue(new Error("host failed"));
    await expect(
      runOpenApp({
        app,
        context,
        bundleCid: cid,
        mcp: () => new McpServer({ name: "fail", version: "1" }),
      }),
    ).rejects.toMatchObject({
      message: "Open startup and cleanup failed",
      cause: { message: "channel failed" },
    });
  });

  it("reports failed signal revocation and still cleans up channel", async () => {
    const { context, closeMock, mocks } = fixture();
    const diagnostic = vi.fn();
    const controller = new AbortController();
    const running = await runOpenApp({
      app,
      context,
      bundleCid: cid,
      signal: controller.signal,
      mcp: () => new McpServer({ name: "sig-err", version: "1" }),
      onDiagnostic: diagnostic,
    });
    mocks.cancelOpenSession.mockRejectedValue("host disconnected");
    const rejected = expect(running.closed).rejects.toBe("host disconnected");
    controller.abort();
    await rejected;
    expect(diagnostic).toHaveBeenCalledWith("Host cancellation failed");
    expect(closeMock).toHaveBeenCalled();
  });

  it("cleans up failed factory construction after the Session loads", async () => {
    const { context, mocks } = fixture();
    await expect(
      runOpenApp({
        app,
        context,
        bundleCid: cid,
        mcp: () => {
          throw new Error("factory failed");
        },
      }),
    ).rejects.toThrow("factory failed");
    expect(mocks.cancelOpenSession).toHaveBeenCalledOnce();
  });

  it.each(["before-connect", "connecting"] as const)(
    "revokes startup and removes signal listeners when aborted at %s",
    async (boundary) => {
      const { context, channel, closeMock, mocks } = fixture();
      const controller = new AbortController();
      const reason = new Error("startup cancelled");
      const connecting = deferred<void>();
      const server = new McpServer({ name: "startup-abort", version: "1" });
      const listeners = process.listenerCount("SIGINT");
      if (boundary === "before-connect") {
        mocks.openChannel.mockImplementation(() => {
          controller.abort(reason);
          return Promise.resolve(channel);
        });
      } else {
        vi.spyOn(server, "connect").mockImplementation(() => {
          connecting.resolve();
          return new Promise<void>(() => {});
        });
      }
      const startup = runOpenApp({
        app,
        context,
        bundleCid: cid,
        signal: controller.signal,
        mcp: () => server,
      });
      const rejected = expect(startup).rejects.toMatchObject({
        code: "OPERATION_ABORTED",
        cause: reason,
      });
      if (boundary === "connecting") {
        await connecting.promise;
        controller.abort(reason);
      }
      await rejected;
      expect(mocks.cancelOpenSession).toHaveBeenCalled();
      expect(mocks.submitBundleResult).not.toHaveBeenCalled();
      expect(closeMock).toHaveBeenCalledWith("startup-failed");
      expect(process.listenerCount("SIGINT")).toBe(listeners);
    },
  );
});

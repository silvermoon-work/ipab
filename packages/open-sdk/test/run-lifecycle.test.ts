import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { encodeSchema } from "@ipab/bundle/data";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { startOpenApp, type OpenApp } from "../src/index.js";
import { runOpenApp } from "../src/run.js";
import {
  defineEditor,
  defineFormat,
  defineOpenApp,
} from "../src/declarations.js";
import type { OpenHostContext } from "../src/host.js";

vi.mock("../src/index.js", () => ({ startOpenApp: vi.fn() }));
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
async function fixture() {
  const schemaCid = (await encodeSchema(type)).cid.toString();
  const context: OpenHostContext = {
    appCid: cid,
    beginOpenSession: vi.fn(() => Promise.resolve()),
    cancelOpenSession: vi.fn(() => Promise.resolve()),
    deriveBundle: vi.fn(() => Promise.resolve(cid)),
    submitBundleResult: vi.fn(() => Promise.resolve()),
    inspectBundle: vi.fn(() =>
      Promise.resolve({
        cid,
        schemaCid,
        files: [".bundle.yaml", "type.json", "entry.json"],
      }),
    ),
    readFile: vi.fn((_cid: string, path: string) =>
      Promise.resolve(
        ReadableStream.from([
          Buffer.from(
            path === ".bundle.yaml"
              ? "title: Note\nentry: entry.json\ntype: type.json\n"
              : JSON.stringify(type),
          ),
        ]),
      ),
    ),
  };
  const stopped = deferred<void>();
  const service: OpenApp = {
    descriptor: {
      version: 1,
      appCid: cid,
      bundleCid: cid,
      interfaces: { web: { url: "http://127.0.0.1/" } },
    },
    closed: stopped.promise,
    close: vi.fn(() => {
      stopped.resolve();
      return Promise.resolve();
    }),
  };
  vi.mocked(startOpenApp).mockResolvedValue(service);
  return { context, service, stopped };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("runner ownership and failure boundary", { tags: ["mock"] }, () => {
  it("uses selected Editor interfaces with typed factories and explicit disabling", async () => {
    const { context } = await fixture();
    const web = vi.fn(() => ({
      frontendRoot: "web",
      handlers: {},
      openBrowser: true,
    }));
    const mcp = vi.fn(() => new McpServer({ name: "hooks", version: "1" }));
    const hooked = defineOpenApp({
      editors: [
        defineEditor({
          id: "hooks",
          model,
          formats: [format],
          actions: {},
          web,
          mcp,
        }),
      ],
    });
    const running = await runOpenApp({
      app: hooked,
      context,
      argv: [cid, "--no-open"],
      onDiagnostic: () => {},
    });
    const options = vi.mocked(startOpenApp).mock.calls[0]![0];
    expect(options.web?.openBrowser).toBe(false);
    expect(web).toHaveBeenCalledOnce();
    const server = options.mcp!();
    expect(mcp).toHaveBeenCalledOnce();
    await server.close();
    await running.close();
    await fixture();
    const single = await runOpenApp({
      app: hooked,
      context,
      bundleCid: cid,
      web: false,
      mcp: false,
    });
    const disabled = vi.mocked(startOpenApp).mock.calls.at(-1)![0];
    expect(disabled.web).toBeUndefined();
    expect(disabled.mcp).toBeUndefined();
    await single.close();
  });
  it("defaults to process argv and leaves browser preference unchanged", async () => {
    const { context } = await fixture();
    const original = process.argv;
    try {
      process.argv = ["node", "app", cid];
      const running = await runOpenApp({
        app,
        context,
        web: () => ({ frontendRoot: "web", handlers: {} }),
      });
      expect(
        vi.mocked(startOpenApp).mock.calls[0]![0].web?.openBrowser,
      ).toBeUndefined();
      await running.close();
    } finally {
      process.argv = original;
    }
  });
  it.each(["signal", "failure", "cancel"] as const)(
    "revokes a submitted candidate when %s arrives during reply drain",
    async (mode) => {
      const { context, service, stopped } = await fixture();
      const draining = deferred<void>();
      const release = deferred<void>();
      vi.mocked(service.close).mockImplementation(async () => {
        draining.resolve();
        await release.promise;
        stopped.resolve();
      });
      const controller = new AbortController();
      const running = await runOpenApp({
        app,
        context,
        bundleCid: cid,
        signal: controller.signal,
        onDiagnostic: () => {},
      });
      await running.finish();
      await draining.promise;
      let cancellation: Promise<unknown> | undefined;
      if (mode === "signal") controller.abort();
      else if (mode === "failure")
        vi.mocked(startOpenApp).mock.calls[0]![0].onFailure!(
          new Error("Web failed"),
        );
      else cancellation = running.cancel();
      release.resolve();
      await cancellation;
      expect(await running.closed).toEqual({ status: "cancelled" });
      expect(context.cancelOpenSession).toHaveBeenCalledOnce();
      await running.cancel();
      expect(context.cancelOpenSession).toHaveBeenCalledOnce();
    },
  );
  it("treats unexpected endpoint shutdown as Close rather than Finish", async () => {
    const { context, stopped } = await fixture();
    const running = await runOpenApp({ app, context, bundleCid: cid });
    stopped.resolve();
    expect(await running.closed).toEqual({ status: "closed" });
    expect(context.submitBundleResult).not.toHaveBeenCalled();
  });
  it("always revokes the host on cleanup errors after Finish", async () => {
    const { context, service } = await fixture();
    vi.mocked(service.close).mockRejectedValue(new Error("close failed"));
    const running = await runOpenApp({ app, context, bundleCid: cid });
    const rejected = expect(running.closed).rejects.toThrow("close failed");
    await running.finish();
    await rejected;
    expect(context.cancelOpenSession).toHaveBeenCalledOnce();
  });
  it("cleans up startup failures and retains cleanup causes", async () => {
    const { context } = await fixture();
    vi.mocked(startOpenApp).mockRejectedValue(new Error("listen failed"));
    vi.mocked(context.cancelOpenSession).mockRejectedValue(
      new Error("host failed"),
    );
    await expect(
      runOpenApp({ app, context, bundleCid: cid }),
    ).rejects.toMatchObject({
      message: "Open startup and cleanup failed",
      cause: { message: "listen failed" },
    });
  });
  it("reports failed signal revocation and still cleans up endpoints", async () => {
    const { context, service } = await fixture();
    const diagnostic = vi.fn();
    const controller = new AbortController();
    const running = await runOpenApp({
      app,
      context,
      bundleCid: cid,
      signal: controller.signal,
      onDiagnostic: diagnostic,
    });
    vi.mocked(context.cancelOpenSession).mockRejectedValue("host disconnected");
    const rejected = expect(running.closed).rejects.toBe("host disconnected");
    controller.abort();
    await rejected;
    expect(diagnostic).toHaveBeenCalledWith("Host cancellation failed");
    expect(service.close).toHaveBeenCalled();
  });
  it("cleans up failed factory construction after the Session loads", async () => {
    const { context } = await fixture();
    await expect(
      runOpenApp({
        app,
        context,
        bundleCid: cid,
        web: () => {
          throw new Error("factory failed");
        },
      }),
    ).rejects.toThrow("factory failed");
    expect(context.cancelOpenSession).toHaveBeenCalledOnce();
  });
});

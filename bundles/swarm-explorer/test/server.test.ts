import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { startOpenApp } from "@ipab/open-sdk";
import type * as OpenSdk from "@ipab/open-sdk";
import { createMcpAppServer } from "@ipab/open-sdk/mcp-apps";
import type * as McpApps from "@ipab/open-sdk/mcp-apps";
import type { startExplorer } from "../src/server/app.js";
import { swarmStateSchema } from "@ipab/bundle/swarm-state";
import { swarmStateType } from "@ipab/bundle/swarm-state/contract";
import { record, text } from "../src/shared/model.js";
import type { ExplorerContext } from "../src/server/explorer.js";
import { cid, snapshot } from "./data.js";

vi.mock("@ipab/open-sdk", async (original) => ({
  ...(await original<typeof OpenSdk>()),
  startOpenApp: vi.fn(),
}));
vi.mock("@ipab/open-sdk/mcp-apps", async (original) => {
  const actual = await original<typeof McpApps>();
  return { ...actual, createMcpAppServer: vi.fn(actual.createMcpAppServer) };
});
const argv = process.argv;
const exitCode = process.exitCode;
const inspect = vi.fn<ExplorerContext["inspectBundle"]>();
const read = vi.fn<ExplorerContext["readFile"]>();
let template = "";
let host: Parameters<typeof startExplorer>[0];
beforeAll(async () => {
  await Promise.all([
    import("react-dom/server"),
    import("../src/shared/Explorer.js"),
    import("../src/server/explorer.js"),
  ]);
});
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  process.argv = [process.execPath, "app.cjs", cid, "--no-open"];
  template = "<div><!--ipab:explorer--></div><!--ipab:state-->";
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
              : template,
      ).body!,
    ),
  );
  host = {
    appCid: cid,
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
    deriveBundle: vi.fn(),
    submitBundleResult: vi.fn(),
    beginOpenSession: vi.fn(),
    cancelOpenSession: vi.fn(),
  };
  vi.stubGlobal("ipab", host);
  vi.mocked(startOpenApp).mockImplementation(async (options) => {
    await options.web!.renderFrontend!({
      signal: new AbortController().signal,
    });
    return {
      descriptor: {
        version: 1,
        appCid: cid,
        bundleCid: cid,
        interfaces: { web: { url: "http://127.0.0.1/" } },
      },
      closed: Promise.resolve(),
      close: () => Promise.resolve(),
    };
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe("Explorer server startup", { tags: ["mock"] }, () => {
  it("serves native read-only tools and records cancellation before registration without closing the Session", async () => {
    vi.mocked(startOpenApp).mockImplementation(async (options) => {
      const server = options.mcp!();
      const [definition, session] =
        vi.mocked(createMcpAppServer).mock.lastCall!;
      const tool = (name: string) =>
        definition.tools.find((item) => item.name === name)!;
      const call = { session, signal: new AbortController().signal };
      expect(
        (await tool("show_explorer").handler({}, call)).structuredContent,
      ).toMatchObject({ snapshot: { cid } });
      expect(
        (
          await tool("explorer_action").handler(
            { method: "state", input: null },
            { session },
          )
        ).structuredContent,
      ).toMatchObject({ snapshot: { cid } });
      expect(await definition.views[0]!.renderHtml(session, {})).toContain(
        "ipab:explorer",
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
      expect(session.status).toBe("open");
      await server.close();
      return {
        descriptor: { version: 1, appCid: cid, bundleCid: cid, interfaces: {} },
        closed: Promise.resolve(),
        close: () => Promise.resolve(),
      };
    });
    const { startExplorer } = await import("../src/server/app.js");
    await startExplorer(host, cid, false);
  });
  it("renders validated content and cancels its resources when serving ends", async () => {
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(startOpenApp).toHaveBeenCalled();
    });
    const options = vi.mocked(startOpenApp).mock.calls[0]![0];
    const html = await options.web!.renderFrontend!({
      signal: new AbortController().signal,
    });
    expect(html).toContain("notes/field");
    expect(html).toContain("explorer-state");
    expect(inspect.mock.calls[0]![1]!.signal!.aborted).toBe(true);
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
      expect(startOpenApp).not.toHaveBeenCalled();
    },
  );
  it("rejects hosts without inspection", async () => {
    vi.stubGlobal("ipab", {});
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(console.error).toHaveBeenCalled();
  });
  it.each(["<!--ipab:explorer-->", "<!--ipab:state-->"])(
    "requires both frontend markers (%s)",
    async (value) => {
      template = value;
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(process.exitCode).toBe(1);
      });
      expect(console.error).toHaveBeenCalled();
    },
  );
  it("reports serving failures and still aborts owned reads", async () => {
    vi.mocked(startOpenApp).mockRejectedValue(new Error("Cannot listen"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(inspect.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });
});

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { runWebApp } from "@ipab/web-app-sdk";
import type * as WebApp from "@ipab/web-app-sdk";
import { swarmStateSchema } from "@ipab/bundle/swarm-state";
import type { ExplorerContext } from "../src/server/explorer.js";
import { cid, snapshot } from "./data.js";

vi.mock("@ipab/web-app-sdk", async (original) => ({
  ...(await original<typeof WebApp>()),
  runWebApp: vi.fn(),
}));
const argv = process.argv;
const exitCode = process.exitCode;
const inspect = vi.fn<ExplorerContext["inspectBundle"]>();
const read = vi.fn<ExplorerContext["readFile"]>();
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
        path === "state.json"
          ? JSON.stringify(snapshot.state)
          : "<div><!--ipab:explorer--></div><!--ipab:state-->",
      ).body!,
    ),
  );
  vi.stubGlobal("ipab", {
    appCid: cid,
    inspectBundle: inspect,
    readFile: read,
  });
  vi.mocked(runWebApp).mockResolvedValue();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe("Explorer server startup", { tags: ["mock"] }, () => {
  it("renders validated content and cancels its resources when serving ends", async () => {
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(runWebApp).toHaveBeenCalled();
    });
    const options = vi.mocked(runWebApp).mock.calls[0]![0];
    const html = await options.renderFrontend!({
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
      expect(runWebApp).not.toHaveBeenCalled();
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
    async (template) => {
      read.mockImplementation((_cid, path) =>
        Promise.resolve(
          new Response(
            path === "state.json" ? JSON.stringify(snapshot.state) : template,
          ).body!,
        ),
      );
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(process.exitCode).toBe(1);
      });
      expect(runWebApp).not.toHaveBeenCalled();
    },
  );
  it("reports serving failures and still aborts owned reads", async () => {
    vi.mocked(runWebApp).mockRejectedValue(new Error("Cannot listen"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(inspect.mock.calls[0]![1]!.signal!.aborted).toBe(true);
  });
});

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { runWebApp } from "@ipab/web-app";
import type * as WebApp from "@ipab/web-app";
import type { ReaderContext } from "../src/server/reader.js";

vi.mock("@ipab/web-app", async (original) => ({
  ...(await original<typeof WebApp>()),
  runWebApp: vi.fn(),
}));
const argv = process.argv;
const exitCode = process.exitCode;
const inspect = vi.fn<ReaderContext["inspectBundle"]>();
const read = vi.fn<ReaderContext["readFile"]>();
beforeAll(async () => {
  await Promise.all([
    import("react-dom/server"),
    import("../src/shared/Reader.js"),
    import("../src/server/reader.js"),
  ]);
});
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  process.argv = [process.execPath, "app.cjs", "pin", "--no-open"];
  inspect.mockResolvedValue({
    cid: "cid",
    targetCid: "target",
    title: "<unsafe>\u2028\u2029",
    description: "",
    entry: "index.md",
    contentType: "text/markdown",
    schemaCid: "type",
    files: ["index.md"],
  });
  read.mockImplementation((_cid, path) =>
    Promise.resolve(
      new Response(
        path === "index.md"
          ? "# Markdown"
          : "<div><!--ipab:reader--></div><!--ipab:state-->",
      ).body!,
    ),
  );
  vi.stubGlobal("ipab", {
    appCid: "app",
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
describe("Reader server startup", { tags: ["mock"] }, () => {
  it("renders validated content with escaped bootstrap JSON and owns its cancellation", async () => {
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(runWebApp).toHaveBeenCalled();
    });
    const html = await vi.mocked(runWebApp).mock.calls[0]![0].renderFrontend!({
      signal: new AbortController().signal,
    });
    expect(html).toContain("<h1");
    expect(html).toContain("\\u003cunsafe>");
    expect(html).toContain("\\u2028\\u2029");
    await vi.waitFor(() => {
      expect(inspect.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    });
    expect(console.error).not.toHaveBeenCalled();
  });
  it.each([{ args: [] }, { args: ["one", "two"] }])(
    "rejects invalid argument lists %j",
    async ({ args }) => {
      process.argv = [process.execPath, "app.cjs", ...args];
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(process.exitCode).toBe(1);
      });
      expect(runWebApp).not.toHaveBeenCalled();
    },
  );
  it("rejects a host without Bundle inspection", async () => {
    vi.stubGlobal("ipab", {});
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({
        message:
          "This reader requires a CLI with App context.inspectBundle support; rebuild the current CLI",
      }),
    );
  });
  it.each(["<!--ipab:reader-->", "<!--ipab:state-->"])(
    "rejects a template with only %s",
    async (template) => {
      read.mockImplementation((_cid, path) =>
        Promise.resolve(
          new Response(path === "index.md" ? "# Markdown" : template).body!,
        ),
      );
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(process.exitCode).toBe(1);
      });
      expect(runWebApp).not.toHaveBeenCalled();
    },
  );
  it("reports serving failures and aborts the owned operation", async () => {
    vi.mocked(runWebApp).mockRejectedValue(new Error("Server failed"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(inspect.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(console.error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Server failed" }),
    );
  });
});

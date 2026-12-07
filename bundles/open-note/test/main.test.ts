import { afterEach, describe, expect, it, vi } from "vitest";
import { runMcpApp } from "@ipab/open-sdk/mcp-apps";
import type * as OpenSdkMcpApps from "@ipab/open-sdk/mcp-apps";
import { noteApp } from "../src/app.js";
import { noteMcpApp } from "../src/note.js";

vi.mock("@ipab/open-sdk/mcp-apps", async (original) => ({
  ...(await original<typeof OpenSdkMcpApps>()),
  runMcpApp: vi.fn(),
}));
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("declarative Open Note startup", { tags: ["mock"] }, () => {
  it("passes one pure App definition and MCP Apps definition to the runner", async () => {
    const context = { appCid: "app" };
    vi.stubGlobal("ipab", context);
    vi.mocked(runMcpApp).mockResolvedValue({
      closed: Promise.resolve(),
    } as never);
    await import("../src/main.js");
    expect(runMcpApp).toHaveBeenCalledWith({
      context,
      app: noteApp,
      mcpApp: noteMcpApp,
    });
    expect(noteApp.editors[0].web).toBeTypeOf("function");
    expect(noteApp.editors[0].mcp).toBeTypeOf("function");
  });
  it.each([new Error("startup failed"), "not an Error"])(
    "reports startup failure only on stderr (%j)",
    async (failure) => {
      vi.stubGlobal("ipab", { appCid: "app" });
      vi.mocked(runMcpApp).mockRejectedValue(failure);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await import("../src/main.js");
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalled();
      });
      expect(process.exitCode).toBe(1);
    },
  );
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { runOpenApp } from "@ipab/open-sdk";
import type * as OpenSdk from "@ipab/open-sdk";
import { noteApp } from "../src/app.js";

vi.mock("@ipab/open-sdk", async (original) => ({
  ...(await original<typeof OpenSdk>()),
  runOpenApp: vi.fn(),
}));
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("declarative Open Note startup", { tags: ["mock"] }, () => {
  it("passes one pure App definition and shared session interface factories to the runner", async () => {
    const context = { appCid: "app" };
    vi.stubGlobal("ipab", context);
    vi.mocked(runOpenApp).mockResolvedValue({
      closed: Promise.resolve(),
    } as never);
    await import("../src/main.js");
    expect(runOpenApp).toHaveBeenCalledWith({
      context,
      app: noteApp,
    });
    expect(noteApp.editors[0].web).toBeTypeOf("function");
    expect(noteApp.editors[0].mcp).toBeTypeOf("function");
  });
  it.each([new Error("startup failed"), "not an Error"])(
    "reports startup failure only on stderr (%j)",
    async (failure) => {
      vi.stubGlobal("ipab", { appCid: "app" });
      vi.mocked(runOpenApp).mockRejectedValue(failure);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await import("../src/main.js");
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalled();
      });
      expect(process.exitCode).toBe(1);
    },
  );
});

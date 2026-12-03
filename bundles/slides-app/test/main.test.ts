import { runOpenApp } from "@ipab/open-sdk";
import type * as OpenSdk from "@ipab/open-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { slidesApp } from "../src/app.js";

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

describe("Slides App entrypoint", { tags: ["unit"] }, () => {
  it("passes slidesApp and ipab context to runOpenApp", async () => {
    const context = { appCid: "bafy-app" };
    vi.stubGlobal("ipab", context);
    vi.mocked(runOpenApp).mockResolvedValue({
      closed: Promise.resolve(),
    } as never);

    await import("../src/main.js");

    expect(runOpenApp).toHaveBeenCalledWith({
      context,
      app: slidesApp,
    });
    expect(slidesApp.editors[0].web).toBeTypeOf("function");
    expect(slidesApp.editors[0].mcp).toBeTypeOf("function");
  });

  it.each([new Error("slides startup failed"), "non-error failure"])(
    "reports startup failures on stderr (%j)",
    async (failure) => {
      vi.stubGlobal("ipab", { appCid: "bafy-app" });
      vi.mocked(runOpenApp).mockRejectedValue(failure);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await import("../src/main.js");

      await vi.waitFor(() => {
        expect(errorSpy).toHaveBeenCalled();
      });
      expect(process.exitCode).toBe(1);
    },
  );
});

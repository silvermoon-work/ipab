import { afterEach, describe, expect, it, vi } from "vitest";
import { runOpenApp } from "@ipab/open-sdk";
import type * as OpenSdk from "@ipab/open-sdk";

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
describe("Weekly startup errors", { tags: ["mock"] }, () => {
  it.each([new Error("Cannot open draft"), "opaque failure"])(
    "reports failures on stderr (%j)",
    async (failure) => {
      vi.stubGlobal("ipab", { appCid: "app" });
      vi.mocked(runOpenApp).mockRejectedValue(failure);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await import("../src/main.js");
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalled();
      });
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith(
        failure instanceof Error
          ? failure.message
          : "Weekly Draft Editor failed",
      );
    },
  );
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { runEditor } from "@ipab/open-sdk/editor";
import type * as OpenSdkEditor from "@ipab/open-sdk/editor";
import { noteEditor } from "../src/app.js";

vi.mock("@ipab/open-sdk/editor", async (original) => ({
  ...(await original<typeof OpenSdkEditor>()),
  runEditor: vi.fn(),
}));
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("declarative Open Note startup", { tags: ["mock"] }, () => {
  it("passes one minimal EditorDefinition to runEditor", async () => {
    vi.mocked(runEditor).mockResolvedValue({
      status: "closed",
      bundleCid: "bafy-test",
      revision: 0,
    });
    await import("../src/main.js");
    expect(runEditor).toHaveBeenCalledWith({
      editor: noteEditor,
    });
  });
  it.each([new Error("startup failed"), "not an Error"])(
    "reports startup failure only on stderr (%j)",
    async (failure) => {
      vi.mocked(runEditor).mockRejectedValue(failure);
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await import("../src/main.js");
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalled();
      });
      expect(process.exitCode).toBe(1);
    },
  );
});

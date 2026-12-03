// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { runBundleViewer } from "@ipab/bundle-viewer";
import { hydrateBundleViewer } from "@ipab/bundle-viewer/browser";

vi.mock("@ipab/bundle-viewer", () => ({ runBundleViewer: vi.fn() }));
vi.mock("@ipab/bundle-viewer/browser", () => ({
  hydrateBundleViewer: vi.fn(),
}));

const argv = process.argv;
const exitCode = process.exitCode;

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  document.body.replaceChildren();
});

describe("standard Viewer entry points", { tags: ["unit"] }, () => {
  test.each([["a-cid"], ["--folder", ".\\template", "--no-open"]])(
    "uses standard source mode %j",
    async (...args) => {
      vi.resetModules();
      process.argv = [process.execPath, "app.cjs", ...args];
      vi.stubGlobal("ipab", {});
      await import("../src/server/main.js");
      expect(runBundleViewer).toHaveBeenCalledWith(
        expect.objectContaining(
          args[0] === "--folder"
            ? { folder: ".\\template" }
            : { source: "a-cid" },
        ),
      );
      expect(
        vi.mocked(runBundleViewer).mock.calls[0]![0].prepareData,
      ).toBeTypeOf("function");
    },
  );

  test.each([{ args: [] }, { args: ["--folder"] }, { args: ["one", "two"] }])(
    "rejects invalid source arguments %j",
    async ({ args }) => {
      vi.resetModules();
      process.argv = [process.execPath, "app.cjs", ...args];
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(process.exitCode).toBe(1);
      });
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            "Expected one slide-template Bundle CID or folder, or --folder PATH.",
        }),
      );
      expect(runBundleViewer).not.toHaveBeenCalled();
    },
  );

  test("surfaces App loading failures", async () => {
    vi.resetModules();
    process.argv = [process.execPath, "app.cjs", "a-cid"];
    vi.stubGlobal("ipab", {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runBundleViewer).mockRejectedValue(new Error("Missing source"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Missing source" }),
    );
  });

  test("hydrates existing server markup", async () => {
    vi.resetModules();
    document.body.innerHTML = "<main>SSR</main>";
    vi.mocked(hydrateBundleViewer).mockResolvedValue({ close: vi.fn() });
    await import("../src/web/main.js");
    expect(hydrateBundleViewer).toHaveBeenCalled();
    expect(document.querySelector("main")?.textContent).toBe("SSR");
  });

  test.each([new Error("Hydration failed"), "failed"])(
    "reports browser failure %s",
    async (failure) => {
      vi.resetModules();
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(hydrateBundleViewer).mockRejectedValue(failure);
      await import("../src/web/main.js");
      await vi.waitFor(() => {
        expect(document.querySelector('[role="alert"]')).not.toBeNull();
      });
      expect(document.body.textContent).toBe(
        failure instanceof Error ? failure.message : "Viewer startup failed.",
      );
    },
  );
});

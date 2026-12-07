// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { runBundleViewer } from "@ipab/bundle-viewer-sdk";
import { hydrateBundleViewer } from "@ipab/bundle-viewer-sdk/browser";
import { runMcpApp } from "@ipab/open-sdk/mcp-apps";
import { renderCaseDocument } from "../src/server/app.js";
import { testcase } from "./prepare.test.js";

vi.mock("@ipab/bundle-viewer-sdk", () => ({ runBundleViewer: vi.fn() }));
vi.mock("@ipab/bundle-viewer-sdk/browser", () => ({
  hydrateBundleViewer: vi.fn(),
}));
vi.mock("@ipab/open-sdk/mcp-apps", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runMcpApp: vi.fn(),
  };
});
const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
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

describe("standard Viewer entry points", { tags: ["mock"] }, () => {
  test.each([["a-cid"], ["--folder", ".\\case", "--no-open"]])(
    "uses standard source mode %j",
    async (...args) => {
      vi.resetModules();
      process.argv = [process.execPath, "app.cjs", ...args];
      vi.stubGlobal("ipab", {});
      await import("../src/server/main.js");
      expect(runBundleViewer).toHaveBeenCalledWith(
        expect.objectContaining(
          args[0] === "--folder" ? { folder: ".\\case" } : { source: "a-cid" },
        ),
      );
      expect(
        vi.mocked(runBundleViewer).mock.calls[0]![0].prepareData,
      ).toBeTypeOf("function");
    },
  );

  test("routes valid CID arguments through runMcpApp", async () => {
    vi.resetModules();
    process.argv = [process.execPath, "app.cjs", SAMPLE_CID, "--no-open"];
    vi.stubGlobal("ipab", { appCid: SAMPLE_CID, readFile: vi.fn() });
    vi.mocked(runMcpApp).mockResolvedValue({
      closed: Promise.resolve({ status: "closed" }),
    } as never);
    await import("../src/server/main.js");
    expect(runMcpApp).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: [SAMPLE_CID, "--no-open"],
      }),
    );
    const webFactory = vi.mocked(runMcpApp).mock.calls[0]![0].web;
    expect(typeof webFactory).toBe("function");
    if (typeof webFactory === "function") {
      expect(webFactory({} as never).frontendRoot).toBe("resources/web");
    }
    expect(runBundleViewer).not.toHaveBeenCalled();
  });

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
          message: "Expected one case Bundle CID or folder, or --folder PATH.",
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

  test("hydrates CID standalone Web UI via #ipab-case-state without bundle-viewer-sdk", async () => {
    vi.resetModules();
    const html = renderCaseDocument(
      '<div id="ipab-viewer"><!--ipab:viewer--></div><!--ipab:state-->',
      { testcase: testcase(), assertionSource: "export function same() {}" },
    );
    document.body.innerHTML = html;
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const mod = await import("../src/web/main.js");
    await vi.waitFor(() => {
      expect(document.querySelector("h1")?.textContent).toBe(
        "Native shell case",
      );
    });
    expect(hydrateBundleViewer).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();

    // Missing viewer container throws cleanly
    document.body.innerHTML = '<script id="ipab-case-state">{}</script>';
    expect(() => mod.hydrateCaseWebViewer()).toThrow(
      "Missing SSR case viewer or state",
    );

    // Oversized state payload throws cleanly
    document.body.innerHTML = `<div id="ipab-viewer"></div><script id="ipab-case-state">${"a".repeat(6 * 1024 * 1024 + 1)}</script>`;
    expect(() => mod.hydrateCaseWebViewer()).toThrow(
      "exceeds its encoded byte limit",
    );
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

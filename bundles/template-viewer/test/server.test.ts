import { afterEach, describe, expect, it, vi } from "vitest";
import { runBundleViewer } from "@ipab/bundle-viewer-sdk";

vi.mock("@ipab/bundle-viewer-sdk", () => ({ runBundleViewer: vi.fn() }));
vi.mock("../src/shared/viewer.js", () => ({ viewer: vi.fn() }));

const argv = process.argv;
const exitCode = process.exitCode;
afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(runBundleViewer).mockReset();
});

describe("Template Viewer App startup", { tags: ["mock"] }, () => {
  it("starts in explicit folder watch mode", async () => {
    vi.resetModules();
    process.argv = [
      process.execPath,
      "app.cjs",
      "--folder",
      ".\\templates\\node",
      "--no-open",
    ];
    vi.stubGlobal("ipab", { appCid: "app", readFile: vi.fn() });
    vi.mocked(runBundleViewer).mockResolvedValue();
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(runBundleViewer).toHaveBeenCalledTimes(1);
    });
    expect(runBundleViewer).toHaveBeenCalledWith(
      expect.objectContaining({
        folder: expect.stringContaining("node") as string,
        frontendRoot: "resources/web",
      }),
    );
  });

  it("starts in CID mode", async () => {
    vi.resetModules();
    const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    process.argv = [process.execPath, "app.cjs", cid, "--no-open"];
    vi.stubGlobal("ipab", {
      appCid: "app",
      readFile: vi.fn(),
      inspectBundle: vi.fn(),
    });
    vi.mocked(runBundleViewer).mockResolvedValue();
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(runBundleViewer).toHaveBeenCalledTimes(1);
    });
    expect(runBundleViewer).toHaveBeenCalledWith(
      expect.objectContaining({
        contentCid: cid,
        frontendRoot: "resources/web",
      }),
    );
  });

  it("reports invalid arguments and exits with code 1", async () => {
    vi.resetModules();
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
    process.argv = [process.execPath, "app.cjs"];
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(diagnostic).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Expected one folder or CID, or --folder PATH",
      }),
    );
    expect(runBundleViewer).not.toHaveBeenCalled();
  });
});

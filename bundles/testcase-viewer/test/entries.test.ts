import { afterEach, describe, expect, test, vi } from "vitest";
import { runViewer } from "@ipab/open-sdk/viewer";

vi.mock("@ipab/open-sdk/viewer", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runViewer: vi.fn(),
  };
});

const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("single-track MCP App entry point", { tags: ["mock"] }, () => {
  test("starts runViewer with testcaseViewer", async () => {
    vi.resetModules();
    vi.mocked(runViewer).mockResolvedValue({
      status: "closed",
      bundleCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    });
    const { testcaseViewer } = await import("../src/server/app.js");
    await import("../src/server/main.js");
    expect(runViewer).toHaveBeenCalledWith({
      viewer: testcaseViewer,
    });
  });

  test("surfaces startup failures and sets exitCode to 1", async () => {
    vi.resetModules();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runViewer).mockRejectedValue(new Error("Missing bundle CID"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Missing bundle CID" }),
    );
  });
});

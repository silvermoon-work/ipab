import { afterEach, describe, expect, test, vi } from "vitest";
import { runEditor } from "@ipab/open-sdk";

vi.mock("@ipab/open-sdk", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runEditor: vi.fn(),
  };
});

const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("single-track MCP App entry point", { tags: ["mock"] }, () => {
  test("starts runEditor with testcaseEditor", async () => {
    vi.resetModules();
    vi.mocked(runEditor).mockResolvedValue({
      status: "closed",
      bundleCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      revision: 0,
    });
    const { testcaseEditor } = await import("../src/server/app.js");
    await import("../src/server/main.js");
    expect(runEditor).toHaveBeenCalledWith({
      editor: testcaseEditor,
    });
  });

  test("surfaces startup failures and sets exitCode to 1", async () => {
    vi.resetModules();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runEditor).mockRejectedValue(new Error("Missing bundle CID"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Missing bundle CID" }),
    );
  });
});

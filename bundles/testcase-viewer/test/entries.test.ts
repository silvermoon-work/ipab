import { afterEach, describe, expect, test, vi } from "vitest";
import { runMcpApp } from "@ipab/open-sdk/mcp-apps";

vi.mock("@ipab/open-sdk/mcp-apps", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    runMcpApp: vi.fn(),
  };
});

const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("single-track MCP App entry point", { tags: ["mock"] }, () => {
  test("starts runMcpApp with testcaseApp and testcaseMcpApp", async () => {
    vi.resetModules();
    vi.mocked(runMcpApp).mockResolvedValue({
      closed: Promise.resolve({ status: "closed" }),
    } as never);
    const { testcaseApp, testcaseMcpApp } =
      await import("../src/server/app.js");
    await import("../src/server/main.js");
    expect(runMcpApp).toHaveBeenCalledWith({
      app: testcaseApp,
      mcpApp: testcaseMcpApp,
    });
  });

  test("surfaces startup failures and sets exitCode to 1", async () => {
    vi.resetModules();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runMcpApp).mockRejectedValue(new Error("Missing bundle CID"));
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Missing bundle CID" }),
    );
  });
});

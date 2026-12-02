import { afterEach, describe, expect, it, vi } from "vitest";

const { exportDocument, openDocument } = vi.hoisted(() => ({
  exportDocument: vi.fn(),
  openDocument: vi.fn(),
}));
vi.mock("../src/opener.js", () => ({ exportDocument, openDocument }));

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  process.exitCode = 0;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.resetModules();
});

async function run(args: string[]) {
  process.argv = ["node", "app.cjs", ...args];
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("ipab", {});
  await import("../src/main.js");
  await new Promise<void>((resolve) => setImmediate(resolve));
  return { log, error };
}

describe("Office App entry", { tags: ["mock"] }, () => {
  it("exports, prints the retained path and launches the local copy", async () => {
    exportDocument.mockResolvedValue("local-document.docx");
    openDocument.mockResolvedValue(undefined);
    const { log, error } = await run(["content-cid"]);
    expect(exportDocument).toHaveBeenCalledWith({}, "content-cid");
    expect(log).toHaveBeenCalledWith("local-document.docx");
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("Edits are not saved to IPAB"),
    );
    expect(openDocument).toHaveBeenCalledWith("local-document.docx");
  });

  it.each([[], [""], ["one", "two"]])(
    "rejects invalid arguments %j",
    async (...args) => {
      const { error } = await run(args);
      expect(process.exitCode).toBe(1);
      expect(error).toHaveBeenCalledWith(
        "Office Opener requires one exact content Bundle CID.",
      );
      expect(exportDocument).not.toHaveBeenCalled();
    },
  );

  it("returns failure when exporting fails and does not launch", async () => {
    exportDocument.mockRejectedValue(new Error("Content unavailable"));
    const { error } = await run(["content-cid"]);
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith("Content unavailable");
    expect(openDocument).not.toHaveBeenCalled();
  });

  it("reports non-Error launch failures without claiming success", async () => {
    exportDocument.mockResolvedValue("local-document.docx");
    openDocument.mockRejectedValue("Launch failed");
    const { log, error } = await run(["content-cid"]);
    expect(process.exitCode).toBe(1);
    expect(log).toHaveBeenCalledWith("local-document.docx");
    expect(error).toHaveBeenCalledWith("Launch failed");
  });
});

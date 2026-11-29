import { afterEach, describe, expect, it, vi } from "vitest";
import { startOpenApp } from "@ipab/open-sdk";
import { loadNote, noteMcp, renderNote } from "../src/note.js";

vi.mock("@ipab/open-sdk", () => ({ startOpenApp: vi.fn() }));
vi.mock("../src/note.js", () => ({
  loadNote: vi.fn(),
  noteMcp: vi.fn(),
  renderNote: vi.fn(),
}));
const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("explicit Open Note startup", { tags: ["mock"] }, () => {
  it("opts into both interfaces with the same content without changing forwarded flags", async () => {
    vi.stubGlobal("ipab", { appCid: "app" });
    process.argv = ["node", "main", "target", "--no-open"];
    vi.mocked(loadNote).mockResolvedValue({
      bundleCid: "target",
      title: "Bundle",
      description: "",
      entry: "note.json",
      schemaKey: "type",
      contentType: "application/json",
      entryText: "{}",
      note: { title: "Note", text: "Shared" },
    });
    const called = vi.fn();
    vi.mocked(startOpenApp).mockImplementation(async (options) => {
      expect(options.bundleCid).toBe("target");
      expect(
        await options.web!.handlers.readEntry!.invoke(null, {
          signal: new AbortController().signal,
          emit: vi.fn(),
        }),
      ).toEqual({ title: "Note", text: "Shared" });
      await options.web!.renderFrontend!({
        signal: new AbortController().signal,
      });
      options.mcp!();
      called();
      return {
        descriptor: {} as never,
        closed: Promise.resolve(),
        close: () => Promise.resolve(),
      };
    });
    await import("../src/main.js");
    await vi.waitFor(() => {
      expect(called).toHaveBeenCalled();
    });
    expect(renderNote).toHaveBeenCalled();
    expect(noteMcp).toHaveBeenCalled();
  });
  it.each([{ args: [] }, { args: ["target", "extra"] }, { args: ["target"] }])(
    "reports startup errors only on stderr (%j)",
    async ({ args }) => {
      vi.stubGlobal("ipab", { appCid: "app" });
      process.argv = ["node", "main", ...args];
      vi.mocked(loadNote).mockRejectedValue("non-Error failure");
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await import("../src/main.js");
      await vi.waitFor(() => {
        expect(error).toHaveBeenCalled();
      });
      expect(process.exitCode).toBe(1);
    },
  );
});

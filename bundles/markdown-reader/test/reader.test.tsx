import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle";
import { Markdown, Reader } from "../src/shared/Reader.js";
import {
  bundlePath,
  followLink,
  parsePage,
  parseTarget,
  record,
  string,
  targetFromReference,
  type ReaderPage,
} from "../src/shared/model.js";
import {
  loadPage,
  readerMethods,
  readText,
  serializePage,
  type ReaderContext,
} from "../src/server/reader.js";

const cid = (
  await encodeSchema({ contentType: "text/markdown" })
).cid.toString();
const page: ReaderPage = {
  reference: "ipab:///issues/test",
  cid,
  targetCid: cid,
  swarm: "https://example.test/v1/scope/config",
  title: "Issue",
  description: "Description",
  entry: "issue.md",
  path: "notes/issue.md",
  contentType: "text/markdown",
  schemaCid: cid,
  files: ["issue.md", "notes/issue.md", "detail.md"],
  text: "# Issue",
};
function context(contentType = "text/markdown", entry = "issue.md") {
  return {
    inspectBundle: vi.fn<ReaderContext["inspectBundle"]>().mockResolvedValue({
      ...page,
      entry,
      contentType,
      files: [...page.files, "entry.json"],
    }),
    readFile: vi
      .fn<ReaderContext["readFile"]>()
      .mockImplementation(() =>
        Promise.resolve(new Response("# Issue\n\n[Detail](detail.md)").body!),
      ),
  } satisfies ReaderContext;
}
const signal = () => new AbortController().signal;
describe("Markdown navigation", { tags: ["unit"] }, () => {
  it("rejects malformed references and transport data before navigation", () => {
    for (const value of [null, [], "page"])
      expect(() => record(value)).toThrow("object");
    expect(() =>
      parseTarget({ reference: "", path: "", fragment: "" }),
    ).toThrow("required");
    expect(() => parsePage({ ...page, files: [5] })).toThrow("file list");
    expect(() =>
      parsePage({ ...page, files: Array<string>(2049).fill("a") }),
    ).toThrow("file list");
    expect(() => string(5)).toThrow("text");
    expect(() => targetFromReference("ipfs://")).toThrow("Expected ipfs");
    expect(() => targetFromReference("ipab://work/")).toThrow("Expected ipab");
    expect(() => bundlePath("bad\u007fpath")).toThrow("Unsafe");
    expect(followLink("", { ...page, swarm: "" }).path).toBe(page.path);
  });
  it("follows IPAB names within the viewed Swarm and IPFS file links", () => {
    expect(followLink("ipab:///work/items/test", page)).toEqual({
      reference: `ipab://${encodeURIComponent(page.swarm)}/work/items/test`,
      path: "",
      fragment: "",
    });
    expect(
      followLink(`ipfs://${cid}/notes/detail%20one.md#Details`, page),
    ).toEqual({
      reference: cid,
      path: "notes/detail one.md",
      fragment: "Details",
      swarm: page.swarm,
    });
    expect(targetFromReference(`IPFS://${cid}`)).toEqual({
      reference: cid,
      path: "",
      fragment: "",
    });
    expect(followLink("ipab://other/issues/test", page).reference).toBe(
      "ipab://other/issues/test",
    );
  });
  it("resolves relative files against the current document without escaping the Bundle", () => {
    expect(followLink("../detail.md#section", page)).toEqual({
      reference: cid,
      path: "detail.md",
      fragment: "section",
      swarm: page.swarm,
    });
    expect(followLink("#issue", page)).toEqual({
      reference: cid,
      path: page.path,
      fragment: "issue",
      swarm: page.swarm,
    });
    expect(followLink("/detail.md", page).path).toBe("detail.md");
    for (const link of [
      "../../outside.md",
      "../%2e%2e/outside.md",
      "%2fetc.md",
      "https://example.test",
      "javascript:alert(1)",
      "//example.test",
      "detail.md?q=1",
      "%zz.md",
      "a\\b.md",
    ])
      expect(() => followLink(link, page)).toThrow();
    expect(() => bundlePath("../outside.md")).toThrow();
  });
  it("renders Markdown tables and inert links/images, without executing embedded HTML", () => {
    const html = renderToString(
      createElement(Markdown, {
        text: "---\nstatus: open\n---\n# Details\n\n[Next](ipab:///issues/next)\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n![image](https://example.test/image.png)\n\n<script>alert(1)</script>",
        follow: vi.fn(),
      }),
    );
    expect(html).toContain("<table>");
    expect(html).toContain('href="ipab:///issues/next"');
    expect(html).toContain('id="details"');
    expect(html).toContain("status: open");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    const shell = renderToString(createElement(Reader, { initialPage: page }));
    expect(shell).toContain("Target CID");
    expect(shell).toContain("Bundle files");
  });
});
describe("Reader backend", { tags: ["mock"] }, () => {
  it("bounds retained snapshots, expires them, validates offsets and preserves cancellation", async () => {
    const source = context();
    const methods = readerMethods(source, vi.fn());
    const call = { signal: signal(), emit: vi.fn() };
    const target = { reference: cid, path: "", fragment: "" };
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const first = record(await methods.load.invoke(target, call));
      for (let i = 1; i < 32; i++) await methods.load.invoke(target, call);
      await expect(methods.load.invoke(target, call)).rejects.toThrow(
        "capacity",
      );
      await expect(
        methods.chunk.invoke({ token: first.token, offset: -1 }, call),
      ).rejects.toThrow("offset");
      clock.mockReturnValue(now + 60_001);
      await expect(
        methods.chunk.invoke({ token: first.token, offset: 0 }, call),
      ).rejects.toThrow("expired");
      expect(record(await methods.load.invoke(target, call)).ok).toBe(true);
      source.inspectBundle.mockRejectedValue("unavailable");
      expect(await methods.load.invoke(target, call)).toEqual({
        ok: false,
        error: "Cannot read Bundle",
      });
      const controller = new AbortController();
      controller.abort(new Error("Cancelled"));
      source.inspectBundle.mockRejectedValue(controller.signal.reason);
      await expect(
        methods.load.invoke(target, { ...call, signal: controller.signal }),
      ).rejects.toThrow("Cancelled");
    } finally {
      clock.mockRestore();
    }
  });
  it("opens the actual Markdown entry and validates explicit file selection", async () => {
    const source = context();
    const loaded = await loadPage(
      source,
      { reference: "ipab:///issues/test", path: "", fragment: "" },
      signal(),
    );
    expect(loaded.path).toBe("issue.md");
    expect(source.inspectBundle.mock.calls[0]?.[0]).toBe("ipab:///issues/test");
    expect(source.inspectBundle.mock.calls[0]?.[1]?.signal).toBeInstanceOf(
      AbortSignal,
    );
    expect(source.readFile).toHaveBeenCalledWith(
      cid,
      "issue.md",
      expect.anything(),
    );
    expect(parsePage(JSON.parse(serializePage(loaded)))).toEqual(loaded);
    await expect(
      loadPage(
        source,
        { reference: cid, path: "missing.md", fragment: "" },
        signal(),
      ),
    ).rejects.toThrow("does not exist");
    await expect(
      loadPage(
        source,
        { reference: cid, path: "../../outside.md", fragment: "" },
        signal(),
      ),
    ).rejects.toThrow("escapes");
  });
  it("lists non-Markdown Bundles without running them and permits their Markdown resources", async () => {
    const source = context("application/json", "entry.json");
    const listing = await loadPage(
      source,
      { reference: cid, path: "", fragment: "" },
      signal(),
    );
    expect(listing.path).toBe("");
    expect(source.readFile).not.toHaveBeenCalled();
    expect(
      (
        await loadPage(
          source,
          { reference: cid, path: "detail.md", fragment: "" },
          signal(),
        )
      ).text,
    ).toContain("# Issue");
    await expect(
      loadPage(
        source,
        { reference: cid, path: "entry.json", fragment: "" },
        signal(),
      ),
    ).rejects.toThrow("only displays Markdown");
  });
  it("rejects oversized or invalid UTF-8 Markdown and cancels the stream", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(512 * 1024 + 1));
      },
      cancel,
    });
    await expect(readText(stream, signal())).rejects.toThrow("512 KiB");
    expect(cancel).toHaveBeenCalled();
    await expect(
      readText(new Response(Uint8Array.of(0xff)).body!, signal()),
    ).rejects.toThrow();
    expect(() =>
      serializePage({ ...page, description: "x".repeat(1024 * 1024) }),
    ).toThrow("1 MiB");
  });
  it("transfers large pages in bounded chunks, releases them and surfaces navigation failures", async () => {
    const source = context();
    source.readFile.mockResolvedValue(new Response("x".repeat(90_000)).body!);
    const diagnostic = vi.fn();
    const methods = readerMethods(source, diagnostic);
    const call = { signal: signal(), emit: vi.fn() };
    const loaded = await methods.load.invoke(
      { reference: cid, path: "", fragment: "" },
      call,
    );
    const info = record(loaded);
    expect(info.ok).toBe(true);
    let serialized = "";
    while (serialized.length < Number(info.length)) {
      const chunk = await methods.chunk.invoke(
        { token: info.token, offset: serialized.length },
        call,
      );
      expect(typeof chunk).toBe("string");
      expect(string(chunk, 8000).length).toBeLessThanOrEqual(8000);
      serialized += string(chunk, 8000);
    }
    expect(parsePage(JSON.parse(serialized)).text).toHaveLength(90_000);
    await methods.release.invoke(info.token, call);
    await expect(
      methods.chunk.invoke({ token: info.token, offset: 0 }, call),
    ).rejects.toThrow("expired");
    source.inspectBundle.mockRejectedValue(new Error("Missing content"));
    expect(
      await methods.load.invoke(
        { reference: cid, path: "", fragment: "" },
        call,
      ),
    ).toEqual({ ok: false, error: "Missing content" });
    expect(diagnostic).toHaveBeenCalledWith(
      "Reader navigation failed: Missing content",
    );
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { connectWebApp, type WebAppConnection } from "@ipab/web-app/browser";
import type { Draft } from "../src/model.js";
vi.mock("@ipab/web-app/browser", () => ({ connectWebApp: vi.fn() }));
class Element extends EventTarget {
  value = "";
  textContent = "";
  disabled = false;
  childElementCount = 0;
  classList = { toggle: vi.fn(), add: vi.fn() };
  replaceChildren() {
    this.childElementCount = 0;
  }
  append() {
    this.childElementCount++;
  }
}
function fixture() {
  const nodes = Object.fromEntries(
    [
      "title",
      "body",
      "authors",
      "author-mode",
      "link",
      "status",
      "preview",
      "attachments",
      "draft",
      "reload",
      "validate",
      "prepare",
      "checkpoint",
      "finish",
      "cancel",
      "checks",
      "handoff",
      "saved",
    ].map((id) => [id, new Element()]),
  );
  const window = Object.assign(new EventTarget(), {
    confirm: vi.fn(() => true),
    setInterval: vi.fn<typeof globalThis.setInterval>(),
    clearInterval: vi.fn(),
  });
  const document = {
    getElementById: (id: string) => nodes[id],
    createElement: () => new Element(),
    querySelectorAll: () => [nodes.finish!, nodes.cancel!],
  };
  let draft: Draft = {
    kind: "weekly-contribution",
    version: 1,
    title: "Initial",
    body: "Body",
  };
  let hash = "first";
  const request = vi.fn<WebAppConnection["request"]>((name, input) => {
    if (name === "read_draft")
      return Promise.resolve(JSON.stringify({ draft, hash }));
    if (name === "validate_submission")
      return Promise.resolve(
        JSON.stringify({
          errors: [],
          warnings: [],
          lengths: { title: draft.title.length, body: draft.body.length },
        }),
      );
    if (name === "update_draft") {
      if (typeof input !== "string") throw new Error("Expected encoded draft");
      const update = JSON.parse(input) as {
        draft: Draft;
        expectedModelHash: string;
      };
      if (update.expectedModelHash !== hash)
        return Promise.reject(new Error("Draft conflict"));
      draft = update.draft;
      hash += "x";
    }
    return Promise.resolve(JSON.stringify({ bundleCid: "saved", errors: [] }));
  });
  const close = vi.fn();
  vi.mocked(connectWebApp).mockResolvedValue({
    request,
    download: vi.fn(),
    close,
    onEvent: vi.fn(),
  });
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  return {
    nodes,
    window,
    request,
    close,
    change() {
      draft = { ...draft, title: "Agent" };
      hash += "agent";
    },
    async poll() {
      const callback = window.setInterval.mock.calls[0]![0];
      if (typeof callback === "function") callback();
      await flush();
    },
    async event(id: string, type = "click") {
      nodes[id]!.dispatchEvent(new Event(type, { cancelable: true }));
      await flush();
    },
  };
}
async function flush() {
  for (let count = 0; count < 30; count++) await Promise.resolve();
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.resetModules();
});
describe("Weekly browser editor", { tags: ["mock"] }, () => {
  it("shares edits, preserves dirty forms on Agent changes and exports without publishing", async () => {
    const ui = fixture();
    await import("../src/browser.js");
    await flush();
    expect(ui.nodes.title!.value).toBe("Initial");
    ui.nodes.title!.value = "Local";
    await ui.event("draft", "input");
    await ui.event("checkpoint");
    expect(ui.nodes.status!.textContent).toContain("Apply local");
    ui.change();
    await ui.poll();
    expect(ui.nodes.title!.value).toBe("Local");
    expect(ui.nodes.status!.textContent).toContain("preserved");
    await ui.event("draft", "submit");
    expect(ui.nodes.status!.textContent).toContain("conflict");
    ui.window.confirm.mockReturnValue(false);
    await ui.event("reload");
    expect(ui.nodes.title!.value).toBe("Local");
    ui.window.confirm.mockReturnValue(true);
    await ui.event("reload");
    expect(ui.nodes.title!.value).toBe("Agent");
    ui.nodes["author-mode"]!.value = "named";
    ui.nodes.authors!.value = "Author One\nAuthor Two";
    ui.nodes.link!.value = "https://example.com";
    await ui.event("draft", "input");
    await ui.event("draft", "submit");
    expect(
      ui.request.mock.calls
        .filter(([name]) => name === "update_draft")
        .at(-1)?.[1],
    ).toContain('"authors":["Author One","Author Two"]');
    await ui.event("validate");
    await ui.event("prepare");
    await ui.event("checkpoint");
    expect(ui.nodes.handoff!.textContent).toContain("saved");
    expect(ui.nodes.saved!.textContent).toContain("saved");
    await ui.event("finish");
    expect(ui.close).toHaveBeenCalledOnce();
    expect(ui.nodes.finish!.disabled).toBe(true);
    await ui.poll();
    await ui.event("checkpoint");
    ui.window.dispatchEvent(new Event("pagehide"));
    expect(ui.window.clearInterval).toHaveBeenCalled();
  });
  it("requires explicit authors or explicit clearing and confirms cancellation", async () => {
    const ui = fixture();
    await import("../src/browser.js");
    await flush();
    ui.nodes["author-mode"]!.value = "named";
    await ui.event("draft", "input");
    await ui.event("draft", "submit");
    expect(ui.nodes.status!.textContent).toContain("at least one author");
    ui.nodes["author-mode"]!.value = "clear";
    await ui.event("draft", "submit");
    expect(
      ui.request.mock.calls
        .filter(([name]) => name === "update_draft")
        .at(-1)?.[1],
    ).toContain('"authors":[]');
    ui.window.confirm.mockReturnValue(false);
    await ui.event("cancel");
    expect(ui.close).not.toHaveBeenCalled();
    ui.window.confirm.mockReturnValue(true);
    await ui.event("cancel");
    expect(ui.close).toHaveBeenCalledOnce();
  });
  it.each([null, "null", '{"hash":2}', new Error("Offline")])(
    "reports invalid or failed startup (%j)",
    async (value) => {
      const ui = fixture();
      if (value instanceof Error) ui.request.mockRejectedValue(value);
      else ui.request.mockResolvedValue(value);
      await import("../src/browser.js");
      await flush();
      expect(ui.nodes.status!.classList.add).toHaveBeenCalledWith("error");
      expect(ui.close).toHaveBeenCalled();
    },
  );
  it("retains edits typed during an in-flight write", async () => {
    const ui = fixture();
    await import("../src/browser.js");
    await flush();
    await ui.event("draft", "input");
    let resolve!: (value: string) => void;
    ui.request.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await ui.event("draft", "submit");
    ui.nodes.title!.value = "Newer";
    await ui.event("draft", "input");
    resolve("{}");
    await flush();
    expect(ui.nodes.title!.value).toBe("Newer");
    expect(ui.nodes.status!.textContent).toContain("newer local edits");
  });
});

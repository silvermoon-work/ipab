import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectWebApp,
  type WebAppConnection,
} from "@ipab/web-app-sdk/browser";

vi.mock("@ipab/web-app-sdk/browser", () => ({ connectWebApp: vi.fn() }));
class Element extends EventTarget {
  value = "";
  textContent = "";
  disabled = false;
  hidden = false;
}
function fixture() {
  const nodes = Object.fromEntries(
    [
      "title",
      "text",
      "status",
      "revision",
      "note",
      "reload",
      "checkpoint",
      "finish",
      "cancel",
      "confirm-bar",
      "confirm-message",
      "confirm-accept",
      "confirm-dismiss",
    ].map((id) => [id, new Element()]),
  );
  nodes["confirm-bar"]!.hidden = true;
  const window = Object.assign(new EventTarget(), {
    confirm: vi.fn(() => {
      throw new Error(
        "window.confirm must not be called inside sandboxed iframe",
      );
    }),
    setInterval: vi.fn<typeof globalThis.setInterval>(),
    clearInterval: vi.fn(),
  });
  const document = {
    querySelector: (selector: string) => nodes[selector.slice(1)]!,
    querySelectorAll: () => [
      nodes.checkpoint!,
      nodes.finish!,
      nodes.cancel!,
      nodes["confirm-accept"]!,
      nodes["confirm-dismiss"]!,
    ],
  };
  let model = { title: "Initial", text: "One" };
  let revision = 0;
  const request = vi.fn<WebAppConnection["request"]>((name, value) => {
    if (name === "read_entry") return Promise.resolve({ model, revision });
    if (name === "update_note") {
      model = value as typeof model;
      revision++;
      return Promise.resolve(model);
    }
    return Promise.resolve("saved-cid");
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
    async poll() {
      const callback = window.setInterval.mock.calls[0]![0];
      if (typeof callback === "function") callback();
      await flush();
    },
    change() {
      model = { title: "Agent", text: "Two" };
      revision++;
    },
    async event(id: string, type = "click") {
      nodes[id]!.dispatchEvent(new Event(type, { cancelable: true }));
      await flush();
    },
  };
}
async function flush() {
  for (let n = 0; n < 12; n++) await Promise.resolve();
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.resetModules();
});

describe("opaque browser bridge editor", { tags: ["mock"] }, () => {
  it("polls, preserves dirty forms, confirms conflicts and invokes the shared Actions", async () => {
    const ui = fixture();
    await import("../src/browser.js");
    await flush();
    expect(ui.nodes.title!.value).toBe("Initial");
    await ui.poll();
    ui.nodes.title!.value = "Draft";
    await ui.event("note", "input");
    await ui.event("checkpoint");
    expect(ui.nodes.status!.textContent).toContain("Apply your local draft");
    ui.change();
    await ui.poll();
    expect(ui.nodes.title!.value).toBe("Draft");
    expect(ui.nodes.status!.textContent).toContain("preserved");
    await ui.event("reload");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(false);
    expect(ui.nodes["confirm-message"]!.textContent).toContain("Discard");
    await ui.event("confirm-dismiss");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(true);
    await ui.event("note", "submit");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(false);
    expect(ui.nodes["confirm-message"]!.textContent).toContain("Replace");
    expect(ui.request).not.toHaveBeenCalledWith(
      "update_note",
      expect.anything(),
    );
    await ui.event("confirm-accept");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(true);
    expect(ui.request).toHaveBeenCalledWith("update_note", {
      title: "Draft",
      text: "One",
    });
    expect(ui.nodes.status!.textContent).toContain("Draft applied");
    await ui.event("checkpoint");
    expect(ui.nodes.status!.textContent).toContain("saved-cid");
    ui.change();
    await ui.poll();
    expect(ui.nodes.title!.value).toBe("Agent");
    await ui.event("reload");
    expect(ui.nodes.status!.textContent).toBe("Loaded shared note.");
    await ui.event("finish");
    expect(ui.close).toHaveBeenCalledOnce();
    expect(ui.nodes.finish!.disabled).toBe(true);
    await ui.poll();
    await ui.event("checkpoint");
    ui.window.dispatchEvent(new Event("pagehide"));
    expect(ui.window.clearInterval).toHaveBeenCalled();
    expect(ui.window.confirm).not.toHaveBeenCalled();
  });
  it("requires in-App cancellation confirmation and preserves the dirty draft when reload is declined", async () => {
    const ui = fixture();
    await import("../src/browser.js");
    await flush();
    await ui.event("confirm-accept");
    await ui.event("confirm-dismiss");
    await ui.event("note", "input");
    await ui.event("cancel");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(false);
    expect(ui.nodes["confirm-message"]!.textContent).toContain("Cancel");
    await ui.event("confirm-dismiss");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(true);
    expect(ui.close).not.toHaveBeenCalled();
    await ui.event("reload");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(false);
    await ui.event("confirm-accept");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(true);
    expect(ui.nodes.status!.textContent).toBe("Loaded shared note.");
    await ui.event("cancel");
    expect(ui.nodes["confirm-bar"]!.hidden).toBe(false);
    await ui.event("confirm-accept");
    expect(ui.close).toHaveBeenCalledOnce();
    expect(ui.window.confirm).not.toHaveBeenCalled();
  });
  it.each([
    null,
    [],
    { model: null },
    { model: { title: 2, text: "" }, revision: 1 },
  ])(
    "reports invalid bridge responses without modifying the form (%j)",
    async (value) => {
      const ui = fixture();
      ui.request.mockResolvedValue(value);
      await import("../src/browser.js");
      await flush();
      expect(ui.nodes.status!.textContent).toBe("Invalid note response");
    },
  );
  it.each([new Error("Offline"), "opaque failure"])(
    "reports startup errors (%j)",
    async (failure) => {
      const ui = fixture();
      vi.mocked(connectWebApp).mockRejectedValue(failure);
      await import("../src/browser.js");
      await flush();
      expect(ui.nodes.status!.textContent).toBe(
        failure instanceof Error ? "Offline" : "Could not connect",
      );
    },
  );
  it("keeps edits typed while an earlier draft is being applied", async () => {
    const ui = fixture();
    await import("../src/browser.js");
    await flush();
    ui.nodes.title!.value = "First draft";
    await ui.event("note", "input");
    let resolve!: (value: string) => void;
    ui.request.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await ui.event("note", "submit");
    ui.nodes.title!.value = "Newer draft";
    await ui.event("note", "input");
    resolve("applied");
    await flush();
    expect(ui.nodes.title!.value).toBe("Newer draft");
    expect(ui.nodes.status!.textContent).toContain("newer local edits");
  });
  it("reports request failures and suppresses duplicate operations while busy", async () => {
    const ui = fixture();
    await import("../src/browser.js");
    await flush();
    let resolve!: (value: string) => void;
    ui.request.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    await ui.event("checkpoint");
    await ui.event("checkpoint");
    await ui.poll();
    resolve("saved");
    await flush();
    ui.request.mockRejectedValueOnce("failure");
    await ui.event("checkpoint");
    expect(ui.nodes.status!.textContent).toBe("Request failed");
    ui.request.mockRejectedValueOnce(new Error("No save"));
    await ui.event("checkpoint");
    expect(ui.nodes.status!.textContent).toBe("No save");
  });
});

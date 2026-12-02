import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebAppMethod } from "@ipab/web-app";
import { bugWeb, renderBug } from "../src/web.js";
import { sessionFixture } from "./fixtures.js";
import { mountBug } from "../src/browser.js";

const bridge = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@ipab/web-app/browser", () => ({ connectWebApp: bridge.connect }));
afterEach(() => vi.restoreAllMocks());

async function setup() {
  const fixture = await sessionFixture();
  const web = bugWeb(fixture.session);
  const handlers: Readonly<Record<string, WebAppMethod>> = web.handlers;
  const request = vi.fn(async (name: string, input: unknown) => {
    const handler = handlers[name];
    if (!handler) throw new Error("Unknown method");
    return handler.invoke(input, {
      signal: new AbortController().signal,
      emit: vi.fn(),
    });
  });
  const connection = { request, close: vi.fn() };
  bridge.connect.mockResolvedValue(connection);
  const dom = new JSDOM(
    renderBug(fixture.session.model.bug.title, fixture.session.bundle.cid),
  );
  const document = dom.window.document;
  const confirm = vi.spyOn(dom.window, "confirm").mockReturnValue(true);
  const close = await mountBug(document, dom.window);
  const text = () => document.querySelector("#status")!.textContent;
  const click = (id: string) => {
    document.querySelector<HTMLButtonElement>(`#${id}`)!.click();
  };
  function edit(selector: string, value: string) {
    const input = document.querySelector<
      HTMLInputElement | HTMLTextAreaElement
    >(selector)!;
    input.value = value;
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  }
  async function settled(message: string) {
    await vi.waitFor(() => {
      expect(
        document.querySelector<HTMLFieldSetElement>("#fields")!.disabled,
      ).toBe(false);
      expect(text()).toContain(message);
    });
  }
  const submit = () =>
    document
      .querySelector("form")!
      .dispatchEvent(
        new dom.window.Event("submit", { bubbles: true, cancelable: true }),
      );
  async function upload(file: File, selector = "#actual input[type=file]") {
    const input = document.querySelector<HTMLInputElement>(selector)!;
    Object.defineProperty(input, "files", {
      configurable: true,
      value: [file],
    });
    input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await vi.waitFor(() => {
      expect(
        document.querySelector<HTMLFieldSetElement>("#fields")!.disabled,
      ).toBe(false);
    });
  }
  return {
    ...fixture,
    dom,
    document,
    confirm,
    close,
    connection,
    request,
    text,
    click,
    edit,
    settled,
    submit,
    upload,
  };
}
describe("Bug desk editing", { tags: ["mock"] }, () => {
  it("edits all metadata and sections, preserves choices across step changes and saves the draft before checkpoint", async () => {
    const ui = await setup();
    try {
      ui.edit("#title", "Mobile report");
      ui.edit("#product", "IPAB");
      ui.edit("#product-version", "rc.7");
      ui.edit("#priority", "P1");
      ui.edit("#severity", "critical");
      ui.edit("#environment", "Mobile Chrome");
      ui.edit("#expected textarea", "Expected on mobile");
      ui.edit("#actual textarea", "Actual on mobile");
      ui.click("add-step");
      expect(
        ui.document.querySelector<HTMLSelectElement>("#priority")!.value,
      ).toBe("P1");
      ui.edit("#steps li:last-child textarea", "Third action");
      ui.click("checkpoint");
      await ui.settled("Checkpoint saved");
      expect(ui.session.model.bug).toMatchObject({
        title: "Mobile report",
        product: { name: "IPAB", version: "rc.7" },
        priority: "P1",
        severity: "critical",
        environment: "Mobile Chrome",
        expected: { text: "Expected on mobile" },
        actual: { text: "Actual on mobile" },
      });
      expect(ui.session.model.bug.reproSteps).toHaveLength(3);
      expect(
        ui.document.querySelector<HTMLElement>("#saved-label")!.hidden,
      ).toBe(false);
      const step = ui.document.querySelector("#steps li:last-child")!;
      [...step.querySelectorAll("button")]
        .find((button) => button.textContent === "Remove step")!
        .click();
      ui.submit();
      await ui.settled("Changes applied");
      expect(ui.session.model.bug.reproSteps).toHaveLength(2);
      ui.click("reload");
      await ui.settled("Loaded");
      ui.close();
      expect(ui.connection.close).toHaveBeenCalled();
    } finally {
      ui.close();
      ui.dom.window.close();
    }
  });
  it("preserves stale local edits, requires confirmed reload and finishes only after applying a draft", async () => {
    const ui = await setup();
    try {
      ui.edit("#title", "Local edit");
      const previous = ui.session.model.bug;
      await ui.session.invoke("update_bug", {
        previous,
        bug: { ...previous, title: "Another tab" },
      });
      ui.submit();
      await ui.settled("another tab");
      expect(ui.document.querySelector<HTMLInputElement>("#title")!.value).toBe(
        "Local edit",
      );
      ui.confirm.mockReturnValueOnce(false);
      ui.click("reload");
      await ui.settled("another tab");
      expect(ui.document.querySelector<HTMLInputElement>("#title")!.value).toBe(
        "Local edit",
      );
      ui.click("reload");
      await ui.settled("Loaded");
      expect(ui.document.querySelector<HTMLInputElement>("#title")!.value).toBe(
        "Another tab",
      );
      ui.edit("#title", "Final title");
      ui.click("finish");
      await vi.waitFor(() => {
        expect(ui.text()).toContain("Session finished");
      });
      expect(ui.session.model.bug.title).toBe("Final title");
      expect(ui.submitted).toHaveLength(1);
      expect(
        ui.document.querySelector<HTMLFieldSetElement>("#fields")!.disabled,
      ).toBe(true);
      ui.click("checkpoint");
    } finally {
      ui.close();
      ui.dom.window.close();
    }
  });
  it("handles optional product fields and validation failures without losing local text", async () => {
    const ui = await setup();
    try {
      ui.edit("#product", "");
      ui.submit();
      await ui.settled("product name");
      ui.edit("#product-version", "");
      ui.edit("#priority", "");
      ui.edit("#severity", "");
      ui.edit("#environment", "");
      ui.submit();
      await ui.settled("Changes applied");
      expect(ui.session.model.bug.product).toBeUndefined();
      expect(ui.session.model.bug.priority).toBeUndefined();
      ui.edit("#title", "  ");
      ui.submit();
      await ui.settled("pattern");
      ui.edit("#title", "Recovered title");
      ui.submit();
      await ui.settled("Changes applied");
      ui.confirm.mockReturnValueOnce(false);
      ui.click("cancel");
      await ui.settled("Changes applied");
      ui.click("cancel");
      await vi.waitFor(() => {
        expect(ui.text()).toContain("Session cancelled");
      });
      expect(ui.submitted).toEqual([]);
    } finally {
      ui.close();
      ui.dom.window.close();
    }
  });
  it("uploads image/video evidence, edits descriptions, previews chunks, surfaces decode errors and removes attachments", async () => {
    const ui = await setup();
    const createUrl = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:bug-media");
    const revokeUrl = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    try {
      await ui.upload(
        new File([new Uint8Array([1, 2, 3])], "screenshot.png", {
          type: "image/png",
        }),
      );
      expect(ui.text()).toContain("Attachment added");
      const preview = ui.document.querySelector<HTMLButtonElement>(
        "#actual .media button",
      )!;
      preview.click();
      await vi.waitFor(() => {
        expect(ui.document.querySelector("#actual img")).not.toBeNull();
      });
      expect(ui.document.querySelector("img")!.alt).toBe("screenshot.png");
      expect(createUrl).toHaveBeenCalled();
      ui.edit("#actual figure label input", "The failure after submit");
      ui.edit(
        "#actual figure label:nth-of-type(2) input",
        "Captured on Windows",
      );
      ui.submit();
      await ui.settled("Changes applied");
      await ui.upload(
        new File([new Uint8Array([4])], "recording.webm", {
          type: "video/webm",
        }),
        "#expected input[type=file]",
      );
      const videoPreview = ui.document.querySelector<HTMLButtonElement>(
        "#expected .media button",
      )!;
      videoPreview.click();
      await vi.waitFor(() => {
        expect(ui.document.querySelector("video")).not.toBeNull();
      });
      expect(ui.document.querySelector("video")!.controls).toBe(true);
      ui.document
        .querySelector("video")!
        .dispatchEvent(new ui.dom.window.Event("error"));
      expect(
        ui.document.querySelector("#expected .media")!.textContent,
      ).toContain("cannot decode");
      const remove = [
        ...ui.document.querySelectorAll<HTMLButtonElement>(
          "#actual figure button",
        ),
      ].find((button) => button.textContent === "Remove attachment")!;
      remove.click();
      ui.submit();
      await ui.settled("Changes applied");
      expect(ui.session.model.bug.actual.media).toEqual([]);
      expect(ui.session.model.bug.expected.media).toHaveLength(1);
      expect(revokeUrl).toHaveBeenCalled();
    } finally {
      ui.close();
      ui.dom.window.close();
    }
  });
  it("rejects unsupported, empty and oversized files and reports interrupted uploads", async () => {
    const ui = await setup();
    try {
      for (const file of [
        new File(["svg"], "x.svg", { type: "image/svg+xml" }),
        new File([], "x.png", { type: "image/png" }),
      ]) {
        await ui.upload(file);
        expect(
          ui.document.querySelector<HTMLElement>("#status")!.dataset.error,
        ).toBe("true");
      }
      const oversized = new File(["x"], "large.mp4", { type: "video/mp4" });
      Object.defineProperty(oversized, "size", { value: 32 * 1024 * 1024 + 1 });
      await ui.upload(oversized);
      expect(ui.text()).toContain("32 MiB");
      const request = ui.request.getMockImplementation()!;
      ui.request.mockImplementation(async (name, value) => {
        if (name === "upload_chunk") throw new Error("Connection interrupted");
        return request(name, value);
      });
      await ui.upload(new File(["x"], "x.png", { type: "image/png" }));
      expect(ui.text()).toContain("interrupted");
      expect(ui.request).toHaveBeenCalledWith(
        "upload_cancel",
        expect.any(String),
      );
      ui.request.mockImplementation(request);
      await ui.upload(new File(["x"], "retry.png", { type: "image/png" }));
      expect(ui.text()).toContain("Attachment added");
      ui.dom.window.dispatchEvent(new ui.dom.window.Event("pagehide"));
      expect(ui.connection.close).toHaveBeenCalled();
    } finally {
      ui.close();
      ui.dom.window.close();
    }
  });
  it("reports failed media reads, supports retry and rejects malformed chunks before creating a preview", async () => {
    const ui = await setup();
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:retry");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    try {
      await ui.upload(new File(["x"], "image.png", { type: "image/png" }));
      const request = ui.request.getMockImplementation()!;
      ui.request.mockResolvedValueOnce({
        ok: false,
        error: "Media read interrupted",
      });
      ui.document
        .querySelector<HTMLButtonElement>("#actual .media button")!
        .click();
      await vi.waitFor(() => {
        expect(ui.text()).toContain("Media read interrupted");
      });
      ui.request.mockResolvedValueOnce({
        ok: true,
        value: { data: "", size: 1 },
      });
      ui.document
        .querySelector<HTMLButtonElement>("#actual .media button")!
        .click();
      await vi.waitFor(() => {
        expect(ui.text()).toContain("Invalid media chunk");
      });
      ui.request.mockImplementation(request);
      ui.document
        .querySelector<HTMLButtonElement>("#actual .media button")!
        .click();
      await vi.waitFor(() => {
        expect(ui.document.querySelector("#actual img")).not.toBeNull();
      });
    } finally {
      ui.close();
      ui.dom.window.close();
    }
  });
  it("reports startup errors and closes the bridge instead of enabling a broken form", async () => {
    bridge.connect.mockResolvedValue({
      request: vi.fn().mockResolvedValue({
        ok: false,
        error: "Could not read the input Bundle",
      }),
      close: vi.fn(),
    });
    const dom = new JSDOM(renderBug("Bug", "cid"));
    try {
      await expect(mountBug(dom.window.document, dom.window)).rejects.toThrow(
        "input Bundle",
      );
      expect(
        dom.window.document.querySelector<HTMLFieldSetElement>("#fields")!
          .disabled,
      ).toBe(true);
    } finally {
      dom.window.close();
    }
  });
});

// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { RevealApi } from "reveal.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mountSlidesApp,
  type FrontendDeckState,
  type FrontendWebConnection,
} from "../src/frontend/main.js";

const INDEX_HTML = readFileSync(resolve(process.cwd(), "index.html"), "utf8");

function makeState(revision: number, title = "Demo Deck"): FrontendDeckState {
  return {
    title,
    revision,
    reveal: { transition: "slide", width: 1280, height: 720 },
    themeCss: `:root { --slide-bg: #111; }`,
    templateStyles: [
      { templateId: "title-hero", css: `.hero { color: #fff; }` },
    ],
    sectionsHtml: `<section data-slide-id="s1"><h1>${title}</h1></section><section data-slide-id="s2"><h2>Slide 2</h2></section>`,
    slides: [
      { id: "s1", template: "title-hero", html: "<section>1</section>" },
      { id: "s2", template: "bullet-list", html: "<section>2</section>" },
    ],
  };
}

function createMockReveal(withNotes = true) {
  const openNotes = vi.fn();
  const api = {
    initialize: vi.fn().mockResolvedValue(undefined),
    configure: vi.fn(),
    sync: vi.fn(),
    layout: vi.fn(),
    slide: vi.fn(),
    getIndices: vi.fn().mockReturnValue({ h: 1, v: 0, f: 0 }),
    toggleOverview: vi.fn(),
    getPlugin: vi
      .fn()
      .mockImplementation((id: string) =>
        id === "notes" && withNotes
          ? { id: "notes", open: openNotes }
          : undefined,
      ),
    destroy: vi.fn(),
  };
  return { api: api as unknown as RevealApi, spies: { ...api, openNotes } };
}

describe("Slides frontend HUD and live polling", { tags: ["unit"] }, () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.documentElement.innerHTML = INDEX_HTML;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: vi.fn(() => "blob:mock-url"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("mounts reveal.js, handles HUD controls, exports HTML, polls revision updates, and finishes", async () => {
    let serverState = makeState(0, "Initial Deck");
    const close = vi.fn();
    const request = vi.fn(async (method: string) => {
      if (method === "getDeckState") return Promise.resolve(serverState);
      if (method === "exportHtml")
        return Promise.resolve({
          filename: "demo-deck.html",
          html: "<!doctype html><html></html>",
        });
      if (method === "checkpoint")
        return Promise.resolve({ bundleCid: "bafy-cp", revision: 1 });
      if (method === "finish")
        return Promise.resolve({ bundleCid: "bafy-fin", revision: 1 });
      throw new Error(`Unexpected method: ${method}`);
    });
    const connection: FrontendWebConnection = { request, close };
    const { api, spies } = createMockReveal(true);

    const mounted = await mountSlidesApp(document, window, {
      connect: () => Promise.resolve(connection),
      createReveal: () => api,
      pollIntervalMs: 500,
    });

    expect(document.getElementById("hud-title")?.textContent).toBe(
      "Initial Deck",
    );
    expect(document.getElementById("hud-slide-count")?.textContent).toBe(
      "2 slides",
    );
    expect(document.getElementById("hud-revision")?.textContent).toBe("rev 0");
    expect(document.getElementById("ipab-theme-css")?.textContent).toContain(
      "--slide-bg: #111",
    );
    expect(spies.initialize).toHaveBeenCalledTimes(1);

    // Overview and Notes buttons
    document.getElementById("btn-overview")!.click();
    expect(spies.toggleOverview).toHaveBeenCalledTimes(1);
    document.getElementById("btn-notes")!.click();
    expect(spies.openNotes).toHaveBeenCalledTimes(1);

    // Hide/show HUD via buttons and H key
    document.getElementById("btn-toggle-hud")!.click();
    expect(document.getElementById("slides-hud")?.hidden).toBe(true);
    expect(document.getElementById("btn-show-hud")?.hidden).toBe(false);

    document.getElementById("btn-show-hud")!.click();
    expect(document.getElementById("slides-hud")?.hidden).toBe(false);

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "h" }));
    expect(document.getElementById("slides-hud")?.hidden).toBe(true);

    // Ignore H key inside input element
    const input = document.createElement("input");
    document.body.append(input);
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "h", bubbles: true }),
    );
    expect(document.getElementById("slides-hud")?.hidden).toBe(true);
    input.remove();

    // Export HTML
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});
    document.getElementById("btn-export")!.click();
    await vi.waitFor(() => {
      expect(clickSpy).toHaveBeenCalledTimes(1);
    });
    expect(document.getElementById("hud-status")?.textContent).toContain(
      "Exported demo-deck.html",
    );

    // Checkpoint
    document.getElementById("btn-checkpoint")!.click();
    await vi.waitFor(() => {
      expect(document.getElementById("hud-status")?.textContent).toContain(
        "bafy-cp",
      );
    });

    // Polling sync when revision increments
    serverState = makeState(1, "Agent Updated Deck");
    await vi.advanceTimersByTimeAsync(500);
    expect(document.getElementById("hud-title")?.textContent).toBe(
      "Agent Updated Deck",
    );
    expect(document.getElementById("hud-revision")?.textContent).toBe("rev 1");
    expect(spies.sync).toHaveBeenCalledTimes(1);
    expect(spies.layout).toHaveBeenCalledTimes(1);
    expect(spies.slide).toHaveBeenCalledWith(1, 0, 0);

    // Status toast auto-hides after 3500ms
    await vi.advanceTimersByTimeAsync(3600);
    expect(document.getElementById("hud-status")?.hidden).toBe(true);

    // Finish disables buttons and closes connection
    document.getElementById("btn-finish")!.click();
    await vi.waitFor(() => {
      expect(document.getElementById("hud-status")?.textContent).toContain(
        "bafy-fin",
      );
    });
    expect(
      (document.getElementById("btn-finish") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);

    mounted.destroy();
  });

  it("handles missing DOM, missing notes plugin, polling errors, and destroy cleanup", async () => {
    // Missing HUD elements
    document.body.innerHTML = "";
    await expect(mountSlidesApp(document, window)).rejects.toThrow(/missing/i);

    // Restore DOM and test initial invalid response
    document.documentElement.innerHTML = INDEX_HTML;
    const closeBad = vi.fn();
    await expect(
      mountSlidesApp(document, window, {
        connect: () =>
          Promise.resolve({
            request: () => Promise.resolve("bad"),
            close: closeBad,
          }),
      }),
    ).rejects.toThrow(/Invalid deck state/i);
    expect(closeBad).toHaveBeenCalledTimes(1);

    // Mount with malformed deck state object
    await expect(
      mountSlidesApp(document, window, {
        connect: () =>
          Promise.resolve({
            request: () => Promise.resolve({ title: 123 }),
            close: vi.fn(),
          }),
      }),
    ).rejects.toThrow(/Malformed deck state/i);

    // Mount with missing notes plugin, malformed responses, and failing poll
    const closeGood = vi.fn();
    let calls = 0;
    const { api, spies } = createMockReveal(false);
    spies.destroy.mockImplementation(() => {
      throw new Error("destroy boom");
    });
    const mounted = await mountSlidesApp(document, window, {
      connect: () =>
        Promise.resolve({
          request: (method: string) => {
            calls += 1;
            if (method === "getDeckState" && calls === 1) {
              return Promise.resolve({
                ...makeState(0, "Single Slide"),
                reveal: {},
                slides: [
                  {
                    id: "only",
                    template: "title-hero",
                    html: "<section>Only</section>",
                  },
                ],
              });
            }
            if (method === "exportHtml") {
              return Promise.resolve({ bad: true });
            }
            if (method === "checkpoint") {
              return Promise.resolve({ bad: true });
            }
            return Promise.reject(new Error("Network hiccup"));
          },
          close: closeGood,
        }),
      createReveal: () => api,
      pollIntervalMs: 300,
    });

    expect(document.getElementById("hud-slide-count")?.textContent).toBe(
      "1 slide",
    );

    // Notes unavailable message
    document.getElementById("btn-notes")!.click();
    expect(document.getElementById("hud-status")?.textContent).toContain(
      "unavailable",
    );

    // Invalid exportHtml response
    document.getElementById("btn-export")!.click();
    await vi.waitFor(() => {
      expect(document.getElementById("hud-status")?.textContent).toContain(
        "Invalid export HTML response",
      );
    });

    // Invalid checkpoint response
    document.getElementById("btn-checkpoint")!.click();
    await vi.waitFor(() => {
      expect(document.getElementById("hud-status")?.textContent).toContain(
        "Invalid snapshot response",
      );
    });

    // Failing poll shows error
    await vi.advanceTimersByTimeAsync(300);
    expect(document.getElementById("hud-status")?.textContent).toContain(
      "Network hiccup",
    );

    mounted.destroy();
    mounted.destroy(); // idempotent
    expect(spies.destroy).toHaveBeenCalledTimes(1);
    expect(closeGood).toHaveBeenCalledTimes(1);
  });
});

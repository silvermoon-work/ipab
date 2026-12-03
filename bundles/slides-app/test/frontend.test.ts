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
    plan: "Deck-level narrative plan",
    revision,
    reveal: { transition: "slide", width: 1280, height: 720 },
    themeCss: `:root { --slide-bg: #111; }`,
    templateStyles: [
      { templateId: "title-hero", css: `.hero { color: #fff; }` },
    ],
    sectionsHtml: `<section data-slide-id="s1" data-section-id="sec-1" data-section-title="Section 1"><h1>${title}</h1></section><section data-slide-id="s2" data-section-id="sec-2" data-section-title="Section 2"><h2>Slide 2</h2></section>`,
    slides: [
      {
        id: "s1",
        template: "title-hero",
        sectionId: "sec-1",
        sectionTitle: "Section 1",
        notes: "Speaker cue for slide 1.",
      },
      {
        id: "s2",
        template: "bullet-list",
        sectionId: "sec-2",
        sectionTitle: "Section 2",
      },
    ],
    sections: [
      {
        id: "sec-1",
        title: "Section 1",
        description: "Opening act",
        plan: "Introduce context",
        slides: [
          {
            id: "s1",
            template: "title-hero",
            plan: "Cover thesis",
            globalIndex: 0,
          },
        ],
      },
      {
        id: "sec-2",
        title: "Section 2",
        plan: "Deep dive",
        slides: [{ id: "s2", template: "bullet-list", globalIndex: 1 }],
      },
    ],
  };
}

function makeOutlineState(
  revision: number,
  sectionCount: number,
  title = "Outline Deck",
): FrontendDeckState {
  const sections = Array.from({ length: sectionCount }, (_, idx) => ({
    id: `sec-${idx + 1}`,
    title: `Chapter ${idx + 1}`,
    plan: `Plan for chapter ${idx + 1}`,
    slides: [],
  }));
  return {
    title,
    revision,
    reveal: { transition: "slide", width: 1280, height: 720 },
    themeCss: `:root { --slide-bg: #111; }`,
    templateStyles: [],
    sectionsHtml: "",
    slides: [],
    sections,
  };
}

function createMockReveal(withNotes = true) {
  const openNotes = vi.fn();
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const on = vi.fn((event: string, fn: (e: unknown) => void) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(fn);
  });
  const off = vi.fn((event: string, fn: (e: unknown) => void) => {
    listeners.get(event)?.delete(fn);
  });
  const emit = (event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(payload);
    }
  };
  const api = {
    initialize: vi.fn().mockResolvedValue(undefined),
    configure: vi.fn(),
    sync: vi.fn(),
    layout: vi.fn(),
    slide: vi.fn(),
    getIndices: vi.fn().mockReturnValue({ h: 0, v: 0, f: 0 }),
    toggleOverview: vi.fn(),
    getPlugin: vi
      .fn()
      .mockImplementation((id: string) =>
        id === "notes" && withNotes
          ? { id: "notes", open: openNotes }
          : undefined,
      ),
    on,
    off,
    destroy: vi.fn(),
  };
  return {
    api: api as unknown as RevealApi,
    spies: { ...api, openNotes },
    emit,
  };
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
      if (method === "getDeckRevision")
        return Promise.resolve({ revision: serverState.revision });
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

    // Overview button
    document.getElementById("btn-overview")!.click();
    expect(spies.toggleOverview).toHaveBeenCalledTimes(1);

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

    // Polling sync when revision increments (s1 stays at index 0)
    serverState = makeState(1, "Agent Updated Deck");
    await vi.advanceTimersByTimeAsync(500);
    expect(document.getElementById("hud-title")?.textContent).toBe(
      "Agent Updated Deck",
    );
    expect(document.getElementById("hud-revision")?.textContent).toBe("rev 1");
    expect(spies.sync).toHaveBeenCalledTimes(1);
    expect(spies.layout).toHaveBeenCalledTimes(1);
    expect(spies.slide).toHaveBeenCalledWith(0, 0, 0);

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
                    sectionId: "sec-1",
                    sectionTitle: "Section 1",
                  },
                ],
                sections: [
                  {
                    id: "sec-1",
                    title: "Section 1",
                    slides: [
                      { id: "only", template: "title-hero", globalIndex: 0 },
                    ],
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

  it("syncs HUD section on slidechanged, toggles Plan & Outline panel safely, escapes XSS, and navigates", async () => {
    const xssState: FrontendDeckState = {
      ...makeState(0, "XSS Safe Deck"),
      plan: "<script>window.__xss=1</script>",
      sections: [
        {
          id: "sec-1",
          title: "<img src=x onerror=alert(1)>",
          description: "<b>desc</b>",
          plan: "<svg onload=1>",
          slides: [
            {
              id: "s1",
              template: "title-hero",
              plan: "<em>slide plan</em>",
              globalIndex: 0,
            },
          ],
        },
        {
          id: "sec-empty",
          title: "Empty Chapter",
          slides: [],
        },
        {
          id: "sec-2",
          title: "Section 2",
          slides: [{ id: "s2", template: "bullet-list", globalIndex: 1 }],
        },
      ],
    };
    const { api, spies, emit } = createMockReveal(true);
    const mounted = await mountSlidesApp(document, window, {
      connect: () =>
        Promise.resolve({
          request: () => Promise.resolve(xssState),
          close: vi.fn(),
        }),
      createReveal: () => api,
      pollIntervalMs: 5000,
    });

    // Initial HUD section and collapsed author view (plan sidebar + speaker notes bar)
    expect(document.getElementById("hud-section")?.textContent).toBe(
      "Section 1",
    );
    const workspace = document.getElementById("slides-workspace")!;
    const planPanel = document.getElementById("plan-panel")!;
    const authorNotesBar = document.getElementById("author-notes-bar")!;
    const authorNotesBody = document.getElementById("author-notes-body")!;
    expect(planPanel.hidden).toBe(true);
    expect(authorNotesBar.hidden).toBe(true);
    expect(workspace.classList.contains("author-view")).toBe(false);

    // Escape while panel is closed is NOT intercepted
    const closedEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    window.dispatchEvent(closedEsc);
    expect(closedEsc.defaultPrevented).toBe(false);

    // Open author view via HUD toggle -> expands sidebar + bottom notes bar + relayouts reveal
    const btnAuthorView = document.getElementById("btn-author-view")!;
    expect(btnAuthorView.textContent.trim()).toBe("Author View");
    expect(btnAuthorView.getAttribute("aria-pressed")).toBe("false");
    btnAuthorView.click();
    expect(planPanel.hidden).toBe(false);
    expect(authorNotesBar.hidden).toBe(false);
    expect(workspace.classList.contains("author-view")).toBe(true);
    expect(btnAuthorView.textContent).toBe("Play View");
    expect(btnAuthorView.getAttribute("aria-pressed")).toBe("true");
    expect(authorNotesBody.textContent).toBe("Speaker cue for slide 1.");
    expect(spies.layout).toHaveBeenCalledTimes(1);

    // XSS payloads rendered as text only
    const body = document.getElementById("plan-panel-body")!;
    expect(body.querySelectorAll("script, img, svg, b, em")).toHaveLength(0);
    expect(body.textContent).toContain("<script>window.__xss=1</script>");
    expect(body.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(body.textContent).toContain("0 slides");

    // Clicking empty section trigger does not call reveal.slide
    const sectionTriggers = body.querySelectorAll<HTMLButtonElement>(
      ".plan-section-trigger",
    );
    expect(sectionTriggers[1]?.disabled).toBe(true);
    sectionTriggers[1]?.click();
    expect(spies.slide).not.toHaveBeenCalled();

    // Clicking populated section trigger and slide item navigates
    sectionTriggers[0]!.click();
    expect(spies.slide).toHaveBeenLastCalledWith(0, 0, 0);
    const slideTriggers = body.querySelectorAll<HTMLButtonElement>(
      ".plan-slide-trigger",
    );
    slideTriggers[1]!.click();
    expect(spies.slide).toHaveBeenLastCalledWith(1, 0, 0);

    // slidechanged event updates HUD section, current highlight, and bottom speaker notes bar
    emit("slidechanged", { indexh: 1 });
    expect(document.getElementById("hud-section")?.textContent).toBe(
      "Section 2",
    );
    expect(authorNotesBody.textContent).toBe(
      "No speaker notes for this slide.",
    );
    expect(
      body.querySelectorAll(".plan-slide-item.is-current")[0]?.textContent,
    ).toContain("s2");

    // slidechanged without numeric indexh falls back to getIndices()
    spies.getIndices.mockReturnValue({ h: 0, v: 0, f: 0 });
    emit("slidechanged", {});
    expect(document.getElementById("hud-section")?.textContent).toBe(
      "Section 1",
    );

    // Escape while panel is open closes it and stops propagation before bubbling
    const bubbleListener = vi.fn();
    window.addEventListener("keydown", bubbleListener);
    const openEsc = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    window.dispatchEvent(openEsc);
    window.removeEventListener("keydown", bubbleListener);
    expect(planPanel.hidden).toBe(true);
    expect(openEsc.defaultPrevented).toBe(true);
    expect(bubbleListener).not.toHaveBeenCalled();

    // Reopen and close via close button
    btnAuthorView.click();
    expect(planPanel.hidden).toBe(false);
    document.getElementById("btn-close-plan")!.click();
    expect(planPanel.hidden).toBe(true);
    expect(btnAuthorView.textContent).toBe("Author View");

    // Hiding HUD exits Author View and restores full Play View
    btnAuthorView.click();
    expect(planPanel.hidden).toBe(false);
    document.getElementById("btn-toggle-hud")!.click();
    expect(document.getElementById("slides-hud")?.hidden).toBe(true);
    expect(planPanel.hidden).toBe(true);
    expect(authorNotesBar.hidden).toBe(true);
    expect(workspace.classList.contains("author-view")).toBe(false);
    expect(btnAuthorView.getAttribute("aria-pressed")).toBe("false");

    mounted.destroy();
    expect(spies.off).toHaveBeenCalledWith(
      "slidechanged",
      expect.any(Function),
    );
  });

  it("handles 0-slide outline mode and live polling transitions (0->N, slideId preservation, deletion fallback, N->0)", async () => {
    // 0 sections state shows default empty hints
    let serverState = makeOutlineState(0, 0);
    const { api, spies, emit } = createMockReveal(true);
    const mounted = await mountSlidesApp(document, window, {
      connect: () =>
        Promise.resolve({
          request: (method: string) =>
            method === "getDeckRevision"
              ? Promise.resolve({ revision: serverState.revision })
              : Promise.resolve(serverState),
          close: vi.fn(),
        }),
      createReveal: () => api,
      pollIntervalMs: 500,
    });

    const emptyView = document.getElementById("empty-deck-view")!;
    const revealRoot = document.getElementById("reveal-root")!;
    const btnOverview = document.getElementById(
      "btn-overview",
    ) as HTMLButtonElement;

    expect(emptyView.hidden).toBe(false);
    expect(revealRoot.hidden).toBe(true);
    expect(document.getElementById("hud-section")?.textContent).toBe(
      "0 sections",
    );
    expect(btnOverview.disabled).toBe(true);
    expect(document.getElementById("plan-panel-body")?.textContent).toContain(
      "No deck-level plan yet.",
    );
    expect(document.getElementById("plan-panel-body")?.textContent).toContain(
      "No sections yet.",
    );

    // Empty state button opens author view without calling reveal.layout/slide
    document.getElementById("btn-empty-open-plan")!.click();
    expect(document.getElementById("plan-panel")?.hidden).toBe(false);
    expect(document.getElementById("author-notes-bar")?.hidden).toBe(false);
    expect(document.getElementById("author-notes-body")?.textContent).toBe(
      "No slides yet.",
    );
    expect(spies.slide).not.toHaveBeenCalled();
    expect(spies.layout).not.toHaveBeenCalled();

    // 1 empty section singular wording
    serverState = makeOutlineState(1, 1);
    await vi.advanceTimersByTimeAsync(500);
    expect(document.getElementById("hud-section")?.textContent).toBe(
      "1 section",
    );
    expect(spies.slide).not.toHaveBeenCalled();

    // Transition 0 -> 2 slides
    serverState = makeState(2, "Populated");
    await vi.advanceTimersByTimeAsync(500);
    expect(emptyView.hidden).toBe(true);
    expect(revealRoot.hidden).toBe(false);
    expect(btnOverview.disabled).toBe(false);
    expect(spies.slide).toHaveBeenLastCalledWith(0, 0, 0);

    // Move to s1 (index 0), then reorder slides to [s2, s1] -> preserves s1 at index 1
    emit("slidechanged", { indexh: 0 });
    spies.getIndices.mockReturnValue({ h: 0, v: 0, f: 0 });
    serverState = {
      ...makeState(3, "Reordered"),
      slides: [
        {
          id: "s2",
          template: "bullet-list",
          sectionId: "sec-2",
          sectionTitle: "Section 2",
        },
        {
          id: "s1",
          template: "title-hero",
          sectionId: "sec-1",
          sectionTitle: "Section 1",
        },
      ],
    };
    await vi.advanceTimersByTimeAsync(500);
    expect(spies.slide).toHaveBeenLastCalledWith(1, 0, 0);

    // Delete current slide s1 -> falls back to Math.min(1, 0) === 0
    spies.getIndices.mockReturnValue({ h: 1, v: 0, f: 0 });
    serverState = {
      ...makeState(4, "Deleted Current"),
      slides: [
        {
          id: "s2",
          template: "bullet-list",
          sectionId: "sec-2",
          sectionTitle: "Section 2",
        },
      ],
    };
    await vi.advanceTimersByTimeAsync(500);
    expect(spies.slide).toHaveBeenLastCalledWith(0, 0, 0);

    // Transition N -> 0 slides returns to empty outline view without calling slide()
    const callsBeforeEmpty = spies.slide.mock.calls.length;
    serverState = makeOutlineState(5, 2);
    await vi.advanceTimersByTimeAsync(500);
    expect(document.getElementById("empty-deck-view")?.hidden).toBe(false);
    expect(document.getElementById("reveal-root")?.hidden).toBe(true);
    expect(document.getElementById("hud-section")?.textContent).toBe(
      "2 sections",
    );
    expect(spies.slide).toHaveBeenCalledTimes(callsBeforeEmpty);

    mounted.destroy();
  });

  it("polls lightweight getDeckRevision without re-fetching getDeckState when unchanged, and uses streaming download for export", async () => {
    let serverState = makeState(0, "Streaming Deck");
    const download = vi.fn();
    const request = vi.fn((method: string) => {
      if (method === "getDeckRevision") {
        return Promise.resolve({ revision: serverState.revision });
      }
      if (method === "getDeckState") {
        return Promise.resolve(serverState);
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const { api } = createMockReveal(true);
    const mounted = await mountSlidesApp(document, window, {
      connect: () => Promise.resolve({ request, download, close: vi.fn() }),
      createReveal: () => api,
      pollIntervalMs: 400,
    });

    expect(
      request.mock.calls.filter(([method]) => method === "getDeckState"),
    ).toHaveLength(1);

    // Unchanged revision only calls getDeckRevision, never getDeckState
    await vi.advanceTimersByTimeAsync(400);
    await vi.advanceTimersByTimeAsync(400);
    expect(
      request.mock.calls.filter(([method]) => method === "getDeckRevision"),
    ).toHaveLength(2);
    expect(
      request.mock.calls.filter(([method]) => method === "getDeckState"),
    ).toHaveLength(1);

    // Export HTML uses host streaming download without calling exportHtml RPC
    document.getElementById("btn-export")!.click();
    await vi.waitFor(() => {
      expect(download).toHaveBeenCalledWith("/resources/export.html");
    });
    expect(
      request.mock.calls.filter(([method]) => method === "exportHtml"),
    ).toHaveLength(0);

    // Revision change triggers exactly one getDeckState refresh
    serverState = makeState(1, "Streaming Deck Updated");
    await vi.advanceTimersByTimeAsync(400);
    expect(
      request.mock.calls.filter(([method]) => method === "getDeckState"),
    ).toHaveLength(2);
    expect(document.getElementById("hud-title")?.textContent).toBe(
      "Streaming Deck Updated",
    );

    mounted.destroy();
  });
});

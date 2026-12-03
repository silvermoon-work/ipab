import { connectWebApp } from "@ipab/web-app/browser";
import Reveal, { type RevealApi, type RevealConfig } from "reveal.js";
import Notes from "reveal.js/plugin/notes";
import "reveal.js/reveal.css";
import "./style.css";

export interface FrontendRevealConfig {
  readonly transition?:
    "none" | "fade" | "slide" | "convex" | "concave" | "zoom";
  readonly controls?: boolean;
  readonly progress?: boolean;
  readonly slideNumber?: boolean;
  readonly center?: boolean;
  readonly width?: number;
  readonly height?: number;
}

export interface FrontendOutlineSlide {
  readonly id: string;
  readonly template: string;
  readonly plan?: string;
  readonly globalIndex: number;
}

export interface FrontendOutlineSection {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly plan?: string;
  readonly slides: readonly FrontendOutlineSlide[];
}

export interface FrontendDeckState {
  readonly title: string;
  readonly description?: string;
  readonly plan?: string;
  readonly revision: number;
  readonly reveal: FrontendRevealConfig;
  readonly themeCss: string;
  readonly templateStyles: readonly {
    readonly templateId: string;
    readonly css: string;
  }[];
  readonly sectionsHtml: string;
  readonly slides: readonly {
    readonly id: string;
    readonly template: string;
    readonly sectionId: string;
    readonly sectionTitle: string;
    readonly notes?: string;
  }[];
  readonly sections: readonly FrontendOutlineSection[];
}

export interface FrontendWebConnection {
  request(method: string, input: unknown): Promise<unknown>;
  download?(resourcePath: string): void;
  close(): void;
}

export interface MountSlidesOptions {
  readonly connect?: () => Promise<FrontendWebConnection>;
  readonly createReveal?: (element: HTMLElement) => RevealApi;
  readonly pollIntervalMs?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseDeckState(value: unknown): FrontendDeckState {
  if (!isObject(value)) throw new Error("Invalid deck state response");
  if (
    typeof value.title !== "string" ||
    typeof value.revision !== "number" ||
    typeof value.themeCss !== "string" ||
    typeof value.sectionsHtml !== "string" ||
    !Array.isArray(value.templateStyles) ||
    !Array.isArray(value.slides) ||
    !Array.isArray(value.sections) ||
    !isObject(value.reveal)
  ) {
    throw new Error("Malformed deck state payload");
  }
  return value as unknown as FrontendDeckState;
}

function parseDeckRevision(value: unknown): number {
  if (!isObject(value) || typeof value.revision !== "number") {
    throw new Error("Invalid deck revision response");
  }
  return value.revision;
}

function parseSavedSnapshot(value: unknown): {
  readonly bundleCid: string;
  readonly revision: number;
} {
  if (
    !isObject(value) ||
    typeof value.bundleCid !== "string" ||
    typeof value.revision !== "number"
  ) {
    throw new Error("Invalid snapshot response");
  }
  return { bundleCid: value.bundleCid, revision: value.revision };
}

function parseExportHtml(value: unknown): {
  readonly filename: string;
  readonly html: string;
} {
  if (
    !isObject(value) ||
    typeof value.filename !== "string" ||
    typeof value.html !== "string"
  ) {
    throw new Error("Invalid export HTML response");
  }
  return { filename: value.filename, html: value.html };
}

function upsertStyleElement(document: Document, id: string, css: string): void {
  let style = document.getElementById(id);
  if (!style) {
    style = document.createElement("style");
    style.id = id;
    document.head.append(style);
  }
  style.textContent = css;
}

function toRevealConfig(config: FrontendRevealConfig): RevealConfig {
  return {
    embedded: true,
    hash: false,
    controls: config.controls ?? true,
    progress: config.progress ?? true,
    slideNumber: config.slideNumber ?? true,
    center: config.center ?? false,
    width: config.width ?? 1280,
    height: config.height ?? 720,
    ...(config.transition !== undefined
      ? { transition: config.transition }
      : {}),
  };
}

function resolveActiveSlideIndex(
  reveal: RevealApi,
  slideCount: number,
  fallbackIndex: number,
): number {
  if (slideCount === 0) return -1;
  const indices = reveal.getIndices() as { readonly h?: number } | undefined;
  const raw =
    typeof indices?.h === "number" && Number.isFinite(indices.h)
      ? indices.h
      : fallbackIndex;
  return Math.max(0, Math.min(raw, slideCount - 1));
}

function renderPlanPanelContent(
  document: Document,
  container: HTMLElement,
  state: FrontendDeckState,
  activeSlideIndex: number,
  onNavigate: (globalIndex: number) => void,
): void {
  container.replaceChildren();

  const activeSlide =
    activeSlideIndex >= 0 ? state.slides[activeSlideIndex] : undefined;

  const deckBlock = document.createElement("div");
  const deckLabel = document.createElement("div");
  deckLabel.className = "plan-block-label";
  deckLabel.textContent = "Deck Plan";
  deckBlock.append(deckLabel);

  const deckPlanEl = document.createElement("p");
  if (state.plan !== undefined && state.plan.length > 0) {
    deckPlanEl.className = "plan-text";
    deckPlanEl.textContent = state.plan;
  } else {
    deckPlanEl.className = "plan-empty-hint";
    deckPlanEl.textContent = "No deck-level plan yet.";
  }
  deckBlock.append(deckPlanEl);
  container.append(deckBlock);

  const outlineBlock = document.createElement("div");
  const outlineLabel = document.createElement("div");
  outlineLabel.className = "plan-block-label";
  outlineLabel.textContent = `Sections (${state.sections.length})`;
  outlineBlock.append(outlineLabel);

  if (state.sections.length === 0) {
    const emptyHint = document.createElement("p");
    emptyHint.className = "plan-empty-hint";
    emptyHint.textContent = "No sections yet.";
    outlineBlock.append(emptyHint);
    container.append(outlineBlock);
    return;
  }

  for (const section of state.sections) {
    const sectionCard = document.createElement("div");
    sectionCard.className = "plan-section-item";
    if (activeSlide?.sectionId === section.id) {
      sectionCard.classList.add("is-current");
    }

    const header = document.createElement("div");
    header.className = "plan-section-header";

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "plan-section-trigger";
    trigger.textContent = section.title;
    const firstSlide = section.slides[0];
    if (firstSlide !== undefined) {
      trigger.addEventListener("click", () => {
        onNavigate(firstSlide.globalIndex);
      });
    } else {
      trigger.disabled = true;
    }

    const badge = document.createElement("span");
    badge.className = "hud-badge";
    const slideCount = section.slides.length;
    badge.textContent = `${slideCount} ${slideCount === 1 ? "slide" : "slides"}`;

    header.append(trigger, badge);
    sectionCard.append(header);

    if (section.description !== undefined && section.description.length > 0) {
      const desc = document.createElement("p");
      desc.className = "plan-section-desc";
      desc.textContent = section.description;
      sectionCard.append(desc);
    }

    if (section.plan !== undefined && section.plan.length > 0) {
      const planEl = document.createElement("p");
      planEl.className = "plan-text";
      planEl.textContent = section.plan;
      sectionCard.append(planEl);
    }

    if (section.slides.length > 0) {
      const list = document.createElement("ul");
      list.className = "plan-slide-list";
      for (const slide of section.slides) {
        const li = document.createElement("li");
        li.className = "plan-slide-item";
        if (activeSlide?.id === slide.id) {
          li.classList.add("is-current");
        }

        const slideBtn = document.createElement("button");
        slideBtn.type = "button";
        slideBtn.className = "plan-slide-trigger";
        const idSpan = document.createElement("span");
        idSpan.textContent = slide.id;
        const tplSpan = document.createElement("span");
        tplSpan.className = "hud-badge";
        tplSpan.textContent = slide.template;
        slideBtn.append(idSpan, tplSpan);
        slideBtn.addEventListener("click", () => {
          onNavigate(slide.globalIndex);
        });
        li.append(slideBtn);

        if (slide.plan !== undefined && slide.plan.length > 0) {
          const slidePlan = document.createElement("p");
          slidePlan.className = "plan-slide-plan";
          slidePlan.textContent = slide.plan;
          li.append(slidePlan);
        }

        list.append(li);
      }
      sectionCard.append(list);
    }

    outlineBlock.append(sectionCard);
  }

  container.append(outlineBlock);
}

export async function mountSlidesApp(
  document: Document,
  window: Window,
  options: MountSlidesOptions = {},
): Promise<{ destroy(): void }> {
  const hud = document.getElementById("slides-hud");
  const titleEl = document.getElementById("hud-title");
  const sectionEl = document.getElementById("hud-section");
  const slideCountEl = document.getElementById("hud-slide-count");
  const revisionEl = document.getElementById("hud-revision");
  const statusEl = document.getElementById("hud-status");
  const workspaceEl = document.getElementById("slides-workspace");
  const revealRoot = document.getElementById("reveal-root");
  const slidesContainer = document.getElementById("slides-container");
  const emptyDeckView = document.getElementById("empty-deck-view");
  const emptyDeckTitle = document.getElementById("empty-deck-title");
  const emptyDeckSummary = document.getElementById("empty-deck-summary");
  const btnEmptyOpenPlan = document.getElementById("btn-empty-open-plan");
  const authorNotesBar = document.getElementById("author-notes-bar");
  const authorNotesBody = document.getElementById("author-notes-body");
  const planPanel = document.getElementById("plan-panel");
  const planPanelBody = document.getElementById("plan-panel-body");
  const btnClosePlan = document.getElementById("btn-close-plan");
  const btnOverview = document.getElementById(
    "btn-overview",
  ) as HTMLButtonElement | null;
  const btnAuthorView = document.getElementById(
    "btn-author-view",
  ) as HTMLButtonElement | null;
  const btnExport = document.getElementById("btn-export");
  const btnCheckpoint = document.getElementById("btn-checkpoint");
  const btnFinish = document.getElementById("btn-finish");
  const btnToggleHud = document.getElementById("btn-toggle-hud");
  const btnShowHud = document.getElementById("btn-show-hud");

  if (
    !hud ||
    !titleEl ||
    !sectionEl ||
    !slideCountEl ||
    !revisionEl ||
    !statusEl ||
    !workspaceEl ||
    !revealRoot ||
    !slidesContainer ||
    !emptyDeckView ||
    !emptyDeckTitle ||
    !emptyDeckSummary ||
    !btnEmptyOpenPlan ||
    !authorNotesBar ||
    !authorNotesBody ||
    !planPanel ||
    !planPanelBody ||
    !btnClosePlan ||
    !btnOverview ||
    !btnAuthorView ||
    !btnExport ||
    !btnCheckpoint ||
    !btnFinish ||
    !btnToggleHud ||
    !btnShowHud
  ) {
    throw new Error("Slides HUD elements are missing from index.html");
  }

  const connection = await (options.connect ?? (() => connectWebApp()))();

  let currentState: FrontendDeckState;
  let currentRevision = -1;
  let currentSlideIndex = -1;
  let currentSlideId: string | undefined;
  let stopped = false;
  let busy = false;
  let statusTimer: ReturnType<typeof setTimeout> | undefined;

  const showStatus = (message: string, persist = false) => {
    statusEl.textContent = message;
    statusEl.hidden = false;
    if (statusTimer !== undefined) {
      clearTimeout(statusTimer);
      statusTimer = undefined;
    }
    if (!persist) {
      statusTimer = setTimeout(() => {
        statusEl.hidden = true;
      }, 3500);
    }
  };

  let initialState: FrontendDeckState;
  try {
    initialState = parseDeckState(
      await connection.request("getDeckState", null),
    );
  } catch (error) {
    connection.close();
    throw error;
  }

  const reveal = options.createReveal
    ? options.createReveal(revealRoot)
    : new Reveal(revealRoot, {});

  const navigateToSlide = (globalIndex: number) => {
    if (currentState.slides.length === 0) return;
    const bounded = Math.max(
      0,
      Math.min(globalIndex, currentState.slides.length - 1),
    );
    currentSlideIndex = bounded;
    currentSlideId = currentState.slides[bounded]?.id;
    reveal.slide(bounded, 0, 0);
    refreshSectionContext();
  };

  const refreshSectionContext = () => {
    const slideCount = currentState.slides.length;
    if (slideCount === 0) {
      const secCount = currentState.sections.length;
      sectionEl.textContent = `${secCount} ${secCount === 1 ? "section" : "sections"}`;
      sectionEl.hidden = false;
      currentSlideIndex = -1;
      currentSlideId = undefined;
      authorNotesBody.textContent = "No slides yet.";
      authorNotesBody.classList.add("is-empty");
    } else {
      const bounded = Math.max(0, Math.min(currentSlideIndex, slideCount - 1));
      currentSlideIndex = bounded;
      const activeSlide = currentState.slides[bounded]!;
      currentSlideId = activeSlide.id;
      sectionEl.textContent = activeSlide.sectionTitle;
      sectionEl.hidden = false;
      if (activeSlide.notes !== undefined && activeSlide.notes.length > 0) {
        authorNotesBody.textContent = activeSlide.notes;
        authorNotesBody.classList.remove("is-empty");
      } else {
        authorNotesBody.textContent = "No speaker notes for this slide.";
        authorNotesBody.classList.add("is-empty");
      }
    }
    renderPlanPanelContent(
      document,
      planPanelBody,
      currentState,
      currentSlideIndex,
      navigateToSlide,
    );
  };

  const applyDeckDom = (state: FrontendDeckState, targetSlideIndex: number) => {
    currentState = state;
    document.title = state.title;
    titleEl.textContent = state.title;
    const count = state.slides.length;
    slideCountEl.textContent = `${count} ${count === 1 ? "slide" : "slides"}`;
    revisionEl.textContent = `rev ${state.revision}`;
    upsertStyleElement(document, "ipab-theme-css", state.themeCss);
    const templateCss = state.templateStyles
      .map((item) => item.css)
      .join("\n\n");
    upsertStyleElement(document, "ipab-template-css", templateCss);
    slidesContainer.innerHTML = state.sectionsHtml;
    currentRevision = state.revision;

    const isEmpty = count === 0;
    emptyDeckView.hidden = !isEmpty;
    revealRoot.hidden = isEmpty;
    btnOverview.disabled = isEmpty;
    emptyDeckTitle.textContent = state.title;
    const secCount = state.sections.length;
    emptyDeckSummary.textContent = `Outline mode: ${secCount} ${secCount === 1 ? "section" : "sections"}, 0 slides yet.`;

    currentSlideIndex = isEmpty
      ? -1
      : Math.max(0, Math.min(targetSlideIndex, count - 1));
    refreshSectionContext();
  };

  applyDeckDom(initialState, initialState.slides.length > 0 ? 0 : -1);

  await reveal.initialize({
    ...toRevealConfig(initialState.reveal),
    plugins: [Notes],
  });

  const onSlideChanged = (event: unknown) => {
    if (currentState.slides.length === 0) return;
    const eventH =
      isObject(event) && typeof event.indexh === "number"
        ? event.indexh
        : resolveActiveSlideIndex(
            reveal,
            currentState.slides.length,
            currentSlideIndex,
          );
    currentSlideIndex = Math.max(
      0,
      Math.min(eventH, currentState.slides.length - 1),
    );
    refreshSectionContext();
  };

  const revealEvents = reveal as unknown as {
    on?: (name: string, listener: (event: unknown) => void) => void;
    off?: (name: string, listener: (event: unknown) => void) => void;
  };
  revealEvents.on?.("slidechanged", onSlideChanged);

  const setAuthorView = (enabled: boolean) => {
    const wasEnabled = !planPanel.hidden;
    planPanel.hidden = !enabled;
    authorNotesBar.hidden = !enabled;
    workspaceEl.classList.toggle("author-view", enabled);
    btnAuthorView.setAttribute("aria-pressed", String(enabled));
    btnAuthorView.classList.toggle("is-active", enabled);
    btnAuthorView.textContent = enabled ? "Play View" : "Author View";
    if (enabled !== wasEnabled && currentState.slides.length > 0) {
      reveal.layout();
    }
  };

  const setHudVisible = (visible: boolean) => {
    hud.hidden = !visible;
    btnShowHud.hidden = visible;
    if (!visible) {
      setAuthorView(false);
    }
  };

  btnToggleHud.addEventListener("click", () => {
    setHudVisible(false);
  });
  btnShowHud.addEventListener("click", () => {
    setHudVisible(true);
  });
  btnAuthorView.addEventListener("click", () => {
    setAuthorView(Boolean(planPanel.hidden));
  });
  btnClosePlan.addEventListener("click", () => {
    setAuthorView(false);
  });
  btnEmptyOpenPlan.addEventListener("click", () => {
    setHudVisible(true);
    setAuthorView(true);
  });

  const onKeyDownCapture = (event: KeyboardEvent) => {
    if (event.key === "Escape" && !planPanel.hidden) {
      event.preventDefault();
      event.stopImmediatePropagation();
      setAuthorView(false);
    }
  };
  window.addEventListener("keydown", onKeyDownCapture, true);

  const onKeyDown = (event: KeyboardEvent) => {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (event.key === "h" || event.key === "H") {
      setHudVisible(Boolean(hud.hidden));
    }
  };
  window.addEventListener("keydown", onKeyDown);

  btnOverview.addEventListener("click", () => {
    if (currentState.slides.length === 0) return;
    reveal.toggleOverview();
  });

  const runAction = async (operation: () => Promise<void>) => {
    if (busy || stopped) return;
    busy = true;
    try {
      await operation();
    } catch (error) {
      showStatus(
        error instanceof Error ? error.message : "Action failed",
        true,
      );
    } finally {
      busy = false;
    }
  };

  btnExport.addEventListener("click", () => {
    void runAction(async () => {
      if (typeof connection.download === "function") {
        connection.download("/resources/export.html");
        showStatus("Exporting HTML...");
        return;
      }
      const exported = parseExportHtml(
        await connection.request("exportHtml", null),
      );
      const blob = new Blob([exported.html], {
        type: "text/html;charset=utf-8",
      });
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = exported.filename;
        document.body.append(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(url);
      }
      showStatus(`Exported ${exported.filename}`);
    });
  });

  btnCheckpoint.addEventListener("click", () => {
    void runAction(async () => {
      const saved = parseSavedSnapshot(
        await connection.request("checkpoint", null),
      );
      showStatus(
        `Checkpoint saved (rev ${saved.revision}): ${saved.bundleCid}`,
      );
    });
  });

  btnFinish.addEventListener("click", () => {
    void runAction(async () => {
      const saved = parseSavedSnapshot(
        await connection.request("finish", null),
      );
      showStatus(`Finished (rev ${saved.revision}): ${saved.bundleCid}`, true);
      stopped = true;
      window.clearInterval(pollTimer);
      connection.close();
      for (const button of [btnCheckpoint, btnFinish, btnExport]) {
        (button as HTMLButtonElement).disabled = true;
      }
    });
  });

  const isStopped = () => stopped;

  const pollOnce = async () => {
    if (busy || isStopped()) return;
    try {
      const nextRevision = parseDeckRevision(
        await connection.request("getDeckRevision", null),
      );
      if (isStopped() || nextRevision === currentRevision) return;
      const next = parseDeckState(
        await connection.request("getDeckState", null),
      );
      if (isStopped()) return;
      if (next.revision !== currentRevision) {
        const prevCount = currentState.slides.length;
        const prevIndex =
          prevCount > 0
            ? resolveActiveSlideIndex(reveal, prevCount, currentSlideIndex)
            : 0;
        const prevSlideId = currentSlideId;

        let targetIndex = -1;
        if (next.slides.length > 0) {
          const matchedIndex =
            prevSlideId !== undefined
              ? next.slides.findIndex((slide) => slide.id === prevSlideId)
              : -1;
          targetIndex =
            matchedIndex >= 0
              ? matchedIndex
              : prevCount === 0
                ? 0
                : Math.min(prevIndex, next.slides.length - 1);
        }

        applyDeckDom(next, targetIndex);
        reveal.configure(toRevealConfig(next.reveal));
        reveal.sync();
        if (next.slides.length > 0) {
          reveal.layout();
          reveal.slide(targetIndex, 0, 0);
        }
        showStatus(`Synced to rev ${next.revision}`);
      }
    } catch (error) {
      if (!isStopped()) {
        showStatus(error instanceof Error ? error.message : "Polling failed");
      }
    }
  };

  const pollTimer = window.setInterval(() => {
    void pollOnce();
  }, options.pollIntervalMs ?? 2000);

  const destroy = () => {
    if (stopped) return;
    stopped = true;
    window.clearInterval(pollTimer);
    if (statusTimer !== undefined) {
      clearTimeout(statusTimer);
      statusTimer = undefined;
    }
    window.removeEventListener("keydown", onKeyDownCapture, true);
    window.removeEventListener("keydown", onKeyDown);
    revealEvents.off?.("slidechanged", onSlideChanged);
    try {
      reveal.destroy();
    } catch {
      // Ignore destroy errors during teardown.
    }
    connection.close();
  };

  window.addEventListener("pagehide", destroy, { once: true });

  return { destroy };
}

/* v8 ignore start */
if (document.getElementById("slides-hud")) {
  void mountSlidesApp(document, window).catch((error: unknown) => {
    const status = document.getElementById("hud-status");
    if (status) {
      status.textContent =
        error instanceof Error ? error.message : "Failed to start slides app";
      status.hidden = false;
    }
  });
}
/* v8 ignore stop */

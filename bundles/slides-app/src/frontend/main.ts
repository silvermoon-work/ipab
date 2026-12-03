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

export interface FrontendDeckState {
  readonly title: string;
  readonly description?: string;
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
    readonly html: string;
    readonly notes?: string;
  }[];
}

export interface FrontendWebConnection {
  request(method: string, input: unknown): Promise<unknown>;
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
    !isObject(value.reveal)
  ) {
    throw new Error("Malformed deck state payload");
  }
  return value as unknown as FrontendDeckState;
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
    embedded: false,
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

export async function mountSlidesApp(
  document: Document,
  window: Window,
  options: MountSlidesOptions = {},
): Promise<{ destroy(): void }> {
  const hud = document.getElementById("slides-hud");
  const titleEl = document.getElementById("hud-title");
  const slideCountEl = document.getElementById("hud-slide-count");
  const revisionEl = document.getElementById("hud-revision");
  const statusEl = document.getElementById("hud-status");
  const revealRoot = document.getElementById("reveal-root");
  const slidesContainer = document.getElementById("slides-container");
  const btnOverview = document.getElementById("btn-overview");
  const btnNotes = document.getElementById("btn-notes");
  const btnExport = document.getElementById("btn-export");
  const btnCheckpoint = document.getElementById("btn-checkpoint");
  const btnFinish = document.getElementById("btn-finish");
  const btnToggleHud = document.getElementById("btn-toggle-hud");
  const btnShowHud = document.getElementById("btn-show-hud");

  if (
    !hud ||
    !titleEl ||
    !slideCountEl ||
    !revisionEl ||
    !statusEl ||
    !revealRoot ||
    !slidesContainer ||
    !btnOverview ||
    !btnNotes ||
    !btnExport ||
    !btnCheckpoint ||
    !btnFinish ||
    !btnToggleHud ||
    !btnShowHud
  ) {
    throw new Error("Slides HUD elements are missing from index.html");
  }

  const connection = await (options.connect ?? (() => connectWebApp()))();

  let currentRevision = -1;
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

  const applyDeckDom = (state: FrontendDeckState) => {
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

  applyDeckDom(initialState);

  const reveal = options.createReveal
    ? options.createReveal(revealRoot)
    : new Reveal(revealRoot, {});

  await reveal.initialize({
    ...toRevealConfig(initialState.reveal),
    plugins: [Notes],
  });

  const setHudVisible = (visible: boolean) => {
    hud.hidden = !visible;
    btnShowHud.hidden = visible;
  };

  btnToggleHud.addEventListener("click", () => {
    setHudVisible(false);
  });
  btnShowHud.addEventListener("click", () => {
    setHudVisible(true);
  });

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
    reveal.toggleOverview();
  });

  btnNotes.addEventListener("click", () => {
    const notesPlugin = reveal.getPlugin("notes") as
      { open?: () => void } | undefined;
    if (notesPlugin && typeof notesPlugin.open === "function") {
      notesPlugin.open();
    } else {
      showStatus("Speaker notes plugin is unavailable.");
    }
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
      const next = parseDeckState(
        await connection.request("getDeckState", null),
      );
      if (isStopped()) return;
      if (next.revision !== currentRevision) {
        const indices = reveal.getIndices();
        applyDeckDom(next);
        reveal.configure(toRevealConfig(next.reveal));
        reveal.sync();
        reveal.layout();
        const maxH = Math.max(0, next.slides.length - 1);
        reveal.slide(Math.min(indices.h, maxH), indices.v, indices.f);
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
    window.removeEventListener("keydown", onKeyDown);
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

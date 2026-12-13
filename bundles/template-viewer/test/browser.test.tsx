// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  McpAppHostContext,
  ViewerViewRuntime,
  ViewerViewState,
} from "@ipab/open-sdk/viewer/view";
import {
  canonicalTemplateSchemaCid,
  type TemplateBundleViewData,
} from "../src/shared/model.js";
import { viewer } from "../src/shared/viewer.js";
import {
  mountMcpTemplateView,
  mountTemplateView,
} from "../src/web/mcp-view.js";

let root: Root | undefined;
let disposeView: (() => void) | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  await act(async () => {
    disposeView?.();
    root?.unmount();
    await Promise.resolve();
  });
  disposeView = undefined;
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const fixture: TemplateBundleViewData = {
  mode: "folder",
  sourceLabel: "C:\\templates\\demo",
  cid: null,
  title: "Demo Project Template",
  description: "Interactive Liquid preview",
  entry: "template.yaml",
  schemaCid: canonicalTemplateSchemaCid,
  definition: {
    version: 1,
    root: "project",
    render: { suffix: ".liquid" },
    parameters: {
      name: { type: "string", required: true },
      description: { type: "string", default: "" },
      enabled: { type: "boolean", default: true },
      meta: { type: "json", default: { a: 1 } },
    },
  },
  files: [
    {
      sourcePath: "project/package.json.liquid",
      outputPath: "package.json",
      isLiquid: true,
      encoding: "utf8",
      content:
        '{"name":{{ name | json }},"desc":{{ description | json }},"enabled":{{ enabled }}}',
      sizeBytes: 82,
      truncated: false,
    },
    {
      sourcePath: "project/README.md",
      outputPath: "README.md",
      isLiquid: false,
      encoding: "utf8",
      content: "# Hello\n",
      sizeBytes: 8,
      truncated: false,
    },
    {
      sourcePath: "project/icon.bin",
      outputPath: "icon.bin",
      isLiquid: false,
      encoding: "base64",
      content: "AAEC",
      sizeBytes: 3,
      truncated: false,
    },
  ],
  totalBytes: 93,
  truncatedCount: 0,
};

async function mount(data: unknown = fixture, hydrate = false) {
  document.body.innerHTML = '<div id="ipab-viewer"></div>';
  const container = document.getElementById("ipab-viewer")!;
  const element = createElement(viewer, { data });
  if (hydrate) container.innerHTML = renderToString(element);
  const recover = vi.fn();
  await act(async () => {
    if (hydrate) {
      root = hydrateRoot(container, element, { onRecoverableError: recover });
    } else {
      root = createRoot(container);
      root.render(element);
    }
    await Promise.resolve();
  });
  expect(recover).not.toHaveBeenCalled();
}

function findButton(label: string): HTMLButtonElement {
  const match = [...document.querySelectorAll("button")].find(
    (item) => item.textContent.trim() === label,
  );
  if (!match) throw new Error(`Missing button: ${label}`);
  return match;
}

function fakeViewerRuntime(
  initialModel: TemplateBundleViewData,
  initialHostContext: McpAppHostContext = {},
) {
  let state: ViewerViewState<TemplateBundleViewData> = {
    model: initialModel,
    meta: {
      status: "open",
      bundle: {
        cid: initialModel.cid ?? "bafytemplate",
        typeCid: initialModel.schemaCid,
        title: initialModel.title,
      },
    },
  };
  let hostContext: McpAppHostContext = { ...initialHostContext };
  const stateListeners = new Set<
    (next: ViewerViewState<TemplateBundleViewData>) => void
  >();
  const hostListeners = new Set<(next: McpAppHostContext) => void>();

  const runtime: ViewerViewRuntime<TemplateBundleViewData> = {
    get current() {
      return state;
    },
    get hostContext() {
      return hostContext;
    },
    subscribe(listener) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    subscribeHostContext(listener) {
      hostListeners.add(listener);
      return () => {
        hostListeners.delete(listener);
      };
    },
    scheduleModelContext: vi.fn().mockResolvedValue(undefined),
    query: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };

  return {
    runtime,
    emitState(nextModel: unknown) {
      state = {
        ...state,
        model: nextModel as TemplateBundleViewData,
      };
      for (const listener of [...stateListeners]) {
        listener(state);
      }
    },
    emitHostContext(next: McpAppHostContext) {
      hostContext = { ...hostContext, ...next };
      for (const listener of [...hostListeners]) {
        listener(hostContext);
      }
    },
  };
}

describe("TemplateViewer browser UI", { tags: ["unit"] }, () => {
  it.each(["light", "dark"] as const)(
    "applies the %s host palette and updates computed theme styles",
    async (initialTheme) => {
      const stylesheet = document.createElement("style");
      stylesheet.textContent = readFileSync("src/web/style.css", "utf8");
      document.head.append(stylesheet);
      try {
        const container = document.createElement("div");
        document.body.append(container);
        const harness = fakeViewerRuntime(fixture, { theme: initialTheme });
        await act(async () => {
          disposeView =
            mountTemplateView(container, harness.runtime) || undefined;
          await Promise.resolve();
        });

        const shell = container.querySelector(".mcp-template-shell")!;
        const palettes = {
          light: {
            background: "#f6f7f9",
            surface: "#ffffff",
            text: "#161b22",
          },
          dark: {
            background: "#0d1117",
            surface: "#161b22",
            text: "#e6edf3",
          },
        };
        for (const theme of [
          initialTheme,
          initialTheme === "light" ? "dark" : "light",
          initialTheme,
        ] as const) {
          act(() => {
            harness.emitHostContext({ theme });
          });
          const style = getComputedStyle(shell);
          // jsdom resolves custom properties but not var() in color values.
          expect({
            background: style.getPropertyValue("--tv-bg"),
            surface: style.getPropertyValue("--tv-surface"),
            text: style.getPropertyValue("--tv-text"),
          }).toEqual(palettes[theme]);
          expect(style.colorScheme).toBe(theme);
        }
      } finally {
        stylesheet.remove();
      }
    },
  );

  it("mounts via ViewerViewMount and reacts to state and hostContext updates", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const harness = fakeViewerRuntime(fixture, { theme: "light" });

    await act(async () => {
      disposeView = mountTemplateView(container, harness.runtime) || undefined;
      await Promise.resolve();
    });
    expect(container.querySelector(".tv-title")?.textContent).toBe(
      fixture.title,
    );
    expect(
      container.querySelector("[data-theme]")?.getAttribute("data-theme"),
    ).toBe("light");

    act(() => {
      harness.emitState({});
      harness.emitHostContext({ theme: "" });
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Invalid template viewer payload.",
    );
    expect(
      container.querySelector("[data-theme]")?.getAttribute("data-theme"),
    ).toBe("light");

    act(() => {
      harness.emitState({ ...fixture, title: "Updated template" });
      harness.emitHostContext({ theme: "dark" });
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector(".tv-title")?.textContent).toBe(
      "Updated template",
    );
    expect(
      container.querySelector("[data-theme]")?.getAttribute("data-theme"),
    ).toBe("dark");
  });

  it("handles invalid initial model and boots via bootViewerView handshake", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const invalidHarness = fakeViewerRuntime({} as TemplateBundleViewData);
    await act(async () => {
      disposeView =
        mountTemplateView(container, invalidHarness.runtime) || undefined;
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "Invalid template viewer payload.",
    );
    await act(async () => {
      disposeView?.();
      disposeView = undefined;
      await Promise.resolve();
    });

    // Full bootViewerView protocol handshake with fake host window
    const listeners = new Set<(event: MessageEvent) => void>();
    const posted: Array<Record<string, unknown>> = [];
    const parentTarget = {
      postMessage(message: unknown) {
        const rpc = message as Record<string, unknown>;
        posted.push(rpc);
        if (rpc["method"] === "ui/initialize") {
          queueMicrotask(() => {
            dispatch({
              jsonrpc: "2.0",
              id: rpc["id"],
              result: {
                protocolVersion: "2026-01-26",
                hostContext: { theme: "dark" },
              },
            });
          });
        } else if (rpc["method"] === "tools/call") {
          queueMicrotask(() => {
            dispatch({
              jsonrpc: "2.0",
              id: rpc["id"],
              result: {
                content: [],
                structuredContent: {
                  model: fixture,
                  meta: {
                    status: "open",
                    bundle: {
                      cid: "bafytemplate",
                      typeCid: canonicalTemplateSchemaCid,
                      title: fixture.title,
                    },
                  },
                },
              },
            });
          });
        }
      },
    };
    function dispatch(data: unknown) {
      const event = { data, source: parentTarget } as unknown as MessageEvent;
      for (const listener of [...listeners]) listener(event);
    }
    const fakeWindow = {
      parent: parentTarget,
      addEventListener(
        _type: "message",
        listener: (event: MessageEvent) => void,
      ) {
        listeners.add(listener);
      },
      removeEventListener(
        _type: "message",
        listener: (event: MessageEvent) => void,
      ) {
        listeners.delete(listener);
      },
    };

    await act(async () => {
      const handle = await mountMcpTemplateView(container, {
        window: fakeWindow,
        document,
      });
      disposeView = () => {
        handle.dispose();
      };
      await Promise.resolve();
    });
    expect(posted.some((m) => m["method"] === "ui/initialize")).toBe(true);
    expect(container.querySelector(".tv-title")?.textContent).toBe(
      fixture.title,
    );
    expect(
      container.querySelector("[data-theme]")?.getAttribute("data-theme"),
    ).toBe("dark");
  });

  it("hydrates SSR output cleanly and live-renders parameter changes", async () => {
    await mount(fixture, true);
    expect(document.querySelector(".tv-title")?.textContent).toBe(
      "Demo Project Template",
    );
    expect(document.querySelector(".tv-code")?.textContent).toContain(
      '"name":"my-project"',
    );

    const nameInput = document.getElementById("param-name") as HTMLInputElement;
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      );
      descriptor?.set?.call(nameInput, "alpha-app");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      nameInput.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector(".tv-code")?.textContent).toContain(
      '"name":"alpha-app"',
    );
    expect(document.querySelector(".tv-command")?.textContent).toContain(
      "'alpha-app'",
    );

    // Switch view modes: Source and Split
    await act(async () => {
      findButton("Source").click();
      await Promise.resolve();
    });
    expect(document.querySelector(".tv-code")?.textContent).toContain(
      "{{ name | json }}",
    );

    await act(async () => {
      findButton("Split").click();
      await Promise.resolve();
    });
    expect(document.querySelectorAll(".tv-split-col")).toHaveLength(2);

    // Switch to POSIX shell and copy command
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    await act(async () => {
      findButton("POSIX").click();
      findButton("Copy command").click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(
      expect.stringContaining("ipab template render"),
    );

    // Trigger ZIP and single-file download
    const createObjectURL = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock");
    const revokeObjectURL = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    await act(async () => {
      findButton("Download ZIP").click();
      findButton("Download").click();
      await Promise.resolve();
    });
    expect(createObjectURL).toHaveBeenCalledTimes(2);
    expect(anchorClick).toHaveBeenCalledTimes(2);
    revokeObjectURL.mockRestore();

    // Switch file selection to binary file and trigger binary download
    const binaryButton = [...document.querySelectorAll(".tv-file-item")].find(
      (item) => item.textContent.includes("icon.bin"),
    ) as HTMLButtonElement;
    await act(async () => {
      binaryButton.click();
      await Promise.resolve();
    });
    expect(document.querySelector(".tv-empty")?.textContent).toContain(
      "Binary file",
    );
    await act(async () => {
      findButton("Download").click();
      await Promise.resolve();
    });
    expect(createObjectURL).toHaveBeenCalledTimes(3);
  });

  it("shows validation errors when a required parameter is cleared and handles invalid payloads", async () => {
    await mount(fixture, false);
    const nameInput = document.getElementById("param-name") as HTMLInputElement;
    await act(async () => {
      const descriptor = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      );
      descriptor?.set?.call(nameInput, "");
      nameInput.dispatchEvent(new Event("input", { bubbles: true }));
      nameInput.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector(".tv-error-text")?.textContent).toMatch(
      /required/,
    );
    expect(findButton("Download ZIP").disabled).toBe(true);

    // Reset restores valid defaults
    await act(async () => {
      findButton("Reset").click();
      await Promise.resolve();
    });
    expect(findButton("Download ZIP").disabled).toBe(false);

    // Invalid payload guard
    await mount({ invalid: true }, false);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Invalid template viewer payload.",
    );
  });

  it("handles boolean/json/dir inputs, copy fallbacks, render errors, truncated files and folder reload", async () => {
    const complexFixture: TemplateBundleViewData = {
      ...fixture,
      truncatedCount: 1,
      files: [
        ...fixture.files,
        {
          sourcePath: "project/broken.txt.liquid",
          outputPath: "broken.txt",
          isLiquid: true,
          encoding: "utf8",
          content: "{{ missingVar }}",
          sizeBytes: 16,
          truncated: false,
        },
        {
          sourcePath: "project/big.txt",
          outputPath: "big.txt",
          isLiquid: false,
          encoding: "utf8",
          content: "",
          sizeBytes: 900_000,
          truncated: true,
        },
      ],
    };
    await mount(complexFixture, false);

    // Truncated banner is shown
    expect(document.querySelector(".tv-banner-warn")?.textContent).toContain(
      "1 file(s) exceeded",
    );

    // Edit boolean select, json textarea, and targetDir input
    const enabledSelect = document.getElementById(
      "param-enabled",
    ) as HTMLSelectElement;
    const metaTextarea = document.getElementById(
      "param-meta",
    ) as HTMLTextAreaElement;
    const dirInput = document.getElementById(
      "tv-target-dir",
    ) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )!.set!.call(enabledSelect, "false");
      enabledSelect.dispatchEvent(new Event("change", { bubbles: true }));

      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      )!.set!.call(metaTextarea, '{"a":2}');
      metaTextarea.dispatchEvent(new Event("input", { bubbles: true }));
      metaTextarea.dispatchEvent(new Event("change", { bubbles: true }));

      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(dirInput, "./out");
      dirInput.dispatchEvent(new Event("input", { bubbles: true }));
      dirInput.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector(".tv-command")?.textContent).toContain(
      "'./out'",
    );

    // Clipboard unavailable fallback for Copy command and Copy file
    Object.defineProperty(navigator, "clipboard", {
      value: undefined,
      configurable: true,
    });
    await act(async () => {
      findButton("Copy command").click();
      findButton("Copy").click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("Clipboard blocked");

    // Select broken liquid file and check Rendered & Split error states
    const brokenBtn = [...document.querySelectorAll(".tv-file-item")].find(
      (item) => item.textContent.includes("broken.txt"),
    ) as HTMLButtonElement;
    await act(async () => {
      brokenBtn.click();
      await Promise.resolve();
    });
    expect(document.querySelector(".tv-render-error")?.textContent).toMatch(
      /missingVar/,
    );
    await act(async () => {
      findButton("Split").click();
      await Promise.resolve();
    });
    expect(document.querySelector(".tv-render-error")?.textContent).toMatch(
      /missingVar/,
    );
    await act(async () => {
      findButton("Rendered").click();
      await Promise.resolve();
    });

    // Select truncated file
    const bigBtn = [...document.querySelectorAll(".tv-file-item")].find(
      (item) => item.textContent.includes("big.txt"),
    ) as HTMLButtonElement;
    await act(async () => {
      bigBtn.click();
      await Promise.resolve();
    });
    expect(document.querySelector(".tv-empty")?.textContent).toContain(
      "omitted from inline preview",
    );

    // Switch back to PowerShell
    await act(async () => {
      findButton("POSIX").click();
      findButton("PowerShell").click();
      await Promise.resolve();
    });
  });

  it("handles clipboard rejection, CID mode, empty files and non-Error startup", async () => {
    await mount(fixture, false);
    // Clipboard rejection fallback and successful copy file
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    await act(async () => {
      findButton("Copy command").click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("Clipboard blocked");

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
      configurable: true,
    });
    await act(async () => {
      findButton("Source").click();
      findButton("Copy").click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("File content copied");

    // Control char in description triggers CLI command error display
    const descInput = document.getElementById(
      "param-description",
    ) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set?.call(descInput, "bad\u0007bell");
      descInput.dispatchEvent(new Event("input", { bubbles: true }));
      descInput.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain("control characters");

    // CID mode + optional parameter without default + MiB size formatting + empty files
    const cidFixture: TemplateBundleViewData = {
      ...fixture,
      mode: "cid",
      cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      description: "",
      totalBytes: 2 * 1024 * 1024,
      definition: {
        ...fixture.definition,
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
          optionalNum: { type: "number" },
          optionalBool: { type: "boolean" },
        },
      },
      files: [],
    };
    await mount(cidFixture, false);
    expect(document.querySelector(".tv-pill-cid")?.textContent).toBe(
      "Immutable CID",
    );
    expect(document.querySelector(".tv-empty")?.textContent).toContain(
      "No project files found.",
    );
  });

  it("renders nested folders as a collapsible tree and places preview before parameters sidebar", async () => {
    const nestedFixture: TemplateBundleViewData = {
      ...fixture,
      files: [
        {
          sourcePath: "project/package.json.liquid",
          outputPath: "package.json",
          isLiquid: true,
          encoding: "utf8",
          content: '{"name":{{ name | json }}}',
          sizeBytes: 26,
          truncated: false,
        },
        {
          sourcePath: "project/src/app/index.ts",
          outputPath: "src/app/index.ts",
          isLiquid: false,
          encoding: "utf8",
          content: "export const ok = true;\n",
          sizeBytes: 24,
          truncated: false,
        },
        {
          sourcePath: "project/src/broken.ts.liquid",
          outputPath: "src/broken.ts",
          isLiquid: true,
          encoding: "utf8",
          content: "{{ missingVar }}",
          sizeBytes: 16,
          truncated: false,
        },
        {
          sourcePath: "project/scripts/prepare.mjs",
          outputPath: "scripts/prepare.mjs",
          isLiquid: false,
          encoding: "utf8",
          content: "console.log('hi');\n",
          sizeBytes: 19,
          truncated: false,
        },
      ],
    };

    await mount(nestedFixture, true);

    // Workspace (project preview) is on the left, parameters/CLI sidebar on the right
    const layoutChildren = [
      ...(document.querySelector(".tv-layout")?.children ?? []),
    ];
    expect(layoutChildren[0]?.classList.contains("tv-workspace")).toBe(true);
    expect(layoutChildren[1]?.classList.contains("tv-sidebar")).toBe(true);

    // Directories appear before root files in alphabetical order
    const topLevelLabels = [
      ...document.querySelectorAll(
        ".tv-file-list > li > button .tv-dir-name, .tv-file-list > li > button .tv-file-path",
      ),
    ].map((node) => node.textContent);
    expect(topLevelLabels).toEqual(["scripts/", "src/", "package.json"]);

    // Nested directory and files are visible by default
    expect(
      [...document.querySelectorAll(".tv-file-item")].map((b) =>
        b.getAttribute("title"),
      ),
    ).toEqual([
      "scripts/prepare.mjs",
      "src/app/index.ts",
      "src/broken.ts",
      "package.json",
    ]);

    // Collapsing src/ hides its children and surfaces its descendant error indicator
    const srcButton = [...document.querySelectorAll(".tv-dir-item")].find(
      (b) => b.getAttribute("title") === "src",
    ) as HTMLButtonElement;
    expect(srcButton.getAttribute("aria-expanded")).toBe("true");
    expect(srcButton.classList.contains("has-error")).toBe(false);

    await act(async () => {
      srcButton.click();
      await Promise.resolve();
    });
    expect(srcButton.getAttribute("aria-expanded")).toBe("false");
    expect(srcButton.classList.contains("has-error")).toBe(true);
    expect(
      [...document.querySelectorAll(".tv-file-item")].map((b) =>
        b.getAttribute("title"),
      ),
    ).toEqual(["scripts/prepare.mjs", "package.json"]);

    // Expanding src/ restores nested children
    await act(async () => {
      srcButton.click();
      await Promise.resolve();
    });
    expect(srcButton.getAttribute("aria-expanded")).toBe("true");
    expect(
      [...document.querySelectorAll(".tv-file-item")].map((b) =>
        b.getAttribute("title"),
      ),
    ).toContain("src/app/index.ts");
  });

  it("renders startup errors when bootViewerView rejects", async () => {
    const container = document.createElement("div");
    document.body.append(container);

    await expect(
      mountMcpTemplateView(container, {
        boot: () => Promise.reject(new Error("boom")),
      }),
    ).rejects.toThrow("boom");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("boom");

    await expect(
      mountMcpTemplateView(container, {
        boot: () =>
          new Promise((_resolve, reject) => {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
            reject("non-error");
          }),
      }),
    ).rejects.toBe("non-error");
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Template viewer startup failed.",
    );
  });
});

// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  IDENTIFIER_PREFIX,
  type RenderPreviewResult,
  type TemplateViewData,
} from "../src/shared/model.js";
import { TemplateViewer } from "../src/shared/viewer.js";

function makeViewData(
  overrides: Partial<TemplateViewData> = {},
): TemplateViewData {
  const schema = {
    type: "object",
    additionalProperties: false,
    required: ["title", "left", "right"],
    properties: {
      title: { type: "string", minLength: 1 },
      left: { type: "string", minLength: 1 },
      right: { type: "string", minLength: 1 },
    },
  };
  const example = {
    title: "Before vs After",
    left: "Manual decks",
    right: "Open HTML Slides",
  };
  return {
    manifest: {
      version: 1,
      id: "two-column",
      title: "Two Column Comparison",
      description: "Side-by-side layout for comparing two concepts.",
      whenToUse: "Use when comparing alternatives, pros/cons, or before/after.",
      runtime: {
        react: "^19.0.0",
        modules: ["react", "lucide-react"],
      },
      implementation: {
        entry: "template.mjs",
        styles: ["styles.css"],
      },
      schema,
      example,
    },
    exampleHtml:
      '<div class="two-col"><h1>Before vs After</h1><p>Manual decks</p><p>Open HTML Slides</p></div>',
    templateCss: ".two-col { display: grid; gap: 24px; }",
    entrySource:
      "export default function createTemplate({ React }) { return () => null; }",
    lightThemeCss: ":root { --slide-bg: #f8fafc; --slide-fg: #0f172a; }\n",
    darkThemeCss: ":root { --slide-bg: #0f172a; --slide-fg: #f8fafc; }\n",
    formattedSchema: JSON.stringify(schema, null, 2),
    formattedExample: JSON.stringify(example, null, 2),
    ...overrides,
  };
}

function setEditorValue(editor: HTMLTextAreaElement, value: string): void {
  act(() => {
    const descriptor = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value",
    );
    descriptor?.set?.call(editor, value);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("slide template viewer component", { tags: ["unit"] }, () => {
  test("SSR renders metadata, guidance, live preview, schema, example, and source", () => {
    const data = makeViewData();
    const html = renderToString(createElement(TemplateViewer, data), {
      identifierPrefix: IDENTIFIER_PREFIX,
    });

    expect(html).toContain("Two Column Comparison");
    expect(html).toContain("two-column");
    expect(html).toContain("v1");
    expect(html).toContain("^19.0.0");
    expect(html).toContain("react, lucide-react");
    expect(html).toContain("comparing alternatives");
    expect(html).toContain("Before vs After");
    expect(html).toContain(".two-col { display: grid; gap: 24px; }");
    expect(html).toContain("--slide-bg: #f8fafc");
    expect(html).toContain("Valid payload");
    expect(html).toContain("styles.css");
    expect(html).toContain("createTemplate");
  });

  test("SSR handles omitted modules and empty template CSS", () => {
    const base = makeViewData();
    const data = makeViewData({
      manifest: {
        ...base.manifest,
        runtime: { react: "^19.0.0" },
        implementation: { entry: "template.mjs" },
      },
      templateCss: "",
    });
    const html = renderToString(createElement(TemplateViewer, data));
    expect(html).toContain("none");
    expect(html).not.toContain("Styles:");
  });

  test("hydrates SSR markup with zero React hydration mismatches even if object keys are reordered", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const serverData = makeViewData();
    const ssrHtml = renderToString(createElement(TemplateViewer, serverData), {
      identifierPrefix: IDENTIFIER_PREFIX,
    });

    // Simulate key reordering across serialization while preserving pre-formatted strings
    const clientData: TemplateViewData = {
      ...serverData,
      manifest: {
        ...serverData.manifest,
        example: {
          right: "Open HTML Slides",
          left: "Manual decks",
          title: "Before vs After",
        },
        schema: {
          properties: serverData.manifest.schema.properties,
          required: serverData.manifest.schema.required,
          additionalProperties: false,
          type: "object",
        },
      },
    };

    const host = document.createElement("div");
    host.innerHTML = ssrHtml;
    document.body.append(host);

    const onRecoverableError = vi.fn();
    act(() => {
      root = hydrateRoot(host, createElement(TemplateViewer, clientData), {
        identifierPrefix: IDENTIFIER_PREFIX,
        onRecoverableError,
      });
    });

    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(host.querySelector(".ipab-slide-canvas")?.innerHTML).toContain(
      "Before vs After",
    );
  });

  test("dynamically re-renders valid payloads via onRenderPayload, ignores stale responses, and resets cleanly", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();

    const resolvers: Array<(result: RenderPreviewResult) => void> = [];
    const onRenderPayload = vi.fn<
      (payloadText: string) => Promise<RenderPreviewResult>
    >(
      () =>
        new Promise<RenderPreviewResult>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    const data = makeViewData();
    act(() => {
      root!.render(
        <TemplateViewer
          {...data}
          onRenderPayload={onRenderPayload}
          debounceMs={100}
        />,
      );
    });

    const editor = host.querySelector<HTMLTextAreaElement>("#payload-editor")!;

    // First valid edit
    const firstPayload = JSON.stringify(
      { title: "First Edit", left: "L1", right: "R1" },
      null,
      2,
    );
    setEditorValue(editor, firstPayload);
    expect(host.querySelector(".preview-status-rendering")?.textContent).toBe(
      "Rendering…",
    );

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(onRenderPayload).toHaveBeenCalledTimes(1);
    expect(onRenderPayload).toHaveBeenLastCalledWith(firstPayload);

    // Second valid edit before first resolves (tests stale response ignoring)
    const secondPayload = JSON.stringify(
      { title: "Second Edit", left: "L2", right: "R2" },
      null,
      2,
    );
    setEditorValue(editor, secondPayload);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(onRenderPayload).toHaveBeenCalledTimes(2);
    expect(onRenderPayload).toHaveBeenLastCalledWith(secondPayload);

    // Resolve the second (latest) request first, then the stale first request
    await act(async () => {
      resolvers[1]!({
        ok: true,
        html: '<div class="two-col"><h1>Second Edit</h1></div>',
      });
      await Promise.resolve();
    });
    expect(host.querySelector(".ipab-slide-canvas")?.innerHTML).toContain(
      "Second Edit",
    );
    expect(host.querySelector(".preview-status-live")?.textContent).toBe(
      "Custom Payload",
    );

    await act(async () => {
      resolvers[0]!({
        ok: true,
        html: '<div class="two-col"><h1>Stale First Edit</h1></div>',
      });
      await Promise.resolve();
    });
    expect(host.querySelector(".ipab-slide-canvas")?.innerHTML).toContain(
      "Second Edit",
    );
    expect(host.querySelector(".ipab-slide-canvas")?.innerHTML).not.toContain(
      "Stale First Edit",
    );

    // Editing back to exact formattedExample restores exampleHtml without RPC
    setEditorValue(editor, data.formattedExample);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(onRenderPayload).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".ipab-slide-canvas")?.innerHTML).toContain(
      "Before vs After",
    );

    // Server error result displays validation error banner
    const thirdPayload = JSON.stringify(
      { title: "Server Fail", left: "L3", right: "R3" },
      null,
      2,
    );
    setEditorValue(editor, thirdPayload);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    await act(async () => {
      resolvers[2]!({
        ok: false,
        errors: ["Server Ajv validation failed"],
      });
      await Promise.resolve();
    });
    expect(host.querySelector(".preview-error-banner")?.textContent).toContain(
      "Preview paused due to validation error",
    );
    expect(
      host.querySelector(".slide-stage")?.getAttribute("data-invalid"),
    ).toBe("true");
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "Server Ajv validation failed",
    );

    // Reset restores exampleHtml and clears error state
    const resetBtn = host.querySelector<HTMLButtonElement>(".reset-button")!;
    act(() => {
      resetBtn.click();
    });
    expect(host.querySelector(".preview-error-banner")).toBeNull();
    expect(
      host.querySelector(".slide-stage")?.getAttribute("data-invalid"),
    ).toBe("false");
    expect(host.querySelector(".ipab-slide-canvas")?.innerHTML).toContain(
      "Before vs After",
    );
  });

  test("handles rejected onRenderPayload promises and invalid client-side payloads without calling RPC", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();

    const onRenderPayload = vi
      .fn<(_payloadText: string) => Promise<RenderPreviewResult>>()
      .mockRejectedValue(new Error("RPC transport down"));

    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(
        <TemplateViewer
          {...makeViewData()}
          onRenderPayload={onRenderPayload}
          debounceMs={50}
        />,
      );
    });

    const stage = host.querySelector(".slide-stage")!;
    const buttons = host.querySelectorAll<HTMLButtonElement>(
      ".theme-toggle button",
    );
    act(() => {
      buttons[1]!.click();
    });
    expect(stage.getAttribute("data-theme")).toBe("dark");
    act(() => {
      buttons[0]!.click();
    });
    expect(stage.getAttribute("data-theme")).toBe("light");

    const editor = host.querySelector<HTMLTextAreaElement>("#payload-editor")!;

    setEditorValue(editor, "{invalid");
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(onRenderPayload).not.toHaveBeenCalled();
    expect(stage.getAttribute("data-invalid")).toBe("true");
    expect(host.querySelector(".preview-error-banner")).not.toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "Invalid JSON:",
    );

    setEditorValue(editor, JSON.stringify({ title: "Only title" }));
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(onRenderPayload).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      'missing required property "left"',
    );

    setEditorValue(
      editor,
      JSON.stringify({ title: "Valid", left: "A", right: "B" }),
    );
    act(() => {
      vi.advanceTimersByTime(50);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onRenderPayload).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "RPC transport down",
    );
  });
});

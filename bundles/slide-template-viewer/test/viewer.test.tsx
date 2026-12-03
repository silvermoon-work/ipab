// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { TemplateViewData } from "../src/shared/model.js";
import { TemplateViewer, viewer } from "../src/shared/viewer.js";

function makeViewData(
  overrides: Partial<TemplateViewData> = {},
): TemplateViewData {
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
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["title", "left", "right"],
        properties: {
          title: { type: "string", minLength: 1 },
          left: { type: "string", minLength: 1 },
          right: { type: "string", minLength: 1 },
        },
      },
      example: {
        title: "Before vs After",
        left: "Manual decks",
        right: "Open HTML Slides",
      },
    },
    exampleHtml:
      '<div class="two-col"><h1>Before vs After</h1><p>Manual decks</p><p>Open HTML Slides</p></div>',
    templateCss: ".two-col { display: grid; gap: 24px; }",
    entrySource:
      "export default function createTemplate({ React }) { return () => null; }",
    lightThemeCss: ":root { --slide-bg: #f8fafc; --slide-fg: #0f172a; }\n",
    darkThemeCss: ":root { --slide-bg: #0f172a; --slide-fg: #f8fafc; }\n",
    ...overrides,
  };
}

let root: Root | undefined;

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("slide template viewer component", { tags: ["unit"] }, () => {
  test("SSR renders metadata, guidance, live preview, schema, example, and source", () => {
    const data = makeViewData();
    const html = renderToString(createElement(viewer, { data }));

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
    const html = renderToString(createElement(viewer, { data }));
    expect(html).toContain("none");
    expect(html).not.toContain("Styles:");
  });

  test("switches Light/Dark theme and validates candidate JSON payloads interactively", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);

    act(() => {
      root!.render(<TemplateViewer {...makeViewData()} />);
    });

    const stage = host.querySelector(".slide-stage")!;
    const buttons = host.querySelectorAll<HTMLButtonElement>(
      ".theme-toggle button",
    );
    const lightBtn = buttons[0]!;
    const darkBtn = buttons[1]!;

    expect(stage.getAttribute("data-theme")).toBe("light");
    expect(lightBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector("style")?.textContent).toContain("#f8fafc");

    act(() => {
      darkBtn.click();
    });
    expect(stage.getAttribute("data-theme")).toBe("dark");
    expect(darkBtn.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector("style")?.textContent).toContain("#0f172a");

    act(() => {
      lightBtn.click();
    });
    expect(stage.getAttribute("data-theme")).toBe("light");

    const editor = host.querySelector<HTMLTextAreaElement>("#payload-editor")!;
    const setEditorValue = (value: string) => {
      act(() => {
        const descriptor = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        );
        descriptor?.set?.call(editor, value);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };

    setEditorValue("{invalid");
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "Invalid JSON:",
    );

    setEditorValue(JSON.stringify({ title: "Only title" }));
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      'missing required property "left"',
    );

    const resetBtn = host.querySelector<HTMLButtonElement>(".reset-button")!;
    act(() => {
      resetBtn.click();
    });
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      "Valid payload",
    );
  });
});

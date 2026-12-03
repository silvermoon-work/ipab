// @vitest-environment jsdom
import { act, createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { connectWebApp } from "@ipab/web-app/browser";
import { runSlideTemplateViewer } from "../src/server/runtime.js";
import {
  IDENTIFIER_PREFIX,
  type TemplateViewData,
} from "../src/shared/model.js";
import { TemplateViewer } from "../src/shared/viewer.js";

vi.mock("../src/server/runtime.js", () => ({
  runSlideTemplateViewer: vi.fn(),
}));
vi.mock("@ipab/web-app/browser", () => ({
  connectWebApp: vi.fn(),
}));

const argv = process.argv;
const exitCode = process.exitCode;

function makeViewData(): TemplateViewData {
  const schema = {
    type: "object",
    required: ["heading"],
    properties: { heading: { type: "string", minLength: 1 } },
  };
  const example = { heading: "Hello World" };
  return {
    manifest: {
      version: 1,
      id: "hero",
      title: "Hero",
      description: "Hero slide",
      whenToUse: "Opening slide",
      runtime: { react: "^19.0.0" },
      implementation: { entry: "template.mjs" },
      schema,
      example,
    },
    exampleHtml: '<div class="hero"><h1>Hello World</h1></div>',
    templateCss: "",
    entrySource: "export default () => () => null;",
    lightThemeCss: ":root { --slide-bg: #fff; }\n",
    darkThemeCss: ":root { --slide-bg: #000; }\n",
    formattedSchema: JSON.stringify(schema, null, 2),
    formattedExample: JSON.stringify(example, null, 2),
  };
}

afterEach(() => {
  process.argv = argv;
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  document.body.replaceChildren();
});

describe("standard Viewer entry points", { tags: ["unit"] }, () => {
  test.each([["a-cid"], ["--folder", ".\\template", "--no-open"]])(
    "uses standard source mode %j",
    async (...args) => {
      vi.resetModules();
      process.argv = [process.execPath, "app.cjs", ...args];
      vi.stubGlobal("ipab", {});
      await import("../src/server/main.js");
      expect(runSlideTemplateViewer).toHaveBeenCalledWith(
        expect.objectContaining(
          args[0] === "--folder"
            ? { folder: ".\\template" }
            : { source: "a-cid" },
        ),
      );
    },
  );

  test.each([{ args: [] }, { args: ["--folder"] }, { args: ["one", "two"] }])(
    "rejects invalid source arguments %j",
    async ({ args }) => {
      vi.resetModules();
      process.argv = [process.execPath, "app.cjs", ...args];
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      await import("../src/server/main.js");
      await vi.waitFor(() => {
        expect(process.exitCode).toBe(1);
      });
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            "Expected one slide-template Bundle CID or folder, or --folder PATH.",
        }),
      );
      expect(runSlideTemplateViewer).not.toHaveBeenCalled();
    },
  );

  test("surfaces App loading failures", async () => {
    vi.resetModules();
    process.argv = [process.execPath, "app.cjs", "a-cid"];
    vi.stubGlobal("ipab", {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(runSlideTemplateViewer).mockRejectedValue(
      new Error("Missing source"),
    );
    await import("../src/server/main.js");
    await vi.waitFor(() => {
      expect(process.exitCode).toBe(1);
    });
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Missing source" }),
    );
  });

  test("hydrates SSR markup, calls renderPreview RPC on edit, and cleans up on pagehide", async () => {
    vi.resetModules();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const data = makeViewData();
    const ssrHtml = renderToString(createElement(TemplateViewer, data), {
      identifierPrefix: IDENTIFIER_PREFIX,
    });
    document.body.innerHTML = `<div id="ipab-viewer">${ssrHtml}</div><script id="ipab-viewer-state" type="application/json">${JSON.stringify(data)}</script>`;

    const close = vi.fn();
    const request = vi.fn().mockResolvedValue({
      ok: true,
      html: '<div class="hero"><h1>Updated</h1></div>',
    });
    vi.mocked(connectWebApp).mockResolvedValue({
      request,
      download: vi.fn(),
      onEvent: vi.fn(() => () => {}),
      close,
    });

    const mod = await import("../src/web/main.js");
    await vi.waitFor(() => {
      expect(connectWebApp).toHaveBeenCalled();
    });
    // Allow React hydrateRoot to commit and attach event handlers
    await act(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    });

    const editor =
      document.querySelector<HTMLTextAreaElement>("#payload-editor")!;
    const nextPayload = JSON.stringify({ heading: "Updated" }, null, 2);
    act(() => {
      const descriptor = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      );
      descriptor?.set?.call(editor, nextPayload);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledWith("renderPreview", {
        payloadText: nextPayload,
      });
    });
    await vi.waitFor(() => {
      expect(document.querySelector(".ipab-slide-canvas")?.innerHTML).toContain(
        "Updated",
      );
    });

    expect(mod.parseRenderPreviewResult({ ok: true, html: "<div/>" })).toEqual({
      ok: true,
      html: "<div/>",
    });
    expect(
      mod.parseRenderPreviewResult({ ok: false, errors: ["bad"] }),
    ).toEqual({
      ok: false,
      errors: ["bad"],
    });
    expect(() => mod.parseRenderPreviewResult(null)).toThrow(
      "Invalid renderPreview response",
    );
    expect(() => mod.parseRenderPreviewResult({ ok: true })).toThrow(
      "Malformed renderPreview response",
    );

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(close).toHaveBeenCalled();

    // Missing SSR elements rejects cleanly
    document.body.replaceChildren();
    await expect(mod.hydrateTemplateViewer()).rejects.toThrow(
      "Missing SSR viewer or state",
    );

    // Pre-aborted signal closes connection and throws AbortError
    document.body.innerHTML = `<div id="ipab-viewer">${ssrHtml}</div><script id="ipab-viewer-state" type="application/json">${JSON.stringify(data)}</script>`;
    const abortClose = vi.fn();
    const controller = new AbortController();
    controller.abort();
    await expect(
      mod.hydrateTemplateViewer({
        signal: controller.signal,
        connect: () =>
          Promise.resolve({
            request: vi.fn(),
            download: vi.fn(),
            onEvent: vi.fn(() => () => {}),
            close: abortClose,
          }),
      }),
    ).rejects.toThrow();
    expect(abortClose).toHaveBeenCalled();
  });

  test.each([new Error("Hydration failed"), "failed"])(
    "reports browser failure %s",
    async (failure) => {
      vi.resetModules();
      const data = makeViewData();
      document.body.innerHTML = `<div id="ipab-viewer"></div><script id="ipab-viewer-state" type="application/json">${JSON.stringify(data)}</script>`;
      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.mocked(connectWebApp).mockRejectedValue(failure);
      await import("../src/web/main.js");
      await vi.waitFor(() => {
        expect(document.querySelector('[role="alert"]')).not.toBeNull();
      });
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        failure instanceof Error ? failure.message : "Viewer startup failed.",
      );
    },
  );
});

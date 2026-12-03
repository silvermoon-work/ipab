// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hydrateCheckApp } from "../src/web/bridge.js";
import { CheckRunnerContext } from "../src/shared/runner-context.js";
import {
  buildInputFromForm,
  extractSchemaFields,
} from "../src/shared/runner-panel.js";
import { viewer } from "../src/shared/viewer.js";
import type { CheckRunResponse } from "../src/shared/types.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../src/web/bridge.js", () => ({
  hydrateCheckApp: vi.fn(),
}));

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.mocked(hydrateCheckApp).mockReset();
});

describe("Check browser entry", { tags: ["mock"] }, () => {
  it("hydrates the shared Check view without replacing SSR markup", async () => {
    vi.resetModules();
    document.body.innerHTML = "<main>Existing SSR</main>";
    vi.mocked(hydrateCheckApp).mockResolvedValue({ close: vi.fn() });
    await import("../src/web/main.js");
    expect(hydrateCheckApp).toHaveBeenCalledTimes(1);
    expect(document.querySelector("main")!.textContent).toBe("Existing SSR");
  });

  it.each([new Error("Hydration unavailable"), "failed"])(
    "surfaces bootstrap failure %s",
    async (failure) => {
      vi.resetModules();
      const diagnostic = vi
        .spyOn(console, "error")
        .mockImplementation(() => {});
      vi.mocked(hydrateCheckApp).mockRejectedValue(failure);
      await import("../src/web/main.js");
      await vi.waitFor(() => {
        expect(document.querySelector('[role="alert"]')).not.toBeNull();
      });
      expect(diagnostic).toHaveBeenCalledWith(failure);
      expect(document.body.textContent).toBe(
        failure instanceof Error ? failure.message : "Viewer startup failed",
      );
    },
  );
});

describe("Check Web UI runner panel", { tags: ["unit"] }, () => {
  function setupMatchMedia() {
    Object.defineProperty(window, "matchMedia", {
      writable: true,
      value: vi.fn().mockImplementation(() => ({
        matches: false,
        media: "",
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  }

  const executableSpec = {
    name: "Executable Check",
    description: "Check with implementation.",
    implementation: { entry: "impl.mjs" },
    parameter: {
      schema: {
        type: "object",
        required: ["target"],
        properties: {
          target: { type: "string", description: "Target name" },
          strict: { type: "boolean", description: "Strict mode" },
          retries: { type: "integer" },
        },
      },
    },
    checkpoints: [
      {
        id: "validate",
        title: "Validate Target",
        description: "Validate the target.",
        instructions: "Fix the target name to satisfy rule.",
        handler: "checkTarget",
        output: { description: "None." },
        rules: [{ code: "bad-target", description: "Target is invalid." }],
      },
    ],
  };

  it("hides the runner button when implementation is missing or partial", async () => {
    setupMatchMedia();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    const specOnly = {
      ...executableSpec,
      checkpoints: executableSpec.checkpoints.map((cp) => {
        const copy = { ...cp };
        delete (copy as { handler?: unknown }).handler;
        return copy;
      }),
    };
    delete (specOnly as { implementation?: unknown }).implementation;

    await act(async () => {
      root.render(createElement(viewer, { data: specOnly }));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("仅 Spec 定义");
    expect(container.querySelector(".cv-btn-primary")).toBeNull();

    const partial = {
      ...executableSpec,
      checkpoints: [
        ...executableSpec.checkpoints,
        {
          id: "second",
          title: "Second",
          description: "Missing handler.",
          instructions: "Manual only.",
          output: { description: "None." },
          rules: [{ code: "r", description: "d" }],
        },
      ],
    };
    await act(async () => {
      root.render(createElement(viewer, { data: partial }));
      await Promise.resolve();
    });
    expect(container.textContent).toContain("部分实现");
    expect(container.textContent).toContain("1/2 个检查点已绑定 handler");
    expect(container.querySelector(".cv-btn-primary")).toBeNull();

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it("renders form fields, switches to raw JSON, invokes bridge, and displays failure guidance", async () => {
    setupMatchMedia();
    const invoke = vi.fn<(input: unknown) => Promise<CheckRunResponse>>(
      (input) => {
        const rec = input as { target?: string };
        if (rec.target === "good") {
          return Promise.resolve({
            ok: true,
            pass: true,
            checkpoint: "validate",
            passedCheckpoints: ["validate"],
            steps: [{ id: "validate", title: "Validate Target", pass: true }],
          });
        }
        return Promise.resolve({
          ok: true,
          pass: false,
          checkpoint: "validate",
          passedCheckpoints: [],
          problems: [{ code: "bad-target", context: { received: rec.target } }],
          steps: [
            {
              id: "validate",
              title: "Validate Target",
              pass: false,
              problems: [
                { code: "bad-target", context: { received: rec.target } },
              ],
            },
          ],
        });
      },
    );

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        createElement(
          CheckRunnerContext.Provider,
          { value: { invoke } },
          createElement(viewer, { data: executableSpec }),
        ),
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain("可执行实现（impl.mjs）");
    expect(container.textContent).toContain("1/1 个检查点已绑定 handler");
    expect(invoke).not.toHaveBeenCalled();

    const openBtn = container.querySelector(
      "button.cv-btn-primary",
    ) as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
      await Promise.resolve();
    });

    expect(container.querySelector("#cv-field-target")).not.toBeNull();
    expect(container.querySelector("#cv-field-strict")).not.toBeNull();
    expect(container.querySelector("#cv-field-retries")).not.toBeNull();

    // Switch to raw JSON mode and enter failing input.
    const tabs = [...container.querySelectorAll("button.cv-tab")];
    const jsonTab = tabs.find(
      (btn) => btn.textContent === "原始 JSON",
    ) as HTMLButtonElement;
    await act(async () => {
      jsonTab.click();
      await Promise.resolve();
    });

    const textarea = container.querySelector(
      "textarea.cv-json-input",
    ) as HTMLTextAreaElement;
    const setTextareaValue = (text: string) => {
      const descriptor = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      );
      descriptor?.set?.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    };
    await act(async () => {
      setTextareaValue(JSON.stringify({ target: "bad", strict: true }));
      await Promise.resolve();
    });

    const runBtn = container.querySelector(
      ".cv-runner-submit button.cv-btn-primary",
    ) as HTMLButtonElement;
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });

    expect(invoke).toHaveBeenCalledWith({ target: "bad", strict: true });
    expect(container.textContent).toContain("检查未通过");
    expect(container.textContent).toContain("bad-target");
    expect(container.textContent).toContain("Target is invalid.");
    expect(container.textContent).toContain(
      "Fix the target name to satisfy rule.",
    );

    // Now test passing input.
    await act(async () => {
      setTextareaValue(JSON.stringify({ target: "good" }));
      await Promise.resolve();
    });
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("检查通过");

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });

  it("extracts schema fields and builds/validates form input across all types", () => {
    expect(extractSchemaFields({ type: "string" })).toEqual([]);
    expect(extractSchemaFields({ type: "object" })).toEqual([]);

    const fields = extractSchemaFields({
      type: "object",
      required: ["name", "count", "ratio", "flag", "meta", "mode"],
      properties: {
        name: { type: "string", description: "Name" },
        mode: { type: "string", enum: ["fast", "full"] },
        optMode: { type: "string", enum: ["a", "b"] },
        count: { type: "integer" },
        optCount: { type: "integer" },
        ratio: { type: "number" },
        flag: { type: "boolean" },
        optFlag: { type: "boolean" },
        meta: { type: "object" },
        optMeta: { type: "array" },
        weird: "not-an-object",
      },
    });
    expect(fields.map((f) => f.type)).toEqual([
      "string",
      "string",
      "string",
      "integer",
      "integer",
      "number",
      "boolean",
      "boolean",
      "json",
      "json",
      "json",
    ]);

    const built = buildInputFromForm(fields, {
      name: "hello",
      mode: "fast",
      count: "3",
      optCount: "   ",
      ratio: "1.5",
      flag: true,
      meta: '{"a":1}',
      optMeta: "   ",
    });
    expect(built).toEqual({
      name: "hello",
      mode: "fast",
      count: 3,
      ratio: 1.5,
      flag: true,
      meta: { a: 1 },
    });

    // Validation errors
    expect(() =>
      buildInputFromForm([{ name: "n", type: "number", required: true }], {
        n: "   ",
      }),
    ).toThrow(/需要填写数字/);
    expect(() =>
      buildInputFromForm([{ name: "n", type: "number", required: true }], {
        n: "abc",
      }),
    ).toThrow(/不是有效数字/);
    expect(() =>
      buildInputFromForm([{ name: "i", type: "integer", required: true }], {
        i: "1.5",
      }),
    ).toThrow(/必须为整数/);
    expect(() =>
      buildInputFromForm([{ name: "j", type: "json", required: true }], {
        j: "   ",
      }),
    ).toThrow(/需要填写 JSON/);
    expect(() =>
      buildInputFromForm([{ name: "j", type: "json", required: true }], {
        j: "{bad",
      }),
    ).toThrow(/不是合法 JSON/);
  });

  it("handles form controls, JSON/form tab round-trips, bridge errors, and invalid viewer data", async () => {
    setupMatchMedia();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    // Invalid spec data renders CheckBundleViewer without CheckExecutionBar
    await act(async () => {
      root.render(createElement(viewer, { data: { invalid: true } }));
      await Promise.resolve();
    });
    expect(container.querySelector(".cv-exec-bar")).toBeNull();

    const richSpec = {
      ...executableSpec,
      parameter: {
        schema: {
          type: "object",
          required: ["mode", "retries"],
          properties: {
            mode: { type: "string", enum: ["fast", "full"] },
            optMode: { type: "string", enum: ["a", "b"] },
            strict: { type: "boolean" },
            retries: { type: "integer" },
            extra: { type: "object" },
          },
        },
      },
    };

    // Without bridge invoke -> shows error on run
    await act(async () => {
      root.render(createElement(viewer, { data: richSpec }));
      await Promise.resolve();
    });
    await act(async () => {
      (
        container.querySelector("button.cv-btn-primary") as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });
    await act(async () => {
      (
        container.querySelector(
          ".cv-runner-submit button.cv-btn-primary",
        ) as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("当前环境未连接到 Check 执行引擎");

    // Re-render with a bridge that returns ok:false then throws
    let mode = "error-response";
    const invoke = vi.fn<() => Promise<CheckRunResponse>>(() => {
      if (mode === "error-response") {
        return Promise.resolve({ ok: false, error: "engine refused" });
      }
      return Promise.reject(new Error("transport dropped"));
    });
    await act(async () => {
      root.render(
        createElement(
          CheckRunnerContext.Provider,
          { value: { invoke } },
          createElement(viewer, { data: richSpec }),
        ),
      );
      await Promise.resolve();
    });
    await act(async () => {
      (
        container.querySelector("button.cv-btn-primary") as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });

    // Interact with form controls: checkbox, select, number input, json input
    const checkbox = container.querySelector(
      "#cv-field-strict",
    ) as HTMLInputElement;
    const select = container.querySelector(
      "#cv-field-mode",
    ) as HTMLSelectElement;
    const retriesInput = container.querySelector(
      "#cv-field-retries",
    ) as HTMLInputElement;
    const extraInput = container.querySelector(
      "#cv-field-extra",
    ) as HTMLInputElement;

    const setInput = (el: HTMLInputElement, val: string) => {
      const desc = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      );
      desc?.set?.call(el, val);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    };

    await act(async () => {
      checkbox.click();
      select.value = "full";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      setInput(retriesInput, "2");
      setInput(extraInput, '{"k":1}');
      await Promise.resolve();
    });

    // Run in form mode -> engine refused
    const runBtn = container.querySelector(
      ".cv-runner-submit button.cv-btn-primary",
    ) as HTMLButtonElement;
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("engine refused");

    // Run when bridge throws
    mode = "throw";
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("transport dropped");

    // Trigger form validation error on run (invalid JSON in extra)
    await act(async () => {
      setInput(extraInput, "{bad");
      await Promise.resolve();
    });
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("不是合法 JSON");

    // Switch to JSON while form is invalid (hits catch in switchToJson), then enter valid JSON & switch back to form
    const tabs = [...container.querySelectorAll("button.cv-tab")];
    const formTab = tabs.find(
      (btn) => btn.textContent === "表单输入",
    ) as HTMLButtonElement;
    const jsonTab = tabs.find(
      (btn) => btn.textContent === "原始 JSON",
    ) as HTMLButtonElement;

    await act(async () => {
      jsonTab.click();
      await Promise.resolve();
    });
    const textarea = container.querySelector(
      "textarea.cv-json-input",
    ) as HTMLTextAreaElement;
    const setTextarea = (val: string) => {
      const desc = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      );
      desc?.set?.call(textarea, val);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    };

    // Empty JSON error on run
    await act(async () => {
      setTextarea("   ");
      await Promise.resolve();
    });
    await act(async () => {
      runBtn.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("请输入 JSON 参数");

    // Invalid JSON -> switchToForm shows parse warning
    await act(async () => {
      setTextarea("{not-json");
      await Promise.resolve();
    });
    await act(async () => {
      formTab.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("当前原始 JSON 无法解析");

    // Valid JSON -> switchToForm populates all field types
    await act(async () => {
      jsonTab.click();
      await Promise.resolve();
    });
    const textarea2 = container.querySelector(
      "textarea.cv-json-input",
    ) as HTMLTextAreaElement;
    await act(async () => {
      const desc = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      );
      desc?.set?.call(
        textarea2,
        JSON.stringify({
          mode: "fast",
          strict: true,
          retries: 5,
          extra: { ok: true },
        }),
      );
      textarea2.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    await act(async () => {
      formTab.click();
      await Promise.resolve();
    });
    expect(
      (container.querySelector("#cv-field-retries") as HTMLInputElement).value,
    ).toBe("5");

    // Non-properties object schema defaults to raw JSON mode and handles multi-step fail with unknown checkpoint id
    const jsonOnlySpec = {
      ...executableSpec,
      parameter: { schema: { type: "object" } },
    };
    const multiFailInvoke = vi.fn<() => Promise<CheckRunResponse>>(() =>
      Promise.resolve({
        ok: true,
        pass: false,
        checkpoint: "other-cp",
        passedCheckpoints: ["validate"],
        problems: [{ code: "unknown-rule", context: { detail: 1 } }],
        steps: [
          { id: "validate", title: "Validate Target", pass: true },
          {
            id: "other-cp",
            title: "Other",
            pass: false,
            problems: [{ code: "unknown-rule", context: { detail: 1 } }],
          },
        ],
      }),
    );
    await act(async () => {
      root.render(
        createElement(
          CheckRunnerContext.Provider,
          { key: "json-only", value: { invoke: multiFailInvoke } },
          createElement(viewer, { data: jsonOnlySpec }),
        ),
      );
      await Promise.resolve();
    });
    await act(async () => {
      (
        container.querySelector("button.cv-btn-primary") as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });
    expect(container.querySelector("textarea.cv-json-input")).not.toBeNull();
    await act(async () => {
      (
        container.querySelector(
          ".cv-runner-submit button.cv-btn-primary",
        ) as HTMLButtonElement
      ).click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("unknown-rule");
    expect(container.textContent).toContain("通过");
    expect(container.textContent).toContain("未通过");

    await act(async () => {
      root.unmount();
      await Promise.resolve();
    });
  });
});

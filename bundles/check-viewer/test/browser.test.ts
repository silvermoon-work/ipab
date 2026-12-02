// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hydrateCheckApp } from "../src/web/bridge.js";
import { CheckRunnerContext } from "../src/shared/runner-context.js";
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
});

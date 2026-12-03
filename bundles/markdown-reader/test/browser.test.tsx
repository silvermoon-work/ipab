// @vitest-environment jsdom
import { act, createElement, isValidElement } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import type * as ReactDomClient from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectWebApp } from "@ipab/web-app/browser";
import { Reader } from "../src/shared/Reader.js";
import type { LoadPage, ReaderPage } from "../src/shared/model.js";

vi.mock("@ipab/web-app/browser", () => ({ connectWebApp: vi.fn() }));
vi.mock("react-dom/client", async (original) => ({
  ...(await original<typeof ReactDomClient>()),
  hydrateRoot: vi.fn(),
}));

const page: ReaderPage = {
  reference: "first",
  cid: "first",
  targetCid: "first",
  swarm: "",
  title: "First",
  description: "A Bundle",
  entry: "index.md",
  path: "index.md",
  contentType: "text/markdown",
  schemaCid: "type",
  files: ["index.md", "detail.md", "data.json"],
  text: "# First\n\n[Detail](detail.md)\n\n[Section](#first)\n\n[External](https://example.test)",
};
let root: Root | undefined;
const request = vi.fn<Awaited<ReturnType<typeof connectWebApp>>["request"]>();
const close = vi.fn();
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  });
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(connectWebApp).mockResolvedValue({
    request,
    download: vi.fn(),
    close,
    onEvent: vi.fn(),
  });
  vi.mocked(hydrateRoot).mockReturnValue({
    render: vi.fn(),
    unmount: vi.fn(),
  });
});
afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await Promise.resolve();
  });
  root = undefined;
  window.dispatchEvent(new Event("pagehide"));
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function mount(load?: LoadPage, initialPage = page) {
  document.body.innerHTML = '<div id="reader"></div>';
  root = createRoot(document.getElementById("reader")!);
  await act(async () => {
    root!.render(
      createElement(Reader, { initialPage, ...(load ? { load } : {}) }),
    );
    await Promise.resolve();
  });
}
async function click(text: string) {
  const button = [...document.querySelectorAll("button,a")].find(
    (node) => node.textContent === text,
  );
  expect(button).toBeDefined();
  await act(async () => {
    (button as HTMLElement).click();
    await Promise.resolve();
  });
}
async function bootstrap() {
  document.body.innerHTML = `<div id="reader"></div><script id="reader-state" type="application/json">${JSON.stringify(page)}</script>`;
  await import("../src/web/main.js");
  await vi.waitFor(() => {
    expect(hydrateRoot).toHaveBeenCalled();
  });
  const element = vi.mocked(hydrateRoot).mock.calls[0]![1];
  if (!isValidElement<{ load: LoadPage }>(element))
    throw new Error("Expected Reader element");
  return element.props.load;
}

describe("interactive Reader", { tags: ["unit"] }, () => {
  it("navigates files, refreshes, traverses history and scrolls headings without reloading", async () => {
    const load = vi.fn<LoadPage>().mockImplementation((target) =>
      Promise.resolve({
        ...page,
        reference: target.reference,
        path: target.path,
        title: target.path,
        text: "## Detail\n### Three\n#### Four\n##### Five\n###### Six\n\n![Missing]()\n\n# *Nested* heading",
      }),
    );
    const back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    const forward = vi
      .spyOn(window.history, "forward")
      .mockImplementation(() => {});
    await mount(load);
    const heading = document.getElementById("first")!;
    const scroll = vi.fn();
    heading.scrollIntoView = scroll;
    await click("Section");
    expect(scroll).toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    await click("Detail");
    expect(document.querySelector("aside h2")!.textContent).toBe("detail.md");
    expect(document.querySelector("h6")!.id).toBe("six");
    expect(document.querySelector(".image-placeholder")).not.toBeNull();
    expect(document.querySelector("main h1")!.id).toBe("nested-heading");
    await click("Refresh");
    expect(load).toHaveBeenCalledTimes(2);
    await click("Back");
    expect(back).toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: { reader: 0 } }),
      );
      await Promise.resolve();
    });
    await click("Forward");
    expect(forward).toHaveBeenCalled();
    await click("detail.md");
    expect(load.mock.lastCall?.[0].path).toBe("detail.md");
    await act(async () => {
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: { reader: 99 } }),
      );
      await Promise.resolve();
    });
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "unavailable",
    );
    await act(async () => {
      window.dispatchEvent(new PopStateEvent("popstate"));
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: { reader: 1.5 } }),
      );
      await Promise.resolve();
    });
  });

  it("hides failed navigation, validates input and restores valid content", async () => {
    const load = vi
      .fn<LoadPage>()
      .mockRejectedValue(new Error("Missing content"));
    await mount(load);
    await click("External");
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "Only IPAB",
    );
    await click("Detail");
    expect(document.querySelector('[role="alert"]')!.textContent).toBe(
      "Missing content",
    );
    expect(document.querySelector(".layout")!.hasAttribute("hidden")).toBe(
      true,
    );
    const input = document.querySelector("input")!;
    async function submit(value: string) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
      });
      await act(async () => {
        document
          .querySelector("form")!
          .dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
          );
        await Promise.resolve();
      });
    }
    await submit("https://outside.test");
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "Expected",
    );
    load.mockRejectedValueOnce("unknown failure");
    await submit("valid-pin");
    expect(document.querySelector('[role="alert"]')!.textContent).toBe(
      "Navigation failed",
    );
    load.mockResolvedValueOnce({
      ...page,
      path: "",
      contentType: "application/json",
    });
    await submit("another");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector("main")!.textContent).toContain(
      "never executed",
    );
  });

  it("ignores superseded loads, aborts on unmount and reports disconnected navigation", async () => {
    let resolveFirst!: (value: ReaderPage) => void;
    const load = vi
      .fn<LoadPage>()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValue({ ...page, title: "Latest" });
    await mount(load);
    await click("Detail");
    expect(document.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(
        new PopStateEvent("popstate", { state: { reader: 0 } }),
      );
      await Promise.resolve();
    });
    expect(load.mock.calls[0]![1].aborted).toBe(true);
    await act(async () => {
      resolveFirst({ ...page, title: "Stale" });
      await Promise.resolve();
    });
    expect(document.querySelector("aside h2")!.textContent).toBe("Latest");
    const active = load.mock.lastCall![1];
    await act(async () => {
      root!.unmount();
      await Promise.resolve();
    });
    root = undefined;
    expect(active.aborted).toBe(true);
    await mount();
    await click("Detail");
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "not connected",
    );
  });
});

describe("Reader browser transport", { tags: ["mock"] }, () => {
  it("loads bounded chunks, releases snapshots and closes on pagehide", async () => {
    const text = JSON.stringify(page);
    request.mockImplementation((method) =>
      Promise.resolve(
        method === "load"
          ? { ok: true, token: "one", length: text.length }
          : method === "chunk"
            ? text
            : null,
      ),
    );
    const load = await bootstrap();
    expect(
      await load(
        { reference: "pin", path: "", fragment: "" },
        new AbortController().signal,
      ),
    ).toEqual(page);
    expect(request.mock.lastCall?.slice(0, 2)).toEqual(["release", "one"]);
    const diagnostic = new Error("Hydration failure");
    vi.mocked(hydrateRoot).mock.calls[0]![2]!.onRecoverableError!(diagnostic, {
      componentStack: "",
    });
    expect(console.error).toHaveBeenCalledWith(diagnostic);
    window.dispatchEvent(new Event("pagehide"));
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("rejects failed, oversized, incomplete, changed or cancelled snapshots", async () => {
    const load = await bootstrap();
    const target = { reference: "pin", path: "", fragment: "" };
    for (const result of [
      { ok: false, error: "Missing" },
      { ok: true, length: 1024 * 1024 + 1 },
      { ok: "invalid", length: 1 },
    ]) {
      request.mockResolvedValue(result);
      await expect(
        load(target, new AbortController().signal),
      ).rejects.toThrow();
    }
    for (const chunk of ["", "too long"]) {
      request.mockImplementation((method) =>
        Promise.resolve(
          method === "load"
            ? { ok: true, token: "one", length: 1 }
            : method === "chunk"
              ? chunk
              : null,
        ),
      );
      await expect(load(target, new AbortController().signal)).rejects.toThrow(
        chunk ? "length changed" : "incomplete",
      );
      expect(request.mock.lastCall?.[0]).toBe("release");
    }
    const controller = new AbortController();
    controller.abort(new Error("Stopped"));
    await expect(load(target, controller.signal)).rejects.toThrow("Stopped");
    expect(request.mock.lastCall?.[0]).toBe("release");
  });

  it.each([new Error("Disconnected"), "unknown"])(
    "surfaces bootstrap failure %s",
    async (failure) => {
      document.body.innerHTML = `<div id="reader"></div><script id="reader-state" type="application/json">${JSON.stringify(page)}</script>`;
      vi.mocked(connectWebApp).mockRejectedValue(failure);
      await import("../src/web/main.js");
      await vi.waitFor(() => {
        expect(document.querySelector('[role="alert"]')).not.toBeNull();
      });
      expect(document.querySelector('[role="alert"]')!.textContent).toBe(
        failure instanceof Error ? failure.message : "Reader startup failed",
      );
    },
  );
  it("rejects missing bootstrap markup", async () => {
    await import("../src/web/main.js");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="alert"]')!.textContent).toContain(
        "bootstrap is missing",
      );
    });
  });
});

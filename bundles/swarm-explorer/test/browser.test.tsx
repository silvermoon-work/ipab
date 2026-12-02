// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Explorer } from "../src/shared/Explorer.js";
import type { Actions, Snapshot } from "../src/shared/model.js";
import { cid, other, publicationCid, snapshot } from "./data.js";

let root: Root | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(async () => {
    root?.unmount();
    await Promise.resolve();
  });
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
function actions() {
  return {
    inspect: vi.fn<Actions["inspect"]>().mockResolvedValue({
      targetCid: cid,
      cid: other,
      title: "Field report",
      contentType: "application/json",
      schemaCid: cid,
      entry: "report.json",
    }),
    check: vi
      .fn<Actions["check"]>()
      .mockResolvedValue({ stateCid: other, publicationCid, owner: "owner" }),
    view: vi
      .fn<Actions["view"]>()
      .mockResolvedValue({ ...snapshot, cid: other }),
  };
}
async function mount(
  options: { state?: Snapshot; actions?: Actions; hydrate?: boolean } = {},
) {
  document.body.innerHTML = '<div id="explorer"></div>';
  const container = document.getElementById("explorer")!;
  const element = createElement(Explorer, {
    initialSnapshot: options.state ?? snapshot,
    ...(options.actions ? { actions: options.actions } : {}),
  });
  if (options.hydrate) container.innerHTML = renderToString(element);
  const recover = vi.fn();
  await act(async () => {
    if (options.hydrate)
      root = hydrateRoot(container, element, { onRecoverableError: recover });
    else {
      root = createRoot(container);
      root.render(element);
    }
    await Promise.resolve();
  });
  expect(recover).not.toHaveBeenCalled();
}
function button(name: string) {
  const result = [...document.querySelectorAll("button")].find(
    (item) =>
      item.textContent === name || item.getAttribute("aria-label") === name,
  );
  if (!result) throw new Error(`Missing button: ${name}`);
  return result;
}
async function click(name: string) {
  await act(async () => {
    button(name).click();
    await Promise.resolve();
  });
}
async function select(name = "notes/field") {
  const element = [...document.querySelectorAll(".names-list button")].find(
    (item) => item.querySelector(".name-path")?.textContent === name,
  );
  if (!element) throw new Error(`Missing Name: ${name}`);
  await act(async () => {
    (element as HTMLButtonElement).click();
    await Promise.resolve();
  });
}
async function consent() {
  await act(async () => {
    document.querySelector<HTMLInputElement>('[type="checkbox"]')!.click();
    await Promise.resolve();
  });
}
async function search(value: string) {
  const input = document.getElementById("name-search")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
}
describe("read-only Explorer interactions", { tags: ["unit"] }, () => {
  it("hydrates a real names browser and only groups flat Names on exact prefix boundaries", async () => {
    const api = actions();
    await mount({ actions: api, hydrate: true });
    expect(api.check).not.toHaveBeenCalled();
    expect(api.inspect).not.toHaveBeenCalled();
    expect(document.querySelectorAll(".names-list li")).toHaveLength(5);
    await click("Templates1");
    expect(document.querySelectorAll(".names-list li")).toHaveLength(1);
    expect(document.querySelector(".name-path")!.textContent).toBe(
      "ipab/template/web",
    );
    await click("All5");
    await search("NOTES");
    expect(document.querySelectorAll(".names-list li")).toHaveLength(1);
    await search("absent");
    expect(document.querySelector(".empty")!.textContent).toContain(
      "No Names match",
    );
    await search("");
    await select("ipab");
    expect(document.querySelector(".inspector")!.textContent).toContain(other);
    expect(api.inspect).not.toHaveBeenCalled();
  });
  it("lazily inspects an Artifact payload without executing it and clears details on selection", async () => {
    const api = actions();
    await mount({ actions: api });
    await select();
    expect(api.inspect).not.toHaveBeenCalled();
    await click("Inspect selected target");
    expect(api.inspect).toHaveBeenCalledWith(
      "notes/field",
      expect.any(AbortSignal),
    );
    expect(document.querySelector(".inspection-result")!.textContent).toContain(
      "Artifact payload CID",
    );
    expect(document.querySelector(".inspection-result")!.textContent).toContain(
      other,
    );
    expect(document.querySelector(".inspection-result")!.textContent).toContain(
      "No target application was executed",
    );
    await select("ipab");
    expect(document.querySelector(".inspection-result")).toBeNull();
    api.inspect.mockResolvedValue({
      targetCid: other,
      cid: other,
      title: "",
      entry: "entry.json",
      contentType: "application/json",
      schemaCid: cid,
    });
    await click("Inspect selected target");
    expect(document.querySelector(".inspection-result")!.textContent).toContain(
      "Direct Bundle",
    );
    expect(document.querySelector(".inspection-result")!.textContent).toContain(
      "Untitled Bundle",
    );
    api.inspect.mockRejectedValue(new Error("Missing block"));
    await click("Inspect selected target");
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "Missing block",
    );
    expect(document.querySelector(".inspection-result")).toBeNull();
  });
  it("copies complete targets, and offers selection when clipboard access fails", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    await mount({ actions: actions() });
    await select();
    await click("Copy Name target CID");
    expect(writeText).toHaveBeenCalledExactlyOnceWith(cid);
    expect(document.querySelector(".inspector")!.textContent).toContain(
      "Copied",
    );
    writeText.mockRejectedValue(new Error("Denied"));
    await click("Copy Name");
    expect(document.querySelector(".inspector")!.textContent).toContain(
      "Copy unavailable",
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: undefined,
    });
    await click("Copy State CID");
    expect(document.querySelector(".state-section")!.textContent).toContain(
      "Copy unavailable",
    );
  });
  it("requires explicit origin consent and never describes a different CID as older or latest", async () => {
    const api = actions();
    await mount({ actions: api });
    expect(button("Check current State").disabled).toBe(true);
    expect(api.check).not.toHaveBeenCalled();
    await consent();
    await click("Check current State");
    expect(api.check).toHaveBeenCalledTimes(1);
    const result = document.querySelector(".current-result")!;
    expect(result.textContent).toContain("Different from current");
    expect(result.textContent).toContain("does not establish version order");
    expect(result.textContent).toContain("Origin remains unverified");
    expect(result.textContent).not.toContain("latest");
    await click("View current State");
    expect(api.view).toHaveBeenCalledWith(other, expect.any(AbortSignal));
    expect(document.querySelector(".current-result")!.textContent).toContain(
      "Current at last check",
    );
    expect(document.querySelector(".state-section")!.textContent).toContain(
      other,
    );
  });
  it("removes a previous current result on failed check and exposes failures without replacing content", async () => {
    const api = actions();
    await mount({ actions: api });
    await consent();
    await click("Check current State");
    api.view.mockRejectedValue(new Error("Could not read State"));
    await click("View current State");
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "Could not read State",
    );
    expect(document.querySelector(".state-section")!.textContent).toContain(
      cid,
    );
    api.check.mockRejectedValue("unavailable");
    await click("Check current State");
    expect(document.querySelector(".current-result")).toBeNull();
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "The request failed",
    );
    expect(document.body.textContent).toContain("Not checked");
    expect(document.querySelectorAll(".names-list li")).toHaveLength(5);
  });
  it("explains empty/v5/unsupported-host states without offering unavailable checks", async () => {
    await mount({
      state: {
        cid,
        state: {
          v: 5,
          templatePath: "templates",
          registryPath: "apps",
          names: {},
        },
        canInspect: false,
        canCheck: false,
      },
    });
    expect(document.body.textContent).toContain("This State has no Names");
    expect(document.body.textContent).toContain("Origin unavailable");
    expect(document.body.textContent).toContain(
      "Not configured in this v5 State",
    );
    expect(document.querySelector('[type="checkbox"]')).toBeNull();
    await act(async () => {
      root!.unmount();
      await Promise.resolve();
    });
    root = undefined;
    await mount({ state: { ...snapshot, canInspect: false, canCheck: false } });
    await select();
    expect(document.body.textContent).toContain(
      "Target inspection is unavailable",
    );
    expect(button("Inspect selected target").disabled).toBe(true);
    expect(document.body.textContent).toContain("bounded block-read support");
  });
  it("cancels pending inspection when the user changes selection or closes the browser", async () => {
    const api = actions();
    let inspectedSignal: AbortSignal | undefined;
    let resolve:
      ((value: Awaited<ReturnType<Actions["inspect"]>>) => void) | undefined;
    api.inspect.mockImplementation((_name, signal) => {
      inspectedSignal = signal;
      return new Promise((done) => {
        resolve = done;
      });
    });
    await mount({ actions: api });
    await select();
    await click("Inspect selected target");
    expect(document.body.textContent).toContain("Inspecting selected target");
    await select("ipab");
    expect(inspectedSignal!.aborted).toBe(true);
    await act(async () => {
      resolve!({
        cid,
        targetCid: cid,
        title: "Stale",
        contentType: "",
        schemaCid: cid,
        entry: "",
      });
      await Promise.resolve();
    });
    expect(document.querySelector(".inspection-result")).toBeNull();
    await click("Inspect selected target");
    await click("Cancel request");
    expect(inspectedSignal!.aborted).toBe(true);
    expect(button("Inspect selected target").disabled).toBe(false);
    await act(async () => {
      resolve!({
        cid,
        targetCid: cid,
        title: "Cancelled",
        contentType: "",
        schemaCid: cid,
        entry: "",
      });
      await Promise.resolve();
    });
    expect(document.querySelector(".inspection-result")).toBeNull();
    await click("Inspect selected target");
    await act(async () => {
      root!.unmount();
      await Promise.resolve();
    });
    root = undefined;
    expect(inspectedSignal!.aborted).toBe(true);
    await act(async () => {
      resolve!({
        cid,
        targetCid: cid,
        title: "Stale",
        contentType: "",
        schemaCid: cid,
        entry: "",
      });
      await Promise.resolve();
    });
  });
  it("renders v7 UnixFS root wording and handles aborted check/view promises cleanly", async () => {
    const api = actions();
    let resolveCheck:
      ((value: Awaited<ReturnType<Actions["check"]>>) => void) | undefined;
    let rejectCheck: ((reason?: unknown) => void) | undefined;
    api.check.mockImplementationOnce(
      () =>
        new Promise((res, rej) => {
          resolveCheck = res;
          rejectCheck = rej;
        }),
    );
    const v7Snapshot: Snapshot = {
      cid,
      state: {
        v: 7,
        configUrl: snapshot.state.configUrl!,
        templatePath: "ipab/template",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
        names: { "docs/note": cid },
      },
      canInspect: true,
      canCheck: true,
    };
    await mount({ state: v7Snapshot, actions: api });
    expect(document.body.textContent).toContain(
      "Names are UnixFS paths under the v7 Swarm root.",
    );
    await consent();
    await click("Check current State");
    await click("Cancel request");
    await act(async () => {
      rejectCheck!(new Error("Aborted error"));
      await Promise.resolve();
    });
    expect(document.querySelector('[role="alert"]')).toBeNull();

    // Direct v7 check result without publicationCid
    api.check.mockResolvedValueOnce({ stateCid: other, owner: "owner" });
    await click("Check current State");
    const result = document.querySelector(".current-result")!;
    expect(result.textContent).toContain(
      "v7 UnixFS root State was validated directly",
    );
    expect(result.textContent).not.toContain("Publication CID");

    // Aborted view resolution does not update snapshot
    let resolveView:
      ((value: Awaited<ReturnType<Actions["view"]>>) => void) | undefined;
    api.view.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveView = res;
        }),
    );
    await click("View current State");
    await click("Cancel request");
    await act(async () => {
      resolveView!({ ...v7Snapshot, cid: other });
      await Promise.resolve();
    });
    expect(document.querySelector(".state-section")!.textContent).toContain(
      cid,
    );
    expect(resolveCheck).toBeDefined();
  });
});

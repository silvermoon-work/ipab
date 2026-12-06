// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Explorer } from "../src/shared/Explorer.js";
import {
  LOCAL_SWARM_URL,
  type Actions,
  type Snapshot,
} from "../src/shared/model.js";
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
  options: {
    state?: Snapshot;
    actions?: Actions;
    hydrate?: boolean;
    ssrWithoutActions?: boolean;
  } = {},
) {
  document.body.innerHTML = '<div id="explorer"></div>';
  const container = document.getElementById("explorer")!;
  const element = createElement(Explorer, {
    initialSnapshot: options.state ?? snapshot,
    ...(options.actions ? { actions: options.actions } : {}),
  });
  if (options.hydrate)
    container.innerHTML = renderToString(
      options.ssrWithoutActions
        ? createElement(Explorer, {
            initialSnapshot: options.state ?? snapshot,
          })
        : element,
    );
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
  it("browses v7 folders with history, breadcrumbs, hidden files and file details", async () => {
    const state: Snapshot = {
      ...snapshot,
      state: {
        v: 7,
        configUrl: snapshot.state.configUrl!,
        templatePath: "templates",
        registryPath: "apps",
        skillPath: "skills",
        names: {},
      },
      directory: {
        path: "",
        cid,
        entries: [
          { name: "readme.md", cid, kind: "file" },
          { name: "docs", cid: other, kind: "directory" },
          { name: ".bundle.yaml", cid, kind: "file" },
        ],
      },
    };
    const api = {
      ...actions(),
      list: vi.fn<NonNullable<Actions["list"]>>().mockImplementation((path) =>
        Promise.resolve(
          path === ""
            ? state.directory!
            : {
                path,
                cid: other,
                entries: [{ name: "report", cid, kind: "bundle" }],
              },
        ),
      ),
    };
    await mount({
      state,
      actions: api,
      hydrate: true,
      ssrWithoutActions: true,
    });
    expect(api.list).not.toHaveBeenCalled();
    const dialog = document.querySelector<HTMLDialogElement>("dialog")!;
    const showModal = vi.fn(() => {
      dialog.open = true;
    });
    const closeDialog = vi.fn(() => {
      dialog.open = false;
    });
    dialog.showModal = showModal;
    dialog.close = closeDialog;
    expect(dialog.open).toBe(false);
    await click("State and origin");
    expect(showModal).toHaveBeenCalledOnce();
    expect(document.querySelector("dialog")!.textContent).toContain(state.cid);
    expect(api.check).not.toHaveBeenCalled();
    await click("Close");
    expect(closeDialog).toHaveBeenCalledOnce();
    api.check.mockRejectedValueOnce(new Error("Config service unavailable"));
    await click("State and origin");
    await act(async () => {
      dialog.querySelector<HTMLInputElement>(".consent input")!.click();
      await Promise.resolve();
    });
    await click("Check current State");
    expect(dialog.querySelector('[role="alert"]')!.textContent).toContain(
      "Config service unavailable",
    );
    expect(document.querySelector(".reading-surface > [role='alert']")).toBe(
      null,
    );
    await click("Close");
    expect(document.querySelectorAll(".file-list li")).toHaveLength(2);
    expect(document.querySelector(".file-name")!.textContent).toBe("docs");
    await act(async () => {
      document.querySelector<HTMLButtonElement>(".file-row")!.click();
      await Promise.resolve();
    });
    expect(document.querySelector(".inspector")!.textContent).toContain(other);
    expect(api.inspect).not.toHaveBeenCalled();
    await click("Open docs");
    expect(api.list).toHaveBeenLastCalledWith("docs", expect.any(AbortSignal));
    expect(document.querySelector(".breadcrumbs")!.textContent).toContain(
      "/docs",
    );
    expect(document.querySelector(".file-name")!.textContent).toBe("report");
    await click("Back");
    expect(document.querySelector(".file-name")!.textContent).toBe("docs");
    await click("Forward");
    await click("Up one level");
    await act(async () => {
      document
        .querySelector<HTMLInputElement>(
          '.folder-options input[type="checkbox"]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(document.querySelectorAll(".file-list li")).toHaveLength(3);
    await act(async () => {
      [...document.querySelectorAll<HTMLButtonElement>(".file-row")]
        .find(
          (row) => row.querySelector(".file-name")!.textContent === "readme.md",
        )!
        .click();
      await Promise.resolve();
    });
    expect(document.querySelector(".inspector")!.textContent).toContain(
      "readme.md",
    );
    expect(document.querySelector(".inspector")!.textContent).not.toContain(
      "Inspect selected target",
    );
  });
  it("keeps the v7 folder on read errors and ignores cancelled navigation", async () => {
    const state: Snapshot = {
      ...snapshot,
      state: {
        v: 7,
        configUrl: snapshot.state.configUrl!,
        templatePath: "templates",
        registryPath: "apps",
        skillPath: "skills",
        names: {},
      },
      directory: {
        path: "",
        cid,
        entries: [{ name: "docs", cid, kind: "directory" }],
      },
    };
    const list = vi
      .fn<NonNullable<Actions["list"]>>()
      .mockRejectedValue(new Error("Missing block"));
    await mount({ state, actions: { ...actions(), list } });
    await click("Open docs");
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "Missing block",
    );
    expect(document.querySelector(".file-name")!.textContent).toBe("docs");
    let complete!: (directory: NonNullable<Snapshot["directory"]>) => void;
    list.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    );
    await click("Open docs");
    await click("Cancel");
    await act(async () => {
      complete({ path: "docs", cid, entries: [] });
      await Promise.resolve();
    });
    expect(document.querySelector(".file-name")!.textContent).toBe("docs");
    expect(list.mock.calls.at(-1)![1].aborted).toBe(true);
  });
  it("supports keyboard and breadcrumb navigation, local filtering, sorting and Bundle inspection", async () => {
    const state: Snapshot = {
      ...snapshot,
      state: {
        v: 7,
        configUrl: snapshot.state.configUrl!,
        templatePath: "templates",
        registryPath: "apps",
        skillPath: "skills",
        names: {},
      },
      directory: {
        path: "",
        cid,
        entries: [
          { name: "z-folder", cid, kind: "directory" },
          { name: "a-bundle", cid, kind: "bundle" },
          { name: "readme.md", cid, kind: "file" },
        ],
      },
    };
    const list = vi
      .fn<NonNullable<Actions["list"]>>()
      .mockImplementation((path) =>
        Promise.resolve(
          path === ""
            ? state.directory!
            : {
                path,
                cid,
                entries:
                  path === "templates"
                    ? [{ name: ".hidden", cid, kind: "file" }]
                    : path.endsWith("empty")
                      ? []
                      : [{ name: "empty", cid, kind: "directory" }],
              },
        ),
      );
    const api = { ...actions(), list };
    await mount({ state, actions: api });
    const row = () => document.querySelector<HTMLButtonElement>(".file-row")!;
    await act(async () => {
      row().click();
      await Promise.resolve();
    });
    await click("Inspect selected target");
    expect(api.inspect).toHaveBeenLastCalledWith(
      "a-bundle",
      expect.any(AbortSignal),
    );
    await act(async () => {
      row().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(list).toHaveBeenLastCalledWith("a-bundle", expect.any(AbortSignal));
    await act(async () => {
      row().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelector(".empty")!.textContent).toBe(
      "This folder is empty.",
    );
    await click("a-bundle");
    expect(document.querySelector(".breadcrumbs")!.textContent).not.toContain(
      "/empty",
    );
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(".breadcrumbs > button")!
        .click();
      await Promise.resolve();
    });
    await act(async () => {
      const input = document.querySelector<HTMLInputElement>(
        '[aria-label="Search this folder"]',
      )!;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )!.set!.call(input, "README");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await Promise.resolve();
    });
    expect(document.querySelectorAll(".file-list li")).toHaveLength(1);
    await act(async () => {
      row().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      row().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
      row().dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(list).toHaveBeenLastCalledWith("", expect.any(AbortSignal));
    await click("Templates");
    expect(document.querySelector(".empty")!.textContent).toContain(
      "Only hidden files",
    );
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>(".folder-sidebar button")!
        .click();
      await Promise.resolve();
    });
    await act(async () => {
      const select = document.querySelector("select")!;
      select.value = "kind";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(row().textContent).toContain("a-bundle");
    list.mockResolvedValueOnce({ path: "wrong", cid, entries: [] });
    await click("Skills");
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "different directory",
    );
    list.mockRejectedValueOnce("offline");
    await click("Skills");
    expect(document.querySelector('[role="alert"]')!.textContent).toContain(
      "Could not open folder",
    );
  });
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
    await act(async () => {
      root!.unmount();
      await Promise.resolve();
    });
    root = undefined;
    await mount({
      state: {
        ...snapshot,
        state: {
          v: 7,
          configUrl: LOCAL_SWARM_URL,
          templatePath: "templates",
          registryPath: "apps",
          skillPath: "skills",
          names: {},
        },
        directory: { path: "", cid, entries: [] },
        canCheck: false,
      },
    });
    expect(document.querySelector("dialog")!.textContent).toContain(
      "Built-in local Swarm",
    );
    expect(document.querySelector("dialog .consent")).toBeNull();
    expect(document.querySelector("dialog .state-actions")).toBeNull();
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
});

// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Explorer } from "../src/shared/Explorer.js";
import {
  LOCAL_SWARM_URL,
  type Actions,
  type ExplorerFocus,
  type Snapshot,
  record,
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
  vi.useRealTimers();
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
    onFocusChange?: (focus: ExplorerFocus) => void;
    hydrate?: boolean;
    ssrWithoutActions?: boolean;
  } = {},
) {
  document.body.innerHTML = '<div id="explorer"></div>';
  const container = document.getElementById("explorer")!;
  const element = createElement(Explorer, {
    initialSnapshot: options.state ?? snapshot,
    ...(options.actions ? { actions: options.actions } : {}),
    ...(options.onFocusChange ? { onFocusChange: options.onFocusChange } : {}),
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
async function update(callback: () => void) {
  await act(async () => {
    callback();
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
    document.querySelector<HTMLInputElement>("#scope-consent")!.click();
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
describe("explicit Hub and Artifact interactions", { tags: ["mock"] }, () => {
  it("accepts manual sources, reports verification failures and polls only shared local state", async () => {
    vi.useFakeTimers();
    const source = {
      url: "https://manual.example.org",
      owner: "trusted-owner",
    };
    const observed = {
      ...source,
      swarmId: "0123456789abcdef",
      headCid: publicationCid,
      snapshotCid: other,
      fsRootCid: cid,
      seq: 1,
      authorityEpoch: 1,
      checkedAt: "2026-12-08T00:00:00.000Z",
    };
    const hub = vi
      .fn<NonNullable<Actions["hub"]>>()
      .mockResolvedValue(JSON.stringify({ source, observation: observed }));
    const state = vi
      .fn<NonNullable<Actions["state"]>>()
      .mockResolvedValue({ ...snapshot, cid: other });
    await mount({ actions: { ...actions(), hub, state } });
    expect(document.body.textContent).toContain("Same filesystem tree");
    await update(() => {
      for (const [selector, value] of [
        ['input[type="url"]', source.url],
        ["input:not([type])", source.owner],
      ]) {
        const element = document.querySelector(`.hub-panel ${selector}`)!;
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )!.set!.call(element, value);
        element.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    hub.mockResolvedValueOnce(JSON.stringify(source));
    await click("Confirm source without connecting");
    await update(() => {
      document
        .querySelector<HTMLInputElement>('.hub-panel input[type="checkbox"]')!
        .click();
    });
    hub.mockRejectedValueOnce(new Error("Owner mismatch"));
    await click("Check Hub HEAD");
    expect(
      document.querySelector(".hub-panel [role=alert]")!.textContent,
    ).toContain("Owner mismatch");
    await update(() => {
      document
        .querySelector<HTMLInputElement>('.hub-panel input[type="checkbox"]')!
        .click();
    });
    hub.mockRejectedValueOnce("offline");
    await click("Check Hub HEAD");
    expect(
      document.querySelector(".hub-panel [role=alert]")!.textContent,
    ).toContain("Hub operation failed");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(state).toHaveBeenCalledOnce();
    expect(document.querySelector(".state-section")!.textContent).toContain(
      other,
    );
    expect(
      hub.mock.calls.filter(([input]) => record(input).operation === "check"),
    ).toHaveLength(2);
    hub.mockRejectedValueOnce("local bridge unavailable");
    state.mockRejectedValueOnce(new Error("Session ended"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(document.body.textContent).toContain("Hub state request failed");
    expect(document.body.textContent).toContain("Session ended");
  });
  it("discovers locally and consumes separate one-shot check and fetch consent before switching", async () => {
    const source = { url: "https://hub.example.org", owner: "trusted-owner" };
    const observation = {
      ...source,
      swarmId: "0123456789abcdef",
      headCid: publicationCid,
      snapshotCid: cid,
      fsRootCid: other,
      seq: 4,
      authorityEpoch: 2,
      checkedAt: "2026-12-08T00:00:00.000Z",
    };
    let selected = false;
    let checked = false;
    const hub = vi.fn<NonNullable<Actions["hub"]>>(async (input) => {
      await Promise.resolve();
      const { operation } = record(input);
      if (operation === "state")
        return JSON.stringify({
          source: selected ? source : null,
          observation: checked ? observation : null,
        });
      if (operation === "sources") return JSON.stringify([source]);
      if (operation === "select") {
        selected = true;
        return JSON.stringify(source);
      }
      if (operation === "check") {
        checked = true;
        return JSON.stringify(observation);
      }
      if (operation === "fetch")
        return JSON.stringify({ cached: true, switched: false });
      if (operation === "view")
        return JSON.stringify({ ...snapshot, cid: other });
      throw new Error("Unexpected operation");
    });
    await mount({ actions: { ...actions(), hub } });
    await click("Discover local Hub registrations");
    await click(source.url);
    await click("Confirm source without connecting");
    expect(
      hub.mock.calls.some(([input]) => record(input).allowNetwork === true),
    ).toBe(false);
    await update(() => {
      document
        .querySelector<HTMLInputElement>('.hub-panel input[type="checkbox"]')!
        .click();
    });
    await click("Check Hub HEAD");
    expect(document.body.textContent).toContain(observation.headCid);
    expect(document.body.textContent).toContain("Different filesystem tree");
    expect(button("Check Hub HEAD").disabled).toBe(true);
    expect(document.querySelector(".state-section")!.textContent).toContain(
      snapshot.cid,
    );
    await update(() => {
      document
        .querySelectorAll<HTMLInputElement>(
          '.hub-panel input[type="checkbox"]',
        )[1]!
        .click();
    });
    await click("Fetch observed root metadata");
    expect(button("Fetch observed root metadata").disabled).toBe(true);
    expect(document.querySelector(".state-section")!.textContent).toContain(
      snapshot.cid,
    );
    await click("View verified filesystem root");
    expect(document.body.textContent).toContain(
      "Viewing the exact verified root",
    );
    expect(
      hub.mock.calls.filter(([input]) => record(input).operation === "check"),
    ).toHaveLength(1);
    expect(
      hub.mock.calls.filter(([input]) => record(input).operation === "fetch"),
    ).toHaveLength(1);
    expect(hub).toHaveBeenCalledWith(
      { operation: "view", cid: other },
      expect.any(AbortSignal),
    );
  });
  it("exposes local retention independently and fetches payload/previous metadata only with consent", async () => {
    const api = actions();
    api.inspect.mockResolvedValue({
      cid,
      targetCid: cid,
      title: "Versioned note",
      contentType: "application/json",
      schemaCid: cid,
      entry: "entry.json",
      artifact: {
        value: other,
        previous: publicationCid,
        timestamp: "2026-12-08T00:00:00.000Z",
      },
    });
    const hub = vi.fn<NonNullable<Actions["hub"]>>(async (input) => {
      await Promise.resolve();
      const data = record(input);
      if (data.operation === "state")
        return JSON.stringify({ source: null, observation: null });
      if (data.operation === "status")
        return JSON.stringify({
          availability: "partial",
          pins: [],
          holds: [],
          retentionConfirmation: "recorded-only",
        });
      if (data.operation === "previous")
        return JSON.stringify({
          cid: publicationCid,
          targetCid: publicationCid,
          title: "Direct origin",
          contentType: "text/plain",
          schemaCid: cid,
          entry: "note.txt",
        });
      return "{}";
    });
    await mount({ actions: { ...api, hub } });
    await select();
    await click("Inspect selected target");
    expect(document.body.textContent).toContain("Versioned Artifact binding");
    await click("Check local availability and retention records");
    expect(document.body.textContent).toContain("recorded-only");
    expect(document.body.textContent).toContain("not confirmed durable copies");
    await update(() => {
      const select =
        document.querySelector<HTMLSelectElement>("fieldset select")!;
      select.value = publicationCid;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      document
        .querySelector<HTMLInputElement>('fieldset input[type="checkbox"]')!
        .click();
    });
    await click("Fetch selected metadata");
    expect(hub).toHaveBeenCalledWith(
      { operation: "fetch", cid: publicationCid, allowNetwork: true },
      expect.any(AbortSignal),
    );
    await click("Read one previous version locally");
    expect(document.body.textContent).toContain("Direct Bundle target");
    expect(document.body.textContent).toContain("Direct origin");
  });
  it("reports failed local discovery and cancels pending Hub work without changing the displayed root", async () => {
    const hub = vi
      .fn<NonNullable<Actions["hub"]>>()
      .mockResolvedValue(JSON.stringify({ source: null, observation: null }));
    await mount({ actions: { ...actions(), hub } });
    hub.mockResolvedValueOnce("{}");
    await click("Discover local Hub registrations");
    expect(
      document.querySelector(".hub-panel [role=alert]")!.textContent,
    ).toContain("source list");
    hub.mockResolvedValueOnce("[]");
    await click("Discover local Hub registrations");
    expect(document.body.textContent).toContain("No local Hub sources");
    let done!: (value: string) => void;
    hub.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          done = resolve;
        }),
    );
    await click("Discover local Hub registrations");
    const pending = hub.mock.lastCall![1];
    await click("Cancel request");
    expect(pending.aborted).toBe(true);
    await update(() => {
      done("[]");
    });
    expect(document.body.textContent).toContain("displayed root unchanged");
  });
});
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
      dialog.querySelector<HTMLInputElement>("#scope-consent")!.click();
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
    await consent();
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
    expect(document.querySelector("#scope-consent")).toBeNull();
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
    expect(document.querySelector("dialog #scope-consent")).toBeNull();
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

  it("emits v7 focus updates across selection, toggle-deselect, directory navigation, and snapshot switches with zero network calls", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const onFocusChange = vi.fn<(focus: ExplorerFocus) => void>();
    const list = vi.fn<NonNullable<Actions["list"]>>().mockResolvedValue({
      path: "notes",
      cid: other,
      entries: [{ name: "memo.md", cid, kind: "file" }],
    });
    const hub = vi.fn<NonNullable<Actions["hub"]>>();
    const api = { ...actions(), list, hub };
    const v7RootA: Snapshot = {
      cid,
      state: {
        v: 7,
        configUrl: LOCAL_SWARM_URL,
        templatePath: "templates",
        registryPath: "apps",
        skillPath: "skills",
        names: {},
      },
      directory: {
        path: "",
        cid,
        entries: [
          { name: "notes", cid: other, kind: "directory" },
          { name: "plan", cid, kind: "bundle" },
        ],
      },
      canInspect: true,
      canCheck: false,
    };
    const v7RootB: Snapshot = {
      ...v7RootA,
      cid: other,
      directory: {
        path: "",
        cid: other,
        entries: [{ name: "fresh.txt", cid: other, kind: "file" }],
      },
    };
    await mount({ state: v7RootA, actions: api, onFocusChange });
    hub.mockClear();
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/",
      directoryCid: cid,
      selection: null,
    });

    const row = (name: string) => {
      const target = [...document.querySelectorAll(".file-row")].find((item) =>
        item.textContent?.includes(name),
      );
      if (!target) throw new Error(`Missing row: ${name}`);
      return target as HTMLButtonElement;
    };

    await update(() => {
      row("plan").click();
    });
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/",
      directoryCid: cid,
      selection: { path: "plan", name: "plan", kind: "bundle", cid },
    });

    // Clicking the selected row again clears selection.
    await update(() => {
      row("plan").click();
    });
    expect(row("plan").getAttribute("aria-pressed")).toBe("false");
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/",
      directoryCid: cid,
      selection: null,
    });

    // Navigate into subdirectory and select a file.
    await click("Open notes");
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/notes",
      directoryCid: other,
      selection: null,
    });
    await update(() => {
      row("memo.md").click();
    });
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/notes",
      directoryCid: other,
      selection: {
        path: "notes/memo.md",
        name: "memo.md",
        kind: "file",
        cid,
      },
    });

    // Switching root snapshot clears directory and selection immediately with no stale intermediate state.
    onFocusChange.mockClear();
    await act(async () => {
      root!.render(
        createElement(Explorer, {
          initialSnapshot: v7RootB,
          actions: api,
          onFocusChange,
        }),
      );
      await Promise.resolve();
    });
    expect(onFocusChange).toHaveBeenCalled();
    for (const [focus] of onFocusChange.mock.calls) {
      if (focus.rootCid === other) {
        expect(focus.directoryPath).toBe("/");
        expect(focus.directoryCid).toBe(other);
        expect(focus.selection).toBeNull();
      }
    }
    expect(hub).not.toHaveBeenCalled();
    expect(api.check).not.toHaveBeenCalled();
    expect(api.inspect).not.toHaveBeenCalled();
    expect(api.view).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("updates v6 focus on Name select, local Inspect metadata enrichment, and toggle-deselect", async () => {
    const onFocusChange = vi.fn<(focus: ExplorerFocus) => void>();
    const api = actions();
    api.inspect.mockResolvedValue({
      targetCid: cid,
      cid: other,
      title: "Field report",
      contentType: "application/json",
      schemaCid: cid,
      entry: "report.json",
      artifact: {
        value: other,
        timestamp: "2026-12-08T00:00:00.000Z",
      },
    });
    await mount({ actions: api, onFocusChange });
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 6,
      rootCid: cid,
      directoryPath: "/",
      selection: null,
    });
    await select("notes/field");
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 6,
      rootCid: cid,
      directoryPath: "/",
      selection: {
        path: "notes/field",
        name: "field",
        kind: "name",
        cid,
      },
    });
    await click("Inspect selected target");
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 6,
      rootCid: cid,
      directoryPath: "/",
      selection: {
        path: "notes/field",
        name: "field",
        kind: "artifact",
        cid,
        artifactPayloadCid: other,
        bundleTitle: "Field report",
      },
    });
    // Clicking the selected Name again clears selection and inspected metadata.
    await select("notes/field");
    expect(onFocusChange).toHaveBeenLastCalledWith({
      stateVersion: 6,
      rootCid: cid,
      directoryPath: "/",
      selection: null,
    });
  });
});

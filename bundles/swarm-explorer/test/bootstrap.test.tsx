// @vitest-environment jsdom
import { isValidElement } from "react";
import { hydrateRoot } from "react-dom/client";
import type * as ReactDomClient from "react-dom/client";
import { connectWebApp } from "@ipab/web-app-sdk/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { snapshot, cid, other, publicationCid } from "./data.js";
import type { Actions } from "../src/shared/model.js";

vi.mock("@ipab/web-app-sdk/browser", () => ({ connectWebApp: vi.fn() }));
vi.mock("react-dom/client", async (original) => ({
  ...(await original<typeof ReactDomClient>()),
  hydrateRoot: vi.fn(),
}));
const request = vi.fn<Awaited<ReturnType<typeof connectWebApp>>["request"]>();
const close = vi.fn();
const unmount = vi.fn();
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(connectWebApp).mockResolvedValue({
    request,
    download: vi.fn(),
    close,
    onEvent: vi.fn(),
  });
  vi.mocked(hydrateRoot).mockReturnValue({ unmount, render: vi.fn() });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  window.dispatchEvent(new Event("pagehide"));
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function bootstrap() {
  document.body.innerHTML = `<div id="explorer"></div><script id="explorer-state" type="application/json">${JSON.stringify(snapshot)}</script>`;
  await import("../src/web/main.js");
  await vi.waitFor(() => {
    expect(hydrateRoot).toHaveBeenCalled();
  });
  const element = vi.mocked(hydrateRoot).mock.calls[0]![1];
  if (!isValidElement<{ actions: Actions }>(element))
    throw new Error("Missing Explorer");
  return element.props.actions;
}
describe("browser host bridge", { tags: ["mock"] }, () => {
  it("hydrates validated content and forwards explicit read-only actions with cancellation", async () => {
    const actions = await bootstrap();
    const signal = new AbortController().signal;
    request.mockResolvedValueOnce({
      targetCid: cid,
      cid: other,
      title: "Target",
      contentType: "application/json",
      schemaCid: cid,
      entry: "entry.json",
    });
    expect((await actions.inspect("notes/field", signal)).cid).toBe(other);
    expect(request).toHaveBeenLastCalledWith("inspect", "notes/field", {
      signal,
    });
    request.mockResolvedValueOnce({
      stateCid: other,
      publicationCid,
      owner: "owner",
    });
    expect((await actions.check(signal)).stateCid).toBe(other);
    expect(request).toHaveBeenLastCalledWith("check", null, { signal });
    request.mockResolvedValueOnce(JSON.stringify({ ...snapshot, cid: other }));
    expect((await actions.view(other, signal)).cid).toBe(other);
    request.mockResolvedValueOnce({ path: "notes", cid, entries: [] });
    expect(await actions.list!("notes", signal)).toEqual({
      path: "notes",
      cid,
      entries: [],
    });
    expect(request).toHaveBeenLastCalledWith("list", "notes", { signal });
    window.dispatchEvent(new Event("pagehide"));
    expect(unmount).toHaveBeenCalledExactlyOnceWith();
    expect(close).toHaveBeenCalledExactlyOnceWith();
  });
  it("does not hydrate malformed State and exposes startup errors", async () => {
    document.body.innerHTML = '<div id="explorer"></div>';
    await import("../src/web/main.js");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="alert"]')!.textContent).toContain(
        "bootstrap is missing",
      );
    });
    expect(hydrateRoot).not.toHaveBeenCalled();
  });
  it("reports non-Error connection failures without hiding server-rendered content", async () => {
    vi.mocked(connectWebApp).mockRejectedValue("offline");
    document.body.innerHTML = `<div id="explorer">Saved State content</div><script id="explorer-state" type="application/json">${JSON.stringify(snapshot)}</script>`;
    await import("../src/web/main.js");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="alert"]')!.textContent).toBe(
        "Explorer startup failed",
      );
    });
    expect(document.getElementById("explorer")!.textContent).toBe(
      "Saved State content",
    );
  });
});

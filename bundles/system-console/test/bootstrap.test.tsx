// @vitest-environment jsdom
import { hydrateRoot } from "react-dom/client";
import type * as ReactDomClient from "react-dom/client";
import { connectWebApp } from "@ipab/web-app-sdk/browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@ipab/web-app-sdk/browser", () => ({
  connectWebApp: vi.fn(),
}));
vi.mock("react-dom/client", async (orig) => ({
  ...(await orig<typeof ReactDomClient>()),
  hydrateRoot: vi.fn(),
}));

describe("Web Console browser bootstrap (mock)", { tags: ["mock"] }, () => {
  const unmount = vi.fn();
  const close = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(hydrateRoot).mockReturnValue({ unmount, render: vi.fn() });
    vi.mocked(connectWebApp).mockResolvedValue({
      request: vi.fn(() => Promise.resolve({})),
      download: vi.fn(),
      close,
      onEvent: vi.fn(),
    });
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.restoreAllMocks();
  });

  it("hydrates bootstrap state and unmounts cleanly on pagehide", async () => {
    const bootstrap = {
      config: {
        schemaVersion: 1,
        title: "IPAB System Console",
        defaultTab: "overview",
      },
      overview: null,
      error: null,
    };
    document.body.innerHTML = `<div id="console"></div><script id="console-state" type="application/json">${JSON.stringify(bootstrap)}</script>`;
    await import("../src/web/main.js");
    await vi.waitFor(() => {
      expect(hydrateRoot).toHaveBeenCalled();
    });
    window.dispatchEvent(new Event("pagehide"));
    expect(unmount).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("skips hydration safely when bootstrap DOM nodes are absent", async () => {
    document.body.innerHTML = "";
    await import("../src/web/main.js");
    expect(hydrateRoot).not.toHaveBeenCalled();
  });

  it("renders accessible alert when web bridge connection fails", async () => {
    vi.mocked(connectWebApp).mockRejectedValueOnce("raw-bridge-failure");
    document.body.innerHTML =
      '<div id="console"></div><script id="console-state" type="application/json">{}</script>';
    await import("../src/web/main.js");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        "System Console startup failed",
      );
    });
  });

  it("renders Error message when web bridge throws an Error instance", async () => {
    vi.mocked(connectWebApp).mockRejectedValueOnce(new Error("bridge denied"));
    document.body.innerHTML =
      '<div id="console"></div><script id="console-state" type="application/json">{}</script>';
    await import("../src/web/main.js");
    await vi.waitFor(() => {
      expect(document.querySelector('[role="alert"]')?.textContent).toContain(
        "bridge denied",
      );
    });
  });
});

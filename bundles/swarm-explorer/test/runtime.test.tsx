// @vitest-environment jsdom
import { act, createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Explorer } from "../src/shared/Explorer.js";
import { parseSnapshot } from "../src/shared/model.js";
import { explorerFixture } from "./fixture.js";

describe("real content SSR hydration", { tags: ["release-e2e"] }, () => {
  it("hydrates the actual CAR's rendered State and navigates its real Names", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fixture = await explorerFixture();
    let root: ReturnType<typeof hydrateRoot> | undefined;
    try {
      const html = await (
        await fetch(`${fixture.url}/frame/index.html`)
      ).text();
      const page = new DOMParser().parseFromString(html, "text/html");
      const snapshot = parseSnapshot(
        JSON.parse(page.getElementById("explorer-state")!.textContent),
      );
      expect(snapshot.cid).toBe(fixture.state);
      document.body.innerHTML = `<div id="explorer">${page.getElementById("explorer")!.innerHTML}</div>`;
      const recover = vi.fn();
      await act(async () => {
        root = hydrateRoot(
          document.getElementById("explorer")!,
          createElement(Explorer, { initialSnapshot: snapshot }),
          { onRecoverableError: recover },
        );
        await Promise.resolve();
      });
      expect(recover).not.toHaveBeenCalled();
      const select = [
        ...document.querySelectorAll<HTMLButtonElement>(".names-list button"),
      ].find(
        (button) =>
          button.querySelector(".name-path")?.textContent ===
          "notes/field-notes",
      )!;
      await act(async () => {
        select.click();
        await Promise.resolve();
      });
      expect(document.querySelector(".inspector")!.textContent).toContain(
        fixture.target,
      );
      const templates = [
        ...document.querySelectorAll<HTMLButtonElement>("nav button"),
      ].find((button) => button.textContent === "Templates1")!;
      await act(async () => {
        templates.click();
        await Promise.resolve();
      });
      expect(document.querySelectorAll(".names-list li")).toHaveLength(1);
      expect(document.querySelector(".name-path")!.textContent).toBe(
        "ipab/template/web-app",
      );
    } finally {
      await act(async () => {
        root?.unmount();
        await Promise.resolve();
      });
      document.body.replaceChildren();
      vi.unstubAllGlobals();
      await fixture.close();
    }
  }, 45_000);
});

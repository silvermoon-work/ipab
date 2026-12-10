// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { Explorer } from "../src/shared/Explorer.js";
import { parseSnapshot, record } from "../src/shared/model.js";
import { explorerFixture } from "./fixture.js";

describe("real content MCP runtime", { tags: ["release-e2e"] }, () => {
  it("renders the actual CAR's State from show_explorer and navigates its real Names", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const fixture = await explorerFixture();
    let root: Root | undefined;
    try {
      const shown = await fixture.callTool("show_explorer", {});
      const snapshot = parseSnapshot(record(shown.structuredContent).snapshot);
      expect(snapshot.cid).toBe(fixture.state);
      document.body.innerHTML = '<div id="explorer"></div>';
      await act(async () => {
        root = createRoot(document.getElementById("explorer")!);
        root.render(createElement(Explorer, { initialSnapshot: snapshot }));
        await Promise.resolve();
      });
      const select = [
        ...document.querySelectorAll<HTMLButtonElement>(".file-row"),
      ].find(
        (button) => button.querySelector(".file-name")?.textContent === "notes",
      )!;
      await act(async () => {
        select.click();
        await Promise.resolve();
      });
      expect(document.querySelector(".inspector")!.textContent).toContain(
        snapshot.directory!.entries.find((entry) => entry.name === "notes")!
          .cid,
      );
      expect(document.querySelector(".folder-sidebar")!.textContent).toContain(
        "Templates",
      );
      expect(document.querySelectorAll(".file-list li")).toHaveLength(4);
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

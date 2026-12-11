import { describe, expect, it } from "vitest";
import { parseSnapshot, record } from "../src/shared/model.js";
import { explorerFixture } from "./fixture.js";

describe("actual Swarm Explorer CAR", { tags: ["release-e2e"] }, () => {
  it("serves real immutable State content over ipab.mcp using an isolated host and Store", async () => {
    const fixture = await explorerFixture();
    try {
      const hostRes = await fetch(fixture.url);
      expect(hostRes.status).toBe(200);
      const hostHtml = await hostRes.text();
      expect(hostHtml).toContain("sandbox=");

      const resource = await fixture.readResource(
        "ui://ipab-swarm-explorer/viewer",
      );
      const contents = resource.contents as Array<{ text?: string }>;
      const html = contents[0]?.text ?? "";
      expect(html).toContain("Swarm Explorer");
      expect(html).toContain('id="explorer"');
      expect(html).not.toContain('src="https://');

      const shown = await fixture.callTool("show_explorer", {});
      const snapshot = parseSnapshot(record(shown.structuredContent).snapshot);
      expect(snapshot.cid).toBe(fixture.state);
      expect(snapshot.state.v).toBe(7);
      expect(
        snapshot.directory?.entries.some((entry) => entry.name === "README.md"),
      ).toBe(true);
    } finally {
      await fixture.close();
    }
  }, 45_000);
});

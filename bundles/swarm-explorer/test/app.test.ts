import { describe, expect, it } from "vitest";
import { explorerFixture } from "./fixture.js";

describe("actual Swarm Explorer CAR", { tags: ["release-e2e"] }, () => {
  it("serves real immutable State content using an isolated host and Store", async () => {
    const fixture = await explorerFixture();
    try {
      expect((await fetch(fixture.url)).status).toBe(200);
      const response = await fetch(`${fixture.url}/frame/index.html`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("Swarm Explorer");
      expect(html).toContain("notes/field-notes");
      expect(html).toContain(fixture.target);
      expect(html).toContain(fixture.state);
      expect(html).toContain("Origin unverified");
      expect(html).toContain("Not checked");
      expect(html).toContain("explorer-state");
      expect(html).not.toContain('src="https://');
    } finally {
      await fixture.close();
    }
  }, 45_000);
});

import { describe, expect, it } from "vitest";
import { readerFixture } from "./fixture.js";

describe("actual Markdown Reader App CAR", { tags: ["release-e2e"] }, () => {
  it("resolves a content Bundle through the real host and serves actual Markdown SSR", async () => {
    const fixture = await readerFixture();
    try {
      const host = await fetch(fixture.url);
      expect(host.status).toBe(200);
      const response = await fetch(`${fixture.url}/frame/index.html`);
      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("First Bundle");
      expect(html).toContain('href="notes/detail.md"');
      expect(html).toContain(`ipfs://${fixture.other}`);
      expect(html).toContain("<table>");
      expect(html).toContain("reader-state");
    } finally {
      await fixture.close();
    }
  }, 30_000);
});

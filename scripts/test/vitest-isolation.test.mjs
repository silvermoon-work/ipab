import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));

describe("vitest.setup.ts isolation and format-check safety (REG-07)", () => {
  test("writes Prettier-compatible store.json and registers exit + afterAll cleanup", async () => {
    const setupSource = await readFile(
      join(REPO_ROOT, "vitest.setup.ts"),
      "utf8",
    );
    assert.match(
      setupSource,
      /JSON\.stringify\([\s\S]*?null,\s*2,?\s*\)/,
      "vitest.setup.ts must serialize isolated store.json with 2-space indentation",
    );
    assert.match(
      setupSource,
      /\\n`/,
      "vitest.setup.ts must terminate isolated store.json with a trailing newline",
    );
    assert.match(
      setupSource,
      /afterAll\(cleanupIsolationRoot\)/,
      "vitest.setup.ts must clean up isolationRoot in afterAll",
    );
    assert.match(
      setupSource,
      /process\.once\("exit",\s*cleanupIsolationRoot\)/,
      "vitest.setup.ts must clean up isolationRoot on process exit",
    );
  });
});

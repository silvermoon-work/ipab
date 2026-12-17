import { describe, expect, it } from "vitest";
import { builtinContent } from "../src/builtins.js";
import { appSchemaCid } from "../src/app-definition.js";
import { templateSchemaCid } from "../src/template-definition.js";

describe("packaged built-in content", { tags: ["unit"] }, () => {
  it("ships no bundled apps and retains built-in schemas without CAR app scaffolding (ARCH-027)", async () => {
    const builtins = await builtinContent();
    expect(builtins.apps).toHaveLength(0);
    expect(builtins.appCids.size).toBe(0);
    expect(builtins.defaults.size).toBe(0);
    expect(builtins.reservedAppNames.size).toBe(0);
    expect(builtins.blocks.has(appSchemaCid.toString())).toBe(true);
    expect(builtins.blocks.has(templateSchemaCid.toString())).toBe(true);
    expect(builtins.blocks.size).toBe(2);
    // Cached snapshot is reused across calls.
    expect(await builtinContent()).toBe(builtins);
  });
});

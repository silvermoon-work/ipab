import { describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildBundle } from "../src/authoring.js";
import {
  builtinContent,
  loadBuiltinApps,
  resolveReservedBuiltinApp,
} from "../src/builtins.js";
import { appSchema, appSchemaCid } from "../src/app-definition.js";
import { fixture, schemaCar } from "./helpers.js";
import { swarmRootType } from "@ipab/bundle/swarm-state/contract";
import { encodeSchema } from "@ipab/bundle/data";

describe("packaged built-in Apps", { tags: ["unit"] }, () => {
  it("ships no bundled apps and retains built-in schemas without runtime template or Skill pins", async () => {
    const builtins = await builtinContent();
    expect(builtins.apps).toHaveLength(0);
    expect(builtins.reservedAppNames.size).toBe(0);
    expect(resolveReservedBuiltinApp("builtin://console", builtins)).toBeNull();
    expect(builtins.blocks.has(appSchemaCid.toString())).toBe(true);
    expect(
      builtins.apps.some((entry) => /template|skill/.test(entry.name)),
    ).toBe(false);
  });
  it("rejects a missing package and duplicate or unsafe declarations rather than dropping the built-in", async () => {
    const work = await fixture();
    try {
      const appDir = join(work.root, "dup-app");
      await mkdir(join(appDir, "resources"), { recursive: true });
      await writeFile(
        join(appDir, ".bundle.yaml"),
        JSON.stringify({
          title: "Dup App",
          entry: "app.json",
          type: ".bundle-type.yaml",
        }),
      );
      await writeFile(
        join(appDir, ".bundle-type.yaml"),
        JSON.stringify(appSchema),
      );
      await writeFile(
        join(appDir, "app.json"),
        JSON.stringify({
          name: "Dup App",
          version: "0.0.0",
          description: "",
          entry: "resources/app.cjs",
        }),
      );
      await writeFile(join(appDir, "resources", "app.cjs"), "process.exit(0);");
      const carPath = join(work.root, "dup.car");
      await buildBundle(appDir, { output: carPath, replace: true });
      const url = pathToFileURL(carPath);
      await expect(
        loadBuiltinApps([{ name: "../escape", url }]),
      ).rejects.toThrow("Invalid");
      await expect(
        loadBuiltinApps([
          { name: "console", url },
          { name: "console", url },
        ]),
      ).rejects.toThrow("duplicate");
      await expect(
        loadBuiltinApps([
          { name: "missing", url: new URL("./missing.car", import.meta.url) },
        ]),
      ).rejects.toThrow();
    } finally {
      await work.cleanup();
    }
  });
  it("validates built-in App schema, entry, supportedSchemas defaults, and reserved resolution", async () => {
    const work = await fixture();
    const appTypeYaml = JSON.stringify(appSchema);
    const targetSchema = await encodeSchema(swarmRootType);
    const makeCar = async (
      label: string,
      files: Record<string, string | Uint8Array>,
    ): Promise<URL> => {
      const dir = join(work.root, `src-${label}`);
      for (const [rel, body] of Object.entries(files)) {
        const full = join(dir, rel);
        await mkdir(dirname(full), { recursive: true });
        await writeFile(full, body);
      }
      const carPath = join(work.root, `${label}.car`);
      await buildBundle(dir, { output: carPath, replace: true });
      return pathToFileURL(carPath);
    };
    try {
      const nonAppUrl = await makeCar("non-app", {
        ".bundle.yaml": JSON.stringify({
          title: "Not An App",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(swarmRootType),
        "entry.json": JSON.stringify({
          configUrl:
            "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
          appPath: "ipab/apps",
          bindingPath: "ipab/bindings",
          templatePath: "templates",
          skillPath: "skills",
        }),
      });
      await expect(
        loadBuiltinApps([{ name: "bad-schema", url: nonAppUrl }]),
      ).rejects.toThrow("exact Node App Bundle");

      const badEntryUrl = await makeCar("bad-entry", {
        ".bundle.yaml": JSON.stringify({
          title: "Bad Entry",
          entry: "app.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": appTypeYaml,
        "app.json": JSON.stringify({
          name: "bad-entry",
          version: "0.1.0",
          entry: "resources/main.js",
        }),
        "resources/main.js": "console.log('nope');\n",
      });
      await expect(
        loadBuiltinApps([{ name: "bad-entry", url: badEntryUrl }]),
      ).rejects.toThrow("invalid Node entry");

      const badSchemasPathUrl = await makeCar("bad-schemas-path", {
        ".bundle.yaml": JSON.stringify({
          title: "Bad Schemas Path",
          entry: "app.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": appTypeYaml,
        "app.json": JSON.stringify({
          name: "bad-schemas",
          version: "0.1.0",
          entry: "resources/main.cjs",
          supportedSchemas: "resources/main.cjs",
        }),
        "resources/main.cjs": "process.exit(0);\n",
      });
      await expect(
        loadBuiltinApps([{ name: "bad-schemas", url: badSchemasPathUrl }]),
      ).rejects.toThrow("invalid supportedSchemas path");

      const validWithSchemasUrl = await makeCar("valid-schemas", {
        ".bundle.yaml": JSON.stringify({
          title: "Schema Viewer",
          entry: "app.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": appTypeYaml,
        "app.json": JSON.stringify({
          name: "schema-viewer",
          version: "0.1.0",
          entry: "resources/main.cjs",
          supportedSchemas: "resources/schemas.car",
        }),
        "resources/main.cjs": "process.exit(0);\n",
        "resources/schemas.car": schemaCar([targetSchema.cid], [targetSchema]),
      });
      const loaded = await loadBuiltinApps([
        { name: "viewer-a", url: validWithSchemasUrl },
      ]);
      expect(loaded.defaults.get(targetSchema.cid.toString())).toBe(
        loaded.appCids.get("viewer-a"),
      );
      await expect(
        loadBuiltinApps([
          { name: "viewer-a", url: validWithSchemasUrl },
          { name: "viewer-b", url: validWithSchemasUrl },
        ]),
      ).rejects.toThrow("Ambiguous built-in App default");

      expect(resolveReservedBuiltinApp("not-a-builtin", loaded)).toBeNull();
      expect(
        resolveReservedBuiltinApp("builtin://schema/node-app.v1", loaded),
      ).toBeNull();
      expect(
        resolveReservedBuiltinApp("builtin://viewer-a", loaded),
      ).toBeNull();
      expect(() =>
        resolveReservedBuiltinApp("builtin://console", {
          appCids: new Map(),
          reservedAppNames: new Set(["console"]),
        }),
      ).toThrow("missing or corrupted");
    } finally {
      await work.cleanup();
    }
  });
});

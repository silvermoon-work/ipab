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
import { State } from "../src/state.js";
import { app, fixture, importFiles, schemaCar } from "./helpers.js";
import { ExplorerHost } from "../src/explorer-host.js";
import { swarmRootType } from "@ipab/bundle/swarm-state/contract";
import { encodeSchema } from "@ipab/bundle/data";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  encodeUnixfsDirectory,
  listUnixfsDirectoryLinks,
} from "../src/unixfs-tree.js";

describe("packaged built-in Apps", { tags: ["unit"] }, () => {
  it("uses the immutable State Registry before the local default, and never hides a corrupt Registry", async () => {
    const work = await fixture();
    const builtins = await builtinContent();
    const fallbackAppCid = await app(work.store, "process.exit(0);");
    const schema = (await encodeSchema(swarmRootType)).cid.toString();
    const builtinsWithDefault = {
      ...builtins,
      defaults: new Map([[schema, fallbackAppCid]]),
    };
    const state = new State(work.stateDir, builtins.apps);
    const host = new ExplorerHost(state, work.store, builtinsWithDefault, {});
    const signal = new AbortController().signal;
    try {
      const root = await importFiles(work.store, {
        ".bundle.yaml": JSON.stringify({
          title: "State",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(swarmRootType),
        "entry.json": JSON.stringify({
          configUrl:
            "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
          appPath: "ipab/apps",
          bindingPath: "apps",
          templatePath: "templates",
          skillPath: "skills",
        }),
      });
      const app = builtinsWithDefault.defaults.get(schema)!;
      expect(
        await host.handle({ operation: "association", cid: root }, signal),
      ).toEqual({ inputSchema: schema, appCid: app, custom: false });
      const block = await host.handle(
        { operation: "block", cid: root },
        signal,
      );
      expect(block).toBeInstanceOf(Uint8Array);
      const entry = await host.handle(
        { operation: "file", cid: root, path: "entry.json" },
        signal,
      );
      if (!(entry instanceof Uint8Array)) throw new Error("Missing file bytes");
      expect(JSON.parse(new TextDecoder().decode(entry))).toMatchObject({
        appPath: "ipab/apps",
        bindingPath: "apps",
      });
      expect(
        await host.handle({ operation: "status", cid: root }, signal),
      ).toMatchObject({ availability: "complete", pins: [], holds: [] });
      await expect(
        host.handle(
          { operation: "association", cid: root, allowNetwork: true },
          signal,
        ),
      ).rejects.toThrow("local-only");
      const directory = await listUnixfsDirectoryLinks(
        work.store,
        CID.parse(root),
      );
      const links = [...directory].map(([Name, { cid, tsize }]) => ({
        Name,
        Hash: cid,
        ...(tsize === undefined ? {} : { Tsize: tsize }),
      }));
      const missing = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("unavailable resource")),
      );
      const partial = await encodeUnixfsDirectory([
        ...links,
        { Name: "not-cached", Hash: missing, Tsize: 20 },
      ]);
      await work.store.put(partial.cid, partial.bytes);
      expect(
        await host.handle(
          { operation: "status", cid: partial.cid.toString() },
          signal,
        ),
      ).toMatchObject({
        availability: "partial",
        retentionConfirmation: "recorded-only",
      });
      const registry = await encodeUnixfsDirectory([
        { Name: schema, Hash: CID.parse(app), Tsize: 0 },
      ]);
      await work.store.put(registry.cid, registry.bytes);
      const custom = await encodeUnixfsDirectory([
        ...links,
        { Name: "apps", Hash: registry.cid, Tsize: registry.bytes.byteLength },
      ]);
      await work.store.put(custom.cid, custom.bytes);
      expect(
        await host.handle(
          { operation: "association", cid: custom.cid.toString() },
          signal,
        ),
      ).toMatchObject({ appCid: app, custom: true });
      const corrupt = await encodeUnixfsDirectory([
        ...links,
        { Name: "apps", Hash: directory.get("entry.json")!.cid, Tsize: 0 },
      ]);
      await work.store.put(corrupt.cid, corrupt.bytes);
      await expect(
        host.handle(
          { operation: "association", cid: corrupt.cid.toString() },
          signal,
        ),
      ).rejects.toThrow();
    } finally {
      state.close();
      await work.cleanup();
    }
  });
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

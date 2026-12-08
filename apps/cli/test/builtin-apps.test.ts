import { describe, expect, it } from "vitest";
import { builtinContent, loadBuiltinApps } from "../src/builtins.js";
import { appSchemaCid } from "../src/app-definition.js";
import { State } from "../src/state.js";
import { fixture, importFiles } from "./helpers.js";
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
    const state = new State(work.stateDir, builtins.pins);
    const host = new ExplorerHost(state, work.store, builtins, {});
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
          v: 7,
          configUrl:
            "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
          registryPath: "apps",
          templatePath: "templates",
          skillPath: "skills",
        }),
      });
      const schema = (await encodeSchema(swarmRootType)).cid.toString();
      const app = builtins.defaults.get(schema)!;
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
        v: 7,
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
  it("loads the self-contained App and exact type defaults without runtime template or Skill pins", async () => {
    const builtins = await builtinContent();
    const pin = builtins.pins.find(
      (pin) => pin.name === "builtin:app.swarm-explorer",
    )!;
    expect(pin).toMatchObject({
      builtin: true,
      status: "ready",
      metadata: { kind: "bundle", schemaCid: appSchemaCid.toString() },
    });
    expect(builtins.defaults.size).toBe(4);
    expect([...builtins.defaults.values()]).toEqual(
      Array<string>(4).fill(pin.cid),
    );
    expect(builtins.blocks.has(pin.cid)).toBe(true);
    expect(builtins.pins.some((pin) => /template|skill/.test(pin.name))).toBe(
      false,
    );
    const work = await fixture();
    const state = new State(work.stateDir, builtins.pins);
    try {
      expect(state.resolve(pin.name)).toBe(pin.cid);
    } finally {
      state.close();
      await work.cleanup();
    }
  });
  it("rejects a missing package and duplicate or unsafe declarations rather than dropping the built-in", async () => {
    const url = new URL(
      "../dist/builtins/app.swarm-explorer.car",
      import.meta.url,
    );
    await expect(loadBuiltinApps([{ name: "../escape", url }])).rejects.toThrow(
      "Invalid",
    );
    await expect(
      loadBuiltinApps([
        { name: "explorer", url },
        { name: "explorer", url },
      ]),
    ).rejects.toThrow("duplicate");
    await expect(
      loadBuiltinApps([
        { name: "missing", url: new URL("./missing.car", import.meta.url) },
      ]),
    ).rejects.toThrow();
  });
});

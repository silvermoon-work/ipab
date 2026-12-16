import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CarBlockIterator } from "@ipld/car/iterator";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { appSchema } from "../src/app-definition.js";
import {
  buildDiscoveryDeclaration,
  discoveryResourcePath,
} from "../src/app-discovery.js";
import { skillType } from "../src/skill-definition.js";
import {
  buildSupportedSchemas,
  supportedSchemasPath,
} from "../src/supported-schemas.js";
import {
  SwarmDirectoryAggregator,
  type SwarmDirectoryRawSnapshot,
  type SwarmDirectorySource,
} from "../src/swarm-directory.js";

interface MemoryBlockStore {
  readonly blocks: Map<string, Uint8Array>;
  put(cid: CID, bytes: Uint8Array): Promise<void>;
  readonly block: {
    get(cid: string): Promise<Uint8Array>;
  };
  close(): Promise<void>;
}

function createMemoryStore(): MemoryBlockStore {
  const blocks = new Map<string, Uint8Array>();
  return {
    blocks,
    put(cid, bytes) {
      blocks.set(cid.toV1().toString(), bytes);
      return Promise.resolve();
    },
    block: {
      get(cid) {
        const key = CID.parse(cid).toV1().toString();
        const bytes = blocks.get(key);
        return bytes
          ? Promise.resolve(bytes)
          : Promise.reject(new Error(`missing block ${key}`));
      },
    },
    close: () => Promise.resolve(),
  };
}

async function importBundleFiles(
  store: MemoryBlockStore,
  files: Record<string, string | Uint8Array>,
): Promise<string> {
  const treeMap = new Map<string, Uint8Array>();
  for (const [path, value] of Object.entries(files)) {
    treeMap.set(
      path,
      typeof value === "string" ? new TextEncoder().encode(value) : value,
    );
  }
  const encoded = await encodeBundleCar(memoryTree(treeMap));
  try {
    const iter = await CarBlockIterator.fromIterable(
      streamChunks(encoded.stream),
    );
    for await (const block of iter) {
      await store.put(block.cid, block.bytes);
    }
    return encoded.cid.toV1().toString();
  } finally {
    await encoded.close();
  }
}

async function createAppBundle(
  store: MemoryBlockStore,
  options: {
    readonly name: string;
    readonly version?: string;
    readonly description?: string;
    readonly supportedTypes?: readonly BundleType[];
    readonly corruptSupportedSchemas?: boolean;
    readonly discovery?: Parameters<typeof buildDiscoveryDeclaration>[0];
    readonly rawDiscovery?: string;
    readonly author?: { name: string; email?: string };
    readonly license?: string;
    readonly embedCapability?: boolean;
  },
): Promise<string> {
  const files: Record<string, string | Uint8Array> = {
    ".bundle.yaml": JSON.stringify({
      title: options.name,
      description: options.description ?? "",
      entry: "app.json",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": JSON.stringify(appSchema),
    "resources/app.cjs": "module.exports = {};",
  };

  let hasSupportedSchemas = false;
  if (options.corruptSupportedSchemas) {
    files[supportedSchemasPath] = new Uint8Array([0xff, 0x00, 0x01, 0x02]);
    hasSupportedSchemas = true;
  } else if (options.supportedTypes && options.supportedTypes.length > 0) {
    const entries = new Map<string, Uint8Array>();
    const paths = new Set<string>();
    options.supportedTypes.forEach((type, idx) => {
      const p = `schemas/${String(idx)}.json`;
      entries.set(p, new TextEncoder().encode(JSON.stringify(type)));
      paths.add(p);
    });
    const car = await buildSupportedSchemas(memoryTree(entries), paths);
    if (car) {
      files[supportedSchemasPath] = car;
      hasSupportedSchemas = true;
    }
  }

  if (options.rawDiscovery !== undefined) {
    files[discoveryResourcePath] = options.rawDiscovery;
  } else if (options.discovery !== undefined) {
    const decl = buildDiscoveryDeclaration(options.discovery);
    if (decl) files[discoveryResourcePath] = decl;
  }

  if (options.embedCapability) {
    files["resources/ipab-capabilities.v1.json"] =
      '{"version":1,"capabilities":["session.embed"]}\n';
  }

  files["app.json"] = JSON.stringify({
    name: options.name,
    version: options.version ?? "1.0.0",
    description: options.description ?? "",
    entry: "resources/app.cjs",
    ...(hasSupportedSchemas ? { supportedSchemas: supportedSchemasPath } : {}),
    ...(options.author ? { author: options.author } : {}),
    ...(options.license ? { license: options.license } : {}),
  });

  return importBundleFiles(store, files);
}

async function createSkillBundle(
  store: MemoryBlockStore,
  options: {
    readonly name: string;
    readonly description: string;
    readonly body?: string;
  },
): Promise<string> {
  const markdown = [
    "---",
    `name: ${options.name}`,
    `description: ${options.description}`,
    "---",
    "",
    options.body ?? "# Full Skill Body\nSECRET_SKILL_BODY_MARKER",
  ].join("\n");
  return importBundleFiles(store, {
    ".bundle.yaml": JSON.stringify({
      title: options.name,
      description: options.description,
      entry: "SKILL.md",
      type: ".bundle-type.yaml",
    }),
    ".bundle-type.yaml": JSON.stringify(skillType),
    "SKILL.md": markdown,
  });
}

async function fakeMissingCid(label: string): Promise<string> {
  const digest = await sha256.digest(new TextEncoder().encode(label));
  return CID.createV1(0x70, digest).toString();
}

function makeSource(
  state: {
    swarm?: string;
    alias?: string | null;
    snapshotKey: string;
    appEntries: Array<{ name: string; cid: string }>;
    bindings: Array<{ schemaCid: string; appCid: string }>;
    typeSkills: Array<{ schemaCid: string; cid: string; path: string }>;
    readBlock: (cid: string, signal?: AbortSignal) => Promise<Uint8Array>;
  },
  counters?: { headCalls: number; snapshotCalls: number; refreshCalls: number },
): SwarmDirectorySource {
  const swarm = state.swarm ?? "ipab://local-swarm";
  return {
    swarmUrl: swarm,
    readHead(options) {
      if (counters) {
        counters.headCalls++;
        if (options?.refresh) counters.refreshCalls++;
      }
      return Promise.resolve({
        swarm,
        alias: state.alias ?? "local",
        snapshotKey: state.snapshotKey,
      });
    },
    readSnapshot(options): Promise<SwarmDirectoryRawSnapshot> {
      if (counters) {
        counters.snapshotCalls++;
        if (options?.refresh) counters.refreshCalls++;
      }
      return Promise.resolve({
        swarm,
        alias: state.alias ?? "local",
        snapshotKey: state.snapshotKey,
        paths: {
          appPath: "ipab/apps",
          bindingPath: "ipab/bindings",
          skillPath: "ipab/skills",
          templatePath: "ipab/templates",
          rootVersion: 8,
        },
        appEntries: [...state.appEntries],
        bindings: [...state.bindings],
        typeSkills: [...state.typeSkills],
        readBlock: state.readBlock,
      });
    },
  };
}

describe(
  "Swarm directory aggregator (UT-AGG-01..12)",
  { tags: ["unit"] },
  () => {
    it("UT-AGG-01: aggregates N:M relationships across App and Binding views", async () => {
      const store = createMemoryStore();
      try {
        const s1Type: BundleType = {
          contentType: "application/json",
          schema: { title: "Type One", type: "object" },
        };
        const s2Type: BundleType = {
          contentType: "application/json",
          schema: { title: "Type Two", type: "object" },
        };
        const s3Type: BundleType = {
          contentType: "application/json",
          schema: { title: "Type Three", type: "object" },
        };
        const [s1, s2, s3] = await Promise.all([
          encodeSchema(s1Type),
          encodeSchema(s2Type),
          encodeSchema(s3Type),
        ]);
        const [s1Cid, s2Cid, s3Cid] = [
          s1.cid.toString(),
          s2.cid.toString(),
          s3.cid.toString(),
        ];

        const appMulti = await createAppBundle(store, {
          name: "Multi App",
          supportedTypes: [s1Type, s2Type],
        });
        const appAlt = await createAppBundle(store, {
          name: "Alt App",
          supportedTypes: [s1Type, s3Type],
        });
        const appOnlyS2 = await createAppBundle(store, {
          name: "Only S2 App",
          supportedTypes: [s2Type],
        });

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-1",
          appEntries: [
            { name: "app-multi", cid: appMulti },
            { name: "app-alt", cid: appAlt },
            { name: "app-only-s2", cid: appOnlyS2 },
          ],
          bindings: [
            { schemaCid: s1Cid, appCid: appMulti },
            { schemaCid: s2Cid, appCid: appOnlyS2 },
          ],
          typeSkills: [],
          readBlock: (cid) => store.block.get(cid),
        });

        const appsRes = await agg.listApps(source);
        const multiEntry = appsRes.apps.find((a) => a.cid === appMulti)!;
        expect(multiEntry.defaultForSchemas).toEqual([s1Cid]);
        expect(
          multiEntry.supportedTypes.map((t) => ({
            schemaCid: t.schemaCid,
            isDefault: t.isDefault,
          })),
        ).toEqual(
          [
            { schemaCid: s1Cid, isDefault: true },
            { schemaCid: s2Cid, isDefault: false },
          ].sort((a, b) => (a.schemaCid < b.schemaCid ? -1 : 1)),
        );

        const altEntry = appsRes.apps.find((a) => a.cid === appAlt)!;
        expect(altEntry.defaultForSchemas).toEqual([]);
        expect(altEntry.supportedTypes.map((t) => t.schemaCid).sort()).toEqual(
          [s1Cid, s3Cid].sort(),
        );

        const bindingsRes = await agg.listBindings(source);
        const b1 = bindingsRes.items.find((b) => b.schemaCid === s1Cid)!;
        expect(b1.defaultApp?.cid).toBe(appMulti);
        expect(b1.candidateApps.map((c) => c.cid)).toEqual([appMulti, appAlt]);
        expect(b1.candidateApps[0]?.isDefault).toBe(true);
        expect(b1.candidateApps[1]?.isDefault).toBe(false);

        const b2 = bindingsRes.items.find((b) => b.schemaCid === s2Cid)!;
        expect(b2.defaultApp?.cid).toBe(appOnlyS2);
        expect(b2.candidateApps.map((c) => c.cid)).toEqual([
          appOnlyS2,
          appMulti,
        ]);

        const b3 = bindingsRes.items.find((b) => b.schemaCid === s3Cid)!;
        expect(b3.defaultApp).toBeNull();
        expect(b3.candidateApps.map((c) => c.cid)).toEqual([appAlt]);
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-02: classifies both, apps, and registry-only sources including undeclared default support", async () => {
      const store = createMemoryStore();
      try {
        const s1Type: BundleType = {
          contentType: "application/json",
          schema: { title: "S1", type: "object" },
        };
        const s2Type: BundleType = {
          contentType: "application/json",
          schema: { title: "S2", type: "object" },
        };
        const [s1, s2] = await Promise.all([
          encodeSchema(s1Type),
          encodeSchema(s2Type),
        ]);
        const cidBoth = await createAppBundle(store, {
          name: "Both App",
          supportedTypes: [s1Type],
        });
        const cidAppsOnly = await createAppBundle(store, {
          name: "Apps Only",
          supportedTypes: [s1Type],
        });
        // Legacy registry-only app that does NOT declare s2 in supported-schemas.car
        const cidLegacy = await createAppBundle(store, {
          name: "Legacy App",
        });

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-2",
          appEntries: [
            { name: "both-app", cid: cidBoth },
            { name: "apps-only", cid: cidAppsOnly },
          ],
          bindings: [
            { schemaCid: s1.cid.toString(), appCid: cidBoth },
            { schemaCid: s2.cid.toString(), appCid: cidLegacy },
          ],
          typeSkills: [],
          readBlock: (cid) => store.block.get(cid),
        });

        const appsRes = await agg.listApps(source);
        expect(appsRes.apps.find((a) => a.cid === cidBoth)).toMatchObject({
          source: "both",
          appName: "both-app",
          appNames: ["both-app"],
        });
        expect(appsRes.apps.find((a) => a.cid === cidAppsOnly)).toMatchObject({
          source: "apps",
          appName: "apps-only",
          appNames: ["apps-only"],
        });
        expect(appsRes.apps.find((a) => a.cid === cidLegacy)).toMatchObject({
          source: "registry-only",
          appName: null,
          appNames: [],
        });

        const bindingsRes = await agg.listBindings(source);
        const b2 = bindingsRes.items.find(
          (b) => b.schemaCid === s2.cid.toString(),
        )!;
        expect(b2.defaultApp?.cid).toBe(cidLegacy);
        expect(b2.candidateApps).toHaveLength(1);
        expect(b2.candidateApps[0]).toMatchObject({
          cid: cidLegacy,
          isDefault: true,
          declaredSupport: false,
        });
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-03: deduplicates multiple ipab/apps names pointing to the same appCid", async () => {
      const store = createMemoryStore();
      try {
        const s1Type: BundleType = {
          contentType: "application/json",
          schema: { title: "Shared Type", type: "object" },
        };
        const s1 = await encodeSchema(s1Type);
        const appCid = await createAppBundle(store, {
          name: "Aliased App",
          supportedTypes: [s1Type],
        });

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-3",
          appEntries: [
            { name: "zeta-app", cid: appCid },
            { name: "alpha-app", cid: appCid },
            { name: "mid-app", cid: appCid },
          ],
          bindings: [],
          typeSkills: [],
          readBlock: (cid) => store.block.get(cid),
        });

        const appsRes = await agg.listApps(source);
        expect(appsRes.apps).toHaveLength(1);
        expect(appsRes.apps[0]?.appName).toBe("alpha-app");
        expect(appsRes.apps[0]?.appNames).toEqual([
          "alpha-app",
          "mid-app",
          "zeta-app",
        ]);

        const bindingsRes = await agg.listBindings(source);
        const b1 = bindingsRes.items.find(
          (b) => b.schemaCid === s1.cid.toString(),
        )!;
        expect(b1.candidateApps).toHaveLength(1);
        expect(b1.candidateApps[0]?.appName).toBe("alpha-app");
        expect(b1.candidateApps[0]?.appNames).toEqual([
          "alpha-app",
          "mid-app",
          "zeta-app",
        ]);
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-04: attaches Type Skills, respects schema metadata priority, and falls back display name", async () => {
      const store = createMemoryStore();
      try {
        const s1Type: BundleType = {
          contentType: "application/json",
          schema: {
            title: "Note Schema",
            description: "Note desc",
            type: "object",
          },
        };
        const s2Type: BundleType = {
          contentType: "application/json",
          schema: { title: "Store Only Schema", type: "object" },
        };
        const [s1, s2] = await Promise.all([
          encodeSchema(s1Type),
          encodeSchema(s2Type),
        ]);
        // Put s2 raw schema block directly in store so fallback decodeSchema finds it
        await store.put(s2.cid, s2.bytes);

        const appA = await createAppBundle(store, {
          name: "Readable App A",
          supportedTypes: [s1Type],
        });
        const appB = await fakeMissingCid("missing-app-b");
        const appC = await fakeMissingCid("missing-app-c");
        const skillCid = await createSkillBundle(store, {
          name: "note-skill",
          description: "Guides agents on note bundles",
        });

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-4",
          appEntries: [
            { name: "app-a", cid: appA },
            { name: "app-b", cid: appB },
          ],
          bindings: [
            { schemaCid: s1.cid.toString(), appCid: appA },
            { schemaCid: s2.cid.toString(), appCid: appC },
          ],
          typeSkills: [
            {
              schemaCid: s1.cid.toString(),
              cid: skillCid,
              path: `ipab/skills/types/${s1.cid.toString()}`,
            },
          ],
          readBlock: (cid) => store.block.get(cid),
        });

        const appsRes = await agg.listApps(source);
        const entryA = appsRes.apps.find((a) => a.cid === appA)!;
        const entryB = appsRes.apps.find((a) => a.cid === appB)!;
        const entryC = appsRes.apps.find((a) => a.cid === appC)!;

        expect(entryA.name).toBe("Readable App A");
        expect(entryB.name).toBe("app-b");
        expect(entryC.name).toBe(appC);
        expect(entryA.supportedTypes[0]?.skill).toEqual({
          cid: skillCid,
          name: "note-skill",
          description: "Guides agents on note bundles",
          path: `ipab/skills/types/${s1.cid.toString()}`,
          metadataAvailable: true,
        });

        const bindingsRes = await agg.listBindings(source);
        const b1 = bindingsRes.items.find(
          (b) => b.schemaCid === s1.cid.toString(),
        )!;
        expect(b1.skill?.name).toBe("note-skill");
        expect(b1.schemaTitle).toBe("Note Schema");

        const b2 = bindingsRes.items.find(
          (b) => b.schemaCid === s2.cid.toString(),
        )!;
        expect(b2.schemaTitle).toBe("Store Only Schema");
        expect(b2.metadataAvailable).toBe(true);
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-05: supports offline case-insensitive multi-token AND query filtering with 16-token cap", async () => {
      const store = createMemoryStore();
      try {
        const mdType: BundleType = {
          contentType: "text/markdown",
          schema: { title: "Markdown Document", type: "object" },
        };
        const imgType: BundleType = {
          contentType: "image/png",
          schema: { title: "PNG Image", type: "object" },
        };
        const [mdSchema, imgSchema] = await Promise.all([
          encodeSchema(mdType),
          encodeSchema(imgType),
        ]);
        const editorCid = await createAppBundle(store, {
          name: "Doc Studio",
          supportedTypes: [mdType],
          discovery: {
            mode: "editor",
            capabilities: ["read", "edit", "collaborate"],
            tags: ["markdown", "notes"],
            summary: "Collaborative workspace",
          },
        });
        const viewerCid = await createAppBundle(store, {
          name: "Image Peek",
          supportedTypes: [imgType],
          discovery: { mode: "viewer", tags: ["photo"] },
        });
        const mdSkillCid = await createSkillBundle(store, {
          name: "collab-skill",
          description: "Tips for collaborative markdown editing",
        });

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-5",
          appEntries: [
            { name: "doc-studio", cid: editorCid },
            { name: "image-peek", cid: viewerCid },
          ],
          bindings: [
            { schemaCid: mdSchema.cid.toString(), appCid: editorCid },
            { schemaCid: imgSchema.cid.toString(), appCid: viewerCid },
          ],
          typeSkills: [
            {
              schemaCid: mdSchema.cid.toString(),
              cid: mdSkillCid,
              path: `ipab/skills/types/${mdSchema.cid.toString()}`,
            },
          ],
          readBlock: (cid) => store.block.get(cid),
        });

        // Empty / blank query returns all
        expect((await agg.listApps(source)).apps).toHaveLength(2);
        expect((await agg.listApps(source, { query: "" })).apps).toHaveLength(
          2,
        );
        expect(
          (await agg.listApps(source, { query: "   " })).apps,
        ).toHaveLength(2);

        // Multi-token AND across App discovery.mode, Schema title, Type Skill name
        const matchedApps = await agg.listApps(source, {
          query: "  EDITOR   markdown   collab-skill  ",
        });
        expect(matchedApps.apps.map((a) => a.cid)).toEqual([editorCid]);

        const matchedBindings = await agg.listBindings(source, {
          query: "  EDITOR   markdown   collab-skill  ",
        });
        expect(matchedBindings.items.map((b) => b.schemaCid)).toEqual([
          mdSchema.cid.toString(),
        ]);

        // Partial mismatch excludes entry
        expect(
          (await agg.listApps(source, { query: "editor nonexistent-token" }))
            .apps,
        ).toHaveLength(0);

        // 17th token is ignored (max 16 tokens)
        const sixteenMatching = Array.from({ length: 16 }, () => "editor").join(
          " ",
        );
        const capped = await agg.listApps(source, {
          query: `${sixteenMatching} totally-nonexistent-17th-token`,
        });
        expect(capped.apps.map((a) => a.cid)).toEqual([editorCid]);
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-06: sorts apps, bindings, and candidateApps deterministically in code-point order", async () => {
      const store = createMemoryStore();
      try {
        const sBoundType: BundleType = {
          contentType: "application/json",
          schema: { title: "Zeta Bound", type: "object" },
        };
        const sUnboundType: BundleType = {
          contentType: "application/json",
          schema: { title: "Alpha Unbound", type: "object" },
        };
        const [sBound, sUnbound] = await Promise.all([
          encodeSchema(sBoundType),
          encodeSchema(sUnboundType),
        ]);

        const appBoth = await createAppBundle(store, {
          name: "Z Both",
          supportedTypes: [sBoundType],
        });
        const appOnly1 = await createAppBundle(store, {
          name: "B Apps",
          supportedTypes: [sBoundType, sUnboundType],
        });
        const appOnly2 = await createAppBundle(store, {
          name: "A Apps",
          supportedTypes: [sBoundType],
        });
        const appRegOnly = await createAppBundle(store, {
          name: "Reg Only",
        });
        const sRegOnly = await encodeSchema({
          contentType: "application/json",
          schema: { title: "Beta Bound", type: "object" },
        });

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-6",
          appEntries: [
            { name: "z-both", cid: appBoth },
            { name: "b-apps", cid: appOnly1 },
            { name: "a-apps", cid: appOnly2 },
          ],
          bindings: [
            { schemaCid: sBound.cid.toString(), appCid: appBoth },
            { schemaCid: sRegOnly.cid.toString(), appCid: appRegOnly },
          ],
          typeSkills: [],
          readBlock: (cid) => store.block.get(cid),
        });

        const appsRes = await agg.listApps(source);
        expect(appsRes.apps.map((a) => a.source)).toEqual([
          "both",
          "apps",
          "apps",
          "registry-only",
        ]);
        expect(appsRes.apps.map((a) => a.appName)).toEqual([
          "z-both",
          "a-apps",
          "b-apps",
          null,
        ]);

        const bindingsRes = await agg.listBindings(source);
        // Bound first (sRegOnly has no schema metadata -> fallback to schemaCid, sBound has "Zeta Bound"), then unbound ("Alpha Unbound")
        expect(bindingsRes.items[0]?.defaultApp).not.toBeNull();
        expect(bindingsRes.items[1]?.defaultApp).not.toBeNull();
        expect(bindingsRes.items[2]?.defaultApp).toBeNull();
        expect(bindingsRes.items[2]?.schemaCid).toBe(sUnbound.cid.toString());

        // candidateApps for sBound: default (z-both) first, then declaredSupport sorted by appName (a-apps, b-apps)
        const bEntry = bindingsRes.items.find(
          (b) => b.schemaCid === sBound.cid.toString(),
        )!;
        expect(bEntry.candidateApps.map((c) => c.appName)).toEqual([
          "z-both",
          "a-apps",
          "b-apps",
        ]);
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-07: enforces progressive disclosure payload boundaries between list and inspect", async () => {
      const store = createMemoryStore();
      try {
        const longDesc = "A".repeat(300);
        const longSchemaDesc = "S".repeat(300);
        const richType: BundleType = {
          contentType: "application/json",
          schema: {
            title: "Rich Schema",
            description: longSchemaDesc,
            type: "object",
            properties: { deepField: { type: "string" } },
          },
        };
        const richSchema = await encodeSchema(richType);
        const appCid = await createAppBundle(store, {
          name: "Rich App",
          description: longDesc,
          supportedTypes: [richType],
          author: { name: "Alice", email: "alice@example.com" },
          license: "MIT",
          embedCapability: true,
        });
        const skillCid = await createSkillBundle(store, {
          name: "rich-skill",
          description: "Short frontmatter description",
          body: "# Secret Full Body\nDO_NOT_INLINE_IN_LIST",
        });

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-7",
          appEntries: [{ name: "rich-app", cid: appCid }],
          bindings: [{ schemaCid: richSchema.cid.toString(), appCid }],
          typeSkills: [
            {
              schemaCid: richSchema.cid.toString(),
              cid: skillCid,
              path: `ipab/skills/types/${richSchema.cid.toString()}`,
            },
          ],
          readBlock: (cid) => store.block.get(cid),
        });

        const appsList = await agg.listApps(source);
        const bindingsList = await agg.listBindings(source);
        const listJson = JSON.stringify({ appsList, bindingsList });
        expect(listJson).not.toContain("DO_NOT_INLINE_IN_LIST");
        expect(listJson).not.toContain("deepField");
        expect(appsList.apps[0]?.description).toBe(`${"A".repeat(240)}…`);
        expect(bindingsList.items[0]?.schemaDescription).toBe(
          `${"S".repeat(240)}…`,
        );

        const appInspect = await agg.inspectApp(source, "rich-app");
        expect(appInspect.app.description).toBe(longDesc);
        expect(appInspect.app.author).toEqual({
          name: "Alice",
          email: "alice@example.com",
        });
        expect(appInspect.app.license).toBe("MIT");
        expect(appInspect.app.embedCapability).toBe("declared");

        const bindingInspect = await agg.inspectBinding(
          source,
          richSchema.cid.toString(),
        );
        expect(bindingInspect.bundleType).toEqual(richType);
        expect(bindingInspect.schemaDescription).toBe(longSchemaDesc);
        expect(bindingInspect.skill?.getHint).toContain("skill_get");
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-08: isolates offline/missing blocks and invalid App bundles without blocking good entries", async () => {
      const store = createMemoryStore();
      try {
        const goodCid = await createAppBundle(store, { name: "Good App" });
        const missingCid = await fakeMissingCid("totally-missing-app");
        const nonAppCid = await createSkillBundle(store, {
          name: "not-an-app",
          description: "Actually a skill",
        });

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-8",
          appEntries: [
            { name: "good-app", cid: goodCid },
            { name: "missing-app", cid: missingCid },
            { name: "corrupt-app", cid: nonAppCid },
          ],
          bindings: [],
          typeSkills: [],
          readBlock: (cid) => store.block.get(cid),
        });

        const res = await agg.listApps(source);
        expect(res.apps).toHaveLength(3);
        expect(res.apps.find((a) => a.cid === goodCid)).toMatchObject({
          metadataAvailable: true,
          degradedReason: null,
          title: "Good App",
        });
        expect(res.apps.find((a) => a.cid === missingCid)).toMatchObject({
          metadataAvailable: false,
          degradedReason: "BLOCKS_UNAVAILABLE",
          title: null,
          name: "missing-app",
          supportedTypes: [],
          discovery: null,
        });
        expect(res.apps.find((a) => a.cid === nonAppCid)).toMatchObject({
          metadataAvailable: false,
          degradedReason: "INVALID_APP_BUNDLE",
          supportedTypes: [],
        });
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-09: degrades gracefully on missing/corrupt supported-schemas, untitled schema, and missing/corrupt Type Skill", async () => {
      const store = createMemoryStore();
      try {
        const untitledType: BundleType = {
          contentType: "application/json",
          schema: { type: "object" },
        };
        const untitledSchema = await encodeSchema(untitledType);

        const noSchemasApp = await createAppBundle(store, {
          name: "No Schemas App",
          rawDiscovery: "{corrupt-discovery",
        });
        const corruptSchemasApp = await createAppBundle(store, {
          name: "Corrupt Schemas App",
          description: "Still readable title & desc",
          corruptSupportedSchemas: true,
        });
        const untitledApp = await createAppBundle(store, {
          name: "Untitled Schema App",
          supportedTypes: [untitledType],
        });
        const missingSkillCid = await fakeMissingCid("missing-skill-block");

        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-9",
          appEntries: [
            { name: "no-schemas", cid: noSchemasApp },
            { name: "corrupt-schemas", cid: corruptSchemasApp },
            { name: "untitled-app", cid: untitledApp },
          ],
          bindings: [
            { schemaCid: untitledSchema.cid.toString(), appCid: untitledApp },
          ],
          typeSkills: [
            {
              schemaCid: untitledSchema.cid.toString(),
              cid: missingSkillCid,
              path: `ipab/skills/types/${untitledSchema.cid.toString()}`,
            },
          ],
          readBlock: (cid) => store.block.get(cid),
        });

        const appsRes = await agg.listApps(source);
        // Missing supported-schemas.car & corrupt discovery sidecar still keep metadataAvailable: true,
        // while surfacing the specific discovery validation error in degradedReason and discoveryError.
        const noSchemasEntry = appsRes.apps.find((a) => a.cid === noSchemasApp);
        expect(noSchemasEntry).toMatchObject({
          metadataAvailable: true,
          discoveryStatus: "invalid",
          discovery: null,
        });
        expect(noSchemasEntry?.degradedReason).toMatch(/^DISCOVERY_INVALID: /);
        expect(noSchemasEntry?.discoveryError).toBeTruthy();
        // Corrupt supported-schemas.car degrades metadataAvailable but keeps title/description
        expect(
          appsRes.apps.find((a) => a.cid === corruptSchemasApp),
        ).toMatchObject({
          metadataAvailable: false,
          degradedReason: "SUPPORTED_SCHEMAS_UNREADABLE",
          title: "Corrupt Schemas App",
          description: "Still readable title & desc",
        });

        const bindingsRes = await agg.listBindings(source);
        const b = bindingsRes.items.find(
          (item) => item.schemaCid === untitledSchema.cid.toString(),
        )!;
        expect(b.metadataAvailable).toBe(true);
        expect(b.schemaTitle).toBeNull();
        expect(b.schemaDescription).toBeNull();
        expect(b.skill).toEqual({
          cid: missingSkillCid,
          name: missingSkillCid,
          description: "",
          path: `ipab/skills/types/${untitledSchema.cid.toString()}`,
          metadataAvailable: false,
        });
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-10: guarantees pure static execution with zero child-process imports or write side effects", async () => {
      const dirSrc = await readFile(
        resolve("src", "swarm-directory.ts"),
        "utf-8",
      );
      const discSrc = await readFile(
        resolve("src", "app-discovery.ts"),
        "utf-8",
      );
      for (const src of [dirSrc, discSrc]) {
        expect(src).not.toMatch(/child_process/);
        expect(src).not.toMatch(/session-registry/);
        expect(src).not.toMatch(/explorer-host/);
      }

      const store = createMemoryStore();
      try {
        const sType: BundleType = {
          contentType: "application/json",
          schema: { title: "Static Check", type: "object" },
        };
        const s = await encodeSchema(sType);
        const appCid = await createAppBundle(store, {
          name: "Static App",
          supportedTypes: [sType],
        });
        const initialBlockCount = store.blocks.size;
        const agg = new SwarmDirectoryAggregator();
        const source = makeSource({
          snapshotKey: "snap-10",
          appEntries: [{ name: "static-app", cid: appCid }],
          bindings: [{ schemaCid: s.cid.toString(), appCid }],
          typeSkills: [],
          readBlock: (cid) => store.block.get(cid),
        });

        await agg.listApps(source);
        await agg.inspectApp(source, "static-app");
        await agg.listBindings(source);
        await agg.inspectBinding(source, s.cid.toString());

        // Zero write side effects on blockstore
        expect(store.blocks.size).toBe(initialBlockCount);
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-11: caches valid CIDs in Tier 1 and self-heals previously missing blocks", async () => {
      const store = createMemoryStore();
      try {
        const goodCid = await createAppBundle(store, { name: "Cached App" });
        const healingAppCid = await createAppBundle(store, {
          name: "Healing App",
        });

        let allowHealingBlock = false;
        let goodReads = 0;
        let healingReads = 0;

        const agg = new SwarmDirectoryAggregator();
        const state = {
          snapshotKey: "snap-11-a",
          appEntries: [
            { name: "cached-app", cid: goodCid },
            { name: "healing-app", cid: healingAppCid },
          ],
          bindings: [],
          typeSkills: [],
          readBlock: async (cid: string) => {
            if (cid === goodCid) goodReads++;
            if (cid === healingAppCid) {
              healingReads++;
              if (!allowHealingBlock) throw new Error("missing block");
            }
            return store.block.get(cid);
          },
        };
        const source = makeSource(state);

        // First pass: goodCid decoded & cached in Tier 1; healingAppCid degraded & NOT cached
        const first = await agg.listApps(source);
        expect(
          first.apps.find((a) => a.cid === goodCid)?.metadataAvailable,
        ).toBe(true);
        expect(
          first.apps.find((a) => a.cid === healingAppCid)?.metadataAvailable,
        ).toBe(false);
        const goodReadsAfterFirst = goodReads;
        const healingReadsAfterFirst = healingReads;

        // Second pass with new snapshotKey (bypasses Tier 2): goodCid hits Tier 1, healingAppCid self-heals
        allowHealingBlock = true;
        state.snapshotKey = "snap-11-b";
        const second = await agg.listApps(source);
        expect(goodReads).toBe(goodReadsAfterFirst);
        expect(healingReads).toBeGreaterThan(healingReadsAfterFirst);
        expect(second.apps.find((a) => a.cid === healingAppCid)).toMatchObject({
          metadataAvailable: true,
          title: "Healing App",
        });
      } finally {
        await store.close();
      }
    });

    it("UT-AGG-12: reuses Tier 2 snapshot cache across queries, invalidates on write, and bypasses on refresh", async () => {
      const store = createMemoryStore();
      try {
        const sType: BundleType = {
          contentType: "application/json",
          schema: { title: "Cached Type", type: "object" },
        };
        const s = await encodeSchema(sType);
        const app1 = await createAppBundle(store, {
          name: "App One",
          supportedTypes: [sType],
        });
        const app2 = await createAppBundle(store, { name: "App Two" });

        const counters = { headCalls: 0, snapshotCalls: 0, refreshCalls: 0 };
        const state = {
          swarm: "ipab://tier2-swarm",
          snapshotKey: "snap-12-v1",
          appEntries: [{ name: "app-one", cid: app1 }],
          bindings: [{ schemaCid: s.cid.toString(), appCid: app1 }],
          typeSkills: [],
          readBlock: (cid: string) => store.block.get(cid),
        };
        const source = makeSource(state, counters);
        const agg = new SwarmDirectoryAggregator();

        // Multiple views & queries on same snapshotKey -> only 1 directory scan
        await agg.listApps(source);
        await agg.listApps(source, { query: "one" });
        await agg.listBindings(source, { onlyBound: true });
        await agg.listBindings(source, { onlyBound: false });
        expect(counters.snapshotCalls).toBe(1);

        // Write invalidation forces fresh scan
        state.appEntries.push({ name: "app-two", cid: app2 });
        agg.invalidateSwarm(state.swarm);
        const afterInvalidate = await agg.listApps(source);
        expect(counters.snapshotCalls).toBe(2);
        expect(afterInvalidate.apps).toHaveLength(2);

        // Explicit refresh: true bypasses Tier 2 cache even under same snapshotKey
        await agg.listApps(source, { refresh: true });
        expect(counters.snapshotCalls).toBe(3);
        expect(counters.refreshCalls).toBeGreaterThanOrEqual(1);
      } finally {
        await store.close();
      }
    });

    it("includes registry-only Apps in candidateApps for their non-default supported schemas", async () => {
      const store = createMemoryStore();
      try {
        const boundSchemaType: BundleType = {
          contentType: "text/markdown",
          schema: { title: "Bound Note", type: "object" },
        };
        const unboundSchemaType: BundleType = {
          contentType: "application/json",
          schema: { title: "Secondary Board", type: "object" },
        };
        const boundSchema = await encodeSchema(boundSchemaType);
        const unboundSchema = await encodeSchema(unboundSchemaType);

        // App is ONLY referenced in bindings (not in appPath/*), and supports two schemas.
        const regOnlyAppCid = await createAppBundle(store, {
          name: "Registry Only Multi-Type App",
          supportedTypes: [boundSchemaType, unboundSchemaType],
        });

        const source = makeSource({
          swarm: "ipab://reg-only-candidates",
          snapshotKey: "snap-reg-only",
          appEntries: [],
          bindings: [
            {
              schemaCid: boundSchema.cid.toString(),
              appCid: regOnlyAppCid,
            },
          ],
          typeSkills: [],
          readBlock: (cid) => store.block.get(cid),
        });

        const agg = new SwarmDirectoryAggregator();
        const allBindings = await agg.listBindings(source, {
          onlyBound: false,
        });
        const secondaryEntry = allBindings.items.find(
          (item) => item.schemaCid === unboundSchema.cid.toString(),
        );
        expect(secondaryEntry).toBeDefined();
        expect(secondaryEntry!.defaultApp).toBeNull();
        expect(secondaryEntry!.candidateApps).toHaveLength(1);
        expect(secondaryEntry!.candidateApps[0]).toMatchObject({
          cid: regOnlyAppCid,
          source: "registry-only",
          isDefault: false,
          declaredSupport: true,
        });

        const inspected = await agg.inspectBinding(
          source,
          unboundSchema.cid.toString(),
        );
        expect(inspected.defaultApp).toBeNull();
        expect(inspected.candidateApps).toHaveLength(1);
        expect(inspected.candidateApps[0]).toMatchObject({
          cid: regOnlyAppCid,
          source: "registry-only",
          isDefault: false,
          declaredSupport: true,
        });
      } finally {
        await store.close();
      }
    });
  },
);

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CarBlockIterator } from "@ipld/car/iterator";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { stringify } from "yaml";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { IpfsStore } from "@ipab/ipfs-store";
import { ScopeApiError } from "@ipab/bundle/pointer/scope";
import { appSchema } from "../src/app-definition.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import type * as ContentProviderModule from "../src/content-provider.js";
import { HostError } from "../src/errors.js";
import { skillType } from "../src/skill-definition.js";
import { State } from "../src/state.js";
import {
  artifactType,
  missingContent,
  publish,
  removeSwarmAssociation,
  removeSwarmTemplate,
  resolveTemplateSelector,
  setSwarmAssociation,
  setSwarmTemplate,
  swarmAssociation,
  swarmFsTransport,
  swarmRegistrations,
  swarmSkills,
  swarmTemplates,
  unpublish,
  type Organization,
  type Snapshot,
  type SwarmContext,
  type SwarmHeader,
} from "../src/swarm.js";
import * as SwarmFsFacade from "../src/swarm-fs.js";
import {
  createSwarmFs,
  resolveSnapshotName,
  type BoundHead,
  type SwarmFsTransport,
} from "../src/swarm-fs-core.js";
import {
  legacySwarmMetaType,
  swarmMetaType,
  swarmRootType,
  type SwarmMeta,
} from "../src/swarm-meta.js";
import { templateSchema } from "../src/template-definition.js";
import { setUnixfsPath } from "../src/unixfs-tree.js";

const mockProvideShallow = vi.hoisted(() => ({
  fn: undefined as
    typeof ContentProviderModule.provideShallowContent | undefined,
}));

vi.mock("../src/content-provider.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ContentProviderModule>();
  return {
    ...actual,
    provideShallowContent: (
      ...args: Parameters<typeof actual.provideShallowContent>
    ) =>
      mockProvideShallow.fn
        ? mockProvideShallow.fn(...args)
        : actual.provideShallowContent(...args),
  };
});

const REMOTE_SWARM_URL =
  "https://pointer.example/scopes/0123456789abcdef/variables/0123456789abcdef";

const FAKE_NODE: NonNullable<SwarmContext["node"]> = {
  api: "http://127.0.0.1:5001",
  auth: "test-token",
  peerId: "12D3KooWTestPeer",
  addresses: [],
  repo: "",
  gateway: "http://127.0.0.1:8080",
};

const NOTE_TYPE: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
    additionalProperties: false,
  },
};

function createTestEnv(): {
  dir: string;
  store: IpfsStore;
  state: State;
  context: SwarmContext;
  cleanup: () => Promise<void>;
} {
  const dir = join(
    realpathSync.native(tmpdir()),
    `ipab-cmd-unixfs-${randomUUID()}`,
  );
  const store = new IpfsStore({ dataDir: join(dir, "store") });
  const state = new State(join(dir, "state"));
  const context: SwarmContext = {
    store,
    state,
    stateDir: join(dir, "state"),
    env: {},
    node: FAKE_NODE,
  };
  return {
    dir,
    store,
    state,
    context,
    cleanup: async () => {
      await context.finishRead?.();
      await context.store.close();
      if (context.store !== store) await store.close();
      state.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function importTreeBundle(
  store: IpfsStore,
  entries: Array<[string, Uint8Array | string]>,
): Promise<string> {
  const encoder = new TextEncoder();
  const files = new Map<string, Uint8Array>(
    entries.map(([name, data]) => [
      name,
      typeof data === "string" ? encoder.encode(data) : data,
    ]),
  );
  const encoded = await encodeBundleCar(memoryTree(files));
  try {
    const reader = await CarBlockIterator.fromIterable(
      streamChunks(encoded.stream),
    );
    for await (const block of reader) await store.put(block.cid, block.bytes);
    return encoded.cid.toV1().toString();
  } finally {
    await encoded.close();
  }
}

async function createJsonBundle(
  store: IpfsStore,
  type: BundleType,
  value: unknown,
): Promise<string> {
  return importTreeBundle(store, [
    [
      ".bundle.yaml",
      stringify({
        title: "Test Bundle",
        type: ".bundle-type.yaml",
        entry: "entry.json",
      }),
    ],
    [".bundle-type.yaml", stringify(type)],
    ["entry.json", JSON.stringify(value)],
  ]);
}

async function createAppBundle(
  store: IpfsStore,
  name: string,
): Promise<string> {
  return importTreeBundle(store, [
    [
      ".bundle.yaml",
      stringify({
        title: name,
        type: ".bundle-type.yaml",
        entry: "entry.json",
      }),
    ],
    [".bundle-type.yaml", stringify(appSchema)],
    [
      "entry.json",
      JSON.stringify({ name, version: "1.0.0", entry: "resources/app.cjs" }),
    ],
    ["resources/app.cjs", "module.exports = {};\n"],
  ]);
}

async function createTemplateBundle(
  store: IpfsStore,
  name: string,
): Promise<string> {
  return importTreeBundle(store, [
    [
      ".bundle.yaml",
      stringify({
        title: name,
        description: `Template ${name}`,
        type: ".bundle-type.yaml",
        entry: "template.yaml",
      }),
    ],
    [".bundle-type.yaml", stringify(templateSchema)],
    [
      "template.yaml",
      stringify({
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
        },
      }),
    ],
    ["project/README.md", `# ${name}\n`],
    ["project/nested/extra.txt", "extra\n"],
  ]);
}

async function createSkillBundle(
  store: IpfsStore,
  name: string,
  frontmatter?: string,
): Promise<string> {
  const md =
    frontmatter ??
    `---\nname: ${name}\ndescription: Skill ${name}\n---\n\n# ${name}\n`;
  return importTreeBundle(store, [
    [
      ".bundle.yaml",
      stringify({
        title: name,
        type: ".bundle-type.yaml",
        entry: "SKILL.md",
      }),
    ],
    [".bundle-type.yaml", stringify(skillType)],
    ["SKILL.md", md],
  ]);
}

async function createArtifactBundle(
  store: IpfsStore,
  valueCid: string,
  previous?: string,
): Promise<string> {
  return createJsonBundle(store, artifactType, {
    value: valueCid,
    ...(previous ? { previous } : {}),
    timestamp: new Date().toISOString(),
  });
}

async function createV7RootSnapshot(
  store: IpfsStore,
  meta: SwarmMeta = {
    templatePath: "ipab/templates",
    registryPath: "ipab/registry",
    skillPath: "ipab/skills",
  },
  entries: Array<{ path: string; cid: string }> = [],
  includeSkillPath = true,
): Promise<{ rootCid: string; snapshot: Snapshot }> {
  const rootValue: Record<string, unknown> = {
    v: 7,
    configUrl: REMOTE_SWARM_URL,
    templatePath: meta.templatePath,
    registryPath: meta.registryPath,
    ...(includeSkillPath && meta.skillPath
      ? { skillPath: meta.skillPath }
      : {}),
  };
  let rootCid = CID.parse(
    await createJsonBundle(store, swarmRootType, rootValue),
  );
  for (const item of entries) {
    rootCid = (
      await setUnixfsPath(store, rootCid, item.path, CID.parse(item.cid))
    ).newRootCid;
  }
  const rootStr = rootCid.toV1().toString();
  const snapshot: Snapshot = {
    v: 2,
    names: {},
    stateBundle: {
      meta: includeSkillPath
        ? meta
        : { templatePath: meta.templatePath, registryPath: meta.registryPath },
      cid: rootStr,
      unixfsRoot: {
        version: 7,
        entryFile: "entry.json",
        typeFile: ".bundle-type.yaml",
      },
    },
  };
  return { rootCid: rootStr, snapshot };
}

function makeFakeHeader(
  snapshot: Snapshot,
  rootCid: string,
  source: "cache" | "network",
  headCid = "bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
): SwarmHeader {
  return {
    head: {
      cid: headCid,
      value: { root: rootCid },
      root: rootCid,
      etag: `"${headCid}"`,
    },
    snapshot,
    config: {
      v: 3,
      id: "org-1",
      scopeId: "0123456789abcdef",
      owner: "owner-pub",
      epoch: 1,
      headId: "head-1",
      name: "Test Swarm",
      description: "",
      members: [],
    } as unknown as Organization,
    source,
    verifiedAt: new Date().toISOString(),
    stateCid: rootCid,
  };
}

function makeHeadState(initialRoot: string, initialHeadCid = "bafyhead0") {
  let root = initialRoot;
  let cid = initialHeadCid;
  let seq = 0;
  const head: BoundHead = {
    read: vi.fn(() =>
      Promise.resolve({
        cid,
        value: { root },
        root,
        etag: `"${cid}"`,
      }),
    ),
    write: vi.fn((nextRoot: string) => {
      root = nextRoot;
      cid = `bafyhead${++seq}`;
      return Promise.resolve({ cid, value: { root } });
    }),
    writeWithReceipt: vi.fn(() => {
      cid = `bafyhead${++seq}`;
      return Promise.resolve({ cid, value: { root } });
    }),
  };
  return {
    head,
    getRoot: () => root,
    getCid: () => cid,
    setRoot: (nextRoot: string, nextCid?: string) => {
      root = nextRoot;
      if (nextCid) cid = nextCid;
    },
  };
}

describe("commands mapped onto Swarm UnixFS layer", { tags: ["unit"] }, () => {
  afterEach(() => {
    mockProvideShallow.fn = undefined;
    vi.restoreAllMocks();
  });

  // TC-C1
  it("TC-C1: keeps swarm-fs-core.ts free of runtime circular imports and runs with a pure mock transport", async () => {
    const coreSource = await readFile(
      resolve("src", "swarm-fs-core.ts"),
      "utf8",
    );
    const importRegex = /^import\s+(?!type\b)[\s\S]*?from\s+["']([^"']+)["']/gm;
    const runtimeSpecifiers: string[] = [];
    for (const match of coreSource.matchAll(importRegex)) {
      runtimeSpecifiers.push(match[1]!);
    }
    expect(runtimeSpecifiers).not.toContain("./swarm.js");
    expect(runtimeSpecifiers).not.toContain("./swarm.ts");
    expect(runtimeSpecifiers).not.toContain("./swarm-fs.js");
    expect(runtimeSpecifiers).not.toContain("./swarm-fs.ts");

    vi.resetModules();
    const isolated = await import("../src/swarm-fs-core.js");
    const env = createTestEnv();
    try {
      const targetBytes = new TextEncoder().encode("isolated-target");
      const targetCid = CID.createV1(0x55, await sha256.digest(targetBytes));
      await env.store.put(targetCid, targetBytes);

      const { rootCid, snapshot } = await createV7RootSnapshot(env.store);
      const snapshots = new Map<string, Snapshot>([[rootCid, snapshot]]);
      const headState = makeHeadState(rootCid);
      let currentSnapshot = snapshot;

      const writeNamesHeadSpy = vi.fn(
        async (
          _ctx: SwarmContext,
          _url: string,
          head: BoundHead,
          nextRoot: string,
          prevCid: string,
        ) => {
          currentSnapshot = {
            ...currentSnapshot,
            stateBundle: {
              ...currentSnapshot.stateBundle!,
              cid: nextRoot,
            },
          };
          snapshots.set(nextRoot, currentSnapshot);
          return head.write(nextRoot, prevCid, "k1");
        },
      );

      mockProvideShallow.fn = vi.fn(async () => {});

      const transport: SwarmFsTransport = {
        pointer: vi.fn(() => Promise.resolve(headState.head)),
        writeNamesHead: writeNamesHeadSpy,
        readSnapshot: vi.fn((_store, root: string) =>
          Promise.resolve(snapshots.get(root)!),
        ),
        swarmHeader: vi.fn(() =>
          Promise.resolve(
            makeFakeHeader(
              currentSnapshot,
              headState.getRoot(),
              "network",
              headState.getCid(),
            ),
          ),
        ),
        localHeader: vi.fn(() => Promise.resolve(undefined)),
        lazyPrivateSource: vi.fn(() => Promise.resolve()),
        invalidateSwarmHeader: vi.fn(),
        prepareNamesPublication: vi.fn(() => Promise.resolve(rootCid)),
        missingContent,
      };

      const fs = isolated.createSwarmFs(transport);
      const readCtx = await fs.readSwarmFsSnapshot(
        env.context,
        REMOTE_SWARM_URL,
      );
      expect(readCtx.isV7).toBe(true);
      expect(readCtx.rootCid).toBe(rootCid);

      const committed = await fs.commitSwarmPaths(
        env.context,
        REMOTE_SWARM_URL,
        {
          plan: () =>
            Promise.resolve({
              kind: "commit" as const,
              operations: [
                { op: "set" as const, path: "docs/note", targetCid },
              ],
              result: "ok",
            }),
        },
      );
      expect(committed.changed).toBe(true);
      expect(writeNamesHeadSpy).toHaveBeenCalledTimes(1);

      const resolved = await isolated.resolveSnapshotName(
        env.store,
        currentSnapshot,
        "docs/note",
      );
      expect(resolved?.toString()).toBe(targetCid.toString());

      const listed = await isolated.listSubtreeNames(
        env.store,
        currentSnapshot,
        "docs",
        true,
      );
      expect(listed).toEqual([{ name: "docs/note", cid: targetCid }]);
    } finally {
      await env.cleanup();
    }
  });

  // TC-C2
  it("TC-C2: honors ReadSwarmSnapshotOptions.preferLocalCache across all quadrants and preserves swarm-fs.ts facade", async () => {
    for (const symbol of [
      "normalizeSwarmFsPath",
      "protectedRootNames",
      "assertWritableSwarmFsPath",
      "readSwarmFsSnapshot",
      "statSwarmFsPath",
      "listSwarmFsPath",
      "commitSwarmPaths",
      "setSwarmFsPath",
      "removeSwarmFsPath",
    ] as const) {
      expect(typeof SwarmFsFacade[symbol]).toBe("function");
    }

    const env = createTestEnv();
    try {
      const { rootCid, snapshot } = await createV7RootSnapshot(env.store);
      const remoteHeader = makeFakeHeader(
        snapshot,
        rootCid,
        "network",
        "bafyremote",
      );

      let warmHit: { header: SwarmHeader; account: string } | undefined;
      const localHeaderSpy = vi.fn(() => Promise.resolve(warmHit));
      const swarmHeaderSpy = vi.fn(() => Promise.resolve(remoteHeader));
      const lazySpy = vi.fn(() => Promise.resolve());

      const fs = createSwarmFs({
        pointer: vi.fn(),
        writeNamesHead: vi.fn(),
        readSnapshot: vi.fn(),
        swarmHeader: swarmHeaderSpy,
        localHeader: localHeaderSpy,
        lazyPrivateSource: lazySpy,
        invalidateSwarmHeader: vi.fn(),
        prepareNamesPublication: vi.fn(),
        missingContent,
      });

      // 1. localHeader hit + { mode: "active", preferLocalCache: true }
      warmHit = {
        header: makeFakeHeader(snapshot, rootCid, "cache", "bafycache1"),
        account: "acc-1",
      };
      const q1 = await fs.readSwarmFsSnapshot(env.context, REMOTE_SWARM_URL, {
        mode: "active",
        preferLocalCache: true,
      });
      expect(q1.source).toBe("cache");
      expect(lazySpy).toHaveBeenCalledTimes(1);
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(0);

      // 2. localHeader miss + { mode: "active", preferLocalCache: true }
      warmHit = undefined;
      swarmHeaderSpy.mockClear();
      const q2 = await fs.readSwarmFsSnapshot(env.context, REMOTE_SWARM_URL, {
        mode: "active",
        preferLocalCache: true,
      });
      expect(q2.source).toBe("network");
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(1);
      expect(swarmHeaderSpy).toHaveBeenCalledWith(
        env.context,
        REMOTE_SWARM_URL,
        false,
        "active",
      );

      // 3a. preferLocalCache omitted + { mode: "local-first" } -> uses localHeader
      warmHit = {
        header: makeFakeHeader(snapshot, rootCid, "cache", "bafycache2"),
        account: "acc-1",
      };
      localHeaderSpy.mockClear();
      swarmHeaderSpy.mockClear();
      const q3a = await fs.readSwarmFsSnapshot(env.context, REMOTE_SWARM_URL, {
        mode: "local-first",
      });
      expect(q3a.source).toBe("cache");
      expect(localHeaderSpy).toHaveBeenCalledTimes(1);
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(0);

      // 3b. preferLocalCache omitted + { mode: "active" } -> skips localHeader
      localHeaderSpy.mockClear();
      swarmHeaderSpy.mockClear();
      const q3b = await fs.readSwarmFsSnapshot(env.context, REMOTE_SWARM_URL, {
        mode: "active",
      });
      expect(q3b.source).toBe("network");
      expect(localHeaderSpy).toHaveBeenCalledTimes(0);
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(1);
      expect(swarmHeaderSpy).toHaveBeenCalledWith(
        env.context,
        REMOTE_SWARM_URL,
        false,
        "active",
      );

      // 4. forceRefresh: true bypasses localHeader and calls swarmHeader(true, "local-first")
      localHeaderSpy.mockClear();
      swarmHeaderSpy.mockClear();
      const q4 = await fs.readSwarmFsSnapshot(env.context, REMOTE_SWARM_URL, {
        mode: "local-first",
        preferLocalCache: true,
        forceRefresh: true,
      });
      expect(q4.source).toBe("network");
      expect(localHeaderSpy).toHaveBeenCalledTimes(0);
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(1);
      expect(swarmHeaderSpy).toHaveBeenCalledWith(
        env.context,
        REMOTE_SWARM_URL,
        true,
        "local-first",
      );
    } finally {
      await env.cleanup();
    }
  });

  // TC-P1
  it(
    "I14/I15/TC-P1: separates current payload and old history, versions identical Apps, and preserves publish errors",
    { tags: ["release-e2e"] },
    async () => {
      const env = createTestEnv();
      try {
        const oldContent = await createJsonBundle(env.store, NOTE_TYPE, {
          text: "v1",
        });
        const expectedArtifact = await createArtifactBundle(
          env.store,
          oldContent,
        );
        const newContent = await createJsonBundle(env.store, NOTE_TYPE, {
          text: "v2",
        });
        const appCid = await createAppBundle(env.store, "DirectApp");

        // 1. Missing swarm
        await expect(
          publish(env.context, newContent, { name: "docs/note" }),
        ).rejects.toThrow(
          "Publication requires a selected Swarm configuration URL or alias.",
        );

        // 2. Invalid/unready swarm fails in pointer pre-check without pinning content
        const pointerFailSpy = vi
          .spyOn(swarmFsTransport, "pointer")
          .mockRejectedValueOnce(new HostError("Swarm not ready."));
        await expect(
          publish(env.context, newContent, {
            swarm: REMOTE_SWARM_URL,
            name: "docs/note",
          }),
        ).rejects.toThrow("Swarm not ready.");
        expect(pointerFailSpy).toHaveBeenCalledTimes(1);
        expect(env.state.contentPins()).toHaveLength(0);
        pointerFailSpy.mockRestore();

        // Prepare remote v7 swarm with docs/note -> expectedArtifact and apps/direct -> appCid
        const { rootCid, snapshot } = await createV7RootSnapshot(
          env.store,
          undefined,
          [
            { path: "docs/note", cid: expectedArtifact },
            { path: "apps/direct", cid: appCid },
          ],
        );
        let currentSnapshot = snapshot;
        const headState = makeHeadState(rootCid);

        vi.spyOn(swarmFsTransport, "pointer").mockResolvedValue(headState.head);
        vi.spyOn(swarmFsTransport, "readSnapshot").mockImplementation(() =>
          Promise.resolve(currentSnapshot),
        );
        const writeSpy = vi
          .spyOn(swarmFsTransport, "writeNamesHead")
          .mockImplementation(async (_ctx, _url, head, nextRoot, prevCid) => {
            currentSnapshot = {
              ...currentSnapshot,
              stateBundle: { ...currentSnapshot.stateBundle!, cid: nextRoot },
            };
            return head.write(nextRoot, prevCid, "k");
          });
        const refreshSpy = vi
          .spyOn(swarmFsTransport, "swarmHeader")
          .mockImplementation(() =>
            Promise.resolve(
              makeFakeHeader(
                currentSnapshot,
                headState.getRoot(),
                "network",
                headState.getCid(),
              ),
            ),
          );
        vi.spyOn(swarmFsTransport, "invalidateSwarmHeader").mockImplementation(
          () => {},
        );

        const shallowCalls: Array<{
          recursiveRoots: string[];
          retainedRecursive: string[];
        }> = [];
        mockProvideShallow.fn = vi.fn(
          (
            _store: IpfsStore,
            opts: Parameters<
              typeof ContentProviderModule.provideShallowContent
            >[1],
          ) => {
            shallowCalls.push({
              recursiveRoots: [...opts.recursiveRoots],
              retainedRecursive: [...(opts.retainedRecursive ?? [])],
            });
            return Promise.resolve();
          },
        );

        // 3. snapshot && expect rejected
        await expect(
          publish(env.context, newContent, {
            swarm: REMOTE_SWARM_URL,
            name: "docs/note",
            snapshot: true,
            expect: expectedArtifact,
          }),
        ).rejects.toThrow("--snapshot was removed");

        // 4. Occupied Name without --expect or wrong --expect -> exitCode 3 EDIT_CONFLICT
        await expect(
          publish(env.context, newContent, {
            swarm: REMOTE_SWARM_URL,
            name: "docs/note",
          }),
        ).rejects.toMatchObject({
          exitCode: 3,
          code: "EDIT_CONFLICT",
          phase: "publication",
        });

        // 5. Normal publish with exact --expect -> recursiveRoots includes newContent, retainedRecursive does not
        const publishedArtifact = await publish(env.context, newContent, {
          swarm: REMOTE_SWARM_URL,
          name: "docs/note",
          expect: expectedArtifact,
        });
        expect(shallowCalls).toHaveLength(1);
        expect(shallowCalls[0]!.recursiveRoots).toContain(newContent);
        expect(shallowCalls[0]!.recursiveRoots).toContain(publishedArtifact);
        expect(shallowCalls[0]!.recursiveRoots).toContain(expectedArtifact);
        expect(shallowCalls[0]!.retainedRecursive).toContain(publishedArtifact);
        expect(shallowCalls[0]!.retainedRecursive).toContain(expectedArtifact);
        expect(shallowCalls[0]!.retainedRecursive).not.toContain(newContent);

        // Same payload still makes a new version with the exact direct Bundle tail.
        writeSpy.mockClear();
        const idempotentCid = await publish(env.context, appCid, {
          swarm: REMOTE_SWARM_URL,
          name: "apps/direct",
          expect: appCid,
        });
        expect(idempotentCid).not.toBe(appCid);
        expect(writeSpy).toHaveBeenCalledTimes(1);

        // 7a. Unconfirmed HEAD write error message
        writeSpy.mockRejectedValueOnce(new Error("socket hang up"));
        const unconfirmedErr = await publish(env.context, newContent, {
          swarm: REMOTE_SWARM_URL,
          name: "docs/err-unconfirmed",
        }).catch((err: unknown) => err);
        expect(unconfirmedErr).toBeInstanceOf(HostError);
        expect((unconfirmedErr as HostError).exitCode).toBe(1);
        expect((unconfirmedErr as HostError).code).toBe("HEAD_UNCONFIRMED");
        expect((unconfirmedErr as HostError).message).toContain(
          "HEAD publication unconfirmed:",
        );

        // 7b. Post-commit refresh error message
        refreshSpy.mockRejectedValueOnce(new Error("refresh timeout"));
        const staleErr = await publish(env.context, newContent, {
          swarm: REMOTE_SWARM_URL,
          name: "docs/err-stale",
        }).catch((err: unknown) => err);
        expect(staleErr).toBeInstanceOf(HostError);
        expect((staleErr as HostError).exitCode).toBe(1);
        expect((staleErr as HostError).code).toBe("PIN_STALE");
        expect((staleErr as HostError).message).toMatch(
          /^Publication committed as .*, but its HEAD\/subscription refresh failed:/,
        );

        // 7c. 8x 412 CAS conflicts -> HEAD is busy
        writeSpy.mockRejectedValue(
          new ScopeApiError(412, "cas_conflict", "conflict", undefined),
        );
        const busyErr = await publish(env.context, newContent, {
          swarm: REMOTE_SWARM_URL,
          name: "docs/err-busy",
        }).catch((err: unknown) => err);
        expect(busyErr).toBeInstanceOf(HostError);
        expect((busyErr as HostError).exitCode).toBe(1);
        expect((busyErr as HostError).message).toMatch(
          /^HEAD is busy; candidate .* remains retained\.$/,
        );
      } finally {
        await env.cleanup();
      }
    },
  );

  // TC-P2
  it(
    "I13/TC-P2: preserves legacy version publication format and enforces v7 protected root metadata",
    { tags: ["release-e2e"] },
    async () => {
      const env = createTestEnv();
      try {
        const oldMetaCid = await createJsonBundle(env.store, swarmMetaType, {
          templatePath: "ipab/templates",
          registryPath: "ipab/registry",
          skillPath: "ipab/skills",
        });
        const newMetaCid = await createJsonBundle(env.store, swarmMetaType, {
          templatePath: "ipab/templates-v2",
          registryPath: "ipab/registry",
          skillPath: "ipab/skills",
        });
        const noteCid = await createJsonBundle(env.store, NOTE_TYPE, {
          text: "hello",
        });

        // 1. Legacy v2-v6 snapshot: publish ipab META --expect OLD_META_CID succeeds
        const legacySnapshot: Snapshot = {
          v: 2,
          names: { ipab: CID.parse(oldMetaCid) },
        };
        const legacyHead = makeHeadState("bafylegacyroot");
        vi.spyOn(swarmFsTransport, "pointer").mockResolvedValue(
          legacyHead.head,
        );
        vi.spyOn(swarmFsTransport, "readSnapshot").mockResolvedValue(
          legacySnapshot,
        );
        const prepareLegacySpy = vi
          .spyOn(swarmFsTransport, "prepareNamesPublication")
          .mockResolvedValue("bafylegacyroot2");
        vi.spyOn(swarmFsTransport, "writeNamesHead").mockImplementation(
          async (_ctx, _url, head, nextRoot, prevCid) =>
            head.write(nextRoot, prevCid, "k"),
        );
        vi.spyOn(swarmFsTransport, "swarmHeader").mockResolvedValue(
          makeFakeHeader(legacySnapshot, "bafylegacyroot2", "network"),
        );

        const updatedMeta = await publish(env.context, newMetaCid, {
          swarm: REMOTE_SWARM_URL,
          name: "ipab",
          expect: oldMetaCid,
        });
        expect(updatedMeta).not.toBe(newMetaCid);
        expect(prepareLegacySpy).toHaveBeenCalledTimes(1);
        const passedNames = prepareLegacySpy.mock.calls[0]![3];
        expect(passedNames.ipab?.toString()).toBe(updatedMeta);

        // 2 & 3. v7 snapshot: normal path and `ipab` succeed; protected root metadata paths fail
        vi.restoreAllMocks();
        const { rootCid, snapshot } = await createV7RootSnapshot(env.store);
        let currentV7 = snapshot;
        const v7Head = makeHeadState(rootCid);

        vi.spyOn(swarmFsTransport, "pointer").mockResolvedValue(v7Head.head);
        vi.spyOn(swarmFsTransport, "readSnapshot").mockImplementation(() =>
          Promise.resolve(currentV7),
        );
        vi.spyOn(swarmFsTransport, "writeNamesHead").mockImplementation(
          async (_ctx, _url, head, nextRoot, prevCid) => {
            currentV7 = {
              ...currentV7,
              stateBundle: { ...currentV7.stateBundle!, cid: nextRoot },
            };
            return head.write(nextRoot, prevCid, "k");
          },
        );
        vi.spyOn(swarmFsTransport, "swarmHeader").mockImplementation(() =>
          Promise.resolve(
            makeFakeHeader(currentV7, v7Head.getRoot(), "network"),
          ),
        );
        vi.spyOn(swarmFsTransport, "invalidateSwarmHeader").mockImplementation(
          () => {},
        );
        mockProvideShallow.fn = vi.fn(async () => {});

        await expect(
          publish(env.context, noteCid, {
            swarm: REMOTE_SWARM_URL,
            name: "docs/readme",
          }),
        ).resolves.toBeTruthy();
        await expect(
          publish(env.context, noteCid, {
            swarm: REMOTE_SWARM_URL,
            name: "ipab",
          }),
        ).resolves.toBeTruthy();

        for (const forbidden of [
          ".bundle.yaml",
          ".bundle-type.yaml",
          "entry.json",
          "entry.json/child",
        ]) {
          await expect(
            publish(env.context, noteCid, {
              swarm: REMOTE_SWARM_URL,
              name: forbidden,
            }),
          ).rejects.toMatchObject({
            exitCode: 1,
            code: "PROTECTED_PATH",
          });
        }
      } finally {
        await env.cleanup();
      }
    },
  );

  // TC-P3
  it("TC-P3: routes unpublish through writeNamesHead (with CAS 412 retry, local compatibility, and exact error contracts)", async () => {
    const env = createTestEnv();
    try {
      const noteCid = await createJsonBundle(env.store, NOTE_TYPE, {
        text: "item",
      });
      const oldCid = await createArtifactBundle(env.store, noteCid);
      const wrongCid = await createArtifactBundle(env.store, noteCid);

      // 1. Missing swarm
      await expect(
        unpublish(env.context, { name: "demo/item", expect: oldCid }),
      ).rejects.toThrow(
        "Unpublish requires a selected Swarm configuration URL or alias.",
      );

      const { rootCid, snapshot } = await createV7RootSnapshot(
        env.store,
        undefined,
        [{ path: "demo/item", cid: oldCid }],
      );
      let currentSnapshot = snapshot;
      const headState = makeHeadState(rootCid);

      vi.spyOn(swarmFsTransport, "pointer").mockResolvedValue(headState.head);
      vi.spyOn(swarmFsTransport, "readSnapshot").mockImplementation(() =>
        Promise.resolve(currentSnapshot),
      );
      const writeNamesHeadSpy = vi
        .spyOn(swarmFsTransport, "writeNamesHead")
        .mockImplementation(async (_ctx, _url, head, nextRoot, prevCid) => {
          currentSnapshot = {
            ...currentSnapshot,
            stateBundle: { ...currentSnapshot.stateBundle!, cid: nextRoot },
          };
          return head.write(nextRoot, prevCid, "k");
        });
      const refreshSpy = vi
        .spyOn(swarmFsTransport, "swarmHeader")
        .mockImplementation(() =>
          Promise.resolve(
            makeFakeHeader(currentSnapshot, headState.getRoot(), "network"),
          ),
        );
      vi.spyOn(swarmFsTransport, "invalidateSwarmHeader").mockImplementation(
        () => {},
      );
      mockProvideShallow.fn = vi.fn(async () => {});

      // 2. Missing Name -> exitCode 1
      await expect(
        unpublish(env.context, {
          swarm: REMOTE_SWARM_URL,
          name: "demo/missing",
          expect: oldCid,
        }),
      ).rejects.toMatchObject({
        exitCode: 1,
        message: 'Name "demo/missing" is missing; nothing was removed.',
      });

      // 3. Mismatched --expect -> exitCode 3 EDIT_CONFLICT
      await expect(
        unpublish(env.context, {
          swarm: REMOTE_SWARM_URL,
          name: "demo/item",
          expect: wrongCid,
        }),
      ).rejects.toMatchObject({
        exitCode: 3,
        code: "EDIT_CONFLICT",
        phase: "publication",
      });

      // 4 & 5. CAS 412 retry then success via writeNamesHead
      writeNamesHeadSpy.mockRejectedValueOnce(
        new ScopeApiError(412, "cas_conflict", "retry", undefined),
      );
      const removed = await unpublish(env.context, {
        swarm: REMOTE_SWARM_URL,
        name: "demo/item",
        expect: oldCid,
      });
      expect(removed).toEqual({ name: "demo/item", targetCid: oldCid });
      expect(writeNamesHeadSpy).toHaveBeenCalledTimes(2);
      expect(
        await resolveSnapshotName(env.store, currentSnapshot, "demo/item"),
      ).toBeUndefined();

      // 7. Three error message contracts
      const { rootCid: root2, snapshot: snap2 } = await createV7RootSnapshot(
        env.store,
        undefined,
        [{ path: "demo/item", cid: oldCid }],
      );
      currentSnapshot = snap2;
      headState.setRoot(root2, "bafyhead-err");

      writeNamesHeadSpy.mockRejectedValueOnce(new Error("network down"));
      const unpubUnconfirmed = await unpublish(env.context, {
        swarm: REMOTE_SWARM_URL,
        name: "demo/item",
        expect: oldCid,
      }).catch((err: unknown) => err);
      expect(unpubUnconfirmed).toBeInstanceOf(HostError);
      expect((unpubUnconfirmed as HostError).exitCode).toBe(1);
      expect((unpubUnconfirmed as HostError).code).toBe("HEAD_UNCONFIRMED");
      expect((unpubUnconfirmed as HostError).message).toContain(
        "Unpublish unconfirmed:",
      );

      refreshSpy.mockRejectedValueOnce(new Error("refresh failed"));
      const unpubStale = await unpublish(env.context, {
        swarm: REMOTE_SWARM_URL,
        name: "demo/item",
        expect: oldCid,
      }).catch((err: unknown) => err);
      expect(unpubStale).toBeInstanceOf(HostError);
      expect((unpubStale as HostError).exitCode).toBe(1);
      expect((unpubStale as HostError).code).toBe("PIN_STALE");
      expect((unpubStale as HostError).message).toContain(
        "Unpublish committed, but HEAD/subscription refresh failed:",
      );

      currentSnapshot = snap2;
      headState.setRoot(root2, "bafyhead-busy");
      writeNamesHeadSpy.mockRejectedValue(
        new ScopeApiError(412, "cas_conflict", "busy", undefined),
      );
      await expect(
        unpublish(env.context, {
          swarm: REMOTE_SWARM_URL,
          name: "demo/item",
          expect: oldCid,
        }),
      ).rejects.toMatchObject({
        exitCode: 1,
        message: "HEAD is busy; retry unpublish.",
      });

      // 6. Local Swarm compatibility (real local pointer, no mocks)
      vi.restoreAllMocks();
      const localPublished = await publish(env.context, noteCid, {
        swarm: LOCAL_SWARM_URL,
        name: "local/item",
      });
      const localRemoved = await unpublish(env.context, {
        swarm: LOCAL_SWARM_URL,
        name: "local/item",
        expect: localPublished,
      });
      expect(localRemoved).toEqual({
        name: "local/item",
        targetCid: localPublished,
      });
    } finally {
      await env.cleanup();
    }
  });

  // TC-R1
  it("TC-R1: enforces exitCode 1 on register conflicts, idempotent no-op, and refreshAfterCommit: false", async () => {
    const env = createTestEnv();
    try {
      const schemaCid = (await encodeSchema(NOTE_TYPE)).cid.toString();
      const appA = await createAppBundle(env.store, "AppA");
      const appB = await createAppBundle(env.store, "AppB");
      const notAnApp = await createJsonBundle(env.store, NOTE_TYPE, {
        text: "not-app",
      });

      const { rootCid, snapshot } = await createV7RootSnapshot(env.store);
      let currentSnapshot = snapshot;
      const headState = makeHeadState(rootCid);

      vi.spyOn(swarmFsTransport, "pointer").mockResolvedValue(headState.head);
      vi.spyOn(swarmFsTransport, "readSnapshot").mockImplementation(() =>
        Promise.resolve(currentSnapshot),
      );
      const writeSpy = vi
        .spyOn(swarmFsTransport, "writeNamesHead")
        .mockImplementation(async (_ctx, _url, head, nextRoot, prevCid) => {
          currentSnapshot = {
            ...currentSnapshot,
            stateBundle: { ...currentSnapshot.stateBundle!, cid: nextRoot },
          };
          return head.write(nextRoot, prevCid, "k");
        });
      const refreshSpy = vi.spyOn(swarmFsTransport, "swarmHeader");
      vi.spyOn(swarmFsTransport, "invalidateSwarmHeader").mockImplementation(
        () => {},
      );
      const shallowSpy = vi.fn(() => Promise.resolve());
      mockProvideShallow.fn = shallowSpy;

      // 1. Set (schemaCid -> appA) succeeds with 0 post-commit swarmHeader calls
      await setSwarmAssociation(env.context, REMOTE_SWARM_URL, {
        schemaCid,
        appCid: appA,
        argv: ["%"],
      });
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledTimes(0);

      // 2. Idempotent set with same appA -> 0 writeNamesHead, 0 provideShallowContent
      writeSpy.mockClear();
      shallowSpy.mockClear();
      await setSwarmAssociation(env.context, REMOTE_SWARM_URL, {
        schemaCid,
        appCid: appA,
        argv: ["%"],
      });
      expect(writeSpy).toHaveBeenCalledTimes(0);
      expect(shallowSpy).toHaveBeenCalledTimes(0);

      // 3. Conflict without --replace -> exitCode 1, OPERATION_FAILED (NOT 3 / EDIT_CONFLICT)
      await expect(
        setSwarmAssociation(env.context, REMOTE_SWARM_URL, {
          schemaCid,
          appCid: appB,
          argv: ["%"],
        }),
      ).rejects.toMatchObject({
        exitCode: 1,
        code: "OPERATION_FAILED",
        message: "Schema has another association; use --replace.",
      });

      // 4. Domain validation rejects custom argv and non-App bundles before commit
      await expect(
        setSwarmAssociation(env.context, REMOTE_SWARM_URL, {
          schemaCid,
          appCid: appB,
          argv: ["--flag", "%"],
        }),
      ).rejects.toThrow("Custom per-association argv is unsupported.");
      await expect(
        setSwarmAssociation(env.context, REMOTE_SWARM_URL, {
          schemaCid,
          appCid: notAnApp,
          argv: ["%"],
        }),
      ).rejects.toThrow("Registry Names must directly reference an App Bundle");

      // 5. Replace with appB -> succeeds, still 0 post-commit refresh
      await setSwarmAssociation(
        env.context,
        REMOTE_SWARM_URL,
        { schemaCid, appCid: appB, argv: ["%"] },
        true,
      );
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledTimes(0);

      // 6. Remove succeeds (0 refreshes); second remove throws exitCode 1 OPERATION_FAILED
      await removeSwarmAssociation(env.context, REMOTE_SWARM_URL, schemaCid);
      expect(refreshSpy).toHaveBeenCalledTimes(0);
      await expect(
        removeSwarmAssociation(env.context, REMOTE_SWARM_URL, schemaCid),
      ).rejects.toMatchObject({
        exitCode: 1,
        code: "OPERATION_FAILED",
        message:
          "No association exists for this Schema. Run ipab register list --swarm URL_OR_ALIAS.",
      });
    } finally {
      await env.cleanup();
    }
  });

  // TC-R2
  it("TC-R2: performs single refresh on cache miss and matches v7 vs legacy registry discovery", async () => {
    const env = createTestEnv();
    try {
      const schemaA = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      const schemaB = (
        await encodeSchema({ contentType: "text/plain" })
      ).cid.toString();
      const schemaMissing = (
        await encodeSchema({ contentType: "text/markdown" })
      ).cid.toString();
      const appA = await createAppBundle(env.store, "AppA");
      const appB = await createAppBundle(env.store, "AppB");

      const { rootCid: v7Root, snapshot: v7Snap } = await createV7RootSnapshot(
        env.store,
        undefined,
        [
          { path: `ipab/registry/${schemaB}`, cid: appB },
          { path: `ipab/registry/${schemaA}`, cid: appA },
        ],
      );
      const metaCid = await createJsonBundle(env.store, swarmMetaType, {
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      });
      const legacySnap: Snapshot = {
        v: 2,
        names: {
          ipab: CID.parse(metaCid),
          [`ipab/registry/${schemaB}`]: CID.parse(appB),
          [`ipab/registry/${schemaA}`]: CID.parse(appA),
        },
      };
      const noMetaSnap: Snapshot = { v: 2, names: {} };

      // 1. swarmRegistrations refreshes once when cache lacks Meta and returns sorted list
      const regHeaderSpy = vi
        .spyOn(swarmFsTransport, "swarmHeader")
        .mockResolvedValueOnce(
          makeFakeHeader(noMetaSnap, "bafynometa", "cache"),
        )
        .mockResolvedValueOnce(makeFakeHeader(v7Snap, v7Root, "network"));

      const listed = await swarmRegistrations(env.context, REMOTE_SWARM_URL);
      expect(regHeaderSpy).toHaveBeenCalledTimes(2);
      expect(regHeaderSpy).toHaveBeenNthCalledWith(
        2,
        env.context,
        REMOTE_SWARM_URL,
        true,
        "active",
      );
      const expectedSorted = [
        { schemaCid: schemaA, appCid: appA, argv: ["%"] },
        { schemaCid: schemaB, appCid: appB, argv: ["%"] },
      ].sort((a, b) => a.schemaCid.localeCompare(b.schemaCid));
      expect(listed).toEqual(expectedSorted);

      // 2. swarmAssociation in local-first: cache miss triggers at most 1 refresh (hit & miss)
      const { rootCid: emptyV7Root, snapshot: emptyV7Snap } =
        await createV7RootSnapshot(env.store);
      vi.spyOn(swarmFsTransport, "localHeader").mockImplementation(() =>
        Promise.resolve({
          header: makeFakeHeader(emptyV7Snap, emptyV7Root, "cache"),
          account: "acc-1",
        }),
      );
      vi.spyOn(swarmFsTransport, "lazyPrivateSource").mockResolvedValue();

      regHeaderSpy.mockReset();
      regHeaderSpy.mockResolvedValue(makeFakeHeader(v7Snap, v7Root, "network"));
      const hitAfterRefresh = await swarmAssociation(
        env.context,
        REMOTE_SWARM_URL,
        schemaA,
        "local-first",
      );
      expect(hitAfterRefresh).toEqual({
        schemaCid: schemaA,
        appCid: appA,
        argv: ["%"],
      });
      expect(regHeaderSpy).toHaveBeenCalledTimes(1);

      regHeaderSpy.mockClear();
      const missAfterRefresh = await swarmAssociation(
        env.context,
        REMOTE_SWARM_URL,
        schemaMissing,
        "local-first",
      );
      expect(missAfterRefresh).toBeUndefined();
      expect(regHeaderSpy).toHaveBeenCalledTimes(1);

      // 3 & 4. active mode skips stale cache and returns identical results on v7 vs legacy
      regHeaderSpy.mockReset();
      regHeaderSpy.mockResolvedValueOnce(
        makeFakeHeader(v7Snap, v7Root, "network"),
      );
      const v7Found = await swarmAssociation(
        env.context,
        REMOTE_SWARM_URL,
        schemaB,
        "active",
      );

      regHeaderSpy.mockResolvedValueOnce(
        makeFakeHeader(legacySnap, "bafylegacy", "network"),
      );
      const legacyFound = await swarmAssociation(
        env.context,
        REMOTE_SWARM_URL,
        schemaB,
        "active",
      );
      expect(v7Found).toEqual(legacyFound);
      expect(v7Found).toEqual({
        schemaCid: schemaB,
        appCid: appB,
        argv: ["%"],
      });
    } finally {
      await env.cleanup();
    }
  });

  // TC-T1
  it("TC-T1: detects meta.templatePath drift across CAS 412 retries (exitCode 3) and preserves removeSwarmTemplate contracts", async () => {
    const env = createTestEnv();
    try {
      const tplA = await createTemplateBundle(env.store, "starter");
      const oldArtifact = await createArtifactBundle(env.store, tplA);
      const wrongCid = await createArtifactBundle(env.store, tplA);

      const { rootCid: rootV1, snapshot: snapV1 } = await createV7RootSnapshot(
        env.store,
        {
          templatePath: "templates",
          registryPath: "ipab/registry",
          skillPath: "ipab/skills",
        },
        [{ path: "templates/starter", cid: oldArtifact }],
      );
      const { rootCid: rootV2, snapshot: snapV2 } = await createV7RootSnapshot(
        env.store,
        {
          templatePath: "templates-v2",
          registryPath: "ipab/registry",
          skillPath: "ipab/skills",
        },
        [{ path: "templates-v2/starter", cid: oldArtifact }],
      );

      let currentSnap = snapV1;
      const headState = makeHeadState(rootV1);

      vi.spyOn(swarmFsTransport, "pointer").mockResolvedValue(headState.head);
      vi.spyOn(swarmFsTransport, "readSnapshot").mockImplementation(() =>
        Promise.resolve(currentSnap),
      );
      vi.spyOn(swarmFsTransport, "invalidateSwarmHeader").mockImplementation(
        () => {},
      );
      mockProvideShallow.fn = vi.fn(() => Promise.resolve());

      // 1. setSwarmTemplate drift after 412
      const writeSpy = vi
        .spyOn(swarmFsTransport, "writeNamesHead")
        .mockImplementationOnce(() => {
          currentSnap = snapV2;
          headState.setRoot(rootV2, "bafydrift");
          return Promise.reject(
            new ScopeApiError(412, "cas_conflict", "conflict", undefined),
          );
        });

      await expect(
        setSwarmTemplate(
          env.context,
          REMOTE_SWARM_URL,
          "starter",
          tplA,
          oldArtifact,
        ),
      ).rejects.toMatchObject({
        exitCode: 3,
        code: "EDIT_CONFLICT",
        phase: "publication",
        message:
          "Template Meta path changed during publication; inspect and retry. Content remains pinned.",
      });
      expect(writeSpy).toHaveBeenCalledTimes(1);

      // 2. removeSwarmTemplate drift after 412
      currentSnap = snapV1;
      headState.setRoot(rootV1, "bafyhead1");
      writeSpy.mockReset();
      writeSpy.mockImplementationOnce(() => {
        currentSnap = snapV2;
        headState.setRoot(rootV2, "bafydrift2");
        return Promise.reject(
          new ScopeApiError(412, "cas_conflict", "conflict", undefined),
        );
      });

      await expect(
        removeSwarmTemplate(
          env.context,
          REMOTE_SWARM_URL,
          "starter",
          oldArtifact,
        ),
      ).rejects.toMatchObject({
        exitCode: 3,
        code: "EDIT_CONFLICT",
        phase: "publication",
        message:
          "Template Meta path changed during removal; inspect and retry.",
      });
      expect(writeSpy).toHaveBeenCalledTimes(1);

      // 3. Normal removeSwarmTemplate + missing + wrong expect + 3 error contracts
      currentSnap = snapV1;
      headState.setRoot(rootV1, "bafyhead-ok");
      writeSpy.mockReset();
      writeSpy.mockImplementation(
        async (_ctx, _url, head, nextRoot, prevCid) => {
          currentSnap = {
            ...currentSnap,
            stateBundle: { ...currentSnap.stateBundle!, cid: nextRoot },
          };
          return head.write(nextRoot, prevCid, "k");
        },
      );
      const refreshSpy = vi
        .spyOn(swarmFsTransport, "swarmHeader")
        .mockImplementation(() =>
          Promise.resolve(
            makeFakeHeader(currentSnap, headState.getRoot(), "network"),
          ),
        );

      await expect(
        removeSwarmTemplate(
          env.context,
          REMOTE_SWARM_URL,
          "missing",
          oldArtifact,
        ),
      ).rejects.toMatchObject({
        exitCode: 1,
        message:
          'Template Name "templates/missing" is missing; nothing was removed.',
      });

      await expect(
        removeSwarmTemplate(env.context, REMOTE_SWARM_URL, "starter", wrongCid),
      ).rejects.toMatchObject({
        exitCode: 3,
        code: "EDIT_CONFLICT",
        phase: "publication",
      });

      const removed = await removeSwarmTemplate(
        env.context,
        REMOTE_SWARM_URL,
        "starter",
        oldArtifact,
      );
      expect(removed).toMatchObject({
        swarm: REMOTE_SWARM_URL,
        templatePath: "templates",
        metaCid: rootV1,
        selector: "starter",
        name: "templates/starter",
        targetCid: oldArtifact,
      });

      // Three commit error contracts
      currentSnap = snapV1;
      headState.setRoot(rootV1, "bafyhead-e1");
      writeSpy.mockRejectedValueOnce(new Error("boom"));
      const tplUnconfirmed = await removeSwarmTemplate(
        env.context,
        REMOTE_SWARM_URL,
        "starter",
        oldArtifact,
      ).catch((err: unknown) => err);
      expect(tplUnconfirmed).toBeInstanceOf(HostError);
      expect((tplUnconfirmed as HostError).exitCode).toBe(1);
      expect((tplUnconfirmed as HostError).code).toBe("HEAD_UNCONFIRMED");
      expect((tplUnconfirmed as HostError).message).toContain(
        "Template removal unconfirmed:",
      );

      refreshSpy.mockRejectedValueOnce(new Error("stale"));
      const tplStale = await removeSwarmTemplate(
        env.context,
        REMOTE_SWARM_URL,
        "starter",
        oldArtifact,
      ).catch((err: unknown) => err);
      expect(tplStale).toBeInstanceOf(HostError);
      expect((tplStale as HostError).exitCode).toBe(1);
      expect((tplStale as HostError).code).toBe("PIN_STALE");
      expect((tplStale as HostError).message).toContain(
        "Template removal committed, but HEAD/subscription refresh failed:",
      );

      currentSnap = snapV1;
      headState.setRoot(rootV1, "bafyhead-busy");
      writeSpy.mockRejectedValue(
        new ScopeApiError(412, "cas_conflict", "busy", undefined),
      );
      await expect(
        removeSwarmTemplate(
          env.context,
          REMOTE_SWARM_URL,
          "starter",
          oldArtifact,
        ),
      ).rejects.toMatchObject({
        exitCode: 1,
        message: "HEAD is busy; retry the template removal.",
      });
    } finally {
      await env.cleanup();
    }
  });

  // TC-T2
  it("TC-T2: lists multi-level nested templates with stopAtBundle: true and resolves selectors with warm-cache fallback", async () => {
    const env = createTestEnv();
    try {
      const tplNode = await createTemplateBundle(env.store, "node");
      const tplStarter = await createTemplateBundle(env.store, "starter");
      const artNode = await createArtifactBundle(env.store, tplNode);
      const artStarter = await createArtifactBundle(env.store, tplStarter);

      const { rootCid: v7Root, snapshot: v7Snap } = await createV7RootSnapshot(
        env.store,
        undefined,
        [
          { path: "ipab/templates/team/node", cid: artNode },
          { path: "ipab/templates/org/app/starter", cid: artStarter },
        ],
      );
      const metaCid = await createJsonBundle(env.store, swarmMetaType, {
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      });
      const legacySnap: Snapshot = {
        v: 2,
        names: {
          ipab: CID.parse(metaCid),
          "ipab/templates/team/node": CID.parse(artNode),
          "ipab/templates/org/app/starter": CID.parse(artStarter),
        },
      };

      // 1. Both v7 and legacy list multi-level nested paths without exposing bundle internals
      const swarmHeaderSpy = vi
        .spyOn(swarmFsTransport, "swarmHeader")
        .mockResolvedValueOnce(makeFakeHeader(v7Snap, v7Root, "network"))
        .mockResolvedValueOnce(
          makeFakeHeader(legacySnap, "bafylegacy", "network"),
        );
      vi.spyOn(swarmFsTransport, "localHeader").mockResolvedValue(undefined);
      vi.spyOn(swarmFsTransport, "lazyPrivateSource").mockResolvedValue();

      const v7List = await swarmTemplates(env.context, REMOTE_SWARM_URL);
      expect(v7List.map((item) => item.selector)).toEqual([
        "org/app/starter",
        "team/node",
      ]);

      const legacyList = await swarmTemplates(env.context, REMOTE_SWARM_URL);
      expect(legacyList.map((item) => item.selector)).toEqual([
        "org/app/starter",
        "team/node",
      ]);

      // 2. Exact selector lookup unpacks artifactValue
      swarmHeaderSpy.mockResolvedValueOnce(
        makeFakeHeader(v7Snap, v7Root, "network"),
      );
      const selected = await swarmTemplates(
        env.context,
        REMOTE_SWARM_URL,
        "team/node",
      );
      expect(selected).toHaveLength(1);
      expect(selected[0]!.targetCid).toBe(artNode);
      expect(selected[0]!.name).toBe("ipab/templates/team/node");

      // 3. resolveTemplateSelector: warm hit (0 remote), miss -> 1 forced refresh, still missing -> throws
      vi.spyOn(swarmFsTransport, "localHeader").mockImplementation(() =>
        Promise.resolve({
          header: makeFakeHeader(v7Snap, v7Root, "cache"),
          account: "acc-1",
        }),
      );
      swarmHeaderSpy.mockReset();
      swarmHeaderSpy.mockResolvedValue(
        makeFakeHeader(v7Snap, v7Root, "network"),
      );

      const resolvedWarm = await resolveTemplateSelector(
        env.context,
        "team/node",
        REMOTE_SWARM_URL,
      );
      expect(resolvedWarm).toBe(tplNode);
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(0);

      await expect(
        resolveTemplateSelector(
          env.context,
          "nonexistent/tpl",
          REMOTE_SWARM_URL,
        ),
      ).rejects.toThrow(
        'Template Name "ipab/templates/nonexistent/tpl" was not found after refreshing HEAD.',
      );
      expect(swarmHeaderSpy).toHaveBeenCalledTimes(1);

      // 4. Delete org/app/starter on local Swarm, preserving team/node
      vi.restoreAllMocks();
      await setSwarmTemplate(
        env.context,
        LOCAL_SWARM_URL,
        "team/node",
        tplNode,
      );
      const setStarter = await setSwarmTemplate(
        env.context,
        LOCAL_SWARM_URL,
        "org/app/starter",
        tplStarter,
      );
      await removeSwarmTemplate(
        env.context,
        LOCAL_SWARM_URL,
        "org/app/starter",
        setStarter.targetCid,
      );
      const remaining = await swarmTemplates(env.context, LOCAL_SWARM_URL);
      const remainingSelectors = remaining.map((item) => item.selector);
      expect(remainingSelectors).toContain("team/node");
      expect(remainingSelectors).not.toContain("org/app/starter");
    } finally {
      await env.cleanup();
    }
  });

  // TC-S1
  it("TC-S1: refreshes swarmSkills once on cache-hit missing requested items and preserves all domain validations", async () => {
    const env = createTestEnv();
    try {
      const skillA = await createSkillBundle(env.store, "skill-a");
      const skillB = await createSkillBundle(env.store, "skill-b");
      const artA = await createArtifactBundle(env.store, skillA);
      const artB = await createArtifactBundle(env.store, skillB);
      const owner = "test-skills-owner";

      const { rootCid: cachedRoot, snapshot: cachedSnap } =
        await createV7RootSnapshot(env.store, undefined, [
          { path: "ipab/skills/global/skill-a", cid: artA },
        ]);
      const { rootCid: freshRoot, snapshot: freshSnap } =
        await createV7RootSnapshot(env.store, undefined, [
          { path: "ipab/skills/global/skill-a", cid: artA },
          { path: "ipab/skills/global/skill-b", cid: artB },
        ]);

      vi.spyOn(swarmFsTransport, "localHeader").mockImplementation(() =>
        Promise.resolve({
          header: makeFakeHeader(cachedSnap, cachedRoot, "cache"),
          account: "acc-1",
        }),
      );
      vi.spyOn(swarmFsTransport, "lazyPrivateSource").mockResolvedValue();
      const refreshSpy = vi
        .spyOn(swarmFsTransport, "swarmHeader")
        .mockResolvedValue(makeFakeHeader(freshSnap, freshRoot, "network"));

      // 1. Requested missing skill-b triggers 1 forced refresh and succeeds
      const found = await swarmSkills(
        env.context,
        REMOTE_SWARM_URL,
        ["skill-a", "skill-b"],
        owner,
      );
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(found.map((s) => s.identity)).toEqual(["skill-a", "skill-b"]);

      // 2. Requested missing skill-c triggers 1 forced refresh then throws
      refreshSpy.mockClear();
      await expect(
        swarmSkills(
          env.context,
          REMOTE_SWARM_URL,
          ["skill-a", "skill-c"],
          owner,
        ),
      ).rejects.toThrow(
        "Skill identities or shared Names not found under ipab/skills/global: skill-c.",
      );
      expect(refreshSpy).toHaveBeenCalledTimes(1);

      // 3a. Missing skillPath on stateBundle vs legacy Meta
      const noSkillStateCid = await createJsonBundle(
        env.store,
        legacySwarmMetaType,
        { templatePath: "ipab/templates", registryPath: "ipab/registry" },
      );
      const noSkillStateSnap: Snapshot = {
        v: 2,
        names: {},
        stateBundle: {
          meta: {
            templatePath: "ipab/templates",
            registryPath: "ipab/registry",
          },
          cid: noSkillStateCid,
        },
      };
      vi.spyOn(swarmFsTransport, "localHeader").mockResolvedValue(undefined);
      refreshSpy.mockResolvedValueOnce(
        makeFakeHeader(noSkillStateSnap, noSkillStateCid, "network"),
      );
      await expect(
        swarmSkills(env.context, REMOTE_SWARM_URL, [], owner),
      ).rejects.toThrow("earlier exact State Bundle type without skillPath");

      const legacyMetaNoSkill = await createJsonBundle(
        env.store,
        legacySwarmMetaType,
        { templatePath: "ipab/templates", registryPath: "ipab/registry" },
      );
      const legacySnapNoSkill: Snapshot = {
        v: 2,
        names: { ipab: CID.parse(legacyMetaNoSkill) },
      };
      refreshSpy.mockResolvedValueOnce(
        makeFakeHeader(legacySnapNoSkill, "bafylegacynoskill", "network"),
      );
      await expect(
        swarmSkills(env.context, REMOTE_SWARM_URL, [], owner),
      ).rejects.toThrow("legacy exact Meta type without skillPath");

      // 3b. Nested skill path rejected
      const fullMetaCid = await createJsonBundle(env.store, swarmMetaType, {
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      });
      const nestedLegacySnap: Snapshot = {
        v: 2,
        names: {
          ipab: CID.parse(fullMetaCid),
          "ipab/skills/global/nested/skill": CID.parse(artA),
        },
      };
      refreshSpy.mockResolvedValueOnce(
        makeFakeHeader(nestedLegacySnap, "bafynested", "network"),
      );
      await expect(
        swarmSkills(env.context, REMOTE_SWARM_URL, [], owner),
      ).rejects.toThrow(
        'Skill Name "ipab/skills/global/nested/skill" must be flat under ipab/skills/global.',
      );

      // 3c. Non-skill schema rejected
      const notSkill = await createJsonBundle(env.store, NOTE_TYPE, {
        text: "bad",
      });
      const { rootCid: badSchemaRoot, snapshot: badSchemaSnap } =
        await createV7RootSnapshot(env.store, undefined, [
          { path: "ipab/skills/global/bad", cid: notSkill },
        ]);
      refreshSpy.mockResolvedValueOnce(
        makeFakeHeader(badSchemaSnap, badSchemaRoot, "network"),
      );
      await expect(
        swarmSkills(env.context, REMOTE_SWARM_URL, [], owner),
      ).rejects.toThrow(
        'Name "ipab/skills/global/bad" is not an exact Skill type Bundle.',
      );

      // 3d. Skill Bundle with non-SKILL.md entry rejected by skillIdentity
      const badEntrySkill = await importTreeBundle(env.store, [
        [
          ".bundle.yaml",
          stringify({
            title: "bad-entry",
            type: ".bundle-type.yaml",
            entry: "OTHER.md",
          }),
        ],
        [".bundle-type.yaml", stringify(skillType)],
        [
          "OTHER.md",
          "---\nname: bad-entry\ndescription: Wrong entry filename\n---\n\n# body\n",
        ],
      ]);
      const { rootCid: badFmRoot, snapshot: badFmSnap } =
        await createV7RootSnapshot(env.store, undefined, [
          { path: "ipab/skills/global/bad-fm", cid: badEntrySkill },
        ]);
      refreshSpy.mockResolvedValueOnce(
        makeFakeHeader(badFmSnap, badFmRoot, "network"),
      );
      await expect(
        swarmSkills(env.context, REMOTE_SWARM_URL, [], owner),
      ).rejects.toThrow(
        "Skill must use the exact Skill type and a validated root SKILL.md entry.",
      );

      // 3e. Duplicate skill identity in same Swarm rejected
      const { rootCid: dupRoot, snapshot: dupSnap } =
        await createV7RootSnapshot(env.store, undefined, [
          { path: "ipab/skills/global/one", cid: artA },
          { path: "ipab/skills/global/two", cid: artA },
        ]);
      refreshSpy.mockResolvedValueOnce(
        makeFakeHeader(dupSnap, dupRoot, "network"),
      );
      await expect(
        swarmSkills(env.context, REMOTE_SWARM_URL, [], owner),
      ).rejects.toThrow(
        'Duplicate Skill installation name "skill-a" in this Swarm.',
      );
    } finally {
      await env.cleanup();
    }
  });

  // TC-S2
  it("TC-S2: preserves complete Store retention ownership for swarmSkills on both v7 and legacy snapshots", async () => {
    const env = createTestEnv();
    try {
      const skillA = await createSkillBundle(env.store, "skill-a");
      const skillB = await createSkillBundle(env.store, "skill-b");
      const artA = await createArtifactBundle(env.store, skillA);
      const artB = await createArtifactBundle(env.store, skillB);
      const owner = "skills-retention-owner";

      // 1. v7 snapshot retention
      const { rootCid: v7Root, snapshot: v7Snap } = await createV7RootSnapshot(
        env.store,
        undefined,
        [
          { path: "ipab/skills/global/a", cid: artA },
          { path: "ipab/skills/global/b", cid: artB },
        ],
      );
      vi.spyOn(swarmFsTransport, "localHeader").mockResolvedValue(undefined);
      const headerSpy = vi
        .spyOn(swarmFsTransport, "swarmHeader")
        .mockResolvedValueOnce(makeFakeHeader(v7Snap, v7Root, "network"));

      const retainDirectSpy = vi.spyOn(env.store, "retainDirect");
      const confirmDirectSpy = vi.spyOn(env.store, "confirmDirectRetained");
      const registerOwnerSpy = vi.spyOn(env.store, "registerOwnerAsync");
      const retainSpy = vi.spyOn(env.store, "retain");

      const v7Result = await swarmSkills(
        env.context,
        REMOTE_SWARM_URL,
        [],
        owner,
      );
      expect(v7Result).toHaveLength(2);
      expect(retainDirectSpy).toHaveBeenCalledWith(owner, [v7Root]);
      expect(confirmDirectSpy).toHaveBeenCalledWith(owner, [v7Root]);
      expect(registerOwnerSpy).toHaveBeenCalledWith(
        owner,
        expect.arrayContaining([artA, artB]),
      );
      expect(retainSpy).toHaveBeenCalledWith(
        owner,
        expect.arrayContaining([artA, artB]),
      );

      // 2. Legacy snapshot retention
      retainDirectSpy.mockClear();
      registerOwnerSpy.mockClear();
      retainSpy.mockClear();
      const metaCid = await createJsonBundle(env.store, swarmMetaType, {
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      });
      const legacySnap: Snapshot = {
        v: 2,
        names: {
          ipab: CID.parse(metaCid),
          "ipab/skills/global/a": CID.parse(artA),
          "ipab/skills/global/b": CID.parse(artB),
        },
      };
      headerSpy.mockResolvedValueOnce(
        makeFakeHeader(legacySnap, "bafylegacy", "network"),
      );

      const legacyResult = await swarmSkills(
        env.context,
        REMOTE_SWARM_URL,
        [],
        owner,
      );
      expect(legacyResult).toHaveLength(2);
      expect(retainDirectSpy).not.toHaveBeenCalled();
      expect(retainSpy).toHaveBeenCalledWith(
        owner,
        expect.arrayContaining([metaCid]),
      );
      expect(registerOwnerSpy).toHaveBeenCalledWith(
        owner,
        expect.arrayContaining([metaCid, artA, artB]),
      );
    } finally {
      await env.cleanup();
    }
  });
});

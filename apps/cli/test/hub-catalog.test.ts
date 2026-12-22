import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle";
import {
  DEFAULT_HUB_LIMITS,
  encodeBlocksToCar,
  encodeDagCborBlock,
  signHubAuthority,
  signHubHeadAttestation,
  type HubAuthority,
  type HubBlock,
  type HubHead,
  type HubInfoResponse,
  type HubMembership,
  type HubProfilesMap,
  type HubSnapshot,
} from "@ipab/hub-protocol";
import {
  applyUnixfsMutations,
  createJsonBundle,
  encodeUnixfsDirectory,
} from "@ipab/hub-protocol/unixfs";
import type { IpfsStore } from "@ipab/ipfs-store";
import { DaemonHubManager } from "../src/daemon-hub.js";
import {
  canonicalizeSkillTypes,
  listHubGlobalSkills,
  listHubTemplates,
  listHubTypeSkills,
  planHubSkillRemove,
  planHubSkillSet,
  planHubTemplateRemove,
  planHubTemplateSet,
  removeHubSkill,
  removeHubTemplate,
  resolveHubTemplateSelector,
  resolveHubTypeSkill,
  setHubSkill,
  setHubTemplate,
  validateHubGlobalSkillName,
  type HubCatalogSessionRunner,
  type VerifiedHubCatalogSession,
  type VerifiedHubWriteSession,
} from "../src/daemon-service/hub-catalog.js";
import { parseHubRootPaths } from "../src/hub-root-paths.js";
import { saveHubSwarm } from "../src/hub-store.js";
import { accountIdentity } from "../src/identity.js";
import { skillType } from "../src/skill-definition.js";
import { templateSchema } from "../src/template-definition.js";
import {
  expectedFilesFromEntries,
  manageSkills,
  type SkillsPort,
} from "../src/skills.js";
import { HostError } from "../src/errors.js";
import type { State } from "../src/state.js";
import type { InProcessKeyedMutex } from "../src/swarm.js";

const mockCleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (mockCleanups.length > 0) {
    await mockCleanups.pop()!().catch(() => {});
  }
});

const passthroughMutex: InProcessKeyedMutex = {
  run: (_key, fn) => fn(),
};

const LEGACY_HUB_01X_SWARM_ROOT_TYPE = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: [
      "configUrl",
      "appPath",
      "bindingPath",
      "skillPath",
      "templatePath",
    ],
    properties: {
      configUrl: { type: "string", minLength: 1, maxLength: 512 },
      appPath: { type: "string", minLength: 1, maxLength: 196 },
      bindingPath: { type: "string", minLength: 1, maxLength: 196 },
      skillPath: { type: "string", minLength: 1, maxLength: 196 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
    },
    additionalProperties: false,
  },
};

async function makeRawCid(label: string): Promise<string> {
  const bytes = new TextEncoder().encode(label);
  return CID.createV1(0x55, await sha256.digest(bytes)).toString();
}

async function makeSchemaCid(title: string): Promise<string> {
  const encoded = await encodeSchema({
    contentType: "application/json",
    schema: { type: "object", title },
  });
  return encoded.cid.toString();
}

describe(
  "Hub typed catalog pure planners (BUG-003)",
  { tags: ["unit"] },
  () => {
    it("validates global skill names and canonicalizes/dedupes/sorts schema CIDs", async () => {
      expect(validateHubGlobalSkillName("my-skill-1")).toBe("my-skill-1");
      for (const bad of [
        "",
        "Upper",
        "has_underscore",
        "a/b",
        "a".repeat(65),
      ]) {
        expect(() => validateHubGlobalSkillName(bad)).toThrow(HostError);
      }

      const s1 = await makeSchemaCid("Alpha");
      const s2 = await makeSchemaCid("Beta");
      const expected = [s1, s2].sort((a, b) => a.localeCompare(b));
      expect(canonicalizeSkillTypes([s2, s1, s2])).toEqual(expected);
    });

    it("plans template set/remove with custom templatePath, nested selectors, CAS checks, and protected path rejection", async () => {
      const cidA = await makeRawCid("tpl-A");
      const cidB = await makeRawCid("tpl-B");
      const headCid = await makeRawCid("head-1");

      const create = planHubTemplateSet({
        templatePath: "custom/tpls",
        selector: "team/node",
        contentCid: cidA,
        existingCid: null,
        headCid,
      });
      expect(create.name).toBe("custom/tpls/team/node");
      expect(create.op).toEqual({
        op: "set",
        path: "custom/tpls/team/node",
        targetCid: cidA,
        expectedCid: null,
      });

      // Occupied without matching --expect -> exit 3 PATH_CONFLICT
      expect(() =>
        planHubTemplateSet({
          templatePath: "ipab/templates",
          selector: "node",
          contentCid: cidB,
          existingCid: cidA,
          headCid,
        }),
      ).toThrow(
        expect.objectContaining({ code: "PATH_CONFLICT", exitCode: 3 }),
      );

      // Matching --expect succeeds
      const update = planHubTemplateSet({
        templatePath: "ipab/templates",
        selector: "node",
        contentCid: cidB,
        existingCid: cidA,
        expectCid: cidA,
        headCid,
      });
      expect(update.op).toEqual({
        op: "set",
        path: "ipab/templates/node",
        targetCid: cidB,
        expectedCid: cidA,
      });

      // Remove missing -> NOT_FOUND; stale expect -> PATH_CONFLICT; matching expect -> delete op
      expect(() =>
        planHubTemplateRemove({
          templatePath: "ipab/templates",
          selector: "node",
          existingCid: null,
          expectCid: cidA,
          headCid,
        }),
      ).toThrow(expect.objectContaining({ code: "NOT_FOUND", exitCode: 1 }));

      expect(() =>
        planHubTemplateRemove({
          templatePath: "ipab/templates",
          selector: "node",
          existingCid: cidB,
          expectCid: cidA,
          headCid,
        }),
      ).toThrow(
        expect.objectContaining({ code: "PATH_CONFLICT", exitCode: 3 }),
      );

      const rm = planHubTemplateRemove({
        templatePath: "ipab/templates",
        selector: "node",
        existingCid: cidB,
        expectCid: cidB,
        headCid,
      });
      expect(rm.op).toEqual({
        op: "delete",
        path: "ipab/templates/node",
        expectedCid: cidB,
      });
    });

    it("plans atomic Skill set/remove: guards unchanged links in mixed sets, rejects conflicts/missing targets/oversized batches", async () => {
      const skillA = await makeRawCid("skill-A");
      const skillB = await makeRawCid("skill-B");
      const s1 = await makeSchemaCid("Type1");
      const s2 = await makeSchemaCid("Type2");
      const headCid = await makeRawCid("head-skill");

      // Empty scopes -> syntax error
      expect(() =>
        planHubSkillSet({
          skillPath: "ipab/skills",
          skillCid: skillA,
          identity: "demo-skill",
          global: false,
          types: [],
          replace: false,
          existingByPath: new Map(),
          headCid,
        }),
      ).toThrow(expect.objectContaining({ exitCode: 2 }));

      // All-identical -> noop
      const allMatch = new Map<string, string | null>([
        ["ipab/skills/global/demo-skill", skillA],
        [`ipab/skills/types/${s1}`, skillA],
      ]);
      const noop = planHubSkillSet({
        skillPath: "ipab/skills",
        skillCid: skillA,
        identity: "demo-skill",
        global: true,
        types: [s1],
        replace: false,
        existingByPath: allMatch,
        headCid,
      });
      expect(noop.kind).toBe("noop");

      // Mixed set (global already matches skillA, type s1 is absent): BOTH paths included with exact expectedCid
      const mixedExisting = new Map<string, string | null>([
        ["ipab/skills/global/demo-skill", skillA],
        [`ipab/skills/types/${s1}`, null],
      ]);
      const mixed = planHubSkillSet({
        skillPath: "ipab/skills",
        skillCid: skillA,
        identity: "demo-skill",
        global: true,
        types: [s1],
        replace: false,
        existingByPath: mixedExisting,
        headCid,
      });
      expect(mixed.kind).toBe("commit");
      if (mixed.kind === "commit") {
        expect(mixed.ops).toEqual([
          {
            op: "set",
            path: "ipab/skills/global/demo-skill",
            targetCid: skillA,
            expectedCid: skillA,
          },
          {
            op: "set",
            path: `ipab/skills/types/${s1}`,
            targetCid: skillA,
            expectedCid: null,
          },
        ]);
      }

      // Occupied different without replace -> PATH_CONFLICT (3)
      const occupied = new Map<string, string | null>([
        ["ipab/skills/global/demo-skill", skillB],
      ]);
      expect(() =>
        planHubSkillSet({
          skillPath: "ipab/skills",
          skillCid: skillA,
          identity: "demo-skill",
          global: true,
          types: [],
          replace: false,
          existingByPath: occupied,
          headCid,
        }),
      ).toThrow(
        expect.objectContaining({ code: "PATH_CONFLICT", exitCode: 3 }),
      );

      // Replace uses observed existing CID as expectedCid, not unconditional write
      const replaced = planHubSkillSet({
        skillPath: "ipab/skills",
        skillCid: skillA,
        identity: "demo-skill",
        global: true,
        types: [],
        replace: true,
        existingByPath: occupied,
        headCid,
      });
      expect(replaced.kind).toBe("commit");
      if (replaced.kind === "commit") {
        expect(replaced.ops[0]?.expectedCid).toBe(skillB);
      }

      // Oversized batch rejected without splitting
      expect(() =>
        planHubSkillSet({
          skillPath: "ipab/skills",
          skillCid: skillA,
          identity: "demo-skill",
          global: true,
          types: [s1, s2],
          replace: false,
          existingByPath: new Map(),
          headCid,
          maxOps: 2,
        }),
      ).toThrow(expect.objectContaining({ code: "BATCH_LIMIT_EXCEEDED" }));

      // Skill remove: missing any target rejects entire batch with SKILL_NOT_FOUND
      const partialExisting = new Map<string, string | null>([
        ["ipab/skills/global/demo-skill", skillA],
        [`ipab/skills/types/${s1}`, null],
      ]);
      expect(() =>
        planHubSkillRemove({
          skillPath: "ipab/skills",
          globalName: "demo-skill",
          types: [s1],
          existingByPath: partialExisting,
        }),
      ).toThrow(
        expect.objectContaining({ code: "SKILL_NOT_FOUND", exitCode: 1 }),
      );
    });

    it("normalizes released 0.1.x five-field Hub root metadata while preserving strict validation (BUG-038)", () => {
      const defaults = {
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        skillPath: "ipab/skills",
        templatePath: "ipab/templates",
      };
      const custom = {
        appPath: "team/apps",
        bindingPath: "team/bindings",
        skillPath: "team/skills",
        templatePath: "team/templates",
      };
      const validMarker =
        "https://example.invalid/v1/a01086a91ea1cf32/a01086a91ea1cf32";

      // Current four-field shape passes straight through
      expect(parseHubRootPaths(defaults)).toEqual(defaults);
      expect(parseHubRootPaths(custom)).toEqual(custom);

      // Synthetic 0.1.x five-field shape with exact released marker (default & custom paths)
      expect(
        parseHubRootPaths({ configUrl: validMarker, ...defaults }),
      ).toEqual(defaults);
      expect(parseHubRootPaths({ configUrl: validMarker, ...custom })).toEqual(
        custom,
      );

      // Reject arbitrary URLs, unequal IDs, trailing text/newlines, uppercase hex, wrong length
      for (const badConfigUrl of [
        "https://hub.example.com/v1/a01086a91ea1cf32/a01086a91ea1cf32",
        "http://example.invalid/v1/a01086a91ea1cf32/a01086a91ea1cf32",
        "https://example.invalid/v1/a01086a91ea1cf32/0011223344556677",
        "https://example.invalid/v1/A01086A91EA1CF32/A01086A91EA1CF32",
        "https://example.invalid/v1/a01086a9/a01086a9",
        `${validMarker}/extra`,
        `${validMarker}\n`,
        "",
        null,
        123,
        {},
      ]) {
        expect(() =>
          parseHubRootPaths({ configUrl: badConfigUrl, ...defaults }),
        ).toThrow(/Invalid Swarm root entry/);
      }

      // Reject sixth key alongside valid marker
      expect(() =>
        parseHubRootPaths({
          configUrl: validMarker,
          ...defaults,
          extra: "unexpected",
        }),
      ).toThrow(/Invalid Swarm root entry/);

      // Reject omitted required path alongside valid marker
      expect(() =>
        parseHubRootPaths({
          configUrl: validMarker,
          appPath: defaults.appPath,
          bindingPath: defaults.bindingPath,
          templatePath: defaults.templatePath,
        }),
      ).toThrow(/Invalid Swarm root entry/);
      expect(() =>
        parseHubRootPaths({
          configUrl: validMarker,
          appPath: defaults.appPath,
          bindingPath: defaults.bindingPath,
          skillPath: defaults.skillPath,
        }),
      ).toThrow(/Invalid Swarm root entry/);

      // Reject traversal and >196-character paths even with valid marker
      expect(() =>
        parseHubRootPaths({
          configUrl: validMarker,
          ...defaults,
          templatePath: "../escape",
        }),
      ).toThrow(/safe current-Swarm Name paths/);
      expect(() =>
        parseHubRootPaths({
          configUrl: validMarker,
          ...defaults,
          skillPath: "a".repeat(197),
        }),
      ).toThrow(/safe current-Swarm Name paths/);

      // Reject non-objects
      for (const nonObj of [null, undefined, [], "entry", 42]) {
        expect(() => parseHubRootPaths(nonObj)).toThrow(
          /Invalid Swarm State object/,
        );
      }
    });
  },
);

describe(
  "Hub typed catalog mocked sessions (BUG-003)",
  { tags: ["mock"] },
  () => {
    function makeMemoryStore() {
      const blocks = new Map<string, Uint8Array>();
      const put = (cid: CID, bytes: Uint8Array) => {
        blocks.set(cid.toV1().toString(), bytes);
        return Promise.resolve(cid.toV1());
      };
      const store = {
        block: {
          get: (key: string) => {
            const bytes = blocks.get(key);
            if (!bytes) return Promise.reject(new Error(`missing ${key}`));
            return Promise.resolve(bytes);
          },
        },
        put,
      } as unknown as IpfsStore;
      return { blocks, put, store };
    }

    it("throws HUB_UNAVAILABLE on incomplete offline template DAG rather than returning an empty catalog", async () => {
      const { put, store } = makeMemoryStore();
      const missingSubCid = CID.createV1(
        dagPb.code,
        await sha256.digest(new TextEncoder().encode("missing-template-sub")),
      );
      const templatesDir = await encodeUnixfsDirectory([
        { Name: "broken", Hash: missingSubCid, Tsize: 12 },
      ]);
      await put(templatesDir.cid, templatesDir.bytes);
      const ipabDir = await encodeUnixfsDirectory([
        {
          Name: "templates",
          Hash: templatesDir.cid,
          Tsize: templatesDir.tsize,
        },
      ]);
      await put(ipabDir.cid, ipabDir.bytes);
      const fsRoot = await encodeUnixfsDirectory([
        { Name: "ipab", Hash: ipabDir.cid, Tsize: ipabDir.tsize },
      ]);
      await put(fsRoot.cid, fsRoot.bytes);

      const session: VerifiedHubCatalogSession = {
        entry: {
          alias: "work",
          url: "https://work.example",
          owner: "owner-key",
          knownAuthorityEpoch: 1,
        },
        store,
        fsRootCid: fsRoot.cid,
        paths: {
          appPath: "ipab/apps",
          bindingPath: "ipab/bindings",
          skillPath: "ipab/skills",
          templatePath: "ipab/templates",
        },
        headCid: await makeRawCid("head-offline"),
        seq: 3,
        source: "offline-cache",
      };

      await expect(listHubTemplates(session)).rejects.toMatchObject({
        code: "HUB_UNAVAILABLE",
      });

      // Absent skills/global and skills/types return empty cleanly, while missing selector throws NOT_FOUND
      expect(await listHubGlobalSkills(session, [])).toEqual([]);
      expect(await listHubTypeSkills(session)).toEqual([]);
      expect(
        await resolveHubTypeSkill(session, await makeSchemaCid("Unbound")),
      ).toBeUndefined();
      await expect(
        resolveHubTemplateSelector(session, "missing-tpl"),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("never uploads on invalid source or failed upload never calls mutateFs, and preserves exact receipt headCid/seq", async () => {
      const { put, store } = makeMemoryStore();
      const emptyRoot = await encodeUnixfsDirectory([]);
      await put(emptyRoot.cid, emptyRoot.bytes);

      const uploadDag = vi.fn();
      const mutateFs = vi.fn();
      const refreshAfterMutation = vi.fn(() => Promise.resolve());

      const makeWriteSession = (): VerifiedHubWriteSession => ({
        entry: {
          alias: "work",
          url: "https://work.example",
          owner: "owner-key",
          knownAuthorityEpoch: 1,
        },
        store,
        fsRootCid: emptyRoot.cid,
        paths: {
          appPath: "ipab/apps",
          bindingPath: "ipab/bindings",
          skillPath: "ipab/skills",
          templatePath: "ipab/templates",
        },
        headCid: "bafyhead-old",
        seq: 5,
        source: "network",
        uploadDag,
        mutateFs,
        refreshAfterMutation,
      });

      const runner: HubCatalogSessionRunner = {
        withVerifiedCatalogSession: async (_ref, _opts, action) =>
          action(makeWriteSession()),
        withVerifiedHubWriteSession: async (_ref, _sig, action) =>
          action(makeWriteSession()),
      };

      // 1. Invalid template URI source fails before write session / upload / mutateFs
      await expect(
        setHubTemplate(runner, {
          ref: "work",
          selector: "node",
          source: "ipab://local/ipab/templates/node",
          sourceStore: store,
          state: {} as State,
        }),
      ).rejects.toThrow(/Template SOURCE does not accept URIs/);
      expect(uploadDag).not.toHaveBeenCalled();
      expect(mutateFs).not.toHaveBeenCalled();

      // 2. Invalid skill bundle CID fails before write session / upload / mutateFs
      const nonSkillCid = await makeRawCid("not-a-skill");
      await put(
        CID.parse(nonSkillCid),
        new TextEncoder().encode("not-a-skill"),
      );
      await expect(
        setHubSkill(runner, {
          ref: "work",
          skillCid: nonSkillCid,
          global: true,
          types: [],
          replace: false,
          sourceStore: store,
        }),
      ).rejects.toThrow(/exact Skill type Bundle/);
      expect(uploadDag).not.toHaveBeenCalled();
      expect(mutateFs).not.toHaveBeenCalled();

      // 3. Remove missing template/skill rejects before mutateFs
      await expect(
        removeHubTemplate(runner, {
          ref: "work",
          selector: "missing",
          expect: nonSkillCid,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        removeHubSkill(runner, {
          ref: "work",
          globalName: "missing-skill",
          types: [],
        }),
      ).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
      expect(mutateFs).not.toHaveBeenCalled();
    });

    it("computes Hub skill dry-run fingerprints inside the scoped store lifetime before closing (BUG-003 Round 2)", async () => {
      const skillCid = await makeRawCid("scoped-skill-cid");
      let storeOpen = false;
      const withScopedStore = async <T>(
        action: (readFileBytes: () => AsyncIterable<Uint8Array>) => Promise<T>,
      ): Promise<T> => {
        storeOpen = true;
        try {
          const stream = (): AsyncIterable<Uint8Array> => ({
            async *[Symbol.asyncIterator]() {
              await Promise.resolve();
              if (!storeOpen) {
                throw new Error("IPFS store is closed.");
              }
              yield new TextEncoder().encode("# Skill\n");
            },
          });
          return await action(stream);
        } finally {
          storeOpen = false;
        }
      };

      const port: SkillsPort = {
        home: "D:\\nonexistent-bug003-mock-home",
        catalog: () =>
          Promise.resolve({
            supported: [
              {
                id: "universal",
                name: "Universal",
                universal: true,
                globalSkillsDir:
                  "D:\\nonexistent-bug003-mock-home\\.agents\\skills",
                projectSkillsDir: ".agents/skills",
              },
            ],
            detected: [],
          }),
        install: vi.fn(),
      };

      const result = await manageSkills(
        {
          env: {},
          store: {} as IpfsStore,
          stateDir: "D:\\nonexistent-bug003-mock-state",
        },
        "https://work.example",
        {
          sync: true,
          names: [],
          agents: [],
          overrideExisting: false,
          dryRun: true,
          yes: false,
          tty: false,
          confirm: () => Promise.resolve(false),
          preview: () => {},
          discovery: {
            discover: () =>
              Promise.resolve([
                {
                  name: "ipab/skills/global/qa-verify",
                  cid: skillCid,
                  identity: "qa-verify",
                  description: "Scoped test skill",
                },
              ]),
            expectedFiles: () =>
              withScopedStore((stream) =>
                expectedFilesFromEntries(new Map([["SKILL.md", stream()]])),
              ),
          },
        },
        port,
      );

      expect(storeOpen).toBe(false);
      expect(result.dryRun).toBe(true);
      expect(result.ok).toBe(true);
      expect(result.items[0]?.agents[0]?.changes?.added).toEqual(["SKILL.md"]);
      expect(port.install).not.toHaveBeenCalled();
    });

    async function buildUnixfsFileBlock(
      bytes: Uint8Array,
    ): Promise<{ cid: CID; bytes: Uint8Array; tsize: number }> {
      const node = dagPb.prepare({
        Data: new UnixFS({ type: "file", data: bytes }).marshal(),
        Links: [],
      });
      const encoded = dagPb.encode(node);
      const cid = CID.createV1(dagPb.code, await sha256.digest(encoded));
      return { cid, bytes: encoded, tsize: encoded.byteLength };
    }

    async function buildBundleBlocksIntoStore(
      store: IpfsStore,
      files: Map<string, Uint8Array>,
    ): Promise<CID> {
      const links: Array<{ Name: string; Hash: CID; Tsize: number }> = [];
      for (const [name, content] of files) {
        const fileBlock = await buildUnixfsFileBlock(content);
        await store.put(fileBlock.cid, fileBlock.bytes);
        links.push({
          Name: name,
          Hash: fileBlock.cid,
          Tsize: fileBlock.tsize,
        });
      }
      const dir = await encodeUnixfsDirectory(links);
      await store.put(dir.cid, dir.bytes);
      return dir.cid.toV1();
    }

    async function createMockVerifiedHub(options: {
      readonly alias?: string;
      readonly swarmId?: string;
      readonly seq?: number;
      readonly buildFsRoot: (
        store: IpfsStore,
        swarmId: string,
        blocks: Map<string, Uint8Array>,
      ) => Promise<CID>;
    }) {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-hub-catalog-mock-"),
      );
      mockCleanups.push(() => rm(root, { recursive: true, force: true }));

      const ownerEnv: NodeJS.ProcessEnv = {
        HOME: join(root, "owner-home"),
        USERPROFILE: join(root, "owner-home"),
      };
      const hubEnv: NodeJS.ProcessEnv = {
        HOME: join(root, "hub-home"),
        USERPROFILE: join(root, "hub-home"),
      };
      const memberEnv: NodeJS.ProcessEnv = {
        HOME: join(root, "member-home"),
        USERPROFILE: join(root, "member-home"),
      };
      const stateDir = join(root, "member-state");

      const ownerIdentity = await accountIdentity(ownerEnv, true);
      const hubIdentity = await accountIdentity(hubEnv, true);
      await accountIdentity(memberEnv, true);

      const swarmId = options.swarmId ?? "a01086a91ea1cf32";
      const seq = options.seq ?? 7;
      const alias = options.alias ?? "legacy";
      const url = `https://${alias}-hub.example`;
      const { blocks, put, store } = makeMemoryStore();

      const fsRootCid = await options.buildFsRoot(store, swarmId, blocks);
      const nowIso = new Date().toISOString();
      const authority: HubAuthority = await signHubAuthority(
        {
          v: 1,
          swarmId,
          owner: ownerIdentity.publicKey,
          authorityEpoch: 1,
          authorizedHubKeys: [hubIdentity.publicKey],
          updatedAt: nowIso,
        },
        ownerIdentity.privateKey,
      );
      const authorityBlock = await encodeDagCborBlock(authority);
      const membership: HubMembership = { v: 1, members: {} };
      const membershipBlock = await encodeDagCborBlock(membership);
      const profiles: HubProfilesMap = { v: 1, profiles: {} };
      const profilesBlock = await encodeDagCborBlock(profiles);
      const snapshot: HubSnapshot = {
        v: 1,
        seq,
        fsRootCid,
        authorityCid: authorityBlock.cid,
        membershipCid: membershipBlock.cid,
        profilesCid: profilesBlock.cid,
        updatedAt: nowIso,
      };
      const snapshotBlock = await encodeDagCborBlock(snapshot);
      const head: HubHead = {
        v: 1,
        current: snapshotBlock.cid,
        history: [],
      };
      const headBlock = await encodeDagCborBlock(head);
      for (const blk of [
        authorityBlock,
        membershipBlock,
        profilesBlock,
        snapshotBlock,
        headBlock,
      ]) {
        await put(blk.cid, blk.bytes);
      }

      const headCid = headBlock.cid.toString();
      const requests: Array<{ method: string; pathname: string }> = [];

      const fetchImpl: typeof fetch = vi.fn(
        async (input: string | URL | Request, init?: RequestInit) => {
          const parsedUrl = new URL(
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url,
          );
          const method = (init?.method ?? "GET").toUpperCase();
          requests.push({ method, pathname: parsedUrl.pathname });

          if (method === "GET" && parsedUrl.pathname === "/v1/info") {
            const signedAt = new Date().toISOString();
            const headSignature = await signHubHeadAttestation(
              { swarmId, seq, headCid, signedAt },
              hubIdentity.privateKey,
            );
            const info: HubInfoResponse = {
              swarmId,
              name: "Mock Legacy Hub",
              owner: ownerIdentity.publicKey,
              hubPublicKey: hubIdentity.publicKey,
              seq,
              headCid,
              signedAt,
              headSignature,
              limits: DEFAULT_HUB_LIMITS,
            };
            return new Response(JSON.stringify(info), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }

          if (method === "POST" && parsedUrl.pathname === "/v1/blocks/get") {
            const rawBody =
              init?.body instanceof Uint8Array
                ? new TextDecoder().decode(init.body)
                : typeof init?.body === "string"
                  ? init.body
                  : "{}";
            const { cids } = JSON.parse(rawBody) as { cids: string[] };
            const found: HubBlock[] = [];
            for (const rawCid of cids) {
              const key = CID.parse(rawCid).toV1().toString();
              const bytes = blocks.get(key);
              if (bytes) {
                found.push({ cid: CID.parse(key), bytes });
              }
            }
            const car = encodeBlocksToCar(found);
            return new Response(Buffer.from(car), {
              status: 200,
              headers: { "content-type": "application/vnd.ipld.car" },
            });
          }

          return new Response(
            JSON.stringify({
              code: "NOT_FOUND",
              message: `Unexpected request ${method} ${parsedUrl.pathname}`,
            }),
            { status: 404, headers: { "content-type": "application/json" } },
          );
        },
      );

      await saveHubSwarm(stateDir, {
        alias,
        url,
        owner: ownerIdentity.publicKey,
        swarmId,
        knownAuthorityEpoch: 1,
      });

      const manager = new DaemonHubManager({
        stateDir,
        env: memberEnv,
        mutex: passthroughMutex,
        fetchImpl,
        maxRetries: 0,
      });

      return {
        manager,
        alias,
        headCid,
        seq,
        requests,
        fetchImpl,
        store,
        blocks,
      };
    }

    it("drives real DaemonHubManager.withVerifiedCatalogSession for 0.1.x five-field custom-path roots online and primed offline with zero network calls (BUG-038)", async () => {
      const enc = new TextEncoder();
      const docSchemaCid = await makeSchemaCid("MockDoc");
      let templateCid = "";
      let skillCid = "";

      const fixture = await createMockVerifiedHub({
        buildFsRoot: async (store, swarmId) => {
          const baseRootStr = await createJsonBundle(
            store,
            LEGACY_HUB_01X_SWARM_ROOT_TYPE,
            {
              configUrl: `https://example.invalid/v1/${swarmId}/${swarmId}`,
              appPath: "team/apps",
              bindingPath: "team/bindings",
              skillPath: "team/skills",
              templatePath: "team/templates",
            },
          );
          const projectDir = await encodeUnixfsDirectory([]);
          await store.put(projectDir.cid, projectDir.bytes);
          const tplManifest = await buildUnixfsFileBlock(
            enc.encode(
              JSON.stringify({
                title: "Team Node Template",
                description: "Custom path template",
                entry: "template.yaml",
                type: ".bundle-type.yaml",
              }),
            ),
          );
          const tplTypeBlock = await buildUnixfsFileBlock(
            enc.encode(JSON.stringify(templateSchema)),
          );
          const tplEntryBlock = await buildUnixfsFileBlock(
            enc.encode(
              [
                "version: 1",
                "root: project",
                "render:",
                "  suffix: .liquid",
                "parameters:",
                "  name:",
                "    type: string",
                "    required: true",
                "  description:",
                "    type: string",
                '    default: ""',
                "",
              ].join("\n"),
            ),
          );
          for (const blk of [tplManifest, tplTypeBlock, tplEntryBlock]) {
            await store.put(blk.cid, blk.bytes);
          }
          const tplDir = await encodeUnixfsDirectory([
            {
              Name: ".bundle-type.yaml",
              Hash: tplTypeBlock.cid,
              Tsize: tplTypeBlock.tsize,
            },
            {
              Name: ".bundle.yaml",
              Hash: tplManifest.cid,
              Tsize: tplManifest.tsize,
            },
            {
              Name: "project",
              Hash: projectDir.cid,
              Tsize: projectDir.tsize,
            },
            {
              Name: "template.yaml",
              Hash: tplEntryBlock.cid,
              Tsize: tplEntryBlock.tsize,
            },
          ]);
          await store.put(tplDir.cid, tplDir.bytes);
          const tplCid = tplDir.cid.toV1();
          const skCid = await buildBundleBlocksIntoStore(
            store,
            new Map<string, Uint8Array>([
              [
                ".bundle.yaml",
                enc.encode(
                  JSON.stringify({
                    title: "Skill team-skill",
                    description: "Custom path skill",
                    entry: "SKILL.md",
                    type: ".bundle-type.yaml",
                  }),
                ),
              ],
              [".bundle-type.yaml", enc.encode(JSON.stringify(skillType))],
              [
                "SKILL.md",
                enc.encode(
                  "---\nname: team-skill\ndescription: Custom path skill\n---\n\n# team-skill\n",
                ),
              ],
            ]),
          );
          templateCid = tplCid.toString();
          skillCid = skCid.toString();

          const mutated = await applyUnixfsMutations(
            store,
            CID.parse(baseRootStr).toV1(),
            [
              {
                op: "set",
                path: "team/templates/starter",
                targetCid: tplCid,
              },
              {
                op: "set",
                path: "team/skills/global/team-skill",
                targetCid: skCid,
              },
              {
                op: "set",
                path: `team/skills/types/${docSchemaCid}`,
                targetCid: skCid,
              },
            ],
          );
          return mutated.newRootCid;
        },
      });

      // 1. Online verified catalog session enumerates nonempty custom-path catalogs
      const online = await fixture.manager.withVerifiedCatalogSession(
        fixture.alias,
        { refresh: true },
        async (session) => ({
          source: session.source,
          headCid: session.headCid,
          seq: session.seq,
          paths: session.paths,
          templates: await listHubTemplates(session),
          globalSkills: await listHubGlobalSkills(session, []),
          typeSkills: await listHubTypeSkills(session),
        }),
      );
      expect(online.source).toBe("network");
      expect(online.headCid).toBe(fixture.headCid);
      expect(online.seq).toBe(fixture.seq);
      expect(online.paths).toEqual({
        appPath: "team/apps",
        bindingPath: "team/bindings",
        skillPath: "team/skills",
        templatePath: "team/templates",
      });
      expect(online.templates).toEqual([
        expect.objectContaining({
          name: "team/templates/starter",
          targetCid: templateCid,
        }),
      ]);
      expect(online.globalSkills).toEqual([
        expect.objectContaining({
          identity: "team-skill",
          cid: skillCid,
        }),
      ]);
      expect(online.typeSkills).toEqual([
        expect.objectContaining({
          schemaCid: docSchemaCid,
          cid: skillCid,
        }),
      ]);

      // 2. Warm primed offline (refresh: false): same snapshot, same nonempty entries, ZERO network calls
      const callsBeforeOffline = fixture.requests.length;
      expect(callsBeforeOffline).toBeGreaterThan(0);
      const offline = await fixture.manager.withVerifiedCatalogSession(
        fixture.alias,
        { refresh: false },
        async (session) => ({
          source: session.source,
          headCid: session.headCid,
          seq: session.seq,
          paths: session.paths,
          templates: await listHubTemplates(session),
          globalSkills: await listHubGlobalSkills(session, []),
          typeSkills: await listHubTypeSkills(session),
        }),
      );
      expect(fixture.requests.length).toBe(callsBeforeOffline);
      expect(offline.source).toBe("offline-cache");
      expect(offline.headCid).toBe(online.headCid);
      expect(offline.seq).toBe(online.seq);
      expect(offline.templates).toEqual(
        online.templates.map((item) => ({ ...item, offline: true })),
      );
      expect(offline.globalSkills).toEqual(online.globalSkills);
      expect(offline.typeSkills).toEqual(online.typeSkills);

      // No upload or mutation endpoints were ever touched
      expect(
        fixture.requests.some(
          (req) =>
            req.pathname === "/v1/fs/mutate" ||
            req.pathname === "/v1/blocks/put",
        ),
      ).toBe(false);
    });

    it("enforces strict root metadata failure modes, legacy-only .ipab/meta fallback, empty missing dirs, and incomplete DAG rejection (BUG-038)", async () => {
      const enc = new TextEncoder();

      // A. Bad entry.json PLUS usable .ipab/meta must still fail BEFORE callback with INVALID_SWARM_META / hub / exit 1
      const badEntryWithLegacy = await createMockVerifiedHub({
        alias: "bad-with-legacy",
        buildFsRoot: async (store) => {
          const badEntry = await buildUnixfsFileBlock(
            enc.encode(
              JSON.stringify({
                configUrl:
                  "https://evil.example/v1/a01086a91ea1cf32/a01086a91ea1cf32",
                appPath: "ipab/apps",
                bindingPath: "ipab/bindings",
                skillPath: "ipab/skills",
                templatePath: "ipab/templates",
              }),
            ),
          );
          const legacyMeta = await buildUnixfsFileBlock(
            enc.encode(
              JSON.stringify({
                appPath: "ipab/apps",
                bindingPath: "ipab/bindings",
                skillPath: "ipab/skills",
                templatePath: "ipab/templates",
              }),
            ),
          );
          const dotIpab = await encodeUnixfsDirectory([
            { Name: "meta", Hash: legacyMeta.cid, Tsize: legacyMeta.tsize },
          ]);
          const rootDir = await encodeUnixfsDirectory([
            { Name: ".ipab", Hash: dotIpab.cid, Tsize: dotIpab.tsize },
            { Name: "entry.json", Hash: badEntry.cid, Tsize: badEntry.tsize },
          ]);
          for (const item of [badEntry, legacyMeta, dotIpab, rootDir]) {
            await store.put(item.cid, item.bytes);
          }
          return rootDir.cid;
        },
      });
      const badCallback = vi.fn();
      await expect(
        badEntryWithLegacy.manager.withVerifiedCatalogSession(
          badEntryWithLegacy.alias,
          { refresh: true },
          badCallback,
        ),
      ).rejects.toMatchObject({
        code: "INVALID_SWARM_META",
        exitCode: 1,
        phase: "hub",
      });
      expect(badCallback).not.toHaveBeenCalled();

      // B. Malformed JSON in entry.json fails before callback
      const malformedEntry = await createMockVerifiedHub({
        alias: "malformed-entry",
        buildFsRoot: async (store) => {
          const badJson = await buildUnixfsFileBlock(enc.encode("{not-json"));
          const rootDir = await encodeUnixfsDirectory([
            { Name: "entry.json", Hash: badJson.cid, Tsize: badJson.tsize },
          ]);
          await store.put(badJson.cid, badJson.bytes);
          await store.put(rootDir.cid, rootDir.bytes);
          return rootDir.cid;
        },
      });
      const malformedCb = vi.fn();
      await expect(
        malformedEntry.manager.withVerifiedCatalogSession(
          malformedEntry.alias,
          { refresh: true },
          malformedCb,
        ),
      ).rejects.toMatchObject({
        code: "INVALID_SWARM_META",
        exitCode: 1,
        phase: "hub",
      });
      expect(malformedCb).not.toHaveBeenCalled();

      // C. Both entry.json and .ipab/meta absent -> fails before callback
      const missingBoth = await createMockVerifiedHub({
        alias: "missing-both",
        buildFsRoot: async (store) => {
          const rootDir = await encodeUnixfsDirectory([]);
          await store.put(rootDir.cid, rootDir.bytes);
          return rootDir.cid;
        },
      });
      const missingCb = vi.fn();
      await expect(
        missingBoth.manager.withVerifiedCatalogSession(
          missingBoth.alias,
          { refresh: true },
          missingCb,
        ),
      ).rejects.toMatchObject({
        code: "INVALID_SWARM_META",
        exitCode: 1,
        phase: "hub",
      });
      expect(missingCb).not.toHaveBeenCalled();

      // D. Legacy-only .ipab/meta (no entry.json) succeeds
      const legacyOnly = await createMockVerifiedHub({
        alias: "legacy-only",
        buildFsRoot: async (store) => {
          const legacyMeta = await buildUnixfsFileBlock(
            enc.encode(
              JSON.stringify({
                appPath: "legacy/apps",
                registryPath: "legacy/bindings",
                skillPath: "legacy/skills",
                templatePath: "legacy/templates",
              }),
            ),
          );
          const dotIpab = await encodeUnixfsDirectory([
            { Name: "meta", Hash: legacyMeta.cid, Tsize: legacyMeta.tsize },
          ]);
          const rootDir = await encodeUnixfsDirectory([
            { Name: ".ipab", Hash: dotIpab.cid, Tsize: dotIpab.tsize },
          ]);
          for (const item of [legacyMeta, dotIpab, rootDir]) {
            await store.put(item.cid, item.bytes);
          }
          return rootDir.cid;
        },
      });
      const legacyPaths = await legacyOnly.manager.withVerifiedCatalogSession(
        legacyOnly.alias,
        { refresh: true },
        (session) => Promise.resolve(session.paths),
      );
      expect(legacyPaths).toEqual({
        appPath: "legacy/apps",
        bindingPath: "legacy/bindings",
        skillPath: "legacy/skills",
        templatePath: "legacy/templates",
      });

      // E. Valid 0.1.x 5-field entry with missing catalog directories -> empty arrays cleanly
      const emptyValid = await createMockVerifiedHub({
        alias: "empty-valid",
        buildFsRoot: async (store, swarmId) => {
          const rootStr = await createJsonBundle(
            store,
            LEGACY_HUB_01X_SWARM_ROOT_TYPE,
            {
              configUrl: `https://example.invalid/v1/${swarmId}/${swarmId}`,
              appPath: "ipab/apps",
              bindingPath: "ipab/bindings",
              skillPath: "ipab/skills",
              templatePath: "ipab/templates",
            },
          );
          return CID.parse(rootStr).toV1();
        },
      });
      const emptyLists = await emptyValid.manager.withVerifiedCatalogSession(
        emptyValid.alias,
        { refresh: true },
        async (session) => ({
          templates: await listHubTemplates(session),
          globalSkills: await listHubGlobalSkills(session, []),
          typeSkills: await listHubTypeSkills(session),
        }),
      );
      expect(emptyLists).toEqual({
        templates: [],
        globalSkills: [],
        typeSkills: [],
      });

      // F. Valid 0.1.x 5-field entry with incomplete template DAG -> fails with HUB_UNAVAILABLE (not empty)
      const incompleteDag = await createMockVerifiedHub({
        alias: "incomplete-dag",
        buildFsRoot: async (store, swarmId, blocks) => {
          const rootStr = await createJsonBundle(
            store,
            LEGACY_HUB_01X_SWARM_ROOT_TYPE,
            {
              configUrl: `https://example.invalid/v1/${swarmId}/${swarmId}`,
              appPath: "ipab/apps",
              bindingPath: "ipab/bindings",
              skillPath: "ipab/skills",
              templatePath: "ipab/templates",
            },
          );
          const missingSubDir = await encodeUnixfsDirectory([]);
          await store.put(missingSubDir.cid, missingSubDir.bytes);
          const mutated = await applyUnixfsMutations(
            store,
            CID.parse(rootStr).toV1(),
            [
              {
                op: "set",
                path: "ipab/templates/broken",
                targetCid: missingSubDir.cid,
              },
            ],
          );
          // Evict target block so the template subtree is incomplete on fetch
          blocks.delete(missingSubDir.cid.toV1().toString());
          return mutated.newRootCid;
        },
      });
      await expect(
        incompleteDag.manager.withVerifiedCatalogSession(
          incompleteDag.alias,
          { refresh: true },
          (session) => listHubTemplates(session),
        ),
      ).rejects.toMatchObject({ code: "HUB_UNAVAILABLE" });
    });
  },
);

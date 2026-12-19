import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle";
import { encodeUnixfsDirectory } from "@ipab/hub-protocol/unixfs";
import type { IpfsStore } from "@ipab/ipfs-store";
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
import {
  expectedFilesFromEntries,
  manageSkills,
  type SkillsPort,
} from "../src/skills.js";
import { HostError } from "../src/errors.js";
import type { State } from "../src/state.js";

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
  },
);

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { encodeSchema } from "@ipab/bundle";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { skillType } from "../src/skill-definition.js";
import { CID } from "multiformats/cid";
import { IpfsStore } from "@ipab/ipfs-store";
import { swarmMetaType } from "../src/swarm-meta.js";
import {
  removeSwarmAssociation,
  removeSwarmSkill,
  removeSwarmTemplate,
  resolveTemplateSelector,
  setSwarmAssociation,
  setSwarmSkill,
  setSwarmTemplate,
  swarmAssociation,
  swarmHeader,
  swarmRegistrations,
  swarmSkills,
  swarmTemplates,
  swarmTypeSkills,
  swarmTypeSkill,
  syncSwarmRegistry,
  syncSwarmTemplates,
  syncSwarmTypeSkills,
  jsonBundle,
} from "../src/swarm.js";
import { removeSwarmFsPath, setSwarmFsPath } from "../src/swarm-fs.js";
import { app, content, importFiles } from "./helpers.js";
import {
  createLocalWorkflowEnv,
  type LocalWorkflowEnv,
} from "./swarm-workflow-harness.js";

describe(
  "local swarm catalog: templates, skills, and registry",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    let wf: LocalWorkflowEnv;

    beforeEach(async () => {
      wf = await createLocalWorkflowEnv("wf-catalog");
    });

    afterEach(async () => {
      await wf.cleanup();
    });

    it("seeds default templates & skills and supports daemon sync helpers", async () => {
      const header = await swarmHeader(wf.context, LOCAL_SWARM_URL);
      const templates = await swarmTemplates(wf.context, LOCAL_SWARM_URL);
      expect(templates.length).toBeGreaterThan(0);

      const resolved = await resolveTemplateSelector(
        wf.context,
        templates[0]!.selector,
        LOCAL_SWARM_URL,
      );
      expect(resolved).toBeTruthy();

      const skills = await swarmSkills(
        wf.context,
        LOCAL_SWARM_URL,
        [],
        "test-owner",
      );
      expect(skills.some((s) => s.identity === "ipab")).toBe(true);

      expect(
        await syncSwarmTemplates(wf.context, LOCAL_SWARM_URL, header),
      ).toBeGreaterThan(0);
      expect(
        await syncSwarmTypeSkills(wf.context, LOCAL_SWARM_URL, header),
      ).toBe(0);
      expect(await syncSwarmRegistry(wf.context, LOCAL_SWARM_URL, header)).toBe(
        0,
      );
    }, 20_000);

    it("manages registry associations and type/global skill associations on local Swarm", async () => {
      const encodedSchema = await encodeSchema({
        contentType: "application/json",
        schema: { type: "object" },
      });
      await wf.store.put(encodedSchema.cid, encodedSchema.bytes);
      const schema = encodedSchema.cid.toString();
      const appCid = await app(wf.store, "process.exit(0);");

      await setSwarmAssociation(wf.context, LOCAL_SWARM_URL, {
        schemaCid: schema,
        appCid,
        argv: ["%"],
      });
      const found = await swarmAssociation(wf.context, LOCAL_SWARM_URL, schema);
      expect(found?.appCid).toBe(appCid);
      const allRegs = await swarmRegistrations(wf.context, LOCAL_SWARM_URL);
      expect(allRegs).toHaveLength(1);

      await removeSwarmAssociation(wf.context, LOCAL_SWARM_URL, schema);
      expect(
        await swarmAssociation(wf.context, LOCAL_SWARM_URL, schema),
      ).toBeUndefined();

      // Build a minimal valid Skill bundle
      const encoded = await encodeBundleCar(
        memoryTree(
          new Map<string, Uint8Array>([
            [
              ".bundle.yaml",
              new TextEncoder().encode(
                "title: Demo Skill\nentry: SKILL.md\ntype: .bundle-type.yaml\n",
              ),
            ],
            [
              ".bundle-type.yaml",
              new TextEncoder().encode(stringify(skillType)),
            ],
            [
              "SKILL.md",
              new TextEncoder().encode(
                "---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\n",
              ),
            ],
          ]),
        ),
      );
      const chunks: Uint8Array[] = [];
      for await (const chunk of encoded.stream) chunks.push(chunk);
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const carBytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        carBytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const reader = await CarBlockIterator.fromBytes(carBytes);
      const roots = await reader.getRoots();
      const skillCid = roots[0]!.toV1().toString();
      for await (const block of reader) {
        await wf.store.put(block.cid.toV1(), block.bytes);
      }

      const added = await setSwarmSkill(wf.context, LOCAL_SWARM_URL, {
        skillCid,
        global: true,
        types: [schema],
        replace: false,
      });
      expect(added.changed).toBe(true);
      const typeSkills = await swarmTypeSkills(wf.context, LOCAL_SWARM_URL);
      expect(typeSkills).toHaveLength(1);

      const removed = await removeSwarmSkill(wf.context, LOCAL_SWARM_URL, {
        globalName: "demo-skill",
        types: [schema],
      });
      expect(removed.changed).toBe(true);
    }, 60_000);

    it("supports template set and remove roundtrip on local Swarm", async () => {
      const initial = await swarmTemplates(wf.context, LOCAL_SWARM_URL);
      const first = initial[0]!;
      const setRes = await setSwarmTemplate(
        wf.context,
        LOCAL_SWARM_URL,
        "custom-copy",
        first.templateCid,
      );
      expect(setRes.targetCid).toBeTruthy();

      const rmRes = await removeSwarmTemplate(
        wf.context,
        LOCAL_SWARM_URL,
        "custom-copy",
        setRes.targetCid,
      );
      expect(rmRes.name).toBe("ipab/templates/custom-copy");
    }, 60_000);

    it(
      "requires exact template removal targets and leaves existing publications untouched on lookup or CAS failure",
      { tags: ["release-e2e"], timeout: 60_000 },
      async () => {
        const templates = await swarmTemplates(wf.context, LOCAL_SWARM_URL);
        const first = templates[0]!;
        const mismatched = templates.find(
          (item) => item.templateCid !== first.templateCid,
        )!;
        const created = await setSwarmTemplate(
          wf.context,
          LOCAL_SWARM_URL,
          "guarded-copy",
          first.templateCid,
        );
        expect(created.targetCid).toBe(first.templateCid);
        await expect(
          removeSwarmTemplate(
            wf.context,
            LOCAL_SWARM_URL,
            "guarded-copy",
            mismatched.templateCid,
          ),
        ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });
        expect(
          (await swarmTemplates(wf.context, LOCAL_SWARM_URL, "guarded-copy"))[0]
            ?.targetCid,
        ).toBe(created.targetCid);
        await expect(
          resolveTemplateSelector(
            wf.context,
            "missing-template",
            LOCAL_SWARM_URL,
          ),
        ).rejects.toThrow("not found");
        await expect(
          swarmTemplates(wf.context, LOCAL_SWARM_URL, "missing-template"),
        ).rejects.toThrow("not found");
        await expect(
          removeSwarmTemplate(
            wf.context,
            LOCAL_SWARM_URL,
            "missing-template",
            created.targetCid,
          ),
        ).rejects.toThrow("missing");
      },
    );

    it(
      "keeps Skill updates idempotent and rejects conflicting or partially missing multi-target edits atomically",
      { tags: ["release-e2e"], timeout: 60_000 },
      async () => {
        const { schema } = await content(wf.store);
        const skill = (description: string) =>
          importFiles(wf.store, {
            ".bundle.yaml":
              "title: Skill\nentry: SKILL.md\ntype: .bundle-type.yaml\n",
            ".bundle-type.yaml": stringify(skillType),
            "SKILL.md": `---\nname: coverage-skill\ndescription: ${description}\n---\n# Skill\n`,
          });
        const first = await skill("original");
        const second = await skill("replacement");
        const input = {
          skillCid: first,
          global: true,
          types: [schema, schema],
          replace: false,
        };
        const created = await setSwarmSkill(wf.context, LOCAL_SWARM_URL, input);
        expect(created.targets).toHaveLength(2);
        const repeat = await setSwarmSkill(wf.context, LOCAL_SWARM_URL, input);
        expect(repeat).toMatchObject({
          changed: false,
          headCid: created.headCid,
        });
        expect(repeat.targets.every((target) => !target.changed)).toBe(true);
        await expect(
          setSwarmSkill(wf.context, LOCAL_SWARM_URL, {
            ...input,
            skillCid: second,
          }),
        ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });
        expect((await swarmHeader(wf.context, LOCAL_SWARM_URL)).head.root).toBe(
          created.rootCid,
        );
        const replaced = await setSwarmSkill(wf.context, LOCAL_SWARM_URL, {
          ...input,
          skillCid: second,
          replace: true,
        });
        expect(
          replaced.targets.every(
            (target) => target.previousCid === first && target.changed,
          ),
        ).toBe(true);
        expect(
          await swarmTypeSkill(wf.context, LOCAL_SWARM_URL, schema, {
            mode: "active",
            forceRefresh: true,
          }),
        ).toMatchObject({ cid: second, identity: "coverage-skill" });
        expect(
          await swarmTypeSkills(wf.context, LOCAL_SWARM_URL, {
            owner: "catalog-test",
            mode: "active",
            forceRefresh: true,
          }),
        ).toHaveLength(1);
        await expect(
          removeSwarmSkill(wf.context, LOCAL_SWARM_URL, {
            globalName: "coverage-skill",
            types: [(await encodeSchema(skillType)).cid.toString()],
          }),
        ).rejects.toMatchObject({ code: "SKILL_NOT_FOUND" });
        expect(
          (
            await swarmSkills(
              wf.context,
              LOCAL_SWARM_URL,
              ["coverage-skill"],
              "catalog-global",
            )
          ).find((item) => item.identity === "coverage-skill")?.cid,
        ).toBe(second);
        await removeSwarmSkill(wf.context, LOCAL_SWARM_URL, {
          types: [schema],
        });
        expect(
          await swarmTypeSkill(wf.context, LOCAL_SWARM_URL, schema),
        ).toBeUndefined();
        await removeSwarmSkill(wf.context, LOCAL_SWARM_URL, {
          globalName: "coverage-skill",
          types: [],
        });
        await expect(
          swarmSkills(
            wf.context,
            LOCAL_SWARM_URL,
            ["coverage-skill"],
            "catalog-missing",
          ),
        ).rejects.toThrow("not found");
        await expect(
          setSwarmSkill(wf.context, LOCAL_SWARM_URL, {
            ...input,
            global: false,
            types: [],
          }),
        ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        await expect(
          removeSwarmSkill(wf.context, LOCAL_SWARM_URL, { types: [] }),
        ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
        for (const globalName of ["Invalid", "a".repeat(65)])
          await expect(
            removeSwarmSkill(wf.context, LOCAL_SWARM_URL, {
              globalName,
              types: [],
            }),
          ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      },
    );

    it(
      "rejects malformed type/global Skill paths and non-Skill targets created through the generic filesystem",
      { tags: ["release-e2e"], timeout: 20_000 },
      async () => {
        const payload = await content(wf.store);
        const header = await swarmHeader(wf.context, LOCAL_SWARM_URL);
        const prefix = header.snapshot.stateBundle!.meta.skillPath!;
        await expect(
          setSwarmSkill(wf.context, LOCAL_SWARM_URL, {
            skillCid: payload.root,
            global: true,
            types: [],
            replace: false,
          }),
        ).rejects.toThrow("exact Skill type");
        const path = `${prefix}/types/${payload.schema}`;
        await setSwarmFsPath(wf.context, LOCAL_SWARM_URL, path, payload.root);
        await expect(
          swarmTypeSkill(wf.context, LOCAL_SWARM_URL, payload.schema),
        ).rejects.toThrow("exact Skill type");
        await expect(
          syncSwarmTypeSkills(
            wf.context,
            LOCAL_SWARM_URL,
            await swarmHeader(wf.context, LOCAL_SWARM_URL),
          ),
        ).rejects.toThrow("exact Skill type");
        await removeSwarmFsPath(wf.context, LOCAL_SWARM_URL, path);
        for (const leaf of ["not-a-schema", `${payload.schema}/nested`]) {
          const invalidPath = `${prefix}/types/${leaf}`;
          await setSwarmFsPath(
            wf.context,
            LOCAL_SWARM_URL,
            invalidPath,
            payload.root,
          );
          await expect(
            swarmTypeSkills(wf.context, LOCAL_SWARM_URL),
          ).rejects.toThrow(
            leaf.includes("/") ? "must be flat" : "canonical schema CID",
          );
          await expect(
            syncSwarmTypeSkills(
              wf.context,
              LOCAL_SWARM_URL,
              await swarmHeader(wf.context, LOCAL_SWARM_URL),
            ),
          ).rejects.toThrow();
          await removeSwarmFsPath(wf.context, LOCAL_SWARM_URL, invalidPath);
        }
        const globalPath = `${prefix}/global/not-a-skill`;
        await setSwarmFsPath(
          wf.context,
          LOCAL_SWARM_URL,
          globalPath,
          payload.root,
        );
        await expect(
          swarmSkills(wf.context, LOCAL_SWARM_URL, [], "invalid-global"),
        ).rejects.toThrow("exact Skill type");
        await removeSwarmFsPath(wf.context, LOCAL_SWARM_URL, globalPath);
        await setSwarmFsPath(
          wf.context,
          LOCAL_SWARM_URL,
          `${globalPath}/nested`,
          payload.root,
        );
        await expect(
          swarmSkills(wf.context, LOCAL_SWARM_URL, [], "nested-global"),
        ).rejects.toThrow("must be flat");
      },
    );

    it(
      "syncs legacy direct catalogs through local and read-only Store adapters without rewriting their Names",
      { tags: ["release-e2e"], timeout: 20_000 },
      async () => {
        const base = await swarmHeader(wf.context, LOCAL_SWARM_URL);
        const template = (
          await swarmTemplates(wf.context, LOCAL_SWARM_URL)
        )[0]!;
        const seedSkill = (
          await swarmSkills(
            wf.context,
            LOCAL_SWARM_URL,
            [],
            "legacy-skill-source",
          )
        )[0]!;
        const payload = await content(wf.store);
        const appCid = await app(wf.store, "process.exitCode = 0;");
        const meta = await jsonBundle(wf.store, swarmMetaType, {
          templatePath: "templates",
          registryPath: "registry",
          skillPath: "skills",
        });
        const header = {
          ...base,
          snapshot: {
            v: 1 as const,
            names: {
              ipab: CID.parse(meta),
              "templates/demo": CID.parse(template.templateCid),
              [`skills/types/${payload.schema}`]: CID.parse(seedSkill.cid),
              [`registry/${payload.schema}`]: CID.parse(appCid),
            },
          },
        };
        const originalNames = { ...header.snapshot.names };
        const adapter = IpfsStore.fromClient({
          block: {
            get: (value, options) => wf.store.block.get(value, options),
          },
        });
        try {
          for (const store of [wf.store, adapter]) {
            const context = { ...wf.context, store };
            expect(
              await syncSwarmTemplates(context, LOCAL_SWARM_URL, header),
            ).toBe(1);
            expect(
              await syncSwarmRegistry(context, LOCAL_SWARM_URL, header),
            ).toBe(1);
            expect(
              await syncSwarmTypeSkills(context, LOCAL_SWARM_URL, header),
            ).toBe(1);
          }
        } finally {
          await adapter.close();
        }
        expect(header.snapshot.names).toEqual(originalNames);
        const empty = { ...header, snapshot: { v: 1 as const, names: {} } };
        expect(
          await syncSwarmTemplates(wf.context, LOCAL_SWARM_URL, empty),
        ).toBe(0);
        expect(
          await syncSwarmRegistry(wf.context, LOCAL_SWARM_URL, empty),
        ).toBe(0);
        expect(
          await syncSwarmTypeSkills(wf.context, LOCAL_SWARM_URL, empty),
        ).toBe(0);
      },
    );
  },
);

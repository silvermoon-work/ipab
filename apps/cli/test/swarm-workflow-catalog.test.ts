import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { encodeSchema } from "@ipab/bundle";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { skillType } from "../src/skill-definition.js";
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
  syncSwarmRegistry,
  syncSwarmTemplates,
  syncSwarmTypeSkills,
} from "../src/swarm.js";
import { app } from "./helpers.js";
import {
  createLocalWorkflowEnv,
  type LocalWorkflowEnv,
} from "./swarm-workflow-harness.js";

describe(
  "local swarm catalog: templates, skills, and registry",
  { tags: ["unit"] },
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
    });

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
    }, 20_000);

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
    }, 20_000);
  },
);

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeSchema } from "@ipab/bundle";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  removeSwarmAssociation,
  setSwarmAssociation,
  swarmAssociation,
  swarmHeader,
  swarmRegistrations,
  syncSwarmRegistry,
} from "../src/swarm.js";
import { app } from "./helpers.js";
import {
  createLocalWorkflowEnv,
  type LocalWorkflowEnv,
} from "./swarm-workflow-harness.js";

describe(
  "Swarm workflow: registry associations and sync helpers",
  { tags: ["unit"] },
  () => {
    let wf: LocalWorkflowEnv;

    beforeEach(async () => {
      wf = await createLocalWorkflowEnv();
    });

    afterEach(async () => {
      await wf.cleanup();
    });

    it("manages registry associations and supports syncSwarmRegistry on local Swarm", async () => {
      const encodedSchema = await encodeSchema({
        contentType: "application/json",
        schema: { type: "object" },
      });
      await wf.store.put(encodedSchema.cid, encodedSchema.bytes);
      const schema = encodedSchema.cid.toString();
      const appCid = await app(wf.store, "process.exit(0);");

      const initialHeader = await swarmHeader(wf.context, LOCAL_SWARM_URL);
      expect(
        await syncSwarmRegistry(wf.context, LOCAL_SWARM_URL, initialHeader),
      ).toBe(0);

      await setSwarmAssociation(wf.context, LOCAL_SWARM_URL, {
        schemaCid: schema,
        appCid,
        argv: ["%"],
      });
      const found = await swarmAssociation(wf.context, LOCAL_SWARM_URL, schema);
      expect(found?.appCid).toBe(appCid);
      const allRegs = await swarmRegistrations(wf.context, LOCAL_SWARM_URL);
      expect(allRegs).toHaveLength(1);

      const boundHeader = await swarmHeader(wf.context, LOCAL_SWARM_URL);
      expect(
        await syncSwarmRegistry(wf.context, LOCAL_SWARM_URL, boundHeader),
      ).toBe(1);

      await removeSwarmAssociation(wf.context, LOCAL_SWARM_URL, schema);
      expect(
        await swarmAssociation(wf.context, LOCAL_SWARM_URL, schema),
      ).toBeUndefined();
    }, 30_000);
  },
);

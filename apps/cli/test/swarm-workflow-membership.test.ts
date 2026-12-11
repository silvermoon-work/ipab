import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  accountProfile,
  inspectSwarmStatus,
  swarmMembers,
  updateAccountProfile,
} from "../src/swarm.js";
import {
  createLocalWorkflowEnv,
  type LocalWorkflowEnv,
} from "./swarm-workflow-harness.js";

const LEGACY_URL = "https://scope.example/v1/1111111111111111/2222222222222222";

describe(
  "account profile and local swarm status/members",
  { tags: ["unit"] },
  () => {
    let wf: LocalWorkflowEnv;

    beforeEach(async () => {
      wf = await createLocalWorkflowEnv("wf-member");
    });

    afterEach(async () => {
      await wf.cleanup();
    });

    it("persists personal account profile under HOME and validates field length limits", async () => {
      const updated = await updateAccountProfile(wf.context, {
        name: "Alice",
        description: "Maintainer",
      });
      expect(updated.localPersisted).toBe(true);
      expect(updated.swarms).toEqual([]);
      expect(updated.profile.name).toBe("Alice");
      expect(updated.profile.description).toBe("Maintainer");

      const loaded = await accountProfile(wf.context);
      expect(loaded.name).toBe("Alice");
      expect(loaded.description).toBe("Maintainer");

      await expect(
        updateAccountProfile(wf.context, { name: "a".repeat(257) }),
      ).rejects.toThrow("limit exceeded");
      await expect(
        updateAccountProfile(wf.context, { description: "d".repeat(2049) }),
      ).rejects.toThrow("limit exceeded");
    });

    it("reports local Swarm members/status and rejects legacy Scope/Pivot URLs", async () => {
      const members = await swarmMembers(wf.context, LOCAL_SWARM_URL);
      expect(members.mode).toBe("local");
      expect(members.members).toHaveLength(1);

      const status = await inspectSwarmStatus(wf.context, LOCAL_SWARM_URL);
      expect(status.mode).toBe("local");
      expect(status.local.templates).toBeGreaterThan(0);

      await expect(swarmMembers(wf.context, LEGACY_URL)).rejects.toMatchObject({
        code: "LEGACY_SWARM_RETIRED",
      });
      await expect(
        inspectSwarmStatus(wf.context, LEGACY_URL),
      ).rejects.toMatchObject({ code: "LEGACY_SWARM_RETIRED" });
    });
  },
);

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  artifactValue,
  bindPublicationSource,
  jsonBundle,
  localHeader,
  pinNameSubscription,
  pointer,
  publish,
  resolveReference,
  searchNames,
  sharedSwarmStatus,
  swarmHeader,
  unpublish,
} from "../src/swarm.js";
import {
  createLocalWorkflowEnv,
  type LocalWorkflowEnv,
} from "./swarm-workflow-harness.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const LEGACY_URL = "https://scope.example/v1/1111111111111111/2222222222222222";

describe(
  "local swarm workflow: publish, resolve, pin, and search",
  { tags: ["unit"] },
  () => {
    let wf: LocalWorkflowEnv;

    beforeEach(async () => {
      wf = await createLocalWorkflowEnv("wf-core");
    });

    afterEach(async () => {
      await wf.cleanup();
    });

    it("publishes versioned Artifacts, resolves raw vs payload, pins subscriptions, searches, and unpublishes", async () => {
      const noteType = { contentType: "application/json" } as const;
      const v1 = await jsonBundle(wf.store, noteType, { title: "v1" });
      const v2 = await jsonBundle(wf.store, noteType, { title: "v2" });

      const artifact1 = await publish(wf.context, v1, {
        swarm: LOCAL_SWARM_URL,
        name: "docs/note",
      });
      expect(artifact1).not.toBe(v1);
      expect(await artifactValue(wf.store, artifact1)).toBe(v1);

      // Resolve both payload and raw artifact
      const resolvedPayload = await resolveReference(
        wf.context,
        "ipab:///docs/note",
        LOCAL_SWARM_URL,
        (x) => x,
      );
      expect(resolvedPayload).toEqual({ targetCid: artifact1, cid: v1 });
      const resolvedRaw = await resolveReference(
        wf.context,
        "ipab:///docs/note",
        LOCAL_SWARM_URL,
        (x) => x,
        true,
      );
      expect(resolvedRaw).toEqual({ targetCid: artifact1, cid: artifact1 });

      // Pin following Name subscription
      const pin = await pinNameSubscription(
        wf.context,
        "ipab:///docs/note",
        LOCAL_SWARM_URL,
      );
      expect(pin.status).toBe("ready");
      expect(pin.targetCid).toBe(artifact1);

      // Conflict when overwriting without --expect
      await expect(
        publish(wf.context, v2, { swarm: LOCAL_SWARM_URL, name: "docs/note" }),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

      // Update with exact --expect advances subscription pin
      const artifact2 = await publish(wf.context, v2, {
        swarm: LOCAL_SWARM_URL,
        name: "docs/note",
        expect: artifact1,
      });
      expect(await artifactValue(wf.store, artifact2)).toBe(v2);

      // Search index finds published path
      const found = await searchNames(wf.context, "docs/note", [
        { cid: LOCAL_SWARM_URL, alias: "local" },
      ]);
      expect(found.matches.some((m) => m.name === "docs/note")).toBe(true);

      // Unpublish with exact --expect
      const removed = await unpublish(wf.context, {
        swarm: LOCAL_SWARM_URL,
        name: "docs/note",
        expect: artifact2,
      });
      expect(removed).toEqual({ name: "docs/note", targetCid: artifact2 });

      await expect(
        unpublish(wf.context, {
          swarm: LOCAL_SWARM_URL,
          name: "docs/note",
          expect: artifact2,
        }),
      ).rejects.toThrow("is missing");
    }, 20_000);

    it("binds a direct source file via bindPublicationSource", async () => {
      const src = join(wf.root, "hello.txt");
      await writeFile(src, "hello world", "utf8");
      const bound = await bindPublicationSource(wf.context, src, {
        swarm: LOCAL_SWARM_URL,
        name: "files/hello.txt",
        kind: "fs",
      });
      expect(bound.cid).toBeTruthy();
    });

    it("rejects legacy non-local Scope/Variable URLs with LEGACY_SWARM_RETIRED", async () => {
      await expect(pointer(wf.context, LEGACY_URL)).rejects.toMatchObject({
        code: "LEGACY_SWARM_RETIRED",
      });
      await expect(swarmHeader(wf.context, LEGACY_URL)).rejects.toMatchObject({
        code: "LEGACY_SWARM_RETIRED",
      });
      await expect(localHeader(wf.context, LEGACY_URL)).rejects.toMatchObject({
        code: "LEGACY_SWARM_RETIRED",
      });
      await expect(
        sharedSwarmStatus(wf.context, LEGACY_URL),
      ).rejects.toMatchObject({ code: "LEGACY_SWARM_RETIRED" });
    });
  },
);

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  bindPublicationSource,
  jsonBundle,
  localHeader,
  pointer,
  resolveReference,
  searchNames,
  sharedSwarmStatus,
  swarmHeader,
  unpublish,
} from "../src/swarm.js";
import { setSwarmFsPath } from "../src/swarm-fs.js";
import {
  createLocalWorkflowEnv,
  type LocalWorkflowEnv,
} from "./swarm-workflow-harness.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const LEGACY_URL = "https://scope.example/v1/1111111111111111/2222222222222222";

describe(
  "local swarm workflow: publish, resolve, pin, and search",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    let wf: LocalWorkflowEnv;

    beforeEach(async () => {
      wf = await createLocalWorkflowEnv("wf-core");
    });

    afterEach(async () => {
      await wf.cleanup();
    });

    it("binds direct Bundles with CAS, resolves references, searches, and unpublishes", async () => {
      const noteType = { contentType: "application/json" } as const;
      const v1 = await jsonBundle(wf.store, noteType, { title: "v1" });
      const v2 = await jsonBundle(wf.store, noteType, { title: "v2" });

      const bound1 = await setSwarmFsPath(
        wf.context,
        LOCAL_SWARM_URL,
        "docs/note",
        v1,
      );
      expect(bound1.cid).toBe(v1);

      // Resolve directly to bound CID
      const resolvedPayload = await resolveReference(
        wf.context,
        "ipab:///docs/note",
        LOCAL_SWARM_URL,
        (x) => x,
      );
      expect(resolvedPayload).toEqual({ targetCid: v1, cid: v1 });
      const resolvedRaw = await resolveReference(
        wf.context,
        "ipab:///docs/note",
        LOCAL_SWARM_URL,
        (x) => x,
        true,
      );
      expect(resolvedRaw).toEqual({ targetCid: v1, cid: v1 });

      // Conflict when overwriting without --expect
      await expect(
        setSwarmFsPath(wf.context, LOCAL_SWARM_URL, "docs/note", v2),
      ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

      // Update with exact --expect
      const bound2 = await setSwarmFsPath(
        wf.context,
        LOCAL_SWARM_URL,
        "docs/note",
        v2,
        { expect: v1 },
      );
      expect(bound2.cid).toBe(v2);

      // Search index finds bound path
      const found = await searchNames(wf.context, "docs/note", [
        { cid: LOCAL_SWARM_URL, alias: "local" },
      ]);
      expect(found.matches.some((m) => m.name === "docs/note")).toBe(true);

      // Unpublish with exact --expect
      const removed = await unpublish(wf.context, {
        swarm: LOCAL_SWARM_URL,
        name: "docs/note",
        expect: v2,
      });
      expect(removed).toEqual({ name: "docs/note", targetCid: v2 });

      await expect(
        unpublish(wf.context, {
          swarm: LOCAL_SWARM_URL,
          name: "docs/note",
          expect: v2,
        }),
      ).rejects.toThrow("is missing");
    }, 60_000);

    it("binds a direct source file via bindPublicationSource", async () => {
      const src = join(wf.root, "hello.txt");
      await writeFile(src, "hello world", "utf8");
      const bound = await bindPublicationSource(wf.context, src, {
        swarm: LOCAL_SWARM_URL,
        name: "files/hello.txt",
        kind: "fs",
      });
      expect(bound.cid).toBeTruthy();
    }, 60_000);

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

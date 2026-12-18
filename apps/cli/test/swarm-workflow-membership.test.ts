import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ContentBundleError } from "@ipab/bundle";
import { ContentError, GatewayReadError } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  accountProfile,
  inspectSwarmStatus,
  swarmMembers,
  updateAccountProfile,
  artifactValue,
  resolveReference,
  swarmHeader,
} from "../src/swarm.js";
import { setSwarmFsPath } from "../src/swarm-fs.js";
import { content, importFiles } from "./helpers.js";
import {
  createLocalWorkflowEnv,
  type LocalWorkflowEnv,
} from "./swarm-workflow-harness.js";

const LEGACY_URL = "https://scope.example/v1/1111111111111111/2222222222222222";

describe(
  "account profile and local swarm status/members",
  { tags: ["unit"], timeout: 30_000 },
  () => {
    let wf: LocalWorkflowEnv;

    beforeEach(async () => {
      wf = await createLocalWorkflowEnv("wf-member");
    });

    afterEach(async () => {
      vi.restoreAllMocks();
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
    }, 20_000);

    it(
      "preserves unchanged profiles and rejects malformed persisted fields without repairing or replacing them",
      { tags: ["release-e2e"], timeout: 20_000 },
      async () => {
        const initial = await updateAccountProfile(wf.context, {});
        expect(initial.profile).toMatchObject({ name: "", description: "" });
        expect(await updateAccountProfile(wf.context, {})).toEqual(initial);
        const { profile } = await updateAccountProfile(wf.context, {
          name: "Maintainer",
        });
        const file = join(
          wf.home,
          ".ipab",
          "profiles",
          `${createHash("sha256").update(profile.publicKey).digest("hex")}.json`,
        );
        for (const change of [
          { extra: true },
          { publicKey: "another-account" },
          { name: null },
          { name: "a".repeat(257) },
          { description: null },
          { description: "a".repeat(2049) },
          { updatedAt: null },
          { updatedAt: "not-a-date" },
        ]) {
          const saved = JSON.stringify({ ...profile, ...change });
          await writeFile(file, saved);
          await expect(accountProfile(wf.context)).rejects.toThrow(
            "Invalid protected account profile",
          );
          expect(await readFile(file, "utf8")).toBe(saved);
        }
        await expect(
          updateAccountProfile(wf.context, { description: "new" }),
        ).rejects.toThrow("local persistence failed");
        await writeFile(file, JSON.stringify(profile));
        expect(await accountProfile(wf.context)).toEqual(profile);
      },
    );

    it(
      "reports selected-HEAD acquisition failures distinctly from invalid content and preserves raw reference reads",
      { tags: ["release-e2e"], timeout: 20_000 },
      async () => {
        const payload = await content(wf.store);
        await setSwarmFsPath(
          wf.context,
          LOCAL_SWARM_URL,
          "docs/current",
          payload.root,
        );
        const header = await swarmHeader(wf.context, LOCAL_SWARM_URL);
        expect(await artifactValue(wf.store, header.stateCid)).toBe(
          header.stateCid,
        );
        const get = wf.store.block.get.bind(wf.store.block);
        const timeout = new Error("acquisition timeout");
        timeout.name = "TimeoutError";
        for (const failure of [
          new ContentError("missing_block", "missing payload"),
          new ContentError("acquisition_failed", "source offline"),
          new GatewayReadError([], true, payload.root),
          timeout,
          new ContentBundleError(
            "CONTENT_UNAVAILABLE",
            "nested failure",
            "",
            "",
            [],
            { cause: new ContentError("missing_block", "nested missing") },
          ),
        ]) {
          const spy = vi
            .spyOn(wf.store.block, "get")
            .mockImplementation((value, options) => {
              if (value === payload.root) return Promise.reject(failure);
              return get(value, options);
            });
          const resolution = resolveReference(
            wf.context,
            "ipab:///docs/current",
            LOCAL_SWARM_URL,
            () => payload.root,
          );
          await expect(resolution).rejects.toMatchObject({
            code: "CONTENT_UNAVAILABLE",
            phase: "acquisition",
          });
          await expect(resolution).rejects.toThrow(
            `HEAD publication ${header.head.root}`,
          );
          expect(
            await resolveReference(
              wf.context,
              "ipab:///docs/current",
              LOCAL_SWARM_URL,
              () => payload.root,
              true,
            ),
          ).toEqual({ cid: payload.root, targetCid: payload.root });
          spy.mockRestore();
        }
        const plain = await importFiles(wf.store, {
          "notes.txt": "not a Bundle",
        });
        await setSwarmFsPath(wf.context, LOCAL_SWARM_URL, "docs/plain", plain);
        await expect(
          resolveReference(
            wf.context,
            "ipab:///docs/plain",
            LOCAL_SWARM_URL,
            () => plain,
          ),
        ).rejects.toBeInstanceOf(ContentBundleError);
        await expect(
          resolveReference(wf.context, plain, undefined, () => plain),
        ).rejects.toBeInstanceOf(ContentBundleError);
        await expect(
          resolveReference(
            wf.context,
            "ipab:///docs/current",
            undefined,
            () => payload.root,
          ),
        ).rejects.toThrow("Select a configuration");
        await expect(
          resolveReference(
            wf.context,
            "ipab:///missing",
            LOCAL_SWARM_URL,
            () => payload.root,
          ),
        ).rejects.toThrow("not found");
        await expect(
          resolveReference(
            wf.context,
            payload.root,
            LEGACY_URL,
            () => payload.root,
          ),
        ).rejects.toMatchObject({ code: "LEGACY_SWARM_RETIRED" });
      },
    );
  },
);

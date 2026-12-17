import { CID } from "multiformats/cid";
import { describe, expect, it } from "vitest";
import { openBundle } from "@ipab/bundle";
import {
  ARTIFACT_SCHEMA_CID,
  LEGACY_V0_ARTIFACT_SCHEMA_CID,
  artifactType,
  legacyV0ArtifactType,
} from "@ipab/bundle/swarm-state/contract";
import {
  migrateLegacyLocalSwarmArtifacts,
  normalizeArtifactTimestamp,
} from "../src/artifact-migration.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import {
  artifactValue,
  jsonBundle,
  pointer,
  publish,
  type SwarmContext,
} from "../src/swarm.js";
import { applyUnixfsMutations } from "../src/unixfs-tree.js";
import { fixture } from "./helpers.js";

describe(
  "legacy v0 Artifact migration in Local Swarm",
  { tags: ["mock"] },
  () => {
    it("normalizes RFC3339, parseable date strings, and fallback timestamps", () => {
      const fallback = "2026-12-17T08:00:00.000Z";
      expect(
        normalizeArtifactTimestamp("2026-12-11T00:00:00Z", fallback),
      ).toEqual({
        timestamp: "2026-12-11T00:00:00Z",
        normalized: false,
      });
      expect(
        normalizeArtifactTimestamp("2026-12-11 00:00:00 UTC", fallback),
      ).toEqual({
        timestamp: "2026-12-11T00:00:00.000Z",
        normalized: true,
      });
      expect(normalizeArtifactTimestamp("not-a-date", fallback)).toEqual({
        timestamp: fallback,
        normalized: true,
      });
    });

    it("migrates legacy v0 Artifact chains in Local Swarm and supports dryRun & idempotency", async () => {
      const work = await fixture();
      try {
        const ctx: SwarmContext = {
          store: work.store,
          stateDir: work.stateDir,
          env: { ...process.env, HOME: work.root, USERPROFILE: work.root },
        };

        const contentType = {
          contentType: "application/json",
          schema: { type: "object" },
        };
        const payloadV1 = await jsonBundle(work.store, contentType, { rev: 1 });
        const payloadV2 = await jsonBundle(work.store, contentType, { rev: 2 });
        const freshPayload = await jsonBundle(work.store, contentType, {
          fresh: true,
        });

        // Publish one modern artifact via normal publish()
        await publish(ctx, freshPayload, {
          swarm: LOCAL_SWARM_URL,
          name: "docs/modern",
        });

        // Craft a 2-revision legacy v0 Artifact chain (including an unvalidated non-RFC3339 timestamp)
        const legacyPrevCid = await jsonBundle(
          work.store,
          legacyV0ArtifactType,
          {
            value: payloadV1,
            timestamp: "not-a-date",
          },
        );
        const legacyHeadCid = await jsonBundle(
          work.store,
          legacyV0ArtifactType,
          {
            value: payloadV2,
            previous: legacyPrevCid,
            timestamp: "2026-12-11T00:00:00Z",
          },
        );

        // Verify legacy artifact uses LEGACY_V0_ARTIFACT_SCHEMA_CID
        const legacyShallow = await openBundle(CID.parse(legacyHeadCid), {
          shallow: true,
          resolveCid: (cid) => work.store.block.get(cid.toString()),
        });
        expect(legacyShallow.schemaKey).toBe(LEGACY_V0_ARTIFACT_SCHEMA_CID);

        // Bind legacy artifact into Local Swarm tree directly
        const head = await pointer(ctx, LOCAL_SWARM_URL);
        const before = await head.read();
        const { newRootCid } = await applyUnixfsMutations(
          work.store,
          CID.parse(before.root),
          [
            {
              op: "set",
              path: "docs/legacy",
              targetCid: CID.parse(legacyHeadCid),
            },
          ],
        );
        await head.write(
          newRootCid.toV1().toString(),
          before.cid,
          "seed-legacy-artifact",
        );

        // 1. dryRun reports migration plan without mutating HEAD
        const headBeforeDryRun = (await head.read()).root;
        const dryRunResult = await migrateLegacyLocalSwarmArtifacts(ctx, {
          dryRun: true,
          fallbackTimestamp: "2026-12-17T08:00:00.000Z",
        });
        expect(dryRunResult.dryRun).toBe(true);
        expect(dryRunResult.migratedCount).toBe(1);
        expect(dryRunResult.headCid).toBe(headBeforeDryRun);
        expect(dryRunResult.entries).toEqual([
          {
            path: "docs/legacy",
            oldCid: legacyHeadCid,
            newCid: legacyHeadCid,
            historyMigratedCount: 1,
            normalizedTimestamp: true,
          },
        ]);
        expect((await head.read()).root).toBe(headBeforeDryRun);

        // 2. Real migration repacks both head & previous with normalized artifactType
        const migrated = await migrateLegacyLocalSwarmArtifacts(ctx, {
          fallbackTimestamp: "2026-12-17T08:00:00.000Z",
        });
        expect(migrated.dryRun).toBe(false);
        expect(migrated.migratedCount).toBe(1);
        expect(migrated.headCid).not.toBe(migrated.previousHeadCid);
        const entry = migrated.entries[0]!;
        expect(entry.path).toBe("docs/legacy");
        expect(entry.oldCid).toBe(legacyHeadCid);
        expect(entry.newCid).not.toBe(legacyHeadCid);
        expect(entry.historyMigratedCount).toBe(1);
        expect(entry.normalizedTimestamp).toBe(true);

        // New artifact validates under current artifactType and unwraps cleanly to payloadV2
        const newBundle = await openBundle(CID.parse(entry.newCid), {
          resolveCid: (cid) => work.store.block.get(cid.toString()),
        });
        expect(newBundle.schemaKey).toBe(ARTIFACT_SCHEMA_CID);
        expect(await artifactValue(work.store, entry.newCid)).toBe(payloadV2);

        // Verify migrated `previous` also validates under new artifactType with normalized timestamp
        const newEntryJson = JSON.parse(
          await new Response(await newBundle.readFile("entry.json")).text(),
        ) as { value: string; previous?: string; timestamp: string };
        expect(newEntryJson.previous).toBeTruthy();
        expect(newEntryJson.previous).not.toBe(legacyPrevCid);
        const newPrevBundle = await openBundle(
          CID.parse(newEntryJson.previous!),
          {
            resolveCid: (cid) => work.store.block.get(cid.toString()),
          },
        );
        expect(newPrevBundle.schemaKey).toBe(ARTIFACT_SCHEMA_CID);
        const newPrevJson = JSON.parse(
          await new Response(await newPrevBundle.readFile("entry.json")).text(),
        ) as { value: string; timestamp: string };
        expect(newPrevJson).toEqual({
          value: payloadV1,
          timestamp: "2026-12-17T08:00:00.000Z",
        });

        // Confirm new artifactType itself rejects invalid timestamp
        await expect(
          jsonBundle(work.store, artifactType, {
            value: payloadV1,
            timestamp: "not-a-date",
          }),
        ).rejects.toThrow();

        // 3. Re-running migration is idempotent (0 entries migrated, HEAD unchanged)
        const secondRun = await migrateLegacyLocalSwarmArtifacts(ctx);
        expect(secondRun.migratedCount).toBe(0);
        expect(secondRun.entries).toEqual([]);
        expect(secondRun.headCid).toBe(migrated.headCid);
      } finally {
        await work.cleanup();
      }
    });
  },
);

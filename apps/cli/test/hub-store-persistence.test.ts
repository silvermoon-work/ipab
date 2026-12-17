import { mkdirSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  atomicWriteJsonDurable,
  listHubSwarms,
  renameReplacingWithRetry,
  saveHubSwarm,
  withFileLock,
} from "../src/hub-store.js";

describe(
  "hub-store durable persistence, Windows rename retry, and cross-process locking (ARCH-023)",
  { tags: ["unit"] },
  () => {
    let root: string;

    beforeEach(async () => {
      mkdirSync(resolve(".test-work"), { recursive: true });
      root = await mkdtemp(join(resolve(".test-work"), "hub-store-dur-"));
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    it("retries transient EBUSY/EPERM/EACCES rename errors and succeeds", async () => {
      const src = join(root, "tmp.json");
      const dest = join(root, "dest.json");
      await writeFile(src, "hello", "utf8");

      let attempts = 0;
      const codes = ["EBUSY", "EPERM", "EACCES"];
      await renameReplacingWithRetry(src, dest, {
        initialDelayMs: 1,
        renameFn: async (from, to) => {
          attempts += 1;
          if (attempts <= codes.length) {
            const code = codes[attempts - 1]!;
            const err = new Error(`lock ${code}`) as NodeJS.ErrnoException;
            err.code = code;
            throw err;
          }
          const { rename } = await import("node:fs/promises");
          await rename(from, to);
        },
      });

      expect(attempts).toBe(4);
      expect(await readFile(dest, "utf8")).toBe("hello");
    });

    it("cleans up temp file when atomicWriteJsonDurable exhausts rename retries", async () => {
      const target = join(root, "state.json");
      await expect(
        atomicWriteJsonDurable(
          target,
          { ok: true },
          {
            renameFn: () => {
              const err = new Error("persistent lock") as NodeJS.ErrnoException;
              err.code = "EPERM";
              return Promise.reject(err);
            },
          },
        ),
      ).rejects.toMatchObject({ code: "EPERM" });

      const { readdir } = await import("node:fs/promises");
      const remaining = await readdir(root);
      expect(remaining.filter((name) => name.endsWith(".tmp"))).toEqual([]);
    });

    it("reclaims stale dead-PID lockfiles and serializes concurrent saveHubSwarm writes", async () => {
      const stateDir = join(root, "state");
      const lockPath = join(stateDir, "hub-swarms.json.lock");
      mkdirSync(stateDir, { recursive: true });
      // Write a lockfile owned by a non-existent PID
      await writeFile(
        lockPath,
        JSON.stringify({ pid: 999_999_999, createdAt: Date.now() }),
        "utf8",
      );

      let inside = false;
      await withFileLock(
        lockPath,
        () => {
          inside = true;
          return Promise.resolve();
        },
        { initialDelayMs: 1 },
      );
      expect(inside).toBe(true);

      // Concurrent saveHubSwarm calls for distinct aliases must not lose any updates
      await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          saveHubSwarm(stateDir, {
            alias: `hub-${String(idx)}`,
            url: `https://hub-${String(idx)}.example`,
            owner: `owner-${String(idx)}`,
            knownAuthorityEpoch: 1,
          }),
        ),
      );
      const saved = await listHubSwarms(stateDir);
      expect(saved).toHaveLength(8);
      expect(saved.map((e) => e.alias).sort()).toEqual(
        Array.from({ length: 8 }, (_, idx) => `hub-${String(idx)}`).sort(),
      );
    });
  },
);

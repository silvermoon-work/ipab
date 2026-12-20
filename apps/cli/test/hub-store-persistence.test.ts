import { mkdirSync } from "node:fs";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  atomicWriteJsonDurable,
  getHubSwarm,
  hubSwarmsPath,
  listHubSwarms,
  normalizeHubRegistrationAlias,
  renameReplacingWithRetry,
  resolveHubSwarm,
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

    it("BUG-021: reserves built-in local alias at registration and persistence boundaries without mutating files", async () => {
      // Exact and whitespace-padded "local" rejected with RESERVED_SWARM_ALIAS (1 / hub)
      for (const reserved of ["local", "  local  ", "\tlocal\n"]) {
        try {
          normalizeHubRegistrationAlias(reserved);
          expect.unreachable("expected reserved alias rejection");
        } catch (cause) {
          expect(cause).toMatchObject({
            exitCode: 1,
            code: "RESERVED_SWARM_ALIAS",
            phase: "hub",
            message:
              'Swarm alias "local" is reserved for the built-in local Swarm. Choose another --alias.',
          });
        }
      }

      // Case-sensitive near-neighbors remain valid and are NOT lowercased or suffixed
      expect(normalizeHubRegistrationAlias("Local")).toBe("Local");
      expect(normalizeHubRegistrationAlias("LOCAL")).toBe("LOCAL");
      expect(normalizeHubRegistrationAlias("  local-2  ")).toBe("local-2");

      // Invalid syntax retains exitCode 2 / INVALID_ARGUMENT
      for (const invalid of [
        "",
        "   ",
        "bad alias",
        "bad/alias",
        "bad\\alias",
        "x".repeat(65),
      ]) {
        expect(() => normalizeHubRegistrationAlias(invalid)).toThrow();
        try {
          normalizeHubRegistrationAlias(invalid);
        } catch (cause) {
          expect(cause).toMatchObject({
            exitCode: 2,
            code: "INVALID_ARGUMENT",
          });
        }
      }

      // Direct saveHubSwarm refuses exact and padded "local" with zero disk write
      const stateDir = join(root, "reserved-state");
      mkdirSync(stateDir, { recursive: true });
      for (const alias of ["local", "  local  "]) {
        await expect(
          saveHubSwarm(stateDir, {
            alias,
            url: "https://hub.example.com",
            owner: "owner-pub",
            knownAuthorityEpoch: 1,
          }),
        ).rejects.toMatchObject({
          exitCode: 1,
          code: "RESERVED_SWARM_ALIAS",
          phase: "hub",
        });
      }
      await expect(access(hubSwarmsPath(stateDir))).rejects.toMatchObject({
        code: "ENOENT",
      });

      // Persisted registry containing a shadow "local" entry is rejected explicitly without auto-rewrite
      const poisonedPath = hubSwarmsPath(stateDir);
      const poisonedRaw = `${JSON.stringify(
        {
          v: 1,
          defaultAlias: null,
          swarms: [
            {
              alias: "local",
              url: "https://hub.example.com",
              owner: "owner-pub",
              knownAuthorityEpoch: 1,
            },
          ],
        },
        null,
        2,
      )}\n`;
      await writeFile(poisonedPath, poisonedRaw, "utf8");

      for (const op of [
        () => listHubSwarms(stateDir),
        () => getHubSwarm(stateDir, "local"),
        () => resolveHubSwarm(stateDir, "local"),
        () =>
          saveHubSwarm(stateDir, {
            alias: "work",
            url: "https://hub2.example.com",
            owner: "owner-pub-2",
            knownAuthorityEpoch: 1,
          }),
      ]) {
        await expect(op()).rejects.toMatchObject({
          exitCode: 1,
          code: "RESERVED_SWARM_ALIAS",
          phase: "hub",
        });
      }
      expect(await readFile(poisonedPath, "utf8")).toBe(poisonedRaw);
    });
  },
);

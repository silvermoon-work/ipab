import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonHubManager } from "../src/daemon-hub.js";
import { recordHubHealthObservation } from "../src/diagnostics-journal.js";
import { hubSwarmsPath, type HubSwarmEntry } from "../src/hub-store.js";
import type { HubClient, VerifiedHubInfo } from "../src/hub-client.js";
import {
  buildHubSwarmStatuses,
  pointer,
  type SwarmContext,
} from "../src/swarm.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

describe(
  "Swarm buildHubSwarmStatuses & DaemonHubManager coalescing/health branches",
  { tags: ["unit"] },
  () => {
    let root: string;

    beforeEach(async () => {
      mkdirSync(resolve(".test-work"), { recursive: true });
      root = await mkdtemp(join(resolve(".test-work"), "cov-swarm-hub-"));
      cleanups.push(() => rm(root, { recursive: true, force: true }));
    });

    it("parses hub-swarms.json defensively and formats idle, ok, and error statuses in buildHubSwarmStatuses", async () => {
      const stateDir = join(root, "state");
      await mkdir(stateDir, { recursive: true });

      // Non-object / invalid JSON -> []
      await writeFile(
        hubSwarmsPath(stateDir),
        JSON.stringify({ swarms: "bad" }),
        "utf8",
      );
      expect(buildHubSwarmStatuses(stateDir)).toEqual([]);

      // Mix of invalid entries (null, missing fields, invalid epoch) and valid entries
      await writeFile(
        hubSwarmsPath(stateDir),
        JSON.stringify({
          swarms: [
            null,
            { alias: "incomplete" },
            {
              alias: "idle-hub",
              url: "https://idle.example",
              owner: "own-idle",
              knownAuthorityEpoch: 0, // invalid -> fallback 1
            },
            {
              alias: "ok-hub",
              url: "https://ok.example",
              owner: "own-ok",
              knownAuthorityEpoch: 2,
              swarmId: "sw-ok",
              lastSeq: 5,
              lastHeadCid: "bafkreiok",
            },
            {
              alias: "err-hub",
              url: "https://err.example",
              owner: "own-err",
              knownAuthorityEpoch: 1,
            },
          ],
        }),
        "utf8",
      );

      // Record health for ok-hub (healthy) and err-hub (error)
      recordHubHealthObservation(stateDir, {
        key: "https://ok.example\nown-ok",
        url: "https://ok.example",
        owner: "own-ok",
        swarmId: null,
        observedAt: "2026-12-18T00:00:00Z",
        reachability: "ok",
        trust: "ok",
        read: "ok",
        write: "ok",
        lastSeq: null,
        lastHeadCid: null,
        lastSuccessAt: "2026-12-18T00:00:00Z",
        lastFailureAt: null,
        errorCode: null,
        errorMessage: null,
      });

      recordHubHealthObservation(stateDir, {
        key: "https://err.example\nown-err",
        url: "https://err.example",
        owner: "own-err",
        swarmId: null,
        observedAt: "2026-12-18T00:00:00Z",
        reachability: "error",
        trust: "unknown",
        read: "unknown",
        write: "unknown",
        lastSeq: null,
        lastHeadCid: null,
        lastSuccessAt: null,
        lastFailureAt: "2026-12-18T00:00:00Z",
        errorCode: "HUB_UNAVAILABLE",
        errorMessage: "connection refused",
      });

      const statuses = buildHubSwarmStatuses(stateDir);
      expect(statuses).toHaveLength(3);
      expect(statuses[0]).toMatchObject({
        alias: "idle-hub",
        knownAuthorityEpoch: 1,
        running: false,
        health: null,
        sync: { status: "idle" },
      });
      expect(statuses[1]).toMatchObject({
        alias: "ok-hub",
        swarmId: "sw-ok",
        lastSeq: 5,
        lastHeadCid: "bafkreiok",
        running: true,
        sync: { status: "ok" },
      });
      expect(statuses[2]).toMatchObject({
        alias: "err-hub",
        running: false,
        error: "connection refused",
        sync: { status: "error" },
      });

      // Retired legacy swarm URL rejected by pointer()
      await expect(
        pointer({} as SwarmContext, "https://legacy-p2p.example"),
      ).rejects.toThrow();
    });

    it("coalesces concurrent fetchVerifiedInfo calls, handles abort reasons, and merges health observations", async () => {
      const stateDir = join(root, "hub-mgr");
      await mkdir(stateDir, { recursive: true });
      const manager = new DaemonHubManager({
        stateDir,
        env: { HOME: root, USERPROFILE: root },
        mutex: { run: <T>(_k: string, fn: () => Promise<T>) => fn() },
        maxCacheBytes: 1024 * 1024,
        requestTimeoutMs: 500,
        maxRetries: 1,
        retryBaseDelayMs: 10,
        retryMaxDelayMs: 50,
      });
      cleanups.push(() => manager.close());

      const priv = manager as unknown as {
        fetchVerifiedInfoCoalesced: (
          entry: HubSwarmEntry,
          client: HubClient,
          signal?: AbortSignal,
        ) => Promise<VerifiedHubInfo>;
        recordMergedHealth: (input: Record<string, unknown>) => void;
        recordOfflineFallbackObservation: (
          entry: HubSwarmEntry,
          op: string,
          verified: { seq: number; headCid: string; swarmId: string },
          cause: unknown,
        ) => void;
      };

      const entry: HubSwarmEntry = {
        alias: "h1",
        url: "https://h1.example",
        owner: "own-1",
        knownAuthorityEpoch: 1,
      };

      // 1. Coalescing without signal & with abort signal (string reason & non-string reason)
      let resolveInfo!: (v: VerifiedHubInfo) => void;
      const fakeClient = {
        fetchVerifiedInfo: vi.fn(
          () =>
            new Promise<VerifiedHubInfo>((r) => {
              resolveInfo = r;
            }),
        ),
      } as unknown as HubClient;

      const p1 = priv.fetchVerifiedInfoCoalesced(entry, fakeClient);
      const p2 = priv.fetchVerifiedInfoCoalesced(entry, fakeClient);
      const acStr = new AbortController();
      const p3 = priv.fetchVerifiedInfoCoalesced(
        entry,
        fakeClient,
        acStr.signal,
      );
      const acObj = new AbortController();
      const p4 = priv.fetchVerifiedInfoCoalesced(
        entry,
        fakeClient,
        acObj.signal,
      );
      const acErr = new AbortController();
      const p5 = priv.fetchVerifiedInfoCoalesced(
        entry,
        fakeClient,
        acErr.signal,
      );

      acStr.abort("cancelled-str");
      acObj.abort(42);
      acErr.abort(new Error("cancelled-err"));

      await expect(p3).rejects.toThrow("cancelled-str");
      await expect(p4).rejects.toThrow("Aborted");
      await expect(p5).rejects.toThrow("cancelled-err");

      resolveInfo({ info: { seq: 1 } } as unknown as VerifiedHubInfo);
      expect(await p1).toEqual(await p2);

      // 2. Coalescing rejection with non-Error value
      let rejectInfo!: (e: unknown) => void;
      const failClient = {
        fetchVerifiedInfo: vi.fn(
          () =>
            new Promise<VerifiedHubInfo>((_r, rej) => {
              rejectInfo = rej;
            }),
        ),
      } as unknown as HubClient;
      const f1 = priv.fetchVerifiedInfoCoalesced(entry, failClient);
      const acWait = new AbortController();
      const f2 = priv.fetchVerifiedInfoCoalesced(
        entry,
        failClient,
        acWait.signal,
      );
      rejectInfo("plain-string-error");
      await expect(f1).rejects.toBe("plain-string-error");
      await expect(f2).rejects.toThrow("plain-string-error");

      // 3. recordMergedHealth and recordOfflineFallbackObservation with non-Error cause
      priv.recordMergedHealth({
        key: "https://h1.example\nown-1",
        url: "https://h1.example",
        owner: "own-1",
        swarmId: null,
        observedAt: "2026-12-18T00:00:00Z",
        reachability: "error",
        trust: "unknown",
        read: "unknown",
        lastSeq: null,
        lastHeadCid: null,
        outcome: "failure",
        errorCode: "ERR",
        errorMessage: "failed",
      });
      priv.recordOfflineFallbackObservation(
        entry,
        "fs.ls",
        { seq: 2, headCid: "bafkrei2", swarmId: "sw-1" },
        "non-error-offline",
      );

      // requireEntry throws SWARM_NOT_FOUND for unknown ref
      await expect(manager.requireEntry("missing-hub")).rejects.toMatchObject({
        code: "SWARM_NOT_FOUND",
      });
    });
  },
);

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_ALIAS, LOCAL_SWARM_URL } from "../src/config.js";
import { serveDaemon } from "../src/daemon.js";
import { swarmDaemon } from "../src/swarm.js";
import type { DaemonStatusSnapshot } from "../src/daemon-ui.js";
import {
  createLocalWorkflowEnv,
  type LocalWorkflowEnv,
} from "./swarm-workflow-harness.js";

describe("swarmDaemon lifecycle on local Swarm", { tags: ["unit"] }, () => {
  let wf: LocalWorkflowEnv;

  beforeEach(async () => {
    wf = await createLocalWorkflowEnv("wf-daemon");
  });

  afterEach(async () => {
    await wf.cleanup();
  });

  it("starts loopback UI/API, runs local Swarm synchronize callback, and shuts down cleanly on abort", async () => {
    const controller = new AbortController();
    let getStatus: (() => DaemonStatusSnapshot) | undefined;
    const syncCalls: string[] = [];

    const run = swarmDaemon(
      {
        ...wf.context,
        syncInterval: 0,
        daemonReady: (status, onListen, extra) => {
          getStatus = status;
          return serveDaemon(wf.stateDir, {
            port: 0,
            env: wf.env,
            ...(status ? { status } : {}),
            ...(onListen ? { onListen } : {}),
            ...(extra ?? {}),
          });
        },
      },
      controller.signal,
      (_ctx, url, report) => {
        syncCalls.push(url);
        report?.({
          headCid: null,
          stateCid: null,
          skills: { status: "ok", count: 1, error: null },
          typeSkills: { status: "ok", count: 0, error: null },
          templates: { status: "ok", count: 3, error: null },
          registry: { status: "ok", count: 0, error: null },
        });
        setTimeout(() => {
          controller.abort();
        }, 20);
        return Promise.resolve();
      },
    );

    await expect(run).rejects.toThrow();
    expect(syncCalls.length).toBeGreaterThanOrEqual(1);
    expect(syncCalls[0]).toBe(LOCAL_SWARM_URL);
    const snapshot = getStatus?.();
    expect(snapshot?.swarms).toHaveLength(1);
    expect(snapshot?.swarms[0]?.alias).toBe(LOCAL_SWARM_ALIAS);
    expect(snapshot?.swarms[0]?.sync.status).toBe("ok");
  });

  it("isolates synchronize errors without crashing the daemon loop", async () => {
    const controller = new AbortController();
    let getStatus: (() => DaemonStatusSnapshot) | undefined;
    const diagnostic = vi.fn();

    const run = swarmDaemon(
      {
        ...wf.context,
        syncInterval: 0,
        diagnostic,
        daemonReady: (status, onListen, extra) => {
          getStatus = status;
          return serveDaemon(wf.stateDir, {
            port: 0,
            env: wf.env,
            ...(status ? { status } : {}),
            ...(onListen ? { onListen } : {}),
            ...(extra ?? {}),
          });
        },
      },
      controller.signal,
      () => {
        setTimeout(() => {
          controller.abort();
        }, 20);
        return Promise.reject(new Error("simulated sync error"));
      },
    );

    await expect(run).rejects.toThrow();
    expect(diagnostic).toHaveBeenCalledWith(
      expect.stringContaining("simulated sync error"),
    );
    expect(getStatus?.().swarms[0]?.sync.status).toBe("error");
  });
});

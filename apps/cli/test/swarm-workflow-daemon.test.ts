import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_SWARM_ALIAS, LOCAL_SWARM_URL } from "../src/config.js";
import { daemonClientEndpoint, serveDaemon } from "../src/daemon.js";
import { DaemonClient } from "../src/daemon-client.js";
import { swarmDaemon } from "../src/daemon-bootstrap.js";
import { emptySyncState, type DaemonStatusSnapshot } from "../src/daemon-ui.js";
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

  it(
    "gracefully shuts down during an in-flight synchronization and releases its daemon lease",
    { tags: ["release-e2e"] },
    async () => {
      const close = vi.fn<() => Promise<void>>().mockResolvedValue();
      const context = { ...wf.context };
      delete context.state;
      let shutdown: (() => void) | undefined;
      await swarmDaemon(
        {
          ...context,
          syncInterval: 0,
          daemonReady: (_status, onListen, options) => {
            shutdown = options?.onShutdown;
            onListen?.({ port: 12345, url: "http://127.0.0.1:12345/" });
            expect(options?.hasActiveWork?.()).toBe(false);
            return Promise.resolve(close);
          },
        },
        new AbortController().signal,
        () => {
          if (!shutdown) throw new Error("Missing daemon shutdown callback");
          setImmediate(shutdown);
          return new Promise<void>(() => {});
        },
      );
      expect(close).toHaveBeenCalledOnce();
      await swarmDaemon(
        {
          ...wf.context,
          daemonReady: (_status, _onListen, options) => {
            options?.onShutdown?.();
            return Promise.resolve(close);
          },
        },
        new AbortController().signal,
      );
      expect(close).toHaveBeenCalledTimes(2);
    },
  );

  it.each([new Error("sync aborted"), "sync aborted"])(
    "aborts pending synchronization and closes readiness for cancellation reason %s",
    { tags: ["release-e2e"] },
    async (reason) => {
      const controller = new AbortController();
      const close = vi.fn<() => Promise<void>>().mockResolvedValue();
      await expect(
        swarmDaemon(
          {
            ...wf.context,
            syncInterval: 0,
            daemonReady: () => Promise.resolve(close),
          },
          controller.signal,
          () => {
            setImmediate(() => {
              controller.abort(reason);
            });
            return new Promise<void>(() => {});
          },
        ),
      ).rejects.toBe(reason);
      expect(close).toHaveBeenCalledOnce();
      expect(wf.state.runs()).toEqual([]);
    },
  );

  it(
    "wakes synchronization after registry changes rather than waiting for the default interval",
    { tags: ["release-e2e"], timeout: 20_000 },
    async () => {
      const controller = new AbortController();
      let getStatus: (() => DaemonStatusSnapshot) | undefined;
      const synchronize = vi.fn(() => Promise.resolve(emptySyncState()));
      const completion = swarmDaemon(
        {
          ...wf.context,
          fetch,
          daemonReady: (status, onListen, extra) => {
            getStatus = status;
            return serveDaemon(wf.stateDir, {
              port: 0,
              env: wf.env,
              ...(status ? { status } : {}),
              ...(onListen ? { onListen } : {}),
              ...extra,
            });
          },
        },
        controller.signal,
        synchronize,
      ).then(
        () => null,
        (error: unknown) => error,
      );
      try {
        const endpoint = await vi.waitFor(
          async () => {
            const found = await daemonClientEndpoint(wf.stateDir);
            expect(found).not.toBeNull();
            return found!;
          },
          { timeout: 10_000 },
        );
        const client = new DaemonClient({
          stateDir: wf.stateDir,
          endpoint,
          autoStart: false,
        });
        expect(synchronize).not.toHaveBeenCalled();
        const url =
          "https://scope.example/v1/1111111111111111/2222222222222222";
        wf.state.registerSwarm(url, "wake-test");
        await client.swarms.remove({ swarm: "wake-test" });
        await vi.waitFor(() => {
          expect(synchronize).toHaveBeenCalledTimes(1);
          expect(getStatus?.().swarms[0]?.sync.status).toBe("ok");
        });
        expect(getStatus?.().syncInterval).toBe(60);
        await client.request("POST", "/v1/daemon/shutdown", {});
        expect(await completion).toBeNull();
      } finally {
        controller.abort();
        await completion;
      }
    },
  );

  it("retries startup lock when a second swarmDaemon starts while the first is shutting down", async () => {
    const c1 = new AbortController();
    const c2 = new AbortController();
    let d1Ready!: () => void;
    const d1ReadyPromise = new Promise<void>((resolve) => {
      d1Ready = resolve;
    });
    let d2Ready!: () => void;
    const d2ReadyPromise = new Promise<void>((resolve) => {
      d2Ready = resolve;
    });

    const run1 = swarmDaemon(
      {
        ...wf.context,
        storeConfig: wf.context.store.configuration,
        syncInterval: 0,
        daemonReady: async (status, onListen, extra) => {
          const close = await serveDaemon(wf.stateDir, {
            port: 0,
            env: wf.context.env,
            ...(status ? { status } : {}),
            ...(onListen ? { onListen } : {}),
            ...(extra ?? {}),
          });
          d1Ready();
          return close;
        },
      },
      c1.signal,
    );

    const run1Result = run1.then(
      () => "resolved" as const,
      () => "aborted" as const,
    );

    await d1ReadyPromise;
    // Start a competing daemon while the first daemon is being aborted/shutting down.
    let d2Started = false;
    const run2 = swarmDaemon(
      {
        ...wf.context,
        storeConfig: wf.context.store.configuration,
        syncInterval: 0,
        daemonReady: async (status, onListen, extra) => {
          const close = await serveDaemon(wf.stateDir, {
            port: 0,
            env: wf.context.env,
            ...(status ? { status } : {}),
            ...(onListen ? { onListen } : {}),
            ...(extra ?? {}),
          });
          d2Started = true;
          d2Ready();
          return close;
        },
      },
      c2.signal,
    );
    const run2Result = run2.then(
      () => "resolved" as const,
      () => "aborted" as const,
    );

    setTimeout(() => {
      c1.abort();
    }, 150);

    await d2ReadyPromise;
    expect(d2Started).toBe(true);
    c2.abort();
    await Promise.all([run1Result, run2Result]);
  });
});

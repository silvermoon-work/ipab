import { afterEach, describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { SessionRunHost } from "../src/daemon-session-registry.js";
import {
  FAKE_APP_CID,
  FakeDownstreamApp,
  FakeSessionRunHost,
  fakeManagedApp,
  installFakeSessionBackend,
  startHarness,
  type Harness,
} from "./daemon-mcp-harness.js";

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function cid(label: string): Promise<string> {
  return CID.createV1(
    0x55,
    await sha256.digest(new TextEncoder().encode(label)),
  ).toString();
}

async function setup() {
  harness = await startHarness();
  const consoleCid = await cid("console-singleton");
  const ordinaryCid = await cid("console-singleton-ordinary");
  const otherSingletonCid = await cid("other-singleton");
  const alias = "ipab://local/apps/console";
  harness.service.state.setConfig("console.cid", consoleCid);
  const host = new FakeSessionRunHost();
  let declared = true;
  const prepare = vi.fn<SessionRunHost["prepareRun"]>(async (params) => {
    const prepared = await host.prepareRun(params);
    return {
      ...prepared,
      appCid:
        params.appCid === "builtin://console" || params.appCid === alias
          ? consoleCid
          : (params.appCid ?? FAKE_APP_CID),
    };
  });
  const resolve = vi.fn<NonNullable<SessionRunHost["resolveExecAppReference"]>>(
    (params) =>
      Promise.resolve(
        params.app === alias || params.app === "builtin://console"
          ? consoleCid
          : params.app,
      ),
  );
  const policy = vi.fn<NonNullable<SessionRunHost["readExecAppSessionPolicy"]>>(
    (appCid) =>
      Promise.resolve(
        declared && (appCid === consoleCid || appCid === otherSingletonCid),
      ),
  );
  const app = new FakeDownstreamApp().addView({
    uri: "ui://fake-app/view",
    html: "<!doctype html><body>console</body>",
  });
  installFakeSessionBackend(harness.registry, {
    app,
    managed: (prepared) => {
      const managed = fakeManagedApp({ pid: process.pid });
      return {
        ...managed,
        ready: managed.ready.then((ready) => {
          if ("kind" in ready) return ready;
          return { ...ready, appCid: prepared.appCid };
        }),
      };
    },
    runHost: {
      prepareRun: prepare,
      resolveExecAppReference: resolve,
      readExecAppSessionPolicy: policy,
      runIpc: host.runIpc.bind(host),
      finishRun: host.finishRun.bind(host),
      cancelRun: host.cancelRun.bind(host),
      publishOutput: host.publishOutput.bind(host),
    },
  });
  await harness.registry.init();
  return {
    harness,
    consoleCid,
    ordinaryCid,
    otherSingletonCid,
    alias,
    prepare,
    resolve,
    policy,
    app,
    setDeclared: (value: boolean) => {
      declared = value;
    },
  };
}

describe(
  "System Console singleton exec sessions",
  { tags: ["unit", "mock"] },
  () => {
    it("reuses builtin, explicit CID and IPAB/IPFS URIs across MCP and HTTP without starting extra runs", async () => {
      const env = await setup();
      const mcp = await env.harness.connectClient();
      const first = await mcp.callTool({
        name: "session_exec",
        arguments: { app: "builtin://console", openBrowser: false },
      });
      expect(first.isError).toBeFalsy();
      expect(first.structuredContent).toMatchObject({ reused: false });
      const id = (first.structuredContent as { sessionId: string }).sessionId;
      for (const app of [
        env.consoleCid,
        `ipfs://${env.consoleCid}`,
        env.alias,
      ]) {
        const response = await env.harness.client.sessions.exec({
          app,
          openBrowser: false,
        });
        expect(response.session.sessionId).toBe(id);
        expect(response.reused).toBe(true);
      }
      const secondMcp = await mcp.callTool({
        name: "session_exec",
        arguments: { app: env.consoleCid, openBrowser: false },
      });
      expect(secondMcp.structuredContent).toMatchObject({
        sessionId: id,
        reused: true,
      });
      expect(env.prepare).toHaveBeenCalledTimes(1);
      expect(env.resolve).toHaveBeenCalledTimes(2);
    });

    it("uses declarations for arbitrary Apps, not Console configuration or name", async () => {
      const env = await setup();
      env.harness.service.state.setConfig("console.cid", null);
      const other = await env.harness.registry.execSession({
        app: env.otherSingletonCid,
      });
      const reused = await env.harness.registry.execSession({
        app: env.otherSingletonCid,
      });
      expect(reused.session.sessionId).toBe(other.session.sessionId);
      expect(reused.reused).toBe(true);
      const consoleDirect = await env.harness.registry.execSession({
        app: env.consoleCid,
      });
      const consoleReused = await env.harness.registry.execSession({
        app: env.consoleCid,
      });
      expect(consoleReused.session.sessionId).toBe(
        consoleDirect.session.sessionId,
      );
      expect(consoleReused.reused).toBe(true);
      expect(env.prepare).toHaveBeenCalledTimes(2);
    });

    it("coalesces concurrent startup and attaches later viewports, including when starting detached", async () => {
      const env = await setup();
      const original = env.prepare.getMockImplementation()!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      env.prepare.mockImplementationOnce(async (params) => {
        await gate;
        return original(params);
      });
      const first = env.harness.registry.execSession(
        { app: "builtin://console" },
        "viewport-a",
      );
      const second = env.harness.registry.execSession(
        { app: env.consoleCid },
        "viewport-b",
      );
      const third = env.harness.registry.execSession({
        app: env.alias,
      });
      await vi.waitFor(() => {
        expect(env.prepare).toHaveBeenCalledTimes(1);
      });
      release();
      const launched = await Promise.all([first, second, third]);
      expect(new Set(launched.map((item) => item.session.sessionId)).size).toBe(
        1,
      );
      expect(
        launched.map((item) => item.reused).filter((value) => !value),
      ).toHaveLength(1);
      const id = launched[0].session.sessionId;
      expect(
        [
          ...(env.harness.registry.snapshotSession(id)?.attachedViewports ??
            []),
        ].sort(),
      ).toEqual(["viewport-a", "viewport-b"]);
      await env.harness.registry.onViewportDisconnected("viewport-a");
      expect(env.harness.registry.snapshotSession(id)?.status).toBe("active");
      await env.harness.registry.onViewportDisconnected("viewport-b");
      expect(env.harness.registry.snapshotSession(id)?.status).toBe("detached");
      const attached = await env.harness.registry.execSession(
        { app: env.consoleCid },
        "viewport-c",
      );
      expect(attached.session.status).toBe("active");
      expect(attached.reused).toBe(true);
      expect(env.prepare).toHaveBeenCalledTimes(1);
    });

    it("keeps ordinary exec independent and does not reuse a closed Console", async () => {
      const env = await setup();
      const normal = await Promise.all([
        env.harness.registry.execSession({ app: env.ordinaryCid, argv: ["a"] }),
        env.harness.registry.execSession({ app: env.ordinaryCid, argv: ["b"] }),
      ]);
      expect(normal[0].session.sessionId).not.toBe(normal[1].session.sessionId);
      expect(normal.map((item) => item.reused)).toEqual([false, false]);
      const first = await env.harness.registry.execSession({
        app: "builtin://console",
      });
      const closed = await env.harness.registry.closeSession({
        sessionId: first.session.sessionId,
        save: false,
      });
      expect(closed.status).toBe("finished");
      const next = await env.harness.registry.execSession({
        app: env.consoleCid,
      });
      expect(next.session.sessionId).not.toBe(first.session.sessionId);
      expect(next.reused).toBe(false);
      expect(env.prepare).toHaveBeenCalledTimes(4);
    });

    it("does not silently discard conflicting explicit arguments and clears failed in-flight starts", async () => {
      const env = await setup();
      env.prepare.mockRejectedValueOnce(new Error("startup failed"));
      const failed = await Promise.allSettled([
        env.harness.registry.execSession({ app: "builtin://console" }),
        env.harness.registry.execSession({ app: env.consoleCid }),
      ]);
      expect(failed.map((item) => item.status)).toEqual([
        "rejected",
        "rejected",
      ]);
      expect(env.prepare).toHaveBeenCalledTimes(1);
      const retry = await env.harness.registry.execSession({
        app: env.consoleCid,
        argv: ["--first"],
      });
      expect(retry.reused).toBe(false);
      const same = await env.harness.registry.execSession({
        app: env.consoleCid,
        argv: ["--first"],
      });
      expect(same.reused).toBe(true);
      await expect(
        env.harness.registry.execSession({
          app: env.consoleCid,
          argv: ["--different"],
        }),
      ).rejects.toMatchObject({ code: "SESSION_ID_CONFLICT", exitCode: 3 });
      expect(env.prepare).toHaveBeenCalledTimes(2);
    });

    it("does not silently collapse a pre-existing duplicate and prefers an active instance", async () => {
      const env = await setup();
      env.setDeclared(false);
      const first = await env.harness.registry.execSession(
        { app: env.consoleCid },
        "old",
      );
      await env.harness.registry.onViewportDisconnected("old");
      const duplicate = await env.harness.registry.execSession({
        app: env.consoleCid,
      });
      expect(duplicate.session.sessionId).not.toBe(first.session.sessionId);
      env.setDeclared(true);
      const selected = await env.harness.registry.execSession({
        app: env.consoleCid,
      });
      expect(selected.session.sessionId).toBe(duplicate.session.sessionId);
      expect(
        env.harness.registry.snapshotSession(first.session.sessionId)?.status,
      ).toBe("detached");
      expect(env.prepare).toHaveBeenCalledTimes(2);
    });
  },
);

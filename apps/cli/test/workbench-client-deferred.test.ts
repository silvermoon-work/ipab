import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { HostError, L1IpcClient, L1IpcError } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { generateEd25519Keypair } from "../src/cli/local-trust-crypto.js";
import {
  localTrustDirPath,
  ROOT_PUBLIC_FILENAME,
} from "../src/cli/local-trust-store.js";
import {
  createDeferredLocalWorkbenchClient,
  createDeferredScopedWorkbenchClient,
  enrichLocalHostNotRunningError,
  type WorkbenchClient,
  type WorkbenchConnectionOptions,
  type WorkbenchTarget,
} from "../src/workbench-client.js";

type PortCall<T> = {
  [K in keyof T]: T[K] extends (...args: infer Args) => Promise<unknown>
    ? readonly [K, ...Args]
    : never;
}[keyof T];

const signal = new AbortController().signal;
const opts = { signal };
const serviceId = "indexer";
const activityId = "activity-1";
const appCid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const target = { root: appCid, path: "/docs" };

const workbenchCalls = [
  ["hostStatus", opts],
  ["hostShutdown", opts],
  ["serviceRegister", { serviceId, appCid, argvTemplate: ["--index"] }, opts],
  ["serviceList", opts],
  ["serviceInspect", serviceId, opts],
  ["serviceEnable", serviceId, opts],
  ["serviceAuthorize", serviceId, opts],
  ["serviceDisable", serviceId, opts],
  ["serviceStart", serviceId, opts],
  ["serviceStop", serviceId, opts],
  ["serviceRestart", serviceId, opts],
  ["serviceUpdate", serviceId, { argvTemplate: ["--rebuild"] }, opts],
  ["serviceRemove", serviceId, opts],
  ["serviceResetFailed", serviceId, opts],
  ["activityOpen", { appCid, forceNew: true, argv: ["doc"] }, opts],
  ["activityList", opts],
  ["activityInspect", activityId, opts],
  [
    "activityAttach",
    { activityId, participantId: "reader", leaseTtlMs: 2000 },
    opts,
  ],
  ["activityHeartbeat", { attachmentId: "lease-1", leaseTtlMs: 6000 }, opts],
  ["activityDetach", "lease-1", opts],
  ["activitySuspend", activityId, opts],
  ["activityKill", activityId, opts],
  [
    "activityRequest",
    {
      activityId,
      payload: { data: "e30" },
      timeoutMilliseconds: 500,
      expectedSessionId: "session-1",
    },
    opts,
  ],
  [
    "activityNotify",
    { activityId, payload: { data: "e30" }, expectedSessionId: "session-1" },
    opts,
  ],
  ["activityLogs", { activityId, offset: "8", limit: 32 }, opts],
  ["activityWait", { activityId, afterSeq: 4, timeoutMs: 200 }, opts],
  ["noteGet", activityId, opts],
  [
    "noteSet",
    { activityId, expectedVersion: 3, text: null, operationId: "note-clear" },
    opts,
  ],
  ["noteHistory", activityId, opts],
  ["trustInspect", opts],
  ["trustEvaluate", { appCid, deviceId: "device-1" }, opts],
  ["trustList", { appCid, deviceId: null, after: "key-1", limit: 12 }, opts],
  ["trustInstall", { roster: "roster" }, opts],
  ["trustApply", { decision: "decision" }, opts],
  ["uploadFile", Buffer.from("file"), opts],
  ["uploadCar", Readable.from([Buffer.from("car")]), opts],
  ["downloadFile", { target, range: { start: 4, end: 9 }, signal }],
  ["downloadCar", { target, signal }],
  [
    "openEvents",
    {
      topics: ["trust.changed"],
      sessions: ["session-1"],
      lastEventId: "b:2",
      signal,
    },
  ],
] satisfies readonly PortCall<WorkbenchClient>[];

const contentCalls = [
  ["snapshot", opts],
  ["inspect", { target }, opts],
  ["list", { target, after: "readme", limit: 6 }, opts],
  ["probe", { cids: [appCid] }, opts],
  [
    "commit",
    {
      expectedHead: appCid,
      changes: [{ kind: "remove", path: "/old", expect: { kind: "any" } }],
    },
    opts,
  ],
] satisfies readonly PortCall<WorkbenchClient["content"]>[];

describe("Deferred workbench client port contracts", { tags: ["mock"] }, () => {
  const remote: WorkbenchTarget = { kind: "remote", name: "lab" };
  const options: WorkbenchConnectionOptions = {
    env: { IPAB_STATE_DIR: "unused" },
  };

  function fixture(method: string, content: boolean) {
    const response = { method };
    const callPort = vi
      .fn<(...args: unknown[]) => Promise<unknown>>()
      .mockResolvedValue(response);
    const port = content
      ? { content: { [method]: callPort } }
      : { [method]: callPort };
    const scopes = vi.fn();
    const client = createDeferredScopedWorkbenchClient(
      remote,
      (selected, call, configuration) => {
        scopes(selected, configuration);
        return call(port as unknown as WorkbenchClient);
      },
      options,
    );
    return { client, scopes, callPort, response };
  }

  it.each(workbenchCalls)(
    "forwards %s to the selected scope",
    async (method, ...args) => {
      const { client, scopes, callPort, response } = fixture(method, false);
      expect(scopes).not.toHaveBeenCalled();
      const result: unknown = Reflect.apply(
        client[method].bind(client),
        undefined,
        args,
      );
      await expect(result).resolves.toBe(response);
      expect(scopes).toHaveBeenCalledExactlyOnceWith(remote, options);
      expect(callPort).toHaveBeenCalledExactlyOnceWith(...args);
    },
  );

  it.each(contentCalls)(
    "forwards content.%s to the selected scope",
    async (method, ...args) => {
      const { client, scopes, callPort, response } = fixture(method, true);
      const result: unknown = Reflect.apply(
        client.content[method],
        client.content,
        args,
      );
      await expect(result).resolves.toBe(response);
      expect(scopes).toHaveBeenCalledExactlyOnceWith(remote, options);
      expect(callPort).toHaveBeenCalledExactlyOnceWith(...args);
    },
  );

  it("reopens the scope on each call and never retries a rejected mutation", async () => {
    const { client, scopes, callPort, response } = fixture(
      "serviceStop",
      false,
    );
    const error = new Error("transport closed after dispatch");
    callPort.mockRejectedValueOnce(error);
    await expect(client.serviceStop(serviceId, opts)).rejects.toBe(error);
    expect(callPort).toHaveBeenCalledTimes(1);
    await expect(client.serviceStop(serviceId, opts)).resolves.toBe(response);
    expect(scopes).toHaveBeenCalledTimes(2);
  });
});

async function withStateFixture(
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const work = path.resolve(".test-work");
  await mkdir(work, { recursive: true });
  const dir = await mkdtemp(path.join(work, "deferred-local-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Local deferred host error diagnostics", { tags: ["unit"] }, () => {
  it("adds trust initialization guidance only after validating a root public key", async () => {
    await withStateFixture(async (stateDir) => {
      const sourceError = new HostError(
        "offline",
        1,
        "HOST_NOT_RUNNING",
        "state",
        { cause: "socket absent" },
      );
      const trustDir = localTrustDirPath(stateDir);
      const root = path.join(trustDir, ROOT_PUBLIC_FILENAME);
      await writeFile(trustDir, "not a directory");
      const nonexistent = enrichLocalHostNotRunningError(
        sourceError,
        stateDir,
        "linux",
      );
      expect(nonexistent.message).not.toContain("missing or invalid");
      expect(nonexistent.details).not.toHaveProperty("trustRoot");

      await rm(trustDir);
      await mkdir(root, { recursive: true });
      const directoryRoot = enrichLocalHostNotRunningError(
        sourceError,
        stateDir,
        "linux",
      );
      expect(directoryRoot.message).toContain("missing or invalid");
      expect(directoryRoot.details).not.toHaveProperty("trustRoot");

      await rm(root, { recursive: true });
      await writeFile(root, "{invalid json}");
      const corruptRoot = enrichLocalHostNotRunningError(
        sourceError,
        stateDir,
        "linux",
      );
      expect(corruptRoot.message).toContain("missing or invalid");
      expect(corruptRoot.details).not.toHaveProperty("trustRoot");

      await writeFile(root, JSON.stringify(generateEd25519Keypair().publicJwk));
      const validRoot = enrichLocalHostNotRunningError(
        sourceError,
        stateDir,
        "linux",
      );
      expect(validRoot.details).toMatchObject({
        stateDir,
        trustRoot: root,
        cause: "socket absent",
      });
      expect(validRoot.details?.nextCommand).toContain("--trust-root");
      expect(validRoot.details?.nextCommand).not.toContain("--init-trust");
      expect(validRoot.message).toContain("--init-trust");
    });
  });

  it("refuses a state directory that is a file or lies beneath a file", async () => {
    await withStateFixture(async (dir) => {
      const file = path.join(dir, "not-a-directory");
      await writeFile(file, "");
      for (const stateDir of [file, path.join(file, "nested")]) {
        await expect(
          createDeferredLocalWorkbenchClient(stateDir).hostStatus(),
        ).rejects.toMatchObject({
          code: "HOST_NOT_RUNNING",
          details: { stateDir, targetKind: "local" },
        });
      }
    });
  });

  it("preserves unexpected filesystem errors instead of claiming the host is offline", async () => {
    await expect(
      createDeferredLocalWorkbenchClient("invalid\0state").hostStatus(),
    ).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
  });
});

it(
  "rewrites local transport errors only, preserving host protocol failures and forwarding signals",
  { tags: ["mock"] },
  async () => {
    await withStateFixture(async (stateDir) => {
      const protocol = new L1IpcError("ENOENT", "app not found", 404);
      const transport = Object.assign(new Error("socket refused"), {
        code: "ECONNREFUSED",
      });
      const status = vi
        .spyOn(L1IpcClient.prototype, "hostStatus")
        .mockRejectedValueOnce(protocol)
        .mockRejectedValueOnce(transport);
      try {
        const client = createDeferredLocalWorkbenchClient(stateDir, {
          endpointDeps: { platform: "linux", geteuid: () => 1000 },
        });
        expect(status).not.toHaveBeenCalled();
        await expect(client.hostStatus(opts)).rejects.toBe(protocol);
        await expect(client.hostStatus(opts)).rejects.toMatchObject({
          code: "HOST_NOT_RUNNING",
          details: { stateDir, cause: "socket refused" },
        });
        expect(status.mock.calls).toEqual([[opts], [opts]]);
        expect(status.mock.instances[0]).toBe(status.mock.instances[1]);
      } finally {
        status.mockRestore();
      }
    });
  },
);

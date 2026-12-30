import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ensureSecureDirectory,
  L1IpcClient,
  type ContentCommitRequest,
} from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { L1Host } from "../src/l1-host.js";
import type { ManagedHomeClient } from "../src/managed-home-client.js";
import { ManagedHomeLeases } from "../src/managed-home-leases.js";
import * as protocol from "../src/managed-home-protocol.js";

const { deferred } = protocol;

async function createFixture(label: string): Promise<string> {
  const base = path.resolve(".test-work");
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, `managed-home-${label}-`));
}

function probeUpgrade(endpoint: string): Promise<number | string> {
  return new Promise((resolve) => {
    const request = http.request({
      socketPath: endpoint,
      path: "/v1/managed-home",
      headers: { Connection: "Upgrade", Upgrade: "ipab-home-v1" },
      signal: AbortSignal.timeout(3_000),
    });
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode ?? "missing status");
    });
    request.on("response", (response) => {
      response.resume();
      resolve(response.statusCode ?? "missing status");
    });
    request.on("error", (error) => {
      resolve(error.message);
    });
    request.end();
  });
}

describe(
  "managed Home on the real local IPC and shared kernel",
  {
    tags: ["release-e2e"],
  },
  () => {
    it(
      "recovers a ready initialization after losing its reply without creating another root",
      { timeout: 45_000 },
      async () => {
        const fixture = await createFixture("ready");
        const stateDir = path.join(fixture, "state");
        const host = new L1Host({ stateDir });
        const clients: ManagedHomeClient[] = [];
        try {
          await ensureSecureDirectory(stateDir);
          await host.start();
          const { connectHomeEndpoint } =
            await import("../src/managed-home-client.js");
          const open = async () => {
            const client = await connectHomeEndpoint(
              host.getEndpoint(),
              host.getStatus(),
            );
            clients.push(client);
            return client;
          };
          const main = new L1IpcClient({ stateDir });
          const mainHead = await main.content.snapshot();
          const kernel = host.getKernelClient();
          const create = vi.spyOn(kernel.root, "create");
          const commit = vi.spyOn(kernel.content, "commit");
          const originalSend = protocol.sendFrame;
          const discarded = deferred<unknown>();
          const send = vi
            .spyOn(protocol, "sendFrame")
            .mockImplementation((socket, frame) => {
              if (
                typeof frame === "object" &&
                frame !== null &&
                "result" in frame &&
                typeof frame.result === "object" &&
                frame.result !== null &&
                "identity" in frame.result
              ) {
                discarded.resolve(frame.result.identity);
                return Promise.reject(new Error("Drop the ready Home reply"));
              }
              return originalSend(socket, frame);
            });
          const initId = randomUUID();
          const first = await open();
          await expect(first.initialize("ready", initId)).rejects.toMatchObject(
            {
              code: "LEASE_REVOKED",
            },
          );
          send.mockRestore();
          const identity = await discarded.promise;
          const readyRow = host.getStore().homes.get("runtime", "ready");
          expect(readyRow).toMatchObject({
            initId,
          });

          const retry = await open();
          await expect(
            retry.initialize("ready", randomUUID()),
          ).rejects.toMatchObject({ code: "HOME_EXISTS" });
          const recovered = await retry.initialize("ready", initId);
          expect(recovered.identity).toEqual(identity);
          expect(readyRow).toEqual({ ...recovered.identity, initId });
          expect(recovered.identity.rootId).not.toBe("main");
          await expect(recovered.snapshot()).resolves.toMatchObject({
            rootId: recovered.identity.rootId,
            expiresAt: null,
          });
          const duplicate = await open();
          await expect(
            duplicate.initialize("ready", initId),
          ).rejects.toMatchObject({ code: "HOME_BUSY" });
          await recovered.release();
          const repeated = await duplicate.initialize("ready", initId);
          expect(repeated.identity).toEqual(recovered.identity);
          expect(create).toHaveBeenCalledExactlyOnceWith({
            initialCid: null,
            ttlMs: null,
          });
          expect(commit).not.toHaveBeenCalled();
          await expect(main.content.snapshot()).resolves.toMatchObject({
            headCid: mainHead.headCid,
          });
        } finally {
          vi.restoreAllMocks();
          for (const client of clients) client.close();
          await host.stop();
          await rm(fixture, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "rejects missing and mismatched Home identities and revokes an active lease on kernel drift",
      { timeout: 45_000 },
      async () => {
        const fixture = await createFixture("identity");
        const stateDir = path.join(fixture, "state");
        const host = new L1Host({ stateDir });
        const clients: ManagedHomeClient[] = [];
        try {
          await ensureSecureDirectory(stateDir);
          await host.start();
          const { connectHomeEndpoint } =
            await import("../src/managed-home-client.js");
          const open = async () => {
            const client = await connectHomeEndpoint(
              host.getEndpoint(),
              host.getStatus(),
            );
            clients.push(client);
            return client;
          };
          const main = new L1IpcClient({ stateDir });
          const mainHead = await main.content.snapshot();
          const { cid } = await main.uploadFile(Buffer.from("must not bind"));
          const kernel = host.getKernelClient();
          const otherRoot = await kernel.root.create({
            initialCid: null,
            ttlMs: null,
          });
          const temporaryRoot = await kernel.root.create({
            initialCid: null,
            ttlMs: 60_000,
          });
          const actualMain = await kernel.root.inspect({ rootId: "main" });
          const firstClient = await open();
          const first = await firstClient.initialize("identity", randomUUID());
          const identity = first.identity;
          const initial = await first.snapshot();
          await first.release();

          const create = vi.spyOn(kernel.root, "create");
          const commit = vi.spyOn(kernel.content, "commit");
          const reader = await open();
          await expect(
            reader.resume({ ...identity, owner: "local" }),
          ).rejects.toMatchObject({ code: "HOME_OWNER_MISMATCH" });
          await expect(
            reader.resume({ ...identity, homeId: "unmapped" }),
          ).rejects.toMatchObject({ code: "HOME_NOT_FOUND" });
          for (const mismatch of [
            { deviceId: randomUUID() },
            { rootId: otherRoot.rootId },
            { rootId: "main" },
          ]) {
            await expect(
              reader.resume({ ...identity, ...mismatch }),
            ).rejects.toMatchObject({ code: "HOME_IDENTITY_MISMATCH" });
          }
          expect(
            host.getStore().homes.get("runtime", "unmapped"),
          ).toBeUndefined();
          expect(
            host.getStore().homes.get("local", identity.homeId),
          ).toBeUndefined();

          const liveKernel = await kernel.kernel.inspect();
          const actualRoot = vi.spyOn(kernel.root, "inspect");
          const actualDevice = vi.spyOn(kernel.kernel, "inspect");
          const drift = {
            "different device": () =>
              actualDevice.mockResolvedValueOnce({
                ...liveKernel,
                deviceId: randomUUID(),
              }),
            "different permanent root": () =>
              actualRoot.mockResolvedValueOnce(otherRoot),
            "temporary root": () =>
              actualRoot.mockResolvedValueOnce({
                ...temporaryRoot,
                rootId: identity.rootId,
              }),
            "main root": () => actualRoot.mockResolvedValueOnce(actualMain),
          };
          for (const [label, reportDrift] of Object.entries(drift)) {
            const lease = await reader.resume(identity);
            reportDrift();
            await expect(
              lease.commit({
                expectedHead: initial.headCid,
                changes: [
                  {
                    kind: "bind",
                    path: "/miswrite",
                    cid,
                    expect: { kind: "absent" },
                  },
                ],
              }),
              label,
            ).rejects.toMatchObject({ code: "HOME_IDENTITY_MISMATCH" });
            await expect(lease.snapshot()).rejects.toMatchObject({
              code: "LEASE_REVOKED",
            });
            expect(host.getStore().homes.pending(identity)).toBeUndefined();
          }
          const valid = await reader.resume(identity);
          await expect(valid.snapshot()).resolves.toMatchObject({
            headCid: initial.headCid,
          });
          expect(create).not.toHaveBeenCalled();
          expect(commit).not.toHaveBeenCalled();
          await expect(main.content.snapshot()).resolves.toMatchObject({
            headCid: mainHead.headCid,
          });
        } finally {
          vi.restoreAllMocks();
          for (const client of clients) client.close();
          await host.stop();
          await rm(fixture, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "keeps ambiguous creation and commit fenced, recovering a commit only on a new kernel boot",
      {
        timeout: 45_000,
      },
      async () => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-managed-uncertain-"),
        );
        const stateDir = path.join(fixture, "state");
        const host = new L1Host({ stateDir });
        const clients: ManagedHomeClient[] = [];
        try {
          await ensureSecureDirectory(stateDir);
          await host.start();
          const { connectHomeEndpoint } =
            await import("../src/managed-home-client.js");
          const open = async () => {
            const connection = await connectHomeEndpoint(
              host.getEndpoint(),
              host.getStatus(),
            );
            clients.push(connection);
            return connection;
          };
          const root = host.getKernelClient().root;
          const create = root.create.bind(root);
          const rootCreate = vi
            .spyOn(root, "create")
            .mockImplementationOnce(async (...args) => {
              await create(...args);
              throw new Error("Injected loss of the root creation response");
            });
          const c = await open();
          const initializeId = randomUUID();
          for (const id of [initializeId, initializeId, randomUUID()]) {
            await expect(
              c.initialize("uncertain-init", id),
            ).rejects.toMatchObject({ code: "HOME_INIT_UNCERTAIN" });
          }
          expect(rootCreate).toHaveBeenCalledTimes(1);

          const home = await c.initialize("uncertain-commit", randomUUID());
          const main = new L1IpcClient({ stateDir });
          const { cid } = await main.uploadFile(
            Buffer.from("committed before acknowledgement loss"),
          );
          const content = host.getKernelClient().content;
          const commit = content.commit.bind(content);
          const committed = vi
            .spyOn(content, "commit")
            .mockImplementationOnce(async (...args) => {
              await commit(...args);
              throw new Error("Injected loss of the commit acknowledgement");
            });
          const { headCid } = await home.snapshot();
          await expect(
            home.commit({
              expectedHead: headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/retained",
                  cid,
                  expect: { kind: "absent" },
                },
              ],
            }),
          ).rejects.toMatchObject({ code: "HOME_COMMIT_UNCERTAIN" });
          expect(host.getStore().homes.pending(home.identity)).toBeDefined();
          const second = await open();
          await expect(second.resume(home.identity)).rejects.toMatchObject({
            code: "HOME_COMMIT_UNCERTAIN",
          });
          expect(committed).toHaveBeenCalledTimes(1);
          await expect(
            second.initialize("unaffected", randomUUID()),
          ).resolves.toBeDefined();
          const oldBoot = host.getStatus().kernel?.cursor;
          await host.stop();
          await host.start();
          expect(host.getStatus().kernel?.cursor).not.toBe(oldBoot);
          const resumed = await (await open()).resume(home.identity);
          expect(host.getStore().homes.pending(home.identity)).toBeUndefined();
          await expect(resumed.inspect("/retained")).resolves.toMatchObject({
            cid,
          });
          await expect(
            (await open()).initialize("uncertain-init", initializeId),
          ).rejects.toMatchObject({ code: "HOME_INIT_UNCERTAIN" });
        } finally {
          vi.restoreAllMocks();
          for (const client of clients) client.close();
          await host.stop();
          await rm(fixture, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );
    it(
      "drains a read and a dispatched commit before granting exactly one successor",
      {
        timeout: 45_000,
      },
      async () => {
        const fixture = await createFixture("drain");
        const stateDir = path.join(fixture, "state");
        const host = new L1Host({ stateDir });
        const allowRead = deferred<void>();
        const allowAck = deferred<void>();
        const readDispatched = deferred<void>();
        const readReleaseSeen = deferred<void>();
        const releaseSeen = deferred<void>();
        const queueSeen = deferred<void>();
        const candidatesSeen = deferred<void>();
        const committed = deferred<void>();
        const clients: ManagedHomeClient[] = [];
        try {
          await ensureSecureDirectory(stateDir);
          const status = await host.start();
          const { connectHomeEndpoint } =
            await import("../src/managed-home-client.js");
          const open = async () => {
            const connection = await connectHomeEndpoint(
              host.getEndpoint(),
              status,
            );
            clients.push(connection);
            return connection;
          };
          const main = new L1IpcClient({ stateDir });
          const { cid } = await main.uploadFile(Buffer.from("drain barrier"));
          const a = await open();
          const b = await open();
          const c = await open();
          const other = await open();
          const unrelated = await other.initialize("unrelated", randomUUID());
          const readLease = await a.initialize("drain", randomUUID());
          const readHead = await readLease.snapshot();
          const content = host.getKernelClient().content;
          const request = Object.getOwnPropertyDescriptor(
            ManagedHomeLeases.prototype,
            "request",
          )?.value as ManagedHomeLeases["request"];
          let writes = 0;
          let releases = 0;
          let observeCandidates = false;
          const candidateRequests: Promise<unknown>[] = [];
          const candidateResults = vi.fn<(result: unknown) => void>();
          vi.spyOn(ManagedHomeLeases.prototype, "request").mockImplementation(
            function (this: ManagedHomeLeases, ...args) {
              const result = request.apply(this, args);
              if (args[1] === "commit" && ++writes === 2) queueSeen.resolve();
              if (args[1] === "release") {
                if (++releases === 1) readReleaseSeen.resolve();
                if (releases === 2) releaseSeen.resolve();
              }
              if (args[1] === "resume" && observeCandidates) {
                candidateRequests.push(result);
                void result.then(candidateResults, () => undefined);
                if (candidateRequests.length === 2) candidatesSeen.resolve();
              }
              return result;
            },
          );

          const originalInspect = content.inspect.bind(content);
          vi.spyOn(content, "inspect").mockImplementationOnce(
            async (...args) => {
              const outcome = await originalInspect(...args);
              readDispatched.resolve();
              await allowRead.promise;
              return outcome;
            },
          );
          const reading = readLease.inspect("/");
          await readDispatched.promise;
          const releasingRead = readLease.release();
          await readReleaseSeen.promise;
          await expect(b.resume(readLease.identity)).rejects.toMatchObject({
            code: "HOME_DRAINING",
            retryable: true,
          });
          allowRead.resolve();
          await expect(reading).resolves.toMatchObject({
            rootCid: readHead.headCid,
            cid: readHead.headCid,
          });
          await releasingRead;
          const old = await a.resume(readLease.identity);
          const initial = await old.snapshot();

          const originalCommit = content.commit.bind(content);
          const kernelCommit = vi
            .spyOn(content, "commit")
            .mockImplementationOnce(async (...args) => {
              const outcome = await originalCommit(...args);
              committed.resolve();
              await allowAck.promise;
              return outcome;
            });
          const writing = old.commit({
            expectedHead: initial.headCid,
            changes: [
              {
                kind: "bind",
                path: "/written",
                cid,
                expect: { kind: "absent" },
              },
            ],
          });
          await committed.promise;
          const queued = expect(
            old.commit({
              expectedHead: initial.headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/cancelled",
                  cid,
                  expect: { kind: "absent" },
                },
              ],
            }),
          ).rejects.toMatchObject({ code: "LEASE_REVOKED" });
          await queueSeen.promise;
          const releasing = old.release();
          await releaseSeen.promise;
          const unrelatedHead = await unrelated.snapshot();
          await unrelated.commit({
            expectedHead: unrelatedHead.headCid,
            changes: [
              { kind: "bind", path: "/kept", cid, expect: { kind: "absent" } },
            ],
          });
          await expect(unrelated.inspect("/kept")).resolves.toMatchObject({
            cid,
          });
          await expect(b.resume(old.identity)).rejects.toMatchObject({
            code: "HOME_DRAINING",
            retryable: true,
          });
          observeCandidates = true;
          const rebinding = Promise.allSettled([
            b.resume(old.identity),
            c.resume(old.identity),
          ]);
          await candidatesSeen.promise;
          observeCandidates = false;
          expect(candidateResults).not.toHaveBeenCalled();
          expect(
            kernelCommit.mock.calls.map(([input]) => input.rootId),
          ).toEqual([old.identity.rootId, unrelated.identity.rootId]);
          allowAck.resolve();
          const [result, candidates] = await Promise.all([
            writing,
            rebinding,
            releasing,
            queued,
          ]);
          const settledOnServer = await Promise.allSettled(candidateRequests);
          expect(settledOnServer.map(({ status }) => status).sort()).toEqual([
            "fulfilled",
            "rejected",
          ]);
          expect(candidateResults).toHaveBeenCalledTimes(1);
          const winner = candidates.find(
            (candidate) => candidate.status === "fulfilled",
          );
          const loser = candidates.find(
            (candidate) => candidate.status === "rejected",
          );
          expect(loser?.reason).toMatchObject({
            code: "HOME_BUSY",
          });
          if (!winner)
            throw new Error("No successor acquired the drained Home");
          const successor = winner.value;
          await expect(old.snapshot()).rejects.toMatchObject({
            code: "LEASE_REVOKED",
          });
          await expect(old.inspect("/written")).rejects.toMatchObject({
            code: "LEASE_REVOKED",
          });
          await expect(
            old.commit({
              expectedHead: result.headCid,
              changes: [
                { kind: "remove", path: "/written", expect: { kind: "any" } },
              ],
            }),
          ).rejects.toMatchObject({ code: "LEASE_REVOKED" });
          await old.release();
          expect(kernelCommit).toHaveBeenCalledTimes(2);
          await expect(successor.snapshot()).resolves.toMatchObject({
            headCid: result.headCid,
          });
          await expect(successor.inspect("/written")).resolves.toMatchObject({
            cid,
          });
          await successor.commit({
            expectedHead: result.headCid,
            changes: [
              {
                kind: "bind",
                path: "/cancelled",
                cid,
                expect: { kind: "absent" },
              },
            ],
          });
          expect(kernelCommit).toHaveBeenCalledTimes(3);
        } finally {
          allowRead.resolve();
          allowAck.resolve();
          vi.restoreAllMocks();
          for (const client of clients) client.close();
          await host.stop();
          await rm(fixture, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );

    it(
      "isolates roots, revokes old writers and resumes the same roots after Host restart",
      {
        timeout: 60_000,
      },
      async () => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-managed-home-"),
        );
        const stateDir = path.join(fixture, "state");
        const host = new L1Host({ stateDir });
        const clients: ManagedHomeClient[] = [];
        async function connect() {
          const { connectHomeEndpoint } =
            await import("../src/managed-home-client.js");
          const { stateHash, workbenchRunId } = host.getStatus();
          const client = await connectHomeEndpoint(host.getEndpoint(), {
            stateHash,
            workbenchRunId,
          });
          clients.push(client);
          return client;
        }

        try {
          await ensureSecureDirectory(stateDir);
          await host.start();
          await expect(probeUpgrade(host.getEndpoint())).resolves.toBe(101);
          const main = new L1IpcClient({ stateDir });
          const mainHead = await main.content.snapshot();
          const firstBlock = await main.uploadFile(Buffer.from("first Home"));
          const secondBlock = await main.uploadFile(Buffer.from("second Home"));
          const local = main.localContent.private;
          const localBlock = await local.uploadFile(
            Buffer.from("local default"),
          );
          const mainBlock = await main.uploadFile(Buffer.from("main default"));
          const [a, b, contender] = await Promise.all([
            connect(),
            connect(),
            connect(),
          ]);
          const [first, second] = await Promise.all([
            a.initialize("default", randomUUID()),
            b.initialize("second", randomUUID()),
          ]);
          expect(first.identity.deviceId).toBe(second.identity.deviceId);
          expect(first.identity.rootId).not.toBe(second.identity.rootId);
          expect(first.identity.rootId).not.toBe("main");
          const localIdentity = host.getStore().homes.get("local", "default");
          expect(localIdentity).toMatchObject({
            owner: "local",
            homeId: "default",
            deviceId: first.identity.deviceId,
          });
          expect(localIdentity?.rootId).not.toBe(first.identity.rootId);
          const target = { root: null, path: "/value" };
          const place = (
            headCid: string,
            cid: string,
          ): ContentCommitRequest & { expectedHead: string } => ({
            expectedHead: headCid,
            changes: [
              {
                kind: "bind",
                path: target.path,
                cid,
                expect: { kind: "absent" },
              },
            ],
          });
          await expect(contender.resume(first.identity)).rejects.toMatchObject({
            code: "HOME_BUSY",
          });

          const firstHead = await first.snapshot();
          const localHead = await local.content.snapshot();
          const [result, , mainResult] = await Promise.all([
            first.commit(place(firstHead.headCid, firstBlock.cid)),
            local.content.commit(place(localHead.headCid, localBlock.cid)),
            main.content.commit(place(mainHead.headCid, mainBlock.cid)),
          ]);
          await expect(
            local.content.inspect({ target }),
          ).resolves.toMatchObject({ cid: localBlock.cid });
          await expect(main.content.inspect({ target })).resolves.toMatchObject(
            { cid: mainBlock.cid },
          );
          const secondHead = await second.snapshot();
          await second.commit({
            expectedHead: secondHead.headCid,
            changes: [
              {
                kind: "bind",
                path: "/value",
                cid: secondBlock.cid,
                expect: { kind: "any" },
              },
            ],
          });

          await first.release();
          const replacement = await contender.resume(first.identity);
          await expect(
            first.commit({
              expectedHead: result.headCid,
              changes: [
                { kind: "remove", path: "/value", expect: { kind: "any" } },
              ],
            }),
          ).rejects.toMatchObject({ code: "LEASE_REVOKED" });
          await expect(replacement.inspect("/value")).resolves.toMatchObject({
            cid: firstBlock.cid,
          });
          await expect(second.inspect("/value")).resolves.toMatchObject({
            cid: secondBlock.cid,
          });

          await replacement.release();
          const rejected = await connect();
          await expect(
            rejected.resume({
              ...first.identity,
              rootId: second.identity.rootId,
            }),
          ).rejects.toMatchObject({ code: "HOME_IDENTITY_MISMATCH" });
          await expect(main.content.snapshot()).resolves.toMatchObject({
            headCid: mainResult.headCid,
          });

          await host.stop();
          await host.start();
          const restored = await (await connect()).resume(first.identity);
          expect(restored.identity).toEqual(first.identity);
          await expect(restored.inspect("/value")).resolves.toMatchObject({
            cid: firstBlock.cid,
          });
          expect(host.getStore().homes.get("local", "default")).toEqual(
            localIdentity,
          );
          await expect(
            local.content.inspect({ target }),
          ).resolves.toMatchObject({ cid: localBlock.cid });
        } finally {
          for (const client of clients) client.close();
          await host.stop();
          await rm(fixture, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          });
        }
      },
    );
  },
);

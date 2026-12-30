import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureSecureDirectory, L1IpcClient } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { L1Host } from "../src/l1-host.js";
import type { ManagedHomeClient } from "../src/managed-home-client.js";
import { ManagedHomeLeases } from "../src/managed-home-leases.js";
import { deferred } from "../src/managed-home-protocol.js";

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
      "cancels the queued writer and drains a lost acknowledgement before regranting",
      {
        timeout: 45_000,
      },
      async () => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-managed-drain-"),
        );
        const stateDir = path.join(fixture, "state");
        const host = new L1Host({ stateDir });
        const allowAck = deferred<void>();
        const releaseSeen = deferred<void>();
        const queueSeen = deferred<void>();
        const secondBind = deferred<void>();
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
          const old = await a.initialize("drain", randomUUID());
          const initial = await old.snapshot();
          const content = host.getKernelClient().content;
          const original = content.commit.bind(content);
          const kernelCommit = vi
            .spyOn(content, "commit")
            .mockImplementationOnce(async (...args) => {
              const outcome = await original(...args);
              committed.resolve();
              await allowAck.promise;
              return outcome;
            });
          const request = Object.getOwnPropertyDescriptor(
            ManagedHomeLeases.prototype,
            "request",
          )?.value as ManagedHomeLeases["request"];
          let writes = 0;
          vi.spyOn(ManagedHomeLeases.prototype, "request").mockImplementation(
            function (this: ManagedHomeLeases, ...args) {
              const result = request.apply(this, args);
              if (args[1] === "commit" && ++writes === 2) queueSeen.resolve();
              if (args[1] === "release") releaseSeen.resolve();
              if (args[1] === "resume") secondBind.resolve();
              return result;
            },
          );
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
          let granted = false;
          const rebinding = b.resume(old.identity).then((result) => {
            granted = true;
            return result;
          });
          await secondBind.promise;
          expect(granted).toBe(false);
          expect(kernelCommit).toHaveBeenCalledTimes(1);
          allowAck.resolve();
          const [result, successor] = await Promise.all([
            writing,
            rebinding,
            releasing,
            queued,
          ]);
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
          expect(kernelCommit).toHaveBeenCalledTimes(2);
        } finally {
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
          const [a, b, contender] = await Promise.all([
            connect(),
            connect(),
            connect(),
          ]);
          const [first, second] = await Promise.all([
            a.initialize("first", randomUUID()),
            b.initialize("second", randomUUID()),
          ]);
          expect(first.identity.deviceId).toBe(second.identity.deviceId);
          expect(first.identity.rootId).not.toBe(second.identity.rootId);
          expect(first.identity.rootId).not.toBe("main");
          await expect(contender.resume(first.identity)).rejects.toMatchObject({
            code: "HOME_BUSY",
          });

          const firstHead = await first.snapshot();
          const result = await first.commit({
            expectedHead: firstHead.headCid,
            changes: [
              {
                kind: "bind",
                path: "/value",
                cid: firstBlock.cid,
                expect: { kind: "any" },
              },
            ],
          });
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
            headCid: mainHead.headCid,
          });

          await host.stop();
          await host.start();
          const restored = await (await connect()).resume(first.identity);
          expect(restored.identity).toEqual(first.identity);
          await expect(restored.inspect("/value")).resolves.toMatchObject({
            cid: firstBlock.cid,
          });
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

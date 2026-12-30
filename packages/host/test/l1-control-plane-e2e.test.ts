import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buffer } from "node:stream/consumers";
import { ensureSecureDirectory, PRIVATE_ROOT_RECEIPT } from "@ipab/host-client";
import { parseStrictJson } from "@ipab/kernel-client";
import {
  StrictSseAbiParser,
  type StrictSseFrame,
} from "../../../test-support/l1-sse.js";
import { describe, expect, it, vi } from "vitest";
import { L1Host, withL1HostClient } from "../src/l1-host.js";
import { L1IpcClient } from "../src/l1-ipc.js";
import { L1KernelWatchdog } from "../src/l1-watchdog.js";
import { deferred } from "../src/managed-home-protocol.js";

const SAMPLE_APP_CID =
  "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";

describe(
  "L1Host control plane E2E over real UDS/Named Pipe + real ipab-kernel",
  { tags: ["release-e2e"] },
  () => {
    it.each(["shared", "private"] as const)(
      "preserves copy CAS and the pinned node from %s during concurrent writes",
      { timeout: 30_000 },
      async (space) => {
        const fixture = await mkdtemp(path.join(tmpdir(), "ipab-copy-cas-"));
        const stateDir = path.join(fixture, "state");
        await ensureSecureDirectory(stateDir);
        const host = new L1Host({ stateDir });
        const client = new L1IpcClient({ stateDir });
        const local = client.localContent.private;
        const [source, target] =
          space === "shared" ? [client, local] : [local, client];
        const from = { space, root: null, path: "/source" } as const;
        const to = {
          space: space === "shared" ? "private" : "shared",
          path: "/destination",
        } as const;
        const inspect = (tree: typeof source, path: string) =>
          tree.content.inspect({ target: { root: null, path } });
        const write = (tree: typeof source, path: string, cid: string) =>
          tree.content.commit({
            expectedHead: null,
            changes: [{ kind: "bind", path, cid, expect: { kind: "any" } }],
          });
        try {
          await host.start();
          const oldNode = (
            await client.uploadFile(Buffer.from("pinned source"))
          ).cid;
          const newNode = (
            await client.uploadFile(Buffer.from("concurrent update"))
          ).cid;
          const sourceStart = await write(source, from.path, oldNode);
          const targetStart = await write(target, "/target-seed", newNode);
          expect(
            new Set([
              sourceStart.headCid,
              targetStart.headCid,
              oldNode,
              newNode,
            ]).size,
          ).toBe(4);
          const kernel = host.getKernelClient();
          const unexpected = () =>
            Promise.reject(new Error("Copy must not stream content"));
          const streams = [
            vi.spyOn(kernel, "downloadCar").mockImplementation(unexpected),
            vi.spyOn(kernel, "uploadCar").mockImplementation(unexpected),
            vi.spyOn(kernel, "downloadFile").mockImplementation(unexpected),
            vi.spyOn(kernel, "uploadFile").mockImplementation(unexpected),
          ];
          const rootId =
            target === client
              ? "main"
              : host.getStore().homes.get("local", "default")?.rootId;
          expect(rootId).toBeTruthy();
          const commit = kernel.content.commit.bind(kernel.content);
          const copy = async (
            expectedHead: string | null,
            expectPath: Parameters<
              typeof client.localContent.copy
            >[0]["expect"],
            during?: () => Promise<unknown>,
            concurrentWrites = during ? 1 : 0,
            pinned = oldNode,
          ) => {
            const calls = vi
              .spyOn(kernel.content, "commit")
              .mockImplementationOnce(async (input, options) => {
                await during?.();
                return commit(input, options);
              });
            try {
              return await client.localContent.copy({
                from,
                to,
                expectedHead,
                expect: expectPath,
                ...(space === "private" ? { expose: true } : {}),
              });
            } finally {
              const inputs = calls.mock.calls.map(([input]) => input);
              calls.mockRestore();
              expect(inputs).toHaveLength(1 + concurrentWrites);
              expect(inputs[0]).toEqual({
                expectedHead,
                rootId,
                changes: [
                  {
                    kind: "bind",
                    path: to.path,
                    cid: pinned,
                    expect: expectPath,
                  },
                ],
              });
            }
          };

          let concurrentHead: string | undefined;
          const update = (tree: typeof source, path: string) => async () => {
            concurrentHead = (await write(tree, path, newNode)).headCid;
          };
          const headConflict: unknown = await copy(
            targetStart.headCid,
            { kind: "any" },
            update(target, "/head-race"),
          ).catch((error: unknown) => error);
          expect(headConflict).toMatchObject({
            code: "content.headConflict",
            detail: { kind: "head", actual: concurrentHead },
          });
          expect((await target.content.snapshot()).headCid).toBe(
            concurrentHead,
          );
          await expect(inspect(target, to.path)).rejects.toMatchObject({
            code: "content.notFound",
          });
          await expect(
            copy(null, { kind: "absent" }, update(target, to.path)),
          ).rejects.toMatchObject({
            code: "content.pathConflict",
            detail: { kind: "path", index: 0, actual: newNode },
          });
          expect((await target.content.snapshot()).headCid).toBe(
            concurrentHead,
          );
          await expect(
            copy(null, { kind: "equal", cid: oldNode }),
          ).rejects.toMatchObject({
            code: "content.pathConflict",
            detail: { kind: "path", index: 0, actual: newNode },
          });
          expect((await target.content.snapshot()).headCid).toBe(
            concurrentHead,
          );
          expect((await inspect(target, to.path)).cid).toBe(newNode);
          expect((await source.content.snapshot()).headCid).toBe(
            sourceStart.headCid,
          );

          const copied = await copy(
            null,
            { kind: "equal", cid: newNode },
            async () => {
              await write(target, "/unrelated", newNode);
              await update(source, from.path)();
            },
            2,
          );
          expect((await target.content.snapshot()).headCid).toBe(
            copied.headCid,
          );
          expect((await inspect(target, "/unrelated")).cid).toBe(newNode);
          expect((await inspect(target, "/head-race")).cid).toBe(newNode);
          expect((await inspect(target, to.path)).cid).toBe(oldNode);
          expect((await source.content.snapshot()).headCid).toBe(
            concurrentHead,
          );
          expect((await inspect(source, from.path)).cid).toBe(newNode);

          const sourceBeforeFailure = await source.content.snapshot();
          const availability = await source.content.probe({
            cids: [SAMPLE_APP_CID],
          });
          expect(availability.states).toEqual(["missing"]);
          const read = kernel.content.inspect.bind(kernel.content);
          const resolved = vi
            .spyOn(kernel.content, "inspect")
            .mockImplementationOnce(async (input, opts) => ({
              ...(await read(input, opts)),
              cid: SAMPLE_APP_CID,
            }));
          try {
            await expect(
              copy(null, { kind: "any" }, undefined, 0, SAMPLE_APP_CID),
            ).rejects.toMatchObject({ code: "content.notFound" });
            expect(resolved).toHaveBeenCalledTimes(1);
          } finally {
            resolved.mockRestore();
          }
          expect((await target.content.snapshot()).headCid).toBe(
            copied.headCid,
          );
          expect(await source.content.snapshot()).toEqual(sourceBeforeFailure);
          expect((await inspect(target, to.path)).cid).toBe(oldNode);
          for (const stream of streams) expect(stream).not.toHaveBeenCalled();
        } finally {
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

    it.each(["device", "other-kernel", "rootId", "missing", "leased"] as const)(
      "refuses local private ownership drift: %s",
      { timeout: 30_000 },
      async (fault) => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-private-drift-"),
        );
        const stateDir = path.join(fixture, "state");
        await ensureSecureDirectory(stateDir);
        const host = new L1Host({ stateDir });
        const client = new L1IpcClient({ stateDir });
        try {
          await host.start();
          const kernel = host.getKernelClient();
          const { deviceId } = await kernel.kernel.inspect();
          const runtime = await kernel.root.create({
            initialCid: null,
            ttlMs: null,
          });
          const local = await kernel.root.create({
            initialCid: null,
            ttlMs: fault === "leased" ? 300_000 : null,
          });
          if (fault === "missing")
            await kernel.root.delete({ rootId: local.rootId });
          const homes = host.getStore().homes;
          homes.begin("runtime", "default", deviceId, "fixture-runtime");
          expect(
            homes.complete(
              {
                owner: "runtime",
                homeId: "default",
                deviceId,
                rootId: runtime.rootId,
              },
              "fixture-runtime",
            ),
          ).toBe(true);
          const localDevice =
            fault === "other-kernel" ? "fixture-other-device" : deviceId;
          homes.begin("local", "default", localDevice, "fixture-local");
          expect(
            homes.complete(
              {
                owner: "local",
                homeId: "default",
                deviceId: localDevice,
                rootId: local.rootId,
              },
              "fixture-local",
            ),
          ).toBe(true);
          const receiptPath = path.join(stateDir, PRIVATE_ROOT_RECEIPT);
          const receipt = JSON.stringify({
            version: 1,
            deviceId: fault === "device" ? "fixture-other-device" : localDevice,
            rootId: fault === "rootId" ? runtime.rootId : local.rootId,
            initId: "fixture-local",
          });
          await writeFile(receiptPath, receipt, { mode: 0o600, flag: "wx" });
          const original = homes.get("local", "default");
          const mainBefore = await client.content.snapshot();
          const cid = (await client.uploadFile(Buffer.from("must not bind")))
            .cid;
          const create = vi.spyOn(kernel.root, "create");
          const commit = vi.spyOn(kernel.content, "commit");
          await expect(
            client.localContent.private.content.commit({
              expectedHead: null,
              changes: [
                {
                  kind: "bind",
                  path: "/must-not-bind",
                  cid,
                  expect: { kind: "any" },
                },
              ],
            }),
          ).rejects.toMatchObject({
            code: "PRIVATE_UNAVAILABLE",
            statusCode: 503,
          });
          expect(create).not.toHaveBeenCalled();
          expect(commit).not.toHaveBeenCalled();
          expect(homes.get("local", "default")).toEqual(original);
          expect(await readFile(receiptPath, "utf8")).toBe(receipt);
          expect((await client.content.snapshot()).headCid).toBe(
            mainBefore.headCid,
          );
          expect(
            (await kernel.root.inspect({ rootId: runtime.rootId })).headCid,
          ).toBe(runtime.headCid);
        } finally {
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
      "fences an interrupted first root creation without allocating again",
      { timeout: 30_000 },
      async () => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-private-stop-"),
        );
        const stateDir = path.join(fixture, "state");
        await ensureSecureDirectory(stateDir);
        const host = new L1Host({ stateDir });
        const client = new L1IpcClient({ stateDir });
        try {
          await host.start();
          const shared = (await client.content.snapshot()).headCid;
          let notifyStarted!: () => void;
          const started = new Promise<void>(
            (resolve) => (notifyStarted = resolve),
          );
          const kernel = host.getKernelClient();
          const delayed = vi.spyOn(kernel.root, "create");
          delayed.mockImplementationOnce(async (_, options) => {
            const signal = options?.signal;
            if (!signal)
              throw new Error("Missing private startup cancellation signal");
            const abort = new Promise<never>((_, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  reject(new Error("Fixture creation cancelled"));
                },
                {
                  once: true,
                },
              );
            });
            notifyStarted();
            return await abort;
          });
          try {
            const opening = client.localContent.private.content.snapshot();
            const rejected = expect(opening).rejects.toBeInstanceOf(Error);
            await Promise.race([
              started,
              rejected.then(() => {
                throw new Error("Private startup ended before shutdown");
              }),
            ]);
            await host.stop();
            await rejected;
          } finally {
            delayed.mockRestore();
          }
          await host.start();
          const create = vi.spyOn(host.getKernelClient().root, "create");
          await expect(
            client.localContent.private.content.snapshot(),
          ).rejects.toMatchObject({
            code: "PRIVATE_UNAVAILABLE",
          });
          expect(create).not.toHaveBeenCalled();
          await expect(client.content.snapshot()).resolves.toMatchObject({
            headCid: shared,
          });
        } finally {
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
      "persists the established identity and refuses a missing receipt on restart",
      { timeout: 60_000 },
      async () => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-private-retry-"),
        );
        const stateDir = path.join(fixture, "state");
        await ensureSecureDirectory(stateDir);
        const host = new L1Host({ stateDir });
        const client = new L1IpcClient({ stateDir });
        const privateClient = client.localContent.private;
        try {
          await host.start();
          const shared = await client.content.snapshot();
          const initial = await privateClient.content.snapshot();
          const { dbPath, homes } = host.getStore();
          const rootId = homes.get("local", "default")?.rootId;
          expect(rootId).toBeTruthy();
          const { cid } = await privateClient.uploadFile(
            Buffer.from("retry fixture"),
          );
          const committed = await privateClient.content.commit({
            expectedHead: initial.headCid,
            changes: [
              {
                kind: "bind",
                path: "/retained",
                cid,
                expect: { kind: "absent" },
              },
            ],
          });
          await host.stop();
          await host.start();
          expect(host.getStore().homes.get("local", "default")?.rootId).toBe(
            rootId,
          );
          const read = () =>
            privateClient.content.inspect({
              target: { root: committed.headCid, path: "/retained" },
            });
          await expect(read()).resolves.toMatchObject({ cid });
          await host.stop();
          const identity = path.join(stateDir, "local-private-v2.json");
          const backup = `${identity}.fixture-backup`;
          await rename(identity, backup);
          await host.start();
          const sharedAfterRestart = await client.content.snapshot();
          expect(sharedAfterRestart.headCid).toBe(shared.headCid);
          await expect(privateClient.content.snapshot()).rejects.toMatchObject({
            code: "PRIVATE_UNAVAILABLE",
          });
          await expect(access(identity)).rejects.toMatchObject({
            code: "ENOENT",
          });
          await expect(client.content.snapshot()).resolves.toMatchObject({
            headCid: sharedAfterRestart.headCid,
          });
          await host.stop();
          await rename(backup, identity);
          await host.start();
          await expect(read()).resolves.toMatchObject({ cid });
          await host.stop();
          const db = new DatabaseSync(dbPath);
          try {
            db.exec(
              "DELETE FROM home_root WHERE owner = 'local' AND home_id = 'default'",
            );
          } finally {
            db.close();
          }
          await host.start();
          await expect(read()).rejects.toMatchObject({
            code: "PRIVATE_UNAVAILABLE",
          });
          expect(host.getStore().homes.get("local", "default")).toBeUndefined();
          await expect(client.content.snapshot()).resolves.toMatchObject({
            headCid: shared.headCid,
          });
        } finally {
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
      "revalidates the same private root across a shared kernel replacement",
      { timeout: 30_000 },
      async () => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-private-recovery-"),
        );
        const stateDir = path.join(fixture, "state");
        await ensureSecureDirectory(stateDir);
        const restarting = deferred<void>();
        const resume = deferred<void>();
        let spawns = 0;
        const host = new L1Host({
          stateDir,
          watchdogOptions: {
            beforeSpawn: async () => {
              if (++spawns === 2) {
                restarting.resolve();
                await resume.promise;
              }
            },
          },
        });
        const client = new L1IpcClient({ stateDir });
        const local = client.localContent.private;
        try {
          await host.start();
          const shared = await client.content.snapshot();
          const { cid } = await local.uploadFile(
            Buffer.from("persist across kernel replacement"),
          );
          const target = { root: null, path: "/retained" };
          const written = await local.content.commit({
            expectedHead: (await local.content.snapshot()).headCid,
            changes: [
              {
                kind: "bind",
                path: target.path,
                cid,
                expect: { kind: "absent" },
              },
            ],
          });
          const identity = host.getStore().homes.get("local", "default");
          const pid = host.getStatus().watchdog.pid;
          if (!pid) throw new Error("Missing fixture kernel PID");
          process.kill(pid, "SIGKILL");
          await restarting.promise;
          await expect(local.content.snapshot()).rejects.toMatchObject({
            code: "KERNEL_UNAVAILABLE",
          });
          resume.resolve();
          await vi.waitFor(
            async () => {
              await expect(
                local.content.inspect({ target }),
              ).resolves.toMatchObject({ cid });
            },
            { timeout: 12_000 },
          );
          expect(host.getStatus().watchdog.pid).not.toBe(pid);
          expect(spawns).toBe(2);
          expect(host.getStore().homes.get("local", "default")).toEqual(
            identity,
          );
          const restored = await local.content.snapshot();
          expect(restored.headCid).toBe(written.headCid);
          expect(restored.cursor.split(":")[0]).not.toBe(
            written.cursor.split(":")[0],
          );
          await expect(client.content.snapshot()).resolves.toMatchObject({
            headCid: shared.headCid,
          });
        } finally {
          resume.resolve();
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
      "preserves the retired directory and refuses to start it as main",
      { timeout: 30_000 },
      async () => {
        const fixture = await mkdtemp(
          path.join(tmpdir(), "ipab-legacy-private-"),
        );
        const stateDir = path.join(fixture, "state");
        await ensureSecureDirectory(stateDir);
        const legacy = path.join(stateDir, "private-v1");
        const sentinel = path.join(legacy, "ipab-private-device");
        const host = new L1Host({ stateDir });
        const wrongHost = new L1Host({ stateDir: legacy });
        const client = new L1IpcClient({ stateDir });
        try {
          await mkdir(legacy);
          await writeFile(sentinel, "legacy fixture");
          await writeFile(
            path.join(stateDir, "private-v1.owner"),
            "private-v1\n",
          );
          await host.start();
          const shared = await client.content.snapshot();
          await expect(
            client.localContent.private.content.snapshot(),
          ).rejects.toMatchObject({ code: "PRIVATE_UNAVAILABLE" });
          expect(host.getStore().homes.get("local", "default")).toBeUndefined();
          await expect(wrongHost.start()).rejects.toMatchObject({
            code: "PRIVATE_LOCAL_ONLY",
          });
          await expect(readFile(sentinel, "utf8")).resolves.toBe(
            "legacy fixture",
          );
          await expect(client.content.snapshot()).resolves.toEqual(shared);
        } finally {
          await wrongHost.stop();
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
      "keeps local private content out of the shared tree across restarts",
      {
        timeout: 60_000,
      },
      async () => {
        const fixture = await mkdtemp(path.join(tmpdir(), "ipab-private-e2e-"));
        const stateDir = path.join(fixture, "state");
        await ensureSecureDirectory(stateDir);
        const host = new L1Host({ stateDir });
        const client = new L1IpcClient({ stateDir });
        const target = { root: null, path: "/project/state" };
        const request = <T>(route: string, body?: unknown) =>
          client.requestJson<T>("POST", `/v1/local/${route}`, body ?? {});
        try {
          await host.start();
          const shared = await client.content.snapshot();
          for (const space of ["shared", "private"] as const) {
            for (const path of ["/", "/missing/deep/descendant"]) {
              await expect(
                request("content/scope", { space, path }),
              ).resolves.toEqual({
                space,
                path,
                boundary: "/",
                origin: path === "/" ? "direct" : "inherited",
              });
            }
          }
          await expect(
            request("content/scope", { space: "private", path: target.path }),
          ).resolves.toEqual({
            space: "private",
            path: target.path,
            boundary: "/",
            origin: "inherited",
          });
          await expect(
            access(path.join(stateDir, "private-v1")),
          ).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect(host.getStore().homes.get("local", "default")).toBeUndefined();
          const starts = vi.spyOn(L1KernelWatchdog.prototype, "start");
          const kernel = host.getKernelClient();
          const create = vi.spyOn(kernel.root, "create");
          const privateBefore = await (async () => {
            try {
              const [first, concurrentFirst] = await Promise.all([
                client.localContent.private.content.snapshot(),
                client.localContent.private.content.snapshot(),
              ]);
              expect(starts).not.toHaveBeenCalled();
              expect(create).toHaveBeenCalledTimes(1);
              expect(concurrentFirst).toEqual(first);
              const identity = host.getStore().homes.get("local", "default");
              expect(identity?.rootId).toBeTruthy();
              const [createdRoot] = create.mock.results;
              await expect(createdRoot?.value).resolves.toMatchObject({
                rootId: identity?.rootId,
                expiresAt: null,
              });
              return first;
            } finally {
              starts.mockRestore();
              create.mockRestore();
            }
          })();
          const copy = {
            from: { ...target, space: "private" },
            to: { path: "/export", space: "shared" },
            expect: { kind: "absent" },
            expectedHead: null,
          };
          await expect(request("content/copy", copy)).rejects.toMatchObject({
            code: "PRIVATE_COPY_CONFIRM_REQUIRED",
          });
          await expect(request("content/move", copy)).rejects.toMatchObject({
            code: "PRIVATE_MOVE_FORBIDDEN",
          });
          await expect(
            request("content/move", {
              ...copy,
              from: { ...copy.from, space: "shared" },
              to: { ...copy.to, space: "private" },
            }),
          ).rejects.toMatchObject({ code: "PRIVATE_MOVE_FORBIDDEN" });
          await expect(
            request("content/copy", {
              ...copy,
              from: { ...copy.from, path: "/" },
              expose: true,
            }),
          ).rejects.toMatchObject({ code: "INVALID_INPUT" });
          const seed = await client.uploadFile(
            Buffer.from("synthetic transfer fixture"),
          );
          await client.content.commit({
            expectedHead: shared.headCid,
            changes: [
              {
                kind: "bind",
                path: target.path,
                cid: seed.cid,
                expect: { kind: "absent" },
              },
            ],
          });
          const sharedAfterSeed = await client.content.snapshot();
          const committed = await request<{ headCid: string }>("content/copy", {
            from: { ...target, space: "shared" },
            to: { path: target.path, space: "private" },
            expect: { kind: "absent" },
            expectedHead: privateBefore.headCid,
          });
          await request("content/move", {
            from: { ...target, space: "private" },
            to: { path: "/private-only", space: "private" },
            expect: { kind: "absent" },
            expectedHead: committed.headCid,
          });
          await expect(client.content.snapshot()).resolves.toMatchObject({
            headCid: sharedAfterSeed.headCid,
          });
          await host.stop();
          await host.start();
          const sharedAfterRestart = await client.content.snapshot();
          expect(sharedAfterRestart.headCid).toBe(sharedAfterSeed.headCid);
          await expect(
            request("private/content/inspect", {
              target: { ...target, root: committed.headCid },
            }),
          ).resolves.toMatchObject({ cid: seed.cid });
          await expect(
            client.content.inspect({
              target: { root: null, path: "/private-only" },
            }),
          ).rejects.toMatchObject({
            code: "content.notFound",
          });

          const privateClient = client.localContent.private;
          const { cid } = await privateClient.uploadFile(
            Buffer.from("synthetic copy-race fixture"),
          );
          const privateHead = await privateClient.content.snapshot();
          const racePath = "/race-source";
          const first = await privateClient.content.commit({
            expectedHead: privateHead.headCid,
            changes: [
              { kind: "bind", path: racePath, cid, expect: { kind: "absent" } },
            ],
          });
          const beforeCas = await privateClient.content.snapshot();
          const update = (path: string, value: string) => ({
            kind: "bind" as const,
            path,
            cid: value,
            expect: { kind: "equal" as const, cid },
          });
          const bind = (path: string, value: string) => ({
            kind: "bind" as const,
            path,
            cid: value,
            expect: { kind: "absent" as const },
          });
          await privateClient.content.commit({
            expectedHead: first.headCid,
            changes: [bind(target.path, cid), bind("/side", seed.cid)],
          });
          expect((await client.content.inspect({ target })).cid).toBe(seed.cid);
          expect((await privateClient.content.inspect({ target })).cid).toBe(
            cid,
          );
          const baseline = await privateClient.content.snapshot();
          expect(baseline.cursor).not.toBe(beforeCas.cursor);
          await expect(
            privateClient.content.commit({
              expectedHead: null,
              changes: [
                bind("/no-partial-write", seed.cid),
                {
                  ...update(target.path, seed.cid),
                  expect: { kind: "equal", cid: seed.cid },
                },
              ],
            }),
          ).rejects.toMatchObject({ code: "content.pathConflict" });
          await expect(
            privateClient.content.inspect({
              target: { root: null, path: "/no-partial-write" },
            }),
          ).rejects.toMatchObject({ code: "content.notFound" });
          await expect(privateClient.content.snapshot()).resolves.toEqual(
            baseline,
          );
          await expect(
            client.localContent.move({
              from: { space: "private", root: null, path: racePath },
              to: { space: "private", path: target.path },
              expectedHead: baseline.headCid,
              expect: { kind: "absent" },
            }),
          ).rejects.toMatchObject({ code: "content.pathConflict" });
          await expect(
            privateClient.content.inspect({
              target: { root: null, path: racePath },
            }),
          ).resolves.toMatchObject({ cid });
          await expect(privateClient.content.snapshot()).resolves.toEqual(
            baseline,
          );
          const page = await privateClient.content.list({
            target: { root: baseline.headCid, path: "/" },
            after: null,
            limit: 1,
          });
          const outcomes = await Promise.allSettled([
            privateClient.content.commit({
              expectedHead: baseline.headCid,
              changes: [
                update(target.path, seed.cid),
                bind("/only-after", seed.cid),
              ],
            }),
            privateClient.content.commit({
              expectedHead: baseline.headCid,
              changes: [
                update(target.path, seed.cid),
                bind("/only-after", seed.cid),
              ],
            }),
          ]);
          expect(
            outcomes.filter((result) => result.status === "fulfilled"),
          ).toHaveLength(1);
          const rejection: unknown = outcomes.find(
            (outcome) => outcome.status === "rejected",
          )?.reason;
          expect(rejection).toMatchObject({
            code: "content.headConflict",
          });
          const tail = await privateClient.content.list({
            target: { root: baseline.headCid, path: "/" },
            after: page.entries[0]!.name,
            limit: 20,
          });
          expect(
            [...page.entries, ...tail.entries].map(({ name }) => name).sort(),
          ).toEqual(["private-only", "project", "race-source", "side"]);
          const historical = await privateClient.downloadFile({
            target: { ...target, root: baseline.headCid },
            range: "bytes=0-8",
          });
          expect(historical.nodeCid).toBe(cid);
          expect((await buffer(historical.stream)).toString()).toBe(
            "synthetic",
          );
          await expect(
            privateClient.content.inspect({ target }),
          ).resolves.toMatchObject({ cid: seed.cid });
          await expect(client.content.snapshot()).resolves.toMatchObject({
            headCid: sharedAfterRestart.headCid,
          });

          const sharedBeforeRace = await client.content.snapshot();
          const transfer = {
            from: { space: "private", root: null, path: racePath },
            to: { space: "shared", path: target.path },
            expect: { kind: "absent" },
            expectedHead: sharedBeforeRace.headCid,
            expose: true,
          } as const;
          await expect(
            client.localContent.copy(transfer),
          ).rejects.toMatchObject({
            code: "content.pathConflict",
          });
          await expect(
            client.content.probe({ cids: [cid] }),
          ).resolves.toMatchObject({ states: ["complete"] });
          for (const source of [cid, seed.cid]) {
            await expect(
              client.requestJson("POST", "/v1/content/commit", {
                expectedHead: sharedBeforeRace.headCid,
                changes: [
                  { ...bind("/private-source", source), fromSpace: "private" },
                ],
              }),
            ).rejects.toMatchObject({ code: "PRIVATE_BIND_FORBIDDEN" });
          }
          await expect(
            client.content.probe({ cids: [cid] }),
          ).resolves.toMatchObject({ states: ["complete"] });
          await expect(client.content.snapshot()).resolves.toEqual(
            sharedBeforeRace,
          );
          await expect(
            client.requestJson("POST", "/v1/content/commit", {
              expectedHead: sharedBeforeRace.headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/would-be-bound",
                  cid: seed.cid,
                  expect: { kind: "absent" },
                },
                {
                  kind: "bind",
                  path: "/mixed",
                  cid: seed.cid,
                  expect: { kind: "absent" },
                  space: "private",
                },
              ],
            }),
          ).rejects.toMatchObject({
            code: "PRIVATE_SCOPE_OVERRIDE",
          });
          const sharedKernel = host.getKernelClient();
          const commit = sharedKernel.content.commit.bind(sharedKernel.content);
          const concurrent = vi
            .spyOn(sharedKernel.content, "commit")
            .mockImplementationOnce(async (input, options) => {
              await client.content.commit({
                expectedHead: sharedBeforeRace.headCid,
                changes: [
                  {
                    kind: "bind",
                    path: "/concurrent",
                    cid: seed.cid,
                    expect: { kind: "absent" },
                  },
                ],
              });
              return commit(input, options);
            });
          try {
            const racing = client.localContent.copy({
              ...transfer,
              expect: { kind: "any" },
              to: { space: "shared", path: "/race-destination" },
            });
            await expect(racing).rejects.toMatchObject({
              code: "content.headConflict",
            });
          } finally {
            concurrent.mockRestore();
          }
          await expect(
            client.content.inspect({
              target: { root: null, path: "/race-destination" },
            }),
          ).rejects.toMatchObject({
            code: "content.notFound",
          });
          await expect(
            client.content.probe({ cids: [cid] }),
          ).resolves.toMatchObject({ states: ["complete"] });

          const contestedPath = "/contested-path";
          const contested = vi
            .spyOn(sharedKernel.content, "commit")
            .mockImplementationOnce(async (input, options) => {
              await client.content.commit({
                expectedHead: null,
                changes: [bind(contestedPath, seed.cid)],
              });
              return commit(input, options);
            });
          try {
            await expect(
              client.localContent.copy({
                ...transfer,
                to: { space: "shared", path: contestedPath },
                expectedHead: null,
              }),
            ).rejects.toMatchObject({
              code: "content.pathConflict",
              detail: { kind: "path", index: 0, actual: seed.cid },
            });
            expect(contested).toHaveBeenCalledTimes(2);
          } finally {
            contested.mockRestore();
          }
          await expect(
            client.content.inspect({
              target: { root: null, path: contestedPath },
            }),
          ).resolves.toMatchObject({ cid: seed.cid });
          await client.localContent.copy({
            ...transfer,
            to: { space: "shared", path: contestedPath },
            expectedHead: null,
            expect: { kind: "equal", cid: seed.cid },
          });
          await expect(
            client.content.inspect({
              target: { root: null, path: contestedPath },
            }),
          ).resolves.toMatchObject({ cid });

          const dir = await client.content.inspect({
            target: { root: null, path: "/project" },
          });
          await client.localContent.copy({
            from: { space: "shared", root: dir.rootCid, path: "/project" },
            to: { space: "private", path: "/incoming-dir" },
            expect: { kind: "absent" },
            expectedHead: null,
          });
          await client.localContent.copy({
            from: { space: "private", root: null, path: "/incoming-dir" },
            to: { space: "shared", path: "/outgoing-dir" },
            expect: { kind: "absent" },
            expectedHead: null,
            expose: true,
          });
          await expect(
            client.content.inspect({
              target: { root: null, path: "/outgoing-dir" },
            }),
          ).resolves.toMatchObject({ cid: dir.cid });

          const privateOnly = await privateClient.uploadFile(
            Buffer.from("synthetic historical sibling"),
          );
          const selected = await privateClient.uploadFile(
            Buffer.from("synthetic selected historical value"),
          );
          const now = await privateClient.content.snapshot();
          const snapshot = await privateClient.content.commit({
            expectedHead: now.headCid,
            changes: [bind("/historical-neighbor", privateOnly.cid)],
          });
          const overwrite = await privateClient.uploadFile(
            Buffer.from("synthetic later version"),
          );
          const oldRoot = await privateClient.content.commit({
            expectedHead: snapshot.headCid,
            changes: [
              {
                ...update(racePath, selected.cid),
                expect: { kind: "equal", cid },
              },
            ],
          });
          await privateClient.content.commit({
            expectedHead: oldRoot.headCid,
            changes: [
              {
                ...update(racePath, overwrite.cid),
                expect: { kind: "any" },
              },
            ],
          });
          const privateCurrent = await privateClient.content.snapshot();
          const historicalCopy = {
            from: { ...transfer.from, root: oldRoot.headCid },
            to: { space: "shared" as const, path: "/historical-export" },
            expect: transfer.expect,
            expectedHead: null,
          };
          const oldCopy = { ...historicalCopy, expose: true } as const;

          await expect(
            client.localContent.copy(historicalCopy),
          ).rejects.toMatchObject({
            code: "PRIVATE_COPY_CONFIRM_REQUIRED",
          });
          await expect(
            client.content.probe({ cids: [selected.cid] }),
          ).resolves.toMatchObject({ states: ["complete"] });
          const upload = vi
            .spyOn(sharedKernel, "uploadCar")
            .mockRejectedValue(new Error("Unexpected CAR upload"));
          const download = vi
            .spyOn(sharedKernel, "downloadCar")
            .mockRejectedValue(new Error("Unexpected CAR download"));
          try {
            await client.localContent.copy(oldCopy);
            expect(upload).not.toHaveBeenCalled();
            expect(download).not.toHaveBeenCalled();
          } finally {
            upload.mockRestore();
            download.mockRestore();
          }
          await expect(
            client.content.inspect({
              target: { root: null, path: oldCopy.to.path },
            }),
          ).resolves.toMatchObject({ cid: selected.cid });
          await expect(
            client.content.probe({
              cids: [privateOnly.cid, overwrite.cid, oldRoot.headCid],
            }),
          ).resolves.toMatchObject({
            states: ["complete", "complete", "complete"],
          });
          await expect(privateClient.content.snapshot()).resolves.toMatchObject(
            {
              headCid: privateCurrent.headCid,
            },
          );

          const responseLost = vi
            .spyOn(sharedKernel.content, "commit")
            .mockImplementationOnce(async (input, options) => {
              await commit(input, options);
              throw new Error("Synthetic lost commit response");
            });
          const uncertainPath = "/response-lost";
          try {
            const copy = client.localContent.copy({
              ...oldCopy,
              to: { ...oldCopy.to, path: uncertainPath },
            });
            await expect(copy).rejects.toThrow(
              "Synthetic lost commit response",
            );
            expect(responseLost).toHaveBeenCalledTimes(1);
          } finally {
            responseLost.mockRestore();
          }
          await expect(
            client.content.inspect({
              target: { root: null, path: uncertainPath },
            }),
          ).resolves.toMatchObject({ cid: selected.cid });

          let notifyInspectStarted!: () => void;
          const inFlight = new Promise<void>(
            (resolve) => (notifyInspectStarted = resolve),
          );
          const aborted = vi.fn();
          const paused = vi
            .spyOn(sharedKernel.content, "inspect")
            .mockImplementationOnce(async (_, options) => {
              const signal = options?.signal;
              if (!signal)
                throw new Error("Missing transfer cancellation signal");
              const waitForAbort = new Promise<never>((_, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    aborted();
                    reject(new Error("Fixture inspect cancelled"));
                  },
                  { once: true },
                );
              });
              notifyInspectStarted();
              return await waitForAbort;
            });
          try {
            const pending = client.localContent.copy({
              ...oldCopy,
              to: { ...oldCopy.to, path: "/shutdown-copy" },
            });
            const rejected = expect(pending).rejects.toBeInstanceOf(Error);
            await Promise.race([
              inFlight,
              rejected.then(() => {
                throw new Error("Copy ended before shutdown");
              }),
            ]);
            await host.stop();
            await rejected;
            expect(aborted).toHaveBeenCalledTimes(1);
            await expect(
              privateClient.content.snapshot(),
            ).rejects.toBeInstanceOf(Error);
          } finally {
            paused.mockRestore();
          }
          await host.start();
          const stillShared = await client.content.snapshot();
          await expect(
            client.content.inspect({
              target: { root: null, path: "/shutdown-copy" },
            }),
          ).rejects.toMatchObject({ code: "content.notFound" });
          await expect(privateClient.content.snapshot()).resolves.toMatchObject(
            {
              headCid: privateCurrent.headCid,
            },
          );
          await expect(client.content.snapshot()).resolves.toEqual(stillShared);
        } finally {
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
      "serves service registry, handoff note CAS, trust evaluation, and orderly shutdown over real L1 IPC",
      { timeout: 60_000 },
      async () => {
        const fixture = await mkdtemp(path.join(tmpdir(), "ipab-l1-ctrl-e2e-"));
        const stateDir = path.join(fixture, "state");
        const host = new L1Host({
          stateDir,
          initTrust: true,
        });

        try {
          // Pre-start getters throw clearly
          expect(() => host.getEndpoint()).toThrow(/not been started/);
          expect(() => host.getStore()).toThrow(/not been started/);
          expect(() => host.getKernelClient()).toThrow(/not been started/);
          expect(() => host.getStatus()).toThrow(/not been started/);

          const started = await host.start();
          expect(started.deviceId).toBeTruthy();
          expect(started.watchdog.state).toBe("healthy");
          // Idempotent start returns current status
          expect((await host.start()).workbenchRunId).toBe(
            started.workbenchRunId,
          );
          expect(host.getKernelClient()).toBeDefined();

          // withL1HostClient reuses the already-running L1Host over UDS/Named Pipe
          const viaHelper = await withL1HostClient({ stateDir }, (c) =>
            c.hostStatus(),
          );
          expect(viaHelper.workbenchRunId).toBe(started.workbenchRunId);

          const client = new L1IpcClient({ endpoint: host.getEndpoint() });

          // 1. Host status over real UDS / Named Pipe
          const status = await client.hostStatus();
          expect(status.endpoint).toBe(host.getEndpoint());
          expect(status.deviceId).toBe(started.deviceId);
          expect(status.shutdownFence).toBe(false);

          // 2. Service register (disabled/stopped by default) -> list -> inspect -> enable -> update -> stop -> reset-failed -> disable -> remove
          const registered = await client.serviceRegister({
            serviceId: "e2e-svc",
            appCid: SAMPLE_APP_CID,
            argvTemplate: ["--mode", "test"],
            restartPolicy: "on-failure",
          });
          expect(registered.service.enabled).toBe(false);
          expect(registered.service.desired).toBe("stopped");
          expect(registered.runtime.status).toBe("stopped");

          const listRes = await client.serviceList();
          expect(listRes.services.map((s) => s.service.serviceId)).toEqual([
            "e2e-svc",
          ]);

          const inspected = await client.serviceInspect("e2e-svc");
          expect(inspected.service.serviceId).toBe("e2e-svc");

          // Without prior authorize, enable rejects with TRUST_DENIED (403);
          // without --trust-root, authorize fails-closed with TRUST_UNAVAILABLE (503)
          await expect(client.serviceEnable("e2e-svc")).rejects.toMatchObject({
            code: "TRUST_DENIED",
            statusCode: 403,
          });
          await expect(
            client.serviceAuthorize("e2e-svc"),
          ).rejects.toMatchObject({
            code: "TRUST_UNAVAILABLE",
            statusCode: 503,
          });

          const updated = await client.serviceUpdate("e2e-svc", {
            restartPolicy: "always",
          });
          expect(updated.service.restartPolicy).toBe("always");
          expect(updated.service.configRevision).toBeGreaterThan(1);

          // Starting a service without grant is rejected with TRUST_DENIED (403)
          await expect(client.serviceStart("e2e-svc")).rejects.toMatchObject({
            code: "TRUST_DENIED",
            statusCode: 403,
          });
          await expect(client.serviceRestart("e2e-svc")).rejects.toMatchObject({
            code: "TRUST_DENIED",
            statusCode: 403,
          });

          const stoppedSvc = await client.serviceStop("e2e-svc");
          expect(stoppedSvc.service.desired).toBe("stopped");
          const resetSvc = await client.serviceResetFailed("e2e-svc");
          expect(resetSvc.runtime.status).toBe("stopped");
          const disabledSvc = await client.serviceDisable("e2e-svc");
          expect(disabledSvc.service.enabled).toBe(false);

          const removed = await client.serviceRemove("e2e-svc");
          expect(removed.removed).toBe(true);

          // Minimal serviceRegister/serviceUpdate + 404 on missing service
          await client.serviceRegister({
            serviceId: "e2e-min",
            appCid: SAMPLE_APP_CID,
          });
          await client.serviceUpdate("e2e-min", { appCid: SAMPLE_APP_CID });
          await client.serviceRemove("e2e-min");
          await expect(
            client.serviceInspect("e2e-missing"),
          ).rejects.toMatchObject({
            code: "SERVICE_NOT_FOUND",
            statusCode: 404,
          });
          await expect(
            client.activityOpen({ appCid: SAMPLE_APP_CID }),
          ).rejects.toMatchObject({
            code: "TRUST_UNAVAILABLE",
            statusCode: 503,
          });

          // 3. Activities + Handoff Note CAS + idempotency + clear + append-only history over real L1 IPC
          host.getStore().createActivity({
            activityId: "act-e2e-1",
            appCid: SAMPLE_APP_CID,
            processState: "absent",
            lifecycle: "stopped",
          });

          const actList = await client.activityList();
          expect(
            actList.activities.map((a) => a.activity.activityId),
          ).toContain("act-e2e-1");
          const actInspect = await client.activityInspect("act-e2e-1");
          expect(actInspect.activity.activityId).toBe("act-e2e-1");

          // Public attach/heartbeat/detach are browser-only (managed by Web Host)
          await expect(
            client.activityAttach({
              activityId: "act-e2e-1",
              participantId: "e2e-user",
              leaseTtlMs: 30_000,
            }),
          ).rejects.toMatchObject({
            code: "BROWSER_ONLY_ATTACH",
            statusCode: 400,
          });
          await expect(
            client.activityHeartbeat({
              attachmentId: "att-1",
              leaseTtlMs: 30_000,
            }),
          ).rejects.toMatchObject({
            code: "BROWSER_ONLY_ATTACH",
            statusCode: 400,
          });
          await expect(client.activityDetach("att-1")).rejects.toMatchObject({
            code: "BROWSER_ONLY_ATTACH",
            statusCode: 400,
          });
          expect(
            (await client.activityInspect("act-e2e-1")).activity.lifecycle,
          ).toBe("stopped");

          // Transition act-e2e-1 to a running state with an active run to exercise suspend/kill
          const seedRun = host.getStore().createRunIntent({
            ownerKind: "activity",
            ownerId: "act-e2e-1",
            runGeneration: 1,
            appCid: SAMPLE_APP_CID,
            argv: [],
            approvedEpoch: "1",
            approvedBarrier: "b1",
          });
          host.getStore().updateRun(seedRun.runId, { status: "running" });
          host.getStore().updateActivity("act-e2e-1", {
            lifecycle: "active",
            processState: "running",
          });

          await client.activitySuspend("act-e2e-1");
          await client.activityKill("act-e2e-1");

          // Singleton + forceNew rejection through real L1Host IPC
          await expect(
            client.activityOpen({
              appCid: SAMPLE_APP_CID,
              stableAppIdentity: SAMPLE_APP_CID,
              targetId: "/docs/a.md",
              canonicalTargetIdentity: "/docs/a.md",
              argv: ["--test"],
              contractVersion: "1",
              singleton: true,
              forceNew: true,
              participantId: "e2e-p",
              leaseTtlMs: 30_000,
            }),
          ).rejects.toMatchObject({
            code: "SINGLETON_FORCE_NEW_REJECTED",
            statusCode: 409,
          });

          // Request / notify / logs on stopped activity -> 409 SESSION_NOT_RUNNING (with & without optional params)
          await expect(
            client.activityRequest({
              activityId: "act-e2e-1",
              payload: { data: "AA" },
              timeoutMilliseconds: 5_000,
            }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });
          await expect(
            client.activityRequest({
              activityId: "act-e2e-1",
              payload: { data: "AA" },
            }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });
          await expect(
            client.activityNotify({
              activityId: "act-e2e-1",
              payload: { data: "AA" },
            }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });
          await expect(
            client.activityLogs({
              activityId: "act-e2e-1",
              offset: "0",
              limit: 1024,
            }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });
          await expect(
            client.activityLogs({ activityId: "act-e2e-1" }),
          ).rejects.toMatchObject({
            code: "SESSION_NOT_RUNNING",
            statusCode: 409,
          });

          // Unknown route / wrong method / invalid input
          await expect(
            client.request("GET", "/v1/services/list"),
          ).rejects.toMatchObject({ statusCode: 405 });
          await expect(
            client.request("POST", "/v1/unknown-route", {}),
          ).rejects.toMatchObject({ statusCode: 404 });
          await expect(
            client.request("POST", "/v1/notes/set", {
              activityId: "act-e2e-1",
              operationId: "bad-text",
              text: 123,
            }),
          ).rejects.toMatchObject({ statusCode: 400 });
          await expect(
            client.request("POST", "/v1/notes/set", {
              activityId: "act-e2e-1",
              operationId: "bad-ver",
              text: "hi",
            }),
          ).rejects.toMatchObject({ statusCode: 400 });

          const n0 = await client.noteGet("act-e2e-1");
          expect(n0.version).toBe(0);
          expect(n0.text).toBeNull();

          const n1 = await client.noteSet({
            activityId: "act-e2e-1",
            expectedVersion: 0,
            text: "Step 1 completed",
            operationId: "e2e-op-1",
            author: "agent-e2e",
          });
          expect(n1.note.version).toBe(1);
          expect(n1.idempotentReplay).toBe(false);

          // Idempotent replay
          const n1Replay = await client.noteSet({
            activityId: "act-e2e-1",
            expectedVersion: 0,
            text: "Step 1 completed",
            operationId: "e2e-op-1",
            author: "agent-e2e",
          });
          expect(n1Replay.idempotentReplay).toBe(true);
          expect(n1Replay.note.version).toBe(1);

          // Stale version conflict
          await expect(
            client.noteSet({
              activityId: "act-e2e-1",
              expectedVersion: 0,
              text: "stale",
              operationId: "e2e-op-stale",
            }),
          ).rejects.toMatchObject({
            code: "note_conflict",
            statusCode: 409,
            details: { currentVersion: 1 },
          });

          // Clear note appends null entry at version 2
          const n2 = await client.noteSet({
            activityId: "act-e2e-1",
            expectedVersion: 1,
            text: null,
            operationId: "e2e-op-2",
            author: "agent-e2e",
          });
          expect(n2.note.version).toBe(2);
          expect(n2.note.text).toBeNull();

          const hist = await client.noteHistory("act-e2e-1");
          expect(hist.entries.map((e) => [e.version, e.text])).toEqual([
            [1, "Step 1 completed"],
            [2, null],
          ]);

          // 4. Trust inspect / evaluate / list / install / apply against real ipab-kernel via L1 IPC
          // Without external --trust-root, real L0 returns structured KernelApiError trust.unavailable (HTTP 503).
          await expect(client.trustInspect()).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await expect(
            client.trustEvaluate({ appCid: SAMPLE_APP_CID }),
          ).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await expect(
            client.trustEvaluate({
              appCid: SAMPLE_APP_CID,
              deviceId: started.deviceId,
            }),
          ).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await expect(
            client.trustList({
              appCid: SAMPLE_APP_CID,
              deviceId: null,
              after: null,
              limit: 10,
            }),
          ).rejects.toMatchObject({
            code: "trust.unavailable",
            httpStatus: 503,
          });
          await expect(
            client.trustInstall({ roster: "invalid" }),
          ).rejects.toMatchObject({ httpStatus: 400 });
          await expect(
            client.trustApply({ decision: "invalid" }),
          ).rejects.toMatchObject({ httpStatus: 400 });

          // Invalid field validation paths
          await expect(
            client.request("POST", "/v1/services/register", {
              serviceId: "",
              appCid: "x",
            }),
          ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });
          await expect(
            client.request("POST", "/v1/services/register", {
              serviceId: "s-bad",
              appCid: "x",
              argvTemplate: [123],
            }),
          ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });
          await expect(
            client.request("POST", "/v1/services/register", {
              serviceId: "s-bad2",
              appCid: "x",
              contractVersion: 123,
            }),
          ).rejects.toMatchObject({ code: "INVALID_INPUT", statusCode: 400 });

          // 4b. Strict SSE ABI E2E over real L1Host IPC
          const beforeSse = await client.content.snapshot();
          const uploaded = await client.uploadFile(
            Buffer.from("host-sse-abi-check", "utf8"),
          );
          const evStream = await client.openEvents({
            topics: ["content.headChanged"],
            sessions: ["*"],
            lastEventId: beforeSse.cursor,
            signal: AbortSignal.timeout(10_000),
          });
          const sseParser = new StrictSseAbiParser((text) =>
            parseStrictJson(text, 256 * 1024),
          );
          const parsedEvents: StrictSseFrame[] = [];
          const sseReader = (async () => {
            for await (const chunk of evStream.bytes) {
              const events = sseParser.push(
                chunk instanceof Uint8Array ? chunk : Buffer.from(chunk),
              );
              for (const ev of events) {
                parsedEvents.push(ev);
                if (ev.event === "content.headChanged") {
                  evStream.cancel();
                  return;
                }
              }
            }
          })();
          const kernel = host.getKernelClient();
          const sideRoot = await kernel.root.create({
            initialCid: null,
            ttlMs: null,
          });
          await kernel.content.commit({
            rootId: sideRoot.rootId,
            expectedHead: sideRoot.headCid,
            changes: [
              {
                kind: "bind",
                path: "/side-only",
                cid: uploaded.cid,
                expect: { kind: "absent" },
              },
            ],
          });
          await expect(
            client.content.inspect({
              target: { root: null, path: "/side-only" },
            }),
          ).rejects.toMatchObject({ code: "content.notFound" });
          const committed = await client.content.commit({
            expectedHead: null,
            changes: [
              {
                kind: "bind",
                path: "/host-sse-ping",
                cid: uploaded.cid,
                expect: { kind: "absent" },
              },
            ],
          });
          await sseReader;
          const headEv = parsedEvents.find(
            (e) => e.event === "content.headChanged",
          );
          expect(headEv).toBeDefined();
          expect(headEv?.id).toBe(committed.cursor);
          expect(headEv?.data).toEqual({
            previousHead: beforeSse.headCid,
            headCid: committed.headCid,
          });

          // 5. Orderly shutdown via /v1/host/shutdown closes L1 IPC cleanly
          const shutdownRes = await client.hostShutdown();
          expect(shutdownRes.stopping).toBe(true);
          // Wait for the in-flight shutdown triggered by /v1/host/shutdown to complete
          await new Promise((r) => setImmediate(r));
          await host.stop();
          await expect(client.hostStatus()).rejects.toThrow();

          // On-demand withL1HostClient starts & stops an ephemeral L1Host when none is running
          const onDemand = await withL1HostClient(
            { stateDir, initTrust: true },
            async (c) => {
              await expect(
                c.openEvents({
                  topics: ["content.headChanged"],
                  sessions: ["*"],
                  lastEventId: committed.cursor,
                }),
              ).rejects.toMatchObject({
                code: "events.invalidCursor",
                httpStatus: 409,
              });
              const fresh = await c.content.snapshot();
              const resumed = await c.openEvents({
                topics: ["content.headChanged"],
                sessions: ["*"],
                lastEventId: fresh.cursor,
                signal: AbortSignal.timeout(10_000),
              });
              try {
                const next = await c.content.commit({
                  expectedHead: fresh.headCid,
                  changes: [
                    {
                      kind: "remove",
                      path: "/host-sse-ping",
                      expect: { kind: "equal", cid: uploaded.cid },
                    },
                  ],
                });
                const parser = new StrictSseAbiParser((text) =>
                  parseStrictJson(text, 256 * 1024),
                );
                for await (const chunk of resumed.bytes) {
                  const head = parser
                    .push(chunk)
                    .find(({ event }) => event === "content.headChanged");
                  if (head) {
                    expect(head.id).toBe(next.cursor);
                    return c.hostStatus();
                  }
                }
                throw new Error("Missing main event after reconnect.");
              } finally {
                resumed.cancel();
              }
            },
          );
          expect(onDemand.deviceId).toBe(started.deviceId);

          // Startup failure rolls back lock and store cleanly
          const badHost = new L1Host({
            stateDir,
            binaryPath: path.join(stateDir, "nonexistent-kernel-bin"),
          });
          await expect(badHost.start()).rejects.toThrow();
        } finally {
          await host.stop().catch(() => {});
          await rm(fixture, { recursive: true, force: true });
        }
      },
    );
  },
);

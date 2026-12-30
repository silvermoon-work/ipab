import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { L1Host } from "@ipab/host";
import {
  createL1WorkbenchClient,
  ensureSecureDirectory,
  HostProtocolError,
  L1IpcClient,
  type RootClient,
  type Change,
} from "@ipab/host-client";
import { CarReader, CarWriter } from "@ipld/car";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as dagPb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { expect, it, vi } from "vitest";

const target = (path: string, root: string | null = null) => ({ path, root });
const bind = (path: string, cid: string, old?: string | null): Change => ({
  kind: "bind",
  path,
  cid,
  expect:
    old === undefined
      ? { kind: "any" }
      : old === null
        ? { kind: "absent" }
        : { kind: "equal", cid: old },
});
const changeSet = (changes: Change[], expectedHead: string | null = null) => ({
  changes,
  expectedHead,
});

function barrier() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { ready, open };
}

type KernelPort = ReturnType<L1Host["getKernelClient"]>;

async function privatePort(host: L1Host, warm: () => Promise<unknown>) {
  const watchdog: unknown = Reflect.get(host, "watchdog");
  if (!watchdog || typeof watchdog !== "object")
    throw new Error("Missing shared watchdog");
  const prototype = Object.getPrototypeOf(watchdog) as {
    getClient: (this: unknown) => KernelPort;
  };
  const realGet: (this: unknown) => KernelPort = prototype.getClient;
  const ports = new Set<KernelPort>();
  const shared = host.getKernelClient();
  const getClient = vi.spyOn(prototype, "getClient");
  getClient.mockImplementation(function (this: unknown) {
    const port = realGet.call(this);
    if (port !== shared) ports.add(port);
    return port;
  });
  try {
    await warm();
    expect(ports.size).toBe(1);
    const [port] = ports;
    if (!port) throw new Error("Missing private kernel port");
    return port;
  } finally {
    getClient.mockRestore();
  }
}

function observeCreations(port: KernelPort) {
  const realCreate = port.root.create.bind(port.root);
  const receipts: ReturnType<KernelPort["root"]["create"]>[] = [];
  const create = vi
    .spyOn(port.root, "create")
    .mockImplementation((request, options) => {
      const receipt = realCreate(request, options);
      receipts.push(receipt);
      return receipt;
    });
  return { create, receipts };
}

function observePort(port: KernelPort) {
  const { create, receipts } = observeCreations(port);
  const commit = vi.spyOn(port.content, "commit");
  return {
    receipts,
    commit,
    calls: [
      create,
      vi.spyOn(port.root, "inspect"),
      vi.spyOn(port.root, "renew"),
      vi.spyOn(port.root, "delete"),
      vi.spyOn(port.root, "list"),
      commit,
      vi.spyOn(port.content, "inspect"),
      vi.spyOn(port.content, "list"),
      vi.spyOn(port.content, "probe"),
      vi.spyOn(port, "downloadCar"),
      vi.spyOn(port, "uploadCar"),
      vi.spyOn(port, "downloadFile"),
      vi.spyOn(port, "uploadFile"),
    ],
  };
}

async function fixture(
  fn: (
    host: L1Host,
    connect: () => ReturnType<typeof createL1WorkbenchClient>,
  ) => Promise<void>,
) {
  const workDir = await mkdtemp(join(tmpdir(), "ipab-temporary-root-"));
  const stateDir = join(workDir, "state");
  const host = new L1Host({
    stateDir,
    initTrust: true,
    maintenanceIntervalMs: 0,
  });
  try {
    await ensureSecureDirectory(stateDir);
    await ensureSecureDirectory(join(stateDir, "runtime"));
    expect((await host.start()).kernel).toMatchObject({
      abiVersion: "2.0.0",
      implementation: { version: "0.4.0-rc.1" },
    });
    await fn(host, () =>
      createL1WorkbenchClient(
        new L1IpcClient({ endpoint: host.getEndpoint() }),
      ),
    );
  } finally {
    await host.stop();
    await rm(workDir, { recursive: true, force: true });
  }
}

async function makeCar(root: CID, blocks: { cid: CID; bytes: Uint8Array }[]) {
  const { writer, out } = CarWriter.create([root]);
  const write = async () => {
    for (const block of blocks) await writer.put(block);
    await writer.close();
  };
  const [bytes] = await Promise.all([buffer(Readable.from(out)), write()]);
  return bytes;
}

async function block(code: number, bytes: Uint8Array) {
  return { cid: CID.createV1(code, await sha256.digest(bytes)), bytes };
}

async function exportCar(
  client: RootClient,
  path: string,
  root: string | null = null,
) {
  return CarReader.fromBytes(
    await buffer(
      (await client.downloadCar({ target: target(path, root) })).stream,
    ),
  );
}

async function entry(
  client: RootClient,
  path: string,
  root: string | null = null,
) {
  return (await client.content.inspect({ target: target(path, root) })).cid;
}

async function edit(client: RootClient, text: string, path: string) {
  const { headCid } = await client.content.snapshot();
  const data = await client.uploadFile(Buffer.from(text));
  const result = await client.content.commit(
    changeSet([bind(path, data.cid)], headCid),
  );
  return { result, data };
}

it.each(["shared", "private"] as const)(
  "starts an empty %s draft without importing a baseline",
  { tags: ["release-e2e"], timeout: 30_000 },
  (space) =>
    fixture(async (host, connect) => {
      const wb = connect();
      const official = space === "shared" ? wb : wb.localContent!.private;
      const prefix = space === "shared" ? "/v1" : "/v1/local/private";
      const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
      const creates = vi.spyOn(host.getKernelClient().root, "create");
      const draft = await ipc.requestJson<{ handle: string }>(
        "POST",
        `${prefix}/temporary-roots/create`,
        { cid: null },
      );
      expect(draft).not.toHaveProperty("rootId");
      const typedDraft = await official.createTemporaryRoot({ cid: null });
      try {
        expect(creates.mock.calls.map(([request]) => request)).toEqual([
          { initialCid: null, ttlMs: 300_000 },
          { initialCid: null, ttlMs: 300_000 },
        ]);
        const { headCid } = await typedDraft.client.content.snapshot();
        await expect(entry(typedDraft.client, "/")).resolves.toBe(headCid);
        await expect(
          typedDraft.client.content.list({
            target: target("/"),
            after: null,
            limit: 1,
          }),
        ).resolves.toMatchObject({ entries: [], next: null });
        const { result, data } = await edit(typedDraft.client, space, "/file");
        await official.content.commit(
          changeSet([bind("/published", result.headCid, null)]),
        );
        await expect(entry(official, "/published/file")).resolves.toBe(
          data.cid,
        );
      } finally {
        await typedDraft.release();
      }
    }),
);

it(
  "isolates temporary root access to known CIDs in the common store",
  { tags: ["release-e2e"], timeout: 30_000 },
  () =>
    fixture(async (host, connect) => {
      const wb = connect();
      const privateClient = wb.localContent?.private;
      if (!privateClient) throw new Error("Missing local private content");
      const initial = await wb.content.snapshot();
      const { data } = await edit(privateClient, "private only", "/same");
      const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
      await expect(
        ipc.requestJson("POST", "/v1/temporary-roots/create", {
          cid: initial.headCid,
          space: "private",
        }),
      ).rejects.toMatchObject({ code: "protocol.invalidRequest" });

      const temporary = await wb.createTemporaryRoot({ cid: initial.headCid });
      try {
        await expect(
          wb.content.probe({ cids: [data.cid] }),
        ).resolves.toMatchObject({ states: ["complete"] });
        await expect(
          temporary.client.content.probe({ cids: [data.cid] }),
        ).rejects.toMatchObject({ code: "temporaryRoot.forbidden" });
        const { data: temporaryData } = await edit(
          temporary.client,
          "temporary only",
          "/same",
        );
        expect(await entry(temporary.client, "/same")).toBe(temporaryData.cid);
        expect(await entry(privateClient, "/same")).toBe(data.cid);
        expect(await wb.content.snapshot()).toMatchObject({
          headCid: initial.headCid,
        });
      } finally {
        await temporary.release();
      }
    }),
);

it(
  "rejects untrusted lease selectors before touching the kernel",
  {
    tags: ["release-e2e"],
    timeout: 30_000,
  },
  () =>
    fixture(async (host, connect) => {
      const wb = connect();
      const kernel = host.getKernelClient();
      const creates = vi.spyOn(kernel.root, "create");
      const inspects = vi.spyOn(kernel.root, "inspect");
      const commits = vi.spyOn(kernel.content, "commit");
      const endpoint = host.getEndpoint();
      const ipc = new L1IpcClient({ endpoint });
      const prefix = "/v1/temporary-roots";
      const base = (await wb.content.snapshot()).headCid;
      inspects.mockClear();
      const { handle } = await ipc.requestJson<{ handle: string }>(
        "POST",
        `${prefix}/create`,
        {
          cid: null,
          ttlMs: 900_000,
        },
      );
      expect(creates.mock.calls.map(([req]) => req)).toEqual([
        { initialCid: null, ttlMs: 900_000 },
      ]);
      const scoped = new L1IpcClient({ endpoint }, handle);
      const wrong = new L1IpcClient({ endpoint }, `private.${handle}`);
      const fake = new L1IpcClient(
        { endpoint },
        randomBytes(32).toString("base64url"),
      );
      const invalid = { code: "protocol.invalidRequest", httpStatus: 400 };
      for (const body of [
        {},
        { cid: "" },
        ...[999, 900_001, null, 1000.5].map((ttlMs) => ({ cid: null, ttlMs })),
      ]) {
        await expect(
          ipc.requestJson("POST", `${prefix}/create`, body),
        ).rejects.toMatchObject(invalid);
      }
      for (const [route, body] of [
        [`${prefix}/create`, { cid: null }],
        [`${prefix}/renew?rootId=main`, {}],
        [`${prefix}/renew`, { rootId: "main" }],
        [`${prefix}/release`, { instanceId: "legacy" }],
        [`${prefix}/derive`, { cid: null }],
        [
          `${prefix}/content/inspect`,
          { target: { root: null, path: "/", rootId: "main" } },
        ],
        [
          `${prefix}/content/commit`,
          {
            expectedHead: null,
            changes: [{ ...bind("/x", base), rootId: "main" }],
          },
        ],
        [
          `${prefix}/content/commit`,
          {
            expectedHead: null,
            changes: [
              { ...bind("/x", base), expect: { kind: "any", owner: "other" } },
            ],
          },
        ],
      ] as const) {
        await expect(
          scoped.requestJson("POST", route, body),
        ).rejects.toMatchObject(invalid);
      }
      await expect(
        scoped.requestJson(
          "GET",
          `${prefix}/content/car?root=head&path=/&rootId=main`,
        ),
      ).rejects.toMatchObject(invalid);
      await expect(
        ipc.requestJson("POST", `${prefix}/content/snapshot`, {}),
      ).rejects.toMatchObject(invalid);
      for (const [path, handles] of [
        ["/v1/content/snapshot", [handle]],
        [`${prefix}/content/snapshot`, [handle, handle]],
      ] as const) {
        const status = await new Promise<number | undefined>(
          (resolve, reject) => {
            const req = httpRequest(
              {
                socketPath: endpoint,
                method: "POST",
                path,
                agent: false,
                headers: [
                  "Host",
                  "localhost",
                  "Connection",
                  "close",
                  "Content-Type",
                  "application/json",
                  "Content-Length",
                  "2",
                  ...handles.flatMap((token) => ["ipab-temporary-root", token]),
                ],
              },
              (res) => {
                res.resume();
                res.on("error", reject);
                res.on("end", () => {
                  resolve(res.statusCode);
                });
              },
            );
            req.on("error", (cause) => {
              reject(new Error(`Raw IPC request failed: ${path}`, { cause }));
            });
            req.end("{}");
          },
        );
        expect(status).toBe(400);
      }
      await expect(wrong.content.snapshot()).rejects.toMatchObject({
        code: "temporaryRoot.forbidden",
      });
      await expect(fake.content.snapshot()).rejects.toMatchObject({
        code: "temporaryRoot.gone",
      });
      expect(creates).toHaveBeenCalledOnce();
      expect(inspects).not.toHaveBeenCalled();
      expect(commits).not.toHaveBeenCalled();
      await expect(scoped.content.snapshot()).resolves.toMatchObject({
        headCid: base,
      });
      await scoped.requestJson("POST", `${prefix}/release`, {});
      await expect(wb.content.snapshot()).resolves.toMatchObject({
        headCid: base,
      });
    }),
);

it(
  "publishes private temporary roots by CAS without changing main or mixing handles",
  { tags: ["release-e2e"], timeout: 90_000 },
  () =>
    fixture(async (host, connect) => {
      const wb = connect();
      const ipc = new L1IpcClient({ endpoint: host.getEndpoint() });
      const local = wb.localContent?.private;
      if (!local) throw new Error("Missing local private content");
      const { headCid: empty } = await local.content.snapshot();
      const a = (await edit(local, "private baseline", "/original")).result
        .headCid;
      await local.content.commit(changeSet([bind("/project", a, null)]));
      const sharedCid = (await edit(wb, "shared baseline", "/shared")).result
        .headCid;
      const sharedBefore = await wb.content.snapshot();
      const events = await wb.openEvents({
        topics: ["content.headChanged"],
        sessions: "*",
        lastEventId: sharedBefore.cursor,
        signal: AbortSignal.timeout(45_000),
      });
      const sharedRoute = "/v1/temporary-roots";
      const privateRoute = "/v1/local/private/temporary-roots";
      const forbidden = { code: "temporaryRoot.forbidden", httpStatus: 403 };
      const gone = { code: "temporaryRoot.gone", httpStatus: 410 };
      let b: string;
      let unpublished: string;
      let liveHandle: string;
      try {
        expect(local.createTemporaryRoot).toBeTypeOf("function");
        for (const [client, cid] of [
          [wb, a],
          [local, sharedCid],
        ] as const) {
          const knownBaseline = await client.createTemporaryRoot({ cid });
          try {
            await expect(
              knownBaseline.client.content.snapshot(),
            ).resolves.toMatchObject({ headCid: cid });
          } finally {
            await knownBaseline.release();
          }
        }
        const draft = await local.createTemporaryRoot({ cid: a });
        const fresh = await local.createTemporaryRoot({ cid: empty });
        const shared = await wb.createTemporaryRoot({ cid: sharedCid });
        const privateReceipt = await ipc.requestJson<{ handle: string }>(
          "POST",
          `${privateRoute}/create`,
          { cid: a },
        );
        liveHandle = privateReceipt.handle;
        const sharedReceipt = await ipc.requestJson<{ handle: string }>(
          "POST",
          `${sharedRoute}/create`,
          { cid: sharedCid },
        );
        const sharedKernel = host.getKernelClient();
        const localKernel = await privatePort(host, () =>
          local.content.snapshot(),
        );
        const rootState = async () => {
          const lists = await Promise.all([
            sharedKernel.root.list(),
            localKernel.root.list(),
          ]);
          return lists.map(({ roots }) => roots);
        };
        const initialRoots = await rootState();
        const sharedPort = observePort(sharedKernel);
        const localPort = observePort(localKernel);
        const backendCalls = [...sharedPort.calls, ...localPort.calls];
        const counts = () => backendCalls.map((spy) => spy.mock.calls.length);
        const before = counts();
        for (const [route, handle, cid] of [
          [sharedRoute, liveHandle, a],
          [privateRoute, sharedReceipt.handle, sharedCid],
        ] as const) {
          const scoped = new L1IpcClient(
            { endpoint: host.getEndpoint() },
            handle,
          );
          for (const [operation, body] of [
            ["content/snapshot", {}],
            ["content/commit", changeSet([bind("/wrong-space", cid)])],
            ["derive", { cid }],
            ["renew", {}],
            ["release", {}],
          ] as const) {
            await expect(
              scoped.requestJson("POST", `${route}/${operation}`, body),
            ).rejects.toMatchObject(forbidden);
          }
        }
        expect(counts()).toEqual(before);
        expect(await rootState()).toEqual(initialRoots);
        for (const [workbench, port] of [
          [wb, sharedPort],
          [local, localPort],
        ] as const) {
          const opposite = port === sharedPort ? localPort : sharedPort;
          const otherCalls = opposite.calls.map((spy) => spy.mock.calls.length);
          const bound = await workbench.createTemporaryRoot({ cid: null });
          const created = await port.receipts.at(-1);
          if (!created) throw new Error("Missing kernel create receipt");
          const { result } = await edit(bound.client, "bound only", "/bound");
          expect(port.commit).toHaveBeenCalledOnce();
          expect(port.commit.mock.calls[0]?.[0]).toEqual({
            rootId: created.rootId,
            expectedHead: created.headCid,
            changes: [bind("/bound", await entry(bound.client, "/bound"))],
          });
          expect(created.rootId).not.toBe("main");
          expect(result).not.toHaveProperty("rootId");
          await bound.release();
          expect(opposite.calls.map((spy) => spy.mock.calls.length)).toEqual(
            otherCalls,
          );
        }
        for (const spy of backendCalls) spy.mockRestore();
        for (const [client, outside] of [
          [draft.client, sharedCid],
          [shared.client, a],
          [fresh.client, a],
        ] as const) {
          await expect(
            client.content.probe({ cids: [outside] }),
          ).rejects.toMatchObject(forbidden);
          await expect(
            client.content.commit(changeSet([bind("/outside", outside)])),
          ).rejects.toMatchObject(forbidden);
        }

        expect(await draft.client.content.snapshot()).toMatchObject({
          headCid: a,
        });
        const car = await draft.client.downloadCar({
          target: target("/original"),
        });
        const original = await fresh.client.uploadCar(await buffer(car.stream));
        expect(original.cid).toBe(await entry(draft.client, "/original", a));
        const first = await fresh.client.content.commit(
          changeSet([bind("/copied", original.cid, null)], empty),
        );
        const { result, data } = await edit(
          draft.client,
          "private candidate",
          "/next",
        );
        b = result.headCid;
        const child = await draft.derive(b);
        unpublished = (await edit(child.client, "unpublished", "/child")).result
          .headCid;
        expect(await draft.client.content.snapshot()).toMatchObject({
          headCid: b,
        });
        expect(
          await draft.client.content.probe({ cids: [b, data.cid] }),
        ).toMatchObject({ states: ["complete", "complete"] });
        expect(
          (
            await draft.client.content.list({
              target: target("/", b),
              after: null,
              limit: 10,
            })
          ).entries.map(({ name }) => name),
        ).toEqual(["next", "original"]);
        expect(await entry(local, "/project")).toBe(a);
        await expect(entry(local, "/new")).rejects.toMatchObject({
          code: "content.notFound",
        });
        await local.content.commit(
          changeSet([
            bind("/project", b, a),
            bind("/new", first.headCid, null),
          ]),
        );
        for (const stale of [bind("/project", a, a), bind("/new", a, null)]) {
          await expect(
            local.content.commit(changeSet([stale])),
          ).rejects.toMatchObject({ code: "content.pathConflict" });
        }
        expect(await entry(local, "/project")).toBe(b);
        expect(await entry(local, "/new/copied")).toBe(original.cid);
        expect(
          await buffer(
            (await draft.client.downloadFile({ target: target("/next", b) }))
              .stream,
          ),
        ).toEqual(Buffer.from("private candidate"));
        expect(
          await buffer(
            (
              await local.downloadFile({
                target: target("/project/next"),
              })
            ).stream,
          ),
        ).toEqual(Buffer.from("private candidate"));

        const expiring = await local.createTemporaryRoot({
          cid: empty,
          ttlMs: 1000,
        });
        const lease = expiring.lease;
        const renewed = await expiring.renew(2000);
        expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(
          Date.parse(lease.expiresAt),
        );
        expect(renewed.protectedUntil).toBe(renewed.expiresAt);
        await expect(expiring.client.content.snapshot()).resolves.toMatchObject(
          { headCid: empty },
        );
        await vi.waitFor(
          () =>
            expect(expiring.client.content.snapshot()).rejects.toMatchObject(
              gone,
            ),
          { timeout: 5000 },
        );
        await child.release();
        await draft.release();
        await draft.release();
        for (const dead of [draft, expiring]) {
          await expect(dead.client.content.snapshot()).rejects.toMatchObject(
            gone,
          );
          await expect(
            dead.client.content.commit(changeSet([bind("/late", b)])),
          ).rejects.toMatchObject(gone);
          await expect(dead.renew()).rejects.toMatchObject(gone);
          await expect(dead.derive(empty)).rejects.toMatchObject(gone);
          await expect(
            dead.client.content.inspect({ target: target("/") }),
          ).rejects.toMatchObject(gone);
          await expect(
            dead.client.content.list({
              target: target("/"),
              after: null,
              limit: 1,
            }),
          ).rejects.toMatchObject(gone);
          await expect(
            dead.client.content.probe({ cids: [empty] }),
          ).rejects.toMatchObject(gone);
          await expect(
            dead.client.uploadFile(Buffer.from("late")),
          ).rejects.toMatchObject(gone);
          await expect(
            dead.client.uploadCar(Buffer.from("late")),
          ).rejects.toMatchObject(gone);
          await expect(
            dead.client.downloadFile({ target: target("/next") }),
          ).rejects.toMatchObject(gone);
          await expect(
            dead.client.downloadCar({ target: target("/") }),
          ).rejects.toMatchObject(gone);
        }
        await fresh.release();
        await shared.release();
        expect(await wb.content.snapshot()).toMatchObject({
          headCid: sharedBefore.headCid,
        });
        expect(
          await wb.content.probe({ cids: [a, b, unpublished] }),
        ).toMatchObject({ states: ["missing", "missing", "missing"] });
        for (const cid of [a, b]) {
          await expect(entry(wb, "/", cid)).rejects.toMatchObject({
            code: "content.notFound",
          });
        }
        const marker = await edit(wb, "shared event marker", "/marker");
        let received = "";
        for await (const chunk of events.bytes) {
          received += Buffer.from(chunk).toString();
          if (
            received.includes(`id: ${marker.result.cursor}`) &&
            /\r?\n\r?\n$/.test(received)
          )
            break;
        }
        expect(received).toContain(`id: ${marker.result.cursor}`);
        expect(received.match(/event: content\.headChanged/g)).toHaveLength(1);
      } finally {
        events.cancel();
      }

      await host.stop();
      await host.start();
      const restarted = connect();
      const privateClient = restarted.localContent?.private;
      if (!privateClient) throw new Error("Missing local private content");
      const stale = new L1IpcClient(
        { endpoint: host.getEndpoint() },
        liveHandle,
      );
      await expect(
        stale.requestJson("POST", `${privateRoute}/content/snapshot`, {}),
      ).rejects.toMatchObject(gone);
      expect(await entry(privateClient, "/project")).toBe(b);
      expect(
        await buffer(
          (
            await privateClient.downloadFile({
              target: target("/project/next"),
            })
          ).stream,
        ),
      ).toEqual(Buffer.from("private candidate"));
      const recovery = await privateClient.content.probe({
        cids: [b, unpublished],
      });
      expect(recovery.states).toEqual(["complete", "complete"]);
      expect(Date.parse(recovery.protectedUntil)).toBeGreaterThan(Date.now());
      await expect(
        restarted.content.probe({ cids: [b, unpublished] }),
      ).resolves.toMatchObject({ states: ["missing", "missing"] });
    }),
);

it(
  "runs the same RootClient workflow on the main and temporary root",
  { tags: ["release-e2e"], timeout: 30_000 },
  () =>
    fixture(async (_host, connect) => {
      const wb = connect();
      const initial = await wb.content.snapshot();
      const t = await wb.createTemporaryRoot({ cid: initial.headCid });
      const workflow = async (client: RootClient) => {
        const { result, data } = await edit(client, "common", "/deep/file");
        const pinned = target("/deep/file", result.headCid);
        const root = target("/deep", result.headCid);
        const page = await client.content.list({
          target: root,
          after: null,
          limit: 1,
        });
        const inspected = await client.content.inspect({ target: pinned });
        const availability = await client.content.probe({ cids: [data.cid] });
        const bytes = await buffer(
          (await client.downloadFile({ target: pinned, range: { start: 1 } }))
            .stream,
        );
        const car = await buffer(
          (await client.downloadCar({ target: pinned })).stream,
        );
        const imported = await client.uploadCar(car);
        expect(inspected.cid).toBe(data.cid);
        expect(page.entries.map(({ name }) => name)).toEqual(["file"]);
        expect(availability.states).toEqual(["complete"]);
        expect(bytes.toString()).toBe("ommon");
        expect(imported.cid).toBe(data.cid);
        return { head: result.headCid, file: data.cid };
      };
      const local = await workflow(t.client);
      expect(await wb.content.snapshot()).toMatchObject({
        headCid: initial.headCid,
      });
      expect(await workflow(wb)).toEqual(local);
      await t.release();
    }),
);

it.each(["bind", "remove"] as const)(
  "preserves nested directories for a no-op %s, alone and in a mixed commit",
  { tags: ["release-e2e"], timeout: 30_000 },
  (kind) =>
    fixture(async (_host, connect) => {
      const wb = connect();
      const { cid } = await wb.uploadFile(Buffer.from("keep"));
      await wb.content.commit(
        changeSet([bind("/d/keep", cid), bind("/d/other", cid)]),
      );
      const original = await wb.content.snapshot();
      const directory = await entry(wb, "/d");
      const t = await wb.createTemporaryRoot({ cid: original.headCid });
      const initial = await t.client.content.snapshot();
      expect(await entry(t.client, "/d/keep")).toBe(cid);
      const noop: Change =
        kind === "bind"
          ? bind("/d/keep", cid)
          : { kind: "remove", path: "/d/missing", expect: { kind: "absent" } };
      for (const changes of [[noop], [noop, bind("/new/path/file", cid)]]) {
        const main = await wb.content.commit(changeSet(changes));
        const local = await t.client.content.commit(changeSet(changes));
        expect(local.headCid).toBe(main.headCid);
        expect(local.previousHead).toBe(initial.headCid);
        if (changes.length === 1) {
          expect(await wb.content.snapshot()).toEqual(original);
          expect(await t.client.content.snapshot()).toEqual(initial);
        } else {
          expect(local.cursor).not.toBe(initial.cursor);
          expect(await entry(t.client, "/new/path/file")).toBe(cid);
        }
        for (const client of [wb, t.client]) {
          expect(await entry(client, "/d")).toBe(directory);
          expect(await entry(client, "/d/keep")).toBe(cid);
          expect(await entry(client, "/d/other")).toBe(cid);
        }
      }
      const remove: Change = {
        kind: "remove",
        path: "/new/path/file",
        expect: { kind: "equal", cid },
      };
      const main = await wb.content.commit(changeSet([remove]));
      const local = await t.client.content.commit(changeSet([remove]));
      expect(local.headCid).toBe(main.headCid);
      expect(await entry(t.client, "/d")).toBe(directory);
      for (const client of [wb, t.client]) {
        expect(
          await client.content.list({
            target: target("/new/path"),
            after: null,
            limit: 1,
          }),
        ).toMatchObject({ entries: [], next: null });
        await expect(entry(client, "/new/path/file")).rejects.toMatchObject({
          code: "content.notFound",
        });
      }
      await t.release();
    }),
);

it(
  "renews only the live head, preserves fixed old-head windows and recovers by probing the saved CID",
  {
    tags: ["release-e2e"],
    timeout: 90_000,
  },
  () =>
    fixture(async (host, connect) => {
      const wb = connect();
      const kernel = host.getKernelClient();
      const t = await wb.createTemporaryRoot({ cid: null, ttlMs: 2000 });
      const base = (await edit(t.client, "old head zero", "/candidate")).result
        .headCid;
      const history: { cid: string; before: number; after: number }[] = [];
      let head = base;
      let file = "";
      let candidate = await t.client.content.snapshot();
      for (const text of ["old head one", "lease candidate"]) {
        ({ cid: file } = await t.client.uploadFile(Buffer.from(text)));
        const before = Date.now();
        candidate = await t.client.content.commit(
          changeSet([bind("/candidate", file)], head),
        );
        history.push({ cid: head, before, after: Date.now() });
        head = candidate.headCid;
      }
      const original = t.lease;
      const probes = vi.spyOn(kernel.content, "probe");
      const renews = vi.spyOn(kernel.root, "renew");
      const db = new DatabaseSync(
        join(host.stateDir, "content", "metadata.db"),
        { readOnly: true },
      );
      const oldHead = db.prepare(
        "SELECT expires_utc_ms FROM old_heads WHERE cid = ?",
      );
      const oldHeads = () =>
        history.map(({ cid }) => oldHead.get(cid)?.expires_utc_ms);
      try {
        const expires = oldHeads();
        for (const [index, { before, after }] of history.entries()) {
          expect(expires[index]).toBeGreaterThanOrEqual(before + 900_000 - 1);
          expect(expires[index]).toBeLessThanOrEqual(after + 900_000 + 1);
        }
        for (const ttl of [5000, 7000]) {
          const lease = await t.renew(ttl);
          expect(Date.parse(lease.expiresAt)).toBeGreaterThan(
            Date.parse(original.expiresAt),
          );
          expect(lease.protectedUntil).toBe(lease.expiresAt);
        }
        expect(oldHeads()).toEqual(expires);
        expect(probes).not.toHaveBeenCalled();
        expect(renews.mock.calls.map(([req]) => req.ttlMs)).toEqual([
          5000, 7000,
        ]);
        const firstRoot = renews.mock.calls[0]![0].rootId;
        expect(firstRoot).not.toBe("main");
        expect(renews.mock.calls[1]![0].rootId).toBe(firstRoot);
        await t.client.content.commit(
          changeSet([bind("/candidate", file, file)], candidate.headCid),
        );
        expect(oldHead.get(candidate.headCid)).toBeUndefined();
        expect(oldHeads()).toEqual(expires);
        await expect(
          kernel.root.inspect({ rootId: firstRoot }),
        ).resolves.toMatchObject({
          headCid: candidate.headCid,
          expiresAt: t.lease.expiresAt,
        });
        const disposable = await wb.createTemporaryRoot({ cid: null });
        const disposableCid = (
          await edit(disposable.client, "release window", "/released")
        ).result.headCid;
        const releaseStart = Date.now();
        await disposable.release();
        const releaseEnd = Date.now();
        const releaseExpiry = oldHead.get(disposableCid)?.expires_utc_ms;
        expect(releaseExpiry).toBeGreaterThanOrEqual(
          releaseStart + 900_000 - 1,
        );
        expect(releaseExpiry).toBeLessThanOrEqual(releaseEnd + 900_000 + 1);
        console.log(
          "Kernel old-head windows (ms)",
          history.map(({ before, after }, index) => ({
            earliest: before + 900_000,
            latest: after + 900_000,
            observed: expires[index],
          })),
        );
      } finally {
        db.close();
      }
      const before = t.lease;
      const bound = renews.mock.calls[0]![0].rootId;
      const inspected = await kernel.root.inspect({ rootId: bound });
      renews.mockResolvedValueOnce({ ...inspected, expiresAt: null });
      await expect(t.renew(9000)).rejects.toMatchObject({
        code: "temporaryRoot.protectionUnavailable",
      });
      expect(t.lease).toBe(before);
      expect(await t.client.content.snapshot()).toMatchObject({
        headCid: candidate.headCid,
      });
      const crashed = await promisify(execFile)(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import { L1IpcClient } from "@ipab/host-client";
          const [endpoint, cid] = process.argv.slice(1);
          const ipc = new L1IpcClient({ endpoint });
          const receipt = await ipc.requestJson("POST", "/v1/temporary-roots/create", { cid, ttlMs: 1000 });
          process.stdout.write(receipt.handle, () => process.exit(17));
        `,
          host.getEndpoint(),
          base,
        ],
        { timeout: 5000 },
      ).then(
        () => {
          throw new Error("Client should have exited abnormally");
        },
        (error: unknown) => {
          if (
            !error ||
            typeof error !== "object" ||
            !("code" in error) ||
            error.code !== 17 ||
            !("stdout" in error) ||
            typeof error.stdout !== "string" ||
            !/^[A-Za-z0-9_-]{43}$/.test(error.stdout)
          )
            throw new Error("Unexpected crash fixture result");
          return error.stdout;
        },
      );
      const expired = new L1IpcClient(
        { endpoint: host.getEndpoint() },
        crashed,
      );
      expect(await expired.content.snapshot()).toMatchObject({ headCid: base });
      const leaseRoot = (await kernel.root.list({})).roots.find(
        (root) => root.headCid === base && root.expiresAt !== null,
      );
      if (!leaseRoot) throw new Error("Missing crash fixture lease");
      renews.mockResolvedValueOnce({
        ...leaseRoot,
        cursor: inspected.cursor,
        expiresAt: "invalid",
      });
      await expect(
        expired.requestJson("POST", "/v1/temporary-roots/renew", {
          ttlMs: 9000,
        }),
      ).rejects.toMatchObject({ code: "temporaryRoot.protectionUnavailable" });
      await vi.waitFor(
        async () => {
          await expect(expired.content.snapshot()).rejects.toMatchObject({
            code: "temporaryRoot.gone",
          });
        },
        { timeout: 2500, interval: 50 },
      );

      const beforeGone = probes.mock.calls.length;
      await expect(
        expired.requestJson("POST", "/v1/temporary-roots/renew", {}),
      ).rejects.toMatchObject({
        code: "temporaryRoot.gone",
      });
      await expired.requestJson("POST", "/v1/temporary-roots/release", {});
      expect(probes.mock.calls).toHaveLength(beforeGone);
      await vi.waitFor(
        () => {
          expect(Date.now()).toBeGreaterThanOrEqual(
            Date.parse(original.expiresAt),
          );
        },
        {
          timeout: 3000,
        },
      );
      expect(Date.now()).toBeLessThan(Date.parse(t.lease.expiresAt));
      expect(await entry(t.client, "/candidate")).toBe(file);
      const releasing = await wb.createTemporaryRoot({ cid: base });
      const blockedFile = await releasing.client.uploadFile(
        Buffer.from("release while probing"),
      );
      let entered!: () => void;
      let unblock!: () => void;
      const enter = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const finish = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const realCommit = kernel.content.commit.bind(kernel.content);
      const commits = vi
        .spyOn(kernel.content, "commit")
        .mockImplementationOnce(async (input, options) => {
          entered();
          await finish;
          return realCommit(input, options);
        });
      const pending = releasing.client.content.commit(
        changeSet([bind("/never", blockedFile.cid)]),
      );
      const outcome = expect(pending).rejects.toMatchObject({
        code: "temporaryRoot.gone",
      });
      try {
        await Promise.race([
          enter,
          outcome.then(() => {
            throw new Error("Write did not reach the lease commit");
          }),
        ]);
        await releasing.release();
      } finally {
        unblock();
      }
      await outcome;
      await expect(releasing.renew()).rejects.toMatchObject({
        code: "temporaryRoot.gone",
      });
      probes.mockRestore();
      renews.mockRestore();
      commits.mockRestore();
      const request = { cids: [candidate.headCid] };
      await host.stop();
      await expect(wb.content.probe(request)).rejects.toThrow(
        /ENOENT|ECONNREFUSED/,
      );
      await host.start();
      const restarted = connect();
      await expect(t.client.content.snapshot()).rejects.toMatchObject({
        code: "temporaryRoot.gone",
      });
      const recovery = await restarted.content.probe(request);
      expect(recovery.states).toEqual(["complete"]);
      expect(Date.parse(recovery.protectedUntil)).toBeGreaterThan(Date.now());
      const restartedProbes = vi.spyOn(host.getKernelClient().content, "probe");
      try {
        restartedProbes.mockResolvedValueOnce({
          states: ["partial"],
          protectedUntil: recovery.protectedUntil,
        });
        expect(await restarted.content.probe(request)).toMatchObject({
          states: ["partial"],
        });
        restartedProbes.mockResolvedValueOnce({
          states: ["complete"],
          protectedUntil: "not a timestamp",
        });
        await expect(restarted.content.probe(request)).rejects.toBeInstanceOf(
          HostProtocolError,
        );
      } finally {
        restartedProbes.mockRestore();
      }
      const isolated = await block(0x55, randomBytes(32));
      expect(
        await restarted.content.probe({
          cids: [isolated.cid.toString()],
        }),
      ).toMatchObject({ states: ["missing"] });
      await restarted.content.commit(
        changeSet([bind("/published", candidate.headCid, null)]),
      );

      await t.release();
      expect(await entry(restarted, "/published/candidate")).toBe(file);
      await fixture(async (_emptyHost, openEmpty) => {
        const empty = openEmpty();
        const before = await empty.content.snapshot();
        expect(
          await empty.content.probe({ cids: [candidate.headCid] }),
        ).toMatchObject({ states: ["missing"] });
        await expect(
          empty.content.commit(
            changeSet([
              bind("/published", candidate.headCid, null),
              bind("/metadata", before.headCid, null),
            ]),
          ),
        ).rejects.toMatchObject({ code: "content.notFound", httpStatus: 404 });
        expect(await empty.content.snapshot()).toEqual(before);
      });
    }),
);

it(
  "opens a Bundle from its CID without any installed App",
  {
    tags: ["release-e2e"],
    timeout: 90_000,
  },
  () =>
    fixture(async (_host, connect) => {
      const wb = connect();
      const inputs = [
        [
          ".bundle.yaml",
          "title: Draft\nentry: note.txt\ntype: .bundle-type.yaml\n",
        ],
        [".bundle-type.yaml", "contentType: text/plain\n"],
        ["note.txt", "preview"],
      ] as const;
      const changes = await Promise.all(
        inputs.map(async ([name, body]) =>
          bind(
            `/fixture/${name}`,
            (await wb.uploadFile(Buffer.from(body))).cid,
            null,
          ),
        ),
      );
      await wb.content.commit(changeSet(changes));
      const cid = await entry(wb, "/fixture");
      const t = await wb.createTemporaryRoot({ cid });
      try {
        expect(
          await t.client.content.inspect({ target: target("/") }),
        ).toMatchObject({
          cid,
          node: { kind: "bundle" },
        });
        expect(
          await buffer(
            (await t.client.downloadFile({ target: target("/note.txt") }))
              .stream,
          ),
        ).toEqual(Buffer.from("preview"));
      } finally {
        await t.release();
      }
    }),
);

it(
  "keeps isolated edits and CAR capabilities scoped, then publishes through ordinary multipath CAS",
  { tags: ["release-e2e"], timeout: 90_000 },
  () =>
    fixture(async (host, connect) => {
      const wb = connect();
      const other = connect();
      const large = await block(0x55, randomBytes(2 * 1024 * 1024));
      const branch = await block(
        dagPb.code,
        dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [],
        }),
      );
      const root = await block(
        dagPb.code,
        dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [
            { Name: "nested", Hash: branch.cid, Tsize: branch.bytes.length },
            { Name: "untouched", Hash: large.cid, Tsize: large.bytes.length },
          ],
        }),
      );
      const rootCar = await makeCar(root.cid, [root, branch, large]);
      const { cid: base } = await wb.uploadCar(rootCar);
      const initial = await wb.content.commit(
        changeSet([bind("/project", base, null)]),
      );
      const t = await wb.createTemporaryRoot({ cid: base });
      const sibling = await wb.createTemporaryRoot({ cid: base });
      const peerUpload = await sibling.client.uploadFile(
        Buffer.from("sibling only"),
      );
      await expect(
        t.client.content.probe({ cids: [peerUpload.cid] }),
      ).rejects.toMatchObject({ code: "temporaryRoot.forbidden" });
      await expect(
        t.client.content.inspect({ target: target("/", peerUpload.cid) }),
      ).rejects.toMatchObject({ code: "temporaryRoot.forbidden" });
      await expect(
        t.client.content.inspect({ target: target("/../project") }),
      ).rejects.toMatchObject({ code: "protocol.invalidRequest" });
      await expect(
        t.client.uploadCar(await makeCar(CID.parse(peerUpload.cid), [])),
      ).rejects.toMatchObject({ code: "temporaryRoot.forbidden" });
      const peerCar = await exportCar(sibling.client, "/", peerUpload.cid);
      const peerBlock = await peerCar.get(CID.parse(peerUpload.cid));
      if (!peerBlock) throw new Error("Missing file root");
      const outer = await block(
        dagPb.code,
        dagPb.encode({
          Data: new UnixFS({ type: "directory" }).marshal(),
          Links: [
            {
              Hash: peerBlock.cid,
              Name: "nested-private",
              Tsize: peerBlock.bytes.length,
            },
          ],
        }),
      );
      await expect(
        t.client.uploadCar(await makeCar(outer.cid, [outer])),
      ).rejects.toMatchObject({ code: "temporaryRoot.forbidden" });
      await expect(t.derive(peerUpload.cid)).rejects.toMatchObject({
        code: "temporaryRoot.forbidden",
      });
      await expect(
        wb.createTemporaryRoot({ cid: large.cid.toString() }),
      ).rejects.toMatchObject({ code: "content.wrongKind" });
      const eventStream = await wb.openEvents({
        topics: ["content.headChanged"],
        sessions: "*",
        lastEventId: initial.cursor,
        signal: AbortSignal.timeout(10_000),
      });
      const nextEvent = (async () => {
        let text = "";
        for await (const chunk of eventStream.bytes) {
          text += Buffer.from(chunk).toString();
          if (
            text.includes("event: content.headChanged") &&
            /\r?\n\r?\n$/.test(text)
          )
            return text;
        }
        throw new Error("Missing publish event");
      })();
      try {
        const kernel = host.getKernelClient();
        const getCar = vi.spyOn(kernel, "downloadCar");
        const uploadCar = vi.spyOn(kernel, "uploadCar");
        const probe = vi.spyOn(kernel.content, "probe");
        const commit = vi.spyOn(kernel.content, "commit");
        const data = await t.client.uploadFile(Buffer.from("one"));
        const request = changeSet([bind("/nested/note", data.cid)], base);
        const first = { data, result: await t.client.content.commit(request) };
        expect(commit).toHaveBeenCalledOnce();
        const [forwarded, call] = commit.mock.calls[0]!;
        expect(forwarded).toMatchObject(request);
        expect(forwarded.rootId).not.toBe("main");
        expect(Object.keys(forwarded).sort()).toEqual([
          "changes",
          "expectedHead",
          "rootId",
        ]);
        expect(call?.signal).toBeInstanceOf(AbortSignal);
        expect(getCar).not.toHaveBeenCalled();
        expect(uploadCar).not.toHaveBeenCalled();
        expect(probe).not.toHaveBeenCalled();
        getCar.mockRestore();
        uploadCar.mockRestore();
        probe.mockRestore();
        commit.mockRestore();
        const second = await edit(t.client, "two", "/nested/note");
        expect(second.result.previousHead).toBe(first.result.headCid);
        const candidate = second.result.headCid;
        expect(await wb.content.snapshot()).toMatchObject({
          headCid: initial.headCid,
        });
        expect(await entry(sibling.client, "/")).toBe(base);
        expect(await entry(t.client, "/untouched")).toBe(large.cid.toString());
        expect(
          await t.client.content.probe({ cids: [candidate] }),
        ).toMatchObject({ states: ["complete"] });
        const page = await t.client.content.list({
          target: target("/", candidate),
          after: null,
          limit: 1,
        });
        expect(page.entries.map(({ name }) => name)).toEqual(["nested"]);
        expect(
          (
            await t.client.content.list({
              target: target("/", candidate),
              after: page.next,
              limit: 1,
            })
          ).entries.map(({ name }) => name),
        ).toEqual(["untouched"]);
        expect(
          await buffer(
            (
              await t.client.downloadFile({
                target: target("/nested/note"),
                range: { start: 1 },
              })
            ).stream,
          ),
        ).toEqual(Buffer.from("wo"));
        const rangeIpc = new L1IpcClient({ endpoint: host.getEndpoint() });
        const { handle: rangeHandle } = await rangeIpc.requestJson<{
          handle: string;
        }>("POST", "/v1/temporary-roots/create", { cid: candidate });
        const rangeReply = await new Promise<{
          status: number | undefined;
          body: Buffer;
          contentRange: string | undefined;
        }>((resolve, reject) => {
          const req = httpRequest(
            {
              socketPath: host.getEndpoint(),
              agent: false,
              path: "/v1/temporary-roots/content/car?root=head&path=%2Fnested%2Fnote",
              headers: {
                Connection: "close",
                "ipab-temporary-root": rangeHandle,
                Range: "bytes=0-8",
              },
            },
            (res) => {
              void buffer(res).then((body) => {
                resolve({
                  status: res.statusCode,
                  body,
                  contentRange: res.headers["content-range"],
                });
              }, reject);
            },
          );
          req.on("error", reject);
          req.end();
        });
        expect(rangeReply.status).toBe(200);
        expect(rangeReply.contentRange).toBeUndefined();
        const wholeCar = await t.client.downloadCar({
          target: target("/nested/note", candidate),
        });
        expect(rangeReply.body).toEqual(await buffer(wholeCar.stream));
        expect(rangeReply.body.length).toBeGreaterThan(9);
        await new L1IpcClient(
          { endpoint: host.getEndpoint() },
          rangeHandle,
        ).requestJson("POST", "/v1/temporary-roots/release", {});
        const download = await t.client.downloadCar({
          target: target("/untouched"),
        });
        download.stream.destroy();
        expect(
          await (await exportCar(t.client, "/nested/note")).getRoots(),
        ).toEqual([CID.parse(second.data.cid)]);
        expect((await t.client.uploadCar(rootCar)).cid).toBe(base);
        expect(
          (await t.client.uploadCar(await makeCar(root.cid, []))).cid,
        ).toBe(base);
        const derived = await t.derive(candidate);
        expect(await entry(derived.client, "/nested/note")).toBe(
          second.data.cid,
        );
        const parent = await t.client.content.snapshot();
        const independent = await edit(
          derived.client,
          "derived",
          "/nested/note",
        );
        expect(independent.result.previousHead).toBe(candidate);
        expect(independent.result.headCid).not.toBe(candidate);
        expect(await entry(derived.client, "/nested/note")).toBe(
          independent.data.cid,
        );
        expect(await t.client.content.snapshot()).toMatchObject({
          headCid: parent.headCid,
        });
        expect(await entry(t.client, "/nested/note")).toBe(second.data.cid);
        await derived.release();
        await expect(
          t.client.content.commit(
            changeSet([bind("/failed", second.data.cid)], base),
          ),
        ).rejects.toMatchObject({ code: "content.headConflict" });
        await expect(
          t.client.content.commit(
            changeSet([
              bind("/failed", second.data.cid, null),
              bind("/nested/note", second.data.cid, null),
            ]),
          ),
        ).rejects.toMatchObject({
          code: "content.pathConflict",
          detail: { index: 1 },
        });
        await expect(
          t.client.content.commit(changeSet([bind("/failed", peerUpload.cid)])),
        ).rejects.toMatchObject({ code: "temporaryRoot.forbidden" });
        expect(await t.client.content.snapshot()).toMatchObject({
          headCid: candidate,
        });
        await expect(entry(t.client, "/failed")).rejects.toMatchObject({
          code: "content.notFound",
        });

        const unrelated = await other.content.commit(
          changeSet([bind("/unrelated", first.data.cid)]),
        );
        const event = await nextEvent;
        expect(event).toContain(unrelated.cursor);
        expect(event).not.toContain(first.result.cursor);
        expect(event).not.toContain(second.result.cursor);
        await expect(
          wb.content.commit(
            changeSet([
              bind("/project", candidate, base),
              bind("/unrelated", candidate, null),
            ]),
          ),
        ).rejects.toMatchObject({ code: "content.pathConflict" });
        expect(await entry(wb, "/project")).toBe(base);
        expect(await entry(t.client, "/nested/note", candidate)).toBe(
          second.data.cid,
        );
        await wb.content.commit(
          changeSet([
            bind("/project", candidate, base),
            bind("/index", second.data.cid, null),
          ]),
        );
        expect(await entry(wb, "/unrelated")).toBe(first.data.cid);
        expect(await entry(wb, "/index")).toBe(second.data.cid);
        await expect(
          wb.content.commit(changeSet([bind("/project", base, base)])),
        ).rejects.toMatchObject({ code: "content.pathConflict" });
        const old = await t.derive(first.result.headCid, 1000);
        await t.release();
        await expect(entry(old.client, "/nested/note")).resolves.toBe(
          first.data.cid,
        );
        const originalDeadline = old.lease.expiresAt;
        const longer = await old.renew(5000);
        expect(Date.parse(longer.expiresAt)).toBeGreaterThan(
          Date.parse(originalDeadline),
        );
        await edit(
          old.client,
          "independent after parent released",
          "/only-child",
        );
        await old.release();
        await sibling.release();
        expect(await entry(wb, "/project/nested/note")).toBe(second.data.cid);
        const race = await wb.createTemporaryRoot({ cid: base });
        const { cid: raceFile } = await race.client.uploadFile(
          Buffer.from("competing"),
        );
        const settled = await Promise.allSettled([
          race.client.content.commit(
            changeSet([bind("/left", raceFile)], base),
          ),
          race.client.content.commit(
            changeSet([bind("/right", raceFile)], base),
          ),
        ]);
        expect(
          settled.filter((outcome) => outcome.status === "fulfilled"),
        ).toHaveLength(1);
        const rejected = settled.find(
          (outcome) => outcome.status === "rejected",
        );
        expect(rejected?.reason).toMatchObject({
          code: "content.headConflict",
        });
        await Promise.all([
          race.client.content.commit(
            changeSet([bind("/independent-a", raceFile, null)]),
          ),
          race.client.content.commit(
            changeSet([bind("/independent-b", raceFile, null)]),
          ),
        ]);
        for (const path of ["/independent-a", "/independent-b"])
          await expect(entry(race.client, path)).resolves.toBe(raceFile);
        await race.release();
      } finally {
        eventStream.cancel();
        await nextEvent.catch(() => undefined);
      }
    }),
);

it(
  "uses the actual lease HEAD after losing a successful native commit acknowledgement",
  { tags: ["release-e2e"], timeout: 30_000 },
  () =>
    fixture(async (host, connect) => {
      const wb = connect();
      const kernel = host.getKernelClient();
      const main = await wb.content.snapshot();
      const draft = await wb.createTemporaryRoot({ cid: null });
      const initial = await draft.client.content.snapshot();
      const { cid } = await draft.client.uploadFile(
        Buffer.from("committed once"),
      );
      const commit = kernel.content.commit.bind(kernel.content);
      const committed = barrier();
      const dropAck = barrier();
      const stopped = barrier();
      const controller = new AbortController();
      let nativeHead: string | undefined;
      const spy = vi
        .spyOn(kernel.content, "commit")
        .mockImplementationOnce(async (request, options) => {
          nativeHead = (await commit(request, options)).headCid;
          committed.open();
          try {
            await dropAck.ready;
            if (!options?.signal) throw new Error("Missing commit signal");
            if (!options.signal.aborted)
              await once(options.signal, "abort", {
                signal: AbortSignal.timeout(8000),
              });
            options.signal.throwIfAborted();
            throw new Error("Expected lost commit acknowledgement");
          } finally {
            stopped.open();
          }
        });
      const pending = draft.client.content.commit(
        changeSet([bind("/committed", cid, null)], initial.headCid),
        { signal: controller.signal },
      );
      const rejected = expect(pending).rejects.toThrow();
      try {
        await Promise.race([
          committed.ready,
          rejected.then(() => {
            throw new Error("Client failed before native commit succeeded");
          }),
        ]);
        controller.abort();
        await rejected;
        dropAck.open();
        await stopped.ready;
        expect(nativeHead).not.toBe(initial.headCid);
        expect(await draft.client.content.snapshot()).toMatchObject({
          headCid: nativeHead,
        });
        expect(await entry(draft.client, "/committed")).toBe(cid);
        expect(await wb.content.snapshot()).toMatchObject({
          headCid: main.headCid,
        });
        expect(spy).toHaveBeenCalledOnce();
      } finally {
        controller.abort();
        dropAck.open();
        spy.mockRestore();
        await draft.release();
      }
    }),
);

it.each(["parent", "child"] as const)(
  "keeps a derived lease independent when the %s naturally expires first",
  { tags: ["release-e2e"], timeout: 30_000 },
  (first) =>
    fixture(async (host, connect) => {
      const wb = connect();
      const kernel = host.getKernelClient();
      const { create, receipts } = observeCreations(kernel);
      const parent = await wb.createTemporaryRoot({
        cid: null,
        ttlMs: first === "parent" ? 3000 : 20_000,
      });
      const seed = await edit(parent.client, "derived baseline", "/seed");
      const child = await parent.derive(
        seed.result.headCid,
        first === "child" ? 3000 : 20_000,
      );
      const parentRoot = await receipts[0];
      const childRoot = await receipts[1];
      expect(create).toHaveBeenCalledTimes(2);
      create.mockRestore();
      if (!parentRoot || !childRoot)
        throw new Error("Missing native lease roots");
      expect(parentRoot.rootId).not.toBe(childRoot.rootId);
      expect(childRoot.headCid).toBe(seed.result.headCid);
      const [expired, expiredRoot, survivor, survivorRoot] =
        first === "parent"
          ? [parent, parentRoot, child, childRoot]
          : [child, childRoot, parent, parentRoot];
      await edit(survivor.client, "survives independently", "/survivor");
      const before = await survivor.client.content.snapshot();
      const lease = { ...survivor.lease };
      const deadline = Date.parse(expired.lease.expiresAt);
      expect(await entry(expired.client, "/seed")).toBe(seed.data.cid);
      const gone = { code: "temporaryRoot.gone", httpStatus: 410 };
      await vi.waitFor(
        async () => {
          expect(Date.now()).toBeGreaterThanOrEqual(deadline);
          await expect(expired.client.content.snapshot()).rejects.toMatchObject(
            gone,
          );
          await expect(
            kernel.root.inspect({ rootId: expiredRoot.rootId }),
          ).rejects.toMatchObject({
            code: "root.notFound",
          });
        },
        { timeout: Math.max(1000, deadline - Date.now() + 5000), interval: 50 },
      );
      await expect(expired.renew()).rejects.toMatchObject(gone);
      expect(await survivor.client.content.snapshot()).toEqual(before);
      expect(survivor.lease).toEqual(lease);
      await expect(
        kernel.root.inspect({ rootId: survivorRoot.rootId }),
      ).resolves.toMatchObject({
        headCid: before.headCid,
        expiresAt: lease.expiresAt,
      });
      expect(await entry(survivor.client, "/seed")).toBe(seed.data.cid);
      const renewed = await survivor.renew(40_000);
      expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(
        Date.parse(lease.expiresAt),
      );
      const { result, data } = await edit(
        survivor.client,
        "still writable",
        "/after",
      );
      expect(result.previousHead).toBe(before.headCid);
      expect(await entry(survivor.client, "/after")).toBe(data.cid);
      await expect(
        kernel.root.inspect({ rootId: survivorRoot.rootId }),
      ).resolves.toMatchObject({
        headCid: result.headCid,
        expiresAt: renewed.expiresAt,
      });
      await survivor.release();
    }),
);

it.each(["caller abort", "release", "host stop"] as const)(
  "cancels a native CAR upload already in flight on %s",
  { tags: ["release-e2e"], timeout: 30_000 },
  (termination) =>
    fixture(async (host, connect) => {
      const wb = connect();
      const main = await wb.content.snapshot();
      const kernel = host.getKernelClient();
      const { create, receipts } = observeCreations(kernel);
      const t = await wb.createTemporaryRoot({ cid: main.headCid });
      const created = await receipts[0];
      create.mockRestore();
      if (!created) throw new Error("Missing CAR upload lease root");
      const initial = await t.client.content.snapshot();
      const candidate = await block(0x55, Buffer.from("aborted candidate"));
      const car = await makeCar(candidate.cid, [candidate]);
      const upload = kernel.uploadCar.bind(kernel);
      const remove = kernel.root.delete.bind(kernel.root);
      const commits = vi.spyOn(kernel.content, "commit");
      const deletes = vi
        .spyOn(kernel.root, "delete")
        .mockImplementationOnce(async (request, options) => {
          const beforeDelete = await kernel.root.inspect(request);
          expect(beforeDelete.headCid).toBe(initial.headCid);
          return await remove(request, options);
        });
      let markEntered!: () => void;
      let markFinished!: (aborted: boolean) => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      const finished = new Promise<boolean>((resolve) => {
        markFinished = resolve;
      });
      const spy = vi
        .spyOn(kernel, "uploadCar")
        .mockImplementationOnce(async (source, opts) => {
          if (!(source instanceof Readable) || !opts?.signal)
            throw new Error("Missing CAR stream or signal");
          const signal = opts.signal;
          const paused = Readable.from(
            (async function* () {
              for await (const chunk of source as AsyncIterable<unknown>) {
                yield chunk;
              }
              // Finish Host authorization, but withhold EOF from the real kernel.
              markEntered();
              if (!signal.aborted)
                await once(signal, "abort", {
                  signal: AbortSignal.timeout(10_000),
                });
              signal.throwIfAborted();
            })(),
          );
          try {
            return await upload(paused, opts);
          } catch (error) {
            if (!signal.aborted || termination === "caller abort") throw error;
            // Deliberately surface a late success after the real upload has stopped.
            return {
              cid: candidate.cid.toString(),
              protectedUntil: t.lease.protectedUntil,
            };
          } finally {
            markFinished(signal.aborted);
          }
        });
      const controller = new AbortController();
      const pending = t.client.uploadCar(car, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]),
      });
      const rejected = expect(pending).rejects.toThrow();
      let stopped: Promise<void> | undefined;
      try {
        await Promise.race([
          entered,
          rejected.then(() => {
            throw new Error("CAR aborted before reaching the kernel");
          }),
        ]);
        if (termination === "caller abort") controller.abort();
        else if (termination === "release") await t.release();
        else stopped = host.stop();
        await rejected;
        expect(await finished).toBe(true);
        await stopped;
        expect(commits).not.toHaveBeenCalled();
        if (termination !== "caller abort") {
          expect(deletes).toHaveBeenCalledOnce();
          expect(deletes.mock.calls[0]?.[0]).toEqual({
            rootId: created.rootId,
          });
        }
      } finally {
        controller.abort();
        spy.mockRestore();
        deletes.mockRestore();
        commits.mockRestore();
      }
      if (termination === "caller abort") {
        expect(await t.client.content.snapshot()).toEqual(initial);
        await expect(
          t.client.content.probe({ cids: [candidate.cid.toString()] }),
        ).rejects.toMatchObject({ code: "temporaryRoot.forbidden" });
        await t.release();
      } else {
        if (termination === "host stop") await host.start();
        const gone = { code: "temporaryRoot.gone", httpStatus: 410 };
        await expect(t.client.content.snapshot()).rejects.toMatchObject(gone);
        await expect(
          t.client.content.probe({ cids: [candidate.cid.toString()] }),
        ).rejects.toMatchObject(gone);
        await expect(
          host.getKernelClient().root.inspect({ rootId: created.rootId }),
        ).rejects.toMatchObject({ code: "root.notFound" });
      }
      expect((await connect().content.snapshot()).headCid).toBe(main.headCid);
    }),
);

it(
  "matches the real kernel just below, at and above the flat encoding threshold",
  { tags: ["release-e2e"], timeout: 90_000 },
  () =>
    fixture(async (_host, connect) => {
      const wb = connect();
      const { cid } = await wb.uploadFile(Buffer.from("foo"));
      const data = new UnixFS({ type: "directory" }).marshal();
      const names = Array.from(
        { length: 950 },
        (_, i) => `${i.toString().padStart(4, "0")}-${"x".repeat(220)}`,
      );
      const flatSize = () =>
        dagPb.encode({
          Data: data,
          Links: names.map((Name) => ({
            Hash: CID.parse(cid),
            Name,
            Tsize: 3,
          })),
        }).length;
      const threshold = 256 * 1024;
      let spare = threshold - 1 - flatSize();
      // Changing these name lengths leaves both protobuf length varint widths stable.
      for (let i = 0; spare > 0 && i < names.length - 1; i++) {
        const extra = Math.min(20, spare);
        names[i] += "x".repeat(extra);
        spare -= extra;
      }
      expect(flatSize()).toBe(threshold - 1);
      await wb.content.commit(
        changeSet(names.map((name) => bind(`/wide/${name}`, cid))),
      );
      const base = await entry(wb, "/wide");
      const t = await wb.createTemporaryRoot({ cid: base });
      expect(await entry(t.client, `/${names.at(-1)!}`)).toBe(cid);
      for (const difference of [-1, 0, 1]) {
        if (difference >= 0) {
          const previousName = names.pop()!;
          const name = `${previousName}x`;
          names.push(name);
          const changes: Change[] = [
            {
              kind: "remove",
              path: `/${previousName}`,
              expect: { kind: "equal", cid },
            },
            bind(`/${name}`, cid, null),
          ];
          await t.client.content.commit(changeSet(changes));
          await wb.content.commit(
            changeSet(
              changes.map((change) => ({
                ...change,
                path: `/wide${change.path}`,
              })),
            ),
          );
        }
        expect(flatSize()).toBe(threshold + difference);
        const main = await entry(wb, "/wide");
        expect((await t.client.content.snapshot()).headCid).toBe(main);
        const root = await (
          await exportCar(t.client, "/")
        ).get(CID.parse(main));
        if (!root) throw new Error("Missing threshold fixture root");
        const unixfs = dagPb.decode(root.bytes).Data;
        expect(unixfs && UnixFS.unmarshal(unixfs).type).toBe(
          difference > 0 ? "hamt-sharded-directory" : "directory",
        );
        if (difference <= 0)
          expect(root.bytes.length).toBe(threshold + difference);
      }
      await t.release();
    }),
);

it.each(["shared", "private"] as const)(
  "matches the %s kernel across native HAMT collisions and shard-to-flat conversion",
  {
    tags: ["release-e2e"],
    timeout: 90_000,
  },
  (space) =>
    fixture(async (host, connect) => {
      const workbench = connect();
      const wb =
        space === "shared" ? workbench : workbench.localContent?.private;
      if (!wb) throw new Error("Missing local private content");
      const old = await wb.content.snapshot();
      const { cid } = await wb.uploadFile(Buffer.from("foo"));
      const { headCid } = await wb.content.commit({
        expectedHead: old.headCid,
        changes: Array.from({ length: 950 }, (_, i) => ({
          kind: "bind" as const,
          path: `/wide/${i.toString().padStart(4, "0")}-${"x".repeat(240)}`,
          cid,
          expect: { kind: "absent" as const },
        })),
      });
      const car = await wb.downloadCar({
        target: { root: headCid, path: "/wide" },
      });
      const reader = await CarReader.fromBytes(await buffer(car.stream));
      const [root] = await reader.getRoots();
      if (!root) throw new Error("Missing root");
      const block = await reader.get(root);
      if (!block) throw new Error("Missing root block");
      const node = dagPb.decode(block.bytes);
      expect(node.Data && UnixFS.unmarshal(node.Data).type).toBe(
        "hamt-sharded-directory",
      );
      const bucket = node.Links.find(({ Name }) => Name?.length === 2);
      if (!bucket) throw new Error("Missing collision bucket");
      const bucketExport = await wb.downloadCar({
        target: { root: bucket.Hash.toString(), path: "/" },
      });
      const exported = await CarReader.fromBytes(
        await buffer(bucketExport.stream),
      );
      expect((await exported.getRoots()).map(String)).toEqual([
        bucket.Hash.toString(),
      ]);
      const base = root.toString();
      const kernel =
        space === "shared"
          ? host.getKernelClient()
          : await privatePort(host, () => wb.content.snapshot());
      const { create, receipts } = observeCreations(kernel);
      const temporary = await wb.createTemporaryRoot({ cid: base });
      const created = await receipts[0];
      create.mockRestore();
      if (!created) throw new Error("Missing native HAMT lease root");
      const observedCommit: RootClient["content"]["commit"] = async (input) => {
        const commit = vi.spyOn(kernel.content, "commit");
        const others = [
          vi.spyOn(kernel, "downloadCar"),
          vi.spyOn(kernel, "uploadCar"),
          vi.spyOn(kernel.content, "probe"),
        ];
        try {
          const receipt = await temporary.client.content.commit(input);
          expect(commit).toHaveBeenCalledOnce();
          expect(commit.mock.calls[0]?.[0]).toEqual({
            ...input,
            rootId: created.rootId,
          });
          for (const spy of others) expect(spy).not.toHaveBeenCalled();
          return receipt;
        } finally {
          commit.mockRestore();
          for (const spy of others) spy.mockRestore();
        }
      };
      const sibling = await wb.createTemporaryRoot({ cid: base });
      const forbidden = { code: "temporaryRoot.forbidden", httpStatus: 403 };
      const shard = node.Links.filter(({ Name }) => Name?.length === 2);
      let nestedPair: { parent: CID; child: CID } | undefined;
      for (const { Hash: parent } of shard) {
        const parentBlock = await reader.get(parent);
        if (!parentBlock) throw new Error("Missing collision block");
        const child = dagPb
          .decode(parentBlock.bytes)
          .Links.find(({ Name }) => Name?.length === 2)?.Hash;
        if (child) {
          nestedPair = { parent, child };
          break;
        }
      }
      if (!nestedPair) throw new Error("Missing second-level collision");
      const { parent, child } = nestedPair;
      const readCid = (client: RootClient, cid: CID | string) =>
        exportCar(client, "/", cid.toString());
      expect(await entry(temporary.client, "/", base)).toBe(base);
      await temporary.client.content.list({
        target: target("/", base),
        after: null,
        limit: 1,
      });
      await expect(readCid(temporary.client, parent)).rejects.toMatchObject(
        forbidden,
      );
      const rootDownload = await temporary.client.downloadCar({
        target: target("/", base),
      });
      const records = await CarBlockIterator.fromIterable(rootDownload.stream);
      expect(await records.getRoots()).toEqual([root]);
      const received = new Map<string, Uint8Array>();
      for await (const record of records)
        received.set(record.cid.toString(), record.bytes);
      expect(received.get(base)).toEqual(new Uint8Array(block.bytes));
      for (const shardCid of [parent, child]) {
        const expected = await reader.get(shardCid);
        if (!expected) throw new Error("Missing shard in the reference CAR");
        expect(received.get(shardCid.toString())).toEqual(
          new Uint8Array(expected.bytes),
        );
      }
      expect(rootDownload.stream.readableEnded).toBe(true);
      await expect(readCid(temporary.client, child)).rejects.toMatchObject(
        forbidden,
      );
      await expect(readCid(temporary.client, parent)).rejects.toMatchObject(
        forbidden,
      );
      await expect(readCid(sibling.client, parent)).rejects.toMatchObject(
        forbidden,
      );
      await exportCar(sibling.client, "/", base);
      await expect(readCid(sibling.client, cid)).rejects.toMatchObject(
        forbidden,
      );
      await expect(
        exportCar(temporary.client, "/not-root", parent.toString()),
      ).rejects.toMatchObject(forbidden);
      await expect(
        entry(temporary.client, "/", parent.toString()),
      ).rejects.toMatchObject(forbidden);
      const outside = await wb.uploadFile(Buffer.from("external to /wide"));
      for (const unauthorized of [headCid, outside.cid]) {
        await expect(
          readCid(temporary.client, unauthorized),
        ).rejects.toMatchObject(forbidden);
      }
      const next = await temporary.client.uploadFile(
        Buffer.from("replacement"),
      );
      const change = {
        kind: "bind" as const,
        path: `/0332-${"x".repeat(240)}`,
        cid: next.cid,
        expect: { kind: "equal" as const, cid },
      };
      const result = await observedCommit({
        expectedHead: base,
        changes: [change],
      });
      expect(await sibling.client.content.snapshot()).toMatchObject({
        headCid: base,
      });
      const peer = await edit(sibling.client, "peer only", "/peer");
      await expect(
        readCid(temporary.client, peer.result.headCid),
      ).rejects.toMatchObject(forbidden);
      expect(await wb.content.snapshot()).toMatchObject({ headCid });
      await wb.content.commit({
        expectedHead: headCid,
        changes: [{ ...change, path: `/wide${change.path}` }],
      });
      const oracle = await wb.content.inspect({
        target: { root: null, path: "/wide" },
      });
      expect(result.headCid).toBe(oracle.cid);
      const after = await exportCar(temporary.client, "/");
      const afterBlock = await after.get(CID.parse(result.headCid));
      if (!afterBlock) throw new Error("Missing changed HAMT root");
      const stable = (links: dagPb.PBLink[]) =>
        links
          .filter(({ Name }) => Name !== bucket.Name)
          .map(({ Hash, Name }) => [Name, String(Hash)]);
      expect(stable(dagPb.decode(afterBlock.bytes).Links)).toEqual(
        stable(node.Links),
      );
      const deletions: Change[] = Array.from({ length: 100 }, (_, i) => ({
        kind: "remove",
        path: `/${i.toString().padStart(4, "0")}-${"x".repeat(240)}`,
        expect: { kind: "equal", cid },
      }));
      expect(await entry(temporary.client, deletions[0]!.path)).toBe(cid);
      const shrunk = await observedCommit(changeSet(deletions, result.headCid));
      await wb.content.commit(
        changeSet(
          deletions.map((change) => ({
            ...change,
            path: `/wide${change.path}`,
          })),
        ),
      );
      expect(shrunk.headCid).toBe(await entry(wb, "/wide"));
      const shrunkCar = await exportCar(temporary.client, "/");
      const shrunkBlock = await shrunkCar.get(CID.parse(shrunk.headCid));
      const shrunkData = shrunkBlock && dagPb.decode(shrunkBlock.bytes).Data;
      expect(shrunkData && UnixFS.unmarshal(shrunkData).type).toBe("directory");
      const restore = deletions.map(({ path }) => bind(path, cid, null));
      const unsharded = await observedCommit(
        changeSet(restore, shrunk.headCid),
      );
      await wb.content.commit(
        changeSet(
          restore.map((change) => ({ ...change, path: `/wide${change.path}` })),
        ),
      );
      expect(unsharded.headCid).toBe(result.headCid);
      expect(unsharded.headCid).toBe(await entry(wb, "/wide"));
      await temporary.release();
      await temporary.release();
      await expect(readCid(temporary.client, parent)).rejects.toMatchObject({
        code: "temporaryRoot.gone",
        httpStatus: 410,
      });
      await expect(temporary.client.content.snapshot()).rejects.toMatchObject({
        code: "temporaryRoot.gone",
      });
      await sibling.release();
    }),
);

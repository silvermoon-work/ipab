import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    expect((await host.start()).kernel?.implementation.version).toBe(
      "0.4.0-rc.1",
    );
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

function firstCarRecord(bytes: Buffer) {
  let end = 0;
  const record = () => {
    let length = 0;
    for (let shift = 0; shift <= 21 && end < bytes.length; shift += 7) {
      const byte = bytes[end++]!;
      length += (byte & 127) * 2 ** shift;
      if (byte < 128) {
        end += length;
        if (end <= bytes.length) return length;
        break;
      }
    }
    throw new Error("Missing complete CAR frame");
  };
  record();
  const bufferBytes = record();
  return { consumedBytes: end, bufferBytes };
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
      const draft = await ipc.requestJson<{ handle: string }>(
        "POST",
        `${prefix}/temporary-roots/create`,
        { cid: null },
      );
      expect(draft).not.toHaveProperty("rootId");
      const typedDraft = await official.createTemporaryRoot!({ cid: null });
      try {
        const { headCid } = await typedDraft.client.content.snapshot();
        await expect(entry(typedDraft.client, "/")).resolves.toBe(headCid);
        const { result, data } = await edit(typedDraft.client, space, "/file");
        await official.content.commit(
          changeSet([bind("/published", result.headCid, null)]),
        );
        await expect(entry(official, "/published/file")).resolves.toBe(data.cid);
      } finally {
        await typedDraft.release();
      }
    }),
);

it(
  "keeps temporary roots on shared storage when private content is available",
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
      ).rejects.toMatchObject({ code: "PRIVATE_SCOPE_OVERRIDE" });

      const temporary = await wb.createTemporaryRoot({ cid: initial.headCid });
      try {
        await expect(
          wb.content.probe({ cids: [data.cid] }),
        ).resolves.toMatchObject({ states: ["missing"] });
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
        expect(await wb.content.snapshot()).toEqual(initial);
      } finally {
        await temporary.release();
      }
    }),
);

it(
  "publishes private temporary roots by CAS without exposing them to the shared kernel",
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
        await expect(wb.createTemporaryRoot({ cid: a })).rejects.toMatchObject({
          code: "content.incomplete",
        });
        await expect(
          local.createTemporaryRoot({ cid: sharedCid }),
        ).rejects.toMatchObject({ code: "content.incomplete" });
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
            ["derive", { cid }],
            ["renew", {}],
            ["release", {}],
          ] as const) {
            await expect(
              scoped.requestJson("POST", `${route}/${operation}`, body),
            ).rejects.toMatchObject(forbidden);
          }
        }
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
        expect(
          Date.parse(renewed.protectedUntil) - Date.parse(renewed.expiresAt),
        ).toBeGreaterThanOrEqual(30_000);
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
        }
        await fresh.release();
        await shared.release();
        expect(await wb.content.snapshot()).toEqual(sharedBefore);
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
      expect(await wb.content.snapshot()).toEqual(initial);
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
  "renews the protected set, fences expired handles and recovers only by probing the saved CID",
  {
    tags: ["release-e2e"],
    timeout: 90_000,
  },
  () =>
    fixture(async (host, connect) => {
      const wb = connect();
      const { headCid: base } = await wb.content.snapshot();
      const t = await wb.createTemporaryRoot({ cid: base, ttlMs: 2000 });
      const { cid: file } = await t.client.uploadFile(
        Buffer.from("lease candidate"),
      );
      const candidate = await t.client.content.commit(
        changeSet([bind("/candidate", file, null)]),
      );
      const original = t.lease;
      const kernelContent = host.getKernelClient().content;
      const realProbe = kernelContent.probe.bind(kernelContent);
      const probes = vi.spyOn(kernelContent, "probe");
      for (const ttl of [5000, 7000]) {
        const lease = await t.renew(ttl);
        expect(Date.parse(lease.expiresAt)).toBeGreaterThan(
          Date.parse(original.expiresAt),
        );
        expect(
          Date.parse(lease.protectedUntil) - Date.parse(lease.expiresAt),
        ).toBeGreaterThanOrEqual(30_000);
        expect(probes.mock.lastCall?.[0].cids).toEqual([
          base,
          file,
          candidate.headCid,
        ]);
      }
      const before = t.lease;
      probes.mockResolvedValueOnce({
        states: ["complete", "complete", "partial"],
        protectedUntil: before.protectedUntil,
      });
      await expect(t.renew(9000)).rejects.toMatchObject({
        code: "content.incomplete",
      });
      expect(t.lease).toBe(before);
      probes.mockResolvedValueOnce({
        states: ["complete", "complete", "complete"],
        protectedUntil: before.expiresAt,
      });
      await expect(t.renew(9000)).rejects.toMatchObject({
        code: "temporaryRoot.protectionUnavailable",
      });
      expect(t.lease).toBe(before);
      probes.mockResolvedValueOnce({
        states: ["missing"],
        protectedUntil: before.protectedUntil,
      });
      await expect(
        t.client.content.commit(changeSet([bind("/bad", file)])),
      ).rejects.toMatchObject({ code: "content.incomplete" });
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
      probes.mockResolvedValueOnce({
        states: ["complete"],
        protectedUntil: new Date().toISOString(),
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
      probes.mockImplementationOnce(async (input, options) => {
        entered();
        await finish;
        return realProbe(input, options);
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
            throw new Error("Write did not reach probe");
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
        const downloadCar = kernel.downloadCar.bind(kernel);
        const reads = new Map<string, Buffer[]>();
        const timeline: unknown[] = [];
        const constructed: unknown[] = [];
        const observeRead = (event: unknown) => timeline.push(event);
        const observeBuild = (event: unknown) => constructed.push(event);
        const readChannel = channel("ipab.temporary-root.car");
        const buildChannel = channel("ipab.temporary-root.directory");
        const getCar = vi
          .spyOn(kernel, "downloadCar")
          .mockImplementation(async (request) => {
            expect(request.target.path).toBe("/");
            const output = await downloadCar(request);
            const cid = request.target.cid;
            if (cid === undefined) throw new Error("Expected fixed CID read");
            const received: Buffer[] = [];
            expect(reads.has(cid)).toBe(false);
            reads.set(cid, received);
            const read = output.stream.read.bind(output.stream);
            vi.spyOn(output.stream, "read").mockImplementation((size) => {
              const chunk: unknown = read(size);
              if (chunk instanceof Uint8Array) {
                received.push(Buffer.from(chunk));
                timeline.push({ phase: "receive", cid });
              }
              return chunk;
            });
            const destroy = output.stream.destroy.bind(output.stream);
            vi.spyOn(output.stream, "destroy").mockImplementation((error) => {
              if (!output.stream.destroyed)
                timeline.push({
                  phase: "destroy",
                  cid,
                  eof: output.stream.readableEnded,
                });
              return destroy(error);
            });
            return output;
          });
        const upload = kernel.uploadCar.bind(kernel);
        const transmitted: string[] = [];
        const trace = vi
          .spyOn(kernel, "uploadCar")
          .mockImplementation(async (source, opts) => {
            if (!(source instanceof Readable))
              throw new Error("Expected sparse CAR stream");
            const bytes = await buffer(source);
            const car = await CarReader.fromBytes(bytes);
            for await (const { cid } of car.blocks())
              transmitted.push(cid.toString());
            return upload(Readable.from([bytes]), opts);
          });
        readChannel.subscribe(observeRead);
        buildChannel.subscribe(observeBuild);
        const first = await edit(t.client, "one", "/nested/note").finally(
          () => {
            readChannel.unsubscribe(observeRead);
            buildChannel.unsubscribe(observeBuild);
            getCar.mockRestore();
            trace.mockRestore();
          },
        );
        const newBranch = await entry(t.client, "/nested");
        const expected = [first.result.headCid, newBranch].sort();
        expect([...transmitted].sort()).toEqual(expected);
        expect(constructed).toHaveLength(expected.length);
        expect(constructed).toEqual(
          expect.arrayContaining(expected.map((cid) => ({ cid }))),
        );
        expect([...reads.keys()].sort()).toEqual(
          [base, branch.cid.toString(), first.data.cid].sort(),
        );
        expect(reads.size).toBe(3);
        const boundaries = [];
        for (const [cid, chunks] of reads) {
          const bytes = Buffer.concat(chunks);
          const { consumedBytes, bufferBytes } = firstCarRecord(bytes);
          const events = timeline.filter(
            (event) =>
              event &&
              typeof event === "object" &&
              "cid" in event &&
              event.cid === cid,
          );
          expect(events).toEqual([
            ...chunks.map(() => ({ phase: "receive", cid })),
            { phase: "parsed", cid, consumedBytes },
            { phase: "destroy", cid, eof: false },
            { phase: "cancelled", cid },
            { phase: "cached", cid, bufferBytes },
          ]);
          boundaries.push({
            cid,
            received: bytes.length,
            consumedBytes,
            bufferBytes,
          });
        }
        console.log("L1 delta trace", { boundaries, constructed, transmitted });
        const second = await edit(t.client, "two", "/nested/note");
        expect(second.result.previousHead).toBe(first.result.headCid);
        const candidate = second.result.headCid;
        expect(await wb.content.snapshot()).toEqual({
          headCid: initial.headCid,
          cursor: initial.cursor,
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
        expect(await t.client.content.snapshot()).toEqual(parent);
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
          cursor: second.result.cursor,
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
        await t.release();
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
        await race.release();
      } finally {
        eventStream.cancel();
        await nextEvent.catch(() => undefined);
      }
    }),
);

it(
  "keeps both roots unchanged when the sparse CAR upload is cancelled",
  { tags: ["release-e2e"], timeout: 30_000 },
  () =>
    fixture(async (host, connect) => {
      const wb = connect();
      const main = await wb.content.snapshot();
      const t = await wb.createTemporaryRoot({ cid: main.headCid });
      const initial = await t.client.content.snapshot();
      const { cid } = await t.client.uploadFile(
        Buffer.from("aborted candidate"),
      );
      const kernel = host.getKernelClient();
      const upload = kernel.uploadCar.bind(kernel);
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
            throw new Error("Missing sparse CAR stream or signal");
          const signal = opts.signal;
          const paused = Readable.from(
            (async function* () {
              for await (const chunk of source as AsyncIterable<unknown>) {
                yield chunk;
                markEntered();
                if (!signal.aborted) await once(signal, "abort");
                signal.throwIfAborted();
              }
            })(),
          );
          try {
            return await upload(paused, opts);
          } finally {
            markFinished(signal.aborted);
          }
        });
      const controller = new AbortController();
      const changes = [bind("/left/deep/item", cid), bind("/right", cid)];
      const pending = t.client.content.commit(
        changeSet(changes, initial.headCid),
        {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(8000),
          ]),
        },
      );
      const rejected = expect(pending).rejects.toThrow();
      try {
        await Promise.race([
          entered,
          rejected.then(() => {
            throw new Error("Commit aborted before upload");
          }),
        ]);
        controller.abort();
        await rejected;
        expect(await finished).toBe(true);
      } finally {
        controller.abort();
        spy.mockRestore();
      }
      await t.client.content.commit(
        changeSet(
          [{ kind: "remove", path: "/absent", expect: { kind: "absent" } }],
          initial.headCid,
        ),
      );
      expect(await t.client.content.snapshot()).toEqual(initial);
      expect(await wb.content.snapshot()).toEqual(main);
      for (const client of [t.client, wb])
        for (const path of ["/left", "/right"])
          await expect(entry(client, path)).rejects.toMatchObject({
            code: "content.notFound",
          });
      await t.release();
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
    fixture(async (_host, connect) => {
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
      const temporary = await wb.createTemporaryRoot({ cid: base });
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
      const assertShard = async (cid: CID) => {
        const actual = await readCid(temporary.client, cid);
        const oracle = await readCid(wb, cid);
        expect(await actual.getRoots()).toEqual([cid]);
        const expected = await oracle.get(cid);
        expect(await actual.get(cid)).toEqual(expected);
        const data = expected && dagPb.decode(expected.bytes).Data;
        expect(data && UnixFS.unmarshal(data).type).toBe(
          "hamt-sharded-directory",
        );
        const records = actual.blocks();
        expect(await records.next()).toEqual({ done: false, value: expected });
        expect((await records.next()).done).toBe(true);
      };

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
      try {
        const records = await CarBlockIterator.fromIterable(
          rootDownload.stream,
        );
        expect(await records.getRoots()).toEqual([root]);
        const first = records[Symbol.asyncIterator]();
        try {
          const record = await first.next();
          if (record.done) throw new Error("Missing temporary CAR root block");
          expect(record.value.cid).toEqual(root);
          expect(Buffer.from(record.value.bytes).equals(block.bytes)).toBe(
            true,
          );
        } finally {
          await first.return?.();
        }
      } finally {
        rootDownload.stream.destroy();
      }
      await expect(readCid(temporary.client, child)).rejects.toMatchObject(
        forbidden,
      );
      await assertShard(parent);
      await assertShard(child);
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
      const result = await temporary.client.content.commit({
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
      const shrunk = await temporary.client.content.commit(
        changeSet(deletions, result.headCid),
      );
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
      const unsharded = await temporary.client.content.commit(
        changeSet(restore, shrunk.headCid),
      );
      expect(unsharded.headCid).toBe(result.headCid);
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

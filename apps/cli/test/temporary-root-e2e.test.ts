import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { L1Host } from "@ipab/host";
import {
  createL1WorkbenchClient,
  L1IpcClient,
  type RootClient,
  type Change,
} from "@ipab/host-client";
import { CarReader, CarWriter } from "@ipld/car";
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
  const stateDir = await mkdtemp(join(tmpdir(), "ipab-temporary-root-"));
  const host = new L1Host({
    stateDir,
    initTrust: true,
    verifyDirectory: false,
    maintenanceIntervalMs: 0,
  });
  try {
    expect((await host.start()).kernel?.implementation.version).toBe(
      "0.3.1-rc.1",
    );
    await fn(host, () =>
      createL1WorkbenchClient(
        new L1IpcClient({ endpoint: host.getEndpoint() }),
      ),
    );
  } finally {
    await host.stop();
    await rm(stateDir, { recursive: true, force: true });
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
      await host.stop();
      await host.start();
      const restarted = connect();
      await expect(t.client.content.snapshot()).rejects.toMatchObject({
        code: "temporaryRoot.gone",
      });
      const recovery = await restarted.content.probe({
        cids: [candidate.headCid],
      });
      expect(recovery.states).toEqual(["complete"]);
      expect(Date.parse(recovery.protectedUntil)).toBeGreaterThan(Date.now());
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
        ).rejects.toMatchObject({ code: "content.incomplete" });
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
        const reads: {
          cid: string | null;
          received: number;
          cancelled: boolean;
        }[] = [];
        const getCar = vi
          .spyOn(kernel, "downloadCar")
          .mockImplementation(async (request) => {
            const output = await downloadCar(request);
            const record = {
              cid: request.target.root,
              received: 0,
              cancelled: false,
            };
            reads.push(record);
            const read = output.stream.read.bind(output.stream);
            vi.spyOn(output.stream, "read").mockImplementation((size) => {
              const chunk: unknown = read(size);
              if (chunk instanceof Uint8Array)
                record.received += chunk.byteLength;
              return chunk;
            });
            const destroy = output.stream.destroy.bind(output.stream);
            vi.spyOn(output.stream, "destroy").mockImplementation((error) => {
              record.cancelled = true;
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
        const edit = async (client: RootClient, text: string, path: string) => {
          const { headCid } = await client.content.snapshot();
          const data = await client.uploadFile(Buffer.from(text));
          const result = await client.content.commit(
            changeSet([bind(path, data.cid)], headCid),
          );
          return { result, data };
        };
        const first = await edit(t.client, "one", "/nested/note");
        const newBranch = await entry(t.client, "/nested");
        expect(new Set(transmitted)).toEqual(
          new Set([first.result.headCid, newBranch]),
        );
        expect(transmitted).toHaveLength(2);
        expect(
          getCar.mock.calls.map(([request]) => request.target.root).sort(),
        ).toEqual([base, branch.cid.toString(), first.data.cid].sort());
        expect(reads.every((read) => read.received > 0 && read.cancelled)).toBe(
          true,
        );
        console.log("L1 delta trace", {
          reads,
          transmitted,
          first: first.result.headCid,
          newBranch,
        });
        getCar.mockRestore();
        trace.mockRestore();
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
  "matches the real kernel across native HAMT collisions and shard-to-flat conversion",
  {
    tags: ["release-e2e"],
    timeout: 90_000,
  },
  async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "ipab-temporary-root-"));
    const host = new L1Host({
      stateDir,
      initTrust: true,
      verifyDirectory: false,
      maintenanceIntervalMs: 0,
    });
    try {
      expect((await host.start()).kernel?.implementation.version).toBe(
        "0.3.1-rc.1",
      );
      const wb = createL1WorkbenchClient(
        new L1IpcClient({ endpoint: host.getEndpoint() }),
      );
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
      await expect(temporary.client.content.snapshot()).rejects.toMatchObject({
        code: "temporaryRoot.gone",
      });
      await sibling.release();
    } finally {
      await host.stop();
      await rm(stateDir, { recursive: true, force: true });
    }
  },
);

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { HostCallContext } from "@ipab/host-client";
import {
  KernelApiError,
  KernelClient,
  type ContentCommitResponse,
  type Receipt,
  type RootSnapshot,
} from "@ipab/kernel-client";
import { CarWriter } from "@ipld/car";
import { CID } from "multiformats/cid";
import { create as createDigest } from "multiformats/hashes/digest";
import { expect, it, vi } from "vitest";
import { createL1ContentApi } from "../src/l1-host-api.js";
import { TemporaryRoots } from "../src/temporary-roots.js";

const headCid = "bafkreif2pall7dybz7vecqka3zo24irdwabwdi4wc55jznaq75q7eaavvu";
const local = {
  source: "local",
  signal: new AbortController().signal,
} as const;
const snapshot = (
  rootId: string = randomUUID(),
  ms = 10_000,
): RootSnapshot => ({
  rootId,
  headCid,
  cursor: "test:1",
  expiresAt: new Date(Date.now() + ms).toISOString(),
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const kernelError = (code: "root.notFound" | "root.busy", httpStatus: number) =>
  new KernelApiError({
    code,
    httpStatus,
    message: "test kernel error",
    detail: null,
  });

function fixture() {
  const kernel = new KernelClient({ stateDir: tmpdir() });
  const creates = vi
    .spyOn(kernel.root, "create")
    .mockImplementation(() => Promise.resolve(snapshot()));
  const deletes = vi.spyOn(kernel.root, "delete").mockResolvedValue({});
  const inspects = vi
    .spyOn(kernel.root, "inspect")
    .mockImplementation(({ rootId }) => Promise.resolve(snapshot(rootId)));
  const content = createL1ContentApi(
    () => kernel,
    () => false,
  );
  return {
    roots: new TemporaryRoots(content),
    content,
    kernel,
    creates,
    deletes,
    inspects,
  };
}

function twoSpaces() {
  const shared = fixture();
  const privateSpace = fixture();
  return {
    shared,
    private: privateSpace,
    roots: new TemporaryRoots(shared.content, privateSpace.content),
  };
}

function testCid(index: number) {
  const digest = Buffer.alloc(32);
  digest.writeUInt32BE(index);
  return CID.createV1(0x55, createDigest(0x12, digest)).toString();
}

it(
  "reserves the last CID grant before concurrent mutations, independently in both spaces",
  { tags: ["mock"] },
  async () => {
    const { roots, shared, private: privateSpace } = twoSpaces();
    let rejectCommit!: (error: KernelApiError) => void;
    const held = new Promise<ContentCommitResponse>((_resolve, reject) => {
      rejectCommit = reject;
    });
    const entered = deferred<void>();
    const request = { expectedHead: headCid, changes: [] };
    const limit = { code: "temporaryRoot.limit", httpStatus: 429 };
    try {
      const clients = await Promise.all(
        (["shared", "private"] as const).map(async (space) => {
          const port = space === "shared" ? shared : privateSpace;
          const { handle } = await roots.create(space, null, 30_000, local);
          const io = roots.content(space, handle, local);
          const list = vi.spyOn(port.kernel.content, "list");
          let after: string | null = null;
          for (let start = 0; start < 65_534; start += 1024) {
            const entries = Array.from(
              { length: Math.min(1024, 65_534 - start) },
              (_, offset) => ({
                name: (start + offset).toString().padStart(5, "0"),
                cid: testCid(start + offset),
                kind: "file" as const,
              }),
            );
            const end = entries.at(-1)!.name;
            list.mockResolvedValueOnce({
              rootCid: headCid,
              cid: headCid,
              entries,
              next: end,
            });
            ({ next: after } = await io.list(
              { target: { root: null, path: "/" }, after, limit: 1024 },
              local,
            ));
          }
          const upload = vi.spyOn(port.kernel, "uploadFile").mockResolvedValue({
            cid: testCid(65_534),
            protectedUntil: new Date(Date.now() + 30_000).toISOString(),
          });
          return { io, upload };
        }),
      );
      const [left, right] = clients;
      if (!left || !right) throw new Error("Missing quota fixtures");
      const commits = vi
        .spyOn(shared.kernel.content, "commit")
        .mockImplementationOnce(() => {
          entered.resolve();
          return held;
        });
      const pending = left.io.commit(request, local);
      const failed = expect(pending).rejects.toMatchObject({
        code: "content.headConflict",
      });
      await entered.promise;
      await expect(
        left.io.putFile(Readable.from(["over quota"]), local),
      ).rejects.toMatchObject(limit);
      await expect(left.io.commit(request, local)).rejects.toMatchObject(limit);
      expect(left.upload).not.toHaveBeenCalled();
      expect(commits).toHaveBeenCalledOnce();
      await expect(
        right.io.putFile(Readable.from(["private slot"]), local),
      ).resolves.toHaveProperty("cid", testCid(65_534));
      await expect(
        right.io.putFile(Readable.from(["private full"]), local),
      ).rejects.toMatchObject(limit);
      expect(right.upload).toHaveBeenCalledOnce();
      rejectCommit(
        new KernelApiError({
          code: "content.headConflict",
          httpStatus: 409,
          message: "test stale head",
          detail: { kind: "head", actual: headCid },
        }),
      );
      await failed;
      await expect(
        left.io.putFile(Readable.from(["reclaimed slot"]), local),
      ).resolves.toHaveProperty("cid", testCid(65_534));
      await expect(left.io.commit(request, local)).rejects.toMatchObject(limit);
      expect(left.upload).toHaveBeenCalledOnce();
      expect(commits).toHaveBeenCalledOnce();
    } finally {
      await roots.close();
    }
  },
);

it(
  "limits in-flight CAR uploads to four per space before consuming excess input",
  { tags: ["mock"] },
  async () => {
    const { roots, shared, private: privateSpace } = twoSpaces();
    const slots = deferred<void>();
    const controllers = [new AbortController(), new AbortController()];
    const inflight: Promise<unknown>[] = [];
    const handles = new Map<string, string>();
    const uploads = [];
    const { writer, out } = CarWriter.create([CID.parse(headCid)]);
    const [car] = await Promise.all([
      buffer(Readable.from(out)),
      writer.close(),
    ]);
    try {
      for (const [index, space] of (["shared", "private"] as const).entries()) {
        const controller = controllers[index]!;
        const port = space === "shared" ? shared : privateSpace;
        const started = deferred<void>();
        const { handle } = await roots.create(space, null, 30_000, local);
        handles.set(space, handle);
        const call = { ...local, signal: controller.signal };
        const io = roots.content(space, handle, call);
        let running = 0;
        const upload = vi
          .spyOn(port.kernel, "uploadCar")
          .mockImplementation(async (source, options): Promise<Receipt> => {
            if (!(source instanceof Readable))
              throw new Error("Missing CAR stream");
            if (++running <= 4) {
              if (running === 4) started.resolve();
              await slots.promise;
              options?.signal?.throwIfAborted();
              throw kernelError("root.busy", 429);
            }
            expect(await buffer(source)).toEqual(car);
            return {
              cid: headCid,
              protectedUntil: new Date(Date.now() + 30_000).toISOString(),
            };
          });
        for (let i = 0; i < 4; i++) {
          const pending = io.putCar(Readable.from([car]), call);
          inflight.push(
            expect(pending).rejects.toMatchObject(
              space === "shared"
                ? { code: "temporaryRoot.limit" }
                : { name: "AbortError" },
            ),
          );
          uploads.push(upload);
        }
        await started.promise;
        const unread = vi.fn();
        const source = (async function* () {
          unread();
          yield await Promise.resolve(car);
        })();
        await expect(io.putCar(source, call)).rejects.toMatchObject({
          code: "temporaryRoot.limit",
          httpStatus: 429,
        });
        expect(unread).not.toHaveBeenCalled();
        expect(upload).toHaveBeenCalledTimes(4);
        expect(port.inspects).toHaveBeenCalledTimes(4);
        if (space === "shared") continue;
        controller.abort();
      }
      slots.resolve();
      await Promise.all(inflight);
      for (const [index, space] of (["shared", "private"] as const).entries()) {
        const handle = handles.get(space);
        if (!handle) throw new Error("Missing CAR quota lease");
        const io = roots.content(space, handle, local);
        const reclaimed = await Promise.all(
          Array.from({ length: 4 }, () =>
            io.putCar(Readable.from([car]), local),
          ),
        );
        expect(reclaimed.map(({ cid }) => cid)).toEqual(Array(4).fill(headCid));
        expect(uploads[index]).toHaveBeenCalledTimes(8);
      }
    } finally {
      slots.resolve();
      await Promise.allSettled(inflight);
      await roots.close();
    }
  },
);

it(
  "compensates only a unique finite wrong-HEAD root and preserves incomplete baseline errors",
  { tags: ["mock"] },
  async () => {
    const { roots, creates, deletes, inspects } = fixture();
    const existing = snapshot();
    creates.mockResolvedValueOnce(existing);
    const { handle } = await roots.create("shared", null, 30_000, local);
    const wrong = snapshot();
    const baseline = testCid(1);
    creates.mockResolvedValueOnce(wrong);
    try {
      await expect(
        roots.create("shared", baseline, 30_000, local),
      ).rejects.toMatchObject({
        code: "BAD_GATEWAY",
        statusCode: 502,
      });
      expect(deletes.mock.calls.map(([request]) => request)).toEqual([
        { rootId: wrong.rootId },
      ]);
      const missing = { kind: "missing", cids: [testCid(2)] } as const;
      creates.mockRejectedValueOnce(
        new KernelApiError({
          code: "content.incomplete",
          httpStatus: 409,
          message: "baseline exists but its descendant is missing",
          detail: { ...missing, cids: [...missing.cids] },
        }),
      );
      await expect(
        roots.create("shared", baseline, 30_000, local),
      ).rejects.toMatchObject({
        code: "content.incomplete",
        httpStatus: 409,
        detail: missing,
      });
      expect(
        creates.mock.calls.slice(1).map(([request]) => request.initialCid),
      ).toEqual([baseline, baseline]);
      expect(deletes).toHaveBeenCalledOnce();
      const current = roots.content("shared", handle, local);
      await expect(current.snapshot(local)).resolves.toMatchObject({ headCid });
      expect(inspects.mock.calls.map(([request]) => request.rootId)).toEqual([
        existing.rootId,
      ]);
    } finally {
      await roots.close();
    }
    expect(deletes.mock.calls.map(([request]) => request.rootId)).toEqual([
      wrong.rootId,
      existing.rootId,
    ]);
  },
);

it(
  "fences an owner and space before acquiring another kernel port",
  { tags: ["mock"] },
  async () => {
    const { roots, content, creates, inspects } = fixture();
    const other = new TemporaryRoots(content);
    const remote: HostCallContext = {
      source: "remote",
      principal: {
        deviceId: "remote",
        root: "root",
        generation: 1n,
        epoch: 1n,
      },
      signal: local.signal,
    };
    await expect(
      roots.create("shared", null, undefined, remote),
    ).rejects.toMatchObject({ code: "temporaryRoot.forbidden" });
    const { handle } = await roots.create("shared", null, undefined, local);
    expect(() => other.content("shared", handle, local)).toThrow(
      /temporaryRoot.gone/,
    );
    expect(() => roots.content("private", handle, local)).toThrow(
      /temporaryRoot.forbidden/,
    );
    expect(() => roots.content("shared", handle, remote)).toThrow(
      /temporaryRoot.forbidden/,
    );
    expect(inspects).not.toHaveBeenCalled();
    expect(creates).toHaveBeenCalledOnce();
    expect(creates.mock.calls[0]?.[0]).toEqual({
      initialCid: null,
      ttlMs: 300_000,
    });
    expect(creates.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    await roots.close();
    await other.close();
  },
);

it(
  "reserves the final slot during creation and never deletes an unexpected persistent or duplicate root",
  { tags: ["mock"] },
  async () => {
    const { roots, creates, deletes } = fixture();
    const persistent = { ...snapshot("main"), expiresAt: null };
    creates.mockResolvedValueOnce(persistent);
    await expect(
      roots.create("shared", null, 1000, local),
    ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
    const existing = snapshot();
    creates.mockResolvedValueOnce(existing).mockResolvedValueOnce(existing);
    await roots.create("shared", null, 1000, local);
    await expect(
      roots.create("shared", null, 1000, local),
    ).rejects.toMatchObject({ code: "BAD_GATEWAY" });
    expect(deletes).not.toHaveBeenCalled();
    await Promise.all(
      Array.from({ length: 30 }, () =>
        roots.create("shared", null, 1000, local),
      ),
    );
    const barrier = deferred<RootSnapshot>();
    creates.mockReturnValueOnce(barrier.promise);
    const last = roots.create("shared", null, 1000, local);
    await expect(
      roots.create("shared", null, 1000, local),
    ).rejects.toMatchObject({ code: "temporaryRoot.limit" });
    barrier.resolve(snapshot());
    const { handle } = await last;
    await roots.release("shared", handle, local);
    await expect(
      roots.create("shared", null, 1000, local),
    ).resolves.toHaveProperty("handle");
    await roots.close();
  },
);

it(
  "compensates a late child receipt without reopening a closing parent",
  { tags: ["mock"] },
  async () => {
    const { roots, creates, deletes } = fixture();
    const parent = snapshot();
    const child = snapshot();
    creates.mockResolvedValueOnce(parent);
    const { handle } = await roots.create("shared", null, 1000, local);
    const entered = deferred<void>();
    const ack = deferred<RootSnapshot>();
    creates.mockImplementationOnce(() => {
      entered.resolve();
      return ack.promise;
    });
    const pending = roots.create("shared", headCid, 1000, local, handle);
    const rejected = expect(pending).rejects.toMatchObject({
      code: "temporaryRoot.gone",
    });
    await entered.promise;
    const remove = deferred<Record<string, never>>();
    deletes.mockReturnValueOnce(remove.promise);
    const releases = Promise.all([
      roots.release("shared", handle, local),
      roots.release("shared", handle, local),
    ]);
    expect(() => roots.content("shared", handle, local)).toThrow(
      /temporaryRoot.gone/,
    );
    remove.resolve({});
    await releases;
    ack.resolve(child);
    await rejected;
    expect(deletes.mock.calls.map(([req]) => req.rootId)).toEqual([
      parent.rootId,
      child.rootId,
    ]);
    await roots.close();
  },
);

it(
  "keeps failed deletion retryable and prevents access after kernel expiry",
  { tags: ["mock"] },
  async () => {
    const { roots, kernel, inspects, deletes } = fixture();
    const first = await roots.create("shared", null, 1000, local);
    deletes.mockRejectedValueOnce(kernelError("root.busy", 429));
    await expect(
      roots.release("shared", first.handle, local),
    ).rejects.toMatchObject({ code: "temporaryRoot.limit" });
    await expect(
      roots.renew("shared", first.handle, 1000, local),
    ).rejects.toMatchObject({ code: "temporaryRoot.gone" });
    deletes.mockRejectedValueOnce(kernelError("root.notFound", 404));
    await roots.release("shared", first.handle, local);
    await roots.release("shared", first.handle, local);
    expect(deletes).toHaveBeenCalledTimes(2);
    const second = await roots.create("shared", null, 1000, local);
    const probe = vi.spyOn(kernel.content, "probe");
    inspects.mockRejectedValueOnce(kernelError("root.notFound", 404));
    await expect(
      roots
        .content("shared", second.handle, local)
        .probe({ cids: [headCid] }, local),
    ).rejects.toMatchObject({ code: "temporaryRoot.gone" });
    expect(probe).not.toHaveBeenCalled();
    expect(() => roots.content("shared", second.handle, local)).toThrow(
      /temporaryRoot.gone/,
    );
    await roots.close();
  },
);

it(
  "ignores an older renewal acknowledgement returned after a longer one",
  { tags: ["mock"] },
  async () => {
    const { roots, kernel, creates } = fixture();
    const initial = snapshot();
    creates.mockResolvedValueOnce(initial);
    const { handle } = await roots.create("shared", null, 1000, local);
    const short = deferred<RootSnapshot>();
    const extended = snapshot(initial.rootId, 30_000);
    vi.spyOn(kernel.root, "renew")
      .mockReturnValueOnce(short.promise)
      .mockResolvedValueOnce(extended);
    const pending = roots.renew("shared", handle, 20_000, local);
    const longer = await roots.renew("shared", handle, 30_000, local);
    short.resolve(snapshot(initial.rootId, -1));
    expect(await pending).toEqual(longer);
    expect(longer.expiresAt).toBe(extended.expiresAt);
    await roots.close();
  },
);

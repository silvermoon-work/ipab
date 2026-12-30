import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { HostCallContext } from "@ipab/host-client";
import {
  KernelApiError,
  KernelClient,
  type RootSnapshot,
} from "@ipab/kernel-client";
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

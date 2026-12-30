import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ContentApi, HostCallContext } from "@ipab/host-client";
import { KernelClient } from "@ipab/kernel-client";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalContentApi,
  LocalPrivateRoot,
} from "../src/l1-private-content.js";
import { ManagedHomeStore } from "../src/managed-home-store.js";
import { deferred } from "../src/managed-home-protocol.js";

const cid = "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
const sourceHead =
  "bafybeib2yagw7pnij6kyiym75vhohxjhttly5qi4ovrcerw7osi56edhli";
const targetHead =
  "bafybeiacqgghw6epn36bkq6yq56gqtwcizsvob5sdq2edswchkqgcbx7va";
const ctx: HostCallContext = {
  source: "local",
  signal: new AbortController().signal,
};

function content() {
  const unexpected = () => Promise.reject(new Error("Unexpected content call"));
  return {
    snapshot: vi.fn<ContentApi["snapshot"]>().mockResolvedValue({
      headCid: cid,
      cursor: "boot:1",
    }),
    inspect: vi.fn<ContentApi["inspect"]>().mockImplementation(unexpected),
    list: vi.fn<ContentApi["list"]>(unexpected),
    probe: vi.fn<ContentApi["probe"]>(unexpected),
    commit: vi.fn<ContentApi["commit"]>().mockResolvedValue({
      previousHead: cid,
      headCid: cid,
      cursor: "boot:2",
    }),
    getCar: vi.fn<ContentApi["getCar"]>(unexpected),
    putCar: vi.fn<ContentApi["putCar"]>(unexpected),
    getFile: vi.fn<ContentApi["getFile"]>(unexpected),
    putFile: vi.fn<ContentApi["putFile"]>(unexpected),
  } satisfies ContentApi;
}

describe("local content transfers", { tags: ["mock"] }, () => {
  it.each(["shared", "private"] as const)(
    "binds the fixed CID from %s with only the target's CAS and no CAR",
    async (space) => {
      const source = content();
      const target = content();
      source.snapshot.mockResolvedValue({
        headCid: sourceHead,
        cursor: "boot:1",
      });
      source.inspect.mockResolvedValue({
        rootCid: sourceHead,
        cid,
        node: { kind: "file", size: String(513 * 1024 * 1024) },
      });
      const api =
        space === "shared"
          ? createLocalContentApi(source, target)
          : createLocalContentApi(target, source);
      const expectPath = { kind: "any" } as const;
      await api.copy(
        {
          from: { space, root: null, path: "/source" },
          to: {
            space: space === "private" ? "shared" : "private",
            path: "/copy",
          },
          expose: true,
          expectedHead: targetHead,
          expect: expectPath,
        },
        ctx,
      );
      expect(source.inspect).toHaveBeenCalledExactlyOnceWith(
        { target: { root: sourceHead, path: "/source" } },
        expect.objectContaining({ source: "local" }),
      );
      expect(target.snapshot).not.toHaveBeenCalled();
      expect(source.getCar).not.toHaveBeenCalled();
      expect(target.putCar).not.toHaveBeenCalled();
      expect(target.probe).not.toHaveBeenCalled();
      expect(target.commit).toHaveBeenCalledExactlyOnceWith(
        {
          expectedHead: targetHead,
          changes: [{ kind: "bind", path: "/copy", cid, expect: expectPath }],
        },
        expect.objectContaining({ source: "local" }),
      );
    },
  );

  it("cancels just one waiter while the same local initialization finishes", async () => {
    const dir = await mkdtemp(
      path.join(tmpdir(), "ipab-local-private-waiter-"),
    );
    const db = new DatabaseSync(":memory:");
    const homes = new ManagedHomeStore(db);
    const client = new KernelClient({ stateDir: dir });
    const snapshot = {
      rootId: "fixture-local",
      headCid: cid,
      expiresAt: null,
      cursor: "boot:1",
    };
    const creationStarted = deferred<void>();
    const finishCreation = deferred<void>();
    vi.spyOn(client.kernel, "inspect").mockResolvedValue({
      cursor: snapshot.cursor,
      abiVersion: "2.0.0",
      implementation: { name: "ipab-kernel", version: "0.4.0-rc.1" },
      deviceId: "fixture-device",
    });
    const create = vi
      .spyOn(client.root, "create")
      .mockImplementation(async (_input, options) => {
        creationStarted.resolve();
        await finishCreation.promise;
        options?.signal?.throwIfAborted();
        return snapshot;
      });
    const inspect = vi
      .spyOn(client.root, "inspect")
      .mockResolvedValue(snapshot);
    const root = new LocalPrivateRoot(
      dir,
      homes,
      () => ({
        client,
        signal: ctx.signal,
        pid: 1,
        boot: "boot",
        deviceId: "fixture-device",
      }),
      () => false,
      () => ctx.signal,
    );
    const abort = new AbortController();
    const cancelled = root.content.snapshot({ ...ctx, signal: abort.signal });
    const cancelledResult = expect(cancelled).rejects.toThrow(
      "Fixture waiter cancelled",
    );
    try {
      await creationStarted.promise;
      const survivors = Promise.all([
        root.content.snapshot(ctx),
        root.content.snapshot(ctx),
      ]);
      try {
        abort.abort(new Error("Fixture waiter cancelled"));
        await cancelledResult;
        expect(inspect).not.toHaveBeenCalled();
      } finally {
        finishCreation.resolve();
        await expect(survivors).resolves.toEqual(
          Array.from({ length: 2 }, () => ({
            headCid: cid,
            cursor: snapshot.cursor,
          })),
        );
      }
      expect(create).toHaveBeenCalledTimes(1);
      expect(inspect.mock.calls.map(([input]) => input.rootId)).toEqual([
        snapshot.rootId,
        snapshot.rootId,
      ]);
      expect(homes.get("local", "default")?.rootId).toBe(snapshot.rootId);
      expect(homes.get("runtime", "default")).toBeUndefined();
    } finally {
      finishCreation.resolve();
      await root.stop();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("does not commit on a new epoch if the source was resolved on the old one", async () => {
    const source = content();
    const target = content();
    const epoch = new AbortController();
    source.inspect.mockImplementation(() => {
      epoch.abort(new Error("Fixture kernel generation changed"));
      return Promise.resolve({
        rootCid: cid,
        cid,
        node: { kind: "directory", entries: "0", invalidManifest: false },
      });
    });
    const api = createLocalContentApi(source, target, () => epoch.signal);
    await expect(
      api.copy(
        {
          from: { space: "shared", root: cid, path: "/source" },
          to: { space: "private", path: "/copy" },
          expectedHead: null,
          expect: { kind: "absent" },
        },
        ctx,
      ),
    ).rejects.toThrow("Fixture kernel generation changed");
    expect(source.snapshot).not.toHaveBeenCalled();
    expect(target.commit).not.toHaveBeenCalled();
  });

  it("enforces local origin before snapshot, history, probe or stream resolution", async () => {
    const db = new DatabaseSync(":memory:");
    const generation = vi.fn<() => never>(() => {
      throw new Error("Unexpected kernel selection");
    });
    const root = new LocalPrivateRoot(
      ".",
      new ManagedHomeStore(db),
      generation,
      () => false,
      () => ctx.signal,
    );
    const remote: HostCallContext = {
      source: "remote",
      signal: ctx.signal,
      principal: {
        deviceId: "fixture",
        root: "fixture",
        generation: 1n,
        epoch: 1n,
      },
    };
    try {
      const historical = { root: cid, path: "/" };
      for (const call of [
        () => root.content.snapshot(remote),
        () => root.content.inspect({ target: historical }, remote),
        () => root.content.probe({ cids: [cid] }, remote),
        () => root.content.getFile(historical, "bytes=0-0", remote),
        () => root.content.getCar(historical, remote),
      ]) {
        await expect(call()).rejects.toMatchObject({
          code: "PRIVATE_LOCAL_ONLY",
          statusCode: 403,
        });
      }
      expect(generation).not.toHaveBeenCalled();
    } finally {
      await root.stop();
      db.close();
    }
  });
});

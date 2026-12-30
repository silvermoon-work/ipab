import { DatabaseSync } from "node:sqlite";
import type { ContentApi, HostCallContext } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalContentApi,
  LocalPrivateRoot,
} from "../src/l1-private-content.js";
import { ManagedHomeStore } from "../src/managed-home-store.js";

const cid = "bafybeif7ztnhq65lumvvtr4ekcwd2ifwgm3awq4zfr3srh462rwyinlb4y";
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
      source.inspect.mockResolvedValue({
        rootCid: cid,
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
          expectedHead: cid,
          expect: expectPath,
        },
        ctx,
      );
      expect(source.inspect).toHaveBeenCalledExactlyOnceWith(
        { target: { root: cid, path: "/source" } },
        expect.objectContaining({ source: "local" }),
      );
      expect(target.snapshot).not.toHaveBeenCalled();
      expect(source.getCar).not.toHaveBeenCalled();
      expect(target.putCar).not.toHaveBeenCalled();
      expect(target.probe).not.toHaveBeenCalled();
      expect(target.commit).toHaveBeenCalledExactlyOnceWith(
        {
          expectedHead: cid,
          changes: [{ kind: "bind", path: "/copy", cid, expect: expectPath }],
        },
        expect.objectContaining({ source: "local" }),
      );
    },
  );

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

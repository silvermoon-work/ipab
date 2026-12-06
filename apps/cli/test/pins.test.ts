import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CID } from "multiformats/cid";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  pinCid,
  refreshPinClaim,
  reservePin,
  retainPin,
  unpin,
} from "../src/pins.js";
import {
  State,
  bundlePinMetadata,
  pinName,
  type NamedPin,
} from "../src/state.js";
import { parse } from "../src/cli.js";
import { publicationSource } from "../src/publish-source.js";
import {
  artifactType,
  formatNameReference,
  jsonBundle,
  pinNameSubscription,
  pinReference,
  refreshNamePins,
  type SwarmContext,
} from "../src/swarm.js";
import { recoverInactive } from "../src/history.js";
import { app, cli, content, fixture } from "./helpers.js";
import { openBundle } from "@ipab/bundle";
import * as swarmModule from "../src/swarm.js";

describe("pin input contract", { tags: ["unit"] }, () => {
  const cid = "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq";
  it("does not execute incomplete or non-Bundle packaged references", () => {
    const builtin: NamedPin = {
      name: "builtin:test",
      owner: "package",
      cid,
      status: "ready",
      metadata: { kind: "bundle", title: "Test", schemaCid: cid },
    };
    for (const status of ["pending", "deleting"] as const)
      expect(() => bundlePinMetadata({ ...builtin, status })).toThrow(
        "reinstall",
      );
    expect(() => bundlePinMetadata({ ...builtin, metadata: null })).toThrow(
      "reinstall",
    );
    expect(() =>
      bundlePinMetadata({
        ...builtin,
        metadata: { kind: "schema", title: "Schema", schemaCid: cid },
      }),
    ).toThrow("not a Bundle");
    expect(() => {
      pinName("builtin:valid", true);
    }).not.toThrow();
    expect(() => {
      pinName("builtin:invalid/name", true);
    }).toThrow("read-only");
  });
  it("requires a Name and SOURCE and rejects unnamed/old pin aliases before state access", () => {
    expect(parse(["publish", "apps/demo", cid]).positional).toEqual([
      "apps/demo",
      cid,
    ]);
    expect(parse(["pin", cid]).path).toBe("pin");
    expect(parse(["unpin", "ipab://work/apps/demo"]).path).toBe("unpin");
    expect(parse(["pin", "list"]).path).toBe("pin list");
    expect(parse(["pin", "show", cid]).path).toBe("pin show");
    for (const args of [
      ["publish", cid],
      ["publish", cid, "--name", "demo"],
      ["pin", "add", "demo", cid],
      ["pin", "rename", "demo", "other"],
      ["pin", "delete", "demo"],
      ["pin", "demo"],
      ["unpin", "demo"],
      ["pin", "builtin:skill.ipab"],
      ["unpin", "builtin:skill.ipab"],
      ["pin", "ipab://work/a%2Fb"],
    ])
      expect(() => parse(args)).toThrow();
  });
  it("formats builtin pinDetails and guards missing or active pin holds", async () => {
    const { pinDetails } = await import("../src/pins.js");
    const builtin: NamedPin = {
      name: "builtin:test",
      owner: "package",
      cid,
      status: "ready",
      builtin: true,
      metadata: { kind: "bundle", title: "Test", schemaCid: cid },
    };
    expect(pinDetails(builtin)).toMatchObject({ builtin: true });
    const nonBuiltin: NamedPin = {
      name: "regular",
      owner: "package",
      cid,
      status: "ready",
      metadata: builtin.metadata,
    };
    expect(pinDetails(nonBuiltin)).not.toHaveProperty("builtin");

    const w = await fixture();
    const st = new State(w.stateDir);
    try {
      // unpin on missing pin returns cleanly
      await expect(unpin(st, cid, () => w.store)).resolves.toMatchObject({
        releasedOwners: [],
      });

      // reserve a real pin, then delete its hold to test missing hold guard
      const reserved = reservePin(st, cid, w.store.configuration);
      const savedHold = st.hold(reserved.owner)!;
      st.deleteHold(reserved.owner);
      expect(() => reservePin(st, cid, w.store.configuration)).toThrow(
        "metadata is missing",
      );
      await expect(unpin(st, cid, () => w.store)).rejects.toThrow(
        "metadata is missing",
      );

      // pin with active pid hold blocks reservePin and unpin
      st.saveHold({ ...savedHold, pid: process.pid });
      expect(() => reservePin(st, cid, w.store.configuration)).toThrow(
        "active operation",
      );
      await expect(unpin(st, cid, () => w.store)).rejects.toThrow(
        "active operation",
      );

      // pin with status="deleting" blocks reservePin
      st.saveHold({ ...savedHold, pid: null });
      st.saveContentPin({ ...reserved, status: "deleting" });
      expect(() => reservePin(st, cid, w.store.configuration)).toThrow(
        "deletion is incomplete",
      );
    } finally {
      st.close();
      await w.cleanup();
    }
  });
});

describe(
  "durable fixed CID and following Name pins",
  { tags: ["release-e2e"] },
  () => {
    let work: Awaited<ReturnType<typeof fixture>>;
    let state: State;
    let context: SwarmContext;
    const url = "https://scope.example/v1/1111111111111111/2222222222222222";
    const name = "apps/Case Sensitive";
    const reference = formatNameReference(url, name);
    beforeEach(async () => {
      work = await fixture();
      state = new State(work.stateDir);
      context = { store: work.store, state, stateDir: work.stateDir, env: {} };
      const config = join(work.root, "store.json");
      await writeFile(config, JSON.stringify(work.store.configuration));
      vi.stubEnv("TASK_CONTENT_CONFIG", config);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      state.close();
      await work.cleanup();
    });
    async function version(previous?: string) {
      const payload = (await content(work.store)).root;
      const target = await jsonBundle(work.store, artifactType, {
        value: payload,
        timestamp: new Date().toISOString(),
        ...(previous ? { previous } : {}),
      });
      return { payload, target };
    }
    const head = (target?: string) => ({
      stateCid:
        target ?? "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq",
      snapshot: {
        v: 2 as const,
        names: target ? { [name]: CID.parse(target) } : {},
      },
    });
    it("follows the reserved empty Name to the exact State CID and persists its retention", async () => {
      state.registerSwarm(url, "work");
      const rootReference = formatNameReference(url, "");
      expect(pinReference(state, "ipab://work/")).toEqual({
        reference: rootReference,
        swarm: url,
        name: "",
      });
      const first = (await content(work.store)).root;
      const saved = reservePin(state, rootReference, work.store.configuration, {
        swarm: url,
        name: "",
      });
      state.saveHold({ ...state.hold(saved.owner)!, pid: null });
      await refreshNamePins(context, url, head(first));
      expect(state.contentPin(rootReference)).toMatchObject({
        cid: first,
        targetCid: first,
        name: "",
        freshness: "current",
      });
      const next = (await content(work.store, { next: true })).root;
      await refreshNamePins(context, url, head(next));
      expect(state.contentPin(rootReference)).toMatchObject({
        cid: next,
        targetCid: next,
        name: "",
        freshness: "current",
      });
      expect(state.hold(saved.owner)!.roots).not.toContain(first);
      await unpin(state, rootReference);
      expect(state.contentPin(rootReference)).toBeUndefined();
    });
    async function subscribe(target: string) {
      reservePin(state, reference, work.store.configuration, {
        swarm: url,
        name,
      });
      state.saveHold({
        ...state.hold(state.contentPin(reference)!.owner)!,
        pid: null,
      });
      await refreshNamePins(context, url, head(target));
    }
    async function gc() {
      await work.store.reconcile("fixtures", []);
      await work.store.gc();
    }
    async function diskBlock(cid: string) {
      const store = new IpfsStore(work.store.configuration);
      try {
        return await store.block.get(cid);
      } finally {
        await store.close();
      }
    }
    it("preserves conflicting legacy pin tables and refuses malformed cached headers", () => {
      state.db.exec("CREATE TABLE named_pins(name TEXT,owner TEXT,value TEXT)");
      expect(() => new State(work.stateDir)).toThrow(
        "Both named_pins and legacy_named_pins",
      );
      expect(
        state.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name IN ('named_pins','legacy_named_pins')",
          )
          .all(),
      ).toHaveLength(2);
      state.db
        .prepare("INSERT INTO swarm_headers VALUES(?,?,?)")
        .run("account", url, "not-json");
      expect(() => state.swarmHeader("account", url)).toThrow(
        "Malformed persisted",
      );
      expect(() => state.registeredSwarm(url)).toThrow("not registered");
    });
    it("blocks recovery from corrupt archived pin metadata without deleting the original record", () => {
      const cid = "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq";
      const base = {
        name: "legacy",
        owner: "legacy-owner",
        cid,
        status: "ready",
        metadata: { kind: "bundle", title: "Legacy", schemaCid: cid },
      };
      const write = (value: unknown) =>
        state.db
          .prepare(
            "INSERT OR REPLACE INTO legacy_named_pins(name,owner,value) VALUES (?,?,?)",
          )
          .run(base.name, base.owner, JSON.stringify(value));
      for (const changes of [
        { name: "other" },
        { owner: "other" },
        { cid: 1 },
        { status: "unknown" },
        { metadata: { kind: "content", title: "not-null", schemaCid: null } },
        { metadata: { kind: "content", title: null, schemaCid: cid } },
        { metadata: { kind: "unknown", title: "Legacy", schemaCid: cid } },
        { metadata: { kind: "bundle", title: 1, schemaCid: cid } },
        { metadata: { kind: "bundle", title: " ", schemaCid: cid } },
        { metadata: { kind: "schema", title: "Legacy", schemaCid: 1 } },
        { metadata: null },
      ]) {
        write({ ...base, ...changes });
        expect(() => state.archivedPins()).toThrow();
        expect(
          state.db.prepare("SELECT count(*) AS n FROM legacy_named_pins").get()
            ?.n,
        ).toBe(1);
      }
      for (const metadata of [
        { kind: "bundle", title: "Legacy", schemaCid: cid },
        { kind: "schema", title: "Legacy", schemaCid: cid },
        { kind: "content", title: null, schemaCid: null },
      ]) {
        write({ ...base, metadata });
        expect(state.archivedPins()[0]?.metadata).toEqual(metadata);
      }
    });
    it("blocks corrupt content-pin identity, version and reference bindings before recovery can release content", async () => {
      const cid = (await content(work.store)).root;
      const base = {
        reference: cid,
        owner: "content-owner",
        cid,
        targetCid: cid,
        swarm: null,
        name: null,
        status: "ready",
        freshness: "current",
        error: null,
      };
      const write = (value: unknown) =>
        state.db
          .prepare("INSERT OR REPLACE INTO content_pins VALUES(?,?,?)")
          .run(cid, base.owner, JSON.stringify(value));
      for (const changes of [
        { reference: "other" },
        { owner: "other" },
        { status: "other" },
        { freshness: "other" },
        { error: 1 },
        { cid: 1 },
        { targetCid: 1 },
        { swarm: 1 },
        { name: 1 },
        { name: "partial" },
        { swarm: url },
        { cid: null },
        { targetCid: null },
        { cid: "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq" },
        { swarm: url, name: "" },
        { swarm: url, name: "valid" },
      ]) {
        write({ ...base, ...changes });
        expect(() => state.contentPins()).toThrow("persisted");
        expect(
          state.db.prepare("SELECT count(*) AS n FROM content_pins").get()?.n,
        ).toBe(1);
      }
      write(base);
      expect(state.contentPins()).toEqual([base]);
      state.db.prepare("DELETE FROM content_pins").run();
      const following = {
        ...base,
        reference,
        status: "pending" as const,
        freshness: "missing" as const,
        swarm: url,
        name,
        cid: null,
        targetCid: null,
      };
      state.saveContentPin(following);
      expect(state.contentPins()).toEqual([following]);
      expect(() => {
        state.saveContentPin({ ...following, owner: "other" });
      }).toThrow("occupied");
    });
    it("refuses malformed retention ownership and process metadata rather than cleaning up another holder", async () => {
      const cid = (await content(work.store)).root;
      const base = {
        owner: "retained-owner",
        backend: work.store.configuration,
        roots: [cid],
        pid: null,
        session: null,
        recordId: null,
      };
      const write = (value: unknown) =>
        state.db
          .prepare("INSERT OR REPLACE INTO holds VALUES(?,?)")
          .run(base.owner, JSON.stringify(value));
      for (const changes of [
        { owner: "other" },
        { roots: {} },
        { roots: [1] },
        { roots: ["invalid-cid"] },
        { pid: 0 },
        { pid: 1.5 },
        { pid: "1" },
        { session: 1 },
        { recordId: 1 },
      ]) {
        write({ ...base, ...changes });
        expect(() => state.hold(base.owner)).toThrow("cleanup is blocked");
      }
      write({ ...base, backend: { backend: "kubo" } });
      expect(() => state.holds()).toThrow("removed Kubo RPC Store");
      write({ ...base, pid: 1, session: "active", recordId: "record" });
      expect(state.holds()).toEqual([
        { ...base, pid: 1, session: "active", recordId: "record" },
      ]);
    });
    it.each([false, true])(
      "finalizes the CLI pin content source before closing its actual Store, including failure=%s",
      async (failure) => {
        const root = (await content(work.store)).root;
        const persist = swarmModule.pinNameSubscription;
        const events: string[] = [];
        let active: IpfsStore | undefined;
        const close = Object.getOwnPropertyDescriptor(
          IpfsStore.prototype,
          "close",
        )!.value as (this: IpfsStore) => Promise<void>;
        vi.spyOn(IpfsStore.prototype, "close").mockImplementation(function (
          this: IpfsStore,
        ) {
          if (this === active) events.push("close");
          return close.call(this);
        });
        vi.spyOn(swarmModule, "pinNameSubscription").mockImplementation(
          async (context) => {
            const previous = context.store;
            const source = previous.withLocalSource({
              block: { get: (cid) => work.store.block.get(cid) },
            });
            await previous.close();
            context.store = source;
            active = source;
            context.finishRead = () => {
              events.push("finish");
              return Promise.resolve();
            };
            const result = await persist(context, root);
            if (failure) throw new Error("source synchronization failed");
            return result;
          },
        );
        const result = await cli(work.stateDir, ["pin", reference]);
        expect(result.code, result.err).toBe(failure ? 1 : 0);
        expect(state.contentPin(root)!.cid).toBe(root);
        expect(events).toEqual(["finish", "close"]);
      },
    );
    it("pins a fixed exact Bundle CID idempotently, has no mutable alias, and unpins without automatic GC", async () => {
      const root = await app(work.store, "throw new Error('must never run');");
      const first = await pinCid(state, root, work.store);
      const second = await pinCid(state, root, work.store);
      expect(second.owner).toBe(first.owner);
      expect(state.contentPins()).toHaveLength(1);
      expect(() => state.resolve("reader")).toThrow("Local content aliases");
      expect((await cli(work.stateDir, ["pin", root])).code).toBe(0);
      expect(
        (await cli(work.stateDir, ["--json", "pin", "show", root])).out,
      ).toContain(root);
      const listed = await cli(work.stateDir, ["--json", "pin", "list"]);
      expect(JSON.parse(listed.out)).toMatchObject({
        items: [{ reference: root, cid: root, swarm: null }],
        archived: [],
      });
      await unpin(state, root);
      await unpin(state, root);
      expect(state.contentPins()).toEqual([]);
      expect(await work.store.block.get(root)).toBeInstanceOf(Uint8Array);
      await gc();
      await expect(diskBlock(root)).rejects.toThrow();
    });
    it("saves canonical Swarm URL and exact case-sensitive Name, independent of machine alias changes", () => {
      state.registerSwarm(url, "work");
      expect(pinReference(state, "ipab://work/apps/Case%20Sensitive")).toEqual({
        reference,
        swarm: url,
        name,
      });
      expect(pinReference(state, "ipab:///apps/Case%20Sensitive", url)).toEqual(
        { reference, swarm: url, name },
      );
      state.removeSwarm("work");
      expect(pinReference(state, reference)).toEqual({
        reference,
        swarm: url,
        name,
      });
      expect(() =>
        pinReference(state, "ipab:///apps/Case%20Sensitive"),
      ).toThrow("requires");
    });
    it("swaps only this subscription's current version, even for cached same-name HEAD resolutions; explicit fixed pins survive", async () => {
      const first = await version();
      await subscribe(first.target);
      await pinCid(state, first.payload, work.store);
      const next = await jsonBundle(work.store, artifactType, {
        value: await app(work.store, ""),
        previous: first.target,
        timestamp: new Date().toISOString(),
      });
      await refreshNamePins(context, url, head(next));
      const subscription = state.contentPin(reference)!;
      expect(subscription.targetCid).toBe(next);
      expect(state.hold(subscription.owner)!.roots).not.toContain(first.target);
      expect(state.hold(subscription.owner)!.roots).not.toContain(
        first.payload,
      );
      await refreshNamePins(context, url, head(next));
      expect(state.contentPin(first.payload)!.cid).toBe(first.payload);
      await gc();
      expect(await work.store.block.get(first.payload)).toBeInstanceOf(
        Uint8Array,
      );
      await expect(diskBlock(first.target)).rejects.toThrow();
      await unpin(state, reference);
      expect(state.contentPin(first.payload)).toBeDefined();
    });
    it("retains the last good version on missing download, verification/confirmation failure and Name deletion, then retries safely", async () => {
      const first = await version();
      await subscribe(first.target);
      const prior = state.contentPin(reference)!;
      const absent = CID.parse(
        "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq",
      );
      await expect(
        refreshNamePins(context, url, head(absent.toString())),
      ).rejects.toThrow("prior verified versions");
      expect(state.contentPin(reference)).toMatchObject({
        targetCid: first.target,
        freshness: "stale",
      });
      expect(state.hold(prior.owner)!.roots).toContain(first.payload);
      const next = await version(first.target);
      const confirm = vi
        .spyOn(work.store, "confirmRetained")
        .mockRejectedValueOnce(new Error("confirmation failed"));
      await expect(
        refreshNamePins(context, url, head(next.target)),
      ).rejects.toThrow("confirmation failed");
      expect(state.contentPin(reference)).toMatchObject({
        targetCid: first.target,
        freshness: "stale",
      });
      expect(state.hold(prior.owner)!.roots).toContain(first.target);
      confirm.mockRestore();
      await refreshNamePins(context, url, head(next.target));
      expect(state.contentPin(reference)).toMatchObject({
        targetCid: next.target,
        freshness: "current",
      });
      await refreshNamePins(context, url, head());
      expect(state.contentPin(reference)).toMatchObject({
        targetCid: next.target,
        freshness: "missing",
      });
      await gc();
      expect(await work.store.block.get(next.payload)).toBeInstanceOf(
        Uint8Array,
      );
      await refreshNamePins(context, url, head(next.target));
      expect(state.contentPin(reference)!.freshness).toBe("current");
    });
    it("unpin after an unseen Name advance uses only saved roots and original Store, leaving other holders intact", async () => {
      const first = await version();
      await subscribe(first.target);
      const next = await version(first.target);
      await pinCid(state, next.payload, work.store);
      const fetcher = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("must not resolve HEAD"));
      const result = await cli(work.stateDir, ["unpin", reference]);
      expect(result.code, result.err).toBe(0);
      expect(fetcher).not.toHaveBeenCalled();
      await gc();
      await expect(diskBlock(first.target)).rejects.toThrow();
      expect(await work.store.block.get(next.payload)).toBeInstanceOf(
        Uint8Array,
      );
    });
    it("archives old local names losslessly, preserves identity/history/Store owners, and releases archived holders by exact CID", async () => {
      const root = (await content(work.store)).root;
      const owner = "legacy:reader";
      await work.store.retain(owner, [root]);
      await work.store.confirmRetained(owner, [root]);
      state.saveHold({
        owner,
        backend: work.store.configuration,
        roots: [root],
        pid: null,
        session: null,
        recordId: null,
      });
      const legacy = {
        name: "reader",
        cid: root,
        owner,
        status: "ready",
        metadata: {
          kind: "bundle",
          title: "Old content",
          schemaCid: (
            await openBundle(CID.parse(root), {
              resolveCid: (cid) => work.store.block.get(cid.toString()),
            })
          ).schemaKey,
        },
      };
      state.db.exec(
        "CREATE TABLE named_pins (name TEXT PRIMARY KEY, owner TEXT UNIQUE NOT NULL, value TEXT NOT NULL); DROP TABLE legacy_named_pins",
      );
      state.db
        .prepare("INSERT INTO named_pins VALUES (?,?,?)")
        .run(legacy.name, owner, JSON.stringify(legacy));
      const identity = state.identity;
      state.close();
      state = new State(work.stateDir);
      context.state = state;
      expect(state.identity).toBe(identity);
      expect(state.archivedPins()).toEqual([legacy]);
      expect(state.pin("reader")).toBeUndefined();
      expect(() => state.resolve("reader")).toThrow();
      await recoverInactive(state);
      expect(state.hold(owner)!.roots).toEqual([root]);
      await gc();
      expect(await work.store.block.get(root)).toBeInstanceOf(Uint8Array);
      const list = await cli(work.stateDir, ["--json", "pin", "list"]);
      expect(list.err).toContain("inactive");
      expect(JSON.parse(list.out)).toMatchObject({
        archived: [{ name: "reader", cid: root }],
      });
      expect((await cli(work.stateDir, ["unpin", root])).code).toBe(0);
      expect(state.archivedPins()).toEqual([]);
      expect(state.hold(owner)).toBeUndefined();
    });
    it("preserves durable roots if swap cleanup fails, and retrying unpin reconciles its saved actual ownership", async () => {
      const first = await version();
      await subscribe(first.target);
      const next = await version(first.target);
      vi.spyOn(work.store, "reconcile").mockRejectedValueOnce(
        new Error("cleanup failed"),
      );
      await expect(
        refreshNamePins(context, url, head(next.target)),
      ).rejects.toThrow("cleanup failed");
      expect(state.contentPin(reference)!.targetCid).toBe(next.target);
      const pin = state.contentPin(reference)!;
      await unpin(state, reference);
      expect(state.hold(pin.owner)).toBeUndefined();
      expect(state.contentPin(reference)).toBeUndefined();
    });
    it("does not revive a removed subscription and keeps retries on the original Store", async () => {
      const first = await version();
      await subscribe(first.target);
      const saved = state.contentPin(reference)!;
      await unpin(state, reference);
      expect(refreshPinClaim(state, saved)).toBeUndefined();
      expect(state.contentPin(reference)).toBeUndefined();
      const pin = await pinCid(state, first.payload, work.store);
      const other = new IpfsStore({ dataDir: join(work.root, "other-store") });
      try {
        expect((await pinCid(state, first.payload, other)).owner).toBe(
          pin.owner,
        );
        expect(state.hold(pin.owner)!.backend).toEqual(
          work.store.configuration,
        );
      } finally {
        await other.close();
      }
      await unpin(state, first.payload);
      expect(state.hold(pin.owner)).toBeUndefined();
    });
    it("publishes local regular files and explicit/project directories as standard Bundles without executing hooks", async () => {
      const file = join(work.root, "readme.md");
      await writeFile(file, "---\nname: note\n---\n# Note");
      const root = await publicationSource(file, work.store);
      expect(
        (
          await openBundle(CID.parse(root), {
            resolveCid: (cid) => work.store.block.get(cid.toString()),
          })
        ).manifest.entry,
      ).toBe("readme.md");
      expect(await publicationSource(root, work.store)).toBe(root);
      const publish = vi
        .spyOn(swarmModule, "bindPublicationSource")
        .mockResolvedValue({ cid: root, contentCid: root });
      const published = await cli(work.stateDir, [
        "--json",
        "--swarm",
        url,
        "publish",
        "notes/readme",
        file,
      ]);
      expect(published.code, published.err).toBe(0);
      expect(JSON.parse(published.out)).toEqual({
        cid: root,
        contentCid: root,
      });
      expect(published.err).toContain(`ipab unpin ${root}`);
      expect(publish).toHaveBeenCalledWith(expect.anything(), file, {
        swarm: url,
        name: "notes/readme",
        kind: "publish",
        signal: expect.any(AbortSignal) as unknown,
      });
      publish.mockRestore();
      const project = join(work.root, "project");
      await mkdir(project);
      await writeFile(
        join(project, "package.json"),
        '{"name":"project","scripts":{"build":"never execute"}}',
      );
      const source = await publicationSource(project, work.store);
      expect(
        (
          await openBundle(CID.parse(source), {
            resolveCid: (cid) => work.store.block.get(cid.toString()),
          })
        ).manifest.entry,
      ).toBe("package.json");
      await writeFile(
        join(project, ".bundle.yaml"),
        "title: Broken\nentry: file.txt\ntype: missing.yaml",
      );
      await expect(publicationSource(project, work.store)).rejects.toThrow();
      const ambiguous = join(work.root, "file.bin");
      await writeFile(ambiguous, "bytes");
      await expect(publicationSource(ambiguous, work.store)).rejects.toThrow(
        "ambiguous",
      );
      await expect(
        publicationSource("not-a-source", work.store),
      ).rejects.toThrow("SOURCE");
      const pin = reservePin(state, source, work.store.configuration);
      await retainPin(state, pin, work.store, {
        cid: source,
        targetCid: source,
        roots: [source],
      });
      expect(state.contentPin(source)!.status).toBe("ready");
    });
    it("fixed Artifact pins retain their current string-CID payload, not their previous history", async () => {
      const old = await version();
      const next = await version(old.target);
      await pinNameSubscription(context, next.target);
      const pin = state.contentPin(next.target)!;
      expect(state.hold(pin.owner)!.roots).toContain(next.payload);
      expect(state.hold(pin.owner)!.roots).not.toContain(old.target);
    });
  },
);

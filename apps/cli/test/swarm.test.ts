import { describe, expect, it } from "vitest";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import { uniqueId, uniqueResourceId } from "@ipab/bundle/pointer/scope";
import {
  canonicalSwarmUrl,
  formalName,
  parseNameReference,
  writeSnapshot,
  readSnapshot,
  jsonBundle,
  typedJson,
  artifactType,
  artifactValue,
  frozenPublicationClosure,
  swarmMeta,
} from "../src/swarm.js";
import { appSchema, appSchemaCid } from "../src/app-definition.js";
import {
  legacySwarmMetaType,
  swarmMetaType,
  swarmRootType,
} from "../src/swarm-meta.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { setUnixfsPath } from "../src/unixfs-tree.js";
import { app, content, fixture, importFiles } from "./helpers.js";

async function putCbor(store: IpfsStore, value: unknown): Promise<CID> {
  const bytes = dagCbor.encode(value);
  const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid;
}

describe("onboarding protocol and content", { tags: ["unit"] }, () => {
  it("accepts configuration URLs and encoded cross-device references without lowercasing identity", () => {
    const url = `https://service.example/v1/${uniqueResourceId()}/${uniqueResourceId()}`;
    expect(canonicalSwarmUrl(url)).toBe(url);
    expect(
      parseNameReference(
        `ipab://${encodeURIComponent(url)}/Apps/Hello%20World`,
      ),
    ).toEqual({ swarm: url, name: "Apps/Hello World" });
    expect(parseNameReference("ipab://Work/apps/Hello")).toEqual({
      swarm: "Work",
      name: "apps/Hello",
    });
    expect(parseNameReference("ipab:///apps/hello")).toEqual({
      name: "apps/hello",
    });
    expect(parseNameReference("ipab:///")).toEqual({ name: "" });
    expect(parseNameReference("ipab://Work/")).toEqual({
      swarm: "Work",
      name: "",
    });
    expect(parseNameReference(`ipab://${encodeURIComponent(url)}/`)).toEqual({
      swarm: url,
      name: "",
    });
    expect(() => formalName("")).toThrow();
    expect(
      parseNameReference(
        "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq",
      ),
    ).toBeUndefined();
    for (const invalid of [
      "name:hello",
      "ipab://work/a%2Fb",
      "ipab://work/../hello",
      "ipab://work/name?query",
      "ipab://work//",
      "ipab://work/%2F",
      "ipab://work/apps/",
    ])
      expect(() => parseNameReference(invalid)).toThrow();
    for (const invalid of [
      url + "?x=1",
      "http://untrusted.example/v1/a/b",
      uniqueId(),
    ])
      expect(() => canonicalSwarmUrl(invalid)).toThrow();
    expect(() => formalName("builtin:hello")).toThrow();
  });
  it("keeps names as CID links in State and rejects old metadata or malformed publications", async () => {
    const store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    const block = async (value: unknown) => {
      const bytes = dagCbor.encode(value),
        cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
      await store.put(cid, bytes);
      return cid;
    };
    try {
      const target = await block({ content: true });
      const state = await writeSnapshot(store, {
        v: 2,
        names: { "apps/hello": target },
      });
      const root = await block({ v: 1, state: CID.parse(state) });
      const firstState = dagCbor.decode<{
        v: number;
        names: CID;
        registrations: CID;
      }>(await store.block.get(state));
      expect(firstState.v).toBe(4);
      expect(Object.keys(firstState).sort()).toEqual(["names", "v"]);
      const registrationChanged = await writeSnapshot(store, {
        v: 2,
        names: { "apps/hello": target },
        registrations: {
          [appSchemaCid.toString()]: { appCid: target, argv: ["%"] },
        },
      });
      const secondState = dagCbor.decode<{ names: CID; registrations: CID }>(
        await store.block.get(registrationChanged),
      );
      expect(secondState.names.equals(firstState.names)).toBe(true);
      expect(secondState.registrations).toBeDefined();
      const nameChanged = await writeSnapshot(store, {
        v: 2,
        names: { "apps/other": target },
        registrations: {
          [appSchemaCid.toString()]: { appCid: target, argv: ["%"] },
        },
      });
      const thirdState = dagCbor.decode<{
        names: CID;
        registrations: CID;
      }>(await store.block.get(nameChanged));
      expect(thirdState.names.equals(secondState.names)).toBe(false);
      expect(thirdState.registrations.equals(secondState.registrations)).toBe(
        true,
      );
      expect(
        (await readSnapshot(store, root.toString())).names[
          "apps/hello"
        ]!.toString(),
      ).toBe(target.toString());
      const old = await block({
        v: 1,
        properties: { name: "old", description: "" },
        names: {},
      });
      await expect(
        readSnapshot(store, (await block({ v: 1, state: old })).toString()),
      ).rejects.toThrow("old State");
      await expect(
        readSnapshot(store, (await block({ v: 1 })).toString()),
      ).rejects.toThrow("publication");
      const invalid = await block({ v: 2, names: { bad: "not-a-link" } });
      await expect(
        readSnapshot(store, (await block({ v: 1, state: invalid })).toString()),
      ).rejects.toThrow("link");
      const schema = appSchemaCid.toString();
      const registered = await block({
        v: 2,
        names: {},
        registrations: { [schema]: { appCid: target, argv: ["--cid", "%"] } },
      });
      const read = await readSnapshot(
        store,
        (await block({ v: 1, state: registered })).toString(),
      );
      expect(read.registrations?.[schema]?.appCid.equals(target)).toBe(true);
      expect(read.registrations?.[schema]?.argv).toEqual(["--cid", "%"]);
      for (const registrations of [
        { [schema]: { appCid: target.toString(), argv: ["%"] } },
        { [schema]: { appCid: target, argv: ["--cid=%"] } },
        { [schema]: { appCid: target, argv: [1, "%"] } },
        { [schema]: { appCid: target, argv: ["%"], extra: true } },
        { invalid: { appCid: target, argv: ["%"] } },
      ]) {
        const state = await block({ v: 2, names: {}, registrations });
        await expect(
          readSnapshot(store, (await block({ v: 1, state })).toString()),
        ).rejects.toThrow();
      }
    } finally {
      await store.close();
    }
  });
  it("preserves complete Bundle type checking for Artifact records and original content targets", async () => {
    const store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    try {
      const value = {
        value: "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq",
        timestamp: new Date().toISOString(),
      };
      const root = await jsonBundle(store, artifactType, value);
      expect(await typedJson(store, root, artifactType)).toEqual(value);
      await expect(
        typedJson(store, root, { contentType: "application/json" }),
      ).rejects.toThrow("exact Bundle type");
    } finally {
      await store.close();
    }
  });

  it("reads legacy State Bundle versions without migrating them and rejects cross-Swarm configuration", async () => {
    const store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    const configUrl =
      "https://scope.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
    try {
      const target = await putCbor(store, { payload: true });
      for (const meta of [
        { templatePath: "templates", registryPath: "registry" },
        {
          templatePath: "templates",
          registryPath: "registry",
          skillPath: "skills",
        },
      ]) {
        for (const origin of [undefined, configUrl]) {
          const snapshot = {
            v: 2 as const,
            names: { payload: target },
            stateBundle: {
              meta,
              cid: target.toString(),
              ...(origin ? { configUrl: origin } : {}),
            },
          };
          if (origin && !meta.skillPath) continue;
          const state = await writeSnapshot(store, snapshot, origin);
          const publication = await putCbor(store, {
            v: 1,
            state: CID.parse(state),
          });
          const restored = await readSnapshot(
            store,
            publication.toString(),
            origin,
          );
          expect(restored.names.payload?.equals(target)).toBe(true);
          expect(restored.stateBundle).toEqual({
            meta,
            cid: state,
            ...(origin ? { configUrl: origin } : {}),
          });
          if (origin) {
            await expect(
              readSnapshot(store, publication.toString(), LOCAL_SWARM_URL),
            ).rejects.toThrow("Config URL");
            await expect(
              writeSnapshot(store, snapshot, LOCAL_SWARM_URL),
            ).rejects.toThrow("Config URL");
          }
          await expect(
            writeSnapshot(store, {
              ...snapshot,
              registrations: {
                [appSchemaCid.toString()]: { appCid: target, argv: ["%"] },
              },
            }),
          ).rejects.toThrow("legacy registrations");
          const metaRoot = await jsonBundle(
            store,
            meta.skillPath ? swarmMetaType : legacySwarmMetaType,
            meta,
          );
          const context = { store, stateDir: "", env: {} };
          expect(
            await swarmMeta(context, {
              snapshot: { v: 2, names: { ipab: CID.parse(metaRoot) } },
            }),
          ).toEqual(meta);
          const artifact = await jsonBundle(store, artifactType, {
            value: metaRoot,
            timestamp: "2026-12-11T00:00:00Z",
          });
          await expect(
            swarmMeta(context, {
              snapshot: { v: 2, names: { ipab: CID.parse(artifact) } },
            }),
          ).rejects.toThrow("direct typed Meta");
        }
      }
      await expect(
        swarmMeta(
          { store, stateDir: "", env: {} },
          { snapshot: { v: 2, names: {} } },
        ),
      ).rejects.toThrow('Meta Name "ipab" is missing');
    } finally {
      await store.close();
    }
  });

  it("rejects malformed legacy index roots and publication links rather than interpreting them as current State", async () => {
    const store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    try {
      const names = await putCbor(store, {});
      for (const invalid of [
        { v: 4, names: names.toString() },
        { v: 4, names, extra: true },
        { v: 3, names },
        { v: 3, names: names.toString(), registrations: names },
        { v: 3, names, registrations: names, extra: true },
        { v: 2, names: {}, extra: true },
        { v: 2, names: { "../escape": names } },
      ]) {
        const state = await putCbor(store, invalid);
        const publication = await putCbor(store, { v: 1, state });
        await expect(
          readSnapshot(store, publication.toString()),
        ).rejects.toThrow();
      }
      for (const change of [
        { v: 2 },
        { state: names.toString() },
        { previous: "not-a-link" },
        { writer: "not-a-public-key" },
        { extra: true },
      ]) {
        const publication = await putCbor(store, {
          v: 1,
          state: names,
          ...change,
        });
        await expect(
          readSnapshot(store, publication.toString()),
        ).rejects.toThrow("publication");
      }
    } finally {
      await store.close();
    }
  });

  it(
    "retains frozen history and transitive App/Artifact dependencies while ordinary resolution follows only the current value",
    { tags: ["release-e2e"] },
    async () => {
      const work = await fixture();
      const { store } = work;
      try {
        const source = await content(store, { source: "retained" });
        const current = await importFiles(store, {
          ".bundle.yaml": JSON.stringify({
            title: "App",
            entry: "app.json",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": JSON.stringify(appSchema),
          "app.json": JSON.stringify({
            name: "App",
            version: "0.0.0",
            description: "",
            entry: "resources/app.cjs",
            source: { cid: source.root },
          }),
          "resources/app.cjs": "process.exitCode = 0;",
        });
        const previous = await content(store, { previous: true });
        const oldArtifact = await jsonBundle(store, artifactType, {
          value: previous.root,
          timestamp: "2026-12-10T00:00:00Z",
        });
        const artifact = await jsonBundle(store, artifactType, {
          value: current,
          previous: oldArtifact,
          timestamp: "2026-12-11T00:00:00Z",
        });
        const registered = await app(store, "process.exitCode = 0;");
        const oldState = await writeSnapshot(store, {
          v: 2,
          names: { old: CID.parse(oldArtifact) },
          registrations: {
            [appSchemaCid.toString()]: {
              appCid: CID.parse(registered),
              argv: ["%"],
            },
          },
        });
        const oldPublication = await putCbor(store, {
          v: 1,
          state: CID.parse(oldState),
        });
        const state = await writeSnapshot(store, {
          v: 2,
          names: {
            current: CID.parse(artifact),
            duplicate: CID.parse(artifact),
          },
        });
        const publication = await putCbor(store, {
          v: 1,
          state: CID.parse(state),
          previous: oldPublication,
        });
        expect(await artifactValue(store, artifact)).toBe(current);
        const expected = [
          oldPublication.toString(),
          artifact,
          oldArtifact,
          current,
          previous.root,
          source.root,
          registered,
        ];
        expect(
          await frozenPublicationClosure(store, publication.toString()),
        ).toEqual([publication.toString(), ...expected.sort()]);
        const emptyRoot = await jsonBundle(store, swarmRootType, {
          v: 7,
          configUrl: LOCAL_SWARM_URL,
          templatePath: "templates",
          registryPath: "registry",
          skillPath: "skills",
        });
        const { newRootCid } = await setUnixfsPath(
          store,
          CID.parse(emptyRoot),
          "apps/current",
          CID.parse(artifact),
        );
        expect(
          await frozenPublicationClosure(store, newRootCid.toString()),
        ).toEqual([
          newRootCid.toString(),
          ...[
            artifact,
            oldArtifact,
            current,
            previous.root,
            source.root,
          ].sort(),
        ]);
      } finally {
        await work.cleanup();
      }
    },
  );
});

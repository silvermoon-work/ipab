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
  removeSwarmApp,
  resolveSwarmApp,
  setSwarmApp,
  setSwarmAssociation,
  swarmApps,
  swarmAssociation,
  swarmRegistrations,
  validateAppName,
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
  legacyV7SwarmRootSchema,
  legacyV7SwarmRootType,
  swarmMetaType,
  swarmRootSchema,
} from "../src/swarm-meta.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { openBundle } from "@ipab/bundle";
import { State, createAssociation } from "../src/state.js";
import { valueCid } from "@ipab/bundle/pointer/scope";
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
        {
          appPath: "ipab/apps",
          bindingPath: "registry",
          templatePath: "templates",
          registryPath: "registry",
        },
        {
          appPath: "ipab/apps",
          bindingPath: "registry",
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
          const legacyMetaPayload = {
            templatePath: meta.templatePath,
            registryPath: meta.registryPath,
            ...(meta.skillPath ? { skillPath: meta.skillPath } : {}),
          };
          const metaRoot = await jsonBundle(
            store,
            meta.skillPath ? swarmMetaType : legacySwarmMetaType,
            legacyMetaPayload,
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
        const emptyRoot = await jsonBundle(store, legacyV7SwarmRootType, {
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

describe(
  "Swarm v8 root, v7 zero-migration compat, and ipab/apps store (UT-ROOT-06..07, UT-APPSTORE-01..04)",
  { tags: ["unit"] },
  () => {
    it("UT-ROOT-06: initializes new Local Swarm with v8 Root Bundle and 4 directories", async ({
      signal,
    }) => {
      const work = await fixture(signal);
      const state = new State(work.stateDir);
      try {
        const ctx = {
          store: work.store,
          env: {},
          stateDir: work.stateDir,
          state,
        };
        await swarmApps(ctx, LOCAL_SWARM_URL);
        const record = state.localSwarmHead()!;
        const bundle = await openBundle(CID.parse(record.headCid), {
          shallow: true,
          resolveCid: (cid) => work.store.block.get(cid.toString()),
        });
        expect(bundle.schemaKey).toBe(swarmRootSchema.cid.toString());
        const entry = JSON.parse(
          await new Response(await bundle.readFile("entry.json")).text(),
        ) as Record<string, unknown>;
        expect(entry).toEqual({
          v: 8,
          configUrl: LOCAL_SWARM_URL,
          appPath: "ipab/apps",
          bindingPath: "ipab/bindings",
          skillPath: "ipab/skills",
          templatePath: "ipab/templates",
        });
      } finally {
        state.close();
        await work.cleanup();
      }
    });

    it("UT-ROOT-07: reads and writes existing v7 Local Swarm without migrating Root Bundle", async ({
      signal,
    }) => {
      const work = await fixture(signal);
      const state = new State(work.stateDir);
      try {
        const ctx = {
          store: work.store,
          env: {},
          stateDir: work.stateDir,
          state,
        };
        const sampleApp = await app(work.store, "process.exit(0);");
        const sampleContent = await content(
          work.store,
          { title: "v7-note" },
          { type: "object", properties: { title: { type: "string" } } },
        );
        const v7EmptyRoot = await jsonBundle(
          work.store,
          legacyV7SwarmRootType,
          {
            v: 7,
            configUrl: LOCAL_SWARM_URL,
            templatePath: "ipab/templates",
            registryPath: "ipab/registry",
            skillPath: "ipab/skills",
          },
        );
        const { newRootCid } = await setUnixfsPath(
          work.store,
          CID.parse(v7EmptyRoot),
          `ipab/registry/${sampleContent.schema}`,
          CID.parse(sampleApp),
        );
        const rootStr = newRootCid.toV1().toString();
        const now = new Date().toISOString();
        state.initLocalSwarmHead({
          headCid: rootStr,
          valueCid: await valueCid({ root: rootStr }),
          createdAt: now,
          updatedAt: now,
        });

        // Read existing binding at ipab/registry
        const beforeBindings = await swarmRegistrations(ctx, LOCAL_SWARM_URL);
        expect(beforeBindings).toHaveLength(1);
        expect(beforeBindings[0]?.schemaCid).toBe(sampleContent.schema);

        // Register an App at fallback ipab/apps/<name>
        const appSet = await setSwarmApp(ctx, LOCAL_SWARM_URL, {
          name: "v7-editor",
          cid: sampleApp,
        });
        expect(appSet.path).toBe("ipab/apps/v7-editor");
        expect(appSet.updated).toBe(true);

        const apps = await swarmApps(ctx, LOCAL_SWARM_URL);
        expect(apps).toEqual([
          { name: "v7-editor", path: "ipab/apps/v7-editor", cid: sampleApp },
        ]);

        // Root Bundle schemaKey & entry.json must remain v7 (unmigrated)
        const afterRecord = state.localSwarmHead()!;
        const afterBundle = await openBundle(CID.parse(afterRecord.headCid), {
          shallow: true,
          resolveCid: (cid) => work.store.block.get(cid.toString()),
        });
        expect(afterBundle.schemaKey).toBe(
          legacyV7SwarmRootSchema.cid.toString(),
        );
        const afterEntry = JSON.parse(
          await new Response(await afterBundle.readFile("entry.json")).text(),
        ) as Record<string, unknown>;
        expect(afterEntry.v).toBe(7);
        expect(afterEntry.registryPath).toBe("ipab/registry");
      } finally {
        state.close();
        await work.cleanup();
      }
    });

    it("UT-APPSTORE-01: validates single-segment appName and rejects CIDv1 / URIs / invalid characters", () => {
      for (const valid of ["a", "note-editor", "app_v1.2", "x".repeat(64)]) {
        expect(validateAppName(valid)).toBe(valid);
      }
      for (const invalid of [
        "",
        "Upper",
        "-leading",
        "trailing-",
        ".dot",
        "a/b",
        "a:b",
        "a..b",
        "has space",
        "x".repeat(65),
        appSchemaCid.toString(),
        "builtin://app/viewer",
        "ipab://local/ipab/apps/note",
      ]) {
        expect(() => validateAppName(invalid)).toThrow();
      }
    });

    it("UT-APPSTORE-02..04: enforces node-app.v1 validation, CAS/replace/idempotency, and binding reference warning on rm", async ({
      signal,
    }) => {
      const work = await fixture(signal);
      const state = new State(work.stateDir);
      try {
        const ctx = {
          store: work.store,
          env: {},
          stateDir: work.stateDir,
          state,
        };
        const appA = await app(work.store, "console.log('a');");
        const appB = await app(work.store, "console.log('b');");
        const nonApp = await content(
          work.store,
          { title: "not-an-app" },
          { type: "object", properties: { title: { type: "string" } } },
        );
        const artifact = await jsonBundle(work.store, artifactType, {
          value: appA,
          timestamp: new Date().toISOString(),
        });

        // UT-APPSTORE-02: reject Artifact & non-app bundles with INVALID_APP_BUNDLE (exitCode 2)
        for (const badCid of [artifact, nonApp.root]) {
          await expect(
            setSwarmApp(ctx, LOCAL_SWARM_URL, { name: "bad", cid: badCid }),
          ).rejects.toMatchObject({
            code: "INVALID_APP_BUNDLE",
            exitCode: 2,
          });
        }

        // UT-APPSTORE-03: first set, idempotency, conflict without replace, replace, expect CAS, mutual exclusion
        const first = await setSwarmApp(ctx, LOCAL_SWARM_URL, {
          name: "editor",
          cid: appA,
        });
        expect(first.updated).toBe(true);
        expect(first.path).toBe("ipab/apps/editor");

        const idempotent = await setSwarmApp(ctx, LOCAL_SWARM_URL, {
          name: "editor",
          cid: appA,
        });
        expect(idempotent.updated).toBe(false);

        await expect(
          setSwarmApp(ctx, LOCAL_SWARM_URL, { name: "editor", cid: appB }),
        ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

        const replaced = await setSwarmApp(ctx, LOCAL_SWARM_URL, {
          name: "editor",
          cid: appB,
          replace: true,
        });
        expect(replaced.updated).toBe(true);
        expect(
          (await resolveSwarmApp(ctx, LOCAL_SWARM_URL, "editor"))?.cid,
        ).toBe(appB);

        await expect(
          setSwarmApp(ctx, LOCAL_SWARM_URL, {
            name: "editor",
            cid: appA,
            expect: appA,
          }),
        ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

        const casUpdated = await setSwarmApp(ctx, LOCAL_SWARM_URL, {
          name: "editor",
          cid: appA,
          expect: appB,
        });
        expect(casUpdated.updated).toBe(true);

        await expect(
          setSwarmApp(ctx, LOCAL_SWARM_URL, {
            name: "editor",
            cid: appB,
            replace: true,
            expect: appA,
          }),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", exitCode: 2 });

        // UT-APPSTORE-04: rm with expect conflict, then rm bound app -> warning & bindings preserved
        const note1 = await content(
          work.store,
          { a: 1 },
          { type: "object", properties: { a: { type: "number" } } },
        );
        const note2 = await content(
          work.store,
          { b: "two" },
          { type: "object", properties: { b: { type: "string" } } },
        );
        await setSwarmAssociation(
          ctx,
          LOCAL_SWARM_URL,
          createAssociation(note1.schema, appA, ["%"]),
        );
        await setSwarmAssociation(
          ctx,
          LOCAL_SWARM_URL,
          createAssociation(note2.schema, appA, ["%"]),
        );
        await setSwarmApp(ctx, LOCAL_SWARM_URL, { name: "viewer", cid: appB });

        await expect(
          removeSwarmApp(ctx, LOCAL_SWARM_URL, {
            name: "editor",
            expect: appB,
          }),
        ).rejects.toMatchObject({ code: "EDIT_CONFLICT", exitCode: 3 });

        const rmBound = await removeSwarmApp(ctx, LOCAL_SWARM_URL, {
          name: "editor",
          expect: appA,
        });
        expect(rmBound.removedCid).toBe(appA);
        expect(rmBound.referencedByBindings).toEqual(
          [note1.schema, note2.schema].sort((a, b) => (a < b ? -1 : 1)),
        );
        expect(rmBound.warning).toContain("ipab binding set");
        // Bindings remain intact
        expect(
          (await swarmAssociation(ctx, LOCAL_SWARM_URL, note1.schema))?.appCid,
        ).toBe(appA);
        expect(
          (await swarmAssociation(ctx, LOCAL_SWARM_URL, note2.schema))?.appCid,
        ).toBe(appA);

        const rmUnbound = await removeSwarmApp(ctx, LOCAL_SWARM_URL, {
          name: "viewer",
        });
        expect(rmUnbound.referencedByBindings).toEqual([]);
        expect(rmUnbound.warning).toBeNull();
      } finally {
        state.close();
        await work.cleanup();
      }
    });
  },
);

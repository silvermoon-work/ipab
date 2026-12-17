import { describe, expect, it } from "vitest";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import { randomBytes, toHex } from "@ipab/hub-protocol/crypto";
import { uniqueId } from "../src/local-head.js";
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
  validateAppName,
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
  SWARM_ROOT_SCHEMA_CID,
  legacySwarmMetaType,
  swarmMetaType,
  swarmRootType,
} from "../src/swarm-meta.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { openBundle } from "@ipab/bundle";
import { State, createAssociation } from "../src/state.js";
import { applyUnixfsMutations } from "../src/unixfs-tree.js";
import { app, content, fixture, importFiles } from "./helpers.js";

describe("onboarding protocol and content", { tags: ["unit"] }, () => {
  it("accepts configuration URLs and encoded cross-device references without lowercasing identity", () => {
    const uniqueResourceId = () => toHex(randomBytes(8));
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
    expect(() => formalName("builtin:hello")).toThrow(
      expect.objectContaining({ exitCode: 2 }),
    );
    const longPath = `${"a".repeat(200)}/${"b".repeat(200)}`;
    expect(formalName(longPath)).toBe(longPath);
    expect(parseNameReference(`ipab://local/${longPath}`)).toEqual({
      swarm: "local",
      name: longPath,
    });
    expect(() => parseNameReference("name:hello")).toThrow(
      expect.objectContaining({ exitCode: 2 }),
    );
    expect(() => formalName("a/b#c")).toThrow(
      expect.objectContaining({ exitCode: 2 }),
    );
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
      const rootCid = await jsonBundle(store, swarmRootType, {
        appPath: "ipab/apps",
        bindingPath: "ipab/bindings",
        skillPath: "ipab/skills",
        templatePath: "ipab/templates",
      });
      const restored = await readSnapshot(store, rootCid);
      expect(restored.v).toBe(1);
      expect(restored.stateBundle?.cid).toBe(rootCid);

      const cborRoot = await block({ v: 1, names: {} });
      await expect(readSnapshot(store, cborRoot.toString())).rejects.toThrow(
        "Unsupported Swarm state format",
      );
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

  it("validates Swarm Meta bundles and rejects Artifact-wrapped or missing Meta", async () => {
    const store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    try {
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
            snapshot: { v: 1, names: { ipab: CID.parse(metaRoot) } },
          }),
        ).toEqual(meta);
        const artifact = await jsonBundle(store, artifactType, {
          value: metaRoot,
          timestamp: "2026-12-11T00:00:00Z",
        });
        await expect(
          swarmMeta(context, {
            snapshot: { v: 1, names: { ipab: CID.parse(artifact) } },
          }),
        ).rejects.toThrow("direct typed Meta");
      }
      await expect(
        swarmMeta(
          { store, stateDir: "", env: {} },
          { snapshot: { v: 1, names: {} } },
        ),
      ).rejects.toThrow('Meta Name "ipab" is missing');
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
        expect(await artifactValue(store, artifact)).toBe(current);
        const emptyRoot = await jsonBundle(store, swarmRootType, {
          appPath: "ipab/apps",
          bindingPath: "ipab/bindings",
          skillPath: "ipab/skills",
          templatePath: "ipab/templates",
        });
        const { newRootCid } = await applyUnixfsMutations(
          store,
          CID.parse(emptyRoot),
          [{ op: "set", path: "apps/current", targetCid: CID.parse(artifact) }],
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
  "Swarm root and ipab/apps store (UT-ROOT-06, UT-APPSTORE-01..04)",
  { tags: ["unit"] },
  () => {
    it("UT-ROOT-06: initializes new Local Swarm with Swarm Root Bundle and 4 directories", async ({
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
        expect(bundle.schemaKey).toBe(SWARM_ROOT_SCHEMA_CID);
        const entry = JSON.parse(
          await new Response(await bundle.readFile("entry.json")).text(),
        ) as Record<string, unknown>;
        expect(entry).toEqual({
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
        ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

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
        ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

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
        ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });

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

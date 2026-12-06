import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { readdir, lstat } from "node:fs/promises";
import type * as TimersModule from "node:timers/promises";
import * as dagCbor from "@ipld/dag-cbor";
import { basename } from "node:path";
import type * as Sqlite from "node:sqlite";
import type { IpfsStore } from "@ipab/ipfs-store";
import { encodeSchema, openBundle } from "@ipab/bundle";
import { appSchema } from "../src/app-definition.js";
import { signEd25519, type KeyPair } from "@ipab/bundle/pointer/crypto";
import { uniqueId, valueCid, ScopeClient } from "@ipab/bundle/pointer/scope";
import type * as IdentityModule from "../src/identity.js";
import type * as KuboModule from "../src/kubo.js";
import type * as ProviderModule from "../src/content-provider.js";
import type * as StateModule from "../src/state.js";
import type { Identity } from "../src/identity.js";
import { type KuboNode } from "../src/kubo.js";
import {
  artifactType,
  createSwarm,
  frozenPublicationClosure,
  jsonBundle,
  readSnapshot,
  typedJson,
  pointer,
  publish,
  resolveReference,
  pinNameSubscription,
  formatNameReference,
  swarmHeader,
  sharedSwarmStatus,
  swarmRegistrations,
  swarmAssociation,
  setSwarmAssociation,
  removeSwarmAssociation,
  resolveTemplateSelector,
  swarmMeta,
  swarmTemplates,
  setSwarmTemplate,
  removeSwarmTemplate,
  swarmSkills,
  swarmTypeSkills,
  swarmTypeSkill,
  setSwarmSkill,
  removeSwarmSkill,
  writeSnapshot,
  type SwarmContext,
} from "../src/swarm.js";
import {
  legacySwarmMetaType,
  swarmMetaType,
  swarmRootSchema,
  swarmStateType,
  previousSwarmStateType,
  previousSwarmStateSchema,
  legacySwarmStateType,
  legacySwarmStateSchema,
} from "../src/swarm-meta.js";

import { object } from "../src/errors.js";
import * as templateSources from "../src/template-source.js";
import * as skillSources from "../src/skill-source.js";
import { contentCar } from "../src/content-provider.js";

import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as pinModule from "../src/pins.js";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { skillType } from "../src/skill-definition.js";

import type { WorkflowPorts } from "./swarm-workflow-mocks.js";
import {
  createWorkflowHarness,
  bindSource,
  type FailHandler,
  type Resource,
} from "./swarm-workflow-harness.js";

const ports: WorkflowPorts = vi.hoisted(() => ({
  resetStates: () => {},
  identities: new Map<string, Identity>(),
  nodes: new Map<string, { node: KuboNode; key: KeyPair }>(),
  provide: vi.fn<typeof ProviderModule.provideContent>(),
  prepare: vi.fn<(state: string) => Promise<KuboNode>>(),
  start: vi.fn<typeof KuboModule.startNode>(),
  probe: vi.fn<typeof KuboModule.probePeer>(),
  connections: vi.fn<typeof KuboModule.nodeConnections>(),
}));
vi.mock("../src/identity.js", async () => ({
  ...(await vi.importActual<typeof IdentityModule>("../src/identity.js")),
  accountIdentity: (env: NodeJS.ProcessEnv) => {
    const identity = ports.identities.get(env.HOME ?? "");
    return identity
      ? Promise.resolve(identity)
      : Promise.reject(new Error("missing identity"));
  },
  protectedPath: async (path: string) => {
    await lstat(path);
  },
  secureNew: () => Promise.resolve(),
}));
vi.mock("../src/kubo.js", async () => ({
  ...(await vi.importActual<typeof KuboModule>("../src/kubo.js")),
  prepareNode: (state: string) => {
    void ports.prepare(state);
    return Promise.resolve(ports.nodes.get(state)!.node);
  },
  startNode: ports.start,
  probePeer: ports.probe,
  nodeConnections: ports.connections,
  p2pListen: vi.fn(() => Promise.resolve()),
  p2pClose: vi.fn(() => Promise.resolve()),
  pinAdd: vi.fn(() => Promise.resolve()),
  pinRm: vi.fn(() => Promise.resolve()),
  peerProof: (node: KuboNode, message: string) => {
    const record = [...ports.nodes.values()].find(
      (record) => record.node === node,
    )!;
    return signEd25519(record.key.privateKey, message).then((signature) => ({
      publicKey: record.key.publicRaw,
      signature,
    }));
  },
}));
vi.mock("../src/content-provider.js", async () => ({
  ...(await vi.importActual<typeof ProviderModule>(
    "../src/content-provider.js",
  )),
  provideContent: ports.provide,
  provideShallowContent: (
    store: IpfsStore,
    options: Parameters<typeof ProviderModule.provideShallowContent>[1],
  ) =>
    ports.provide(
      store,
      [...new Set([...options.directBlocks, ...options.recursiveRoots])],
      options.endpoint,
      options.fetcher,
      options.authorizationToken,
      [
        ...new Set([
          ...(options.retainedDirect ?? options.directBlocks),
          ...(options.retainedRecursive ?? options.recursiveRoots),
        ]),
      ],
    ),
}));
vi.mock("../src/pins.js", async (importOriginal) => ({
  ...(await importOriginal<typeof pinModule>()),
  pinCid: vi.fn(() => Promise.resolve()),
}));
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof TimersModule>();
  return { ...timers, setTimeout: vi.fn(timers.setTimeout) };
});
vi.mock("node:sqlite", async (importOriginal) => {
  const { DatabaseSync } = await importOriginal<typeof Sqlite>();
  return {
    DatabaseSync: class extends DatabaseSync {
      constructor(path: string) {
        super(basename(path) === "operation.sqlite" ? ":memory:" : path);
      }
    },
  };
});
vi.mock("../src/state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof StateModule>()),
  State: (await import("./swarm-workflow-mocks.js")).createMockStateClass(
    ports,
  ),
}));

describe(
  "swarm workflow: catalog, templates, skills, and registry",
  { tags: ["mock"] },
  () => {
    const harness = createWorkflowHarness(ports);
    const {
      credentials,
      mockSkillRetention,
      snapshotNames,
      saved,
      replace,
      joined,
      changeState,
      config,
    } = harness;
    let store: IpfsStore,
      owner: SwarmContext,
      member: SwarmContext,
      url: string;
    let variables: Map<string, Resource>;
    let fail: FailHandler | undefined;
    let scopeOwner: string;

    beforeAll(async () => {
      await harness.init();
    });

    beforeEach(async () => {
      fail = undefined;
      ({ store, owner, member, url, variables } = await harness.reset({
        getFail: () => fail,
        getScopeOwner: () => scopeOwner,
        setScopeOwner: (value) => {
          scopeOwner = value;
        },
      }));
    });

    afterEach(async () => {
      await harness.cleanup();
    });

    it("seeds a valid root State Bundle and keeps its configuration authoritative across ordinary ipab publication and registry writes", async () => {
      const initial = await swarmHeader(owner, url, true);
      const initialNames = await snapshotNames(initial);
      const bundle = await openBundle(CID.parse(initial.stateCid), {
        shallow: true,
        resolveCid: (cid) => store.block.get(cid.toString()),
      });
      expect(bundle.schemaKey).toBe(swarmRootSchema.cid.toString());
      expect(
        JSON.parse(
          new TextDecoder().decode(
            Buffer.concat(
              await (async () => {
                const chunks: Uint8Array[] = [];
                const reader = (
                  await bundle.readFile(bundle.manifest.entry)
                ).getReader();
                for (;;) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  chunks.push(value);
                }
                return chunks;
              })(),
            ),
          ),
        ),
      ).toMatchObject({
        v: 7,
        configUrl: url,
      });
      expect(initialNames.ipab).toBeUndefined();
      expect(await swarmMeta(owner, initial)).toEqual({
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
      });
      const seeded = ["node", "web-app", "check", "bundle-viewer"].map((name) =>
        initialNames[`ipab/templates/${name}`]!.toString(),
      );
      const closure = await frozenPublicationClosure(store, initial.head.root);
      expect(closure).toEqual(expect.arrayContaining(seeded));
      await pinNameSubscription(owner, initial.stateCid);
      expect(vi.mocked(pinModule.pinCid).mock.lastCall?.[3]).toEqual(
        expect.arrayContaining([initial.stateCid, ...seeded]),
      );
      expect(closure).toContain(
        initialNames["ipab/skills/global/ipab"]!.toString(),
      );
      expect(await resolveTemplateSelector(owner, "node", url)).toBe(seeded[0]);
      const metaCid = await jsonBundle(store, swarmMetaType, {
        templatePath: "custom/templates",
        registryPath: "custom/apps",
        skillPath: "custom/skills",
      });
      await bindSource(owner, seeded[0]!, {
        swarm: url,
        name: "ipab/templates/custom/node",
      });
      const schemaCid = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      const appCid = await jsonBundle(store, appSchema, {
        name: "Reader",
        version: "1.0.0",
        entry: "resources/app.cjs",
      });
      expect(
        await bindSource(owner, appCid, {
          swarm: url,
          name: `ipab/registry/${schemaCid}`,
        }),
      ).toBe(appCid);
      expect(
        await bindSource(owner, metaCid, {
          swarm: url,
          name: "notes/custom-meta",
        }),
      ).toBe(metaCid);
      expect(await resolveTemplateSelector(owner, "node", url)).toBe(seeded[0]);
      expect(await swarmAssociation(owner, url, schemaCid)).toEqual({
        schemaCid,
        appCid,
        argv: ["%"],
      });
      const next = await swarmHeader(owner, url, true);
      const nextNames = await snapshotNames(next);
      expect(next.snapshot.stateBundle?.configUrl).toBe(url);
      expect(nextNames["notes/custom-meta"]!.toString()).toBe(metaCid);
      expect(nextNames["ipab/templates/node"]!.toString()).toBe(seeded[0]);
      expect(next.snapshot.registrations).toBeUndefined();
      expect(ports.provide.mock.lastCall?.[1]).toEqual(
        expect.arrayContaining([next.head.root, metaCid]),
      );
      expect(await swarmMeta(owner, next)).toEqual(
        initial.snapshot.stateBundle!.meta,
      );
      expect(next.snapshot.stateBundle!.cid).toBe(next.stateCid);
      await removeSwarmAssociation(owner, url, schemaCid);
      expect(
        await swarmMeta(owner, await swarmHeader(owner, url, true)),
      ).toEqual(initial.snapshot.stateBundle!.meta);
    });
    it.each(["publish", "register", "remove-template"] as const)(
      "writes a current-only Publication when %s follows a legacy HEAD with unavailable history",
      async (operation) => {
        const initial = await swarmHeader(owner, url, true);
        const template = (await snapshotNames(initial))[
          "ipab/templates/node"
        ]!.toString();
        const removable = await setSwarmTemplate(
          owner,
          url,
          "temporary",
          template,
        );
        const before = await swarmHeader(owner, url, true);
        await changeState({
          v: 2,
          names: await snapshotNames(before),
          stateBundle: {
            cid: before.stateCid,
            meta: before.snapshot.stateBundle!.meta,
            configUrl: url,
          },
        });
        const legacy = await swarmHeader(owner, url, true);
        expect(
          dagCbor
            .decode<{ previous: CID }>(await store.block.get(legacy.head.root))
            .previous.toString(),
        ).toBe(before.head.root);
        const app = await jsonBundle(store, appSchema, {
          name: "Reader",
          version: "1.0.0",
          entry: "resources/app.cjs",
        });
        const schemaCid = (
          await encodeSchema({ contentType: "application/json" })
        ).cid.toString();
        const read = store.block.get.bind(store.block);
        const get = vi
          .spyOn(store.block, "get")
          .mockImplementation((cid, options) => {
            if (cid === before.head.root)
              return Promise.reject(
                new Error("Legacy publication unavailable"),
              );
            return read(cid, options);
          });
        ports.provide.mockImplementationOnce(async (store, roots) => {
          await contentCar(store, roots);
        });
        try {
          if (operation === "publish")
            await publish(owner, app, { swarm: url, name: "apps/reader" });
          else if (operation === "register")
            await setSwarmAssociation(owner, url, {
              schemaCid,
              appCid: app,
              argv: ["%"],
            });
          else
            await removeSwarmTemplate(
              owner,
              url,
              "temporary",
              removable.targetCid,
            );
          const latest = await swarmHeader(owner, url, true);
          expect(dagCbor.decode(await read(latest.head.root))).toEqual({
            v: 1,
            state: CID.parse(latest.stateCid),
            writer: ports.identities.get("owner")!.publicKey,
          });
          expect(latest.snapshot.stateBundle?.configUrl).toBe(url);
          expect(latest.snapshot.names["ipab/templates/node"]!.toString()).toBe(
            template,
          );
          expect(get.mock.calls.some(([cid]) => cid === before.head.root)).toBe(
            false,
          );
          const provided = ports.provide.mock.lastCall![1];
          expect(provided).not.toContain(legacy.head.root);
          expect(provided).not.toContain(before.head.root);
        } finally {
          get.mockRestore();
        }
      },
    );
    it.each(
      [legacySwarmStateType, previousSwarmStateType, swarmStateType].flatMap(
        (stateType, index) =>
          (
            [
              "publish",
              "register",
              "remove-registry",
              "remove-template",
            ] as const
          ).map((operation) => ({ stateType, index, operation })),
      ),
    )(
      "$operation ignores unavailable unrelated Names during CAS retries (State type $index)",
      async ({ stateType, operation }) => {
        const initial = await swarmHeader(owner, url, true);
        const unavailable = await jsonBundle(
          store,
          { contentType: "application/json" },
          { offline: true },
        );
        const source = await jsonBundle(
          store,
          { contentType: "application/json" },
          { source: true },
        );
        const app = await jsonBundle(store, appSchema, {
          name: "Reader",
          version: "1.0.0",
          entry: "resources/app.cjs",
          source: { cid: source },
        });
        const schemaCid = (
          await encodeSchema({ contentType: "application/json" })
        ).cid.toString();
        const registryName = `ipab/registry/${schemaCid}`;
        const templateName = "ipab/templates/unavailable";
        const snapshot = {
          ...initial.snapshot,
          names: {
            ...initial.snapshot.names,
            unrelated: CID.parse(unavailable),
            ...(operation === "remove-registry"
              ? { [registryName]: CID.parse(unavailable) }
              : {}),
            ...(operation === "remove-template"
              ? { [templateName]: CID.parse(unavailable) }
              : {}),
          },
          stateBundle: {
            cid: "",
            meta: {
              templatePath: "ipab/templates",
              registryPath: "ipab/registry",
              ...(stateType === legacySwarmStateType
                ? {}
                : { skillPath: "ipab/skills" }),
            },
            ...(stateType === swarmStateType ? { configUrl: url } : {}),
          },
        };
        await changeState(snapshot);
        const read = store.block.get.bind(store.block);
        const get = vi
          .spyOn(store.block, "get")
          .mockImplementation((cid, options) =>
            cid === unavailable
              ? Promise.reject(new Error("Unrelated content is offline"))
              : read(cid, options),
          );
        ports.provide.mockClear();
        let raced = false;
        ports.provide.mockImplementation(
          async (
            store,
            roots,
            _endpoint,
            _fetch,
            _auth,
            retainedRoots = roots,
          ) => {
            await contentCar(store, roots);
            await contentCar(store, retainedRoots);
            if (!raced) {
              raced = true;
              await changeState({
                ...snapshot,
                names: {
                  ...snapshot.names,
                  concurrent: CID.parse(unavailable),
                },
              });
            }
          },
        );
        let published: string | undefined;
        if (operation === "publish")
          published = await publish(owner, app, {
            swarm: url,
            name: "apps/reader",
          });
        else if (operation === "register")
          await setSwarmAssociation(owner, url, {
            schemaCid,
            appCid: app,
            argv: ["%"],
          });
        else if (operation === "remove-registry")
          await removeSwarmAssociation(owner, url, schemaCid);
        else await removeSwarmTemplate(owner, url, "unavailable", unavailable);
        const latest = await swarmHeader(owner, url, true);
        expect(ports.provide).toHaveBeenCalledTimes(2);
        expect(latest.snapshot.names.unrelated?.toString()).toBe(unavailable);
        expect(latest.snapshot.names.concurrent?.toString()).toBe(unavailable);
        expect(
          latest.snapshot.names[
            operation === "publish"
              ? "apps/reader"
              : operation === "remove-template"
                ? templateName
                : registryName
          ]?.toString(),
        ).toBe(
          operation === "publish"
            ? published
            : operation === "register"
              ? app
              : undefined,
        );
        expect(get.mock.calls.some(([cid]) => cid === unavailable)).toBe(false);
        expect(ports.provide.mock.lastCall![1]).toEqual(
          operation === "publish" || operation === "register"
            ? expect.arrayContaining([latest.head.root, app, source])
            : [latest.head.root],
        );
      },
    );
    it("keeps Artifact version history while excluding superseded Publications from the current closure", async () => {
      const first = await jsonBundle(
        store,
        { contentType: "application/json" },
        { version: 1 },
      );
      const baseline = await publish(owner, first, {
        swarm: url,
        name: "notes/versioned",
      });
      const before = await swarmHeader(owner, url, true);
      const second = await jsonBundle(
        store,
        { contentType: "application/json" },
        { version: 2 },
      );
      const target = await publish(owner, second, {
        swarm: url,
        name: "notes/versioned",
        expect: baseline,
      });
      expect(await typedJson(store, target, artifactType)).toMatchObject({
        value: second,
        previous: baseline,
      });
      const latest = await swarmHeader(owner, url, true);
      const closure = await frozenPublicationClosure(store, latest.head.root);
      expect(closure).toEqual(
        expect.arrayContaining([target, second, baseline, first]),
      );
      expect(closure).not.toContain(before.head.root);
      expect(closure).not.toContain(before.stateCid);
    });
    it("manages nested templates with Artifact targets, exact conflicts and Name-only removal", async () => {
      const initial = await swarmHeader(owner, url, true);
      const content = (await snapshotNames(initial))[
        "ipab/templates/node"
      ]!.toString();
      const item = await setSwarmTemplate(owner, url, "team/node", content);
      expect(item).toMatchObject({
        swarm: url,
        templatePath: "ipab/templates",
        selector: "team/node",
        name: "ipab/templates/team/node",
        templateCid: content,
        parameters: { name: { type: "string", required: true } },
      });
      expect(item.targetCid).not.toBe(content);
      expect(
        (await swarmTemplates(owner, url)).map((item) => item.selector),
      ).toContain("team/node");
      expect(await swarmTemplates(owner, url, "team/node")).toEqual([
        { ...item, metaCid: (await swarmHeader(owner, url)).stateCid },
      ]);
      await expect(
        setSwarmTemplate(owner, url, "team/node", content),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
      await expect(
        setSwarmTemplate(owner, url, "team/node", content, content),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
      const next = await setSwarmTemplate(
        owner,
        url,
        "team/node",
        content,
        item.targetCid,
      );
      await expect(
        removeSwarmTemplate(owner, url, "team/node", item.targetCid),
      ).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
      const unpin = vi.spyOn(store, "unpin");
      const removed = await removeSwarmTemplate(
        owner,
        url,
        "team/node",
        next.targetCid,
      );
      expect(removed.targetCid).toBe(next.targetCid);
      expect(unpin).not.toHaveBeenCalled();
      expect(
        (await swarmHeader(owner, url, true)).snapshot.names[removed.name],
      ).toBeUndefined();
      const closure = await frozenPublicationClosure(
        store,
        (await swarmHeader(owner, url)).head.root,
      );
      expect(closure).toContain(content);
      expect(closure).not.toContain(item.targetCid);
      expect(closure).not.toContain(next.targetCid);
      expect(await store.block.get(item.targetCid)).toBeInstanceOf(Uint8Array);
      expect(await store.block.get(next.targetCid)).toBeInstanceOf(Uint8Array);
      await expect(
        removeSwarmTemplate(owner, url, "team/node", next.targetCid),
      ).rejects.toThrow("missing");
      await expect(swarmTemplates(owner, url, "team/node")).rejects.toThrow(
        "not found",
      );
      await expect(
        setSwarmTemplate(owner, url, "x".repeat(250), content),
      ).rejects.toThrow("Name");
    });
    it("reads custom template paths and Names from a coherent cached snapshot, refreshing missing and forced reads", async () => {
      await joined();
      const original = (await swarmTemplates(member, url, "node"))[0]!;
      const initial = await swarmHeader(owner, url, true);
      await changeState({
        ...initial.snapshot,
        stateBundle: {
          cid: initial.stateCid,
          meta: {
            templatePath: "custom/templates",
            registryPath: "custom/apps",
          },
        },
      });
      const custom = await setSwarmTemplate(
        owner,
        url,
        "node",
        original.templateCid,
      );
      const fetcher = member.fetch!;
      member.fetch = vi.fn(() =>
        Promise.reject(new Error("unexpected network read")),
      );
      expect((await swarmTemplates(member, url, "node"))[0]!.name).toBe(
        original.name,
      );
      expect(member.fetch).not.toHaveBeenCalled();
      member.fetch = fetcher;
      member.forceRefresh = true;
      expect((await swarmTemplates(member, url, "node"))[0]).toEqual({
        ...custom,
        metaCid: (await swarmHeader(member, url)).stateCid,
      });
      member.forceRefresh = false;
      const nested = await setSwarmTemplate(
        owner,
        url,
        "team/node",
        original.templateCid,
      );
      expect((await swarmTemplates(member, url, "team/node"))[0]).toEqual({
        ...nested,
        metaCid: (await swarmHeader(member, url)).stateCid,
      });
      expect(
        (await swarmTemplates(member, url)).every((item) =>
          item.name.startsWith("custom/templates/"),
        ),
      ).toBe(true);
    });
    it("rejects exact-type impostors and semantically invalid template parameters without publishing", async () => {
      const { templateSchema } = await import("../src/template-definition.js");
      const badType = await jsonBundle(
        store,
        { contentType: "application/yaml" },
        { version: 1 },
      );
      await expect(
        setSwarmTemplate(owner, url, "wrong", badType),
      ).rejects.toThrow("exact project-template type");
      const badDeclaration = await jsonBundle(store, templateSchema, {
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
          count: { type: "number", default: "not a number" },
        },
      });
      await expect(
        setSwarmTemplate(owner, url, "wrong", badDeclaration),
      ).rejects.toThrow("must be number");
      expect(
        (await swarmHeader(owner, url, true)).snapshot.names[
          "ipab/templates/wrong"
        ],
      ).toBeUndefined();
    });
    it.each(["set", "remove"] as const)(
      "conflicts instead of writing to an obsolete Meta path when HEAD changes during %s",
      async (operation) => {
        const original = (await swarmTemplates(owner, url, "node"))[0]!;
        const initial = await swarmHeader(owner, url, true);
        const state = await writeSnapshot(store, {
          ...initial.snapshot,
          stateBundle: {
            cid: initial.stateCid,
            meta: {
              templatePath: "moved/templates",
              registryPath: "ipab/registry",
            },
          },
        });
        const bytes = dagCbor.encode({
          v: 1,
          state: CID.parse(state),
          previous: CID.parse(initial.head.root),
        });
        const rootCid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
        await store.put(rootCid, bytes);
        let raced = false;
        const headId = String(
          (config().value as Record<string, unknown>).headId,
        );
        fail = async (request) => {
          if (
            !raced &&
            request.method === "PUT" &&
            request.url.endsWith(`/${headId}`)
          ) {
            raced = true;
            const head = variables.get(headId)!;
            head.value = { root: rootCid.toString() };
            head.cid = await valueCid(head.value);
            return Response.json(
              { error: { code: "cas_conflict", message: "changed Meta" } },
              { status: 412 },
            );
          }
          return undefined;
        };
        const edit =
          operation === "set"
            ? setSwarmTemplate(
                owner,
                url,
                "node",
                original.templateCid,
                original.targetCid,
              )
            : removeSwarmTemplate(owner, url, "node", original.targetCid);
        await expect(edit).rejects.toMatchObject({ code: "EDIT_CONFLICT" });
        expect(raced).toBe(true);
        expect(variables.get(headId)!.value).toEqual({
          root: rootCid.toString(),
        });
      },
    );
    it("retries unrelated HEAD contention with exact template removal checks", async () => {
      const original = (await swarmTemplates(owner, url, "node"))[0]!;
      let writes = 0;
      const headId = String((config().value as Record<string, unknown>).headId);
      fail = (request) => {
        if (
          request.method === "PUT" &&
          request.url.endsWith(`/${headId}`) &&
          writes++ === 0
        )
          return Response.json(
            { error: { code: "cas_conflict", message: "retry" } },
            { status: 412 },
          );
        return undefined;
      };
      await removeSwarmTemplate(owner, url, "node", original.targetCid);
      expect(writes).toBe(2);
    });
    it.each(["set", "remove"] as const)(
      "preserves the template Name when HEAD permissions reject %s",
      async (operation) => {
        const original = (await swarmTemplates(owner, url, "node"))[0]!;
        const headId = String(
          (config().value as Record<string, unknown>).headId,
        );
        fail = (request) =>
          request.method === "PUT" && request.url.endsWith(`/${headId}`)
            ? Response.json(
                {
                  error: {
                    code: "forbidden",
                    message: "no HEAD write permission",
                  },
                },
                { status: 403 },
              )
            : undefined;
        await expect(
          operation === "set"
            ? setSwarmTemplate(
                owner,
                url,
                "node",
                original.templateCid,
                original.targetCid,
              )
            : removeSwarmTemplate(owner, url, "node", original.targetCid),
        ).rejects.toMatchObject({ code: "HEAD_UNCONFIRMED" });
        expect(
          (await snapshotNames(await swarmHeader(owner, url, true)))[
            original.name
          ]!.toString(),
        ).toBe(original.targetCid);
      },
    );
    it.each([legacySwarmStateType, previousSwarmStateType, swarmStateType])(
      "retains and provides weak Name dependencies when publishing a known State Bundle as ordinary content (%#)",
      async (stateType) => {
        const payload = await jsonBundle(
          store,
          { contentType: "application/json" },
          { detached: true },
        );
        const state = await jsonBundle(store, stateType, {
          v: stateType === swarmStateType ? 6 : 5,
          ...(stateType === swarmStateType ? { configUrl: url } : {}),
          templatePath: "templates",
          registryPath: "registry",
          ...(stateType === legacySwarmStateType
            ? {}
            : { skillPath: "skills" }),
          names: { detached: payload },
        });
        await publish(owner, state, {
          swarm: url,
          name: "state-copies/detached",
        });
        expect(vi.mocked(pinModule.pinCid).mock.lastCall?.[3]).toEqual(
          expect.arrayContaining([state, payload]),
        );
        expect(ports.provide.mock.lastCall?.[1]).toEqual(
          expect.arrayContaining([state, payload]),
        );
        const header = await swarmHeader(owner, url, true);
        expect(await frozenPublicationClosure(store, header.head.root)).toEqual(
          expect.arrayContaining([state, payload]),
        );
        expect(
          (
            await openBundle(CID.parse(header.stateCid), {
              shallow: true,
              resolveCid: (cid) => store.block.get(cid.toString()),
            })
          ).schemaKey,
        ).toBe(swarmRootSchema.cid.toString());
        expect(header.snapshot.stateBundle?.meta.skillPath).toBe("ipab/skills");
      },
    );
    it("keeps the previous exact v5 skill-capable root on contextual publication without inventing configUrl", async () => {
      const initial = await swarmHeader(owner, url, true);
      await changeState({
        ...initial.snapshot,
        stateBundle: {
          cid: initial.stateCid,
          meta: initial.snapshot.stateBundle!.meta,
        },
      });
      const content = await jsonBundle(
        store,
        { contentType: "application/json" },
        {},
      );
      await publish(owner, content, {
        swarm: url,
        name: "notes/compat",
      });
      const next = await swarmHeader(owner, url, true);
      const bundle = await openBundle(CID.parse(next.stateCid), {
        resolveCid: (cid) => store.block.get(cid.toString()),
      });
      expect(bundle.schemaKey).toBe(previousSwarmStateSchema.cid.toString());
      expect(
        await typedJson(store, next.stateCid, previousSwarmStateType),
      ).toMatchObject({
        v: 5,
        skillPath: "ipab/skills",
      });
      expect(next.snapshot.stateBundle?.configUrl).toBeUndefined();
    });
    it("rejects cross-Swarm v6 roots in public, active, cached and publication contexts", async () => {
      const initial = await swarmHeader(owner, url, true);
      const other = url.replace(/\/[a-f0-9]{16}$/u, "/1111111111111111");
      const foreign = {
        ...initial.snapshot,
        stateBundle: { ...initial.snapshot.stateBundle!, configUrl: other },
      };
      await expect(writeSnapshot(store, foreign, url)).rejects.toThrow(
        "does not match",
      );
      await expect(changeState(foreign)).rejects.toThrow("does not match");
      await expect(sharedSwarmStatus(owner, url)).rejects.toThrow(
        "does not match",
      );
      await expect(swarmHeader(owner, url, true)).rejects.toThrow(
        "does not match",
      );
      const content = await jsonBundle(
        store,
        { contentType: "application/json" },
        {},
      );
      await expect(
        publish(owner, content, {
          swarm: url,
          name: "notes/foreign",
        }),
      ).rejects.toThrow("does not match");
      const state = owner.state!;
      state.saveSwarmHeader(ports.identities.get("owner")!.publicKey, url, {
        head: initial.head,
        snapshot: Buffer.from(dagCbor.encode(foreign)).toString("base64"),
        stateCid: initial.stateCid,
        verifiedAt: Date.now(),
        headId: initial.config.headId,
        epoch: initial.config.epoch,
      });
      await expect(swarmHeader(owner, url)).rejects.toThrow("does not match");
    });
    it("preserves the older exact v5 root on every ordinary write and rejects Skills without a root-config migration bypass", async () => {
      mockSkillRetention();
      const initial = await swarmHeader(owner, url, true);
      const initialNames = await snapshotNames(initial);
      await changeState({
        v: 2,
        names: initialNames,
        stateBundle: {
          cid: initial.stateCid,
          meta: {
            templatePath: "ipab/templates",
            registryPath: "ipab/registry",
          },
        },
      });
      const legacy = await swarmHeader(owner, url, true);
      expect(
        (
          await openBundle(CID.parse(legacy.stateCid), {
            resolveCid: (cid) => store.block.get(cid.toString()),
          })
        ).schemaKey,
      ).toBe(legacySwarmStateSchema.cid.toString());
      await expect(
        swarmSkills(owner, url, ["ipab"], "test-skills"),
      ).rejects.toThrow("new seeded Swarm");
      const standalone = await jsonBundle(store, swarmMetaType, {
        templatePath: "elsewhere",
        registryPath: "elsewhere/apps",
        skillPath: "elsewhere/skills",
      });
      await publish(owner, standalone, { swarm: url, name: "ipab" });
      expect(
        await swarmMeta(owner, await swarmHeader(owner, url, true)),
      ).toEqual(legacy.snapshot.stateBundle!.meta);
      await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
        "Publishing a user Name ipab never overrides",
      );
      const node = initialNames["ipab/templates/node"]!.toString();
      const template = await setSwarmTemplate(owner, url, "compat/node", node);
      await removeSwarmTemplate(owner, url, "compat/node", template.targetCid);
      const type = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      const app = await jsonBundle(store, appSchema, {
        name: "Reader",
        version: "1.0.0",
        entry: "resources/app.cjs",
      });
      await setSwarmAssociation(owner, url, {
        schemaCid: type,
        appCid: app,
        argv: ["%"],
      });
      await removeSwarmAssociation(owner, url, type);
      await pinNameSubscription(owner, legacy.stateCid);
      expect(vi.mocked(pinModule.pinCid).mock.lastCall?.[3]).toEqual(
        expect.arrayContaining([
          legacy.stateCid,
          node,
          initialNames["ipab/skills/global/ipab"]!.toString(),
        ]),
      );
      await publish(owner, legacy.stateCid, { swarm: url, name: "states/old" });
      const next = await swarmHeader(owner, url, true);
      expect(next.snapshot.stateBundle!.meta).toEqual(
        legacy.snapshot.stateBundle!.meta,
      );
      const entry = await typedJson(store, next.stateCid, legacySwarmStateType);
      expect(entry).not.toHaveProperty("skillPath");
      await joined();
      await swarmHeader(member, url);
      const cached = await swarmHeader(member, url);
      expect(cached.source).toBe("cache");
      expect(cached.snapshot.stateBundle!.meta).toEqual(
        legacy.snapshot.stateBundle!.meta,
      );
      await expect(
        swarmSkills(member, url, ["ipab"], "test-skills"),
      ).rejects.toThrow("no in-place root-configuration migration");
    });
    it("discovers exact Skill payloads and frontmatter identities from one selected verified snapshot", async () => {
      const registered = mockSkillRetention();
      const header = await swarmHeader(owner, url, true);
      const cid = (await snapshotNames(header))[
        "ipab/skills/global/ipab"
      ]!.toString();
      expect(await swarmSkills(owner, url, [], "test-skills")).toMatchObject([
        {
          name: "ipab/skills/global/ipab",
          cid,
          identity: "ipab",
        },
      ]);
      expect(
        await swarmSkills(owner, url, ["ipab"], "test-skills"),
      ).toMatchObject([
        {
          name: "ipab/skills/global/ipab",
          cid,
          identity: "ipab",
        },
      ]);
      expect(registered).toHaveBeenCalledWith(
        "test-skills",
        expect.arrayContaining([cid]),
      );
      await expect(
        swarmSkills(owner, url, ["ipab/skills/global/missing"], "test-skills"),
      ).rejects.toThrow("not found");
      const fetcher = vi.fn(owner.fetch);
      owner.fetch = fetcher;
      await expect(
        swarmSkills(owner, url, ["missing-identity"], "test-skills"),
      ).rejects.toThrow("missing-identity");
      expect(
        fetcher.mock.calls.some(([input, init]) =>
          new Request(input, init).url.endsWith(`/${header.config.headId}`),
        ),
      ).toBe(true);
    });
    it("keeps legacy direct Meta readable but does not treat version publication as a root migration", async () => {
      mockSkillRetention();
      const header = await swarmHeader(owner, url, true);
      const seededNames = await snapshotNames(header);
      await changeState({ v: 2, names: seededNames });
      const legacy = await jsonBundle(store, legacySwarmMetaType, {
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
      });
      await changeState({
        v: 2,
        names: { ...seededNames, ipab: CID.parse(legacy) },
      });
      expect(await resolveTemplateSelector(owner, "node", url)).toBe(
        seededNames["ipab/templates/node"]!.toString(),
      );
      expect(await swarmRegistrations(owner, url)).toEqual([]);
      await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
        "new seeded v7 Swarm",
      );
      const migrated = await jsonBundle(store, swarmMetaType, {
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "custom/skills",
      });
      const version = await publish(owner, migrated, {
        swarm: url,
        name: "ipab",
        expect: legacy,
      });
      expect(version).not.toBe(migrated);
      await expect(
        swarmMeta(owner, await swarmHeader(owner, url, true)),
      ).rejects.toThrow("direct typed Meta");
      await changeState({
        ...header.snapshot,
        stateBundle: {
          ...header.snapshot.stateBundle!,
          meta: {
            ...header.snapshot.stateBundle!.meta,
            skillPath: "custom/skills",
          },
        },
      });
      expect(await swarmSkills(owner, url, [], "test-skills")).toEqual([]);
      const cid = seededNames["ipab/skills/global/ipab"]!.toString();
      const artifact = await publish(owner, cid, {
        swarm: url,
        name: "custom/skills/global/ipab",
      });
      expect(artifact).not.toBe(cid);
      expect(
        await swarmSkills(
          owner,
          url,
          ["custom/skills/global/ipab"],
          "test-skills",
        ),
      ).toMatchObject([
        {
          name: "custom/skills/global/ipab",
          cid,
          identity: "ipab",
        },
      ]);
      expect(
        await swarmSkills(owner, url, ["ipab"], "test-skills"),
      ).toMatchObject([
        {
          name: "custom/skills/global/ipab",
          cid,
          identity: "ipab",
        },
      ]);
    });
    it("rejects duplicate install names, non-Skill types and a non-root SKILL.md without invoking any downloaded content", async () => {
      mockSkillRetention();
      const header = await swarmHeader(owner, url, true);
      const cid = (await snapshotNames(header))[
        "ipab/skills/global/ipab"
      ]!.toString();
      await publish(owner, cid, {
        swarm: url,
        name: "ipab/skills/global/alias",
      });
      await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
        "Duplicate Skill",
      );
      const duplicate = (
        await snapshotNames(await swarmHeader(owner, url, true))
      )["ipab/skills/global/alias"]!.toString();
      const wrong = await jsonBundle(
        store,
        { contentType: "application/json" },
        {},
      );
      await publish(owner, wrong, {
        swarm: url,
        name: "ipab/skills/global/alias",
        expect: duplicate,
      });
      await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
        "not an exact Skill",
      );
      const markdownFiles = {
        ".bundle.yaml": JSON.stringify({
          title: "Nested Skill",
          entry: "nested/SKILL.md",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(skillType),
        "nested/SKILL.md":
          "---\nname: nested\ndescription: Invalid entry location\n---\nBody\n",
      };
      const encoded = await encodeBundleCar(
        memoryTree(
          new Map(
            Object.entries(markdownFiles).map(([path, value]) => [
              path,
              new TextEncoder().encode(value),
            ]),
          ),
        ),
      );
      const markdown = encoded.cid.toString();
      try {
        const blocks = await CarBlockIterator.fromIterable(
          streamChunks(encoded.stream),
        );
        for await (const block of blocks)
          await store.put(block.cid, block.bytes);
      } finally {
        await encoded.close();
      }
      const occupied = (
        await snapshotNames(await swarmHeader(owner, url, true))
      )["ipab/skills/global/alias"]!.toString();
      await publish(owner, markdown, {
        swarm: url,
        name: "ipab/skills/global/alias",
        expect: occupied,
      });
      await expect(swarmSkills(owner, url, [], "test-skills")).rejects.toThrow(
        "root SKILL.md",
      );
    });
    it("rejects invalid Meta without breaking ordinary publication or content resolution", async () => {
      const initial = await swarmHeader(owner, url, true);
      await changeState({ v: 2, names: initial.snapshot.names });
      const wrong = await jsonBundle(
        store,
        { contentType: "application/json" },
        { templatePath: "ipab/templates", registryPath: "ipab/registry" },
      );
      await publish(owner, wrong, {
        swarm: url,
        name: "ipab",
      });
      await expect(resolveTemplateSelector(owner, "node", url)).rejects.toThrow(
        "Invalid Swarm Meta",
      );
      await expect(swarmRegistrations(owner, url)).rejects.toThrow(
        "Invalid Swarm Meta",
      );
      const ordinary = await jsonBundle(
        store,
        { contentType: "application/json" },
        { ordinary: true },
      );
      await publish(owner, ordinary, { swarm: url, name: "notes/ordinary" });
      expect(
        (
          await resolveReference(
            owner,
            formatNameReference(url, "notes/ordinary"),
            undefined,
            (value) => value,
          )
        ).cid,
      ).toBe(ordinary);
      await expect(
        swarmMeta(owner, { snapshot: { v: 2, names: {} } }),
      ).rejects.toThrow('Meta Name "ipab" is missing');
    });
    it("shares exact associations with members, preserves Names during CAS retries, and retains registered App sources through removal", async () => {
      await joined();
      const type = {
        contentType: "application/json",
        schema: { type: "object" },
      } as const;
      const schemaCid = (await encodeSchema(type)).cid.toString();
      const source = await jsonBundle(store, type, { source: true });
      const appCid = await jsonBundle(store, appSchema, {
        name: "Reader",
        version: "1.0.0",
        entry: "resources/app.cjs",
        source: { cid: source },
      });
      const named = await jsonBundle(store, type, { named: true });
      const value = { schemaCid, appCid, argv: ["%"] };
      await swarmHeader(member, url);
      ports.provide.mockImplementationOnce(async () => {
        await bindSource(member, named, {
          swarm: url,
          name: "notes/shared",
        });
      });
      expect(await setSwarmAssociation(owner, url, value)).toEqual(value);
      const header = await swarmHeader(owner, url, true);
      const headerNames = await snapshotNames(header);
      expect(headerNames["notes/shared"]?.toString()).toBe(named);
      expect(header.snapshot.stateBundle?.configUrl).toBe(url);
      expect(headerNames[`ipab/registry/${schemaCid}`]?.toString()).toBe(
        appCid,
      );
      expect(await swarmAssociation(member, url, schemaCid)).toEqual(value);
      expect(await swarmRegistrations(member, url)).toEqual([value]);
      expect(await frozenPublicationClosure(store, header.head.root)).toEqual(
        expect.arrayContaining([appCid, source, named]),
      );
      const provided = ports.provide.mock.calls.flatMap(([, roots]) => roots);
      expect(provided).toEqual(expect.arrayContaining([appCid, source]));
      await bindSource(member, named, {
        swarm: url,
        name: "notes/after-registration",
      });
      expect(await swarmRegistrations(member, url)).toEqual([value]);
      const registeredHead = await swarmHeader(owner, url, true);
      const headCid = registeredHead.head.cid;
      await setSwarmAssociation(member, url, value);
      await expect((await pointer(owner, url)).read()).resolves.toHaveProperty(
        "cid",
        headCid,
      );
      await expect(
        setSwarmAssociation(member, url, { ...value, argv: ["--cid", "%"] }),
      ).rejects.toThrow("Custom per-association argv");
      const replacement = await jsonBundle(store, appSchema, {
        name: "Reader next",
        version: "1.0.0",
        entry: "resources/app.cjs",
      });
      await expect(
        setSwarmAssociation(member, url, { ...value, appCid: replacement }),
      ).rejects.toThrow("--replace");
      await setSwarmAssociation(
        member,
        url,
        { ...value, appCid: replacement },
        true,
      );
      expect(await swarmRegistrations(member, url)).toEqual([
        { ...value, appCid: replacement },
      ]);
      await removeSwarmAssociation(member, url, schemaCid);
      expect(await swarmRegistrations(member, url)).toEqual([]);
      await expect(
        removeSwarmAssociation(member, url, schemaCid),
      ).rejects.toThrow("No association");
      const final = await swarmHeader(owner, url, true);
      expect((await snapshotNames(final))["notes/shared"]?.toString()).toBe(
        named,
      );
      const finalClosure = await frozenPublicationClosure(
        store,
        final.head.root,
      );
      expect(finalClosure).not.toContain(appCid);
      expect(finalClosure).not.toContain(source);
      expect(await store.block.get(appCid)).toBeInstanceOf(Uint8Array);
      expect(await store.block.get(source)).toBeInstanceOf(Uint8Array);
    });
    it("connects the selected Swarm source before reading an exact App CID and rejects non-App registry targets", async () => {
      const schemaCid = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      const appCid = await jsonBundle(store, appSchema, {
        name: "Reader",
        version: "1.0.0",
        entry: "resources/app.cjs",
      });
      delete owner.node;
      const read = store.block.get.bind(store.block);
      const get = vi
        .spyOn(store.block, "get")
        .mockImplementation((cid, options) => {
          if (cid === appCid && !owner.node)
            throw new Error(
              "App is unavailable until its Swarm source is connected.",
            );
          return read(cid, options);
        });
      try {
        const association = { schemaCid, appCid, argv: ["%"] };
        await expect(
          setSwarmAssociation(owner, url, association),
        ).resolves.toEqual(association);
        const nonApp = await jsonBundle(
          store,
          { contentType: "application/json" },
          {},
        );
        await expect(
          setSwarmAssociation(
            owner,
            url,
            { ...association, appCid: nonApp },
            true,
          ),
        ).rejects.toThrow("directly reference an App Bundle CID");
        expect(await swarmAssociation(owner, url, schemaCid)).toEqual(
          association,
        );
      } finally {
        get.mockRestore();
      }
    });
    it("uses coherent cached Meta and Names until forced refresh, and rejects legacy registries explicitly without dropping argv", async () => {
      await joined();
      const warm = await swarmHeader(member, url);
      const warmNames = await snapshotNames(warm);
      const original = warmNames["ipab/templates/node"]!.toString();
      const replacement = warmNames["ipab/templates/web-app"]!.toString();
      await bindSource(owner, replacement, {
        swarm: url,
        name: "custom/node",
      });
      const before = await swarmHeader(owner, url, true);
      await changeState({
        v: 2,
        names: await snapshotNames(before),
        stateBundle: {
          cid: before.stateCid,
          meta: { templatePath: "custom", registryPath: "custom-registry" },
        },
      });
      expect(await resolveTemplateSelector(member, "node", url)).toBe(original);
      member.forceRefresh = true;
      expect(await resolveTemplateSelector(member, "node", url)).toBe(
        replacement,
      );
      const latest = await swarmHeader(owner, url, true);
      const schemaCid = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      const stateCid = await writeSnapshot(store, {
        v: 2,
        names: latest.snapshot.names,
        registrations: {
          [schemaCid]: { appCid: CID.parse(original), argv: ["--cid", "%"] },
        },
      });
      const data = dagCbor.encode({
        v: 1,
        state: CID.parse(stateCid),
        previous: CID.parse(latest.head.root),
      });
      const rootCid = CID.createV1(dagCbor.code, await sha256.digest(data));
      await store.put(rootCid, data);
      await (
        await pointer(owner, url)
      ).write(rootCid.toString(), latest.head.cid, uniqueId());
      owner.forceRefresh = true;
      await expect(swarmRegistrations(owner, url)).rejects.toThrow(
        "per-association argv is unsupported",
      );
      const plain = await jsonBundle(
        store,
        { contentType: "application/json" },
        { readable: true },
      );
      await publish(owner, plain, { swarm: url, name: "notes/legacy" });
      expect(
        (
          await resolveReference(
            owner,
            formatNameReference(url, "notes/legacy"),
            undefined,
            (value) => value,
          )
        ).cid,
      ).toBe(plain);
    });
    it.each([false, true])(
      "does not report a half-seeded creation as successful and replays its exact CAR after resource changes (older root=%s)",
      async (olderRoot) => {
        const directory = credentials(owner);
        const before = new Set(await readdir(directory));
        ports.provide.mockRejectedValueOnce(
          new Error("seed upload interrupted"),
        );
        await expect(createSwarm(owner, { alias: "recover" })).rejects.toThrow(
          "Swarm creation incomplete",
        );
        const name = (await readdir(directory)).find(
          (name) => name.startsWith("creation-") && !before.has(name),
        )!;
        const record = await saved(owner, name);
        let seed = object(record.seed, "seed");
        if (olderRoot) {
          const current = await swarmHeader(owner, url, true);
          const currentNames = await snapshotNames(current);
          const names = Object.fromEntries(
            Object.entries(currentNames)
              .filter(([name]) => name.startsWith("ipab/templates/"))
              .map(([name, cid]) => [
                name.replace("ipab/templates/", "ipab/template/"),
                cid.toString(),
              ]),
          );
          const state = await jsonBundle(store, legacySwarmStateType, {
            v: 5,
            templatePath: "ipab/template",
            registryPath: "ipab/registry",
            names,
          });
          const data = dagCbor.encode({ v: 1, state: CID.parse(state) });
          const root = CID.createV1(dagCbor.code, await sha256.digest(data));
          await store.put(root, data);
          const roots = await frozenPublicationClosure(store, root.toString());
          seed = {
            root: root.toString(),
            roots,
            car: Buffer.from(await contentCar(store, roots)).toString("base64"),
          };
          record.seed = seed;
          delete record.stateVersion;
          delete record.configReservationCid;
          delete record.configPublished;
          await replace(owner, record, name);
          const head = variables.get(String(record.headId))!;
          head.value = { root: root.toString() };
          head.cid = await valueCid(head.value);
        }
        expect(typeof seed.car).toBe("string");
        const seeds = vi
          .spyOn(templateSources, "seedTemplateSource")
          .mockRejectedValue(new Error("new CLI resources unavailable"))
          .mockClear();
        const skills = vi
          .spyOn(skillSources, "seedSkillSource")
          .mockRejectedValue(new Error("new Skill seed unavailable"))
          .mockClear();
        try {
          const resumed = await createSwarm(owner, {
            resume: name.slice("creation-".length, -".json".length),
            alias: "recover",
          });
          expect(seeds).not.toHaveBeenCalled();
          expect(skills).not.toHaveBeenCalled();
          expect((await (await pointer(owner, resumed)).read()).root).toBe(
            seed.root,
          );
          const restored = await swarmHeader(owner, resumed, true);
          const restoredNames = await snapshotNames(restored);
          expect(Object.keys(restoredNames)).toHaveLength(olderRoot ? 4 : 5);
          expect(restored.snapshot.stateBundle!.cid).toBe(restored.stateCid);
          expect(await swarmMeta(owner, restored)).toEqual({
            templatePath: olderRoot ? "ipab/template" : "ipab/templates",
            registryPath: "ipab/registry",
            ...(olderRoot ? {} : { skillPath: "ipab/skills" }),
          });
          expect(await resolveTemplateSelector(owner, "node", resumed)).toBe(
            restoredNames[
              olderRoot ? "ipab/template/node" : "ipab/templates/node"
            ]!.toString(),
          );
        } finally {
          seeds.mockRestore();
          skills.mockRestore();
        }
      },
    );
    it("reserves Config before persisting the final seed and allocates only its correctly addressed initial HEAD", async () => {
      const before = new Set(await readdir(credentials(owner)));
      const api = new ScopeClient({
        service: owner.pointerService!,
        signer: ports.identities.get("owner")!,
        fetch: owner.fetch!,
      });
      const create = api.create.bind(api);
      const allocate = vi
        .spyOn(ScopeClient.prototype, "create")
        .mockImplementation(async (scope, value, key) => {
          if (key.endsWith(".head"))
            throw new Error("HEAD allocation interrupted");
          return create(scope, value, key);
        });
      await expect(createSwarm(owner, { alias: "reserved" })).rejects.toThrow(
        "HEAD allocation interrupted",
      );
      allocate.mockRestore();
      const name = (await readdir(credentials(owner))).find(
        (name) => name.startsWith("creation-") && !before.has(name),
      )!;
      const record = await saved(owner, name);
      expect(record.headId).toBeUndefined();
      const configUrl = `${owner.pointerService!}/v1/${String(record.scopeId)}/${String(record.configId)}`;
      expect(variables.get(String(record.configId))!.value).toMatchObject({
        kind: "ipab-config-reservation",
      });
      await expect(sharedSwarmStatus(owner, configUrl)).rejects.toThrow(
        "initializing",
      );
      const seed = object(record.seed, "seed");
      expect(
        (await readSnapshot(store, String(seed.root), configUrl)).stateBundle
          ?.configUrl,
      ).toBe(configUrl);
      const checkpoint = String(seed.car);
      const seeds = vi
        .spyOn(templateSources, "seedTemplateSource")
        .mockRejectedValue(new Error("changed CLI seed"))
        .mockClear();
      const headAllocation = vi
        .spyOn(ScopeClient.prototype, "create")
        .mockImplementation(async (scope, value, key) => {
          if (key.endsWith(".head")) {
            expect(value).toEqual({ root: seed.root });
            expect((await saved(owner, name)).seed).toEqual(seed);
            await readSnapshot(store, String(seed.root), configUrl);
          }
          return create(scope, value, key);
        });
      try {
        expect(
          await createSwarm(owner, {
            resume: name.slice("creation-".length, -".json".length),
            alias: "reserved",
          }),
        ).toBe(configUrl);
        expect(seeds).not.toHaveBeenCalled();
        expect(object((await saved(owner, name)).seed, "seed").car).toBe(
          checkpoint,
        );
        expect(
          (await swarmHeader(owner, configUrl, true)).snapshot.stateBundle
            ?.configUrl,
        ).toBe(configUrl);
      } finally {
        seeds.mockRestore();
        headAllocation.mockRestore();
      }
    });
    it("recovers final Config CAS acknowledgement loss without reallocating or changing saved seed bytes", async () => {
      const before = new Set(await readdir(credentials(owner)));
      const api = new ScopeClient({
        service: owner.pointerService!,
        signer: ports.identities.get("owner")!,
        fetch: owner.fetch!,
      });
      const write = api.write.bind(api);
      const lost = vi
        .spyOn(ScopeClient.prototype, "write")
        .mockImplementation(async (...args) => {
          const result = await write(...args);
          if (args[4].endsWith(".config"))
            throw new Error("Config acknowledgement lost");
          return result;
        });
      await expect(createSwarm(owner)).rejects.toThrow("acknowledgement lost");
      lost.mockRestore();
      const name = (await readdir(credentials(owner))).find(
        (name) => name.startsWith("creation-") && !before.has(name),
      )!;
      const record = await saved(owner, name);
      expect(record.configPublished).toBeUndefined();
      const count = variables.size;
      const resumed = await createSwarm(owner, {
        resume: name.slice("creation-".length, -".json".length),
      });
      expect(variables.size).toBe(count);
      expect((await saved(owner, name)).seed).toEqual(record.seed);
      expect(
        (await swarmHeader(owner, resumed, true)).snapshot.stateBundle
          ?.configUrl,
      ).toBe(resumed);
    });
    it("rejects malformed templates and reports busy or unconfirmed registry writes without publishing a successful result", async () => {
      const schemaCid = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      const appCid = await jsonBundle(store, appSchema, {
        name: "Reader",
        version: "1.0.0",
        entry: "resources/app.cjs",
      });
      const value = { schemaCid, appCid, argv: ["%"] };
      await expect(
        setSwarmAssociation(owner, url, { ...value, argv: ["--cid=%"] }),
      ).rejects.toThrow("Custom per-association argv");
      fail = (request) =>
        request.method === "PUT"
          ? Response.json(
              { error: { code: "cas_conflict", message: "busy" } },
              { status: 412 },
            )
          : undefined;
      await expect(setSwarmAssociation(owner, url, value)).rejects.toThrow(
        "HEAD is busy",
      );
      fail = (request) =>
        request.method === "PUT" ? new Error("transport failed") : undefined;
      await expect(setSwarmAssociation(owner, url, value)).rejects.toThrow(
        "Registry publication unconfirmed",
      );
      fail = undefined;
      expect(await swarmRegistrations(owner, url)).toEqual([]);
    });

    it("TC-C1..C5: manages global and type Skill associations atomically with conflict/idempotency/validation guarantees", async () => {
      mockSkillRetention();
      const buildSkill = async (name: string, description: string) => {
        const files = {
          ".bundle.yaml": JSON.stringify({
            title: name,
            entry: "SKILL.md",
            type: ".bundle-type.yaml",
          }),
          ".bundle-type.yaml": JSON.stringify(skillType),
          "SKILL.md": `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
        };
        const encoded = await encodeBundleCar(
          memoryTree(
            new Map(
              Object.entries(files).map(([path, value]) => [
                path,
                new TextEncoder().encode(value),
              ]),
            ),
          ),
        );
        const cid = encoded.cid.toString();
        try {
          const blocks = await CarBlockIterator.fromIterable(
            streamChunks(encoded.stream),
          );
          for await (const block of blocks)
            await store.put(block.cid, block.bytes);
        } finally {
          await encoded.close();
        }
        return cid;
      };

      const skillA = await buildSkill("alpha", "Alpha description");
      const skillB = await buildSkill("beta", "Beta description");
      const schema1 = (
        await encodeSchema({
          contentType: "application/json",
          schema: { type: "object", properties: { s: { const: 1 } } },
        })
      ).cid.toString();
      const schema2 = (
        await encodeSchema({
          contentType: "application/json",
          schema: { type: "object", properties: { s: { const: 2 } } },
        })
      ).cid.toString();
      const schema3 = (
        await encodeSchema({
          contentType: "application/json",
          schema: { type: "object", properties: { s: { const: 3 } } },
        })
      ).cid.toString();

      // TC-C5: Seed path is ipab/skills/global/ipab, types/ missing returns []
      const initialHeader = await swarmHeader(owner, url, true);
      const initialNames = await snapshotNames(initialHeader);
      expect(initialNames["ipab/skills/global/ipab"]).toBeDefined();
      expect(initialNames["ipab/skills/ipab"]).toBeUndefined();
      expect(await swarmTypeSkills(owner, url)).toEqual([]);

      // TC-C1: legacy flat entry directly under ipab/skills/ is silently ignored
      await bindSource(owner, skillA, {
        swarm: url,
        name: "ipab/skills/legacy-flat",
      });
      expect(await swarmTypeSkills(owner, url)).toEqual([]);
      expect(
        (await swarmSkills(owner, url, [], "test-skills")).map((s) => s.name),
      ).toEqual(["ipab/skills/global/ipab"]);

      // TC-C3: single HEAD CAS multi-target atomic write with dedup + sort
      const headerBefore = await swarmHeader(owner, url, true);
      const set1 = await setSwarmSkill(owner, url, {
        skillCid: skillA,
        global: true,
        types: [schema2, schema1, schema1],
        replace: false,
      });
      expect(set1.changed).toBe(true);
      expect(set1.previousRootCid).toBe(headerBefore.head.root);
      expect(set1.previousHeadCid).toBe(headerBefore.head.cid);
      expect(set1.rootCid).not.toBe(headerBefore.head.root);
      expect(set1.identity).toBe("alpha");
      expect(set1.description).toBe("Alpha description");
      expect(set1.targets).toHaveLength(3);
      expect(set1.targets.every((t) => t.changed)).toBe(true);

      // Idempotent noop
      const setNoop = await setSwarmSkill(owner, url, {
        skillCid: skillA,
        global: true,
        types: [schema1, schema2],
        replace: false,
      });
      expect(setNoop.changed).toBe(false);
      expect(setNoop.headCid).toBe(set1.headCid);
      expect(setNoop.previousHeadCid).toBe(set1.headCid);

      // Conflict without --replace aborts entire batch (exitCode 3, EDIT_CONFLICT)
      await expect(
        setSwarmSkill(owner, url, {
          skillCid: skillB,
          global: false,
          types: [schema1, schema3],
          replace: false,
        }),
      ).rejects.toMatchObject({ exitCode: 3, code: "EDIT_CONFLICT" });
      expect(await swarmTypeSkill(owner, url, schema3)).toBeUndefined();

      // With --replace overwrites schema1 and creates schema3 atomically
      const setReplace = await setSwarmSkill(owner, url, {
        skillCid: skillB,
        global: false,
        types: [schema1, schema3],
        replace: true,
      });
      expect(setReplace.changed).toBe(true);
      expect(
        setReplace.targets.find((t) => t.schemaCid === schema1)?.previousCid,
      ).toBe(skillA);
      expect(
        setReplace.targets.find((t) => t.schemaCid === schema3)?.previousCid,
      ).toBeNull();

      // Partial idempotency: schema1 unchanged, global/beta created
      const setPartial = await setSwarmSkill(owner, url, {
        skillCid: skillB,
        global: true,
        types: [schema1],
        replace: false,
      });
      expect(setPartial.changed).toBe(true);
      expect(
        setPartial.targets.find((t) => t.scope === "global")?.changed,
      ).toBe(true);
      expect(
        setPartial.targets.find((t) => t.schemaCid === schema1)?.changed,
      ).toBe(false);

      // TC-C5: swarmTypeSkills sorted by schemaCid & swarmTypeSkill lookup
      const listedTypes = await swarmTypeSkills(owner, url);
      expect(listedTypes.map((t) => t.schemaCid)).toEqual(
        [schema1, schema2, schema3].sort(),
      );
      expect(await swarmTypeSkill(owner, url, schema1)).toMatchObject({
        schemaCid: schema1,
        cid: skillB,
        identity: "beta",
        description: "Beta description",
      });

      // TC-C2: setSwarmSkill rejects Artifact & non-Skill before CAS
      const artifactCid = await publish(owner, skillA, {
        swarm: url,
        name: "artifacts/skill-a",
      });
      await expect(
        setSwarmSkill(owner, url, {
          skillCid: artifactCid,
          global: false,
          types: [schema1],
          replace: true,
        }),
      ).rejects.toThrow("must directly reference an exact Skill type Bundle");

      // TC-C4: removeSwarmSkill missing target aborts entire batch
      const missingSchema = (
        await encodeSchema({
          contentType: "application/json",
          schema: { type: "object", properties: { s: { const: 99 } } },
        })
      ).cid.toString();
      await expect(
        removeSwarmSkill(owner, url, {
          globalName: "alpha",
          types: [schema1, missingSchema],
        }),
      ).rejects.toMatchObject({ exitCode: 1, code: "SKILL_NOT_FOUND" });
      expect(await swarmTypeSkill(owner, url, schema1)).toBeDefined();

      // Atomic multi-target removal
      const removed = await removeSwarmSkill(owner, url, {
        globalName: "alpha",
        types: [schema1, schema2, schema3],
      });
      expect(removed.changed).toBe(true);
      expect(removed.removed).toHaveLength(4);
      expect(await swarmTypeSkills(owner, url)).toEqual([]);

      // TC-C2: types/* strictly rejects Artifact
      await publish(owner, skillA, {
        swarm: url,
        name: `ipab/skills/types/${schema1}`,
      });
      await expect(swarmTypeSkills(owner, url)).rejects.toThrow(
        "must directly reference an exact Skill type Bundle",
      );
      await expect(swarmTypeSkill(owner, url, schema1)).rejects.toThrow(
        "must directly reference an exact Skill type Bundle",
      );
    });
  },
);

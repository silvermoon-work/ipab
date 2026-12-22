import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import * as dagPb from "@ipld/dag-pb";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { IpfsStore } from "@ipab/ipfs-store";
import type * as StateStorageModule from "../src/state-storage.js";
import type * as IdentityModule from "../src/identity.js";
import type * as BundledSkillsModule from "../src/bundled-skills.js";
import {
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  isLocalSwarm,
  isReservedLocalHost,
} from "../src/config.js";
import { State } from "../src/state.js";
import {
  DaemonService,
  KeyedMutex,
  LOCAL_SWARM_MUTEX_KEY,
  swarmFsMutexKey,
} from "../src/daemon-api.js";
import { doctorDevice } from "../src/doctor.js";
import {
  LOCAL_SWARM_HOLD_OWNER,
  collectLocalSwarmRetentionRoots,
  inspectSwarmStatus,
  localSwarmHoldOwner,
  readSnapshot,
  searchNames,
  swarmHeader,
  syncSwarmTemplates,
  unpublish,
  type SwarmContext,
} from "../src/swarm.js";
import {
  LEGACY_01X_SWARM_ROOT_SCHEMA_CID,
  legacy01xSwarmRootType,
  legacySwarmMetaType,
} from "../src/swarm-meta.js";
import { openBundle } from "@ipab/bundle";
import { CID } from "multiformats/cid";
import { stringify as stringifyYaml } from "yaml";
import { valueCid } from "../src/local-head.js";
import { applyUnixfsMutations } from "../src/unixfs-tree.js";
import { removeSwarmFsPath, setSwarmFsPath } from "../src/swarm-fs.js";
import * as templateSources from "../src/template-source.js";
import * as skillSources from "../src/skill-source.js";
import { seedTemplateNames } from "../src/template-source.js";
import { skillType } from "../src/skill-definition.js";
import { templateSchema } from "../src/template-definition.js";
import { app, cli, content, fixture, schemaCar } from "./helpers.js";

const mockPorts = vi.hoisted(() => ({ enabled: false }));

vi.mock("../src/state-storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof StateStorageModule>();
  return {
    ...actual,
    prepareStateStorage(directory: string, env?: NodeJS.ProcessEnv) {
      if (!mockPorts.enabled) return actual.prepareStateStorage(directory, env);
      mkdirSync(directory, { recursive: true });
      const dbPath = join(directory, "state.sqlite");
      if (!existsSync(dbPath)) writeFileSync(dbPath, "");
      return dbPath;
    },
    openStateStorage(directory: string, env?: NodeJS.ProcessEnv) {
      if (!mockPorts.enabled) return actual.openStateStorage(directory, env);
      mkdirSync(directory, { recursive: true });
      const dbPath = join(directory, "state.sqlite");
      if (!existsSync(dbPath)) writeFileSync(dbPath, "");
      return dbPath;
    },
    verifyStateStorage(directory: string, env?: NodeJS.ProcessEnv) {
      if (!mockPorts.enabled) actual.verifyStateStorage(directory, env);
    },
    verifyStateStorageForDoctor(directory: string, env?: NodeJS.ProcessEnv) {
      if (!mockPorts.enabled)
        return actual.verifyStateStorageForDoctor(directory, env);
      return "marked" as const;
    },
  };
});

vi.mock("../src/identity.js", async (importOriginal) => {
  const actual = await importOriginal<typeof IdentityModule>();
  return {
    ...actual,
    async protectedPath(path: string, directory?: boolean) {
      if (!mockPorts.enabled) return actual.protectedPath(path, directory);
      await lstat(path);
    },
    async protectedPaths(
      paths: readonly { path: string; directory?: boolean }[],
    ) {
      if (!mockPorts.enabled) return actual.protectedPaths(paths);
      for (const item of paths) await lstat(item.path);
    },
  };
});

vi.mock("../src/bundled-skills.js", async (importOriginal) => {
  const actual = await importOriginal<typeof BundledSkillsModule>();
  return {
    ...actual,
    inspectBundledSkills(
      port?: Parameters<typeof BundledSkillsModule.inspectBundledSkills>[0],
    ) {
      if (!mockPorts.enabled) return actual.inspectBundledSkills(port);
      return Promise.resolve({
        status: "not-checked" as const,
        repairable: false,
        message: "No fixture Agents.",
        agents: [],
        targets: [],
      });
    },
  };
});

async function tinySeedFixture(
  title: string,
  entry: string,
  definition: BundleType,
  value: string,
  resources: Record<string, string> = {},
) {
  const manifest = { title, description: "", entry, type: ".bundle-type.yaml" };
  const tree = memoryTree(
    new Map(
      Object.entries({
        ".bundle.yaml": JSON.stringify(manifest),
        ".bundle-type.yaml": JSON.stringify(definition),
        [entry]: value,
        ...resources,
      }).map(([path, text]) => [path, new TextEncoder().encode(text)]),
    ),
  );
  const encoded = await encodeBundleCar(tree);
  try {
    const iterator = await CarBlockIterator.fromIterable(
      streamChunks(encoded.stream),
    );
    const blocks = new Map<string, Uint8Array>();
    for await (const block of iterator)
      blocks.set(block.cid.toString(), block.bytes);
    return { cid: encoded.cid.toString(), tree, manifest, blocks };
  } finally {
    await encoded.close();
  }
}

describe("built-in local Swarm", { tags: ["mock"] }, () => {
  const templates = new Map<
    (typeof seedTemplateNames)[number],
    Awaited<ReturnType<typeof templateSources.seedTemplateSource>>
  >();
  let skill: Awaited<ReturnType<typeof skillSources.seedSkillSource>>;
  let work: Awaited<ReturnType<typeof fixture>>;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    for (const selector of seedTemplateNames) {
      templates.set(
        selector,
        await tinySeedFixture(
          `Local ${selector}`,
          "template.json",
          templateSchema,
          JSON.stringify({
            version: 1,
            root: "project",
            render: { suffix: ".liquid" },
            parameters: {
              name: { type: "string", required: true },
              description: { type: "string", default: "" },
            },
          }),
          { "project/README.md.liquid": `# ${selector}: {{ name }}\n` },
        ),
      );
    }
    skill = await tinySeedFixture(
      "ipab",
      "SKILL.md",
      skillType,
      "---\nname: ipab\ndescription: Local fixture skill\n---\n\n# ipab\n",
    );
  });

  beforeEach(async () => {
    mockPorts.enabled = true;
    vi.spyOn(templateSources, "seedTemplateSource").mockImplementation(
      (selector) => {
        const source = templates.get(selector);
        if (!source)
          return Promise.reject(new Error("Missing local template fixture"));
        return Promise.resolve(source);
      },
    );
    vi.spyOn(skillSources, "seedSkillSource").mockResolvedValue(skill);
    work = await fixture();
    const contentConfig = join(work.root, "content-config.json");
    await writeFile(
      contentConfig,
      JSON.stringify({
        backend: "local",
        dataDir: join(work.root, "blocks"),
      }),
    );
    vi.stubEnv("TASK_CONTENT_CONFIG", contentConfig);
    const isolatedHome = join(work.root, "isolated-home");
    await mkdir(isolatedHome, { recursive: true });
    env = {
      ...process.env,
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
    };
  });

  afterEach(async () => {
    mockPorts.enabled = false;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await work.cleanup();
  });

  function localContext(store: IpfsStore, state?: State): SwarmContext {
    return {
      store,
      ...(state ? { state } : {}),
      env,
      stateDir: work.stateDir,
      fetch: () => {
        throw new Error("Unexpected network request for local Swarm");
      },
      ensureDaemon: () => {
        throw new Error("Unexpected daemon activation for local Swarm");
      },
    };
  }

  it(
    "supports list, templates, skills, publish, get, pin, search, register, status, members, and unpublish locally",
    { timeout: 20_000 },
    async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
        throw new Error("Network must not be called for local Swarm");
      });

      // 1. swarm list shows local as default without triggering lazy initialization
      const listedJson = await cli(work.stateDir, ["swarm", "list", "--json"], {
        env,
      });
      expect(listedJson.code, listedJson.err).toBe(0);
      expect(JSON.parse(listedJson.out)).toEqual({
        swarms: [
          {
            configUrl: LOCAL_SWARM_URL,
            alias: LOCAL_SWARM_ALIAS,
            local: true,
          },
        ],
        savedCurrent: null,
        effectiveCurrent: LOCAL_SWARM_URL,
        source: "default",
      });

      const stateBeforeInit = new State(work.stateDir);
      expect(stateBeforeInit.localSwarmHead()).toBeUndefined();
      expect(stateBeforeInit.swarms()).toEqual([]);
      stateBeforeInit.close();

      // 2. template list triggers lazy seed and lists all 4 bundled templates
      const templatesRes = await cli(
        work.stateDir,
        ["template", "list", "--json"],
        { env },
      );
      expect(templatesRes.code, templatesRes.err).toBe(0);
      const templateItems = (
        JSON.parse(templatesRes.out) as { items: { selector: string }[] }
      ).items;
      expect(templateItems.map((item) => item.selector).sort()).toEqual(
        [...seedTemplateNames].sort(),
      );

      const stateAfterInit = new State(work.stateDir);
      const seededHead = stateAfterInit.localSwarmHead();
      expect(seededHead).toBeDefined();
      stateAfterInit.close();

      // 3. skill list lists the bundled ipab skill
      const skills = await cli(work.stateDir, ["skill", "list", "--json"], {
        env,
      });
      expect(skills.code, skills.err).toBe(0);
      const skillPayload = JSON.parse(skills.out) as {
        items: { name: string; identity: string }[];
      };
      expect(skillPayload.items.map((item) => item.name)).toContain(
        "ipab/skills/global/ipab",
      );
      expect(skillPayload.items.map((item) => item.name)).not.toContain(
        "ipab/skills/ipab",
      );

      // 4. fs set / fs get / update cycle (and pin is removed with exit 2)
      const note = await content(work.store, "local-note-v1", {
        title: "Local Hello",
        description: "Single-machine local swarm note",
      });
      const noteV2 = await content(work.store, "local-note-v2", {
        title: "Local Hello Updated",
        description: "Updated local note",
      });

      const published = await cli(
        work.stateDir,
        ["fs", "set", "notes/hello", note.root, "--json"],
        { env },
      );
      expect(published.code, published.err).toBe(0);
      const boundCid = (JSON.parse(published.out) as { cid: string }).cid;
      expect(boundCid).toBe(note.root);

      const getDir = join(work.root, "out-get");
      const fetched = await cli(
        work.stateDir,
        ["fs", "get", "ipab:///notes/hello", "--output", getDir, "--json"],
        { env },
      );
      expect(fetched.code, fetched.err).toBe(0);
      expect(JSON.parse(fetched.out)).toMatchObject({
        cid: note.root,
        targetCid: note.root,
        destination: getDir,
      });

      // 5. pin command was removed (exit 2)
      const pinned = await cli(
        work.stateDir,
        ["pin", "ipab://local/notes/hello", "--json"],
        { env },
      );
      expect(pinned.code).toBe(2);

      const republished = await cli(
        work.stateDir,
        [
          "fs",
          "set",
          "notes/hello",
          noteV2.root,
          "--expect",
          boundCid,
          "--json",
        ],
        { env },
      );
      expect(republished.code, republished.err).toBe(0);
      const boundCidV2 = (JSON.parse(republished.out) as { cid: string }).cid;
      expect(boundCidV2).toBe(noteV2.root);
      expect(boundCidV2).not.toBe(boundCid);

      // 6. fs search and fs search --all-swarms both hit local Swarm content
      for (const args of [
        ["fs", "search", "notes/hello", "--json"],
        ["fs", "search", "notes/hello", "--all-swarms", "--json"],
      ]) {
        const searched = await cli(work.stateDir, args, { env });
        expect(searched.code, searched.err).toBe(0);
        const parsed = JSON.parse(searched.out) as {
          matches: { name: string; swarm: string; alias: string | null }[];
        };
        expect(parsed.matches).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: "notes/hello",
              swarm: LOCAL_SWARM_URL,
              alias: LOCAL_SWARM_ALIAS,
            }),
          ]),
        );
      }

      // 7. register set / register list
      const encodedNoteSchema = await encodeSchema(noteV2.definition);
      const echoApp = await app(
        work.store,
        `process.exit(0);`,
        schemaCar(
          [encodedNoteSchema.cid],
          [{ cid: encodedNoteSchema.cid, bytes: encodedNoteSchema.bytes }],
        ),
      );

      const regSet = await cli(
        work.stateDir,
        ["binding", "set", noteV2.schema, echoApp, "--json"],
        { env },
      );
      expect(regSet.code, regSet.err).toBe(0);

      const regList = await cli(work.stateDir, ["binding", "list", "--json"], {
        env,
      });
      expect(regList.code, regList.err).toBe(0);
      expect(JSON.parse(regList.out)).toMatchObject({
        swarms: [
          {
            configUrl: LOCAL_SWARM_URL,
            items: [{ schemaCid: noteV2.schema, appCid: echoApp }],
          },
        ],
      });

      // 8. swarm status and swarm members work purely locally
      const status = await cli(work.stateDir, ["swarm", "status", "--json"], {
        env,
      });
      expect(status.code, status.err).toBe(0);
      expect(JSON.parse(status.out)).toMatchObject({
        mode: "local",
        configUrl: LOCAL_SWARM_URL,
        properties: {
          name: "Local",
          description: "Built-in single-machine Swarm",
        },
        local: {
          templates: seedTemplateNames.length,
          skills: 1,
          globalSkills: 1,
          typeSkills: 0,
          registrations: 1,
        },
      });

      const members = await cli(
        work.stateDir,
        ["swarm", "member", "list", "--json"],
        { env },
      );
      expect(members.code, members.err).toBe(0);
      expect(JSON.parse(members.out)).toMatchObject({
        mode: "local",
        configUrl: LOCAL_SWARM_URL,
        members: [expect.objectContaining({ role: "owner", pivot: false })],
      });

      // 9. unpublish removes the Name cleanly
      const removed = await unpublish(localContext(work.store), {
        swarm: LOCAL_SWARM_URL,
        name: "notes/hello",
        expect: boundCidV2,
      });
      expect(removed).toEqual({
        name: "notes/hello",
        targetCid: boundCidV2,
      });

      // Zero network requests and zero HOME identity created throughout the entire workflow
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(existsSync(join(env.HOME!, ".ipab", "identity"))).toBe(false);
    },
  );

  it("enforces reserved alias, .invalid host, and remote-only command rejections", async () => {
    expect(isLocalSwarm(LOCAL_SWARM_URL)).toBe(true);
    expect(isReservedLocalHost(LOCAL_SWARM_URL)).toBe(true);
    expect(isReservedLocalHost("https://sub.invalid/v1/a/b")).toBe(true);
    expect(
      isReservedLocalHost(
        "https://pointer.example/v1/1111111111111111/2222222222222222",
      ),
    ).toBe(false);

    const remoteUrl =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const invalidUrl =
      "https://foo.invalid/v1/1111111111111111/2222222222222222";

    // CLI rejections
    for (const args of [
      ["swarm", "set", "local", remoteUrl],
      ["swarm", "set", "foo", LOCAL_SWARM_URL],
      ["swarm", "set", "foo", invalidUrl],
      ["swarm", "remove", "local"],
      ["swarm", "remove", LOCAL_SWARM_URL],
      ["swarm", "update", "--name", "Renamed"],
      ["swarm", "request", "local"],
      ["swarm", "export", "--output", join(work.root, "req.json")],
      ["swarm", "approve", join(work.root, "req.json"), "--yes"],
      ["swarm", "exclude", "A".repeat(43), "--yes"],
      ["swarm", "resume"],
      ["swarm", "profile", "--pivot", "true"],
      ["swarm", "pivot", "grant", "A".repeat(43), "--yes"],
      ["swarm", "create", "--alias", "local"],
    ]) {
      const res = await cli(work.stateDir, args, { env });
      expect(res.code, `Expected failure for ${args.join(" ")}`).not.toBe(0);
    }

    // Direct API rejections
    const state = new State(work.stateDir);
    expect(() => state.registerSwarm(LOCAL_SWARM_URL, "foo")).toThrow(
      /reserved \.invalid/,
    );
    expect(() => state.registerSwarm(invalidUrl, "foo")).toThrow(
      /reserved \.invalid/,
    );
    expect(() => state.registerSwarm(remoteUrl, "local")).toThrow(/reserved/);
    expect(() => {
      state.checkSwarmAlias("local");
    }).toThrow(/reserved/);
    expect(() => state.removeSwarm("local")).toThrow(/Cannot remove/);
    state.close();
  });

  it("retries cleanly on concurrent CAS conflicts without losing writes", async () => {
    const state = new State(work.stateDir);
    try {
      const a = await content(work.store, "payload-a", { title: "A" });
      const b = await content(work.store, "payload-b", { title: "B" });
      const ctx = localContext(work.store, state);

      // Seed local swarm first
      await inspectSwarmStatus(ctx, LOCAL_SWARM_URL);

      // Inject a single CAS conflict on the first compareAndSwap call by advancing HEAD mid-flight
      const realCas = state.compareAndSwapLocalSwarmHead.bind(state);
      let injected = false;
      vi.spyOn(state, "compareAndSwapLocalSwarmHead").mockImplementation(
        (expected, next) => {
          if (!injected) {
            injected = true;
            // Simulate another writer winning the race before our CAS
            return false;
          }
          return realCas(expected, next);
        },
      );

      const [resA, resB] = await Promise.all([
        setSwarmFsPath(ctx, LOCAL_SWARM_URL, "concurrent/a", a.root),
        setSwarmFsPath(ctx, LOCAL_SWARM_URL, "concurrent/b", b.root),
      ]);
      expect(resA.cid).toBeTruthy();
      expect(resB.cid).toBeTruthy();
      expect(injected).toBe(true);

      const searched = await searchNames(
        ctx,
        "concurrent/",
        [{ cid: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS }],
        { kind: "bundle" },
      );
      expect(searched.matches.map((m) => m.name).sort()).toEqual([
        "concurrent/a",
        "concurrent/b",
      ]);

      // Store retention hold protects the committed HEAD across GC
      const committed = state.localSwarmHead()!;
      expect(committed).toBeDefined();
      await expect(
        work.store.confirmRetained(LOCAL_SWARM_HOLD_OWNER, [committed.headCid]),
      ).resolves.toBeUndefined();
    } finally {
      state.close();
    }
  }, 20000);

  it("keeps doctor strictly read-only on a fresh directory and accepts explicit swarm.default = local", async () => {
    const freshState = join(work.root, "doctor-fresh-state");
    await mkdir(env.HOME!, { recursive: true });
    const report = await doctorDevice(freshState, env, {
      tty: false,
      confirm: () => Promise.resolve(false),
      fetch: () => Promise.reject(new Error("offline")),
    });
    expect(existsSync(freshState)).toBe(false);
    expect(report.checks.find((c) => c.id === "state")?.status).toBe("missing");

    // After explicitly selecting `local` via `swarm use local`, doctor still reports valid state/registry
    const useLocal = await cli(work.stateDir, ["swarm", "use", "local"], {
      env,
    });
    expect(useLocal.code, useLocal.err).toBe(0);
    const afterUse = await doctorDevice(work.stateDir, env, {
      tty: false,
      confirm: () => Promise.resolve(false),
      fetch: () => Promise.reject(new Error("offline")),
    });
    expect(afterUse.checks.find((c) => c.id === "state")?.status).toBe("ok");
    expect(
      afterUse.checks.find((c) => c.id === "swarm-registry")?.status,
    ).not.toBe("invalid");
  }, 20000);

  it("switches cleanly between remote Swarms and local without implicit fallback", async () => {
    const remoteUrl =
      "https://pointer.example/v1/1111111111111111/2222222222222222";
    const initState = new State(work.stateDir);
    initState.registerSwarm(remoteUrl, "work");
    initState.setConfig("swarm.default", remoteUrl);
    initState.close();

    // First remote registration sets swarm.default to the remote Swarm
    const state = new State(work.stateDir);
    expect(state.config({ includeSecrets: false })["swarm.default"]).toBe(
      remoteUrl,
    );
    expect(state.swarms()).toEqual([{ cid: remoteUrl, alias: "work" }]);
    expect(state.allSwarms()).toEqual([
      { cid: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS, local: true },
      { cid: remoteUrl, alias: "work" },
    ]);
    state.close();

    // ipab:///... must strictly target `work` (not fall back to `local`)
    const remoteGet = await cli(
      work.stateDir,
      ["fs", "get", "ipab:///notes/hello"],
      { env },
    );
    expect(remoteGet.code).not.toBe(0);
    expect(remoteGet.err).not.toContain('built-in "local" Swarm');

    // Explicit `swarm use local` switches back to local
    const backToLocal = await cli(work.stateDir, ["swarm", "use", "local"], {
      env,
    });
    expect(backToLocal.code, backToLocal.err).toBe(0);

    const status = await cli(work.stateDir, ["swarm", "status", "--json"], {
      env,
    });
    expect(status.code, status.err).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ mode: "local" });
  }, 20000);

  it("opens already-initialized State without write locks via PRAGMA user_version and initializes user_version=0 databases", () => {
    const first = new State(work.stateDir);
    const originalIdentity = first.identity;
    try {
      expect(first.db.prepare("PRAGMA user_version").get()?.user_version).toBe(
        1,
      );

      // Hold an exclusive write lock on first while opening a second State instance.
      first.db.exec("BEGIN IMMEDIATE");
      try {
        const fast = new State(work.stateDir);
        try {
          expect(fast.identity).toBe(originalIdentity);
        } finally {
          fast.close();
        }
      } finally {
        first.db.exec("ROLLBACK");
      }

      // Resetting user_version=0 re-runs idempotent initialization and sets user_version to 1.
      first.db.exec("PRAGMA user_version = 0");
    } finally {
      first.close();
    }
    const migrated = new State(work.stateDir);
    try {
      expect(migrated.identity).toBe(originalIdentity);
      expect(
        migrated.db.prepare("PRAGMA user_version").get()?.user_version,
      ).toBe(1);
    } finally {
      migrated.close();
    }
  });

  it("propagates stageBlocks failures cleanly during concurrent local Swarm seeding without persisting partial HEAD", async () => {
    const state = new State(work.stateDir);
    try {
      vi.spyOn(work.store, "stageBlocks").mockRejectedValueOnce(
        new Error("simulated seed stage failure"),
      );
      await expect(
        inspectSwarmStatus(
          {
            stateDir: work.stateDir,
            state,
            store: work.store,
            env,
            syncInterval: 60,
          },
          LOCAL_SWARM_URL,
        ),
      ).rejects.toThrow("simulated seed stage failure");
      expect(state.localSwarmHead()).toBeUndefined();
    } finally {
      state.close();
    }
  });

  it("stages blocks across ensureLocalSwarm, setSwarmFsPath, and removeSwarmFsPath to survive concurrent store.gc() (ARCH-020)", async () => {
    const state = new State(work.stateDir);
    try {
      const ctx = localContext(work.store, state);
      const rawPutSpy = vi.spyOn(work.store, "put");
      const origStageBlocks = work.store.stageBlocks.bind(work.store);
      let gcTriggeredDuringStage = 0;
      vi.spyOn(work.store, "stageBlocks").mockImplementation(
        async (session, blocks, options) => {
          await origStageBlocks(session, blocks, options);
          // Simulate concurrent POST /v1/store/gc right after staging blocks,
          // before retain/HEAD commit finishes.
          gcTriggeredDuringStage++;
          await work.store.gc();
        },
      );

      // 1. ensureLocalSwarm initializes via stageBlocks and survives mid-init gc().
      const status = await inspectSwarmStatus(ctx, LOCAL_SWARM_URL);
      expect(status.mode).toBe("local");
      expect(gcTriggeredDuringStage).toBeGreaterThan(0);

      // Prepare a pinned target block for setSwarmFsPath (--cid path).
      const note = await content(work.store, "gc-race-note", {
        title: "GC Race Note",
      });
      await work.store.pin(note.root);
      rawPutSpy.mockClear();
      const stageCountBeforeSet = gcTriggeredDuringStage;

      // 2. setSwarmFsPath uses commitSwarmPaths auto-staging and survives concurrent gc().
      const setRes = await setSwarmFsPath(
        ctx,
        LOCAL_SWARM_URL,
        "notes/gc-race",
        note.root,
      );
      expect(setRes.changed).toBe(true);
      expect(gcTriggeredDuringStage).toBeGreaterThan(stageCountBeforeSet);
      expect(rawPutSpy).not.toHaveBeenCalled();

      // 3. removeSwarmFsPath uses commitSwarmPaths auto-staging and survives concurrent gc().
      const stageCountBeforeRm = gcTriggeredDuringStage;
      const rmRes = await removeSwarmFsPath(
        ctx,
        LOCAL_SWARM_URL,
        "notes/gc-race",
      );
      expect(rmRes.changed).toBe(true);
      expect(gcTriggeredDuringStage).toBeGreaterThan(stageCountBeforeRm);
      expect(rawPutSpy).not.toHaveBeenCalled();
    } finally {
      state.close();
    }
  });
});

describe(
  "built-in local Swarm (release-e2e)",
  { tags: ["release-e2e"] },
  () => {
    let work: Awaited<ReturnType<typeof fixture>>;
    let env: NodeJS.ProcessEnv;

    beforeEach(async () => {
      work = await fixture();
      const contentConfig = join(work.root, "content-config.json");
      await writeFile(
        contentConfig,
        JSON.stringify({
          backend: "local",
          dataDir: join(work.root, "blocks"),
        }),
      );
      vi.stubEnv("TASK_CONTENT_CONFIG", contentConfig);
      const isolatedHome = join(work.root, "isolated-home");
      await mkdir(isolatedHome, { recursive: true });
      env = {
        ...process.env,
        HOME: isolatedHome,
        USERPROFILE: isolatedHome,
      };
    });

    afterEach(async () => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      await work.cleanup();
    });

    it(
      "works out of the box with real builtin CAR seeds and subprocess app open without HOME identity, Kubo, daemon, or network",
      { timeout: 60_000 },
      async () => {
        const fetchSpy = vi
          .spyOn(globalThis, "fetch")
          .mockImplementation(() => {
            throw new Error("Network must not be called for local Swarm");
          });

        const templates = await cli(
          work.stateDir,
          ["template", "list", "--json"],
          { env },
        );
        expect(templates.code, templates.err).toBe(0);
        const templateItems = (
          JSON.parse(templates.out) as { items: { selector: string }[] }
        ).items;
        expect(templateItems.map((item) => item.selector).sort()).toEqual(
          [...seedTemplateNames].sort(),
        );

        const skills = await cli(work.stateDir, ["skill", "list", "--json"], {
          env,
        });
        expect(skills.code, skills.err).toBe(0);
        const skillPayload = JSON.parse(skills.out) as {
          items: { name: string; identity: string }[];
        };
        expect(skillPayload.items.map((item) => item.name)).toContain(
          "ipab/skills/global/ipab",
        );

        const note = await content(work.store, "local-note-e2e", {
          title: "Local E2E Hello",
          description: "Single-machine local swarm E2E note",
        });
        const published = await cli(
          work.stateDir,
          ["fs", "set", "notes/hello", note.root, "--json"],
          { env },
        );
        expect(published.code, published.err).toBe(0);

        const openMarker = join(work.root, "open-marker.txt");
        const encodedNoteSchema = await encodeSchema(note.definition);
        const echoApp = await app(
          work.store,
          `require("node:fs").writeFileSync(${JSON.stringify(openMarker)}, "opened:" + process.argv[2]);`,
          schemaCar(
            [encodedNoteSchema.cid],
            [{ cid: encodedNoteSchema.cid, bytes: encodedNoteSchema.bytes }],
          ),
        );

        const regSet = await cli(
          work.stateDir,
          ["binding", "set", note.schema, echoApp, "--json"],
          { env },
        );
        expect(regSet.code, regSet.err).toBe(0);

        const opened = await cli(
          work.stateDir,
          ["open", "ipab:///notes/hello"],
          {
            env,
          },
        );
        expect(opened.code, opened.err).toBe(0);
        expect(await readFile(openMarker, "utf8")).toBe(`opened:${note.root}`);

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(existsSync(join(env.HOME!, ".ipab", "identity"))).toBe(false);
      },
    );

    it("TC-M2: counts globalSkills and typeSkills separately in swarm status and ignores legacy flat entries", async () => {
      const note = await content(work.store, "status-count-note", {
        title: "Count Note",
        description: "For status counting",
      });
      const seededSkills = await cli(
        work.stateDir,
        ["skill", "list", "--json"],
        { env },
      );
      expect(seededSkills.code, seededSkills.err).toBe(0);
      const seedCid = (
        JSON.parse(seededSkills.out) as {
          items: { name: string; cid: string }[];
        }
      ).items.find((item) => item.name === "ipab/skills/global/ipab")!.cid;

      // Add a second global entry, one type entry, and one legacy flat entry under ipab/skills/
      const setSecondGlobal = await cli(
        work.stateDir,
        ["fs", "set", "ipab/skills/global/second", seedCid, "--json"],
        { env },
      );
      expect(setSecondGlobal.code, setSecondGlobal.err).toBe(0);
      const setType = await cli(
        work.stateDir,
        ["skill", "set", seedCid, "--schema", note.schema, "--json"],
        { env },
      );
      expect(setType.code, setType.err).toBe(0);
      const setLegacy = await cli(
        work.stateDir,
        ["fs", "set", "ipab/skills/legacy-flat", seedCid, "--json"],
        { env },
      );
      expect(setLegacy.code, setLegacy.err).toBe(0);

      const textStatus = await cli(work.stateDir, ["swarm", "status"], { env });
      expect(textStatus.code, textStatus.err).toBe(0);
      expect(textStatus.out).toContain("Skills: 3 [global: 2, types: 1]");

      const jsonStatus = await cli(
        work.stateDir,
        ["swarm", "status", "--json"],
        { env },
      );
      expect(jsonStatus.code, jsonStatus.err).toBe(0);
      expect(JSON.parse(jsonStatus.out)).toMatchObject({
        mode: "local",
        local: {
          skills: 3,
          globalSkills: 2,
          typeSkills: 1,
        },
      });
    });

    it("isolates local-swarm retention owners across distinct stateDirs sharing one IpfsStore", async () => {
      const stateDirA = join(work.root, "shared-store-state-a");
      const stateDirB = join(work.root, "shared-store-state-b");

      const stateA = new State(stateDirA, env);
      const stateB = new State(stateDirB, env);
      try {
        const ctxA: SwarmContext = {
          store: work.store,
          env,
          stateDir: stateDirA,
          state: stateA,
          fetch: () => Promise.reject(new Error("offline")),
        };
        const ctxB: SwarmContext = {
          store: work.store,
          env,
          stateDir: stateDirB,
          state: stateB,
          fetch: () => Promise.reject(new Error("offline")),
        };

        const diagNote = await content(work.store, "diag-flow", {
          title: "Diagram Flow",
          description: "Stored under diagrams",
        });
        const runNote = await content(work.store, "run-out", {
          title: "Run Output",
          description: "Stored under runs",
        });
        await setSwarmFsPath(
          ctxA,
          LOCAL_SWARM_URL,
          "diagrams/flow",
          diagNote.root,
        );
        await setSwarmFsPath(ctxA, LOCAL_SWARM_URL, "runs/r1", runNote.root);

        // Mirror daemon-registry holding a direct (non-recursive) pin on stateA's head_cid
        const headA = stateA.localSwarmHead()!.headCid;
        await work.store.retainDirect("daemon-registry:mock", [headA]);
        await work.store.confirmDirectRetained("daemon-registry:mock", [headA]);

        // Second independent stateDir initializes and writes to the same shared store
        const noteB = await content(work.store, "other-note", {
          title: "Other State Note",
          description: "From stateDirB",
        });
        await setSwarmFsPath(ctxB, LOCAL_SWARM_URL, "notes/b", noteB.root);

        // GC must NOT delete stateDirA's diagrams/ or runs/ subtrees
        await work.store.gc();

        const extraNote = await content(work.store, "after-gc-note", {
          title: "After GC",
          description: "Must succeed without missing_block deadlock",
        });
        await expect(
          setSwarmFsPath(
            ctxA,
            LOCAL_SWARM_URL,
            "uml-preview/order-checkout",
            extraNote.root,
          ),
        ).resolves.toBeTruthy();
      } finally {
        stateA.close();
        stateB.close();
      }
    }, 20000);

    it("detects and repairs missing local-swarm subtree blocks and poisoned intents via doctor --fix", async () => {
      const state = new State(work.stateDir, env);
      try {
        const ctx: SwarmContext = {
          store: work.store,
          env,
          stateDir: work.stateDir,
          state,
          fetch: () => Promise.reject(new Error("offline")),
        };
        const keepNote = await content(work.store, "keep-app", {
          title: "Keep App",
          description: "Intact entry",
        });
        const diagNote = await content(work.store, "broken-diag", {
          title: "Broken Diagram",
          description: "Will lose directory block",
        });
        const runNote = await content(work.store, "broken-run", {
          title: "Broken Run",
          description: "Will lose directory block",
        });

        await setSwarmFsPath(ctx, LOCAL_SWARM_URL, "apps/keep", keepNote.root);
        await setSwarmFsPath(
          ctx,
          LOCAL_SWARM_URL,
          "diagrams/order-checkout",
          diagNote.root,
        );
        await setSwarmFsPath(ctx, LOCAL_SWARM_URL, "runs/run-1", runNote.root);

        // Corrupt local blockstore by deleting the top-level /diagrams and /runs directory blocks
        const headCid = state.localSwarmHead()!.headCid;
        const headBytes = await work.store.block.get(headCid);
        const headNode = dagPb.decode(headBytes);
        const diagramsCid = headNode.Links.find((l) => l.Name === "diagrams")!
          .Hash.toV1()
          .toString();
        const runsCid = headNode.Links.find((l) => l.Name === "runs")!
          .Hash.toV1()
          .toString();

        const blocksDir = join(work.store.configuration.dataDir, "blocks");
        await rm(join(blocksDir, diagramsCid));
        await rm(join(blocksDir, runsCid));

        // Simulate failed write & failed rm leaving poisoned intents/pin-pending
        const nextNote = await content(work.store, "blocked-write", {
          title: "Blocked Write",
          description: "Fails before repair",
        });
        await expect(
          setSwarmFsPath(
            ctx,
            LOCAL_SWARM_URL,
            "uml-preview/order-checkout",
            nextNote.root,
          ),
        ).rejects.toThrow(/missing_block|Retention hints are unfinished/i);
        await expect(
          unpublish(ctx, {
            swarm: LOCAL_SWARM_URL,
            name: "diagrams",
            expect: diagramsCid,
          }),
        ).rejects.toThrow(/missing_block|Retention hints are unfinished/i);

        // Also seed a broken intent under legacy unscoped LOCAL_SWARM_HOLD_OWNER
        await expect(
          work.store.retain(LOCAL_SWARM_HOLD_OWNER, [headCid]),
        ).rejects.toThrow(/Retention hints are unfinished/i);
      } finally {
        state.close();
      }

      // Close store before running doctorDevice (which opens its own store)
      await work.store.close();

      // 1. Read-only doctor must report local-swarm as invalid and repairable
      const diagReport = await doctorDevice(work.stateDir, env, {
        tty: false,
        confirm: () => Promise.resolve(false),
        fetch: () => Promise.reject(new Error("offline")),
      });
      const localCheck = diagReport.checks.find((c) => c.id === "local-swarm");
      expect(localCheck).toBeDefined();
      expect(localCheck?.status).toBe("invalid");
      expect(localCheck?.repairable).toBe(true);
      expect(localCheck?.message).toContain("diagrams");
      expect(localCheck?.message).toContain("runs");

      // 2. doctor --fix --yes repairs dangling links and cleans poisoned intents
      const fixedReport = await doctorDevice(work.stateDir, env, {
        fix: true,
        yes: true,
        tty: false,
        confirm: () => Promise.resolve(true),
        fetch: () => Promise.reject(new Error("offline")),
      });
      expect(
        fixedReport.checks.find((c) => c.id === "local-swarm")?.status,
      ).toBe("ok");
      expect(
        fixedReport.repairs.some(
          (r) => r.id === "local-swarm" && r.status === "completed",
        ),
      ).toBe(true);

      // 3. Reopen store/state: intact /apps/keep survives, writes & GC succeed again
      const { IpfsStore: StoreCtor } = await import("@ipab/ipfs-store");
      const reopenedStore = new StoreCtor({
        dataDir: work.store.configuration.dataDir,
      });
      const reopenedState = new State(work.stateDir, env);
      try {
        const reopenedCtx: SwarmContext = {
          store: reopenedStore,
          env,
          stateDir: work.stateDir,
          state: reopenedState,
          fetch: () => Promise.reject(new Error("offline")),
        };
        const afterFixNote = await content(reopenedStore, "after-fix", {
          title: "After Fix",
          description: "Write succeeds after doctor repair",
        });
        await expect(
          setSwarmFsPath(
            reopenedCtx,
            LOCAL_SWARM_URL,
            "uml-preview/order-checkout",
            afterFixNote.root,
          ),
        ).resolves.toBeTruthy();

        const appsSearch = await searchNames(
          reopenedCtx,
          "apps/",
          [{ cid: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS }],
          { kind: "bundle" },
        );
        expect(appsSearch.matches.map((m) => m.name)).toContain("apps/keep");

        const umlSearch = await searchNames(
          reopenedCtx,
          "uml-preview/",
          [{ cid: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS }],
          { kind: "bundle" },
        );
        expect(umlSearch.matches.map((m) => m.name)).toContain(
          "uml-preview/order-checkout",
        );

        const diagSearch = await searchNames(
          reopenedCtx,
          "diagrams",
          [{ cid: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS }],
          { kind: "bundle" },
        );
        expect(diagSearch.matches).toHaveLength(0);

        const runsSearch = await searchNames(
          reopenedCtx,
          "runs",
          [{ cid: LOCAL_SWARM_URL, alias: LOCAL_SWARM_ALIAS }],
          { kind: "bundle" },
        );
        expect(runsSearch.matches).toHaveLength(0);

        // GC must also succeed without retention_unfinished
        const gcResult = await reopenedStore.gc();
        expect(gcResult.removedBlocks).toBeGreaterThanOrEqual(0);
      } finally {
        reopenedState.close();
        await reopenedStore.close();
      }
    }, 30000);

    it("reads, lists, retains, and writes a real 0.1.0 5-field local Swarm root offline while preserving legacy root format and rejecting non-local variants (GA-01X)", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
        throw new Error("Network must not be called for local Swarm");
      });

      const buildRootBundle = async (
        type: BundleType,
        entry: Record<string, unknown>,
      ): Promise<string> => {
        const encoded = await encodeBundleCar(
          memoryTree(
            new Map([
              [
                ".bundle.yaml",
                new TextEncoder().encode(
                  stringifyYaml({
                    title: "IPAB Data",
                    entry: "entry.json",
                    type: ".bundle-type.yaml",
                  }),
                ),
              ],
              [
                ".bundle-type.yaml",
                new TextEncoder().encode(stringifyYaml(type)),
              ],
              [
                "entry.json",
                new TextEncoder().encode(`${JSON.stringify(entry)}\n`),
              ],
            ]),
          ),
        );
        try {
          const iter = await CarBlockIterator.fromIterable(
            streamChunks(encoded.stream),
          );
          for await (const block of iter) {
            await work.store.put(block.cid, block.bytes);
          }
          return encoded.cid.toString();
        } finally {
          await encoded.close();
        }
      };

      const note = await content(work.store, "legacy-010-note", {
        title: "Legacy 0.1.0 Note",
        description: "Created on 0.1.0 local Swarm",
      });
      const legacyEmptyRoot = await buildRootBundle(legacy01xSwarmRootType, {
        configUrl: LOCAL_SWARM_URL,
        appPath: "custom/apps",
        bindingPath: "custom/bindings",
        skillPath: "custom/skills",
        templatePath: "custom/templates",
      });
      const mutated = await applyUnixfsMutations(
        work.store,
        CID.parse(legacyEmptyRoot),
        [
          {
            op: "set",
            path: "notes/from-010",
            targetCid: CID.parse(note.root),
          },
          {
            op: "set",
            path: "custom/apps/console",
            targetCid: CID.parse(note.root),
          },
        ],
      );
      const legacyHeadCid = mutated.newRootCid.toV1().toString();
      const legacyValCid = await valueCid({ root: legacyHeadCid });
      const legacyStateDir = join(work.root, "legacy-010-state");
      const legacyState = new State(legacyStateDir, env);
      try {
        const now = new Date().toISOString();
        legacyState.initLocalSwarmHead({
          headCid: legacyHeadCid,
          valueCid: legacyValCid,
          createdAt: now,
          updatedAt: now,
        });
        const holdOwner = localSwarmHoldOwner(legacyStateDir);
        const roots = await collectLocalSwarmRetentionRoots(
          work.store,
          legacyHeadCid,
        );
        expect(roots).toContain(legacyHeadCid);
        await work.store.retain(holdOwner, roots);
        await work.store.confirmRetained(holdOwner, roots);
        await work.store.gc();
        await expect(work.store.block.get(note.root)).resolves.toBeInstanceOf(
          Uint8Array,
        );

        const ctx: SwarmContext = {
          store: work.store,
          env,
          stateDir: legacyStateDir,
          state: legacyState,
          fetch: () => Promise.reject(new Error("offline")),
        };

        // 1. Read & status work offline and preserve custom paths.
        const header = await swarmHeader(ctx, LOCAL_SWARM_URL);
        expect(header.head.root).toBe(legacyHeadCid);
        expect(header.snapshot.stateBundle?.meta).toMatchObject({
          appPath: "custom/apps",
          bindingPath: "custom/bindings",
          skillPath: "custom/skills",
          templatePath: "custom/templates",
        });
        const status = await inspectSwarmStatus(ctx, LOCAL_SWARM_URL);
        expect(status.local.names).toBe(2);
        expect(status.local.apps).toBe(1);

        // 2. Ordinary write succeeds and preserves the 0.1.x 5-field root format.
        const added = await content(work.store, "written-on-020", {
          title: "Written on 0.2.0",
          description: "Ordinary write over 0.1.0 root",
        });
        await setSwarmFsPath(
          ctx,
          LOCAL_SWARM_URL,
          "notes/from-020",
          added.root,
        );
        const newHeadCid = legacyState.localSwarmHead()!.headCid;
        expect(newHeadCid).not.toBe(legacyHeadCid);

        const reopenedRoot = await openBundle(CID.parse(newHeadCid), {
          shallow: true,
          resolveCid: (k) => work.store.block.get(k.toString()),
        });
        expect(reopenedRoot.schemaKey).toBe(LEGACY_01X_SWARM_ROOT_SCHEMA_CID);
        const entryRaw = JSON.parse(
          new TextDecoder().decode(
            await (async () => {
              const chunks: Uint8Array[] = [];
              for await (const c of await reopenedRoot.readFile("entry.json"))
                chunks.push(c);
              return Buffer.concat(chunks);
            })(),
          ),
        ) as Record<string, unknown>;
        expect(entryRaw.configUrl).toBe(LOCAL_SWARM_URL);
        expect(entryRaw.appPath).toBe("custom/apps");

        // 3. Reject non-local configUrl on 0.1.x schema and reject older root missing skillPath.
        const nonLocalRoot = await buildRootBundle(legacy01xSwarmRootType, {
          configUrl:
            "https://example.invalid/v1/0123456789abcdef/0123456789abcdef",
          appPath: "ipab/apps",
          bindingPath: "ipab/bindings",
          skillPath: "ipab/skills",
          templatePath: "ipab/templates",
        });
        await expect(readSnapshot(work.store, nonLocalRoot)).rejects.toThrow(
          /placeholder configUrl/i,
        );

        const missingSkillRoot = await buildRootBundle(legacySwarmMetaType, {
          templatePath: "ipab/templates",
          registryPath: "ipab/bindings",
        });
        await expect(
          readSnapshot(work.store, missingSkillRoot),
        ).rejects.toThrow(/exact Swarm root schema/i);
      } finally {
        legacyState.close();
      }

      // 4. Read-only doctor succeeds on the 0.1.0 local Swarm root and finds custom appPath/console.
      const docReport = await doctorDevice(legacyStateDir, env, {
        tty: false,
        confirm: () => Promise.resolve(false),
        fetch: () => Promise.reject(new Error("offline")),
      });
      expect(docReport.checks.find((c) => c.id === "local-swarm")?.status).toBe(
        "ok",
      );
      expect(
        docReport.checks.find((c) => c.id === "system-console")?.message,
      ).toContain(note.root);
      expect(fetchSpy).not.toHaveBeenCalled();
    }, 30000);

    it("ARCH-007: DaemonService.getStore() enforces cross-process mutex.sqlite coordination by default", async () => {
      const homeDir = join(work.root, "arch007-home");
      const stateDir = join(work.root, "arch007-daemon-state");
      await mkdir(homeDir, { recursive: true });
      const testEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        LOCALAPPDATA: join(homeDir, "AppData", "Local"),
        XDG_CONFIG_HOME: join(homeDir, ".config"),
      };
      const service = await DaemonService.create({ stateDir, env: testEnv });
      let externalMutex: DatabaseSync | undefined;
      try {
        const daemonStore = await service.getStore();
        expect(daemonStore.configuration.singleProcessCoordination).not.toBe(
          true,
        );
        // Trigger retention coordinator creation so mutex.sqlite exists
        await daemonStore.registerOwnerAsync("arch007-init", []);

        const mutexPath = join(
          daemonStore.configuration.dataDir,
          "retention",
          "mutex.sqlite",
        );
        externalMutex = new DatabaseSync(mutexPath);
        externalMutex.exec("PRAGMA busy_timeout=0");
        externalMutex.exec("BEGIN IMMEDIATE");

        // Synchronous registerOwner must respect external mutex.sqlite lock
        expect(() => {
          daemonStore.registerOwner("arch007-sync-contend", []);
        }).toThrow(/coordination is unavailable/i);

        // Async registerOwnerAsync must wait until external mutex releases
        let asyncFinished = false;
        const pending = daemonStore
          .registerOwnerAsync("arch007-async-contend", [])
          .then(() => {
            asyncFinished = true;
          });
        await new Promise((res) => setTimeout(res, 60));
        expect(asyncFinished).toBe(false);

        externalMutex.exec("ROLLBACK");
        await pending;
        expect(asyncFinished).toBe(true);
      } finally {
        try {
          externalMutex?.close();
        } catch {
          // ignore
        }
        await service.close();
      }
    }, 30000);

    it("ARCH-008: concurrent Local Swarm HEAD writes never overwrite owners with stale snapshot and Daemon mutex keys are unified", async () => {
      // 1) Daemon mutex key unity check
      expect(LOCAL_SWARM_MUTEX_KEY).toBe(swarmFsMutexKey(LOCAL_SWARM_URL));
      const mutex = new KeyedMutex();
      const order: string[] = [];
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((res) => {
        releaseFirst = res;
      });
      const first = mutex.run(LOCAL_SWARM_MUTEX_KEY, async () => {
        order.push("mount:start");
        await firstGate;
        order.push("mount:end");
      });
      const second = mutex.run(swarmFsMutexKey(LOCAL_SWARM_URL), () => {
        order.push("fs:write");
        return Promise.resolve();
      });
      await new Promise((res) => setTimeout(res, 20));
      expect(order).toEqual(["mount:start"]);
      releaseFirst();
      await Promise.all([first, second]);
      expect(order).toEqual(["mount:start", "mount:end", "fs:write"]);

      // 2) Concurrent CAS race on localSwarmPointer.write()
      const stateDir = join(work.root, "arch008-state");
      const state = new State(stateDir, env);
      const holdOwner = localSwarmHoldOwner(stateDir);
      try {
        const ctx: SwarmContext = {
          store: work.store,
          env,
          stateDir,
          state,
          fetch: () => Promise.reject(new Error("offline")),
        };

        const note0 = await content(work.store, "arch008-v0", {
          title: "v0",
          description: "seed",
        });
        await setSwarmFsPath(ctx, LOCAL_SWARM_URL, "notes/v0", note0.root);

        const note1 = await content(work.store, "arch008-v1", {
          title: "v1",
          description: "writer A",
        });
        const note2 = await content(work.store, "arch008-v2", {
          title: "v2",
          description: "writer B",
        });

        // Intercept Writer A's first reconcile for holdOwner so Writer B advances
        // HEAD (H1 -> H2) while Writer A is paused right before reconcile.
        const originalReconcile = work.store.reconcile.bind(work.store);
        let pausedWriterA = false;
        let writerAPaused!: () => void;
        const writerAReachedReconcile = new Promise<void>((res) => {
          writerAPaused = res;
        });
        let resumeWriterA!: () => void;
        const writerAGate = new Promise<void>((res) => {
          resumeWriterA = res;
        });
        const spy = vi
          .spyOn(work.store, "reconcile")
          .mockImplementation(async (owner, roots, options) => {
            if (owner === holdOwner && !pausedWriterA) {
              pausedWriterA = true;
              writerAPaused();
              await writerAGate;
            }
            return originalReconcile(owner, roots, options);
          });

        const writerA = setSwarmFsPath(
          ctx,
          LOCAL_SWARM_URL,
          "notes/a",
          note1.root,
        );
        await writerAReachedReconcile;

        // Writer B now advances HEAD to H2 and reconciles H2
        const writerBResult = (
          await setSwarmFsPath(ctx, LOCAL_SWARM_URL, "notes/b", note2.root)
        ).cid;
        const headH2 = state.localSwarmHead()!.headCid;

        // Resume Writer A — its stale H1 reconcile must NOT overwrite H2!
        resumeWriterA();
        await writerA;
        spy.mockRestore();

        expect(state.localSwarmHead()!.headCid).toBe(headH2);

        // Run GC: H2 and Writer B's artifact must survive completely intact!
        await work.store.gc();
        expect(work.store.pins()).toContain(headH2);
        expect((await work.store.block.get(headH2)).byteLength).toBeGreaterThan(
          0,
        );
        expect(
          (await work.store.block.get(writerBResult)).byteLength,
        ).toBeGreaterThan(0);
      } finally {
        state.close();
      }
    }, 30000);

    it("ARCH-021: Local Swarm publish, unpublish, and CAS conflict retries never leak publication:* owners and allow GC reclamation", async () => {
      const stateDir = join(work.root, "arch021-state");
      const state = new State(stateDir, env);
      try {
        const ctx: SwarmContext = {
          store: work.store,
          env,
          stateDir,
          state,
          fetch: () => Promise.reject(new Error("offline")),
        };

        const noteA = await content(work.store, "arch021-a", {
          title: "Note A",
          description: "publish and unpublish",
        });
        const noteB = await content(work.store, "arch021-b", {
          title: "Note B",
          description: "cas retry payload",
        });

        // Initial set
        const boundA = (
          await setSwarmFsPath(
            ctx,
            LOCAL_SWARM_URL,
            "docs/ephemeral",
            noteA.root,
          )
        ).cid;

        // Force one CAS conflict on the next write so commitSwarmPaths retries
        const origCas = state.compareAndSwapLocalSwarmHead.bind(state);
        let forcedConflict = false;
        const casSpy = vi
          .spyOn(state, "compareAndSwapLocalSwarmHead")
          .mockImplementation((expected, next) => {
            if (!forcedConflict) {
              forcedConflict = true;
              return false;
            }
            return origCas(expected, next);
          });

        const boundB = (
          await setSwarmFsPath(
            ctx,
            LOCAL_SWARM_URL,
            "docs/ephemeral",
            noteB.root,
            { expect: boundA },
          )
        ).cid;
        casSpy.mockRestore();
        expect(forcedConflict).toBe(true);

        // Release the test-helper "fixtures" owner so only local-swarm-head retains them.
        await work.store.reconcile("fixtures", []);

        // Unpublish the path completely
        await unpublish(ctx, {
          swarm: LOCAL_SWARM_URL,
          name: "docs/ephemeral",
          expect: boundB,
        });

        const retentionDb = new DatabaseSync(
          join(
            work.store.configuration.dataDir,
            "retention",
            "retention.sqlite",
          ),
          { readOnly: true },
        );
        try {
          const leakedOwners = retentionDb
            .prepare(
              "SELECT id, roots FROM owners WHERE id LIKE 'publication:%'",
            )
            .all();
          expect(leakedOwners).toEqual([]);
          const emptyOwners = retentionDb
            .prepare("SELECT id FROM owners WHERE roots = '[]'")
            .all();
          expect(emptyOwners).toEqual([]);
        } finally {
          retentionDb.close();
        }

        // GC must actually reclaim the unpublished artifacts and content blocks from disk
        const gcResult = await work.store.gc();
        expect(gcResult.removedBlocks).toBeGreaterThan(0);
        const freshStore = new IpfsStore({
          dataDir: work.store.configuration.dataDir,
        });
        try {
          await expect(freshStore.block.get(boundA)).rejects.toThrow();
          await expect(freshStore.block.get(boundB)).rejects.toThrow();
          await expect(freshStore.block.get(noteA.root)).rejects.toThrow();
          await expect(freshStore.block.get(noteB.root)).rejects.toThrow();
        } finally {
          await freshStore.close();
        }
      } finally {
        state.close();
      }
    }, 30000);

    it("ARCH-022: retainDaemonRoots avoids GC vacuum, reconciles direct_owners across HEAD updates, and skips unchanged HEAD", async () => {
      const stateDir = join(work.root, "arch022-state");
      const state = new State(stateDir, env);
      try {
        const ctx: SwarmContext = {
          store: work.store,
          env,
          stateDir,
          state,
          fetch: () => Promise.reject(new Error("offline")),
        };

        const header1 = await swarmHeader(ctx, LOCAL_SWARM_URL, true);
        const head1 = header1.head.root;

        const callOrder: string[] = [];
        const recoverSpy = vi
          .spyOn(work.store, "recoverOwner")
          .mockImplementation(async function (
            this: IpfsStore,
            owner,
            roots,
            opts,
          ) {
            const list = typeof roots === "function" ? roots() : roots;
            callOrder.push(`recover:${list.length}`);
            return IpfsStore.prototype.recoverOwner.call(
              work.store,
              owner,
              roots,
              opts,
            );
          });
        const retainSpy = vi
          .spyOn(work.store, "retain")
          .mockImplementation(async function (
            this: IpfsStore,
            owner,
            roots,
            opts,
          ) {
            callOrder.push(`retain:${roots.length}`);
            return IpfsStore.prototype.retain.call(
              work.store,
              owner,
              roots,
              opts,
            );
          });

        const count1 = await syncSwarmTemplates(ctx, LOCAL_SWARM_URL, header1);
        expect(count1).toBeGreaterThan(0);
        // Must retain BEFORE recoverOwner, and recoverOwner must never receive [] when templates exist!
        expect(callOrder[0]).toMatch(/^retain:[1-9]/);
        expect(callOrder[1]).toMatch(/^recover:[1-9]/);

        // Idempotent repeat sync on the exact same unchanged HEAD skips redundant retain/recover
        callOrder.length = 0;
        const count1Repeat = await syncSwarmTemplates(
          ctx,
          LOCAL_SWARM_URL,
          header1,
        );
        expect(count1Repeat).toBe(count1);
        expect(callOrder).toEqual([]);

        recoverSpy.mockRestore();
        retainSpy.mockRestore();

        // Advance Local Swarm HEAD and re-sync templates: direct_owners must replace head1 with head2
        const note = await content(work.store, "arch022-bump", {
          title: "Bump",
          description: "advance HEAD",
        });
        await setSwarmFsPath(ctx, LOCAL_SWARM_URL, "notes/bump", note.root);
        const header2 = await swarmHeader(ctx, LOCAL_SWARM_URL, true);
        const head2 = header2.head.root;
        expect(head2).not.toBe(head1);

        await syncSwarmTemplates(ctx, LOCAL_SWARM_URL, header2);

        const retentionDb = new DatabaseSync(
          join(
            work.store.configuration.dataDir,
            "retention",
            "retention.sqlite",
          ),
          { readOnly: true },
        );
        try {
          const directRows = retentionDb
            .prepare(
              "SELECT id, roots FROM direct_owners WHERE id LIKE 'daemon-templates:%'",
            )
            .all() as Array<{ id: string; roots: string }>;
          expect(directRows).toHaveLength(1);
          const directRoots = JSON.parse(directRows[0]!.roots) as string[];
          expect(directRoots).toEqual([head2]);
          expect(directRoots).not.toContain(head1);
        } finally {
          retentionDb.close();
        }
        expect(work.store.directPins()).toContain(head2);
        expect(work.store.directPins()).not.toContain(head1);
      } finally {
        state.close();
      }
    }, 30000);
  },
);

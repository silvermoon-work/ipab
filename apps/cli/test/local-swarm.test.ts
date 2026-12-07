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
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { encodeSchema, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import type { IpfsStore } from "@ipab/ipfs-store";
import type * as StateStorageModule from "../src/state-storage.js";
import type * as IdentityModule from "../src/identity.js";
import type * as KuboInstallModule from "../src/kubo-install.js";
import type * as KuboReleaseModule from "../src/kubo-release.js";
import type * as BundledSkillsModule from "../src/bundled-skills.js";
import {
  LOCAL_SWARM_ALIAS,
  LOCAL_SWARM_URL,
  isLocalSwarm,
  isReservedLocalHost,
} from "../src/config.js";
import { State } from "../src/state.js";
import { doctorDevice } from "../src/doctor.js";
import {
  LOCAL_SWARM_HOLD_OWNER,
  createSwarm,
  handlePivotReceiptRequest,
  inspectSwarmStatus,
  pointer,
  publish,
  searchNames,
  swarmNetworking,
  syncPivotPublications,
  unpublish,
  type SwarmContext,
} from "../src/swarm.js";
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

vi.mock("../src/kubo-install.js", async (importOriginal) => {
  const actual = await importOriginal<typeof KuboInstallModule>();
  return {
    ...actual,
    inspectKubo(stateDir: string) {
      if (!mockPorts.enabled) return actual.inspectKubo(stateDir);
      return Promise.resolve(undefined);
    },
  };
});

vi.mock("../src/kubo-release.js", async (importOriginal) => {
  const actual = await importOriginal<typeof KuboReleaseModule>();
  return {
    ...actual,
    latestKuboRelease(signal?: AbortSignal) {
      if (!mockPorts.enabled) return actual.latestKuboRelease(signal);
      return Promise.reject(new Error("offline"));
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
      const listedJson = await cli(work.stateDir, ["--json", "swarm", "list"], {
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

      // 2. templates list triggers lazy seed and lists all 4 bundled templates
      const templatesRes = await cli(
        work.stateDir,
        ["--json", "templates", "list"],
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

      // 3. skills list lists the bundled ipab skill
      const skills = await cli(work.stateDir, ["--json", "skills", "list"], {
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

      // 4. publish / get / pin / update cycle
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
        ["--json", "publish", "notes/hello", note.root],
        { env },
      );
      expect(published.code, published.err).toBe(0);
      const artifactCid = (JSON.parse(published.out) as { cid: string }).cid;

      const getDir = join(work.root, "out-get");
      const fetched = await cli(
        work.stateDir,
        ["--json", "get", "ipab:///notes/hello", "--output", getDir],
        { env },
      );
      expect(fetched.code, fetched.err).toBe(0);
      expect(JSON.parse(fetched.out)).toMatchObject({
        cid: note.root,
        targetCid: artifactCid,
        directory: getDir,
      });

      // 5. pin ipab://local/notes/hello subscribes and follows updates
      const pinned = await cli(
        work.stateDir,
        ["--json", "pin", "ipab://local/notes/hello"],
        { env },
      );
      expect(pinned.code, pinned.err).toBe(0);
      expect(JSON.parse(pinned.out)).toMatchObject({
        cid: note.root,
        targetCid: artifactCid,
        swarm: LOCAL_SWARM_URL,
        name: "notes/hello",
        freshness: "current",
      });

      const republished = await cli(
        work.stateDir,
        [
          "--json",
          "publish",
          "notes/hello",
          noteV2.root,
          "--expect",
          artifactCid,
        ],
        { env },
      );
      expect(republished.code, republished.err).toBe(0);
      const artifactCidV2 = (JSON.parse(republished.out) as { cid: string })
        .cid;

      const stateAfterUpdate = new State(work.stateDir);
      try {
        const updatedPin = stateAfterUpdate
          .contentPins()
          .find((p) => p.swarm === LOCAL_SWARM_URL && p.name === "notes/hello");
        expect(updatedPin).toMatchObject({
          cid: noteV2.root,
          targetCid: artifactCidV2,
          freshness: "current",
        });
      } finally {
        stateAfterUpdate.close();
      }

      // 6. search and search --all both hit local Swarm content
      for (const args of [
        ["--json", "search", "notes/hello"],
        ["--json", "search", "notes/hello", "--all"],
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
        ["--json", "register", "set", noteV2.schema, echoApp],
        { env },
      );
      expect(regSet.code, regSet.err).toBe(0);

      const regList = await cli(work.stateDir, ["--json", "register", "list"], {
        env,
      });
      expect(regList.code, regList.err).toBe(0);
      expect(JSON.parse(regList.out)).toEqual({
        swarms: [
          {
            configUrl: LOCAL_SWARM_URL,
            items: [{ schemaCid: noteV2.schema, appCid: echoApp, argv: ["%"] }],
          },
        ],
      });

      // 8. swarm status and swarm members work purely locally
      const status = await cli(work.stateDir, ["--json", "swarm", "status"], {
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

      const members = await cli(work.stateDir, ["--json", "swarm", "members"], {
        env,
      });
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
        expect: artifactCidV2,
      });
      expect(removed).toEqual({
        name: "notes/hello",
        targetCid: artifactCidV2,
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

    const ctx = localContext(work.store);
    await expect(createSwarm(ctx, { alias: "local" })).rejects.toThrow(
      /reserved/,
    );
    await expect(
      swarmNetworking(ctx, LOCAL_SWARM_URL, {
        v: 3,
        scopeId: "0000000000000000",
        owner: "local",
        name: "Local",
        description: "",
        headId: "0000000000000000",
        epoch: 1,
        bootstrap: [],
        members: [],
      }),
    ).rejects.toThrow(/built-in "local" Swarm/);
    await expect(
      handlePivotReceiptRequest(
        ctx,
        LOCAL_SWARM_URL,
        {},
        new AbortController().signal,
      ),
    ).rejects.toThrow(/built-in "local" Swarm/);
    await expect(
      syncPivotPublications(ctx, LOCAL_SWARM_URL, new AbortController().signal),
    ).rejects.toThrow(/built-in "local" Swarm/);
    const head = await pointer(ctx, LOCAL_SWARM_URL);
    await expect(head.writeWithReceipt({} as never)).rejects.toThrow(
      /built-in "local" Swarm/,
    );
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

      const [cidA, cidB] = await Promise.all([
        publish(ctx, a.root, { swarm: LOCAL_SWARM_URL, name: "concurrent/a" }),
        publish(ctx, b.root, { swarm: LOCAL_SWARM_URL, name: "concurrent/b" }),
      ]);
      expect(cidA).toBeTruthy();
      expect(cidB).toBeTruthy();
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
    const setRemote = await cli(
      work.stateDir,
      ["swarm", "set", "work", remoteUrl],
      { env },
    );
    expect(setRemote.code, setRemote.err).toBe(0);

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
    const remoteGet = await cli(work.stateDir, ["get", "ipab:///notes/hello"], {
      env,
    });
    expect(remoteGet.code).not.toBe(0);
    expect(remoteGet.err).not.toContain('built-in "local" Swarm');

    // Explicit `swarm use local` switches back to local
    const backToLocal = await cli(work.stateDir, ["swarm", "use", "local"], {
      env,
    });
    expect(backToLocal.code, backToLocal.err).toBe(0);

    const status = await cli(work.stateDir, ["--json", "swarm", "status"], {
      env,
    });
    expect(status.code, status.err).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ mode: "local" });
  }, 20000);

  it("opens already-migrated State without write locks via PRAGMA user_version and migrates user_version=0 databases", () => {
    const first = new State(work.stateDir);
    const originalIdentity = first.identity;
    expect(first.db.prepare("PRAGMA user_version").get()?.user_version).toBe(1);
    first.db
      .prepare("INSERT INTO legacy_named_pins VALUES (?,?,?)")
      .run("old-pin", "old-owner", "{}");
    first.db.exec(
      "CREATE TABLE legacy_user_registrations (schema_cid TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO legacy_user_registrations VALUES ('k', '{}')",
    );

    // Hold an exclusive write lock on first while opening a second State instance.
    first.db.exec("BEGIN IMMEDIATE");
    try {
      const fast = new State(work.stateDir);
      try {
        expect(fast.identity).toBe(originalIdentity);
        expect(fast.legacyPinCount).toBe(1);
        expect(fast.legacyRegistrationCount).toBe(1);
      } finally {
        fast.close();
      }
    } finally {
      first.db.exec("ROLLBACK");
    }

    // Legacy user_version=0 DB runs full migration and upgrades user_version to 1.
    first.db.exec("PRAGMA user_version = 0");
    first.close();
    const migrated = new State(work.stateDir);
    try {
      expect(migrated.identity).toBe(originalIdentity);
      expect(migrated.legacyPinCount).toBe(1);
      expect(migrated.legacyRegistrationCount).toBe(1);
      expect(
        migrated.db.prepare("PRAGMA user_version").get()?.user_version,
      ).toBe(1);
    } finally {
      migrated.close();
    }
  });

  it("propagates store.put failures cleanly during concurrent local Swarm seeding without persisting partial HEAD", async () => {
    const state = new State(work.stateDir);
    try {
      vi.spyOn(work.store, "put").mockRejectedValueOnce(
        new Error("simulated seed put failure"),
      );
      await expect(
        inspectSwarmStatus(
          {
            stateDir: work.stateDir,
            state,
            store: work.store,
            env,
            listen: "loopback",
            syncInterval: 60,
          },
          LOCAL_SWARM_URL,
        ),
      ).rejects.toThrow("simulated seed put failure");
      expect(state.localSwarmHead()).toBeUndefined();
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
          ["--json", "templates", "list"],
          { env },
        );
        expect(templates.code, templates.err).toBe(0);
        const templateItems = (
          JSON.parse(templates.out) as { items: { selector: string }[] }
        ).items;
        expect(templateItems.map((item) => item.selector).sort()).toEqual(
          [...seedTemplateNames].sort(),
        );

        const skills = await cli(work.stateDir, ["--json", "skills", "list"], {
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
          ["--json", "publish", "notes/hello", note.root],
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
          ["--json", "register", "set", note.schema, echoApp],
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
        ["--json", "skills", "list"],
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
        ["--json", "fs", "set", "ipab/skills/global/second", seedCid],
        { env },
      );
      expect(setSecondGlobal.code, setSecondGlobal.err).toBe(0);
      const setType = await cli(
        work.stateDir,
        ["--json", "skills", "set", seedCid, "--type", note.schema],
        { env },
      );
      expect(setType.code, setType.err).toBe(0);
      const setLegacy = await cli(
        work.stateDir,
        ["--json", "fs", "set", "ipab/skills/legacy-flat", seedCid],
        { env },
      );
      expect(setLegacy.code, setLegacy.err).toBe(0);

      const textStatus = await cli(work.stateDir, ["swarm", "status"], { env });
      expect(textStatus.code, textStatus.err).toBe(0);
      expect(textStatus.out).toContain("Skills: 3 [global: 2, types: 1]");

      const jsonStatus = await cli(
        work.stateDir,
        ["--json", "swarm", "status"],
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
  },
);

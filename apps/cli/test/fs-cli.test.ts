import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import type { BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL, storeConfiguration } from "../src/config.js";
import { HostError } from "../src/errors.js";
import { createDaemonApiHandler, DaemonService } from "../src/daemon-api.js";
import { serveDaemon } from "../src/daemon.js";
import { help, parse } from "../src/cli.js";
import type * as IdentityModule from "../src/identity.js";
import { skillType } from "../src/skill-definition.js";
import * as skillSources from "../src/skill-source.js";
import type * as SwarmFsModule from "../src/swarm-fs.js";
import { templateSchema } from "../src/template-definition.js";
import * as templateSources from "../src/template-source.js";
import { seedTemplateNames } from "../src/template-source.js";
import { encodeUnixfsDirectory } from "../src/unixfs-tree.js";
import { cli } from "./helpers.js";

const fsHooks = vi.hoisted(() => ({
  listSwarmFsPath: undefined as
    typeof SwarmFsModule.listSwarmFsPath | undefined,
  statSwarmFsPath: undefined as
    typeof SwarmFsModule.statSwarmFsPath | undefined,
  setSwarmFsPath: undefined as typeof SwarmFsModule.setSwarmFsPath | undefined,
  removeSwarmFsPath: undefined as
    typeof SwarmFsModule.removeSwarmFsPath | undefined,
}));

vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof IdentityModule>();
  return {
    ...identity,
    secureNew: identity.protectedPath,
    verifyAccountOnlyPaths: () => Promise.resolve(),
  };
});

vi.mock("../src/state-storage-windows.js", () => ({
  windowsStateAccess: (root: string, _entries: string[], action: string) => {
    if (action === "prepare") mkdirSync(root, { recursive: true });
    return false;
  },
  protectWindowsPrivateFiles: () => {},
}));

vi.mock("../src/swarm-fs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SwarmFsModule>();
  return {
    ...actual,
    listSwarmFsPath: (...args: Parameters<typeof actual.listSwarmFsPath>) =>
      fsHooks.listSwarmFsPath
        ? fsHooks.listSwarmFsPath(...args)
        : actual.listSwarmFsPath(...args),
    statSwarmFsPath: (...args: Parameters<typeof actual.statSwarmFsPath>) =>
      fsHooks.statSwarmFsPath
        ? fsHooks.statSwarmFsPath(...args)
        : actual.statSwarmFsPath(...args),
    setSwarmFsPath: (...args: Parameters<typeof actual.setSwarmFsPath>) =>
      fsHooks.setSwarmFsPath
        ? fsHooks.setSwarmFsPath(...args)
        : actual.setSwarmFsPath(...args),
    removeSwarmFsPath: (
      ...args: Parameters<typeof actual.removeSwarmFsPath>
    ) =>
      fsHooks.removeSwarmFsPath
        ? fsHooks.removeSwarmFsPath(...args)
        : actual.removeSwarmFsPath(...args),
  };
});

function resetHooks(): void {
  fsHooks.listSwarmFsPath = undefined;
  fsHooks.statSwarmFsPath = undefined;
  fsHooks.setSwarmFsPath = undefined;
  fsHooks.removeSwarmFsPath = undefined;
}

async function putRaw(store: IpfsStore, text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid.toString();
}

async function putMiniBundle(store: IpfsStore, title: string): Promise<string> {
  const manifest = CID.parse(
    await putRaw(
      store,
      `title: ${title}\nentry: data.json\ntype: .bundle-type.yaml\n`,
    ),
  );
  const type = CID.parse(
    await putRaw(store, "contentType: application/json\n"),
  );
  const data = CID.parse(await putRaw(store, JSON.stringify({ title })));
  const dir = await encodeUnixfsDirectory([
    { Name: ".bundle.yaml", Hash: manifest, Tsize: 40 },
    { Name: ".bundle-type.yaml", Hash: type, Tsize: 30 },
    { Name: "data.json", Hash: data, Tsize: 20 },
  ]);
  await store.put(dir.cid, dir.bytes);
  return dir.cid.toString();
}

async function createCliWorkspace(): Promise<{
  root: string;
  stateDir: string;
  blocksDir: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ipab-fs-cli-"));
  const stateDir = join(root, "state");
  const blocksDir = join(root, "blocks");
  const homeDir = join(root, "home");
  await mkdir(homeDir, { recursive: true });
  const contentConfig = join(root, "content-config.json");
  await writeFile(
    contentConfig,
    JSON.stringify({ backend: "local", dataDir: blocksDir }),
  );
  vi.stubEnv("TASK_CONTENT_CONFIG", contentConfig);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    TASK_CONTENT_CONFIG: contentConfig,
  };
  return {
    root,
    stateDir,
    blocksDir,
    env,
    cleanup: async () => {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    },
  };
}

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

describe("ipab fs CLI contract", { tags: ["unit"] }, () => {
  const seedTemplates = new Map<
    (typeof seedTemplateNames)[number],
    Awaited<ReturnType<typeof templateSources.seedTemplateSource>>
  >();
  let seedSkill: Awaited<ReturnType<typeof skillSources.seedSkillSource>>;

  beforeAll(async () => {
    for (const selector of seedTemplateNames) {
      seedTemplates.set(
        selector,
        await tinySeedFixture(
          `FS ${selector}`,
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
    seedSkill = await tinySeedFixture(
      "ipab",
      "SKILL.md",
      skillType,
      "---\nname: ipab\ndescription: Local fixture skill\n---\n\n# ipab\n",
    );
  });

  beforeEach(() => {
    vi.spyOn(templateSources, "seedTemplateSource").mockImplementation(
      (selector) => {
        const source = seedTemplates.get(selector);
        if (!source)
          return Promise.reject(new Error("Missing local template fixture"));
        return Promise.resolve(source);
      },
    );
    vi.spyOn(skillSources, "seedSkillSource").mockResolvedValue(seedSkill);
  });
  it("I02: accepts exactly one raw CID or explicit source and preserves overwrite options", () => {
    const cid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
    for (const overwrite of [[], ["--expect", cid], ["--replace"]]) {
      expect(
        parse(["fs", "set", "notes/x", cid, ...overwrite]).positional,
      ).toEqual(["notes/x", cid]);
      expect(
        parse(["fs", "set", "notes/x", "--source", "note.md", ...overwrite])
          .options.source,
      ).toBe("note.md");
    }
    for (const target of [
      [],
      [cid, "--source", "note.md"],
      ["--source"],
      ["--source", ""],
      ["--source", "x", "--source", "x"],
      ["note.md"],
      ["--source", "x", "--expect", cid, "--replace"],
    ])
      expect(() => parse(["fs", "set", "notes/x", ...target])).toThrow();
    for (const action of ["ls", "stat", "rm"])
      expect(() => parse(["fs", action, "notes/x", "--source", "x"])).toThrow();
  });
  afterEach(() => {
    resetHooks();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // TC-C1
  it("registers fs command group and renders focused help text", async () => {
    expect(help()).toContain("  fs ");
    const fsGroupHelp = help("fs");
    expect(fsGroupHelp).toContain("ls");
    expect(fsGroupHelp).toContain("stat");
    expect(fsGroupHelp).toContain("set");
    expect(fsGroupHelp).toContain("rm");
    expect(fsGroupHelp).not.toContain("Examples:");

    expect(help("fs ls")).toContain("--all");
    expect(help("fs ls")).toContain("--recursive");
    expect(help("fs ls")).toContain("--refresh");
    expect(help("fs stat")).toContain("--refresh");
    expect(help("fs set")).toContain("--expect");
    expect(help("fs set")).toContain("--replace");
    expect(help("fs rm")).toContain("--expect");

    const work = await createCliWorkspace();
    try {
      for (const args of [
        ["fs", "--help"],
        ["fs", "ls", "--help"],
        ["fs", "stat", "--help"],
        ["fs", "set", "--help"],
        ["fs", "rm", "--help"],
      ]) {
        const res = await cli(work.stateDir, args, { env: work.env });
        expect(res.code, res.err).toBe(0);
      }
    } finally {
      await work.cleanup();
    }
  });

  // TC-C2
  it("rejects invalid syntax, paths, CIDs, and mutually exclusive options with exitCode 2", async () => {
    const cidA = CID.createV1(
      0x55,
      await sha256.digest(new TextEncoder().encode("cid-a")),
    ).toString();
    const cidB = CID.createV1(
      0x55,
      await sha256.digest(new TextEncoder().encode("cid-b")),
    ).toString();

    const invalidArgs: string[][] = [
      ["fs", "stat"],
      ["fs", "set", "a"],
      ["fs", "set", "a", cidA, "extra"],
      ["fs", "rm"],
      ["fs", "rm", "a", "extra"],
      ["fs", "ls", "a", "extra"],
      ["fs", "set", "/", cidA],
      ["fs", "rm", "/"],
      ["fs", "set", "a/b/", cidA],
      ["fs", "ls", "../escape"],
      ["fs", "set", "a", "not-a-cid"],
      ["fs", "set", "a", cidA, "--expect", "bad"],
      ["fs", "rm", "a", "--expect", "bad"],
      ["fs", "set", "a", cidA, "--expect", cidB, "--replace"],
      ["fs", "ls", "--refresh", "--no-refresh"],
      ["fs", "stat", "a", "--refresh", "--no-refresh"],
      ["fs", "ls", "--force", "--no-force"],
      ["--swarm", "a", "--swarm", "b", "fs", "ls"],
    ];

    for (const args of invalidArgs) {
      try {
        parse(args);
        expect.unreachable(`Expected parse failure for ${args.join(" ")}`);
      } catch (err) {
        expect(err).toBeInstanceOf(HostError);
        const hostErr = err as HostError;
        expect(hostErr.code).toBe("INVALID_ARGUMENT");
        expect(hostErr.exitCode).toBe(2);
      }
    }

    // Valid parsing smoke check
    expect(
      parse([
        "fs",
        "ls",
        "docs/",
        "--swarm",
        "local",
        "--json",
        "--all",
        "--recursive",
      ]),
    ).toMatchObject({
      path: "fs ls",
      flags: { json: true, swarm: "local" },
      positional: ["docs/"],
      options: { all: true, recursive: true },
    });
  });

  // TC-C3a
  it("renders text and --json output for fs ls and fs stat on local Swarm", async () => {
    const work = await createCliWorkspace();
    let service: DaemonService | undefined;
    let closeDaemon: (() => Promise<void>) | undefined;
    try {
      // 1. Empty directory renders "No entries."
      const emptyDirStore = new IpfsStore({ dataDir: work.blocksDir });
      let emptyDirCid: string;
      let fileCid: string;
      let bundleCid: string;
      try {
        const emptyDir = await encodeUnixfsDirectory([]);
        await emptyDirStore.put(emptyDir.cid, emptyDir.bytes);
        emptyDirCid = emptyDir.cid.toString();
        fileCid = await putRaw(emptyDirStore, "hello-fs");
        bundleCid = await putMiniBundle(emptyDirStore, "demo-bundle");
      } finally {
        await emptyDirStore.close();
      }

      const daemon = await DaemonService.create({
        stateDir: work.stateDir,
        env: work.env,
      });
      service = daemon;
      closeDaemon = await serveDaemon(work.stateDir, {
        port: 0,
        env: work.env,
        publishEndpoint: true,
        apiHandler: createDaemonApiHandler(daemon),
        onEndpoint: ({ port }) => {
          daemon.setDaemonPort(port);
        },
      });

      expect(
        (
          await cli(work.stateDir, ["fs", "set", "empty-dir", emptyDirCid], {
            env: work.env,
          })
        ).code,
      ).toBe(0);
      const emptyLs = await cli(work.stateDir, ["fs", "ls", "empty-dir"], {
        env: work.env,
      });
      expect(emptyLs.code, emptyLs.err).toBe(0);
      expect(emptyLs.out).toBe("No entries.");

      expect(
        (
          await cli(work.stateDir, ["fs", "set", "docs/readme", fileCid], {
            env: work.env,
          })
        ).code,
      ).toBe(0);
      expect(
        (
          await cli(work.stateDir, ["fs", "set", "apps/demo", bundleCid], {
            env: work.env,
          })
        ).code,
      ).toBe(0);

      // 2. Non-empty ls, --all, --recursive, --json
      const rootLs = await cli(work.stateDir, ["fs", "ls"], { env: work.env });
      expect(rootLs.code, rootLs.err).toBe(0);
      expect(rootLs.out).toContain("apps\t");
      expect(rootLs.out).toContain("docs\t");
      expect(rootLs.out).not.toContain(".bundle.yaml");

      const allLs = await cli(work.stateDir, ["fs", "ls", "--all"], {
        env: work.env,
      });
      expect(allLs.code, allLs.err).toBe(0);
      expect(allLs.out).toContain(".bundle.yaml\t");

      const recLs = await cli(work.stateDir, ["fs", "ls", "--recursive"], {
        env: work.env,
      });
      expect(recLs.code, recLs.err).toBe(0);
      expect(recLs.out).toContain("docs/readme\t");
      expect(recLs.out).toContain("apps/demo/data.json\t");
      expect(recLs.out).not.toContain("apps/demo/.bundle.yaml\t");

      const recAllLs = await cli(
        work.stateDir,
        ["fs", "ls", "--recursive", "--all"],
        { env: work.env },
      );
      expect(recAllLs.code, recAllLs.err).toBe(0);
      expect(recAllLs.out).toContain("apps/demo/.bundle.yaml\t");

      const jsonLs = await cli(work.stateDir, ["fs", "ls", "docs", "--json"], {
        env: work.env,
      });
      expect(jsonLs.code, jsonLs.err).toBe(0);
      expect(JSON.parse(jsonLs.out)).toMatchObject({
        swarm: LOCAL_SWARM_URL,
        path: "docs",
        recursive: false,
        all: false,
        virtual: false,
        readOnly: false,
        snapshotVersion: "unixfs",
        entries: [
          {
            name: "readme",
            path: "docs/readme",
            cid: fileCid,
            kind: "unknown",
          },
        ],
      });

      // 5. stat on directory (bundle) and file + --json
      const statBundle = await cli(work.stateDir, ["fs", "stat", "apps/demo"], {
        env: work.env,
      });
      expect(statBundle.code, statBundle.err).toBe(0);
      expect(statBundle.out).toContain("Path: apps/demo");
      expect(statBundle.out).toContain(`CID: ${bundleCid}`);
      expect(statBundle.out).toContain("Kind: directory");
      expect(statBundle.out).toContain("Bundle: yes");
      expect(statBundle.out).toContain("Entries: 3");
      expect(statBundle.out).toContain("Snapshot: unixfs");

      const statFileJson = await cli(
        work.stateDir,
        ["fs", "stat", "docs/readme", "--json"],
        { env: work.env },
      );
      expect(statFileJson.code, statFileJson.err).toBe(0);
      expect(JSON.parse(statFileJson.out)).toMatchObject({
        path: "docs/readme",
        cid: fileCid,
        kind: "raw",
        snapshotVersion: "unixfs",
        virtual: false,
      });
    } finally {
      try {
        await closeDaemon?.();
      } finally {
        try {
          await service?.close();
        } finally {
          await work.cleanup();
        }
      }
    }
  });

  // TC-C3b
  it("renders truncated listing for fs ls", async () => {
    const work = await createCliWorkspace();
    try {
      const fileCid = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("hello-fs")),
      ).toString();
      // 3. Truncated listing writes diagnostic to stderr without polluting stdout
      fsHooks.listSwarmFsPath = () =>
        Promise.resolve({
          swarm: LOCAL_SWARM_URL,
          headCid: "bafyh",
          rootCid: "bafyr",
          path: "",
          cid: "bafyr",
          recursive: true,
          all: false,
          entries: [
            {
              name: "a",
              path: "a",
              cid: fileCid,
              size: 8,
              kind: "raw",
            },
          ],
          truncated: true,
          skippedSubtrees: 2,
          virtual: false,
          readOnly: false,
          snapshotVersion: "unixfs",
          source: "cache",
          verifiedAt: "2026-12-03T14:00:00.000Z",
        });
      const truncRes = await cli(work.stateDir, ["fs", "ls", "--recursive"], {
        env: work.env,
      });
      expect(truncRes.code).toBe(0);
      expect(truncRes.out).toBe(`a\t${fileCid}\t8`);
      expect(truncRes.err).toContain("truncated=true");
      expect(truncRes.err).toContain("skippedSubtrees=2");
    } finally {
      await work.cleanup();
    }
  });

  // TC-C4
  it("renders text and --json output for fs set (changed & unchanged) and fs rm", async () => {
    const work = await createCliWorkspace();
    try {
      const store = new IpfsStore({ dataDir: work.blocksDir });
      let cidA: string;
      let cidB: string;
      try {
        cidA = await putRaw(store, "content-a");
        cidB = await putRaw(store, "content-b");
      } finally {
        await store.close();
      }

      // 1. Set new path
      const set1 = await cli(work.stateDir, ["fs", "set", "docs/a", cidA], {
        env: work.env,
      });
      expect(set1.code, set1.err).toBe(0);
      expect(set1.out).toMatch(
        new RegExp(`^Set docs/a -> ${cidA} \\(HEAD .+\\)$`),
      );

      // 2. Idempotent repeat
      const set2 = await cli(work.stateDir, ["fs", "set", "docs/a", cidA], {
        env: work.env,
      });
      expect(set2.code, set2.err).toBe(0);
      expect(set2.out).toMatch(
        new RegExp(`^Unchanged docs/a -> ${cidA} \\(HEAD .+\\)$`),
      );

      // 3. --json --replace
      const set3 = await cli(
        work.stateDir,
        ["fs", "set", "docs/a", cidB, "--replace", "--json"],
        { env: work.env },
      );
      expect(set3.code, set3.err).toBe(0);
      expect(JSON.parse(set3.out)).toMatchObject({
        swarm: LOCAL_SWARM_URL,
        path: "docs/a",
        cid: cidB,
        previousCid: cidA,
        changed: true,
      });

      // 4. rm text & --json
      const rm1 = await cli(work.stateDir, ["fs", "rm", "docs/a"], {
        env: work.env,
      });
      expect(rm1.code, rm1.err).toBe(0);
      expect(rm1.out).toMatch(
        new RegExp(`^Removed docs/a \\(was ${cidB}, HEAD .+\\)$`),
      );

      expect(
        (
          await cli(work.stateDir, ["fs", "set", "docs/a", cidA], {
            env: work.env,
          })
        ).code,
      ).toBe(0);
      const rmJson = await cli(
        work.stateDir,
        ["fs", "rm", "docs/a", "--json"],
        { env: work.env },
      );
      expect(rmJson.code, rmJson.err).toBe(0);
      expect(JSON.parse(rmJson.out)).toMatchObject({
        swarm: LOCAL_SWARM_URL,
        path: "docs/a",
        removedCid: cidA,
        changed: true,
      });
    } finally {
      await work.cleanup();
    }
  });

  // TC-C5
  it("maps exit codes (0/1/2/3) accurately and runs finishRead cleanup on success and failure", async () => {
    const work = await createCliWorkspace();
    try {
      const store = new IpfsStore({ dataDir: work.blocksDir });
      let cidA: string;
      let cidB: string;
      try {
        cidA = await putRaw(store, "exit-a");
        cidB = await putRaw(store, "exit-b");
      } finally {
        await store.close();
      }
      const cidMissing = CID.createV1(
        0x55,
        await sha256.digest(new TextEncoder().encode("exit-missing")),
      ).toString();

      // Exit 0: set & idempotent set
      expect(
        (
          await cli(work.stateDir, ["fs", "set", "p/x", cidA], {
            env: work.env,
          })
        ).code,
      ).toBe(0);
      expect(
        (
          await cli(work.stateDir, ["fs", "set", "p/x", cidA], {
            env: work.env,
          })
        ).code,
      ).toBe(0);

      // Exit 1: PROTECTED_PATH, CONTENT_NOT_FOUND, PATH_NOT_FOUND, NOT_A_DIRECTORY
      expect(
        (
          await cli(work.stateDir, ["fs", "set", ".bundle.yaml", cidA], {
            env: work.env,
          })
        ).code,
      ).toBe(1);
      expect(
        (
          await cli(work.stateDir, ["fs", "rm", ".bundle.yaml"], {
            env: work.env,
          })
        ).code,
      ).toBe(1);
      expect(
        (
          await cli(work.stateDir, ["fs", "set", "p/m", cidMissing], {
            env: work.env,
          })
        ).code,
      ).toBe(1);
      expect(
        (
          await cli(work.stateDir, ["fs", "stat", "p/missing"], {
            env: work.env,
          })
        ).code,
      ).toBe(1);
      expect(
        (await cli(work.stateDir, ["fs", "ls", "p/x"], { env: work.env })).code,
      ).toBe(1);

      // Exit 1: UNSUPPORTED_SWARM_VERSION, PIVOT_PIN_FAILED, HEAD_UNCONFIRMED, PIN_STALE, OPERATION_FAILED
      for (const code of [
        "UNSUPPORTED_SWARM_VERSION",
        "PIVOT_PIN_FAILED",
        "HEAD_UNCONFIRMED",
        "PIN_STALE",
        "OPERATION_FAILED",
      ] as const) {
        fsHooks.setSwarmFsPath = () =>
          Promise.reject(new HostError(`err ${code}`, 1, code, "publication"));
        const res = await cli(work.stateDir, ["fs", "set", "p/y", cidA], {
          env: work.env,
        });
        expect(res.code).toBe(1);
      }
      resetHooks();

      // Exit 2: INVALID_ARGUMENT
      expect(
        (
          await cli(work.stateDir, ["fs", "set", "p/x", "not-a-cid"], {
            env: work.env,
          })
        ).code,
      ).toBe(2);

      // Exit 3: PATH_CONFLICT (set without expect/replace, set wrong expect, rm wrong expect, rm missing with expect)
      const jsonConflict = await cli(
        work.stateDir,
        ["fs", "set", "p/x", cidB, "--json"],
        { env: work.env },
      );
      expect(jsonConflict.code).toBe(3);
      expect(JSON.parse(jsonConflict.out)).toMatchObject({
        code: "PATH_CONFLICT",
        exitCode: 3,
        path: "p/x",
        expectedCid: null,
        actualCid: cidA,
        oursCid: cidB,
      });
      const jsonNotFound = await cli(
        work.stateDir,
        ["fs", "rm", "p/nope", "--json"],
        { env: work.env },
      );
      expect(jsonNotFound.code).toBe(1);
      expect(JSON.parse(jsonNotFound.out)).toMatchObject({
        code: "PATH_NOT_FOUND",
        exitCode: 1,
      });
      const jsonSyntax = await cli(
        work.stateDir,
        ["fs", "set", "p/x", "not-a-cid", "--json"],
        { env: work.env },
      );
      expect(jsonSyntax.code).toBe(2);
      expect(JSON.parse(jsonSyntax.out)).toMatchObject({
        code: "INVALID_ARGUMENT",
        exitCode: 2,
      });
      expect(
        (
          await cli(
            work.stateDir,
            ["fs", "set", "p/x", cidB, "--expect", cidB],
            {
              env: work.env,
            },
          )
        ).code,
      ).toBe(3);
      expect(
        (
          await cli(work.stateDir, ["fs", "rm", "p/x", "--expect", cidB], {
            env: work.env,
          })
        ).code,
      ).toBe(3);
      expect(
        (
          await cli(work.stateDir, ["fs", "rm", "p/nope", "--expect", cidA], {
            env: work.env,
          })
        ).code,
      ).toBe(3);

      // Resource cleanup: finishRead called on both success and error
      const finishOk = vi.fn(() => Promise.resolve());
      fsHooks.listSwarmFsPath = (context) => {
        context.finishRead = finishOk;
        return Promise.resolve({
          swarm: LOCAL_SWARM_URL,
          headCid: "h",
          rootCid: "r",
          path: "",
          cid: "r",
          recursive: false,
          all: false,
          entries: [],
          truncated: false,
          skippedSubtrees: 0,
          virtual: false,
          readOnly: false,
          snapshotVersion: "unixfs",
          source: "cache",
          verifiedAt: "2026-12-03T14:00:00.000Z",
        });
      };
      expect(
        (await cli(work.stateDir, ["fs", "ls"], { env: work.env })).code,
      ).toBe(0);
      expect(finishOk).toHaveBeenCalledTimes(1);

      const finishErr = vi.fn(() => Promise.resolve());
      fsHooks.statSwarmFsPath = (context) => {
        context.finishRead = finishErr;
        return Promise.reject(
          new HostError("not found", 1, "PATH_NOT_FOUND", "state"),
        );
      };
      expect(
        (await cli(work.stateDir, ["fs", "stat", "missing"], { env: work.env }))
          .code,
      ).toBe(1);
      expect(finishErr).toHaveBeenCalledTimes(1);
    } finally {
      await work.cleanup();
    }
  });

  it("supports direct fs cat on single-file Artifact/Content Bundles, --entry/--raw, entryFile/title in stat/get, and --store-data-dir / IPAB_STORE_DIR isolation (ARCH-070)", async () => {
    // 1. CLI parsing & help for --store-data-dir and fs cat --entry
    expect(help("")).toContain("--store-data-dir PATH");
    expect(help("fs cat")).toContain("--entry");
    expect(
      parse([
        "--store-data-dir",
        "/tmp/store",
        "fs",
        "cat",
        "notes/a",
        "--entry",
      ]),
    ).toMatchObject({
      path: "fs cat",
      flags: { storeDataDir: "/tmp/store" },
      options: { entry: true },
    });
    expect(parse(["fs", "ls", "--store-data-dir=/tmp/store"])).toMatchObject({
      path: "fs ls",
      flags: { storeDataDir: "/tmp/store" },
    });
    expect(() =>
      parse([
        "--store-data-dir",
        "/tmp/a",
        "fs",
        "ls",
        "--store-data-dir",
        "/tmp/b",
      ]),
    ).toThrow("Duplicate option --store-data-dir");

    // 2. IPAB_STORE_DIR overrides ambient TASK_CONTENT_CONFIG
    const work = await createCliWorkspace();
    const isolatedStore = join(work.root, "isolated-store");
    try {
      const cfg = await storeConfiguration(null, {
        ...work.env,
        IPAB_STORE_DIR: isolatedStore,
      });
      expect(cfg.dataDir).toBe(isolatedStore);

      const mdFile = join(work.root, "note.md");
      await writeFile(mdFile, "# Hello ARCH-070\nDirect cat works!\n");

      // Publish single-file Artifact Bundle using --store-data-dir
      const pub = await cli(
        work.stateDir,
        [
          "--store-data-dir",
          isolatedStore,
          "fs",
          "set",
          "notes/hello",
          "--source",
          mdFile,
          "--json",
        ],
        { env: work.env },
      );
      expect(pub.code, pub.err).toBe(0);

      // Direct fs cat streams manifest.entry without temp dir
      const directCat = await cli(
        work.stateDir,
        ["--store-data-dir", isolatedStore, "fs", "cat", "notes/hello"],
        { env: work.env },
      );
      expect(directCat.code, directCat.err).toBe(0);
      expect(directCat.outBytes.toString("utf8")).toBe(
        "# Hello ARCH-070\nDirect cat works!\n",
      );

      // Explicit --entry with --offset / --bytes slices entry file
      const slicedCat = await cli(
        work.stateDir,
        [
          "--store-data-dir",
          isolatedStore,
          "fs",
          "cat",
          "notes/hello",
          "--entry",
          "--offset",
          "2",
          "--bytes",
          "5",
        ],
        { env: work.env },
      );
      expect(slicedCat.code, slicedCat.err).toBe(0);
      expect(slicedCat.outBytes.toString("utf8")).toBe("Hello");

      // --raw without --entry preserves raw directory view (rejects with IS_DIRECTORY)
      const rawCat = await cli(
        work.stateDir,
        [
          "--store-data-dir",
          isolatedStore,
          "fs",
          "cat",
          "notes/hello",
          "--raw",
        ],
        { env: work.env },
      );
      expect(rawCat.code).toBe(1);
      expect(rawCat.err).toContain("Target is a directory");

      // Plain non-bundle directory still rejects with IS_DIRECTORY
      const plainDirCat = await cli(
        work.stateDir,
        ["--store-data-dir", isolatedStore, "fs", "cat", "notes"],
        { env: work.env },
      );
      expect(plainDirCat.code).toBe(1);
      expect(plainDirCat.err).toContain("Target is a directory");

      // fs stat --json includes entryFile & title
      const statJson = await cli(
        work.stateDir,
        [
          "--store-data-dir",
          isolatedStore,
          "fs",
          "stat",
          "notes/hello",
          "--json",
        ],
        { env: work.env },
      );
      expect(statJson.code, statJson.err).toBe(0);
      expect(JSON.parse(statJson.out)).toMatchObject({
        isBundle: true,
        entryFile: "note.md",
        title: "note.md",
      });

      // fs get --json includes entryFile & title
      const getOutDir = join(work.root, "exported-hello");
      const getJson = await cli(
        work.stateDir,
        [
          "--store-data-dir",
          isolatedStore,
          "fs",
          "get",
          "notes/hello",
          "-o",
          getOutDir,
          "--json",
        ],
        { env: work.env },
      );
      expect(getJson.code, getJson.err).toBe(0);
      expect(JSON.parse(getJson.out)).toMatchObject({
        kind: "bundle",
        entryFile: "note.md",
        title: "note.md",
      });
    } finally {
      await work.cleanup();
    }
  });
});

function runBuiltCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 30_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [resolve("dist/main.js"), ...args], {
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, timeoutMs);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      accept({
        code: code ?? 1,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
  });
}

function rawSearchHttp(
  port: number,
  token: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
  return new Promise((accept, reject) => {
    const encoded = JSON.stringify(body);
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/v1/swarms/search",
        method: "POST",
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(encoded),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          accept({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end(encoded);
  });
}

describe(
  "fs search query validation E2E (BUG-023)",
  { tags: ["release-e2e"] },
  () => {
    it(
      "rejects invalid queries cold without starting a daemon, rejects via direct JSON API with 400/exit 2, and preserves valid search results",
      { timeout: 60_000 },
      async () => {
        const root = await mkdtemp(
          join(await realpath(tmpdir()), "ipab-fs-search-e2e-"),
        );
        const stateDir = join(root, "state");
        const storeDir = join(root, "store");
        const homeDir = join(root, "home");
        await mkdir(homeDir, { recursive: true });
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: homeDir,
          USERPROFILE: homeDir,
          IPAB_STATE_DIR: stateDir,
          IPAB_STORE_DIR: storeDir,
          IPAB_DAEMON_AUTOSTART: "1",
          IPAB_NO_OPEN_BROWSER: "1",
        };
        delete env.VITEST;
        const baseFlags = [
          "--state-dir",
          stateDir,
          "--store-data-dir",
          storeDir,
        ];
        try {
          // 1. Cold parse rejects empty & 257-char query with exit 2 and leaves no daemon endpoint
          for (const bad of ["", "x".repeat(257)]) {
            const res = await runBuiltCli(
              [...baseFlags, "fs", "search", bad, "--json"],
              env,
            );
            expect(res.code, res.stderr).toBe(2);
            expect(JSON.parse(res.stdout)).toEqual({
              error: "Search query must be 1..256 characters without controls.",
              code: "INVALID_ARGUMENT",
              exitCode: 2,
              phase: "arguments",
            });
          }
          await expect(
            stat(join(stateDir, "swarm-daemon", "endpoint.json")),
          ).rejects.toThrow();

          // 2. Warm daemon with local content
          const noteFile = join(root, "knowledge.md");
          await writeFile(noteFile, "# 知识 []*? note\n");
          const pub = await runBuiltCli(
            [
              ...baseFlags,
              "fs",
              "set",
              "notes/knowledge",
              "--source",
              noteFile,
              "--json",
            ],
            env,
          );
          expect(pub.code, pub.stderr).toBe(0);
          const beforeStat = JSON.parse(
            (
              await runBuiltCli(
                [...baseFlags, "fs", "stat", "/", "--json"],
                env,
              )
            ).stdout,
          ) as { cid: string };

          // Warm invalid CLI queries still exit 2 and leave local HEAD unchanged
          for (const bad of ["", "x".repeat(257)]) {
            const res = await runBuiltCli(
              [...baseFlags, "fs", "search", bad, "--json"],
              env,
            );
            expect(res.code, res.stderr).toBe(2);
            expect(JSON.parse(res.stdout)).toMatchObject({
              code: "INVALID_ARGUMENT",
              exitCode: 2,
              phase: "arguments",
            });
          }

          // Direct JSON API invalid queries return HTTP 400 / exitCode 2
          const ep = JSON.parse(
            await readFile(
              join(stateDir, "swarm-daemon", "endpoint.json"),
              "utf8",
            ),
          ) as { port: number; token: string };
          expect(ep.port).toBeGreaterThan(0);
          for (const bad of ["", "x".repeat(257)]) {
            const apiRes = await rawSearchHttp(ep.port, ep.token, {
              swarm: "local",
              q: bad,
            });
            expect(apiRes.status).toBe(400);
            expect(JSON.parse(apiRes.body)).toEqual({
              code: "INVALID_ARGUMENT",
              message:
                "Search query must be 1..256 characters without controls.",
              exitCode: 2,
              phase: "arguments",
            });
          }

          // Local HEAD unchanged
          const afterStat = JSON.parse(
            (
              await runBuiltCli(
                [...baseFlags, "fs", "stat", "/", "--json"],
                env,
              )
            ).stdout,
          ) as { cid: string };
          expect(afterStat.cid).toBe(beforeStat.cid);

          // Valid queries succeed with unchanged result shape
          for (const q of ["a", "x".repeat(256), "knowledge", "知识", "[]*?"]) {
            const ok = await runBuiltCli(
              [...baseFlags, "fs", "search", q, "--json"],
              env,
            );
            expect(ok.code, ok.stderr).toBe(0);
            const parsed = JSON.parse(ok.stdout) as {
              matches: unknown[];
              swarms: unknown[];
            };
            expect(Array.isArray(parsed.matches)).toBe(true);
            expect(Array.isArray(parsed.swarms)).toBe(true);
          }
        } finally {
          await runBuiltCli(
            [...baseFlags, "daemon", "stop", "--force"],
            env,
          ).catch(() => {});
          await rm(root, { recursive: true, force: true });
        }
      },
    );
  },
);

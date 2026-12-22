import { spawn } from "node:child_process";
import { IPAB_CHANNEL_PRE_LISTENER_BUFFER } from "@ipab/app-protocol/protocol";
import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createServer, request as httpRequest } from "node:http";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  readFile,
  readdir,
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
import { writeFile } from "node:fs/promises";
import { encodeSchema, openBundle, type BundleType } from "@ipab/bundle";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { CID } from "multiformats/cid";
import { appSchema } from "../src/space.js";
import { swarmFsTransport } from "../src/swarm.js";
import { swarmMetaType } from "../src/swarm-meta.js";
import { templateSchema } from "../src/template-definition.js";
import * as templateSources from "../src/template-source.js";
import { seedTemplateNames } from "../src/template-source.js";
import { skillType } from "../src/skill-definition.js";
import * as skillSources from "../src/skill-source.js";
import { Ownership } from "../src/history.js";
import { Retention } from "../../../packages/ipfs-store/dist/retention.js";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  daemonClientEndpoint,
  daemonEndpoint,
  serveDaemon,
} from "../src/daemon.js";
import {
  createDaemonApiHandler,
  DaemonService,
  KeyedMutex,
} from "../src/daemon-api.js";
import { DaemonClient } from "../src/daemon-client.js";
import { decodeIpcValue, encodeIpcValue } from "../src/daemon-protocol.js";
import { DaemonTelemetry } from "../src/daemon-telemetry.js";
import {
  openCliClient,
  resolveSwarmFromList,
  runPreparedApp,
} from "../src/cli-daemon.js";
import { HostError } from "../src/errors.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import * as swarmModule from "../src/swarm.js";
import * as skillsModule from "../src/skills.js";
import * as templatesModule from "../src/templates.js";
import { cli } from "./helpers.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import {
  app as makeAppBundle,
  content as makeContentBundle,
  importFiles,
  schemaCar,
} from "./helpers.js";
import type * as Identity from "../src/identity.js";

async function writeBindingCar(
  path: string,
  type: BundleType,
  value: string,
  resources: Record<string, string> = {},
) {
  const tree = memoryTree(
    new Map(
      Object.entries({
        ".bundle.yaml": JSON.stringify({
          title: "Binding fixture",
          entry: "entry.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(type),
        "entry.json": value,
        ...resources,
      }).map(([name, text]) => [name, new TextEncoder().encode(text)]),
    ),
  );
  const encoded = await encodeBundleCar(tree);
  try {
    const chunks: Uint8Array[] = [];
    for await (const chunk of encoded.stream) chunks.push(chunk);
    await writeFile(path, Buffer.concat(chunks));
    return encoded.cid.toString();
  } finally {
    await encoded.close();
  }
}

function runBindingBinary(args: string[], env: NodeJS.ProcessEnv) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(
    (accept, reject) => {
      const child = spawn(
        process.execPath,
        [resolve("dist/main.js"), ...args],
        {
          env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
        },
      );
      const stdout: Buffer[] = [],
        stderr: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
      child.once("error", reject);
      child.once("close", (code) => {
        accept({
          code: code ?? 1,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        });
      });
      child.stdin.end();
    },
  );
}

describe(
  "built CLI source and version smoke",
  { tags: ["release-e2e"] },
  () => {
    it("D01: runs the built CLI through an isolated owned daemon, raw/payload reads and opaque App argv", async () => {
      const root = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-binding-binary-"),
      );
      const stateDir = join(root, "state"),
        home = join(root, "home"),
        config = join(root, "content.json");
      await mkdir(home, { recursive: true });
      await writeFile(
        config,
        JSON.stringify({ backend: "local", dataDir: join(root, "blocks") }),
      );
      const env = {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        IPAB_STATE_DIR: stateDir,
        TASK_CONTENT_CONFIG: config,
      };
      const run = async (args: string[], expected = 0) => {
        const result = await runBindingBinary(
          ["--state-dir", stateDir, ...args],
          env,
        );
        expect(result.code, result.stderr).toBe(expected);
        return result;
      };
      let owned: DaemonClient | undefined;
      try {
        const rejected = await run(
          ["fs", "set", "reject", "--source", "missing.car", "--snapshot"],
          2,
        );
        expect(rejected.stdout).toBe("");
        expect(rejected.stderr).toContain('Unknown option "--snapshot"');
        await expect(stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
        const note = join(root, "note.car"),
          app = join(root, "app.car"),
          meta = join(root, "meta.car");
        const noteType = { contentType: "application/json" };
        const noteCid = await writeBindingCar(note, noteType, '{"note":true}');
        const schema = await encodeSchema(noteType);
        const supported = schemaCar(
          [schema.cid],
          [{ cid: schema.cid, bytes: schema.bytes }],
        );
        const appTree = memoryTree(
          new Map<string, Uint8Array>([
            [
              ".bundle.yaml",
              new TextEncoder().encode(
                JSON.stringify({
                  title: "Echo",
                  entry: "entry.json",
                  type: ".bundle-type.yaml",
                }),
              ),
            ],
            [
              ".bundle-type.yaml",
              new TextEncoder().encode(JSON.stringify(appSchema)),
            ],
            [
              "entry.json",
              new TextEncoder().encode(
                JSON.stringify({
                  name: "Echo",
                  version: "0.0.0",
                  entry: "resources/app.cjs",
                  supportedSchemas: "resources/supported-schemas.car",
                }),
              ),
            ],
            [
              "resources/app.cjs",
              new TextEncoder().encode(
                "process.stdout.write(JSON.stringify(process.argv.slice(2)))",
              ),
            ],
            ["resources/supported-schemas.car", supported],
          ]),
        );
        const encoded = await encodeBundleCar(appTree);
        let actualAppCid: string;
        try {
          const chunks: Uint8Array[] = [];
          for await (const chunk of encoded.stream) chunks.push(chunk);
          await writeFile(app, Buffer.concat(chunks));
          actualAppCid = encoded.cid.toString();
        } finally {
          await encoded.close();
        }
        await writeBindingCar(
          meta,
          swarmMetaType,
          JSON.stringify({
            templatePath: "ipab/templates",
            registryPath: "ipab/registry",
            skillPath: "ipab/skills",
          }),
        );
        const direct = JSON.parse(
          (await run(["fs", "set", "apps/tool", "--source", app, "--json"]))
            .stdout,
        ) as { cid: string; headCid: string };
        expect(direct.cid).toBe(actualAppCid);
        const endpoint = await daemonClientEndpoint(stateDir);
        expect(endpoint?.pid).toBeGreaterThan(0);
        owned = new DaemonClient({
          stateDir,
          endpoint: endpoint!,
          autoStart: false,
        });
        expect(await owned.request("GET", "/health")).toMatchObject({
          pid: endpoint!.pid,
          stateDir,
          api: "v1",
        });
        const appBound = await run([
          "fs",
          "set",
          "versions/app",
          "--source",
          app,
          "--json",
        ]);
        const boundApp = JSON.parse(appBound.stdout) as { cid: string };
        expect(boundApp.cid).toBe(actualAppCid);
        await run(["fs", "set", "versions/meta", "--source", meta, "--json"]);
        const tail = [
          "--swarm",
          "tail",
          "--source",
          "x",
          "--snapshot",
          "--json",
          "--help",
        ];
        const execResult = JSON.parse(
          (
            await run([
              "exec",
              "--wait",
              "--json",
              "ipab://local/versions/app",
              ...tail,
            ])
          ).stdout,
        ) as { runId: string; status: string; exitCode: number };
        expect(execResult.status).toBe("finished");
        expect(execResult.exitCode).toBe(0);
        const execHistory = JSON.parse(
          (await run(["session", "show", execResult.runId, "--json"])).stdout,
        ) as { run: { argv: string[] } };
        expect(execHistory.run.argv).toEqual(tail);
        await run(["fs", "set", "notes/x", "--source", note, "--json"]);
        await run([
          "binding",
          "set",
          schema.cid.toString(),
          "ipab://local/versions/app",
        ]);
        const openResult = JSON.parse(
          (await run(["open", "--wait", "--json", "ipab://local/notes/x"]))
            .stdout,
        ) as { bundleCid: string; status: string; exitCode: number };
        expect(openResult.bundleCid).toBe(noteCid);
        expect(openResult.status).toBe("finished");
        expect(openResult.exitCode).toBe(0);
        const payloadDir = join(root, "payload"),
          rawDir = join(root, "raw");
        const payload = JSON.parse(
          (
            await run([
              "fs",
              "get",
              "ipab://local/versions/app",
              "--output",
              payloadDir,
              "--json",
            ])
          ).stdout,
        ) as { cid: string; targetCid: string };
        expect(payload).toMatchObject({
          cid: actualAppCid,
          targetCid: actualAppCid,
        });
        await run([
          "fs",
          "get",
          "ipab://local/versions/app",
          "--raw",
          "--output",
          rawDir,
        ]);
        const entry = JSON.parse(
          await readFile(join(rawDir, "entry.json"), "utf8"),
        ) as { name: string };
        expect(entry.name).toBe("Echo");
        const updatedTool = JSON.parse(
          (
            await run([
              "fs",
              "set",
              "apps/tool",
              "--source",
              note,
              "--expect",
              actualAppCid,
              "--json",
            ])
          ).stdout,
        ) as { cid: string };
        expect(updatedTool.cid).toBe(noteCid);
        await run(
          ["fs", "set", "apps/tool", "--source", app, "--expect", actualAppCid],
          3,
        );
        expect(
          (
            await owned.swarms.fsStat({
              swarm: LOCAL_SWARM_URL,
              path: "apps/tool",
            })
          ).cid,
        ).toBe(updatedTool.cid);
        expect((await daemonClientEndpoint(stateDir))?.pid).toBe(endpoint!.pid);
        const homeEntries = (await readdir(home)).filter(
          (entry) => !(process.platform === "win32" && entry === "AppData"),
        );
        expect(homeEntries).toEqual([]);
      } finally {
        const endpoint = await daemonClientEndpoint(stateDir);
        if (endpoint) {
          owned ??= new DaemonClient({ stateDir, endpoint, autoStart: false });
          expect(await owned.request("GET", "/health")).toMatchObject({
            pid: endpoint.pid,
            stateDir,
            api: "v1",
          });
          expect(
            await owned.request("POST", "/v1/daemon/shutdown", {}),
          ).toEqual({ ok: true });
          await vi.waitFor(async () => {
            expect(await daemonClientEndpoint(stateDir)).toBeNull();
            try {
              process.kill(endpoint.pid, 0);
              throw new Error("Owned daemon is still running.");
            } catch (cause) {
              expect(cause).toMatchObject({ code: "ESRCH" });
            }
          });
        }
        await rm(root, { recursive: true, force: true });
      }
    }, 30_000);
  },
);

vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof Identity>();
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

function rawRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  omitHost?: boolean;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((accept, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
        setHost: !options.omitHost,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          accept({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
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

describe("daemon HTTP loopback API and client", { tags: ["unit"] }, () => {
  const seedTemplates = new Map<
    (typeof seedTemplateNames)[number],
    Awaited<ReturnType<typeof templateSources.seedTemplateSource>>
  >();
  let seedSkill: Awaited<ReturnType<typeof skillSources.seedSkillSource>>;
  let workDir: string;
  let stateDir: string;
  let storeDir: string;
  let service: DaemonService | undefined;
  let store: IpfsStore | undefined;
  let telemetry: DaemonTelemetry | undefined;
  let closeServer: (() => Promise<void>) | undefined;
  const extraCleanups: Array<() => Promise<void> | void> = [];

  beforeAll(async () => {
    for (const selector of seedTemplateNames) {
      seedTemplates.set(
        selector,
        await tinySeedFixture(
          `Daemon ${selector}`,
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

  async function mountDaemon(
    options: {
      env?: NodeJS.ProcessEnv;
      onShutdown?: () => void;
      fetch?: typeof fetch;
    } = {},
  ) {
    telemetry = new DaemonTelemetry({
      env: options.env ?? {},
      logPath: join(stateDir, "swarm-daemon", "telemetry.log"),
    });
    store = new IpfsStore({
      backend: "local",
      dataDir: storeDir,
      singleProcessCoordination: true,
      onCoordinationEvent: (event) => {
        telemetry!.recordCoordination(event);
      },
      onSqlEvent: (event) => {
        telemetry!.recordSql(event);
      },
    });
    service = await DaemonService.create({
      stateDir,
      env: options.env ?? {},
      store,
      telemetry,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    closeServer = await serveDaemon(stateDir, {
      port: 0,
      env: options.env ?? {},
      apiHandler: createDaemonApiHandler(service),
      ...(options.onShutdown ? { onShutdown: options.onShutdown } : {}),
      hasActiveWork: () => service!.hasActiveRuns(),
      status: () => ({
        v: 1,
        pid: process.pid,
        stateDir,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        uiUrl: "http://127.0.0.1/",
        listen: "loopback",
        syncInterval: 60,
        swarms: [],
        logs: [],
        observability: telemetry!.snapshot(),
      }),
    });
    const endpoint = await daemonClientEndpoint(stateDir);
    if (!endpoint) throw new Error("Expected live daemon client endpoint.");
    const client = new DaemonClient({
      stateDir,
      endpoint,
      autoStart: false,
    });
    return { endpoint, client };
  }

  beforeEach(async () => {
    vi.spyOn(templateSources, "seedTemplateSource").mockImplementation(
      (selector) => {
        const source = seedTemplates.get(selector);
        if (!source)
          return Promise.reject(new Error("Missing local template fixture"));
        return Promise.resolve(source);
      },
    );
    vi.spyOn(skillSources, "seedSkillSource").mockResolvedValue(seedSkill);
    workDir = await mkdtemp(join(await realpath(tmpdir()), "ipab-daemon-api-"));
    stateDir = join(workDir, "state");
    storeDir = join(workDir, "blocks");
    await mkdir(storeDir, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (extraCleanups.length > 0) {
      const fn = extraCleanups.pop()!;
      await Promise.resolve(fn()).catch(() => {});
    }
    await closeServer?.();
    closeServer = undefined;
    await service?.close();
    service = undefined;
    await store?.close();
    store = undefined;
    await telemetry?.flush();
    telemetry = undefined;
    await rm(workDir, { recursive: true, force: true });
  });

  it(
    "I20: propagates real HTTP disconnect only to the owned source operation before CAS",
    { tags: ["release-e2e"] },
    async () => {
      const { client } = await mountDaemon();
      const source = join(workDir, "http-cancel.txt");
      await writeFile(source, "HTTP cancellation source");
      const before = await client.swarms.fsStat({
        swarm: LOCAL_SWARM_URL,
        path: "/",
      });
      let imported!: () => void,
        resume!: () => void,
        aborted!: () => void,
        finished!: () => void;
      const importedPromise = new Promise<void>((resolve) => {
        imported = resolve;
      });
      const resumePromise = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const abortedPromise = new Promise<void>((resolve) => {
        aborted = resolve;
      });
      const finishedPromise = new Promise<void>((resolve) => {
        finished = resolve;
      });
      const originalImport = Reflect.get(Ownership.prototype, "importBlocks");
      const importPort = vi.spyOn(Ownership.prototype, "importBlocks");
      importPort.mockImplementation(async function (this: Ownership, ...args) {
        const result = await originalImport.call(this, ...args);
        imported();
        await resumePromise;
        return result;
      });
      const originalBind = swarmModule.bindPublicationSource;
      const bindPort = vi
        .spyOn(swarmModule, "bindPublicationSource")
        .mockImplementation(async (...args) => {
          expect(args[2].signal).toBeDefined();
          args[2].signal?.addEventListener("abort", aborted, { once: true });
          try {
            return await originalBind(...args);
          } finally {
            finished();
          }
        });
      const controller = new AbortController();
      const response = client.swarms
        .fsSet(
          {
            kind: "fs",
            swarm: LOCAL_SWARM_URL,
            path: "http-cancel",
            source,
          },
          { signal: controller.signal, ndjson: true },
        )
        .catch((cause: unknown) => cause);
      await importedPromise;
      expect(
        (await client.swarms.fsStat({ swarm: LOCAL_SWARM_URL, path: "/" }))
          .headCid,
      ).toBe(before.headCid);
      controller.abort(
        new HostError("HTTP cancellation", 130, "CANCELLED", "daemon"),
      );
      await abortedPromise;
      resume();
      await finishedPromise;
      expect(await response).toMatchObject({ exitCode: 130 });
      importPort.mockRestore();
      bindPort.mockRestore();
      expect(
        (await client.swarms.fsStat({ swarm: LOCAL_SWARM_URL, path: "/" }))
          .headCid,
      ).toBe(before.headCid);
      await expect(
        client.swarms.fsStat({ swarm: LOCAL_SWARM_URL, path: "http-cancel" }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });
    },
  );

  it(
    "I21: reports confirmed target when temporary cleanup fails and preserves an earlier unknown-CAS error",
    { tags: ["release-e2e"] },
    async () => {
      const { client } = await mountDaemon();
      const source = join(workDir, "cleanup.txt");
      await writeFile(source, "Cleanup failure fixture");
      const discard = vi
        .spyOn(IpfsStore.prototype, "discardImport")
        .mockRejectedValueOnce(new Error("cleanup sentinel"));
      let failure: unknown;
      try {
        await client.swarms.fsSet({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          path: "cleanup/confirmed",
          source,
        });
      } catch (cause) {
        failure = cause;
      }
      expect(failure).toMatchObject({ code: "OPERATION_FAILED", exitCode: 1 });
      discard.mockRestore();
      const confirmed = await client.swarms.fsStat({
        swarm: LOCAL_SWARM_URL,
        path: "cleanup/confirmed",
      });
      expect(failure).toMatchObject({
        message: expect.stringContaining(
          `Binding completed as ${confirmed.cid ?? ""}`,
        ) as unknown,
      });

      const write = vi
        .spyOn(swarmFsTransport, "writeNamesHead")
        .mockRejectedValueOnce(new Error("unknown CAS sentinel"));
      const failedDiscard = vi
        .spyOn(IpfsStore.prototype, "discardImport")
        .mockRejectedValueOnce(new Error("secondary cleanup sentinel"));
      await expect(
        client.swarms.fsSet({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          path: "cleanup/unknown",
          source,
        }),
      ).rejects.toMatchObject({
        code: "HEAD_UNCONFIRMED",
        message: expect.stringContaining("unknown CAS sentinel") as unknown,
      });
      write.mockRestore();
      failedDiscard.mockRestore();
      await expect(
        client.swarms.fsStat({
          swarm: LOCAL_SWARM_URL,
          path: "cleanup/unknown",
        }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });
    },
  );

  it(
    "I18: executes discriminated raw/source/version variants and rejects invalid modes early",
    { tags: ["release-e2e"] },
    async () => {
      const { client } = await mountDaemon();
      const source = join(workDir, "note.txt");
      await writeFile(source, "API source");
      const direct = await client.swarms.fsSet({
        kind: "fs",
        swarm: LOCAL_SWARM_URL,
        path: "notes/direct",
        source,
      });
      expect(Object.keys(direct).sort()).toEqual(
        [
          "swarm",
          "path",
          "cid",
          "previousCid",
          "headCid",
          "previousHeadCid",
          "rootCid",
          "previousRootCid",
          "changed",
        ].sort(),
      );
      const raw = await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "notes/raw",
        cid: direct.cid,
      });
      expect(raw.cid).toBe(direct.cid);
      const absentCid =
        "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
      for (const path of ["notes/direct", "missing-version"])
        await expect(
          client.swarms.fsSet({
            kind: "fs",
            swarm: LOCAL_SWARM_URL,
            path,
            source,
            expect: absentCid,
          }),
        ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });
      expect(
        (
          await client.swarms.fsStat({
            swarm: LOCAL_SWARM_URL,
            path: "notes/direct",
          })
        ).cid,
      ).toBe(direct.cid);
      for (const invalid of [
        { kind: "unknown" },
        { kind: "publish" },
        { kind: "fs" },
        { kind: "fs", cid: direct.cid, source },
        { kind: "fs", source: "missing", path: "x", snapshot: false },
      ])
        await expect(
          client.request("POST", "/v1/swarms/fs/set", {
            swarm: "sentinel-not-registered",
            path: "x",
            ...invalid,
          }),
        ).rejects.toMatchObject({ exitCode: 2, code: "INVALID_ARGUMENT" });
      await expect(
        client.request("POST", "/v1/swarms/fs/set", {
          cid: direct.cid,
          path: "x",
        }),
      ).rejects.toMatchObject({ exitCode: 2 });
    },
  );

  it(
    "I13/I14/I15: binds every Bundle type directly with CAS validation",
    { tags: ["release-e2e"], timeout: 30_000 },
    async () => {
      const { client } = await mountDaemon();
      const noteType = { contentType: "application/json" };
      const cases: Array<
        [string, BundleType, string, Record<string, string>?]
      > = [
        ["note", noteType, '{"note":true}'],
        [
          "app",
          appSchema,
          JSON.stringify({
            name: "App",
            version: "0.0.0",
            entry: "resources/app.cjs",
          }),
          { "resources/app.cjs": "console.log('app')" },
        ],
        [
          "meta",
          swarmMetaType,
          JSON.stringify({
            templatePath: "ipab/templates",
            registryPath: "ipab/registry",
            skillPath: "ipab/skills",
          }),
        ],
        [
          "template",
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
          { "project/README.md": "Template" },
        ],
        [
          "skill",
          skillType,
          "---\nname: binding\ndescription: Test binding\n---\n# Binding\n",
        ],
      ];
      for (const [name, type, value, resources] of cases) {
        const source = join(workDir, `${name}.car`);
        const contentCid = await writeBindingCar(
          source,
          type,
          value,
          resources,
        );
        const direct = await client.swarms.fsSet({
          swarm: LOCAL_SWARM_URL,
          path: `direct/${name}`,
          source,
        });
        expect(direct.cid).toBe(contentCid);
        const rebind = await client.swarms.fsSet({
          swarm: LOCAL_SWARM_URL,
          path: `direct/${name}`,
          source,
          expect: direct.cid,
        });
        expect(rebind.cid).toBe(contentCid);
        await expect(
          client.swarms.fsSet({
            swarm: LOCAL_SWARM_URL,
            path: `direct/${name}`,
            source,
            expect:
              "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
          }),
        ).rejects.toMatchObject({ code: "PATH_CONFLICT", exitCode: 3 });
        expect(
          (
            await client.swarms.fsStat({
              swarm: LOCAL_SWARM_URL,
              path: `direct/${name}`,
            })
          ).cid,
        ).toBe(contentCid);
      }
    },
  );

  it(
    "I22/I23: hands stages to durable ownership and preserves previous App source after actual GC/reopen",
    { tags: ["release-e2e"] },
    async () => {
      const { client } = await mountDaemon();
      const oldSource = join(workDir, "old-source.txt");
      await writeFile(oldSource, "Old App source");
      const sourcePin = await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "sources/old",
        source: oldSource,
      });
      const oldCar = join(workDir, "old-app.car");
      const oldCid = await writeBindingCar(
        oldCar,
        appSchema,
        JSON.stringify({
          name: "Old App",
          version: "0.0.0",
          entry: "resources/app.cjs",
          source: { cid: sourcePin.cid },
        }),
        { "resources/app.cjs": "console.log('old')" },
      );
      const old = await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "versions/item",
        source: oldCar,
      });
      expect(old.cid).toBe(oldCid);
      const originalStage = Reflect.get(IpfsStore.prototype, "stageBlock");
      const stagePort = vi.spyOn(IpfsStore.prototype, "stageBlock");
      const originalStageBatch = Reflect.get(
        IpfsStore.prototype,
        "stageBlocks",
      );
      const stageBatchPort = vi.spyOn(IpfsStore.prototype, "stageBlocks");
      let stagedGc = 0;
      stagePort.mockImplementation(async function (
        this: IpfsStore,
        session,
        cid,
        bytes,
        options,
      ) {
        await originalStage.call(this, session, cid, bytes, options);
        if (!session.startsWith("publication:")) return;
        await store!.gc();
        expect(await store!.block.get(cid.toString())).toEqual(bytes);
        stagedGc++;
      });
      stageBatchPort.mockImplementation(async function (
        this: IpfsStore,
        session,
        blocks,
        options,
      ) {
        await originalStageBatch.call(this, session, blocks, options);
        if (!session.startsWith("publication:")) return;
        await store!.gc();
        for (const { cid, bytes } of blocks) {
          expect(await store!.block.get(cid.toString())).toEqual(bytes);
          stagedGc++;
        }
      });
      const originalImport = Reflect.get(Retention.prototype, "importBatch");
      const importPort = vi.spyOn(Retention.prototype, "importBatch");
      let preparedGc = 0,
        importedGc = 0;
      importPort.mockImplementation(async function (
        this: Retention,
        session,
        entries,
        root,
        owner,
        signal,
        onRetained,
        port,
      ) {
        if (!session.startsWith("publication:") || !owner || !port)
          return originalImport.call(
            this,
            session,
            entries,
            root,
            owner,
            signal,
            onRetained,
            port,
          );
        let queuedGc: Promise<unknown> | undefined;
        await originalImport.call(
          this,
          session,
          entries,
          root,
          owner,
          signal,
          async () => {
            await onRetained?.();
            expect(service!.state.hold(owner)?.roots).toContain(root);
            const metadata = new DatabaseSync(
              join(storeDir, "retention/retention.sqlite"),
              { readOnly: true },
            );
            try {
              expect(
                metadata
                  .prepare("SELECT cid FROM intents WHERE id=? AND cid=?")
                  .all(owner, root),
              ).toHaveLength(1);
            } finally {
              metadata.close();
            }
            queuedGc = store!.gc();
          },
          {
            ...port,
            prepare: async (cid, prepareSignal) => {
              const metadata = new DatabaseSync(
                join(storeDir, "retention/retention.sqlite"),
                { readOnly: true },
              );
              try {
                expect(
                  metadata
                    .prepare("SELECT cid FROM intents WHERE id=? AND cid=?")
                    .all(owner, root),
                ).toHaveLength(1);
                expect(
                  metadata
                    .prepare("SELECT cid FROM stages WHERE id=?")
                    .all(session).length,
                ).toBeGreaterThan(0);
              } finally {
                metadata.close();
              }
              await store!.gc();
              expect((await store!.block.get(root)).byteLength).toBeGreaterThan(
                0,
              );
              preparedGc++;
              return port.prepare(cid, prepareSignal);
            },
          },
        );
        await queuedGc;
        expect((await store!.block.get(root)).byteLength).toBeGreaterThan(0);
        importedGc++;
      });
      const current = join(workDir, "current.txt");
      await writeFile(current, "Intermediate unique payload");
      const first = await client.swarms.fsSet({
        kind: "fs",
        swarm: LOCAL_SWARM_URL,
        path: "versions/item",
        source: current,
        expect: oldCid,
      });
      await writeFile(current, "Final independently collectible payload");
      const last = await client.swarms.fsSet({
        kind: "fs",
        swarm: LOCAL_SWARM_URL,
        path: "versions/item",
        source: current,
        expect: first.cid,
      });
      expect(stagedGc).toBeGreaterThan(0);
      expect(importedGc).toBe(2);
      expect(preparedGc).toBe(2);
      vi.restoreAllMocks();
      await client.swarms.fsRm({
        swarm: LOCAL_SWARM_URL,
        path: "sources/old",
        expect: sourcePin.cid,
      });
      await store!.gc();
      const metadataWhilePublished = new DatabaseSync(
        join(storeDir, "retention/retention.sqlite"),
        { readOnly: true },
      );
      try {
        expect(
          metadataWhilePublished
            .prepare("SELECT id FROM owners WHERE id LIKE 'publication:%'")
            .all(),
        ).toEqual([]);
        expect(
          metadataWhilePublished.prepare("SELECT * FROM stages").all(),
        ).toEqual([]);
        expect(
          metadataWhilePublished.prepare("SELECT * FROM intents").all(),
        ).toEqual([]);
      } finally {
        metadataWhilePublished.close();
      }
      {
        const bundle = await openBundle(CID.parse(last.cid), {
          resolveCid: (key) => store!.block.get(key.toString()),
        });
        const file = await bundle.readFile(bundle.manifest.entry);
        const chunks: Uint8Array[] = [];
        for await (const chunk of file) chunks.push(chunk);
        expect(Buffer.concat(chunks).byteLength).toBeGreaterThan(0);
      }
      // Once the bound path is removed, GC reclaims it cleanly.
      await client.swarms.fsRm({
        swarm: LOCAL_SWARM_URL,
        path: "versions/item",
        expect: last.cid,
      });
      await store!.gc();
      const metadata = new DatabaseSync(
        join(storeDir, "retention/retention.sqlite"),
        { readOnly: true },
      );
      try {
        expect(
          metadata
            .prepare("SELECT id FROM owners WHERE id LIKE 'publication:%'")
            .all(),
        ).toEqual([]);
        expect(metadata.prepare("SELECT * FROM stages").all()).toEqual([]);
        expect(metadata.prepare("SELECT * FROM intents").all()).toEqual([]);
      } finally {
        metadata.close();
      }
      await closeServer!();
      closeServer = undefined;
      await service!.close();
      service = undefined;
      await store!.close();
      store = new IpfsStore({ backend: "local", dataDir: storeDir });
      for (const cid of [oldCid, sourcePin.cid, first.cid, last.cid]) {
        await expect(store.block.get(cid)).rejects.toThrow();
      }
      expect(await readFile(oldSource, "utf8")).toBe("Old App source");
    },
  );

  it(
    "I19: rejects unauthorized/raw previous targets and keeps failed onRetained intent protected through GC",
    { tags: ["release-e2e"] },
    async () => {
      const { client } = await mountDaemon();
      const pointerPort = vi
        .spyOn(swarmFsTransport, "pointer")
        .mockRejectedValueOnce(new HostError("permission sentinel"));
      await expect(
        client.swarms.fsSet({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          path: "forbidden",
          source: "absent.car",
        }),
      ).rejects.toThrow("permission sentinel");
      pointerPort.mockRestore();
      const file = join(workDir, "note.txt");
      await writeFile(file, "Retained despite Hold callback failure");
      const before = await client.swarms.fsStat({
        swarm: LOCAL_SWARM_URL,
        path: "/",
      });
      const saveHold = service!.state.saveHold.bind(service!.state);
      let failedRoot: string | undefined;
      const fault = vi
        .spyOn(service!.state, "saveHold")
        .mockImplementation((hold) => {
          if (
            !failedRoot &&
            hold.owner.includes(":publication:") &&
            hold.roots.length
          ) {
            failedRoot = hold.roots[0];
            throw new HostError("onRetained sentinel");
          }
          saveHold(hold);
        });
      await expect(
        client.swarms.fsSet({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          path: "versions/failure",
          source: file,
        }),
      ).rejects.toThrow("durable intents remain for retry");
      fault.mockRestore();
      expect(failedRoot).toBeDefined();
      expect(
        (await client.swarms.fsStat({ swarm: LOCAL_SWARM_URL, path: "/" }))
          .headCid,
      ).toBe(before.headCid);
      await store!.gc();
      expect((await store!.block.get(failedRoot!)).byteLength).toBeGreaterThan(
        0,
      );
      const metadata = new DatabaseSync(
        join(storeDir, "retention/retention.sqlite"),
        { readOnly: true },
      );
      try {
        expect(
          metadata
            .prepare("SELECT cid FROM intents WHERE cid=?")
            .all(failedRoot!),
        ).toHaveLength(1);
      } finally {
        metadata.close();
      }
      expect(
        service!.state
          .holds()
          .some(
            (hold) => hold.owner.includes(":publication:") && hold.pid === null,
          ),
      ).toBe(true);
      const rawCid = await swarmModule.jsonBundle(
        store!,
        { contentType: "application/json" },
        { unrelated: true },
      );
      const raw = CID.parse(rawCid);
      const rawBytes = new TextEncoder().encode("raw previous is not a Bundle");
      const rawHash = await import("multiformats/hashes/sha2").then(
        ({ sha256 }) => sha256.digest(rawBytes),
      );
      const rawTarget = CID.createV1(0x55, rawHash);
      await store!.put(rawTarget, rawBytes);
      await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "raw-history",
        cid: rawTarget.toString(),
      });
      await client.swarms.fsSet({
        kind: "fs",
        swarm: LOCAL_SWARM_URL,
        path: "raw-history",
        source: raw.toString(),
        expect: rawTarget.toString(),
      });
      expect(
        (
          await client.swarms.fsStat({
            swarm: LOCAL_SWARM_URL,
            path: "raw-history",
          })
        ).cid,
      ).toBe(raw.toString());
    },
  );

  it(
    "I20/I21: cancels only the new operation and reports unknown versus confirmed CAS accurately",
    { tags: ["release-e2e"] },
    async () => {
      const { client } = await mountDaemon();
      const file = join(workDir, "cancel.txt");
      await writeFile(file, "Cancelable source");
      const context: swarmModule.SwarmContext = {
        store: store!,
        state: service!.state,
        stateDir,
        env: {},
      };
      const before = await client.swarms.fsStat({
        swarm: LOCAL_SWARM_URL,
        path: "/",
      });
      const controller = new AbortController();
      const originalImport = Reflect.get(Ownership.prototype, "importBlocks");
      const importPort = vi.spyOn(Ownership.prototype, "importBlocks");
      let imported!: () => void;
      let resume!: () => void;
      const importedPromise = new Promise<void>((resolve) => {
        imported = resolve;
      });
      const resumePromise = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let paused = false;
      importPort.mockImplementation(async function (
        this: Ownership,
        session,
        blocks,
        root,
        options,
      ) {
        const result = await originalImport.call(
          this,
          session,
          blocks,
          root,
          options,
        );

        if (!paused) {
          paused = true;
          imported();
          await resumePromise;
        }
        return result;
      });
      const writing = swarmModule.bindPublicationSource(context, file, {
        kind: "fs",
        swarm: LOCAL_SWARM_URL,
        name: "cancel/preparation",
        signal: controller.signal,
      });
      const outcome = writing.catch((cause: unknown) => cause);
      await importedPromise;
      const independent = await client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "independent",
        source: file,
      });
      expect(independent.changed).toBe(true);
      controller.abort(
        new HostError("cancel sentinel", 130, "CANCELLED", "publication"),
      );
      resume();
      expect(await outcome).toMatchObject({ code: "CANCELLED", exitCode: 130 });
      importPort.mockRestore();
      expect(
        (await client.swarms.fsStat({ swarm: LOCAL_SWARM_URL, path: "/" }))
          .headCid,
      ).toBe(independent.headCid);
      expect(independent.headCid).not.toBe(before.headCid);
      const noopController = new AbortController();
      const originalSnapshot =
        swarmFsTransport.readSnapshot.bind(swarmFsTransport);
      const noopSnapshot = vi
        .spyOn(swarmFsTransport, "readSnapshot")
        .mockImplementationOnce(async (...args) => {
          const result = await originalSnapshot(...args);
          noopController.abort(
            new HostError("no-op canceled", 130, "CANCELLED", "publication"),
          );
          return result;
        });
      await expect(
        swarmModule.bindPublicationSource(context, file, {
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          name: "independent",
          signal: noopController.signal,
        }),
      ).rejects.toMatchObject({ code: "CANCELLED", exitCode: 130 });
      noopSnapshot.mockRestore();
      expect(
        (await client.swarms.fsStat({ swarm: LOCAL_SWARM_URL, path: "/" }))
          .headCid,
      ).toBe(independent.headCid);

      const retryController = new AbortController();
      const retryWrite = vi
        .spyOn(swarmFsTransport, "writeNamesHead")
        .mockImplementationOnce(() => {
          retryController.abort(
            new HostError("retry canceled", 130, "CANCELLED", "publication"),
          );
          return Promise.reject(
            new HostError("retry", 1, "HEAD_CONFLICT", "publication"),
          );
        });
      await expect(
        swarmModule.bindPublicationSource(context, file, {
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          name: "cancel/retry",
          signal: retryController.signal,
        }),
      ).rejects.toMatchObject({ code: "CANCELLED" });
      expect(retryWrite).toHaveBeenCalledTimes(1);
      retryWrite.mockRestore();
      expect(
        (await client.swarms.fsStat({ swarm: LOCAL_SWARM_URL, path: "/" }))
          .headCid,
      ).toBe(independent.headCid);

      const originalWrite =
        swarmFsTransport.writeNamesHead.bind(swarmFsTransport);
      const writePort = vi
        .spyOn(swarmFsTransport, "writeNamesHead")
        .mockImplementationOnce(async (...args) => {
          await originalWrite(...args);
          throw new Error("lost CAS response");
        });
      await expect(
        client.swarms.fsSet({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          path: "uncertain",
          source: file,
        }),
      ).rejects.toMatchObject({ code: "HEAD_UNCONFIRMED", exitCode: 1 });
      writePort.mockRestore();
      const observed = await client.swarms.fsStat({
        swarm: LOCAL_SWARM_URL,
        path: "uncertain",
      });
      expect(observed.cid).toBe(independent.cid);

      const beforeWrite = vi
        .spyOn(swarmFsTransport, "writeNamesHead")
        .mockRejectedValueOnce(new Error("connection lost before CAS"));
      await expect(
        client.swarms.fsSet({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          path: "not-written",
          source: file,
        }),
      ).rejects.toMatchObject({ code: "HEAD_UNCONFIRMED", exitCode: 1 });
      beforeWrite.mockRestore();
      await expect(
        client.swarms.fsStat({ swarm: LOCAL_SWARM_URL, path: "not-written" }),
      ).rejects.toMatchObject({ code: "PATH_NOT_FOUND" });

      const confirmedController = new AbortController();
      const confirmedWrite = vi
        .spyOn(swarmFsTransport, "writeNamesHead")
        .mockImplementationOnce(async (...args) => {
          const result = await originalWrite(...args);
          confirmedController.abort(
            new HostError(
              "confirmed canceled",
              130,
              "CANCELLED",
              "publication",
            ),
          );
          return result;
        });
      await expect(
        swarmModule.bindPublicationSource(context, file, {
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          name: "cancel/confirmed",
          signal: confirmedController.signal,
        }),
      ).rejects.toMatchObject({
        code: "PIN_STALE",
        message: expect.stringContaining("HEAD updated") as unknown,
      });
      confirmedWrite.mockRestore();
      expect(
        (
          await client.swarms.fsStat({
            swarm: LOCAL_SWARM_URL,
            path: "cancel/confirmed",
          })
        ).cid,
      ).toBe(independent.cid);

      const refreshPort = vi
        .spyOn(swarmFsTransport, "swarmHeader")
        .mockRejectedValueOnce(new Error("refresh sentinel"));
      await expect(
        client.swarms.fsSet({
          kind: "fs",
          swarm: LOCAL_SWARM_URL,
          path: "confirmed",
          source: file,
        }),
      ).rejects.toMatchObject({
        code: "PIN_STALE",
        exitCode: 1,
        message: expect.stringContaining("HEAD updated") as unknown,
      });
      refreshPort.mockRestore();
      expect(
        (
          await client.swarms.fsStat({
            swarm: LOCAL_SWARM_URL,
            path: "confirmed",
          })
        ).cid,
      ).toBe(independent.cid);
    },
  );

  it("enforces Bearer auth, Host/Origin validation, token isolation, and status redaction (TC-API-01)", async () => {
    const { endpoint } = await mountDaemon();

    // endpoint.json permissions on POSIX
    if (process.platform !== "win32") {
      const info = await stat(join(stateDir, "swarm-daemon", "endpoint.json"));
      expect(info.mode & 0o777).toBe(0o600);
    }

    // Public daemonEndpoint NEVER exposes token; internal daemonClientEndpoint does
    const publicInfo = await daemonEndpoint(stateDir);
    expect(publicInfo).not.toBeNull();
    expect("token" in (publicInfo as unknown as Record<string, unknown>)).toBe(
      false,
    );
    expect(endpoint.token).toMatch(/^[a-f0-9]{64}$/);
    expect(endpoint.pid).toBe(process.pid);

    // 1. Missing token -> 403, no CORS headers
    const noAuth = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: { host: `127.0.0.1:${endpoint.port}` },
    });
    expect(noAuth.status).toBe(403);
    expect(noAuth.headers["access-control-allow-origin"]).toBeUndefined();

    // 2. Wrong token -> 403
    const badToken = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${"0".repeat(64)}`,
      },
    });
    expect(badToken.status).toBe(403);

    // 3. Invalid Host -> 403
    const badHost = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: {
        host: "evil.example:80",
        authorization: `Bearer ${endpoint.token}`,
      },
    });
    expect(badHost.status).toBe(403);

    // 4. Invalid Origin -> 403
    const badOrigin = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        origin: "https://evil.example",
        authorization: `Bearer ${endpoint.token}`,
      },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers["access-control-allow-origin"]).toBeUndefined();

    // 5. Valid Bearer + Host -> 200
    const ok = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${endpoint.token}`,
      },
    });
    expect(ok.status).toBe(200);

    // 6. /api/status requires Bearer auth, never leaks token, and records observability for the API request
    const unauthStatusRes = await rawRequest({
      port: endpoint.port,
      path: "/api/status",
      headers: { host: `127.0.0.1:${endpoint.port}` },
    });
    expect(unauthStatusRes.status).toBe(401);

    const statusRes = await rawRequest({
      port: endpoint.port,
      path: "/api/status",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${endpoint.token}`,
      },
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).not.toContain(endpoint.token);
    const snapshot = JSON.parse(statusRes.body) as {
      observability?: { recentRequests: { operation: string }[] };
    };
    expect(
      snapshot.observability?.recentRequests.some(
        (req) => req.operation === "GET /v1/host/config",
      ),
    ).toBe(true);
  });

  it("handles /v1/host/*, /v1/store/*, NDJSON streaming, and rejects omitted swarm with 400 (TC-API-02)", async () => {
    const { endpoint, client } = await mountDaemon();

    // Host config set / get / delete
    const setItem = await client.host.setConfig("history.limit", 50);
    expect(setItem.value).toBe(50);
    const getItem = await client.host.getConfig("history.limit");
    expect("value" in getItem && getItem.value).toBe(50);
    const resetItem = await client.host.resetConfig("history.limit");
    expect(resetItem.value).toBe(20);

    // Set swarm.default in host config — daemon MUST STILL reject omitted swarm!
    await client.host.setConfig("swarm.default", "local");
    const missingSwarmRes = await rawRequest({
      port: endpoint.port,
      path: "/v1/swarms/fs/ls",
      method: "POST",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: "/" }),
    });
    expect(missingSwarmRes.status).toBe(400);
    const missingSwarmErr = JSON.parse(missingSwarmRes.body) as {
      code: string;
      message: string;
    };
    expect(missingSwarmErr.message).toMatch(/swarm/i);

    // Store: create content bundle, inspect, pin, list, get, export, unpin, usage, gc
    const fixtureContent = await makeContentBundle(store!, {
      greeting: "hello-daemon-api",
    });

    const diagnostics: string[] = [];
    const inspected = (await client.store.inspect(
      { ref: fixtureContent.root },
      {
        ndjson: true,
        onDiagnostic: (text) => diagnostics.push(text),
      },
    )) as { kind: string; cid: string };
    expect(inspected.kind).toBe("content-bundle");
    expect(inspected.cid).toBe(fixtureContent.root);

    const exportDir = join(workDir, "exported");
    const exported = await client.store.export({
      ref: fixtureContent.root,
      destination: exportDir,
    });
    expect(exported.cid).toBe(fixtureContent.root);

    const usage = await client.store.usage();
    expect(typeof usage.cachedBytes).toBe("number");
    expect(typeof usage.pinnedBytes).toBe("number");

    const gc = await client.store.gc();
    expect(typeof gc.removedBlocks).toBe("number");
  });

  it("supports /v1/swarms/fs/* with CAS conflict rejection and zero network on local Swarm (TC-API-03)", async () => {
    const fetchSpy = vi.fn<typeof fetch>(() => {
      throw new Error("Unexpected network fetch during local Swarm operation!");
    });
    const { client } = await mountDaemon({ fetch: fetchSpy });

    const bundleA = await makeContentBundle(store!, { v: 1 });
    const bundleB = await makeContentBundle(store!, { v: 2 });

    // Set path on local Swarm
    const setRes = await client.swarms.fsSet({
      swarm: "local",
      path: "/docs/note",
      cid: bundleA.root,
    });
    expect(setRes.cid).toBe(bundleA.root);
    expect(setRes.changed).toBe(true);

    // Stat & Ls
    const statRes = await client.swarms.fsStat({
      swarm: "local",
      path: "/docs/note",
    });
    expect(statRes.cid).toBe(bundleA.root);

    const lsRes = await client.swarms.fsLs({
      swarm: "local",
      path: "/docs",
    });
    expect(lsRes.entries.some((e) => e.name === "note")).toBe(true);

    // Meta on local Swarm
    const metaRes = (await client.swarms.meta("local")) as {
      swarm: string;
      stateCid: string;
    };
    expect(metaRes.stateCid).toBeTruthy();

    // Stale CAS expect on fs/set MUST fail atomically without corrupting HEAD
    await expect(
      client.swarms.fsSet({
        swarm: "local",
        path: "/docs/note",
        cid: bundleB.root,
        expect: bundleB.root,
      }),
    ).rejects.toThrow(HostError);

    // Verify HEAD still points to bundleA
    const statAfterConflict = await client.swarms.fsStat({
      swarm: "local",
      path: "/docs/note",
    });
    expect(statAfterConflict.cid).toBe(bundleA.root);

    // Stale CAS expect on fs/rm MUST also fail atomically
    await expect(
      client.swarms.fsRm({
        swarm: "local",
        path: "/docs/note",
        expect: bundleB.root,
      }),
    ).rejects.toThrow(HostError);

    // Correct CAS expect on fs/rm succeeds
    const rmRes = await client.swarms.fsRm({
      swarm: "local",
      path: "/docs/note",
      expect: bundleA.root,
    });
    expect(rmRes.removedCid).toBe(bundleA.root);
    expect(rmRes.changed).toBe(true);

    // Zero network calls throughout
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("keeps MCP root directory reads consistent with explicit local HTTP reads", async () => {
    const { client } = await mountDaemon();
    const backend = service!.createMcpBackend();
    const listed = await backend.fsLs({
      target: "ipab://local/",
      recursive: true,
      all: true,
    });
    const direct = await client.swarms.fsLs({
      swarm: "local",
      path: "/",
      recursive: true,
      all: true,
    });
    expect(listed.entries).toEqual(direct.entries);
    expect(listed).toMatchObject({
      recursive: true,
      all: true,
      swarm: LOCAL_SWARM_URL,
    });
    const directStat = await client.swarms.fsStat({
      swarm: "local",
      path: "/",
    });
    for (const target of ["/", "ipab://local/"]) {
      const stat = await backend.fsStat({ target });
      expect(stat).toMatchObject({
        target,
        cid: directStat.cid,
        path: directStat.path,
        exists: true,
      });
    }
    const root = await backend.fsStat({ swarm: "local" });
    expect(root.cid).toBe(directStat.cid);
  });

  it("preserves typed shutdown acknowledgements across HTTP without forwarding malformed metadata", async () => {
    const { client } = await mountDaemon();
    const heartbeat = vi
      .spyOn(service!.sessionRegistry, "heartbeatCliSession")
      .mockResolvedValue({
        ok: true,
        status: "active",
        closeRequest: null,
      });
    const rejected = {
      requestId: "shutdown-http",
      decision: "rejected",
      reason: "Unsaved changes",
      code: "UNSAVED",
    };
    const unhandled = {
      requestId: "shutdown-http",
      decision: "unhandled",
    };
    const accepted = {
      requestId: "shutdown-http",
      decision: "accepted",
    };
    try {
      for (const { wire, expected } of [
        { wire: rejected, expected: rejected },
        { wire: unhandled, expected: unhandled },
        {
          wire: { ...accepted, reason: 42, code: false },
          expected: accepted,
        },
        {
          wire: { ...accepted, decision: "invalid" },
          expected: undefined,
        },
        {
          wire: { ...accepted, requestId: "" },
          expected: undefined,
        },
        { wire: [], expected: undefined },
        { wire: null, expected: undefined },
      ]) {
        await client.request("POST", "/v1/sessions/cli-source/heartbeat", {
          shutdownAck: wire,
        });
        expect(heartbeat).toHaveBeenLastCalledWith(
          "cli-source",
          expected ? { shutdownAck: expected } : {},
        );
      }
    } finally {
      heartbeat.mockRestore();
    }
  });

  it.each([
    {
      params: { exitCode: null, signal: "SIGINT", cancelled: false },
      status: "interrupted",
    },
    {
      params: { exitCode: 0, signal: null, cancelled: false },
      status: "finished",
    },
  ])(
    "preserves nullable native exit metadata across HTTP for $status sessions",
    async ({ params, status }) => {
      const { client } = await mountDaemon();
      const registry = service!.sessionRegistry;
      const appCid = await makeAppBundle(store!, "");
      const registered = await client.sessions.register({
        mode: "exec",
        runId: "native-exit-http",
        appCid,
        pid: process.pid,
        readOnly: true,
      });
      const unregister = vi.spyOn(registry, "unregisterCliSession");
      try {
        const closed = await client.sessions.unregister(
          registered.sessionId,
          params,
        );
        expect(unregister).toHaveBeenCalledExactlyOnceWith(
          registered.sessionId,
          params,
        );
        expect(closed).toMatchObject({
          sessionId: registered.sessionId,
          status,
          reason: { signal: params.signal },
        });
      } finally {
        unregister.mockRestore();
        await registry.unregisterCliSession(registered.sessionId, params);
      }
    },
  );

  it("preserves session options and checkpoints through the HTTP boundary without starting another run", async () => {
    const { client } = await mountDaemon();
    const registry = service!.sessionRegistry;
    const doc = await makeContentBundle(store!, { value: "checkpoint" });
    const registered = await client.sessions.register({
      mode: "open",
      runId: "owned-http-run",
      target: "ipab://local/docs/checkpoint",
      appCid: doc.root,
      bundleCid: doc.root,
      webUrl: "http://127.0.0.1:0",
      pid: process.pid,
      readOnly: true,
      revision: 1,
    });
    const open = vi.spyOn(registry, "openSession").mockResolvedValue({
      session: registered,
      tools: [],
      views: [],
      reused: false,
    });
    const exec = vi.spyOn(registry, "execSession").mockResolvedValue({
      session: registered,
      tools: [],
      views: [],
      reused: false,
    });
    try {
      const options = {
        swarm: "local",
        app: doc.root,
        openBrowser: false,
        refresh: true,
      };
      await client.sessions.open({ target: doc.root, ...options });
      expect(open).toHaveBeenCalledExactlyOnceWith({
        target: doc.root,
        ...options,
        swarmExplicit: true,
      });
      await client.sessions.exec({ ...options, argv: ["--opaque", "value"] });
      expect(exec).toHaveBeenLastCalledWith({
        ...options,
        swarmExplicit: true,
        argv: ["--opaque", "value"],
      });
      await client.sessions.exec({ app: doc.root });
      expect(exec).toHaveBeenLastCalledWith({
        app: doc.root,
        swarmExplicit: false,
      });

      await client.sessions.heartbeat(registered.sessionId, {
        revision: 2,
        webUrl: "http://127.0.0.1:0/updated",
        mcpUrl: "http://127.0.0.1:0/mcp",
        checkpoint: { bundleCid: doc.root, revision: 2 },
      });
      for (const checkpoint of [
        [],
        {},
        { bundleCid: doc.root, revision: "bad" },
      ]) {
        await client.request(
          "POST",
          `/v1/sessions/${registered.sessionId}/heartbeat`,
          { checkpoint },
        );
      }
      await client.sessions.unregister(registered.sessionId, {
        saved: false,
        outputCid: null,
        crashed: true,
        error: "Owned App disconnected",
      });
      expect(
        (await client.sessions.list({ includeCrashed: false })).sessions,
      ).toEqual([]);
      const inspected = (await client.sessions.inspect(registered.sessionId))
        .session;
      expect(inspected).toMatchObject({
        status: "crashed",
        error: "Owned App disconnected",
        revision: 2,
        checkpoints: [{ bundleCid: doc.root, revision: 2 }],
        webUrl: "http://127.0.0.1:0/updated",
        mcpUrl: "http://127.0.0.1:0/mcp",
      });
      expect(inspected.checkpoints).toHaveLength(1);
      await expect(client.sessions.uiUrl("missing")).rejects.toMatchObject({
        code: "SESSION_NOT_FOUND",
      });
    } finally {
      open.mockRestore();
      exec.mockRestore();
    }
  });

  it.each(["cli", "daemon"] as const)(
    "TC-05/09: connects a real zero-port image MCP App through the %s run channel",
    { tags: ["release-e2e"], timeout: 20_000 },
    async (runner) => {
      const { client } = await mountDaemon();
      const registry = service!.sessionRegistry;
      const register = vi.spyOn(registry, "registerCliChannelSession");
      const png = {
        type: "image",
        mimeType: "image/png",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
      };
      const appCid = await makeAppBundle(
        store!,
        `
        (async () => {
          const { McpServer } = await import(${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))});
          const { createIpabChannelTransport } = await import(${JSON.stringify(import.meta.resolve("@ipab/mcp-apps-sdk"))});
          const { ImageContentSchema } = await import(${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/types.js"))});
          const { z } = await import(${JSON.stringify(import.meta.resolve("zod"))});
          const server = new McpServer({ name: "channel-fixture", version: "1" });
          server.registerTool("ping", {
            description: "Return an image", inputSchema: { image: ImageContentSchema },
            annotations: { readOnlyHint: true }
          }, async (input) => ({
            content: [{ type: "text", text: "pong" }, input.image]
          }));
          let channel;
          server.registerTool("emit_probe", {
            description: "Exercise the actual channel frame budget", inputSchema: { bytes: z.number().int() },
          }, async ({ bytes }) => {
            const message = { jsonrpc: "2.0", method: "notifications/native-output", params: { pad: "" } };
            message.params.pad = "x".repeat(bytes - Buffer.byteLength(JSON.stringify(message)));
            try {
              await channel.send(message);
              return { content: [], structuredContent: { sent: true } };
            } catch (error) {
              return { content: [], structuredContent: { sent: false, code: error.code } };
            }
          });
          channel = await globalThis.ipab.openChannel("ipab.mcp");
          await server.connect(createIpabChannelTransport(channel));
          channel.onMessage((message) => {
            if (message.method === "notifications/native-probe") {
              void channel.send({ jsonrpc: "2.0", method: "notifications/native-ack", params: { bytes: Buffer.byteLength(JSON.stringify(message)) } });
            }
          });
          ${
            runner === "daemon"
              ? `
            process.stdout.write("\\nApp ready\\n{ordinary-json}\\n");
            process.stdout.write("x".repeat(65_537));
            process.stdout.write("\\n");
            process.stdout.write(JSON.stringify({
              version: 1, appCid: globalThis.ipab.appCid, bundleCid: globalThis.ipab.appCid,
              interfaces: { mcp: { transport: "streamable-http", url: "http://127.0.0.1:12345/mcp" } }
            }) + "\\n");
            process.stderr.write("App diagnostic\\n");
          `
              : ""
          }
        })().catch((error) => { console.error(error); process.exit(1); });
      `,
      );
      if (runner === "daemon") {
        const opened = await registry.execSession({ app: appCid });
        expect(opened.session).toHaveProperty("sessionId");
        try {
          const called = await registry.callTool(
            opened.session.sessionId,
            "ping",
            { image: png },
          );
          expect(called.result.content).toEqual([
            { type: "text", text: "pong" },
            png,
          ]);
          expect(opened.session).not.toHaveProperty("mcpUrl");
          expect(
            registry.getSessionBrowserHostPath(opened.session.sessionId),
          ).toContain("/ui/sessions/");
        } finally {
          await registry.closeSession({
            sessionId: opened.session.sessionId,
            save: false,
          });
        }
        return;
      }
      const prepared = await client.runs.prepare({
        origin: "exec",
        appCid,
        enableChannels: true,
      });
      let opened!: (url: string) => void;
      const browser = new Promise<string>((resolve) => {
        opened = resolve;
      });
      const running = runPreparedApp(client, prepared, () => {}, {
        openUrl: opened,
      });
      try {
        const url = await Promise.race([
          browser,
          running.then((code) => {
            throw new Error(
              `App exited before channel registration: ${String(code)}`,
            );
          }),
        ]);
        const sessionId = new URL(url).pathname.split("/").at(-1)!;
        const inspected = await client.sessions.inspect(sessionId);
        expect(inspected.tools.map((tool) => tool.name)).toContain("ping");
        const called = await registry.callTool(sessionId, "ping", {
          image: png,
        });
        expect(called.result.content).toEqual([
          { type: "text", text: "pong" },
          png,
        ]);
        expect(inspected.session.mcpUrl).toBeNull();
        const endpoint = register.mock.calls[0]?.[0].channelEndpoint;
        if (!endpoint) throw new Error("Missing actual CLI channel endpoint");
        const frames: JsonRpcMessage[] = [];
        const unsubscribe = endpoint.onMessage((message) =>
          frames.push(message),
        );
        try {
          const message = {
            jsonrpc: "2.0",
            method: "notifications/native-probe",
            params: { pad: "" },
          };
          message.params.pad = "x".repeat(
            1_048_576 - Buffer.byteLength(JSON.stringify(message)),
          );
          expect(Buffer.byteLength(JSON.stringify(message))).toBe(1_048_576);
          await endpoint.send(message);
          await expect
            .poll(() =>
              frames.find(
                (frame) => frame["method"] === "notifications/native-ack",
              ),
            )
            .toMatchObject({
              params: { bytes: 1_048_576 },
            });
          await expect(async () =>
            endpoint.send({
              ...message,
              params: { pad: `${message.params.pad}x` },
            }),
          ).rejects.toMatchObject({ code: "CHANNEL_PAYLOAD_INVALID" });
          const sent = await registry.callTool(sessionId, "emit_probe", {
            bytes: 1_048_576,
          });
          expect(sent.result.structuredContent).toEqual({ sent: true });
          await expect
            .poll(() =>
              frames.some(
                (frame) => frame["method"] === "notifications/native-output",
              ),
            )
            .toBe(true);
          const output = frames.find(
            (frame) => frame["method"] === "notifications/native-output",
          );
          expect(Buffer.byteLength(JSON.stringify(output))).toBe(1_048_576);
          const count = frames.filter(
            (frame) => frame["method"] === "notifications/native-output",
          ).length;
          const rejected = await registry.callTool(sessionId, "emit_probe", {
            bytes: 1_048_577,
          });
          expect(rejected.result.structuredContent).toEqual({
            sent: false,
            code: "CHANNEL_PAYLOAD_INVALID",
          });
          expect(
            frames.filter(
              (frame) => frame["method"] === "notifications/native-output",
            ),
          ).toHaveLength(count);
          await expect(async () =>
            endpoint.send({
              jsonrpc: "2.0",
              id: "x".repeat(1_048_576),
              method: "tools/call",
              params: { name: "ping", arguments: { image: png } },
            }),
          ).rejects.toMatchObject({ code: "CHANNEL_PAYLOAD_INVALID" });
        } finally {
          unsubscribe();
        }
      } finally {
        process.emit("SIGTERM");
        expect(await running).toBe(143);
      }
    },
  );

  it("bridges authenticated run channels with buffered messages, listener isolation, and host close", async () => {
    const { client } = await mountDaemon();
    const registry = service!.sessionRegistry;
    vi.spyOn(registry, "ensureSessionReady").mockResolvedValue();
    const register = vi.spyOn(registry, "registerCliChannelSession");
    const prepared = await client.runs.prepare({
      origin: "exec",
      appCid: await makeAppBundle(store!, ""),
      enableChannels: true,
    });
    const opened = await client.runs.channelOpen(prepared.runId, {
      name: "ipab.mcp",
      metadata: { title: "Channel fixture" },
      target: prepared.appCid,
      pid: process.pid,
      readOnly: false,
    });
    expect(opened.browserHostPath).toContain(
      `/ui/sessions/${opened.sessionId}?token=`,
    );
    const endpoint = register.mock.calls[0]![0].channelEndpoint;
    expect(endpoint.name).toBe("ipab.mcp");
    expect(endpoint.channelId).toBe(opened.channelId);
    const outbound = { jsonrpc: "2.0" as const, id: 1, method: "initialize" };
    const inbound = { jsonrpc: "2.0" as const, id: 1, result: {} };
    await endpoint.send(outbound);
    await client.runs.channelMessage(prepared.runId, opened.channelId, inbound);
    const received = vi.fn();
    const unsubscribe = endpoint.onMessage(received);
    expect(received).toHaveBeenCalledExactlyOnceWith(inbound);
    unsubscribe();
    endpoint.onMessage(() => {
      throw new Error("Faulty consumer");
    });
    endpoint.onMessage(received);
    await client.runs.channelMessage(prepared.runId, opened.channelId, inbound);
    expect(received).toHaveBeenCalledTimes(2);

    const onFrame = vi.fn();
    const onClose = vi.fn();
    const stream = await client.runs.channelStream(
      prepared.runId,
      opened.channelId,
      { onFrame, onClose },
    );
    await expect.poll(() => onFrame.mock.calls.length).toBe(1);
    expect(onFrame).toHaveBeenCalledWith({
      version: 1,
      kind: "channel.message",
      channelId: opened.channelId,
      payload: outbound,
    });
    const closeListener = vi.fn();
    endpoint.onClose(closeListener);
    endpoint.onClose(() => {
      throw new Error("Faulty close consumer");
    });
    await endpoint.close("Host finished");
    await endpoint.close();
    await stream.done;
    expect(onFrame).toHaveBeenLastCalledWith({
      version: 1,
      kind: "channel.close",
      channelId: opened.channelId,
      reason: "Host finished",
    });
    expect(onClose).toHaveBeenCalledExactlyOnceWith();
    expect(closeListener).toHaveBeenCalledExactlyOnceWith("Host finished");
    await expect(endpoint.send(outbound)).rejects.toMatchObject({
      code: "CHANNEL_CLOSED",
    });
    const lateClose = vi.fn();
    endpoint.onClose(lateClose)();
    endpoint.onMessage(received)();
    await Promise.resolve();
    expect(lateClose).toHaveBeenCalledExactlyOnceWith("Channel closed.");
    await client.runs.channelClose(prepared.runId, opened.channelId, "Done");
    await client.runs.channelClose(prepared.runId, opened.channelId);
    await client.runs.finish(prepared.runId, { code: 0 });
  });

  it("bounds unconsumed channel messages and replays terminal frames when a stream attaches late", async () => {
    const { client } = await mountDaemon();
    const registry = service!.sessionRegistry;
    vi.spyOn(registry, "ensureSessionReady").mockResolvedValue();
    const register = vi.spyOn(registry, "registerCliChannelSession");
    const prepared = await client.runs.prepare({
      origin: "exec",
      appCid: await makeAppBundle(store!, ""),
      enableChannels: true,
    });
    const opened = await client.runs.channelOpen(prepared.runId, {
      name: "ipab.mcp",
    });
    const endpoint = register.mock.calls[0]![0].channelEndpoint;
    const payload = { jsonrpc: "2.0" as const, method: "fixture" };
    await endpoint.send(payload);
    for (let index = 0; index <= IPAB_CHANNEL_PRE_LISTENER_BUFFER; index += 1) {
      await client.runs.channelMessage(
        prepared.runId,
        opened.channelId,
        payload,
      );
    }
    expect(endpoint.closed).toBe(true);
    await client.runs.channelMessage(prepared.runId, opened.channelId, payload);
    const onFrame = vi.fn();
    const stream = await client.runs.channelStream(
      prepared.runId,
      opened.channelId,
      { onFrame },
    );
    await stream.done;
    expect(onFrame.mock.calls).toEqual([
      [
        {
          version: 1,
          kind: "channel.message",
          channelId: opened.channelId,
          payload,
        },
      ],
      [
        {
          version: 1,
          kind: "channel.close",
          channelId: opened.channelId,
          reason: "Channel inbound buffer overflow.",
        },
      ],
    ]);
    await client.runs.finish(prepared.runId, { code: 0 });
  });

  it("marks only the disconnected CLI session lost and reconciles its final run outcome", async () => {
    const { client } = await mountDaemon();
    const registry = service!.sessionRegistry;
    vi.spyOn(registry, "ensureSessionReady").mockResolvedValue();
    const disconnect = vi.spyOn(registry, "disconnectSession");
    const prepared = await client.runs.prepare({
      origin: "exec",
      appCid: await makeAppBundle(store!, ""),
      enableChannels: true,
    });
    const opened = await client.runs.channelOpen(prepared.runId, {
      name: "ipab.mcp",
    });
    const stream = await client.runs.channelStream(
      prepared.runId,
      opened.channelId,
      { onFrame: vi.fn() },
    );
    stream.close();
    await stream.done;
    await expect
      .poll(() => registry.snapshotSession(opened.sessionId)?.status)
      .toBe("disconnected");
    expect(disconnect).toHaveBeenCalledWith(
      opened.sessionId,
      "CLI channel stream disconnected.",
    );
    expect(registry.hasActiveWork()).toBe(true);
    expect(
      await client.sessions.list({ status: "disconnected" }),
    ).toMatchObject({
      sessions: [
        { sessionId: opened.sessionId, status: "disconnected", endedAt: null },
      ],
    });
    await expect(
      client.request("GET", "/v1/sessions?status=invalid"),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await client.runs.finish(prepared.runId, { code: 0 });
    expect(registry.snapshotSession(opened.sessionId)).toMatchObject({
      status: "finished",
      error: null,
      reason: { code: "completed" },
    });
  });

  it.each([
    ["SIGTERM", "cancelled", "interrupted"],
    ["SIGSEGV", "failed", "crashed"],
  ] as const)(
    "keeps Run and Session attribution consistent for %s",
    async (signal, runStatus, sessionStatus) => {
      const { client } = await mountDaemon();
      const prepared = await client.runs.prepare({
        origin: "exec",
        appCid: await makeAppBundle(store!, ""),
        enableChannels: true,
      });
      const opened = await client.runs.channelOpen(prepared.runId, {
        name: "ipab.mcp",
      });
      const finished = await client.runs.finish(prepared.runId, {
        code: null,
        signal,
      });
      expect(finished.record.status).toBe(runStatus);
      expect(
        service!.sessionRegistry.snapshotSession(opened.sessionId),
      ).toMatchObject({
        status: sessionStatus,
        reason: { signal },
      });
    },
  );

  it.each(["ipab.embed/v1", "ipab.mcp"])(
    "TC-03/06/08: binds both prepared channels to one granted run, %s first",
    async (first) => {
      const path = join(workDir, "container.car");
      const appCid = await writeBindingCar(
        path,
        appSchema,
        JSON.stringify({
          name: "Container",
          version: "1.0.0",
          description: "",
          entry: "resources/app.cjs",
        }),
        {
          "resources/app.cjs": "void 0;",
        },
      );
      const { client } = await mountDaemon();
      const prepared = await client.runs.prepare({
        origin: "exec",
        appCid: path,
        enableChannels: true,
      });
      expect(prepared.appCid).toBe(appCid);
      const run = prepared.runId;
      const registry = service!.sessionRegistry;
      const activeRun = service!["activeRuns"].get(run)!;
      expect(activeRun.consoleGrant).toBeNull();
      expect(activeRun.handler.grantedCapabilities.has("session.embed")).toBe(
        true,
      );
      const open = (name: string) =>
        client.runs.channelOpen(run, {
          name,
          metadata: { sessionId: "forged", role: "privileged-console" },
        });
      if (first === "ipab.mcp") expect((await open(first)).sessionId).toBe(run);
      const embed = await open("ipab.embed/v1");
      expect(embed).toMatchObject({ sessionId: run, browserHostPath: null });
      expect(registry.isSessionEmbedCapable(run)).toBe(true);
      await expect(open("ipab.embed/v1")).rejects.toMatchObject({
        code: "CHANNEL_ALREADY_OPEN",
      });
      const onFrame = vi.fn<(frame: unknown) => void>();
      const stream = await client.runs.channelStream(run, embed.channelId, {
        onFrame,
      });
      try {
        const input = await makeContentBundle(store!);
        if (first === "ipab.embed/v1") {
          const schema = await encodeSchema(input.definition);
          const editor = await makeAppBundle(
            store!,
            "void 0;",
            schemaCar([schema.cid], [schema]),
          );
          const handler = service!["activeRuns"].get(run)!.handler;
          const original = handler.resolveBundleReference!;
          const resolver = vi.spyOn(
            handler as { resolveBundleReference: typeof original },
            "resolveBundleReference",
          );
          const request = {
            kind: "target" as const,
            target: input.root,
            appCid: editor,
            swarm: null,
            newSession: false,
            viewUri: null,
            readOnly: false,
          };
          const controller = new AbortController();
          const lookup = () =>
            service!["resolveScopedTarget"](run, request, controller.signal);
          await expect(lookup()).resolves.toMatchObject({
            appCid: editor,
            bundleCid: input.root,
          });
          resolver.mockImplementation(async (ref, signal, swarm) => {
            const result = await original(ref, signal, swarm);
            return ref === editor
              ? { ...result, swarm: "other-swarm" }
              : result;
          });
          await expect(lookup()).rejects.toMatchObject({
            code: "EMBED_FORBIDDEN",
          });
          const cancelled = new HostError("Cancelled read", 130, "CANCELLED");
          resolver.mockImplementationOnce(() => {
            controller.abort(cancelled);
            return Promise.reject(new Error("interrupted I/O"));
          });
          await expect(lookup()).rejects.toBe(cancelled);
          resolver.mockRestore();
        }
        for (const [params, code] of [
          [{ kind: "session", sessionId: run }, "EMBED_FORBIDDEN"],
          [{ kind: "target", target: path }, "EMBED_FORBIDDEN"],
          [
            { kind: "target", target: input.root, appCid: path },
            "EMBED_FORBIDDEN",
          ],
          [{ kind: "target", target: input.root }, "EMBED_NO_APP_BOUND"],
        ] as const) {
          onFrame.mockClear();
          await client.runs.channelMessage(run, embed.channelId, {
            jsonrpc: "2.0",
            id: 1,
            method: "open",
            params,
          });
          await expect
            .poll(() => onFrame.mock.calls[0]?.[0], { timeout: 10_000 })
            .toMatchObject({
              payload: { error: { data: { errorCode: code } } },
            });
        }
        if (first === "ipab.embed/v1") {
          expect(registry.getSessionBrowserHostPath(run)).toBeNull();
          expect((await open("ipab.mcp")).sessionId).toBe(run);
        }
        await client.runs.channelClose(run, embed.channelId);
        await stream.done;
        expect(registry.snapshotSession(run)?.status).toBe("active");
        expect(registry.getSessionBrowserHostPath(run)).toContain(run);
      } finally {
        stream.close();
        await client.runs.finish(run, { code: 0 });
      }
      expect(registry.isSessionEmbedCapable(run)).toBe(false);
    },
  );

  it("TC-02/TC-08: keeps scoped session.embed working across App CID upgrades without restarting Daemon and loads legacy capability bundles", async () => {
    const { client } = await mountDaemon();
    const v1Path = join(workDir, "container-v1.car");
    const v2Path = join(workDir, "container-v2.car");
    const legacyPath = join(workDir, "container-legacy.car");
    const cidV1 = await writeBindingCar(
      v1Path,
      appSchema,
      JSON.stringify({
        name: "Container",
        version: "1.0.0",
        description: "",
        entry: "resources/app.cjs",
      }),
      { "resources/app.cjs": "/* v1 */ void 0;" },
    );
    const cidV2 = await writeBindingCar(
      v2Path,
      appSchema,
      JSON.stringify({
        name: "Container",
        version: "2.0.0",
        description: "",
        entry: "resources/app.cjs",
      }),
      { "resources/app.cjs": "/* v2 */ void 0;" },
    );
    const legacyCid = await writeBindingCar(
      legacyPath,
      appSchema,
      JSON.stringify({
        name: "Legacy Container",
        version: "0.9.0",
        description: "",
        entry: "resources/app.cjs",
      }),
      {
        "resources/app.cjs": "/* legacy */ void 0;",
        "resources/ipab-capabilities.v1.json":
          '{"version":1,"capabilities":["session.embed"]}\n',
      },
    );
    expect(cidV1).not.toBe(cidV2);

    const registry = service!.sessionRegistry;
    for (const [carPath, expectedCid] of [
      [v1Path, cidV1],
      [v2Path, cidV2],
      [legacyPath, legacyCid],
    ] as const) {
      const prepared = await client.runs.prepare({
        origin: "exec",
        appCid: carPath,
        enableChannels: true,
      });
      expect(prepared.appCid).toBe(expectedCid);
      const run = prepared.runId;
      try {
        const embed = await client.runs.channelOpen(run, {
          name: "ipab.embed/v1",
        });
        expect(embed.sessionId).toBe(run);
        expect(registry.isSessionEmbedCapable(run)).toBe(true);
        await client.runs.channelClose(run, embed.channelId);
      } finally {
        await client.runs.finish(run, { code: 0 });
      }
      expect(registry.isSessionEmbedCapable(run)).toBe(false);
    }
  });

  it.each(["same", "separate"])(
    "TC-16: retains only verified child derivations across child release, %s store",
    async (layout) => {
      const { client } = await mountDaemon();
      const source =
        layout === "same"
          ? await service!.getStore()
          : new IpfsStore({
              backend: "local",
              dataDir: join(workDir, "child-blocks"),
              singleProcessCoordination: true,
            });
      if (layout === "separate") extraCleanups.push(() => source.close());
      const definition = {
        schema: { type: "object" as const },
        contentType: "application/json",
      };
      const schema = await encodeSchema(definition);
      const attachmentPath = "resources/static/archive.bin";
      const attachment = Buffer.alloc(600_000);
      for (let i = 0; i < attachment.length; i++) attachment[i] = i % 251;
      const inputCid = await importFiles(source, {
        ".bundle.yaml": JSON.stringify({
          title: "Attachment fixture",
          description: "",
          entry: "data.json",
          type: ".bundle-type.yaml",
        }),
        ".bundle-type.yaml": JSON.stringify(definition),
        "data.json": "{}",
        [attachmentPath]: attachment,
      });
      const attachmentCid = (
        await source.resolveContent(CID.parse(inputCid), attachmentPath)
      ).toString();
      const appCid = await makeAppBundle(
        store!,
        "void 0;",
        schemaCar([schema.cid], [schema]),
      );
      const parent = await client.runs.prepare({
        origin: "exec",
        appCid,
        history: false,
        retain: false,
      });
      if (layout === "separate") {
        await expect(store!.block.get(attachmentCid)).rejects.toThrow();
        await makeAppBundle(
          source,
          "void 0;",
          schemaCar([schema.cid], [schema]),
        );
      }
      const selected = vi.spyOn(service!, "getStore").mockResolvedValue(source);
      const child = await client.runs.prepare({
        origin: "open",
        target: inputCid,
        appCid,
        history: false,
        retain: false,
      });
      selected.mockRestore();
      const owner = (id: string) =>
        service!.state.hold(`ipab:${service!.state.identity}:run:${id}`);
      const retain = (cid: string) =>
        service!.sessionRegistry.retainEmbedSave!(
          parent.runId,
          child.runId,
          cid,
          () => true,
          () => {},
          false,
        );
      await expect(retain(inputCid)).rejects.toMatchObject({
        code: "EMBED_SAVE_FAILED",
      });
      const versions: string[] = [];
      for (const n of [1, 2]) {
        const cid = (await client.runs.ipc(child.runId, "deriveBundle", {
          inputCid,
          replacements: {
            "data.json": new TextEncoder().encode(JSON.stringify({ n })),
          },
        })) as string;
        expect(owner(parent.runId)?.roots).not.toContain(cid);
        expect(
          (
            await source.resolveContent(CID.parse(cid), attachmentPath)
          ).toString(),
        ).toBe(attachmentCid);
        if (layout === "same" && n === 1) {
          const missing = IpfsStore.fromClient({
            block: {
              get: (key, options) =>
                key === attachmentCid
                  ? Promise.reject(new Error("Missing untouched attachment"))
                  : source.block.get(key, options),
            },
          });
          const scoped = vi.spyOn(source, "scope").mockReturnValueOnce(missing);
          await expect(retain(cid)).rejects.toThrow(
            "Missing untouched attachment",
          );
          scoped.mockRestore();
          expect(owner(parent.runId)?.roots).not.toContain(cid);
        }
        await retain(cid);
        await retain(cid);
        expect(
          owner(parent.runId)?.roots.filter((root) => root === cid),
        ).toHaveLength(1);
        versions.push(cid);
      }
      await client.runs.finish(child.runId, { code: 0 });
      expect(owner(child.runId)).toBeUndefined();
      if (layout === "separate") await source.close();
      await store!.gc();
      const fresh = store!.scope();
      extraCleanups.push(() => fresh.close());
      for (const [index, cid] of versions.entries()) {
        expect(owner(parent.runId)?.roots).toContain(cid);
        await fresh.prepare(cid);
        expect(
          (
            await fresh.resolveContent(CID.parse(cid), attachmentPath)
          ).toString(),
        ).toBe(attachmentCid);
        const file = await fresh.read(`${cid}/${attachmentPath}`);
        if (file.type === "directory") throw new Error("Expected a file.");
        const chunks: Uint8Array[] = [];
        for await (const chunk of file.content()) chunks.push(chunk);
        expect(Buffer.concat(chunks).equals(attachment)).toBe(true);
        const readId = await client.runs.ipc(parent.runId, "read", {
          rootCid: cid,
          path: "data.json",
        });
        const body = (await client.runs.ipc(
          parent.runId,
          "pull",
          readId,
        )) as Uint8Array;
        expect(new TextDecoder().decode(body)).toBe(
          JSON.stringify({ n: index + 1 }),
        );
        await expect(
          client.runs.ipc(parent.runId, "pull", readId),
        ).resolves.toBeNull();
      }
      await client.runs.finish(parent.runId, { code: 0 });
      expect(owner(parent.runId)).toBeUndefined();
    },
  );

  it.each(["retry", "child-finish", "parent-cancel"] as const)(
    "TC-17: hands off a real local CAS through the original attachment only (%s)",
    { timeout: 30_000 },
    async (scenario) => {
      const { client } = await mountDaemon();
      const api = service!;
      const registry = api.sessionRegistry;
      const manager = registry.embedManager;
      const target = "ipab://local/notes/cas";
      const mcp = api.createMcpBackend();
      const input = await makeContentBundle(store!, { version: 1 });
      const schema = await encodeSchema(input.definition);
      const appCid = await makeAppBundle(
        store!,
        "void 0;",
        schemaCar([schema.cid], [schema]),
      );
      await mcp.fsSet({ target, cid: input.root });
      const parent = await client.runs.prepare({
        origin: "exec",
        appCid: await makeAppBundle(store!, "void 1;"),
        history: false,
        retain: false,
      });
      const child = await client.runs.prepare({
        origin: "open",
        target,
        appCid,
        history: false,
        retain: false,
      });
      expect(child.openTarget?.writable).toBe(true);
      const parentId = parent.runId;
      const childId = child.runId;
      const owner = (id: string) => `ipab:${api.state.identity}:run:${id}`;
      const held = (id: string) => api.state.hold(owner(id))?.roots;
      await registry.registerCliSession({
        runId: parentId,
        mode: "exec",
        appCid: parent.appCid,
      });
      await registry.registerCliSession({
        runId: childId,
        mode: "open",
        appCid,
        bundleCid: input.root,
      });

      // Replace only the editor's UI and tool transport. Both runs, IPC derivation,
      // path CAS, retention, event subscriptions and lifecycle cleanup are real.
      const record = registry.getEmbedSessionRecord.bind(registry);
      vi.spyOn(registry, "getEmbedSessionRecord").mockImplementation((id) => {
        const actual = record(id);
        return actual && id === childId
          ? { ...actual, views: [{ uri: "ui://note", name: "Note" }] }
          : actual;
      });
      vi.spyOn(registry, "fetchViewHtml").mockResolvedValue({
        sessionId: childId,
        viewUri: "ui://note",
        mimeType: "text/html",
        html: "<main>Note</main>",
        webUrl: null,
      });
      const attach = () =>
        manager.openEmbed(
          parentId,
          { kind: "session", sessionId: childId },
          { kind: "privileged-console" },
        );
      const a = await attach(),
        b = await attach();
      const cid = (await client.runs.ipc(childId, "deriveBundle", {
        inputCid: input.root,
        replacements: {
          "data.json": new TextEncoder().encode('{"version":2}'),
        },
      })) as string;
      const save = (embedId: string) =>
        manager.handleEmbedRpc(parentId, {
          embedId,
          payload: {
            jsonrpc: "2.0",
            method: "tools/call",
            id: 1,
            params: { name: "save" },
          },
        });
      const events = (embedId: string) =>
        manager.pollEmbedEvents(parentId, { embedId, timeoutMs: 0 });
      const pathCid = async () =>
        ((await mcp.fsStat({ target })) as { cid: string }).cid;
      const remote = await makeContentBundle(store!, { version: 3 });
      await mcp.fsSet({ target, cid: remote.root, expectedCid: input.root });
      const cas = vi.fn((expectCid: string) =>
        client.runs.ipc(childId, "saveOpenTarget", { cid, expectCid }),
      );
      const saved = {
        sessionId: childId,
        tool: "save",
        result: {
          content: [],
          structuredContent: { status: "saved", bundleCid: cid },
        },
      };
      const tool = vi.spyOn(registry, "callTool");
      tool.mockImplementationOnce(async () => {
        const conflict = (await cas(input.root)) as { status: string };
        return {
          ...saved,
          result: { content: [], structuredContent: { ...conflict } },
        };
      });
      expect((await save(a.embedId)).payload).toMatchObject({
        result: { structuredContent: { status: "conflict" } },
      });
      expect(await pathCid()).toBe(remote.root);
      tool.mockResolvedValueOnce(saved);
      expect((await save(a.embedId)).payload).toMatchObject({
        error: { data: { errorCode: "EMBED_SAVE_FAILED" } },
      });
      expect(
        (await events(a.embedId)).snapshot.retainedBundleCid,
      ).toBeUndefined();
      expect(held(parentId)).not.toContain(cid);
      tool.mockImplementationOnce(async () => {
        expect(await cas(remote.root)).toMatchObject({ status: "saved", cid });
        return saved;
      });

      let resume!: () => void;
      const barrier = new Promise<void>((done) => {
        resume = done;
      });
      let attempts = 0;
      const backend = await api.getStore();
      const original = backend.retain.bind(backend);
      vi.spyOn(backend, "retain").mockImplementation(
        async (identity, roots, options) => {
          if (identity === owner(parentId) && roots.includes(cid)) {
            attempts++;
            await barrier;
            if (scenario === "retry" && attempts <= 2)
              throw new Error("Retention unavailable");
          }
          await original(identity, roots, options);
        },
      );
      const pending = save(a.embedId);
      let ending: Promise<unknown> | undefined;
      let concurrent: ReturnType<typeof save> | undefined;
      try {
        await vi.waitFor(
          () => {
            expect(attempts).toBe(1);
          },
          { timeout: 5000 },
        );
        expect(await pathCid()).toBe(cid);
        expect(held(childId)).toContain(cid);
        expect(held(parentId)).not.toContain(cid);
        expect(
          (await events(b.embedId)).snapshot.retainedBundleCid,
        ).toBeUndefined();
        if (scenario !== "retry") {
          concurrent = save(b.embedId);
          const drain = vi.spyOn(manager, "drainSaves");
          ending =
            scenario === "child-finish"
              ? client.runs.finish(childId, { code: 0 })
              : client.runs.cancel(parentId, { exitCode: 130 });
          await vi.waitFor(
            () => {
              expect(drain).toHaveBeenCalledWith(
                scenario === "child-finish" ? childId : parentId,
              );
            },
            { timeout: 5000 },
          );
          expect(manager.getAttachment(a.embedId)).toBeUndefined();
          expect(held(childId)).toContain(cid);
          expect(held(parentId)).toBeDefined();
          expect(tool).toHaveBeenCalledTimes(3);
        }
      } finally {
        resume();
      }
      if (scenario === "retry") {
        expect((await pending).payload).toMatchObject({
          error: { data: { errorCode: "EMBED_SAVE_FAILED" } },
        });
        const before = await events(b.embedId);
        expect(before.snapshot.retainedBundleCid).toBeUndefined();
        expect(attempts).toBe(1);
        tool.mockResolvedValueOnce(saved);
        expect((await save(a.embedId)).payload).toMatchObject({
          error: { data: { errorCode: "EMBED_SAVE_FAILED" } },
        });
        expect(attempts).toBe(1);
        await expect(events(a.embedId)).rejects.toMatchObject({
          code: "EMBED_SAVE_FAILED",
        });
        const result = await events(a.embedId);
        expect(result.snapshot.retainedBundleCid).toBe(cid);
        expect(result.seq).toBeGreaterThan(before.seq);
        expect((await events(a.embedId)).seq).toBe(result.seq);
        expect(
          (await events(b.embedId)).snapshot.retainedBundleCid,
        ).toBeUndefined();
        expect(attempts).toBe(3);
        expect(held(parentId)).toContain(cid);
      } else {
        await ending;
        for (const result of await Promise.all([pending, concurrent!])) {
          expect(result.payload).toMatchObject({
            error: { data: { errorCode: "EMBED_REVOKED" } },
          });
        }
        await expect(events(a.embedId)).rejects.toMatchObject({
          code: "EMBED_REVOKED",
        });
        expect(
          held(scenario === "child-finish" ? childId : parentId),
        ).toBeUndefined();
      }
      expect(await pathCid()).toBe(cid);
      expect(cas).toHaveBeenCalledTimes(2);
      if (scenario !== "child-finish")
        await client.runs.finish(childId, { code: 0 });
      if (scenario !== "parent-cancel")
        await client.runs.finish(parentId, { code: 0 });
      expect(held(parentId)).toBeUndefined();
      expect(held(childId)).toBeUndefined();
    },
  );

  it("rejects unavailable, unsupported, duplicate, and invalid run channels without poisoning a retry", async () => {
    const { client } = await mountDaemon();
    const registry = service!.sessionRegistry;
    const register = vi.spyOn(registry, "registerCliChannelSession");
    const appCid = await makeAppBundle(store!, "");
    await expect(
      client.runs.channelOpen("missing", { name: "ipab.mcp" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      client.runs.channelStream("missing", "missing", { onFrame: vi.fn() }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      client.runs.channelMessage("missing", "missing", {}),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await client.runs.channelClose("missing", "missing");

    const disabled = await client.runs.prepare({ origin: "exec", appCid });
    await expect(
      client.runs.channelOpen(disabled.runId, { name: "ipab.embed/v1" }),
    ).rejects.toMatchObject({ code: "CHANNEL_UNSUPPORTED" });
    await expect(
      client.runs.channelOpen(disabled.runId, { name: "ipab.mcp" }),
    ).rejects.toMatchObject({ code: "CHANNEL_UNSUPPORTED" });
    await client.runs.finish(disabled.runId, { code: 0 });

    const prepared = await client.runs.prepare({
      origin: "exec",
      appCid,
      enableChannels: true,
    });
    for (const [name, code] of [
      ["invalid name", "OPERATION_FAILED"],
      ["another.channel", "CHANNEL_UNSUPPORTED"],
    ] as const) {
      await expect(
        client.runs.channelOpen(prepared.runId, { name }),
      ).rejects.toMatchObject({ code });
    }
    const activeRun = service!["activeRuns"].get(prepared.runId)!;
    const savedCapabilities = new Set(activeRun.handler.grantedCapabilities);
    (activeRun.handler.grantedCapabilities as Set<string>).clear();
    try {
      await expect(
        client.runs.channelOpen(prepared.runId, { name: "ipab.embed/v1" }),
      ).rejects.toMatchObject({ code: "CHANNEL_FORBIDDEN" });
    } finally {
      for (const cap of savedCapabilities) {
        (activeRun.handler.grantedCapabilities as Set<string>).add(cap);
      }
    }
    register.mockRejectedValueOnce(new Error("Session persistence failed"));
    await expect(
      client.runs.channelOpen(prepared.runId, { name: "ipab.mcp" }),
    ).rejects.toThrow("Session persistence failed");
    const opened = await client.runs.channelOpen(prepared.runId, {
      name: "ipab.mcp",
    });
    await expect(
      client.runs.channelOpen(prepared.runId, { name: "ipab.mcp" }),
    ).rejects.toMatchObject({ code: "CHANNEL_ALREADY_OPEN" });
    const endpoint = register.mock.calls.at(-1)![0].channelEndpoint;
    await expect(
      client.runs.channelMessage(prepared.runId, opened.channelId, []),
    ).rejects.toMatchObject({ code: "INVALID_CHANNEL_PAYLOAD" });
    expect(endpoint.closed).toBe(true);
    const replacement = await client.runs.channelOpen(prepared.runId, {
      name: "ipab.mcp",
    });
    expect(replacement.channelId).not.toBe(opened.channelId);
    await client.runs.channelClose(prepared.runId, replacement.channelId);
    await client.runs.finish(prepared.runId, { code: 0 });
  });

  it("mounts a run crossing local midnight under its start date", async () => {
    const { client } = await mountDaemon();
    const appCid = await makeAppBundle(store!, "");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
      const prepared = await client.runs.prepare({
        origin: "exec",
        appCid,
        argv: [],
        history: true,
        retain: true,
      });
      vi.setSystemTime(new Date(2027, 0, 1, 0, 1));
      const finished = await client.runs.finish(prepared.runId, { code: 0 });
      expect(finished.exitCode).toBe(0);
      const path = `runs/2026-12-31/${prepared.runId}/output`;
      expect(finished.record.outputPath).toBe(path);
      const mounted = await client.swarms.fsStat({ swarm: "local", path });
      expect(mounted.cid).toBe(finished.record.outputCid);
    } finally {
      vi.useRealTimers();
    }
  });

  it("manages /v1/runs/* prepare, IPC, finish, cancel, and history CRUD (TC-API-04)", async () => {
    const { client } = await mountDaemon();

    const fixtureContent = await makeContentBundle(store!, { value: 42 });
    const encodedSchema = await encodeSchema(fixtureContent.definition);
    const supportedCar = schemaCar([encodedSchema.cid], [encodedSchema]);
    const appCid = await makeAppBundle(
      store!,
      "module.exports = async () => {};",
      supportedCar,
    );

    // 1. Prepare + IPC (identity, readBlock, write/chunk/end) + Finish(0)
    const prepared = await client.runs.prepare({
      origin: "exec",
      appCid,
      argv: [fixtureContent.root],
      history: true,
      retain: true,
    });
    expect(prepared.runId).toBeTruthy();
    expect(prepared.appCid).toBe(appCid);
    expect((await stat(prepared.entryPath)).isFile()).toBe(true);

    const identity = await client.runs.ipc(prepared.runId, "identity");
    expect(identity).toBe(appCid);

    const block = (await client.runs.ipc(prepared.runId, "readBlock", {
      cid: fixtureContent.root,
      maxBytes: 65536,
    })) as Uint8Array;
    expect(block).toBeInstanceOf(Uint8Array);
    expect(block.byteLength).toBeGreaterThan(0);

    const writeId = (await client.runs.ipc(prepared.runId, "write", {
      path: "out.txt",
    })) as number;
    await client.runs.ipc(prepared.runId, "chunk", {
      id: writeId,
      bytes: new TextEncoder().encode("hello output"),
    });
    const fileCid = (await client.runs.ipc(
      prepared.runId,
      "end",
      writeId,
    )) as string;
    expect(typeof fileCid).toBe("string");

    const finished = await client.runs.finish(prepared.runId, { code: 0 });
    expect(finished.exitCode).toBe(0);
    expect(finished.record.status).toBe("succeeded");
    expect(finished.record.outputCid).toBeTruthy();
    await expect(stat(prepared.entryPath)).rejects.toThrow();

    // 2. Non-zero exit code preserved
    const preparedFail = await client.runs.prepare({
      origin: "exec",
      appCid,
      argv: [],
      history: true,
      retain: false,
    });
    const failed = await client.runs.finish(preparedFail.runId, { code: 7 });
    expect(failed.exitCode).toBe(7);
    expect(failed.record.status).toBe("failed");
    expect(failed.record.appExitCode).toBe(7);

    // 3. Cancel cleans up runtime/<id> and records cancelled
    const preparedCancel = await client.runs.prepare({
      origin: "exec",
      appCid,
      argv: [],
      history: true,
      retain: false,
    });
    const cancelled = await client.runs.cancel(preparedCancel.runId, {
      exitCode: 130,
      reason: "User aborted.",
    });
    expect(cancelled.exitCode).toBe(130);
    expect(cancelled.record.status).toBe("cancelled");
    await expect(stat(preparedCancel.entryPath)).rejects.toThrow();

    // 4. History list / show / remove
    const listed = await client.runs.list({ limit: 10 });
    expect(listed.items.length).toBe(3);

    const shown = await client.runs.show(prepared.runId);
    expect(shown.id).toBe(prepared.runId);
    expect(shown.outputCid).toBe(finished.record.outputCid);

    const removed = await client.runs.remove({ ids: [prepared.runId] });
    expect(removed.removed).toEqual([prepared.runId]);
    expect(removed.retentionClaimsReleased).toBe(true);

    const listedAfter = await client.runs.list({ limit: 10 });
    expect(listedAfter.items.length).toBe(2);
  });

  it("supports authenticated POST /v1/daemon/shutdown and IPAB_DAEMON_IDLE_TIMEOUT_MS", async () => {
    let shutdownCalls = 0;
    const { endpoint, client } = await mountDaemon({
      onShutdown: () => {
        shutdownCalls++;
      },
    });

    // Unauthenticated shutdown is rejected with 403
    const unauthShutdown = await rawRequest({
      port: endpoint.port,
      path: "/v1/daemon/shutdown",
      method: "POST",
      headers: { host: `127.0.0.1:${endpoint.port}` },
    });
    expect(unauthShutdown.status).toBe(403);
    expect(shutdownCalls).toBe(0);

    // Authenticated shutdown succeeds and invokes onShutdown
    const res = await client.daemon.shutdown();
    expect(res).toEqual({ ok: true });
    expect(shutdownCalls).toBe(1);

    // Closing removes endpoint.json
    await closeServer!();
    closeServer = undefined;
    expect(await daemonEndpoint(stateDir)).toBeNull();
  });

  it("triggers onShutdown after IPAB_DAEMON_IDLE_TIMEOUT_MS when idle", async () => {
    let resolveIdle!: () => void;
    const idleTriggered = new Promise<void>((resolveFn) => {
      resolveIdle = resolveFn;
    });
    await mountDaemon({
      env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "120" },
      onShutdown: () => {
        resolveIdle();
      },
    });

    await expect(
      Promise.race([
        idleTriggered.then(() => "idle"),
        new Promise<string>((r) => {
          setTimeout(() => {
            r("timeout");
          }, 1500);
        }),
      ]),
    ).resolves.toBe("idle");
  });

  it("throws DAEMON_VERSION_MISMATCH when an older daemon /health response omits api: v1", async () => {
    const token = "a".repeat(64);
    const resolvedDir = resolve(stateDir);
    const legacyServer = createServer((req, res) => {
      if (
        req.method === "GET" &&
        req.url === "/health" &&
        req.headers.authorization === `Bearer ${token}`
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ pid: process.pid, stateDir: resolvedDir }));
        return;
      }
      res.writeHead(403).end();
    });
    await new Promise<void>((accept) => {
      legacyServer.listen(0, "127.0.0.1", () => {
        accept();
      });
    });
    const addr = legacyServer.address();
    if (!addr || typeof addr === "string")
      throw new Error("Expected numeric port.");
    try {
      await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
      const dir = await privateDirectory(resolvedDir, "swarm-daemon");
      await writePrivate(dir, "endpoint.json", {
        pid: process.pid,
        port: addr.port,
        token,
      });

      let mismatchError: unknown;
      try {
        await daemonClientEndpoint(stateDir);
      } catch (cause) {
        mismatchError = cause;
      }
      expect(mismatchError).toBeInstanceOf(HostError);
      expect(mismatchError).toMatchObject({
        code: "DAEMON_VERSION_MISMATCH",
        phase: "daemon",
        exitCode: 1,
      });
      expect((mismatchError as HostError).message).toContain(
        `pid ${process.pid}`,
      );
      await expect(daemonEndpoint(stateDir)).rejects.toMatchObject({
        name: "HostError",
        code: "DAEMON_VERSION_MISMATCH",
      });
    } finally {
      await new Promise<void>((accept) => {
        legacyServer.close(() => {
          accept();
        });
      });
    }
  });

  it("handles DaemonClient custom fetch, NDJSON streaming, protocol errors, and aborts", async () => {
    const endpoint = {
      pid: process.pid,
      port: 43210,
      url: "http://127.0.0.1:43210/",
      stateDir: resolve(stateDir),
      token: "b".repeat(64),
    };

    // Custom fetch JSON success, error payloads, non-JSON responses, and NDJSON frames
    const diagnostics: [string, boolean | undefined][] = [];
    let nextResponse!: () => Response;
    const customClient = new DaemonClient({
      stateDir,
      endpoint,
      autoStart: false,
      onDiagnostic: (text, progress) => {
        diagnostics.push([text, progress]);
      },
      fetch: () => Promise.resolve(nextResponse()),
    });

    // 1. JSON success
    nextResponse = () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await expect(
      customClient.request(
        "POST",
        "/v1/test",
        { a: 1 },
        {
          signal: new AbortController().signal,
        },
      ),
    ).resolves.toEqual({ ok: true });

    // 2. JSON error payload with missing optional fields + non-object error payload
    nextResponse = () =>
      new Response(JSON.stringify({ message: "partial error" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        message: "partial error",
        code: "DAEMON_ERROR",
        exitCode: 1,
        phase: "daemon",
      },
    );

    nextResponse = () =>
      new Response(JSON.stringify("plain string"), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        message: "Daemon request failed with HTTP 502.",
        code: "DAEMON_ERROR",
      },
    );

    // 3. Non-JSON error with text, empty error body, and invalid JSON 200
    nextResponse = () => new Response("gateway text error", { status: 503 });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        message: "gateway text error",
        code: "DAEMON_ERROR",
      },
    );
    nextResponse = () => new Response("", { status: 500 });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        message: "Daemon request failed with HTTP 500.",
      },
    );
    nextResponse = () => new Response("not-json", { status: 200 });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        code: "DAEMON_PROTOCOL_ERROR",
      },
    );

    // 4. NDJSON with diagnostics (including progress), blank lines, and trailing result without newline
    nextResponse = () =>
      new Response(
        `${JSON.stringify({ type: "diagnostic", text: "step 1", progress: true })}\n\n${JSON.stringify({ type: "result", data: { value: 42 } })}`,
        {
          status: 200,
          headers: { "content-type": "application/x-ndjson; charset=utf-8" },
        },
      );
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).resolves.toEqual({ value: 42 });
    expect(diagnostics).toEqual([["step 1", true]]);

    // 5. NDJSON error frame, invalid JSON frame, missing result, null body
    nextResponse = () =>
      new Response(
        `${JSON.stringify({ type: "error", code: "BAD", message: "boom", exitCode: 2, phase: "store" })}\n`,
        {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        },
      );
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).rejects.toMatchObject({ code: "BAD", message: "boom", exitCode: 2 });

    nextResponse = () =>
      new Response("{broken\n", {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

    nextResponse = () =>
      new Response(
        `${JSON.stringify({ type: "diagnostic", text: "only diag" })}\n`,
        {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        },
      );
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

    nextResponse = () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/x-ndjson" }),
        body: null,
      }) as unknown as Response;
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

    // 6. Loopback HTTP NDJSON edge cases and pre-aborted / in-flight abort signals
    let mode: "bad-json" | "no-result" | "trailing" | "hang" = "bad-json";
    const mockServer = createServer((_req, res) => {
      if (mode === "hang") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        return;
      }
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      if (mode === "bad-json") {
        res.end("{invalid\n");
      } else if (mode === "no-result") {
        res.end(`\n${JSON.stringify({ type: "diagnostic", text: "hi" })}\n`);
      } else {
        res.end(`${JSON.stringify({ type: "result", data: { done: true } })}`);
      }
    });
    await new Promise<void>((accept) => {
      mockServer.listen(0, "127.0.0.1", () => {
        accept();
      });
    });
    const mockAddr = mockServer.address();
    if (!mockAddr || typeof mockAddr === "string")
      throw new Error("Expected numeric port.");
    try {
      const loopbackClient = new DaemonClient({
        stateDir,
        endpoint: { ...endpoint, port: mockAddr.port },
        autoStart: false,
      });

      mode = "bad-json";
      await expect(
        loopbackClient.request("POST", "/v1/x", {}, { ndjson: true }),
      ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

      mode = "no-result";
      await expect(
        loopbackClient.request("POST", "/v1/x", {}, { ndjson: true }),
      ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

      mode = "trailing";
      await expect(
        loopbackClient.request("POST", "/v1/x", {}, { ndjson: true }),
      ).resolves.toEqual({ done: true });

      // Pre-aborted with Error and non-Error reason
      const preError = new AbortController();
      preError.abort(new Error("already aborted"));
      await expect(
        loopbackClient.request("GET", "/v1/x", undefined, {
          signal: preError.signal,
        }),
      ).rejects.toThrow("already aborted");

      const preString = new AbortController();
      preString.abort("raw-reason");
      await expect(
        loopbackClient.request("GET", "/v1/x", undefined, {
          signal: preString.signal,
        }),
      ).rejects.toMatchObject({ code: "CANCELLED" });

      // In-flight abort with non-Error reason
      mode = "hang";
      const inFlight = new AbortController();
      const pending = loopbackClient.request("GET", "/v1/x", undefined, {
        signal: inFlight.signal,
      });
      setTimeout(() => {
        inFlight.abort("cancelled-string");
      }, 25);
      await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });

      // Unavailable daemon with autoStart: false
      const offlineClient = new DaemonClient({
        stateDir: join(workDir, "missing-daemon"),
        autoStart: false,
      });
      await expect(offlineClient.resolveEndpoint()).rejects.toMatchObject({
        code: "DAEMON_UNAVAILABLE",
      });
    } finally {
      mockServer.closeAllConnections();
      await new Promise<void>((accept) => {
        mockServer.close(() => {
          accept();
        });
      });
    }
  });

  it("enforces serveDaemon HTTP edge cases, redacts handler errors, and defers idle shutdown during active work", async () => {
    const dirA = join(workDir, "srv-a");
    let busy = true;
    let shutdownFired = 0;
    const closeA = await serveDaemon(dirA, {
      port: 0,
      env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "40" },
      hasActiveWork: () => busy,
      onShutdown: () => {
        shutdownFired++;
      },
      apiHandler: (req) => {
        if (req.url === "/v1/explode") {
          throw new Error(`secret leak ${epA!.token}`);
        }
        return false;
      },
    });
    const epA = await daemonClientEndpoint(dirA);
    expect(epA).not.toBeNull();
    try {
      // Wrong-length Bearer token -> 403
      const shortToken = await rawRequest({
        port: epA!.port,
        path: "/v1/host/config",
        headers: {
          host: `127.0.0.1:${epA!.port}`,
          authorization: "Bearer short",
        },
      });
      expect(shortToken.status).toBe(403);

      // Missing Host header -> rejected by HTTP/1.1 server (400)
      const noHost = await rawRequest({
        port: epA!.port,
        path: "/v1/host/config",
        omitHost: true,
        headers: {
          authorization: `Bearer ${epA!.token}`,
        },
      });
      expect(noHost.status).toBe(400);

      // GET /v1/daemon/shutdown -> 405
      const wrongMethod = await rawRequest({
        port: epA!.port,
        path: "/v1/daemon/shutdown",
        method: "GET",
        headers: {
          host: `127.0.0.1:${epA!.port}`,
          authorization: `Bearer ${epA!.token}`,
        },
      });
      expect(wrongMethod.status).toBe(405);

      // Unknown /v1 route -> 404
      const notFound = await rawRequest({
        port: epA!.port,
        path: "/v1/does-not-exist",
        headers: {
          host: `127.0.0.1:${epA!.port}`,
          authorization: `Bearer ${epA!.token}`,
        },
      });
      expect(notFound.status).toBe(404);

      // Handler exception -> 500 with token redacted
      const exploded = await rawRequest({
        port: epA!.port,
        path: "/v1/explode",
        headers: {
          host: `127.0.0.1:${epA!.port}`,
          authorization: `Bearer ${epA!.token}`,
        },
      });
      expect(exploded.status).toBe(500);
      expect(exploded.body).toContain("[redacted]");
      expect(exploded.body).not.toContain(epA!.token);

      // Busy work defers idle shutdown until work completes
      await new Promise((r) => setTimeout(r, 70));
      expect(shutdownFired).toBe(0);
      busy = false;
      await new Promise((r) => setTimeout(r, 120));
      expect(shutdownFired).toBe(1);

      // Fixed-port EADDRINUSE error
      await expect(
        serveDaemon(join(workDir, "srv-conflict"), {
          port: epA!.port,
          env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "invalid" },
        }),
      ).rejects.toThrow("already in use");
    } finally {
      await closeA();
    }

    // No apiHandler mounted -> 404 on /v1/*
    const dirB = join(workDir, "srv-b");
    const closeB = await serveDaemon(dirB, { port: 0, env: {} });
    const epB = await daemonClientEndpoint(dirB);
    try {
      const noHandler = await rawRequest({
        port: epB!.port,
        path: "/v1/host/config",
        headers: {
          host: `127.0.0.1:${epB!.port}`,
          authorization: `Bearer ${epB!.token}`,
        },
      });
      expect(noHandler.status).toBe(404);
    } finally {
      await closeB();
    }

    // Non-object JSON from /health -> daemonClientEndpoint returns null
    const dirC = join(workDir, "srv-c");
    const tokenC = "c".repeat(64);
    let healthBody = "[]";
    const healthSrv = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(healthBody);
    });
    await new Promise<void>((accept) => {
      healthSrv.listen(0, "127.0.0.1", () => {
        accept();
      });
    });
    const hAddr = healthSrv.address();
    if (!hAddr || typeof hAddr === "string")
      throw new Error("Expected numeric port.");
    try {
      await mkdir(resolve(dirC), { recursive: true, mode: 0o700 });
      const priv = await privateDirectory(resolve(dirC), "swarm-daemon");
      await writePrivate(priv, "endpoint.json", {
        pid: process.pid,
        port: hAddr.port,
        token: tokenC,
      });
      for (const payload of ["[]", "null", "not-json"]) {
        healthBody = payload;
        expect(await daemonClientEndpoint(dirC)).toBeNull();
      }
    } finally {
      await new Promise<void>((accept) => {
        healthSrv.close(() => {
          accept();
        });
      });
    }
  });

  it(
    "validates DaemonService request payloads, error mapping, pins, store snapshot, and governance errors",
    { tags: ["release-e2e"] },
    async () => {
      const { endpoint, client } = await mountDaemon();
      const authHeaders = {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      };

      // IPC encode/decode round-trip with nested arrays, Uint8Array, and sentinel collision objects
      const encoded = encodeIpcValue([
        new Uint8Array([1, 2, 3]),
        { nested: new Uint8Array([4, 5]), plain: "ok" },
        { __ipabBytes: "literal-string-not-bytes" },
        { __ipabEscaped: { __ipabBytes: "nested-literal" } },
        { __ipabBytes: new Uint8Array([6, 7]) },
      ]);
      const decoded = decodeIpcValue(encoded) as [
        Uint8Array,
        { nested: Uint8Array; plain: string },
        { __ipabBytes: string },
        { __ipabEscaped: { __ipabBytes: string } },
        { __ipabBytes: Uint8Array },
      ];
      expect([...decoded[0]]).toEqual([1, 2, 3]);
      expect([...decoded[1].nested]).toEqual([4, 5]);
      expect(decoded[1].plain).toBe("ok");
      expect(decoded[2]).toEqual({ __ipabBytes: "literal-string-not-bytes" });
      expect(decoded[3]).toEqual({
        __ipabEscaped: { __ipabBytes: "nested-literal" },
      });
      expect([...decoded[4].__ipabBytes]).toEqual([6, 7]);

      // KeyedMutex concurrency serializes same-key work
      const mutex = new KeyedMutex();
      const order: number[] = [];
      await Promise.all([
        mutex.run("k", async () => {
          await new Promise((r) => setTimeout(r, 20));
          order.push(1);
        }),
        mutex.run("k", () => {
          order.push(2);
          return Promise.resolve();
        }),
      ]);
      expect(order).toEqual([1, 2]);

      // Invalid JSON body & empty POST body & invalid percent encoding
      const badJson = await rawRequest({
        port: endpoint.port,
        path: "/v1/store/gc",
        method: "POST",
        headers: authHeaders,
        body: "{bad",
      });
      expect(badJson.status).toBe(400);

      const emptyPost = await rawRequest({
        port: endpoint.port,
        path: "/v1/store/gc",
        method: "POST",
        headers: authHeaders,
      });
      expect(emptyPost.status).toBe(200);

      const badEncoding = await rawRequest({
        port: endpoint.port,
        path: "/v1/sessions/%E0%A4%A",
        headers: authHeaders,
      });
      expect(badEncoding.status).toBe(400);

      // Config: state-dir lookup, invalid value type, store.rpc reset
      const stateDirItem = await client.request<{
        key: string;
        value: string;
        source: string;
      }>("GET", "/v1/host/config?key=state-dir");
      expect(stateDirItem.key).toBe("state-dir");

      await expect(
        client.request("PUT", "/v1/host/config/history.limit", { value: {} }),
      ).rejects.toMatchObject({ exitCode: 2 });

      await expect(
        client.request("DELETE", "/v1/host/config/store.rpc"),
      ).rejects.toMatchObject({ exitCode: 2 });

      // /v1/swarms/set was removed
      const swarmUrl =
        "https://pointer.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
      await expect(
        client.request("POST", "/v1/swarms/set", {
          alias: "alpha",
          url: swarmUrl,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Field validation helpers (non-string, non-boolean, non-number, non-array)
      await expect(
        client.request("POST", "/v1/store/inspect", { ref: "" }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.request("POST", "/v1/store/inspect", { ref: "abc", swarm: 42 }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.request("POST", "/v1/swarms/fs/ls", {
          swarm: LOCAL_SWARM_URL,
          recursive: "yes",
        }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.request("POST", "/v1/runs/list", { limit: "ten" }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.request("POST", "/v1/swarms/search", {
          swarms: [123],
          q: "hi",
        }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.request("POST", "/v1/swarms/search", { q: "hi" }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.request("POST", "/v1/swarms/search", {
          swarm: LOCAL_SWARM_URL,
          q: "hi",
          limit: {},
        }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.request("POST", "/v1/swarms/search", {
          swarm: LOCAL_SWARM_URL,
          q: "hi",
          offset: {},
        }),
      ).rejects.toMatchObject({ exitCode: 2 });

      // Pins endpoints were removed (404)
      const sample = await makeContentBundle(store!);
      await expect(
        client.request("GET", "/v1/store/pins"),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        client.request("POST", "/v1/store/pins", { ref: sample.root }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Store inspect / import / export validation branches
      await expect(
        client.store.inspect({ ref: "ipab:///notes/a" }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.store.export({ ref: "ipab:///notes/a" }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.store.import({
          mode: "snapshot",
          path: sample.root,
        }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });

      // Valid snapshot import of a small local bundle dir
      const snapDir = join(workDir, "snap-bundle");
      await mkdir(snapDir, { recursive: true });
      await writeFile(
        join(snapDir, ".bundle.yaml"),
        JSON.stringify({
          title: "Snap",
          entry: "data.json",
          type: ".bundle-type.yaml",
        }),
      );
      await writeFile(
        join(snapDir, ".bundle-type.yaml"),
        JSON.stringify({ contentType: "application/json" }),
      );
      await writeFile(join(snapDir, "data.json"), JSON.stringify({ ok: true }));
      const snapped = (await client.store.import({
        mode: "snapshot",
        path: snapDir,
      })) as { cid: string };
      expect(snapped.cid).toMatch(/^bafy/);

      // Render-template selector without swarm -> error
      await expect(
        client.store.export({
          mode: "render-template",
          template: "node",
          name: "my-app",
          destination: join(workDir, "rendered"),
        }),
      ).rejects.toThrow("require a selected Swarm");

      // Swarm fs/set validator & mutually exclusive expect/replace errors
      await expect(
        client.swarms.fsSet({
          swarm: LOCAL_SWARM_URL,
          path: "/a",
          cid: sample.root,
          expect: sample.root,
          replace: true,
        }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.request("POST", "/v1/swarms/fs/set", {
          swarm: LOCAL_SWARM_URL,
          path: "/a",
          cid: sample.root,
          validator: "invalid",
        }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.swarms.fsSet({
          swarm: LOCAL_SWARM_URL,
          path: "/a",
          cid: sample.root,
          validator: "app",
        }),
      ).rejects.toMatchObject({ code: "INVALID_APP_BUNDLE" });
      await expect(
        client.swarms.fsSet({
          swarm: LOCAL_SWARM_URL,
          path: "/valid-bundle",
          cid: sample.root,
          validator: "bundle",
        }),
      ).resolves.toMatchObject({ path: "valid-bundle" });

      // Governance validation errors + AbortError mapping
      await expect(
        client.request("POST", "/v1/swarms/governance/unknown", {}),
      ).rejects.toMatchObject({ code: "UNKNOWN_ACTION" });
      await expect(
        client.request("POST", "/v1/swarms/governance/request", {
          swarm: swarmUrl,
        }),
      ).rejects.toMatchObject({ code: "UNKNOWN_ACTION" });
      await expect(
        client.request("POST", "/v1/swarms/governance/approve", {}),
      ).rejects.toMatchObject({ code: "UNKNOWN_ACTION" });

      const metaSpy = vi.spyOn(swarmModule, "swarmHeader");
      const abortErr = new Error("aborted");
      abortErr.name = "AbortError";
      metaSpy.mockRejectedValueOnce(abortErr);
      const aborted = await rawRequest({
        port: endpoint.port,
        path: `/v1/swarms/${encodeURIComponent(LOCAL_SWARM_URL)}/meta`,
        headers: authHeaders,
      });
      expect(aborted.status).toBe(499);
      metaSpy.mockRestore();

      // Runs domain validation & finish/cancel edge cases
      await expect(
        client.request("POST", "/v1/runs/prepare", { origin: "invalid" }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.runs.prepare({
          origin: "exec",
          appCid: sample.root,
          history: false,
          log: true,
        }),
      ).rejects.toThrow("history.enabled=true");
      await expect(
        client.runs.prepare({ origin: "exec" }),
      ).rejects.toMatchObject({ exitCode: 2 });
      await expect(
        client.runs.ipc("missing-run", "read", {}),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        client.runs.finish("missing-run", { code: 0 }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(client.runs.cancel("missing-run")).rejects.toMatchObject({
        code: "NOT_FOUND",
      });

      // Prepare a real app run and exercise finish error branches & cancel defaults
      const testApp = await makeAppBundle(store!, "process.exitCode = 0;");
      const run1 = await client.runs.prepare({
        origin: "exec",
        appCid: testApp,
        log: true,
      });
      await expect(
        client.request("POST", `/v1/runs/${run1.runId}/finish`, {
          code: "bad",
        }),
      ).rejects.toMatchObject({ exitCode: 2 });
      const finLogFail = await client.runs.finish(run1.runId, {
        code: 0,
        logComplete: false,
        logFailure: "disk full",
      });
      expect(finLogFail.exitCode).toBe(1);
      expect(finLogFail.record.error?.code).toBe("LOG_FAILED");

      const run2 = await client.runs.prepare({
        origin: "exec",
        appCid: testApp,
      });
      const finSig = await client.runs.finish(run2.runId, {
        code: null,
        signal: "SIGINT",
      });
      expect(finSig.exitCode).toBe(130);
      expect(finSig.record.status).toBe("cancelled");

      const run3 = await client.runs.prepare({
        origin: "exec",
        appCid: testApp,
      });
      const finFatal = await client.runs.finish(run3.runId, {
        code: 0,
        fatalError: "ipc broke",
      });
      expect(finFatal.exitCode).toBe(1);

      const run4 = await client.runs.prepare({
        origin: "exec",
        appCid: testApp,
      });
      const cancelled = await client.runs.cancel(run4.runId);
      expect(cancelled.exitCode).toBe(130);

      // List and dry-run remove with filters
      const listed = await client.runs.list({
        app: testApp,
        status: "cancelled",
        since: "2020-01-01T00:00:00.000Z",
        until: "2099-01-01T00:00:00.000Z",
      });
      expect(listed.items.length).toBeGreaterThanOrEqual(2);
      const dryRemoved = await client.runs.remove({
        app: testApp,
        status: "cancelled",
        dryRun: true,
      });
      expect(dryRemoved.ids?.length).toBeGreaterThanOrEqual(2);

      // Prepare an active run and let service.close() cancel it cleanly
      await client.runs.prepare({ origin: "exec", appCid: testApp });
      expect(service!.hasActiveRuns()).toBe(true);

      // cli-daemon helper validation
      expect(() => resolveSwarmFromList([], "   ")).toThrow("cannot be empty");
      expect(
        resolveSwarmFromList([{ cid: swarmUrl, alias: "alpha" }], swarmUrl),
      ).toBe(swarmUrl);

      // runPreparedApp cancellation via SIGINT
      const slowApp = await makeAppBundle(
        store!,
        "setInterval(() => {}, 1000);",
      );
      const preparedSlow = await client.runs.prepare({
        origin: "exec",
        appCid: slowApp,
      });
      const runPromise = runPreparedApp(client, preparedSlow, () => {});
      setTimeout(() => {
        process.emit("SIGINT");
      }, 120);
      expect(await runPromise).toBe(130);
    },
  );

  it("covers retired replicate, skills sync modes, and search pagination", async () => {
    const { client } = await mountDaemon();
    const swarmUrl =
      "https://pointer.example/v1/1212121212121212/3434343434343434";
    service!.state.registerSwarm(swarmUrl, "beta");

    // 1. /v1/swarms/replicate has been removed
    await expect(
      client.request("POST", "/v1/swarms/replicate", { swarm: swarmUrl }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // 2. /v1/host/skills/sync daemonSync & quietPreview modes
    const daemonSyncSpy = vi
      .spyOn(skillsModule, "syncDaemonSkills")
      .mockResolvedValue(2);
    await expect(
      client.host.syncSkills({ swarm: LOCAL_SWARM_URL, daemonSync: true }),
    ).resolves.toBe(2);
    daemonSyncSpy.mockRestore();

    const manageSpy = vi
      .spyOn(skillsModule, "manageSkills")
      .mockImplementation((_ctx, _url, opts) => {
        opts.preview("preview text");
        return Promise.resolve({
          swarm: LOCAL_SWARM_URL,
          installer: "npx",
          agents: [],
          dryRun: false,
          items: [],
          orphaned: [],
          results: [],
          ok: true,
        });
      });
    const diags: string[] = [];
    await client.host.syncSkills(
      { swarm: LOCAL_SWARM_URL, quietPreview: true },
      {
        ndjson: true,
        onDiagnostic: (text) => {
          diags.push(text);
        },
      },
    );
    expect(diags).toEqual([]);
    await client.host.syncSkills(
      { swarm: LOCAL_SWARM_URL, quietPreview: false },
      {
        ndjson: true,
        onDiagnostic: (text) => {
          diags.push(text);
        },
      },
    );
    expect(diags).toEqual(["preview text"]);
    manageSpy.mockRestore();

    // 3. Search with numeric limit/offset and invalid string limit
    const searchSpy = vi
      .spyOn(swarmModule, "searchNames")
      .mockResolvedValue({ matches: [], swarms: [] });
    await client.swarms.search({
      swarm: LOCAL_SWARM_URL,
      q: "hello",
      limit: 5,
      offset: 2,
    });
    expect(searchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      "hello",
      [{ cid: LOCAL_SWARM_URL, alias: "local", local: true }],
      { limit: 5, offset: 2 },
    );
    await client.swarms.search({
      swarm: LOCAL_SWARM_URL,
      q: "hello",
      limit: "bad",
      offset: "bad",
    });
    expect(searchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      "hello",
      [{ cid: LOCAL_SWARM_URL, alias: "local", local: true }],
      { limit: Number.NaN, offset: Number.NaN },
    );
    searchSpy.mockRestore();
  });

  it("covers run open/exec variants and app validator", async () => {
    const { client } = await mountDaemon();
    // 5. Open without swarm -> error; open with explicit appCid + argv; finish with SIGTERM, non-zero exit, logComplete
    const sample = await makeContentBundle(store!);
    const schema = await encodeSchema(sample.definition);
    const validApp = await makeAppBundle(
      store!,
      "process.exitCode = 0;",
      schemaCar([schema.cid], [schema]),
    );
    await expect(
      client.runs.prepare({ origin: "open", target: sample.root }),
    ).rejects.toThrow("Open requires a selected Swarm");

    const openPrepared = await client.runs.prepare({
      origin: "open",
      target: sample.root,
      appCid: validApp,
      argv: ["custom-arg"],
      log: true,
    });
    expect(openPrepared.argv).toEqual(["custom-arg"]);
    const openDone = await client.runs.finish(openPrepared.runId, {
      code: 0,
      logComplete: true,
    });
    expect(openDone.exitCode).toBe(0);
    expect(openDone.record.log).toBe("complete");

    const termRun = await client.runs.prepare({
      origin: "exec",
      appCid: validApp,
    });
    const termFin = await client.runs.finish(termRun.runId, {
      code: null,
      signal: "SIGTERM",
    });
    expect(termFin.exitCode).toBe(143);

    const failRun = await client.runs.prepare({
      origin: "exec",
      appCid: validApp,
    });
    const failFin = await client.runs.finish(failRun.runId, { code: 3 });
    expect(failFin.exitCode).toBe(3);

    // 6. fs/set with validator: "app" on a real App Bundle
    await client.swarms.fsSet({
      swarm: LOCAL_SWARM_URL,
      path: "/my-app",
      cid: validApp,
      validator: "app",
    });
  });

  it("covers runPreparedApp IPC invalid frame, cancel frame, and SIGTERM handling", async () => {
    const { client } = await mountDaemon();
    // 7. runPreparedApp handling invalid IPC frame, cancel IPC frame, and SIGTERM
    const badFrameApp = await makeAppBundle(
      store!,
      `process.send("not-a-valid-frame"); setInterval(() => {}, 1000);`,
    );
    const prepBad = await client.runs.prepare({
      origin: "exec",
      appCid: badFrameApp,
    });
    expect(await runPreparedApp(client, prepBad, () => {})).toBe(1);

    const cancelFrameApp = await makeAppBundle(
      store!,
      `process.send({ version: 1, kind: "rpc.request", id: 99, operation: "cancel", args: 1234 }); setTimeout(() => { process.exit(0); }, 40);`,
    );
    const prepCancel = await client.runs.prepare({
      origin: "exec",
      appCid: cancelFrameApp,
    });
    expect(await runPreparedApp(client, prepCancel, () => {})).toBe(0);

    const termApp = await makeAppBundle(store!, "setInterval(() => {}, 1000);");
    const prepTerm = await client.runs.prepare({
      origin: "exec",
      appCid: termApp,
    });
    const termPromise = runPreparedApp(client, prepTerm, () => {});
    setTimeout(() => {
      process.emit("SIGTERM");
    }, 120);
    expect(await termPromise).toBe(143);
  });

  it("covers interactive TTY skills sync, governance actions, template validator, openCliClient reuse, and IPC error paths", async () => {
    const { client } = await mountDaemon();
    const swarmUrl =
      "https://pointer.example/v1/5656565656565656/7878787878787878";
    service!.state.registerSwarm(swarmUrl, "gamma");

    // 1. openCliClient reuses an already-running live daemon
    const reused = await openCliClient(stateDir, {}, { json: false }, () => {});
    expect((await reused.client.swarms.list()).swarms.length).toBeGreaterThan(
      1,
    );
    await reused.close();

    // 2. Governance actions: retired actions reject, account profile succeeds
    for (const action of [
      "create",
      "approve",
      "pivot-grant",
      "export",
      "exclude",
      "resume",
    ]) {
      await expect(
        client.request("POST", `/v1/swarms/governance/${action}`, {
          swarm: swarmUrl,
        }),
      ).rejects.toMatchObject({ code: "UNKNOWN_ACTION" });
    }
    await expect(
      client.swarms.governance("profile", {
        swarm: swarmUrl,
      }),
    ).rejects.toMatchObject({ code: "LEGACY_SWARM_RETIRED" });

    const profAcctSpy = vi
      .spyOn(swarmModule, "updateAccountProfile")
      .mockResolvedValue({
        profile: {
          publicKey: "acct",
          name: "Alice",
          description: "Dev",
          updatedAt: new Date().toISOString(),
        },
        localPersisted: true,
        swarms: [],
      });
    await client.swarms.governance("profile", {
      name: "Alice",
      description: "Dev",
    });
    expect(profAcctSpy).toHaveBeenCalledOnce();
    profAcctSpy.mockRestore();

    // 3. fs/set with validator: "template" and fs/stat default path
    const sample = await makeContentBundle(store!);
    const inspectTplSpy = vi
      .spyOn(templatesModule, "inspectTemplate")
      .mockResolvedValue(
        {} as Awaited<ReturnType<typeof templatesModule.inspectTemplate>>,
      );
    await client.swarms.fsSet({
      swarm: LOCAL_SWARM_URL,
      path: "/tpl-node",
      cid: sample.root,
      validator: "template",
    });
    expect(inspectTplSpy).toHaveBeenCalledOnce();
    inspectTplSpy.mockRestore();

    const rootStat = await client.swarms.fsStat({ swarm: LOCAL_SWARM_URL });
    expect(rootStat.kind).toBe("directory");

    // 4. Interactive TTY skills sync (preview failed, empty selection, decline, confirm)
    const skillSpy = vi.spyOn(skillsModule, "manageSkills");
    const makeSkillResult = (
      ok: boolean,
      items: Awaited<ReturnType<typeof skillsModule.manageSkills>>["items"],
    ) => ({
      swarm: LOCAL_SWARM_URL,
      installer: "npx",
      agents: ["universal"],
      dryRun: false,
      items,
      orphaned: [],
      results: [],
      ok,
    });

    skillSpy.mockResolvedValueOnce(makeSkillResult(false, []));
    const failedSync = await cli(stateDir, ["skill", "sync"], { tty: true });
    expect(failedSync.code).toBe(1);

    skillSpy.mockResolvedValueOnce(makeSkillResult(true, []));
    const emptySync = await cli(stateDir, ["skill", "sync"], { tty: true });
    expect(emptySync.code, emptySync.err).toBe(0);

    const demoSkillPath = join(workDir, "demo-skill");
    const pendingItem = {
      name: "demo",
      identity: "demo",
      cid: sample.root,
      description: "Demo",
      status: "not installed",
      agents: [
        { id: "universal", path: demoSkillPath, status: "not installed" },
      ],
      problems: [],
    };
    skillSpy.mockResolvedValueOnce(makeSkillResult(true, [pendingItem]));
    const declined = await cli(stateDir, ["skill", "sync", "demo"], {
      tty: true,
      confirm: () => Promise.resolve(false),
    });
    expect(declined.code).toBe(1);
    expect(declined.err).toContain("Skill sync requires --yes");

    skillSpy
      .mockResolvedValueOnce(makeSkillResult(true, [pendingItem]))
      .mockResolvedValueOnce({
        ...makeSkillResult(true, [pendingItem]),
        results: [
          {
            name: "demo",
            agent: "universal",
            status: "installed",
            path: demoSkillPath,
          },
        ],
      });
    const confirmed = await cli(stateDir, ["skill", "sync", "demo"], {
      tty: true,
      confirm: () => Promise.resolve(true),
    });
    expect(confirmed.code, confirmed.err).toBe(0);
    expect(confirmed.out).toContain("demo / universal: installed");
    skillSpy.mockRestore();

    // 5. runPreparedApp duplicate IPC id violation & IPC error reply
    const origIpc = client.runs.ipc.bind(client.runs);
    const ipcSpy = vi
      .spyOn(client.runs, "ipc")
      .mockImplementation((runId, op, args, options) => {
        if (op === "hold") {
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => {
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
        }
        return origIpc(runId, op, args, options);
      });
    try {
      const dupIdApp = await makeAppBundle(
        store!,
        `process.send({ version: 1, kind: "rpc.request", id: 99, operation: "unknownOp", args: {} });
         process.send({ version: 1, kind: "rpc.request", id: 1, operation: "hold", args: {} });
         process.send({ version: 1, kind: "rpc.request", id: 1, operation: "hold", args: {} });
         setInterval(() => {}, 1000);`,
      );
      const prepDup = await client.runs.prepare({
        origin: "exec",
        appCid: dupIdApp,
      });
      expect(await runPreparedApp(client, prepDup, () => {})).toBe(1);
    } finally {
      ipcSpy.mockRestore();
    }
  });

  it("covers builtin pins, remaining daemon routing, meta/search defaults, and swarm defaults", async () => {
    // 1. Named pins in State (builtin & ready pin for runs/list and store/pins/:ref)
    const { State } = await import("../src/state.js");
    const customStore = new IpfsStore({
      backend: "local",
      dataDir: storeDir,
      coordinationDir: join(storeDir, "retention"),
      limits: { blocks: 16384 },
    });
    extraCleanups.push(() => customStore.close());
    const sample = await makeContentBundle(customStore);
    const customStateDir = join(workDir, "pin-state");
    const customState = new State(customStateDir, {});
    extraCleanups.push(() => {
      customState.close();
    });
    const customService = await DaemonService.create({
      stateDir: customStateDir,
      state: customState,
      store: customStore,
    });
    extraCleanups.push(() => customService.close());
    const closeCustom = await serveDaemon(customStateDir, {
      port: 0,
      apiHandler: createDaemonApiHandler(customService),
    });
    extraCleanups.push(() => closeCustom());
    const customEp = (await daemonClientEndpoint(customStateDir))!;
    const customClient = new DaemonClient({
      stateDir: customStateDir,
      endpoint: customEp,
      autoStart: false,
    });
    const authHeaders = {
      host: `127.0.0.1:${customEp.port}`,
      authorization: `Bearer ${customEp.token}`,
      "content-type": "application/json",
    };

    await expect(customClient.runs.list()).resolves.toMatchObject({
      pinNames: {},
    });

    // Route 404 edge cases (empty segments & wrong methods)
    for (const [method, path] of [
      ["GET", "/v1/store/pins/"],
      ["PATCH", "/v1/store/pins/x"],
      ["GET", "/v1/swarms//meta"],
      ["GET", "/v1/swarms/a/b/meta"],
      ["POST", "/v1/swarms/governance/"],
      ["DELETE", "/v1/host/config/"],
      ["POST", "/v1/host/config/history.limit"],
      ["PUT", "/v1/runs/x/finish"],
      ["POST", "/v1/runs/x/unknown"],
    ] as const) {
      const res = await rawRequest({
        port: customEp.port,
        path,
        method,
        headers: authHeaders,
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }

    // Meta with and without refresh, members/status without refresh, search with omitted q & unregistered swarm
    await customClient.swarms.meta(LOCAL_SWARM_URL);
    await customClient.swarms.meta(LOCAL_SWARM_URL, { refresh: true });
    await customClient.swarms.members({ swarm: LOCAL_SWARM_URL });
    await customClient.swarms.status({ swarm: LOCAL_SWARM_URL });

    const searchSpy = vi
      .spyOn(swarmModule, "searchNames")
      .mockResolvedValue({ matches: [], swarms: [] });
    const unregistered =
      "https://pointer.example/v1/9999999999999999/8888888888888888";
    await expect(
      customClient.request("POST", "/v1/swarms/search", {
        swarms: [unregistered],
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      exitCode: 2,
      phase: "arguments",
    });
    expect(searchSpy).not.toHaveBeenCalled();
    await customClient.request("POST", "/v1/swarms/search", {
      swarms: [unregistered],
      q: "hello",
    });
    expect(searchSpy).toHaveBeenLastCalledWith(expect.anything(), "hello", [
      { cid: unregistered, alias: null },
    ]);
    searchSpy.mockRestore();

    // Builtin schema CID inspect + named ref inspect
    const { builtinAppSchema } = await import("../src/app-definition.js");
    const appSchemaEncoded = await builtinAppSchema();
    await expect(
      customClient.store.inspect({ ref: appSchemaEncoded.cid.toString() }),
    ).resolves.toMatchObject({ kind: "bundle-schema" });

    await customClient.swarms.fsSet({
      swarm: LOCAL_SWARM_URL,
      path: "/sample",
      cid: sample.root,
    });
    await expect(
      customClient.store.inspect({
        ref: "ipab:///sample",
        swarm: LOCAL_SWARM_URL,
      }),
    ).resolves.toMatchObject({ kind: "content-bundle" });

    // Swarm defaults: fs/ls skills without names/agents, fs/set register batch failure, fs/set skill defaults, fs/rm skill defaults, governance create defaults
    const manageSpy = vi.spyOn(skillsModule, "manageSkills").mockResolvedValue({
      swarm: LOCAL_SWARM_URL,
      installer: "npx",
      agents: [],
      dryRun: false,
      items: [],
      orphaned: [],
      results: [],
      ok: true,
    });
    await customClient.request("POST", "/v1/swarms/fs/ls", {
      swarm: LOCAL_SWARM_URL,
      kind: "skills",
    });
    manageSpy.mockRestore();

    const regSpy = vi
      .spyOn(swarmModule, "setSwarmAssociation")
      .mockResolvedValueOnce({
        schemaCid: sample.schema,
        appCid: sample.root,
        argv: ["%"],
      })
      .mockRejectedValueOnce(new Error("second swarm failed"));
    await expect(
      customClient.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        swarms: [LOCAL_SWARM_URL, unregistered],
        kind: "register",
        schema: sample.schema,
        app: sample.root,
      }),
    ).rejects.toThrow("Completed Swarms:");
    regSpy.mockRestore();

    const setSkillSpy = vi
      .spyOn(swarmModule, "setSwarmSkill")
      .mockResolvedValue(
        {} as Awaited<ReturnType<typeof swarmModule.setSwarmSkill>>,
      );
    await customClient.request("POST", "/v1/swarms/fs/set", {
      swarm: LOCAL_SWARM_URL,
      kind: "skill",
      skill: sample.root,
    });
    setSkillSpy.mockRestore();

    const rmSkillSpy = vi
      .spyOn(swarmModule, "removeSwarmSkill")
      .mockResolvedValue(
        {} as Awaited<ReturnType<typeof swarmModule.removeSwarmSkill>>,
      );
    await customClient.request("POST", "/v1/swarms/fs/rm", {
      swarm: LOCAL_SWARM_URL,
      kind: "skill",
      globalName: "demo",
    });
    rmSkillSpy.mockRestore();

    await rm(join(customStateDir, "swarm-daemon", "endpoint.json"), {
      force: true,
    });
  });

  it("covers assemble/build defaults and run finish/open edge cases", async () => {
    const { client: customClient } = await mountDaemon();
    const customStore = store!;
    const sample = await makeContentBundle(customStore);
    // Store import: assemble with default outputDir & autoImport=false and autoImport failure
    const asmDir = join(workDir, "asm-bundle");
    await mkdir(asmDir, { recursive: true });
    await writeFile(
      join(asmDir, ".bundle.yaml"),
      JSON.stringify({
        title: "Asm",
        entry: "data.json",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(asmDir, ".bundle-type.yaml"),
      JSON.stringify({ contentType: "application/json" }),
    );
    await writeFile(join(asmDir, "data.json"), JSON.stringify({ ok: true }));
    await writeFile(
      join(asmDir, "ipab.build.yaml"),
      JSON.stringify({
        version: 1,
        files: [
          { source: "data.json", target: "data.json" },
          { source: ".bundle-type.yaml", target: ".bundle-type.yaml" },
        ],
        imports: [],
      }),
    );
    const assembled = (await customClient.store.import({
      mode: "assemble",
      path: asmDir,
    })) as { imported: boolean; output: string };
    expect(assembled.imported).toBe(false);

    const putSpy = vi
      .spyOn(IpfsStore.prototype, "put")
      .mockRejectedValueOnce(new Error("store put fail"));
    await expect(
      customClient.store.import({
        mode: "assemble",
        path: asmDir,
        replace: true,
        autoImport: true,
      }),
    ).rejects.toMatchObject({ code: "IMPORT_FAILED" });
    putSpy.mockRestore();

    // Build with default outputDir/autoImport
    await customClient.store.import({
      mode: "build",
      path: asmDir,
      replace: true,
    });

    // Finish with code: null and no signal, and log: true with logComplete: false
    const testApp = await makeAppBundle(customStore, "process.exitCode = 0;");
    const r1 = await customClient.runs.prepare({
      origin: "exec",
      appCid: testApp,
      log: true,
    });
    const r1Fin = await customClient.runs.finish(r1.runId, {
      code: null,
      logComplete: false,
    });
    expect(r1Fin.exitCode).toBe(1);
    expect(r1Fin.record.log).toBe("incomplete");

    // Open with explicit appCid and empty argv -> auto-fills [resolvedTargetCid]
    const schema = await encodeSchema(sample.definition);
    const validOpenApp = await makeAppBundle(
      customStore,
      "process.exitCode = 0;",
      schemaCar([schema.cid], [schema]),
    );
    const rOpen = await customClient.runs.prepare({
      origin: "open",
      target: sample.root,
      appCid: validOpenApp,
    });
    expect(rOpen.argv).toEqual([sample.root]);
    await customClient.runs.finish(rOpen.runId, { code: 0 });

    // Open with explicit Swarm URI app override also resolves appCid and auto-fills [resolvedTargetCid]
    await customClient.swarms.fsSet({
      kind: "fs",
      swarm: LOCAL_SWARM_URL,
      path: "/apps/open-override",
      cid: validOpenApp,
    });
    const rOpenUri = await customClient.runs.prepare({
      origin: "open",
      target: sample.root,
      appCid: "ipab://local/apps/open-override",
    });
    expect(rOpenUri.argv).toEqual([sample.root]);
    await customClient.runs.finish(rOpenUri.runId, { code: 0 });
  });

  it("covers runPreparedApp failures, IPC aborts, DaemonClient edge cases, and serveDaemon error handling", async () => {
    const { endpoint: customEp, client: customClient } = await mountDaemon();
    const customStore = store!;
    const customService = service!;
    const customStateDir = stateDir;
    const testApp = await makeAppBundle(customStore, "process.exitCode = 0;");
    try {
      // runPreparedApp when client.runs.finish rejects after spawn
      const prepFailFinish = await customClient.runs.prepare({
        origin: "exec",
        appCid: testApp,
      });
      const fakeFinishClient = Object.assign(
        Object.create(Object.getPrototypeOf(customClient) as object),
        customClient,
        {
          runs: {
            ...customClient.runs,
            finish: () => Promise.reject(new Error("finish failed")),
          },
        },
      ) as DaemonClient;
      const cancelExit = await runPreparedApp(
        fakeFinishClient,
        prepFailFinish,
        () => {},
      );
      expect(cancelExit).toBe(1);

      // runPreparedApp when ExecutionLogs.create throws before spawn
      const prepPreFail = await customClient.runs.prepare({
        origin: "exec",
        appCid: testApp,
        log: true,
      });
      const badLogPrep = {
        ...prepPreFail,
        logConfig: {
          enabled: true as const,
          stateDir: join(workDir, "nonexistent-file-as-dir"),
          runId: prepPreFail.runId,
        },
      };
      await writeFile(badLogPrep.logConfig.stateDir, "not a dir");
      await expect(
        runPreparedApp(customClient, badLogPrep, () => {}),
      ).rejects.toThrow();

      // DaemonClient custom fetch edge cases (empty object error, missing content-type header)
      const edgeClient = new DaemonClient({
        stateDir: customStateDir,
        endpoint: customEp,
        fetch: () => Promise.resolve(new Response("{}", { status: 400 })),
      });
      await expect(edgeClient.request("GET", "/v1/x")).rejects.toMatchObject({
        message: "Daemon request failed with HTTP 400.",
      });

      // abortActiveRequests with default reason
      customService.abortActiveRequests();
    } finally {
      await rm(join(customStateDir, "swarm-daemon", "endpoint.json"), {
        force: true,
      });
    }

    // serveDaemon apiHandler throws after sending headers & throws non-Error value
    const dirErr = join(workDir, "srv-err");
    const closeErr = await serveDaemon(dirErr, {
      port: 0,
      apiHandler: (req, res) => {
        if (req.url === "/v1/after-headers") {
          res.writeHead(200);
          throw new Error("late error");
        }
        if (req.url === "/v1/non-error") {
          return Promise.reject(new Error("non-error wrapped"));
        }
        return false;
      },
    });
    const epErr = (await daemonClientEndpoint(dirErr))!;
    try {
      const late = await rawRequest({
        port: epErr.port,
        path: "/v1/after-headers",
        headers: {
          host: `127.0.0.1:${epErr.port}`,
          authorization: `Bearer ${epErr.token}`,
        },
      });
      expect(late.status).toBe(200);
    } finally {
      await closeErr();
    }
  });

  it("TC-18: POST /v1/daemon/shutdown returns HTTP 409 DAEMON_SHUTDOWN_REJECTED when any session rejects, reuses in-flight closingPromise, and allows force:true", async () => {
    let shutdownFired = 0;
    const { endpoint } = await mountDaemon({
      onShutdown: () => {
        shutdownFired += 1;
      },
    });
    const reg = service!.sessionRegistry;

    // Install deterministic fake managed apps: S1 accepts, S2 rejects (disk full), S3 already closing
    const s3Requests: number[] = [];
    let releaseS3!: () => void;
    let resolveS3Exit!: (exit: {
      code: number | null;
      signal: NodeJS.Signals | null;
      exitCode: number;
      cancelled: boolean;
      outputCid: string | null;
    }) => void;
    const seenBudgets: number[] = [];

    let appIdx = 0;
    (reg as unknown as Record<string, unknown>).resolveTarget = (x: string) =>
      Promise.resolve(x);
    (reg as unknown as Record<string, unknown>).createDownstreamClientFn = () =>
      Promise.resolve({
        listTools: () => Promise.resolve({ tools: [] }),
        listResources: () => Promise.resolve({ resources: [] }),
        callTool: () => Promise.resolve({ content: [] }),
        readResource: () => Promise.resolve({ contents: [] }),
        close: () => Promise.resolve(),
      });
    (reg as unknown as Record<string, unknown>).runHost = {
      prepareRun: (params: { origin: "open" | "exec"; appCid?: string }) =>
        Promise.resolve({
          runId: `run-tc18-${String(++appIdx)}`,
          origin: params.origin,
          appCid:
            params.appCid ??
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          targetCid:
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          entryPath: "fake.cjs",
          argv: [],
          logConfig: { enabled: false, stateDir, runId: "r" },
        }),
      runIpc: () => Promise.resolve(null),
      finishRun: () =>
        Promise.resolve({ exitCode: 0, record: { outputCid: null } }),
      cancelRun: () =>
        Promise.resolve({ exitCode: 137, record: { outputCid: null } }),
    };

    let spawnCount = 0;
    (reg as unknown as Record<string, unknown>).startManagedAppFn = () => {
      spawnCount += 1;
      const myIdx = spawnCount;
      let resolveExit!: (exit: {
        code: number | null;
        signal: NodeJS.Signals | null;
        exitCode: number;
        cancelled: boolean;
        outputCid: string | null;
      }) => void;
      const exited = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        exitCode: number;
        cancelled: boolean;
        outputCid: string | null;
      }>((r) => {
        resolveExit = r;
        if (myIdx === 3) resolveS3Exit = r;
      });
      return {
        pid: 61000 + myIdx,
        ready: Promise.resolve({
          version: 1 as const,
          appCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          bundleCid:
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          interfaces: {
            mcp: {
              transport: "streamable-http" as const,
              url: `http://127.0.0.1:${String(6100 + myIdx)}/mcp`,
            },
          },
        }),
        processExited: exited.then(({ code, signal }) => ({ code, signal })),
        exited,
        requestShutdown: async (params: {
          requestId: string;
          graceMs: number;
        }) => {
          seenBudgets.push(params.graceMs);
          if (myIdx === 1) {
            queueMicrotask(() => {
              resolveExit({
                code: 0,
                signal: null,
                exitCode: 0,
                cancelled: false,
                outputCid: null,
              });
            });
            return {
              version: 1 as const,
              kind: "lifecycle.shutdown.response" as const,
              requestId: params.requestId,
              decision: "accepted" as const,
            };
          }
          if (myIdx === 2) {
            return {
              version: 1 as const,
              kind: "lifecycle.shutdown.response" as const,
              requestId: params.requestId,
              decision: "rejected" as const,
              code: "DRAFT_SAVE_FAILED",
              reason: "disk full",
            };
          }
          s3Requests.push(1);
          await new Promise<void>((r) => {
            releaseS3 = r;
          });
          queueMicrotask(() => {
            resolveS3Exit({
              code: 0,
              signal: null,
              exitCode: 0,
              cancelled: false,
              outputCid: null,
            });
          });
          return {
            version: 1 as const,
            kind: "lifecycle.shutdown.response" as const,
            requestId: params.requestId,
            decision: "accepted" as const,
          };
        },
        close: () => Promise.resolve(),
        kill: () => Promise.resolve(),
      };
    };

    const s1 = (
      await reg.openSession({
        target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        newSession: true,
      })
    ).session.sessionId;
    const s2 = (
      await reg.openSession({
        target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        newSession: true,
      })
    ).session.sessionId;
    const s3 = (
      await reg.openSession({
        target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        newSession: true,
      })
    ).session.sessionId;

    // Put S3 in-flight closing before daemon shutdown
    const s3CloseP = reg.requestGracefulShutdown(s3, { reason: "user_close" });
    await new Promise((r) => setTimeout(r, 15));
    setTimeout(() => {
      releaseS3();
    }, 30);

    // 1. Default graceful POST /v1/daemon/shutdown -> HTTP 409 DAEMON_SHUTDOWN_REJECTED!
    const res409 = await rawRequest({
      port: endpoint.port,
      method: "POST",
      path: "/v1/daemon/shutdown",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    await s3CloseP;
    expect(res409.status).toBe(409);
    const body409 = JSON.parse(res409.body) as {
      code: string;
      rejectedSessions: Array<{
        sessionId: string;
        appReason: string;
        appCode: string;
      }>;
    };
    expect(body409.code).toBe("DAEMON_SHUTDOWN_REJECTED");
    expect(body409.rejectedSessions).toEqual([
      expect.objectContaining({
        sessionId: s2,
        appReason: "disk full",
        appCode: "DRAFT_SAVE_FAILED",
      }),
    ]);
    // Daemon stayed alive (onShutdown NOT fired), S1 finished, S3 reused its closingPromise (only 1 request!), S2 stayed alive!
    expect(shutdownFired).toBe(0);
    expect(s3Requests).toHaveLength(1);
    expect(seenBudgets.every((ms) => ms <= 5_000)).toBe(true);
    expect(reg.snapshotSession(s1)?.status).toBe("finished");
    expect(reg.snapshotSession(s2)?.status).toBe("detached");

    // 2. Explicit { force: true } overrides rejection -> HTTP 200 and fires onShutdown!
    const resForce = await rawRequest({
      port: endpoint.port,
      method: "POST",
      path: "/v1/daemon/shutdown",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ force: true }),
    });
    expect(resForce.status).toBe(200);
    expect(shutdownFired).toBe(1);
  });

  it("TC-20: aligns POST /v1/sessions/:id/close 4-outcome HTTP status codes and CLI --save/--discard/--force validation", async () => {
    const { endpoint } = await mountDaemon();
    const { parse } = await import("../src/cli.js");

    // CLI option validation: --save / --discard rejected with VALIDATION_ERROR; daemon stop --force accepted
    expect(() => parse(["session", "close", "s1", "--save"])).toThrow(
      /no longer supported/,
    );
    expect(() => parse(["session", "close", "s1", "--discard"])).toThrow(
      /no longer supported/,
    );
    const parsedForce = parse(["daemon", "stop", "--force"]);
    expect(parsedForce.path).toBe("daemon stop");
    expect(parsedForce.options.force).toBe(true);

    const reg = service!.sessionRegistry;
    const s = await reg.registerCliSession({
      mode: "open",
      capabilities: ["shutdown-negotiation"],
    });
    const headers = {
      host: `127.0.0.1:${endpoint.port}`,
      authorization: `Bearer ${endpoint.token}`,
      "content-type": "application/json",
    };

    // save: true rejected with HTTP 400 VALIDATION_ERROR
    const saveTrueRes = await rawRequest({
      port: endpoint.port,
      method: "POST",
      path: `/v1/sessions/${s.sessionId}/close`,
      headers,
      body: JSON.stringify({ save: true }),
    });
    expect(saveTrueRes.status).toBe(400);
    expect(JSON.parse(saveTrueRes.body)).toMatchObject({
      code: "VALIDATION_ERROR",
    });

    const spy = vi.spyOn(reg, "requestGracefulShutdown");

    // 1. rejected -> HTTP 409 SESSION_CLOSE_REJECTED
    spy.mockResolvedValueOnce({
      sessionId: s.sessionId,
      status: "active",
      saved: false,
      outputCid: null,
      negotiation: {
        outcome: "rejected",
        decision: "rejected",
        appReason: "busy saving",
        appCode: "BUSY",
        timeoutPhase: null,
        usedLegacyFallback: false,
        exitCode: null,
        signal: null,
      },
    });
    const rRej = await rawRequest({
      port: endpoint.port,
      method: "POST",
      path: `/v1/sessions/${s.sessionId}/close`,
      headers,
      body: "{}",
    });
    expect(rRej.status).toBe(409);
    expect(JSON.parse(rRej.body)).toMatchObject({
      code: "SESSION_CLOSE_REJECTED",
    });

    // 2. timed_out -> HTTP 409 SESSION_CLOSE_TIMEOUT
    spy.mockResolvedValueOnce({
      sessionId: s.sessionId,
      status: "active",
      saved: false,
      outputCid: null,
      negotiation: {
        outcome: "timed_out",
        decision: "no_response",
        appReason: "no reply",
        appCode: "NEGOTIATION_TIMEOUT",
        timeoutPhase: "negotiation_response",
        usedLegacyFallback: false,
        exitCode: null,
        signal: null,
      },
    });
    const rTo = await rawRequest({
      port: endpoint.port,
      method: "POST",
      path: `/v1/sessions/${s.sessionId}/close`,
      headers,
      body: JSON.stringify({ save: false }),
    });
    expect(rTo.status).toBe(409);
    expect(JSON.parse(rTo.body)).toMatchObject({
      code: "SESSION_CLOSE_TIMEOUT",
    });

    // 3. exited_abnormally -> HTTP 409 SESSION_EXITED_ABNORMALLY
    spy.mockResolvedValueOnce({
      sessionId: s.sessionId,
      status: "crashed",
      saved: false,
      outputCid: null,
      negotiation: {
        outcome: "exited_abnormally",
        decision: "accepted",
        appReason: null,
        appCode: null,
        timeoutPhase: null,
        usedLegacyFallback: false,
        exitCode: 1,
        signal: null,
      },
    });
    const rAbn = await rawRequest({
      port: endpoint.port,
      method: "POST",
      path: `/v1/sessions/${s.sessionId}/close`,
      headers,
      body: "{}",
    });
    expect(rAbn.status).toBe(409);
    expect(JSON.parse(rAbn.body)).toMatchObject({
      code: "SESSION_EXITED_ABNORMALLY",
    });

    // 4. exited_gracefully -> HTTP 200
    spy.mockResolvedValueOnce({
      sessionId: s.sessionId,
      status: "finished",
      saved: true,
      outputCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      negotiation: {
        outcome: "exited_gracefully",
        decision: "accepted",
        appReason: "draft suspended",
        appCode: "DRAFT_SUSPENDED",
        timeoutPhase: null,
        usedLegacyFallback: false,
        exitCode: 0,
        signal: null,
      },
    });
    const rOk = await rawRequest({
      port: endpoint.port,
      method: "POST",
      path: `/v1/sessions/${s.sessionId}/close`,
      headers,
      body: "{}",
    });
    expect(rOk.status).toBe(200);
    expect(JSON.parse(rOk.body)).toMatchObject({
      status: "finished",
      negotiation: { outcome: "exited_gracefully", appCode: "DRAFT_SUSPENDED" },
    });
    spy.mockRestore();
  });

  it("TC-05: dynamically updates embed.maxPerParent via /v1/host/config without restarting Daemon", async () => {
    const { client } = await mountDaemon();
    const api = service!;
    const registry = api.sessionRegistry;

    // 1. Default config is 4
    const initial = await client.request<{
      key: string;
      value: unknown;
      source: string;
    }>("GET", "/v1/host/config?key=embed.maxPerParent");
    expect(initial).toEqual({
      key: "embed.maxPerParent",
      value: 4,
      source: "default",
    });

    // Prepare parent (console) and 6 child sessions on the same live Daemon
    const consoleAppCid = await makeAppBundle(store!, "void 0;");
    api.state.setConfig("console.cid", consoleAppCid);
    const childAppCid = await makeAppBundle(store!, "void 1;");

    const parentRun = await client.runs.prepare({
      origin: "exec",
      appCid: consoleAppCid,
      history: false,
      retain: false,
    });
    await registry.registerCliSession({
      runId: parentRun.runId,
      mode: "exec",
      appCid: consoleAppCid,
    });

    const childIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const childRun = await client.runs.prepare({
        origin: "exec",
        appCid: childAppCid,
        history: false,
        retain: false,
      });
      await registry.registerCliSession({
        runId: childRun.runId,
        mode: "exec",
        appCid: childAppCid,
      });
      childIds.push(childRun.runId);
    }

    const origRecord = registry.getEmbedSessionRecord.bind(registry);
    vi.spyOn(registry, "getEmbedSessionRecord").mockImplementation((id) => {
      const rec = origRecord(id);
      return rec && childIds.includes(id)
        ? { ...rec, views: [{ uri: "ui://child", name: "Child" }] }
        : rec;
    });
    vi.spyOn(registry, "ensureSessionReady").mockResolvedValue(undefined);
    vi.spyOn(registry, "fetchViewHtml").mockImplementation((sessionId) =>
      Promise.resolve({
        sessionId,
        viewUri: "ui://child",
        mimeType: "text/html",
        html: "<!DOCTYPE html><html><body>Child</body></html>",
        webUrl: null,
      }),
    );

    // 2. Set limit to 2 -> 2 succeed, 3rd fails with maxEmbedsPerParent === 2
    await client.request("PUT", "/v1/host/config/embed.maxPerParent", {
      value: 2,
    });
    await registry.embedManager.openEmbed(
      parentRun.runId,
      { kind: "session", sessionId: childIds[0]! },
      { kind: "privileged-console" },
    );
    await registry.embedManager.openEmbed(
      parentRun.runId,
      { kind: "session", sessionId: childIds[1]! },
      { kind: "privileged-console" },
    );
    await expect(
      registry.embedManager.openEmbed(
        parentRun.runId,
        { kind: "session", sessionId: childIds[2]! },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({
      code: "EMBED_QUOTA_EXCEEDED",
      details: {
        parentSessionId: parentRun.runId,
        maxEmbedsPerParent: 2,
        activeEmbeds: 2,
      },
    });

    // 3. Set limit to "unlimited" (persisted as 0) without restart -> open 3 more (total 5)
    const unlimitedRes = await client.request<{
      key: string;
      value: unknown;
      source: string;
    }>("PUT", "/v1/host/config/embed.maxPerParent", { value: "unlimited" });
    expect(unlimitedRes).toMatchObject({
      key: "embed.maxPerParent",
      value: 0,
      source: "user",
    });
    for (const childId of childIds.slice(2, 5)) {
      await registry.embedManager.openEmbed(
        parentRun.runId,
        { kind: "session", sessionId: childId },
        { kind: "privileged-console" },
      );
    }
    expect(origRecord(parentRun.runId)?.childEmbedIds.size).toBe(5);

    // 4. Lower limit to 1 without restart -> existing 5 stay mounted, 6th rejected with maxEmbedsPerParent === 1
    await client.request("PUT", "/v1/host/config/embed.maxPerParent", {
      value: 1,
    });
    expect(origRecord(parentRun.runId)?.childEmbedIds.size).toBe(5);
    await expect(
      registry.embedManager.openEmbed(
        parentRun.runId,
        { kind: "session", sessionId: childIds[5]! },
        { kind: "privileged-console" },
      ),
    ).rejects.toMatchObject({
      code: "EMBED_QUOTA_EXCEEDED",
      details: {
        parentSessionId: parentRun.runId,
        maxEmbedsPerParent: 1,
        activeEmbeds: 5,
      },
    });

    // 5. Reject invalid "-1" without overwriting existing value (1), then DELETE resets to default 4
    await expect(
      client.request("PUT", "/v1/host/config/embed.maxPerParent", {
        value: "-1",
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    const afterInvalid = await client.request<{
      key: string;
      value: unknown;
      source: string;
    }>("GET", "/v1/host/config?key=embed.maxPerParent");
    expect(afterInvalid).toEqual({
      key: "embed.maxPerParent",
      value: 1,
      source: "user",
    });

    await client.request("DELETE", "/v1/host/config/embed.maxPerParent");
    const afterReset = await client.request<{
      key: string;
      value: unknown;
      source: string;
    }>("GET", "/v1/host/config?key=embed.maxPerParent");
    expect(afterReset).toEqual({
      key: "embed.maxPerParent",
      value: 4,
      source: "default",
    });
  });

  it(
    "returns HTTP 413 PAYLOAD_TOO_LARGE for oversized fixed-length and chunked POSTs while accepting exact 16 MiB JSON (BUG-019)",
    { tags: ["release-e2e"], timeout: 30_000 },
    async () => {
      let shutdownCalls = 0;
      const { endpoint, client } = await mountDaemon({
        onShutdown: () => {
          shutdownCalls += 1;
        },
      });
      const registry = service!.sessionRegistry;

      const refusingAppCid = await makeAppBundle(
        store!,
        `
(async () => {
  globalThis.ipab.onShutdownRequest(() => ({
    accepted: false,
    code: "USER_BUSY",
    reason: "Busy editing, refusing graceful shutdown.",
  }));
  const ch = await globalThis.ipab.openChannel("ipab.mcp");
  ch.onMessage((msg) => {
    if (!msg || typeof msg !== "object" || !("id" in msg)) return;
    if (msg.method === "initialize") {
      void ch.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "refusing-fixture", version: "1.0.0" },
        },
      });
    } else if (msg.method === "tools/list") {
      void ch.send({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } });
    } else if (msg.method === "resources/list") {
      void ch.send({ jsonrpc: "2.0", id: msg.id, result: { resources: [] } });
    }
  });
})();
`,
      );

      const postLarge = (options: {
        chunks: readonly Buffer[];
        contentLength?: number;
        accept?: string;
      }) =>
        new Promise<{
          status: number;
          body: string;
          contentType: string;
        }>((accept, reject) => {
          let settled = false;
          const headers: Record<string, string | number> = {
            host: `127.0.0.1:${endpoint.port}`,
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
            ...(options.accept ? { accept: options.accept } : {}),
          };
          if (options.contentLength !== undefined) {
            headers["content-length"] = options.contentLength;
          } else {
            headers["transfer-encoding"] = "chunked";
          }
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: endpoint.port,
              path: "/v1/daemon/shutdown",
              method: "POST",
              headers,
            },
            (res) => {
              const out: Buffer[] = [];
              res.on("data", (chunk: Buffer) => out.push(chunk));
              res.on("end", () => {
                if (settled) return;
                settled = true;
                accept({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(out).toString("utf8"),
                  contentType: String(res.headers["content-type"] ?? ""),
                });
              });
            },
          );
          req.on("error", (err) => {
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
          for (const chunk of options.chunks) {
            if (!req.destroyed) req.write(chunk);
          }
          if (!req.destroyed) req.end();
        });

      const assertDaemonHealthy = async () => {
        const statusRes = await rawRequest({
          port: endpoint.port,
          path: "/v1/daemon/status",
          headers: {
            host: `127.0.0.1:${endpoint.port}`,
            authorization: `Bearer ${endpoint.token}`,
          },
        });
        expect(statusRes.status).toBe(200);
        expect(JSON.parse(statusRes.body)).toMatchObject({
          pid: endpoint.pid,
        });
        const inspected = await client.sessions.inspect(sessionId);
        expect(inspected.session.sessionId).toBe(sessionId);
        expect(["active", "detached"]).toContain(inspected.session.status);
        expect(inspected.session.endedAt ?? null).toBeNull();
      };

      const opened = await registry.execSession({ app: refusingAppCid });
      const sessionId = opened.session.sessionId;
      try {
        const limit = 16 * 1024 * 1024;
        const oversize = Buffer.alloc(limit + 1, 32);

        // 1. Fixed Content-Length > 16 MiB (JSON) -> HTTP 413
        const fixedRes = await postLarge({
          chunks: [oversize],
          contentLength: oversize.byteLength,
        });
        expect(fixedRes.status).toBe(413);
        expect(JSON.parse(fixedRes.body)).toEqual({
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds maximum allowed size.",
          exitCode: 2,
          phase: "daemon",
        });

        // 2. Chunked transfer encoding > 16 MiB (JSON) -> HTTP 413
        const chunkedRes = await postLarge({
          chunks: [
            Buffer.alloc(8 * 1024 * 1024, 32),
            Buffer.alloc(8 * 1024 * 1024 + 1, 32),
          ],
        });
        expect(chunkedRes.status).toBe(413);
        expect(JSON.parse(chunkedRes.body)).toEqual({
          code: "PAYLOAD_TOO_LARGE",
          message: "Request body exceeds maximum allowed size.",
          exitCode: 2,
          phase: "daemon",
        });
        expect(shutdownCalls).toBe(0);
        await assertDaemonHealthy();

        // 3. Oversized > 16 MiB with Accept: application/x-ndjson -> NDJSON error frame, NO shutdown!
        const ndjsonOversizeRes = await postLarge({
          chunks: [oversize],
          contentLength: oversize.byteLength,
          accept: "application/x-ndjson",
        });
        expect(ndjsonOversizeRes.status).toBe(200);
        expect(ndjsonOversizeRes.contentType).toContain("application/x-ndjson");
        expect(
          ndjsonOversizeRes.body
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>),
        ).toEqual([
          {
            type: "error",
            code: "PAYLOAD_TOO_LARGE",
            message: "Request body exceeds maximum allowed size.",
            exitCode: 2,
            phase: "daemon",
          },
        ]);
        expect(shutdownCalls).toBe(0);
        await assertDaemonHealthy();

        // 4. Exact 16 MiB padded valid JSON {} passes body limit and reaches rejecting App (JSON HTTP 409)
        const exactBody = Buffer.alloc(limit, 32);
        exactBody[0] = 0x7b; // '{'
        exactBody[limit - 1] = 0x7d; // '}'
        const exactRes = await postLarge({
          chunks: [exactBody],
          contentLength: exactBody.byteLength,
        });
        expect(exactRes.status).toBe(409);
        expect(JSON.parse(exactRes.body)).toMatchObject({
          code: "DAEMON_SHUTDOWN_REJECTED",
        });
        expect(shutdownCalls).toBe(0);
        await assertDaemonHealthy();

        // 5. Exact 16 MiB padded valid JSON {} with Accept: application/x-ndjson -> NDJSON DAEMON_SHUTDOWN_REJECTED, NO shutdown!
        const exactNdjsonRes = await postLarge({
          chunks: [exactBody],
          contentLength: exactBody.byteLength,
          accept: "application/x-ndjson",
        });
        expect(exactNdjsonRes.status).toBe(200);
        expect(exactNdjsonRes.contentType).toContain("application/x-ndjson");
        expect(
          exactNdjsonRes.body
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>),
        ).toEqual([
          expect.objectContaining({
            type: "error",
            code: "DAEMON_SHUTDOWN_REJECTED",
          }),
        ]);
        expect(shutdownCalls).toBe(0);
        await assertDaemonHealthy();

        // 6. Genuine NDJSON shutdown acceptance ({ force: true }) still triggers onShutdown
        const forceBody = Buffer.from(JSON.stringify({ force: true }), "utf8");
        const forceNdjsonRes = await postLarge({
          chunks: [forceBody],
          contentLength: forceBody.byteLength,
          accept: "application/x-ndjson",
        });
        expect(forceNdjsonRes.status).toBe(200);
        expect(forceNdjsonRes.contentType).toContain("application/x-ndjson");
        expect(
          forceNdjsonRes.body
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>),
        ).toEqual([{ type: "result", data: { ok: true } }]);
        await vi.waitFor(() => {
          expect(shutdownCalls).toBe(1);
        });
      } finally {
        await registry.killSession(sessionId).catch(() => {});
      }
    },
  );
});
import type { JsonRpcMessage } from "@ipab/app-protocol";

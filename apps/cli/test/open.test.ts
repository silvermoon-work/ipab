import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { IpfsStore } from "@ipab/ipfs-store";
import { encodeSchema, openBundle } from "@ipab/bundle";
import { encodeBundleCar, encodeSchemaCar } from "@ipab/bundle-builder";
import { CID } from "multiformats/cid";
import { State } from "../src/state.js";
import { appSchema, bytes } from "../src/space.js";
import * as authoring from "../src/authoring.js";
import * as cliDaemon from "../src/cli-daemon.js";
import * as swarm from "../src/swarm.js";
import { app as makeAppBundle, cli, content, schemaCar } from "./helpers.js";

describe("open local Bundle snapshots", { tags: ["mock"] }, () => {
  const defaultSwarm =
    "https://pointer.example/v1/1111111111111111/2222222222222222";
  const selectedSwarm =
    "https://pointer.example/v1/3333333333333333/4444444444444444";
  const definition = {
    contentType: "application/json",
    schema: {
      type: "object",
      required: ["title"],
      properties: { title: { type: "string" } },
    },
  };
  let work: string, source: string, state: State, store: IpfsStore;
  let testAppCid: string;
  const execution = () =>
    vi
      .spyOn(cliDaemon, "runPreparedApp")
      .mockImplementation(async (client, prepared, diagnostic) => {
        if (prepared.origin === "open" || prepared.localInput) {
          diagnostic("Starting App...");
        }
        const finished = await client.runs.finish(
          prepared.runId,
          { code: 0 },
          { ndjson: true, onDiagnostic: diagnostic },
        );
        return finished.exitCode;
      });
  async function sourceFiles() {
    const files = await readdir(source, { recursive: true });
    return Promise.all(
      files
        .sort()
        .map(async (path) => [
          path,
          await readFile(join(source, path), "utf8"),
        ]),
    );
  }
  beforeEach(async () => {
    await mkdir(resolve(".test-work"), { recursive: true });
    work = await mkdtemp(join(await realpath(tmpdir()), "ipab-open-mock-"));
    source = await mkdtemp(join(resolve(".test-work"), "local Bundle-"));
    await writeFile(
      join(source, ".bundle.yaml"),
      JSON.stringify({
        title: "Local note",
        entry: "data.json",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(source, ".bundle-type.yaml"),
      JSON.stringify(definition),
    );
    await writeFile(join(source, "data.json"), '{"title":"Local snapshot"}');
    await writeFile(join(source, ".bundle-ignore"), "ignored.txt\n");
    await writeFile(join(source, "ignored.txt"), "not included");
    await writeFile(join(source, "source.ts"), "not compilable TypeScript");
    store = new IpfsStore({ dataDir: join(work, "blocks") });
    const config = join(work, "store.json");
    await writeFile(config, JSON.stringify(store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
    state = new State(join(work, "state"));
    state.registerSwarm(defaultSwarm, "work");
    state.registerSwarm(selectedSwarm, "team");
    state.setConfig("swarm.default", defaultSwarm);
    state.setConfig("history.enabled", false);
    const encodedNote = await encodeSchema(definition);
    const encodedDefault = await encodeSchema({
      contentType: "application/json",
      schema: { type: "object" },
    });
    const supported = schemaCar(
      [encodedNote.cid, encodedDefault.cid],
      [
        { cid: encodedNote.cid, bytes: encodedNote.bytes },
        { cid: encodedDefault.cid, bytes: encodedDefault.bytes },
      ],
    );
    testAppCid = await makeAppBundle(
      store,
      "module.exports = () => {};",
      supported,
    );
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    state.close();
    await store.close();
    await rm(work, { recursive: true, force: true });
    await rm(source, { recursive: true, force: true });
  });

  it.each(["absolute", "relative", "current"] as const)(
    "snapshots a %s directory and dispatches only the CID through the selected exact-type registry",
    async (kind) => {
      const before = await sourceFiles();
      const schema = (await encodeSchema(definition)).cid.toString();
      const lookup = vi.spyOn(swarm, "swarmAssociation").mockResolvedValue({
        schemaCid: schema,
        appCid: testAppCid,
        argv: ["%"],
      });
      const references = vi.spyOn(swarm, "resolveReference");
      let root = "";
      const stageBlockSpy = vi.spyOn(IpfsStore.prototype, "stageBlock");
      const importBlocksSpy = vi.spyOn(IpfsStore.prototype, "importBlocks");
      let stageCallsBeforeFinish = -1;
      vi.spyOn(cliDaemon, "runPreparedApp").mockImplementation(
        async (client, prepared, diagnostic) => {
          diagnostic("Starting App...");
          stageCallsBeforeFinish = stageBlockSpy.mock.calls.length;
          expect(prepared).toMatchObject({
            origin: "open",
            appCid: testAppCid,
          });
          expect(prepared.argv).toHaveLength(1);
          expect(prepared.inputSchema).toBe(schema);
          root = prepared.argv[0]!;
          expect(state.holds().some((hold) => hold.roots.includes(root))).toBe(
            true,
          );
          await store.gc();
          const bundle = await openBundle(CID.parse(root), {
            resolveCid: (cid) => store.block.get(cid.toString()),
          });
          expect(bundle.schemaKey).toBe(schema);
          expect(
            new TextDecoder().decode(
              await bytes(await bundle.readFile("data.json"), 1024),
            ),
          ).toBe('{"title":"Local snapshot"}');
          await expect(bundle.readFile("ignored.txt")).rejects.toThrow();
          expect(
            new TextDecoder().decode(
              await bytes(await bundle.readFile("source.ts"), 1024),
            ),
          ).toBe("not compilable TypeScript");
          const finished = await client.runs.finish(
            prepared.runId,
            { code: 0 },
            { ndjson: true, onDiagnostic: diagnostic },
          );
          return finished.exitCode;
        },
      );
      const path =
        kind === "absolute"
          ? source
          : kind === "relative"
            ? relative(process.cwd(), source)
            : ".";
      const cwd =
        path === "." ? vi.spyOn(process, "cwd").mockReturnValue(source) : null;
      try {
        const result = await cli(state.directory, [
          "--swarm",
          "team",
          "open",
          "--raw",
          "--refresh",
          path,
        ]);
        expect(result.code, result.err).toBe(0);
        expect(result.out).toBe("");
        expect(result.err).toContain(
          "Validating and packing local Bundle directory...",
        );
        expect(result.err).toContain("Importing local Bundle snapshot...");
        expect(result.err).toContain("Starting App...");
      } finally {
        cwd?.mockRestore();
      }
      expect(stageCallsBeforeFinish).toBe(0);
      expect(importBlocksSpy).toHaveBeenCalledOnce();
      expect(references).not.toHaveBeenCalled();
      expect(lookup).toHaveBeenCalledOnce();
      expect(lookup).toHaveBeenLastCalledWith(
        expect.anything(),
        selectedSwarm,
        schema,
        "local-first",
      );
      expect(await sourceFiles()).toEqual(before);
      expect(state.holds()).toEqual([]);
      expect(state.pins()).toEqual([]);
      await store.gc();
      const reader = new IpfsStore(store.configuration);
      try {
        await expect(reader.block.get(root)).rejects.toThrow();
      } finally {
        await reader.close();
      }
    },
  );

  it("rejects files, missing paths and invalid Bundle directories explicitly without reference fallback or execution", async () => {
    const run = execution();
    const references = vi.spyOn(swarm, "resolveReference");
    const lookup = vi.spyOn(swarm, "swarmAssociation");
    const empty = join(work, "empty");
    await mkdir(empty);
    for (const [path, error] of [
      [join(source, "data.json"), "not a file"],
      [join(work, "missing"), "does not exist"],
      [empty, "Cannot load local Bundle directory"],
    ]) {
      const result = await cli(state.directory, ["open", path!]);
      expect(result.code).toBe(1);
      expect(result.out).toBe("");
      expect(result.err).toContain(error);
    }
    for (const [path, value] of [
      [".bundle-type.yaml", "not a type"],
      [".bundle-type.yaml", JSON.stringify(definition)],
      ["data.json", '{"title":42}'],
      [".bundle-ignore", "data.json\n"],
    ]) {
      await writeFile(join(source, path!), value!);
      if (value === JSON.stringify(definition)) continue;
      const result = await cli(state.directory, ["open", source]);
      expect(result.code).toBe(1);
      expect(result.err).toContain("Cannot load local Bundle directory");
      expect(result.err).toContain("valid Content or App Bundle");
      expect(state.holds()).toEqual([]);
    }
    expect(references).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("releases staged blocks on import failure and releases the snapshot on missing registration or App failure", async () => {
    const staging = vi
      .spyOn(IpfsStore.prototype, "importBlocks")
      .mockImplementation(async function (
        this: IpfsStore,
        session,
        blocks,
        _root,
        _owner,
        options,
      ) {
        await this.stageBlocks(session, blocks.slice(0, 1), options);
        throw new Error("snapshot import failed");
      });
    const run = execution();
    const lookup = vi
      .spyOn(swarm, "swarmAssociation")
      .mockResolvedValue(undefined);
    const failed = await cli(state.directory, ["open", source]);
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("snapshot import failed");
    expect(state.holds()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect((await store.gc()).removedBlocks).toBeGreaterThan(0);
    staging.mockRestore();
    const missing = await cli(state.directory, ["open", source]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("No App registered");
    lookup.mockResolvedValue({
      schemaCid: (await encodeSchema(definition)).cid.toString(),
      appCid: testAppCid,
      argv: ["%"],
    });
    run.mockImplementation(async (client, prepared) => {
      await client.runs.cancel(prepared.runId, {
        exitCode: 1,
        reason: "App execution failed",
      });
      throw new Error("App execution failed");
    });
    const appFailure = await cli(state.directory, ["open", source]);
    expect(appFailure.code).toBe(1);
    expect(appFailure.err).toContain("App execution failed");
    expect(state.holds()).toEqual([]);
    expect(state.pins()).toEqual([]);
  });

  it("keeps CID, builtin and IPAB URI resolution and exec arguments on the existing path", async () => {
    const input = await content(store);
    const references = vi
      .spyOn(swarm, "resolveReference")
      .mockImplementation((_ctx, ref) =>
        Promise.resolve({
          cid: ref === testAppCid ? testAppCid : input.root,
          targetCid: ref === testAppCid ? testAppCid : input.root,
        }),
      );
    vi.spyOn(swarm, "swarmAssociation").mockResolvedValue({
      schemaCid: input.schema,
      appCid: testAppCid,
      argv: ["%"],
    });
    const run = execution();
    for (const reference of [
      input.root,
      "builtin:app",
      "ipab://team/notes/example",
    ]) {
      const result = await cli(state.directory, ["open", reference]);
      expect(result.code, result.err).toBe(0);
      expect(references).toHaveBeenLastCalledWith(
        expect.anything(),
        reference,
        defaultSwarm,
        expect.any(Function),
        false,
        "local-first",
      );
      expect(run).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ origin: "open", argv: [input.root] }),
        expect.any(Function),
        // `ipab open` forwards the original reference for CLI session
        // registration and close-request routing.
        expect.objectContaining({ target: reference }),
      );
    }
    const result = await cli(state.directory, ["exec", testAppCid, "--help"]);
    expect(result.code, result.err).toBe(0);
    expect(references).toHaveBeenLastCalledWith(
      expect.anything(),
      testAppCid,
      defaultSwarm,
      expect.any(Function),
      false,
      "local-first",
    );
    expect(run).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ origin: "exec", argv: ["--help"] }),
      expect.any(Function),
      {},
    );
  });

  it("opens a local .car Bundle and rejects a schema-only .car explicitly", async () => {
    const schema = (await encodeSchema(definition)).cid.toString();
    const carPath = join(work, "bundle.car");
    await authoring.writeCar(
      await encodeBundleCar(
        await authoring.selectedTree(source, undefined, undefined, {}),
      ),
      carPath,
      false,
    );
    const schemaCarPath = join(work, "schema.car");
    await authoring.writeCar(
      await encodeSchemaCar(definition),
      schemaCarPath,
      false,
    );
    const lookup = vi.spyOn(swarm, "swarmAssociation").mockResolvedValue({
      schemaCid: schema,
      appCid: testAppCid,
      argv: ["%"],
    });
    const references = vi.spyOn(swarm, "resolveReference");
    let openedRoot = "";
    vi.spyOn(cliDaemon, "runPreparedApp").mockImplementation(
      async (client, prepared, diagnostic) => {
        diagnostic("Starting App...");
        openedRoot = prepared.argv[0]!;
        expect(prepared.inputSchema).toBe(schema);
        const bundle = await openBundle(CID.parse(openedRoot), {
          resolveCid: (cid) => store.block.get(cid.toString()),
        });
        expect(bundle.schemaKey).toBe(schema);
        const finished = await client.runs.finish(
          prepared.runId,
          { code: 0 },
          { ndjson: true, onDiagnostic: diagnostic },
        );
        return finished.exitCode;
      },
    );
    const opened = await cli(state.directory, ["open", carPath]);
    expect(opened.code, opened.err).toBe(0);
    expect(opened.out).toBe("");
    expect(opened.err).toContain("Validating local Bundle CAR...");
    expect(opened.err).toContain("Importing local Bundle snapshot...");
    expect(opened.err).toContain("Starting App...");
    expect(references).not.toHaveBeenCalled();
    expect(lookup).toHaveBeenCalledOnce();
    expect(openedRoot).not.toBe("");
    expect(state.holds()).toEqual([]);
    expect(state.pins()).toEqual([]);

    const rejected = await cli(state.directory, ["open", schemaCarPath]);
    expect(rejected.code).toBe(1);
    expect(rejected.err).toContain("Cannot load local Bundle CAR");
    expect(rejected.err).toContain("type schema");
    expect(state.holds()).toEqual([]);
  });

  it("executes a local App directory or .car while passing APP_ARGS verbatim and releasing temporary ownership", async () => {
    const appSource = join(work, "local-app");
    await mkdir(join(appSource, "resources"), { recursive: true });
    await writeFile(
      join(appSource, ".bundle.yaml"),
      JSON.stringify({
        title: "Local App",
        entry: "app.json",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(appSource, ".bundle-type.yaml"),
      JSON.stringify(appSchema),
    );
    await writeFile(
      join(appSource, "app.json"),
      JSON.stringify({
        name: "Local App",
        version: "0.0.0",
        description: "",
        entry: "resources/app.cjs",
      }),
    );
    await writeFile(
      join(appSource, "resources", "app.cjs"),
      "module.exports = () => {};\n",
    );
    const carPath = join(work, "app.car");
    await authoring.writeCar(
      await encodeBundleCar(
        await authoring.selectedTree(appSource, undefined, undefined, {}),
      ),
      carPath,
      false,
    );
    const references = vi.spyOn(swarm, "resolveReference");
    const executed: { appCid: string; argv: string[] }[] = [];
    vi.spyOn(cliDaemon, "runPreparedApp").mockImplementation(
      async (client, prepared, diagnostic) => {
        expect(prepared.origin).toBe("exec");
        expect(
          state.holds().some((hold) => hold.roots.includes(prepared.appCid)),
        ).toBe(true);
        const bundle = await openBundle(CID.parse(prepared.appCid), {
          resolveCid: (cid) => store.block.get(cid.toString()),
        });
        expect(bundle.manifest.title).toBe("Local App");
        executed.push({ appCid: prepared.appCid, argv: prepared.argv });
        const finished = await client.runs.finish(
          prepared.runId,
          { code: 0 },
          { ndjson: true, onDiagnostic: diagnostic },
        );
        return finished.exitCode;
      },
    );
    for (const target of [appSource, carPath]) {
      const result = await cli(state.directory, [
        "exec",
        target,
        "--help",
        "--flag",
      ]);
      expect(result.code, result.err).toBe(0);
      expect(state.holds()).toEqual([]);
      expect(state.pins()).toEqual([]);
    }
    expect(references).not.toHaveBeenCalled();
    expect(executed).toHaveLength(2);
    expect(executed[0]!.appCid).toBe(executed[1]!.appCid);
    expect(executed[0]!.argv).toEqual(["--help", "--flag"]);
    expect(executed[1]!.argv).toEqual(["--help", "--flag"]);
  });

  it("registers a local App .car or directory across multiple Swarms with one snapshot and no automatic pin", async () => {
    const schema = (await encodeSchema(definition)).cid.toString();
    const carPath = join(work, "app.car");
    await authoring.writeCar(
      await encodeBundleCar(
        await authoring.selectedTree(source, undefined, undefined, {}),
      ),
      carPath,
      false,
    );
    const snapshotSpy = vi.spyOn(authoring, "snapshotLocalBundle");
    const references = vi.spyOn(swarm, "resolveReference");
    const setAssociation = vi
      .spyOn(swarm, "setSwarmAssociation")
      .mockImplementation(async (context, _configUrl, association) => {
        expect(
          state.holds().some((hold) => hold.roots.includes(association.appCid)),
        ).toBe(true);
        await openBundle(CID.parse(association.appCid), {
          resolveCid: (cid) => context.store.block.get(cid.toString()),
        });
        return association;
      });
    for (const target of [source, carPath]) {
      snapshotSpy.mockClear();
      setAssociation.mockClear();
      const result = await cli(state.directory, [
        "register",
        "set",
        schema,
        target,
        "--swarm",
        "work",
        "--swarm",
        "team",
      ]);
      expect(result.code, result.err).toBe(0);
      expect(snapshotSpy).toHaveBeenCalledOnce();
      expect(setAssociation).toHaveBeenCalledTimes(2);
      expect(state.holds()).toEqual([]);
      expect(state.pins()).toEqual([]);
    }
    expect(references).not.toHaveBeenCalled();
  });

  it("imports a local Bundle directory into the Store without creating a CAR or pinning", async () => {
    const before = await sourceFiles();
    const imported = await cli(state.directory, [
      "--json",
      "bundle",
      "import",
      source,
    ]);
    expect(imported.code, imported.err).toBe(0);
    const payload = JSON.parse(imported.out) as authoring.ImportResult;
    expect(payload.kind).toBe("bundle-import");
    expect(payload.source).toBe(resolve(source));
    expect(payload.blocks).toBeGreaterThan(0);
    expect(payload.bytes).toBeGreaterThan(0);
    const bundle = await openBundle(CID.parse(payload.cid), {
      resolveCid: (cid) => store.block.get(cid.toString()),
    });
    expect(bundle.manifest.title).toBe("Local note");
    expect(await sourceFiles()).toEqual(before);
    expect(state.holds()).toEqual([]);
    expect(state.pins()).toEqual([]);
  });
});

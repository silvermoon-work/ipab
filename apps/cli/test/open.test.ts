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
import { CID } from "multiformats/cid";
import { State } from "../src/state.js";
import { appSchemaCid, bytes } from "../src/space.js";
import * as runtime from "../src/runtime.js";
import * as swarm from "../src/swarm.js";
import { cli, content, record } from "./helpers.js";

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
  const execution = () =>
    vi.spyOn(runtime, "execute").mockImplementation((_state, _store, input) =>
      Promise.resolve({
        exitCode: 0,
        record: record("mock-open", input.appCid, input),
      }),
    );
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
        appCid: appSchemaCid.toString(),
        argv: ["%"],
      });
      const references = vi.spyOn(swarm, "resolveReference");
      let root = "";
      vi.spyOn(runtime, "execute").mockImplementation(
        async (_state, inputStore, input, options) => {
          expect(input).toMatchObject({
            origin: "open",
            appCid: appSchemaCid.toString(),
          });
          expect(input.argv).toHaveLength(1);
          expect(options.inputSchema).toBe(schema);
          root = input.argv[0]!;
          expect(state.holds().some((hold) => hold.roots.includes(root))).toBe(
            true,
          );
          await store.gc();
          const bundle = await openBundle(CID.parse(root), {
            resolveCid: (cid) => inputStore.block.get(cid.toString()),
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
          return {
            exitCode: 0,
            record: record("mock-open", input.appCid, input),
          };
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
      } finally {
        cwd?.mockRestore();
      }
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
      [empty, "Cannot open local Bundle directory"],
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
      expect(result.err).toContain("Cannot open local Bundle directory");
      expect(result.err).toContain("valid Content Bundle");
      expect(state.holds()).toEqual([]);
    }
    expect(references).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("releases staged blocks on import failure and releases the snapshot on missing registration or App failure", async () => {
    const original = Object.getOwnPropertyDescriptor(
      IpfsStore.prototype,
      "stageBlock",
    )!.value as IpfsStore["stageBlock"];
    let staged = 0;
    const staging = vi
      .spyOn(IpfsStore.prototype, "stageBlock")
      .mockImplementation(async function (this: IpfsStore, ...args) {
        await original.apply(this, args);
        if (++staged === 2) throw new Error("snapshot import failed");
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
      appCid: appSchemaCid.toString(),
      argv: ["%"],
    });
    run.mockRejectedValue(new Error("App execution failed"));
    const appFailure = await cli(state.directory, ["open", source]);
    expect(appFailure.code).toBe(1);
    expect(appFailure.err).toContain("App execution failed");
    expect(state.holds()).toEqual([]);
    expect(state.pins()).toEqual([]);
  });

  it("keeps CID, builtin and IPAB URI resolution and exec arguments on the existing path", async () => {
    const input = await content(store);
    const references = vi.spyOn(swarm, "resolveReference").mockResolvedValue({
      cid: input.root,
      targetCid: input.root,
    });
    vi.spyOn(swarm, "swarmAssociation").mockResolvedValue({
      schemaCid: input.schema,
      appCid: appSchemaCid.toString(),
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
        expect.anything(),
        expect.objectContaining({ origin: "open", argv: [input.root] }),
        expect.anything(),
      );
    }
    const result = await cli(state.directory, ["exec", source, "--help"]);
    expect(result.code, result.err).toBe(0);
    expect(references).toHaveBeenLastCalledWith(
      expect.anything(),
      source,
      defaultSwarm,
      expect.any(Function),
      false,
      "local-first",
    );
    expect(run).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ origin: "exec", argv: ["--help"] }),
      expect.anything(),
    );
  });
});

import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IpfsStore } from "@ipab/ipfs-store";
import { processIO } from "../src/cli.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { DaemonService } from "../src/daemon-api.js";
import { saveHistory } from "../src/history.js";
import { saveHubSwarm, setDefaultHubSwarmAlias } from "../src/hub-store.js";
import { State, type RunRecord } from "../src/state.js";
import { setSwarmFsPath } from "../src/swarm-fs.js";
import { app, cli, importFiles } from "./helpers.js";

async function createWorkspace(): Promise<{
  root: string;
  stateDir: string;
  blocksDir: string;
  env: NodeJS.ProcessEnv;
  store: IpfsStore;
  state: State;
  cleanup: () => Promise<void>;
}> {
  const root = await mkdtemp(join(await realpath(tmpdir()), "ipab-exec-out-"));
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
  const store = new IpfsStore({ backend: "local", dataDir: blocksDir });
  const state = new State(stateDir);
  return {
    root,
    stateDir,
    blocksDir,
    env,
    store,
    state,
    cleanup: async () => {
      vi.unstubAllEnvs();
      state.close();
      await store.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function putRawBlock(
  store: IpfsStore,
  data: Uint8Array | string,
): Promise<string> {
  const bytes =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  const cid = CID.createV1(0x55, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return cid.toString();
}

async function putCborBlock(
  store: IpfsStore,
  value: unknown,
): Promise<{ cid: string; bytes: Uint8Array }> {
  const bytes = dagCbor.encode(value);
  const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
  await store.put(cid, bytes);
  return { cid: cid.toString(), bytes };
}

describe("Idea 202612100543e9be: exec output access, fs cat, direct ipfs://, and MCP symmetry", () => {
  let ws: Awaited<ReturnType<typeof createWorkspace>> | undefined;

  afterEach(async () => {
    await ws?.cleanup();
    ws = undefined;
  });

  it("TC-01: supports ipab:// URIs, plain paths, and rejects conflicting --swarm", async () => {
    ws = await createWorkspace();
    const fileCid = await putRawBlock(ws.store, "hello from local");
    await setSwarmFsPath(
      { store: ws.store, env: ws.env, stateDir: ws.stateDir, state: ws.state },
      LOCAL_SWARM_URL,
      "demo/hello.txt",
      fileCid,
      { replace: true },
    );
    const setOther = await cli(
      ws.stateDir,
      [
        "swarm",
        "set",
        "other",
        "https://other.example.com/v1/0123456789abcdef/fedcba9876543210",
      ],
      { env: ws.env },
    );
    expect(setOther.code, setOther.err).toBe(0);
    const useLocal = await cli(ws.stateDir, ["swarm", "use", "local"], {
      env: ws.env,
    });
    expect(useLocal.code, useLocal.err).toBe(0);

    const statUri = await cli(
      ws.stateDir,
      ["--json", "fs", "stat", "ipab://local/demo/hello.txt"],
      { env: ws.env },
    );
    expect(statUri.code, statUri.err).toBe(0);
    const statPlain = await cli(
      ws.stateDir,
      ["--json", "fs", "stat", "demo/hello.txt"],
      { env: ws.env },
    );
    expect(statPlain.code, statPlain.err).toBe(0);
    expect(JSON.parse(statUri.out)).toMatchObject({
      cid: fileCid,
      path: "demo/hello.txt",
      swarm: LOCAL_SWARM_URL,
    });

    const lsDemo = await cli(
      ws.stateDir,
      ["--json", "fs", "ls", "ipab://local/demo"],
      { env: ws.env },
    );
    expect(lsDemo.code, lsDemo.err).toBe(0);
    expect(
      (JSON.parse(lsDemo.out) as { entries: Array<{ name: string }> }).entries,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "hello.txt" })]),
    );

    const lsRoot = await cli(
      ws.stateDir,
      ["--json", "fs", "ls", "ipab://local/"],
      { env: ws.env },
    );
    expect(lsRoot.code, lsRoot.err).toBe(0);

    const catUri = await cli(
      ws.stateDir,
      ["fs", "cat", "ipab://local/demo/hello.txt"],
      { env: ws.env },
    );
    expect(catUri.code, catUri.err).toBe(0);
    expect(catUri.outBytes.toString("utf8")).toBe("hello from local");

    const sameSwarm = await cli(
      ws.stateDir,
      ["--swarm", "local", "fs", "stat", "ipab://local/demo/hello.txt"],
      { env: ws.env },
    );
    expect(sameSwarm.code, sameSwarm.err).toBe(0);

    const conflict = await cli(
      ws.stateDir,
      ["--swarm", "other", "fs", "stat", "ipab://local/demo/hello.txt"],
      { env: ws.env },
    );
    expect(conflict.code).toBe(2);
    expect(conflict.err).toContain("conflicts with --swarm");
  });

  it("TC-02: supports ipfs://<CID>[/<subpath>] direct read and hints on bare CID", async () => {
    ws = await createWorkspace();
    const dirCid = await importFiles(ws.store, {
      "sub/hello.txt": "direct content!",
    });
    const fileCid = await putRawBlock(ws.store, "standalone raw file");

    const statDir = await cli(
      ws.stateDir,
      ["--json", "fs", "stat", `ipfs://${dirCid}`],
      { env: ws.env },
    );
    expect(statDir.code, statDir.err).toBe(0);
    expect(JSON.parse(statDir.out)).toMatchObject({
      swarm: null,
      headCid: null,
      rootCid: dirCid,
      path: "",
      kind: "directory",
      virtual: false,
      readOnly: true,
      snapshotVersion: "cid",
    });

    const statSub = await cli(
      ws.stateDir,
      ["--json", "fs", "stat", `ipfs://${dirCid}/sub/hello.txt`],
      { env: ws.env },
    );
    expect(statSub.code, statSub.err).toBe(0);
    expect(JSON.parse(statSub.out)).toMatchObject({
      swarm: null,
      headCid: null,
      rootCid: dirCid,
      path: "sub/hello.txt",
      readOnly: true,
      snapshotVersion: "cid",
    });

    const lsDir = await cli(
      ws.stateDir,
      ["--json", "fs", "ls", `ipfs://${dirCid}`],
      { env: ws.env },
    );
    expect(lsDir.code, lsDir.err).toBe(0);
    expect(JSON.parse(lsDir.out)).toMatchObject({
      swarm: null,
      headCid: null,
      rootCid: dirCid,
      snapshotVersion: "cid",
      readOnly: true,
    });

    const lsSub = await cli(
      ws.stateDir,
      ["--json", "fs", "ls", `ipfs://${dirCid}/sub`],
      { env: ws.env },
    );
    expect(lsSub.code, lsSub.err).toBe(0);
    expect(
      (JSON.parse(lsSub.out) as { entries: Array<{ name: string }> }).entries,
    ).toEqual([expect.objectContaining({ name: "hello.txt" })]);

    const catFile = await cli(ws.stateDir, ["fs", "cat", `ipfs://${fileCid}`], {
      env: ws.env,
    });
    expect(catFile.code, catFile.err).toBe(0);
    expect(catFile.outBytes.toString("utf8")).toBe("standalone raw file");

    const catSub = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${dirCid}/sub/hello.txt`],
      { env: ws.env },
    );
    expect(catSub.code, catSub.err).toBe(0);
    expect(catSub.outBytes.toString("utf8")).toBe("direct content!");

    const invalidCid = await cli(
      ws.stateDir,
      ["fs", "stat", "ipfs://not-a-cid"],
      { env: ws.env },
    );
    expect(invalidCid.code).toBe(2);

    const missingSub = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${dirCid}/missing.txt`],
      { env: ws.env },
    );
    expect(missingSub.code).toBe(1);

    const bareCid = await cli(ws.stateDir, ["fs", "stat", fileCid], {
      env: ws.env,
    });
    expect(bareCid.code).toBe(1);
    expect(bareCid.err).toContain(`ipfs://${fileCid}`);
  });

  it("TC-03: fs cat reads text/raw blocks, supports --offset/--limit, and rejects --json", async () => {
    ws = await createWorkspace();
    const dirCid = await importFiles(ws.store, {
      "hex.txt": "0123456789abcdef",
    });
    const rawCid = await putRawBlock(ws.store, "raw-block-bytes");

    const fullFile = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${dirCid}/hex.txt`],
      { env: ws.env },
    );
    expect(fullFile.code, fullFile.err).toBe(0);
    expect(fullFile.outBytes.toString("utf8")).toBe("0123456789abcdef");

    const fullRaw = await cli(ws.stateDir, ["fs", "cat", `ipfs://${rawCid}`], {
      env: ws.env,
    });
    expect(fullRaw.code, fullRaw.err).toBe(0);
    expect(fullRaw.outBytes.toString("utf8")).toBe("raw-block-bytes");

    const sliced = await cli(
      ws.stateDir,
      [
        "fs",
        "cat",
        `ipfs://${dirCid}/hex.txt`,
        "--offset",
        "4",
        "--limit",
        "6",
      ],
      { env: ws.env },
    );
    expect(sliced.code, sliced.err).toBe(0);
    expect(sliced.outBytes.toString("utf8")).toBe("456789");

    const pastEof = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${dirCid}/hex.txt`, "--offset", "100"],
      { env: ws.env },
    );
    expect(pastEof.code, pastEof.err).toBe(0);
    expect(pastEof.outBytes.byteLength).toBe(0);

    const jsonRejected = await cli(
      ws.stateDir,
      ["--json", "fs", "cat", `ipfs://${rawCid}`],
      { env: ws.env },
    );
    expect(jsonRejected.code).toBe(2);
    expect(jsonRejected.err).toContain("--json is not supported for fs cat");

    const negOffset = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${rawCid}`, "--offset", "-1"],
      { env: ws.env },
    );
    expect(negOffset.code).toBe(2);

    const zeroLimit = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${rawCid}`, "--limit", "0"],
      { env: ws.env },
    );
    expect(zeroLimit.code).toBe(2);
  });

  it("TC-04: fs cat protects TTY from binary output and handles directory / dag-cbor blocks", async () => {
    ws = await createWorkspace();
    const binaryBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const binCid = await putRawBlock(ws.store, binaryBytes);
    const dirCid = await importFiles(ws.store, { "a.txt": "hello" });
    const cbor = await putCborBlock(ws.store, { hello: "world", n: 42 });

    // TTY binary refusal -> 0 bytes written, exit 1
    const ttyRefused = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${binCid}`],
      { env: ws.env, stdoutIsTty: true },
    );
    expect(ttyRefused.code).toBe(1);
    expect(ttyRefused.outBytes.byteLength).toBe(0);
    expect(ttyRefused.err).toContain("Refusing to write binary content");

    // TTY with --raw -> full binary bytes, exit 0
    const ttyRaw = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${binCid}`, "--raw"],
      { env: ws.env, stdoutIsTty: true },
    );
    expect(ttyRaw.code, ttyRaw.err).toBe(0);
    expect(Uint8Array.from(ttyRaw.outBytes)).toEqual(binaryBytes);

    // Pipe (non-TTY) -> full binary bytes untouched, exit 0
    const piped = await cli(ws.stateDir, ["fs", "cat", `ipfs://${binCid}`], {
      env: ws.env,
      stdoutIsTty: false,
    });
    expect(piped.code, piped.err).toBe(0);
    expect(Uint8Array.from(piped.outBytes)).toEqual(binaryBytes);

    // Directory -> exit 1 with ipab fs ls hint
    const dirResult = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${dirCid}`],
      { env: ws.env },
    );
    expect(dirResult.code).toBe(1);
    expect(dirResult.err).toContain("ipab fs ls");

    // dag-cbor without --raw -> exit 1
    const cborRefused = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${cbor.cid}`],
      { env: ws.env },
    );
    expect(cborRefused.code).toBe(1);
    expect(cborRefused.err).toContain("--raw");

    // dag-cbor with --raw -> raw CBOR bytes, exit 0
    const cborRaw = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${cbor.cid}`, "--raw"],
      { env: ws.env },
    );
    expect(cborRaw.code, cborRaw.err).toBe(0);
    expect(Uint8Array.from(cborRaw.outBytes)).toEqual(cbor.bytes);
  });

  it("TC-05: exec mounts output by local start date, uses SQLite weak reference, and is concurrency-safe", async () => {
    ws = await createWorkspace();
    const appCid = await app(
      ws.store,
      `(async()=>{
        const label = process.argv[2] || "single";
        await ipab.output.writeFile("result.txt", new ReadableStream({
          start(c){ c.enqueue(Buffer.from("output:" + label)); c.close(); }
        }));
      })();`,
    );

    const single = await cli(ws.stateDir, ["exec", appCid, "hello"], {
      env: ws.env,
    });
    expect(single.code, single.err).toBe(0);

    const run = ws.state.runs()[0]!;
    expect(run).toBeDefined();
    expect(run.outputCid).toBeTruthy();
    const localDate = new Date(run.startedAt);
    const date = `${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, "0")}-${String(localDate.getDate()).padStart(2, "0")}`;
    const outputPath = `runs/${date}/${run.id}/output`;
    expect(run.outputPath).toBe(outputPath);
    expect(run.retention).toEqual({ owned: false, state: "none" });
    expect(
      ws.state.holds().filter((h) => h.owner.includes(`:history:${run.id}`)),
    ).toHaveLength(0);

    expect(single.err).toContain(`Execution: ${run.id}`);
    expect(single.err).toContain(`Output: ${run.outputCid}`);
    expect(single.err).toContain(`Mounted: ipab://local/${outputPath}`);

    // history list & show surface Mount / outputPath
    const listJson = await cli(ws.stateDir, ["--json", "history", "list"], {
      env: ws.env,
    });
    expect(listJson.code, listJson.err).toBe(0);
    expect(JSON.parse(listJson.out)).toMatchObject({
      items: [
        expect.objectContaining({
          id: run.id,
          outputPath,
        }),
      ],
    });

    const showHuman = await cli(ws.stateDir, ["history", "show", run.id], {
      env: ws.env,
    });
    expect(showHuman.code, showHuman.err).toBe(0);
    expect(showHuman.out).toContain(`Mount: ipab://local/${outputPath}`);

    // Direct fs ls / stat / cat on mounted path
    const catOut = await cli(
      ws.stateDir,
      ["fs", "cat", `${outputPath}/result.txt`],
      { env: ws.env },
    );
    expect(catOut.code, catOut.err).toBe(0);
    expect(catOut.outBytes.toString("utf8")).toBe("output:hello");

    // 5 concurrent execs all mount cleanly without losing outputs
    const { stateDir, env } = ws;
    const concurrent = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        cli(stateDir, ["exec", appCid, `batch-${n}`], { env }),
      ),
    );
    for (const res of concurrent) {
      expect(res.code, res.err).toBe(0);
    }
    const allRuns = ws.state.runs();
    expect(allRuns).toHaveLength(6);
    for (const r of allRuns) {
      expect(r.outputPath).toMatch(
        new RegExp(`^runs/\\d{4}-\\d{2}-\\d{2}/${r.id}/output$`),
      );
      const check = await cli(ws.stateDir, ["fs", "stat", r.outputPath!], {
        env: ws.env,
      });
      expect(check.code, check.err).toBe(0);
    }
  }, 60000);

  it.each(["runs/run-4/output", "runs/2026-12-10/run-4/output"])(
    "TC-06: history remove preserves mounts by default and safely deletes recorded path %s with --delete-output",
    async (datedPath) => {
      ws = await createWorkspace();
      const out1 = await putRawBlock(ws.store, "out-1");
      const out2 = await putRawBlock(ws.store, "out-2");
      const out3 = await putRawBlock(ws.store, "out-3");
      const out4 = await putRawBlock(ws.store, "out-4");
      const customCid = await putRawBlock(ws.store, "user-overwritten");
      const legacyOut = await putRawBlock(ws.store, "legacy-out");
      const appCid = await putRawBlock(ws.store, "fake-app");

      const ctx = {
        store: ws.store,
        env: ws.env,
        stateDir: ws.stateDir,
        state: ws.state,
      };
      const makeRun = (
        id: string,
        outputCid: string,
        outputPath: string | null,
      ): RunRecord => ({
        id,
        origin: "exec",
        appCid,
        argv: [],
        startedAt: "2026-12-10T00:00:00.000Z",
        endedAt: "2026-12-10T00:00:01.000Z",
        status: "succeeded",
        outputCid,
        outputPath,
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      });

      // Mount R1, R3 (modified), R4; leave R2 unmounted (missing)
      await setSwarmFsPath(ctx, LOCAL_SWARM_URL, "runs/run-1/output", out1, {
        replace: true,
      });
      await setSwarmFsPath(
        ctx,
        LOCAL_SWARM_URL,
        "runs/run-3/output",
        customCid,
        {
          replace: true,
        },
      );
      await setSwarmFsPath(ctx, LOCAL_SWARM_URL, datedPath, out4, {
        replace: true,
      });

      ws.state.saveRun(makeRun("run-1", out1, "runs/run-1/output"));
      ws.state.saveRun(makeRun("run-2", out2, "runs/run-2/output"));
      ws.state.saveRun(makeRun("run-3", out3, "runs/run-3/output"));
      ws.state.saveRun(makeRun("run-4", out4, datedPath));

      // Legacy record with history:<id> hold
      const legacyRecord = makeRun("run-legacy", legacyOut, null);
      await saveHistory(ws.state, ws.store, legacyRecord, true);
      expect(ws.state.run("run-legacy").retention.owned).toBe(true);

      // Step 1: default history remove keeps local mount intact
      const rmDefault = await cli(
        ws.stateDir,
        ["--json", "history", "remove", "run-1", "--yes"],
        { env: ws.env },
      );
      expect(rmDefault.code, rmDefault.err).toBe(0);
      expect(JSON.parse(rmDefault.out)).toMatchObject({
        removed: ["run-1"],
        unmountedPaths: [],
        skippedMountPaths: [],
      });
      const stillMounted = await cli(
        ws.stateDir,
        ["fs", "cat", "runs/run-1/output"],
        { env: ws.env },
      );
      expect(stillMounted.code, stillMounted.err).toBe(0);
      expect(stillMounted.outBytes.toString("utf8")).toBe("out-1");

      // Step 2: --delete-output unmounts R4, skips R2 (missing) and R3 (modified)
      const rmDelete = await cli(
        ws.stateDir,
        [
          "--json",
          "history",
          "remove",
          "run-4",
          "run-2",
          "run-3",
          "--delete-output",
          "--yes",
        ],
        { env: ws.env },
      );
      expect(rmDelete.code, rmDelete.err).toBe(0);
      expect(JSON.parse(rmDelete.out)).toMatchObject({
        removed: ["run-4", "run-2", "run-3"],
        unmountedPaths: [datedPath],
        skippedMountPaths: [
          { path: "runs/run-2/output", reason: "missing" },
          { path: "runs/run-3/output", reason: "modified" },
        ],
      });
      expect(rmDelete.err).toContain("modified");

      // R4 is gone from local Swarm
      const r4Gone = await cli(ws.stateDir, ["fs", "stat", datedPath], {
        env: ws.env,
      });
      expect(r4Gone.code).toBe(1);

      // R3 still points to user's customCid
      const r3Intact = await cli(
        ws.stateDir,
        ["fs", "cat", "runs/run-3/output"],
        { env: ws.env },
      );
      expect(r3Intact.code, r3Intact.err).toBe(0);
      expect(r3Intact.outBytes.toString("utf8")).toBe("user-overwritten");

      // Step 3: legacy record releases its old history hold
      const rmLegacy = await cli(
        ws.stateDir,
        ["--json", "history", "remove", "run-legacy", "--yes"],
        { env: ws.env },
      );
      expect(rmLegacy.code, rmLegacy.err).toBe(0);
      expect(
        ws.state.holds().filter((h) => h.owner.includes("history:run-legacy")),
      ).toHaveLength(0);
    },
  );

  it("TC-07: Daemon MCP fs_cat, fs_ls, fs_stat, and fs_history symmetry", async () => {
    ws = await createWorkspace();
    const dirCid = await importFiles(ws.store, {
      "hello.txt": "0123456789abcdef",
      "nested/deep.txt": "deep-value",
    });
    const binBytes = Uint8Array.from([0x00, 0x01, 0x02, 0xff]);
    const binCid = await putRawBlock(ws.store, binBytes);
    const fileCid = await putRawBlock(ws.store, "plain-file");

    const ctx = {
      store: ws.store,
      env: ws.env,
      stateDir: ws.stateDir,
      state: ws.state,
    };
    await setSwarmFsPath(ctx, LOCAL_SWARM_URL, "runs/r-mcp/output", dirCid, {
      replace: true,
    });
    ws.state.saveRun({
      id: "r-mcp",
      origin: "exec",
      appCid: fileCid,
      argv: [],
      startedAt: "2026-12-10T00:00:00.000Z",
      endedAt: "2026-12-10T00:00:01.000Z",
      status: "succeeded",
      outputCid: dirCid,
      outputPath: "runs/r-mcp/output",
      appExitCode: 0,
      error: null,
      retention: { owned: false, state: "none" },
    });

    const service = await DaemonService.create({
      stateDir: ws.stateDir,
      env: ws.env,
      store: ws.store,
      state: ws.state,
    });
    try {
      const mcp = service.createMcpBackend();

      // fs_cat via ipab://, ipfs:// file, ipfs:// dir/subpath, maxBytes truncation, binary base64
      const catIpab = await mcp.fsCat({
        target: "ipab://local/runs/r-mcp/output/hello.txt",
      });
      expect(catIpab).toMatchObject({
        encoding: "utf8",
        content: "0123456789abcdef",
        truncated: false,
        bytesRead: 16,
      });

      const catTrunc = await mcp.fsCat({
        target: `ipfs://${dirCid}/hello.txt`,
        offset: 2,
        maxBytes: 5,
      });
      expect(catTrunc).toMatchObject({
        encoding: "utf8",
        content: "23456",
        offset: 2,
        bytesRead: 5,
        truncated: true,
      });

      const catBin = await mcp.fsCat({ target: `ipfs://${binCid}` });
      expect(catBin).toMatchObject({
        encoding: "base64",
        content: Buffer.from(binBytes).toString("base64"),
        truncated: false,
      });

      // fs_ls via ipfs:// with recursive: true
      const lsRes = await mcp.fsLs({
        target: `ipfs://${dirCid}`,
        recursive: true,
      });
      expect(lsRes.swarm).toBeNull();
      expect(lsRes.rootCid).toBe(dirCid);
      expect(lsRes.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "hello.txt" }),
          expect.objectContaining({ path: "nested/deep.txt" }),
        ]),
      );

      // fs_stat on non-Bundle file (ipfs:// and bare CID) and ordinary directory
      const statIpfs = await mcp.fsStat({ target: `ipfs://${fileCid}` });
      expect(statIpfs).toMatchObject({
        exists: true,
        kind: "raw",
        cid: fileCid,
        schemaCid: null,
      });

      const statBare = await mcp.fsStat({ target: fileCid });
      expect(statBare).toMatchObject({
        exists: true,
        kind: "raw",
        cid: fileCid,
        schemaCid: null,
      });

      const statDir = await mcp.fsStat({ target: `ipfs://${dirCid}` });
      expect(statDir).toMatchObject({
        exists: true,
        kind: "directory",
        cid: dirCid,
        isBundle: false,
        schemaCid: null,
      });

      // fs_ls / fs_stat / fs_cat with plain path and ipab:/// without explicit swarm
      const lsPlain = await mcp.fsLs({ target: "runs/r-mcp/output" });
      expect(lsPlain.swarm).toBe(LOCAL_SWARM_URL);
      expect(lsPlain.entries).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "hello.txt" }),
        ]),
      );

      const lsTripleSlash = await mcp.fsLs({
        target: "ipab:///runs/r-mcp/output",
      });
      expect(lsTripleSlash.swarm).toBe(LOCAL_SWARM_URL);

      const statPlain = await mcp.fsStat({
        target: "runs/r-mcp/output/hello.txt",
      });
      expect(statPlain).toMatchObject({ exists: true, swarm: LOCAL_SWARM_URL });

      const statTripleSlash = await mcp.fsStat({
        target: "ipab:///runs/r-mcp/output/hello.txt",
      });
      expect(statTripleSlash).toMatchObject({
        exists: true,
        swarm: LOCAL_SWARM_URL,
      });

      const catPlain = await mcp.fsCat({
        target: "runs/r-mcp/output/hello.txt",
      });
      expect(catPlain).toMatchObject({
        encoding: "utf8",
        content: "0123456789abcdef",
        swarm: LOCAL_SWARM_URL,
      });

      const catTripleSlash = await mcp.fsCat({
        target: "ipab:///runs/r-mcp/output/hello.txt",
      });
      expect(catTripleSlash).toMatchObject({
        encoding: "utf8",
        content: "0123456789abcdef",
        swarm: LOCAL_SWARM_URL,
      });

      // fs_history includes outputPath
      const hist = await mcp.fsHistory({ limit: 10 });
      expect(hist.runs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            runId: "r-mcp",
            outputCid: dirCid,
            outputPath: "ipab://local/runs/r-mcp/output",
          }),
        ]),
      );
    } finally {
      await service.close();
    }
  });

  it("handles backpressure disconnect abort and mid-stream error destruction in /v1/swarms/fs/cat", async () => {
    ws = await createWorkspace();
    const fileCid = await putRawBlock(ws.store, "hello streaming world");
    const service = await DaemonService.create({
      stateDir: ws.stateDir,
      env: ws.env,
      store: ws.store,
      state: ws.state,
    });
    try {
      const makeReq = (payload: Record<string, unknown>): IncomingMessage => {
        const bodyBytes = Buffer.from(JSON.stringify(payload), "utf8");
        const req = Object.assign(new EventEmitter(), {
          method: "POST",
          url: "/v1/swarms/fs/cat",
          headers: {
            "content-type": "application/json",
            accept: "application/octet-stream",
          },
          [Symbol.asyncIterator]: async function* () {
            await Promise.resolve();
            yield bodyBytes;
          },
        });
        return req as unknown as IncomingMessage;
      };

      // 1. Backpressured write + client disconnect must abort drain wait without hanging.
      const res1: EventEmitter & {
        headersSent: boolean;
        writableEnded: boolean;
        ended: boolean;
        destroyedWith: unknown;
        writeHead: () => unknown;
        write: () => boolean;
        end: () => unknown;
        destroy: (err?: Error) => unknown;
      } = Object.assign(new EventEmitter(), {
        headersSent: false,
        writableEnded: false,
        ended: false,
        destroyedWith: undefined,
        writeHead() {
          res1.headersSent = true;
          return res1;
        },
        write() {
          // Simulate backpressure, then client disconnect before drain ever fires.
          queueMicrotask(() => {
            res1.emit("close");
          });
          return false;
        },
        end() {
          res1.writableEnded = true;
          res1.ended = true;
          return res1;
        },
        destroy(err?: Error) {
          res1.destroyedWith = err ?? true;
          res1.writableEnded = true;
          return res1;
        },
      });
      const handled1 = await service.handleRequest(
        makeReq({ target: `ipfs://${fileCid}` }),
        res1 as unknown as ServerResponse,
      );
      expect(handled1).toBe(true);
      expect(res1.ended).toBe(false);

      // 2. Mid-stream error after headersSent must destroy response instead of sending clean EOF.
      const streamErr = new Error("simulated mid-stream block failure");
      const res2: EventEmitter & {
        headersSent: boolean;
        writableEnded: boolean;
        ended: boolean;
        destroyedWith: unknown;
        writeHead: () => unknown;
        write: () => boolean;
        end: () => unknown;
        destroy: (err?: Error) => unknown;
      } = Object.assign(new EventEmitter(), {
        headersSent: false,
        writableEnded: false,
        ended: false,
        destroyedWith: undefined,
        writeHead() {
          res2.headersSent = true;
          return res2;
        },
        write() {
          throw streamErr;
        },
        end() {
          res2.writableEnded = true;
          res2.ended = true;
          return res2;
        },
        destroy(err?: Error) {
          res2.destroyedWith = err ?? true;
          res2.writableEnded = true;
          return res2;
        },
      });
      const handled2 = await service.handleRequest(
        makeReq({ target: `ipfs://${fileCid}` }),
        res2 as unknown as ServerResponse,
      );
      expect(handled2).toBe(true);
      expect(res2.headersSent).toBe(true);
      expect(res2.ended).toBe(false);
      expect(res2.destroyedWith).toBe(streamErr);
    } finally {
      await service.close();
    }
  });

  it("covers ipfs:// direct read edge cases (missing CID, missing subpath, non-directory ls, recursive ls, bare CID hints)", async () => {
    ws = await createWorkspace();
    const fileCid = await putRawBlock(ws.store, "plain-file");
    const cbor = await putCborBlock(ws.store, { hello: "cbor" });
    const dirCid = await importFiles(ws.store, {
      "top.txt": "top",
      "sub/a.txt": "a",
      "sub/deep/b.txt": "b",
    });
    const missingCid = CID.createV1(
      0x55,
      await sha256.digest(new TextEncoder().encode("never-stored")),
    ).toString();

    // Missing root CID on stat / ls / cat
    const statMissing = await cli(
      ws.stateDir,
      ["fs", "stat", `ipfs://${missingCid}`],
      { env: ws.env },
    );
    expect(statMissing.code).toBe(1);
    expect(statMissing.err).toMatch(/not found/i);

    const lsMissing = await cli(
      ws.stateDir,
      ["fs", "ls", `ipfs://${missingCid}`],
      { env: ws.env },
    );
    expect(lsMissing.code).toBe(1);

    // Missing subpath under existing directory CID
    const statMissingSub = await cli(
      ws.stateDir,
      ["fs", "stat", `ipfs://${dirCid}/no/such/file.txt`],
      { env: ws.env },
    );
    expect(statMissingSub.code).toBe(1);
    expect(statMissingSub.err).toMatch(/not found/i);

    // Non-directory fs ls on raw block and cbor block
    const lsRaw = await cli(ws.stateDir, ["fs", "ls", `ipfs://${fileCid}`], {
      env: ws.env,
    });
    expect(lsRaw.code).toBe(1);
    expect(lsRaw.err).toMatch(/not a directory/i);

    const lsCbor = await cli(ws.stateDir, ["fs", "ls", `ipfs://${cbor.cid}`], {
      env: ws.env,
    });
    expect(lsCbor.code).toBe(1);
    expect(lsCbor.err).toMatch(/not a directory/i);

    // Direct ipfs:// ls on subpath (non-recursive and recursive)
    const lsSub = await cli(
      ws.stateDir,
      ["--json", "fs", "ls", `ipfs://${dirCid}/sub`],
      { env: ws.env },
    );
    expect(lsSub.code, lsSub.err).toBe(0);
    expect(JSON.parse(lsSub.out)).toMatchObject({
      rootCid: dirCid,
      path: "sub",
      recursive: false,
      snapshotVersion: "cid",
    });

    const lsRec = await cli(
      ws.stateDir,
      ["--json", "fs", "ls", `ipfs://${dirCid}/sub`, "--recursive"],
      { env: ws.env },
    );
    expect(lsRec.code, lsRec.err).toBe(0);
    const recParsed = JSON.parse(lsRec.out) as {
      recursive: boolean;
      entries: Array<{ path: string }>;
    };
    expect(recParsed.recursive).toBe(true);
    expect(recParsed.entries.map((e) => e.path)).toEqual(
      expect.arrayContaining(["sub/a.txt", "sub/deep", "sub/deep/b.txt"]),
    );

    // Bare CID hint on fs ls and fs stat
    const bareStat = await cli(ws.stateDir, ["fs", "stat", fileCid], {
      env: ws.env,
    });
    expect(bareStat.code).toBe(1);
    expect(bareStat.err).toContain(`ipfs://${fileCid}`);

    const bareLs = await cli(ws.stateDir, ["fs", "ls", `${dirCid}/sub`], {
      env: ws.env,
    });
    expect(bareLs.code).toBe(1);
    expect(bareLs.err).toContain(`ipfs://${dirCid}/sub`);

    // fs cat --json rejected with exit code 2
    const catJson = await cli(
      ws.stateDir,
      ["--json", "fs", "cat", `ipfs://${fileCid}`],
      { env: ws.env },
    );
    expect(catJson.code).toBe(2);

    // fs cat invalid --offset / --limit / conflicting --refresh + --no-refresh
    const badOffset = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${fileCid}`, "--offset", "-1"],
      { env: ws.env },
    );
    expect(badOffset.code).toBe(2);

    const badLimit = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${fileCid}`, "--limit", "0"],
      { env: ws.env },
    );
    expect(badLimit.code).toBe(2);

    const badRefresh = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${fileCid}`, "--refresh", "--no-refresh"],
      { env: ws.env },
    );
    expect(badRefresh.code).toBe(2);

    // TTY binary sniff protection for short/long text and short/long binary
    const shortBinCid = await putRawBlock(
      ws.store,
      new Uint8Array([0x00, 0x01, 0x02, 0x03]),
    );
    const longText = "A".repeat(12_000);
    const longTextCid = await putRawBlock(ws.store, longText);
    const longBin = new Uint8Array(12_000);
    longBin[100] = 0x00;
    longBin.fill(0x41, 0, 100);
    const longBinCid = await putRawBlock(ws.store, longBin);

    const ttyShortText = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${fileCid}`],
      { env: ws.env, stdoutIsTty: true },
    );
    expect(ttyShortText.code).toBe(0);
    expect(ttyShortText.outBytes.toString("utf8")).toBe("plain-file");

    const ttyShortBin = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${shortBinCid}`],
      { env: ws.env, stdoutIsTty: true },
    );
    expect(ttyShortBin.code).toBe(1);
    expect(ttyShortBin.err).toMatch(/binary/i);

    const ttyShortBinRaw = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${shortBinCid}`, "--raw"],
      { env: ws.env, stdoutIsTty: true },
    );
    expect(ttyShortBinRaw.code).toBe(0);
    expect(ttyShortBinRaw.outBytes).toEqual(
      Buffer.from([0x00, 0x01, 0x02, 0x03]),
    );

    const ttyLongText = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${longTextCid}`],
      { env: ws.env, stdoutIsTty: true },
    );
    expect(ttyLongText.code).toBe(0);
    expect(ttyLongText.outBytes.byteLength).toBe(12_000);

    const ttyLongBin = await cli(
      ws.stateDir,
      ["fs", "cat", `ipfs://${longBinCid}`],
      { env: ws.env, stdoutIsTty: true },
    );
    expect(ttyLongBin.code).toBe(1);
    expect(ttyLongBin.err).toMatch(/binary/i);

    // CLI syntax guards & subcommand help branches
    for (const badArgs of [
      ["--json", "mcp"],
      ["--swarm", "a", "--swarm", "b", "fs", "ls"],
      ["--swarm", "a", "--swarm", "b", "skills", "list"],
      ["swarm", "add", "work", "https://example.com"],
      ["config", "set", "pointers.apiKey", "plain-secret"],
      ["hub", "authority", "update", "--hub-key"],
      ["skills", "sync", "--agent"],
      ["skills", "set", "--type"],
      ["skills", "remove", "--global", "a", "--global", "b"],
      ["register", "list", "--swarm"],
      ["templates", "render", "--template", "node"],
      ["templates", "render", "node", "demo", "--param", "invalid"],
      ["swarm", "request", "work", "--alias", "x"],
      ["swarm", "request", "work", "--name", "Alice"],
      ["--swarm", "local", "search", "hi", "--current"],
      ["--swarm", "local", "search", "hi", "--all"],
      ["register", "list", "--swarm", "a", "--swarm", "b"],
      ["skills", "set", fileCid],
      ["skills", "remove"],
      ["skills", "remove", "--global", "Bad_Name"],
      ["fs", "cat", `ipfs://${fileCid}`, "--offset", "999999999999999999999"],
      ["fs", "cat", `ipfs://${fileCid}`, "--limit", "abc"],
      ["fs", "cat", `ipfs://${fileCid}`, "--limit", "999999999999999999999"],
      ["fs", "set", "a/b"],
      ["fs", "set", "a/b", fileCid, "--expect", fileCid, "--replace"],
      ["bundle", "build", ".", "--output", "-"],
      ["swarm", "join", "http://127.0.0.1:4100"],
      ["swarm", "connect", "http://127.0.0.1:4100"],
      ["hub", "request", "review", "req-1"],
      ["hub", "request", "review", "req-1", "--approve", "--reject"],
      ["hub", "authority", "update"],
      ["doctor", "--yes"],
      ["build", "--with-source", "--without-source"],
      ["--swarm", "local", "profile"],
      ["swarm", "status", "extra-positional"],
      ["register", "set", fileCid, fileCid, "--", "--custom"],
      ["--json", "open", fileCid],
      ["--json", "exec", fileCid],
      ["--swarm", "local", "daemon"],
      ["publish", "a/b", fileCid, "--snapshot"],
      ["fs", "set", "a/b", fileCid, "--source", "."],
      ["history", "remove"],
      ["history", "remove", "run-1", "--status", "failed"],
      ["history", "list", "--limit", "0"],
      ["--json", "daemon"],
      ["history", "remove", "run-1"],
    ]) {
      const r = await cli(ws.stateDir, badArgs, { env: ws.env });
      expect(r.code).toBe(2);
    }
    for (const helpArgs of [
      ["swarm", "pivot", "--help"],
      ["hub", "request", "--help"],
      ["hub", "member", "--help"],
      ["hub", "authority", "--help"],
    ]) {
      const r = await cli(ws.stateDir, helpArgs, { env: ws.env });
      expect(r.code).toBe(0);
    }

    // Exempt recovery: config reset store.rpc (text and --json)
    const resetText = await cli(ws.stateDir, ["config", "reset", "store.rpc"], {
      env: ws.env,
    });
    expect(resetText.code).toBe(0);
    const resetJson = await cli(
      ws.stateDir,
      ["--json", "config", "reset", "store.rpc"],
      { env: ws.env },
    );
    expect(resetJson.code).toBe(0);
    expect(JSON.parse(resetJson.out)).toEqual({ reset: ["store.rpc"] });

    // history remove --delete-output interactive confirm & overwrite guard (modified mount skipped)
    const runId = "run-guard-001";
    const mountPath = `runs/${runId}/output`;
    const otherCid = await putRawBlock(ws.store, "user-overwritten-content");
    await setSwarmFsPath(
      { store: ws.store, env: ws.env, stateDir: ws.stateDir, state: ws.state },
      LOCAL_SWARM_URL,
      mountPath,
      otherCid,
      { replace: true },
    );
    await saveHistory(
      ws.state,
      ws.store,
      {
        id: runId,
        origin: "exec",
        appCid: fileCid,
        argv: [],
        startedAt: "2026-12-10T00:00:00Z",
        endedAt: "2026-12-10T00:00:01Z",
        status: "succeeded",
        outputCid: dirCid,
        outputPath: mountPath,
        appExitCode: 0,
        error: null,
        retention: { owned: false, state: "none" },
      },
      false,
    );
    const rmGuard = await cli(
      ws.stateDir,
      ["history", "remove", runId, "--delete-output"],
      {
        env: ws.env,
        tty: true,
        confirm: () => Promise.resolve(true),
      },
    );
    expect(rmGuard.code, rmGuard.err).toBe(0);
    expect(rmGuard.out).toContain("skipped 1");
    expect(rmGuard.err).toContain("modified");

    // fs cat conflicting --swarm vs ipab:// URI and ipfs:// with --swarm
    await cli(
      ws.stateDir,
      [
        "swarm",
        "set",
        "other",
        "https://other.example.com/v1/0123456789abcdef/fedcba9876543210",
      ],
      { env: ws.env },
    );
    const catConflict = await cli(
      ws.stateDir,
      ["--swarm", "other", "fs", "cat", "ipab://local/demo/hello.txt"],
      { env: ws.env },
    );
    expect(catConflict.code).toBe(2);

    const catIpfsWithSwarm = await cli(
      ws.stateDir,
      ["--swarm", "local", "fs", "cat", `ipfs://${fileCid}`],
      { env: ws.env },
    );
    expect(catIpfsWithSwarm.code).toBe(0);

    // swarm profile --name rejected with guidance
    const swarmProfileName = await cli(
      ws.stateDir,
      ["swarm", "profile", "--name", "Alice"],
      { env: ws.env },
    );
    expect(swarmProfileName.code).toBe(2);

    // processIO.outBytes / err / columns / requestInput / readSecret branches
    expect(processIO.outBytes!(new Uint8Array(0))).toBeUndefined();
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const errSpy = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const origStderrTty = Object.getOwnPropertyDescriptor(
      process.stderr,
      "isTTY",
    );
    const origStdinTty = Object.getOwnPropertyDescriptor(
      process.stdin,
      "isTTY",
    );
    try {
      expect(processIO.outBytes!(Uint8Array.from([65]))).toBeUndefined();
      const drainPromise = processIO.outBytes!(Uint8Array.from([66]));
      process.stdout.emit("drain");
      await drainPromise;

      Object.defineProperty(process.stderr, "isTTY", {
        value: true,
        configurable: true,
      });
      processIO.err("progress line", true);
      processIO.err("final line", false);
      processIO.columns?.();

      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
      });
      expect(() => processIO.requestInput!()).toThrow(/Pipe Request JSON/i);
      await expect(processIO.readSecret!()).rejects.toThrow(
        /Pipe the API key/i,
      );
    } finally {
      writeSpy.mockRestore();
      errSpy.mockRestore();
      if (origStderrTty)
        Object.defineProperty(process.stderr, "isTTY", origStderrTty);
      if (origStdinTty)
        Object.defineProperty(process.stdin, "isTTY", origStdinTty);
    }

    // Hub-only stateDir (no state.sqlite) swarm list text & --json & --swarm branches
    const hubOnlyStateDir = join(ws.root, "hub-only-state");
    await mkdir(hubOnlyStateDir, { recursive: true });
    await saveHubSwarm(hubOnlyStateDir, {
      alias: "myhub",
      url: "http://127.0.0.1:4199",
      owner: "owner-pub-key",
      swarmId: "swarm-1",
      knownAuthorityEpoch: 0,
    });
    const listDefault = await cli(hubOnlyStateDir, ["swarm", "list"], {
      env: ws.env,
    });
    expect(listDefault.code).toBe(0);
    expect(listDefault.out).toContain("myhub [hub]");

    await setDefaultHubSwarmAlias(hubOnlyStateDir, "myhub");
    const listSavedJson = await cli(
      hubOnlyStateDir,
      ["--json", "swarm", "list"],
      { env: ws.env },
    );
    expect(listSavedJson.code).toBe(0);
    expect(JSON.parse(listSavedJson.out)).toMatchObject({
      savedCurrent: "http://127.0.0.1:4199",
      source: "user",
    });

    const listFlagHub = await cli(
      hubOnlyStateDir,
      ["--swarm", "myhub", "--json", "swarm", "list"],
      { env: ws.env },
    );
    expect(listFlagHub.code).toBe(0);
    expect(JSON.parse(listFlagHub.out)).toMatchObject({ source: "flag" });

    const listFlagLocal = await cli(
      hubOnlyStateDir,
      ["--swarm", "local", "--json", "swarm", "list"],
      { env: ws.env },
    );
    expect(listFlagLocal.code).toBe(0);
    expect(JSON.parse(listFlagLocal.out)).toMatchObject({
      effectiveCurrent: LOCAL_SWARM_URL,
      source: "flag",
    });

    // Stateless bundle build --no-import (text + --json) and stateless bundle inspect on local .car
    const bundleDir = join(ws.root, "stateless-note");
    await mkdir(bundleDir, { recursive: true });
    await writeFile(
      join(bundleDir, ".bundle.yaml"),
      "title: Stateless\nentry: note.md\ntype: .bundle-type.yaml\n",
    );
    await writeFile(
      join(bundleDir, ".bundle-type.yaml"),
      "contentType: text/markdown\n",
    );
    await writeFile(join(bundleDir, "note.md"), "# Hello\n");
    const carOut = join(ws.root, "stateless.car");
    const builtText = await cli(
      hubOnlyStateDir,
      ["bundle", "build", bundleDir, "--no-import", "--output", carOut],
      { env: ws.env },
    );
    expect(builtText.code, builtText.err).toBe(0);
    expect(builtText.out).toContain("Store: not imported (--no-import)");

    const builtJson = await cli(
      ws.stateDir,
      [
        "--json",
        "bundle",
        "build",
        bundleDir,
        "--no-import",
        "--replace",
        "--output",
        carOut,
      ],
      { env: ws.env },
    );
    expect(builtJson.code, builtJson.err).toBe(0);
    expect(JSON.parse(builtJson.out)).toMatchObject({ imported: false });

    const inspectCar = await cli(
      hubOnlyStateDir,
      ["--json", "bundle", "inspect", carOut],
      { env: ws.env },
    );
    expect(inspectCar.code, inspectCar.err).toBe(0);
  });
});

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
import { join } from "node:path";
import { encodeSchema } from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { OutputSpace } from "../src/space.js";
import { State } from "../src/state.js";
import { removeHistory } from "../src/history.js";
import { pinCid } from "../src/pins.js";
import { removeSwarmFsPath } from "../src/swarm-fs.js";
import { app, content, fixture, schemaCar } from "./helpers.js";

describe("explicit Bundle result lifecycle", { tags: ["release-e2e"] }, () => {
  let work: Awaited<ReturnType<typeof fixture>>;
  let state: State;
  let input: Awaited<ReturnType<typeof content>>;
  let supportedSchemas: Uint8Array;
  beforeAll(async () => {
    const schema = await encodeSchema({
      contentType: "application/json",
      schema: { type: "object" },
    });
    supportedSchemas = schemaCar([schema.cid], [schema]);
  });
  beforeEach(async ({ signal }) => {
    work = await fixture(signal);
    state = new State(work.stateDir);
    const config = join(work.root, "store.json");
    await writeFile(config, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
    input = await content(work.store);
  });
  afterEach(async () => {
    await work.stop();
    state.close();
    await work.cleanup();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });
  async function diskBlock(cid: string) {
    const fresh = new IpfsStore(work.store.configuration);
    try {
      return await fresh.block.get(cid);
    } finally {
      await fresh.close();
    }
  }
  function prepare(source: string) {
    return app(
      work.store,
      `(async () => { ${source} })().catch(error => { console.error(error); process.exitCode = 9; });`,
      supportedSchemas,
    );
  }
  function runPrepared(
    appCid: string,
    history = true,
    retain = true,
    signal?: AbortSignal,
  ) {
    return work.execute(
      state,
      { origin: "exec", appCid, argv: [] },
      { history, retain, diagnostic: () => {}, ...(signal ? { signal } : {}) },
    );
  }
  async function run(
    source: string,
    history = true,
    retain = true,
    signal?: AbortSignal,
  ) {
    return runPrepared(await prepare(source), history, retain, signal);
  }
  describe.each([false, true])("independent pin=%s", (pin) => {
    let prepared: string;
    beforeEach(async () => {
      prepared = await prepare(`
      await ipab.beginOpenSession(${JSON.stringify(input.root)});
      const checkpoint = await ipab.deriveBundle(${JSON.stringify(input.root)}, { "data.json": Buffer.from('{"saved":true}') });
      await ipab.submitBundleResult(checkpoint);
    `);
    });
    it("hands the exact derived root to history before releasing checkpoints", async () => {
      const result = await runPrepared(prepared);
      expect(result.exitCode).toBe(0);
      expect(result.record.status).toBe("succeeded");
      const cid = result.record.outputCid!;
      expect(cid).not.toBe(input.root);
      expect(result.record.outputPath).toMatch(
        new RegExp(`^runs/\\d{4}-\\d{2}-\\d{2}/${result.record.id}/output$`),
      );
      expect(result.record.retention.state).toBe("none");
      expect(state.holds()).toEqual([]);
      expect((await work.store.read(`${cid}/data.json`)).type).toBe("raw");
      await work.store.gc();
      await expect(diskBlock(cid)).resolves.toBeInstanceOf(Uint8Array);
      if (pin) await pinCid(state, cid, work.store);
      await removeSwarmFsPath(
        {
          store: work.store,
          env: process.env,
          stateDir: state.directory,
          state,
          diagnostic: () => {},
        },
        LOCAL_SWARM_URL,
        result.record.outputPath!,
        { expect: cid },
      );
      await removeHistory(state, [result.record.id]);
      await work.store.gc();
      if (pin) await expect(diskBlock(cid)).resolves.toBeInstanceOf(Uint8Array);
      else await expect(diskBlock(cid)).rejects.toThrow();
    }, 20000);
  });
  describe.each([
    ["unsubmitted", "", "cancelled", 130],
    ["cancelled", "await ipab.cancelOpenSession();", "cancelled", 130],
    [
      "exception",
      "await ipab.submitBundleResult(INPUT); throw Error('after submit');",
      "failed",
      9,
    ],
    [
      "nonzero",
      "await ipab.submitBundleResult(INPUT); process.exitCode = 7;",
      "failed",
      7,
    ],
    [
      "mixed",
      "await ipab.submitBundleResult(INPUT); await ipab.output.link('wrapped', INPUT);",
      "failed",
      9,
    ],
  ] as const)("%s sessions", (_name, body, status, code) => {
    let prepared: string;
    beforeEach(async () => {
      prepared = await prepare(
        `const INPUT = ${JSON.stringify(input.root)}; await ipab.beginOpenSession(INPUT); ${body}`,
      );
    });
    it("never publishes a Bundle for an unsuccessful session", async () => {
      const result = await runPrepared(prepared);
      expect(result.exitCode).toBe(code);
      expect(result.record.status).toBe(status);
      expect(result.record.outputCid).toBeNull();
      expect(result.record.retention.owned).toBe(false);
      expect(state.holds()).toEqual([]);
    });
  });
  it("cancels a running process after submission without publishing its selected root", async () => {
    const controller = new AbortController();
    const submit = Object.getOwnPropertyDescriptor(
      OutputSpace.prototype,
      "submitBundleResult",
    )!.value as OutputSpace["submitBundleResult"];
    vi.spyOn(OutputSpace.prototype, "submitBundleResult").mockImplementation(
      async function (this: OutputSpace, cid, signal) {
        await submit.call(this, cid, signal);
        controller.abort();
      },
    );
    const result = await run(
      `await ipab.beginOpenSession(${JSON.stringify(input.root)}); await ipab.submitBundleResult(${JSON.stringify(input.root)}); await new Promise(resolve => setTimeout(resolve, 30000));`,
      true,
      true,
      controller.signal,
    );
    expect(result.exitCode).toBe(130);
    expect(result.record.status).toBe("cancelled");
    expect(result.record.outputCid).toBeNull();
    expect(state.holds()).toEqual([]);
  });
  it("awaits fixture cancellation before releasing the execution state", async () => {
    let submitted = () => {};
    const ready = new Promise<void>((resolve) => {
      submitted = resolve;
    });
    const submit = Object.getOwnPropertyDescriptor(
      OutputSpace.prototype,
      "submitBundleResult",
    )!.value as OutputSpace["submitBundleResult"];
    vi.spyOn(OutputSpace.prototype, "submitBundleResult").mockImplementation(
      async function (this: OutputSpace, cid, signal) {
        await submit.call(this, cid, signal);
        submitted();
      },
    );
    const running = run(
      `await ipab.beginOpenSession(${JSON.stringify(input.root)}); await ipab.submitBundleResult(${JSON.stringify(input.root)}); await new Promise(resolve => setTimeout(resolve, 30000));`,
    );
    await ready;
    await work.stop();
    const result = await running;
    expect(result.exitCode).toBe(130);
    expect(result.record.status).toBe("cancelled");
    expect(result.record.outputCid).toBeNull();
    expect(state.holds()).toEqual([]);
    await expect(
      work.execute(
        state,
        { origin: "exec", appCid: input.root, argv: [] },
        { history: true, retain: true, diagnostic: () => {} },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  }, 20000);
  it("retains no hidden permanent checkpoint when history is disabled", async () => {
    const result = await run(
      `
      const checkpoint = await ipab.deriveBundle(${JSON.stringify(input.root)}, { "data.json": Buffer.from('{"saved":true}') });
      await ipab.submitBundleResult(checkpoint);
    `,
      false,
    );
    expect(result.exitCode).toBe(0);
    expect(state.holds()).toEqual([]);
    expect(state.runs()).toEqual([]);
    await work.store.gc();
    await expect(diskBlock(result.record.outputCid!)).rejects.toThrow();
  });
  it("does not infer Bundle results from stdout or change ordinary output Space", async () => {
    const result = await run(
      `console.log(${JSON.stringify(input.root)}); await ipab.output.link('original', ${JSON.stringify(input.root)});`,
    );
    expect(result.exitCode).toBe(0);
    expect(result.record.outputCid).not.toBe(input.root);
    expect(
      (
        await work.store.read(`${result.record.outputCid!}/original`)
      ).cid.toString(),
    ).toBe(input.root);
  });
});

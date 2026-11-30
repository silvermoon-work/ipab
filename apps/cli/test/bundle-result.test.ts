import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { encodeSchema } from "@ipab/bundle";
import { IpfsStore } from "@ipab/ipfs-store";
import { OutputSpace } from "../src/space.js";
import { State } from "../src/state.js";
import { execute } from "../src/runtime.js";
import { removeHistory } from "../src/history.js";
import { pinCid } from "../src/pins.js";
import { app, content, fixture, schemaCar } from "./helpers.js";

describe("explicit Bundle result lifecycle", { tags: ["release-e2e"] }, () => {
  let work: Awaited<ReturnType<typeof fixture>>;
  let state: State;
  beforeEach(async () => {
    work = await fixture();
    state = new State(work.stateDir);
    const config = join(work.root, "store.json");
    await writeFile(config, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
  });
  afterEach(async () => {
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
  async function run(
    source: string,
    history = true,
    retain = true,
    signal?: AbortSignal,
  ) {
    const schema = await encodeSchema({
      contentType: "application/json",
      schema: { type: "object" },
    });
    const appCid = await app(
      work.store,
      `(async () => { ${source} })().catch(error => { console.error(error); process.exitCode = 9; });`,
      schemaCar([schema.cid], [schema]),
    );
    return execute(
      state,
      work.store,
      { origin: "exec", appCid, argv: [] },
      { history, retain, diagnostic: () => {}, ...(signal ? { signal } : {}) },
    );
  }
  it.each([false, true])(
    "hands the exact derived root to history before releasing checkpoints; independent pin=%s",
    async (pin) => {
      const input = await content(work.store);
      const result = await run(`
      await ipab.beginOpenSession(${JSON.stringify(input.root)});
      const checkpoint = await ipab.deriveBundle(${JSON.stringify(input.root)}, { "data.json": Buffer.from('{"saved":true}') });
      await ipab.submitBundleResult(checkpoint);
    `);
      expect(result.exitCode).toBe(0);
      expect(result.record.status).toBe("succeeded");
      const cid = result.record.outputCid!;
      expect(cid).not.toBe(input.root);
      expect(result.record.retention.state).toBe("retained");
      expect(state.holds().map((hold) => hold.owner)).toEqual([
        result.record.retention.owner,
      ]);
      expect((await work.store.read(`${cid}/data.json`)).type).toBe("raw");
      await work.store.gc();
      await expect(diskBlock(cid)).resolves.toBeInstanceOf(Uint8Array);
      if (pin) await pinCid(state, cid, work.store);
      await removeHistory(state, [result.record.id]);
      await work.store.gc();
      if (pin) await expect(diskBlock(cid)).resolves.toBeInstanceOf(Uint8Array);
      else await expect(diskBlock(cid)).rejects.toThrow();
    },
    20000,
  );
  it.each([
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
  ] as const)(
    "never publishes a Bundle for %s sessions",
    async (_name, body, status, code) => {
      const input = await content(work.store);
      const result = await run(
        `const INPUT = ${JSON.stringify(input.root)}; await ipab.beginOpenSession(INPUT); ${body}`,
      );
      expect(result.exitCode).toBe(code);
      expect(result.record.status).toBe(status);
      expect(result.record.outputCid).toBeNull();
      expect(result.record.retention.owned).toBe(false);
      expect(state.holds()).toEqual([]);
    },
  );
  it("cancels a running process after submission without publishing its selected root", async () => {
    const input = await content(work.store);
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
  it("retains no hidden permanent checkpoint when history is disabled", async () => {
    const input = await content(work.store);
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
    const input = await content(work.store);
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

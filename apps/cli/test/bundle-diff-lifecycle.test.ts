import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBundle } from "../src/authoring.js";
import { diffBundles } from "../src/bundle-diff.js";
import { makeBundle } from "./bundle-diff-fixture.js";

const { ensureKernel } = vi.hoisted(() => ({ ensureKernel: vi.fn() }));
vi.mock("@ipab/host", () => ({ ensureKernel }));

describe("bundle diff failure cleanup", { tags: ["mock"] }, () => {
  let stateDir: string;
  let cid: string;
  let unrelated: string;
  let contents: Buffer;
  beforeEach(async () => {
    ensureKernel.mockReset();
    stateDir = await mkdtemp(join(tmpdir(), "ipab-diff-lifecycle-"));
    const make = async (name: string) =>
      buildBundle(await makeBundle(join(stateDir, name), name), {
        output: join(stateDir, `${name}.car`),
      });
    const bundle = await make("first");
    cid = bundle.cid;
    unrelated = (await make("other")).cid;
    contents = await readFile(bundle.output);
  });
  afterEach(async () => rm(stateDir, { recursive: true, force: true }));

  const options = (signal = new AbortController().signal) => ({
    stateDir,
    env: {},
    json: true,
    signal,
  });

  it("preserves the input side and root-mismatch error when owned-kernel cleanup also fails", async () => {
    const stop = vi.fn().mockRejectedValue(new Error("internal stderr"));
    ensureKernel.mockResolvedValue({
      started: true,
      stop,
      client: {
        downloadCar: () => ({
          stream: Readable.from([contents], { objectMode: false }),
        }),
      },
    });
    await expect(diffBundles(cid, unrelated, options())).rejects.toMatchObject({
      code: "BUNDLE_DIFF_CAR",
      details: { side: "target", cleanup: "failed" },
      message:
        "target: Bundle CAR root does not match the requested root. Bundle diff resource cleanup failed.",
    });
    expect(ensureKernel).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("reports cleanup failure instead of successful output", async () => {
    ensureKernel.mockResolvedValue({
      started: true,
      stop: vi.fn().mockRejectedValue(new Error("internal stderr")),
      client: {
        downloadCar: () => ({
          stream: Readable.from([contents], { objectMode: false }),
        }),
      },
    });
    await expect(diffBundles(cid, cid, options())).rejects.toMatchObject({
      code: "BUNDLE_DIFF_READ",
      message: "Bundle diff resource cleanup failed.",
    });
  });

  it("cancels the CAR stream before stopping an owned kernel", async () => {
    const controller = new AbortController();
    let wasDestroyed = false;
    let started = false;
    const stream = new Readable({
      read() {
        if (started) return;
        started = true;
        this.push(contents.subarray(0, 4));
        setImmediate(() => {
          controller.abort();
        });
      },
      destroy(error, done) {
        wasDestroyed = true;
        done(error);
      },
    });
    const stop = vi.fn(() => {
      expect(wasDestroyed).toBe(true);
      return Promise.resolve();
    });
    ensureKernel.mockResolvedValue({
      started: true,
      stop,
      client: { downloadCar: () => ({ stream }) },
    });
    await expect(
      diffBundles(cid, cid, options(controller.signal)),
    ).rejects.toMatchObject({
      code: "BUNDLE_DIFF_READ",
      details: { side: "base" },
      message: "base: Bundle comparison cancelled.",
    });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("does not mistake a transport error for a missing CID or stop a borrowed handle", async () => {
    const stop = vi.fn();
    ensureKernel.mockResolvedValue({
      started: false,
      stop,
      client: {
        downloadCar: vi
          .fn()
          .mockRejectedValue(
            Object.assign(new Error("internal"), { code: "EACCES" }),
          ),
      },
    });
    await expect(diffBundles(cid, cid, options())).rejects.toMatchObject({
      code: "BUNDLE_DIFF_READ",
      details: { side: "base" },
    });
    expect(stop).not.toHaveBeenCalled();
  });

  it("reports a selected state path that is a file before trying to start L0", async () => {
    await expect(
      diffBundles(cid, cid, {
        ...options(),
        stateDir: join(stateDir, "first.car"),
      }),
    ).rejects.toMatchObject({
      code: "BUNDLE_DIFF_READ",
      details: { side: "base" },
      message: "base: Selected local state path is not a directory.",
    });
    expect(ensureKernel).not.toHaveBeenCalled();
  });

  it("does not emit success when cancellation arrives during owned-kernel cleanup", async () => {
    const controller = new AbortController();
    const stop = vi.fn(() => {
      controller.abort();
      return Promise.resolve();
    });
    ensureKernel.mockResolvedValue({
      started: true,
      stop,
      client: {
        downloadCar: () => ({
          stream: Readable.from([contents], { objectMode: false }),
        }),
      },
    });
    await expect(
      diffBundles(cid, cid, options(controller.signal)),
    ).rejects.toMatchObject({
      code: "BUNDLE_DIFF_READ",
      details: undefined,
      message: "Bundle comparison cancelled.",
    });
    expect(stop).toHaveBeenCalledOnce();
  });
});

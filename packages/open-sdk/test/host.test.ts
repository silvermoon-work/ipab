import { describe, expect, it, vi } from "vitest";
import { encodeSchema } from "@ipab/bundle/data";
import {
  createHostStorage,
  readOpenFile,
  type OpenHostContext,
} from "../src/host.js";

const cid = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
const type = { contentType: "application/json" };
async function fixture() {
  const schemaCid = (await encodeSchema(type)).cid.toString();
  const files: Record<string, string> = {
    ".bundle.yaml": "title: Test\nentry: entry.json\ntype: type.json\n",
    "type.json": JSON.stringify(type),
    "entry.json": "{}",
  };
  const context: OpenHostContext = {
    appCid: cid,
    beginOpenSession: vi.fn(async () => {}),
    cancelOpenSession: vi.fn(async () => {}),
    deriveBundle: vi.fn(() => Promise.resolve(cid)),
    submitBundleResult: vi.fn(async () => {}),
    inspectBundle: vi.fn(() =>
      Promise.resolve({
        cid,
        schemaCid,
        files: Object.keys(files),
      }),
    ),
    readFile: vi.fn((_cid: string, path: string) =>
      Promise.resolve(ReadableStream.from([Buffer.from(files[path]!)])),
    ),
  };
  return { context, storage: createHostStorage(context) };
}

describe("narrow host storage", { tags: ["mock"] }, () => {
  it("loads control files lazily and uses retained host derivation and explicit result submission", async () => {
    const { context, storage } = await fixture();
    const bundle = await storage.open(cid, {});
    expect(bundle.type).toEqual(type);
    expect(context.readFile).toHaveBeenCalledTimes(2);
    expect(await readOpenFile(await bundle.readFile("entry.json"), 2)).toEqual(
      Buffer.from("{}"),
    );
    const files = { "entry.json": Buffer.from('{"ok":true}') };
    await storage.save({ baseCid: cid, files });
    expect(context.deriveBundle).toHaveBeenCalledWith(cid, files, {});
    await storage.checkpoint(cid, { revision: 1 });
    await storage.submit(cid, {});
    expect(context.submitBundleResult).toHaveBeenCalledWith(cid, {});
  });
  it("rejects reference resolution and mismatched type identity", async () => {
    const { context, storage } = await fixture();
    await expect(storage.open("name", {})).rejects.toThrow("exact");
    vi.mocked(context.inspectBundle).mockResolvedValue({
      cid,
      schemaCid: "wrong",
      files: [],
    });
    await expect(storage.open(cid, {})).rejects.toThrow("identity");
  });
});

describe("bounded stream reads", { tags: ["unit"] }, () => {
  it("validates limits, cancels oversized streams and observes already-aborted signals", async () => {
    await expect(readOpenFile(ReadableStream.from([]), -1)).rejects.toThrow(
      "limit",
    );
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(3));
      },
      cancel,
    });
    await expect(readOpenFile(stream, 2)).rejects.toThrow("exceeds");
    expect(cancel).toHaveBeenCalled();
    await expect(
      readOpenFile(ReadableStream.from([]), 2, AbortSignal.abort()),
    ).rejects.toThrow();
  });
  it("cancels a pending read when its signal aborts", async () => {
    const controller = new AbortController();
    const cancelled = vi.fn();
    const pending = readOpenFile(
      new ReadableStream<Uint8Array>({ cancel: cancelled }),
      10,
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(cancelled).toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { openBundle, type ContentBundle } from "@ipab/bundle";
import type * as BundleModule from "@ipab/bundle";
import type { IpfsStore } from "@ipab/ipfs-store";
import type { Ownership } from "../src/history.js";
import { createContext, type Port, type Request } from "../src/context.js";
import { OutputSpace } from "../src/space.js";

vi.mock("@ipab/bundle", async (original) => ({
  ...(await original<typeof BundleModule>()),
  openBundle: vi.fn(),
}));
const CID = "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const OTHER = "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

describe("Bundle result protocol", { tags: ["mock"] }, () => {
  let output: OutputSpace;
  const retain = vi.fn().mockResolvedValue(undefined);
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(openBundle).mockResolvedValue({
      schemaKey: OTHER,
    } as ContentBundle);
    output = new OutputSpace(
      {} as IpfsStore,
      { retain } as unknown as Ownership,
      "test",
    );
  });
  it("requires explicit Finish once a session opts in and preserves exact CID without wrapping", async () => {
    await output.beginOpenSession(CID);
    await expect(output.finalize()).rejects.toMatchObject({
      code: "CANCELLED",
    });
    await output.submitBundleResult(CID);
    await output.submitBundleResult(CID);
    expect(await output.finalize()).toBe(CID);
    expect(retain).toHaveBeenCalledWith([CID], undefined);
  });
  it.each([
    [[OTHER, OTHER], "duplicate"],
    [[CID], "exactly match"],
    [[], "exactly match"],
    [["not-a-cid"], "CID"],
    [[42], "canonical"],
  ])("rejects invalid SDK type declarations %#", async (expected, error) => {
    await expect(
      output.beginOpenSession(CID, undefined, new Set([OTHER]), expected),
    ).rejects.toThrow(String(error));
    await expect(output.finalize()).rejects.toThrow();
  });
  it("checks the complete runtime adapter set and input membership", async () => {
    await output.beginOpenSession(CID, undefined, new Set([OTHER]), [OTHER]);
    await output.submitBundleResult(CID);
    expect(await output.finalize()).toBe(CID);
    output = new OutputSpace(
      {} as IpfsStore,
      { retain } as unknown as Ownership,
      "other",
    );
    await expect(
      output.beginOpenSession(CID, undefined, new Set()),
    ).rejects.toThrow("does not declare support");
  });
  it("rejects type substitution and cannot recover to a false success after submission failure", async () => {
    await output.beginOpenSession(CID);
    vi.mocked(openBundle).mockResolvedValue({
      schemaKey: "different-type",
    } as ContentBundle);
    await expect(output.submitBundleResult(CID)).rejects.toThrow(
      "exact type CID",
    );
    await expect(output.finalize()).rejects.toMatchObject({
      code: "CANCELLED",
    });
    vi.mocked(openBundle).mockResolvedValue({
      schemaKey: OTHER,
    } as ContentBundle);
    await output.submitBundleResult(CID);
    expect(await output.finalize()).toBe(CID);
  });
  it("permits retry after transient retention failure without publishing a false successful result", async () => {
    await output.beginOpenSession(CID);
    retain.mockRejectedValueOnce(new Error("temporary retention failure"));
    await expect(output.submitBundleResult(CID)).rejects.toThrow(
      "temporary retention failure",
    );
    await expect(output.finalize()).rejects.toMatchObject({
      code: "CANCELLED",
    });
    await output.submitBundleResult(CID);
    expect(await output.finalize()).toBe(CID);
  });
  it("rejects distinct second submissions and repeat session initialization", async () => {
    await output.submitBundleResult(CID);
    await expect(output.submitBundleResult(OTHER)).rejects.toThrow(
      "different Bundle",
    );
    await expect(output.finalize()).rejects.toThrow("different Bundle");
    output = new OutputSpace(
      {} as IpfsStore,
      { retain } as unknown as Ownership,
      "other",
    );
    await output.beginOpenSession(CID);
    await expect(output.beginOpenSession(CID)).rejects.toThrow(
      "already started",
    );
  });
  it("cancellation wins over a submitted Bundle and pre-aborted validation cannot submit", async () => {
    await output.submitBundleResult(CID);
    output.cancelOpenSession();
    await expect(output.finalize()).rejects.toMatchObject({
      code: "CANCELLED",
    });
    output = new OutputSpace(
      {} as IpfsStore,
      { retain } as unknown as Ownership,
      "other",
    );
    const controller = new AbortController();
    controller.abort(new Error("cancel validation"));
    await expect(
      output.submitBundleResult(CID, controller.signal),
    ).rejects.toThrow("cancel validation");
    await expect(output.finalize()).rejects.toMatchObject({
      code: "CANCELLED",
    });
    await output.submitBundleResult(CID);
    expect(await output.finalize()).toBe(CID);
  });
  it("rejects ordinary writes after opting in even when the caller catches the error", async () => {
    await output.beginOpenSession(CID);
    await expect(output.link("nested", CID)).rejects.toThrow("cannot be mixed");
    await expect(output.submitBundleResult(CID)).rejects.toThrow(
      "cannot be mixed",
    );
  });
  it("uses IPC for lifecycle and Uint8Array replacements and validates replies", async () => {
    const emitter = new EventEmitter();
    const sent: Request[] = [];
    let result: unknown = CID;
    const port: Port = {
      send(frame, callback) {
        const req = frame as Request;
        sent.push(req);
        callback(null);
        emitter.emit("message", {
          version: 1,
          kind: "rpc.reply",
          id: req.id,
          result,
        });
      },
      on(event, listener) {
        emitter.on(event, listener);
      },
      off(event, listener) {
        emitter.off(event, listener);
      },
    };
    const client = createContext(port);
    try {
      await client.context.beginOpenSession(CID);
      const replacements = { "entry.md": new Uint8Array([0, 255, 17]) };
      expect(await client.context.deriveBundle(CID, replacements)).toBe(CID);
      expect(
        await client.context.deriveBundle(CID, replacements, {
          removals: ["old.md"],
        }),
      ).toBe(CID);
      await client.context.submitBundleResult(CID);
      await client.context.cancelOpenSession();
      expect(sent.map((frame) => frame.operation)).toEqual([
        "beginOpenSession",
        "deriveBundle",
        "deriveBundle",
        "submitBundleResult",
        "cancelOpenSession",
      ]);
      expect(sent[1]?.args).toEqual({ inputCid: CID, replacements });
      expect(sent[2]?.args).toEqual({
        inputCid: CID,
        replacements,
        removals: ["old.md"],
      });
      result = null;
      await expect(client.context.deriveBundle(CID, {})).rejects.toThrow(
        "Invalid derived Bundle response",
      );
    } finally {
      client.close();
    }
  });
});

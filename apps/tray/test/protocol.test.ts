import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { decodeRequest, readFrames } from "../src/protocol.js";
import { selectStateDir } from "../src/scope.js";

async function collect(...values: (string | Buffer)[]) {
  const result: unknown[] = [];
  const chunks = (async function* () {
    for (const value of values) yield await Promise.resolve(Buffer.from(value));
  })();
  for await (const frame of readFrames(chunks)) result.push(frame);
  return result;
}

describe("private tray transport", { tags: ["unit"] }, () => {
  it("reassembles UTF-8 bytes and handles multiple frames in one read", async () => {
    const bytes = Buffer.from('{"name":"工作台"}\n');
    expect(
      await collect(bytes.subarray(0, 10), bytes.subarray(10), "1\n2\n"),
    ).toEqual([{ name: "工作台" }, 1, 2]);
  });

  it("bounds the frame before the delimiter and rejects incomplete or malformed UTF-8", async () => {
    const part = Buffer.alloc(32768, 32);
    await expect(collect(part, part, " \n")).rejects.toThrow("FRAME_TOO_LARGE");
    await expect(collect("{}")).rejects.toThrow("INCOMPLETE_FRAME");
    await expect(
      collect(Buffer.from([0x22, 0xff, 0x22, 10])),
    ).rejects.toThrow();
    await expect(collect("\n")).rejects.toThrow();
  });

  it("ignores replayed sequence numbers, validates requests and disallows path injection", () => {
    const frame = {
      v: 2,
      seq: 3,
      kind: "request",
      id: 2,
      revision: 1,
      action: "state",
      confirmed: false,
      validBefore: 1234,
    };
    expect(decodeRequest(frame, 2)).toEqual({
      seq: 3,
      request: {
        kind: "request",
        id: 2,
        revision: 1,
        action: "state",
        confirmed: false,
        validBefore: 1234,
      },
    });
    expect(decodeRequest(frame, 3)).toBeNull();
    for (const value of [
      { ...frame, path: "/other" },
      { ...frame, revision: 0 },
      { ...frame, action: "shell" },
      { ...frame, seq: -1 },
      { ...frame, v: 1 },
      null,
    ]) {
      expect(() => decodeRequest(value, 0)).toThrow("INVALID_REQUEST");
    }
    expect(
      decodeRequest({ v: 2, seq: 4, kind: "ack", id: 2, launched: false }, 3),
    ).toMatchObject({ request: { kind: "ack", id: 2, launched: false } });
    expect(decodeRequest({ v: 2, seq: 5, kind: "refresh" }, 4)).toMatchObject({
      request: { kind: "refresh" },
    });
    expect(decodeRequest({ v: 2, seq: 6, kind: "poll" }, 5)).toMatchObject({
      request: { kind: "poll" },
    });
    expect(
      decodeRequest({ ...frame, action: "install" }, 0)?.request,
    ).toMatchObject({
      action: "install",
      confirmed: false,
    });
  });

  it("selects only a locally scoped absolute workbench", () => {
    const explicit = resolve("custom workbench");
    const configured = resolve("configured workbench");
    expect(
      selectStateDir(["--state-dir", explicit], { IPAB_STATE_DIR: configured }),
    ).toBe(explicit);
    expect(selectStateDir([], { IPAB_STATE_DIR: configured })).toBe(configured);
    expect(() => selectStateDir(["--remote", "other"], {})).toThrow(
      "INVALID_ARGUMENTS",
    );
    expect(() => selectStateDir(["--state-dir", "relative"], {})).toThrow(
      "INVALID_STATE_PATH",
    );
    expect(() => selectStateDir([], { IPAB_STATE_DIR: "" })).toThrow(
      "INVALID_STATE_PATH",
    );
  });
});

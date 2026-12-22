import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as FsPromises from "node:fs/promises";
import {
  validateSqliteWalSnapshot,
  walChecksumBytes,
} from "../src/sqlite-wal-snapshot.js";

const fsMock = vi.hoisted(() => ({
  active: false,
  lstat: vi.fn<typeof FsPromises.lstat>(),
  readFile: vi.fn<typeof FsPromises.readFile>(),
  mkdtemp: vi.fn<typeof FsPromises.mkdtemp>(),
  writeFile: vi.fn<typeof FsPromises.writeFile>(),
  chmod: vi.fn<typeof FsPromises.chmod>(),
  rm: vi.fn<typeof FsPromises.rm>(),
}));

vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof FsPromises>();
  return {
    ...actual,
    lstat: (...args: Parameters<typeof FsPromises.lstat>) =>
      fsMock.active ? fsMock.lstat(...args) : actual.lstat(...args),
    readFile: (...args: Parameters<typeof FsPromises.readFile>) =>
      fsMock.active ? fsMock.readFile(...args) : actual.readFile(...args),
    mkdtemp: (...args: Parameters<typeof FsPromises.mkdtemp>) =>
      fsMock.active ? fsMock.mkdtemp(...args) : actual.mkdtemp(...args),
    writeFile: (...args: Parameters<typeof FsPromises.writeFile>) =>
      fsMock.active ? fsMock.writeFile(...args) : actual.writeFile(...args),
    chmod: (...args: Parameters<typeof FsPromises.chmod>) =>
      fsMock.active ? fsMock.chmod(...args) : actual.chmod(...args),
    rm: (...args: Parameters<typeof FsPromises.rm>) =>
      fsMock.active ? fsMock.rm(...args) : actual.rm(...args),
  };
});

import { withStableSqliteSnapshot } from "../src/doctor.js";

function makeMainDb(
  pageSize: number,
  pageCount: number,
  options: { walMode?: boolean; headerDbPages?: number } = {},
): Buffer<ArrayBuffer> {
  const buf = Buffer.alloc(pageSize * pageCount);
  buf.write("SQLite format 3\0", 0, "latin1");
  buf.writeUInt16BE(pageSize === 65536 ? 1 : pageSize, 16);
  const walMode = options.walMode ?? true;
  buf[18] = walMode ? 2 : 1;
  buf[19] = walMode ? 2 : 1;
  buf.writeUInt32BE(options.headerDbPages ?? pageCount, 28);
  return buf;
}

interface SyntheticFrameSpec {
  pageNumber: number;
  dbSize: number;
  fillByte?: number;
  salt1?: number;
  salt2?: number;
  seed?: [number, number];
}

function buildWal(options: {
  pageSize: number;
  bigEndianChecksum?: boolean;
  checkpointSeq?: number;
  salt1?: number;
  salt2?: number;
  frames: readonly SyntheticFrameSpec[];
}): Buffer<ArrayBuffer> {
  const pageSize = options.pageSize;
  const bigEndian = options.bigEndianChecksum ?? false;
  const magic = bigEndian ? 0x377f0683 : 0x377f0682;
  const checkpointSeq = options.checkpointSeq ?? 0;
  const salt1 = (options.salt1 ?? 0x11223344) >>> 0;
  const salt2 = (options.salt2 ?? 0x55667788) >>> 0;
  const frameSize = 24 + pageSize;
  const wal = Buffer.alloc(32 + options.frames.length * frameSize);

  wal.writeUInt32BE(magic, 0);
  wal.writeUInt32BE(3007000, 4);
  wal.writeUInt32BE(pageSize, 8);
  wal.writeUInt32BE(checkpointSeq, 12);
  wal.writeUInt32BE(salt1, 16);
  wal.writeUInt32BE(salt2, 20);
  const [hdrS0, hdrS1] = walChecksumBytes(wal, 0, 24, bigEndian, 0, 0);
  wal.writeUInt32BE(hdrS0, 24);
  wal.writeUInt32BE(hdrS1, 28);

  let s0 = hdrS0;
  let s1 = hdrS1;
  for (let i = 0; i < options.frames.length; i++) {
    const spec = options.frames[i]!;
    const offset = 32 + i * frameSize;
    wal.writeUInt32BE(spec.pageNumber, offset);
    wal.writeUInt32BE(spec.dbSize, offset + 4);
    wal.writeUInt32BE((spec.salt1 ?? salt1) >>> 0, offset + 8);
    wal.writeUInt32BE((spec.salt2 ?? salt2) >>> 0, offset + 12);
    wal.fill(spec.fillByte ?? (i + 1) & 0xff, offset + 24, offset + frameSize);
    if (spec.seed) {
      [s0, s1] = spec.seed;
    }
    [s0, s1] = walChecksumBytes(wal, offset, 8, bigEndian, s0, s1);
    [s0, s1] = walChecksumBytes(wal, offset + 24, pageSize, bigEndian, s0, s1);
    wal.writeUInt32BE(s0, offset + 16);
    wal.writeUInt32BE(s1, offset + 20);
  }
  return wal;
}

describe("SQLite WAL snapshot validator", { tags: ["unit"] }, () => {
  it("computes independent known rolling checksum vectors for both endian modes", () => {
    const input = Buffer.from([0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);
    // Big-endian words: x0 = 0x01020304, x1 = 0x05060708
    // s0 = (0 + 0x01020304 + 0) = 0x01020304
    // s1 = (0 + 0x05060708 + 0x01020304) = 0x06080a0c
    expect(walChecksumBytes(input, 0, 8, true, 0, 0)).toEqual([
      0x01020304, 0x06080a0c,
    ]);
    // Little-endian words: x0 = 0x04030201, x1 = 0x08070605
    // s0 = 0x04030201, s1 = 0x0c0a0806
    expect(walChecksumBytes(input, 0, 8, false, 0, 0)).toEqual([
      0x04030201, 0x0c0a0806,
    ]);
    expect(() => walChecksumBytes(input, 0, 6, false, 0, 0)).toThrow(
      RangeError,
    );
  });

  it("handles missing, empty, header-only, and valid uncommitted-only WALs", () => {
    expect(validateSqliteWalSnapshot(Buffer.alloc(0), undefined)).toEqual({
      kind: "empty-base",
    });
    expect(validateSqliteWalSnapshot(Buffer.alloc(0), Buffer.alloc(0))).toEqual(
      { kind: "empty-base" },
    );

    const main = makeMainDb(4096, 2);
    expect(validateSqliteWalSnapshot(main, undefined)).toMatchObject({
      kind: "valid",
      pageSize: 4096,
      mainPageCount: 2,
      committedFrameCount: 0,
      committedDbPages: 2,
      committedWalBytes: undefined,
    });

    const headerOnly = buildWal({ pageSize: 4096, frames: [] });
    expect(validateSqliteWalSnapshot(main, headerOnly)).toMatchObject({
      kind: "valid",
      committedFrameCount: 0,
      committedWalBytes: undefined,
    });

    const uncommittedOnly = buildWal({
      pageSize: 4096,
      frames: [
        { pageNumber: 1, dbSize: 0 },
        { pageNumber: 2, dbSize: 0 },
      ],
    });
    expect(validateSqliteWalSnapshot(main, uncommittedOnly)).toMatchObject({
      kind: "valid",
      committedFrameCount: 0,
      committedWalBytes: undefined,
    });
  });

  it.each([
    { pageSize: 512, bigEndianChecksum: false },
    { pageSize: 4096, bigEndianChecksum: true },
    { pageSize: 65536, bigEndianChecksum: false },
  ])(
    "validates multi-commit WALs and uncommitted tails (pageSize=$pageSize, BE=$bigEndianChecksum)",
    ({ pageSize, bigEndianChecksum }) => {
      const main = makeMainDb(pageSize, 2);
      const wal = buildWal({
        pageSize,
        bigEndianChecksum,
        frames: [
          { pageNumber: 1, dbSize: 0 },
          { pageNumber: 2, dbSize: 2 },
          { pageNumber: 3, dbSize: 3 },
          { pageNumber: 2, dbSize: 0 },
        ],
      });
      const result = validateSqliteWalSnapshot(main, wal);
      expect(result.kind).toBe("valid");
      if (result.kind !== "valid") return;
      expect(result.pageSize).toBe(pageSize);
      expect(result.committedFrameCount).toBe(3);
      expect(result.committedDbPages).toBe(3);
      expect(result.recycledPriorGenerationFrames).toBe(0);
      expect(result.committedWalBytes?.byteLength).toBe(
        32 + 3 * (24 + pageSize),
      );
      expect(
        Buffer.from(result.committedWalBytes!).equals(
          wal.subarray(0, 32 + 3 * (24 + pageSize)),
        ),
      ).toBe(true);
    },
  );

  it("ignores only a proven recycled prior-generation suffix after a validated commit", () => {
    const main = makeMainDb(512, 3);
    const currentSalt1 = 0x10000005;
    const currentSalt2 = 0xaaaaaaaa;
    const oldSalt1 = 0x10000004;
    const oldSalt2 = 0xbbbbbbbb;
    const olderSalt1 = 0x10000003;
    const olderSalt2 = 0xcccccccc;

    const recycled = buildWal({
      pageSize: 512,
      checkpointSeq: 2,
      salt1: currentSalt1,
      salt2: currentSalt2,
      frames: [
        { pageNumber: 2, dbSize: 0 },
        { pageNumber: 3, dbSize: 3 },
        {
          pageNumber: 2,
          dbSize: 0,
          salt1: oldSalt1,
          salt2: oldSalt2,
          seed: [0x11111111, 0x22222222],
        },
        { pageNumber: 3, dbSize: 3, salt1: oldSalt1, salt2: oldSalt2 },
        {
          pageNumber: 1,
          dbSize: 3,
          salt1: olderSalt1,
          salt2: olderSalt2,
          seed: [0x33333333, 0x44444444],
        },
      ],
    });

    const valid = validateSqliteWalSnapshot(main, recycled);
    expect(valid).toMatchObject({
      kind: "valid",
      committedFrameCount: 2,
      committedDbPages: 3,
      recycledPriorGenerationFrames: 3,
    });
    if (valid.kind === "valid") {
      expect(valid.committedWalBytes?.byteLength).toBe(32 + 2 * (24 + 512));
    }

    // Corrupting a data byte inside the chained prior-generation tail must fail closed.
    const corruptTail = Buffer.from(recycled);
    const fourthFrameDataOffset = 32 + 3 * (24 + 512) + 40;
    corruptTail[fourthFrameDataOffset]! ^= 0xff;
    expect(validateSqliteWalSnapshot(main, corruptTail)).toMatchObject({
      kind: "invalid",
    });

    // Prior-generation suffix with NO validated commit in the current generation is ambiguous -> blocked.
    const ambiguous = buildWal({
      pageSize: 512,
      checkpointSeq: 1,
      salt1: currentSalt1,
      salt2: currentSalt2,
      frames: [
        { pageNumber: 2, dbSize: 0 },
        {
          pageNumber: 2,
          dbSize: 3,
          salt1: oldSalt1,
          salt2: oldSalt2,
          seed: [0x11111111, 0x22222222],
        },
      ],
    });
    expect(validateSqliteWalSnapshot(main, ambiguous)).toMatchObject({
      kind: "blocked",
    });
  });

  it("rejects payload corruption in an unoverwritten first recycled delta=1 frame while accepting superseded boundary frames (BUG-032 R2)", () => {
    const main = makeMainDb(512, 3);
    // Page 2 in main holds the checkpointed prior-generation page (fillByte 0x22).
    main.fill(0x22, 512, 1024);
    const currentSalt1 = 0x20000002;
    const currentSalt2 = 0x11111111;
    const priorSalt1 = 0x20000001;
    const priorSalt2 = 0x22222222;

    const recycledUnoverwritten = buildWal({
      pageSize: 512,
      checkpointSeq: 1,
      salt1: currentSalt1,
      salt2: currentSalt2,
      frames: [
        { pageNumber: 3, dbSize: 3, fillByte: 0x33 },
        {
          pageNumber: 2,
          dbSize: 2,
          fillByte: 0x22,
          salt1: priorSalt1,
          salt2: priorSalt2,
          seed: [0x12345678, 0x9abcdef0],
        },
        {
          pageNumber: 3,
          dbSize: 3,
          fillByte: 0x44,
          salt1: priorSalt1,
          salt2: priorSalt2,
        },
      ],
    });

    // Pristine recycled WAL matches checkpointed page 2 in main -> valid.
    expect(
      validateSqliteWalSnapshot(main, recycledUnoverwritten),
    ).toMatchObject({
      kind: "valid",
      committedFrameCount: 1,
      committedDbPages: 3,
      recycledPriorGenerationFrames: 2,
    });

    // Corrupting byte +100 inside the FIRST recycled frame payload (stored checksum unchanged) -> invalid!
    const corruptFirstRecycled = Buffer.from(recycledUnoverwritten);
    const firstTailPayloadOffset = 32 + (24 + 512) + 24 + 100;
    corruptFirstRecycled[firstTailPayloadOffset]! ^= 0xff;
    expect(validateSqliteWalSnapshot(main, corruptFirstRecycled)).toMatchObject(
      {
        kind: "invalid",
      },
    );

    // When the boundary frame's page WAS overwritten by a later frame in delta=1, main holds the newer page -> still valid.
    const recycledSupersededInDelta1 = buildWal({
      pageSize: 512,
      checkpointSeq: 1,
      salt1: currentSalt1,
      salt2: currentSalt2,
      frames: [
        { pageNumber: 3, dbSize: 3, fillByte: 0x33 },
        {
          pageNumber: 2,
          dbSize: 2,
          fillByte: 0x11,
          salt1: priorSalt1,
          salt2: priorSalt2,
          seed: [0x12345678, 0x9abcdef0],
        },
        {
          pageNumber: 2,
          dbSize: 3,
          fillByte: 0x22,
          salt1: priorSalt1,
          salt2: priorSalt2,
        },
      ],
    });
    expect(
      validateSqliteWalSnapshot(main, recycledSupersededInDelta1),
    ).toMatchObject({
      kind: "valid",
      committedFrameCount: 1,
      recycledPriorGenerationFrames: 2,
    });
  });

  it("rejects nonempty WAL without usable main DB and all header/frame corruption vectors", () => {
    const main = makeMainDb(512, 2);
    const goodWal = buildWal({
      pageSize: 512,
      frames: [
        { pageNumber: 1, dbSize: 0 },
        { pageNumber: 2, dbSize: 2 },
      ],
    });

    // Empty or invalid main DB
    expect(validateSqliteWalSnapshot(Buffer.alloc(0), goodWal)).toMatchObject({
      kind: "invalid",
    });
    expect(validateSqliteWalSnapshot(Buffer.alloc(50), goodWal)).toMatchObject({
      kind: "invalid",
    });
    const badMagicMain = Buffer.from(main);
    badMagicMain[0] = 0;
    expect(validateSqliteWalSnapshot(badMagicMain, undefined)).toMatchObject({
      kind: "invalid",
    });
    expect(validateSqliteWalSnapshot(badMagicMain, goodWal)).toMatchObject({
      kind: "invalid",
    });
    const badPageSizeMain = Buffer.from(main);
    badPageSizeMain.writeUInt16BE(513, 16);
    expect(validateSqliteWalSnapshot(badPageSizeMain, goodWal)).toMatchObject({
      kind: "invalid",
    });
    const unalignedMain = Buffer.concat([main, Buffer.alloc(10)]);
    expect(validateSqliteWalSnapshot(unalignedMain, goodWal)).toMatchObject({
      kind: "invalid",
    });
    const truncatedMain = makeMainDb(512, 2, { headerDbPages: 5 });
    expect(validateSqliteWalSnapshot(truncatedMain, goodWal)).toMatchObject({
      kind: "invalid",
    });

    // Non-WAL-mode main DB with committed WAL frames
    const rollbackMain = makeMainDb(512, 2, { walMode: false });
    expect(validateSqliteWalSnapshot(rollbackMain, goodWal)).toMatchObject({
      kind: "invalid",
    });

    // WAL header failures
    expect(
      validateSqliteWalSnapshot(main, goodWal.subarray(0, 31)),
    ).toMatchObject({ kind: "invalid" });

    const mutateWal = (fn: (b: Buffer) => void) => {
      const copy = Buffer.from(goodWal);
      fn(copy);
      return validateSqliteWalSnapshot(main, copy);
    };
    expect(mutateWal((b) => b.writeUInt32BE(0x12345678, 0))).toMatchObject({
      kind: "invalid",
    });
    expect(mutateWal((b) => b.writeUInt32BE(3007001, 4))).toMatchObject({
      kind: "invalid",
    });
    expect(mutateWal((b) => b.writeUInt32BE(1024, 8))).toMatchObject({
      kind: "invalid",
    });
    // BUG-032 vectors: header salt byte 16, header checksum byte 24, frame data length-10
    expect(
      mutateWal((b) => {
        b[16]! ^= 0xff;
      }),
    ).toMatchObject({ kind: "invalid" });
    expect(
      mutateWal((b) => {
        b[24]! ^= 0xff;
      }),
    ).toMatchObject({ kind: "invalid" });
    expect(
      mutateWal((b) => {
        b[b.length - 10]! ^= 0xff;
      }),
    ).toMatchObject({ kind: "invalid" });

    // Torn trailing frame
    expect(
      validateSqliteWalSnapshot(main, goodWal.subarray(0, goodWal.length - 7)),
    ).toMatchObject({ kind: "invalid" });

    // Frame salt mismatch with checkpointSeq=0
    expect(
      mutateWal((b) => {
        b[32 + 8]! ^= 0x01;
      }),
    ).toMatchObject({ kind: "invalid" });

    // Invalid pageNumber (0 or out of bounds) and implausible commit dbSize
    const badPageWal = buildWal({
      pageSize: 512,
      frames: [{ pageNumber: 0, dbSize: 2 }],
    });
    expect(validateSqliteWalSnapshot(main, badPageWal)).toMatchObject({
      kind: "invalid",
    });

    const badCommitSizeWal = buildWal({
      pageSize: 512,
      frames: [{ pageNumber: 2, dbSize: 100 }],
    });
    expect(validateSqliteWalSnapshot(main, badCommitSizeWal)).toMatchObject({
      kind: "invalid",
    });

    // Out-of-order / invalid prior-generation tail
    const outOfOrderTail = buildWal({
      pageSize: 512,
      checkpointSeq: 3,
      salt1: 10,
      salt2: 0x1111,
      frames: [
        { pageNumber: 1, dbSize: 2 },
        { pageNumber: 1, dbSize: 2, salt1: 8, salt2: 0x2222, seed: [1, 2] },
        { pageNumber: 1, dbSize: 2, salt1: 9, salt2: 0x3333, seed: [3, 4] },
      ],
    });
    expect(validateSqliteWalSnapshot(main, outOfOrderTail)).toMatchObject({
      kind: "invalid",
    });

    const inconsistentSalt2Tail = buildWal({
      pageSize: 512,
      checkpointSeq: 2,
      salt1: 10,
      salt2: 0x1111,
      frames: [
        { pageNumber: 1, dbSize: 2 },
        { pageNumber: 1, dbSize: 2, salt1: 9, salt2: 0x2222, seed: [1, 2] },
        { pageNumber: 1, dbSize: 2, salt1: 9, salt2: 0x3333, seed: [3, 4] },
      ],
    });
    expect(
      validateSqliteWalSnapshot(main, inconsistentSalt2Tail),
    ).toMatchObject({ kind: "invalid" });

    const badTailPage = buildWal({
      pageSize: 512,
      checkpointSeq: 2,
      salt1: 10,
      salt2: 0x1111,
      frames: [
        { pageNumber: 1, dbSize: 2 },
        { pageNumber: 0, dbSize: 2, salt1: 9, salt2: 0x2222, seed: [1, 2] },
      ],
    });
    expect(validateSqliteWalSnapshot(main, badTailPage)).toMatchObject({
      kind: "invalid",
    });

    const sameSalt2Tail = buildWal({
      pageSize: 512,
      checkpointSeq: 2,
      salt1: 10,
      salt2: 0x1111,
      frames: [
        { pageNumber: 1, dbSize: 2 },
        { pageNumber: 1, dbSize: 2, salt1: 9, salt2: 0x1111, seed: [1, 2] },
      ],
    });
    expect(validateSqliteWalSnapshot(main, sameSalt2Tail)).toMatchObject({
      kind: "invalid",
    });

    // Budget exceeded & abort signal
    expect(
      validateSqliteWalSnapshot(main, goodWal, { maxBytes: 100 }),
    ).toMatchObject({ kind: "blocked" });

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    expect(() =>
      validateSqliteWalSnapshot(main, goodWal, { signal: aborted.signal }),
    ).toThrow("cancelled");

    // Abort honored inside multi-frame loop (>= 64 frames)
    const manyFrames = buildWal({
      pageSize: 512,
      frames: Array.from({ length: 70 }, () => ({ pageNumber: 1, dbSize: 2 })),
    });
    const controller = new AbortController();
    let checks = 0;
    const abortingSignal = {
      aborted: false,
      reason: undefined,
      throwIfAborted() {
        checks++;
        if (checks >= 2) throw new Error("aborted mid-walk");
      },
    } as unknown as AbortSignal;
    expect(controller.signal.aborted).toBe(false);
    expect(() =>
      validateSqliteWalSnapshot(main, manyFrames, { signal: abortingSignal }),
    ).toThrow("aborted mid-walk");
  });

  it("accepts multi-generation recycled WALs whose salt deltas exceed checkpointSeq (BUG-037 exact geometry)", () => {
    const pageSize = 4096;
    const main = makeMainDb(pageSize, 2071);
    const headerSalt1 = 0x3e0c5fe4;
    const headerSalt2 = 0x2bcd1ab8;

    const currentCommits = new Set([2, 4, 6, 8, 9]);
    const frames: SyntheticFrameSpec[] = [];
    for (let f = 1; f <= 9; f++) {
      frames.push({
        pageNumber: 2,
        dbSize: currentCommits.has(f) ? 2071 : 0,
        fillByte: f & 0xff,
      });
    }

    const staleRuns: readonly {
      readonly start: number;
      readonly end: number;
      readonly salt1: number;
      readonly salt2: number;
    }[] = [
      { start: 10, end: 1008, salt1: 0x3e0c5fe3, salt2: 0xaa6f17da },
      { start: 1009, end: 1012, salt1: 0x3e0c5fda, salt2: 0xbe691451 },
      { start: 1013, end: 1017, salt1: 0x3e0c5fc3, salt2: 0x75ed5d59 },
      { start: 1018, end: 1019, salt1: 0x3e0c5b6a, salt2: 0xa36347dc },
      { start: 1020, end: 1020, salt1: 0x3e0c5b5b, salt2: 0x7e33d563 },
      { start: 1021, end: 1021, salt1: 0x3e0c5adc, salt2: 0x43cca3e7 },
      { start: 1022, end: 1022, salt1: 0x3e0c5abc, salt2: 0x26d13f5c },
      { start: 1023, end: 1026, salt1: 0x3e0c5a7a, salt2: 0x5dee4a83 },
    ];

    for (let idx = 0; idx < staleRuns.length; idx++) {
      const run = staleRuns[idx]!;
      const k = idx + 1;
      for (let f = run.start; f <= run.end; f++) {
        frames.push({
          pageNumber: 2,
          dbSize: f === run.end ? 2071 : 0,
          fillByte: (k * 17 + f) & 0xff,
          salt1: run.salt1,
          salt2: run.salt2,
          ...(f === run.start
            ? { seed: [k, k + 100] as [number, number] }
            : {}),
        });
      }
    }

    const wal = buildWal({
      pageSize,
      checkpointSeq: 4,
      salt1: headerSalt1,
      salt2: headerSalt2,
      frames,
    });
    const result = validateSqliteWalSnapshot(main, wal);
    expect(result.kind).toBe("valid");
    if (result.kind !== "valid") return;
    expect(result.committedFrameCount).toBe(9);
    expect(result.committedDbPages).toBe(2071);
    expect(result.recycledPriorGenerationFrames).toBe(1017);
    expect(result.committedWalBytes?.byteLength).toBe(37112);
    expect(
      Buffer.from(result.committedWalBytes!).equals(wal.subarray(0, 37112)),
    ).toBe(true);

    // Small incident-index variant: current 1-2, d=1 through 1001, d=10 at 1002-1003.
    const variantFrames: SyntheticFrameSpec[] = [
      { pageNumber: 2, dbSize: 0, fillByte: 1 },
      { pageNumber: 2, dbSize: 2071, fillByte: 2 },
    ];
    for (let f = 3; f <= 1001; f++) {
      variantFrames.push({
        pageNumber: 2,
        dbSize: f === 1001 ? 2071 : 0,
        fillByte: f & 0xff,
        salt1: 0x3e0c5fe3,
        salt2: 0xaa6f17da,
        ...(f === 3 ? { seed: [1, 101] as [number, number] } : {}),
      });
    }
    for (let f = 1002; f <= 1003; f++) {
      variantFrames.push({
        pageNumber: 2,
        dbSize: f === 1003 ? 2071 : 0,
        fillByte: f & 0xff,
        salt1: 0x3e0c5fda,
        salt2: 0xbe691451,
        ...(f === 1002 ? { seed: [2, 102] as [number, number] } : {}),
      });
    }
    const variantWal = buildWal({
      pageSize,
      checkpointSeq: 4,
      salt1: headerSalt1,
      salt2: headerSalt2,
      frames: variantFrames,
    });
    expect(validateSqliteWalSnapshot(main, variantWal)).toMatchObject({
      kind: "valid",
      committedFrameCount: 2,
      committedDbPages: 2071,
      recycledPriorGenerationFrames: 1001,
    });
  });

  it.each([false, true])(
    "validates unsigned salt1 wrap, skipped generations, and d=1 boundary witnesses across both endiannesses (BUG-037, BE=%s)",
    (bigEndianChecksum) => {
      const pageSize = 512;
      const frameSize = 24 + pageSize;
      const main = makeMainDb(pageSize, 3);
      main.fill(0xaa, pageSize, pageSize * 2);

      const headerSalt1 = 1;
      const headerSalt2 = 0x10000001;
      const d3Salt1 = 0xfffffffe;
      const d3Salt2 = 0x20000002;
      const d17Salt1 = 0xfffffff0;
      const d17Salt2 = 0x30000003;

      const wal = buildWal({
        pageSize,
        bigEndianChecksum,
        checkpointSeq: 1,
        salt1: headerSalt1,
        salt2: headerSalt2,
        frames: [
          { pageNumber: 3, dbSize: 3, fillByte: 0x11 },
          { pageNumber: 3, dbSize: 0, fillByte: 0x12 },
          {
            pageNumber: 2,
            dbSize: 0,
            fillByte: 0x21,
            salt1: d3Salt1,
            salt2: d3Salt2,
            seed: [1, 101],
          },
          {
            pageNumber: 2,
            dbSize: 3,
            fillByte: 0x22,
            salt1: d3Salt1,
            salt2: d3Salt2,
          },
          {
            pageNumber: 2,
            dbSize: 0,
            fillByte: 0x31,
            salt1: d17Salt1,
            salt2: d17Salt2,
            seed: [2, 102],
          },
          {
            pageNumber: 2,
            dbSize: 3,
            fillByte: 0x32,
            salt1: d17Salt1,
            salt2: d17Salt2,
          },
        ],
      });

      const res = validateSqliteWalSnapshot(main, wal);
      expect(res.kind).toBe("valid");
      if (res.kind !== "valid") return;
      expect(res.committedFrameCount).toBe(1);
      expect(res.recycledPriorGenerationFrames).toBe(4);
      expect(res.committedWalBytes?.byteLength).toBe(568);
      expect(
        Buffer.from(res.committedWalBytes!).equals(wal.subarray(0, 568)),
      ).toBe(true);

      // d=1 then d=17 with page 2 in main matching first d=1 payload and no later page 2 in d=1.
      const d1Salt1 = 0;
      const d1Salt2 = 0x20000002;
      const d1ThenD17 = buildWal({
        pageSize,
        bigEndianChecksum,
        checkpointSeq: 1,
        salt1: headerSalt1,
        salt2: headerSalt2,
        frames: [
          { pageNumber: 3, dbSize: 3, fillByte: 0x11 },
          { pageNumber: 3, dbSize: 0, fillByte: 0x12 },
          {
            pageNumber: 2,
            dbSize: 0,
            fillByte: 0xaa,
            salt1: d1Salt1,
            salt2: d1Salt2,
            seed: [1, 101],
          },
          {
            pageNumber: 3,
            dbSize: 3,
            fillByte: 0x44,
            salt1: d1Salt1,
            salt2: d1Salt2,
          },
          {
            pageNumber: 2,
            dbSize: 0,
            fillByte: 0x51,
            salt1: d17Salt1,
            salt2: d17Salt2,
            seed: [2, 102],
          },
          {
            pageNumber: 2,
            dbSize: 3,
            fillByte: 0x52,
            salt1: d17Salt1,
            salt2: d17Salt2,
          },
        ],
      });
      expect(validateSqliteWalSnapshot(main, d1ThenD17)).toMatchObject({
        kind: "valid",
        committedFrameCount: 1,
        recycledPriorGenerationFrames: 4,
      });

      const corruptBoundary = Buffer.from(d1ThenD17);
      corruptBoundary[32 + 2 * frameSize + 24 + 100]! ^= 0xff;
      expect(validateSqliteWalSnapshot(main, corruptBoundary)).toMatchObject({
        kind: "invalid",
      });

      // Supersede page 2 later in d=1 -> valid even when first d=1 frame differs from main.
      const supersededD1 = buildWal({
        pageSize,
        bigEndianChecksum,
        checkpointSeq: 1,
        salt1: headerSalt1,
        salt2: headerSalt2,
        frames: [
          { pageNumber: 3, dbSize: 3, fillByte: 0x11 },
          { pageNumber: 3, dbSize: 0, fillByte: 0x12 },
          {
            pageNumber: 2,
            dbSize: 0,
            fillByte: 0xbb,
            salt1: d1Salt1,
            salt2: d1Salt2,
            seed: [1, 101],
          },
          {
            pageNumber: 2,
            dbSize: 3,
            fillByte: 0xaa,
            salt1: d1Salt1,
            salt2: d1Salt2,
          },
          {
            pageNumber: 2,
            dbSize: 0,
            fillByte: 0x51,
            salt1: d17Salt1,
            salt2: d17Salt2,
            seed: [2, 102],
          },
          {
            pageNumber: 2,
            dbSize: 3,
            fillByte: 0x52,
            salt1: d17Salt1,
            salt2: d17Salt2,
          },
        ],
      });
      expect(validateSqliteWalSnapshot(main, supersededD1)).toMatchObject({
        kind: "valid",
        committedFrameCount: 1,
        recycledPriorGenerationFrames: 4,
      });
    },
  );

  it("fails closed on every multi-generation tail mutation and active-frame salt relabeling (BUG-037)", () => {
    const pageSize = 512;
    const frameSize = 24 + pageSize;
    const main = makeMainDb(pageSize, 3);
    main.fill(0xaa, pageSize, pageSize * 2);

    const headerSalt1 = 1;
    const headerSalt2 = 0x10000001;
    const d3Salt1 = 0xfffffffe;
    const d3Salt2 = 0x20000002;
    const d17Salt1 = 0xfffffff0;
    const d17Salt2 = 0x30000003;

    const baseWal = buildWal({
      pageSize,
      checkpointSeq: 1,
      salt1: headerSalt1,
      salt2: headerSalt2,
      frames: [
        { pageNumber: 3, dbSize: 3, fillByte: 0x11 },
        { pageNumber: 3, dbSize: 0, fillByte: 0x12 },
        {
          pageNumber: 2,
          dbSize: 0,
          fillByte: 0x21,
          salt1: d3Salt1,
          salt2: d3Salt2,
          seed: [1, 101],
        },
        {
          pageNumber: 2,
          dbSize: 3,
          fillByte: 0x22,
          salt1: d3Salt1,
          salt2: d3Salt2,
        },
        {
          pageNumber: 2,
          dbSize: 0,
          fillByte: 0x31,
          salt1: d17Salt1,
          salt2: d17Salt2,
          seed: [2, 102],
        },
        {
          pageNumber: 2,
          dbSize: 3,
          fillByte: 0x32,
          salt1: d17Salt1,
          salt2: d17Salt2,
        },
      ],
    });

    const mutate = (fn: (b: Buffer) => void) => {
      const copy = Buffer.from(baseWal);
      fn(copy);
      return validateSqliteWalSnapshot(main, copy);
    };

    // Flip payload +100 in active (frame 1), second d=3 (frame 4), and second d=17 (frame 6).
    for (const frameNum of [1, 4, 6]) {
      const res = mutate((b) => {
        b[32 + (frameNum - 1) * frameSize + 24 + 100]! ^= 0xff;
      });
      expect(res.kind).toBe("invalid");
      if (res.kind === "invalid") {
        expect(res.reason).toContain(`frame ${String(frameNum)}`);
      }
    }

    // Change salt2 inside a run (frame 4).
    expect(
      mutate((b) => {
        b.writeUInt32BE(0x99999999, 32 + 3 * frameSize + 12);
      }),
    ).toMatchObject({ kind: "invalid" });

    // Return to current salts in tail (frame 5).
    expect(
      mutate((b) => {
        b.writeUInt32BE(headerSalt1, 32 + 4 * frameSize + 8);
        b.writeUInt32BE(headerSalt2, 32 + 4 * frameSize + 12);
      }),
    ).toMatchObject({ kind: "invalid" });

    // Reverse run ages (frame 5 d=2 < prevDelta=3).
    expect(
      mutate((b) => {
        b.writeUInt32BE(0xffffffff, 32 + 4 * frameSize + 8);
      }),
    ).toMatchObject({ kind: "invalid" });

    // Page 0 in tail (frame 5).
    expect(
      mutate((b) => {
        b.writeUInt32BE(0, 32 + 4 * frameSize);
      }),
    ).toMatchObject({ kind: "invalid" });

    // Truncate one byte.
    expect(
      validateSqliteWalSnapshot(main, baseWal.subarray(0, baseWal.length - 1)),
    ).toMatchObject({ kind: "invalid" });

    // Remove current commit via builder -> blocked.
    const noCurrentCommit = buildWal({
      pageSize,
      checkpointSeq: 1,
      salt1: headerSalt1,
      salt2: headerSalt2,
      frames: [
        { pageNumber: 3, dbSize: 0, fillByte: 0x11 },
        {
          pageNumber: 2,
          dbSize: 3,
          fillByte: 0x21,
          salt1: d3Salt1,
          salt2: d3Salt2,
          seed: [1, 101],
        },
      ],
    });
    expect(validateSqliteWalSnapshot(main, noCurrentCommit)).toMatchObject({
      kind: "blocked",
    });

    // Continuation guard: replace BOTH salts of the last active commit following an earlier commit
    // with a plausible d=17 pair without changing its stored checksum -> invalid.
    const twoActiveCommits = buildWal({
      pageSize,
      checkpointSeq: 1,
      salt1: headerSalt1,
      salt2: headerSalt2,
      frames: [
        { pageNumber: 3, dbSize: 3, fillByte: 0x11 },
        { pageNumber: 2, dbSize: 3, fillByte: 0x22 },
      ],
    });
    const relabeled = Buffer.from(twoActiveCommits);
    relabeled.writeUInt32BE(d17Salt1, 32 + frameSize + 8);
    relabeled.writeUInt32BE(d17Salt2, 32 + frameSize + 12);
    expect(validateSqliteWalSnapshot(main, relabeled)).toMatchObject({
      kind: "invalid",
    });
  });
});

describe("withStableSqliteSnapshot capture guards", { tags: ["mock"] }, () => {
  const file = "mock-state.sqlite";

  beforeEach(() => {
    fsMock.active = true;
    fsMock.lstat.mockReset();
    fsMock.readFile.mockReset();
    fsMock.mkdtemp.mockReset();
    fsMock.writeFile.mockReset();
    fsMock.chmod.mockReset();
    fsMock.rm.mockReset();
    fsMock.rm.mockResolvedValue(undefined);
    fsMock.chmod.mockResolvedValue(undefined);
    fsMock.writeFile.mockResolvedValue(undefined);
  });

  afterEach(() => {
    fsMock.active = false;
  });

  function statSize(size: number) {
    return { size } as unknown as Awaited<ReturnType<typeof FsPromises.lstat>>;
  }

  function enoent() {
    return Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  }

  it("blocks when snapshot bytes keep changing across all retry attempts", async () => {
    const a = makeMainDb(512, 1);
    const b = makeMainDb(512, 1);
    b[400] = 1;
    let reads = 0;
    fsMock.lstat.mockImplementation((path) => {
      if (String(path) === file) return Promise.resolve(statSize(512));
      return Promise.reject(enoent());
    });
    fsMock.readFile.mockImplementation(() => {
      reads++;
      return Promise.resolve(reads % 2 === 1 ? a : b);
    });

    await expect(
      withStableSqliteSnapshot(file, "State", undefined, () => "ok"),
    ).rejects.toMatchObject({ code: "STATE_SNAPSHOT_BUSY" });
    expect(fsMock.mkdtemp).not.toHaveBeenCalled();
  });

  it("retries when a WAL sidecar disappears mid-capture and cleans up temp copy on failure", async () => {
    const main = makeMainDb(512, 1);
    let walReadCount = 0;
    fsMock.lstat.mockImplementation((path) => {
      const text = String(path);
      if (text === file) return Promise.resolve(statSize(main.length));
      if (text === `${file}-wal` && walReadCount === 0)
        return Promise.resolve(statSize(32));
      return Promise.reject(enoent());
    });
    fsMock.readFile.mockImplementation((path) => {
      const text = typeof path === "string" ? path : "";
      if (text === `${file}-wal`) {
        walReadCount++;
        return Promise.reject(enoent());
      }
      return Promise.resolve(main);
    });
    fsMock.mkdtemp.mockResolvedValue("mock-temp-snapshot");
    fsMock.writeFile.mockRejectedValueOnce(new Error("disk full"));

    await expect(
      withStableSqliteSnapshot(file, "State", undefined, () => "ok"),
    ).rejects.toThrow("disk full");
    expect(fsMock.rm).toHaveBeenCalledWith("mock-temp-snapshot", {
      recursive: true,
      force: true,
    });
  });

  it("blocks when actual read buffer exceeds the snapshot budget post-lstat", async () => {
    const oversized = makeMainDb(512, 2);
    fsMock.lstat.mockImplementation((path) => {
      if (String(path) === file) return Promise.resolve(statSize(100));
      return Promise.reject(enoent());
    });
    fsMock.readFile.mockResolvedValue(oversized);

    await expect(
      withStableSqliteSnapshot(file, "State", undefined, () => "ok", {
        maxBytes: 512,
      }),
    ).rejects.toMatchObject({ code: "STATE_SNAPSHOT_BUSY" });
    expect(fsMock.mkdtemp).not.toHaveBeenCalled();
  });

  it("honors abort signal before reading files", async () => {
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));
    await expect(
      withStableSqliteSnapshot(file, "State", controller.signal, () => "ok"),
    ).rejects.toThrow("user cancelled");
    expect(fsMock.readFile).not.toHaveBeenCalled();
  });
});

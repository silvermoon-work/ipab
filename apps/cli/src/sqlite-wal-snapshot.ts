export const MAX_SQLITE_SNAPSHOT_BYTES = 256 * 1024 * 1024;

const SQLITE_HEADER_MAGIC = "SQLite format 3\0";
const SQLITE_HEADER_BYTES = 100;
const WAL_HEADER_BYTES = 32;
const WAL_FRAME_HEADER_BYTES = 24;
const WAL_MAGIC_LE_CHECKSUM = 0x377f0682;
const WAL_MAGIC_BE_CHECKSUM = 0x377f0683;
const WAL_FORMAT_VERSION = 3007000;
const ABORT_CHECK_INTERVAL_FRAMES = 64;

export interface SqliteWalSnapshotValid {
  readonly kind: "valid";
  readonly pageSize: number;
  readonly mainPageCount: number;
  readonly committedFrameCount: number;
  readonly committedDbPages: number;
  readonly committedWalBytes: Uint8Array | undefined;
  readonly recycledPriorGenerationFrames: number;
}

export type SqliteWalSnapshotValidation =
  | { readonly kind: "empty-base" }
  | SqliteWalSnapshotValid
  | { readonly kind: "invalid"; readonly reason: string }
  | { readonly kind: "blocked"; readonly reason: string };

export interface ValidateSqliteWalSnapshotOptions {
  readonly signal?: AbortSignal;
  readonly maxBytes?: number;
}

export function walChecksumBytes(
  data: Uint8Array,
  start: number,
  length: number,
  bigEndian: boolean,
  seedS0: number,
  seedS1: number,
): [number, number] {
  if (
    length < 0 ||
    length % 8 !== 0 ||
    start < 0 ||
    start + length > data.byteLength
  ) {
    throw new RangeError(
      "WAL checksum slice must be 8-byte aligned and within bounds.",
    );
  }
  let s0 = seedS0 >>> 0;
  let s1 = seedS1 >>> 0;
  const view = new DataView(data.buffer, data.byteOffset + start, length);
  const littleEndian = !bigEndian;
  for (let offset = 0; offset < length; offset += 8) {
    const x0 = view.getUint32(offset, littleEndian);
    const x1 = view.getUint32(offset + 4, littleEndian);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

interface ParsedMainHeader {
  readonly pageSize: number;
  readonly mainPageCount: number;
  readonly walMode: boolean;
}

function parseSqliteMainHeader(
  main: Buffer,
): ParsedMainHeader | { readonly error: string } {
  if (main.length < SQLITE_HEADER_BYTES) {
    return { error: "Main SQLite database header is truncated." };
  }
  if (main.toString("latin1", 0, 16) !== SQLITE_HEADER_MAGIC) {
    return { error: "Main file does not start with a valid SQLite header." };
  }
  const rawPageSize = main.readUInt16BE(16);
  const pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    return { error: "Main SQLite database declares an invalid page size." };
  }
  if (main.length < pageSize || main.length % pageSize !== 0) {
    return {
      error: "Main SQLite database size is not aligned to its page size.",
    };
  }
  const mainPageCount = main.length / pageSize;
  const headerDbPages = main.readUInt32BE(28);
  if (headerDbPages > mainPageCount) {
    return {
      error: "Main SQLite database is shorter than its declared page count.",
    };
  }
  const walMode = main[18] === 2 && main[19] === 2;
  return { pageSize, mainPageCount, walMode };
}

export function validateSqliteWalSnapshot(
  main: Buffer,
  wal: Buffer | undefined,
  options: ValidateSqliteWalSnapshotOptions = {},
): SqliteWalSnapshotValidation {
  const signal = options.signal;
  const maxBytes = options.maxBytes ?? MAX_SQLITE_SNAPSHOT_BYTES;
  signal?.throwIfAborted();

  if (main.length > maxBytes || (wal !== undefined && wal.length > maxBytes)) {
    return {
      kind: "blocked",
      reason: "Database snapshot exceeds the per-file diagnostic budget.",
    };
  }

  if (wal === undefined || wal.length === 0) {
    if (main.length === 0) {
      return { kind: "empty-base" };
    }
    const parsedMain = parseSqliteMainHeader(main);
    if ("error" in parsedMain) {
      return { kind: "invalid", reason: parsedMain.error };
    }
    return {
      kind: "valid",
      pageSize: parsedMain.pageSize,
      mainPageCount: parsedMain.mainPageCount,
      committedFrameCount: 0,
      committedDbPages: parsedMain.mainPageCount,
      committedWalBytes: undefined,
      recycledPriorGenerationFrames: 0,
    };
  }

  if (main.length === 0) {
    return {
      kind: "invalid",
      reason:
        "Nonempty WAL cannot be validated without a usable main database.",
    };
  }

  const parsedMain = parseSqliteMainHeader(main);
  if ("error" in parsedMain) {
    return { kind: "invalid", reason: parsedMain.error };
  }
  const { pageSize, mainPageCount, walMode } = parsedMain;

  if (wal.length < WAL_HEADER_BYTES) {
    return { kind: "invalid", reason: "WAL header is truncated." };
  }

  const magic = wal.readUInt32BE(0);
  if (magic !== WAL_MAGIC_LE_CHECKSUM && magic !== WAL_MAGIC_BE_CHECKSUM) {
    return { kind: "invalid", reason: "WAL header magic number is invalid." };
  }
  const bigEndianChecksum = magic === WAL_MAGIC_BE_CHECKSUM;

  const format = wal.readUInt32BE(4);
  if (format !== WAL_FORMAT_VERSION) {
    return { kind: "invalid", reason: "WAL format version is unsupported." };
  }

  const walPageSize = wal.readUInt32BE(8);
  if (walPageSize !== pageSize) {
    return {
      kind: "invalid",
      reason: "WAL page size does not match the main database page size.",
    };
  }

  const checkpointSeq = wal.readUInt32BE(12);
  const headerSalt1 = wal.readUInt32BE(16);
  const headerSalt2 = wal.readUInt32BE(20);
  const storedHeaderS0 = wal.readUInt32BE(24);
  const storedHeaderS1 = wal.readUInt32BE(28);
  const [computedHeaderS0, computedHeaderS1] = walChecksumBytes(
    wal,
    0,
    24,
    bigEndianChecksum,
    0,
    0,
  );
  if (
    computedHeaderS0 !== storedHeaderS0 ||
    computedHeaderS1 !== storedHeaderS1
  ) {
    return { kind: "invalid", reason: "WAL header checksum mismatch." };
  }

  const frameSize = WAL_FRAME_HEADER_BYTES + pageSize;
  const framesBytes = wal.length - WAL_HEADER_BYTES;
  if (framesBytes % frameSize !== 0) {
    return {
      kind: "invalid",
      reason: "WAL contains a truncated or torn frame.",
    };
  }

  const totalFrames = framesBytes / frameSize;
  if (totalFrames === 0) {
    return {
      kind: "valid",
      pageSize,
      mainPageCount,
      committedFrameCount: 0,
      committedDbPages: mainPageCount,
      committedWalBytes: undefined,
      recycledPriorGenerationFrames: 0,
    };
  }

  const maxPlausiblePages = mainPageCount + totalFrames;
  let runningS0 = storedHeaderS0;
  let runningS1 = storedHeaderS1;
  let lastCommitFrame = 0;
  let lastCommitDbPages = mainPageCount;
  let recycledPriorGenerationFrames = 0;

  for (let frameIndex = 1; frameIndex <= totalFrames; frameIndex++) {
    if (frameIndex % ABORT_CHECK_INTERVAL_FRAMES === 0) {
      signal?.throwIfAborted();
    }
    const offset = WAL_HEADER_BYTES + (frameIndex - 1) * frameSize;
    const pageNumber = wal.readUInt32BE(offset);
    const dbSize = wal.readUInt32BE(offset + 4);
    const frameSalt1 = wal.readUInt32BE(offset + 8);
    const frameSalt2 = wal.readUInt32BE(offset + 12);
    const storedFrameS0 = wal.readUInt32BE(offset + 16);
    const storedFrameS1 = wal.readUInt32BE(offset + 20);

    if (frameSalt1 === headerSalt1 && frameSalt2 === headerSalt2) {
      [runningS0, runningS1] = walChecksumBytes(
        wal,
        offset,
        8,
        bigEndianChecksum,
        runningS0,
        runningS1,
      );
      [runningS0, runningS1] = walChecksumBytes(
        wal,
        offset + WAL_FRAME_HEADER_BYTES,
        pageSize,
        bigEndianChecksum,
        runningS0,
        runningS1,
      );
      if (runningS0 !== storedFrameS0 || runningS1 !== storedFrameS1) {
        return {
          kind: "invalid",
          reason: `WAL frame ${String(frameIndex)} checksum mismatch.`,
        };
      }
      if (pageNumber < 1 || pageNumber > maxPlausiblePages) {
        return {
          kind: "invalid",
          reason: `WAL frame ${String(frameIndex)} references an invalid page number.`,
        };
      }
      if (dbSize > 0) {
        if (dbSize > mainPageCount + frameIndex || pageNumber > dbSize) {
          return {
            kind: "invalid",
            reason: `WAL commit frame ${String(frameIndex)} declares an implausible database size.`,
          };
        }
        lastCommitFrame = frameIndex;
        lastCommitDbPages = dbSize;
      }
      continue;
    }

    if (checkpointSeq === 0) {
      return {
        kind: "invalid",
        reason: `WAL frame ${String(frameIndex)} salt does not match the WAL header.`,
      };
    }

    const boundaryDelta = (headerSalt1 - frameSalt1) >>> 0;
    if (boundaryDelta > checkpointSeq) {
      let [contS0, contS1] = walChecksumBytes(
        wal,
        offset,
        8,
        bigEndianChecksum,
        runningS0,
        runningS1,
      );
      [contS0, contS1] = walChecksumBytes(
        wal,
        offset + WAL_FRAME_HEADER_BYTES,
        pageSize,
        bigEndianChecksum,
        contS0,
        contS1,
      );
      if (contS0 === storedFrameS0 && contS1 === storedFrameS1) {
        return {
          kind: "invalid",
          reason: `WAL frame ${String(frameIndex)} checksum matches active rolling chain despite mismatched salts.`,
        };
      }
    }

    let prevDelta = 0;
    let prevSalt1: number | undefined;
    let prevSalt2: number | undefined;
    let prevS0 = 0;
    let prevS1 = 0;
    let delta1LastCommit = 0;
    for (let tailIndex = frameIndex; tailIndex <= totalFrames; tailIndex++) {
      if (tailIndex % ABORT_CHECK_INTERVAL_FRAMES === 0) {
        signal?.throwIfAborted();
      }
      const tailOffset = WAL_HEADER_BYTES + (tailIndex - 1) * frameSize;
      const tailPage = wal.readUInt32BE(tailOffset);
      const tailDbSize = wal.readUInt32BE(tailOffset + 4);
      const tailSalt1 = wal.readUInt32BE(tailOffset + 8);
      const tailSalt2 = wal.readUInt32BE(tailOffset + 12);
      const tailS0 = wal.readUInt32BE(tailOffset + 16);
      const tailS1 = wal.readUInt32BE(tailOffset + 20);

      if (
        tailPage < 1 ||
        tailPage > maxPlausiblePages ||
        tailDbSize > maxPlausiblePages
      ) {
        return {
          kind: "invalid",
          reason: `WAL recycled tail frame ${String(tailIndex)} has invalid page or size metadata.`,
        };
      }

      const delta = (headerSalt1 - tailSalt1) >>> 0;
      // A writer's checkpoint counter need not span older surviving WAL slots.
      // Compare unsigned salt ages to each other, not to checkpointSeq.
      if (delta === 0 || tailSalt2 === headerSalt2) {
        return {
          kind: "invalid",
          reason: `WAL frame ${String(tailIndex)} salt does not match the WAL header or a valid prior generation.`,
        };
      }
      if (delta < prevDelta) {
        return {
          kind: "invalid",
          reason: `WAL recycled tail frame ${String(tailIndex)} has out-of-order generation salts.`,
        };
      }
      if (prevSalt1 !== undefined && tailSalt1 === prevSalt1) {
        if (tailSalt2 !== prevSalt2) {
          return {
            kind: "invalid",
            reason: `WAL recycled tail frame ${String(tailIndex)} has inconsistent generation salts.`,
          };
        }
        let [chainS0, chainS1] = walChecksumBytes(
          wal,
          tailOffset,
          8,
          bigEndianChecksum,
          prevS0,
          prevS1,
        );
        [chainS0, chainS1] = walChecksumBytes(
          wal,
          tailOffset + WAL_FRAME_HEADER_BYTES,
          pageSize,
          bigEndianChecksum,
          chainS0,
          chainS1,
        );
        if (chainS0 !== tailS0 || chainS1 !== tailS1) {
          return {
            kind: "invalid",
            reason: `WAL recycled tail frame ${String(tailIndex)} checksum chain is invalid.`,
          };
        }
      }
      if (delta === 1 && tailDbSize > 0) {
        delta1LastCommit = tailIndex;
      }
      prevDelta = delta;
      prevSalt1 = tailSalt1;
      prevSalt2 = tailSalt2;
      prevS0 = tailS0;
      prevS1 = tailS1;
    }

    if (lastCommitFrame === 0) {
      return {
        kind: "blocked",
        reason:
          "WAL contains an ambiguous prior-generation suffix without a validated current commit; retry on a quiescent snapshot.",
      };
    }

    // Because SQLite overwrites the preceding generation's earlier frames
    // (destroying the rolling checksum seed for the first recycled frame),
    // cross-check an unoverwritten immediately-prior (delta === 1) committed
    // boundary frame directly against its checkpointed main database page.
    if (boundaryDelta === 1 && delta1LastCommit >= frameIndex) {
      const boundaryOffset = WAL_HEADER_BYTES + (frameIndex - 1) * frameSize;
      const boundaryPage = wal.readUInt32BE(boundaryOffset);
      if (boundaryPage <= mainPageCount) {
        let superseded = false;
        for (let cur = 1; cur < frameIndex; cur++) {
          const curOffset = WAL_HEADER_BYTES + (cur - 1) * frameSize;
          if (wal.readUInt32BE(curOffset) === boundaryPage) {
            superseded = true;
            break;
          }
        }
        if (!superseded) {
          for (let j = frameIndex; j <= delta1LastCommit; j++) {
            const jOffset = WAL_HEADER_BYTES + (j - 1) * frameSize;
            const jPage = wal.readUInt32BE(jOffset);
            const jDbSize = wal.readUInt32BE(jOffset + 4);
            if (
              (j > frameIndex && jPage === boundaryPage) ||
              (jDbSize > 0 && jDbSize < boundaryPage)
            ) {
              superseded = true;
              break;
            }
          }
        }
        if (!superseded) {
          const mainPage = main.subarray(
            (boundaryPage - 1) * pageSize,
            boundaryPage * pageSize,
          );
          const boundaryData = wal.subarray(
            boundaryOffset + WAL_FRAME_HEADER_BYTES,
            boundaryOffset + frameSize,
          );
          if (!mainPage.equals(boundaryData)) {
            return {
              kind: "invalid",
              reason: `WAL recycled tail frame ${String(frameIndex)} does not match its checkpointed main database page.`,
            };
          }
        }
      }
    }

    recycledPriorGenerationFrames = totalFrames - frameIndex + 1;
    break;
  }

  if (lastCommitFrame > 0) {
    if (!walMode) {
      return {
        kind: "invalid",
        reason:
          "Main database is not configured for WAL mode despite committed WAL frames.",
      };
    }
    return {
      kind: "valid",
      pageSize,
      mainPageCount,
      committedFrameCount: lastCommitFrame,
      committedDbPages: lastCommitDbPages,
      committedWalBytes: wal.subarray(
        0,
        WAL_HEADER_BYTES + lastCommitFrame * frameSize,
      ),
      recycledPriorGenerationFrames,
    };
  }

  return {
    kind: "valid",
    pageSize,
    mainPageCount,
    committedFrameCount: 0,
    committedDbPages: mainPageCount,
    committedWalBytes: undefined,
    recycledPriorGenerationFrames: 0,
  };
}

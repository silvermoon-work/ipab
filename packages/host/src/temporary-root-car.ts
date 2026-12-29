import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { Readable } from "node:stream";
import { HostFailureError, type CarRead } from "@ipab/host-client";
import * as cbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { base32 } from "multiformats/bases/base32";

export const MAX_BLOCK = 2 * 1024 * 1024;
export type CarBlock = { cid: CID; bytes: Uint8Array };
const rootRead = channel("ipab.temporary-root.car");

export function graphError(message: string): never {
  throw new HostFailureError({
    code: "content.invalidGraph",
    message,
    httpStatus: 422,
    detail: null,
  });
}

export function parseCid(value: unknown): CID {
  if (typeof value !== "string") {
    throw new HostFailureError({
      code: "protocol.invalidRequest",
      message: "Expected a CID.",
      httpStatus: 400,
      detail: null,
    });
  }
  try {
    const cid = CID.parse(value, base32);
    if (
      cid.version === 1 &&
      cid.toString() === value &&
      (cid.code === 0x55 || cid.code === 0x70) &&
      cid.multihash.code === 0x12 &&
      cid.multihash.size === 32
    )
      return cid;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  }
  throw new HostFailureError({
    code: "protocol.invalidRequest",
    message: "Expected a canonical UnixFS CID.",
    httpStatus: 400,
    detail: null,
  });
}

export class CarInput {
  private readonly iterator: AsyncIterator<Uint8Array>;
  private chunk = new Uint8Array(0) as Uint8Array<ArrayBufferLike>;
  private offset = 0;
  private priorBytes = 0;

  get consumedBytes() {
    return this.priorBytes + this.offset;
  }

  constructor(source: AsyncIterable<Uint8Array>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  async close() {
    this.chunk = new Uint8Array(0);
    await this.iterator.return?.();
  }

  private async available() {
    while (this.offset === this.chunk.length) {
      const next = await this.iterator.next();
      if (next.done) return false;
      this.priorBytes += this.offset;
      this.chunk = next.value;
      this.offset = 0;
    }
    return true;
  }

  private async record(
    limit: number,
    optional: boolean,
  ): Promise<Uint8Array | undefined> {
    if (!(await this.available())) {
      if (optional) return undefined;
      graphError("Truncated CAR.");
    }
    let length = 0;
    for (let shift = 0; ; shift += 7) {
      if (!(await this.available()) || shift > 21)
        graphError("Invalid CAR length.");
      const byte = this.chunk[this.offset++]!;
      length += (byte & 127) * 2 ** shift;
      if (byte < 128) {
        if (shift && byte === 0) graphError("Noncanonical CAR length.");
        break;
      }
    }
    if (!length || length > limit) graphError("CAR record outside limits.");
    const bytes = new Uint8Array(length);
    let written = 0;
    while (written < length) {
      if (!(await this.available())) graphError("Truncated CAR record.");
      const count = Math.min(length - written, this.chunk.length - this.offset);
      bytes.set(this.chunk.subarray(this.offset, this.offset + count), written);
      this.offset += count;
      written += count;
    }
    return bytes;
  }

  async root(): Promise<CID> {
    const bytes = (await this.record(4096, false))!;
    let header: unknown;
    try {
      header = cbor.decode(bytes);
    } catch {
      graphError("Invalid CAR header.");
    }
    if (
      !header ||
      typeof header !== "object" ||
      !("version" in header) ||
      header.version !== 1 ||
      !("roots" in header) ||
      !Array.isArray(header.roots) ||
      header.roots.length !== 1
    )
      graphError("Expected single-root CARv1.");
    const cid = CID.asCID(header.roots[0]);
    if (!cid) graphError("Invalid CAR root.");
    return parseCid(cid.toString());
  }

  async block(optional: boolean): Promise<CarBlock | undefined> {
    const data = await this.record(MAX_BLOCK + 64, optional);
    if (!data) return undefined;
    let cid: CID;
    let bytes: Uint8Array;
    try {
      [cid, bytes] = CID.decodeFirst(data);
    } catch {
      graphError("Invalid CAR block CID.");
    }
    parseCid(cid.toString());
    if (bytes.length > MAX_BLOCK) graphError("Oversize CAR block.");
    if (
      !createHash("sha256").update(bytes).digest().equals(cid.multihash.digest)
    ) {
      throw new HostFailureError({
        code: "content.digestMismatch",
        message: "Invalid CAR block digest.",
        httpStatus: 422,
        detail: null,
      });
    }
    return { cid, bytes };
  }
}

export async function readRootBlock(
  car: CarRead,
  expected: CID,
): Promise<CarBlock> {
  const input = new CarInput(car.bytes);
  try {
    const block = await firstBlock(input, expected);
    if (rootRead.hasSubscribers)
      rootRead.publish({
        phase: "parsed",
        cid: expected.toString(),
        consumedBytes: input.consumedBytes,
      });
    return block;
  } finally {
    car.cancel();
    if (rootRead.hasSubscribers)
      rootRead.publish({ phase: "cancelled", cid: expected.toString() });
    await input.close();
  }
}

async function firstBlock(input: CarInput, expected: CID): Promise<CarBlock> {
  if (!(await input.root()).equals(expected))
    graphError("Unexpected CAR root.");
  const block = await input.block(false);
  if (!block?.cid.equals(expected))
    graphError("Target CAR record must come first.");
  return block;
}

export async function peekRootBlock(
  car: CarRead,
  expected: CID,
  signal: AbortSignal,
) {
  const iterator = car.bytes[Symbol.asyncIterator]();
  const prefix: Uint8Array[] = [];
  const input = new CarInput(
    (async function* () {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        prefix.push(next.value);
        yield next.value;
      }
    })(),
  );
  try {
    const block = await firstBlock(input, expected);
    // Replay the original bytes, including any tail in the last buffered chunk.
    const bytes = (async function* () {
      try {
        for (const chunk of prefix) {
          signal.throwIfAborted();
          yield chunk;
        }
        prefix.length = 0;
        for (;;) {
          signal.throwIfAborted();
          const next = await iterator.next();
          if (next.done) return;
          signal.throwIfAborted();
          yield next.value;
        }
      } finally {
        car.cancel();
        await iterator.return?.();
      }
    })();
    return { block, bytes };
  } catch (error) {
    car.cancel();
    await iterator.return?.();
    throw error;
  } finally {
    await input.close();
  }
}

function frame(...parts: Uint8Array[]) {
  let length = parts.reduce((sum, part) => sum + part.length, 0);
  const prefix: number[] = [];
  while (length >= 128) {
    prefix.push((length % 128) | 128);
    length = Math.floor(length / 128);
  }
  prefix.push(length);
  return Buffer.concat([Buffer.from(prefix), ...parts]);
}

export function sparseCar(
  root: CID,
  blocks: AsyncIterable<CarBlock> | Iterable<CarBlock>,
): Readable {
  return Readable.from(
    (async function* () {
      yield frame(cbor.encode({ version: 1, roots: [root] }));
      for await (const { cid, bytes } of blocks) yield frame(cid.bytes, bytes);
    })(),
  );
}

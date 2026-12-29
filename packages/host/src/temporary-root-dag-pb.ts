import * as pb from "@ipld/dag-pb";
import { UnixFS } from "ipfs-unixfs";
import type { CID } from "multiformats/cid";
import { graphError } from "./temporary-root-car.js";

export type Link = { Hash: CID; Tsize: bigint; Name: string };
const MAX_U64 = (1n << 64n) - 1n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export function hamtChildren(bytes: Uint8Array): CID[] | undefined {
  const { Data, Links } = pb.decode(bytes);
  if (!Data) return undefined;
  const unixfs = UnixFS.unmarshal(Data);
  if (unixfs.type !== "hamt-sharded-directory" || unixfs.fanout !== 256n)
    return undefined;
  return Links.filter(
    ({ Name, Hash }) =>
      Name?.length === 2 && /^[0-9A-F]{2}$/.test(Name) && Hash.code === pb.code,
  ).map(({ Hash }) => Hash);
}

function uvar(value: bigint) {
  if (value < 0n || value > MAX_U64) graphError("Invalid UnixFS U64.");
  const bytes: number[] = [];
  while (value >= 128n) {
    bytes.push(Number(value & 127n) | 128);
    value >>= 7n;
  }
  bytes.push(Number(value));
  return Buffer.from(bytes);
}

function field(key: number, bytes: Uint8Array) {
  return Buffer.concat([Buffer.of(key), uvar(BigInt(bytes.length)), bytes]);
}

// dag-pb exposes Tsize as a JS number. Preserve the exact wire integer when
// a small DAG represents more than 53 bits of cumulative size via shared edges.
export function encodeDirectory(data: Uint8Array, links: Link[]): Uint8Array {
  if (links.every((link) => link.Tsize <= MAX_SAFE)) {
    return pb.encode(
      pb.prepare({
        Data: data,
        Links: links.map((link) => ({ ...link, Tsize: Number(link.Tsize) })),
      }),
    );
  }
  const sorted = links
    .map((link) => ({ link, name: Buffer.from(link.Name) }))
    .sort((a, b) => Buffer.compare(a.name, b.name));
  return Buffer.concat([
    ...sorted.map(({ link, name }) =>
      field(
        0x12,
        Buffer.concat([
          field(0x0a, link.Hash.bytes),
          field(0x12, name),
          Buffer.of(0x18),
          uvar(link.Tsize),
        ]),
      ),
    ),
    field(0x0a, data),
  ]);
}

function fields(bytes: Uint8Array) {
  let at = 0;
  const read = () => {
    let value = 0n;
    for (let shift = 0n; shift < 64n && at < bytes.length; shift += 7n) {
      const byte = bytes[at++]!;
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        if ((shift && byte === 0) || value > MAX_U64)
          graphError("Invalid UnixFS varint.");
        return value;
      }
    }
    return graphError("Truncated UnixFS varint.");
  };
  return {
    next: () => (at < bytes.length ? bytes[at++] : undefined),
    integer: read,
    bytes: () => {
      const length = read();
      if (length > BigInt(bytes.length - at))
        graphError("Truncated DAG-PB field.");
      const start = at;
      at += Number(length);
      return bytes.subarray(start, at);
    },
  };
}

export function exactLinks(bytes: Uint8Array, links: pb.PBLink[]): Link[] {
  const node = fields(bytes);
  const result: Link[] = [];
  for (let tag; (tag = node.next()) !== undefined;) {
    const body = node.bytes();
    if (tag === 0x0a) continue;
    const link = links[result.length];
    if (tag !== 0x12 || link?.Name === undefined || link.Tsize === undefined) {
      graphError("Invalid UnixFS node link.");
    }
    let size: bigint;
    if (Number.isSafeInteger(link.Tsize)) size = BigInt(link.Tsize);
    else {
      const input = fields(body);
      if (input.next() !== 0x0a) graphError("Missing DAG-PB link CID.");
      input.bytes();
      if (input.next() !== 0x12) graphError("Missing DAG-PB link name.");
      input.bytes();
      if (input.next() !== 0x18) graphError("Missing DAG-PB link Tsize.");
      size = input.integer();
    }
    result.push({ Hash: link.Hash, Name: link.Name, Tsize: size });
  }
  return result;
}

export function totalSize(bytes: Uint8Array, links: Link[]) {
  const size = links.reduce(
    (total, link) => total + link.Tsize,
    BigInt(bytes.length),
  );
  if (size > MAX_U64) graphError("UnixFS link size exceeds U64.");
  return size;
}

import { channel } from "node:diagnostics_channel";
import {
  HostFailureError,
  contentPathError,
  type Change,
  type ContentApi,
  type HostCallContext,
  type HostAbiErrorCode,
  type HostAbiDetail,
} from "@ipab/host-client";
import * as pb from "@ipld/dag-pb";
import { murmur364 } from "@multiformats/murmur3";
import { UnixFS } from "ipfs-unixfs";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  graphError,
  MAX_BLOCK,
  parseCid,
  readRootBlock,
  type CarBlock,
} from "./temporary-root-car.js";

import {
  encodeDirectory,
  exactLinks,
  totalSize,
  type Link,
} from "./temporary-root-dag-pb.js";

const THRESHOLD = 256 * 1024;
const rootRead = channel("ipab.temporary-root.car");
const directoryBuild = channel("ipab.temporary-root.directory");
type Dir = { sharded: boolean; links: Link[] };
type Edit = { link: Link | null; segments: Map<string, Edit> };

export function fail(
  code: HostAbiErrorCode,
  message: string,
  status: number,
  detail: HostAbiDetail | null = null,
): never {
  throw new HostFailureError({ code, message, httpStatus: status, detail });
}

function invalid(message: string): never {
  return fail("protocol.invalidRequest", message, 400);
}

export function validateChanges(input: readonly unknown[]): void {
  if (!input.length || input.length > 1024) invalid("Expected 1–1024 changes.");
  const paths = new Set<string>();
  for (const change of input) {
    if (
      typeof change !== "object" ||
      !change ||
      !("kind" in change) ||
      (change.kind !== "bind" && change.kind !== "remove") ||
      !("path" in change) ||
      typeof change.path !== "string" ||
      change.path === "/" ||
      contentPathError(change.path) ||
      !("expect" in change) ||
      !change.expect ||
      typeof change.expect !== "object" ||
      !("kind" in change.expect)
    )
      invalid("Invalid change.");
    if (paths.has(change.path)) invalid("Duplicate change path.");
    paths.add(change.path);
    if (change.kind === "bind")
      parseCid("cid" in change ? change.cid : undefined);
    const { expect } = change;
    if (expect.kind === "equal")
      parseCid("cid" in expect ? expect.cid : undefined);
    else if (expect.kind !== "any" && expect.kind !== "absent")
      invalid("Invalid path condition.");
  }
  for (const path of paths) {
    for (let i = path.indexOf("/", 1); i >= 0; i = path.indexOf("/", i + 1)) {
      if (paths.has(path.slice(0, i))) invalid("Overlapping change paths.");
    }
  }
}

function linksOf(bytes: Uint8Array) {
  const { Data, Links } = pb.decode(bytes);
  if (!Data) graphError("Missing UnixFS data.");
  return {
    type: UnixFS.unmarshal(Data).type,
    links: exactLinks(bytes, Links),
  };
}

const directoryData = new UnixFS({ type: "directory" }).marshal();
const flat = (links: Link[]) => encodeDirectory(directoryData, links);
const prefix = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
const named = (link: Link, Name: string): Link => ({ ...link, Name });

export class TemporaryRootEditor {
  private readonly cache = new Map<string, Promise<CarBlock>>();
  readonly blocks = new Map<string, CarBlock>();
  private bytes = 0;

  constructor(
    private readonly io: ContentApi,
    private readonly ctx: HostCallContext,
  ) {}

  private account(size: number) {
    this.bytes += size;
    if (this.bytes > 64 * 1024 * 1024) {
      fail(
        "temporaryRoot.limit",
        "Temporary commit exceeds the directory metadata budget.",
        429,
      );
    }
  }

  private read(cid: CID) {
    const key = cid.toString();
    let task = this.cache.get(key);
    if (!task) {
      task = this.io
        .getCar({ root: key, path: "/" }, this.ctx)
        .then((car) => readRootBlock(car, cid))
        .then((block) => {
          this.account(block.bytes.length);
          if (rootRead.hasSubscribers)
            rootRead.publish({
              phase: "cached",
              cid: key,
              bufferBytes: block.bytes.buffer.byteLength,
            });
          return block;
        });
      this.cache.set(key, task);
    }
    return task;
  }

  private async dir(cid: CID): Promise<Dir> {
    if (cid.code !== pb.code)
      fail("content.wrongKind", "Ancestor is not a directory.", 422);
    const { type, links } = linksOf((await this.read(cid)).bytes);
    if (type !== "directory" && type !== "hamt-sharded-directory") {
      fail("content.wrongKind", "Ancestor is not a directory.", 422);
    }
    return { sharded: type === "hamt-sharded-directory", links };
  }

  private async bucket(name: string, depth: number) {
    const hash = await murmur364.encode(Buffer.from(name));
    const index = hash[depth];
    if (index === undefined) graphError("Exhausted UnixFS HAMT hash.");
    return prefix(index);
  }

  private async find(
    dir: Dir,
    name: string,
    depth = 0,
  ): Promise<Link | undefined> {
    if (!dir.sharded) return dir.links.find((link) => link.Name === name);
    const bucket = await this.bucket(name, depth);
    const link = dir.links.find((l) => l.Name.startsWith(bucket));
    if (!link) return undefined;
    if (link.Name === bucket)
      return this.find(await this.dir(link.Hash), name, depth + 1);
    return link.Name === bucket + name ? named(link, name) : undefined;
  }

  private async store(bytes: Uint8Array, links: Link[]): Promise<Link> {
    if (bytes.length > MAX_BLOCK) graphError("Directory block is too large.");
    const cid = CID.createV1(pb.code, await sha256.digest(bytes));
    if (directoryBuild.hasSubscribers)
      directoryBuild.publish({ cid: cid.toString() });
    if (!this.cache.has(cid.toString()) && !this.blocks.has(cid.toString())) {
      this.account(bytes.length);
      this.blocks.set(cid.toString(), { cid, bytes });
    }
    return { Hash: cid, Name: "", Tsize: totalSize(bytes, links) };
  }

  private async storeShard(links: Link[]) {
    const bitmap = Buffer.alloc(32);
    for (const link of links) {
      const index = Number.parseInt(link.Name.slice(0, 2), 16);
      const pos = 31 - (index >> 3);
      bitmap[pos] = bitmap[pos]! | (1 << (index % 8));
    }
    const data = new UnixFS({
      type: "hamt-sharded-directory",
      fanout: 256n,
      hashType: 0x22n,
      data: bitmap.subarray(bitmap.findIndex((byte) => byte !== 0)),
    }).marshal();
    return this.store(encodeDirectory(data, links), links);
  }

  private async shard(
    dir: Dir,
    edits: Map<string, Link | null>,
    depth: number,
  ): Promise<Link[]> {
    const buckets = new Map<string, Map<string, Link | null>>();
    for (const [name, link] of edits) {
      const bucket = await this.bucket(name, depth);
      const changes = buckets.get(bucket) ?? new Map<string, Link | null>();
      changes.set(name, link);
      buckets.set(bucket, changes);
    }
    const out = new Map(dir.links.map((link) => [link.Name.slice(0, 2), link]));
    for (const [bucket, changes] of buckets) {
      const old = out.get(bucket);
      if (old?.Name === bucket) {
        const children = await this.shard(
          await this.dir(old.Hash),
          changes,
          depth + 1,
        );
        if (children.length === 0) out.delete(bucket);
        else if (children.length === 1 && children[0]!.Name.length > 2) {
          out.set(
            bucket,
            named(children[0]!, bucket + children[0]!.Name.slice(2)),
          );
        } else out.set(bucket, named(await this.storeShard(children), bucket));
      } else {
        const leaves = new Map<string, Link>();
        if (old) leaves.set(old.Name.slice(2), named(old, old.Name.slice(2)));
        for (const [name, link] of changes) {
          if (link) leaves.set(name, link);
          else leaves.delete(name);
        }
        if (!leaves.size) out.delete(bucket);
        else if (leaves.size === 1) {
          const leaf = leaves.values().next().value!;
          out.set(bucket, named(leaf, bucket + leaf.Name));
        } else {
          const children = await this.shard(
            { sharded: true, links: [] },
            leaves,
            depth + 1,
          );
          out.set(bucket, named(await this.storeShard(children), bucket));
        }
      }
    }
    return [...out.values()];
  }

  private async *leaves(dir: Dir): AsyncGenerator<Link> {
    for (const link of dir.links) {
      if (!dir.sharded) yield link;
      else if (link.Name.length === 2)
        yield* this.leaves(await this.dir(link.Hash));
      else yield named(link, link.Name.slice(2));
    }
  }

  private async rewrite(
    dir: Dir,
    edits: Map<string, Link | null>,
  ): Promise<Link> {
    if (!dir.sharded) {
      const merged = new Map(dir.links.map((link) => [link.Name, link]));
      for (const [name, link] of edits) {
        if (link) merged.set(name, link);
        else merged.delete(name);
      }
      const links = [...merged.values()];
      const bytes = flat(links);
      if (bytes.length <= THRESHOLD) return this.store(bytes, links);
      return this.storeShard(
        await this.shard({ sharded: true, links: [] }, merged, 0),
      );
    }
    // The existing flat size was above the threshold, so only a net decrease
    // requires scanning HAMT metadata to decide whether to unshard.
    let delta = 0;
    for (const [name, link] of edits) {
      const old = await this.find(dir, name);
      delta +=
        (link ? flat([link]).length : flat([]).length) -
        (old ? flat([old]).length : flat([]).length);
    }
    if (delta < 0) {
      const links = [...edits.values()].filter(
        (link): link is Link => link !== null,
      );
      let size = flat(links).length;
      for await (const leaf of this.leaves(dir)) {
        if (size > THRESHOLD) break;
        if (!edits.has(leaf.Name)) {
          size += flat([leaf]).length - flat([]).length;
          links.push(leaf);
        }
      }
      if (size <= THRESHOLD) return this.store(flat(links), links);
    }
    return this.storeShard(await this.shard(dir, edits, 0));
  }

  private async update(
    cid: CID | undefined,
    edit: Edit,
  ): Promise<Link | undefined> {
    const dir = cid ? await this.dir(cid) : { sharded: false, links: [] };
    const edits = new Map<string, Link | null>();
    for (const [name, child] of edit.segments) {
      const old = await this.find(dir, name);
      const next = child.segments.size
        ? await this.update(old?.Hash, child)
        : child.link;
      if (next === undefined) continue;
      if ((old?.Hash.toString() ?? null) !== (next?.Hash.toString() ?? null)) {
        edits.set(name, next ? named(next, name) : null);
      }
    }
    return edits.size ? this.rewrite(dir, edits) : undefined;
  }

  async apply(head: string, changes: readonly Change[]): Promise<CID> {
    const root = parseCid(head);
    const tree: Edit = { segments: new Map(), link: null };
    for (const [index, change] of changes.entries()) {
      const parts = change.path.slice(1).split("/");
      let current: CID | undefined = root;
      for (const segment of parts) {
        if (!current) break;
        current = (await this.find(await this.dir(current), segment))?.Hash;
      }
      const actual = current?.toString() ?? null;
      if (
        (change.expect.kind === "absent" && actual !== null) ||
        (change.expect.kind === "equal" && actual !== change.expect.cid)
      ) {
        fail("content.pathConflict", "Path condition failed.", 409, {
          kind: "path",
          index,
          actual,
        });
      }
    }
    for (const change of changes) {
      let node = tree;
      for (const name of change.path.slice(1).split("/")) {
        let next = node.segments.get(name);
        if (!next) {
          next = { segments: new Map(), link: null };
          node.segments.set(name, next);
        }
        node = next;
      }
      if (change.kind === "bind") {
        const cid = parseCid(change.cid);
        const { bytes } = await this.read(cid);
        node.link = {
          Hash: cid,
          Name: "",
          Tsize: totalSize(
            bytes,
            cid.code === pb.code ? linksOf(bytes).links : [],
          ),
        };
      }
    }
    return (await this.update(root, tree))?.Hash ?? root;
  }
}

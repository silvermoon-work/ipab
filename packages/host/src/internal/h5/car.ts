import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as pb from "@ipld/dag-pb";
import { assertContentPath } from "@ipab/host-client";
import type { Change } from "@ipab/kernel-client";
import { contentCid, demand, MigrationError } from "./protocol.js";

const maxFrame = 2 * 1024 * 1024 + 64;
const maxBytes = 32 * 1024 ** 3;
const maxLinks = 4_000_000;

export async function inspectCar(
  file: string,
  scratch: string,
  expectedCid: string,
  signal: AbortSignal,
) {
  const hash = createHash("sha256");
  let bytes = 0;
  const input = (async function* () {
    let remaining = 0;
    let length = 0;
    let shift = 0;
    let first = true;
    for await (const chunk of createReadStream(file, {
      signal,
    }) as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      demand(bytes <= maxBytes, "RESOURCE_LIMIT", "CAR bytes");
      hash.update(chunk);
      for (let i = 0; i < chunk.length;) {
        if (remaining > 0) {
          const skip = Math.min(remaining, chunk.length - i);
          remaining -= skip;
          i += skip;
          continue;
        }
        const digit = chunk[i++]!;
        length += (digit & 127) * 2 ** shift;
        demand(
          shift <= 21 && length <= (first ? 4096 : maxFrame),
          "CAR_FRAME",
          "CAR frame",
        );
        if (digit < 128) {
          demand(
            length > 0 && (shift === 0 || digit !== 0),
            "CAR_FRAME",
            "CAR varint",
          );
          remaining = length;
          first = false;
          length = shift = 0;
        } else {
          shift += 7;
        }
      }
      yield chunk;
    }
    demand(!first && !remaining && !shift, "CAR_TRUNCATED", "CAR frame");
  })();
  const index = new DatabaseSync(scratch);
  try {
    index.exec(`
      CREATE TABLE node(cid TEXT PRIMARY KEY, type INTEGER NOT NULL, visited INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE edge(parent TEXT NOT NULL, child TEXT NOT NULL, name TEXT, seq INTEGER NOT NULL,
        PRIMARY KEY(parent, seq));
      BEGIN;
    `);
    const insert = index.prepare(
      "INSERT OR IGNORE INTO node(cid,type) VALUES (?,?)",
    );
    const insertEdge = index.prepare("INSERT INTO edge VALUES (?,?,?,?)");
    const car = await CarBlockIterator.fromIterable(input);
    const roots = await car.getRoots();
    demand(
      car.version === 1 &&
        roots.length === 1 &&
        roots[0]?.toString() === expectedCid,
      "CAR_ROOT",
      "CAR root",
    );
    let count = 0;
    let edges = 0;
    for await (const { cid, bytes: block } of car) {
      signal.throwIfAborted();
      demand(++count <= maxLinks, "RESOURCE_LIMIT", "CAR blocks");
      const key = contentCid(cid.toString(), "CAR block CID");
      demand(
        createHash("sha256")
          .update(block)
          .digest()
          .equals(cid.multihash.digest),
        "CAR_BLOCK_DIGEST",
        "CAR block",
      );
      const parsed = cid.code === pb.code ? pb.decode(block) : undefined;
      const type =
        parsed === undefined
          ? 0
          : parsed.Data?.[0] === 8
            ? parsed.Data[1]
            : undefined;
      demand(
        type === 0 || type === 1 || type === 2 || type === 5,
        "CAR_UNIXFS",
        "CAR node",
      );
      demand(
        insert.run(key, type).changes === 1,
        "CAR_DUPLICATE_BLOCK",
        "CAR block",
      );
      if (parsed) {
        edges += parsed.Links.length;
        demand(edges <= maxLinks, "RESOURCE_LIMIT", "CAR links");
        for (const [i, child] of parsed.Links.entries()) {
          insertEdge.run(
            key,
            contentCid(child.Hash.toString(), "CAR link CID"),
            child.Name ?? "",
            i,
          );
        }
      }
    }
    const typeOf = index.prepare("SELECT type FROM node WHERE cid=?");
    const children = index.prepare(
      "SELECT child, name FROM edge WHERE parent=? ORDER BY seq",
    );
    const visit = index.prepare(
      "UPDATE node SET visited=1 WHERE cid=? AND visited=0",
    );
    const rootType = typeOf.get(expectedCid)?.type;
    demand(rootType === 1 || rootType === 5, "CAR_ROOT_DIRECTORY", "CAR root");
    let visited = 0;
    function closure(cid: string, depth: number) {
      demand(depth <= 2048, "RESOURCE_LIMIT", "CAR depth");
      signal.throwIfAborted();
      demand(typeOf.get(cid), "CAR_INCOMPLETE", "CAR closure");
      if (visit.run(cid).changes === 0) return;
      visited++;
      for (const item of children.all(cid)) {
        demand(typeof item.child === "string", "CAR_INDEX", "CAR child");
        closure(item.child, depth + 1);
      }
    }
    closure(expectedCid, 0);
    demand(visited === count, "CAR_UNRELATED_BLOCK", "CAR closure");
    const changes: Change[] = [];
    function collect(cid: string, type: number, depth: number) {
      demand(depth <= 8, "CAR_UNIXFS", "CAR root shards");
      for (const { child, name } of children.all(cid)) {
        demand(
          typeof child === "string" && typeof name === "string",
          "CAR_INDEX",
          "CAR root links",
        );
        if (type === 5) {
          demand(/^[0-9A-F]{2}/u.test(name), "CAR_UNIXFS", "CAR shard link");
          if (name.length === 2) {
            demand(
              typeOf.get(child)?.type === 5,
              "CAR_UNIXFS",
              "CAR sub-shard",
            );
            collect(child, 5, depth + 1);
            continue;
          }
        }
        const contentPath = `/${type === 5 ? name.slice(2) : name}`;
        assertContentPath(contentPath);
        demand(
          contentPath.lastIndexOf("/") === 0 && contentPath.length > 1,
          "CAR_UNIXFS",
          "CAR directory entry",
        );
        demand(changes.length < 65_536, "RESOURCE_LIMIT", "CAR root entries");
        changes.push({
          kind: "bind",
          path: contentPath,
          cid: child,
          expect: { kind: "absent" },
        });
      }
    }
    collect(expectedCid, rootType, 0);
    changes.sort((a, b) =>
      Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
    );
    demand(
      changes.every((change, i) => change.path !== changes[i - 1]?.path),
      "CAR_UNIXFS",
      "duplicate root entry",
    );
    index.exec("COMMIT");
    return { changes, bytes: String(bytes), sha256: hash.digest("hex") };
  } catch (error) {
    if (error instanceof MigrationError || signal.aborted) throw error;
    throw new MigrationError("CAR_INVALID", "CAR decoder");
  } finally {
    await input.return(undefined);
    index.close();
  }
}

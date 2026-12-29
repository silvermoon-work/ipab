import { mkdtemp, open, rm } from "node:fs/promises";
import { join } from "node:path";
import * as pb from "@ipld/dag-pb";
import type { ContentApi, HostCallContext } from "@ipab/host-client";
import type { CID } from "multiformats/cid";
import { CarInput, graphError, sparseCar } from "./temporary-root-car.js";
import { fail } from "./temporary-root-editor.js";

type RecordPosition = { offset: number; length: number; links: CID[] };

export async function uploadScopedCar(
  scratch: string,
  source: AsyncIterable<Uint8Array>,
  authorized: ReadonlySet<string>,
  io: ContentApi,
  ctx: HostCallContext,
) {
  const folder = await mkdtemp(join(scratch, "car-"));
  try {
    const file = await open(join(folder, "blocks"), "wx+", 0o600);
    const input = new CarInput(source);
    try {
      const root = await input.root();
      const index = new Map<string, RecordPosition>();
      let offset = 0;
      let linksSeen = 0;
      let received = 0;
      for (let block; (block = await input.block(true));) {
        ctx.signal.throwIfAborted();
        const key = block.cid.toString();
        received += block.bytes.length + block.cid.bytes.length;
        if (received > 256 * 1024 * 1024 || index.size >= 65_536) {
          fail(
            "temporaryRoot.limit",
            "Temporary CAR exceeds staging quota.",
            429,
          );
        }
        if (index.has(key)) continue;
        let links: CID[] = [];
        if (block.cid.code === pb.code) {
          try {
            links = pb.decode(block.bytes).Links.map((link) => link.Hash);
          } catch {
            graphError("Invalid DAG-PB block.");
          }
        }
        linksSeen += links.length;
        if (linksSeen > 262_144)
          fail("temporaryRoot.limit", "Temporary CAR exceeds edge quota.", 429);
        const { bytesWritten } = await file.write(
          block.bytes,
          0,
          block.bytes.length,
          offset,
        );
        if (bytesWritten !== block.bytes.length)
          fail("storage.failure", "Short staging write.", 500);
        index.set(key, { offset, length: bytesWritten, links });
        offset += bytesWritten;
      }
      const seen = new Set<string>();
      const ordered: { cid: CID; record: RecordPosition }[] = [];
      const queue = [root];
      while (queue.length) {
        ctx.signal.throwIfAborted();
        const cid = queue.pop()!;
        const key = cid.toString();
        if (seen.has(key)) continue;
        seen.add(key);
        const record = index.get(key);
        if (!record) {
          if (!authorized.has(key)) {
            fail(
              "temporaryRoot.forbidden",
              "Temporary CAR references an unauthorized CID.",
              403,
            );
          }
          continue;
        }
        ordered.push({ cid, record });
        for (const link of record.links) queue.push(link);
      }
      const car = sparseCar(
        root,
        (async function* () {
          for (const { cid, record } of ordered) {
            ctx.signal.throwIfAborted();
            const bytes = Buffer.alloc(record.length);
            const { bytesRead } = await file.read(
              bytes,
              0,
              bytes.length,
              record.offset,
            );
            if (bytesRead !== bytes.length)
              fail("storage.failure", "Short staging read.", 500);
            yield { cid, bytes };
          }
        })(),
      );
      const receipt = await io.putCar(car, ctx);
      if (receipt.cid !== root.toString())
        graphError("CAR receipt did not match root.");
      return receipt;
    } finally {
      try {
        await input.close();
      } finally {
        await file.close();
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

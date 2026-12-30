import { Readable } from "node:stream";
import { HostFailureError, isHostFailureError } from "@ipab/host-client";
import { CarBlockIterator } from "@ipld/car/iterator";
import * as pb from "@ipld/dag-pb";
import { fail, temporaryCid } from "./temporary-root-errors.js";

const MAX_BLOCK = 2 * 1024 * 1024;
const MAX_BYTES = 256 * 1024 * 1024;
const SLICE_BYTES = 65_536;

export function authorizeCar(
  source: AsyncIterable<Uint8Array>,
  grants: ReadonlySet<string>,
  signal: AbortSignal,
) {
  let root: string | undefined;
  let failure: unknown;
  let pendingBytes = 0;
  const pending: Uint8Array[] = [];
  const input = (async function* () {
    let remaining = 0;
    let length = 0;
    let shift = 0;
    let total = 0;
    // Let IPC send a structured error before closing a rejected upload.
    const chunks: AsyncIterable<Uint8Array> =
      source instanceof Readable
        ? source.iterator({ destroyOnReturn: false })
        : source;
    for await (const chunk of chunks) {
      total += chunk.byteLength;
      if (total > MAX_BYTES)
        fail("temporaryRoot.limit", "Temporary CAR exceeds byte quota.", 429);
      for (let start = 0; start < chunk.length; start += SLICE_BYTES) {
        signal.throwIfAborted();
        const part = chunk.subarray(start, start + SLICE_BYTES);
        // Bound each frame before the decoder can buffer a claimed length.
        for (let i = 0; i < part.length;) {
          if (remaining > 0) {
            const skip = Math.min(remaining, part.length - i);
            remaining -= skip;
            i += skip;
            continue;
          }
          const byte = part[i++]!;
          length += (byte & 127) * 2 ** shift;
          if (shift > 21 || length > MAX_BLOCK + 64)
            fail(
              "temporaryRoot.limit",
              "Temporary CAR exceeds block quota.",
              429,
            );
          if (byte < 128) {
            remaining = length;
            length = shift = 0;
          } else {
            shift += 7;
          }
        }
        pendingBytes += part.length;
        if (pendingBytes > MAX_BLOCK + 2 * SLICE_BYTES)
          fail(
            "content.invalidGraph",
            "CAR decoder exceeded a frame boundary.",
            422,
          );
        pending.push(part);
        yield part;
      }
    }
    if (remaining || shift)
      fail("content.invalidGraph", "Truncated CAR frame.", 422);
  })();

  const bytes = (async function* () {
    try {
      const car = await CarBlockIterator.fromIterable(input);
      const roots = await car.getRoots();
      if (car.version !== 1 || roots.length !== 1)
        fail("content.invalidGraph", "Expected a single-root CARv1.", 422);
      const cid = temporaryCid(roots[0]!.toString());
      const graph = new Map<string, string[]>();
      let edges = 0;
      let count = 0;
      for await (const block of car) {
        if (++count > 65_536 || block.bytes.length > MAX_BLOCK)
          fail(
            "temporaryRoot.limit",
            "Temporary CAR exceeds block quota.",
            429,
          );
        const key = temporaryCid(block.cid.toString());
        const links =
          block.cid.code === pb.code
            ? pb
                .decode(block.bytes)
                .Links.map(({ Hash }) => temporaryCid(Hash.toString()))
            : [];
        edges += links.length;
        if (edges > 262_144)
          fail("temporaryRoot.limit", "Temporary CAR exceeds edge quota.", 429);
        if (!graph.has(key)) graph.set(key, links);
        pendingBytes = 0;
        yield* pending.splice(0);
      }
      const todo = [cid];
      const seen = new Set<string>();
      while (todo.length) {
        signal.throwIfAborted();
        const key = todo.pop()!;
        if (seen.has(key)) continue;
        seen.add(key);
        const links = graph.get(key);
        if (links) {
          for (const link of links) todo.push(link);
        } else if (!grants.has(key)) {
          fail(
            "temporaryRoot.forbidden",
            "Temporary CAR references an unauthorized CID.",
            403,
          );
        }
      }
      yield* pending.splice(0);
      root = cid;
    } catch (error) {
      if (signal.aborted || isHostFailureError(error)) {
        failure = error;
        throw error;
      }
      failure = new HostFailureError({
        code: "content.invalidGraph",
        message: "Invalid temporary CAR.",
        httpStatus: 422,
        detail: null,
      });
      throw failure;
    } finally {
      await input.return(undefined);
    }
  })();
  return { bytes, root: () => root, error: () => failure };
}

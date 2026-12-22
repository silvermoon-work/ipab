import { expect, it } from "vitest";
import { bundleLimits, encodeSchema } from "@ipab/bundle";
import { memoryTree } from "@ipab/bundle-builder";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  blockLength,
  createWriter,
  headerLength,
} from "@ipld/car/buffer-writer";
import {
  buildSupportedSchemas,
  readSupportedSchemaBlocks,
  readSupportedSchemas,
} from "../src/supported-schemas.js";

function schemaCar(
  roots: readonly CID[],
  blocks: readonly { cid: CID; bytes: Uint8Array }[],
): Uint8Array {
  let size = headerLength({ roots: [...roots] });
  for (const block of blocks) size += blockLength(block);
  const writer = createWriter(new ArrayBuffer(size), { roots: [...roots] });
  for (const block of blocks) writer.write(block);
  return writer.close();
}

it(
  "bounds source counts, individual bytes and aggregate Schema work",
  { tags: ["unit"] },
  async () => {
    const empty = memoryTree(new Map());
    expect(await buildSupportedSchemas(empty, new Set())).toBeUndefined();
    await expect(
      buildSupportedSchemas(
        empty,
        new Set(
          Array.from({ length: 2049 }, (_, index) => `schemas/${index}.json`),
        ),
      ),
    ).rejects.toThrow("Too many");
    await expect(
      buildSupportedSchemas(
        memoryTree(
          new Map([
            [
              "schemas/large.json",
              new Uint8Array(bundleLimits.schemaBytes + 1),
            ],
          ]),
        ),
        new Set(["schemas/large.json"]),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    const definition = {
      schema: {
        type: "array",
        items: {
          type: "object",
          properties: Object.fromEntries(
            Array.from({ length: 3000 }, (_, index) => [
              `value-${index}`,
              { type: "string" },
            ]),
          ),
        },
      },
      contentType: "application/json",
    };
    const source = Buffer.from(JSON.stringify(definition));
    await expect(
      buildSupportedSchemas(
        memoryTree(
          new Map([
            ["schemas/a.json", source],
            ["schemas/b.json", source],
          ]),
        ),
        new Set(["schemas/a.json", "schemas/b.json"]),
      ),
    ).rejects.toThrow("aggregate work");
    const blocks = await Promise.all(
      Array.from({ length: 5 }, (_, index) =>
        encodeSchema({
          ...definition,
          schema: { ...definition.schema, title: `Type ${index}` },
        }),
      ),
    );
    await expect(
      readSupportedSchemas(
        ReadableStream.from([
          schemaCar(
            blocks.map((block) => block.cid),
            blocks,
          ),
        ]),
      ),
    ).rejects.toThrow("aggregate work");
  },
);

it(
  "bounds nested CAR bytes/roots/block sizes and cancels an invalid stream",
  { tags: ["unit"] },
  async () => {
    await expect(
      readSupportedSchemas(
        ReadableStream.from([
          new Uint8Array(bundleLimits.parsingBytes + 2048 * 128 + 1),
        ]),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    const oversized = new Uint8Array(bundleLimits.schemaBytes + 1);
    const cid = CID.createV1(0x71, await sha256.digest(oversized));
    await expect(
      readSupportedSchemas(
        ReadableStream.from([schemaCar([cid], [{ cid, bytes: oversized }])]),
      ),
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
    await expect(
      readSupportedSchemas(
        ReadableStream.from([schemaCar(Array<CID>(2049).fill(cid), [])]),
      ),
    ).rejects.toThrow("bounded nonempty");
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(schemaCar([], []));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    await expect(readSupportedSchemas(stream)).rejects.toThrow("nonempty");
    expect(cancelled).toBe(true);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      readSupportedSchemas(
        ReadableStream.from([Uint8Array.of(1)]),
        controller.signal,
      ),
    ).rejects.toThrow("cancelled");
  },
);

it(
  "decodes supported Schema blocks into a map of BundleType keyed by canonical schemaCid",
  { tags: ["unit"] },
  async () => {
    const noteType = {
      contentType: "application/json",
      schema: {
        title: "Note Document",
        description: "A structured note.",
        type: "object",
        properties: { body: { type: "string" } },
      },
    };
    const encoded = await encodeSchema(noteType);
    const car = await buildSupportedSchemas(
      memoryTree(
        new Map([["schemas/note.json", Buffer.from(JSON.stringify(noteType))]]),
      ),
      new Set(["schemas/note.json"]),
    );
    expect(car).toBeDefined();
    const blocks = await readSupportedSchemaBlocks(ReadableStream.from([car!]));
    expect(blocks.size).toBe(1);
    const decoded = blocks.get(encoded.cid.toString());
    expect(decoded).toEqual(noteType);
    const set = await readSupportedSchemas(ReadableStream.from([car!]));
    expect([...set]).toEqual([encoded.cid.toString()]);

    // Empty paths -> undefined
    expect(
      await buildSupportedSchemas(memoryTree(new Map()), new Set()),
    ).toBeUndefined();

    // Multiple distinct schemas sorted deterministically in both directions
    const schemaA = {
      contentType: "application/json",
      schema: { type: "object", properties: { a: { type: "string" } } },
    };
    const schemaB = {
      contentType: "application/json",
      schema: { type: "object", properties: { b: { type: "number" } } },
    };
    const schemaC = {
      contentType: "application/json",
      schema: { type: "object", properties: { c: { type: "boolean" } } },
    };
    const multiCar = await buildSupportedSchemas(
      memoryTree(
        new Map([
          ["a.json", Buffer.from(JSON.stringify(schemaA))],
          ["b.json", Buffer.from(JSON.stringify(schemaB))],
          ["c.json", Buffer.from(JSON.stringify(schemaC))],
        ]),
      ),
      new Set(["c.json", "a.json", "b.json"]),
    );
    expect(multiCar).toBeDefined();
    const multiBlocks = await readSupportedSchemaBlocks(
      ReadableStream.from([multiCar!]),
    );
    expect(multiBlocks.size).toBe(3);

    // Exceeding maxSchemas (2048) rejects immediately
    const tooMany = new Set(
      Array.from({ length: 2049 }, (_, idx) => `s${String(idx)}.json`),
    );
    await expect(
      buildSupportedSchemas(memoryTree(new Map()), tooMany),
    ).rejects.toThrow(/Too many supported Schema source files/);
  },
);

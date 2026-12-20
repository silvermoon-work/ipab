import { describe, expect, it } from "vitest";
import { importer } from "ipfs-unixfs-importer";
import { fixedSize } from "ipfs-unixfs-importer/chunker";
import { balanced } from "ipfs-unixfs-importer/layout";
import type { CID } from "multiformats/cid";
import {
  ContentBundleError,
  decodeSchema,
  encodeSchema,
  parseBundleManifest,
  parseBundleType,
} from "../src/index.js";

/**
 * Golden test vectors from `ipab-kernel/spec/golden-vectors/bundle-tid.json`
 * (schemaVersion: 1, specVersion: "1.0.0", SHA-256: 20c5396f79e36a68e782c50a94b7ae04809bf3f02a6a9e9ac49cd68df177714c).
 */
interface TypeVector {
  readonly id: string;
  readonly yaml: string;
  readonly normalized: Record<string, unknown>;
  readonly dagCborHex: string;
  readonly tid: string;
}

interface ValidManifestVector {
  readonly id: string;
  readonly yaml: string;
  readonly normalized: {
    readonly title: string;
    readonly description: string;
    readonly entry: string;
    readonly type: string;
    readonly preview: string | null;
  };
  readonly manifestCid: string;
}

interface InvalidManifestVector {
  readonly id: string;
  readonly yaml: string;
}

const TYPE_VECTORS: readonly TypeVector[] = [
  {
    id: "type-json",
    yaml: "contentType: application/json\n",
    normalized: { contentType: "application/json" },
    dagCborHex: "a16b636f6e74656e7454797065706170706c69636174696f6e2f6a736f6e",
    tid: "bafyreih6dqouekbhhaxm6vzlueav7k3dw37mxjmhsybbn5qzgv37mq57am",
  },
  {
    id: "type-mime-parameters",
    yaml: "contentType: Text/Plain; charset=UTF-8\n",
    normalized: { contentType: "Text/Plain; charset=UTF-8" },
    dagCborHex:
      "a16b636f6e74656e74547970657819546578742f506c61696e3b20636861727365743d5554462d38",
    tid: "bafyreigdwtxclew7mqpvkzypeg4cjayp25rcagjp4qnwllopsavckoxwqu",
  },
  {
    id: "type-schema-false",
    yaml: "contentType: application/json\nschema: false\n",
    normalized: { schema: false, contentType: "application/json" },
    dagCborHex:
      "a266736368656d61f46b636f6e74656e7454797065706170706c69636174696f6e2f6a736f6e",
    tid: "bafyreiacv6fupyzphkwfy4qioefscqjeedgwo6ixkqj6zfia3jjtjo6tzm",
  },
  {
    id: "type-schema-true",
    yaml: "contentType: application/json\nschema: true\n",
    normalized: { schema: true, contentType: "application/json" },
    dagCborHex:
      "a266736368656d61f56b636f6e74656e7454797065706170706c69636174696f6e2f6a736f6e",
    tid: "bafyreicoahgtz7tqfow7gfmz2yxepbtt264o2dhsrrv2utbym6237oz5ia",
  },
  {
    id: "type-nested",
    yaml: "contentType: application/json\nschema:\n  type: object\n  properties:\n    aa: {type: string}\n    z: {type: boolean}\n",
    normalized: {
      schema: {
        type: "object",
        properties: {
          aa: { type: "string" },
          z: { type: "boolean" },
        },
      },
      contentType: "application/json",
    },
    dagCborHex:
      "a266736368656d61a26474797065666f626a6563746a70726f70657274696573a2617aa1647479706567626f6f6c65616e626161a1647479706566737472696e676b636f6e74656e7454797065706170706c69636174696f6e2f6a736f6e",
    tid: "bafyreidnpsencphxchdlfvl6ujq5fd5x2ykw4r6a5atmwpdzk3m6f72f3m",
  },
  {
    id: "type-reordered",
    yaml: "# comment\nschema: {properties: {z: {type: boolean}, aa: {type: string}}, type: object}\ncontentType: application/json\n",
    normalized: {
      schema: {
        properties: {
          z: { type: "boolean" },
          aa: { type: "string" },
        },
        type: "object",
      },
      contentType: "application/json",
    },
    dagCborHex:
      "a266736368656d61a26474797065666f626a6563746a70726f70657274696573a2617aa1647479706567626f6f6c65616e626161a1647479706566737472696e676b636f6e74656e7454797065706170706c69636174696f6e2f6a736f6e",
    tid: "bafyreidnpsencphxchdlfvl6ujq5fd5x2ykw4r6a5atmwpdzk3m6f72f3m",
  },
  {
    id: "type-version-zero",
    yaml: "version: 0\ncontentType: application/json\n",
    normalized: { contentType: "application/json" },
    dagCborHex: "a16b636f6e74656e7454797065706170706c69636174696f6e2f6a736f6e",
    tid: "bafyreih6dqouekbhhaxm6vzlueav7k3dw37mxjmhsybbn5qzgv37mq57am",
  },
];

const VALID_MANIFEST_VECTORS: readonly ValidManifestVector[] = [
  {
    id: "manifest-defaults",
    yaml: "title: ' Demo '\nentry: index.json\ntype: type.yaml\n",
    normalized: {
      title: " Demo ",
      description: "",
      entry: "index.json",
      type: "type.yaml",
      preview: null,
    },
    manifestCid: "bafybeibn4kqw2xqxpzbsy64oqjrjel2i4u77lpd5ykeaq3k3ntdgzhsbwq",
  },
  {
    id: "manifest-full",
    yaml: "version: 0\ntitle: ' Demo '\nentry: index.json\ntype: type.yaml\ndescription: 示例\npreview: images/view.yaml\n",
    normalized: {
      title: " Demo ",
      description: "示例",
      entry: "index.json",
      type: "type.yaml",
      preview: "images/view.yaml",
    },
    manifestCid: "bafybeiadprrpcv7tn2e6a7ho3zsvpzptdwweq2coty3qadcnkcrvdxegkq",
  },
  {
    id: "manifest-reordered",
    yaml: '# same view\ntype: type.yaml\nentry: index.json\ntitle: " Demo "\nversion: 0\n',
    normalized: {
      title: " Demo ",
      description: "",
      entry: "index.json",
      type: "type.yaml",
      preview: null,
    },
    manifestCid: "bafybeifzxvr4fgsf7v7fzgdjhnmyf5uqpghjkrdqehl6dg4qrx3rxh3prq",
  },
];

const INVALID_MANIFEST_VECTORS: readonly InvalidManifestVector[] = [
  {
    id: "reject-duplicate",
    yaml: "title: ' Demo '\nentry: index.json\ntype: type.yaml\ntitle: duplicate\n",
  },
  {
    id: "reject-undeclared",
    yaml: "title: ' Demo '\nentry: index.json\ntype: type.yaml\nextra: 1\n",
  },
  {
    id: "reject-preview-null",
    yaml: "title: ' Demo '\nentry: index.json\ntype: type.yaml\npreview: null\n",
  },
  {
    id: "reject-colon",
    yaml: "title: ' Demo '\nentry: 'a:b'\ntype: type.yaml\n",
  },
  {
    id: "reject-percent",
    yaml: "title: ' Demo '\nentry: 'a%b'\ntype: type.yaml\n",
  },
  {
    id: "reject-asterisk",
    yaml: "title: ' Demo '\nentry: 'a*b'\ntype: type.yaml\n",
  },
  {
    id: "reject-question",
    yaml: "title: ' Demo '\nentry: 'a?b'\ntype: type.yaml\n",
  },
  {
    id: "reject-quote",
    yaml: "title: ' Demo '\nentry: 'a\"b'\ntype: type.yaml\n",
  },
  {
    id: "reject-less",
    yaml: "title: ' Demo '\nentry: 'a<b'\ntype: type.yaml\n",
  },
  {
    id: "reject-greater",
    yaml: "title: ' Demo '\nentry: 'a>b'\ntype: type.yaml\n",
  },
  {
    id: "reject-pipe",
    yaml: "title: ' Demo '\nentry: 'a|b'\ntype: type.yaml\n",
  },
  {
    id: "reject-hash",
    yaml: "title: ' Demo '\nentry: 'a#b'\ntype: type.yaml\n",
  },
  {
    id: "reject-trailing-dot",
    yaml: "title: ' Demo '\nentry: 'a./b'\ntype: type.yaml\n",
  },
  {
    id: "reject-trailing-space",
    yaml: "title: ' Demo '\nentry: 'a '\ntype: type.yaml\n",
  },
  {
    id: "reject-manifest-collision",
    yaml: "title: ' Demo '\nentry: '.BuNdLe.YaMl'\ntype: type.yaml\n",
  },
  {
    id: "reject-ignore-collision",
    yaml: "title: ' Demo '\nentry: '.Bundle-Ignore'\ntype: type.yaml\n",
  },
  {
    id: "reject-ancestor",
    yaml: "title: ' Demo '\nentry: 'TYPE.yaml/child'\ntype: type.yaml\n",
  },
];

async function unixfsFileCid(bytes: Uint8Array): Promise<string> {
  const blockstore = {
    put: (cid: CID): Promise<CID> => Promise.resolve(cid),
  };
  let rootCid: CID | undefined;
  for await (const entry of importer([{ content: bytes }], blockstore, {
    cidVersion: 1,
    rawLeaves: true,
    reduceSingleLeafToSelf: false,
    chunker: fixedSize({ chunkSize: 262_144 }),
    layout: balanced({ maxChildrenPerNode: 174 }),
    wrapWithDirectory: false,
  })) {
    rootCid = entry.cid;
  }
  expect(rootCid).toBeDefined();
  return rootCid!.toString();
}

describe(
  "ipab-kernel golden vectors: bundle-tid.json (27 vectors)",
  { tags: ["unit"] },
  () => {
    it.each(TYPE_VECTORS)(
      "matches canonical DAG-CBOR bytes and TID for $id",
      async (vector) => {
        const parsed = parseBundleType(Buffer.from(vector.yaml, "utf8"));
        expect(parsed).toEqual(vector.normalized);

        const encoded = await encodeSchema(parsed);
        expect(Buffer.from(encoded.bytes).toString("hex")).toBe(
          vector.dagCborHex,
        );
        expect(encoded.cid.toString()).toBe(vector.tid);

        const decoded = await decodeSchema(encoded.cid, encoded.bytes);
        expect(decoded.type).toEqual(parsed);
        expect(decoded.cid.toString()).toBe(vector.tid);
      },
    );

    it.each(VALID_MANIFEST_VECTORS)(
      "matches five-field ABI manifest view and manifestCid for $id",
      async (vector) => {
        const bytes = Buffer.from(vector.yaml, "utf8");
        const parsed = parseBundleManifest(bytes, 65_536);
        const projected = {
          title: parsed.title,
          description: parsed.description,
          entry: parsed.entry,
          type: parsed.type,
          preview: parsed.preview ?? null,
        };
        expect(projected).toEqual(vector.normalized);
        expect(await unixfsFileCid(bytes)).toBe(vector.manifestCid);
      },
    );

    it.each(INVALID_MANIFEST_VECTORS)(
      "rejects invalid manifest vector $id",
      (vector) => {
        const bytes = Buffer.from(vector.yaml, "utf8");
        let caught: unknown;
        try {
          parseBundleManifest(bytes, 65_536);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ContentBundleError);
        expect(["PATH_INVALID", "MANIFEST_INVALID"]).toContain(
          (caught as ContentBundleError).code,
        );
      },
    );
  },
);

import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as dagCbor from "@ipld/dag-cbor";
import type { Snapshot } from "../src/shared/model.js";

export const cid = CID.createV1(
  0x55,
  await sha256.digest(new Uint8Array([116, 97, 114, 103, 101, 116])),
).toString();
export const other = CID.createV1(
  0x55,
  await sha256.digest(new Uint8Array([111, 116, 104, 101, 114])),
).toString();
export const snapshot: Snapshot = {
  cid,
  state: {
    v: 6,
    configUrl: "https://example.invalid/v1/0123456789abcdef/fedcba9876543210",
    templatePath: "ipab/template",
    registryPath: "ipab/registry",
    skillPath: "ipab/skills",
    names: {
      "notes/field": cid,
      ipab: other,
      "ipab/template/web": cid,
      "ipab/registry/type": cid,
      "ipab/skills/ipab": cid,
    },
  },
  canInspect: true,
  canCheck: true,
};
export const publication = new Uint8Array(
  dagCbor.encode({ v: 1, state: CID.parse(cid) }),
);
export const publicationCid = CID.createV1(
  dagCbor.code,
  await sha256.digest(publication),
).toString();

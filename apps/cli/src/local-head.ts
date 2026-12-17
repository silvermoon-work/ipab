import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { randomBytes, toBase64Url } from "@ipab/hub-protocol/crypto";

export interface Variable {
  value: { root: string } | unknown;
  cid: string;
}

export const uniqueId = (): string => toBase64Url(randomBytes(32));

export async function valueCid(value: { root: string }): Promise<string> {
  const bytes = dagCbor.encode(value);
  return CID.createV1(dagCbor.code, await sha256.digest(bytes)).toString();
}

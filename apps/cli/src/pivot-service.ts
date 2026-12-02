import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import type { IpfsStore } from "@ipab/ipfs-store";
import { provideContent } from "./content-provider.js";
import { HostError, object } from "./errors.js";
import { pinAdd, type KuboNode } from "./kubo.js";

export interface PublicationPin {
  root: string;
  epoch: number;
}
export interface PublicationPinRequest extends PublicationPin {
  addresses: string[];
}
export interface PublicationPins {
  publicationPin?: PublicationPinRequest;
  publicationPins?: Record<string, PublicationPin>;
}

function pin(value: unknown): PublicationPin {
  const data = object(value, "publication pin");
  if (
    typeof data.root !== "string" ||
    CID.parse(data.root).toV1().toString() !== data.root ||
    !Number.isSafeInteger(data.epoch) ||
    typeof data.epoch !== "number" ||
    data.epoch < 1
  )
    throw new HostError("Invalid publication pin.");
  return { root: data.root, epoch: data.epoch };
}

export function parsePublicationPins(
  value: Record<string, unknown>,
): PublicationPins {
  const result: PublicationPins = {};
  if (value.publicationPin !== undefined) {
    const request = object(value.publicationPin, "publication pin request");
    if (
      Object.keys(request).sort().join() !== "addresses,epoch,root" ||
      !Array.isArray(request.addresses) ||
      request.addresses.length > 16 ||
      !request.addresses.every((address) => typeof address === "string")
    )
      throw new HostError("Invalid publication pin request.");
    result.publicationPin = { ...pin(request), addresses: request.addresses };
  }
  if (value.publicationPins !== undefined) {
    const pins = object(value.publicationPins, "publication pin confirmations");
    if (Object.keys(pins).length > 256)
      throw new HostError("Too many publication pin confirmations.");
    result.publicationPins = Object.fromEntries(
      Object.entries(pins).map(([key, value]) => {
        if (!/^[A-Za-z0-9_-]{43}$/.test(key))
          throw new HostError("Invalid publication pin member.");
        const data = object(value, "publication pin confirmation");
        if (Object.keys(data).sort().join() !== "epoch,root")
          throw new HostError("Invalid publication pin confirmation.");
        return [key, pin(data)];
      }),
    );
  }
  return result;
}

export async function pinPublication(
  store: IpfsStore,
  roots: readonly string[],
  node: KuboNode,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  signal.throwIfAborted();
  if (roots.length === 1 && CID.parse(roots[0]!).code === dagPb.code) {
    await pinAdd(node, roots[0]!, true, signal, 120_000, fetcher);
    return;
  }
  await provideContent(
    store,
    roots,
    node.api,
    fetcher,
    node.auth,
    roots,
    signal,
  );
}

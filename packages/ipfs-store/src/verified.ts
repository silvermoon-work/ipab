import type { IpfsClient } from "./gateway.js";

const verifiedClients = new WeakSet<IpfsClient>();

/** Mark an internal client whose block.get() always returns freshly copied, CID-verified bytes. */
export function markVerifiedClient<T extends IpfsClient>(client: T): T {
  verifiedClients.add(client);
  return client;
}

export function isVerifiedClient(client: IpfsClient): boolean {
  return verifiedClients.has(client);
}

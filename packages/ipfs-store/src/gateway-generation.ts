import type { StoreConfiguration } from "./configuration.js";
import {
  createIpfsGatewayClient,
  type GatewayClient,
  type IpfsClient,
} from "./gateway.js";

/** One-use prepared upstream Gateway transition on a live coordinated local Store. */
export interface PreparedGatewayChange {
  readonly changed: boolean;
  readonly gateway: StoreConfiguration["gateway"];
  commit(): void;
  discard(): Promise<void>;
}

/** @internal Lease capturing one active Gateway generation for a single underlying read. */
export interface GatewaySourceLease {
  readonly generation: number;
  readonly client: IpfsClient | undefined;
  release(): void;
}

/** @internal Generation provider shared between a coordinated root Store and its views. */
export interface GatewayGenerationProvider {
  readonly generation: number;
  acquireLease(): GatewaySourceLease;
}

export type GatewayClientFactory = (urls: readonly string[]) => GatewayClient;

let testingClientFactory: GatewayClientFactory | undefined;

/** @internal Test seam to inject deterministic mock GatewayClient ports into IpfsStore. */
export function setGatewayClientFactoryForTesting(
  factory: GatewayClientFactory | undefined,
): void {
  testingClientFactory = factory;
}

function defaultGatewayClientFactory(urls: readonly string[]): GatewayClient {
  return createIpfsGatewayClient(urls, { allowPath: true });
}

export interface CanonicalGatewayConfig {
  readonly gateway: StoreConfiguration["gateway"];
  readonly urls: readonly string[];
}

export function canonicalizeGatewayConfig(
  gateway: StoreConfiguration["gateway"],
): CanonicalGatewayConfig {
  if (gateway === undefined) {
    return { gateway: undefined, urls: Object.freeze([]) };
  }
  const rawList: readonly unknown[] =
    typeof gateway === "string"
      ? [gateway]
      : Array.isArray(gateway)
        ? gateway
        : (() => {
            throw new Error("Invalid IPFS URL.");
          })();
  if (rawList.length === 0 || rawList.length > 16) {
    throw new Error("IPFS Gateway list must contain 1 to 16 base URLs.");
  }
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (typeof item !== "string" || !item.trim()) {
      throw new Error("Invalid IPFS URL.");
    }
    let endpoint: URL;
    try {
      endpoint = new URL(item);
    } catch {
      throw new Error("Invalid IPFS URL.");
    }
    if (
      !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.href.includes("?") ||
      endpoint.href.includes("#")
    ) {
      throw new Error("IPFS endpoint must be an HTTP(S) Gateway base URL.");
    }
    if (seen.has(endpoint.href)) {
      throw new Error("Duplicate IPFS Gateway base URL.");
    }
    seen.add(endpoint.href);
    urls.push(endpoint.href);
  }
  const frozenUrls = Object.freeze(urls);
  return {
    gateway: typeof gateway === "string" ? frozenUrls[0]! : frozenUrls,
    urls: frozenUrls,
  };
}

export function gatewayEndpointsEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

interface GenerationEntry {
  readonly id: number;
  gateway: StoreConfiguration["gateway"];
  readonly urls: readonly string[];
  readonly client: GatewayClient | undefined;
  activeLeases: number;
  retired: boolean;
  closePromise?: Promise<void>;
}

/** @internal Manages live single-owner Gateway generations, draining, and close-once cleanup. */
export class GatewayGenerationManager implements GatewayGenerationProvider {
  private readonly createClient: GatewayClientFactory;
  private readonly retiredEntries = new Set<GenerationEntry>();
  private readonly inFlightCloses = new Set<Promise<void>>();
  private readonly cleanupFailures: unknown[] = [];
  private current: GenerationEntry;
  private closed = false;
  private closingPromise?: Promise<void>;

  constructor(
    initialGateway: StoreConfiguration["gateway"],
    createClient?: GatewayClientFactory,
  ) {
    this.createClient =
      createClient ?? testingClientFactory ?? defaultGatewayClientFactory;
    const canonical = canonicalizeGatewayConfig(initialGateway);
    const client =
      canonical.urls.length > 0 ? this.createClient(canonical.urls) : undefined;
    this.current = {
      id: 0,
      gateway: canonical.gateway,
      urls: canonical.urls,
      client,
      activeLeases: 0,
      retired: false,
    };
  }

  get generation(): number {
    return this.current.id;
  }

  get gateway(): StoreConfiguration["gateway"] {
    const value = this.current.gateway;
    if (value === undefined || typeof value === "string") return value;
    return Object.freeze([...value]);
  }

  get urls(): readonly string[] {
    return this.current.urls;
  }

  acquireLease(): GatewaySourceLease {
    const entry = this.current;
    entry.activeLeases += 1;
    let released = false;
    return {
      generation: entry.id,
      client: entry.client,
      release: () => {
        if (released) return;
        released = true;
        entry.activeLeases -= 1;
        if (entry.retired && entry.activeLeases === 0) {
          void this.scheduleClose(entry);
        }
      },
    };
  }

  prepareChange(next: StoreConfiguration["gateway"]): PreparedGatewayChange {
    if (this.closed) {
      throw new Error("IPFS store is closed.");
    }
    const normalized = canonicalizeGatewayConfig(next);
    const baseGeneration = this.current.id;
    const changed = !gatewayEndpointsEqual(this.current.urls, normalized.urls);
    const candidateClient =
      changed && normalized.urls.length > 0
        ? this.createClient(normalized.urls)
        : undefined;
    let state: "pending" | "committed" | "discarded" = "pending";
    let discardPromise: Promise<void> | undefined;
    const snapshotGateway =
      normalized.gateway === undefined || typeof normalized.gateway === "string"
        ? normalized.gateway
        : Object.freeze([...normalized.gateway]);

    return {
      changed,
      gateway: snapshotGateway,
      commit: () => {
        if (state !== "pending") {
          throw new Error(
            "Prepared gateway change has already been finalized.",
          );
        }
        if (this.closed) {
          throw new Error("IPFS store is closed.");
        }
        if (this.current.id !== baseGeneration) {
          throw new Error("Prepared gateway change is stale.");
        }
        state = "committed";
        if (!changed) {
          this.current.gateway = normalized.gateway;
          return;
        }
        const previous = this.current;
        this.current = {
          id: previous.id + 1,
          gateway: normalized.gateway,
          urls: normalized.urls,
          client: candidateClient,
          activeLeases: 0,
          retired: false,
        };
        previous.retired = true;
        this.retiredEntries.add(previous);
        if (previous.activeLeases === 0) {
          void this.scheduleClose(previous);
        }
      },
      discard: () => {
        if (state === "committed") {
          return Promise.resolve();
        }
        state = "discarded";
        if (!candidateClient) {
          return Promise.resolve();
        }
        discardPromise ??= candidateClient.close();
        return discardPromise;
      },
    };
  }

  private scheduleClose(entry: GenerationEntry): Promise<void> | undefined {
    if (!entry.client) {
      this.retiredEntries.delete(entry);
      return undefined;
    }
    if (entry.closePromise) {
      return entry.closePromise;
    }
    let closeCall: Promise<void>;
    try {
      closeCall = Promise.resolve(entry.client.close());
    } catch (error) {
      closeCall = Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    const closePromise = closeCall.catch((error: unknown) => {
      if (this.cleanupFailures.length < 16) {
        this.cleanupFailures.push(error);
      }
    });
    entry.closePromise = closePromise;
    this.inFlightCloses.add(closePromise);
    void closePromise.finally(() => {
      this.inFlightCloses.delete(closePromise);
      this.retiredEntries.delete(entry);
    });
    return closePromise;
  }

  close(): Promise<void> {
    this.closingPromise ??= (async () => {
      this.closed = true;
      this.current.retired = true;
      this.retiredEntries.add(this.current);
      for (const entry of [...this.retiredEntries]) {
        void this.scheduleClose(entry);
      }
      await Promise.allSettled([...this.inFlightCloses]);
      if (this.cleanupFailures.length > 0) {
        throw new AggregateError(
          [...this.cleanupFailures],
          "IPFS Gateway resource cleanup failed.",
        );
      }
    })();
    return this.closingPromise;
  }
}

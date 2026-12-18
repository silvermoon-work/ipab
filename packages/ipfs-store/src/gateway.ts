import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { abortError, ContentError } from "./errors.js";
import { composeSignals } from "./signals.js";

class GatewayCleanupError extends ContentError {
  constructor() {
    super(
      "reclamation_unknown",
      "IPFS Gateway resource cleanup is unconfirmed.",
    );
  }
}
async function stopOwnedNode(node: { stop(): Promise<void> }): Promise<void> {
  try {
    await node.stop();
  } catch {
    throw new GatewayCleanupError();
  }
}
async function closeOwnedReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    throw new GatewayCleanupError();
  } finally {
    reader.releaseLock();
  }
}

/** Caller-owned read port. Production hosts use createIpfsGatewayClient. */
export interface IpfsClient {
  block: {
    get(cid: string, options?: { signal?: AbortSignal }): Promise<Uint8Array>;
  };
}
export interface GatewayClient extends IpfsClient {
  /** Seal reads, abort acquisition, and await owned per-read Helia nodes. */
  close(): Promise<void>;
}
export interface GatewayClientOptions {
  allowPath?: boolean;
  /** Total budget for all sources for one missing block. */
  timeoutMs?: number;
  attemptTimeoutMs?: number;
}
export interface GatewayAttempt {
  source: string;
  outcome: "timeout" | "read_or_verification_failed";
}
export class GatewayReadError extends Error {
  constructor(
    readonly attempts: readonly GatewayAttempt[],
    readonly budgetExhausted: boolean,
    readonly cid?: string,
  ) {
    super(
      `IPFS Gateway acquisition failed${cid ? ` for block ${cid}` : ""}${budgetExhausted ? " (total budget exhausted)" : ""}: ${attempts
        .map(({ source, outcome }) => `${source} [${outcome}]`)
        .join("; ")}.`,
    );
    this.name = "GatewayReadError";
  }
}
interface ReadSource {
  source: string;
  read(cid: string, signal: AbortSignal): Promise<Uint8Array>;
  allowed?(cid: string): boolean;
}
interface ReadPlan {
  sources: ReadSource[];
  timeoutMs: number;
  attemptTimeoutMs: number;
}
const plans = new WeakMap<IpfsClient, ReadPlan>();

function bounded<T>(action: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      reject(abortError(signal));
    };
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return action();
      })
      .then(resolve, reject)
      .finally(() => {
        signal.removeEventListener("abort", abort);
      });
  });
}
function readClient(plan: ReadPlan): GatewayClient {
  const lifetime = new AbortController();
  const active = new Set<Promise<Uint8Array>>();
  const cleanupFailures: unknown[] = [];
  let closing: Promise<void> | undefined;
  const read = (source: ReadSource, cid: string, signal: AbortSignal) => {
    const operation = Promise.resolve().then(() => source.read(cid, signal));
    active.add(operation);
    void operation.then(
      () => active.delete(operation),
      (error) => {
        active.delete(operation);
        if (error instanceof GatewayCleanupError && cleanupFailures.length < 16)
          cleanupFailures.push(error);
      },
    );
    return operation;
  };
  const client: GatewayClient = {
    close() {
      closing ??= (async () => {
        lifetime.abort(new Error("IPFS Gateway client is closing."));
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled([...active]),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                reject(
                  new Error("IPFS Gateway resource cleanup is unconfirmed."),
                );
              }, plan.timeoutMs);
            }),
          ]);
          if (cleanupFailures.length)
            throw new AggregateError(
              cleanupFailures,
              "IPFS Gateway resource cleanup failed.",
            );
        } finally {
          if (timer) clearTimeout(timer);
        }
      })();
      return closing;
    },
    block: {
      async get(cid, request = {}) {
        CID.parse(cid);
        const { signal: requestSignal, dispose: disposeRequest } =
          composeSignals(lifetime.signal, request.signal);
        try {
          requestSignal.throwIfAborted();
          const deadline = performance.now() + plan.timeoutMs;
          const total = AbortSignal.timeout(plan.timeoutMs);
          const attempts: GatewayAttempt[] = [];
          for (const source of plan.sources) {
            requestSignal.throwIfAborted();
            if (total.aborted || performance.now() >= deadline) break;
            if (source.allowed && !source.allowed(cid)) continue;
            if (performance.now() >= deadline) break;
            const attemptDeadline = Math.min(
              deadline,
              performance.now() + plan.attemptTimeoutMs,
            );
            const attempt = new AbortController();
            const timer = setTimeout(
              () => {
                attempt.abort(
                  new DOMException(
                    "Gateway attempt timed out.",
                    "TimeoutError",
                  ),
                );
              },
              Math.max(1, Math.ceil(attemptDeadline - performance.now())),
            );
            const { signal, dispose: disposeAttempt } = composeSignals(
              total,
              attempt.signal,
              requestSignal,
            );
            try {
              const bytes = await bounded(
                () => read(source, cid, signal),
                signal,
              );
              signal.throwIfAborted();
              if (performance.now() >= attemptDeadline) {
                attempts.push({ source: source.source, outcome: "timeout" });
                continue;
              }
              return bytes;
            } catch {
              requestSignal.throwIfAborted();
              attempts.push({
                source: source.source,
                outcome: signal.aborted
                  ? "timeout"
                  : "read_or_verification_failed",
              });
            } finally {
              clearTimeout(timer);
              disposeAttempt();
            }
          }
          throw new GatewayReadError(
            attempts,
            total.aborted || performance.now() >= deadline,
            cid,
          );
        } finally {
          disposeRequest();
        }
      },
    },
  };
  plans.set(client, plan);
  return client;
}
function isolatedNodeOptions() {
  return {
    libp2p: {
      services: {},
      addresses: { listen: [] },
      transports: [],
      connectionEncrypters: [],
      streamMuxers: [],
      peerDiscovery: [],
    },
    routers: [],
  };
}
/** Ordered host-owned sources only; no discovery, public fallback or redirects. */
export function createIpfsGatewayClient(
  url: string | readonly string[],
  options: GatewayClientOptions = {},
): GatewayClient {
  const urls = typeof url === "string" ? [url] : url;
  if (!Array.isArray(urls) || urls.length === 0 || urls.length > 16)
    throw new Error("IPFS Gateway list must contain 1 to 16 base URLs.");
  const timeoutMs = options.timeoutMs ?? 30_000;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? 5_000;
  for (const value of [timeoutMs, attemptTimeoutMs])
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)
      throw new Error("Invalid IPFS Gateway timeout.");
  const sources = urls.map((base: string) =>
    gatewaySource(base, options.allowPath),
  );
  if (new Set(sources.map(({ source }) => source)).size !== sources.length)
    throw new Error("Duplicate IPFS Gateway base URL.");
  return readClient({ sources, timeoutMs, attemptTimeoutMs });
}
function gatewaySource(url: string, allowPath = false): ReadSource {
  const endpoint = new URL(url);
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.href.includes("?") ||
    endpoint.href.includes("#") ||
    (!allowPath && endpoint.pathname !== "/")
  )
    throw new Error("IPFS endpoint must be an HTTP(S) Gateway base URL.");
  if (allowPath && endpoint.pathname !== "/")
    return {
      source: endpoint.href,
      async read(value, signal) {
        const cid = CID.parse(value);
        const target = new URL(endpoint);
        target.pathname = `${target.pathname.replace(/\/$/, "")}/ipfs/${encodeURIComponent(value)}`;
        target.searchParams.set("format", "raw");
        const response = await fetch(target, {
          signal,
          redirect: "error",
          credentials: "omit",
          headers: { accept: "application/vnd.ipld.raw" },
        });
        if (!response.ok || !response.body)
          throw new Error("Gateway block read failed.");
        const reader = response.body.getReader(),
          parts: Uint8Array[] = [];
        let length = 0;
        try {
          for (;;) {
            const item = await reader.read();
            if (item.done) break;
            const chunk: unknown = item.value;
            if (!(chunk instanceof Uint8Array))
              throw new Error("Gateway must return bytes.");
            length += chunk.length;
            if (length > 2 * 1024 * 1024)
              throw new Error("IPFS block capacity exceeded.");
            parts.push(chunk);
          }
        } finally {
          await closeOwnedReader(reader);
        }
        const bytes = Buffer.concat(parts, length);
        if (
          cid.multihash.code !== sha256.code ||
          !Buffer.from((await sha256.digest(bytes)).bytes).equals(
            Buffer.from(cid.multihash.bytes),
          )
        )
          throw new Error("Gateway CID verification failed.");
        return bytes;
      },
    };
  return {
    source: endpoint.href,
    async read(cid, signal) {
      signal.throwIfAborted();
      const [
        { trustlessGateway },
        { createHeliaHTTP },
        { httpGatewayRouting },
      ] = await Promise.all([
        import("@helia/block-brokers"),
        import("@helia/http"),
        import("@helia/routers"),
      ]);
      signal.throwIfAborted();
      const requestDisposers: Array<() => void> = [];
      const node = await createHeliaHTTP({
        ...isolatedNodeOptions(),
        routers: [
          httpGatewayRouting({ gateways: [endpoint.href], shuffle: false }),
        ],
        blockBrokers: [
          trustlessGateway({
            allowInsecure: endpoint.protocol === "http:",
            allowLocal: true,
            transformRequestInit: (init) => {
              const composed = composeSignals(signal, init.signal ?? undefined);
              requestDisposers.push(composed.dispose);
              return {
                ...init,
                redirect: "error",
                credentials: "omit",
                signal: composed.signal,
              };
            },
          }),
        ],
      });
      try {
        const parts: Uint8Array[] = [];
        for await (const part of node.blockstore.get(CID.parse(cid), {
          signal,
        }))
          parts.push(part);
        signal.throwIfAborted();
        return Buffer.concat(parts);
      } finally {
        for (const dispose of requestDisposers) dispose();
        await stopOwnedNode(node);
      }
    },
  };
}

/** Existing explicit hint policy is retained, never inferred from request data. */
export function withGatewayHints(
  primary: IpfsClient,
  hints: readonly string[],
  allowGateway?: (url: URL) => boolean,
): IpfsClient {
  if (!allowGateway || hints.length === 0) return primary;
  const plan = plans.get(primary) ?? {
    sources: [
      {
        source: "caller-owned IPFS client",
        read: (cid: string, signal: AbortSignal) =>
          primary.block.get(cid, { signal }),
      },
    ],
    timeoutMs: 30_000,
    attemptTimeoutMs: 5_000,
  };
  const sources = [...plan.sources];
  for (const base of hints) {
    if (sources.some(({ source }) => source === new URL(base).href)) continue;
    // Validate/access the base only after the policy approves this block's URL.
    sources.push({
      source: new URL(base).href,
      allowed: (cid) =>
        allowGateway(
          new URL(`${base.replace(/\/+$/, "")}/ipfs/${cid}?format=raw`),
        ),
      read: (cid, signal) => gatewaySource(base).read(cid, signal),
    });
  }
  return readClient({ ...plan, sources });
}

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
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MULTI_SOURCE_ATTEMPT_TIMEOUT_MS = 5_000;

/** @internal Bounded monotonic phase timings for one gateway source attempt. */
export interface GatewayAttemptPhases {
  readonly transport: "helia" | "raw-path";
  readonly attemptTimeoutMs: number;
  readonly totalTimeoutMs: number;
  readonly loadMs: number | null;
  readonly nodeReadyMs: number | null;
  readonly firstRequestPrepMs: number | null;
  readonly firstBytesMs: number | null;
  readonly stopMs: number | null;
  readonly totalMs: number;
  readonly requestPrepCount: number;
  readonly outcome:
    | "ok"
    | "timeout"
    | "aborted"
    | "read_or_verification_failed"
    | "cleanup_failed";
}

type GatewayPhaseObserver = (phases: GatewayAttemptPhases) => void;
let gatewayPhaseObserver: GatewayPhaseObserver | undefined;

/** @internal Test/diagnostic seam for bounded monotonic attempt phase timings. */
export function setGatewayPhaseObserverForTesting(
  observer: GatewayPhaseObserver | undefined,
): void {
  gatewayPhaseObserver = observer;
}

function reportAttemptPhases(phases: GatewayAttemptPhases): void {
  if (!gatewayPhaseObserver) return;
  try {
    gatewayPhaseObserver(phases);
  } catch {
    // Diagnostic observers must never interfere with content acquisition.
  }
}

interface ReadAttemptContext {
  readonly deadline: number;
  readonly attemptTimeoutMs: number;
  readonly totalTimeoutMs: number;
}
interface ReadSource {
  source: string;
  read(
    cid: string,
    signal: AbortSignal,
    context: ReadAttemptContext,
  ): Promise<Uint8Array>;
  allowed?(cid: string): boolean;
}
interface ReadPlan {
  sources: ReadSource[];
  timeoutMs: number;
  explicitAttemptTimeoutMs?: number;
}
const plans = new WeakMap<IpfsClient, ReadPlan>();

function effectiveAttemptTimeoutMs(plan: ReadPlan): number {
  const base =
    plan.explicitAttemptTimeoutMs !== undefined
      ? plan.explicitAttemptTimeoutMs
      : plan.sources.length <= 1
        ? plan.timeoutMs
        : DEFAULT_MULTI_SOURCE_ATTEMPT_TIMEOUT_MS;
  return Math.min(plan.timeoutMs, base);
}

/** @internal Inspect effective per-attempt timeout for a finalized gateway plan. */
export function resolveGatewayAttemptTimeoutMs(
  client: IpfsClient,
): number | undefined {
  const plan = plans.get(client);
  return plan ? effectiveAttemptTimeoutMs(plan) : undefined;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

function classifyFailureOutcome(
  error: unknown,
  signal: AbortSignal,
): Exclude<GatewayAttemptPhases["outcome"], "ok" | "cleanup_failed"> {
  if (isTimeoutError(error)) return "timeout";
  if (signal.aborted) {
    return isTimeoutError(signal.reason) ? "timeout" : "aborted";
  }
  return "read_or_verification_failed";
}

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
  const attemptTimeoutMs = effectiveAttemptTimeoutMs(plan);
  const read = (
    source: ReadSource,
    cid: string,
    signal: AbortSignal,
    context: ReadAttemptContext,
  ) => {
    const operation = Promise.resolve().then(() =>
      source.read(cid, signal, context),
    );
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
          const totalController = new AbortController();
          const totalTimer = setTimeout(() => {
            totalController.abort(
              new DOMException(
                "Gateway total budget timed out.",
                "TimeoutError",
              ),
            );
          }, plan.timeoutMs);
          const total = totalController.signal;
          const attempts: GatewayAttempt[] = [];
          try {
            for (const source of plan.sources) {
              requestSignal.throwIfAborted();
              if (total.aborted || performance.now() >= deadline) break;
              if (source.allowed && !source.allowed(cid)) continue;
              const now = performance.now();
              if (now >= deadline) break;
              const attemptDeadline = Math.min(
                deadline,
                now + attemptTimeoutMs,
              );
              const remainingAttemptMs = Math.max(
                1,
                Math.ceil(attemptDeadline - now),
              );
              const attempt = new AbortController();
              const timer = setTimeout(() => {
                attempt.abort(
                  new DOMException(
                    "Gateway attempt timed out.",
                    "TimeoutError",
                  ),
                );
              }, remainingAttemptMs);
              const { signal, dispose: disposeAttempt } = composeSignals(
                total,
                attempt.signal,
                requestSignal,
              );
              const context: ReadAttemptContext = {
                deadline: attemptDeadline,
                attemptTimeoutMs,
                totalTimeoutMs: plan.timeoutMs,
              };
              try {
                const bytes = await bounded(
                  () => read(source, cid, signal, context),
                  signal,
                );
                signal.throwIfAborted();
                if (performance.now() >= attemptDeadline) {
                  attempts.push({ source: source.source, outcome: "timeout" });
                  continue;
                }
                return bytes;
              } catch (error) {
                requestSignal.throwIfAborted();
                const timedOut =
                  signal.aborted ||
                  isTimeoutError(error) ||
                  performance.now() >= attemptDeadline;
                attempts.push({
                  source: source.source,
                  outcome: timedOut ? "timeout" : "read_or_verification_failed",
                });
              } finally {
                clearTimeout(timer);
                disposeAttempt();
              }
            }
          } finally {
            clearTimeout(totalTimer);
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const explicitAttemptTimeoutMs = options.attemptTimeoutMs;
  const timeoutsToCheck =
    explicitAttemptTimeoutMs !== undefined
      ? [timeoutMs, explicitAttemptTimeoutMs]
      : [timeoutMs];
  for (const value of timeoutsToCheck)
    if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647)
      throw new Error("Invalid IPFS Gateway timeout.");
  const sources = urls.map((base: string) =>
    gatewaySource(base, options.allowPath),
  );
  if (new Set(sources.map(({ source }) => source)).size !== sources.length)
    throw new Error("Duplicate IPFS Gateway base URL.");
  return readClient({
    sources,
    timeoutMs,
    ...(explicitAttemptTimeoutMs !== undefined
      ? { explicitAttemptTimeoutMs }
      : {}),
  });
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
      async read(value, signal, context) {
        const startedAt = performance.now();
        let firstRequestPrepMs: number | null = null;
        let firstBytesMs: number | null = null;
        let stopMs: number | null = null;
        let requestPrepCount = 0;
        let outcome: GatewayAttemptPhases["outcome"] =
          "read_or_verification_failed";
        try {
          signal.throwIfAborted();
          if (performance.now() >= context.deadline) {
            throw new DOMException(
              "Gateway attempt timed out.",
              "TimeoutError",
            );
          }
          const cid = CID.parse(value);
          const target = new URL(endpoint);
          target.pathname = `${target.pathname.replace(/\/$/, "")}/ipfs/${encodeURIComponent(value)}`;
          target.searchParams.set("format", "raw");
          requestPrepCount = 1;
          firstRequestPrepMs = Math.max(0, performance.now() - startedAt);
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
          const runReaderCleanup = async (): Promise<void> => {
            const stopStart = performance.now();
            try {
              await closeOwnedReader(reader);
            } catch (cleanupError) {
              outcome = "cleanup_failed";
              throw cleanupError;
            } finally {
              stopMs = Math.max(0, performance.now() - stopStart);
            }
          };
          try {
            for (;;) {
              const item = await reader.read();
              if (item.done) break;
              const chunk: unknown = item.value;
              if (!(chunk instanceof Uint8Array))
                throw new Error("Gateway must return bytes.");
              if (firstBytesMs === null) {
                firstBytesMs = Math.max(0, performance.now() - startedAt);
              }
              length += chunk.length;
              if (length > 2 * 1024 * 1024)
                throw new Error("IPFS block capacity exceeded.");
              parts.push(chunk);
            }
          } finally {
            await runReaderCleanup();
          }
          const bytes = Buffer.concat(parts, length);
          if (
            cid.multihash.code !== sha256.code ||
            !Buffer.from((await sha256.digest(bytes)).bytes).equals(
              Buffer.from(cid.multihash.bytes),
            )
          )
            throw new Error("Gateway CID verification failed.");
          outcome = "ok";
          return bytes;
        } catch (error) {
          outcome =
            error instanceof GatewayCleanupError
              ? "cleanup_failed"
              : classifyFailureOutcome(error, signal);
          throw error;
        } finally {
          reportAttemptPhases({
            transport: "raw-path",
            attemptTimeoutMs: context.attemptTimeoutMs,
            totalTimeoutMs: context.totalTimeoutMs,
            loadMs: null,
            nodeReadyMs: null,
            firstRequestPrepMs,
            firstBytesMs,
            stopMs,
            totalMs: Math.max(0, performance.now() - startedAt),
            requestPrepCount,
            outcome,
          });
        }
      },
    };
  return {
    source: endpoint.href,
    async read(cid, signal, context) {
      const startedAt = performance.now();
      let loadMs: number | null = null;
      let nodeReadyMs: number | null = null;
      let firstRequestPrepMs: number | null = null;
      let firstBytesMs: number | null = null;
      let stopMs: number | null = null;
      let requestPrepCount = 0;
      let outcome: GatewayAttemptPhases["outcome"] =
        "read_or_verification_failed";
      try {
        signal.throwIfAborted();
        if (performance.now() >= context.deadline) {
          throw new DOMException("Gateway attempt timed out.", "TimeoutError");
        }
        const loadStart = performance.now();
        const [
          { trustlessGateway },
          { createHeliaHTTP },
          { httpGatewayRouting },
        ] = await Promise.all([
          import("@helia/block-brokers"),
          import("@helia/http"),
          import("@helia/routers"),
        ]);
        loadMs = Math.max(0, performance.now() - loadStart);
        signal.throwIfAborted();
        if (performance.now() >= context.deadline) {
          throw new DOMException("Gateway attempt timed out.", "TimeoutError");
        }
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
                signal.throwIfAborted();
                if (performance.now() >= context.deadline) {
                  throw new DOMException(
                    "Gateway attempt timed out.",
                    "TimeoutError",
                  );
                }
                requestPrepCount += 1;
                if (firstRequestPrepMs === null) {
                  firstRequestPrepMs = Math.max(
                    0,
                    performance.now() - startedAt,
                  );
                }
                const composed = composeSignals(
                  signal,
                  init.signal ?? undefined,
                );
                requestDisposers.push(composed.dispose);
                composed.signal.throwIfAborted();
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
        nodeReadyMs = Math.max(0, performance.now() - startedAt);
        const runNodeCleanup = async (): Promise<void> => {
          const stopStart = performance.now();
          try {
            await stopOwnedNode(node);
          } catch (cleanupError) {
            outcome = "cleanup_failed";
            throw cleanupError;
          } finally {
            stopMs = Math.max(0, performance.now() - stopStart);
          }
        };
        try {
          signal.throwIfAborted();
          if (performance.now() >= context.deadline) {
            throw new DOMException(
              "Gateway attempt timed out.",
              "TimeoutError",
            );
          }
          const parts: Uint8Array[] = [];
          for await (const part of node.blockstore.get(CID.parse(cid), {
            signal,
          })) {
            if (firstBytesMs === null) {
              firstBytesMs = Math.max(0, performance.now() - startedAt);
            }
            parts.push(part);
          }
          signal.throwIfAborted();
          outcome = "ok";
          return Buffer.concat(parts);
        } finally {
          for (const dispose of requestDisposers) dispose();
          await runNodeCleanup();
        }
      } catch (error) {
        outcome =
          error instanceof GatewayCleanupError
            ? "cleanup_failed"
            : classifyFailureOutcome(error, signal);
        throw error;
      } finally {
        reportAttemptPhases({
          transport: "helia",
          attemptTimeoutMs: context.attemptTimeoutMs,
          totalTimeoutMs: context.totalTimeoutMs,
          loadMs,
          nodeReadyMs,
          firstRequestPrepMs,
          firstBytesMs,
          stopMs,
          totalMs: Math.max(0, performance.now() - startedAt),
          requestPrepCount,
          outcome,
        });
      }
    },
  };
}

/** @internal Create a policy-gated hint-only client when no primary gateway is configured. */
export function createHintOnlyGatewayClient(
  hints: readonly string[],
  allowGateway: (url: URL) => boolean,
): GatewayClient {
  const sources: ReadSource[] = [];
  for (const base of hints) {
    const href = new URL(base).href;
    if (sources.some(({ source }) => source === href)) continue;
    sources.push({
      source: href,
      allowed: (cid) =>
        allowGateway(
          new URL(`${base.replace(/\/+$/, "")}/ipfs/${cid}?format=raw`),
        ),
      read: (cid, signal, context) =>
        gatewaySource(base).read(cid, signal, context),
    });
  }
  return readClient({ sources, timeoutMs: DEFAULT_TIMEOUT_MS });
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
    timeoutMs: DEFAULT_TIMEOUT_MS,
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
      read: (cid, signal, context) =>
        gatewaySource(base).read(cid, signal, context),
    });
  }
  return readClient({ ...plan, sources });
}

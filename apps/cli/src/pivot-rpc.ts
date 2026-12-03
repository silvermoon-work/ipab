import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTcpServer } from "node:net";
import { CID } from "multiformats/cid";
import {
  canonicalService,
  isCanonicalPublicKey,
  ServiceError,
} from "@ipab/bundle/pointer/protocol";
import {
  importPrivateKeyPkcs8,
  importPublicKeyRaw,
  randomBytes,
  signEd25519,
  toBase64Url,
  verifyEd25519,
} from "@ipab/bundle/pointer/crypto";
import {
  boundedText,
  parseScopeWriteReceipt,
  RESOURCE_ID_PATTERN,
  type ScopeWriteReceipt,
} from "@ipab/bundle/pointer/scope";
import { HostError, message, object } from "./errors.js";
import {
  p2pClose,
  p2pListen,
  probePeer,
  validateAddress,
  type KuboNode,
  type p2pForward,
} from "./kubo.js";
import {
  validateSearchParams,
  type SearchApiResponse,
  type ValidatedSearchParams,
} from "./search-index.js";

export const PIVOT_PROTOCOL = "/x/ipab-pivot/1.0.0";
export const PIVOT_RECEIPT_PROTOCOL = PIVOT_PROTOCOL;
export const MAX_PIVOT_RPC_BYTES = 64 * 1024;
const MAX_REQUEST_URL_BYTES = 4096;

export interface PivotStatus {
  v: 1;
  ready: boolean;
  headCid: string | null;
  indexedHeadCid: string | null;
  syncError: string | null;
}

export interface PivotReplicateRequest {
  v: 1;
  service: string;
  scopeId: string;
  headId: string;
  epoch: number;
  headCid: string;
  member: string;
  timestamp: number;
  nonce: string;
  signature: string;
}

export function pivotReplicateSigningMessage(
  request: Omit<PivotReplicateRequest, "signature">,
): string {
  return JSON.stringify([
    "IPAB-PIVOT-REPLICATE/1",
    request.service,
    request.scopeId,
    request.headId,
    request.epoch,
    request.headCid,
    request.member,
    request.timestamp,
    request.nonce,
  ]);
}

export function parsePivotReplicateRequest(
  input: unknown,
): PivotReplicateRequest {
  const data = object(input, "Pivot replicate request");
  let validCid: boolean;
  try {
    validCid =
      typeof data.headCid === "string" &&
      CID.parse(data.headCid).toV1().toString() === data.headCid;
  } catch {
    throw new HostError("Invalid replicate headCid.");
  }
  if (
    Object.keys(data).sort().join() !==
      "epoch,headCid,headId,member,nonce,scopeId,service,signature,timestamp,v" ||
    data.v !== 1 ||
    typeof data.service !== "string" ||
    canonicalService(data.service) !== data.service ||
    typeof data.scopeId !== "string" ||
    !RESOURCE_ID_PATTERN.test(data.scopeId) ||
    typeof data.headId !== "string" ||
    !RESOURCE_ID_PATTERN.test(data.headId) ||
    typeof data.epoch !== "number" ||
    !Number.isSafeInteger(data.epoch) ||
    data.epoch < 1 ||
    typeof data.headCid !== "string" ||
    !validCid ||
    !isCanonicalPublicKey(data.member) ||
    typeof data.timestamp !== "number" ||
    !Number.isSafeInteger(data.timestamp) ||
    data.timestamp < 0 ||
    typeof data.nonce !== "string" ||
    !/^[A-Za-z0-9_-]{22,128}$/.test(data.nonce) ||
    typeof data.signature !== "string" ||
    !/^[A-Za-z0-9_-]{86}$/.test(data.signature)
  )
    throw new HostError("Invalid Pivot replicate request.");
  return {
    v: 1,
    service: data.service,
    scopeId: data.scopeId,
    headId: data.headId,
    epoch: data.epoch,
    headCid: data.headCid,
    member: data.member,
    timestamp: data.timestamp,
    nonce: data.nonce,
    signature: data.signature,
  };
}

export async function signPivotReplicateRequest(
  input: Omit<PivotReplicateRequest, "v" | "timestamp" | "nonce" | "signature">,
  privateKey: string,
): Promise<PivotReplicateRequest> {
  const body: Omit<PivotReplicateRequest, "signature"> = {
    ...input,
    v: 1,
    timestamp: Math.floor(Date.now() / 1000),
    nonce: toBase64Url(randomBytes(24)),
  };
  return parsePivotReplicateRequest({
    ...body,
    signature: await signEd25519(
      await importPrivateKeyPkcs8(privateKey),
      pivotReplicateSigningMessage(body),
    ),
  });
}

export async function verifyPivotReplicateRequest(
  request: PivotReplicateRequest,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<void> {
  if (Math.abs(request.timestamp - nowSec) > 60)
    throw new HostError(
      "Replicate request timestamp must be within 60 seconds.",
    );
  const { signature, ...body } = request;
  if (
    !(await verifyEd25519(
      await importPublicKeyRaw(request.member),
      signature,
      pivotReplicateSigningMessage(body),
    ))
  )
    throw new HostError(
      "Invalid member signature on Pivot replicate request.",
      1,
      "PIVOT_UNAUTHORIZED",
    );
}

export function parsePivotStatus(input: unknown): PivotStatus {
  const data = object(input, "Pivot status");
  const cid = (value: unknown): value is string | null =>
    value === null ||
    (typeof value === "string" && CID.parse(value).toV1().toString() === value);
  if (
    data.v !== 1 ||
    typeof data.ready !== "boolean" ||
    !cid(data.headCid) ||
    !cid(data.indexedHeadCid) ||
    !(data.syncError === null || typeof data.syncError === "string") ||
    (data.ready && data.headCid === null)
  )
    throw new HostError("Invalid Pivot status.");
  return {
    v: 1,
    ready: data.ready,
    headCid: data.headCid,
    indexedHeadCid: data.indexedHeadCid,
    syncError: data.syncError,
  };
}

export interface PivotReceiptRequest {
  v: 1;
  service: string;
  scopeId: string;
  headId: string;
  epoch: number;
  root: string;
  ifCid: string;
  idempotencyKey: string;
  member: string;
  timestamp: number;
  nonce: string;
  addresses: string[];
  signature: string;
}

export interface PivotReceiptResponse {
  v: 1;
  receipt: ScopeWriteReceipt;
}

export function pivotReceiptSigningMessage(
  request: Omit<PivotReceiptRequest, "signature">,
): string {
  return JSON.stringify([
    "IPAB-PIVOT-RECEIPT/1",
    request.service,
    request.scopeId,
    request.headId,
    request.epoch,
    request.root,
    request.ifCid,
    request.idempotencyKey,
    request.member,
    request.timestamp,
    request.nonce,
    request.addresses,
  ]);
}

export function parsePivotReceiptRequest(input: unknown): PivotReceiptRequest {
  const data = object(input, "Pivot receipt request");
  if (
    Object.keys(data).sort().join() !==
      "addresses,epoch,headId,idempotencyKey,ifCid,member,nonce,root,scopeId,service,signature,timestamp,v" ||
    data.v !== 1 ||
    typeof data.service !== "string" ||
    typeof data.scopeId !== "string" ||
    !RESOURCE_ID_PATTERN.test(data.scopeId) ||
    typeof data.headId !== "string" ||
    !RESOURCE_ID_PATTERN.test(data.headId) ||
    typeof data.epoch !== "number" ||
    !Number.isSafeInteger(data.epoch) ||
    data.epoch < 1 ||
    typeof data.root !== "string" ||
    typeof data.ifCid !== "string" ||
    typeof data.idempotencyKey !== "string" ||
    !/^[A-Za-z0-9._-]{16,128}$/.test(data.idempotencyKey) ||
    !isCanonicalPublicKey(data.member) ||
    typeof data.timestamp !== "number" ||
    !Number.isSafeInteger(data.timestamp) ||
    data.timestamp < 0 ||
    typeof data.nonce !== "string" ||
    !/^[A-Za-z0-9_-]{22,128}$/.test(data.nonce) ||
    !Array.isArray(data.addresses) ||
    data.addresses.length > 16 ||
    !data.addresses.every((address) => typeof address === "string") ||
    typeof data.signature !== "string" ||
    !/^[A-Za-z0-9_-]{86}$/.test(data.signature)
  )
    throw new HostError("Invalid Pivot receipt request.");
  let service: string;
  try {
    service = canonicalService(data.service);
    if (service !== data.service)
      throw new HostError("Noncanonical Pivot receipt service URL.");
    if (CID.parse(data.root).toV1().toString() !== data.root)
      throw new HostError("Invalid Pivot receipt root CID.");
    if (CID.parse(data.ifCid).toString() !== data.ifCid)
      throw new HostError("Invalid Pivot receipt ifCid.");
  } catch (cause) {
    if (cause instanceof HostError) throw cause;
    throw new HostError("Invalid Pivot receipt request.");
  }
  return {
    v: 1,
    service,
    scopeId: data.scopeId,
    headId: data.headId,
    epoch: data.epoch,
    root: data.root,
    ifCid: data.ifCid,
    idempotencyKey: data.idempotencyKey,
    member: data.member,
    timestamp: data.timestamp,
    nonce: data.nonce,
    addresses: data.addresses,
    signature: data.signature,
  };
}

export async function signPivotReceiptRequest(
  input: Omit<
    PivotReceiptRequest,
    "v" | "signature" | "timestamp" | "nonce"
  > & {
    timestamp?: number;
    nonce?: string;
  },
  privateKey: string,
): Promise<PivotReceiptRequest> {
  const body: Omit<PivotReceiptRequest, "signature"> = {
    v: 1,
    service: canonicalService(input.service),
    scopeId: input.scopeId,
    headId: input.headId,
    epoch: input.epoch,
    root: input.root,
    ifCid: input.ifCid,
    idempotencyKey: input.idempotencyKey,
    member: input.member,
    timestamp: input.timestamp ?? Math.floor(Date.now() / 1000),
    nonce: input.nonce ?? toBase64Url(randomBytes(24)),
    addresses: input.addresses.slice(0, 16),
  };
  const signature = await signEd25519(
    await importPrivateKeyPkcs8(privateKey),
    pivotReceiptSigningMessage(body),
  );
  return parsePivotReceiptRequest({ ...body, signature });
}

export async function verifyPivotReceiptRequest(
  request: PivotReceiptRequest,
  expectedPeerId: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<void> {
  if (Math.abs(request.timestamp - nowSec) > 60)
    throw new HostError("Receipt request timestamp must be within 60 seconds.");
  for (const address of request.addresses)
    validateAddress(address, expectedPeerId);
  const { signature, ...body } = request;
  const ok = await verifyEd25519(
    await importPublicKeyRaw(request.member),
    signature,
    pivotReceiptSigningMessage(body),
  );
  if (!ok)
    throw new HostError("Invalid member signature on Pivot receipt request.");
}

export function parsePivotReceiptResponse(
  input: unknown,
): PivotReceiptResponse {
  const data = object(input, "Pivot receipt response");
  if (Object.keys(data).sort().join() !== "receipt,v" || data.v !== 1)
    throw new HostError("Invalid Pivot receipt response.");
  return {
    v: 1,
    receipt: parseScopeWriteReceipt(data.receipt),
  };
}

async function readBoundedBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk)
        : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > MAX_PIVOT_RPC_BYTES)
      throw new ServiceError(413, "too_large", "request body too large");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface PivotServer {
  port: number;
  address: string;
  readonly listening: boolean;
  close: () => Promise<void>;
}

export type PivotReceiptServer = PivotServer;

export type PivotReceiptHandler = (
  request: PivotReceiptRequest,
  signal: AbortSignal,
) => Promise<ScopeWriteReceipt>;

export interface PivotServiceHandlers {
  receipt?: PivotReceiptHandler;
  status?: (signal: AbortSignal) => Promise<PivotStatus>;
  replicate?: (
    request: PivotReplicateRequest,
    signal: AbortSignal,
  ) => Promise<{ ready: true; headCid: string }>;
  search?: (params: ValidatedSearchParams) => SearchApiResponse | null;
  diagnostic?: (text: string) => void;
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  response.end(payload);
}

export async function startPivotHttpServer(
  handlers: PivotServiceHandlers,
): Promise<PivotServer> {
  const server = createServer((request, response) => {
    const controller = new AbortController();
    response.once("close", () => {
      if (!response.writableEnded) controller.abort();
    });
    void (async () => {
      const rawUrl = request.url ?? "";
      if (Buffer.byteLength(rawUrl) > MAX_REQUEST_URL_BYTES) {
        sendJson(response, 414, { error: "Request URI too long." });
        return;
      }
      const parsedUrl = new URL(rawUrl, "http://127.0.0.1");

      if (
        (parsedUrl.pathname === "/v1/status" && handlers.status) ||
        (parsedUrl.pathname === "/v1/replicate" && handlers.replicate)
      ) {
        const statusRequest = parsedUrl.pathname === "/v1/status";
        if (request.method !== (statusRequest ? "GET" : "POST")) {
          sendJson(response, 405, { error: "Method not allowed." });
          return;
        }
        try {
          if (statusRequest) {
            sendJson(response, 200, await handlers.status!(controller.signal));
          } else {
            let input: unknown;
            try {
              input = JSON.parse(await readBoundedBody(request)) as unknown;
            } catch (cause) {
              if (cause instanceof ServiceError) throw cause;
              throw new HostError("Invalid replicate JSON.");
            }
            const result = await handlers.replicate!(
              parsePivotReplicateRequest(input),
              controller.signal,
            );
            sendJson(response, 200, result);
          }
        } catch (cause) {
          const status =
            cause instanceof ServiceError
              ? cause.status
              : cause instanceof HostError &&
                  cause.code === "PIVOT_UNAUTHORIZED"
                ? 403
                : cause instanceof HostError
                  ? 400
                  : 500;
          handlers.diagnostic?.(
            `Pivot ${statusRequest ? "status" : "replicate"} failed: ${message(cause)}`,
          );
          if (!response.headersSent)
            sendJson(response, status, {
              error: { message: message(cause).slice(0, 512) },
            });
        }
        return;
      }

      if (parsedUrl.pathname === "/v1/search") {
        try {
          if (request.method !== "GET") {
            sendJson(response, 405, { error: "Method not allowed." });
            return;
          }
          let validated: ValidatedSearchParams;
          try {
            validated = validateSearchParams({
              q: parsedUrl.searchParams.get("q"),
              prefix: parsedUrl.searchParams.get("prefix"),
              kind: parsedUrl.searchParams.get("kind"),
              schemaCid: parsedUrl.searchParams.get("schemaCid"),
              limit: parsedUrl.searchParams.get("limit"),
              offset: parsedUrl.searchParams.get("offset"),
            });
          } catch (cause) {
            sendJson(response, 400, {
              error: cause instanceof Error ? cause.message : String(cause),
            });
            return;
          }
          const result = handlers.search?.(validated) ?? null;
          if (!result) {
            sendJson(response, 503, {
              error: "Search index is not ready yet.",
            });
            return;
          }
          sendJson(response, 200, result);
        } catch (cause) {
          handlers.diagnostic?.(
            `Pivot search server error: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
          if (!response.headersSent)
            sendJson(response, 500, { error: "Internal search error." });
        }
        return;
      }

      if (parsedUrl.pathname === "/v1/receipt" && handlers.receipt) {
        try {
          if (request.method !== "POST") {
            response.writeHead(405, { "content-type": "application/json" });
            response.end(
              JSON.stringify({ error: { message: "method not allowed" } }),
            );
            return;
          }
          const raw = await readBoundedBody(request);
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw) as unknown;
          } catch {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(
              JSON.stringify({ error: { message: "invalid JSON" } }),
            );
            return;
          }
          const receiptRequest = parsePivotReceiptRequest(parsed);
          const receipt = await handlers.receipt(
            receiptRequest,
            controller.signal,
          );
          const payload: PivotReceiptResponse = { v: 1, receipt };
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(payload));
        } catch (cause) {
          const status =
            cause instanceof ServiceError
              ? cause.status
              : cause instanceof HostError &&
                  cause.code === "PIVOT_UNAUTHORIZED"
                ? 403
                : cause instanceof HostError
                  ? 400
                  : 500;
          const text =
            cause instanceof ServiceError || cause instanceof HostError
              ? message(cause)
              : "Pivot receipt request failed.";
          if (status === 500) {
            handlers.diagnostic?.(
              `Pivot receipt server error: ${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}`,
            );
          }
          if (!response.headersSent) {
            response.writeHead(status, { "content-type": "application/json" });
            response.end(
              JSON.stringify({ error: { message: text.slice(0, 512) } }),
            );
          }
        }
        return;
      }

      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "not found" } }));
    })();
  });
  server.requestTimeout = 90_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 64;
  const close = () =>
    new Promise<void>((accept, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else accept();
      });
      server.closeAllConnections();
    });
  await new Promise<void>((accept, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      accept();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await close();
    throw new HostError("Pivot HTTP server did not bind loopback.");
  }
  return {
    port: address.port,
    address: `/ip4/127.0.0.1/tcp/${address.port}`,
    get listening() {
      return server.listening;
    },
    close,
  };
}

export async function startPivotReceiptHttpServer(
  handler: PivotReceiptHandler,
): Promise<PivotReceiptServer> {
  return startPivotHttpServer({ receipt: handler });
}

async function freeLoopbackPort(): Promise<number> {
  const server = createTcpServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new HostError("No free loopback port."));
        return;
      }
      server.close((error) => {
        if (error) reject(error);
        else resolve(address.port);
      });
    });
  });
}

async function kuboP2pRpc(
  node: KuboNode,
  endpoint: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<void> {
  const response = await fetcher(`${node.api}/api/v0/${endpoint}`, {
    method: "POST",
    headers: { authorization: `Bearer ${node.auth}` },
    redirect: "error",
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  const text = await boundedText(response);
  if (!response.ok)
    throw new HostError(
      `Kubo ${endpoint.split("?")[0]} failed (HTTP ${response.status}): ${text.slice(0, 256)}`,
    );
}

export async function ensurePivotListener(
  node: KuboNode,
  targetAddress: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<boolean> {
  return p2pListen(node, PIVOT_PROTOCOL, targetAddress, signal, fetcher);
}

export async function mountPivotServer(
  node: KuboNode,
  handlers: PivotServiceHandlers,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PivotServer> {
  const httpServer = await startPivotHttpServer(handlers);
  const target = httpServer.address;
  const selfListen = `/p2p/${node.peerId}`;
  try {
    await p2pListen(node, PIVOT_PROTOCOL, target, signal, fetcher);
  } catch (cause) {
    await httpServer.close();
    throw cause;
  }
  return {
    port: httpServer.port,
    address: target,
    get listening() {
      return httpServer.listening;
    },
    close: async () => {
      try {
        await p2pClose(
          node,
          {
            protocol: PIVOT_PROTOCOL,
            listenAddress: selfListen,
            targetAddress: target,
          },
          undefined,
          fetcher,
        ).catch(() => {});
      } finally {
        await httpServer.close();
      }
    },
  };
}

export async function mountPivotReceiptServer(
  node: KuboNode,
  handler: PivotReceiptHandler,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PivotReceiptServer> {
  return mountPivotServer(node, { receipt: handler }, fetcher, signal);
}

export async function withPivotP2pForward<T>(
  options: {
    node: KuboNode;
    pivotPeerId: string;
    pivotAddresses?: readonly string[];
    signal?: AbortSignal;
    fetcher?: typeof fetch;
    p2pForwardFn?: typeof p2pForward;
  },
  run: (endpoint: { host: string; port: number }) => Promise<T>,
): Promise<T> {
  options.signal?.throwIfAborted();
  if (options.pivotAddresses?.length)
    await probePeer(
      options.node,
      options.pivotPeerId,
      options.pivotAddresses,
      options.signal,
    ).catch(() => false);
  if (options.p2pForwardFn) {
    const forward = await options.p2pForwardFn(
      options.node,
      PIVOT_PROTOCOL,
      options.pivotPeerId,
      options.signal,
    );
    try {
      return await run({ host: forward.host, port: forward.port });
    } finally {
      await forward.close().catch(() => {});
    }
  }
  const fetcher = options.fetcher ?? fetch;
  const port = await freeLoopbackPort();
  const listenAddress = `/ip4/127.0.0.1/tcp/${port}`;
  const targetAddress = `/p2p/${options.pivotPeerId}`;
  await kuboP2pRpc(
    options.node,
    `p2p/forward?arg=${encodeURIComponent(PIVOT_PROTOCOL)}&arg=${encodeURIComponent(listenAddress)}&arg=${encodeURIComponent(targetAddress)}`,
    fetcher,
    options.signal,
  );
  try {
    return await run({ host: "127.0.0.1", port });
  } finally {
    await kuboP2pRpc(
      options.node,
      `p2p/close?protocol=${encodeURIComponent(PIVOT_PROTOCOL)}&listen-address=${encodeURIComponent(listenAddress)}`,
      fetcher,
    ).catch(() => {});
  }
}

export async function requestPivotReceiptOverP2p(
  node: KuboNode,
  pivotPeerId: string,
  pivotAddresses: readonly string[],
  request: PivotReceiptRequest,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<ScopeWriteReceipt> {
  return withPivotP2pForward(
    { node, pivotPeerId, pivotAddresses, signal, fetcher },
    async ({ host, port }) => {
      const response = await fetcher(`http://${host}:${port}/v1/receipt`, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify(request),
        redirect: "error",
        cache: "no-store",
        signal,
      });
      const text = await boundedText(response);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new HostError(
          `Pivot receipt RPC returned non-JSON (HTTP ${response.status}).`,
        );
      }

      if (!response.ok) {
        const detail =
          parsed &&
          typeof parsed === "object" &&
          "error" in parsed &&
          parsed.error &&
          typeof parsed.error === "object" &&
          "message" in parsed.error &&
          typeof parsed.error.message === "string"
            ? parsed.error.message
            : `HTTP ${response.status}`;
        throw new HostError(
          detail,
          1,
          response.status === 403 ? "PIVOT_UNAUTHORIZED" : undefined,
        );
      }
      return parsePivotReceiptResponse(parsed).receipt;
    },
  );
}

export async function pivotReadinessOverP2p(
  options: Parameters<typeof withPivotP2pForward>[0],
  request?: PivotReplicateRequest,
): Promise<PivotStatus | { ready: true; headCid: string }> {
  return withPivotP2pForward(options, async ({ host, port }) => {
    const response = await (options.fetcher ?? fetch)(
      `http://${host}:${port}/v1/${request ? "replicate" : "status"}`,
      {
        method: request ? "POST" : "GET",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        ...(request ? { body: JSON.stringify(request) } : {}),
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([
          ...(options.signal ? [options.signal] : []),
          AbortSignal.timeout(request ? 150_000 : 15_000),
        ]),
      },
    );
    const text = await boundedText(response);
    if (!response.ok)
      throw new HostError(
        `Pivot ${request ? "replicate" : "status"} failed (HTTP ${response.status}): ${text.slice(0, 512)}. Ensure the Pivot runs a version supporting /v1/status and /v1/replicate.`,
      );
    const input: unknown = JSON.parse(text);
    if (!request) return parsePivotStatus(input);
    const result = object(input, "Pivot replicate response");
    if (result.ready !== true || result.headCid !== request.headCid)
      throw new HostError("Pivot did not confirm the requested HEAD.");
    return { ready: true, headCid: request.headCid };
  });
}

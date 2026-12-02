import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { HostError } from "./errors.js";
import { bytes } from "./space.js";
import { p2pForward, type KuboNode } from "./kubo.js";
import type { NetworkingSnapshot } from "./swarm-observations.js";
import {
  parseSearchApiResponse,
  validateSearchParams,
  type SearchApiResponse,
  type SearchQueryParams,
  type ValidatedSearchParams,
} from "./search-index.js";

export const SEARCH_PROTOCOL = "/x/ipab-search/1";

const MAX_REQUEST_URL_BYTES = 4096;
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface SearchServerHandle {
  port: number;
  address: string;
  close: () => Promise<void>;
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

export async function startSearchServer(options: {
  query: (params: ValidatedSearchParams) => SearchApiResponse | null;
  diagnostic?: (text: string) => void;
}): Promise<SearchServerHandle> {
  const handler = (request: IncomingMessage, response: ServerResponse) => {
    try {
      const rawUrl = request.url ?? "";
      if (Buffer.byteLength(rawUrl) > MAX_REQUEST_URL_BYTES) {
        sendJson(response, 414, { error: "Request URI too long." });
        return;
      }
      if (request.method !== "GET") {
        sendJson(response, 405, { error: "Method not allowed." });
        return;
      }
      const parsed = new URL(rawUrl, "http://127.0.0.1");
      if (parsed.pathname !== "/v1/search") {
        sendJson(response, 404, { error: "Not found." });
        return;
      }
      let validated: ValidatedSearchParams;
      try {
        validated = validateSearchParams({
          q: parsed.searchParams.get("q"),
          prefix: parsed.searchParams.get("prefix"),
          kind: parsed.searchParams.get("kind"),
          schemaCid: parsed.searchParams.get("schemaCid"),
          limit: parsed.searchParams.get("limit"),
          offset: parsed.searchParams.get("offset"),
        });
      } catch (cause) {
        sendJson(response, 400, {
          error: cause instanceof Error ? cause.message : String(cause),
        });
        return;
      }
      const result = options.query(validated);
      if (!result) {
        sendJson(response, 503, {
          error: "Search index is not ready yet.",
        });
        return;
      }
      sendJson(response, 200, result);
    } catch (cause) {
      options.diagnostic?.(
        `Pivot search server error: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      if (!response.headersSent) {
        sendJson(response, 500, { error: "Internal search error." });
      }
    }
  };

  const server = createServer(handler);
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.maxConnections = 64;

  const close = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections();
    });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const bound = server.address();
    if (!bound || typeof bound === "string")
      throw new HostError("Pivot search server did not bind a loopback port.");
    return {
      port: bound.port,
      address: `/ip4/127.0.0.1/tcp/${bound.port}`,
      close,
    };
  } catch (cause) {
    if (server.listening) await close();
    throw cause;
  }
}

export function buildSearchQueryString(params: ValidatedSearchParams): string {
  const qs = new URLSearchParams();
  qs.set("q", params.q);
  if (params.prefix !== undefined) qs.set("prefix", params.prefix);
  if (params.kind !== "all") qs.set("kind", params.kind);
  if (params.schemaCid !== undefined) qs.set("schemaCid", params.schemaCid);
  qs.set("limit", String(params.limit));
  qs.set("offset", String(params.offset));
  return qs.toString();
}

export async function queryRemotePivotSearch(options: {
  node: KuboNode;
  pivotPeerId: string;
  params: SearchQueryParams;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  p2pForwardFn?: typeof p2pForward;
}): Promise<SearchApiResponse> {
  const validated = validateSearchParams(options.params);
  const forwardFn = options.p2pForwardFn ?? p2pForward;
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const forward = await forwardFn(
    options.node,
    SEARCH_PROTOCOL,
    options.pivotPeerId,
    options.signal,
  );
  try {
    const qs = buildSearchQueryString(validated);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;
    const response = await fetcher(
      `http://${forward.host}:${forward.port}/v1/search?${qs}`,
      {
        method: "GET",
        redirect: "error",
        signal: combinedSignal,
      },
    );
    const text = response.body
      ? new TextDecoder("utf-8", { fatal: true }).decode(
          await bytes(response.body, MAX_SEARCH_RESPONSE_BYTES),
        )
      : "";
    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === "string" && parsed.error)
          detail = `${detail}: ${parsed.error}`;
      } catch {
        // Ignore non-JSON error body.
      }
      throw new HostError(
        `Pivot ${options.pivotPeerId} search failed (${detail}).`,
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      throw new HostError(
        `Pivot ${options.pivotPeerId} returned invalid JSON for search.`,
      );
    }
    return parseSearchApiResponse(json);
  } finally {
    await forward.close().catch(() => {});
  }
}

export function rankPivotCandidates(
  candidates: readonly string[],
  snapshot?: NetworkingSnapshot | null,
  now = Date.now(),
): string[] {
  const unique = [...new Set(candidates)];
  if (!snapshot) return unique.sort();
  const connByPeer = new Map<string, "direct" | "relay">();
  for (const conn of snapshot.connections?.peers ?? []) {
    const existing = connByPeer.get(conn.peerId);
    if (existing !== "direct") connByPeer.set(conn.peerId, conn.transport);
  }
  const pivotByPeer = new Map(
    snapshot.pivots.map((pivot) => [pivot.peerId, pivot]),
  );
  const score = (peerId: string): [number, number, string] => {
    const conn = connByPeer.get(peerId);
    const obs = pivotByPeer.get(peerId);
    const cooling = obs !== undefined && obs.retryAt > now;
    if (conn === "direct" && !cooling) return [0, 0, peerId];
    if (conn === "relay" && !cooling) return [1, 0, peerId];
    if (obs?.selected && !cooling) return [2, obs.failures, peerId];
    if (!cooling) return [3, obs?.failures ?? 0, peerId];
    return [4, obs.retryAt, peerId];
  };
  return unique.sort((a, b) => {
    const sa = score(a);
    const sb = score(b);
    if (sa[0] !== sb[0]) return sa[0] - sb[0];
    if (sa[1] !== sb[1]) return sa[1] - sb[1];
    return sa[2] < sb[2] ? -1 : sa[2] > sb[2] ? 1 : 0;
  });
}

import { HostError } from "./errors.js";
import { bytes } from "./space.js";
import type { KuboNode, p2pForward } from "./kubo.js";
import type { NetworkingSnapshot } from "./swarm-observations.js";
import {
  PIVOT_PROTOCOL,
  startPivotHttpServer,
  withPivotP2pForward,
  type PivotServer,
} from "./pivot-rpc.js";
import {
  parseSearchApiResponse,
  validateSearchParams,
  type SearchApiResponse,
  type SearchQueryParams,
  type ValidatedSearchParams,
} from "./search-index.js";

export const SEARCH_PROTOCOL = PIVOT_PROTOCOL;

const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024;

export type SearchServerHandle = PivotServer;

export async function startSearchServer(options: {
  query: (params: ValidatedSearchParams) => SearchApiResponse | null;
  diagnostic?: (text: string) => void;
}): Promise<SearchServerHandle> {
  return startPivotHttpServer({
    search: options.query,
    ...(options.diagnostic ? { diagnostic: options.diagnostic } : {}),
  });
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
  pivotAddresses?: readonly string[];
  params: SearchQueryParams;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  p2pForwardFn?: typeof p2pForward;
}): Promise<SearchApiResponse> {
  const validated = validateSearchParams(options.params);
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  return withPivotP2pForward(
    {
      node: options.node,
      pivotPeerId: options.pivotPeerId,
      ...(options.pivotAddresses
        ? { pivotAddresses: options.pivotAddresses }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      fetcher,
      ...(options.p2pForwardFn ? { p2pForwardFn: options.p2pForwardFn } : {}),
    },
    async ({ host, port }) => {
      const qs = buildSearchQueryString(validated);
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const combinedSignal = options.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;
      const response = await fetcher(`http://${host}:${port}/v1/search?${qs}`, {
        method: "GET",
        redirect: "error",
        cache: "no-store",
        signal: combinedSignal,
      });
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
          else if (
            parsed.error &&
            typeof parsed.error === "object" &&
            "message" in parsed.error &&
            typeof parsed.error.message === "string"
          )
            detail = `${detail}: ${parsed.error.message}`;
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
    },
  );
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

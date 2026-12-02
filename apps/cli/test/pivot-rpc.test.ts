import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { CID } from "multiformats/cid";
import { base58btc } from "multiformats/bases/base58";
import { sha256 } from "multiformats/hashes/sha2";
import * as dagCbor from "@ipld/dag-cbor";
import * as rawCodec from "multiformats/codecs/raw";
import { IpfsStore } from "@ipab/ipfs-store";
import { ServiceError } from "@ipab/bundle/pointer/protocol";
import {
  generateKeyPair,
  importPrivateKeyPkcs8,
} from "@ipab/bundle/pointer/crypto";
import {
  issueScopeCertificate,
  signScopeWriteReceipt,
  uniqueId,
  valueCid,
  type ScopeWriteReceipt,
} from "@ipab/bundle/pointer/scope";
import { HostError } from "../src/errors.js";
import { encodeUnixfsDirectory } from "../src/unixfs-tree.js";
import {
  MAX_PIVOT_RPC_BYTES,
  PIVOT_PROTOCOL,
  mountPivotReceiptServer,
  mountPivotServer,
  parsePivotReceiptRequest,
  parsePivotReceiptResponse,
  requestPivotReceiptOverP2p,
  signPivotReceiptRequest,
  startPivotHttpServer,
  startPivotReceiptHttpServer,
  verifyPivotReceiptRequest,
  withPivotP2pForward,
  type PivotReceiptRequest,
} from "../src/pivot-rpc.js";
import { parsePublicationPins, pinPublication } from "../src/pivot-service.js";
import {
  buildSearchQueryString,
  queryRemotePivotSearch,
  rankPivotCandidates,
  startSearchServer,
} from "../src/search-service.js";
import type { KuboNode } from "../src/kubo.js";
import type { NetworkingSnapshot } from "../src/swarm-observations.js";

const VALID_CID_V1 =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const VALID_CID_V0 = "QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG";
const VALID_MEMBER_KEY = "A".repeat(43);

async function makeSignedRequest(
  overrides: Partial<
    Omit<PivotReceiptRequest, "v" | "signature"> & {
      timestamp?: number;
      nonce?: string;
    }
  > = {},
) {
  const memberKey = await generateKeyPair();
  const service = overrides.service ?? "https://scope.example";
  const scopeId = overrides.scopeId ?? "0123456789abcdef";
  const headId = overrides.headId ?? "fedcba9876543210";
  const root = overrides.root ?? VALID_CID_V1;
  const ifCid = overrides.ifCid ?? (await valueCid({ root }));
  const peerId = "12D3KooWMemberPeer1";
  const addresses = overrides.addresses ?? [
    `/ip4/127.0.0.1/tcp/4001/p2p/${peerId}`,
  ];
  const request = await signPivotReceiptRequest(
    {
      service,
      scopeId,
      headId,
      epoch: overrides.epoch ?? 1,
      root,
      ifCid,
      idempotencyKey: overrides.idempotencyKey ?? uniqueId(),
      member: overrides.member ?? memberKey.publicRaw,
      addresses,
      ...(overrides.timestamp !== undefined
        ? { timestamp: overrides.timestamp }
        : {}),
      ...(overrides.nonce !== undefined ? { nonce: overrides.nonce } : {}),
    },
    memberKey.privatePkcs8,
  );
  return { request, memberKey, peerId };
}

async function makeReceiptFor(
  request: PivotReceiptRequest,
): Promise<ScopeWriteReceipt> {
  const ownerKey = await generateKeyPair();
  const pivotKey = await generateKeyPair();
  const pivotCert = await issueScopeCertificate(
    {
      v: 1,
      service: request.service,
      scopeId: request.scopeId,
      subject: pivotKey.publicRaw,
      write: [request.headId],
    },
    await importPrivateKeyPkcs8(ownerKey.privatePkcs8),
  );
  return signScopeWriteReceipt({
    service: request.service,
    scopeId: request.scopeId,
    variableId: request.headId,
    value: { root: request.root },
    ifCid: request.ifCid,
    idempotencyKey: request.idempotencyKey,
    signer: {
      publicKey: pivotKey.publicRaw,
      privateKey: pivotKey.privatePkcs8,
      certificate: pivotCert,
    },
  });
}

describe("pivot-rpc request/response validation", { tags: ["unit"] }, () => {
  it("signs, parses, and verifies Pivot receipt requests and rejects malformed fields", async () => {
    const nowSec = 1_700_000_000;
    const { request, peerId } = await makeSignedRequest({
      timestamp: nowSec,
      nonce: "a".repeat(24),
    });

    expect(parsePivotReceiptRequest(request)).toEqual(request);
    await expect(
      verifyPivotReceiptRequest(request, peerId, nowSec),
    ).resolves.toBeUndefined();

    // Timestamp drift > 60s rejected
    await expect(
      verifyPivotReceiptRequest(request, peerId, nowSec + 61),
    ).rejects.toThrow(/within 60 seconds/);
    await expect(
      verifyPivotReceiptRequest(request, peerId, nowSec - 61),
    ).rejects.toThrow(/within 60 seconds/);

    // Wrong peerId in address rejected
    await expect(
      verifyPivotReceiptRequest(request, "12D3KooWOtherPeer", nowSec),
    ).rejects.toThrow(/multiaddr/);

    // Tampered field fails signature verification
    await expect(
      verifyPivotReceiptRequest({ ...request, epoch: 2 }, peerId, nowSec),
    ).rejects.toThrow(/Invalid member signature/);

    // Structural rejections in parsePivotReceiptRequest
    expect(() => parsePivotReceiptRequest(null)).toThrow(HostError);
    expect(() => parsePivotReceiptRequest({ ...request, extra: true })).toThrow(
      /Invalid Pivot receipt request/,
    );
    expect(() => parsePivotReceiptRequest({ ...request, v: 2 })).toThrow(
      /Invalid Pivot receipt request/,
    );
    expect(() => parsePivotReceiptRequest({ ...request, epoch: 0 })).toThrow(
      /Invalid Pivot receipt request/,
    );
    expect(() =>
      parsePivotReceiptRequest({ ...request, scopeId: "bad!" }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({ ...request, headId: "bad!" }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({ ...request, idempotencyKey: "short" }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({ ...request, timestamp: -1 }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({ ...request, nonce: "short" }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({
        ...request,
        addresses: Array.from({ length: 17 }, () => "/ip4/127.0.0.1/tcp/1"),
      }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({
        ...request,
        addresses: [123],
      }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({ ...request, signature: "bad" }),
    ).toThrow(/Invalid Pivot receipt request/);

    // Noncanonical service URL (uppercase host) and completely invalid URL
    expect(() =>
      parsePivotReceiptRequest({
        ...request,
        service: "https://SCOPE.EXAMPLE",
      }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({
        ...request,
        service: "not a url",
      }),
    ).toThrow(/Invalid Pivot receipt request/);

    // Non-v1 root CID and invalid ifCid
    expect(() =>
      parsePivotReceiptRequest({ ...request, root: VALID_CID_V0 }),
    ).toThrow(/Invalid Pivot receipt root CID/);
    expect(() =>
      parsePivotReceiptRequest({ ...request, root: "not-a-cid" }),
    ).toThrow(/Invalid Pivot receipt request/);
    expect(() =>
      parsePivotReceiptRequest({ ...request, ifCid: "not-a-cid" }),
    ).toThrow(/Invalid Pivot receipt request/);

    // Non-canonical ifCid (base58btc-encoded CIDv1 parses, but .toString() returns base32)
    const base58IfCid = CID.parse(request.ifCid).toV1().toString(base58btc);
    expect(() =>
      parsePivotReceiptRequest({ ...request, ifCid: base58IfCid }),
    ).toThrow(/Invalid Pivot receipt ifCid/);

    // Receipt response parsing
    const receipt = await makeReceiptFor(request);
    expect(parsePivotReceiptResponse({ v: 1, receipt })).toEqual({
      v: 1,
      receipt,
    });
    expect(() => parsePivotReceiptResponse({ v: 2, receipt })).toThrow(
      /Invalid Pivot receipt response/,
    );
    expect(() =>
      parsePivotReceiptResponse({ v: 1, receipt, extra: 1 }),
    ).toThrow(/Invalid Pivot receipt response/);
  });
});

describe("pivot-rpc HTTP server & Kubo P2P RPC", { tags: ["mock"] }, () => {
  const closers: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (closers.length) {
      await closers.pop()!();
    }
  });

  it("handles HTTP status codes, body size limit, URI length limit, diagnostics, and client abort", async () => {
    const diagnostics: string[] = [];
    const { request } = await makeSignedRequest();
    const receipt = await makeReceiptFor(request);

    let mode:
      | "ok"
      | "serviceError"
      | "unauthorized"
      | "hostError"
      | "crash"
      | "crashString" = "ok";
    let abortObserved = false;
    let releaseSlow: (() => void) | undefined;

    const server = await startPivotHttpServer({
      diagnostic: (text) => diagnostics.push(text),
      search: (params) => {
        if (params.q === "boom") throw new Error("search-exploded");
        if (params.q === "boom-str") {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw "string-failure";
        }
        if (params.q === "not-ready") return null;
        return {
          v: 1,
          headCid: VALID_CID_V1,
          indexedAt: "2026-12-02T00:00:00.000Z",
          query: params.q,
          offset: params.offset,
          limit: params.limit,
          total: 0,
          hasMore: false,
          nextOffset: null,
          matches: [],
        };
      },
      receipt: async (req, signal) => {
        if (req.idempotencyKey === "slow-request-abort-test-key") {
          await new Promise<void>((resolveSlow) => {
            releaseSlow = resolveSlow;
            signal.addEventListener("abort", () => {
              abortObserved = true;
              resolveSlow();
            });
          });
          return receipt;
        }
        if (mode === "serviceError")
          throw new ServiceError(409, "conflict", "epoch conflict");
        if (mode === "unauthorized")
          throw new HostError("denied", 1, "PIVOT_UNAUTHORIZED");
        if (mode === "hostError") throw new HostError("bad receipt data");
        if (mode === "crash") throw new Error("unexpected db crash");
        if (mode === "crashString") {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw "raw-receipt-crash";
        }
        return receipt;
      },
    });
    closers.push(() => server.close());
    const base = `http://127.0.0.1:${server.port}`;

    // 414 URI too long
    const longRes = await fetch(`${base}/v1/search?q=${"x".repeat(4100)}`);
    expect(longRes.status).toBe(414);

    // Search 500 + diagnostic callback (Error and non-Error thrown)
    const searchErr = await fetch(`${base}/v1/search?q=boom`);
    expect(searchErr.status).toBe(500);
    expect(diagnostics.some((d) => d.includes("search-exploded"))).toBe(true);
    const searchStrErr = await fetch(`${base}/v1/search?q=boom-str`);
    expect(searchStrErr.status).toBe(500);
    expect(diagnostics.some((d) => d.includes("string-failure"))).toBe(true);

    // Search 503
    expect((await fetch(`${base}/v1/search?q=not-ready`)).status).toBe(503);

    // Receipt 200 success
    const okRes = await fetch(`${base}/v1/receipt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(request),
    });
    expect(okRes.status).toBe(200);
    expect(parsePivotReceiptResponse(await okRes.json()).receipt).toEqual(
      receipt,
    );

    // Receipt 413 body too large
    const hugeRes = await fetch(`${base}/v1/receipt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "a".repeat(MAX_PIVOT_RPC_BYTES + 100),
    });
    expect(hugeRes.status).toBe(413);

    // Receipt error mappings: ServiceError(409), HostError(PIVOT_UNAUTHORIZED -> 403), HostError(400), generic Error(500)
    mode = "serviceError";
    const r409 = await fetch(`${base}/v1/receipt`, {
      method: "POST",
      body: JSON.stringify(request),
    });
    expect(r409.status).toBe(409);
    expect((await r409.json()) as { error: { message: string } }).toEqual({
      error: { message: "epoch conflict" },
    });

    mode = "unauthorized";
    const r403 = await fetch(`${base}/v1/receipt`, {
      method: "POST",
      body: JSON.stringify(request),
    });
    expect(r403.status).toBe(403);

    mode = "hostError";
    const r400 = await fetch(`${base}/v1/receipt`, {
      method: "POST",
      body: JSON.stringify(request),
    });
    expect(r400.status).toBe(400);

    mode = "crash";
    const r500 = await fetch(`${base}/v1/receipt`, {
      method: "POST",
      body: JSON.stringify(request),
    });
    expect(r500.status).toBe(500);
    expect((await r500.json()) as { error: { message: string } }).toEqual({
      error: { message: "Pivot receipt request failed." },
    });

    mode = "crashString";
    const r500Str = await fetch(`${base}/v1/receipt`, {
      method: "POST",
      body: JSON.stringify(request),
    });
    expect(r500Str.status).toBe(500);
    expect(diagnostics.some((d) => d.includes("raw-receipt-crash"))).toBe(true);

    // Client disconnects mid-request -> AbortSignal fires
    mode = "ok";
    const { request: slowReq } = await makeSignedRequest({
      idempotencyKey: "slow-request-abort-test-key",
    });
    await new Promise<void>((done) => {
      const req = httpRequest(
        `${base}/v1/receipt`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        () => {
          done();
        },
      );
      req.on("error", () => {
        done();
      });
      req.end(JSON.stringify(slowReq));
      setTimeout(() => {
        req.destroy();
      }, 40);
    });
    // Give server close listener a tick to fire
    await new Promise((r) => setTimeout(r, 40));
    releaseSlow?.();
    expect(abortObserved).toBe(true);

    // startPivotReceiptHttpServer wrapper
    const receiptOnly = await startPivotReceiptHttpServer(() =>
      Promise.resolve(receipt),
    );
    closers.push(() => receiptOnly.close());
    expect(
      (await fetch(`http://127.0.0.1:${receiptOnly.port}/v1/search?q=x`))
        .status,
    ).toBe(503);
    expect(
      (await fetch(`http://127.0.0.1:${receiptOnly.port}/unknown`)).status,
    ).toBe(404);
  });

  it("mounts/closes Pivot server via Kubo P2P RPC and cleans up HTTP server if p2p/listen fails", async () => {
    const { request } = await makeSignedRequest();
    const receipt = await makeReceiptFor(request);
    const node: KuboNode = {
      repo: "unused",
      peerId: "12D3KooWPivotNode",
      api: "http://127.0.0.1:5001",
      gateway: "http://127.0.0.1:8080",
      addresses: [],
      auth: "secret",
    };

    // Success path: p2p/close fails (ignored), p2p/listen succeeds, close() calls p2p/close
    const calls: string[] = [];
    const okFetcher: typeof fetch = (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push(url);
      if (url.includes("p2p/close") && calls.length === 1) {
        return Promise.resolve(new Response("no listener", { status: 500 }));
      }
      return Promise.resolve(new Response("", { status: 200 }));
    };

    const mounted = await mountPivotReceiptServer(
      node,
      () => Promise.resolve(receipt),
      okFetcher,
    );
    expect(calls[0]).toContain("/api/v0/p2p/close?protocol=");
    expect(calls[1]).toContain("/api/v0/p2p/listen?arg=");
    await mounted.close();
    expect(calls[2]).toContain("/api/v0/p2p/close?protocol=");
    expect(calls[2]).toContain("target-address=");

    // Failure path: p2p/listen fails -> closes HTTP server and throws HostError
    const failFetcher: typeof fetch = (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url.includes("p2p/listen")) {
        return Promise.resolve(new Response("listen denied", { status: 500 }));
      }
      return Promise.resolve(new Response("", { status: 200 }));
    };
    await expect(mountPivotServer(node, {}, failFetcher)).rejects.toThrow(
      /Kubo p2p\/listen failed \(HTTP 500\): listen denied/,
    );
  });

  it("runs withPivotP2pForward and requestPivotReceiptOverP2p across success, error, non-JSON, and abort paths", async () => {
    const { request } = await makeSignedRequest();
    const receipt = await makeReceiptFor(request);

    // Mock Kubo API + mock Pivot receipt endpoint handled by custom fetcher
    const node: KuboNode = {
      repo: "unused",
      peerId: "12D3KooWClient",
      api: "http://127.0.0.1:5001",
      gateway: "http://127.0.0.1:8080",
      addresses: [],
      auth: "token",
    };

    // Already aborted signal throws before any RPC
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      withPivotP2pForward(
        { node, pivotPeerId: "12D3KooWPivot", signal: aborted.signal },
        () => Promise.resolve("never"),
      ),
    ).rejects.toThrow();

    // Default p2p/forward path (without p2pForwardFn) + probePeer (pivotAddresses provided)
    const calls: string[] = [];
    let rpcResponse: () => Response = () =>
      new Response(JSON.stringify({ v: 1, receipt }), { status: 200 });

    const fetcher: typeof fetch = (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push(url);
      if (url.includes("/api/v0/p2p/forward")) {
        return Promise.resolve(new Response("", { status: 200 }));
      }
      if (url.includes("/api/v0/p2p/close")) {
        return Promise.resolve(new Response("1", { status: 200 }));
      }
      if (url.includes("/v1/receipt")) {
        return Promise.resolve(rpcResponse());
      }
      return Promise.resolve(new Response("", { status: 500 }));
    };

    const got = await requestPivotReceiptOverP2p(
      node,
      "12D3KooWPivot",
      [],
      request,
      new AbortController().signal,
      fetcher,
    );
    expect(got).toEqual(receipt);
    expect(calls.some((u) => u.includes("/api/v0/p2p/forward"))).toBe(true);
    expect(calls.some((u) => u.includes("/api/v0/p2p/close"))).toBe(true);

    // Non-JSON response from receipt RPC
    rpcResponse = () =>
      new Response("<html>bad gateway</html>", { status: 502 });
    await expect(
      requestPivotReceiptOverP2p(
        node,
        "12D3KooWPivot",
        [],
        request,
        new AbortController().signal,
        fetcher,
      ),
    ).rejects.toThrow(/returned non-JSON \(HTTP 502\)/);

    // 403 JSON error maps to HostError with code PIVOT_UNAUTHORIZED
    rpcResponse = () =>
      new Response(JSON.stringify({ error: { message: "not allowed" } }), {
        status: 403,
      });
    try {
      await requestPivotReceiptOverP2p(
        node,
        "12D3KooWPivot",
        [],
        request,
        new AbortController().signal,
        fetcher,
      );
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(HostError);
      expect((err as HostError).code).toBe("PIVOT_UNAUTHORIZED");
      expect((err as HostError).message).toBe("not allowed");
    }

    // 500 JSON without error.message falls back to "HTTP 500"
    rpcResponse = () => new Response(JSON.stringify({}), { status: 500 });
    await expect(
      requestPivotReceiptOverP2p(
        node,
        "12D3KooWPivot",
        [],
        request,
        new AbortController().signal,
        fetcher,
      ),
    ).rejects.toThrow("HTTP 500");

    // withPivotP2pForward with default global fetch against mock Kubo server
    const kuboRpcMock = createServer(
      (req: IncomingMessage, res: ServerResponse) => {
        if (req.url?.includes("/api/v0/p2p/forward")) {
          res.writeHead(200).end("");
          return;
        }
        if (req.url?.includes("/api/v0/p2p/close")) {
          res.writeHead(200).end("1");
          return;
        }
        res.writeHead(500).end("connect failed");
      },
    );
    await new Promise<void>((r) => kuboRpcMock.listen(0, "127.0.0.1", r));
    closers.push(
      () =>
        new Promise<void>((r) => {
          kuboRpcMock.close(() => {
            r();
          });
          kuboRpcMock.closeAllConnections();
        }),
    );
    const kuboRpcPort = (kuboRpcMock.address() as { port: number }).port;
    const defaultFetchNode: KuboNode = {
      ...node,
      api: `http://127.0.0.1:${kuboRpcPort}`,
    };
    const forwardedPort = await withPivotP2pForward(
      {
        node: defaultFetchNode,
        pivotPeerId: "12D3KooWPivot",
      },
      ({ port }) => Promise.resolve(port),
    );
    expect(forwardedPort).toBeGreaterThan(0);

    // withPivotP2pForward with pivotAddresses calls probePeer (ignores failure) and custom p2pForwardFn whose close rejects
    const out = await withPivotP2pForward(
      {
        node: defaultFetchNode,
        pivotPeerId: "12D3KooWPivot",
        pivotAddresses: ["/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWPivot"],
        p2pForwardFn: () =>
          Promise.resolve({
            listenAddress: "/ip4/127.0.0.1/tcp/1234",
            host: "127.0.0.1",
            port: 1234,
            close: () => Promise.reject(new Error("close ignored")),
          }),
      },
      ({ host, port }) => Promise.resolve(`${host}:${port}`),
    );
    expect(out).toBe("127.0.0.1:1234");
  });
});

describe(
  "pivot-service parsePublicationPins and pinPublication",
  { tags: ["unit"] },
  () => {
    const dirs: string[] = [];

    afterEach(async () => {
      while (dirs.length) {
        await rm(dirs.pop()!, { recursive: true, force: true });
      }
    });

    it("parses valid publicationPin/publicationPins and rejects invalid shapes", () => {
      expect(parsePublicationPins({})).toEqual({});

      const valid = parsePublicationPins({
        publicationPin: {
          root: VALID_CID_V1,
          epoch: 3,
          addresses: ["/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWTest"],
        },
        publicationPins: {
          [VALID_MEMBER_KEY]: { root: VALID_CID_V1, epoch: 3 },
        },
      });
      expect(valid).toEqual({
        publicationPin: {
          root: VALID_CID_V1,
          epoch: 3,
          addresses: ["/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWTest"],
        },
        publicationPins: {
          [VALID_MEMBER_KEY]: { root: VALID_CID_V1, epoch: 3 },
        },
      });

      // Invalid publicationPin cases
      expect(() =>
        parsePublicationPins({
          publicationPin: { root: VALID_CID_V1, epoch: 1 },
        }),
      ).toThrow(/Invalid publication pin request/);
      expect(() =>
        parsePublicationPins({
          publicationPin: {
            root: VALID_CID_V1,
            epoch: 1,
            addresses: "not-array",
          },
        }),
      ).toThrow(/Invalid publication pin request/);
      expect(() =>
        parsePublicationPins({
          publicationPin: {
            root: VALID_CID_V1,
            epoch: 1,
            addresses: Array.from({ length: 17 }, () => "a"),
          },
        }),
      ).toThrow(/Invalid publication pin request/);
      expect(() =>
        parsePublicationPins({
          publicationPin: { root: VALID_CID_V1, epoch: 1, addresses: [1] },
        }),
      ).toThrow(/Invalid publication pin request/);
      expect(() =>
        parsePublicationPins({
          publicationPin: { root: VALID_CID_V0, epoch: 1, addresses: [] },
        }),
      ).toThrow(/Invalid publication pin\./);
      expect(() =>
        parsePublicationPins({
          publicationPin: { root: VALID_CID_V1, epoch: 0, addresses: [] },
        }),
      ).toThrow(/Invalid publication pin\./);

      // Invalid publicationPins cases
      const tooMany: Record<string, { root: string; epoch: number }> = {};
      for (let i = 0; i < 257; i++) {
        tooMany[`${String(i).padStart(43, "a")}`] = {
          root: VALID_CID_V1,
          epoch: 1,
        };
      }
      expect(() => parsePublicationPins({ publicationPins: tooMany })).toThrow(
        /Too many publication pin confirmations/,
      );
      expect(() =>
        parsePublicationPins({
          publicationPins: { "bad-key": { root: VALID_CID_V1, epoch: 1 } },
        }),
      ).toThrow(/Invalid publication pin member/);
      expect(() =>
        parsePublicationPins({
          publicationPins: {
            [VALID_MEMBER_KEY]: { root: VALID_CID_V1, epoch: 1, extra: true },
          },
        }),
      ).toThrow(/Invalid publication pin confirmation/);
    });

    it("pins single dag-pb root via pinAdd and non-dag-pb/multi-root via provideContent", async () => {
      const dir = resolve(".cache", `pivot-service-${randomUUID()}`);
      dirs.push(dir);
      const store = new IpfsStore({ dataDir: dir });
      try {
        const node: KuboNode = {
          repo: "unused",
          peerId: "12D3KooWPivot",
          api: "http://127.0.0.1:5001",
          gateway: "http://127.0.0.1:8080",
          addresses: [],
          auth: "auth-token",
        };

        // Aborted signal fails immediately
        const aborted = new AbortController();
        aborted.abort();
        await expect(
          pinPublication(store, [VALID_CID_V1], node, aborted.signal),
        ).rejects.toThrow();

        // Single dag-pb root -> calls pin/add directly
        const emptyDir = await encodeUnixfsDirectory([]);
        await store.put(emptyDir.cid, emptyDir.bytes);
        const calls1: string[] = [];
        await pinPublication(
          store,
          [emptyDir.cid.toString()],
          node,
          new AbortController().signal,
          (input) => {
            const url = input instanceof Request ? input.url : input.toString();
            calls1.push(url);
            return Promise.resolve(
              new Response(
                JSON.stringify({ Pins: [emptyDir.cid.toString()] }),
                {
                  status: 200,
                },
              ),
            );
          },
        );
        expect(calls1).toHaveLength(1);
        expect(calls1[0]).toContain("/api/v0/pin/add?arg=");
        expect(calls1[0]).toContain("recursive=true");

        // Non-dag-pb root (dag-cbor) -> calls provideContent (dag/import + pin/add)
        const cborBytes = dagCbor.encode({ hello: "world" });
        const cborCid = CID.createV1(
          dagCbor.code,
          await sha256.digest(cborBytes),
        );
        await store.put(cborCid, cborBytes);
        const calls2: string[] = [];
        await pinPublication(
          store,
          [cborCid.toString()],
          node,
          new AbortController().signal,
          (input) => {
            const url = input instanceof Request ? input.url : input.toString();
            calls2.push(url);
            if (url.includes("/api/v0/dag/import")) {
              return Promise.resolve(
                new Response(
                  JSON.stringify({
                    Root: { Cid: { "/": cborCid.toString() } },
                  }) + "\n",
                  { status: 200 },
                ),
              );
            }
            return Promise.resolve(
              new Response(JSON.stringify({ Pins: [cborCid.toString()] }), {
                status: 200,
              }),
            );
          },
        );
        expect(calls2.some((u) => u.includes("/api/v0/dag/import"))).toBe(true);
        expect(store.pins()).toContain(cborCid.toString());

        // Multi-root dag-pb + raw -> also uses provideContent
        const rawBytes = new TextEncoder().encode("raw");
        const rawCid = CID.createV1(
          rawCodec.code,
          await sha256.digest(rawBytes),
        );
        await store.put(rawCid, rawBytes);
        const calls3: string[] = [];
        await pinPublication(
          store,
          [emptyDir.cid.toString(), rawCid.toString()],
          node,
          new AbortController().signal,
          (input) => {
            const url = input instanceof Request ? input.url : input.toString();
            calls3.push(url);
            if (url.includes("/api/v0/dag/import")) {
              return Promise.resolve(
                new Response(
                  [
                    JSON.stringify({
                      Root: { Cid: { "/": emptyDir.cid.toString() } },
                    }),
                    JSON.stringify({
                      Root: { Cid: { "/": rawCid.toString() } },
                    }),
                  ].join("\n") + "\n",
                  { status: 200 },
                ),
              );
            }
            return Promise.resolve(
              new Response(JSON.stringify({ Pins: [rawCid.toString()] }), {
                status: 200,
              }),
            );
          },
        );
        expect(calls3.some((u) => u.includes("/api/v0/dag/import"))).toBe(true);
      } finally {
        await store.close();
      }
    });
  },
);

describe(
  "search-service query building, error decoding, and candidate ranking",
  { tags: ["mock"] },
  () => {
    const closers: Array<() => Promise<void> | void> = [];

    afterEach(async () => {
      while (closers.length) {
        await closers.pop()!();
      }
    });

    it("builds search query strings with optional prefix, kind, and schemaCid", () => {
      expect(
        buildSearchQueryString({
          q: "test",
          kind: "all",
          limit: 20,
          offset: 0,
        }),
      ).toBe("q=test&limit=20&offset=0");

      expect(
        buildSearchQueryString({
          q: "guide",
          prefix: "docs/en",
          kind: "bundle",
          schemaCid: VALID_CID_V1,
          limit: 5,
          offset: 10,
        }),
      ).toBe(
        `q=guide&prefix=docs%2Fen&kind=bundle&schemaCid=${VALID_CID_V1}&limit=5&offset=10`,
      );
    });

    it("handles remote search error bodies (string error, object error, non-JSON, invalid JSON 200, empty body, signal, diagnostic)", async () => {
      const diagnostics: string[] = [];
      const srv = await startSearchServer({
        query: () => {
          throw new Error("boom");
        },
        diagnostic: (d) => diagnostics.push(d),
      });
      closers.push(() => srv.close());
      expect(
        (await fetch(`http://127.0.0.1:${srv.port}/v1/search?q=a`)).status,
      ).toBe(500);
      expect(diagnostics.some((d) => d.includes("boom"))).toBe(true);

      const node: KuboNode = {
        repo: "unused",
        peerId: "12D3KooWClient",
        api: "http://127.0.0.1:5001",
        gateway: "http://127.0.0.1:8080",
        addresses: [],
        auth: "tok",
      };

      const runWithMockResponse = (
        respFactory: () => Response,
        opts?: { signal?: AbortSignal; pivotAddresses?: string[] },
      ) =>
        queryRemotePivotSearch({
          node,
          pivotPeerId: "12D3KooWPivotX",
          params: { q: "hello" },
          ...(opts?.signal ? { signal: opts.signal } : {}),
          ...(opts?.pivotAddresses
            ? { pivotAddresses: opts.pivotAddresses }
            : {}),
          p2pForwardFn: () =>
            Promise.resolve({
              listenAddress: "/ip4/127.0.0.1/tcp/1234",
              host: "127.0.0.1",
              port: 1234,
              close: () => Promise.resolve(),
            }),
          fetcher: () => Promise.resolve(respFactory()),
        });

      // { error: "string" }
      await expect(
        runWithMockResponse(
          () =>
            new Response(JSON.stringify({ error: "index busy" }), {
              status: 503,
            }),
          { signal: new AbortController().signal },
        ),
      ).rejects.toThrow("HTTP 503: index busy");

      // { error: { message: "object" } }
      await expect(
        runWithMockResponse(
          () =>
            new Response(
              JSON.stringify({ error: { message: "rate limited" } }),
              {
                status: 429,
              },
            ),
        ),
      ).rejects.toThrow("HTTP 429: rate limited");

      // { error: {} } (object without message string)
      await expect(
        runWithMockResponse(
          () => new Response(JSON.stringify({ error: {} }), { status: 400 }),
        ),
      ).rejects.toThrow("HTTP 400)");

      // Non-JSON error body
      await expect(
        runWithMockResponse(() => new Response("plain error", { status: 502 })),
      ).rejects.toThrow("HTTP 502)");

      // Empty body (response.body === null) on 500
      await expect(
        runWithMockResponse(() => new Response(null, { status: 500 })),
      ).rejects.toThrow("HTTP 500)");

      // 200 OK with invalid JSON
      await expect(
        runWithMockResponse(() => new Response("not-json", { status: 200 })),
      ).rejects.toThrow("returned invalid JSON for search");

      // queryRemotePivotSearch without p2pForwardFn and with pivotAddresses
      const searchPayload = {
        v: 1,
        headCid: VALID_CID_V1,
        indexedAt: "2026-12-02T00:00:00.000Z",
        query: "hello",
        offset: 0,
        limit: 20,
        total: 0,
        hasMore: false,
        nextOffset: null,
        matches: [],
      };
      const resNoForward = await queryRemotePivotSearch({
        node,
        pivotPeerId: "12D3KooWPivotY",
        pivotAddresses: ["/ip4/127.0.0.1/tcp/4001/p2p/12D3KooWPivotY"],
        params: { q: "hello" },
        fetcher: (input) => {
          const url = input instanceof Request ? input.url : input.toString();
          if (url.includes("/api/v0/p2p/")) {
            return Promise.resolve(new Response("", { status: 200 }));
          }
          return Promise.resolve(
            new Response(JSON.stringify(searchPayload), { status: 200 }),
          );
        },
      });
      expect(resNoForward.query).toBe("hello");

      // Ensure PIVOT_PROTOCOL is used when no custom p2pForwardFn is passed
      expect(PIVOT_PROTOCOL).toBe("/x/ipab-pivot/1.0.0");
    });

    it("ranks Pivot candidates across missing snapshot, duplicate connections, failure tie-breakers, and cooling retryAt", () => {
      // No snapshot -> deduplicated sorted list
      expect(rankPivotCandidates(["peer-b", "peer-a", "peer-b"], null)).toEqual(
        ["peer-a", "peer-b"],
      );

      const now = 50_000;
      const snapshot: NetworkingSnapshot = {
        v: 1,
        binding: "b",
        pid: 1,
        running: true,
        updatedAt: now,
        verifiedAt: now,
        error: null,
        topology: null,
        account: "acc",
        pivots: [
          {
            peerId: "p-sel-2fail",
            addresses: [],
            failures: 2,
            retryAt: 0,
            probe: "success",
            probedAt: now,
            error: null,
            selected: true,
          },
          {
            peerId: "p-sel-0fail",
            addresses: [],
            failures: 0,
            retryAt: 0,
            probe: "success",
            probedAt: now,
            error: null,
            selected: true,
          },
          {
            peerId: "p-cool-late",
            addresses: [],
            failures: 1,
            retryAt: now + 90_000,
            probe: "failure",
            probedAt: now,
            error: "e",
            selected: false,
          },
          {
            peerId: "p-cool-early",
            addresses: [],
            failures: 1,
            retryAt: now + 10_000,
            probe: "failure",
            probedAt: now,
            error: "e",
            selected: false,
          },
        ],
        connections: {
          observedAt: now,
          error: null,
          peers: [
            // Duplicate peer: relay then direct upgrades to direct; direct then relay stays direct
            { peerId: "p-upgrade", address: "/p2p/r", transport: "relay" },
            {
              peerId: "p-upgrade",
              address: "/ip4/1.2.3.4/tcp/4001",
              transport: "direct",
            },
            {
              peerId: "p-keep-direct",
              address: "/ip4/1.2.3.5/tcp/4001",
              transport: "direct",
            },
            { peerId: "p-keep-direct", address: "/p2p/r2", transport: "relay" },
          ],
        },
      };

      expect(
        rankPivotCandidates(
          [
            "p-cool-late",
            "p-cool-early",
            "p-unseen-b",
            "p-unseen-a",
            "p-sel-2fail",
            "p-sel-0fail",
            "p-upgrade",
            "p-keep-direct",
          ],
          snapshot,
          now,
        ),
      ).toEqual([
        "p-keep-direct",
        "p-upgrade",
        "p-sel-0fail",
        "p-sel-2fail",
        "p-unseen-a",
        "p-unseen-b",
        "p-cool-early",
        "p-cool-late",
      ]);

      // Snapshot without connections
      const withoutConnections: NetworkingSnapshot = { ...snapshot };
      delete withoutConnections.connections;
      expect(
        rankPivotCandidates(
          ["p-sel-2fail", "p-sel-0fail"],
          withoutConnections,
          now,
        ),
      ).toEqual(["p-sel-0fail", "p-sel-2fail"]);
    });
  },
);

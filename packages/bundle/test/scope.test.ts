import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ScopeClient,
  VARIABLE_UPDATE_HEADER,
  ScopeApiError,
  boundedText,
  decodeScopeCertificate,
  issueScopeCertificate,
  parseScopeWriteReceipt,
  scopeCertificateMessage,
  scopeSigningMessage,
  signScopeWriteReceipt,
  uniqueId,
  uniqueResourceId,
  valueCid,
  verifyScopeCertificate,
} from "../src/pointer/scope.js";
import {
  generateKeyPair,
  importPrivateKeyPkcs8,
  toBase64Url,
  utf8,
} from "../src/pointer/crypto.js";

describe("Scope transport budgets", { tags: ["mock"] }, () => {
  const service = "https://service.example";
  const scope = "0000000000000000";
  const id = "1111111111111111";
  const failure = (code: string) =>
    Object.assign(new Error("private socket address"), { code });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });
  it("binds optional service update metadata to the exact resource and verified value", async () => {
    const cid = await valueCid("ok");
    const subject = (await generateKeyPair()).publicRaw;
    const update = {
      v: 1,
      scopeId: scope,
      variableId: id,
      cid,
      subject,
      updatedAt: "2026-12-01T12:00:00.000Z",
    };
    for (const [metadata, valid] of [
      [update, true],
      [{ ...update, variableId: scope }, false],
      [{ ...update, scopeId: id }, false],
      [{ ...update, cid: await valueCid("different") }, false],
      [{ ...update, subject: "invalid" }, false],
      [{ ...update, updatedAt: "2026-02-30T12:00:00.000Z" }, false],
      [{ ...update, v: 2 }, false],
      [{ ...update, deviceName: "untrusted" }, false],
    ] as const) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json("ok", {
          headers: {
            etag: `"${cid}"`,
            [VARIABLE_UPDATE_HEADER]: toBase64Url(
              utf8(JSON.stringify(metadata)),
            ),
          },
        }),
      );
      const read = new ScopeClient({ service, fetch: fetcher }).read(scope, id);
      if (valid) expect(await read).toEqual({ value: "ok", cid, update });
      else await expect(read).rejects.toThrow("update metadata");
      expect(fetcher).toHaveBeenCalledOnce();
    }
    for (const invalid of ["%%%", toBase64Url(utf8("{")), "a".repeat(2049)]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json("ok", {
          headers: { etag: `"${cid}"`, [VARIABLE_UPDATE_HEADER]: invalid },
        }),
      );
      await expect(
        new ScopeClient({ service, fetch: fetcher }).read(scope, id),
      ).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });
  it.each([undefined, '"not-the-value-cid"'])(
    "rejects a missing or mismatched Variable ETag (%s) without retrying",
    async (etag) => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
        Response.json(
          { value: "user field", status: "user field" },
          {
            headers: etag ? { etag } : {},
          },
        ),
      );
      await expect(
        new ScopeClient({ service, fetch: fetcher }).read(scope, id),
      ).rejects.toThrow("ETag");
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );

  it("recovers a public read from a nested timeout without changing the target or sending credentials", async () => {
    const cid = await valueCid("ok");
    vi.useFakeTimers();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(
        new TypeError("fetch failed", { cause: failure("ETIMEDOUT") }),
      )
      .mockResolvedValueOnce(
        Response.json("ok", { headers: { etag: `"${cid}"` } }),
      );
    const client = new ScopeClient({
      service,
      fetch: fetcher,
      apiKey: "private",
    });
    const result = client.read(scope, id);
    await vi.advanceTimersByTimeAsync(199);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(51);
    expect(await result).toEqual({ value: "ok", cid });
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetcher.mock.calls) {
      expect(url).toBe(`${service}/v1/${scope}/${id}`);
      expect([...new Headers(init?.headers).keys()]).toEqual(["accept"]);
      expect(init).toMatchObject({
        method: "GET",
        redirect: "error",
        cache: "no-store",
      });
    }
  });

  it("bounds slow headers plus a stalled body to eight seconds per attempt, canceling every stream", async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const cancelled: number[] = [];
    const client = new ScopeClient({
      service,
      fetch: () => {
        starts.push(performance.now());
        return new Promise((resolve) => {
          setTimeout(() => {
            resolve(
              new Response(
                new ReadableStream<Uint8Array>({
                  cancel() {
                    cancelled.push(performance.now());
                  },
                }),
              ),
            );
          }, 7_000);
        });
      },
    });
    const check = expect(client.read(scope, id)).rejects.toThrow(
      /Scope GET at https:\/\/service\.example: transport failure \(ETIMEDOUT\)/,
    );
    await vi.runAllTimersAsync();
    await check;
    expect(starts).toHaveLength(3);
    expect(cancelled.map((end, i) => end - starts[i]!)).toEqual([
      8_000, 8_000, 8_000,
    ]);
    expect(cancelled[2]! - starts[0]!).toBeLessThanOrEqual(24_800);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("times out unresponsive headers and disposes any responses that arrive afterward", async () => {
    vi.useFakeTimers();
    const late: ((response: Response) => void)[] = [];
    const signals: AbortSignal[] = [];
    const client = new ScopeClient({
      service,
      fetch: (_, init) => {
        signals.push(init!.signal!);
        return new Promise((resolve) => {
          late.push(resolve);
        });
      },
    });
    const check = expect(client.read(scope, id)).rejects.toThrow("ETIMEDOUT");
    await vi.advanceTimersByTimeAsync(24_800);
    await check;
    expect(late).toHaveLength(3);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    const cancel = vi.fn();
    for (const resolve of late)
      resolve(new Response(new ReadableStream({ cancel })));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(3);
  });

  it("does not start another attempt without budget for both backoff and the request", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    const fetcher = vi.fn(() => {
      clock.mockReturnValue(22_000);
      return Promise.reject<Response>(failure("ETIMEDOUT"));
    });
    await expect(
      new ScopeClient({ service, fetch: fetcher }).read(scope, id),
    ).rejects.toThrow("ETIMEDOUT");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("interrupts a pending backoff and does no work for an already canceled read", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValue(failure("ECONNRESET"));
    const client = new ScopeClient({ service, fetch: fetcher });
    const options = { signal: controller.signal };
    const result = client.read(scope, id, options);
    await vi.advanceTimersByTimeAsync(100);
    const stopped = new Error("caller stopped");
    controller.abort(stopped);
    await expect(result).rejects.toBe(stopped);
    await expect(client.read(scope, id, options)).rejects.toBe(stopped);
    expect(vi.getTimerCount()).toBe(0);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("releases intermediate gateway error bodies and reports the final HTTP status even for HTML", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const fetcher = vi.fn<typeof fetch>();
    for (const status of [502, 504])
      fetcher.mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel }), { status }),
      );
    fetcher.mockResolvedValueOnce(
      new Response("<html>private proxy details</html>", { status: 503 }),
    );
    const check = expect(
      new ScopeClient({ service, fetch: fetcher }).read(scope, id),
    ).rejects.toMatchObject({
      status: 503,
      code: "http_error",
      message: `Scope GET at ${service}: HTTP 503 (http_error). Check service availability.`,
      body: undefined,
    });
    await vi.runAllTimersAsync();
    await check;
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it.each([
    [403, "forbidden"],
    [404, "not_found"],
    [409, "idempotency_conflict"],
    [412, "cas_conflict"],
    [429, "retry_capacity"],
    [500, "internal"],
  ] as const)(
    "preserves HTTP %i and its business code without including untrusted service text",
    async (status, code) => {
      const body = { error: { code, message: "private response text" } };
      const fetcher = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json(body, { status }));
      const error: unknown = await new ScopeClient({
        service,
        fetch: fetcher,
      })
        .read(scope, id)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ScopeApiError);
      expect(error).toMatchObject({ status, code, body });
      expect(JSON.stringify(error)).not.toContain("private");
      expect((error as Error).message).not.toContain("private");
      expect(fetcher).toHaveBeenCalledOnce();
    },
  );
  it("does not retry or display malformed successful data, nor retry a stable HTTP rejection with an interrupted body", async () => {
    for (const [response, expected] of [
      [new Response("private response text"), { code: "invalid_json" }],
      [new Response(new Uint8Array([255])), { code: "invalid_utf8" }],
      [new Response(new Uint8Array(131073)), { code: "too_large" }],
      [
        new Response(
          new ReadableStream({
            start(c) {
              c.error(failure("ECONNRESET"));
            },
          }),
          { status: 403 },
        ),
        { status: 403, code: "http_error" },
      ],
    ] as const) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(response);
      const error: unknown = await new ScopeClient({
        service,
        fetch: fetcher,
      })
        .read(scope, id)
        .catch((e: unknown) => e);
      expect(error).toMatchObject(expected);
      expect((error as Error).message).not.toContain("private");
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });
  it("reports bounded aggregate codes without retrying a certificate failure or echoing private addresses", async () => {
    const network = new TypeError("secrets", {
      cause: new AggregateError(
        [failure("ENETUNREACH"), failure("CERT_HAS_EXPIRED")],
        "private addresses",
      ),
    });
    const fetcher = vi.fn<typeof fetch>().mockRejectedValue(network);
    await expect(
      new ScopeClient({ service, fetch: fetcher }).read(scope, id),
    ).rejects.toThrow(
      "Scope GET at https://service.example: transport failure (ENETUNREACH, CERT_HAS_EXPIRED). Check connectivity to the Scope service.",
    );
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it("never resends a signed write after response loss or a gateway status", async () => {
    const owner = await generateKeyPair();
    const nonce = vi.fn(uniqueId);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(failure("ECONNRESET"))
      .mockResolvedValueOnce(new Response("private response", { status: 502 }));
    const client = new ScopeClient({
      service,
      fetch: fetcher,
      nonce,
      apiKey: "private",
      signer: { publicKey: owner.publicRaw, privateKey: owner.privatePkcs8 },
    });
    await expect(client.createScope("private-key")).rejects.toThrow(
      /ECONNRESET.*Write outcome unknown/,
    );
    await expect(
      client.write(scope, id, {}, "original", "same-key"),
    ).rejects.toMatchObject({ status: 502 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(nonce).toHaveBeenCalledTimes(2);
    expect(
      new Headers(fetcher.mock.calls[1]![1]?.headers).get("if-match"),
    ).toBe('"original"');
  });
});
describe("Scope protocol", { tags: ["unit"] }, () => {
  it("canonicalizes JSON DAG-CBOR while bounding encoding, numeric, Unicode and structural complexity", async () => {
    expect(await valueCid({ a: 1, b: ["hello", true, null, 1.5] })).toBe(
      await valueCid({ b: ["hello", true, null, 1.5], a: 1 }),
    );
    expect(await valueCid("😀")).toMatch(/^bafyre/);
    for (const invalid of [
      undefined,
      Number.NaN,
      Infinity,
      2 ** 53,
      new Date(),
      "\ud800",
      "\udc00",
      "\ud800x",
      { field: undefined },
      "x".repeat(65536),
      "\u0000".repeat(20000),
      Array(9000).fill(null),
    ]) {
      await expect(valueCid(invalid)).rejects.toThrow();
    }
    let deep: unknown = null;
    for (let i = 0; i < 34; i++) deep = [deep];
    await expect(valueCid(deep)).rejects.toThrow("complexity");
  });
  it("uses service/Scope/subject/exact IDs without expiry and rejects all altered grants", async () => {
    const owner = await generateKeyPair(),
      member = await generateKeyPair();
    const service = "https://service.example",
      scope = uniqueResourceId(),
      id = uniqueResourceId();
    const certificate = await issueScopeCertificate(
      { v: 1, service, scopeId: scope, subject: member.publicRaw, write: [id] },
      await importPrivateKeyPkcs8(owner.privatePkcs8),
    );
    await verifyScopeCertificate(
      certificate,
      owner.publicRaw,
      service,
      scope,
      id,
      member.publicRaw,
    );
    expect(scopeCertificateMessage(certificate.body)).toContain(
      "IPAB-SCOPE-CERT/1",
    );
    for (const invalid of [
      undefined,
      [],
      { body: null },
      { ...certificate, sig: "" },
      { ...certificate, extra: true },
      { ...certificate, body: { ...certificate.body, exp: 1 } },
      { ...certificate, body: { ...certificate.body, write: ["*"] } },
      { ...certificate, body: { ...certificate.body, write: [id, id] } },
      { ...certificate, body: { ...certificate.body, write: [] } },
      {
        ...certificate,
        body: { ...certificate.body, write: Array(33).fill(id) },
      },
    ])
      await expect(
        verifyScopeCertificate(
          invalid,
          owner.publicRaw,
          service,
          scope,
          id,
          member.publicRaw,
        ),
      ).rejects.toThrow("certificate");
    for (const [anchor, origin, targetScope, target, subject] of [
      [member.publicRaw, service, scope, id, member.publicRaw],
      [owner.publicRaw, "https://other.example", scope, id, member.publicRaw],
      [owner.publicRaw, service, uniqueResourceId(), id, member.publicRaw],
      [owner.publicRaw, service, scope, uniqueResourceId(), member.publicRaw],
      [owner.publicRaw, service, scope, id, owner.publicRaw],
    ])
      await expect(
        verifyScopeCertificate(
          certificate,
          anchor!,
          origin!,
          targetScope!,
          target!,
          subject!,
        ),
      ).rejects.toThrow();
    expect(
      decodeScopeCertificate(toBase64Url(utf8(JSON.stringify(certificate)))),
    ).toEqual(certificate);
    expect(() => decodeScopeCertificate("x".repeat(8193))).toThrow("large");
  });
  it("binds every request mutation component to a deterministic domain-separated message", () => {
    const proof = {
      service: "https://service.example",
      scopeId: uniqueResourceId(),
      variableId: uniqueResourceId(),
      method: "PUT",
      path: "/v1/scope/variable",
      bodySha256: "body",
      ifMatch: '"cid"',
      idempotencyKey: uniqueId(),
      timestamp: 1,
      nonce: uniqueId(),
      subject: uniqueId(),
    };
    const original = scopeSigningMessage(proof);
    for (const field of Object.keys(proof) as (keyof typeof proof)[]) {
      const changed = {
        ...proof,
        [field]: field === "timestamp" ? 2 : "different",
      };
      expect(scopeSigningMessage(changed)).not.toBe(original);
    }
  });
  it("signs, validates, and submits pre-signed Scope write receipts without requiring the signer on the submitting client", async () => {
    const owner = await generateKeyPair();
    const pivot = await generateKeyPair();
    const service = "https://service.example";
    const scope = uniqueResourceId();
    const variableId = uniqueResourceId();
    const ifCid = await valueCid({ root: "old" });
    const nextValue = { root: "new" };
    const nextCid = await valueCid(nextValue);
    const idempotencyKey = uniqueId();
    const certificate = await issueScopeCertificate(
      {
        v: 1,
        service,
        scopeId: scope,
        subject: pivot.publicRaw,
        write: [variableId],
      },
      await importPrivateKeyPkcs8(owner.privatePkcs8),
    );
    const receipt = await signScopeWriteReceipt({
      service,
      scopeId: scope,
      variableId,
      value: nextValue,
      ifCid,
      idempotencyKey,
      signer: {
        publicKey: pivot.publicRaw,
        privateKey: pivot.privatePkcs8,
        certificate,
      },
      timestamp: 1_700_000_000,
      nonce: "aaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(parseScopeWriteReceipt(receipt)).toEqual(receipt);
    const pivotClient = new ScopeClient({
      service,
      signer: {
        publicKey: pivot.publicRaw,
        privateKey: pivot.privatePkcs8,
        certificate,
      },
      now: () => 1_700_000_000,
      nonce: () => "aaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(
      await pivotClient.signWriteReceipt(
        scope,
        variableId,
        nextValue,
        ifCid,
        idempotencyKey,
      ),
    ).toEqual(receipt);
    await expect(
      new ScopeClient({ service }).signWriteReceipt(
        scope,
        variableId,
        nextValue,
        ifCid,
        idempotencyKey,
      ),
    ).rejects.toThrow("signer");
    let captured: Request | undefined;
    const submitter = new ScopeClient({
      service,
      fetch: (input, init) => {
        captured = new Request(input, init);
        return Promise.resolve(
          Response.json(nextValue, {
            headers: { etag: `"${nextCid}"` },
          }),
        );
      },
    });
    const result = await submitter.writeWithReceipt(scope, variableId, receipt);
    expect(result).toEqual({ value: nextValue, cid: nextCid });
    expect(captured!.method).toBe("PUT");
    expect(new URL(captured!.url).pathname).toBe(`/v1/${scope}/${variableId}`);
    expect(captured!.headers.get("authorization")).toBe(
      `Ed25519 ${receipt.signature}`,
    );
    expect(captured!.headers.get("x-ipab-subject")).toBe(pivot.publicRaw);
    expect(captured!.headers.get("x-ipab-timestamp")).toBe("1700000000");
    expect(captured!.headers.get("x-ipab-nonce")).toBe(
      "aaaaaaaaaaaaaaaaaaaaaaaa",
    );
    expect(captured!.headers.get("if-match")).toBe(`"${ifCid}"`);
    expect(captured!.headers.get("idempotency-key")).toBe(idempotencyKey);
    expect(
      decodeScopeCertificate(captured!.headers.get("x-ipab-certificate")!),
    ).toEqual(certificate);
    expect(await captured!.text()).toBe(JSON.stringify({ value: nextValue }));
    for (const invalid of [
      null,
      [],
      { ...receipt, extra: true },
      { ...receipt, value: undefined },
      { ...receipt, ifCid: "not-a-cid" },
      { ...receipt, idempotencyKey: "short" },
      { ...receipt, subject: "bad" },
      { ...receipt, timestamp: -1 },
      { ...receipt, nonce: "short" },
      { ...receipt, signature: "bad" },
    ])
      expect(() => parseScopeWriteReceipt(invalid)).toThrow("receipt");
    await expect(
      submitter.writeWithReceipt("bad", variableId, receipt),
    ).rejects.toThrow("Unique ID");
    await expect(
      signScopeWriteReceipt({
        service,
        scopeId: "bad",
        variableId,
        value: nextValue,
        ifCid,
        idempotencyKey,
        signer: {
          publicKey: pivot.publicRaw,
          privateKey: pivot.privatePkcs8,
        },
      }),
    ).rejects.toThrow("Unique ID");
  });
});
describe("Scope client wire port", { tags: ["mock"] }, () => {
  it("supports public reads, all Owner lifecycle methods and subject certificates with content-CID CAS", async () => {
    const owner = await generateKeyPair(),
      service = "https://service.example",
      scope = uniqueResourceId(),
      id = uniqueResourceId();
    const requests: Request[] = [];
    let value: unknown = null;
    const certificate = await issueScopeCertificate(
      { v: 1, service, scopeId: scope, subject: owner.publicRaw, write: [id] },
      owner.privateKey,
    );
    const client = new ScopeClient({
      service,
      apiKey: uniqueId(),
      signer: {
        publicKey: owner.publicRaw,
        privateKey: owner.privatePkcs8,
        certificate,
      },
      now: () => 1,
      nonce: () => uniqueId(),
      fetch: async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        if (request.url.endsWith("/scopes"))
          return Response.json(
            { id: scope, owner: owner.publicRaw },
            { status: 201 },
          );
        if (request.method === "DELETE")
          return new Response(null, { status: 204 });
        if (request.method === "PUT")
          value = ((await request.json()) as { value: unknown }).value;
        const cid = await valueCid(value);
        return Response.json(value, {
          status:
            request.method === "POST" && !request.url.endsWith("/freeze")
              ? 201
              : 200,
          headers: { etag: `"${cid}"`, location: `/v1/${scope}/${id}` },
        });
      },
    });
    await client.createScope(uniqueId());
    await client.create(scope, null, uniqueId());
    await client.read(scope, id);
    await client.write(scope, id, { changed: true }, "baseline", uniqueId());
    await client.freeze(scope, id, uniqueId());
    await client.delete(scope, id, uniqueId());
    expect(requests.map((request) => request.method)).toEqual([
      "POST",
      "POST",
      "GET",
      "PUT",
      "POST",
      "DELETE",
    ]);
    expect(requests[0]!.headers.has("x-api-key")).toBe(true);
    expect(requests[1]!.headers.has("x-api-key")).toBe(false);
    expect(requests[2]!.headers.has("authorization")).toBe(false);
    expect(requests[2]!.headers.has("x-ipab-certificate")).toBe(false);
    expect(requests[3]!.headers.get("if-match")).toBe('"baseline"');
    expect(requests[3]!.headers.has("x-ipab-certificate")).toBe(true);
    expect(requests[4]!.url).toBe(`${service}/v1/${scope}/${id}/freeze`);
    await expect(client.read("*", id)).rejects.toThrow("Unique ID");
    await expect(client.read(scope, "*")).rejects.toThrow("Unique ID");
    await expect(
      new ScopeClient({ service }).write(scope, id, {}, "cid", uniqueId()),
    ).rejects.toThrow("signer");
    const before = requests.length;
    await expect(client.create(scope, Number.NaN, uniqueId())).rejects.toThrow(
      "finite",
    );
    await expect(
      client.write(scope, id, Number.POSITIVE_INFINITY, "baseline", uniqueId()),
    ).rejects.toThrow("finite");
    expect(requests).toHaveLength(before);
  });
  it("preserves distinct HTTP errors and aborts oversized streamed responses", async () => {
    const service = "https://service.example",
      scope = uniqueResourceId(),
      id = uniqueResourceId();
    for (const body of [
      { error: { code: "frozen", message: "retired" } },
      {},
    ]) {
      const client = new ScopeClient({
        service,
        fetch: () => Promise.resolve(Response.json(body, { status: 423 })),
      });
      await expect(client.read(scope, id)).rejects.toBeInstanceOf(
        ScopeApiError,
      );
    }
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(131073));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(boundedText(new Response(stream))).rejects.toThrow("128 KiB");
    expect(cancelled).toBe(true);
    expect(await boundedText(new Response(null))).toBe("");
    expect(await boundedText(new Response("hello"))).toBe("hello");
    await expect(
      boundedText(new Response(new Uint8Array([255]))),
    ).rejects.toThrow("UTF-8");
    expect(
      () => new ScopeClient({ service: "http://public.example" }),
    ).toThrow();
    await expect(
      verifyScopeCertificate(
        { body: { v: 2 } },
        "bad",
        service,
        scope,
        id,
        "bad",
      ),
    ).rejects.toThrow();
  });
});

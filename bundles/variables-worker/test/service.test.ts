import { describe, expect, it, vi } from "vitest";
import {
  ScopeClient,
  ScopeApiError,
  issueScopeCertificate,
  issueScopeWriteReceipt,
  uniqueId,
  uniqueResourceId,
  valueCid,
} from "@ipab/bundle/pointer/scope";
import { SERVICE, API_KEY, generateKeyPair, scopeWorld } from "./helpers.ts";
describe("Scope / Variable service", { tags: ["mock"] }, () => {
  it("checks random collisions globally across owners and preserves deleted Variable IDs after restart", async () => {
    const w = await scopeWorld();
    await w.client.freeze(w.scope.id, w.variable.id, uniqueId());
    await w.client.delete(w.scope.id, w.variable.id, uniqueId());
    w.service.restart();
    const otherOwner = await generateKeyPair();
    const client = new ScopeClient({
      service: SERVICE,
      signer: {
        publicKey: otherOwner.publicRaw,
        privateKey: otherOwner.privatePkcs8,
      },
      apiKey: API_KEY,
      fetch: w.service.fetch,
    });
    const random = crypto.getRandomValues.bind(crypto);
    const candidates = [
      w.scope.id,
      "0123456789abcdef",
      w.variable.id,
      "fedcba9876543210",
    ];
    const spy = vi
      .spyOn(crypto, "getRandomValues")
      .mockImplementation(
        <T extends ArrayBufferView<ArrayBuffer>>(array: T): T => {
          if (array instanceof Uint8Array && array.length === 8) {
            const hex = candidates.shift();
            if (!hex) throw new Error("Unexpected resource allocation");
            for (let i = 0; i < 8; i++)
              array[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
            return array;
          }
          random(array);
          return array;
        },
      );
    try {
      const scope = await client.createScope(uniqueId());
      expect(scope.id).toBe("0123456789abcdef");
      const variable = await w.client.create(w.scope.id, {}, uniqueId());
      expect(variable.id).toBe("fedcba9876543210");
      expect(candidates).toHaveLength(0);
      expect(await w.reader.send("GET", w.scope.id)).toMatchObject({
        owner: w.owner.publicRaw,
      });
      await expect(
        w.reader.read(w.scope.id, w.variable.id),
      ).rejects.toMatchObject({ status: 410 });
    } finally {
      spy.mockRestore();
    }
  });
  it("uses independent opaque Scope and Variable IDs and allows completely public reads", async () => {
    const w = await scopeWorld();
    expect(w.scope.id).not.toBe(w.variable.id);
    expect(w.scope.id).toMatch(/^[a-f0-9]{16}$/);
    expect(w.variable.id).toMatch(/^[a-f0-9]{16}$/);
    expect(await w.reader.read(w.scope.id, w.variable.id)).toEqual({
      value: { root: "A" },
      cid: await valueCid({ root: "A" }),
      update: w.variable.update,
    });
    expect(await w.reader.send("GET", w.scope.id)).toEqual({
      id: w.scope.id,
      owner: w.owner.publicRaw,
    });
    const other = await w.client.createScope(uniqueId());
    await expect(w.reader.read(other.id, w.variable.id)).rejects.toMatchObject({
      status: 404,
    });
    expect(
      (await w.service.fetch(`${SERVICE}/v1/pointers/${w.variable.id}`)).status,
    ).toBe(404);
  });
  it("returns raw values with ETag, hides lifecycle on reads, and keeps Owner-only member records outside member certificates", async () => {
    const w = await scopeWorld();
    const value = {
      value: "application data",
      cid: "application field",
      status: "application field",
    };
    const member = await w.client.create(w.scope.id, value, uniqueId());
    const endpoint = `${SERVICE}/v1/${w.scope.id}/${member.id}`;
    const response = await w.service.fetch(endpoint);
    expect(await response.json()).toEqual(value);
    expect(response.headers.get("etag")).toBe(`"${await valueCid(value)}"`);
    expect(response.headers.get("cache-control")).toContain("no-store");
    await expect(
      w.memberClient.write(w.scope.id, member.id, {}, member.cid, uniqueId()),
    ).rejects.toMatchObject({ status: 403 });
    await w.client.freeze(w.scope.id, member.id, uniqueId());
    const frozen = await w.service.fetch(endpoint);
    expect(await frozen.json()).toEqual(value);
    expect(frozen.headers.get("etag")).toBe(response.headers.get("etag"));
    await expect(
      w.client.write(w.scope.id, member.id, {}, member.cid, uniqueId()),
    ).rejects.toMatchObject({ status: 423 });
  });
  it("allows subject possession for exact HEAD and profile IDs, not other resources or management", async () => {
    const w = await scopeWorld();
    const written = await w.memberClient.write(
      w.scope.id,
      w.variable.id,
      { root: "B" },
      w.variable.cid,
      uniqueId(),
    );
    expect(written.value).toEqual({ root: "B" });
    await w.memberClient.write(
      w.scope.id,
      w.profile.id,
      { name: "Member" },
      w.profile.cid,
      uniqueId(),
    );
    const config = await w.client.create(w.scope.id, {}, uniqueId());
    await expect(
      w.memberClient.write(w.scope.id, config.id, {}, config.cid, uniqueId()),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      w.memberClient.create(w.scope.id, {}, uniqueId()),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      w.memberClient.freeze(w.scope.id, w.variable.id, uniqueId()),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      w.memberClient.delete(w.scope.id, w.variable.id, uniqueId()),
    ).rejects.toMatchObject({ status: 403 });
    const impostor = await generateKeyPair();
    const attacker = new ScopeClient({
      service: SERVICE,
      fetch: w.service.fetch,
      signer: {
        publicKey: impostor.publicRaw,
        privateKey: impostor.privatePkcs8,
        certificate: w.certificate,
      },
    });
    await expect(
      attacker.write(w.scope.id, w.variable.id, {}, written.cid, uniqueId()),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("rejects tampered, foreign-service, foreign-Scope and wildcard certificates without time expiry", async () => {
    const w = await scopeWorld();
    for (const body of [
      { ...w.certificate.body, service: "https://elsewhere.example" },
      { ...w.certificate.body, scopeId: uniqueResourceId() },
      { ...w.certificate.body, write: ["*"] },
      { ...w.certificate.body, subject: w.owner.publicRaw },
    ]) {
      const signer = {
        publicKey: w.member.publicRaw,
        privateKey: w.member.privatePkcs8,
        certificate: { ...w.certificate, body },
      };
      await expect(
        new ScopeClient({
          service: SERVICE,
          fetch: w.service.fetch,
          signer,
        }).write(w.scope.id, w.variable.id, {}, w.variable.cid, uniqueId()),
      ).rejects.toMatchObject({ status: 403 });
    }
    expect(Object.keys(w.certificate.body).sort()).toEqual([
      "scopeId",
      "service",
      "subject",
      "v",
      "write",
    ]);
    await w.memberClient.write(
      w.scope.id,
      w.variable.id,
      {},
      w.variable.cid,
      uniqueId(),
    );
  });
  it("performs content CID CAS with ABA, normal conflict and idempotent network retries", async () => {
    const w = await scopeWorld(),
      key = uniqueId();
    const b = await w.client.write(
      w.scope.id,
      w.variable.id,
      { root: "B" },
      w.variable.cid,
      key,
    );
    expect(b.update).toMatchObject({
      subject: w.owner.publicRaw,
      scopeId: w.scope.id,
      variableId: w.variable.id,
      cid: b.cid,
    });
    expect(
      await w.client.write(
        w.scope.id,
        w.variable.id,
        { root: "B" },
        w.variable.cid,
        key,
      ),
    ).toEqual(b);
    await expect(
      w.client.write(
        w.scope.id,
        w.variable.id,
        { root: "C" },
        w.variable.cid,
        uniqueId(),
      ),
    ).rejects.toMatchObject({ status: 412, code: "cas_conflict" });
    expect(await w.reader.read(w.scope.id, w.variable.id)).toEqual(b);
    await expect(
      w.client.write(w.scope.id, w.variable.id, {}, w.variable.cid, key),
    ).rejects.toMatchObject({ status: 409 });
    const a = await w.client.write(
      w.scope.id,
      w.variable.id,
      { root: "A" },
      b.cid,
      uniqueId(),
    );
    expect(a.cid).toBe(w.variable.cid);
    expect(
      (
        await w.client.write(
          w.scope.id,
          w.variable.id,
          { root: "C" },
          w.variable.cid,
          uniqueId(),
        )
      ).value,
    ).toEqual({ root: "C" });
  });
  it("atomically records the authenticated writer and service time, preserving legacy and frozen records", async () => {
    const w = await scopeWorld();
    expect(w.variable.update).toMatchObject({
      v: 1,
      scopeId: w.scope.id,
      variableId: w.variable.id,
      cid: w.variable.cid,
      subject: w.owner.publicRaw,
    });
    const before = Date.now();
    const spoofingClient = new ScopeClient({
      service: SERVICE,
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set("x-ipab-update", "client-controlled-metadata");
        return w.service.fetch(input, { ...init, headers });
      },
      signer: {
        publicKey: w.member.publicRaw,
        privateKey: w.member.privatePkcs8,
        certificate: w.certificate,
      },
    });
    const written = await spoofingClient.write(
      w.scope.id,
      w.variable.id,
      { root: "B", subject: w.owner.publicRaw, updatedAt: "fake" },
      w.variable.cid,
      uniqueId(),
    );
    expect(written.update?.subject).toBe(w.member.publicRaw);
    expect(Date.parse(written.update!.updatedAt)).toBeGreaterThanOrEqual(
      before,
    );
    expect(Date.parse(written.update!.updatedAt)).toBeLessThanOrEqual(
      Date.now(),
    );
    expect(written.update?.cid).toBe(written.cid);
    const frozen = await w.client.freeze(w.scope.id, w.variable.id, uniqueId());
    expect(frozen).toEqual(written);
    await expect(
      w.memberClient.write(
        w.scope.id,
        w.variable.id,
        {},
        frozen.cid,
        uniqueId(),
      ),
    ).rejects.toMatchObject({ status: 423 });
    expect(await w.reader.read(w.scope.id, w.variable.id)).toEqual(written);

    const storage = w.service.stores.get(`scope:${w.scope.id}`)!;
    const entry = [...storage.data].find(
      ([key]) => key.includes(w.variable.id) && key.startsWith("variable:"),
    )!;
    const legacy = { ...(entry[1] as Record<string, unknown>) };
    delete legacy.update;
    storage.data.set(entry[0], legacy);
    w.service.restart();
    expect(await w.reader.read(w.scope.id, w.variable.id)).toEqual({
      value: written.value,
      cid: written.cid,
    });
  });
  it("records same-CID successful writes but replays the original service time for retries", async () => {
    const w = await scopeWorld();
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(now + 1000);
      const key = uniqueId();
      const written = await w.memberClient.write(
        w.scope.id,
        w.variable.id,
        w.variable.value,
        w.variable.cid,
        key,
      );
      expect(written.cid).toBe(w.variable.cid);
      expect(written.update?.subject).toBe(w.member.publicRaw);
      expect(written.update?.updatedAt).toBe(
        new Date(now + 1000).toISOString(),
      );
      vi.setSystemTime(now + 2000);
      expect(
        await w.memberClient.write(
          w.scope.id,
          w.variable.id,
          w.variable.value,
          w.variable.cid,
          key,
        ),
      ).toEqual(written);
      expect(await w.reader.read(w.scope.id, w.variable.id)).toEqual(written);
    } finally {
      vi.useRealTimers();
    }
  });
  it("does not commit writer metadata when the CAS transaction fails", async () => {
    const w = await scopeWorld();
    const storage = w.service.stores.get(`scope:${w.scope.id}`)!;
    storage.failBeforeCommit = true;
    await expect(
      w.memberClient.write(
        w.scope.id,
        w.variable.id,
        { root: "B" },
        w.variable.cid,
        uniqueId(),
      ),
    ).rejects.toThrow();
    storage.failBeforeCommit = false;
    w.service.restart();
    expect(await w.reader.read(w.scope.id, w.variable.id)).toEqual({
      value: w.variable.value,
      cid: w.variable.cid,
      update: w.variable.update,
    });
  });
  it("blocks Ordinary members from direct HEAD writes and authorizes exact valueCid writes via Pivot ScopeWriteReceipt", async () => {
    const w = await scopeWorld();
    const headId = w.variable.id;
    const ordinary = await generateKeyPair();
    const ordinaryProfile = await w.client.create(
      w.scope.id,
      { name: "Ordinary" },
      uniqueId(),
    );
    const ordinaryCert = await issueScopeCertificate(
      {
        v: 1,
        service: SERVICE,
        scopeId: w.scope.id,
        subject: ordinary.publicRaw,
        write: [ordinaryProfile.id],
      },
      w.owner.privateKey,
    );
    const ordinaryClient = new ScopeClient({
      service: SERVICE,
      fetch: w.service.fetch,
      signer: {
        publicKey: ordinary.publicRaw,
        privateKey: ordinary.privatePkcs8,
        certificate: ordinaryCert,
      },
    });
    // Ordinary can write its own Profile directly.
    await ordinaryClient.write(
      w.scope.id,
      ordinaryProfile.id,
      { name: "Ordinary Updated" },
      ordinaryProfile.cid,
      uniqueId(),
    );
    // Ordinary CANNOT write HEAD directly without a ScopeWriteReceipt.
    await expect(
      ordinaryClient.write(
        w.scope.id,
        headId,
        { root: "B" },
        w.variable.cid,
        uniqueId(),
      ),
    ).rejects.toMatchObject({ status: 403, code: "cert_invalid" });

    // Pivot (w.member with certificate granting headId) issues a ScopeWriteReceipt for exact value { root: "B" }.
    const nextValue = { root: "B" };
    const nextValueCid = await valueCid(nextValue);
    const nowSec = Math.floor(Date.now() / 1000);
    const pivotReceipt = await issueScopeWriteReceipt(
      {
        v: 1,
        service: SERVICE,
        scopeId: w.scope.id,
        variableId: headId,
        subject: ordinary.publicRaw,
        valueCid: nextValueCid,
        issuer: w.member.publicRaw,
        issuedAt: nowSec,
        expiresAt: nowSec + 120,
      },
      w.member.privateKey,
      w.certificate,
    );
    // Receipt for { root: "B" } cannot be used to write { root: "C" }.
    await expect(
      ordinaryClient.write(
        w.scope.id,
        headId,
        { root: "C" },
        w.variable.cid,
        uniqueId(),
        { receipt: pivotReceipt },
      ),
    ).rejects.toMatchObject({ status: 403, code: "receipt_invalid" });

    // Expired receipt is rejected.
    const expiredReceipt = await issueScopeWriteReceipt(
      {
        v: 1,
        service: SERVICE,
        scopeId: w.scope.id,
        variableId: headId,
        subject: ordinary.publicRaw,
        valueCid: nextValueCid,
        issuer: w.member.publicRaw,
        issuedAt: nowSec - 120,
        expiresAt: nowSec - 1,
      },
      w.member.privateKey,
      w.certificate,
    );
    await expect(
      ordinaryClient.write(
        w.scope.id,
        headId,
        nextValue,
        w.variable.cid,
        uniqueId(),
        { receipt: expiredReceipt },
      ),
    ).rejects.toMatchObject({ status: 403, code: "receipt_invalid" });

    // Receipt signed by an Ordinary member (cert lacks headId) is rejected.
    const selfIssuedReceipt = await issueScopeWriteReceipt(
      {
        v: 1,
        service: SERVICE,
        scopeId: w.scope.id,
        variableId: headId,
        subject: ordinary.publicRaw,
        valueCid: nextValueCid,
        issuer: ordinary.publicRaw,
        issuedAt: nowSec,
        expiresAt: nowSec + 120,
      },
      ordinary.privateKey,
      ordinaryCert,
    );
    await expect(
      ordinaryClient.write(
        w.scope.id,
        headId,
        nextValue,
        w.variable.cid,
        uniqueId(),
        { receipt: selfIssuedReceipt },
      ),
    ).rejects.toMatchObject({ status: 403, code: "cert_invalid" });

    // Valid Pivot receipt succeeds and records Ordinary member as the authenticated writer!
    const updated = await ordinaryClient.write(
      w.scope.id,
      headId,
      nextValue,
      w.variable.cid,
      uniqueId(),
      { receipt: pivotReceipt },
    );
    expect(updated.value).toEqual(nextValue);
    expect(updated.update?.subject).toBe(ordinary.publicRaw);
  });
  it("requires freeze before delete, freezes Owner too, exposes final reads and never resurrects an ID", async () => {
    const w = await scopeWorld();
    await expect(
      w.client.delete(w.scope.id, w.variable.id, uniqueId()),
    ).rejects.toMatchObject({ status: 409 });
    const final = await w.client.freeze(w.scope.id, w.variable.id, uniqueId());
    expect(final).toMatchObject({
      value: w.variable.value,
      cid: w.variable.cid,
    });
    expect(final).not.toHaveProperty("status");
    expect(await w.reader.read(w.scope.id, w.variable.id)).toEqual(final);
    await expect(
      w.client.write(w.scope.id, w.variable.id, {}, final.cid, uniqueId()),
    ).rejects.toMatchObject({ status: 423 });
    await w.client.delete(w.scope.id, w.variable.id, uniqueId());
    await expect(
      w.reader.read(w.scope.id, w.variable.id),
    ).rejects.toMatchObject({ status: 410 });
    await expect(
      w.client.write(w.scope.id, w.variable.id, {}, final.cid, uniqueId()),
    ).rejects.toMatchObject({ status: 410 });
    expect((await w.client.create(w.scope.id, {}, uniqueId())).id).not.toBe(
      w.variable.id,
    );
  });
  it("binds method, target, body, CAS, idempotency, subject, service and fresh nonce in each proof", async () => {
    const w = await scopeWorld();
    let signed: { url: string; headers: Headers; body: string } | undefined;
    const capturing: typeof fetch = async (input, init) => {
      if (typeof input !== "string" || typeof init?.body !== "string")
        throw new Error("Expected the client's canonical JSON wire request.");
      signed = {
        url: input,
        headers: new Headers(init.headers),
        body: init.body,
      };
      return w.service.fetch(input, init);
    };
    const client = new ScopeClient({
      service: SERVICE,
      signer: {
        publicKey: w.owner.publicRaw,
        privateKey: w.owner.privatePkcs8,
      },
      fetch: capturing,
    });
    await client.write(
      w.scope.id,
      w.variable.id,
      { root: "B" },
      w.variable.cid,
      uniqueId(),
    );
    expect(
      (
        await w.service.fetch(signed!.url, {
          method: "PUT",
          headers: signed!.headers,
          body: signed!.body,
        })
      ).status,
    ).toBe(401);
    for (const mutate of [
      "body",
      "if-match",
      "idempotency-key",
      "x-ipab-subject",
      "url",
    ]) {
      const headers = new Headers(signed!.headers);
      if (mutate !== "body" && mutate !== "url")
        headers.set(
          mutate,
          mutate === "x-ipab-subject" ? w.member.publicRaw : uniqueId(),
        );
      const url =
        mutate === "url"
          ? `${SERVICE}/v1/${w.scope.id}/${w.profile.id}`
          : signed!.url;
      expect(
        (
          await w.service.fetch(url, {
            method: "PUT",
            headers,
            body: mutate === "body" ? '{"value":{}}' : signed!.body,
          })
        ).status,
      ).not.toBe(200);
    }
    const stale = new ScopeClient({
      service: SERVICE,
      signer: {
        publicKey: w.owner.publicRaw,
        privateKey: w.owner.privatePkcs8,
      },
      fetch: w.service.fetch,
      now: () => 1,
    });
    await expect(
      stale.freeze(w.scope.id, w.variable.id, uniqueId()),
    ).rejects.toMatchObject({ status: 401 });
  });
  it("bounds JSON, streamed wire input, headers, resource allocation and validates API key", async () => {
    const w = await scopeWorld();
    await expect(
      w.client.create(w.scope.id, { data: "x".repeat(65536) }, uniqueId()),
    ).rejects.toMatchObject({ status: 400 });
    const body = "x".repeat(131073);
    expect(
      (
        await w.service.fetch(
          new Request(`${SERVICE}/v1/${w.scope.id}`, { method: "POST", body }),
        )
      ).status,
    ).toBe(413);
    expect(
      (
        await w.service.fetch(
          new Request(`${SERVICE}/v1/${w.scope.id}`, {
            headers: { huge: "x".repeat(16385) },
          }),
        )
      ).status,
    ).toBe(413);
    expect(
      (await w.service.fetch(`${SERVICE}/v1/${w.scope.id}?x=1`)).status,
    ).toBe(400);
    const unauthorized = new ScopeClient({
      service: SERVICE,
      signer: {
        publicKey: w.owner.publicRaw,
        privateKey: w.owner.privatePkcs8,
      },
      fetch: w.service.fetch,
    });
    await expect(unauthorized.createScope(uniqueId())).rejects.toBeInstanceOf(
      ScopeApiError,
    );
    await w.service.stores.get(`scope:${w.scope.id}`)!.put("count", 4096);
    await expect(
      w.client.create(w.scope.id, {}, uniqueId()),
    ).rejects.toMatchObject({ status: 429 });
  });
});

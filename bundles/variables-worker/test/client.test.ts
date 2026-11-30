import { describe, expect, it } from "vitest";
import {
  ScopeClient,
  uniqueId,
  uniqueResourceId,
  valueCid,
} from "@ipab/bundle/pointer/scope";
import { generateKeyPair } from "./helpers.ts";

describe("Scope client", { tags: ["mock"] }, () => {
  it("public GET has no signer, certificate or secret header", async () => {
    const cid = await valueCid(null);
    let request: Request | undefined;
    const client = new ScopeClient({
      service: "https://service.example",
      fetch: (input, init) => {
        request = new Request(input, init);
        return Promise.resolve(
          Response.json(null, { headers: { etag: `"${cid}"` } }),
        );
      },
    });
    expect(await client.read(uniqueResourceId(), uniqueResourceId())).toEqual({
      value: null,
      cid,
    });
    expect(request!.headers.has("authorization")).toBe(false);
    expect(request!.headers.has("x-api-key")).toBe(false);
    expect(request!.headers.has("x-ipab-certificate")).toBe(false);
  });
  it("rejects invalid ETags, allocation Locations and deletion status rather than trusting response envelopes", async () => {
    const owner = await generateKeyPair();
    const scope = uniqueResourceId(),
      id = uniqueResourceId(),
      cid = await valueCid(null);
    const client = (response: Response) =>
      new ScopeClient({
        service: "https://service.example",
        signer: { publicKey: owner.publicRaw, privateKey: owner.privatePkcs8 },
        fetch: () => Promise.resolve(response),
      });
    for (const etag of ["", `"${await valueCid({ different: true })}"`])
      await expect(
        client(Response.json(null, { headers: { etag } })).read(scope, id),
      ).rejects.toMatchObject({ status: 502, code: "invalid_response" });
    for (const location of ["", `/v1/${uniqueResourceId()}/${id}`])
      await expect(
        client(
          Response.json(null, {
            status: 201,
            headers: { etag: `"${cid}"`, location },
          }),
        ).create(scope, null, uniqueId()),
      ).rejects.toMatchObject({ status: 502, code: "invalid_response" });
    await expect(
      client(Response.json({ deleted: true })).delete(scope, id, uniqueId()),
    ).rejects.toMatchObject({ status: 502, code: "invalid_response" });
  });
  it("reports service errors distinctly and rejects unbounded responses or unsigned writes", async () => {
    const client = new ScopeClient({
      service: "https://service.example",
      fetch: () =>
        Promise.resolve(
          Response.json(
            { error: { code: "cas_conflict", message: "changed" } },
            { status: 412 },
          ),
        ),
    });
    await expect(
      client.read(uniqueResourceId(), uniqueResourceId()),
    ).rejects.toMatchObject({
      status: 412,
      code: "cas_conflict",
    });
    await expect(
      client.write(
        uniqueResourceId(),
        uniqueResourceId(),
        {},
        "cid",
        uniqueId(),
      ),
    ).rejects.toThrow("signer");
    const giant = new ScopeClient({
      service: "https://service.example",
      fetch: () => Promise.resolve(new Response("x".repeat(131073))),
    });
    await expect(
      giant.read(uniqueResourceId(), uniqueResourceId()),
    ).rejects.toThrow("128 KiB");
  });
  it("validates canonical services, IDs and stable DAG-CBOR JSON value identity", async () => {
    expect(() => new ScopeClient({ service: "http://public.example" })).toThrow(
      "HTTPS",
    );
    const owner = await generateKeyPair();
    const client = new ScopeClient({
      service: "https://service.example",
      signer: { publicKey: owner.publicRaw, privateKey: owner.privatePkcs8 },
    });
    await expect(client.read("*", uniqueResourceId())).rejects.toThrow(
      "Unique ID",
    );
    for (const invalid of [uniqueId(), "ABCDEF0123456789", "abcdef012345678"])
      await expect(client.read(invalid, uniqueResourceId())).rejects.toThrow(
        "Unique ID",
      );
    expect(await valueCid({ b: 2, a: 1 })).toBe(await valueCid({ a: 1, b: 2 }));
    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      9007199254740992,
      undefined,
      "\ud800",
      new Date(),
    ]) {
      await expect(valueCid(invalid)).rejects.toThrow();
    }
    let deep: unknown = null;
    for (let i = 0; i < 34; i++) deep = [deep];
    await expect(valueCid(deep)).rejects.toThrow("complexity");
  });
});

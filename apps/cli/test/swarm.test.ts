import { describe, expect, it } from "vitest";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import { uniqueId, uniqueResourceId } from "@ipab/bundle/pointer/scope";
import {
  canonicalSwarmUrl,
  formalName,
  parseNameReference,
  writeSnapshot,
  readSnapshot,
  jsonBundle,
  typedJson,
  artifactType,
} from "../src/swarm.js";
import { appSchemaCid } from "../src/app-definition.js";

describe("onboarding protocol and content", { tags: ["unit"] }, () => {
  it("accepts configuration URLs and encoded cross-device references without lowercasing identity", () => {
    const url = `https://service.example/v1/${uniqueResourceId()}/${uniqueResourceId()}`;
    expect(canonicalSwarmUrl(url)).toBe(url);
    expect(
      parseNameReference(
        `ipab://${encodeURIComponent(url)}/Apps/Hello%20World`,
      ),
    ).toEqual({ swarm: url, name: "Apps/Hello World" });
    expect(parseNameReference("ipab://Work/apps/Hello")).toEqual({
      swarm: "Work",
      name: "apps/Hello",
    });
    expect(parseNameReference("ipab:///apps/hello")).toEqual({
      name: "apps/hello",
    });
    expect(parseNameReference("ipab:///")).toEqual({ name: "" });
    expect(parseNameReference("ipab://Work/")).toEqual({
      swarm: "Work",
      name: "",
    });
    expect(parseNameReference(`ipab://${encodeURIComponent(url)}/`)).toEqual({
      swarm: url,
      name: "",
    });
    expect(() => formalName("")).toThrow();
    expect(
      parseNameReference(
        "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq",
      ),
    ).toBeUndefined();
    for (const invalid of [
      "name:hello",
      "ipab://work/a%2Fb",
      "ipab://work/../hello",
      "ipab://work/name?query",
      "ipab://work//",
      "ipab://work/%2F",
      "ipab://work/apps/",
    ])
      expect(() => parseNameReference(invalid)).toThrow();
    for (const invalid of [
      url + "?x=1",
      "http://untrusted.example/v1/a/b",
      uniqueId(),
    ])
      expect(() => canonicalSwarmUrl(invalid)).toThrow();
    expect(() => formalName("builtin:hello")).toThrow();
  });
  it("keeps names as CID links in State and rejects old metadata or malformed publications", async () => {
    const store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    const block = async (value: unknown) => {
      const bytes = dagCbor.encode(value),
        cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
      await store.put(cid, bytes);
      return cid;
    };
    try {
      const target = await block({ content: true });
      const state = await writeSnapshot(store, {
        v: 2,
        names: { "apps/hello": target },
      });
      const root = await block({ v: 1, state: CID.parse(state) });
      const firstState = dagCbor.decode<{
        v: number;
        names: CID;
        registrations: CID;
      }>(await store.block.get(state));
      expect(firstState.v).toBe(4);
      expect(Object.keys(firstState).sort()).toEqual(["names", "v"]);
      const registrationChanged = await writeSnapshot(store, {
        v: 2,
        names: { "apps/hello": target },
        registrations: {
          [appSchemaCid.toString()]: { appCid: target, argv: ["%"] },
        },
      });
      const secondState = dagCbor.decode<{ names: CID; registrations: CID }>(
        await store.block.get(registrationChanged),
      );
      expect(secondState.names.equals(firstState.names)).toBe(true);
      expect(secondState.registrations).toBeDefined();
      const nameChanged = await writeSnapshot(store, {
        v: 2,
        names: { "apps/other": target },
        registrations: {
          [appSchemaCid.toString()]: { appCid: target, argv: ["%"] },
        },
      });
      const thirdState = dagCbor.decode<{
        names: CID;
        registrations: CID;
      }>(await store.block.get(nameChanged));
      expect(thirdState.names.equals(secondState.names)).toBe(false);
      expect(thirdState.registrations.equals(secondState.registrations)).toBe(
        true,
      );
      expect(
        (await readSnapshot(store, root.toString())).names[
          "apps/hello"
        ]!.toString(),
      ).toBe(target.toString());
      const old = await block({
        v: 1,
        properties: { name: "old", description: "" },
        names: {},
      });
      await expect(
        readSnapshot(store, (await block({ v: 1, state: old })).toString()),
      ).rejects.toThrow("old State");
      await expect(
        readSnapshot(store, (await block({ v: 1 })).toString()),
      ).rejects.toThrow("publication");
      const invalid = await block({ v: 2, names: { bad: "not-a-link" } });
      await expect(
        readSnapshot(store, (await block({ v: 1, state: invalid })).toString()),
      ).rejects.toThrow("link");
      const schema = appSchemaCid.toString();
      const registered = await block({
        v: 2,
        names: {},
        registrations: { [schema]: { appCid: target, argv: ["--cid", "%"] } },
      });
      const read = await readSnapshot(
        store,
        (await block({ v: 1, state: registered })).toString(),
      );
      expect(read.registrations?.[schema]?.appCid.equals(target)).toBe(true);
      expect(read.registrations?.[schema]?.argv).toEqual(["--cid", "%"]);
      for (const registrations of [
        { [schema]: { appCid: target.toString(), argv: ["%"] } },
        { [schema]: { appCid: target, argv: ["--cid=%"] } },
        { [schema]: { appCid: target, argv: [1, "%"] } },
        { [schema]: { appCid: target, argv: ["%"], extra: true } },
        { invalid: { appCid: target, argv: ["%"] } },
      ]) {
        const state = await block({ v: 2, names: {}, registrations });
        await expect(
          readSnapshot(store, (await block({ v: 1, state })).toString()),
        ).rejects.toThrow();
      }
    } finally {
      await store.close();
    }
  });
  it("preserves complete Bundle type checking for Artifact records and original content targets", async () => {
    const store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("missing")) },
    });
    try {
      const value = {
        value: "bafyreid3qonq3i2rjekgz7mtarpu4zbfmgg4uhtcjtpijdgrrhdke5opzq",
        timestamp: new Date().toISOString(),
      };
      const root = await jsonBundle(store, artifactType, value);
      expect(await typedJson(store, root, artifactType)).toEqual(value);
      await expect(
        typedJson(store, root, { contentType: "application/json" }),
      ).rejects.toThrow("exact Bundle type");
    } finally {
      await store.close();
    }
  });
});

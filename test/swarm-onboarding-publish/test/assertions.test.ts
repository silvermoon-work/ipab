import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "vitest";
import { encodeSchema } from "@ipab/bundle/data";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { content, manifest, name, type } from "../src/fixtures.mjs";

const root = `bafybei${"a".repeat(52)}`;
const encoded = await encodeBundleCar(
  memoryTree(
    new Map([
      [".bundle.yaml", Buffer.from(JSON.stringify(manifest) + "\n")],
      [".bundle-type.yaml", Buffer.from(JSON.stringify(type) + "\n")],
      ["note.json", Buffer.from(content)],
    ]),
  ),
);
const payload = encoded.cid.toString();
await encoded.close();
const url = "https://variables.test:8787/v1/scope/config";
const result = (...values: unknown[]) => ({
  exitCode: 0,
  stdout: values.map((value) => JSON.stringify(value)).join("\n") + "\n",
  stderr: "",
});
const build = async () => ({
  cid: payload,
  schemaCid: (await encodeSchema(type)).cid.toString(),
  kind: "content-bundle",
  output: "/home/lab/note.car",
});
const publish = { cid: payload, contentCid: payload };
const status = { root };

describe("trusted case assertions", { tags: ["release-e2e"] }, () => {
  test("requires fixture-origin registration and a validated local build", async () => {
    const { configured, created, registered, built } =
      await import("../src/assertions.mjs");
    const pivot = { key: "swarm.pivot", value: true, source: "user" };
    const interval = { key: "swarm.syncInterval", value: 1 };
    expect(() => {
      configured(result(pivot, interval));
    }).not.toThrow();
    expect(() => {
      configured(result(pivot, { ...interval, value: 0 }));
    }).toThrow();
    expect(() => {
      created(result({ configUrl: url }));
    }).not.toThrow();
    expect(() => {
      created(
        result({ configUrl: "https://unrelated.invalid/v1/scope/config" }),
      );
    }).toThrow();
    expect(() => {
      registered(result({ configUrl: url, alias: "work", savedCurrent: url }));
    }).not.toThrow();
    expect(() => {
      registered(result({ configUrl: url, alias: "wrong", savedCurrent: url }));
    }).toThrow();
    const local = await build();
    await expect(built(result(local))).resolves.toBeUndefined();
    await expect(
      built(result({ ...local, output: "/home/lab/wrong.car" })),
    ).rejects.toThrow();
    await expect(built(result({ ...local, cid: root }))).rejects.toThrow();
  });

  test("requires v7 UnixFS state and its exact root schema", async () => {
    const { v7Root } = await import("../src/assertions.mjs");
    const { swarmRootSchema, swarmRootType } =
      await import("@ipab/bundle/swarm-state");
    const get = {
      cid: root,
      targetCid: root,
      directory: "/home/lab/initial-root",
    };
    const inspect = {
      kind: "content-bundle",
      schemaCid: swarmRootSchema.cid.toString(),
      type: swarmRootType,
    };
    const state = {
      v: 7,
      configUrl: url,
      templatePath: "ipab/templates",
      registryPath: "ipab/registry",
      skillPath: "ipab/skills",
    };
    const envelope = { get, inspect, state };
    expect(() => {
      v7Root(result(get, envelope));
    }).not.toThrow();
    for (const bad of [
      { ...envelope, state: { ...state, v: 6 } },
      { ...envelope, state: { ...state, names: {} } },
      { ...envelope, inspect: { ...inspect, schemaCid: payload } },
      { ...envelope, get: { ...get, cid: "not-a-cid" } },
    ])
      expect(() => {
        v7Root(result(bad.get, bad));
      }).toThrow();
  });

  test("rejects failed commands, noise and mismatched publication CID", async () => {
    const assertions = await import("../src/assertions.mjs");
    const envelope = { build: await build(), publish, status };
    await expect(
      assertions.published({
        ...result(publish, envelope),
        stderr:
          "Requesting Pivot-signed HEAD write receipt\nReceived HEAD write receipt from Pivot\n",
      }),
    ).resolves.toBeUndefined();
    await expect(
      assertions.published(result(publish, envelope)),
    ).rejects.toThrow();
    await expect(
      assertions.published({ ...result(publish, envelope), exitCode: 1 }),
    ).rejects.toThrow();
    await expect(
      assertions.published({
        ...result(publish, envelope),
        stdout: "not JSON",
      }),
    ).rejects.toThrow();
    await expect(
      assertions.published(
        result(publish, {
          ...envelope,
          publish: { ...publish, contentCid: root },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      assertions.published(
        result(publish, {
          ...envelope,
          build: { ...envelope.build, schemaCid: root },
        }),
      ),
    ).rejects.toThrow();
  });

  test("cryptographically verifies the copied ordinary-member Request", async () => {
    const { requested, approved } = await import("../src/assertions.mjs");
    const keys = generateKeyPairSync("ed25519");
    const owner = generateKeyPairSync("ed25519").publicKey.export({
      format: "jwk",
    }).x!;
    const body = {
      v: 2,
      requestedAt: "2026-12-02T00:00:00.000Z",
      configUrl: url,
      owner,
      member: keys.publicKey.export({ format: "jwk" }).x!,
      role: "ordinary",
    };
    const request = {
      ...body,
      signature: sign(
        null,
        Buffer.from(JSON.stringify(["IPAB-REQUEST/2", body])),
        keys.privateKey,
      ).toString("base64url"),
    };
    const requestResult = {
      file: "/home/lab/request.json",
      member: body.member,
      ownerFingerprint: "trusted-channel-fingerprint",
    };
    expect(() => {
      requested(result(requestResult, request));
    }).not.toThrow();
    expect(() => {
      requested(result(requestResult, { ...request, member: owner }));
    }).toThrow();
    expect(() => {
      requested(result(requestResult, { ...request, role: "pivot" }));
    }).toThrow();
    expect(() => {
      requested(
        result(requestResult, {
          ...request,
          requestedAt: "2026-12-03T00:00:00.000Z",
        }),
      );
    }).toThrow();
    const approval = { configUrl: url };
    const envelope = { approval, creation: approval, request };
    expect(() => {
      approved(result(approval, envelope));
    }).not.toThrow();
    expect(() => {
      approved(
        result(approval, {
          ...envelope,
          creation: { configUrl: url + "wrong" },
        }),
      );
    }).toThrow();
  });

  test("rejects stale remote HEAD, wrong path, content CID and schema metadata", async () => {
    const { searched } = await import("../src/assertions.mjs");
    const built = await build();
    const match = {
      swarm: url,
      alias: "work",
      name,
      reference: `ipab://${encodeURIComponent(url)}/${name}`,
      targetCid: payload,
      kind: "bundle",
      bundle: {
        title: manifest.title,
        description: manifest.description,
        schemaCid: built.schemaCid,
      },
    };
    const swarm = {
      configUrl: url,
      headCid: root,
      root,
      total: 1,
      offset: 0,
      hasMore: false,
      nextOffset: null,
      indexedAt: "2026-12-02T00:00:00Z",
    };
    const envelope = {
      build: built,
      publish,
      status,
      creation: { configUrl: url },
      search: { matches: [match], swarms: [swarm] },
    };
    await expect(searched(result(envelope))).resolves.toBeUndefined();
    for (const bad of [
      { matches: [], swarms: [swarm] },
      { matches: [{ ...match, name: "wrong/path" }], swarms: [swarm] },
      { matches: [{ ...match, targetCid: root }], swarms: [swarm] },
      {
        matches: [{ ...match, bundle: { ...match.bundle, schemaCid: root } }],
        swarms: [swarm],
      },
      { matches: [match], swarms: [{ ...swarm, headCid: payload }] },
    ])
      await expect(
        searched(result({ ...envelope, search: bad })),
      ).rejects.toThrow();
  });

  test("rejects changed UTF-8 bytes, exported type, path and rebuilt root", async () => {
    const { downloaded } = await import("../src/assertions.mjs");
    const built = await build();
    const get = {
      cid: payload,
      targetCid: payload,
      directory: "/home/lab/received",
    };
    const files = {
      ".bundle-type.yaml": JSON.stringify(type) + "\n",
      ".bundle.yaml": JSON.stringify(manifest) + "\n",
      "note.json": content,
    };
    const envelope = {
      build: built,
      publish,
      status,
      get,
      inspect: { schemaCid: built.schemaCid, type, manifest },
      rebuilt: built,
      files,
    };
    await expect(downloaded(result(get, envelope))).resolves.toBeUndefined();
    for (const bad of [
      { ...envelope, files: { ...files, "note.json": content.trimEnd() } },
      {
        ...envelope,
        inspect: { ...envelope.inspect, type: { contentType: "text/plain" } },
      },
      { ...envelope, rebuilt: { ...built, cid: root } },
      { ...envelope, get: { ...get, directory: "/home/lab/wrong" } },
    ])
      await expect(downloaded(result(bad.get, bad))).rejects.toThrow();
  });

  test("rejects inactive owner Receipt RPC and a falsely privileged member", async () => {
    const { pivotReady, memberReady, indexReady, contentCreated } =
      await import("../src/assertions.mjs");
    const swarm = {
      alias: "work",
      role: "pivot",
      running: true,
      receiptRpc: { active: true, protocol: "/x/ipab-pivot/1.0.0" },
      sync: { lastSuccessAt: "2026-12-02T00:00:00Z", headCid: root },
      connections: { peers: [{ peerId: "peer" }] },
    };
    expect(() => {
      pivotReady(result({ v: 1, swarms: [swarm] }));
    }).not.toThrow();
    expect(() => {
      indexReady(
        result({ status: { v: 1, swarms: [swarm] }, publish: { status } }),
      );
    }).not.toThrow();
    expect(() => {
      indexReady(
        result({
          status: { v: 1, swarms: [swarm] },
          publish: { status: { root: payload } },
        }),
      );
    }).toThrow();
    expect(() => {
      pivotReady(
        result({
          v: 1,
          swarms: [
            { ...swarm, receiptRpc: { ...swarm.receiptRpc, active: false } },
          ],
        }),
      );
    }).toThrow();
    expect(() => {
      memberReady(result({ v: 1, swarms: [swarm] }));
    }).toThrow();
    expect(() => {
      memberReady(
        result({
          v: 1,
          swarms: [
            {
              ...swarm,
              role: "member",
              receiptRpc: { ...swarm.receiptRpc, active: false },
            },
          ],
        }),
      );
    }).not.toThrow();
    expect(() => {
      contentCreated({ exitCode: 0, stdout: "content-created\n", stderr: "" });
    }).not.toThrow();
    expect(() => {
      contentCreated({
        exitCode: 0,
        stdout: "content-created\nnoise",
        stderr: "",
      });
    }).toThrow();
  });
});

import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, test } from "vitest";
import { encodeSchema } from "@ipab/bundle/data";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import type { AssertionContext, CommandResult } from "@ipab/testlab";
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
const ownerKey = "E-5qUiQrzoTg3LZEFIXX06f7ifk4jwDMEduA2iRFJGQ";
const result = (...values: unknown[]): CommandResult => ({
  exitCode: 0,
  stdout: values.map((value) => JSON.stringify(value)).join("\n") + "\n",
  stderr: "",
});
const ctx = (steps: Record<string, CommandResult> = {}): AssertionContext => ({
  step: { id: "test", client: "owner", run: "", expected: "", assert: [] },
  steps,
});
const build = async () => ({
  cid: payload,
  schemaCid: (await encodeSchema(type)).cid.toString(),
  kind: "content-bundle",
  output: "/home/lab/note.car",
});
const publish = { cid: payload, contentCid: payload };
const status = { root };
const creation = { configUrl: url };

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
      created(result(creation));
    }).not.toThrow();
    expect(() => {
      created(
        result({ configUrl: "https://unrelated.invalid/v1/scope/config" }),
      );
    }).toThrow();
    const createSteps = ctx({ create: result(creation) });
    expect(() => {
      registered(
        result({ configUrl: url, alias: "work", savedCurrent: url }),
        createSteps,
      );
    }).not.toThrow();
    expect(() => {
      registered(
        result({ configUrl: url, alias: "wrong", savedCurrent: url }),
        createSteps,
      );
    }).toThrow();
    expect(() => {
      registered(
        result({ configUrl: url, alias: "work", savedCurrent: url }),
        ctx(),
      );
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
      manifest: { entry: "entry.json" },
    };
    const state = {
      v: 7,
      configUrl: url,
      templatePath: "ipab/templates",
      registryPath: "ipab/registry",
      skillPath: "ipab/skills",
    };
    const createSteps = ctx({ create: result(creation) });
    expect(() => {
      v7Root(result(get, inspect, state), createSteps);
    }).not.toThrow();
    for (const [g, i, s] of [
      [get, inspect, { ...state, v: 6 }],
      [get, inspect, { ...state, names: {} }],
      [get, { ...inspect, schemaCid: payload }, state],
      [get, { ...inspect, manifest: { entry: "other.json" } }, state],
      [{ ...get, cid: "not-a-cid" }, inspect, state],
    ])
      expect(() => {
        v7Root(result(g, i, s), createSteps);
      }).toThrow();
  });

  test("rejects failed commands, noise and mismatched publication CID", async () => {
    const assertions = await import("../src/assertions.mjs");
    const built = await build();
    const buildSteps = ctx({ "build-content": result(built) });
    await expect(
      assertions.published(
        {
          ...result(publish),
          stderr:
            "Requesting Pivot-signed HEAD write receipt\nReceived HEAD write receipt from Pivot\n",
        },
        buildSteps,
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertions.published(result(publish), buildSteps),
    ).rejects.toThrow();
    await expect(
      assertions.published({ ...result(publish), exitCode: 1 }, buildSteps),
    ).rejects.toThrow();
    await expect(
      assertions.published(
        { ...result(publish), stdout: "not JSON" },
        buildSteps,
      ),
    ).rejects.toThrow();
    await expect(
      assertions.published(
        { ...result(publish), stdout: '{"unterminated": "str\\"}' },
        buildSteps,
      ),
    ).rejects.toThrow();
    await expect(
      assertions.published(
        result({ ...publish, contentCid: root }),
        buildSteps,
      ),
    ).rejects.toThrow();
    await expect(
      assertions.published(
        result(publish),
        ctx({ "build-content": result({ ...built, schemaCid: root }) }),
      ),
    ).rejects.toThrow();

    expect(() => {
      assertions.publishedHead(result(status), buildSteps);
    }).not.toThrow();
    expect(() => {
      assertions.publishedHead(result({ root: payload }), buildSteps);
    }).toThrow();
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
    const requestStepOutput: CommandResult = {
      exitCode: 0,
      stdout: `${JSON.stringify(requestResult)}\n${JSON.stringify(request, null, 2)}\n`,
      stderr: "",
    };
    // Verify both compact and pretty-printed request JSON
    expect(() => {
      requested(requestStepOutput);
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
    expect(() => {
      approved(
        result(approval),
        ctx({ create: result(creation), request: requestStepOutput }),
      );
    }).not.toThrow();
    expect(() => {
      approved(
        result(approval),
        ctx({
          create: result({ configUrl: url + "wrong" }),
          request: requestStepOutput,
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
    const searchSteps = ctx({
      create: result(creation),
      "build-content": result(built),
      "published-status": result(status),
    });
    await expect(
      searched(result({ matches: [match], swarms: [swarm] }), searchSteps),
    ).resolves.toBeUndefined();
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
      await expect(searched(result(bad), searchSteps)).rejects.toThrow();
  });

  test("verifies downloaded directory and rebuilt Content Bundle CID", async () => {
    const { downloaded, verifiedBundle } =
      await import("../src/assertions.mjs");
    const built = await build();
    const buildSteps = ctx({ "build-content": result(built) });
    const get = {
      cid: payload,
      targetCid: payload,
      directory: "/home/lab/received",
    };
    expect(() => {
      downloaded(result(get), buildSteps);
    }).not.toThrow();
    for (const bad of [
      { ...get, cid: root },
      { ...get, targetCid: root },
      { ...get, directory: "/home/lab/wrong" },
    ])
      expect(() => {
        downloaded(result(bad), buildSteps);
      }).toThrow();

    const inspect = { schemaCid: built.schemaCid, type, manifest };
    await expect(
      verifiedBundle(result(inspect, built), buildSteps),
    ).resolves.toBeUndefined();
    for (const [i, r] of [
      [{ ...inspect, type: { contentType: "text/plain" } }, built],
      [{ ...inspect, manifest: { ...manifest, title: "wrong" } }, built],
      [inspect, { ...built, cid: root }],
    ])
      await expect(verifiedBundle(result(i, r), buildSteps)).rejects.toThrow();
  });

  test("rejects stale daemon observations, inactive pivot and falsely privileged member", async () => {
    const { pivotReady, memberReady, indexReady, contentCreated } =
      await import("../src/assertions.mjs");
    const ownerStatus = {
      configUrl: url,
      owner: ownerKey,
      root,
      networking: {
        daemon: {
          status: "current",
          updatedAt: "2026-12-02T00:00:00Z",
          verifiedAt: "2026-12-02T00:00:00Z",
          error: null,
        },
        connections: {
          freshness: "current",
          error: null,
          peers: [],
        },
        pivots: [
          {
            publicKey: ownerKey,
            pivot: true,
            localStatus: "self",
            selected: false,
            connection: { status: "self" },
          },
        ],
      },
    };
    const memberStatus = {
      configUrl: url,
      owner: ownerKey,
      root,
      networking: {
        daemon: {
          status: "current",
          updatedAt: "2026-12-02T00:00:00Z",
          verifiedAt: "2026-12-02T00:00:00Z",
          error: null,
        },
        connections: {
          freshness: "current",
          error: null,
          peers: [{ peerId: "peer" }],
        },
        pivots: [
          {
            publicKey: ownerKey,
            pivot: true,
            localStatus: "selected",
            selected: true,
            probe: { result: "success" },
            connection: { status: "direct" },
          },
        ],
      },
    };
    expect(() => {
      pivotReady(result(ownerStatus));
    }).not.toThrow();
    expect(() => {
      pivotReady(result(memberStatus));
    }).toThrow();
    expect(() => {
      pivotReady(
        result({
          ...ownerStatus,
          networking: {
            ...ownerStatus.networking,
            daemon: { ...ownerStatus.networking.daemon, status: "stale" },
          },
        }),
      );
    }).toThrow();
    expect(() => {
      memberReady(result(memberStatus));
    }).not.toThrow();
    expect(() => {
      memberReady(result(ownerStatus));
    }).toThrow();
    expect(() => {
      memberReady(
        result({
          ...memberStatus,
          networking: {
            ...memberStatus.networking,
            connections: { ...memberStatus.networking.connections, peers: [] },
          },
        }),
      );
    }).toThrow();

    const ownerSearch = {
      matches: [{ name }],
      swarms: [
        {
          configUrl: url,
          headCid: root,
          root,
          total: 1,
          indexedAt: "2026-12-02T00:00:00Z",
        },
      ],
    };
    expect(() => {
      indexReady(
        result(ownerSearch),
        ctx({ "published-status": result(status) }),
      );
    }).not.toThrow();
    expect(() => {
      indexReady(
        result(ownerSearch),
        ctx({ "published-status": result({ root: payload }) }),
      );
    }).toThrow();

    expect(() => {
      contentCreated({
        exitCode: 0,
        stdout: ".bundle-type.yaml\n.bundle.yaml\nnote.json\n",
        stderr: "",
      });
    }).not.toThrow();
    expect(() => {
      contentCreated({
        exitCode: 0,
        stdout: ".bundle.yaml\nnote.json\n",
        stderr: "",
      });
    }).toThrow();
  });
});

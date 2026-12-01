import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { IpfsStore } from "@ipab/ipfs-store";
import { CarBlockIterator } from "@ipld/car/iterator";
import {
  generateKeyPair,
  importPrivateKeyPkcs8,
  signEd25519,
} from "@ipab/bundle/pointer/crypto";
import {
  issueScopeCertificate,
  uniqueId,
  uniqueResourceId,
} from "@ipab/bundle/pointer/scope";
import {
  canonicalSwarmUrl,
  formalName,
  parseNameReference,
  writeSnapshot,
  readSnapshot,
  jsonBundle,
  typedJson,
  artifactType,
  frozenPublicationClosure,
  verifiedRequest,
  membershipRequestSummary,
  inspectLocalMembership,
} from "../src/swarm.js";
import {
  encryptionIdentity,
  sealApproval,
  openApproval,
  type EnvelopeBinding,
} from "../src/swarm-envelope.js";
import { peerId, validateAddress } from "../src/kubo.js";
import { appSchema, appSchemaCid } from "../src/app-definition.js";
import { contentCar } from "../src/content-provider.js";
import {
  legacySwarmStateType,
  previousSwarmStateType,
  swarmStateType,
} from "../src/swarm-meta.js";

describe("onboarding protocol and content", { tags: ["unit"] }, () => {
  it("validates saved membership identity, encryption and signed Request bindings before diagnostic use", async () => {
    const owner = await generateKeyPair();
    const member = await generateKeyPair();
    const node = await generateKeyPair();
    const encryption = encryptionIdentity();
    const configUrl = `https://service.example/v1/${"a".repeat(16)}/${"b".repeat(16)}`;
    const saved = {
      configUrl,
      owner: owner.publicRaw,
      account: member.publicRaw,
      encryption,
    };
    expect(await inspectLocalMembership(saved, member.publicRaw)).toMatchObject(
      {
        configUrl,
        peer: undefined,
      },
    );
    for (const changes of [
      { configUrl: 1 },
      { owner: "invalid" },
      { account: "invalid" },
      { account: owner.publicRaw },
      { configUrl: configUrl.replace("service.example", "SERVICE.example") },
      { encryption: { ...encryption, privateKey: 1 } },
      { encryption: { ...encryption, publicKey: 1 } },
      {
        encryption: {
          ...encryption,
          publicKey: encryptionIdentity().publicKey,
        },
      },
      { secret: { swarmKey: "a".repeat(64) } },
    ]) {
      await expect(
        inspectLocalMembership({ ...saved, ...changes }, member.publicRaw),
      ).rejects.toThrow();
    }
    await expect(inspectLocalMembership(saved, undefined)).rejects.toThrow(
      "HOME identity",
    );
    const body = {
      v: 1 as const,
      id: uniqueId(),
      requestedAt: new Date().toISOString(),
      configUrl,
      scopeId: "a".repeat(16),
      owner: owner.publicRaw,
      name: "Member",
      member: member.publicRaw,
      encryptionKey: encryption.publicKey,
      peerId: peerId(node.publicRaw),
      peerPublicKey: node.publicRaw,
    };
    const request = async (changes: Partial<typeof body> = {}) => {
      const value = { ...body, ...changes };
      const peerSignature = await signEd25519(
        node.privateKey,
        JSON.stringify(["IPAB-REQUEST/1", value]),
      );
      return {
        ...value,
        peerSignature,
        signature: await signEd25519(
          member.privateKey,
          JSON.stringify(["IPAB-REQUEST-MEMBER/1", value, peerSignature]),
        ),
      };
    };
    expect(
      await inspectLocalMembership(
        { ...saved, request: await request() },
        member.publicRaw,
      ),
    ).toMatchObject({ peer: body.peerId });
    for (const changes of [
      { configUrl: configUrl.replace("b".repeat(16), "c".repeat(16)) },
      { owner: member.publicRaw },
      { encryptionKey: encryptionIdentity().publicKey },
    ]) {
      await expect(
        inspectLocalMembership(
          { ...saved, request: await request(changes) },
          member.publicRaw,
        ),
      ).rejects.toThrow("Request binding");
    }
    const self = {
      publicKey: owner.publicRaw,
      encryptionKey: encryption.publicKey,
      peerId: body.peerId,
      profileId: "c".repeat(16),
      requestId: uniqueId(),
      approval: null,
    };
    const config = {
      v: 1,
      scopeId: body.scopeId,
      owner: owner.publicRaw,
      name: "Organization",
      description: "",
      headId: "d".repeat(16),
      epoch: 1,
      bootstrap: [],
      members: [self],
    };
    const approved = {
      ...saved,
      account: owner.publicRaw,
      config,
      secret: { swarmKey: "a".repeat(64) },
    };
    expect(
      await inspectLocalMembership(approved, owner.publicRaw),
    ).toMatchObject({
      peer: body.peerId,
    });
    await expect(
      inspectLocalMembership({ ...saved, config }, member.publicRaw),
    ).resolves.toMatchObject({ peer: undefined });
    await expect(
      inspectLocalMembership(
        { ...saved, config, secret: approved.secret },
        member.publicRaw,
      ),
    ).rejects.toThrow("member binding");
    for (const secret of [null, {}, { swarmKey: 1 }, { swarmKey: "invalid" }]) {
      await expect(
        inspectLocalMembership({ ...approved, secret }, owner.publicRaw),
      ).rejects.toThrow("Swarm key");
    }
    await expect(
      inspectLocalMembership(
        { ...approved, owner: member.publicRaw },
        owner.publicRaw,
      ),
    ).rejects.toThrow("Owner binding");
  });
  it("shows verified approval identity, PeerID and old requestedAt without secrets or terminal injection", async () => {
    const owner = await generateKeyPair(),
      member = await generateKeyPair(),
      node = await generateKeyPair();
    const body = {
      v: 1 as const,
      id: uniqueId(),
      requestedAt: "1995-01-01T00:00:00.000Z",
      configUrl: `https://service.example/v1/${"a".repeat(16)}/${"b".repeat(16)}`,
      scopeId: "a".repeat(16),
      owner: owner.publicRaw,
      name: "Member\nfake prompt",
      member: member.publicRaw,
      encryptionKey: encryptionIdentity().publicKey,
      peerId: peerId(node.publicRaw),
      peerPublicKey: node.publicRaw,
    };
    const peerSignature = await signEd25519(
      node.privateKey,
      JSON.stringify(["IPAB-REQUEST/1", body]),
    );
    const signature = await signEd25519(
      member.privateKey,
      JSON.stringify(["IPAB-REQUEST-MEMBER/1", body, peerSignature]),
    );
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(join(base, "request-summary-"));
    const path = join(directory, "request.json");
    try {
      await writeFile(
        path,
        JSON.stringify({ ...body, peerSignature, signature }),
      );
      const summary = await membershipRequestSummary(
        await verifiedRequest(path),
      );
      expect(summary).toContain(member.publicRaw);
      expect(summary).toContain(body.peerId);
      expect(summary).toContain(body.requestedAt);
      expect(summary).toContain('"Member\\nfake prompt"');
      expect(summary).not.toContain(member.privatePkcs8);
      expect(summary).not.toContain(node.privatePkcs8);
      await writeFile(
        path,
        JSON.stringify({ ...body, name: "Tampered", peerSignature, signature }),
      );
      await expect(verifiedRequest(path)).rejects.toThrow("possession proof");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it.each([legacySwarmStateType, previousSwarmStateType, swarmStateType])(
    "captures weak Artifact payload/history and App source links from every frozen publication for known State type %#",
    async (stateType) => {
      const skillConfiguration =
        stateType === legacySwarmStateType ? {} : { skillPath: "skills" };
      const configUrl =
        stateType === swarmStateType
          ? "https://scope.example/v1/0123456789abcdef/fedcba9876543210"
          : undefined;
      const origin = configUrl === undefined ? {} : { configUrl };
      const version = configUrl === undefined ? 5 : 6;
      const sender = IpfsStore.fromClient({
        block: { get: () => Promise.reject(new Error("missing")) },
      });
      const noteType = {
        contentType: "application/json",
        schema: { type: "object" },
      } as const;
      const bytesByCid = new Map<string, Uint8Array>();
      let oldSourceAvailable = true;
      const receiver = IpfsStore.fromClient({
        block: {
          get: (cid) => {
            const block = bytesByCid.get(cid);
            if (!oldSourceAvailable || !block)
              return Promise.reject(new Error("old source unavailable"));
            return Promise.resolve(block);
          },
        },
      });
      const put = async (value: unknown) => {
        const bytes = dagCbor.encode(value),
          cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
        await sender.put(cid, bytes);
        return cid.toString();
      };
      try {
        const source = await jsonBundle(sender, noteType, { source: true });
        const payload = await jsonBundle(sender, appSchema, {
          name: "App",
          version: "1.0.0",
          entry: "resources/app.cjs",
          source: { cid: source },
        });
        const priorPayload = await jsonBundle(sender, noteType, {
          previous: true,
        });
        const historicPayload = await jsonBundle(sender, noteType, {
          historical: true,
        });
        const first = await jsonBundle(sender, artifactType, {
          value: priorPayload,
          timestamp: new Date().toISOString(),
        });
        const latest = await jsonBundle(sender, artifactType, {
          value: payload,
          previous: first,
          timestamp: new Date().toISOString(),
        });
        const historic = await jsonBundle(sender, artifactType, {
          value: historicPayload,
          timestamp: new Date().toISOString(),
        });
        const oldRoot = await put({
          v: 1,
          state: CID.parse(
            await writeSnapshot(sender, {
              v: 2,
              names: { old: CID.parse(historic) },
              stateBundle: {
                cid: "",
                ...origin,
                meta: {
                  templatePath: "templates",
                  registryPath: "registry",
                  ...skillConfiguration,
                },
              },
            }),
          ),
        });
        const root = await put({
          v: 1,
          state: CID.parse(
            await writeSnapshot(sender, {
              v: 2,
              names: { app: CID.parse(latest) },
              stateBundle: {
                cid: "",
                ...origin,
                meta: {
                  templatePath: "templates",
                  registryPath: "registry",
                  ...skillConfiguration,
                },
              },
            }),
          ),
          previous: CID.parse(oldRoot),
        });
        const complete = [
          root,
          latest,
          first,
          historic,
          payload,
          priorPayload,
          historicPayload,
          source,
        ];
        const car = await CarBlockIterator.fromBytes(
          await contentCar(sender, complete),
        );
        for await (const block of car)
          bytesByCid.set(block.cid.toString(), block.bytes);
        const closure = await frozenPublicationClosure(receiver, root);
        expect(closure).toEqual(expect.arrayContaining(complete));
        await contentCar(receiver, closure);
        oldSourceAvailable = false;
        const replay = await CarBlockIterator.fromBytes(
          await contentCar(receiver, closure),
        );
        expect((await replay.getRoots()).map((cid) => cid.toString())).toEqual(
          closure,
        );
        expect(await typedJson(receiver, source, noteType)).toEqual({
          source: true,
        });
        expect(await typedJson(receiver, historicPayload, noteType)).toEqual({
          historical: true,
        });
        const restored = await readSnapshot(receiver, root);
        expect(
          await typedJson(receiver, restored.stateBundle!.cid, stateType),
        ).toEqual({
          v: version,
          ...origin,
          templatePath: "templates",
          registryPath: "registry",
          ...skillConfiguration,
          names: { app: latest },
        });
        const updated = await writeSnapshot(receiver, {
          ...restored,
          names: { ...restored.names, ipab: CID.parse(source) },
        });
        expect(await typedJson(receiver, updated, stateType)).toMatchObject({
          v: version,
          ...origin,
          templatePath: "templates",
          registryPath: "registry",
          ...skillConfiguration,
        });
        const nextRoot = await put({ v: 1, state: CID.parse(updated) });
        await receiver.put(
          CID.parse(nextRoot),
          await sender.block.get(nextRoot),
        );
        const next = await readSnapshot(receiver, nextRoot);
        expect(next.stateBundle!.meta).toEqual(restored.stateBundle!.meta);
        expect(next.stateBundle!.configUrl).toBe(configUrl);
        if (configUrl !== undefined) {
          const other = configUrl.replace(
            "fedcba9876543210",
            "1111111111111111",
          );
          await expect(readSnapshot(receiver, nextRoot, other)).rejects.toThrow(
            "does not match",
          );
          await expect(writeSnapshot(receiver, next, other)).rejects.toThrow(
            "does not match",
          );
        }
        for (const entry of [
          {
            v: 5,
            templatePath: "../outside",
            registryPath: "registry",
            names: {},
          },
          {
            v: 5,
            templatePath: "templates",
            registryPath: "registry",
            names: { bad: "not-a-cid" },
          },
        ]) {
          const invalid = await jsonBundle(receiver, stateType, {
            ...entry,
            v: version,
            ...origin,
            ...skillConfiguration,
          });
          const invalidRoot = await put({ v: 1, state: CID.parse(invalid) });
          await receiver.put(
            CID.parse(invalidRoot),
            await sender.block.get(invalidRoot),
          );
          await expect(readSnapshot(receiver, invalidRoot)).rejects.toThrow();
        }
        await expect(
          writeSnapshot(receiver, {
            ...next,
            registrations: {
              [appSchemaCid.toString()]: {
                appCid: CID.parse(payload),
                argv: ["--cid", "%"],
              },
            },
          }),
        ).rejects.toThrow("legacy registrations");
      } finally {
        await receiver.close();
        await sender.close();
      }
    },
  );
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
  it("encrypts an exact-ID nonexpiring authorization package bound to all identities and resource IDs", async () => {
    const owner = await generateKeyPair(),
      member = await generateKeyPair(),
      encryption = encryptionIdentity();
    const binding: EnvelopeBinding = {
      configUrl: "https://service.example/v1/scope/config",
      scopeId: uniqueResourceId(),
      owner: owner.publicRaw,
      member: member.publicRaw,
      requestId: uniqueId(),
      peerId: peerId(member.publicRaw),
      profileId: uniqueResourceId(),
      headId: uniqueResourceId(),
      epoch: 1,
      encryptionKey: encryption.publicKey,
    };
    const certificate = await issueScopeCertificate(
      {
        v: 1,
        service: "https://service.example",
        scopeId: binding.scopeId,
        subject: member.publicRaw,
        write: [binding.headId, binding.profileId],
      },
      await importPrivateKeyPkcs8(owner.privatePkcs8),
    );
    const secret = { certificate, swarmKey: "ab".repeat(32) };
    const envelope = await sealApproval(binding, secret, {
      publicKey: owner.publicRaw,
      privateKey: owner.privatePkcs8,
    });
    expect(JSON.stringify(envelope)).not.toContain(secret.swarmKey);
    expect(await openApproval(envelope, binding, encryption)).toEqual(secret);
    for (const changes of [
      { requestId: uniqueId() },
      { epoch: 2 },
      { profileId: uniqueResourceId() },
      { headId: uniqueResourceId() },
      { owner: member.publicRaw },
      { member: owner.publicRaw },
      { peerId: "another" },
      { encryptionKey: encryptionIdentity().publicKey },
      { configUrl: "https://other.example" },
      { scopeId: uniqueResourceId() },
    ])
      await expect(
        openApproval(envelope, { ...binding, ...changes }, encryption),
      ).rejects.toThrow("binding");
    await expect(
      openApproval(
        { ...envelope, ciphertext: envelope.ciphertext.slice(1) },
        binding,
        encryption,
      ),
    ).rejects.toThrow("signature");
    await expect(
      openApproval(envelope, binding, {
        ...encryption,
        privateKey: encryptionIdentity().privateKey,
      }),
    ).rejects.toThrow("decrypt");
  });
  it("requires IPv4 TCP LAN/VPN addresses with the exact approved PeerID", () => {
    const peer = peerId(Buffer.alloc(32, 1).toString("base64url"));
    validateAddress(`/ip4/192.168.1.2/tcp/4001/p2p/${peer}`, peer);
    validateAddress(`/ip4/10.20.0.2/tcp/4001/p2p/${peer}`, peer);
    for (const value of [
      `/ip4/999.1.1.1/tcp/4001/p2p/${peer}`,
      `/ip4/10.0.0.2/tcp/65536/p2p/${peer}`,
      "/dns/host/tcp/4001/p2p/a",
      `/ip4/10.0.0.2/tcp/4001/p2p/another`,
    ])
      expect(() => {
        validateAddress(value, peer);
      }).toThrow();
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

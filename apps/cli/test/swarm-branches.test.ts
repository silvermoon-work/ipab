import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, rm, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import * as dagCbor from "@ipld/dag-cbor";
import * as dagPb from "@ipld/dag-pb";
import { CID } from "multiformats/cid";
import { base58btc } from "multiformats/bases/base58";
import { sha256 } from "multiformats/hashes/sha2";
import { ContentError, IpfsStore } from "@ipab/ipfs-store";
import { encodeSchema } from "@ipab/bundle";
import {
  generateKeyPair,
  signEd25519,
  type KeyPair,
} from "@ipab/bundle/pointer/crypto";
import {
  issueScopeCertificate,
  signScopeWriteReceipt,
  uniqueId,
  uniqueResourceId,
  valueCid,
} from "@ipab/bundle/pointer/scope";
import type * as IdentityModule from "../src/identity.js";
import type * as KuboModule from "../src/kubo.js";
import type * as ProviderModule from "../src/content-provider.js";
import type * as PivotServiceModule from "../src/pivot-service.js";
import type * as PivotRpcModule from "../src/pivot-rpc.js";
import type * as SearchServiceModule from "../src/search-service.js";
import type * as ObservationsModule from "../src/swarm-observations.js";
import type { Identity } from "../src/identity.js";
import { peerId as derivePeerId, type KuboNode } from "../src/kubo.js";
import { State } from "../src/state.js";
import { encryptionIdentity } from "../src/swarm-envelope.js";
import { signPivotReceiptRequest } from "../src/pivot-rpc.js";
import { appSchema } from "../src/app-definition.js";
import * as templateSources from "../src/template-source.js";
import * as skillSources from "../src/skill-source.js";
import { skillType } from "../src/skill-definition.js";
import { templateSchema } from "../src/template-definition.js";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { CarBlockIterator } from "@ipld/car/iterator";
import { swarmStateType } from "../src/swarm-meta.js";
import { setUnixfsPath } from "../src/unixfs-tree.js";
import { indexV7UnixfsSwarm } from "../src/search-index.js";
import { HostError } from "../src/errors.js";
import {
  accountProfile,
  approveMembership,
  artifactType,
  createSwarm,
  formatNameReference,
  frozenPublicationClosure,
  grantPivotAuthority,
  handlePivotReceiptRequest,
  inspectLocalMembership,
  inspectSwarmStatus,
  jsonBundle,
  parseNameReference,
  pinNameSubscription,
  publish,
  readSnapshot,
  refreshNamePins,
  removeMember,
  removeSwarmAssociation,
  removeSwarmTemplate,
  requestMembership,
  resolveReference,
  resolveTemplateSelector,
  resumeRemoval,
  searchNames,
  setSwarmAssociation,
  sharedSwarmStatus,
  swarmAssociation,
  swarmDaemon,
  swarmHeader,
  swarmRegistrations,
  swarmSkills,
  swarmTemplates,
  syncPivotPublications,
  syncPivotReplicationAndIndex,
  syncSwarmRegistry,
  syncSwarmTemplates,
  unpublish,
  updateProfile,
  type SwarmContext,
} from "../src/swarm.js";

const mocks = vi.hoisted(() => ({
  identities: new Map<string, Identity>(),
  currentNode: undefined as KuboNode | undefined,
  currentStore: undefined as IpfsStore | undefined,
  pinPublication: vi.fn<typeof PivotServiceModule.pinPublication>(),
  mountPivotServer: vi.fn<typeof PivotRpcModule.mountPivotServer>(),
  queryRemotePivotSearch:
    vi.fn<typeof SearchServiceModule.queryRemotePivotSearch>(),
  readNetworkingSnapshot:
    vi.fn<typeof ObservationsModule.readNetworkingSnapshot>(),
  probePeer: vi.fn<typeof KuboModule.probePeer>(),
  nodeConnections: vi.fn<typeof KuboModule.nodeConnections>(),
  stopNode: vi.fn<typeof KuboModule.stopNode>(),
  pinRm: vi.fn<typeof KuboModule.pinRm>(),
  provideContent: vi.fn<typeof ProviderModule.provideContent>(),
  provideShallowContent: vi.fn<typeof ProviderModule.provideShallowContent>(),
}));

vi.mock("../src/identity.js", async () => ({
  ...(await vi.importActual<typeof IdentityModule>("../src/identity.js")),
  accountIdentity: (env: NodeJS.ProcessEnv) => {
    const id = mocks.identities.get(env.HOME ?? env.USERPROFILE ?? "");
    return id
      ? Promise.resolve(id)
      : Promise.reject(new Error("missing identity"));
  },
  protectedPath: async (path: string) => {
    await lstat(path);
  },
  secureNew: () => Promise.resolve(),
}));

vi.mock("../src/kubo.js", async () => ({
  ...(await vi.importActual<typeof KuboModule>("../src/kubo.js")),
  prepareNode: () => Promise.resolve(mocks.currentNode!),
  startNode: () => Promise.resolve(mocks.currentNode!),
  stopNode: mocks.stopNode,
  nodeConnections: mocks.nodeConnections,
  probePeer: mocks.probePeer,
  kuboSource: () => ({
    block: {
      get: (cid: string) =>
        mocks.currentStore
          ? mocks.currentStore.block.get(cid)
          : Promise.reject(new Error("missing block")),
    },
  }),
  p2pListen: vi.fn(() => Promise.resolve()),
  p2pClose: vi.fn(() => Promise.resolve()),
  pinAdd: vi.fn(() => Promise.resolve()),
  pinRm: mocks.pinRm,
}));

vi.mock("../src/content-provider.js", async () => ({
  ...(await vi.importActual<typeof ProviderModule>(
    "../src/content-provider.js",
  )),
  provideContent: mocks.provideContent,
  provideShallowContent: mocks.provideShallowContent,
}));

vi.mock("../src/pivot-service.js", async () => ({
  ...(await vi.importActual<typeof PivotServiceModule>(
    "../src/pivot-service.js",
  )),
  pinPublication: mocks.pinPublication,
}));

vi.mock("../src/pivot-rpc.js", async () => ({
  ...(await vi.importActual<typeof PivotRpcModule>("../src/pivot-rpc.js")),
  mountPivotServer: mocks.mountPivotServer,
}));

vi.mock("../src/search-service.js", async () => ({
  ...(await vi.importActual<typeof SearchServiceModule>(
    "../src/search-service.js",
  )),
  queryRemotePivotSearch: mocks.queryRemotePivotSearch,
}));

vi.mock("../src/swarm-observations.js", async () => ({
  ...(await vi.importActual<typeof ObservationsModule>(
    "../src/swarm-observations.js",
  )),
  readNetworkingSnapshot: mocks.readNetworkingSnapshot,
}));

interface FakeScopeRecord {
  value: unknown;
  cid: string;
}

class MemoryScopeService {
  readonly base = "https://scope.example";
  private readonly records = new Map<string, FakeScopeRecord>();
  private scopeOwner = "";
  nextWriteStatus: number | undefined;
  nextDeleteStatus: number | undefined;
  nextFreezeStatus: number | undefined;
  readHeaders = new Map<string, Record<string, string>>();

  private key(scopeId: string, varId: string) {
    return `${scopeId}/${varId}`;
  }

  async put(scopeId: string, varId: string, value: unknown): Promise<string> {
    const cid = await valueCid(value);
    this.records.set(this.key(scopeId, varId), { value, cid });
    return cid;
  }

  get(scopeId: string, varId: string): FakeScopeRecord | undefined {
    return this.records.get(this.key(scopeId, varId));
  }

  delete(scopeId: string, varId: string): void {
    this.records.delete(this.key(scopeId, varId));
  }

  readonly fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const parts = new URL(req.url).pathname.split("/").filter(Boolean);
    if (parts[0] !== "v1")
      return Response.json(
        { error: { code: "not_found", message: "missing" } },
        { status: 404 },
      );
    if (parts[1] === "scopes" && req.method === "POST") {
      const id = uniqueResourceId();
      this.scopeOwner = req.headers.get("x-ipab-subject") ?? "";
      return Response.json({ id, owner: this.scopeOwner }, { status: 201 });
    }
    if (parts.length === 2 && req.method === "GET") {
      return Response.json({ owner: this.scopeOwner });
    }
    if (parts.length === 2 && req.method === "POST") {
      const data = (await req.json()) as { value: unknown };
      const id = uniqueResourceId();
      const cid = await this.put(parts[1]!, id, data.value);
      return Response.json(data.value, {
        status: 201,
        headers: {
          etag: `"${cid}"`,
          location: `/v1/${parts[1]}/${id}`,
        },
      });
    }
    if (parts.length === 3) {
      const [, scopeId, varId] = parts;
      if (req.method === "GET") {
        const rec = this.records.get(this.key(scopeId!, varId!));
        if (!rec)
          return Response.json(
            { error: { code: "not_found", message: "missing" } },
            { status: 404 },
          );
        const extra = this.readHeaders.get(this.key(scopeId!, varId!)) ?? {};
        return Response.json(rec.value, {
          status: 200,
          headers: { etag: `"${rec.cid}"`, ...extra },
        });
      }
      if (req.method === "PUT") {
        if (this.nextWriteStatus !== undefined) {
          const status = this.nextWriteStatus;
          this.nextWriteStatus = undefined;
          return Response.json(
            { error: { code: "conflict", message: "injected" } },
            { status },
          );
        }
        const data = (await req.json()) as { value: unknown };
        const cid = await this.put(scopeId!, varId!, data.value);
        return Response.json(data.value, {
          status: 200,
          headers: { etag: `"${cid}"` },
        });
      }
      if (req.method === "DELETE") {
        if (this.nextDeleteStatus !== undefined) {
          const status = this.nextDeleteStatus;
          this.nextDeleteStatus = undefined;
          return Response.json(
            { error: { code: "gone", message: "injected" } },
            { status },
          );
        }
        this.delete(scopeId!, varId!);
        return new Response(null, { status: 204 });
      }
    }
    if (parts.length === 4 && parts[3] === "freeze" && req.method === "POST") {
      if (this.nextFreezeStatus !== undefined) {
        const status = this.nextFreezeStatus;
        this.nextFreezeStatus = undefined;
        return Response.json(
          { error: { code: "gone", message: "injected" } },
          { status },
        );
      }
      const rec = this.records.get(this.key(parts[1]!, parts[2]!));
      if (!rec)
        return Response.json(
          { error: { code: "not_found", message: "missing" } },
          { status: 404 },
        );
      return Response.json(rec.value, {
        status: 200,
        headers: { etag: `"${rec.cid}"` },
      });
    }
    return Response.json(
      { error: { code: "method_not_allowed", message: "bad" } },
      { status: 405 },
    );
  };
}

function makeNode(peer: string): KuboNode {
  return {
    repo: "",
    peerId: peer,
    addresses: [`/ip4/127.0.0.1/tcp/4001/p2p/${peer}`],
    gateway: "http://127.0.0.1:8080",
    api: "http://127.0.0.1:5001",
    auth: "tok",
  };
}

function makeStore(): IpfsStore {
  const store = IpfsStore.fromClient({
    block: { get: () => Promise.reject(new Error("missing block")) },
  });
  vi.spyOn(store, "registerOwner").mockImplementation(() => {});
  vi.spyOn(store, "registerOwnerAsync").mockResolvedValue(undefined);
  vi.spyOn(store, "retain").mockResolvedValue();
  vi.spyOn(store, "confirmRetained").mockResolvedValue();
  vi.spyOn(store, "retainDirect").mockResolvedValue();
  vi.spyOn(store, "confirmDirectRetained").mockResolvedValue();
  vi.spyOn(store, "recoverOwner").mockResolvedValue(undefined);
  vi.spyOn(store, "reconcile").mockResolvedValue(undefined as never);
  vi.spyOn(store, "withLocalSource").mockReturnValue(store);
  vi.spyOn(store, "close").mockResolvedValue();
  return store;
}

describe(
  "swarm.ts pure validation: inspectLocalMembership, verifyLegacyRequest, and parseNameReference",
  { tags: ["unit"] },
  () => {
    async function legacyRequestFixture() {
      const owner = await generateKeyPair();
      const member = await generateKeyPair();
      const peerKey = await generateKeyPair();
      const scopeId = uniqueResourceId();
      const configUrl = `https://scope.example/v1/${scopeId}/${uniqueResourceId()}`;
      const encryption = encryptionIdentity();
      const body = {
        v: 1 as const,
        id: uniqueId(),
        requestedAt: new Date().toISOString(),
        configUrl,
        scopeId,
        owner: owner.publicRaw,
        name: "alice",
        member: member.publicRaw,
        encryptionKey: encryption.publicKey,
        peerId: derivePeerId(peerKey.publicRaw),
        peerPublicKey: peerKey.publicRaw,
      };
      const peerSignature = await signEd25519(
        peerKey.privateKey,
        JSON.stringify(["IPAB-REQUEST/1", body]),
      );
      const signature = await signEd25519(
        member.privateKey,
        JSON.stringify(["IPAB-REQUEST-MEMBER/1", body, peerSignature]),
      );
      return {
        owner,
        member,
        peerKey,
        scopeId,
        configUrl,
        encryption,
        request: { ...body, peerSignature, signature },
      };
    }

    async function v2RequestFixture(
      owner: KeyPair,
      member: KeyPair,
      configUrl: string,
    ) {
      const body = {
        v: 2 as const,
        requestedAt: new Date().toISOString(),
        configUrl,
        owner: owner.publicRaw,
        member: member.publicRaw,
        role: "ordinary" as const,
      };
      const signature = await signEd25519(
        member.privateKey,
        JSON.stringify(["IPAB-REQUEST/2", body]),
      );
      return { ...body, signature };
    }

    it("covers inspectLocalMembership and verifyLegacyRequest validation branches", async () => {
      const f = await legacyRequestFixture();
      const other = await generateKeyPair();

      // Top-level identity & URL checks
      await expect(
        inspectLocalMembership(null, f.member.publicRaw),
      ).rejects.toThrow();
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
          },
          other.publicRaw,
        ),
      ).rejects.toThrow("inconsistent with HOME identity");
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl.replace(
              "https://scope.example",
              "https://scope.example:443",
            ),
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("configuration URL");

      // Invalid encryption identity
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            encryption: { privateKey: 123, publicKey: "x" },
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("Invalid encryption identity");

      // Legacy v1 request without encryption
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            request: f.request,
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("missing encryption identity");

      // Valid legacy v1 request succeeds
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            encryption: f.encryption,
            request: f.request,
          },
          f.member.publicRaw,
        ),
      ).resolves.toMatchObject({
        configUrl: f.configUrl,
        peer: f.request.peerId,
      });

      // Legacy v1 request field & signature failures (covers verifyLegacyRequest)
      const invalidLegacyRequests: unknown[] = [
        { ...f.request, extra: true },
        { ...f.request, id: "bad!" },
        { ...f.request, member: "bad" },
        { ...f.request, owner: "bad" },
        { ...f.request, name: "a".repeat(257) },
        { ...f.request, encryptionKey: "a".repeat(257) },
        { ...f.request, requestedAt: "not-a-date" },
        { ...f.request, scopeId: uniqueResourceId() },
        { ...f.request, peerPublicKey: "bad" },
        { ...f.request, peerId: "wrong-peer" },
        { ...f.request, peerSignature: 123 },
        { ...f.request, signature: 123 },
        { ...f.request, peerSignature: "A".repeat(86) },
        { ...f.request, signature: "A".repeat(86) },
      ];
      for (const badReq of invalidLegacyRequests) {
        await expect(
          inspectLocalMembership(
            {
              configUrl: f.configUrl,
              owner: f.owner.publicRaw,
              account: f.member.publicRaw,
              encryption: f.encryption,
              request: badReq,
            },
            f.member.publicRaw,
          ),
        ).rejects.toThrow();
      }

      // Valid legacy v1 request with mismatched encryptionKey binding
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            encryption: encryptionIdentity(),
            request: f.request,
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("binding mismatch");

      // Valid v2 request succeeds, and mismatched owner binding fails
      const v2Req = await v2RequestFixture(f.owner, f.member, f.configUrl);
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            request: v2Req,
          },
          f.member.publicRaw,
        ),
      ).resolves.toMatchObject({
        configUrl: f.configUrl,
        peer: derivePeerId(f.member.publicRaw),
      });
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: other.publicRaw,
            account: f.member.publicRaw,
            request: v2Req,
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("binding mismatch");

      // Config + secret binding checks
      const headId = uniqueResourceId();
      const profileId = uniqueResourceId();
      const approvalId = uniqueResourceId();
      const config = {
        v: 3,
        scopeId: f.scopeId,
        owner: f.owner.publicRaw,
        name: "Test Swarm",
        description: "",
        headId,
        epoch: 1,
        bootstrap: [],
        members: [
          {
            publicKey: f.owner.publicRaw,
            peerId: derivePeerId(f.owner.publicRaw),
            profileId: uniqueResourceId(),
            approvalId: null,
            role: "pivot",
          },
          {
            publicKey: f.member.publicRaw,
            peerId: derivePeerId(f.member.publicRaw),
            profileId,
            approvalId,
            role: "ordinary",
          },
        ],
      };
      const certificate = await issueScopeCertificate(
        {
          v: 1,
          service: "https://scope.example",
          scopeId: f.scopeId,
          subject: f.member.publicRaw,
          write: [profileId],
        },
        f.owner.privateKey,
      );
      const secret = { certificate, swarmKey: "a1".repeat(32) };

      // Secret without config
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            secret,
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("no configuration binding");

      // Config with mismatched owner
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: other.publicRaw,
            account: f.member.publicRaw,
            config,
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("Owner binding mismatch");

      // Secret where account is not in config.members
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: {
              ...config,
              members: [
                config.members[0]!,
                {
                  publicKey: other.publicRaw,
                  peerId: derivePeerId(other.publicRaw),
                  profileId: uniqueResourceId(),
                  approvalId: uniqueResourceId(),
                  role: "ordinary",
                },
              ],
            },
            secret,
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("lacks its member binding");

      // Full valid config + secret
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config,
            secret,
          },
          f.member.publicRaw,
        ),
      ).resolves.toMatchObject({
        configUrl: f.configUrl,
        peer: derivePeerId(f.member.publicRaw),
      });
    });

    it("covers parseNameReference and formatNameReference edge cases", () => {
      expect(parseNameReference("bafy123")).toBeUndefined();
      expect(() => parseNameReference("name:foo")).toThrow("unsupported");
      expect(() =>
        parseNameReference("ipab://https://scope.example/a"),
      ).toThrow("Unencoded configuration URL");
      expect(() => parseNameReference("ipab:malformed")).toThrow(
        "Invalid IPAB URI",
      );
      expect(() => parseNameReference("ipab://alias/%ZZ")).toThrow(
        "Malformed percent-encoding",
      );
      expect(() => parseNameReference("ipab://bad$auth/doc")).toThrow(
        "Invalid IPAB URI authority",
      );
      expect(() => parseNameReference("ipab://alias/doc?x=1")).toThrow(
        "Queries and fragments",
      );
      expect(() => parseNameReference("ipab://alias/doc#sec")).toThrow(
        "Queries and fragments",
      );
      expect(() => parseNameReference("ipab://alias/a%2Fb")).toThrow(
        "path separator",
      );
      expect(() => parseNameReference("ipab://alias/a%5Cb")).toThrow(
        "path separator",
      );
      expect(() => parseNameReference("ipab://alias/../escape")).toThrow(
        "safe relative Name",
      );

      expect(parseNameReference("ipab://my-swarm/")).toEqual({
        swarm: "my-swarm",
        name: "",
      });
      expect(parseNameReference("ipab:///docs/readme")).toEqual({
        name: "docs/readme",
      });
      const encodedUrl = encodeURIComponent(
        "https://scope.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb",
      );
      expect(parseNameReference(`ipab://${encodedUrl}/notes/v1`)).toEqual({
        swarm: "https://scope.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb",
        name: "notes/v1",
      });
      expect(formatNameReference("my!swarm", "a(b)*c'd")).toBe(
        "ipab://my%21swarm/a%28b%29%2Ac%27d",
      );
    });

    it("covers parseOrganization, validateMembershipSecret, and verifyMemberCertificate edge cases", async () => {
      const f = await legacyRequestFixture();
      const headId = uniqueResourceId();
      const ownerProfileId = uniqueResourceId();
      const memberProfileId = uniqueResourceId();
      const approvalId = uniqueResourceId();
      const baseV3 = {
        v: 3,
        scopeId: f.scopeId,
        owner: f.owner.publicRaw,
        name: "Swarm",
        description: "",
        headId,
        epoch: 1,
        bootstrap: [],
        members: [
          {
            publicKey: f.owner.publicRaw,
            peerId: derivePeerId(f.owner.publicRaw),
            profileId: ownerProfileId,
            approvalId: null,
            role: "pivot",
          },
          {
            publicKey: f.member.publicRaw,
            peerId: derivePeerId(f.member.publicRaw),
            profileId: memberProfileId,
            approvalId,
            role: "ordinary",
          },
        ],
      };

      // parseOrganization: v3 member with non-string/non-null approvalId and invalid role
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: {
              ...baseV3,
              members: [
                baseV3.members[0]!,
                { ...baseV3.members[1]!, approvalId: 123 },
              ],
            },
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("Invalid or duplicate member");

      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: {
              ...baseV3,
              members: [
                baseV3.members[0]!,
                { ...baseV3.members[1]!, role: "admin" },
              ],
            },
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("Invalid or duplicate member");

      // parseOrganization: missing owner in members
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: {
              ...baseV3,
              members: [baseV3.members[1]!],
            },
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("Owner must remain");

      // parseOrganization: v1 member with valid pivotAuthority boolean vs invalid type
      const baseV1 = {
        v: 1,
        scopeId: f.scopeId,
        owner: f.owner.publicRaw,
        name: "Legacy",
        description: "",
        headId,
        epoch: 1,
        bootstrap: [],
        members: [
          {
            publicKey: f.owner.publicRaw,
            encryptionKey: f.encryption.publicKey,
            peerId: derivePeerId(f.owner.publicRaw),
            profileId: ownerProfileId,
            requestId: uniqueId(),
            approval: null,
            pivotAuthority: true,
          },
          {
            publicKey: f.member.publicRaw,
            encryptionKey: f.encryption.publicKey,
            peerId: f.request.peerId,
            profileId: memberProfileId,
            requestId: f.request.id,
            approval: null,
            pivotAuthority: false,
          },
        ],
      };
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: baseV1,
          },
          f.member.publicRaw,
        ),
      ).resolves.toMatchObject({ configUrl: f.configUrl });

      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: {
              ...baseV1,
              members: [
                { ...baseV1.members[0]!, pivotAuthority: "yes" },
                baseV1.members[1]!,
              ],
            },
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("Invalid or duplicate member");

      // verifyMemberCertificate: certificate granting an unrelated third variable
      const extraVarCert = await issueScopeCertificate(
        {
          v: 1,
          service: "https://scope.example",
          scopeId: f.scopeId,
          subject: f.member.publicRaw,
          write: [memberProfileId, uniqueResourceId()],
        },
        f.owner.privateKey,
      );
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: baseV3,
            secret: { certificate: extraVarCert, swarmKey: "a1".repeat(32) },
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("may grant only this member's profile");

      // validateMembershipSecret: v3 ordinary member granted HEAD + profile -> rejected
      const ordinaryWithHeadCert = await issueScopeCertificate(
        {
          v: 1,
          service: "https://scope.example",
          scopeId: f.scopeId,
          subject: f.member.publicRaw,
          write: [memberProfileId, headId],
        },
        f.owner.privateKey,
      );
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: baseV3,
            secret: {
              certificate: ordinaryWithHeadCert,
              swarmKey: "a1".repeat(32),
            },
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("Ordinary membership package must grant only");

      // validateMembershipSecret: v3 pivot member missing HEAD -> rejected
      const pivotWithoutHeadCert = await issueScopeCertificate(
        {
          v: 1,
          service: "https://scope.example",
          scopeId: f.scopeId,
          subject: f.member.publicRaw,
          write: [memberProfileId],
        },
        f.owner.privateKey,
      );
      await expect(
        inspectLocalMembership(
          {
            configUrl: f.configUrl,
            owner: f.owner.publicRaw,
            account: f.member.publicRaw,
            config: {
              ...baseV3,
              members: [
                baseV3.members[0]!,
                { ...baseV3.members[1]!, role: "pivot" },
              ],
            },
            secret: {
              certificate: pivotWithoutHeadCert,
              swarmKey: "a1".repeat(32),
            },
          },
          f.member.publicRaw,
        ),
      ).rejects.toThrow("Pivot membership package must grant HEAD");
    });
  },
);

describe(
  "swarm.ts mocked workflows: closure, pins, syncPivotPublications, searchV7ViaPivot, receipts, unpublish, templates",
  { tags: ["mock"], timeout: 20_000 },
  () => {
    let workDir: string;
    let store: IpfsStore;
    let state: State;
    let scope: MemoryScopeService;

    beforeEach(async () => {
      vi.clearAllMocks();
      mocks.identities.clear();
      mocks.provideContent.mockResolvedValue();
      mocks.provideShallowContent.mockResolvedValue();
      mocks.pinPublication.mockResolvedValue();
      mocks.mountPivotServer.mockResolvedValue({
        close: vi.fn(() => Promise.resolve()),
      } as never);
      mocks.probePeer.mockResolvedValue(true);
      mocks.nodeConnections.mockResolvedValue([]);
      mocks.stopNode.mockResolvedValue();
      mocks.pinRm.mockResolvedValue();
      mocks.readNetworkingSnapshot.mockResolvedValue({
        status: "unavailable",
        snapshot: null,
        updatedAt: null,
        verifiedAt: null,
        error: null,
      });

      workDir = resolve(".test-work", `swarm-branches-${randomUUID()}`);
      store = makeStore();
      mocks.currentStore = store;
      state = new State(workDir);
      scope = new MemoryScopeService();

      const seedBundle = async (
        title: string,
        entry: string,
        definition: unknown,
        value: string,
        resources: Record<string, string> = {},
      ) => {
        const manifest = {
          title,
          description: "",
          entry,
          type: ".bundle-type.yaml",
        };
        const tree = memoryTree(
          new Map(
            Object.entries({
              ".bundle.yaml": JSON.stringify(manifest),
              ".bundle-type.yaml": JSON.stringify(definition),
              [entry]: value,
              ...resources,
            }).map(([p, text]) => [p, new TextEncoder().encode(text)]),
          ),
        );
        const encoded = await encodeBundleCar(tree);
        try {
          const blocks = new Map<string, Uint8Array>();
          const iterator = await CarBlockIterator.fromIterable(
            streamChunks(encoded.stream),
          );
          for await (const block of iterator)
            blocks.set(block.cid.toString(), block.bytes);
          return { cid: encoded.cid.toString(), tree, manifest, blocks };
        } finally {
          await encoded.close();
        }
      };
      const tmpl = await seedBundle(
        "Branch Template",
        "template.json",
        templateSchema,
        JSON.stringify({
          version: 1,
          root: "project",
          render: { suffix: ".liquid" },
          parameters: {
            name: { type: "string", required: true },
            description: { type: "string", default: "" },
          },
        }),
        { "project/README.md.liquid": "# {{ name }}\n" },
      );
      const skill = await seedBundle(
        "Branch Skill",
        "SKILL.md",
        skillType,
        "---\nname: ipab\ndescription: test\n---\nBody\n",
      );
      vi.spyOn(templateSources, "seedTemplateSource").mockResolvedValue(tmpl);
      vi.spyOn(skillSources, "seedSkillSource").mockResolvedValue(skill);
    });

    afterEach(async () => {
      state.close();
      await store.close();
      await rm(workDir, { recursive: true, force: true });
    });

    async function makeSwarmFixture(options?: {
      alias?: string;
      addPivotMember?: boolean;
      addOrdinaryMember?: boolean;
    }) {
      const ownerKey = await generateKeyPair();
      const home = resolve(workDir, `home-owner`);
      await mkdir(home, { recursive: true });
      const ownerId: Identity = {
        publicKey: ownerKey.publicRaw,
        privateKey: ownerKey.privatePkcs8,
      };
      mocks.identities.set(home, ownerId);
      const node = makeNode(derivePeerId(ownerKey.publicRaw));
      mocks.currentNode = node;
      const context: SwarmContext = {
        store,
        state,
        stateDir: workDir,
        env: { HOME: home },
        fetch: scope.fetcher,
        pointerService: scope.base,
        pointerApiKey: "test-api-key",
        node,
        pivot: true,
        diagnostic: vi.fn(),
      };
      const url = await createSwarm(context, {
        service: scope.base,
        alias: options?.alias ?? "team",
      });
      const [, scopeId, configId] = new URL(url).pathname.split("/").slice(1);
      const config = scope.get(scopeId!, configId!)!.value as {
        v: number;
        scopeId: string;
        owner: string;
        name: string;
        description: string;
        headId: string;
        epoch: number;
        bootstrap: string[];
        members: Array<{
          publicKey: string;
          peerId?: string;
          profileId: string;
          approvalId: string | null;
          role: "ordinary" | "pivot";
        }>;
      };

      const extraMembers: Array<{
        key: KeyPair;
        peerId: string;
        profileId: string;
        role: "ordinary" | "pivot";
      }> = [];

      const addMember = async (
        role: "ordinary" | "pivot",
        isPivotProfile: boolean,
      ) => {
        const key = await generateKeyPair();
        const pid = derivePeerId(key.publicRaw);
        const profileId = uniqueResourceId();
        const approvalId = uniqueResourceId();
        config.members.push({
          publicKey: key.publicRaw,
          profileId,
          approvalId,
          role,
        });
        await scope.put(scopeId!, approvalId, {
          v: 2,
          ciphertext: "a".repeat(84),
        });
        await scope.put(scopeId!, profileId, {
          name: `${role}-node`,
          description: "",
          updatedAt: new Date().toISOString(),
          addresses: [`/ip4/127.0.0.1/tcp/4002/p2p/${pid}`],
          pivot: isPivotProfile,
        });
        await scope.put(scopeId!, configId!, config);
        extraMembers.push({ key, peerId: pid, profileId, role });
      };

      if (options?.addPivotMember) await addMember("pivot", true);
      if (options?.addOrdinaryMember) await addMember("ordinary", false);

      context.requestPivotReceipt = async (pivot, req) => {
        const extra = extraMembers.find(
          (m) => m.key.publicRaw === pivot.member.publicKey,
        );
        if (!extra) throw new Error("unknown pivot");
        const cert = await issueScopeCertificate(
          {
            v: 1,
            service: req.service,
            scopeId: req.scopeId,
            subject: extra.key.publicRaw,
            write: [req.headId, extra.profileId],
          },
          ownerKey.privateKey,
        );
        return signScopeWriteReceipt({
          service: req.service,
          scopeId: req.scopeId,
          variableId: req.headId,
          value: { root: req.root },
          ifCid: req.ifCid,
          idempotencyKey: req.idempotencyKey,
          signer: {
            publicKey: extra.key.publicRaw,
            privateKey: extra.key.privatePkcs8,
            certificate: cert,
          },
        });
      };

      return {
        ownerKey,
        ownerId,
        home,
        node,
        context,
        url,
        scopeId: scopeId!,
        configId: configId!,
        config,
        extraMembers,
      };
    }

    it("walks v7 and legacy dependencies, cycles, non-bundles, app sources, and pinNameSubscription", async () => {
      const f = await makeSwarmFixture();

      // Raw non-dagPb block and non-bundle dagPb block
      const rawBytes = new TextEncoder().encode("raw leaf");
      const rawCid = CID.createV1(0x55, await sha256.digest(rawBytes));
      await store.put(rawCid, rawBytes);

      const nonBundlePb = dagPb.encode({
        Data: new Uint8Array([1, 2]),
        Links: [],
      });
      const nonBundlePbCid = CID.createV1(
        dagPb.code,
        await sha256.digest(nonBundlePb),
      );
      await store.put(nonBundlePbCid, nonBundlePb);

      // Artifact with previous link
      const payload1 = await jsonBundle(
        store,
        { contentType: "application/json" },
        { n: 1 },
      );
      const payload2 = await jsonBundle(
        store,
        { contentType: "application/json" },
        { n: 2 },
      );
      const art1 = await jsonBundle(store, artifactType, {
        value: payload1,
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      const art2 = await jsonBundle(store, artifactType, {
        value: payload2,
        timestamp: "2026-01-02T00:00:00.000Z",
        previous: art1,
      });

      // App bundle with valid source.cid
      const appWithSource = await jsonBundle(store, appSchema, {
        name: "demo",
        version: "1.0.0",
        entry: "index.html",
        source: { cid: payload1 },
      });

      // Nested swarm state bundle
      const nestedState = await jsonBundle(store, swarmStateType, {
        v: 6,
        configUrl: f.url,
        templatePath: "templates",
        registryPath: "registry",
        skillPath: "skills",
        names: { inner: payload2 },
      });

      // Start from the real v7 root created by createSwarm and attach all test entries
      const initialHead = scope.get(f.scopeId, f.config.headId)!.value as {
        root: string;
      };
      let rootCid = CID.parse(initialHead.root);
      rootCid = (await setUnixfsPath(store, rootCid, "raw", rawCid)).newRootCid;
      rootCid = (await setUnixfsPath(store, rootCid, "pb", nonBundlePbCid))
        .newRootCid;
      rootCid = (await setUnixfsPath(store, rootCid, "art", CID.parse(art2)))
        .newRootCid;
      rootCid = (
        await setUnixfsPath(store, rootCid, "app", CID.parse(appWithSource))
      ).newRootCid;
      rootCid = (
        await setUnixfsPath(store, rootCid, "nested", CID.parse(nestedState))
      ).newRootCid;

      const closure = await frozenPublicationClosure(store, rootCid.toString());
      expect(closure).toEqual(
        expect.arrayContaining([
          rootCid.toString(),
          rawCid.toString(),
          nonBundlePbCid.toString(),
          art2,
          art1,
          payload1,
          payload2,
          appWithSource,
          nestedState,
        ]),
      );

      // Legacy publication with previous link
      const pubBytes = dagCbor.encode({
        v: 1,
        state: CID.parse(nestedState),
      });
      const pubCid = CID.createV1(dagCbor.code, await sha256.digest(pubBytes));
      await store.put(pubCid, pubBytes);
      const pub2Bytes = dagCbor.encode({
        v: 1,
        state: CID.parse(nestedState),
        previous: pubCid,
      });
      const pub2Cid = CID.createV1(
        dagCbor.code,
        await sha256.digest(pub2Bytes),
      );
      await store.put(pub2Cid, pub2Bytes);
      const legacyClosure = await frozenPublicationClosure(
        store,
        pub2Cid.toString(),
      );
      expect(legacyClosure).toEqual(
        expect.arrayContaining([
          pub2Cid.toString(),
          pubCid.toString(),
          payload2,
        ]),
      );

      // pinNameSubscription on raw CID (walks currentDependencies for v7 root/artifact/app/state)
      await pinNameSubscription(f.context, initialHead.root);
      await pinNameSubscription(f.context, art2);
      await pinNameSubscription(f.context, appWithSource);
      await pinNameSubscription(f.context, nestedState);
    });

    it("covers refreshNamePins missing, current-skip, updated, and failing pin branches", async () => {
      const f = await makeSwarmFixture({ addPivotMember: true });
      const doc1 = await jsonBundle(
        store,
        { contentType: "application/json" },
        { text: "v1" },
      );
      const doc2 = await jsonBundle(
        store,
        { contentType: "application/json" },
        { text: "v2" },
      );
      const target1 = await publish(f.context, doc1, {
        swarm: f.url,
        name: "docs/a",
      });
      await pinNameSubscription(f.context, `ipab://team/docs/a`);
      await pinNameSubscription(f.context, `ipab://team/`);

      // Refresh when already current -> skips cleanly
      const head1 = scope.get(f.scopeId, f.config.headId)!.value as {
        root: string;
      };
      const snap1 = await readSnapshotForTest(store, head1.root, f.url);
      await refreshNamePins(f.context, f.url, {
        snapshot: snap1,
        stateCid: head1.root,
      });

      // Publish new version -> refresh updates both docs/a and root subscription
      const target2 = await publish(f.context, doc2, {
        swarm: f.url,
        name: "docs/a",
        expect: target1,
      });
      const head2 = scope.get(f.scopeId, f.config.headId)!.value as {
        root: string;
      };
      const snap2 = await readSnapshotForTest(store, head2.root, f.url);
      await refreshNamePins(f.context, f.url, {
        snapshot: snap2,
        stateCid: head2.root,
      });

      // Missing name -> marks pin failed and logs diagnostic
      await unpublish(f.context, {
        swarm: f.url,
        name: "docs/a",
        expect: target2,
      });
      const head3 = scope.get(f.scopeId, f.config.headId)!.value as {
        root: string;
      };
      const snap3 = await readSnapshotForTest(store, head3.root, f.url);
      await refreshNamePins(f.context, f.url, {
        snapshot: snap3,
        stateCid: head3.root,
      });
      expect(f.context.diagnostic).toHaveBeenCalledWith(
        expect.stringContaining("is missing"),
      );

      // Corrupt retain so refreshNamePins hits failure path and throws PIN_STALE
      vi.spyOn(store, "retain").mockRejectedValueOnce(
        new Error("pin disk full"),
      );
      await expect(
        refreshNamePins(f.context, f.url, {
          snapshot: snap1,
          stateCid: head1.root,
        }),
      ).rejects.toThrow("Name subscription refresh failed");
    });

    it("covers syncPivotPublications early returns, missing node, v7 root, and legacy publication", async () => {
      const f = await makeSwarmFixture();
      const signal = new AbortController().signal;

      // pivot: false -> returns immediately
      await syncPivotPublications(
        { ...f.context, pivot: false },
        f.url,
        signal,
      );
      expect(mocks.pinPublication).not.toHaveBeenCalled();

      // Missing node -> throws
      const withoutNode: SwarmContext = { ...f.context };
      delete withoutNode.node;
      await expect(
        syncPivotPublications(withoutNode, f.url, signal),
      ).rejects.toThrow("active managed node");

      // Owner with pivot: true and v7 dagPb HEAD -> calls pinPublication with [head.root]
      await syncPivotPublications(f.context, f.url, signal);
      expect(mocks.pinPublication).toHaveBeenCalledTimes(1);

      // Legacy dagCbor HEAD -> calls frozenPublicationClosure + pinPublication
      const legacyState = await jsonBundle(store, swarmStateType, {
        v: 6,
        configUrl: f.url,
        templatePath: "templates",
        registryPath: "registry",
        skillPath: "skills",
        names: {},
      });
      const pubBytes = dagCbor.encode({ v: 1, state: CID.parse(legacyState) });
      const pubCid = CID.createV1(dagCbor.code, await sha256.digest(pubBytes));
      await store.put(pubCid, pubBytes);
      await scope.put(f.scopeId, f.config.headId, { root: pubCid.toString() });
      await syncPivotPublications(f.context, f.url, signal);
      expect(mocks.pinPublication).toHaveBeenCalledTimes(2);
    });

    it("covers searchV7ViaPivot self-Pivot shortcut, remote failover, observation fallback, and errors", async () => {
      const f = await makeSwarmFixture({
        addPivotMember: true,
        addOrdinaryMember: true,
      });
      const doc = await jsonBundle(
        store,
        { contentType: "application/json" },
        { hello: "world" },
      );
      await publish(f.context, doc, { swarm: f.url, name: "notes/hello" });
      const head = scope.get(f.scopeId, f.config.headId)!.value as {
        root: string;
      };

      // 1. Self-Pivot shortcut when local index is ready
      const swarmsArg = [{ cid: f.url, alias: "team" }];
      await indexV7UnixfsSwarm(state, store, f.url, head.root);
      const localRes = await searchNames(f.context, "hello", swarmsArg, {
        prefix: "notes",
      });
      expect(localRes.matches.map((e) => e.name)).toContain("notes/hello");

      // 2. context.pivot === undefined with self profile pivot:true still takes local shortcut
      const selfProfileId = f.config.members[0]!.profileId;
      await scope.put(f.scopeId, selfProfileId, {
        name: "owner",
        description: "",
        updatedAt: new Date().toISOString(),
        addresses: f.node.addresses,
        pivot: true,
      });
      const withoutPivot: SwarmContext = { ...f.context };
      delete withoutPivot.pivot;
      const selfRes = await searchNames(withoutPivot, "hello", swarmsArg, {
        prefix: "notes",
      });
      expect(selfRes.matches.map((e) => e.name)).toContain("notes/hello");

      // 3. Remote Pivot search (when self is not pivot) with failover + observation fallback
      const secondPivotKey = await generateKeyPair();
      const secondPivotPeer = derivePeerId(secondPivotKey.publicRaw);
      const secondPivotProfileId = uniqueResourceId();
      f.config.members.push({
        publicKey: secondPivotKey.publicRaw,
        profileId: secondPivotProfileId,
        approvalId: uniqueResourceId(),
        role: "pivot",
      });
      await scope.put(f.scopeId, secondPivotProfileId, {
        name: "pivot-2",
        description: "",
        updatedAt: new Date().toISOString(),
        addresses: [`/ip4/127.0.0.1/tcp/4009/p2p/${secondPivotPeer}`],
        pivot: true,
      });
      await scope.put(f.scopeId, f.configId, f.config);
      await swarmHeader(f.context, f.url, true);
      // Now remove secondPivotProfileId from scope -> triggers snapshot.pivots fallback in searchV7ViaPivot!
      scope.delete(f.scopeId, secondPivotProfileId);
      mocks.readNetworkingSnapshot.mockResolvedValueOnce({
        status: "current",
        updatedAt: new Date().toISOString(),
        verifiedAt: new Date().toISOString(),
        error: null,
        snapshot: {
          v: 1,
          observedAt: new Date().toISOString(),
          configUrl: f.url,
          scope: "s",
          epoch: f.config.epoch,
          selfPeerId: f.node.peerId,
          pivots: [
            {
              peerId: secondPivotPeer,
              addresses: [`/ip4/127.0.0.1/tcp/4009/p2p/${secondPivotPeer}`],
              reachable: true,
              rttMs: 5,
            },
          ],
          peers: [],
        } as unknown as ObservationsModule.NetworkingSnapshot,
      });

      const firstPivotPeer = f.extraMembers[0]!.peerId;
      mocks.queryRemotePivotSearch
        .mockRejectedValueOnce(new Error("dial timeout"))
        .mockResolvedValueOnce({
          v: 1,
          query: "hello",
          headCid: head.root,
          indexedAt: new Date().toISOString(),
          total: 1,
          offset: 0,
          limit: 50,
          hasMore: false,
          nextOffset: null,
          matches: [
            {
              path: "notes/hello",
              cid: doc,
              kind: "file",
            },
          ],
        });

      const remoteRes = await searchNames(
        { ...f.context, pivot: false },
        "hello",
        swarmsArg,
        { prefix: "notes" },
      );
      expect(remoteRes.matches).toHaveLength(1);
      expect(mocks.queryRemotePivotSearch).toHaveBeenCalledTimes(2);
      expect(f.context.diagnostic).toHaveBeenCalledWith(
        expect.stringContaining("Pivot search failover"),
      );

      // 4. All Pivots fail + readNetworkingSnapshot throws
      mocks.readNetworkingSnapshot.mockRejectedValueOnce(
        new Error("obs corrupt"),
      );
      mocks.queryRemotePivotSearch.mockRejectedValue(new Error("unreachable"));
      await expect(
        searchNames({ ...f.context, pivot: false }, "hello", swarmsArg, {
          prefix: "notes",
        }),
      ).rejects.toThrow("all 1 Pivot candidate(s) failed");

      // 5. No Pivot peers declared -> throws clear error
      await scope.put(f.scopeId, f.extraMembers[0]!.profileId, {
        name: "not-pivot",
        description: "",
        updatedAt: new Date().toISOString(),
        addresses: [`/ip4/127.0.0.1/tcp/4002/p2p/${firstPivotPeer}`],
        pivot: false,
      });
      await expect(
        searchNames({ ...f.context, pivot: false }, "hello", swarmsArg, {
          prefix: "notes",
        }),
      ).rejects.toThrow("no Pivot peers are declared");
    });

    it("covers handlePivotReceiptRequest validation, profile address fallback, and legacy writer mismatch", async () => {
      const f = await makeSwarmFixture({ addOrdinaryMember: true });
      const member = f.extraMembers[0]!;
      const head = scope.get(f.scopeId, f.config.headId)!;
      const headRoot = (head.value as { root: string }).root;
      const signal = new AbortController().signal;

      const makeReq = async (overrides?: {
        service?: string;
        epoch?: number;
        root?: string;
        addresses?: string[];
        signer?: KeyPair;
      }) =>
        signPivotReceiptRequest(
          {
            service: overrides?.service ?? scope.base,
            scopeId: f.scopeId,
            headId: f.config.headId,
            epoch: overrides?.epoch ?? f.config.epoch,
            root: overrides?.root ?? headRoot,
            ifCid: head.cid,
            idempotencyKey: uniqueId(),
            member: (overrides?.signer ?? member.key).publicRaw,
            addresses: overrides?.addresses ?? [],
          },
          (overrides?.signer ?? member.key).privatePkcs8,
        );

      // Wrong epoch -> rejected
      await expect(
        handlePivotReceiptRequest(
          f.context,
          f.url,
          await makeReq({ epoch: 99 }),
          signal,
        ),
      ).rejects.toThrow("does not match current Swarm configuration or epoch");

      // Non-member requester -> rejected
      const outsider = await generateKeyPair();
      await expect(
        handlePivotReceiptRequest(
          f.context,
          f.url,
          await makeReq({ signer: outsider }),
          signal,
        ),
      ).rejects.toThrow("not an approved Swarm member");

      // Missing node -> rejected
      const withoutNode2: SwarmContext = { ...f.context };
      delete withoutNode2.node;
      await expect(
        handlePivotReceiptRequest(withoutNode2, f.url, await makeReq(), signal),
      ).rejects.toThrow("active Kubo node");

      // Valid v7 request with empty addresses -> falls back to profile addresses, probes peer, signs receipt!
      const receipt = await handlePivotReceiptRequest(
        f.context,
        f.url,
        await makeReq({ addresses: [] }),
        signal,
      );
      expect(receipt.subject).toBe(f.ownerKey.publicRaw);
      expect(mocks.probePeer).toHaveBeenCalled();

      // Legacy publication with mismatched writer -> rejected
      const legacyState = await jsonBundle(store, swarmStateType, {
        v: 6,
        configUrl: f.url,
        templatePath: "templates",
        registryPath: "registry",
        skillPath: "skills",
        names: {},
      });
      const badPubBytes = dagCbor.encode({
        v: 1,
        state: CID.parse(legacyState),
        writer: f.ownerKey.publicRaw,
      });
      const badPubCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(badPubBytes),
      );
      await store.put(badPubCid, badPubBytes);
      await expect(
        handlePivotReceiptRequest(
          f.context,
          f.url,
          await makeReq({ root: badPubCid.toString() }),
          signal,
        ),
      ).rejects.toThrow("Publication writer does not match");
    });

    it("covers unpublish errors, CAS 412 retry, non-412 failure, and resolveTemplateSelector", async () => {
      const f = await makeSwarmFixture({ addPivotMember: true });

      // unpublish without swarm
      await expect(
        unpublish(f.context, { name: "a", expect: "bafy123" }),
      ).rejects.toThrow("requires a selected Swarm");

      const doc = await jsonBundle(
        store,
        { contentType: "application/json" },
        { k: "v" },
      );
      const publishedTarget = await publish(f.context, doc, {
        swarm: f.url,
        name: "docs/x",
      });

      // Missing name
      await expect(
        unpublish(f.context, {
          swarm: f.url,
          name: "docs/missing",
          expect: publishedTarget,
        }),
      ).rejects.toThrow("is missing; nothing was removed");

      // Wrong expect -> EDIT_CONFLICT
      const otherDoc = await jsonBundle(
        store,
        { contentType: "application/json" },
        { k: "other" },
      );
      await expect(
        unpublish(f.context, {
          swarm: f.url,
          name: "docs/x",
          expect: otherDoc,
        }),
      ).rejects.toThrow("Edit conflict");

      // Non-412 write failure -> HEAD_UNCONFIRMED
      scope.nextWriteStatus = 500;
      await expect(
        unpublish(f.context, {
          swarm: f.url,
          name: "docs/x",
          expect: publishedTarget,
        }),
      ).rejects.toThrow("Unpublish unconfirmed");

      // 412 CAS retry succeeds on next attempt
      scope.nextWriteStatus = 412;
      const removed = await unpublish(f.context, {
        swarm: f.url,
        name: "docs/x",
        expect: publishedTarget,
      });
      expect(removed).toEqual({ name: "docs/x", targetCid: publishedTarget });

      // resolveTemplateSelector: missing template after refresh throws, then present template resolves
      await expect(
        resolveTemplateSelector(f.context, "note", f.url),
      ).rejects.toThrow("was not found after refreshing HEAD");

      await publish(f.context, doc, {
        swarm: f.url,
        name: "ipab/templates/note",
      });
      await expect(
        resolveTemplateSelector(f.context, "note", f.url),
      ).resolves.toBe(doc);
    });

    it("covers grantPivotAuthority validation, CAS retry, retireVariable, and syncPivotReplicationAndIndex", async () => {
      const f = await makeSwarmFixture({ addOrdinaryMember: true });
      const member = f.extraMembers[0]!;
      const outsider = await generateKeyPair();

      await expect(
        grantPivotAuthority(f.context, f.url, "bad-key"),
      ).rejects.toThrow("Invalid member public key");
      await expect(
        grantPivotAuthority(f.context, f.url, f.ownerKey.publicRaw),
      ).rejects.toThrow("Owner already holds full Scope authority");
      await expect(
        grantPivotAuthority(f.context, f.url, outsider.publicRaw),
      ).rejects.toThrow("Unknown member public key");

      // Valid grant with 412 retry + retireVariable on previous approvalId
      scope.nextWriteStatus = 412;
      const granted = await grantPivotAuthority(
        f.context,
        f.url,
        member.key.publicRaw,
      );
      expect(granted.member).toBe(member.key.publicRaw);

      // Epoch desync -> throws
      const currentCfg = scope.get(f.scopeId, f.configId)!.value as {
        epoch: number;
      };
      await scope.put(f.scopeId, f.configId, {
        ...currentCfg,
        epoch: currentCfg.epoch + 1,
      });
      await expect(
        grantPivotAuthority(f.context, f.url, member.key.publicRaw),
      ).rejects.toThrow("not synchronized");

      // Restore epoch and exercise syncPivotReplicationAndIndex
      await scope.put(f.scopeId, f.configId, currentCfg);
      const header = await swarmHeader(f.context, f.url, true);
      const signal = new AbortController().signal;
      await syncPivotReplicationAndIndex(
        { ...f.context, pivot: false },
        f.url,
        header,
        signal,
      );
      await syncPivotReplicationAndIndex(f.context, f.url, header);
      await syncPivotReplicationAndIndex(f.context, f.url, header, signal);
    });

    it("covers swarmSkills error branches, resolveReference local-first, and requestPivotWriteReceipt rejections", async () => {
      const f = await makeSwarmFixture({ addPivotMember: true });
      const doc = await jsonBundle(
        store,
        { contentType: "application/json" },
        { x: 1 },
      );

      // Missing requested skill -> throws after refreshing HEAD
      await expect(
        swarmSkills(f.context, f.url, ["nonexistent-skill"], "skill-owner"),
      ).rejects.toThrow("not found under");

      // Non-skill bundle under ipab/skills -> throws
      const badSkillTarget = await publish(f.context, doc, {
        swarm: f.url,
        name: "ipab/skills/not-a-skill",
      });
      await expect(
        swarmSkills(f.context, f.url, [], "skill-owner"),
      ).rejects.toThrow("not an exact Skill type Bundle");
      await unpublish(f.context, {
        swarm: f.url,
        name: "ipab/skills/not-a-skill",
        expect: badSkillTarget,
      });

      // Nested skill path -> rejected by swarmSkills
      const nestedTarget = await publish(f.context, doc, {
        swarm: f.url,
        name: "ipab/skills/sub/deep",
      });
      await expect(
        swarmSkills(f.context, f.url, [], "skill-owner"),
      ).rejects.toThrow();
      await unpublish(f.context, {
        swarm: f.url,
        name: "ipab/skills/sub/deep",
        expect: nestedTarget,
      });

      // resolveReference local-first: root (""), named entry, and missing entry
      const publishedTarget = await publish(f.context, doc, {
        swarm: f.url,
        name: "docs/item",
      });
      const rootRef = await resolveReference(
        f.context,
        "ipab://team/",
        undefined,
        (c) => c,
        false,
        "local-first",
      );
      expect(rootRef.cid).toBeTruthy();
      const itemRef = await resolveReference(
        f.context,
        "ipab://team/docs/item",
        undefined,
        (c) => c,
        false,
        "local-first",
      );
      expect(itemRef.targetCid).toBe(publishedTarget);
      await expect(
        resolveReference(
          f.context,
          "ipab://team/docs/missing",
          undefined,
          (c) => c,
          false,
          "local-first",
        ),
      ).rejects.toThrow("was not found after refreshing HEAD");

      // requestPivotWriteReceipt: mismatched receipt rejected
      const badCtx: SwarmContext = {
        ...f.context,
        requestPivotReceipt: async (pivot, req) => {
          const orig = await f.context.requestPivotReceipt!(
            pivot,
            req,
            new AbortController().signal,
          );
          return { ...orig, ifCid: "bafywrong" };
        },
      };
      await expect(
        publish(badCtx, doc, { swarm: f.url, name: "docs/bad-receipt" }),
      ).rejects.toThrow("does not match this publication");

      // requestPivotWriteReceipt: no Pivot nodes declared at all
      const selfProfileId = f.config.members[0]!.profileId;
      await scope.put(f.scopeId, selfProfileId, {
        name: "owner",
        description: "",
        updatedAt: new Date().toISOString(),
        addresses: f.node.addresses,
        pivot: false,
      });
      await scope.put(f.scopeId, f.extraMembers[0]!.profileId, {
        name: "peer",
        description: "",
        updatedAt: new Date().toISOString(),
        addresses: [`/ip4/127.0.0.1/tcp/4002/p2p/${f.extraMembers[0]!.peerId}`],
        pivot: false,
      });
      await expect(
        publish(f.context, doc, { swarm: f.url, name: "docs/no-pivot" }),
      ).rejects.toThrow("No Pivot nodes are declared");
    });

    it("covers swarmDaemon status snapshots, pivot server, probe failures, profile pivot toggle, isolated deferral, and cleanup", async () => {
      const f = await makeSwarmFixture({ addPivotMember: true });
      const nodeScopeHash = createHash("sha256")
        .update(`${scope.base}/v1/${f.scopeId}`)
        .digest("hex");
      const nodeDir = join(workDir, "swarm-nodes", nodeScopeHash);
      await mkdir(nodeDir, { recursive: true });
      await writeFile(
        join(nodeDir, "node.json"),
        JSON.stringify({
          scope: nodeScopeHash,
          peerId: f.node.peerId,
          api: 5001,
          gateway: 8080,
          swarm: 4001,
          auth: "A".repeat(43),
          epoch: f.config.epoch,
        }),
      );

      // Register a second uninitialized swarm URL to cover session === undefined in buildStatusSnapshot
      const ghostUrl = `${scope.base}/v1/${uniqueResourceId()}/${uniqueResourceId()}`;
      state.registerSwarm(ghostUrl, "ghost");

      let getSnapshot: (() => unknown) | undefined;
      const ac = new AbortController();
      let syncCalls = 0;

      // Probe fails once (triggers retryAt > 0 and "Pivot dial failed.")
      mocks.probePeer.mockResolvedValueOnce(false);
      mocks.nodeConnections.mockResolvedValue([
        {
          peerId: f.extraMembers[0]!.peerId,
          address: `/ip4/127.0.0.1/tcp/4002/p2p/${f.extraMembers[0]!.peerId}`,
          transport: "direct",
        },
      ]);

      // Use context.pivot === undefined so daemon reads profile.pivot and checks toggle on tick 2
      const daemonCtx: SwarmContext = { ...f.context };
      delete daemonCtx.pivot;
      await swarmDaemon(
        {
          ...daemonCtx,
          syncInterval: 0.05,
          daemonReady: (snapshotFn, setUi) => {
            getSnapshot = snapshotFn;
            setUi?.({ port: 18444, url: "http://127.0.0.1:18444" });
            // Snapshot before first tick completes (session === undefined)
            const initial = snapshotFn?.();
            expect(initial?.swarms).toHaveLength(0);
            return Promise.resolve(() => Promise.resolve());
          },
        },
        ac.signal,
        async (_ctx, url) => {
          syncCalls++;
          if (url === f.url && syncCalls === 1) {
            const snap = getSnapshot?.() as {
              uiUrl: string;
              swarms: Array<{
                url: string;
                role: string;
                pivots: Array<{ retryAt: string | null }>;
                connections: { observedAt: string | null };
              }>;
            };
            expect(snap.uiUrl).toBe("http://127.0.0.1:18444");
            const active = snap.swarms.find((s) => s.url === f.url)!;
            expect(active.role).toBe("pivot");
            expect(active.connections.observedAt).not.toBeNull();
            expect(active.pivots.some((p) => p.retryAt !== null)).toBe(true);
            // Unregister ghostUrl so tick 2 exercises !urls.has(url) cleanup
            state.removeSwarm(ghostUrl);
            // Flip owner profile pivot to false so tick 2 hits (profile.pivot ?? false) !== session.pivot
            await scope.put(f.scopeId, f.config.members[0]!.profileId, {
              name: "owner",
              description: "",
              updatedAt: new Date().toISOString(),
              addresses: f.node.addresses,
              pivot: false,
            });
            return {
              headCid: null,
              stateCid: null,
              skills: { status: "ok" as const, count: 1, error: null },
              templates: { status: "ok" as const, count: 1, error: null },
              registry: { status: "ok" as const, count: 0, error: null },
            };
          }
          ac.abort();
          return undefined;
        },
      ).catch((cause: unknown) => {
        if (!ac.signal.aborted) throw cause;
      });
      expect(mocks.mountPivotServer).toHaveBeenCalled();

      // Second daemon run: isolated pivot deferral (0 peers, 0 active candidates, missing HEAD block)
      // followed by membership-removed error stopping node
      await scope.put(f.scopeId, f.config.members[0]!.profileId, {
        name: "owner",
        description: "",
        updatedAt: new Date().toISOString(),
        addresses: f.node.addresses,
        pivot: true,
      });
      await scope.put(f.scopeId, f.extraMembers[0]!.profileId, {
        name: "not-pivot",
        description: "",
        updatedAt: new Date().toISOString(),
        addresses: [],
        pivot: false,
      });
      // Second daemon run: epoch rollback on tick 2 triggers stopNode cleanup
      await scope.put(f.scopeId, f.configId, { ...f.config, epoch: 2 });
      mocks.nodeConnections.mockResolvedValue([
        {
          peerId: f.extraMembers[0]!.peerId,
          address: `/ip4/127.0.0.1/tcp/4002/p2p/${f.extraMembers[0]!.peerId}`,
          transport: "direct",
        },
      ]);
      const ac2 = new AbortController();
      mocks.stopNode.mockImplementationOnce(() => {
        ac2.abort();
        return Promise.resolve();
      });
      await swarmDaemon(
        {
          ...f.context,
          syncInterval: 0.05,
        },
        ac2.signal,
        async () => {
          await scope.put(f.scopeId, f.configId, { ...f.config, epoch: 1 });
        },
      ).catch((cause: unknown) => {
        if (!ac2.signal.aborted) throw cause;
      });
      expect(mocks.stopNode).toHaveBeenCalled();

      // Third daemon run: isolated pivot deferral (0 peers, 0 active candidates, missing HEAD block)
      mocks.nodeConnections.mockResolvedValue([]);
      await scope.put(f.scopeId, f.configId, { ...f.config, epoch: 2 });
      const missingCid = CID.createV1(
        dagPb.code,
        await sha256.digest(new TextEncoder().encode("missing-isolated")),
      ).toString();
      await scope.put(f.scopeId, f.config.headId, { root: missingCid });
      const ac3 = new AbortController();
      let sync3Called = false;
      const timer3 = setTimeout(() => {
        ac3.abort();
      }, 300);
      try {
        await swarmDaemon(
          {
            ...f.context,
            syncInterval: 60,
          },
          ac3.signal,
          () => {
            sync3Called = true;
            ac3.abort();
            return Promise.resolve();
          },
        ).catch((cause: unknown) => {
          if (!ac3.signal.aborted) throw cause;
        });
      } finally {
        clearTimeout(timer3);
      }
      expect(sync3Called).toBe(false);
    });

    it("covers cachedHeader, localHeader, !hasMeta cache refreshes, and sharedSwarmStatus pins", async () => {
      const f = await makeSwarmFixture({ addPivotMember: true });
      const head = scope.get(f.scopeId, f.config.headId)!;
      const headRoot = (head.value as { root: string }).root;

      // Write node.json so checkCachedNode passes for localHeader
      const nodeScopeHash = createHash("sha256")
        .update(`${scope.base}/v1/${f.scopeId}`)
        .digest("hex");
      const nodeDir = join(workDir, "swarm-nodes", nodeScopeHash);
      await mkdir(nodeDir, { recursive: true });
      await writeFile(
        join(nodeDir, "node.json"),
        JSON.stringify({
          scope: nodeScopeHash,
          peerId: f.node.peerId,
          api: 5001,
          gateway: 8080,
          swarm: 4001,
          auth: "A".repeat(43),
          epoch: f.config.epoch,
        }),
      );

      const saveCache = (
        snapshotObj: Record<string, unknown>,
        opts?: { stateCid?: string; headRoot?: string },
      ) => {
        const snapB64 = Buffer.from(dagCbor.encode(snapshotObj)).toString(
          "base64",
        );
        state.saveSwarmHeader(f.ownerKey.publicRaw, f.url, {
          head: {
            id: f.config.headId,
            cid: head.cid,
            root: opts?.headRoot ?? headRoot,
            value: { root: opts?.headRoot ?? headRoot },
          },
          snapshot: snapB64,
          verifiedAt: Date.now(),
          headId: f.config.headId,
          epoch: f.config.epoch,
          ...(opts?.stateCid !== undefined ? { stateCid: opts.stateCid } : {}),
        });
      };

      // 1. Invalid cached stateBundle keys -> throws
      saveCache({
        v: 2,
        names: {},
        stateBundle: { bad: 1 },
      });
      await expect(swarmHeader(f.context, f.url, false)).rejects.toThrow(
        "Invalid cached State Bundle",
      );

      // 2. Invalid cached unixfsRoot version -> throws
      saveCache({
        v: 2,
        names: {},
        stateBundle: {
          cid: headRoot,
          configUrl: f.url,
          meta: {
            templatePath: "ipab/templates",
            registryPath: "ipab/registry",
            skillPath: "ipab/skills",
          },
          unixfsRoot: { version: 99, entryFile: "a", typeFile: "b" },
        },
      });
      await expect(swarmHeader(f.context, f.url, false)).rejects.toThrow(
        "Invalid cached v7 UnixFS root metadata",
      );

      // 3. Valid cached v5 stateBundle (configUrl === undefined) and v6 (configUrl !== undefined)
      saveCache(
        {
          v: 2,
          names: {},
          stateBundle: {
            cid: headRoot,
            meta: {
              templatePath: "ipab/templates",
              registryPath: "ipab/registry",
              skillPath: "ipab/skills",
            },
          },
        },
        { stateCid: headRoot },
      );
      const h5 = await swarmHeader(f.context, f.url, false);
      expect(h5.source).toBe("cache");

      saveCache(
        {
          v: 2,
          names: {},
          stateBundle: {
            cid: headRoot,
            configUrl: f.url,
            meta: {
              templatePath: "ipab/templates",
              registryPath: "ipab/registry",
              skillPath: "ipab/skills",
            },
          },
        },
        { stateCid: headRoot },
      );
      const h6 = await swarmHeader(f.context, f.url, false);
      expect(h6.source).toBe("cache");

      // 4. Cached header without stateCid pointing to missing dagCbor publication -> falls back to network
      const missingPubCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(new TextEncoder().encode("missing-pub")),
      ).toString();
      saveCache({ v: 2, names: {} }, { headRoot: missingPubCid });
      vi.spyOn(store.block, "get").mockRejectedValueOnce(
        new ContentError("missing_block", "missing"),
      );
      const hFallback = await swarmHeader(f.context, f.url, false);
      expect(hFallback.source).toBe("network");

      // 5. Cached header with NO meta (bare names snapshot) -> exercises !hasMeta && source === "cache" refresh
      const saveBareCache = () => {
        saveCache({ v: 2, names: {} }, { stateCid: headRoot });
      };

      saveBareCache();
      const skills = await swarmSkills(f.context, f.url, [], "skill-owner");
      expect(skills.length).toBeGreaterThanOrEqual(1);

      saveBareCache();
      const tmpls = await swarmTemplates(f.context, f.url);
      expect(tmpls.length).toBeGreaterThanOrEqual(1);

      saveBareCache();
      const regs = await swarmRegistrations(f.context, f.url);
      expect(Array.isArray(regs)).toBe(true);

      const doc = await jsonBundle(
        store,
        { contentType: "application/json" },
        { a: 1 },
      );
      await publish(f.context, doc, {
        swarm: f.url,
        name: "ipab/templates/t1",
      });
      saveBareCache();
      await expect(
        resolveTemplateSelector(f.context, "t1", f.url),
      ).resolves.toBe(doc);

      const dummySchemaCid = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();
      saveBareCache();
      await expect(
        swarmAssociation(f.context, f.url, dummySchemaCid, "local-first"),
      ).resolves.toBeUndefined();

      // 6. sharedSwarmStatus with active contentPin refreshes pins; swarmHeader failure marks pin stale
      await pinNameSubscription(f.context, `ipab://team/ipab/templates/t1`);
      const shared = await sharedSwarmStatus(f.context, f.url);
      expect(shared.source).toBe("network");

      // Break HEAD in scope so swarmHeader throws and marks pin stale
      scope.delete(f.scopeId, f.config.headId);
      await expect(swarmHeader(f.context, f.url, true)).rejects.toThrow();
      const stalePin = state
        .contentPins()
        .find((p) => p.swarm === f.url && p.status !== "deleting");
      expect(stalePin?.freshness).toBe("stale");
    });

    it("covers createSwarm resume/validation, requestMembership, updateProfile, accountProfile, and inspectSwarmStatus", async () => {
      const f = await makeSwarmFixture({ addPivotMember: true });
      const credDir = join(workDir, "swarm-credentials");

      // createSwarm validation errors
      await expect(
        createSwarm(f.context, {
          service: scope.base,
          properties: { name: "x".repeat(257), description: "" },
        }),
      ).rejects.toThrow("limit exceeded");
      const withoutService: SwarmContext = { ...f.context };
      delete withoutService.pointerService;
      await expect(
        createSwarm(withoutService, { service: scope.base }),
      ).rejects.toThrow();

      // createSwarm resume: legacy creation with headId and no seed -> throws
      const opLegacyHead = uniqueId();
      await writeFile(
        join(credDir, `creation-${opLegacyHead}.json`),
        JSON.stringify({
          stateVersion: 5,
          owner: f.ownerKey.publicRaw,
          service: scope.base,
          key: "a1".repeat(32),
          name: "Legacy",
          description: "",
          createdAt: new Date().toISOString(),
          headId: uniqueResourceId(),
        }),
      );
      await expect(
        createSwarm(f.context, { service: scope.base, resume: opLegacyHead }),
      ).rejects.toThrow("Legacy creation has an unseeded HEAD");

      // createSwarm resume: stateVersion 5 (no reservation, !scopeId, !configId, no personal)
      const opV5 = uniqueId();
      await writeFile(
        join(credDir, `creation-${opV5}.json`),
        JSON.stringify({
          stateVersion: 5,
          owner: f.ownerKey.publicRaw,
          service: scope.base,
          key: "b2".repeat(32),
          name: "V5Swarm",
          description: "",
          createdAt: new Date().toISOString(),
        }),
      );
      const v5Url = await createSwarm(f.context, {
        service: scope.base,
        resume: opV5,
        alias: "v5-swarm",
      });
      expect(v5Url).toContain(`${scope.base}/v1/`);

      // createSwarm resume: stateVersion 6 (reserves config, writes state with configUrl)
      const opV6 = uniqueId();
      await writeFile(
        join(credDir, `creation-${opV6}.json`),
        JSON.stringify({
          stateVersion: 6,
          owner: f.ownerKey.publicRaw,
          service: scope.base,
          key: "c3".repeat(32),
          name: "V6Swarm",
          description: "",
          createdAt: new Date().toISOString(),
        }),
      );
      const v6Url = await createSwarm(f.context, {
        service: scope.base,
        resume: opV6,
        alias: "v6-swarm",
      });
      expect(v6Url).toContain(`${scope.base}/v1/`);

      // createSwarm resume: v7 missing configReservationCid and mismatched configReservationCid
      const opMissingRes = uniqueId();
      const resScope = uniqueResourceId();
      const resConfig = uniqueResourceId();
      await scope.put(resScope, resConfig, {
        v: 1,
        kind: "ipab-config-reservation",
        owner: f.ownerKey.publicRaw,
        operation: opMissingRes,
      });
      await writeFile(
        join(credDir, `creation-${opMissingRes}.json`),
        JSON.stringify({
          stateVersion: 7,
          owner: f.ownerKey.publicRaw,
          service: scope.base,
          key: "d4".repeat(32),
          name: "MissingRes",
          description: "",
          createdAt: new Date().toISOString(),
          scopeId: resScope,
          configId: resConfig,
        }),
      );
      await expect(
        createSwarm(f.context, { service: scope.base, resume: opMissingRes }),
      ).rejects.toThrow("reservation checkpoint is missing");

      const opBadRes = uniqueId();
      await writeFile(
        join(credDir, `creation-${opBadRes}.json`),
        JSON.stringify({
          stateVersion: 7,
          owner: f.ownerKey.publicRaw,
          service: scope.base,
          key: "e5".repeat(32),
          name: "BadRes",
          description: "",
          createdAt: new Date().toISOString(),
          scopeId: resScope,
          configId: resConfig,
          configReservationCid: "bafywrongreservation",
        }),
      );
      await expect(
        createSwarm(f.context, { service: scope.base, resume: opBadRes }),
      ).rejects.toThrow("reservation was changed");

      // requestMembership edge cases
      await expect(
        requestMembership(f.context, f.url, { name: "bob" } as never),
      ).rejects.toThrow("account-wide name");
      // Owner already has local membership with no request -> throws
      await expect(requestMembership(f.context, f.url, {})).rejects.toThrow(
        "already the Owner",
      );

      // Non-owner requests membership twice (same role reuses, different role updates)
      const joinerKey = await generateKeyPair();
      const joinerHome = resolve(workDir, "home-joiner");
      await mkdir(joinerHome, { recursive: true });
      mocks.identities.set(joinerHome, {
        publicKey: joinerKey.publicRaw,
        privateKey: joinerKey.privatePkcs8,
      });
      const joinerStateDir = resolve(workDir, "state-joiner");
      await mkdir(joinerStateDir, { recursive: true });
      const baseCtx1: SwarmContext = { ...f.context };
      delete baseCtx1.identity;
      const joinerCtx: SwarmContext = {
        ...baseCtx1,
        stateDir: joinerStateDir,
        env: { USERPROFILE: joinerHome },
      };
      const req1 = await requestMembership(joinerCtx, f.url, {
        role: "ordinary",
      });
      const req2 = await requestMembership(joinerCtx, f.url, {
        role: "ordinary",
      });
      expect(req2.request.requestedAt).toBe(req1.request.requestedAt);
      const req3 = await requestMembership(joinerCtx, f.url, {
        role: "pivot",
      });
      expect(req3.request.role).toBe("pivot");

      // accountProfile with USERPROFILE fallback and corrupted profile file
      const profDir = join(joinerHome, ".ipab", "profiles");
      await mkdir(profDir, { recursive: true });
      const profFile = `${createHash("sha256").update(joinerKey.publicRaw).digest("hex")}.json`;
      await writeFile(join(profDir, profFile), JSON.stringify({ bad: true }));
      await expect(accountProfile(joinerCtx)).rejects.toThrow(
        "Invalid protected account profile",
      );

      // updateProfile validation and Owner pivot role toggle
      await expect(
        updateProfile(f.context, f.url, { name: "x" } as never),
      ).rejects.toThrow("personal data");
      await expect(updateProfile(f.context, f.url, {})).rejects.toThrow(
        "requires --address MULTIADDR or --pivot",
      );
      await updateProfile({ ...f.context, pivot: false }, f.url, {
        pivot: false,
        addresses: f.node.addresses,
      });
      await updateProfile(f.context, f.url, { pivot: true });

      // inspectSwarmStatus with unknown writer header
      const headRec = scope.get(f.scopeId, f.config.headId)!;
      const unknownWriter = (await generateKeyPair()).publicRaw;
      const updatePayload = Buffer.from(
        JSON.stringify({
          v: 1,
          scopeId: f.scopeId,
          variableId: f.config.headId,
          cid: headRec.cid,
          subject: unknownWriter,
          updatedAt: new Date().toISOString(),
        }),
      ).toString("base64url");
      scope.readHeaders.set(`${f.scopeId}/${f.config.headId}`, {
        "x-ipab-update": updatePayload,
      });
      const status = await inspectSwarmStatus(f.context, f.url, true);
      expect(status.lastWriter?.name).toBeNull();
      expect(status.lastWriter?.peerId).toBeNull();
    });

    it("covers approveMembership, ownerCheck, fetchConfig v2, removeMember/resumeRemoval v2+410, and approvedMembership/localHeader", async () => {
      const f = await makeSwarmFixture({ addOrdinaryMember: true });
      const credDir = join(workDir, "swarm-credentials");
      const localFile = `${createHash("sha256").update(f.url).digest("hex")}.json`;

      // ownerCheck: incomplete transition blocks approveMembership
      const joinerKey = await generateKeyPair();
      const makeV2Req = async (
        signer: KeyPair,
        role: "ordinary" | "pivot" = "ordinary",
      ) => {
        const body = {
          v: 2 as const,
          requestedAt: new Date().toISOString(),
          configUrl: f.url,
          owner: f.ownerKey.publicRaw,
          member: signer.publicRaw,
          role,
        };
        const signature = await signEd25519(
          signer.privateKey,
          JSON.stringify(["IPAB-REQUEST/2", body]),
        );
        return { ...body, signature };
      };
      const reqJoiner = await makeV2Req(joinerKey, "ordinary");
      await writeFile(
        join(credDir, `transition-${localFile}`),
        JSON.stringify({ completed: false }),
      );
      await expect(approveMembership(f.context, reqJoiner)).rejects.toThrow(
        "Organization switch incomplete",
      );
      await rm(join(credDir, `transition-${localFile}`), { force: true });

      // approveMembership: owner requesting approval of self -> throws
      const selfReq = await makeV2Req(f.ownerKey, "ordinary");
      await expect(approveMembership(f.context, selfReq)).rejects.toThrow(
        "Owner cannot request member approval",
      );

      // approveMembership: approve joiner, then re-approve same request with different pivot flag -> throws
      await approveMembership(f.context, reqJoiner);
      await expect(
        approveMembership(f.context, reqJoiner, { pivot: true }),
      ).rejects.toThrow("different Pivot authority");

      // approveMembership: corrupt journal missing pendingApprovals -> throws
      const joiner2 = await generateKeyPair();
      const reqJoiner2 = await makeV2Req(joiner2, "ordinary");
      const digest2 = createHash("sha256")
        .update(JSON.stringify(reqJoiner2))
        .digest("hex");
      await writeFile(
        join(credDir, `approval-${digest2}.json`),
        JSON.stringify({
          owner: f.ownerKey.publicRaw,
          request: reqJoiner2,
          operation: uniqueId(),
          createdAt: new Date().toISOString(),
          profileId: uniqueResourceId(),
          baseline: "bafybase",
          value: {
            ...f.config,
            v: 3,
            members: [
              ...f.config.members,
              {
                publicKey: joiner2.publicRaw,
                role: "ordinary",
                peerId: derivePeerId(joiner2.publicRaw),
                profileId: uniqueResourceId(),
                approvalId: null,
              },
            ],
          },
          pendingApprovals: {},
        }),
      );
      await expect(approveMembership(f.context, reqJoiner2)).rejects.toThrow(
        "missing its pending approval envelope",
      );
      await rm(join(credDir, `approval-${digest2}.json`), { force: true });

      // fetchConfig v2 + approveMembership v2->v3 migration (with pivotAuthority & memberId retirement)
      const v2PivotKey = await generateKeyPair();
      const v2OrdKey = await generateKeyPair();
      const ownerMemId = uniqueResourceId();
      const pivotMemId = uniqueResourceId();
      const ordMemId = uniqueResourceId();
      const pivotProfId = uniqueResourceId();
      const ordProfId = uniqueResourceId();
      const enc = encryptionIdentity();
      await scope.put(f.scopeId, ownerMemId, {
        publicKey: f.ownerKey.publicRaw,
        encryptionKey: enc.publicKey,
        peerId: f.node.peerId,
        profileId: f.config.members[0]!.profileId,
        requestId: uniqueId(),
        approval: null,
        pivotAuthority: true,
      });
      await scope.put(f.scopeId, pivotMemId, {
        publicKey: v2PivotKey.publicRaw,
        encryptionKey: enc.publicKey,
        peerId: derivePeerId(v2PivotKey.publicRaw),
        profileId: pivotProfId,
        requestId: uniqueId(),
        approval: null,
        pivotAuthority: true,
      });
      await scope.put(f.scopeId, ordMemId, {
        publicKey: v2OrdKey.publicRaw,
        encryptionKey: enc.publicKey,
        peerId: derivePeerId(v2OrdKey.publicRaw),
        profileId: ordProfId,
        requestId: uniqueId(),
        approval: null,
        pivotAuthority: false,
      });
      await scope.put(f.scopeId, pivotProfId, {
        name: "p",
        description: "",
        addresses: [],
        pivot: true,
        updatedAt: new Date().toISOString(),
      });
      await scope.put(f.scopeId, ordProfId, {
        name: "o",
        description: "",
        addresses: [],
        pivot: false,
        updatedAt: new Date().toISOString(),
      });

      // Test fetchConfig v2 error: mismatched member directory publicKey
      await scope.put(f.scopeId, f.configId, {
        v: 2,
        scopeId: f.scopeId,
        owner: f.ownerKey.publicRaw,
        name: "V2",
        description: "",
        headId: f.config.headId,
        epoch: f.config.epoch,
        bootstrap: [],
        members: [{ publicKey: f.ownerKey.publicRaw, memberId: pivotMemId }],
      });
      await expect(swarmHeader(f.context, f.url, true)).rejects.toThrow(
        "does not match its directory identity",
      );

      // Valid v2 directory -> approveMembership migrates v2->v3 and retires memberIds
      await scope.put(f.scopeId, f.configId, {
        v: 2,
        scopeId: f.scopeId,
        owner: f.ownerKey.publicRaw,
        name: "V2",
        description: "",
        headId: f.config.headId,
        epoch: f.config.epoch,
        bootstrap: [],
        members: [
          { publicKey: f.ownerKey.publicRaw, memberId: ownerMemId },
          { publicKey: v2PivotKey.publicRaw, memberId: pivotMemId },
          { publicKey: v2OrdKey.publicRaw, memberId: ordMemId },
        ],
      });
      // Inject 410 on first freeze during retireVariable -> swallowed cleanly
      scope.nextFreezeStatus = 410;
      await approveMembership(f.context, reqJoiner2);

      // Now test removeMember / resumeRemoval on a v2 config with 410 on profile freeze/delete
      await scope.put(f.scopeId, ownerMemId, {
        publicKey: f.ownerKey.publicRaw,
        encryptionKey: enc.publicKey,
        peerId: f.node.peerId,
        profileId: f.config.members[0]!.profileId,
        requestId: uniqueId(),
        approval: null,
        pivotAuthority: true,
      });
      await scope.put(f.scopeId, pivotMemId, {
        publicKey: v2PivotKey.publicRaw,
        encryptionKey: enc.publicKey,
        peerId: derivePeerId(v2PivotKey.publicRaw),
        profileId: pivotProfId,
        requestId: uniqueId(),
        approval: null,
        pivotAuthority: true,
      });
      await scope.put(f.scopeId, ordMemId, {
        publicKey: v2OrdKey.publicRaw,
        encryptionKey: enc.publicKey,
        peerId: derivePeerId(v2OrdKey.publicRaw),
        profileId: ordProfId,
        requestId: uniqueId(),
        approval: null,
        pivotAuthority: false,
      });
      await scope.put(f.scopeId, f.configId, {
        v: 2,
        scopeId: f.scopeId,
        owner: f.ownerKey.publicRaw,
        name: "V2",
        description: "",
        headId: f.config.headId,
        epoch: f.config.epoch,
        bootstrap: [],
        members: [
          { publicKey: f.ownerKey.publicRaw, memberId: ownerMemId },
          { publicKey: v2PivotKey.publicRaw, memberId: pivotMemId },
          { publicKey: v2OrdKey.publicRaw, memberId: ordMemId },
        ],
      });
      // Test approvedMembership as non-owner on v2 config without matching v1 request -> throws
      const ordHome = resolve(workDir, "home-ord");
      const ordStateDir = resolve(workDir, "state-ord");
      await mkdir(join(ordStateDir, "swarm-credentials"), { recursive: true });
      await mkdir(ordHome, { recursive: true });
      mocks.identities.set(ordHome, {
        publicKey: v2OrdKey.publicRaw,
        privateKey: v2OrdKey.privatePkcs8,
      });
      await writeFile(
        join(ordStateDir, "swarm-credentials", localFile),
        JSON.stringify({
          configUrl: f.url,
          owner: f.ownerKey.publicRaw,
          account: v2OrdKey.publicRaw,
          request: await makeV2Req(v2OrdKey, "ordinary"),
        }),
      );
      const baseCtx2: SwarmContext = { ...f.context };
      delete baseCtx2.identity;
      await expect(
        swarmHeader(
          { ...baseCtx2, stateDir: ordStateDir, env: { HOME: ordHome } },
          f.url,
          true,
        ),
      ).rejects.toThrow("does not match the locally saved Request");

      // Execute removeMember on v2OrdKey with 410 on profile delete
      scope.nextDeleteStatus = 410;
      await removeMember(f.context, f.url, v2OrdKey.publicRaw);

      // resumeRemoval: corrupt transition missing pendingApprovals -> throws
      const latestHeadId = (
        scope.get(f.scopeId, f.configId)!.value as { headId: string }
      ).headId;
      const latestRoot = (
        scope.get(f.scopeId, latestHeadId)!.value as { root: string }
      ).root;
      await writeFile(
        join(credDir, `transition-${localFile}`),
        JSON.stringify({
          owner: f.ownerKey.publicRaw,
          url: f.url,
          operation: uniqueId(),
          member: v2PivotKey.publicRaw,
          oldConfig: f.config,
          configCid: "bafycfg",
          oldKey: "a1".repeat(32),
          newKey: "b2".repeat(32),
          finalHead: {
            id: latestHeadId,
            cid: "bafyhead",
            value: {
              root: latestRoot,
            },
          },
          finalCaptured: true,
          finalClosureRoots: [latestRoot],
          newHeadId: uniqueResourceId(),
          nextConfig: {
            ...f.config,
            v: 3,
            epoch: f.config.epoch + 1,
            members: [
              f.config.members[0]!,
              {
                publicKey: v2PivotKey.publicRaw,
                role: "pivot",
                peerId: derivePeerId(v2PivotKey.publicRaw),
                profileId: pivotProfId,
                approvalId: null,
              },
            ],
          },
          pendingApprovals: {},
        }),
      );
      await expect(resumeRemoval(f.context, f.url)).rejects.toThrow(
        "missing its pending approval envelope",
      );
    });

    it("covers legacy syncSwarmTemplates/syncSwarmRegistry, PIVOT_PIN_FAILED rethrows, pinRm on head change, and readSnapshot/dependency edge cases", async () => {
      const f = await makeSwarmFixture({ addPivotMember: true });
      const nonApp = await jsonBundle(
        store,
        { contentType: "application/json" },
        { not: "app" },
      );
      const appBundle = await jsonBundle(store, appSchema, {
        name: "app1",
        version: "1.0.0",
        entry: "index.html",
        source: { cid: nonApp },
      });
      const tmplBundle = await jsonBundle(store, templateSchema, {
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
        },
      });
      const jsonSchemaCid = (
        await encodeSchema({ contentType: "application/json" })
      ).cid.toString();

      // App bundle passed directly to frozenPublicationClosure rejects non-v7-root schema
      await expect(frozenPublicationClosure(store, appBundle)).rejects.toThrow(
        "does not match the exact v7 root schema",
      );
      await pinNameSubscription(f.context, appBundle);

      // Legacy v6 snapshot for syncSwarmTemplates and syncSwarmRegistry (else roots.unshift branch)
      const wrapPub = async (stateCid: string) => {
        const bytes = dagCbor.encode({ v: 1, state: CID.parse(stateCid) });
        const cid = CID.createV1(dagCbor.code, await sha256.digest(bytes));
        await store.put(cid, bytes);
        return cid.toString();
      };
      const legacyStateCid = await jsonBundle(store, swarmStateType, {
        v: 6,
        configUrl: f.url,
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
        names: {
          "ipab/templates/t1": tmplBundle,
          [`ipab/registry/${jsonSchemaCid}`]: appBundle,
        },
      });
      const legacyPubCid = await wrapPub(legacyStateCid);
      const legacySnap = await readSnapshot(store, legacyPubCid, f.url);
      const baseHeader = await swarmHeader(f.context, f.url, true);
      const fakeHeader = {
        ...baseHeader,
        head: {
          ...baseHeader.head,
          root: legacyPubCid,
          value: { root: legacyPubCid },
        },
        snapshot: legacySnap,
        stateCid: legacyStateCid,
      };
      expect(await syncSwarmTemplates(f.context, f.url, fakeHeader)).toBe(1);
      expect(await syncSwarmRegistry(f.context, f.url, fakeHeader)).toBe(1);

      // syncSwarmRegistry with non-App bundle -> throws
      const badRegStateCid = await jsonBundle(store, swarmStateType, {
        v: 6,
        configUrl: f.url,
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
        names: {
          [`ipab/registry/${jsonSchemaCid}`]: nonApp,
        },
      });
      const badRegSnap = await readSnapshot(
        store,
        await wrapPub(badRegStateCid),
        f.url,
      );
      await expect(
        syncSwarmRegistry(f.context, f.url, {
          ...fakeHeader,
          snapshot: badRegSnap,
          stateCid: badRegStateCid,
        }),
      ).rejects.toThrow("must directly reference an App Bundle CID");

      // registryAssociations with non-canonical (base58btc) schema CID segment -> throws
      const nonCanonicalSchemaCid =
        CID.parse(jsonSchemaCid).toString(base58btc);
      const badKeyStateCid = await jsonBundle(store, swarmStateType, {
        v: 6,
        configUrl: f.url,
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
        names: {
          [`ipab/registry/${nonCanonicalSchemaCid}`]: appBundle,
        },
      });
      const badKeySnap = await readSnapshot(
        store,
        await wrapPub(badKeyStateCid),
        f.url,
      );
      await expect(
        syncSwarmRegistry(f.context, f.url, {
          ...fakeHeader,
          snapshot: badKeySnap,
          stateCid: badKeyStateCid,
        }),
      ).rejects.toThrow("exact canonical type CID");

      // removeSwarmTemplate & setSwarmAssociation rethrow PIVOT_PIN_FAILED
      const tmplTarget = await publish(f.context, tmplBundle, {
        swarm: f.url,
        name: "ipab/templates/rm-me",
      });
      const failPinCtx: SwarmContext = {
        ...f.context,
        requestPivotReceipt: () =>
          Promise.reject(
            new HostError("pivot pin failed", 1, "PIVOT_PIN_FAILED"),
          ),
      };
      await expect(
        removeSwarmTemplate(failPinCtx, f.url, "rm-me", tmplTarget),
      ).rejects.toThrow("pivot pin failed");
      await expect(
        setSwarmAssociation(
          failPinCtx,
          f.url,
          { schemaCid: jsonSchemaCid, appCid: appBundle, argv: ["%"] },
          true,
        ),
      ).rejects.toThrow("pivot pin failed");

      // removeSwarmAssociation when missing -> throws
      await expect(
        removeSwarmAssociation(f.context, f.url, jsonSchemaCid),
      ).rejects.toThrow("No association exists");

      // syncPivotReplicationAndIndex: previousHead !== headCid calls pinRm
      const h1 = await swarmHeader(f.context, f.url, true);
      await syncPivotReplicationAndIndex(f.context, f.url, h1);
      await publish(f.context, nonApp, { swarm: f.url, name: "docs/new-head" });
      const h2 = await swarmHeader(f.context, f.url, true);
      await syncPivotReplicationAndIndex(f.context, f.url, h2);
      expect(mocks.pinRm).toHaveBeenCalled();

      // readSnapshot error branches: invalid v1 root keys, non-string target CID, invalid v7 root schema
      const badV1Bytes = dagCbor.encode({ v: 1, names: {}, extra: 1 });
      const badV1Cid = CID.createV1(
        dagCbor.code,
        await sha256.digest(badV1Bytes),
      );
      await store.put(badV1Cid, badV1Bytes);
      const pubBadV1Bytes = dagCbor.encode({ v: 1, state: badV1Cid });
      const pubBadV1Cid = CID.createV1(
        dagCbor.code,
        await sha256.digest(pubBadV1Bytes),
      );
      await store.put(pubBadV1Cid, pubBadV1Bytes);
      await expect(
        readSnapshot(store, pubBadV1Cid.toString(), f.url),
      ).rejects.toThrow();

      const badTargetState = await jsonBundle(store, swarmStateType, {
        v: 6,
        configUrl: f.url,
        templatePath: "ipab/templates",
        registryPath: "ipab/registry",
        skillPath: "ipab/skills",
        names: { "docs/a": "not-a-cid" },
      });
      await expect(
        readSnapshot(store, badTargetState, f.url),
      ).rejects.toThrow();

      // non-dagCbor / non-root dagPb bundle -> readV7Root rejects invalid schema
      await expect(readSnapshot(store, nonApp, f.url)).rejects.toThrow();
    });
  },
);

async function readSnapshotForTest(
  store: IpfsStore,
  root: string,
  url: string,
) {
  const { readSnapshot } = await import("../src/swarm.js");
  return readSnapshot(store, root, url);
}

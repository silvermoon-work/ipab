import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { generateKeyPair } from "@ipab/bundle/pointer/crypto";
import {
  issueScopeCertificate,
  uniqueId,
  uniqueResourceId,
} from "@ipab/bundle/pointer/scope";
import {
  ed25519PrivateToX25519,
  ed25519PublicToX25519,
  encryptionIdentity,
  openApproval,
  openApprovalV2,
  sealApproval,
  sealApprovalV2,
  validateEncryptionIdentity,
  verifyApprovalEnvelope,
  type ApprovalContext,
  type EnvelopeBinding,
} from "../src/swarm-envelope.js";

async function envelopeFixture() {
  const owner = await generateKeyPair(),
    subject = await generateKeyPair(),
    encryption = encryptionIdentity();
  const binding: EnvelopeBinding = {
    configUrl: `https://scope.example/v1/${uniqueResourceId()}/${uniqueResourceId()}`,
    scopeId: uniqueResourceId(),
    owner: owner.publicRaw,
    member: subject.publicRaw,
    requestId: uniqueId(),
    peerId: "peer",
    profileId: uniqueResourceId(),
    headId: uniqueResourceId(),
    epoch: 1,
    encryptionKey: encryption.publicKey,
  };
  const certificate = await issueScopeCertificate(
    {
      v: 1,
      service: "https://scope.example",
      scopeId: binding.scopeId,
      subject: subject.publicRaw,
      write: [binding.headId, binding.profileId],
    },
    owner.privateKey,
  );
  const secret = { certificate, swarmKey: "a1".repeat(32) };
  const identity = {
    publicKey: owner.publicRaw,
    privateKey: owner.privatePkcs8,
  };
  return {
    owner,
    binding,
    encryption,
    secret,
    identity,
    envelope: await sealApproval(binding, secret, identity),
  };
}
describe("approval envelope failure boundaries", { tags: ["unit"] }, () => {
  it("rejects malformed envelopes and bindings before any decryption", async () => {
    const f = await envelopeFixture();
    const missingTag = Object.fromEntries(
      Object.entries(f.envelope).filter(([key]) => key !== "tag"),
    );
    const missingHead = Object.fromEntries(
      Object.entries(f.binding).filter(([key]) => key !== "headId"),
    );
    for (const invalid of [
      null,
      [],
      missingTag,
      { ...f.envelope, extra: true },
      { ...f.envelope, binding: null },
      { ...f.envelope, binding: missingHead },
      { ...f.envelope, binding: { ...f.binding, member: 123 } },
      { ...f.envelope, binding: { ...f.binding, epoch: "1" } },
      { ...f.envelope, binding: { ...f.binding, epoch: 0 } },
      { ...f.envelope, binding: { ...f.binding, epoch: 1.5 } },
      { ...f.envelope, ciphertext: null },
      { ...f.envelope, ephemeral: "bad!" },
      { ...f.envelope, salt: "a" },
      { ...f.envelope, iv: "a" },
      { ...f.envelope, tag: "a" },
      { ...f.envelope, signature: "a" },
      { ...f.envelope, ciphertext: "a".repeat(8193) },
    ])
      await expect(
        openApproval(invalid, f.binding, f.encryption),
      ).rejects.toThrow();
  });
  it("rejects a valid signature for a different recipient or changed request/resource binding", async () => {
    const f = await envelopeFixture();
    await expect(
      openApproval(f.envelope, f.binding, {
        ...f.encryption,
        publicKey: encryptionIdentity().publicKey,
      }),
    ).rejects.toThrow("binding");
    for (const change of [
      { configUrl: "https://different.example" },
      { headId: uniqueResourceId() },
      { profileId: uniqueResourceId() },
      { scopeId: uniqueResourceId() },
      { member: f.owner.publicRaw },
      { requestId: uniqueId() },
      { epoch: 2 },
    ]) {
      await expect(
        openApproval(f.envelope, { ...f.binding, ...change }, f.encryption),
      ).rejects.toThrow("binding");
    }
    await expect(
      openApproval(
        { ...f.envelope, signature: "A".repeat(86) },
        f.binding,
        f.encryption,
      ),
    ).rejects.toThrow("signature");
  });
  it("never treats Ed25519 signing keys as X25519 encryption keys", async () => {
    const f = await envelopeFixture(),
      wrong = generateKeyPairSync("ed25519");
    const publicKey = wrong.publicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url");
    const privateKey = wrong.privateKey
      .export({ type: "pkcs8", format: "der" })
      .toString("base64url");
    await expect(
      sealApproval(
        { ...f.binding, encryptionKey: publicKey },
        f.secret,
        f.identity,
      ),
    ).rejects.toThrow("X25519");
    await expect(
      openApproval(f.envelope, f.binding, { ...f.encryption, privateKey }),
    ).rejects.toThrow("decrypt");
  });
  it("rejects authenticated encrypted plaintext that contains an invalid key or certificate", async () => {
    const f = await envelopeFixture();
    const badKey = await sealApproval(
      f.binding,
      { ...f.secret, swarmKey: "not-a-key" },
      f.identity,
    );
    await expect(openApproval(badKey, f.binding, f.encryption)).rejects.toThrow(
      "decrypt",
    );
    const badCertificate = {
      ...f.secret.certificate,
      body: { ...f.secret.certificate.body, write: ["*"] },
    };
    const badGrant = await sealApproval(
      f.binding,
      { ...f.secret, certificate: badCertificate },
      f.identity,
    );
    await expect(
      openApproval(badGrant, f.binding, f.encryption),
    ).rejects.toThrow("decrypt");
  });

  it("validates X25519 encryption identities and verifies v1 approval envelopes", async () => {
    const f = await envelopeFixture();
    expect(() => {
      validateEncryptionIdentity(f.encryption);
    }).not.toThrow();
    expect(() => {
      validateEncryptionIdentity({
        ...f.encryption,
        publicKey: encryptionIdentity().publicKey,
      });
    }).toThrow("inconsistent");
    const ed = generateKeyPairSync("ed25519");
    expect(() => {
      validateEncryptionIdentity({
        publicKey: ed.publicKey
          .export({ type: "spki", format: "der" })
          .toString("base64url"),
        privateKey: ed.privateKey
          .export({ type: "pkcs8", format: "der" })
          .toString("base64url"),
      });
    }).toThrow("inconsistent");

    const expected = {
      configUrl: f.binding.configUrl,
      scopeId: f.binding.scopeId,
      owner: f.binding.owner,
      member: f.binding.member,
      peerId: f.binding.peerId,
      profileId: f.binding.profileId,
      headId: f.binding.headId,
      epoch: f.binding.epoch,
    };
    await expect(verifyApprovalEnvelope(f.envelope, expected)).resolves.toEqual(
      f.envelope,
    );
    for (const change of [
      { configUrl: "https://other.example" },
      { scopeId: uniqueResourceId() },
      { owner: (await generateKeyPair()).publicRaw },
      { member: f.owner.publicRaw },
      { peerId: "other-peer" },
      { profileId: uniqueResourceId() },
      { headId: uniqueResourceId() },
      { epoch: 2 },
    ]) {
      await expect(
        verifyApprovalEnvelope(f.envelope, { ...expected, ...change }),
      ).rejects.toThrow("binding");
    }
    await expect(
      verifyApprovalEnvelope(
        { ...f.envelope, signature: "A".repeat(86) },
        expected,
      ),
    ).rejects.toThrow("signature");
  });
});

describe(
  "approval v2 envelope with dual-ECDH sender authentication and implicit binding",
  { tags: ["unit"] },
  () => {
    async function v2Fixture(role: "ordinary" | "pivot" = "ordinary") {
      const owner = await generateKeyPair();
      const member = await generateKeyPair();
      const scopeId = uniqueResourceId();
      const context: ApprovalContext = {
        configUrl: `https://scope.example/v1/${scopeId}/${uniqueResourceId()}`,
        owner: owner.publicRaw,
        member: member.publicRaw,
        role,
        profileId: uniqueResourceId(),
        headId: uniqueResourceId(),
        epoch: 1,
      };
      const certificate = await issueScopeCertificate(
        {
          v: 1,
          service: "https://scope.example",
          scopeId,
          subject: member.publicRaw,
          write:
            role === "pivot"
              ? [context.headId, context.profileId]
              : [context.profileId],
        },
        owner.privateKey,
      );
      const secret = { certificate, swarmKey: "b2".repeat(32) };
      const ownerIdentity = {
        publicKey: owner.publicRaw,
        privateKey: owner.privatePkcs8,
      };
      const memberIdentity = {
        publicKey: member.publicRaw,
        privateKey: member.privatePkcs8,
      };
      const envelope = sealApprovalV2(context, secret, ownerIdentity);
      return {
        owner,
        member,
        context,
        secret,
        ownerIdentity,
        memberIdentity,
        envelope,
      };
    }

    it("derives X25519 keys from Ed25519 account keys and round-trips 2-field {v:2, ciphertext} Approval v2", async () => {
      for (const role of ["ordinary", "pivot"] as const) {
        const f = await v2Fixture(role);
        expect(ed25519PublicToX25519(f.member.publicRaw).length).toBe(32);
        expect(ed25519PrivateToX25519(f.memberIdentity).length).toBe(32);
        expect(Object.keys(f.envelope).sort().join()).toBe("ciphertext,v");
        expect(f.envelope.v).toBe(2);
        expect(JSON.stringify(f.envelope)).not.toContain(f.secret.swarmKey);
        expect(openApprovalV2(f.envelope, f.context, f.memberIdentity)).toEqual(
          f.secret,
        );
      }
    });

    it("rejects malformed Approval v2 envelopes before decryption", async () => {
      const f = await v2Fixture();
      for (const invalid of [
        null,
        [],
        { v: 2 },
        { ciphertext: f.envelope.ciphertext },
        { ...f.envelope, v: 1 },
        { ...f.envelope, extra: true },
        { v: 2, ciphertext: "short" },
        { v: 2, ciphertext: "bad!" },
        { v: 2, ciphertext: "a".repeat(12000) },
      ])
        expect(() =>
          openApprovalV2(invalid, f.context, f.memberIdentity),
        ).toThrow();
    });

    it("rejects non-Owner forgery, tampered ciphertext, wrong recipient, or any changed implicit binding field", async () => {
      const f = await v2Fixture("ordinary");
      const other = await generateKeyPair();
      // Forgery by a non-Owner (attacker seals with their own key pretending context.owner is attacker,
      // or member verifies against real Owner): dual-ECDH binds Owner's static X25519 secret!
      const forged = sealApprovalV2(
        { ...f.context, owner: other.publicRaw },
        f.secret,
        { publicKey: other.publicRaw, privateKey: other.privatePkcs8 },
      );
      expect(() => openApprovalV2(forged, f.context, f.memberIdentity)).toThrow(
        "decrypt or authenticate",
      );

      for (const change of [
        {
          configUrl:
            "https://different.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb",
        },
        { owner: other.publicRaw },
        { member: other.publicRaw },
        { role: "pivot" as const },
        { profileId: uniqueResourceId() },
        { headId: uniqueResourceId() },
        { epoch: 2 },
      ]) {
        expect(() =>
          openApprovalV2(
            f.envelope,
            { ...f.context, ...change },
            f.memberIdentity,
          ),
        ).toThrow();
      }
      const tampered = Buffer.from(f.envelope.ciphertext, "base64url");
      tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0xff;
      expect(() =>
        openApprovalV2(
          { v: 2, ciphertext: tampered.toString("base64url") },
          f.context,
          f.memberIdentity,
        ),
      ).toThrow("decrypt or authenticate");
      expect(() =>
        openApprovalV2(f.envelope, f.context, {
          publicKey: other.publicRaw,
          privateKey: other.privatePkcs8,
        }),
      ).toThrow("binding");
      expect(() =>
        openApprovalV2(f.envelope, f.context, {
          publicKey: f.member.publicRaw,
          privateKey: other.privatePkcs8,
        }),
      ).toThrow("decrypt or authenticate");
    });

    it("rejects invalid Ed25519 keys for X25519 conversion and mismatched sealing/plaintext secrets", async () => {
      expect(() => ed25519PublicToX25519("not-a-key")).toThrow("Ed25519");
      expect(() =>
        ed25519PublicToX25519(Buffer.alloc(32, 0xff).toString("base64url")),
      ).toThrow("Ed25519");
      expect(() =>
        ed25519PrivateToX25519({
          publicKey: "A".repeat(43),
          privateKey: "not-valid-der",
        }),
      ).toThrow("Ed25519");
      const wrong = generateKeyPairSync("x25519");
      expect(() =>
        ed25519PrivateToX25519({
          publicKey: wrong.publicKey
            .export({ type: "spki", format: "der" })
            .toString("base64url"),
          privateKey: wrong.privateKey
            .export({ type: "pkcs8", format: "der" })
            .toString("base64url"),
        }),
      ).toThrow("Ed25519");

      const f = await v2Fixture();
      const other = await generateKeyPair();
      expect(() =>
        ed25519PrivateToX25519({
          publicKey: other.publicRaw,
          privateKey: f.ownerIdentity.privateKey,
        }),
      ).toThrow("inconsistent");
      expect(() =>
        sealApprovalV2(f.context, f.secret, {
          publicKey: other.publicRaw,
          privateKey: other.privatePkcs8,
        }),
      ).toThrow("Owner identity does not match");

      const badSecretEnvelope = sealApprovalV2(
        f.context,
        { ...f.secret, swarmKey: "not-hex" },
        f.ownerIdentity,
      );
      expect(() =>
        openApprovalV2(badSecretEnvelope, f.context, f.memberIdentity),
      ).toThrow("decrypt or authenticate");
    });
  },
);

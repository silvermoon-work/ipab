import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import {
  importPrivateKeyPkcs8,
  importPublicKeyRaw,
  signEd25519,
  verifyEd25519,
} from "@ipab/bundle/pointer/crypto";
import {
  parseScopeCertificate,
  type ScopeCertificate,
} from "@ipab/bundle/pointer/scope";
import { HostError, object } from "./errors.js";
import type { Identity } from "./identity.js";

export type MemberRole = "ordinary" | "pivot";
export interface ApprovalContext {
  configUrl: string;
  owner: string;
  member: string;
  role: MemberRole;
  profileId: string;
  headId: string;
  epoch: number;
}
export interface ApprovalEnvelopeV2 {
  v: 2;
  ciphertext: string;
}
export function ed25519PublicToX25519(publicKey: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]{43}$/.test(publicKey))
    throw new HostError("Invalid Ed25519 public key.");
  const raw = Buffer.from(publicKey, "base64url");
  if (raw.length !== 32) throw new HostError("Invalid Ed25519 public key.");
  try {
    return ed25519.utils.toMontgomery(raw);
  } catch {
    throw new HostError("Invalid Ed25519 public key.");
  }
}
export function ed25519PrivateToX25519(identity: Identity): Uint8Array {
  let privateKey;
  try {
    privateKey = createPrivateKey({
      key: Buffer.from(identity.privateKey, "base64url"),
      type: "pkcs8",
      format: "der",
    });
  } catch {
    throw new HostError("Approval requires an Ed25519 account identity.");
  }
  if (privateKey.asymmetricKeyType !== "ed25519")
    throw new HostError("Approval requires an Ed25519 account identity.");
  const rawPub = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32);
  if (
    rawPub.length !== 32 ||
    rawPub.toString("base64url") !== identity.publicKey
  )
    throw new HostError("Stored account identity is inconsistent.");
  const seed = privateKey
    .export({ format: "der", type: "pkcs8" })
    .subarray(-32);
  if (seed.length !== 32)
    throw new HostError("Invalid Ed25519 private key encoding.");
  return ed25519.utils.toMontgomerySecret(seed);
}
export function parseApprovalV2(value: unknown): ApprovalEnvelopeV2 {
  const envelope = object(value, "approval envelope");
  if (
    Object.keys(envelope).sort().join() !== "ciphertext,v" ||
    envelope.v !== 2 ||
    typeof envelope.ciphertext !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(envelope.ciphertext)
  )
    throw new HostError("Invalid approval envelope encoding.");
  const raw = Buffer.from(envelope.ciphertext, "base64url");
  if (raw.length < 61 || raw.length > 8192)
    throw new HostError("Invalid approval envelope encoding.");
  return { v: 2, ciphertext: envelope.ciphertext };
}
const approvalBindingV2 = (ctx: ApprovalContext) =>
  JSON.stringify([
    "IPAB-APPROVAL/2",
    ctx.configUrl,
    ctx.owner,
    ctx.member,
    ctx.role,
    ctx.profileId,
    ctx.headId,
    ctx.epoch,
  ]);
export function sealApprovalV2(
  context: ApprovalContext,
  secret: MembershipSecret,
  owner: Identity,
): ApprovalEnvelopeV2 {
  if (owner.publicKey !== context.owner)
    throw new HostError("Owner identity does not match approval context.");
  const ephemeral = x25519.keygen();
  const memberX25519Pub = ed25519PublicToX25519(context.member);
  const ownerX25519Priv = ed25519PrivateToX25519(owner);
  const ikm = Buffer.concat([
    x25519.getSharedSecret(ephemeral.secretKey, memberX25519Pub),
    x25519.getSharedSecret(ownerX25519Priv, memberX25519Pub),
  ]);
  const info = Buffer.from(approvalBindingV2(context));
  const key = Buffer.from(
    hkdfSync("sha256", ikm, ephemeral.publicKey, info, 32),
  );
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(info);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(secret), "utf8"),
    cipher.final(),
  ]);
  const packed = Buffer.concat([
    ephemeral.publicKey,
    iv,
    cipher.getAuthTag(),
    encrypted,
  ]);
  return {
    v: 2,
    ciphertext: packed.toString("base64url"),
  };
}
export function openApprovalV2(
  value: unknown,
  context: ApprovalContext,
  memberIdentity: Identity,
): MembershipSecret {
  const envelope = parseApprovalV2(value);
  if (memberIdentity.publicKey !== context.member)
    throw new HostError(
      "Approval signature or exact request/resource/identity binding is invalid.",
    );
  try {
    const packed = Buffer.from(envelope.ciphertext, "base64url");
    const ephemeralPub = packed.subarray(0, 32);
    const iv = packed.subarray(32, 44);
    const tag = packed.subarray(44, 60);
    const encrypted = packed.subarray(60);
    const memberX25519Priv = ed25519PrivateToX25519(memberIdentity);
    const ownerX25519Pub = ed25519PublicToX25519(context.owner);
    const ikm = Buffer.concat([
      x25519.getSharedSecret(memberX25519Priv, ephemeralPub),
      x25519.getSharedSecret(memberX25519Priv, ownerX25519Pub),
    ]);
    const info = Buffer.from(approvalBindingV2(context));
    const key = Buffer.from(hkdfSync("sha256", ikm, ephemeralPub, info, 32));
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(info);
    decipher.setAuthTag(tag);
    const secret = object(
      JSON.parse(
        Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
          "utf8",
        ),
      ) as unknown,
      "membership secret",
    );
    if (
      Object.keys(secret).sort().join() !== "certificate,swarmKey" ||
      typeof secret.swarmKey !== "string" ||
      !/^[a-f0-9]{64}$/.test(secret.swarmKey)
    )
      throw new HostError("Invalid membership secret.");
    return {
      certificate: parseScopeCertificate(secret.certificate),
      swarmKey: secret.swarmKey,
    };
  } catch {
    throw new HostError(
      "Could not decrypt or authenticate the approved package; verify the Owner, binding, and HOME Ed25519 identity.",
    );
  }
}

export interface EncryptionIdentity {
  publicKey: string;
  privateKey: string;
}
export function validateEncryptionIdentity(value: EncryptionIdentity): void {
  const privateKey = createPrivateKey({
    key: Buffer.from(value.privateKey, "base64url"),
    type: "pkcs8",
    format: "der",
  });
  if (
    privateKey.asymmetricKeyType !== "x25519" ||
    createPublicKey(privateKey)
      .export({ type: "spki", format: "der" })
      .toString("base64url") !== value.publicKey
  )
    throw new HostError("Stored encryption identity is inconsistent.");
}
export function encryptionIdentity(): EncryptionIdentity {
  const keys = generateKeyPairSync("x25519");
  return {
    publicKey: keys.publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url"),
    privateKey: keys.privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64url"),
  };
}
export interface EnvelopeBinding {
  configUrl: string;
  scopeId: string;
  owner: string;
  member: string;
  requestId: string;
  peerId: string;
  profileId: string;
  headId: string;
  epoch: number;
  encryptionKey: string;
}
export interface MembershipSecret {
  certificate: ScopeCertificate;
  swarmKey: string;
}
export interface Envelope {
  binding: EnvelopeBinding;
  ephemeral: string;
  salt: string;
  iv: string;
  ciphertext: string;
  tag: string;
  signature: string;
}
export function parseEnvelope(value: unknown): Envelope {
  const envelope = object(value, "approval envelope");
  if (
    Object.keys(envelope).sort().join() !==
    "binding,ciphertext,ephemeral,iv,salt,signature,tag"
  )
    throw new HostError("Invalid approval envelope encoding.");
  const fields = object(envelope.binding, "approval binding");
  if (
    Object.keys(fields).sort().join() !==
    "configUrl,encryptionKey,epoch,headId,member,owner,peerId,profileId,requestId,scopeId"
  )
    throw new HostError("Invalid approval binding.");
  const text = (record: Record<string, unknown>, key: string): string => {
    const field = record[key];
    if (typeof field !== "string")
      throw new HostError("Invalid approval field.");
    return field;
  };
  const epoch = fields.epoch;
  if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 1)
    throw new HostError("Invalid approval epoch.");
  const binding: EnvelopeBinding = {
    configUrl: text(fields, "configUrl"),
    scopeId: text(fields, "scopeId"),
    owner: text(fields, "owner"),
    member: text(fields, "member"),
    requestId: text(fields, "requestId"),
    peerId: text(fields, "peerId"),
    profileId: text(fields, "profileId"),
    headId: text(fields, "headId"),
    epoch,
    encryptionKey: text(fields, "encryptionKey"),
  };
  const result: Envelope = {
    binding,
    ephemeral: text(envelope, "ephemeral"),
    salt: text(envelope, "salt"),
    iv: text(envelope, "iv"),
    ciphertext: text(envelope, "ciphertext"),
    tag: text(envelope, "tag"),
    signature: text(envelope, "signature"),
  };
  if (
    ![
      result.ephemeral,
      result.salt,
      result.iv,
      result.ciphertext,
      result.tag,
      result.signature,
    ].every((field) => /^[A-Za-z0-9_-]+$/.test(field)) ||
    result.salt.length !== 43 ||
    result.iv.length !== 16 ||
    result.tag.length !== 22 ||
    result.signature.length !== 86 ||
    result.ciphertext.length > 8192
  )
    throw new HostError("Invalid approval envelope encoding.");
  return result;
}
const message = (e: Omit<Envelope, "signature">) =>
  JSON.stringify([
    "IPAB-APPROVAL/1",
    e.binding,
    e.ephemeral,
    e.salt,
    e.iv,
    e.ciphertext,
    e.tag,
  ]);
function encryptionKey(
  privateKey: string,
  publicKey: string,
  salt: Buffer,
  binding: EnvelopeBinding,
): Buffer {
  const privateObject = createPrivateKey({
    key: Buffer.from(privateKey, "base64url"),
    type: "pkcs8",
    format: "der",
  });
  const publicObject = createPublicKey({
    key: Buffer.from(publicKey, "base64url"),
    type: "spki",
    format: "der",
  });
  if (
    privateObject.asymmetricKeyType !== "x25519" ||
    publicObject.asymmetricKeyType !== "x25519"
  )
    throw new HostError("Approval requires X25519 encryption keys.");
  return Buffer.from(
    hkdfSync(
      "sha256",
      diffieHellman({ privateKey: privateObject, publicKey: publicObject }),
      salt,
      Buffer.from(JSON.stringify(["IPAB-ENVELOPE/1", binding])),
      32,
    ),
  );
}
export async function sealApproval(
  binding: EnvelopeBinding,
  secret: MembershipSecret,
  owner: Identity,
): Promise<Envelope> {
  const ephemeral = encryptionIdentity();
  const salt = randomBytes(32),
    iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    encryptionKey(ephemeral.privateKey, binding.encryptionKey, salt, binding),
    iv,
  );
  cipher.setAAD(Buffer.from(JSON.stringify(binding)));
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(secret), "utf8"),
    cipher.final(),
  ]);
  const envelope = {
    binding,
    ephemeral: ephemeral.publicKey,
    salt: salt.toString("base64url"),
    iv: iv.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
  };
  return {
    ...envelope,
    signature: await signEd25519(
      await importPrivateKeyPkcs8(owner.privateKey),
      message(envelope),
    ),
  };
}
export async function verifyApprovalEnvelope(
  value: unknown,
  expected: Omit<EnvelopeBinding, "encryptionKey" | "requestId">,
): Promise<Envelope> {
  const envelope = parseEnvelope(value);
  if (
    envelope.binding.configUrl !== expected.configUrl ||
    envelope.binding.scopeId !== expected.scopeId ||
    envelope.binding.owner !== expected.owner ||
    envelope.binding.member !== expected.member ||
    envelope.binding.peerId !== expected.peerId ||
    envelope.binding.profileId !== expected.profileId ||
    envelope.binding.headId !== expected.headId ||
    envelope.binding.epoch !== expected.epoch ||
    !(await verifyEd25519(
      await importPublicKeyRaw(expected.owner),
      envelope.signature,
      message(envelope),
    ))
  )
    throw new HostError(
      "Approval signature or exact request/resource/identity binding is invalid.",
    );
  return envelope;
}
export async function openApproval(
  value: unknown,
  expected: EnvelopeBinding,
  identity: EncryptionIdentity,
): Promise<MembershipSecret> {
  const envelope = parseEnvelope(value);
  if (
    JSON.stringify(envelope.binding) !== JSON.stringify(expected) ||
    expected.encryptionKey !== identity.publicKey ||
    !(await verifyEd25519(
      await importPublicKeyRaw(expected.owner),
      envelope.signature,
      message(envelope),
    ))
  )
    throw new HostError(
      "Approval signature or exact request/resource/identity binding is invalid.",
    );
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      encryptionKey(
        identity.privateKey,
        envelope.ephemeral,
        Buffer.from(envelope.salt, "base64url"),
        expected,
      ),
      Buffer.from(envelope.iv, "base64url"),
    );
    decipher.setAAD(Buffer.from(JSON.stringify(expected)));
    decipher.setAuthTag(Buffer.from(envelope.tag, "base64url"));
    const secret = object(
      JSON.parse(
        Buffer.concat([
          decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
          decipher.final(),
        ]).toString("utf8"),
      ) as unknown,
      "membership secret",
    );
    if (
      Object.keys(secret).sort().join() !== "certificate,swarmKey" ||
      typeof secret.swarmKey !== "string" ||
      !/^[a-f0-9]{64}$/.test(secret.swarmKey)
    )
      throw new HostError("Invalid membership secret.");
    return {
      certificate: parseScopeCertificate(secret.certificate),
      swarmKey: secret.swarmKey,
    };
  } catch {
    throw new HostError(
      "Could not decrypt the approved package; preserve the original local Request identity.",
    );
  }
}

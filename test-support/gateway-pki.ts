import {
  createHash,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from "node:crypto";
const sha256 = (bytes: string | Buffer) =>
  createHash("sha256").update(bytes).digest("hex");
const encodeBase64Url = (bytes: Buffer) => bytes.toString("base64url");
const memberKey = (deviceId: string) =>
  createHash("sha256").update(`hot:${deviceId}`).digest("base64url");

// ── Minimal ASN.1 DER encoder for RFC 5280 X.509 v3 certificates ──

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([tag]),
    derLength(content.length),
    content,
  ]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(value: number | bigint | Buffer): Buffer {
  let buf: Buffer;
  if (Buffer.isBuffer(value)) {
    buf = value;
  } else {
    let hex = BigInt(value).toString(16);
    if (hex.length % 2 !== 0) hex = `0${hex}`;
    buf = Buffer.from(hex, "hex");
  }
  if (buf.length === 0 || (buf[0]! & 0x80) !== 0) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let v = parts[i]!;
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v >>= 7;
    }
    for (let j = 0; j < enc.length - 1; j++) {
      enc[j] = enc[j]! | 0x80;
    }
    out.push(...enc);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8(str: string): Buffer {
  return derTag(0x0c, Buffer.from(str, "utf8"));
}

function derTime(date: Date): Buffer {
  const y = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const mi = String(date.getUTCMinutes()).padStart(2, "0");
  const ss = String(date.getUTCSeconds()).padStart(2, "0");
  if (y >= 1950 && y <= 2049) {
    const yy = String(y % 100).padStart(2, "0");
    return derTag(
      0x17,
      Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"),
    );
  }
  return derTag(0x18, Buffer.from(`${y}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
}

function derExt(oid: string, critical: boolean, value: Buffer): Buffer {
  const parts = [derOid(oid)];
  if (critical) parts.push(derTag(0x01, Buffer.from([0xff])));
  parts.push(derOctetString(value));
  return derSeq(...parts);
}

export interface TestLeafOptions {
  readonly deviceId: string;
  readonly sanDnsOverride?: string;
  readonly ca?: boolean;
  readonly includeKeyCertSign?: boolean;
  readonly includeServerAuth?: boolean;
  readonly includeClientAuth?: boolean;
  readonly notBefore?: Date;
  readonly notAfter?: Date;
  readonly keyType?: "p256" | "ed25519";
}

export interface TestLeafIdentity {
  readonly deviceId: string;
  readonly sanDns: string;
  readonly keyPem: string;
  readonly certDer: Buffer;
  readonly certPem: string;
  readonly certSha256: string;
  readonly memberX: string;
}

export function createTestLeafIdentity(
  options: TestLeafOptions,
): TestLeafIdentity {
  const keyType = options.keyType ?? "p256";
  const sanDns =
    options.sanDnsOverride ?? `d-${sha256(options.deviceId)}.ipab.invalid`;
  const { publicKey, privateKey } =
    keyType === "p256"
      ? generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      : generateKeyPairSync("ed25519");

  const sigAlg =
    keyType === "p256"
      ? derSeq(derOid("1.2.840.10045.4.3.2")) // ecdsa-with-SHA256
      : derSeq(derOid("1.3.101.112")); // id-Ed25519

  const serial = createHash("sha256")
    .update(`${options.deviceId}:${sanDns}:${Date.now()}:${Math.random()}`)
    .digest()
    .subarray(0, 16);
  serial[0] = serial[0]! & 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const subject = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(sanDns))));
  const now = Date.now();
  const notBefore = options.notBefore ?? new Date(now - 60_000);
  const notAfter = options.notAfter ?? new Date(now + 30 * 86_400_000);
  const spki = publicKey.export({ type: "spki", format: "der" });

  // BasicConstraints (2.5.29.19)
  const bcValue = options.ca
    ? derSeq(derTag(0x01, Buffer.from([0xff])))
    : derSeq();

  // KeyUsage (2.5.29.15): bit 0 = digitalSignature (0x80), bit 5 = keyCertSign (0x04)
  const kuByte = 0x80 | (options.includeKeyCertSign ? 0x04 : 0x00);
  const kuValue = derBitString(Buffer.from([kuByte]), 0);

  // ExtendedKeyUsage (2.5.29.37)
  const ekuOids: Buffer[] = [];
  if (options.includeServerAuth !== false) {
    ekuOids.push(derOid("1.3.6.1.5.5.7.3.1")); // serverAuth
  }
  if (options.includeClientAuth !== false) {
    ekuOids.push(derOid("1.3.6.1.5.5.7.3.2")); // clientAuth
  }

  // SubjectAltName (2.5.29.17): dNSName [2] IMPLICIT IA5String (tag 0x82)
  const sanValue = derSeq(derTag(0x82, Buffer.from(sanDns, "ascii")));

  const extensions: Buffer[] = [
    derExt("2.5.29.19", true, bcValue),
    derExt("2.5.29.15", true, kuValue),
    ...(ekuOids.length > 0
      ? [derExt("2.5.29.37", false, derSeq(...ekuOids))]
      : []),
    derExt("2.5.29.17", false, sanValue),
  ];

  const tbs = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(serial),
    sigAlg,
    subject,
    derSeq(derTime(notBefore), derTime(notAfter)),
    subject,
    spki,
    derTag(0xa3, derSeq(...extensions)),
  );

  const signature =
    keyType === "p256"
      ? sign("sha256", tbs, privateKey)
      : sign(null, tbs, privateKey);

  const certDer = derSeq(tbs, sigAlg, derBitString(signature, 0));
  const lines = certDer.toString("base64").match(/.{1,64}/g) ?? [];
  const certPem = `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  return {
    deviceId: options.deviceId,
    sanDns,
    keyPem,
    certDer,
    certPem,
    certSha256: sha256(certDer),
    memberX: memberKey(options.deviceId),
  };
}

export interface TestAuthorityFixture {
  readonly rootPublicKey: KeyObject;
  readonly rootPublicJwk: {
    readonly kty: "OKP";
    readonly crv: "Ed25519";
    readonly x: string;
  };
  readonly rootPrivateKey: KeyObject;
  readonly rootKeyId: string;
  readonly directoryPublicKey: KeyObject;
  readonly directoryPrivateKey: KeyObject;
  readonly directoryPublicKeyPem: string;
  readonly directoryKeyFingerprint: string;
  signRoster(input: {
    readonly generation: number | bigint;
    readonly epoch: number | bigint;
    readonly members: readonly (string | Readonly<Record<string, unknown>>)[];
    readonly memberKeys?: Readonly<Record<string, string>>;
    readonly signingKey?: KeyObject;
  }): string;
  signDirectory(input: {
    readonly serial: number | bigint;
    readonly minGeneration?: number | bigint;
    readonly members: readonly Pick<TestLeafIdentity, "deviceId" | "certDer">[];
    readonly memberKeys?: Readonly<Record<string, string>>;
    readonly expiresAt?: string;
    readonly overrideSigningKey?: KeyObject;
    readonly overrideRoot?: string;
  }): Buffer;
}

export function createTestAuthorityFixture(
  rootFormat: "thumbprint" | "raw" = "thumbprint",
): TestAuthorityFixture {
  const root = generateKeyPairSync("ed25519");
  const dir = generateKeyPairSync("ed25519");
  const exportedJwk = root.publicKey.export({ format: "jwk" }) as {
    kty: string;
    crv: string;
    x: string;
  };
  const rootPublicJwk = {
    kty: "OKP" as const,
    crv: "Ed25519" as const,
    x: exportedJwk.x,
  };
  const rootKeyId =
    rootFormat === "raw"
      ? rootPublicJwk.x
      : createHash("sha256")
          .update(
            JSON.stringify({ crv: "Ed25519", kty: "OKP", x: rootPublicJwk.x }),
          )
          .digest("base64url");
  const directoryPublicKeyPem = dir.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  const directoryKeyFingerprint = sha256(
    dir.publicKey.export({ type: "spki", format: "der" }),
  );

  return {
    rootPublicKey: root.publicKey,
    rootPublicJwk,
    rootPrivateKey: root.privateKey,
    rootKeyId,
    directoryPublicKey: dir.publicKey,
    directoryPrivateKey: dir.privateKey,
    directoryPublicKeyPem,
    directoryKeyFingerprint,

    signRoster({ generation, epoch, members, memberKeys, signingKey }) {
      const header = encodeBase64Url(
        Buffer.from(
          JSON.stringify({
            alg: "EdDSA",
            typ: "ipab-roster-v1+jws",
            kid: rootKeyId,
          }),
        ),
      );
      const payload = encodeBase64Url(
        Buffer.from(
          JSON.stringify({
            root: rootKeyId,
            generation: String(generation),
            epoch: String(epoch),
            members: members.map((item) =>
              typeof item === "string"
                ? {
                    deviceId: item,
                    key: {
                      kty: "OKP",
                      crv: "Ed25519",
                      x: memberKeys?.[item] ?? memberKey(item),
                    },
                  }
                : item,
            ),
          }),
        ),
      );
      const signingInput = Buffer.from(`${header}.${payload}`, "ascii");
      const sig = encodeBase64Url(
        sign(null, signingInput, signingKey ?? root.privateKey),
      );
      return `${header}.${payload}.${sig}`;
    },

    signDirectory({
      serial,
      minGeneration,
      members,
      memberKeys,
      expiresAt,
      overrideSigningKey,
      overrideRoot,
    }) {
      const signingKey = overrideSigningKey ?? dir.privateKey;
      const expIso =
        expiresAt ??
        new Date(Date.now() + 7 * 86_400_000)
          .toISOString()
          .replace(/\.\d{3}Z$/, "Z");
      const payloadObj = {
        v: 1,
        root: overrideRoot ?? rootKeyId,
        serial: String(serial),
        minGeneration: String(minGeneration ?? 0),
        expiresAt: expIso,
        members: members.map((m) => ({
          deviceId: m.deviceId,
          memberX: memberKeys?.[m.deviceId] ?? memberKey(m.deviceId),
          certDer: encodeBase64Url(m.certDer),
        })),
      };
      const payload = encodeBase64Url(
        Buffer.from(JSON.stringify(payloadObj), "utf8"),
      );
      const signingInput = Buffer.concat([
        Buffer.from("ipab.gateway.members.v1\n", "utf8"),
        Buffer.from(payload, "ascii"),
      ]);
      const signature = encodeBase64Url(sign(null, signingInput, signingKey));
      return Buffer.from(JSON.stringify({ payload, signature }), "utf8");
    },
  };
}

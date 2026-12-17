import { describe, expect, it } from "vitest";
import {
  decodeText,
  fromBase64Url,
  fromHex,
  generateKeyPair,
  importPrivateKeyPkcs8,
  importPublicKeyRaw,
  keyId,
  loadTrustAnchor,
  publicKeyToPem,
  randomBytes,
  sha256,
  sha256Hex,
  signEd25519,
  toBase64Url,
  toHex,
  utf8,
  verifyEd25519,
} from "../src/crypto.js";

const EMPTY_BODY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

describe("Ed25519 and SHA-256 crypto helpers", { tags: ["unit"] }, () => {
  it("round-trips base64url and rejects junk", () => {
    const bytes = randomBytes(64);
    const encoded = toBase64Url(bytes);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect([...fromBase64Url(encoded)]).toEqual([...bytes]);
    expect(() => fromBase64Url("not base64!!")).toThrow("invalid base64url");
  });

  it("round-trips hex and rejects odd input", () => {
    expect(toHex(fromHex("00ff10"))).toBe("00ff10");
    expect(fromHex("00ff10").byteLength).toBe(3);
    expect(() => fromHex("abc")).toThrow("invalid hex");
  });

  it("packages Ed25519 keys as valid PKCS#8 and SPKI", async () => {
    const keys = await generateKeyPair();
    const pem = publicKeyToPem(keys.publicRaw);
    expect(pem).toContain("BEGIN PUBLIC KEY");
    expect((await loadTrustAnchor(pem)).publicRaw).toBe(keys.publicRaw);
    const jwk = await loadTrustAnchor(
      JSON.stringify({ kty: "OKP", crv: "Ed25519", x: keys.publicRaw }),
    );
    expect(jwk.publicRaw).toBe(keys.publicRaw);
    await importPrivateKeyPkcs8(keys.privatePkcs8);
  });

  it("rejects trust anchors that are not 32-byte Ed25519 keys", async () => {
    await expect(loadTrustAnchor("AAAA")).rejects.toThrow(
      "must be a 32-byte Ed25519 key",
    );
    await expect(
      loadTrustAnchor(JSON.stringify({ kty: "RSA", crv: "Ed25519", x: "AA" })),
    ).rejects.toThrow("Ed25519 OKP public key");
    await expect(
      loadTrustAnchor(
        "-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----",
      ),
    ).rejects.toThrow("SubjectPublicKeyInfo");
    await expect(importPublicKeyRaw(randomBytes(31))).rejects.toThrow(
      "must be 32 bytes",
    );
  });

  it("hashes bodies with SHA-256", async () => {
    expect(await sha256Hex("")).toBe(EMPTY_BODY_SHA256);
    expect(await sha256Hex("")).toHaveLength(64);
    expect(decodeText(utf8("héllo"))).toBe("héllo");
    expect(await sha256Hex(utf8("x"))).toBe(await sha256Hex("x"));
  });

  it("verifies Ed25519 signatures defensively", async () => {
    const keys = await generateKeyPair();
    const privateKey = await importPrivateKeyPkcs8(keys.privatePkcs8);
    const signature = await signEd25519(privateKey, "hello");
    expect(await verifyEd25519(keys.publicKey, signature, "hello")).toBe(true);
    expect(await verifyEd25519(keys.publicKey, signature, "bye")).toBe(false);
    expect(await verifyEd25519(keys.publicKey, "AAAA", "hello")).toBe(false);
    expect(await verifyEd25519(keys.publicKey, "!!", "hello")).toBe(false);
  });

  it("derives the key ID from the raw public key", async () => {
    const keys = await generateKeyPair();
    expect(await keyId(keys.publicRaw)).toBe(
      toBase64Url(new Uint8Array(await sha256(fromBase64Url(keys.publicRaw)))),
    );
  });
});

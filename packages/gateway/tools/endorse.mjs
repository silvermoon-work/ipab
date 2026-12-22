#!/usr/bin/env node
/**
 * Offline Ed25519 Gateway Directory endorsement tool (NOT shipped in runtime packages).
 *
 * Subcommands:
 *   keygen --out-private <pem> --out-public <pem>
 *   sign --key <private.pem> --root <rootId> --serial <u64> --min-generation <u64>
 *        --expires-at <YYYY-MM-DDTHH:MM:SSZ> --members <members.json> --out <directory.json>
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const DOMAIN_SEPARATOR = "ipab.gateway.members.v1\n";

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {};
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok.startsWith("--") && i + 1 < argv.length) {
      flags[tok.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return { cmd, flags };
}

export function signDirectoryEnvelope({
  privateKeyPem,
  root,
  serial,
  minGeneration,
  expiresAt,
  members,
}) {
  const privKey = createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Directory signing key N must be Ed25519.");
  }
  const pubKey = createPublicKey(privKey);
  const spki = pubKey.export({ format: "der", type: "spki" });
  const rawPub = spki.subarray(spki.length - 32).toString("base64url");
  const fingerprint = createHash("sha256").update(spki).digest("hex");

  if (rawPub === root || fingerprint === root) {
    throw new Error("Directory signing key N must not equal cold root key R.");
  }
  for (const member of members) {
    if (member.memberX === rawPub || member.memberX === fingerprint) {
      throw new Error(
        `Directory signing key N must not equal member "${member.deviceId}" hot key.`,
      );
    }
  }

  const payloadObj = {
    v: 1,
    root,
    serial: typeof serial === "bigint" ? serial.toString() : String(serial),
    minGeneration:
      typeof minGeneration === "bigint"
        ? minGeneration.toString()
        : String(minGeneration),
    expiresAt,
    members: members.map((m) => ({
      deviceId: m.deviceId,
      memberX: m.memberX,
      certDer: Buffer.isBuffer(m.certDer)
        ? m.certDer.toString("base64url")
        : String(m.certDer),
    })),
  };

  const payloadB64Url = Buffer.from(
    JSON.stringify(payloadObj),
    "utf8",
  ).toString("base64url");
  const signingInput = Buffer.concat([
    Buffer.from(DOMAIN_SEPARATOR, "utf8"),
    Buffer.from(payloadB64Url, "ascii"),
  ]);
  const sig = sign(null, signingInput, privKey).toString("base64url");
  return {
    envelope: { payload: payloadB64Url, signature: sig },
    fingerprint,
    publicKeyPem: pubKey.export({ format: "pem", type: "spki" }),
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  if (cmd === "keygen") {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ format: "pem", type: "pkcs8" });
    const pubPem = publicKey.export({ format: "pem", type: "spki" });
    const spki = publicKey.export({ format: "der", type: "spki" });
    const fp = createHash("sha256").update(spki).digest("hex");
    if (flags["out-private"]) {
      await mkdir(dirname(flags["out-private"]), { recursive: true });
      await writeFile(flags["out-private"], privPem, { mode: 0o600 });
    }
    if (flags["out-public"]) {
      await mkdir(dirname(flags["out-public"]), { recursive: true });
      await writeFile(flags["out-public"], pubPem, { mode: 0o644 });
    }
    process.stdout.write(JSON.stringify({ fingerprint: fp }) + "\n");
  } else if (cmd === "sign") {
    const privateKeyPem = await readFile(flags.key, "utf8");
    const members = JSON.parse(await readFile(flags.members, "utf8"));
    const result = signDirectoryEnvelope({
      privateKeyPem,
      root: flags.root,
      serial: flags.serial,
      minGeneration: flags["min-generation"] ?? "0",
      expiresAt: flags["expires-at"],
      members,
    });
    const out = JSON.stringify(result.envelope, null, 2) + "\n";
    if (flags.out) {
      await mkdir(dirname(flags.out), { recursive: true });
      await writeFile(flags.out, out, "utf8");
    } else {
      process.stdout.write(out);
    }
  } else {
    process.stderr.write("Usage: endorse.mjs <keygen|sign> [options]\n");
    process.exitCode = 2;
  }
}

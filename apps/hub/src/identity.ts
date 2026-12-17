import { lstat, mkdir, open, readFile, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  generateKeyPair,
  importPrivateKeyPkcs8,
  importPublicKeyRaw,
  signEd25519,
  verifyEd25519,
} from "@ipab/hub-protocol/crypto";
import {
  protectAccountOnly,
  requireAccountOnly,
} from "@ipab/hub-protocol/node/protected-files";
import { HubError, type Identity } from "@ipab/hub-protocol";

function isEnoent(cause: unknown): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { code?: unknown }).code === "ENOENT"
  );
}

async function assertRegularFile(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new HubError(
      400,
      "INVALID_IDENTITY",
      "Owner identity path must be a regular file.",
    );
  }
  if (stat.size > 16 * 1024) {
    throw new HubError(
      400,
      "INVALID_IDENTITY",
      "Owner identity file exceeds maximum size.",
    );
  }
}

async function decodeIdentityFile(path: string): Promise<Identity> {
  await assertRegularFile(path);
  const text = await readFile(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HubError(
      400,
      "INVALID_IDENTITY",
      "Invalid owner identity JSON encoding.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HubError(
      400,
      "INVALID_IDENTITY",
      "Owner identity file must contain a JSON object.",
    );
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.publicKey !== "string" ||
    typeof record.privateKey !== "string"
  ) {
    throw new HubError(
      400,
      "INVALID_IDENTITY",
      "Owner identity must contain publicKey and privateKey strings.",
    );
  }
  const key = await importPrivateKeyPkcs8(record.privateKey);
  const proof = await signEd25519(key, "IPAB identity consistency");
  const ok = await verifyEd25519(
    await importPublicKeyRaw(record.publicKey),
    proof,
    "IPAB identity consistency",
  );
  if (!ok) {
    throw new HubError(
      400,
      "INVALID_IDENTITY",
      "Owner identity public and private keys do not match.",
    );
  }
  return { publicKey: record.publicKey, privateKey: record.privateKey };
}

export function resolveHomeDir(env: NodeJS.ProcessEnv): string {
  return resolve(env.HOME ?? env.USERPROFILE ?? homedir());
}

/**
 * Resolves the Owner Ed25519 identity for `ipab-hub init`.
 * Uses `IPAB_HUB_OWNER_KEY_FILE` when set, otherwise `<HOME>/.ipab/identity/key.json`.
 * Creates a new keypair if the file does not exist yet.
 * Never called by `ipab-hub serve`.
 */
export async function loadOrCreateOwnerIdentity(
  env: NodeJS.ProcessEnv,
): Promise<Identity> {
  const override = env.IPAB_HUB_OWNER_KEY_FILE?.trim();
  const keyPath = override
    ? resolve(override)
    : join(resolveHomeDir(env), ".ipab", "identity", "key.json");

  try {
    return await decodeIdentityFile(keyPath);
  } catch (cause) {
    if (!isEnoent(cause)) throw cause;
  }

  const dir = dirname(keyPath);
  const createdDir = await mkdir(dir, { recursive: true, mode: 0o700 });
  let dirProtectedOnWin = false;
  if (createdDir) {
    await protectAccountOnly(dir);
    dirProtectedOnWin = process.platform === "win32";
  }

  const pair = await generateKeyPair();
  const handle = await open(keyPath, "wx", 0o600);
  try {
    await handle.writeFile(
      JSON.stringify({
        publicKey: pair.publicRaw,
        privateKey: pair.privatePkcs8,
      }),
    );
    await handle.sync();
  } finally {
    await handle.close();
  }
  // On Windows, a newly created directory already applies ContainerInherit,ObjectInherit
  // account-only FullControl, so verify without spawning a redundant protect pass.
  try {
    if (dirProtectedOnWin) {
      await requireAccountOnly(keyPath);
    } else {
      await protectAccountOnly(keyPath);
    }
  } catch (cause) {
    await unlink(keyPath).catch(() => {});
    throw cause;
  }

  return { publicKey: pair.publicRaw, privateKey: pair.privatePkcs8 };
}

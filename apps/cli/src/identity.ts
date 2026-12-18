import { lstat, mkdir, open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  protectAccountOnly,
  requireAccountOnlyMany,
  requireAccountOnlyDirectory,
} from "@ipab/hub-protocol/node/protected-files";
import {
  generateKeyPair,
  importPrivateKeyPkcs8,
  importPublicKeyRaw,
  signEd25519,
  verifyEd25519,
} from "@ipab/hub-protocol/crypto";
import { HostError, object } from "./host-error.js";
import {
  deletePrivateParent,
  directoryIdentity,
  getPrivateParent,
  isVerifiedPrivateDirectory,
  recordVerifiedPrivateDirectory,
  recordVerifiedPrivateDirectorySync,
  setPrivateParent,
} from "./private-parent-cache.js";
import { normalizeElevatedWindowsOwner } from "./state-storage-windows.js";

export { isVerifiedPrivateDirectory, recordVerifiedPrivateDirectorySync };

function nodeError(cause: unknown, code: string): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause as { code?: unknown }).code === code
  );
}

export interface Identity {
  publicKey: string;
  privateKey: string;
}

export async function protectedPath(
  path: string,
  directory = false,
): Promise<void> {
  await regularPath(path, directory);
}

export interface ProtectedPath {
  path: string;
  directory?: boolean;
}

export async function protectedPaths(
  paths: readonly ProtectedPath[],
): Promise<void> {
  for (const entry of paths)
    await regularPath(entry.path, entry.directory ?? false);
}

async function regularPath(path: string, directory: boolean): Promise<void> {
  const stat = await lstat(path);
  if (
    stat.isSymbolicLink() ||
    (directory ? !stat.isDirectory() : !stat.isFile())
  )
    throw new HostError(
      "Credential path is not a regular account-owned file/directory.",
    );
}

interface CachedVerifiedPath {
  fingerprint: string;
  checked: Promise<void>;
}

const verifiedPermissionPaths = new Map<string, CachedVerifiedPath>();

function permissionCacheKey(path: string): string {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function permissionFingerprint(stat: {
  dev: number;
  ino: number;
  mode: number;
  uid: number;
  ctimeMs: number;
  mtimeMs: number;
}): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.uid}:${stat.ctimeMs}:${stat.mtimeMs}`;
}

export function clearVerifiedPathPermissionsCache(): void {
  verifiedPermissionPaths.clear();
}

async function recordVerifiedPathPermissions(path: string): Promise<void> {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
      return;
    }
    verifiedPermissionPaths.set(permissionCacheKey(path), {
      fingerprint: permissionFingerprint(stat),
      checked: Promise.resolve(),
    });
  } catch {
    // Ignore transient stat failures; next verification will inspect freshly.
  }
}

export async function verifyAccountOnlyPaths(
  paths: readonly string[],
  options: { force?: boolean } = {},
): Promise<void> {
  if (paths.length === 0) return;
  const inspected: { path: string; key: string; fingerprint: string }[] = [];
  for (const path of paths) {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
      throw new HostError(
        "Credential path is not a regular account-owned file/directory.",
      );
    }
    inspected.push({
      path,
      key: permissionCacheKey(path),
      fingerprint: permissionFingerprint(stat),
    });
  }
  if (options.force) {
    await requireAccountOnlyMany(inspected.map((item) => item.path));
    for (const item of inspected) {
      verifiedPermissionPaths.set(item.key, {
        fingerprint: item.fingerprint,
        checked: Promise.resolve(),
      });
    }
    return;
  }

  const pendingChecks: Promise<void>[] = [];
  const uncached: { path: string; key: string; fingerprint: string }[] = [];
  for (const item of inspected) {
    const saved = verifiedPermissionPaths.get(item.key);
    if (saved && saved.fingerprint === item.fingerprint) {
      pendingChecks.push(saved.checked);
    } else {
      uncached.push(item);
    }
  }
  if (uncached.length > 0) {
    const batchPromise = requireAccountOnlyMany(
      uncached.map((item) => item.path),
    );
    const entries = uncached.map((item) => {
      const entry: CachedVerifiedPath = {
        fingerprint: item.fingerprint,
        checked: batchPromise,
      };
      verifiedPermissionPaths.set(item.key, entry);
      return { key: item.key, entry };
    });
    const guarded = batchPromise.catch((cause: unknown) => {
      for (const { key, entry } of entries) {
        if (verifiedPermissionPaths.get(key) === entry) {
          verifiedPermissionPaths.delete(key);
        }
      }
      throw cause;
    });
    pendingChecks.push(guarded);
  }
  await Promise.all(pendingChecks);
}

export async function secureNew(
  path: string,
  directory = false,
  options: { inherit?: boolean } = {},
): Promise<void> {
  await regularPath(path, directory);
  if (options.inherit && process.platform === "win32") {
    await inheritingParent(dirname(resolve(path)));
    normalizeElevatedWindowsOwner(path, directory);
    if (directory) await recordVerifiedPrivateDirectory(path);
    await recordVerifiedPathPermissions(path);
    return;
  }
  await protectAccountOnly(path);
  if (directory) await recordVerifiedPrivateDirectory(path);
  await recordVerifiedPathPermissions(path);
}

async function inheritingParent(path: string): Promise<void> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new HostError("Secret parent must be a regular directory.");
  const identity = directoryIdentity(stat);
  let saved = getPrivateParent(path);
  if (!saved || saved.identity !== identity) {
    saved = { identity, checked: requireAccountOnlyDirectory(path) };
    setPrivateParent(path, saved);
  }
  try {
    // Trust a verified directory for this process, not a path replaced later.
    await saved.checked;
  } catch (cause) {
    deletePrivateParent(path, saved);
    throw cause;
  }
}

export async function readIdentityFile(path: string): Promise<Identity> {
  await protectedPath(path);
  await verifyAccountOnlyPaths([path]);
  return decodeIdentityFile(path);
}
async function decodeIdentityFile(path: string): Promise<Identity> {
  const stat = await lstat(path);
  if (stat.size > 16 * 1024)
    throw new HostError(
      "Invalid credential encoding. Restore the existing protected key file.",
    );
  const text = await readFile(path, "utf8");
  let value: Record<string, unknown>;
  try {
    value = object(JSON.parse(text) as unknown, "identity");
  } catch {
    throw new HostError(
      "Invalid credential encoding. Restore the existing protected key file.",
    );
  }
  if (
    typeof value.publicKey !== "string" ||
    typeof value.privateKey !== "string"
  )
    throw new HostError(
      "Invalid identity. Restore the existing key; do not initialize a replacement.",
    );
  const key = await importPrivateKeyPkcs8(value.privateKey);
  const proof = await signEd25519(key, "IPAB identity consistency");
  if (
    !(await verifyEd25519(
      await importPublicKeyRaw(value.publicKey),
      proof,
      "IPAB identity consistency",
    ))
  )
    throw new HostError("Identity public and private keys do not match.");
  return { publicKey: value.publicKey, privateKey: value.privateKey };
}

export async function accountIdentity(
  env: NodeJS.ProcessEnv,
  initialize = false,
  verifyPermissions?: boolean,
): Promise<Identity> {
  const home = resolve(env.HOME ?? env.USERPROFILE ?? homedir());
  const parent = join(home, ".ipab");
  const directory = join(parent, "identity");
  const shouldVerify = verifyPermissions !== false;
  const forceVerify = verifyPermissions === true;
  let createdNow = false;
  try {
    await lstat(directory);
  } catch (cause) {
    if (!nodeError(cause, "ENOENT")) throw cause;
    if (!initialize)
      throw new HostError(
        "No account identity. Run ipab doctor --fix or ipab swarm join first.",
      );
    const created = await mkdir(parent, { recursive: true, mode: 0o700 });
    if (created) await secureNew(parent, true);
    else {
      await protectedPath(parent, true);
      if (shouldVerify)
        await verifyAccountOnlyPaths([parent], { force: forceVerify });
    }
    if ((await lstat(parent)).isSymbolicLink())
      throw new HostError("Identity parent must not be a symbolic link.");
    await mkdir(directory, { mode: 0o700 });
    await secureNew(directory, true);
    const pair = await generateKeyPair();
    const file = join(directory, "key.json");
    const handle = await open(file, "wx", 0o600);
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
    await secureNew(file, false);
    // Creating child entries updates parent directory timestamps; refresh cached fingerprints.
    await recordVerifiedPathPermissions(parent);
    await recordVerifiedPathPermissions(directory);
    createdNow = true;
  }
  const file = join(directory, "key.json");
  await regularPath(parent, true);
  await regularPath(directory, true);
  await regularPath(file, false);
  if (shouldVerify) {
    await verifyAccountOnlyPaths([parent, directory, file], {
      force: forceVerify,
    });
  }
  const identity = await decodeIdentityFile(file);
  if (createdNow) {
    // Capture settled post-read metadata (e.g. NTFS initial ctimeMs flush) for freshly created keys.
    await recordVerifiedPathPermissions(file);
  }
  return identity;
}

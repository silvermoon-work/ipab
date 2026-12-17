import { expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  accountIdentity,
  clearVerifiedPathPermissionsCache,
  isVerifiedPrivateDirectory,
  readIdentityFile,
  recordVerifiedPrivateDirectorySync,
  secureNew,
  protectedPaths,
} from "../src/identity.js";
import { generateKeyPair } from "@ipab/hub-protocol/crypto";
import * as protectedFiles from "@ipab/hub-protocol/node/protected-files";
import * as files from "node:fs/promises";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof files>()),
}));

it(
  "validates inheritance once per Windows parent, retries failed checks and rechecks replaced directories",
  { tags: ["mock"] },
  async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const root = await mkdtemp(join(base, "inherited-acl-"));
    const directory = join(root, "parent");
    await mkdir(directory);
    const file = join(directory, "record");
    await writeFile(file, "");
    const check = vi
      .spyOn(protectedFiles, "requireAccountOnlyDirectory")
      .mockRejectedValueOnce(new Error("directory ACL invalid"))
      .mockResolvedValue();
    const protect = vi
      .spyOn(protectedFiles, "protectAccountOnly")
      .mockResolvedValue();
    vi.stubGlobal("process", { ...process, platform: "win32" });
    try {
      await expect(secureNew(file, false, { inherit: true })).rejects.toThrow(
        "directory ACL invalid",
      );
      await Promise.all([
        secureNew(file, false, { inherit: true }),
        secureNew(file, false, { inherit: true }),
      ]);
      await secureNew(file, false, { inherit: true });
      expect(check).toHaveBeenCalledTimes(2);
      expect(protect).not.toHaveBeenCalled();
      await rename(directory, join(root, "old"));
      await mkdir(directory);
      await writeFile(file, "");
      await secureNew(file, false, { inherit: true });
      expect(check).toHaveBeenCalledTimes(3);
      await secureNew(file);
      expect(protect).toHaveBeenCalledWith(file);
      await expect(
        secureNew(directory, false, { inherit: true }),
      ).rejects.toThrow("regular");

      // Protecting a directory caches it for subsequent inherited child files and subdirectories.
      const managedParent = join(root, "managed-parent");
      await mkdir(managedParent);
      expect(await isVerifiedPrivateDirectory(managedParent)).toBe(false);
      await secureNew(managedParent, true);
      expect(await isVerifiedPrivateDirectory(managedParent)).toBe(true);
      const childDir = join(managedParent, "child");
      await mkdir(childDir);
      const checksBefore = check.mock.calls.length;
      await secureNew(childDir, true, { inherit: true });
      expect(check).toHaveBeenCalledTimes(checksBefore);
      expect(await isVerifiedPrivateDirectory(childDir)).toBe(true);
      const nestedFile = join(childDir, "nested");
      await writeFile(nestedFile, "");
      await secureNew(nestedFile, false, { inherit: true });
      expect(check).toHaveBeenCalledTimes(checksBefore);

      // Sync recording caches an externally verified directory and invalidates on replacement or removal.
      const syncedDir = join(root, "synced-dir");
      await mkdir(syncedDir);
      recordVerifiedPrivateDirectorySync(syncedDir);
      expect(await isVerifiedPrivateDirectory(syncedDir)).toBe(true);
      await rename(syncedDir, join(root, "synced-dir-old"));
      await mkdir(syncedDir);
      expect(await isVerifiedPrivateDirectory(syncedDir)).toBe(false);
      recordVerifiedPrivateDirectorySync(syncedDir);
      await rm(syncedDir, { recursive: true, force: true });
      expect(await isVerifiedPrivateDirectory(syncedDir)).toBe(false);
      recordVerifiedPrivateDirectorySync(syncedDir);
      expect(await isVerifiedPrivateDirectory(syncedDir)).toBe(false);

      // Non-Windows platforms do not use the Windows parent cache.
      vi.stubGlobal("process", { ...process, platform: "linux" });
      expect(await isVerifiedPrivateDirectory(managedParent)).toBe(false);
      recordVerifiedPrivateDirectorySync(managedParent);
      await secureNew(managedParent, true);
    } finally {
      vi.unstubAllGlobals();
      check.mockRestore();
      protect.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it(
  "checks credential file types without launching ACL preflights",
  { tags: ["mock"] },
  async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(join(base, "acl-batch-"));
    const file = join(directory, "record");
    const batch = vi
      .spyOn(protectedFiles, "requireAccountOnlyMany")
      .mockResolvedValue();
    try {
      await writeFile(file, "{}");
      await protectedPaths([
        { path: directory, directory: true },
        { path: file },
      ]);
      expect(batch).not.toHaveBeenCalled();
      await expect(protectedPaths([{ path: directory }])).rejects.toThrow(
        "regular",
      );
      await expect(
        protectedPaths([{ path: join(directory, "missing") }]),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(batch).not.toHaveBeenCalled();
      batch.mockRejectedValue(new Error("unexpected ACL preflight"));
      await protectedPaths([{ path: file }]);
      expect(batch).not.toHaveBeenCalled();
    } finally {
      batch.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it(
  "propagates actual identity read failures rather than reporting malformed credentials",
  { tags: ["mock"] },
  async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const directory = await mkdtemp(join(base, "identity-read-"));
    const file = join(directory, "key.json");
    const denied = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });
    await writeFile(file, "{}", { mode: 0o600 });
    const permissions = vi
      .spyOn(protectedFiles, "requireAccountOnlyMany")
      .mockResolvedValue();
    const read = vi.spyOn(files, "readFile").mockRejectedValueOnce(denied);
    try {
      await expect(readIdentityFile(file)).rejects.toBe(denied);
    } finally {
      read.mockRestore();
      permissions.mockRestore();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

it(
  "reuses one HOME identity across state directories and never replaces missing or corrupt keys",
  { tags: ["release-e2e"], timeout: 60_000 },
  async () => {
    const base = resolve(".test-work");
    await mkdir(base, { recursive: true });
    const home = await mkdtemp(join(base, "identity-"));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    try {
      await expect(accountIdentity(env)).rejects.toThrow("No account identity");
      const first = await accountIdentity(env, true);
      const permissions = vi
        .spyOn(protectedFiles, "requireAccountOnlyMany")
        .mockRejectedValue(new Error("not account-only"));
      try {
        // Cached stat fingerprint avoids redundant ACL calls when unchanged.
        expect((await accountIdentity(env)).publicKey).toBe(first.publicKey);
        expect(permissions).not.toHaveBeenCalled();
        // Explicit verifyPermissions=true forces an uncached check.
        await expect(accountIdentity(env, false, true)).rejects.toThrow(
          "not account-only",
        );
        expect(permissions).toHaveBeenCalledOnce();
        // Default runtime accountIdentity verifies permissions on cache miss / new process (ARCH-042).
        clearVerifiedPathPermissionsCache();
        await expect(accountIdentity(env)).rejects.toThrow("not account-only");
        expect(permissions).toHaveBeenCalledTimes(2);
      } finally {
        permissions.mockRestore();
      }
      const second = await accountIdentity(
        { ...env, IPAB_STATE_DIR: join(home, "other-state") },
        true,
      );
      expect(
        first.publicKey === second.publicKey &&
          first.privateKey === second.privateKey,
      ).toBe(true);
      const file = join(home, ".ipab", "identity", "key.json");
      const backup = `${file}.backup`;
      await rename(file, backup);
      await expect(accountIdentity(env, true)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await writeFile(file, "invalid credential data", { mode: 0o600 });
      await secureNew(file);
      await expect(readIdentityFile(file)).rejects.toThrow(
        "Invalid credential encoding",
      );
      const other = await generateKeyPair();
      await writeFile(
        file,
        JSON.stringify({
          publicKey: other.publicRaw,
          privateKey: first.privateKey,
        }),
      );
      await expect(readIdentityFile(file)).rejects.toThrow("do not match");
      await rm(file);
      await rename(backup, file);
      expect((await accountIdentity(env)).publicKey === first.publicKey).toBe(
        true,
      );
      await expect(
        readIdentityFile(join(home, ".ipab", "identity")),
      ).rejects.toThrow("regular");
    } finally {
      await rm(home, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  },
);

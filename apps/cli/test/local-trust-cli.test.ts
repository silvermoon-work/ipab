import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HostError,
  type Authority,
  type Evidence,
  type Verdict,
  type WorkbenchClient,
} from "@ipab/host-client";
import { runCli, type IO } from "../src/cli.js";
import {
  DECISION_JWS_TYP,
  ROSTER_JWS_TYP,
  computeEd25519KeyId,
  derivePublicJwkFromPrivate,
  formatHostRunCommand,
  formatNextHostRunCommand,
  formatU64,
  generateEd25519Keypair,
  parseDecisionPayload,
  parseEd25519PrivateJwk,
  parseEd25519PublicJwk,
  parseInstalledRosterUnverified,
  parseRosterPayload,
  parseU64,
  signEd25519Jws,
  validateAuthorityMetadata,
  verifyEd25519Jws,
  verifyInstalledRoster,
} from "../src/cli/local-trust-crypto.js";
import {
  runTrustDecision,
  runTrustEnroll,
} from "../src/cli/local-trust-commands.js";
import {
  HOT_PRIVATE_FILENAME,
  ROOT_PRIVATE_FILENAME,
  ROOT_PUBLIC_FILENAME,
  initLocalTrustStore,
  localTrustDirPath,
  readCounterHighWaterMark,
  readLocalTrustHotPrivate,
  readLocalTrustPublicRoot,
  readLocalTrustRootPrivate,
  withLocalTrustLock,
  writeCounterHighWaterMark,
  type LocalTrustStoreDeps,
} from "../src/cli/local-trust-store.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "ipab-local-trust-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeFakeCid(label: string): Promise<string> {
  const digest = await sha256.digest(Buffer.from(label, "utf8"));
  return CID.createV1(0x55, digest).toString();
}

function createMemoryIO(): {
  io: IO;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      out: (line) => stdout.push(line),
      err: (line) => stderr.push(line),
      tty: false,
      stdoutIsTty: false,
      confirm: () => Promise.resolve(false),
    },
    stdout,
    stderr,
  };
}

function makeWinStubDeps(): {
  deps: LocalTrustStoreDeps;
  calls: Array<{ op: "protect" | "verify"; filePath: string }>;
} {
  const calls: Array<{ op: "protect" | "verify"; filePath: string }> = [];
  return {
    calls,
    deps: {
      platform: "win32",
      ensureSecureDir: async (p) => {
        await mkdir(p, { recursive: true });
        return path.resolve(p);
      },
      protectWindowsFileAcl: (filePath) => {
        calls.push({ op: "protect", filePath });
        return Promise.resolve();
      },
      verifyWindowsFileAcl: (filePath) => {
        calls.push({ op: "verify", filePath });
        return Promise.resolve();
      },
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("local-trust crypto & helpers", { tags: ["unit"] }, () => {
  it("rejects incomplete or inconsistent Ed25519 private key material", () => {
    const root = generateEd25519Keypair();
    const other = generateEd25519Keypair();
    expect(() => parseEd25519PrivateJwk(null)).toThrow(
      expect.objectContaining({ code: "LOCAL_TRUST_INVALID_KEY" }),
    );
    expect(() => parseEd25519PrivateJwk(root.publicJwk)).toThrow(
      expect.objectContaining({ code: "LOCAL_TRUST_INVALID_KEY" }),
    );
    expect(() =>
      derivePublicJwkFromPrivate({ ...root.privateJwk, x: other.publicJwk.x }),
    ).toThrow(expect.objectContaining({ code: "LOCAL_TRUST_INVALID_KEY" }));
    expect(() =>
      derivePublicJwkFromPrivate({ ...root.privateJwk, d: "" }),
    ).toThrow(expect.objectContaining({ code: "LOCAL_TRUST_INVALID_KEY" }));
  });

  it("rejects a truncated EdDSA signature after validating the JWS header", () => {
    const key = generateEd25519Keypair();
    const jws = signEd25519Jws(ROSTER_JWS_TYP, key.keyId, key.privateJwk, {});
    const [header, payload] = jws.split(".");
    const truncated = Buffer.alloc(63).toString("base64url");
    expect(() =>
      verifyEd25519Jws(
        `${header}.${payload}.${truncated}`,
        ROSTER_JWS_TYP,
        key.keyId,
        key.publicJwk,
      ),
    ).toThrow(expect.objectContaining({ code: "LOCAL_TRUST_INVALID_JWS" }));
  });

  it("distinguishes malformed authority, missing roster, and wrong root", () => {
    const key = generateEd25519Keypair();
    const authority: Authority = {
      root: key.keyId,
      generation: "0",
      epoch: "0",
      roster: null,
    };
    expect(() =>
      validateAuthorityMetadata({ ...authority, root: " " }),
    ).toThrow(expect.objectContaining({ code: "LOCAL_TRUST_INVALID_ROSTER" }));
    expect(() =>
      verifyInstalledRoster(authority, "another-root", key.publicJwk),
    ).toThrow(expect.objectContaining({ code: "LOCAL_TRUST_ROOT_MISMATCH" }));
    expect(() =>
      verifyInstalledRoster(authority, key.keyId, key.publicJwk),
    ).toThrow(expect.objectContaining({ code: "LOCAL_TRUST_NOT_ENROLLED" }));
    expect(() =>
      parseInstalledRosterUnverified({ ...authority, roster: "" }),
    ).toThrow(expect.objectContaining({ code: "LOCAL_TRUST_NOT_ENROLLED" }));
    const roster = signEd25519Jws(ROSTER_JWS_TYP, key.keyId, key.privateJwk, {
      root: key.keyId,
      generation: "0",
      epoch: "1",
      members: [],
    });
    expect(() =>
      verifyInstalledRoster({ ...authority, roster }, key.keyId, key.publicJwk),
    ).toThrow(expect.objectContaining({ code: "LOCAL_TRUST_INVALID_ROSTER" }));
  });

  it("preserves device-scoped decisions and distinguishes omitted fields from invalid values", () => {
    const base = {
      root: "root",
      appCid: "app",
      action: "revoke",
      epoch: "1",
      counter: "2",
    };
    expect(parseDecisionPayload(base)).toEqual({ ...base, deviceId: null });
    const scoped = {
      ...base,
      action: "approve",
      deviceId: "dev-1",
      barrier: "3",
    };
    expect(parseDecisionPayload(scoped)).toEqual(scoped);
    for (const invalid of [
      { ...base, deviceId: 5 },
      { ...base, barrier: 3 },
      { ...base, action: "hold" },
    ]) {
      expect(() => parseDecisionPayload(invalid)).toThrow(
        expect.objectContaining({ code: "LOCAL_TRUST_INVALID_DECISION" }),
      );
    }
    expect(formatHostRunCommand("simple-state")).toBe(
      "ipab --state-dir simple-state host run",
    );
  });

  it("generates Ed25519 keypairs, computes RFC 7638 thumbprints, and verifies JWS round-trips", () => {
    const kp = generateEd25519Keypair();
    expect(kp.publicJwk).toEqual({
      kty: "OKP",
      crv: "Ed25519",
      x: kp.publicJwk.x,
    });
    expect("d" in kp.publicJwk).toBe(false);

    const expectedThumbprint = createHash("sha256")
      .update(
        JSON.stringify({
          crv: "Ed25519",
          kty: "OKP",
          x: kp.publicJwk.x,
        }),
      )
      .digest("base64url");
    expect(computeEd25519KeyId(kp.publicJwk)).toBe(expectedThumbprint);
    expect(kp.keyId).toBe(expectedThumbprint);

    const parsedPub = parseEd25519PublicJwk(kp.publicJwk, "test pub");
    expect(parsedPub).toEqual(kp.publicJwk);
    const parsedPriv = parseEd25519PrivateJwk(kp.privateJwk, "test priv");
    expect(parsedPriv).toEqual(kp.privateJwk);

    const jws = signEd25519Jws(ROSTER_JWS_TYP, kp.keyId, kp.privateJwk, {
      root: kp.keyId,
      generation: "1",
      epoch: "1",
      members: [{ deviceId: "dev-1", key: kp.publicJwk }],
    });
    const verified = verifyEd25519Jws(
      jws,
      ROSTER_JWS_TYP,
      kp.keyId,
      kp.publicJwk,
      "roster",
    );
    const roster = parseRosterPayload(verified.payload);
    expect(roster.generation).toBe("1");
    expect(roster.members).toHaveLength(1);

    // Rejects wrong typ, wrong kid, tampered signature
    expect(() =>
      verifyEd25519Jws(
        jws,
        DECISION_JWS_TYP,
        kp.keyId,
        kp.publicJwk,
        "decision",
      ),
    ).toThrow(/typ/i);
    expect(() =>
      verifyEd25519Jws(
        jws,
        ROSTER_JWS_TYP,
        "other-kid",
        kp.publicJwk,
        "roster",
      ),
    ).toThrow(/key id/i);
    const parts = jws.split(".");
    const sigBytes = Buffer.from(parts[2]!, "base64url");
    sigBytes[0] = (sigBytes[0] ?? 0) ^ 0xff;
    const tampered = `${parts[0]}.${parts[1]}.${sigBytes.toString("base64url")}`;
    expect(() =>
      verifyEd25519Jws(
        tampered,
        ROSTER_JWS_TYP,
        kp.keyId,
        kp.publicJwk,
        "roster",
      ),
    ).toThrow(/signature/i);
    expect(() =>
      verifyEd25519Jws(
        "not-a-jws",
        ROSTER_JWS_TYP,
        kp.keyId,
        kp.publicJwk,
        "r",
      ),
    ).toThrow(/JWS compact/i);
  });

  it("rejects invalid Ed25519 public/private JWKs and malformed payloads", () => {
    const kp = generateEd25519Keypair();
    expect(() => parseEd25519PublicJwk(kp.privateJwk, "pub")).toThrow(
      /Ed25519 JWK/,
    );
    expect(() =>
      parseEd25519PublicJwk(
        { kty: "EC", crv: "Ed25519", x: kp.publicJwk.x },
        "p",
      ),
    ).toThrow(/Ed25519 JWK/);
    expect(() =>
      parseEd25519PublicJwk({ kty: "OKP", crv: "Ed25519", x: "short" }, "p"),
    ).toThrow(/Ed25519 JWK/);
    expect(() => parseEd25519PrivateJwk(kp.publicJwk, "priv")).toThrow(
      /Ed25519 JWK/,
    );
    expect(() => parseDecisionPayload({ action: "unknown" })).toThrow();
    expect(() =>
      parseRosterPayload({
        root: "r",
        generation: "01",
        epoch: "1",
        members: [],
      }),
    ).toThrow(/canonical non-negative decimal integer/i);
  });

  it("validates u64 boundaries and formats OS-specific nextCommand safely", () => {
    expect(parseU64("0", "c")).toBe(0n);
    expect(parseU64("18446744073709551615", "c")).toBe(18446744073709551615n);
    expect(formatU64(42n, "c")).toBe("42");
    expect(() => parseU64("-1", "c")).toThrow();
    expect(() => parseU64("01", "c")).toThrow();
    expect(() => parseU64("18446744073709551616", "c")).toThrow();
    expect(() => formatU64(18446744073709551616n, "c")).toThrow();

    const winCmd = formatNextHostRunCommand(
      "C:\\Users\\Alice Smith\\ipab's state",
      "C:\\Users\\Alice Smith\\ipab's state\\local-trust\\root.jwk.json",
      "win32",
    );
    expect(winCmd).toContain(
      '--state-dir "C:\\Users\\Alice Smith\\ipab\'s state"',
    );
    expect(winCmd).toContain("--init-trust");

    const posixCmd = formatNextHostRunCommand(
      "/tmp/alice's dir",
      "/tmp/alice's dir/local-trust/root.jwk.json",
      "linux",
    );
    expect(posixCmd).toContain("--state-dir '/tmp/alice'\\''s dir'");
    expect(posixCmd).toContain("--init-trust");
  });
});

describe("local-trust store & ACL hardening", { tags: ["unit"] }, () => {
  it("initializes local-trust store, refuses overwrite, and invokes Windows ACL helper before private key writes", async () => {
    const stateDir = await makeTempDir();
    const { deps, calls } = makeWinStubDeps();

    const res = await initLocalTrustStore(stateDir, deps);
    const dir = localTrustDirPath(stateDir);
    expect(res.trustRoot).toBe(path.join(dir, ROOT_PUBLIC_FILENAME));

    // Ensure Windows ACL helper was invoked (protect + verify) for root private, hot private, and root public
    expect(calls.filter((c) => c.op === "protect").length).toBe(3);
    expect(calls.filter((c) => c.op === "verify").length).toBe(3);
    for (const c of calls) {
      expect(c.filePath.startsWith(dir)).toBe(true);
    }

    // Refuses overwrite
    await expect(initLocalTrustStore(stateDir, deps)).rejects.toMatchObject({
      code: "LOCAL_TRUST_ALREADY_EXISTS",
    });

    // Reads back cleanly
    const pub = await readLocalTrustPublicRoot(stateDir, deps);
    expect(pub.rootKeyId).toBe(res.rootKeyId);
    const rootPriv = await readLocalTrustRootPrivate(stateDir, pub, deps);
    expect(rootPriv.keyId).toBe(res.rootKeyId);
    const hotPriv = await readLocalTrustHotPrivate(stateDir, deps);
    expect(hotPriv.keyId).toBe(res.hotKeyId);
  });

  it("propagates Windows ACL verification errors on private key reads", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    await initLocalTrustStore(stateDir, deps);

    const failingDeps: LocalTrustStoreDeps = {
      platform: "win32",
      ensureSecureDir: (p) => Promise.resolve(path.resolve(p)),
      verifyWindowsFileAcl: () =>
        Promise.reject(new Error("ACL drift detected")),
    };
    await expect(
      readLocalTrustHotPrivate(stateDir, failingDeps),
    ).rejects.toThrow(/ACL drift detected/);
  });

  it("allows only one concurrent Windows initializer and preserves the winner's keys (WI20)", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    let stateEnsureCalls = 0;
    const racingDeps: LocalTrustStoreDeps = {
      ...deps,
      ensureSecureDir: async (p) => {
        const resolved = path.resolve(p);
        if (resolved === path.resolve(stateDir)) {
          stateEnsureCalls += 1;
          await mkdir(resolved, { recursive: true });
          // Yield so both callers pass the lstat pre-check and race on mkdir(dirPath).
          await new Promise((r) => setTimeout(r, 20));
          return resolved;
        }
        return resolved;
      },
    };

    const results = await Promise.allSettled([
      initLocalTrustStore(stateDir, racingDeps),
      initLocalTrustStore(stateDir, racingDeps),
    ]);

    expect(stateEnsureCalls).toBe(2);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "LOCAL_TRUST_ALREADY_EXISTS",
    });

    const winner = (
      fulfilled[0] as PromiseFulfilledResult<{
        rootKeyId: string;
        hotKeyId: string;
      }>
    ).value;
    const pub = await readLocalTrustPublicRoot(stateDir, deps);
    expect(pub.rootKeyId).toBe(winner.rootKeyId);
    const rootPriv = await readLocalTrustRootPrivate(stateDir, pub, deps);
    expect(rootPriv.keyId).toBe(winner.rootKeyId);
    const hotPriv = await readLocalTrustHotPrivate(stateDir, deps);
    expect(hotPriv.keyId).toBe(winner.hotKeyId);
  });

  it("does not delete a concurrently created root.private.jwk.json marker when O_EXCL fails with EEXIST (WI20)", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    const dir = localTrustDirPath(stateDir);
    const rootPrivatePath = path.join(dir, ROOT_PRIVATE_FILENAME);
    const markerContent = '{"marker":"other-initializer"}\n';

    const racingDeps: LocalTrustStoreDeps = {
      ...deps,
      ensureSecureDir: async (p) => {
        const resolved = path.resolve(p);
        await mkdir(resolved, { recursive: true });
        if (resolved === dir) {
          // Simulate another writer creating root.private.jwk.json right before O_EXCL open.
          await writeFile(rootPrivatePath, markerContent, "utf8");
        }
        return resolved;
      },
    };

    await expect(
      initLocalTrustStore(stateDir, racingDeps),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_ALREADY_EXISTS",
    });

    // The pre-existing marker file must NOT be unlinked by failed cleanup.
    expect(await readFile(rootPrivatePath, "utf8")).toBe(markerContent);
  });

  it("reports residual directory when rmdir fails during init rollback without deleting concurrent marker (WI22)", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    const dir = localTrustDirPath(stateDir);
    const rootPrivatePath = path.join(dir, ROOT_PRIVATE_FILENAME);
    const markerContent = '{"marker":"other-initializer"}\n';

    const racingDeps: LocalTrustStoreDeps = {
      ...deps,
      ensureSecureDir: async (p) => {
        const resolved = path.resolve(p);
        await mkdir(resolved, { recursive: true });
        if (resolved === dir) {
          await writeFile(rootPrivatePath, markerContent, "utf8");
        }
        return resolved;
      },
    };

    let caught: unknown;
    try {
      await initLocalTrustStore(stateDir, racingDeps);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(HostError);
    const hostErr = caught as HostError;
    expect(hostErr.code).toBe("LOCAL_TRUST_ALREADY_EXISTS");
    expect(hostErr.message).toContain("already exists");
    expect(hostErr.message).toContain("Rollback incomplete");
    expect(hostErr.message).toContain(dir);
    expect(hostErr.details).toMatchObject({
      rollbackIncomplete: true,
      residualPaths: [dir],
      rollbackFailures: [
        {
          path: dir,
          kind: "directory",
        },
      ],
    });
    const serialized = `${hostErr.message}\n${JSON.stringify(hostErr.details)}`;
    expect(serialized).not.toContain('"kty"');
    expect(serialized).not.toContain("Ed25519");
    expect(await readFile(rootPrivatePath, "utf8")).toBe(markerContent);
  });

  it("reports residual file and directory when unlink fails during init rollback without leaking keys (WI22)", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    const dir = localTrustDirPath(stateDir);
    const rootPrivatePath = path.join(dir, ROOT_PRIVATE_FILENAME);
    const hotPrivatePath = path.join(dir, HOT_PRIVATE_FILENAME);
    const aclError = new Error("ACL protect failed on hot key");

    const failingDeps: LocalTrustStoreDeps = {
      ...deps,
      protectWindowsFileAcl: async (filePath) => {
        if (filePath === hotPrivatePath) {
          throw aclError;
        }
        await deps.protectWindowsFileAcl?.(filePath);
      },
      unlink: async (filePath) => {
        if (filePath === rootPrivatePath) {
          const eacces = new Error(
            "EACCES: permission denied",
          ) as NodeJS.ErrnoException;
          eacces.code = "EACCES";
          throw eacces;
        }
        await unlink(filePath);
      },
    };

    let caught: unknown;
    try {
      await initLocalTrustStore(stateDir, failingDeps);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(HostError);
    const hostErr = caught as HostError;
    expect(hostErr.code).toBe("OPERATION_FAILED");
    expect(hostErr.cause).toBe(aclError);
    expect(hostErr.message).toContain("ACL protect failed on hot key");
    expect(hostErr.message).toContain("Rollback incomplete");
    expect(hostErr.message).toContain(rootPrivatePath);
    expect(hostErr.message).toContain("EACCES");
    expect(hostErr.message).toContain(dir);
    expect(hostErr.details).toMatchObject({
      rollbackIncomplete: true,
      residualPaths: [rootPrivatePath, dir],
      rollbackFailures: [
        { path: rootPrivatePath, kind: "file", code: "EACCES" },
        { path: dir, kind: "directory" },
      ],
    });

    const persistedPrivateKey = JSON.parse(
      await readFile(rootPrivatePath, "utf8"),
    ) as { d: string; x: string };
    const serialized = `${hostErr.message}\n${JSON.stringify(hostErr.details)}`;
    expect(serialized).not.toContain(persistedPrivateKey.d);
    expect(serialized).not.toContain(persistedPrivateKey.x);
  });

  it("rethrows original error unchanged when init rollback succeeds or sees ENOENT (WI22)", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    const dir = localTrustDirPath(stateDir);
    const hotPrivatePath = path.join(dir, HOT_PRIVATE_FILENAME);
    const original = new HostError(
      "Simulated ACL verification error",
      1,
      "LOCAL_TRUST_INSECURE_FILE",
      "state",
    );

    const cleanDeps: LocalTrustStoreDeps = {
      ...deps,
      protectWindowsFileAcl: async (filePath) => {
        if (filePath === hotPrivatePath) {
          throw original;
        }
        await deps.protectWindowsFileAcl?.(filePath);
      },
      unlink: async (filePath) => {
        // Delete file first, then simulate ENOENT on second unlink attempt
        await unlink(filePath);
        await unlink(filePath);
      },
    };

    let caught: unknown;
    try {
      await initLocalTrustStore(stateDir, cleanDeps);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBe(original);
    expect((caught as HostError).message).not.toContain("Rollback incomplete");
    await expect(lstat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces exclusive decision lock and monotonic counter high-water mark", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    const res = await initLocalTrustStore(stateDir, deps);

    // Initial counter is 0n
    expect(
      await readCounterHighWaterMark(
        stateDir,
        res.rootKeyId,
        res.hotKeyId,
        deps,
      ),
    ).toBe(0n);

    // Monotonic update
    await writeCounterHighWaterMark(
      stateDir,
      res.rootKeyId,
      res.hotKeyId,
      5n,
      deps,
    );
    expect(
      await readCounterHighWaterMark(
        stateDir,
        res.rootKeyId,
        res.hotKeyId,
        deps,
      ),
    ).toBe(5n);

    // Refuses rollback
    await expect(
      writeCounterHighWaterMark(
        stateDir,
        res.rootKeyId,
        res.hotKeyId,
        4n,
        deps,
      ),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_COUNTER_REGRESSION",
    });

    // Exclusive lock rejects concurrent entry and releases afterwards
    let lockedDuringCallback = false;
    await withLocalTrustLock(
      stateDir,
      async () => {
        await expect(
          withLocalTrustLock(stateDir, () => Promise.resolve("nested"), deps),
        ).rejects.toMatchObject({ code: "LOCAL_TRUST_BUSY" });
        lockedDuringCallback = true;
      },
      deps,
    );
    expect(lockedDuringCallback).toBe(true);
    // Lock released: re-acquiring succeeds
    const afterRelease = await withLocalTrustLock(
      stateDir,
      () => Promise.resolve("ok"),
      deps,
    );
    expect(afterRelease).toBe("ok");
  });

  it.skipIf(process.platform === "win32")(
    "enforces strict POSIX file modes (0700/0600/0400) and rejects loose permissions on read",
    async () => {
      const stateDir = await makeTempDir();
      await initLocalTrustStore(stateDir);
      const trustDir = localTrustDirPath(stateDir);
      const rootPublicPath = path.join(trustDir, ROOT_PUBLIC_FILENAME);
      const rootPrivatePath = path.join(trustDir, ROOT_PRIVATE_FILENAME);
      const hotPrivatePath = path.join(trustDir, HOT_PRIVATE_FILENAME);
      expect((await lstat(trustDir)).mode & 0o777).toBe(0o700);
      expect((await lstat(rootPublicPath)).mode & 0o777).toBe(0o400);
      expect((await lstat(rootPrivatePath)).mode & 0o777).toBe(0o600);
      expect((await lstat(hotPrivatePath)).mode & 0o777).toBe(0o600);

      await chmod(hotPrivatePath, 0o644);
      await expect(readLocalTrustHotPrivate(stateDir)).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_FILE",
      });
    },
  );
});

describe("pre-target fail-fast CLI validation", { tags: ["unit"] }, () => {
  it("fails fast with exit code 2 when host run --init-trust omits --trust-root", async () => {
    const stateDir = await makeTempDir();
    const { io, stderr } = createMemoryIO();
    const withWorkbench = vi.fn();

    const code = await runCli(
      ["--state-dir", stateDir, "host", "run", "--init-trust"],
      io,
      {},
      { withWorkbench },
    );

    expect(code).toBe(2);
    expect(stderr.join("\n")).toContain("--trust-root");
    expect(stderr.join("\n")).toContain("ipab trust init");
    expect(withWorkbench).not.toHaveBeenCalled();
  });

  it("fails fast with exit code 2 when host run --init-trust passes blank --trust-root", async () => {
    const stateDir = await makeTempDir();
    const { io, stdout } = createMemoryIO();

    const code = await runCli(
      [
        "--state-dir",
        stateDir,
        "host",
        "run",
        "--init-trust",
        "--trust-root",
        "   ",
        "--json",
      ],
      io,
      {},
    );

    expect(code).toBe(2);
    const errObj = JSON.parse(stdout.join("")) as {
      error: { code: string; message: string };
    };
    expect(errObj.error.code).toBe("INVALID_ARGUMENT");
    expect(errObj.error.message).toContain("--trust-root");
  });

  it("fails fast with exit code 2 when host service-spec --init-trust omits --trust-root, and succeeds when provided", async () => {
    const stateDir = await makeTempDir();
    const failIo = createMemoryIO();
    const failCode = await runCli(
      ["--state-dir", stateDir, "host", "service-spec", "--init-trust"],
      failIo.io,
      {},
    );
    expect(failCode).toBe(2);
    expect(failIo.stderr.join("\n")).toContain("--trust-root");

    const okIo = createMemoryIO();
    const okCode = await runCli(
      [
        "--state-dir",
        stateDir,
        "host",
        "service-spec",
        "--platform",
        "linux",
        "--trust-root",
        "/tmp/root.jwk.json",
        "--init-trust",
        "--json",
      ],
      okIo.io,
      {},
    );
    expect(okCode).toBe(0);
    expect(okIo.stdout.join("")).toContain("--trust-root");
    expect(okIo.stdout.join("")).toContain("--init-trust");
  });

  it.each([
    ["trust", "init"],
    ["trust", "enroll"],
    ["trust", "approve", "my-app"],
    ["trust", "revoke", "my-app"],
  ])(
    "rejects --remote with exit code 2 for local-only command %s %s",
    async (...cmdArgs) => {
      const { io, stdout } = createMemoryIO();
      const withWorkbench = vi.fn();

      const code = await runCli(
        ["--remote", "lab", ...cmdArgs, "--json"],
        io,
        {},
        { withWorkbench },
      );

      expect(code).toBe(2);
      const errObj = JSON.parse(stdout.join("")) as {
        error: { code: string; message: string };
      };
      expect(errObj.error.code).toBe("INVALID_ARGUMENT");
      expect(errObj.error.message).toContain("--remote");
      expect(withWorkbench).not.toHaveBeenCalled();
    },
  );
});

describe("local-trust CLI commands orchestration", { tags: ["mock"] }, () => {
  function createMockTrustWorkbench(
    rootKeyId: string,
    appNameToCid: Map<string, string>,
  ) {
    let authority: Authority = {
      root: rootKeyId,
      generation: "0",
      epoch: "0",
      roster: null,
    };
    const recordsByApp = new Map<string, string[]>();
    const trustedByApp = new Map<string, boolean>();
    let revision = 1n;
    let trustUnavailable = false;
    let nextApplyError: Error | null = null;
    let postEvaluateOverride: boolean | null = null;
    const fsStatCalls: string[] = [];

    const client = {
      hostStatus: vi.fn(() =>
        Promise.resolve({
          deviceId: "dev-local-1",
          trustUnavailable,
        }),
      ),
      trustInspect: vi.fn((): Promise<Authority> => Promise.resolve(authority)),
      trustInstall: vi.fn(
        ({ roster }: { roster: string }): Promise<Authority> => {
          const parts = roster.split(".");
          const payload = JSON.parse(
            Buffer.from(parts[1]!, "base64url").toString("utf8"),
          ) as { generation: string; epoch: string };
          authority = {
            root: authority.root,
            generation: payload.generation,
            epoch: payload.epoch,
            roster,
          };
          return Promise.resolve(authority);
        },
      ),
      trustList: vi.fn(
        (params: {
          appCid: string;
          deviceId?: string | null;
          after?: string | null;
          limit?: number;
        }): Promise<Evidence> => {
          const all = recordsByApp.get(params.appCid) ?? [];
          // Paginate 1 record per page to exercise multi-page cursor traversal!
          const start = params.after ? Number(params.after) : 0;
          const slice = all.slice(start, start + 1);
          const next = start + 1 < all.length ? String(start + 1) : null;
          return Promise.resolve({
            epoch: authority.epoch,
            records: slice,
            next,
            revision: revision.toString(),
          });
        },
      ),
      trustEvaluate: vi.fn(({ appCid }: { appCid: string }): Promise<Verdict> =>
        Promise.resolve({
          trusted:
            postEvaluateOverride !== null
              ? postEvaluateOverride
              : (trustedByApp.get(appCid) ?? false),
          epoch: authority.epoch,
          barrier: `barrier-${revision.toString()}`,
        }),
      ),
      trustApply: vi.fn(({ decision }: { decision: string }) => {
        if (nextApplyError) {
          const err = nextApplyError;
          nextApplyError = null;
          return Promise.reject(err);
        }

        const parts = decision.split(".");
        const payload = JSON.parse(
          Buffer.from(parts[1]!, "base64url").toString("utf8"),
        ) as {
          appCid: string;
          action: "approve" | "revoke";
          barrier?: string;
        };
        if (payload.action === "approve") {
          expect(payload.barrier).toBe(`barrier-${revision.toString()}`);
          trustedByApp.set(payload.appCid, true);
        } else {
          expect("barrier" in payload).toBe(false);
          trustedByApp.set(payload.appCid, false);
        }
        const list = recordsByApp.get(payload.appCid) ?? [];
        list.push(decision);
        recordsByApp.set(payload.appCid, list);
        revision += 1n;
        return Promise.resolve({ changed: true });
      }),
      content: {
        inspect: vi.fn(
          ({ target }: { target: { root: string | null; path: string } }) => {
            fsStatCalls.push(target.path);
            const prefix = "/ipab/apps/";
            if (target.path.startsWith(prefix)) {
              const name = target.path.slice(prefix.length);
              const cid = appNameToCid.get(name);
              if (cid) {
                return Promise.resolve({
                  rootCid: cid,
                  cid,
                  node: {
                    kind: "file",
                    size: 100n,
                  },
                });
              }
            }
            return Promise.reject(
              new HostError(`Not found: ${target.path}`, 1, "NOT_FOUND", "fs"),
            );
          },
        ),
      },
    };
    const workbench = client as unknown as WorkbenchClient;

    const withWorkbench = (async <T>(
      _target: unknown,
      fn: (c: WorkbenchClient) => Promise<T>,
    ): Promise<T> => {
      return await fn(workbench);
    }) as NonNullable<
      NonNullable<Parameters<typeof runCli>[3]>["withWorkbench"]
    >;

    return {
      client: workbench,
      mocks: client,
      withWorkbench,
      fsStatCalls,
      setAuthority: (next: Authority) => {
        authority = next;
      },
      setTrustUnavailable: (v: boolean) => {
        trustUnavailable = v;
      },
      setNextApplyError: (err: Error | null) => {
        nextApplyError = err;
      },
      setPostEvaluateOverride: (v: boolean | null) => {
        postEvaluateOverride = v;
      },
    };
  }

  async function prepareDecision() {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    const { rootKeyId, hotKeyId } = await initLocalTrustStore(stateDir, deps);
    const appCid = await makeFakeCid("decision-scan-target");
    const { client, mocks, fsStatCalls } = createMockTrustWorkbench(
      rootKeyId,
      new Map([["decision-app", appCid]]),
    );
    await runTrustEnroll(stateDir, client, deps);
    const { privateJwk } = await readLocalTrustHotPrivate(stateDir, deps);
    return {
      stateDir,
      deps,
      rootKeyId,
      hotKeyId,
      appCid,
      client,
      mocks,
      privateJwk,
      fsStatCalls,
    };
  }

  it("resolves a padded application name once and submits its catalog CID", async () => {
    const { client, appCid, stateDir, deps, fsStatCalls } =
      await prepareDecision();
    await expect(
      runTrustDecision("approve", " \tdecision-app ", stateDir, client, deps),
    ).resolves.toMatchObject({ appCid, trusted: true });
    expect(fsStatCalls).toEqual(["/ipab/apps/decision-app"]);
  });

  it.each([
    [
      "epoch changed",
      { epoch: "2", revision: "5", next: null },
      "LOCAL_TRUST_CONFLICT",
      /epoch changed/u,
    ],
    [
      "revision changed",
      { epoch: "1", revision: "6", next: null },
      "LOCAL_TRUST_CONFLICT",
      /revision changed/u,
    ],
    [
      "cursor repeated",
      { epoch: "1", revision: "5", next: "cursor" },
      "LOCAL_TRUST_PAGINATION_ERROR",
      /cursor did not advance/u,
    ],
  ] as const)(
    "does not sign or advance the counter when evidence enumeration reports %s",
    async (_label, secondPage, code, message) => {
      const { client, mocks, appCid, stateDir, rootKeyId, hotKeyId, deps } =
        await prepareDecision();
      mocks.trustList.mockResolvedValueOnce({
        epoch: "1",
        revision: "5",
        next: "cursor",
        records: [],
      });
      mocks.trustList.mockResolvedValueOnce({ ...secondPage, records: [] });
      const result = runTrustDecision(
        "approve",
        appCid,
        stateDir,
        client,
        deps,
      );
      await expect(result).rejects.toMatchObject({ code });
      await expect(result).rejects.toThrow(message);
      expect(mocks.trustList).toHaveBeenLastCalledWith({
        appCid,
        deviceId: null,
        after: "cursor",
        limit: 16,
      });
      expect(mocks.trustEvaluate).not.toHaveBeenCalled();
      expect(mocks.trustApply).not.toHaveBeenCalled();
      await expect(
        readCounterHighWaterMark(stateDir, rootKeyId, hotKeyId, deps),
      ).resolves.toBe(0n);
    },
  );

  it("uses the highest applicable counter and ignores invalid or differently scoped evidence", async () => {
    const {
      client,
      mocks,
      appCid,
      stateDir,
      rootKeyId,
      hotKeyId,
      privateJwk,
      deps,
    } = await prepareDecision();
    const base = {
      root: rootKeyId,
      epoch: "1",
      appCid,
      deviceId: null,
      action: "revoke",
      counter: "8",
    };
    const signed = (patch: Record<string, unknown>) =>
      signEd25519Jws(DECISION_JWS_TYP, hotKeyId, privateJwk, {
        ...base,
        ...patch,
      });
    await writeCounterHighWaterMark(stateDir, rootKeyId, hotKeyId, 3n, deps);
    mocks.trustList.mockResolvedValueOnce({
      epoch: "1",
      revision: "5",
      next: null,
      records: [
        "invalid-JWS",
        signed({ counter: "not-a-number" }),
        signed({ root: "another-root", counter: "999" }),
        signed({ epoch: "2", counter: "999" }),
        signed({ appCid: await makeFakeCid("other-app"), counter: "999" }),
        signed({ deviceId: "device-only", counter: "999" }),
        signed({}),
        signed({ counter: "4" }),
      ],
    });
    await expect(
      runTrustDecision("approve", appCid, stateDir, client, deps),
    ).resolves.toMatchObject({
      counter: "9",
      trusted: true,
    });
    await expect(
      readCounterHighWaterMark(stateDir, rootKeyId, hotKeyId, deps),
    ).resolves.toBe(9n);
  });

  it("does not reserve a counter or submit a decision if the preflight verdict epoch changed", async () => {
    const { client, mocks, appCid, stateDir, rootKeyId, hotKeyId, deps } =
      await prepareDecision();
    mocks.trustEvaluate.mockResolvedValueOnce({
      trusted: false,
      epoch: "2",
      barrier: "barrier-1",
    });
    await expect(
      runTrustDecision("approve", appCid, stateDir, client, deps),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_CONFLICT",
    });
    expect(mocks.trustApply).not.toHaveBeenCalled();
    await expect(
      readCounterHighWaterMark(stateDir, rootKeyId, hotKeyId, deps),
    ).resolves.toBe(0n);
  });

  it("rejects blank app references and invalid host device IDs before mutating trust", async () => {
    const { client, mocks, appCid, stateDir, deps } = await prepareDecision();
    await expect(
      runTrustDecision("approve", " \t ", stateDir, client, deps),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
    });
    mocks.hostStatus.mockResolvedValueOnce({
      deviceId: " ",
      trustUnavailable: false,
    });
    await expect(
      runTrustDecision("approve", appCid, stateDir, client, deps),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_INVALID_HOST",
    });
    expect(mocks.trustList).not.toHaveBeenCalled();
    expect(mocks.trustApply).not.toHaveBeenCalled();
  });

  it("does not submit a decision from a device missing from the installed roster", async () => {
    const { client, mocks, appCid, stateDir, deps } = await prepareDecision();
    mocks.hostStatus.mockResolvedValueOnce({
      deviceId: "other-device",
      trustUnavailable: false,
    });
    await expect(
      runTrustDecision("revoke", appCid, stateDir, client, deps),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_ROSTER_CONFLICT",
    });
    expect(mocks.trustList).not.toHaveBeenCalled();
    expect(mocks.trustApply).not.toHaveBeenCalled();
  });

  it("runs full init -> enroll (idempotent) -> approve (by name) -> revoke (by CID) -> retry after apply failure without counter reuse", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    const appCid = await makeFakeCid("demo-app-bundle");

    // 1. trust init (offline, never calls withWorkbench)
    const initIo = createMemoryIO();
    const initWithWb = vi.fn();
    const initCode = await runCli(
      ["--state-dir", stateDir, "trust", "init", "--json"],
      initIo.io,
      {},
      { withWorkbench: initWithWb, localTrustStoreDeps: deps },
    );
    expect(initCode).toBe(0);
    expect(initWithWb).not.toHaveBeenCalled();
    const initOut = JSON.parse(initIo.stdout.join("")) as {
      trustRoot: string;
      rootKeyId: string;
      hotKeyId: string;
      nextCommand: string;
    };
    expect(initOut.trustRoot).toBe(
      path.join(localTrustDirPath(stateDir), ROOT_PUBLIC_FILENAME),
    );
    expect(initOut.nextCommand).toContain("--init-trust");

    const mock = createMockTrustWorkbench(
      initOut.rootKeyId,
      new Map([["demo-app", appCid]]),
    );

    // 2. trust approve before enroll -> fails with LOCAL_TRUST_NOT_ENROLLED
    const preEnrollIo = createMemoryIO();
    const preEnrollCode = await runCli(
      ["--state-dir", stateDir, "trust", "approve", appCid, "--json"],
      preEnrollIo.io,
      {},
      { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
    );
    expect(preEnrollCode).toBe(1);
    expect(preEnrollIo.stdout.join("")).toContain("LOCAL_TRUST_NOT_ENROLLED");

    // 3. trust enroll (first time -> changed: true)
    const enroll1Io = createMemoryIO();
    const enroll1Code = await runCli(
      ["--state-dir", stateDir, "trust", "enroll", "--json"],
      enroll1Io.io,
      {},
      { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
    );
    expect(enroll1Code).toBe(0);
    expect(JSON.parse(enroll1Io.stdout.join(""))).toEqual({
      deviceId: "dev-local-1",
      generation: "1",
      epoch: "1",
      changed: true,
    });

    // 4. Delete root.private.jwk.json to prove idempotent enroll + approve/revoke NEVER read cold root private key!
    await unlink(path.join(localTrustDirPath(stateDir), ROOT_PRIVATE_FILENAME));

    const enroll2Io = createMemoryIO();
    const enroll2Code = await runCli(
      ["--state-dir", stateDir, "trust", "enroll", "--json"],
      enroll2Io.io,
      {},
      { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
    );
    expect(enroll2Code).toBe(0);
    expect(JSON.parse(enroll2Io.stdout.join(""))).toEqual({
      deviceId: "dev-local-1",
      generation: "1",
      epoch: "1",
      changed: false,
    });

    // 5. trust approve by App name
    const approveIo = createMemoryIO();
    const approveCode = await runCli(
      ["--state-dir", stateDir, "trust", "approve", "demo-app", "--json"],
      approveIo.io,
      {},
      { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
    );
    expect(approveCode).toBe(0);
    expect(JSON.parse(approveIo.stdout.join(""))).toMatchObject({
      appCid,
      action: "approve",
      counter: "1",
      epoch: "1",
      trusted: true,
    });
    expect(mock.fsStatCalls).toContain("/ipab/apps/demo-app");

    // 6. Simulate trustApply failure on revoke -> counter 2 is persisted before apply and NOT reused on retry!
    mock.setNextApplyError(new HostError("transient transport failure"));
    const failedRevokeIo = createMemoryIO();
    const failedRevokeCode = await runCli(
      ["--state-dir", stateDir, "trust", "revoke", appCid, "--json"],
      failedRevokeIo.io,
      {},
      { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
    );
    expect(failedRevokeCode).toBe(1);

    // Retry revoke by raw CID (must NOT query /ipab/apps)
    const statCountBefore = mock.fsStatCalls.length;
    const revokeIo = createMemoryIO();
    const revokeCode = await runCli(
      ["--state-dir", stateDir, "trust", "revoke", appCid, "--json"],
      revokeIo.io,
      {},
      { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
    );
    expect(revokeCode).toBe(0);
    expect(mock.fsStatCalls.length).toBe(statCountBefore);
    expect(JSON.parse(revokeIo.stdout.join(""))).toMatchObject({
      appCid,
      action: "revoke",
      counter: "3",
      epoch: "1",
      trusted: false,
    });

    // 7. Re-approve exercises multi-page trustList (2 existing records, 1 per page) -> counter 4
    const reApproveIo = createMemoryIO();
    const reApproveCode = await runCli(
      ["--state-dir", stateDir, "trust", "approve", appCid, "--json"],
      reApproveIo.io,
      {},
      { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
    );
    expect(reApproveCode).toBe(0);
    expect(JSON.parse(reApproveIo.stdout.join(""))).toMatchObject({
      appCid,
      action: "approve",
      counter: "4",
      epoch: "1",
      trusted: true,
    });
  });

  it("rejects root mismatch, conflicting roster, trustUnavailable, and post-apply verdict conflict", async () => {
    const stateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();
    const init = await initLocalTrustStore(stateDir, deps);
    const appCid = await makeFakeCid("conflict-app");

    // trustUnavailable
    const mock = createMockTrustWorkbench(init.rootKeyId, new Map());
    mock.setTrustUnavailable(true);
    const unavailIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "enroll", "--json"],
        unavailIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(1);
    expect(unavailIo.stdout.join("")).toContain("TRUST_UNAVAILABLE");
    mock.setTrustUnavailable(false);

    // Root mismatch
    mock.setAuthority({
      root: "different-root-key-id",
      generation: "0",
      epoch: "0",
      roster: null,
    });
    const mismatchIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "enroll", "--json"],
        mismatchIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(1);
    expect(mismatchIo.stdout.join("")).toContain("LOCAL_TRUST_ROOT_MISMATCH");

    // Conflicting roster (signed by same root, but different deviceId)
    const pub = await readLocalTrustPublicRoot(stateDir, deps);
    const rootPriv = await readLocalTrustRootPrivate(stateDir, pub, deps);
    const otherHot = generateEd25519Keypair();
    const conflictingRoster = signEd25519Jws(
      ROSTER_JWS_TYP,
      rootPriv.keyId,
      rootPriv.privateJwk,
      {
        root: rootPriv.keyId,
        generation: "1",
        epoch: "1",
        members: [{ deviceId: "other-device", key: otherHot.publicJwk }],
      },
    );
    mock.setAuthority({
      root: init.rootKeyId,
      generation: "1",
      epoch: "1",
      roster: conflictingRoster,
    });
    const conflictEnrollIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "enroll", "--json"],
        conflictEnrollIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(1);
    expect(conflictEnrollIo.stdout.join("")).toContain(
      "LOCAL_TRUST_ROSTER_CONFLICT",
    );

    // Install matching roster, then trigger post-apply verdict conflict
    const hotPriv = await readLocalTrustHotPrivate(stateDir, deps);
    const matchingRoster = signEd25519Jws(
      ROSTER_JWS_TYP,
      rootPriv.keyId,
      rootPriv.privateJwk,
      {
        root: rootPriv.keyId,
        generation: "1",
        epoch: "1",
        members: [{ deviceId: "dev-local-1", key: hotPriv.publicJwk }],
      },
    );
    mock.setAuthority({
      root: init.rootKeyId,
      generation: "1",
      epoch: "1",
      roster: matchingRoster,
    });
    mock.setPostEvaluateOverride(false);
    const verdictConflictIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "approve", appCid, "--json"],
        verdictConflictIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(1);
    expect(verdictConflictIo.stdout.join("")).toContain(
      "LOCAL_TRUST_VERDICT_CONFLICT",
    );
  });

  it.each([["enroll"], ["approve", "my-app"], ["revoke", "my-app"]])(
    "preserves HOST_NOT_RUNNING and suggests same --state-dir, --trust-root, and --init-trust when trust is initialized for trust %s (human & --json) (WI21/WI34)",
    async (...subArgs) => {
      const stateDir = await makeTempDir();
      const absStateDir = path.resolve(stateDir);
      const expectedTrustRoot = path.join(
        localTrustDirPath(absStateDir),
        ROOT_PUBLIC_FILENAME,
      );
      const { deps } = makeWinStubDeps();

      // Initialize local trust so root.jwk.json exists in stateDir
      const initIo = createMemoryIO();
      expect(
        await runCli(
          ["--state-dir", stateDir, "trust", "init", "--json"],
          initIo.io,
          {},
          { localTrustStoreDeps: deps },
        ),
      ).toBe(0);

      const stoppedWorkbench = <T>(): Promise<T> => {
        return Promise.reject<T>(
          new HostError(
            `L1 host is not running for state directory "${absStateDir}". Start it with "ipab host run".`,
            1,
            "HOST_NOT_RUNNING",
            "state",
            { targetKind: "local", stateDir: absStateDir },
          ),
        );
      };

      // Human output
      const humanIo = createMemoryIO();
      const humanCode = await runCli(
        ["--state-dir", stateDir, "trust", ...subArgs],
        humanIo.io,
        {},
        { withWorkbench: stoppedWorkbench, localTrustStoreDeps: deps },
      );
      expect(humanCode).toBe(1);
      const humanErr = humanIo.stderr.join("\n");
      expect(humanErr).toContain(absStateDir);
      expect(humanErr).toContain("--trust-root");
      expect(humanErr).toContain(expectedTrustRoot);
      expect(humanErr).toContain("--init-trust");

      // JSON output
      const jsonIo = createMemoryIO();
      const jsonCode = await runCli(
        ["--state-dir", stateDir, "trust", ...subArgs, "--json"],
        jsonIo.io,
        {},
        { withWorkbench: stoppedWorkbench, localTrustStoreDeps: deps },
      );
      expect(jsonCode).toBe(1);
      const parsed = JSON.parse(jsonIo.stdout.join("")) as {
        error: {
          code: string;
          message: string;
          details?: {
            stateDir?: string;
            trustRoot?: string;
            nextCommand?: string;
          };
        };
      };
      expect(parsed.error.code).toBe("HOST_NOT_RUNNING");
      expect(parsed.error.message).toContain(absStateDir);
      expect(parsed.error.message).toContain("--trust-root");
      expect(parsed.error.message).toContain(expectedTrustRoot);
      expect(parsed.error.message).toContain("--init-trust");
      expect(parsed.error.details?.stateDir).toBe(absStateDir);
      expect(parsed.error.details?.trustRoot).toBe(expectedTrustRoot);
      expect(parsed.error.details?.nextCommand).toContain("--state-dir");
      expect(parsed.error.details?.nextCommand).toContain("--trust-root");
    },
  );

  it("suggests plain ipab host run without --trust-root when local trust is not initialized or corrupt (WI34)", async () => {
    const stateDir = await makeTempDir();
    const absStateDir = path.resolve(stateDir);

    const stoppedWorkbench = <T>(): Promise<T> =>
      Promise.reject<T>(
        new HostError(
          `L1 host is not running for state directory "${absStateDir}".`,
          1,
          "HOST_NOT_RUNNING",
          "state",
          { targetKind: "local", stateDir: absStateDir },
        ),
      );

    // 1. Uninitialized stateDir: plain `ipab host run --state-dir ...`
    const plainIo = createMemoryIO();
    const plainCode = await runCli(
      ["--state-dir", stateDir, "fs", "ls", "/", "--json"],
      plainIo.io,
      {},
      { withWorkbench: stoppedWorkbench },
    );
    expect(plainCode).toBe(1);
    const plainParsed = JSON.parse(plainIo.stdout.join("")) as {
      error: {
        code: string;
        message: string;
        details?: {
          stateDir?: string;
          trustRoot?: string;
          nextCommand?: string;
        };
      };
    };
    expect(plainParsed.error.code).toBe("HOST_NOT_RUNNING");
    expect(plainParsed.error.details?.stateDir).toBe(absStateDir);
    expect(plainParsed.error.details?.trustRoot).toBeUndefined();
    expect(plainParsed.error.details?.nextCommand).toContain("--state-dir");
    expect(plainParsed.error.details?.nextCommand).not.toContain(
      "--trust-root",
    );
    expect(plainParsed.error.details?.nextCommand).not.toContain(
      "--init-trust",
    );

    // 2. Corrupt local-trust/root.jwk.json: falls back to plain host run + diagnostic hint
    const trustDir = localTrustDirPath(absStateDir);
    await mkdir(trustDir, { recursive: true });
    await writeFile(
      path.join(trustDir, ROOT_PUBLIC_FILENAME),
      "{not-valid-json",
      "utf8",
    );
    const corruptIo = createMemoryIO();
    const corruptCode = await runCli(
      ["--state-dir", stateDir, "fs", "ls", "/", "--json"],
      corruptIo.io,
      {},
      { withWorkbench: stoppedWorkbench },
    );
    expect(corruptCode).toBe(1);
    const corruptParsed = JSON.parse(corruptIo.stdout.join("")) as {
      error: {
        code: string;
        message: string;
        details?: { trustRoot?: string; nextCommand?: string };
      };
    };
    expect(corruptParsed.error.code).toBe("HOST_NOT_RUNNING");
    expect(corruptParsed.error.details?.trustRoot).toBeUndefined();
    expect(corruptParsed.error.details?.nextCommand).not.toContain(
      "--trust-root",
    );
    expect(corruptParsed.error.message).toContain("is missing or invalid");
  });

  it("covers crypto validation edge cases and error branches", () => {
    const kp = generateEd25519Keypair();

    // parseU64 / formatU64 errors
    expect(() => parseU64("", "c")).toThrow();
    expect(() => parseU64("-1", "c")).toThrow();
    expect(() => parseU64("01", "c")).toThrow();
    expect(() => parseU64("18446744073709551616", "c")).toThrow();
    expect(() => formatU64(-1n, "c")).toThrow();
    expect(() => formatU64(18446744073709551616n, "c")).toThrow();

    // parseEd25519PublicJwk / parseEd25519PrivateJwk errors
    expect(() => parseEd25519PublicJwk(null, "k")).toThrow();
    expect(() =>
      parseEd25519PublicJwk({ kty: "RSA", crv: "Ed25519", x: "a" }, "k"),
    ).toThrow();
    expect(() =>
      parseEd25519PublicJwk({ kty: "OKP", crv: "Ed448", x: "a" }, "k"),
    ).toThrow();
    expect(() =>
      parseEd25519PublicJwk({ kty: "OKP", crv: "Ed25519", x: "" }, "k"),
    ).toThrow();
    expect(() =>
      parseEd25519PublicJwk(
        { kty: "OKP", crv: "Ed25519", x: kp.publicJwk.x, d: "secret" },
        "k",
      ),
    ).toThrow();
    expect(() => parseEd25519PrivateJwk(null, "k")).toThrow();
    expect(() => parseEd25519PrivateJwk(kp.publicJwk, "k")).toThrow();

    // verifyEd25519Jws malformed header / wrong alg / wrong typ / bad payload
    const badHeader = `${Buffer.from("not-json").toString("base64url")}.${Buffer.from("{}").toString("base64url")}.AA`;
    expect(() =>
      verifyEd25519Jws(badHeader, ROSTER_JWS_TYP, kp.keyId, kp.publicJwk, "r"),
    ).toThrow();
    const wrongAlg = `${Buffer.from(JSON.stringify({ alg: "RS256", typ: ROSTER_JWS_TYP, kid: kp.keyId })).toString("base64url")}.${Buffer.from("{}").toString("base64url")}.AA`;
    expect(() =>
      verifyEd25519Jws(wrongAlg, ROSTER_JWS_TYP, kp.keyId, kp.publicJwk, "r"),
    ).toThrow();
    const wrongTyp = `${Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "other", kid: kp.keyId })).toString("base64url")}.${Buffer.from("{}").toString("base64url")}.AA`;
    expect(() =>
      verifyEd25519Jws(wrongTyp, ROSTER_JWS_TYP, kp.keyId, kp.publicJwk, "r"),
    ).toThrow();

    // parseRosterPayload / parseDecisionPayload validation errors
    expect(() => parseRosterPayload(null)).toThrow();
    expect(() =>
      parseRosterPayload({
        root: "",
        generation: "1",
        epoch: "1",
        members: [],
      }),
    ).toThrow();
    expect(() =>
      parseRosterPayload({
        root: kp.keyId,
        generation: "1",
        epoch: "1",
        members: "not-array",
      }),
    ).toThrow();
    expect(() =>
      parseRosterPayload({
        root: kp.keyId,
        generation: "1",
        epoch: "1",
        members: [{ deviceId: "", key: kp.publicJwk }],
      }),
    ).toThrow();
    expect(() => parseDecisionPayload(null)).toThrow();
    expect(() =>
      parseDecisionPayload({
        appCid: "",
        deviceId: "d",
        epoch: "1",
        counter: "1",
        action: "approve",
      }),
    ).toThrow();
    expect(() =>
      parseDecisionPayload({
        appCid: "bafy",
        deviceId: "d",
        epoch: "1",
        counter: "1",
        action: "unknown",
      }),
    ).toThrow();

    // formatNextHostRunCommand quoting on win32 vs posix
    expect(
      formatNextHostRunCommand("C:\\My Dir\\state", "k1", "win32"),
    ).toContain("--trust-root k1");
    expect(formatNextHostRunCommand("/tmp/my dir", "k1", "linux")).toContain(
      "'/tmp/my dir'",
    );
  });

  it("covers store corruption, missing initialization, and human-readable CLI output", async () => {
    const emptyStateDir = await makeTempDir();
    const { deps } = makeWinStubDeps();

    // Uninitialized store reads fail with LOCAL_TRUST_NOT_INITIALIZED
    await expect(
      readLocalTrustPublicRoot(emptyStateDir, deps),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_NOT_INITIALIZED",
    });
    await expect(
      readLocalTrustHotPrivate(emptyStateDir, deps),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_NOT_INITIALIZED",
    });
    await expect(
      withLocalTrustLock(emptyStateDir, () => Promise.resolve("x"), deps),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_NOT_INITIALIZED" });

    // Partial / corrupt store refuses init and read
    const partialStateDir = await makeTempDir();
    const partialTrustDir = localTrustDirPath(partialStateDir);
    await mkdir(partialTrustDir, { recursive: true });
    await writeFile(
      path.join(partialTrustDir, ROOT_PUBLIC_FILENAME),
      "{bad-json",
      "utf8",
    );
    await expect(
      initLocalTrustStore(partialStateDir, deps),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_ALREADY_EXISTS",
    });
    await expect(
      readLocalTrustPublicRoot(partialStateDir, deps),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_INVALID_KEY" });

    // Human-readable output for trust init, enroll, approve, revoke
    const stateDir = await makeTempDir();
    const initIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "init"],
        initIo.io,
        {},
        { localTrustStoreDeps: deps },
      ),
    ).toBe(0);
    expect(initIo.stdout.join("\n")).toContain(
      "Initialized local development trust store:",
    );
    expect(initIo.stdout.join("\n")).toContain("host run --trust-root");

    const pub = await readLocalTrustPublicRoot(stateDir, deps);
    const appCid = await makeFakeCid("human-app");
    const mock = createMockTrustWorkbench(
      pub.rootKeyId,
      new Map([["human-app", appCid]]),
    );

    const enrollIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "enroll"],
        enrollIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(0);
    expect(enrollIo.stdout.join("\n")).toContain("Enrolled device");

    // Idempotent human-readable re-enroll
    const reEnrollIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "enroll"],
        reEnrollIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(0);
    expect(reEnrollIo.stdout.join("\n")).toContain("already enrolled");

    // Human-readable approve & revoke
    const approveIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "approve", "human-app"],
        approveIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(0);
    expect(approveIo.stdout.join("\n")).toContain("Approved");

    const revokeIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "revoke", appCid],
        revokeIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(0);
    expect(revokeIo.stdout.join("\n")).toContain("Revoked");

    // App name not found
    const missingAppIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "approve", "no-such-app", "--json"],
        missingAppIo.io,
        {},
        { withWorkbench: mock.withWorkbench, localTrustStoreDeps: deps },
      ),
    ).toBe(1);
    expect(missingAppIo.stdout.join("")).toContain("NOT_FOUND");
  });

  it.skipIf(process.platform !== "win32")(
    "enforces real Windows PowerShell ACL protect and verify on win32",
    async () => {
      const parentDir = await makeTempDir();
      const stateDir = path.join(parentDir, "state");
      const init = await initLocalTrustStore(stateDir);
      expect(init.rootKeyId).toBeTruthy();
      const pub = await readLocalTrustPublicRoot(stateDir);
      expect(pub.rootKeyId).toBe(init.rootKeyId);
      const rootPriv = await readLocalTrustRootPrivate(stateDir, pub);
      expect(rootPriv.keyId).toBe(init.rootKeyId);
      const hotPriv = await readLocalTrustHotPrivate(stateDir);
      expect(hotPriv.keyId).toBe(init.hotKeyId);
      await writeCounterHighWaterMark(
        stateDir,
        init.rootKeyId,
        init.hotKeyId,
        2n,
      );
      expect(
        await readCounterHighWaterMark(stateDir, init.rootKeyId, init.hotKeyId),
      ).toBe(2n);
      // Writing a lower counter refuses to move the high-water mark backwards
      await expect(
        writeCounterHighWaterMark(stateDir, init.rootKeyId, init.hotKeyId, 1n),
      ).rejects.toMatchObject({ code: "LOCAL_TRUST_COUNTER_REGRESSION" });
      expect(
        await readCounterHighWaterMark(stateDir, init.rootKeyId, init.hotKeyId),
      ).toBe(2n);
    },
  );

  it("covers store lock contention, key mismatch, counter corruption, and CLI validation errors", async () => {
    const { deps } = makeWinStubDeps();
    const stateDir = await makeTempDir();

    // Non-directory at local-trust path -> LOCAL_TRUST_INSECURE_DIR
    const badDirState = await makeTempDir();
    await writeFile(path.join(badDirState, "local-trust"), "not-a-dir", "utf8");
    await expect(
      readLocalTrustPublicRoot(badDirState, deps),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_INSECURE_DIR" });

    // Initialize clean store
    const init = await initLocalTrustStore(stateDir, deps);
    const pub = await readLocalTrustPublicRoot(stateDir, deps);

    // Counter file corruption cases
    const countersPath = path.join(stateDir, "local-trust", "counters.json");
    await writeFile(countersPath, "{bad json", "utf8");
    await expect(
      readCounterHighWaterMark(stateDir, init.rootKeyId, init.hotKeyId, deps),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_CORRUPT_STATE" });

    await writeFile(
      countersPath,
      JSON.stringify({ version: 2, counters: {} }),
      "utf8",
    );
    await expect(
      readCounterHighWaterMark(stateDir, init.rootKeyId, init.hotKeyId, deps),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_CORRUPT_STATE" });

    await writeFile(
      countersPath,
      JSON.stringify({ version: 1, counters: "not-an-object" }),
      "utf8",
    );
    await expect(
      readCounterHighWaterMark(stateDir, init.rootKeyId, init.hotKeyId, deps),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_CORRUPT_STATE" });

    await writeFile(
      countersPath,
      JSON.stringify({
        version: 1,
        counters: { [`${init.rootKeyId}:${init.hotKeyId}`]: "not-a-u64" },
      }),
      "utf8",
    );
    await expect(
      readCounterHighWaterMark(stateDir, init.rootKeyId, init.hotKeyId, deps),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_INVALID_U64" });

    // Clean counter write + regression guard
    await unlink(countersPath);
    await writeCounterHighWaterMark(
      stateDir,
      init.rootKeyId,
      init.hotKeyId,
      5n,
      deps,
    );
    await expect(
      writeCounterHighWaterMark(
        stateDir,
        init.rootKeyId,
        init.hotKeyId,
        3n,
        deps,
      ),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_COUNTER_REGRESSION" });
    expect(
      await readCounterHighWaterMark(
        stateDir,
        init.rootKeyId,
        init.hotKeyId,
        deps,
      ),
    ).toBe(5n);

    // Lock contention
    await withLocalTrustLock(
      stateDir,
      async () => {
        await expect(
          withLocalTrustLock(
            stateDir,
            () => Promise.resolve("unreachable"),
            deps,
          ),
        ).rejects.toMatchObject({ code: "LOCAL_TRUST_BUSY" });
      },
      deps,
    );

    // Root private key mismatch against expected public root
    const otherPair = generateEd25519Keypair();
    await expect(
      readLocalTrustRootPrivate(
        stateDir,
        {
          trustRootPath: pub.trustRootPath,
          rootPublicJwk: otherPair.publicJwk,
          rootKeyId: otherPair.keyId,
        },
        deps,
      ),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_KEY_MISMATCH" });

    // CLI validation errors: root key mismatch against host status
    const mismatchedMock = createMockTrustWorkbench(otherPair.keyId, new Map());
    const mismatchIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", stateDir, "trust", "enroll", "--json"],
        mismatchIo.io,
        {},
        {
          withWorkbench: mismatchedMock.withWorkbench,
          localTrustStoreDeps: deps,
        },
      ),
    ).toBe(1);
    expect(mismatchIo.stdout.join("")).toContain("LOCAL_TRUST_ROOT_MISMATCH");

    // CLI validation: trust approve without initialized store
    const emptyState = await makeTempDir();
    const uninitIo = createMemoryIO();
    expect(
      await runCli(
        ["--state-dir", emptyState, "trust", "approve", "my-app", "--json"],
        uninitIo.io,
        {},
        {
          withWorkbench: mismatchedMock.withWorkbench,
          localTrustStoreDeps: deps,
        },
      ),
    ).toBe(1);
    expect(uninitIo.stdout.join("")).toContain("LOCAL_TRUST_NOT_INITIALIZED");
  });
});

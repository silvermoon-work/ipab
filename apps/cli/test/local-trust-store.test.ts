import { EventEmitter } from "node:events";
import path from "node:path";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateEd25519Keypair } from "../src/cli/local-trust-crypto.js";
import {
  COUNTERS_FILENAME,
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

const fs = vi.hoisted(() => ({
  chmod: vi.fn(),
  lstat: vi.fn(),
  mkdir: vi.fn(),
  open: vi.fn(),
  readFile: vi.fn(),
  rename: vi.fn(),
  rmdir: vi.fn(),
  unlink: vi.fn(),
}));
const spawn = vi.hoisted(() => vi.fn());
const ensureSecureDirectory = vi.hoisted(() => vi.fn());
vi.mock(import("node:fs/promises"), async (importOriginal) => ({
  ...(await importOriginal()),
  ...fs,
}));
vi.mock(import("node:child_process"), async (importOriginal) => ({
  ...(await importOriginal()),
  spawn,
}));
vi.mock(import("@ipab/host-client"), async (importOriginal) => ({
  ...(await importOriginal()),
  ensureSecureDirectory,
}));

const stateDir = path.resolve("test-state");
const trustDir = localTrustDirPath(stateDir);
const linux = {
  platform: "linux",
  geteuid: () => 101,
  ensureSecureDir: () => Promise.resolve(stateDir),
} satisfies LocalTrustStoreDeps;
const windows = {
  platform: "win32",
  env: { SystemRoot: "C:\\Windows" },
  ensureSecureDir: (dir: string) => Promise.resolve(dir),
} satisfies LocalTrustStoreDeps;

function errno(code: string | number) {
  return Object.assign(new Error("filesystem failure"), { code });
}

interface FileMetadata {
  directory?: boolean;
  symlink?: boolean;
  mode?: number;
  nlink?: number;
  uid?: number;
}

function fileStat({
  directory = false,
  symlink = false,
  mode = directory ? 0o700 : 0o600,
  nlink = 1,
  uid = 101,
}: FileMetadata = {}) {
  return {
    isFile: () => !directory && !symlink,
    isDirectory: () => directory && !symlink,
    isSymbolicLink: () => symlink,
    mode,
    nlink,
    uid,
  };
}

function fileHandle(stat = fileStat(), content = "") {
  return {
    stat: vi.fn().mockResolvedValue(stat),
    close: vi.fn().mockResolvedValue(undefined),
    chmod: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockResolvedValue(content),
    writeFile: vi.fn().mockResolvedValue(undefined),
    sync: vi.fn().mockResolvedValue(undefined),
    truncate: vi.fn().mockResolvedValue(undefined),
  };
}

function prepareInitialization() {
  fs.lstat.mockRejectedValueOnce(errno("ENOENT"));
}

function fakeHelper() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: { end: vi.fn() },
    kill: vi.fn(),
  });
  spawn.mockReturnValueOnce(child);
  return child;
}

beforeEach(() => {
  vi.resetAllMocks();
  fs.lstat.mockResolvedValue(fileStat({ directory: true }));
  fs.chmod.mockResolvedValue(undefined);
  fs.mkdir.mockResolvedValue(undefined);
  fs.rmdir.mockResolvedValue(undefined);
  fs.unlink.mockResolvedValue(undefined);
  ensureSecureDirectory.mockImplementation((dir: string) =>
    Promise.resolve(dir),
  );
});

describe("local trust POSIX filesystem contract", { tags: ["mock"] }, () => {
  it("publishes the read-only public root only after both private keys are safely written", async () => {
    prepareInitialization();
    const rootPrivate = fileHandle();
    const hotPrivate = fileHandle();
    const publicRoot = fileHandle(fileStat({ mode: 0o400 }));
    fs.open
      .mockResolvedValueOnce(rootPrivate)
      .mockResolvedValueOnce(hotPrivate)
      .mockImplementationOnce(() => {
        expect(rootPrivate.sync).toHaveBeenCalledOnce();
        expect(rootPrivate.close).toHaveBeenCalledOnce();
        expect(hotPrivate.sync).toHaveBeenCalledOnce();
        expect(hotPrivate.close).toHaveBeenCalledOnce();
        return Promise.resolve(publicRoot);
      });

    await expect(initLocalTrustStore(stateDir, linux)).resolves.toMatchObject({
      trustRoot: path.join(trustDir, ROOT_PUBLIC_FILENAME),
    });
    expect(publicRoot.chmod.mock.calls).toEqual([[0o600], [0o400]]);
    expect(publicRoot.close).toHaveBeenCalledOnce();
  });

  it.each([
    ["symlink", { symlink: true }, /Refusing symlink/u],
    ["non-directory", { directory: false }, /Expected a directory/u],
    ["wrong owner", { uid: 102 }, /owned by uid/u],
    ["unsafe mode", { mode: 0o755 }, /insecure permissions/u],
  ] as const)(
    "does not read keys through a %s trust directory",
    async (_label, stat, message) => {
      fs.lstat.mockResolvedValueOnce(fileStat({ directory: true, ...stat }));
      await expect(
        readLocalTrustPublicRoot(stateDir, linux),
      ).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_DIR",
        message: expect.stringMatching(message) as unknown,
      });
      expect(fs.open).not.toHaveBeenCalled();
    },
  );

  it("reports directory inspection failures without creating or reading keys", async () => {
    fs.lstat.mockRejectedValue(errno("EACCES"));
    await expect(
      readLocalTrustPublicRoot(stateDir, linux),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_INSECURE_DIR",
    });
    await expect(initLocalTrustStore(stateDir, linux)).rejects.toMatchObject({
      code: "LOCAL_TRUST_INSECURE_DIR",
    });
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.open).not.toHaveBeenCalled();
  });

  it.each([
    ["ENOENT", "LOCAL_TRUST_NOT_INITIALIZED", /is missing/u],
    ["ELOOP", "LOCAL_TRUST_INSECURE_FILE", /Refusing symlink/u],
    ["EACCES", "LOCAL_TRUST_INSECURE_FILE", /Cannot open/u],
  ] as const)(
    "diagnoses %s while opening a protected key",
    async (error, code, message) => {
      fs.open.mockRejectedValueOnce(errno(error));
      await expect(
        readLocalTrustPublicRoot(stateDir, linux),
      ).rejects.toMatchObject({
        code,
        message: expect.stringMatching(message) as unknown,
      });
    },
  );

  it.each([
    ["directory", { directory: true }, /regular file/u],
    ["multiple links", { nlink: 2 }, /single-link/u],
    ["wrong owner", { uid: 102 }, /owned by uid/u],
    ["unsafe mode", { mode: 0o644 }, /insecure permissions/u],
  ] as const)(
    "does not read a protected key with %s and closes its handle",
    async (_label, stat, message) => {
      const handle = fileHandle(fileStat({ mode: 0o400, ...stat }));
      fs.open.mockResolvedValueOnce(handle);
      await expect(
        readLocalTrustPublicRoot(stateDir, linux),
      ).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_FILE",
        message: expect.stringMatching(message) as unknown,
      });
      expect(handle.readFile).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalledOnce();
    },
  );

  it("rejects a root key id inconsistent with the matching public key", async () => {
    const root = generateEd25519Keypair();
    fs.open.mockResolvedValueOnce(
      fileHandle(fileStat(), JSON.stringify(root.privateJwk)),
    );
    await expect(
      readLocalTrustRootPrivate(
        stateDir,
        {
          rootKeyId: "different-id",
          rootPublicJwk: root.publicJwk,
          trustRootPath: path.join(trustDir, ROOT_PUBLIC_FILENAME),
        },
        linux,
      ),
    ).rejects.toMatchObject({ code: "LOCAL_TRUST_KEY_MISMATCH" });
  });

  it.each([
    ["directory", { directory: true }, /exclusive regular file/u],
    ["multiple links", { nlink: 2 }, /exclusive regular file/u],
    ["wrong owner", { uid: 102 }, /unexpected owner/u],
  ] as const)(
    "rolls back without writing secrets when a newly opened key has %s",
    async (_label, stat, message) => {
      prepareInitialization();
      const handle = fileHandle(fileStat(stat));
      fs.open.mockResolvedValueOnce(handle);
      await expect(initLocalTrustStore(stateDir, linux)).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_FILE",
        message: expect.stringMatching(message) as unknown,
      });
      expect(handle.writeFile).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalledOnce();
      expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(
        path.join(trustDir, ROOT_PRIVATE_FILENAME),
      );
      expect(fs.rmdir).toHaveBeenCalledExactlyOnceWith(trustDir);
    },
  );

  it.each([
    ["permissions changed", { mode: 0o644 }],
    ["link count changed", { nlink: 2 }],
  ] as const)(
    "removes an unpublished key after %s during the write",
    async (_label, stat) => {
      prepareInitialization();
      const handle = fileHandle();
      handle.stat
        .mockResolvedValueOnce(fileStat())
        .mockResolvedValueOnce(fileStat(stat));
      fs.open.mockResolvedValueOnce(handle);
      await expect(initLocalTrustStore(stateDir, linux)).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_FILE",
        message: expect.stringContaining(
          "failed permission verification",
        ) as unknown,
      });
      expect(handle.close).toHaveBeenCalledOnce();
      expect(fs.open).toHaveBeenCalledOnce();
      expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(
        path.join(trustDir, ROOT_PRIVATE_FILENAME),
      );
    },
  );

  it("does not delete another writer's key on a POSIX exclusive-create collision", async () => {
    prepareInitialization();
    fs.open
      .mockResolvedValueOnce(fileHandle())
      .mockRejectedValueOnce(errno("EEXIST"));
    await expect(initLocalTrustStore(stateDir, linux)).rejects.toMatchObject({
      code: "LOCAL_TRUST_ALREADY_EXISTS",
      message: expect.stringContaining(HOT_PRIVATE_FILENAME) as unknown,
    });
    expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(
      path.join(trustDir, ROOT_PRIVATE_FILENAME),
    );
  });

  it("does not roll back a directory that initialization was unable to create", async () => {
    prepareInitialization();
    const failure = errno("EACCES");
    fs.mkdir.mockRejectedValueOnce(failure);
    await expect(initLocalTrustStore(stateDir, linux)).rejects.toBe(failure);
    expect(fs.open).not.toHaveBeenCalled();
    expect(fs.rmdir).not.toHaveBeenCalled();
  });

  it("reports rollback failures with and without errno codes after a write error", async () => {
    prepareInitialization();
    const handle = fileHandle();
    const failure = errno("ENOSPC");
    handle.writeFile.mockRejectedValueOnce(failure);
    fs.open.mockResolvedValueOnce(handle);
    fs.unlink.mockRejectedValueOnce(errno(5));
    fs.rmdir.mockRejectedValueOnce(errno("ENOTEMPTY"));
    await expect(initLocalTrustStore(stateDir, linux)).rejects.toMatchObject({
      code: "OPERATION_FAILED",
      cause: failure,
      details: {
        rollbackIncomplete: true,
        rollbackFailures: [
          { path: path.join(trustDir, ROOT_PRIVATE_FILENAME), kind: "file" },
          { path: trustDir, kind: "directory", code: "ENOTEMPTY" },
        ],
      },
    });
  });

  it("keeps the original write failure if another process already removed the directory", async () => {
    prepareInitialization();
    const failure = errno("EIO");
    fs.open.mockRejectedValueOnce(failure);
    fs.rmdir.mockRejectedValueOnce(errno("ENOENT"));
    await expect(initLocalTrustStore(stateDir, linux)).rejects.toBe(failure);
    expect(fs.unlink).not.toHaveBeenCalled();
    expect(fs.rmdir).toHaveBeenCalledExactlyOnceWith(trustDir);
  });

  it("distinguishes inability to create the decision lock from contention", async () => {
    fs.open.mockRejectedValueOnce(errno("EACCES"));
    const decision = vi.fn<() => Promise<void>>();
    await expect(
      withLocalTrustLock(stateDir, decision, linux),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_LOCK_FAILED",
    });
    expect(decision).not.toHaveBeenCalled();
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  it("closes a decision lock handle when writing lock metadata fails", async () => {
    const handle = fileHandle();
    handle.writeFile.mockRejectedValueOnce(errno("ENOSPC"));
    fs.open.mockResolvedValueOnce(handle);
    const decision = vi.fn<() => Promise<void>>();
    await expect(
      withLocalTrustLock(stateDir, decision, linux),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_LOCK_FAILED",
    });
    expect(handle.close).toHaveBeenCalledOnce();
    expect(decision).not.toHaveBeenCalled();
  });

  it("treats a new counter scope in a populated file as unused", async () => {
    const handle = fileHandle(
      fileStat(),
      '{"version":1,"counters":{"old:hot":"29"}}',
    );
    fs.open.mockResolvedValueOnce(handle);
    await expect(
      readCounterHighWaterMark(stateDir, "new", "hot", linux),
    ).resolves.toBe(0n);
    expect(handle.close).toHaveBeenCalledOnce();
  });

  it("removes the staged counter file when atomic replacement fails", async () => {
    fs.open
      .mockRejectedValueOnce(errno("ENOENT"))
      .mockResolvedValueOnce(fileHandle());
    const failure = errno("EIO");
    fs.rename.mockRejectedValueOnce(failure);
    await expect(
      writeCounterHighWaterMark(stateDir, "root", "hot", 1n, linux),
    ).rejects.toBe(failure);
    const staged: unknown = expect.stringMatching(
      /counters\.json\.\d+\.[a-f0-9]+\.tmp$/u,
    );
    expect(fs.rename).toHaveBeenCalledExactlyOnceWith(
      staged,
      path.join(trustDir, COUNTERS_FILENAME),
    );
    expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(staged);
  });
});

describe("local trust Windows ACL helper boundary", { tags: ["mock"] }, () => {
  const rootPath = path.join(trustDir, ROOT_PUBLIC_FILENAME);

  function prepareRead() {
    fs.lstat
      .mockResolvedValueOnce(fileStat({ directory: true }))
      .mockResolvedValueOnce(fileStat());
  }

  it.each([
    ["symlink", { symlink: true }],
    ["directory", { directory: true }],
    ["multiple links", { nlink: 2 }],
  ] as const)(
    "does not read a key that is a Windows %s",
    async (_label, stat) => {
      fs.lstat
        .mockResolvedValueOnce(fileStat({ directory: true }))
        .mockResolvedValueOnce(fileStat(stat));
      await expect(
        readLocalTrustPublicRoot(stateDir, windows),
      ).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_FILE",
      });
      expect(spawn).not.toHaveBeenCalled();
      expect(fs.readFile).not.toHaveBeenCalled();
    },
  );

  it("reports a Windows key inspection failure instead of treating it as missing", async () => {
    fs.lstat
      .mockResolvedValueOnce(fileStat({ directory: true }))
      .mockRejectedValueOnce(errno("EACCES"));
    await expect(
      readLocalTrustPublicRoot(stateDir, windows),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_INSECURE_FILE",
      message: expect.stringContaining("Cannot inspect") as unknown,
    });
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it("allows reading only after the ACL helper confirms success", async () => {
    prepareRead();
    const pair = generateEd25519Keypair();
    fs.readFile.mockResolvedValueOnce(JSON.stringify(pair.publicJwk));
    const child = fakeHelper();
    child.stdin.end.mockImplementationOnce(() => {
      expect(fs.readFile).not.toHaveBeenCalled();
      child.stdout.write('startup output\r\n{"ok":true}\r\n');
      child.emit("close", 0);
    });
    await expect(
      readLocalTrustPublicRoot(stateDir, windows),
    ).resolves.toMatchObject({ rootKeyId: pair.keyId });
    expect(child.stdin.end).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ op: "verify", filePath: rootPath }),
      "utf8",
    );
    expect(fs.readFile).toHaveBeenCalledExactlyOnceWith(rootPath, "utf8");
  });

  it.each([
    ['{"ok":false,"error":"UNSAFE_OWNER"}', 0, "UNSAFE_OWNER"],
    ['{"ok":false}', 0, "ACL_ERROR"],
    ["invalid helper result", 2, "exited unexpectedly (code=2)"],
  ] as const)(
    "fails closed for helper response %s",
    async (response, exitCode, detail) => {
      prepareRead();
      const child = fakeHelper();
      child.stdin.end.mockImplementationOnce(() => {
        child.stderr.write("private diagnostics");
        child.stdout.write(response);
        child.emit("close", exitCode);
      });
      await expect(
        readLocalTrustPublicRoot(stateDir, windows),
      ).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_FILE",
        message: expect.stringContaining(detail) as unknown,
      });
      expect(fs.readFile).not.toHaveBeenCalled();
    },
  );

  it("reports a Windows launch failure even if close subsequently fires", async () => {
    prepareRead();
    const child = fakeHelper();
    child.stdin.end.mockImplementationOnce(() => {
      child.emit("error", new Error("helper unavailable"));
      child.emit("close", 1);
    });
    await expect(
      readLocalTrustPublicRoot(stateDir, windows),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_INSECURE_FILE",
      message: expect.stringContaining(
        "Failed to run Windows ACL helper",
      ) as unknown,
    });
    expect(fs.readFile).not.toHaveBeenCalled();
  });

  it("kills a hung ACL helper and never reads the key", async () => {
    vi.useFakeTimers();
    try {
      prepareRead();
      const child = fakeHelper();
      const result = expect(
        readLocalTrustHotPrivate(stateDir, windows),
      ).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_FILE",
        message: expect.stringContaining("Timed out") as unknown,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      await result;
      expect(child.kill).toHaveBeenCalledOnce();
      expect(fs.readFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rolls back a new directory when its ACL helper hangs and ignores late process errors", async () => {
    vi.useFakeTimers();
    try {
      prepareInitialization();
      const child = fakeHelper();
      const result = expect(
        initLocalTrustStore(stateDir, { platform: "win32", env: windows.env }),
      ).rejects.toMatchObject({
        code: "LOCAL_TRUST_INSECURE_DIR",
        message: expect.stringContaining(
          "Timed out while verifying Windows ACL for local trust directory",
        ) as unknown,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      child.emit("error", new Error("helper closed after termination"));
      await result;
      expect(child.kill).toHaveBeenCalledOnce();
      expect(fs.open).not.toHaveBeenCalled();
      expect(fs.rmdir).toHaveBeenCalledExactlyOnceWith(trustDir);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the directory-specific ACL diagnostic when initial protection fails", async () => {
    prepareInitialization();
    const child = fakeHelper();
    child.stdin.end.mockImplementationOnce(() => {
      child.stdout.write('{"ok":false,"error":"UNSAFE_DIRECTORY"}');
      child.emit("close", 0);
    });
    await expect(
      initLocalTrustStore(stateDir, { platform: "win32", env: windows.env }),
    ).rejects.toMatchObject({
      code: "LOCAL_TRUST_INSECURE_DIR",
      message: expect.stringContaining(
        "directory failed Windows ACL check",
      ) as unknown,
    });
    expect(child.stdin.end).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ op: "protect-dir", filePath: trustDir }),
      "utf8",
    );
    expect(fs.open).not.toHaveBeenCalled();
    expect(fs.rmdir).toHaveBeenCalledExactlyOnceWith(trustDir);
  });

  it("protects the new trust directory before verification and before any key creation", async () => {
    prepareInitialization();
    const protectionFailure = new Error("could not protect directory");
    const protectWindowsDirAcl = vi
      .fn<(directory: string) => Promise<void>>()
      .mockRejectedValueOnce(protectionFailure);
    const ensureSecureDir = vi.fn(windows.ensureSecureDir);
    await expect(
      initLocalTrustStore(stateDir, {
        ...windows,
        ensureSecureDir,
        protectWindowsDirAcl,
      }),
    ).rejects.toBe(protectionFailure);
    expect(ensureSecureDir).toHaveBeenCalledExactlyOnceWith(stateDir, {
      platform: "win32",
    });
    expect(protectWindowsDirAcl).toHaveBeenCalledExactlyOnceWith(trustDir);
    expect(fs.open).not.toHaveBeenCalled();
    expect(fs.rmdir).toHaveBeenCalledExactlyOnceWith(trustDir);
  });

  it("forwards the directory ACL verifier after protection and stops when verification rejects", async () => {
    prepareInitialization();
    const verifyWindowsDirAcl = vi.fn<(directory: string) => Promise<void>>();
    const protectWindowsDirAcl = vi.fn<(directory: string) => Promise<void>>();
    const failure = new Error("could not verify directory ACL");
    const ensureSecureDir = vi
      .fn<NonNullable<LocalTrustStoreDeps["ensureSecureDir"]>>()
      .mockResolvedValueOnce(stateDir)
      .mockImplementationOnce((dir, options) => {
        expect(dir).toBe(trustDir);
        expect(protectWindowsDirAcl).toHaveBeenCalledExactlyOnceWith(trustDir);
        expect(options?.verifyWindowsAcl).toBe(verifyWindowsDirAcl);
        return Promise.reject(failure);
      });
    await expect(
      initLocalTrustStore(stateDir, {
        ...windows,
        ensureSecureDir,
        protectWindowsDirAcl,
        verifyWindowsDirAcl,
      }),
    ).rejects.toBe(failure);
    expect(fs.open).not.toHaveBeenCalled();
    expect(fs.rmdir).toHaveBeenCalledExactlyOnceWith(trustDir);
  });

  it.each([
    ["access denied", errno("EACCES")],
    ["failed without an errno", new Error("volume went offline")],
  ] as const)(
    "preserves the original Windows file creation error when %s",
    async (_label, failure) => {
      prepareInitialization();
      fs.open.mockRejectedValueOnce(failure);
      await expect(initLocalTrustStore(stateDir, windows)).rejects.toBe(
        failure,
      );
      expect(spawn).not.toHaveBeenCalled();
      expect(fs.unlink).not.toHaveBeenCalled();
      expect(fs.rmdir).toHaveBeenCalledExactlyOnceWith(trustDir);
    },
  );

  it("records an incomplete directory rollback even when the adapters supply no Error codes", async () => {
    prepareInitialization();
    const failure = "directory protection failed";
    const protectWindowsDirAcl = vi
      .fn<(directory: string) => Promise<void>>()
      .mockRejectedValueOnce(failure);
    fs.rmdir.mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(
      initLocalTrustStore(stateDir, {
        ...windows,
        protectWindowsDirAcl,
      }),
    ).rejects.toMatchObject({
      code: "OPERATION_FAILED",
      cause: failure,
      details: {
        rollbackIncomplete: true,
        rollbackFailures: [{ kind: "directory", path: trustDir }],
      },
    });
    expect(fs.unlink).not.toHaveBeenCalled();
  });

  it("does not reopen or write a Windows key replaced during ACL protection", async () => {
    prepareInitialization();
    fs.lstat.mockResolvedValueOnce(fileStat({ nlink: 2 }));
    const handle = fileHandle();
    fs.open.mockResolvedValueOnce(handle);
    const child = fakeHelper();
    child.stdin.end.mockImplementationOnce(() => {
      child.stdout.write('{"ok":true}');
      child.emit("close", 0);
    });
    await expect(initLocalTrustStore(stateDir, windows)).rejects.toMatchObject({
      code: "LOCAL_TRUST_INSECURE_FILE",
      message: expect.stringContaining(
        "integrity check before write",
      ) as unknown,
    });
    expect(fs.open).toHaveBeenCalledOnce();
    expect(handle.writeFile).not.toHaveBeenCalled();
    expect(fs.unlink).toHaveBeenCalledExactlyOnceWith(
      path.join(trustDir, ROOT_PRIVATE_FILENAME),
    );
  });
});

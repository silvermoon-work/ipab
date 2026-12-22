import { dirname, join, resolve } from "node:path";
import type * as FilesModule from "node:fs";
import type * as PathModule from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  admitStateStorageRoot,
  clearVerifiedStateStorageCache,
  diagnoseStateStorageForDoctor,
  formatPosixMode,
  prepareStateStorage,
  openStateStorage,
  tightenStateStoragePermissions,
  verifyStateStorage,
  verifyStateStorageForDoctor,
} from "../src/state-storage.js";
import { getPrivateParent } from "../src/private-parent-cache.js";

const disk = vi.hoisted(() => ({
  entries: new Map<
    string,
    {
      directory: boolean;
      mode: number;
      uid: number;
      nlink: number;
      data: Buffer;
      dev?: number;
      ino?: number;
    }
  >(),
  handles: new Map<number, string>(),
  dirHandles: new Set<number>(),
  lstatPaths: [] as string[],
  openPaths: [] as string[],
  opendirError: undefined as Error | undefined,
  next: 1,
  chmodFails: false,
  platform: "linux",
  canonical: new Map<string, string>(),
  acl: vi.fn<
    (
      root: string,
      entries: string[],
      action: string,
      managed: boolean,
      onVerifiedPrivateDirs?: (names: readonly string[]) => void,
    ) => boolean
  >(),
}));

vi.mock("../src/state-storage-windows.js", () => ({
  windowsStateAccess: disk.acl,
}));
vi.mock("node:path", async (original) => {
  const actual = await original<typeof PathModule>();
  const paths = () => (disk.platform === "win32" ? actual.win32 : actual);
  return {
    ...actual,
    dirname: (path: string) => paths().dirname(path),
    join: (...parts: string[]) => paths().join(...parts),
    resolve: (...parts: string[]) => paths().resolve(...parts),
    relative: (from: string, to: string) => paths().relative(from, to),
    isAbsolute: (path: string) => paths().isAbsolute(path),
    get sep() {
      return paths().sep;
    },
  };
});
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof FilesModule>();
  const prototype = actual.lstatSync(process.cwd());
  function entry(path: string) {
    const found = disk.entries.get(path);
    if (!found)
      throw Object.assign(new Error("Missing fixture path"), {
        code: "ENOENT",
      });
    return found;
  }
  function stat(path: string) {
    const found = entry(path);
    return new Proxy(prototype, {
      get(target, property, receiver) {
        if (property === "isDirectory") return () => found.directory;
        if (property === "isFile") return () => !found.directory;
        if (property === "size") return found.data.length;
        if (property === "mode" || property === "uid" || property === "nlink")
          return found[property];
        if (property === "dev" && found.dev !== undefined) return found.dev;
        if (property === "ino" && found.ino !== undefined) return found.ino;
        const value: unknown = Reflect.get(target, property, receiver);
        return value;
      },
    });
  }
  return {
    ...actual,
    realpathSync: Object.assign(
      (path: string) => disk.canonical.get(path) ?? path,
      { native: (path: string) => disk.canonical.get(path) ?? path },
    ),
    lstatSync(path: string, options?: { throwIfNoEntry?: boolean }) {
      disk.lstatPaths.push(path);
      if (options?.throwIfNoEntry === false && !disk.entries.has(path))
        return undefined;
      return stat(path);
    },
    mkdirSync(path: string) {
      if (!disk.entries.has(path))
        disk.entries.set(path, {
          directory: true,
          mode: 0o700,
          uid: 1,
          nlink: 1,
          data: Buffer.alloc(0),
        });
    },
    readdirSync(path: string) {
      return [...disk.entries.keys()]
        .filter(
          (candidate) => candidate !== path && dirname(candidate) === path,
        )
        .map((candidate) => candidate.slice(path.length + 1));
    },
    opendirSync(path: string) {
      if (disk.opendirError) throw disk.opendirError;
      entry(path);
      const names = [...disk.entries.keys()]
        .filter(
          (candidate) => candidate !== path && dirname(candidate) === path,
        )
        .map((candidate) => candidate.slice(path.length + 1));
      let index = 0;
      const id = disk.next++;
      disk.dirHandles.add(id);
      return {
        readSync() {
          if (index >= names.length) return null;
          return { name: names[index++]! };
        },
        closeSync() {
          disk.dirHandles.delete(id);
        },
      };
    },
    openSync(path: string, flags: string | number) {
      disk.openPaths.push(path);
      if (flags === "wx") {
        if (disk.entries.has(path))
          throw Object.assign(new Error("Existing fixture path"), {
            code: "EEXIST",
          });
        disk.entries.set(path, {
          directory: false,
          mode: 0o666,
          uid: 1,
          nlink: 1,
          data: Buffer.alloc(0),
        });
      }
      entry(path);
      const fd = disk.next++;
      disk.handles.set(fd, path);
      return fd;
    },
    fstatSync(fd: number) {
      return stat(disk.handles.get(fd)!);
    },
    fchmodSync(fd: number, mode: number) {
      if (!disk.chmodFails) entry(disk.handles.get(fd)!).mode = mode;
    },
    closeSync(fd: number) {
      disk.handles.delete(fd);
    },
    readSync(
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ) {
      return entry(disk.handles.get(fd)!).data.copy(
        buffer,
        offset,
        position,
        position + length,
      );
    },
  };
});

describe("cross-platform state storage preflight", { tags: ["mock"] }, () => {
  const root = resolve(".test-work", "posix-preflight", "state");
  const db = join(root, "state.sqlite");
  function put(
    path: string,
    directory: boolean,
    mode = directory ? 0o700 : 0o600,
    data: Buffer = Buffer.alloc(0),
  ) {
    disk.entries.set(path, { directory, mode, uid: 1, nlink: 1, data });
  }
  function managed() {
    put(root, true);
    put(join(root, ".ipab-state-v1"), false);
    put(db, false);
  }
  function page() {
    const bytes = Buffer.alloc(512);
    bytes.write("SQLite format 3\0", "latin1");
    bytes.writeUInt16BE(512, 16);
    bytes.write(
      "CREATE TABLE identity (id TEXT NOT NULL) CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL)",
      100,
      "latin1",
    );
    return bytes;
  }
  beforeEach(() => {
    clearVerifiedStateStorageCache();
    disk.entries.clear();
    disk.handles.clear();
    disk.dirHandles.clear();
    disk.lstatPaths.length = 0;
    disk.openPaths.length = 0;
    disk.opendirError = undefined;
    disk.chmodFails = false;
    disk.platform = "linux";
    disk.canonical.clear();
    disk.acl.mockReset();
    disk.acl.mockImplementation((path, _entries, action) => {
      if (action === "prepare" && !disk.entries.has(path)) put(path, true);
      return false;
    });
    const original = process;
    vi.stubGlobal(
      "process",
      new Proxy(original, {
        get(target, property, receiver) {
          if (property === "platform") return disk.platform;
          if (property === "geteuid") return () => 1;
          const value: unknown = Reflect.get(target, property, receiver);
          return value;
        },
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("validates Windows canonical locations before touching storage", () => {
    disk.platform = "win32";
    for (const path of [
      "C:\\",
      "C:\\fixtures\\state.",
      "C:\\fixtures\\state ",
      "C:\\fixtures\\state:stream",
    ]) {
      expect(() => prepareStateStorage(path)).toThrow("account-only");
      expect(disk.acl).not.toHaveBeenCalled();
    }
    const path = "C:\\fixtures\\state";
    put("C:\\fixtures", true);
    disk.canonical.set("C:\\fixtures", "C:\\other");
    expect(() => prepareStateStorage(path)).toThrow("account-only");
    disk.canonical.clear();
    put(path, true);
    disk.canonical.set(path, "C:\\other\\state");
    expect(() => prepareStateStorage(path)).toThrow("account-only");
    expect(disk.acl).not.toHaveBeenCalled();
  });

  it("accepts Windows 8.3 short-name aliases on regular ancestors while rejecting redirects and reserved aliases", () => {
    disk.platform = "win32";
    const shortParent = "C:\\Users\\LEESCO~1.RED\\AppData\\Local\\Temp";
    const realParent = "C:\\Users\\leescott.REDMOND\\AppData\\Local\\Temp";
    const shortRoot = join(shortParent, "ipab-test", "state");

    const seedRegular = (path: string, ino: number) => {
      disk.entries.set(path, {
        directory: true,
        mode: 0o700,
        uid: 1,
        nlink: 1,
        data: Buffer.alloc(0),
        dev: 1,
        ino,
      });
    };
    seedRegular("C:\\Users", 10);
    seedRegular("C:\\Users\\LEESCO~1.RED", 20);
    seedRegular("C:\\Users\\leescott.REDMOND", 20);
    seedRegular("C:\\Users\\LEESCO~1.RED\\AppData", 30);
    seedRegular("C:\\Users\\LEESCO~1.RED\\AppData\\Local", 40);
    seedRegular(shortParent, 50);
    disk.canonical.set(shortParent, realParent);
    disk.canonical.set(
      "C:\\Users\\LEESCO~1.RED",
      "C:\\Users\\leescott.REDMOND",
    );

    // Nonexistent state directory under a Windows 8.3 short-name ancestor succeeds.
    expect(prepareStateStorage(shortRoot)).toBe(
      join(shortRoot, "state.sqlite"),
    );
    disk.canonical.set(shortRoot, join(realParent, "ipab-test", "state"));
    expect(() => {
      verifyStateStorage(shortRoot);
    }).not.toThrow();

    // Reserved directory accessed via 8.3 short-name alias is still rejected.
    expect(() =>
      prepareStateStorage("C:\\Users\\LEESCO~1.RED", {
        USERPROFILE: "C:\\Users\\leescott.REDMOND",
      }),
    ).toThrow("account-only");

    // Cross-drive / SUBST alias is rejected even if a segment looks like 8.3.
    seedRegular("X:\\Users\\LEESCO~1.RED", 20);
    disk.canonical.set(
      "X:\\Users\\LEESCO~1.RED",
      "C:\\Users\\leescott.REDMOND",
    );
    expect(() => prepareStateStorage("X:\\Users\\LEESCO~1.RED\\state")).toThrow(
      "account-only",
    );

    // Reparse point with an 8.3-shaped name pointing to a different directory (different ino) is rejected.
    disk.entries.get("C:\\Users\\LEESCO~1.RED")!.ino = 999;
    expect(() =>
      prepareStateStorage(join(shortParent, "other", "state")),
    ).toThrow("account-only");

    // Symlink/junction with an 8.3-shaped name (not a directory) is rejected.
    disk.entries.get("C:\\Users\\LEESCO~1.RED")!.ino = 20;
    disk.entries.get("C:\\Users\\LEESCO~1.RED")!.directory = false;
    expect(() =>
      prepareStateStorage(join(shortParent, "other", "state")),
    ).toThrow("account-only");
  });

  it("reinspects Windows state after sealing and refuses repeated or failed ACL repair", () => {
    disk.platform = "win32";
    const path = "C:\\fixtures\\state";
    put(path, true);
    put(join(path, ".ipab-state-v1"), false);
    put(join(path, "state.sqlite"), false);
    disk.acl.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(prepareStateStorage(path)).toBe(join(path, "state.sqlite"));
    expect(disk.acl).toHaveBeenCalledTimes(2);
    expect(() => {
      verifyStateStorage(path);
    }).not.toThrow();
    disk.acl.mockReturnValue(true);
    expect(() => prepareStateStorage(path)).toThrow("account-only");
    disk.acl.mockImplementation(() => {
      throw new Error("ACL unavailable");
    });
    expect(() => prepareStateStorage(path)).toThrow("account-only");
  });

  it("caches only known managed private subdirectories reported by windowsStateAccess", () => {
    disk.platform = "win32";
    const path = "C:\\fixtures\\state-cache";
    const daemonDir = `${path}\\swarm-daemon`;
    const unknownDir = `${path}\\foreign-dir`;
    put(path, true);
    put(`${path}\\.ipab-state-v1`, false);
    put(`${path}\\state.sqlite`, false);
    put(daemonDir, true);
    disk.acl.mockImplementationOnce(
      (_root, _entries, _action, _managed, onVerified) => {
        onVerified?.(["swarm-daemon", "foreign-dir"]);
        return false;
      },
    );
    expect(() => {
      verifyStateStorage(path);
    }).not.toThrow();
    expect(getPrivateParent(daemonDir)).toBeDefined();
    expect(getPrivateParent(daemonDir.toLowerCase())).toBeDefined();
    expect(getPrivateParent(daemonDir.toUpperCase())).toBeDefined();
    expect(getPrivateParent(unknownDir)).toBeUndefined();
  });

  it("checks Windows legacy ownership before adopting an unmarked database", () => {
    disk.platform = "win32";
    const path = "C:\\fixtures\\state";
    put(path, true);
    put(join(path, "state.sqlite"), false, 0o600, page());
    expect(prepareStateStorage(path)).toBe(join(path, "state.sqlite"));
    // 1) owners check for legacy unmarked DB, 2) prepare existing state dir,
    // 3) normalize newly created .ipab-state-v1 marker owner on Windows.
    expect(disk.acl.mock.calls.map((call) => call[2])).toEqual([
      "owners",
      "prepare",
      "prepare",
    ]);
    disk.entries.get(join(path, "state.sqlite"))!.nlink = 2;
    expect(() => prepareStateStorage(path)).toThrow("account-only");
  });

  it("enforces top-level layout and runtime permissions on openStateStorage without repairing permissions (BUG-029 / ARCH-042)", () => {
    // POSIX: clean private state opens; unexpected sibling entry, degraded mode, or foreign owner is rejected without repair.
    disk.platform = "linux";
    put(root, true, 0o700);
    put(join(root, ".ipab-state-v1"), false, 0o600);
    put(join(root, "state.sqlite"), false, 0o600);
    expect(openStateStorage(root)).toBe(join(root, "state.sqlite"));
    expect(disk.dirHandles.size).toBe(0);

    put(join(root, "backup"), false);
    disk.lstatPaths.length = 0;
    disk.openPaths.length = 0;
    expect(() => openStateStorage(root)).toThrow("Unexpected entry");
    expect(disk.lstatPaths).not.toContain(join(root, "backup"));
    expect(disk.openPaths).not.toContain(join(root, "backup"));
    expect(disk.dirHandles.size).toBe(0);
    expect(() => prepareStateStorage(root)).toThrow("Unexpected entry");
    disk.entries.delete(join(root, "backup"));

    disk.entries.get(join(root, "state.sqlite"))!.mode = 0o664;
    expect(() => openStateStorage(root)).toThrow("account-only");
    expect(disk.entries.get(join(root, "state.sqlite"))?.mode).toBe(0o664);

    disk.entries.get(join(root, "state.sqlite"))!.mode = 0o600;
    disk.entries.get(root)!.uid = 2;
    expect(() => openStateStorage(root)).toThrow("account-only");

    // Windows: verifies targeted [marker, state.sqlite] ACL once, caches fingerprint, rejects new unexpected entry even on cache hit without PowerShell.
    disk.entries.clear();
    clearVerifiedStateStorageCache();
    disk.platform = "win32";
    const winPath = "C:\\fixtures\\state";
    put(winPath, true, 0o700);
    put(join(winPath, ".ipab-state-v1"), false, 0o600);
    put(join(winPath, "state.sqlite"), false, 0o600);
    disk.acl.mockReset();
    disk.acl.mockReturnValue(false);
    expect(openStateStorage(winPath)).toBe(join(winPath, "state.sqlite"));
    expect(disk.acl).toHaveBeenCalledTimes(1);
    expect(disk.acl.mock.calls[0]?.[1]).toEqual([
      ".ipab-state-v1",
      "state.sqlite",
    ]);
    // Second open with unchanged stat fingerprint hits cache without spawning ACL preflight.
    expect(openStateStorage(winPath)).toBe(join(winPath, "state.sqlite"));
    expect(disk.acl).toHaveBeenCalledTimes(1);

    // Adding an unexpected or reserved entry after cached success fails closed BEFORE cache return, with zero PowerShell or child lstat/open.
    put(join(winPath, "NUL"), false);
    disk.lstatPaths.length = 0;
    disk.openPaths.length = 0;
    expect(() => openStateStorage(winPath)).toThrow("Unexpected entry");
    expect(disk.acl).toHaveBeenCalledTimes(1);
    expect(disk.lstatPaths).not.toContain(join(winPath, "NUL"));
    expect(disk.openPaths).not.toContain(join(winPath, "NUL"));
    expect(disk.dirHandles.size).toBe(0);
    disk.entries.delete(join(winPath, "NUL"));

    // Cache invalidation or failure rejects fail-closed.
    clearVerifiedStateStorageCache();
    disk.acl.mockImplementationOnce(() => {
      throw new Error("broad ACL");
    });
    expect(() => openStateStorage(winPath)).toThrow("account-only");
  });

  it("admits missing cold roots and retries exact transient Hub registry writes before failing closed (BUG-029)", async () => {
    // Missing cold root is allowed (bootstrap).
    await expect(admitStateStorageRoot(root)).resolves.toBeUndefined();
    expect(disk.dirHandles.size).toBe(0);

    // Enumeration failure on an existing root fails closed (never treated as bootstrap).
    managed();
    disk.opendirError = Object.assign(new Error("EACCES"), { code: "EACCES" });
    await expect(admitStateStorageRoot(root)).rejects.toMatchObject({
      code: "UNSAFE_STATE_STORAGE",
    });
    expect(() => openStateStorage(root)).toThrow("account-only");
    disk.opendirError = undefined;

    // Exact transient Hub write artifacts succeed once cleared within retry budget.
    const tmpName = "hub-swarms.json.123e4567-e89b-42d3-a456-426614174000.tmp";
    const lockName = "hub-swarms.json.lock";
    put(join(root, lockName), false);
    put(join(root, tmpName), false);
    let asyncRetries = 0;
    await expect(
      admitStateStorageRoot(root, process.env, {
        retryDelaysMs: [0, 0, 0],
        sleep: () => {
          asyncRetries++;
          if (asyncRetries === 2) {
            disk.entries.delete(join(root, tmpName));
            disk.entries.delete(join(root, lockName));
          }
          return Promise.resolve();
        },
      }),
    ).resolves.toBeUndefined();
    expect(asyncRetries).toBe(2);
    expect(disk.dirHandles.size).toBe(0);

    // Sync openStateStorage also retries transient Hub writes and fails closed on leftovers.
    put(join(root, tmpName), false);
    let syncRetries = 0;
    expect(
      openStateStorage(root, process.env, {
        retryDelaysMs: [0, 0],
        sleepSync: () => {
          syncRetries++;
          disk.entries.delete(join(root, tmpName));
        },
      }),
    ).toBe(db);
    expect(syncRetries).toBe(1);

    // Persistent leftover transient file fails closed after retry bound (never adopted).
    put(join(root, tmpName), false);
    await expect(
      admitStateStorageRoot(root, process.env, {
        retryDelaysMs: [0, 0],
        sleep: () => Promise.resolve(),
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_STATE_STORAGE" });
    expect(() =>
      openStateStorage(root, process.env, {
        retryDelaysMs: [0],
        sleepSync: () => {},
      }),
    ).toThrow("Unexpected entry");
    disk.entries.delete(join(root, tmpName));

    // Unexpected entry alongside transient fails immediately with zero retries and no child lstat/open.
    put(join(root, tmpName), false);
    put(join(root, "unknown-child"), false);
    const sleepSpy = vi.fn(() => Promise.resolve());
    disk.lstatPaths.length = 0;
    await expect(
      admitStateStorageRoot(root, process.env, {
        retryDelaysMs: [0, 0],
        sleep: sleepSpy,
      }),
    ).rejects.toMatchObject({ code: "UNSAFE_STATE_STORAGE" });
    expect(sleepSpy).not.toHaveBeenCalled();
    expect(disk.lstatPaths).not.toContain(join(root, "unknown-child"));
    expect(disk.dirHandles.size).toBe(0);
  });

  it("keeps strict verifyStateStorage marker-gated while allowing read-only doctor verification of protected unmarked candidates (BUG-031)", () => {
    // POSIX: strict verify rejects unmarked DB; doctor verify returns unmarked-candidate only after exact private mode/owner proof.
    disk.platform = "linux";
    put(root, true, 0o700);
    put(db, false, 0o600, page());
    expect(() => {
      verifyStateStorage(root);
    }).toThrow("account-only");
    expect(verifyStateStorageForDoctor(root)).toBe("unmarked-candidate");
    expect(disk.entries.has(join(root, ".ipab-state-v1"))).toBe(false);

    // Broad permissions on unmarked root fail closed with zero chmod repair.
    disk.entries.get(db)!.mode = 0o644;
    expect(() => verifyStateStorageForDoctor(root)).toThrow("account-only");
    expect(disk.entries.get(db)?.mode).toBe(0o644);
    disk.entries.get(db)!.mode = 0o600;

    // Nonempty marker or missing DB fails closed.
    put(join(root, ".ipab-state-v1"), false, 0o600, Buffer.from("bad"));
    expect(() => verifyStateStorageForDoctor(root)).toThrow("account-only");
    put(join(root, ".ipab-state-v1"), false, 0o600, Buffer.alloc(0));
    expect(verifyStateStorageForDoctor(root)).toBe("marked");
    disk.entries.delete(db);
    expect(() => verifyStateStorageForDoctor(root)).toThrow("account-only");

    // Windows: verifyStateStorageForDoctor runs verify-only ACL check, never prepares or caches.
    disk.entries.clear();
    disk.platform = "win32";
    const winPath = "C:\\fixtures\\legacy-doctor";
    put(winPath, true, 0o700);
    put(join(winPath, "state.sqlite"), false, 0o600, page());
    put(join(winPath, "swarm-daemon"), true, 0o700);
    disk.acl.mockReset();
    disk.acl.mockReturnValue(false);

    expect(() => {
      verifyStateStorage(winPath);
    }).toThrow("account-only");
    expect(verifyStateStorageForDoctor(winPath)).toBe("unmarked-candidate");
    expect(disk.acl).toHaveBeenCalledTimes(1);
    expect(disk.acl.mock.calls[0]?.[2]).toBe("verify");
    expect(disk.acl.mock.calls[0]?.[3]).toBe(false);
    expect(disk.entries.has(join(winPath, ".ipab-state-v1"))).toBe(false);
    expect(getPrivateParent(winPath)).toBeUndefined();
    expect(getPrivateParent(join(winPath, "swarm-daemon"))).toBeUndefined();

    // Failed Windows ACL verify rejects without caching or repairing.
    disk.acl.mockImplementationOnce(() => {
      throw new Error("foreign ACE");
    });
    expect(() => verifyStateStorageForDoctor(winPath)).toThrow("account-only");
  });

  it("enforces 0o700 on swarm-daemon, hub, and hub-cache subdirectories on POSIX (ARCH-042)", () => {
    disk.platform = "linux";
    managed();
    for (const subdir of ["swarm-daemon", "hub", "hub-cache"]) {
      put(join(root, subdir), true, 0o755);
      expect(() => {
        verifyStateStorage(root);
      }).toThrow("account-only");
      expect(prepareStateStorage(root)).toBe(db);
      expect(disk.entries.get(join(root, subdir))?.mode).toBe(0o700);
    }
    expect(() => {
      verifyStateStorage(root);
    }).not.toThrow();
  });

  it("still rejects a linked or malformed initialized database", () => {
    managed();
    disk.entries.get(db)!.nlink = 2;
    expect(() => openStateStorage(root)).toThrow("dedicated");
    disk.entries.get(db)!.nlink = 1;
    disk.entries.get(db)!.directory = true;
    expect(() => openStateStorage(root)).toThrow("dedicated");
    disk.entries.get(db)!.directory = false;
    disk.entries.get(join(root, ".ipab-state-v1"))!.data = Buffer.from("x");
    expect(() => openStateStorage(root)).toThrow("dedicated");
  });

  it("recognizes Swarm daemon and inspection directories without allowing unknown entries or wrong path types", () => {
    for (const platform of ["linux", "win32"]) {
      disk.entries.clear();
      disk.platform = platform;
      const path = platform === "win32" ? "C:\\fixtures\\state" : root;
      put(path, true);
      put(join(path, ".ipab-state-v1"), false);
      put(join(path, "state.sqlite"), false);
      for (const name of ["swarm-daemon", "hub", "hub-cache"])
        put(join(path, name), true);
      expect(() => {
        verifyStateStorage(path);
      }).not.toThrow();
      put(join(path, "unrelated"), true);
      expect(() => {
        verifyStateStorage(path);
      }).toThrow("Unexpected entry");
      disk.entries.delete(join(path, "unrelated"));
      put(join(path, "swarm-daemon"), false);
      expect(() => {
        verifyStateStorage(path);
      }).toThrow("account-only");
    }
  });

  it("allows console-diagnostics.sqlite and its SQLite sidecar files in the state directory", () => {
    for (const platform of ["linux", "win32"]) {
      disk.entries.clear();
      disk.platform = platform;
      const path = platform === "win32" ? "C:\\fixtures\\state" : root;
      put(path, true);
      put(join(path, ".ipab-state-v1"), false);
      put(join(path, "state.sqlite"), false);
      for (const name of [
        "console-diagnostics.sqlite",
        "console-diagnostics.sqlite-wal",
        "console-diagnostics.sqlite-shm",
        "console-diagnostics.sqlite-journal",
      ]) {
        put(join(path, name), false);
      }
      expect(() => {
        verifyStateStorage(path);
      }).not.toThrow();
      expect(prepareStateStorage(path)).toBe(join(path, "state.sqlite"));
    }
  });

  it("creates private files, repairs only managed paths and preserves children", () => {
    expect(prepareStateStorage(root)).toBe(db);
    expect(disk.entries.get(db)?.mode).toBe(0o600);
    put(join(root, "runtime"), true, 0o775);
    put(join(root, "logs"), true, 0o775);
    put(join(root, "logs", "existing.log"), false, 0o644);
    put(join(root, "hub"), true, 0o700);
    disk.entries.get(root)!.mode = 0o775;
    disk.entries.get(db)!.mode = 0o664;
    expect(prepareStateStorage(root)).toBe(db);
    expect(disk.entries.get(root)?.mode).toBe(0o700);
    expect(disk.entries.get(join(root, "runtime"))?.mode).toBe(0o700);
    expect(disk.entries.get(join(root, "logs"))?.mode).toBe(0o700);
    expect(disk.entries.get(join(root, "logs", "existing.log"))?.mode).toBe(
      0o644,
    );
    expect(() => {
      verifyStateStorage(root);
    }).not.toThrow();
    expect(disk.handles.size).toBe(0);
  });

  it("never repairs an ambiguous directory or silently accepts failed chmod", () => {
    put(root, true, 0o755);
    expect(() => prepareStateStorage(root)).toThrow("account-only");
    expect(disk.entries.get(root)?.mode).toBe(0o755);
    managed();
    disk.entries.get(db)!.mode = 0o664;
    expect(() => {
      verifyStateStorage(root);
    }).toThrow("account-only");
    disk.chmodFails = true;
    expect(() => prepareStateStorage(root)).toThrow("account-only");
    expect(disk.handles.size).toBe(0);
    disk.entries.clear();
    expect(() => prepareStateStorage(root)).toThrow("account-only");
    expect(disk.handles.size).toBe(0);
  });

  it("rejects foreign owners, hard links, unknown children and nonempty markers", () => {
    for (const change of [
      () => {
        disk.entries.get(root)!.uid = 2;
      },
      () => {
        disk.entries.get(db)!.nlink = 2;
      },
      () => {
        put(join(root, "foreign"), false);
      },
      () => {
        put(join(root, ".ipab-state-v1"), false, 0o600, Buffer.from("x"));
      },
      () => {
        put(join(root, "logs"), false);
      },
    ]) {
      disk.entries.clear();
      managed();
      change();
      expect(() => prepareStateStorage(root)).toThrow("account-only");
    }
  });

  it("rejects replaceable ancestors but permits a system-owned sticky directory", () => {
    managed();
    const parent = dirname(root);
    put(parent, true, 0o777);
    expect(() => prepareStateStorage(root)).toThrow("account-only");
    disk.entries.get(parent)!.uid = 0;
    disk.entries.get(parent)!.mode = 0o1777;
    expect(prepareStateStorage(root)).toBe(db);
    disk.entries.get(parent)!.uid = 2;
    expect(() => {
      verifyStateStorage(root);
    }).toThrow("account-only");
    put(parent, false);
    expect(() => prepareStateStorage(root)).toThrow("account-only");
  });

  it("requires initialized state for read-only checks and refuses reserved roots", () => {
    expect(() => {
      verifyStateStorage(root);
    }).toThrow("account-only");
    put(root, true);
    expect(() => {
      verifyStateStorage(root);
    }).toThrow("account-only");
    put(join(root, ".ipab-state-v1"), false);
    expect(() => {
      verifyStateStorage(root);
    }).toThrow("account-only");
    expect(() => prepareStateStorage(dirname(resolve(".")))).toThrow(
      "account-only",
    );
    expect(() =>
      prepareStateStorage(root, { HOME: join(root, "home") }),
    ).toThrow("account-only");
  });

  it("recognizes a legacy schema without opening SQLite and rejects malformed pages", () => {
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.alloc(100),
      Buffer.from(page().subarray(0, 100)),
      (() => {
        const bytes = page();
        bytes.writeUInt16BE(513, 16);
        return bytes;
      })(),
      (() => {
        const bytes = page();
        bytes.fill(0, 100);
        return bytes;
      })(),
    ]) {
      disk.entries.clear();
      put(root, true);
      put(db, false, 0o600, bytes);
      expect(() => prepareStateStorage(root)).toThrow("account-only");
    }
    disk.entries.clear();
    put(root, true, 0o775);
    put(db, false, 0o664, page());
    expect(prepareStateStorage(root)).toBe(db);
    expect(disk.entries.get(db)?.mode).toBe(0o600);
    disk.entries.clear();
    const large = Buffer.alloc(65536);
    page().copy(large);
    large.writeUInt16BE(1, 16);
    put(root, true);
    put(db, false, 0o600, large);
    expect(prepareStateStorage(root)).toBe(db);
  });

  it.each([false, true])(
    "recognizes split schema leaves without SQLite (WAL=%s) and rejects invalid children",
    (inWal) => {
      const rootPage = page();
      rootPage.fill(0, 100);
      rootPage[100] = 5;
      rootPage.writeUInt16BE(1, 103);
      rootPage.writeUInt32BE(3, 108);
      rootPage.writeUInt16BE(500, 112);
      rootPage.writeUInt32BE(2, 500);
      const identity = Buffer.alloc(512);
      identity[0] = 13;
      identity.write("CREATE TABLE identity (id TEXT NOT NULL)", 100, "latin1");
      const holds = Buffer.alloc(512);
      holds[0] = 13;
      holds.write(
        "CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL)",
        100,
        "latin1",
      );
      const install = (schemaRoot: Buffer) => {
        disk.entries.clear();
        put(root, true);
        if (!inWal) {
          put(db, false, 0o600, Buffer.concat([schemaRoot, identity, holds]));
        } else {
          const empty = page();
          empty.fill(0, 100);
          empty.writeUInt32BE(1, 28);
          empty[100] = 13;
          put(db, false, 0o600, empty);
          const wal = Buffer.alloc(32 + 3 * (24 + 512));
          wal.writeUInt32BE(0x377f0682, 0);
          wal.writeUInt32BE(512, 8);
          for (const [index, data] of [schemaRoot, identity, holds].entries()) {
            const offset = 32 + index * (24 + 512);
            wal.writeUInt32BE(index + 1, offset);
            data.copy(wal, offset + 24);
          }
          put(`${db}-wal`, false, 0o600, wal);
        }
      };
      install(rootPage);
      expect(prepareStateStorage(root)).toBe(db);
      for (const invalid of [
        (bytes: Buffer) => bytes.writeUInt16BE(110, 112),
        (bytes: Buffer) => bytes.writeUInt32BE(1, 108),
        (bytes: Buffer) => bytes.writeUInt32BE(1000, 108),
      ]) {
        const corrupt = Buffer.from(rootPage);
        invalid(corrupt);
        install(corrupt);
        expect(() => prepareStateStorage(root)).toThrow("account-only");
        expect(disk.handles.size).toBe(0);
      }
    },
  );

  it("accepts a legacy first page only from a matching WAL and rejects corrupt frames", () => {
    const empty = page();
    empty.fill(0, 100);
    empty.writeUInt32BE(1, 28);
    empty[100] = 13;
    put(root, true);
    put(db, false, 0o600, empty);
    expect(() => prepareStateStorage(root)).toThrow("account-only");
    const wal = Buffer.alloc(32 + 24 + 512);
    wal.writeUInt32BE(0x377f0682, 0);
    wal.writeUInt32BE(512, 8);
    wal.writeUInt32BE(1, 32);
    page().copy(wal, 56);
    for (const corrupt of [
      (bytes: Buffer) => bytes.subarray(0, 31),
      (bytes: Buffer) => {
        bytes.writeUInt32BE(0, 0);
        return bytes;
      },
      (bytes: Buffer) => {
        bytes.writeUInt32BE(1024, 8);
        return bytes;
      },
      (bytes: Buffer) => bytes.subarray(0, 40),
      (bytes: Buffer) => {
        bytes[40] = 1;
        return bytes;
      },
      (bytes: Buffer) => bytes.subarray(0, 100),
      (bytes: Buffer) => {
        bytes.writeUInt32BE(2, 32);
        return bytes;
      },
      (bytes: Buffer) => {
        const frames = Buffer.alloc(32 + 128 * (24 + 512));
        bytes.subarray(0, 32).copy(frames);
        for (let i = 0; i < 128; i++)
          frames.writeUInt32BE(2, 32 + i * (24 + 512));
        return frames;
      },
    ]) {
      disk.entries.clear();
      put(root, true);
      put(db, false, 0o600, empty);
      put(`${db}-wal`, false, 0o600, corrupt(Buffer.from(wal)));
      expect(() => prepareStateStorage(root)).toThrow("account-only");
      expect(disk.handles.size).toBe(0);
    }
    disk.entries.clear();
    put(root, true);
    put(db, false, 0o600, empty);
    put(`${db}-wal`, false, 0o600, wal);
    expect(prepareStateStorage(root)).toBe(db);
  });

  it("diagnoses and tightens marker-gated POSIX legacy state permissions without touching unrelated files (GA-01X)", () => {
    managed();
    const diagPath = join(root, "console-diagnostics.sqlite");
    const hubsPath = join(root, "hub-swarms.json");
    const cacheDir = join(root, "hub-cache");
    put(diagPath, false, 0o644, Buffer.from("diag"));
    put(hubsPath, false, 0o664, Buffer.from("{}"));
    put(cacheDir, true, 0o775);
    disk.entries.get(diagPath)!.dev = 10;
    disk.entries.get(diagPath)!.ino = 101;
    disk.entries.get(hubsPath)!.dev = 10;
    disk.entries.get(hubsPath)!.ino = 102;
    disk.entries.get(cacheDir)!.dev = 10;
    disk.entries.get(cacheDir)!.ino = 103;

    const diag = diagnoseStateStorageForDoctor(root);
    expect(diag.kind).toBe("posix-permissions");
    if (diag.kind !== "posix-permissions") return;
    expect(diag.marked).toBe(true);
    expect(
      diag.items.map((item) => [
        item.name,
        formatPosixMode(item.currentMode),
        formatPosixMode(item.targetMode),
      ]),
    ).toEqual([
      ["console-diagnostics.sqlite", "0644", "0600"],
      ["hub-cache", "0775", "0700"],
      ["hub-swarms.json", "0664", "0600"],
    ]);
    // Read-only diagnosis must not mutate modes.
    expect(disk.entries.get(diagPath)!.mode).toBe(0o644);
    expect(disk.entries.get(hubsPath)!.mode).toBe(0o664);
    expect(disk.entries.get(cacheDir)!.mode).toBe(0o775);

    const results = tightenStateStoragePermissions(root, diag.items);
    expect(results.map((r) => [r.item.name, r.status])).toEqual([
      ["console-diagnostics.sqlite", "completed"],
      ["hub-cache", "completed"],
      ["hub-swarms.json", "completed"],
    ]);
    expect(disk.entries.get(diagPath)!.mode).toBe(0o600);
    expect(disk.entries.get(hubsPath)!.mode).toBe(0o600);
    expect(disk.entries.get(cacheDir)!.mode).toBe(0o700);
    expect(disk.entries.get(db)!.mode).toBe(0o600);
    expect(disk.handles.size).toBe(0);

    // Second run is an idempotent no-op.
    expect(diagnoseStateStorageForDoctor(root)).toEqual({
      kind: "ok",
      storageKind: "marked",
    });
    expect(
      tightenStateStoragePermissions(root, diag.items).every(
        (r) => r.status === "skipped",
      ),
    ).toBe(true);
  });

  it("aborts POSIX permission tightening on concurrent inode replacement or fchmod failure and rejects unsafe/unmarked roots (GA-01X)", () => {
    managed();
    const hubsPath = join(root, "hub-swarms.json");
    put(hubsPath, false, 0o664, Buffer.from("{}"));
    disk.entries.get(hubsPath)!.dev = 10;
    disk.entries.get(hubsPath)!.ino = 201;

    const diag = diagnoseStateStorageForDoctor(root);
    expect(diag.kind).toBe("posix-permissions");
    if (diag.kind !== "posix-permissions") return;

    // Simulate concurrent replacement (inode changed) -> must abort without chmod.
    disk.entries.get(hubsPath)!.ino = 202;
    const replaced = tightenStateStoragePermissions(root, diag.items);
    expect(replaced[0]?.status).toBe("failed");
    expect(replaced[0]?.error).toContain("identity changed concurrently");
    expect(disk.entries.get(hubsPath)!.mode).toBe(0o664);

    // Partial/failed fchmodSync -> reports failed and is safe to retry.
    const freshDiag = diagnoseStateStorageForDoctor(root);
    expect(freshDiag.kind).toBe("posix-permissions");
    if (freshDiag.kind !== "posix-permissions") return;
    disk.chmodFails = true;
    const failed = tightenStateStoragePermissions(root, freshDiag.items);
    expect(failed[0]?.status).toBe("failed");
    expect(disk.entries.get(hubsPath)!.mode).toBe(0o664);
    disk.chmodFails = false;
    const retried = tightenStateStoragePermissions(root, freshDiag.items);
    expect(retried[0]?.status).toBe("completed");
    expect(disk.entries.get(hubsPath)!.mode).toBe(0o600);

    // Unmarked root with loose permissions is diagnosed read-only with marked:false and refused by tighten.
    disk.entries.delete(join(root, ".ipab-state-v1"));
    disk.entries.get(hubsPath)!.mode = 0o664;
    const unmarked = diagnoseStateStorageForDoctor(root);
    expect(unmarked.kind).toBe("posix-permissions");
    if (unmarked.kind === "posix-permissions") {
      expect(unmarked.marked).toBe(false);
      expect(() =>
        tightenStateStoragePermissions(root, unmarked.items),
      ).toThrow(/account-only|marker/i);
      expect(disk.entries.get(hubsPath)!.mode).toBe(0o664);
    }

    // Special mode bits, owner-bit expansion (0444), hardlink, wrong UID, and unexpected entries are rejected.
    put(join(root, ".ipab-state-v1"), false, 0o600);
    disk.entries.get(hubsPath)!.mode = 0o2644;
    expect(diagnoseStateStorageForDoctor(root).kind).toBe("unsafe");

    disk.entries.get(hubsPath)!.mode = 0o444;
    expect(diagnoseStateStorageForDoctor(root).kind).toBe("unsafe");

    disk.entries.get(hubsPath)!.mode = 0o664;
    disk.entries.get(hubsPath)!.nlink = 2;
    expect(diagnoseStateStorageForDoctor(root).kind).toBe("unsafe");

    disk.entries.get(hubsPath)!.nlink = 1;
    disk.entries.get(hubsPath)!.uid = 999;
    expect(diagnoseStateStorageForDoctor(root).kind).toBe("unsafe");

    disk.entries.get(hubsPath)!.uid = 1;
    put(join(root, "state.sqlite.bak-20261218"), false, 0o600);
    const unexpectedDiag = diagnoseStateStorageForDoctor(root);
    expect(unexpectedDiag.kind).toBe("unexpected-entries");
  });

  it("produces actionable Windows quarantine guidance for unexpected entries while staying fail-closed (GA-01X)", async () => {
    disk.platform = "win32";
    const winRoot = "C:\\Users\\tester\\AppData\\Local\\ipab";
    put(winRoot, true, 0o700);
    put(`${winRoot}\\.ipab-state-v1`, false, 0o600);
    put(`${winRoot}\\state.sqlite`, false, 0o600);
    put(`${winRoot}\\state.sqlite.bak-20261218-rc-root`, false, 0o600);
    put(`${winRoot}\\silvermoon-state`, true, 0o700);

    const diag = diagnoseStateStorageForDoctor(winRoot, {
      USERPROFILE: "C:\\Users\\tester",
      LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
    });
    expect(diag.kind).toBe("unexpected-entries");
    if (diag.kind !== "unexpected-entries") return;
    expect(diag.entries).toEqual([
      "silvermoon-state",
      "state.sqlite.bak-20261218-rc-root",
    ]);
    expect(diag.message).toContain(JSON.stringify(winRoot));
    expect(diag.message).toContain('"silvermoon-state"');
    expect(diag.message).toContain('"state.sqlite.bak-20261218-rc-root"');
    expect(diag.guidance).toContain("Move-Item -LiteralPath");
    expect(diag.guidance).toContain("-WhatIf");

    await expect(
      admitStateStorageRoot(winRoot, {
        USERPROFILE: "C:\\Users\\tester",
        LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
      }),
    ).rejects.toThrow(/Unexpected entry.*No files were moved or deleted/i);
  });
});

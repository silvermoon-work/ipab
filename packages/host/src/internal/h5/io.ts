import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ensureSecureDirectory, L1EndpointError } from "@ipab/host-client";
import { load } from "koffi";
import { applyPermissions, permissions } from "./permissions.js";
import { demand, json, MigrationError, sha256 } from "./protocol.js";

const windows = process.platform === "win32";
const folded = (value: string) => (windows ? value.toLowerCase() : value);
const limit = 16 * 1024 * 1024;
const maxBytes = 32 * 1024 ** 3;

export async function statMaybe(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function checkPath(
  file: string,
  field: string,
  { allowHardLinks = false } = {},
) {
  const stat = await statMaybe(file);
  if (!stat) {
    const parent = path.dirname(file);
    demand(parent !== file, "PATH_UNAVAILABLE", field);
    await checkPath(parent, field);
    return undefined;
  }
  demand(
    !stat.isSymbolicLink() &&
      folded(await realpath(file)) === folded(file) &&
      (stat.isDirectory() ||
        (stat.isFile() && (allowHardLinks || stat.nlink === 1))),
    "PATH_ALIAS",
    field,
  );
  return stat;
}

export function disjoint(paths: string[]) {
  const sorted = paths.map(folded).sort();
  for (const [i, current] of sorted.entries()) {
    for (const other of sorted.slice(i + 1)) {
      demand(
        other !== current && !other.startsWith(`${current}${path.sep}`),
        "PATH_OVERLAP",
        "plan",
      );
    }
  }
}

export async function protectedDir(dir: string, field: string) {
  demand(
    (await checkPath(dir, field))?.isDirectory(),
    "MISSING_DIRECTORY",
    field,
  );
  await secureDir(dir, field);
}

export async function secureDir(dir: string, field: string) {
  try {
    await ensureSecureDirectory(dir);
  } catch (error) {
    if (error instanceof L1EndpointError)
      throw new MigrationError(error.code, field, { cause: error });
    throw error;
  }
}

export async function newDir(dir: string, field: string, allowEmpty = false) {
  await protectedDir(path.dirname(dir), field);
  const existing = await checkPath(dir, field);
  if (existing) {
    demand(
      allowEmpty && existing.isDirectory() && (await readdir(dir)).length === 0,
      "OUTPUT_EXISTS",
      field,
    );
  } else if (windows) {
    await secureDir(dir, field);
    demand((await readdir(dir)).length === 0, "OUTPUT_EXISTS", field);
  } else {
    await mkdir(dir, { mode: 0o700 });
  }
  await protectedDir(dir, field);
}

export async function readSmall(
  file: string,
  field: string,
  options?: Parameters<typeof checkPath>[2],
) {
  const stat = await checkPath(file, field, options);
  demand(
    stat && stat.isFile() && stat.size <= limit,
    "MISSING_OR_LARGE_FILE",
    field,
  );
  const data = await readFile(file);
  demand(data.length === stat.size, "FILE_CHANGED", field);
  return data;
}

export async function fileDigest(file: string, signal: AbortSignal) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file, {
    signal,
  }) as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    demand(bytes <= maxBytes, "RESOURCE_LIMIT", "file");
    hash.update(chunk);
  }
  return { bytes: String(bytes), sha256: hash.digest("hex") };
}

export async function publish(file: string, value: unknown) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(json(value));
      await handle.sync();
    } finally {
      await handle.close();
    }
    // Atomically publish without replacing an earlier result.
    await link(temporary, file);
  } finally {
    await unlink(temporary);
  }
  if (!windows) {
    const directory = await open(path.dirname(file), constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

export async function saveStream(
  source: Readable,
  destination: string,
  signal: AbortSignal,
) {
  let size = 0;
  await pipeline(
    source,
    new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        callback(
          size <= maxBytes ? null : new MigrationError("RESOURCE_LIMIT", "CAR"),
          chunk,
        );
      },
    }),
    createWriteStream(destination, { flags: "wx", mode: 0o600 }),
    { signal },
  );
  const file = await open(destination, "r+");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

type Release = () => void | Promise<void>;

async function occupancyPath<T>(field: string, probe: () => Promise<T>) {
  try {
    return await probe();
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "syscall" in error &&
      typeof error.syscall === "string"
    )
      throw new MigrationError("BUSY_OR_UNKNOWN", field, { cause: error });
    throw error;
  }
}

async function acquireNative(file: string): Promise<Release> {
  if (windows) {
    const dll = load("kernel32.dll");
    const create = dll.func(
      "intptr_t __stdcall CreateFileW(const char16_t *, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)",
    );
    const close = dll.func("int32_t __stdcall CloseHandle(intptr_t)");
    const handle: unknown = create(
      path.toNamespacedPath(file),
      0x80000000,
      0,
      null,
      3,
      0x00200000,
      null,
    );
    if (
      handle === -1 ||
      handle === -1n ||
      (typeof handle !== "number" && typeof handle !== "bigint")
    ) {
      dll.unload();
      throw new MigrationError("BUSY_OR_UNKNOWN", "kernel.lock");
    }
    return () => {
      const released: unknown = close(handle);
      dll.unload();
      demand(released === 1, "LOCK_RELEASE_FAILED", "kernel.lock");
    };
  }
  demand(
    process.platform === "linux" || process.platform === "darwin",
    "BUSY_OR_UNKNOWN",
    "platform",
  );
  const dll = load(
    process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6",
  );
  const flock = dll.func("int flock(int, int)");
  let handle: FileHandle | undefined;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const locked: unknown = flock(handle.fd, 2 | 4);
    demand(locked === 0, "BUSY_OR_UNKNOWN", "kernel.lock");
    const owned = handle;
    return async () => {
      try {
        await owned.close();
      } finally {
        dll.unload();
      }
    };
  } catch (error) {
    await handle?.close();
    dll.unload();
    throw error;
  }
}

async function probeDatabases(dir: string) {
  const files = ["l1-host.sqlite", path.join("content", "metadata.db")];
  for (const basename of files) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const file = path.join(dir, basename + suffix);
      const stat = await occupancyPath("SQLite occupancy", () =>
        checkPath(file, "SQLite occupancy"),
      );
      if (!stat) continue;
      demand(stat.isFile(), "BUSY_OR_UNKNOWN", "SQLite occupancy");
      if (windows) {
        await (
          await acquireNative(file)
        )();
        continue;
      }
      const mac = process.platform === "darwin";
      const dll = load(mac ? "/usr/lib/libSystem.B.dylib" : "libc.so.6");
      try {
        const fcntl = dll.func("int fcntl(int, int, ...)");
        const query = Buffer.alloc(32);
        // Darwin places l_type after l_pid; Linux places it first.
        const type = mac ? 20 : 0;
        query.writeInt16LE(mac ? 3 : 1, type);
        const handle = await open(
          file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const result: unknown = fcntl(
            handle.fd,
            mac ? 7 : 5,
            "void *",
            query,
          );
          demand(
            result === 0 && query.readInt16LE(type) === 2,
            "BUSY_OR_UNKNOWN",
            "SQLite occupancy",
          );
        } finally {
          await handle.close();
        }
      } finally {
        dll.unload();
      }
    }
  }
}

export async function holdKernels<T>(
  directories: string[],
  callback: () => Promise<T>,
): Promise<T> {
  const held: Release[] = [];
  const kernelLocks: {
    file: string;
    identity: { dev: number; ino: number };
  }[] = [];
  const checkLock = async ({
    file,
    identity,
  }: (typeof kernelLocks)[number]) => {
    const stat = await occupancyPath("kernel.lock", () => lstat(file));
    demand(
      stat.isFile() &&
        stat.size === 0 &&
        stat.nlink === 1 &&
        identity.dev === stat.dev &&
        identity.ino === stat.ino,
      "BUSY_OR_UNKNOWN",
      "kernel.lock",
    );
  };
  try {
    for (const dir of directories) {
      await protectedDir(dir, "kernel state");
      demand(
        !(await statMaybe(path.join(dir, "l1-host.lock"))),
        "BUSY_OR_UNKNOWN",
        "l1-host.lock",
      );
      const file = path.join(dir, "kernel.lock");
      const stat = await occupancyPath("kernel.lock", () =>
        checkPath(file, "kernel.lock"),
      );
      demand(
        stat && stat.isFile() && stat.size === 0,
        "BUSY_OR_UNKNOWN",
        "kernel.lock",
      );
      held.push(await acquireNative(file));
      const lock = { file, identity: stat };
      await checkLock(lock);
      kernelLocks.push(lock);
      await probeDatabases(dir);
    }
    const result = await callback();
    for (const dir of directories) {
      demand(
        !(await statMaybe(path.join(dir, "l1-host.lock"))),
        "BUSY_OR_UNKNOWN",
        "l1-host.lock",
      );
      await probeDatabases(dir);
    }
    for (const lock of kernelLocks) await checkLock(lock);
    return result;
  } finally {
    const results = await Promise.allSettled(
      held.reverse().map(async (release) => {
        await release();
      }),
    );
    demand(
      results.every((result) => result.status === "fulfilled"),
      "LOCK_RELEASE_FAILED",
      "kernel.lock",
    );
  }
}

export async function holdOperation<T>(
  dir: string,
  callback: () => Promise<T>,
): Promise<T> {
  const file = `${dir}.h5.lock`;
  const lock = await open(file, "wx", 0o600);
  try {
    return await callback();
  } finally {
    await lock.close();
    await unlink(file);
  }
}

interface Entry {
  ref: string;
  type: "directory" | "file";
  permissions: ReturnType<typeof permissions>;
  bytes: string;
  sha256: string | null;
}

export async function inventory(
  root: string,
  signal: AbortSignal,
  destination?: string,
) {
  const entries: Entry[] = [];
  let total = 0;
  let encodedSize = 0;
  function add(entry: Entry) {
    encodedSize += Buffer.byteLength(JSON.stringify(entry)) + 48;
    demand(encodedSize <= limit, "RESOURCE_LIMIT", "backup index");
    entries.push(entry);
  }
  async function visit(ref: string) {
    signal.throwIfAborted();
    demand(
      entries.length < 1_000_000 && ref.length <= 4096,
      "RESOURCE_LIMIT",
      "backup",
    );
    const file = path.join(root, ref);
    const copy = destination && path.join(destination, ref);
    const stat = await lstat(file);
    demand(
      !stat.isSymbolicLink() &&
        (stat.isDirectory() || (stat.isFile() && stat.nlink === 1)) &&
        (!process.getuid || process.getuid() === stat.uid),
      "UNSAFE_ENTRY",
      "backup",
    );
    const security = permissions(file, stat);
    if (stat.isDirectory()) {
      add({
        ref,
        type: "directory",
        permissions: security,
        bytes: "0",
        sha256: null,
      });
      if (copy && ref) await mkdir(copy, { mode: 0o700 });
      if (copy) await applyPermissions(copy, security);
      for (const name of (await readdir(file)).sort()) {
        demand(
          !name.includes("\\") &&
            name !== "l1-host.lock" &&
            !/^l1-kernel-\d+\.pid(?:\.tmp)?$/u.test(name),
          "UNSAFE_ENTRY",
          "backup",
        );
        await visit(path.join(ref, name));
      }
    } else {
      total += stat.size;
      demand(total <= maxBytes, "RESOURCE_LIMIT", "backup");
      const kernelLock = path.basename(ref) === "kernel.lock";
      if (kernelLock) {
        demand(stat.size === 0, "BUSY_OR_UNKNOWN", "kernel.lock");
        if (copy) await (await open(copy, "wx", 0o600)).close();
      } else if (copy) {
        await saveStream(createReadStream(file, { signal }), copy, signal);
      }
      const digest = kernelLock
        ? { bytes: "0", sha256: sha256("") }
        : await fileDigest(file, signal);
      demand(digest.bytes === String(stat.size), "FILE_CHANGED", "backup");
      if (copy) await applyPermissions(copy, security);
      add({ ref, type: "file", permissions: security, ...digest });
    }
  }
  await visit("");
  return { digest: sha256(json(entries)), entries };
}

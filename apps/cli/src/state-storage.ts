import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  readSync,
  type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { HostError } from "./host-error.js";
import { recordVerifiedPrivateDirectorySync } from "./private-parent-cache.js";
import { windowsStateAccess } from "./state-storage-windows.js";

// Written only after the existing layout/owner checks, before the first DB
// open. A competing first opener need not guess whether an empty DB is ours.
const marker = ".ipab-state-v1";
const database = "state.sqlite";
const diagnosticsDatabase = "console-diagnostics.sqlite";
const files = [
  marker,
  database,
  `${database}-journal`,
  `${database}-wal`,
  `${database}-shm`,
  diagnosticsDatabase,
  `${diagnosticsDatabase}-journal`,
  `${diagnosticsDatabase}-wal`,
  `${diagnosticsDatabase}-shm`,
  "hub-swarms.json",
];
export const STATE_STORAGE_DIRECTORIES = [
  "runtime",
  "logs",
  "kubo-bin",
  "kubo-cache",
  "swarm-nodes",
  "swarm-credentials",
  "swarm-daemon",
  "swarm-inspections",
  "swarm-observations",
  "hub",
  "hub-cache",
] as const;
const directories: readonly string[] = STATE_STORAGE_DIRECTORIES;
const windows = () => process.platform === "win32";
const windowsShortName = /^[^\\/:*?"<>|.]{1,8}(?:\.[^\\/:*?"<>|.]{1,3})?$/;
const windowsShortTilde = /~\d+(?:\.|$)/;

function unsafe(reason?: string): never {
  throw new HostError(
    "State storage requires a dedicated, account-only regular directory and files. " +
      (reason ??
        "Stop IPAB processes, back up your state, and migrate only known IPAB files to a new private --state-dir; do not change permissions on a shared directory."),
    1,
    "UNSAFE_STATE_STORAGE",
  );
}

function inspect(stat: Stats, directory: boolean): void {
  if (
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
    (!windows() && stat.uid !== process.geteuid?.())
  )
    unsafe();
}

// Accept only Windows 8.3 short-name aliases on existing regular directories
// that resolve to the exact same directory identity (dev + ino). Symlinks,
// junctions, mount points, SUBST drives, and arbitrary redirects fail.
function isWindowsShortNameAlias(rawPath: string, realPath: string): boolean {
  if (!/^[A-Za-z]:\\/.test(rawPath) || !/^[A-Za-z]:\\/.test(realPath))
    return false;
  const rawParts = rawPath.split("\\");
  const realParts = realPath.split("\\");
  if (
    rawParts.length !== realParts.length ||
    rawParts[0]!.toLowerCase() !== realParts[0]!.toLowerCase()
  )
    return false;
  for (let i = 1; i < rawParts.length; i++) {
    const rawPart = rawParts[i]!;
    const realPart = realParts[i]!;
    if (rawPart.toLowerCase() === realPart.toLowerCase()) continue;
    if (!windowsShortName.test(rawPart) || !windowsShortTilde.test(rawPart))
      return false;
    const rawPrefix = rawParts.slice(0, i + 1).join("\\");
    const realPrefix = realParts.slice(0, i + 1).join("\\");
    const rawInfo = lstatSync(rawPrefix, {
      throwIfNoEntry: false,
      bigint: true,
    });
    const realInfo = lstatSync(realPrefix, {
      throwIfNoEntry: false,
      bigint: true,
    });
    if (
      !rawInfo ||
      !realInfo ||
      !rawInfo.isDirectory() ||
      !realInfo.isDirectory() ||
      rawInfo.dev !== realInfo.dev ||
      rawInfo.ino !== realInfo.ino
    )
      return false;
  }
  return true;
}

function checkLocation(directory: string, env: NodeJS.ProcessEnv): void {
  if (dirname(directory) === directory) unsafe();
  if (
    windows() &&
    (!/^[A-Za-z]:\\/.test(directory) ||
      directory
        .slice(3)
        .split("\\")
        .some((part) => /[. ]$|:/.test(part)))
  )
    unsafe();
  // Never create a child through a junction/symlink, or below a replaceable
  // POSIX ancestor. A sticky, system-owned temporary directory is OK.
  let canonicalDirectory = directory;
  let parent = dirname(directory);
  let canonical = !windows();
  const rootInfo = lstatSync(directory, { throwIfNoEntry: false });
  if (rootInfo) {
    if (!rootInfo.isDirectory()) unsafe();
    if (!canonical) {
      const real = realpathSync.native(directory);
      if (relative(directory, real)) {
        if (!isWindowsShortNameAlias(directory, real)) unsafe();
        canonicalDirectory = real;
      }
      canonical = true;
    }
  }
  for (;;) {
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (info && !canonical) {
      if (!info.isDirectory()) unsafe();
      const real = realpathSync.native(parent);
      if (relative(parent, real)) {
        if (!isWindowsShortNameAlias(parent, real)) unsafe();
        canonicalDirectory = join(real, relative(parent, directory));
      }
      canonical = true;
    }
    if (
      info &&
      (!info.isDirectory() ||
        (!windows() &&
          ((info.uid !== 0 && info.uid !== process.geteuid?.()) ||
            ((info.mode & 0o022) !== 0 && !(info.mode & 0o1000)))))
    )
      unsafe();
    const next = dirname(parent);
    if (parent === next) break;
    parent = next;
  }
  const candidates =
    canonicalDirectory === directory
      ? [directory]
      : [directory, canonicalDirectory];
  for (const reserved of [
    homedir(),
    env.HOME,
    env.USERPROFILE,
    env.LOCALAPPDATA,
    env.XDG_DATA_HOME,
    tmpdir(),
    process.cwd(),
  ]) {
    if (!reserved) continue;
    const targets = [reserved];
    if (windows()) {
      try {
        if (lstatSync(reserved, { throwIfNoEntry: false })) {
          targets.push(realpathSync.native(reserved));
        }
      } catch {
        // Ignore unreadable environment paths; raw path is still checked.
      }
    }
    for (const candidate of candidates) {
      for (const target of targets) {
        const tail = relative(candidate, target);
        if (!isAbsolute(tail) && !tail.startsWith(`..${sep}`) && tail !== "..")
          unsafe();
      }
    }
  }
}

function openChecked(path: string, directory: boolean): number {
  const fd = openSync(
    path,
    constants.O_RDONLY |
      (windows()
        ? 0
        : constants.O_NOFOLLOW |
          constants.O_NONBLOCK |
          (directory ? constants.O_DIRECTORY : 0)),
  );
  try {
    inspect(fstatSync(fd), directory);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function schemaPage(page: Buffer): boolean {
  if (page.toString("latin1", 0, 16) !== "SQLite format 3\0") return false;
  const schema = page.toString("latin1", 100);
  return [
    "CREATE TABLE identity (id TEXT NOT NULL)",
    "CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL)",
  ].every((sql) => schema.includes(sql));
}

// Older versions have no marker. Recognize their first schema page without
// opening SQLite (even a read-only WAL connection can write SHM). Before the
// first checkpoint this page is in the WAL rather than in the main database.
function legacyDatabase(path: string, hasWal: boolean): boolean {
  const fd = openChecked(path, false);
  let length: number;
  try {
    const header = Buffer.alloc(100);
    if (
      readSync(fd, header, 0, 100, 0) !== 100 ||
      header.toString("latin1", 0, 16) !== "SQLite format 3\0"
    )
      return false;
    length = header.readUInt16BE(16);
    if (length === 1) length = 65536;
    if (length < 512 || (length & (length - 1)) !== 0) return false;
    const page = Buffer.alloc(length);
    if (readSync(fd, page, 0, length, 0) !== length) return false;
    if (schemaPage(page)) return true;
    if (
      header.readUInt32BE(28) !== 1 ||
      header.readUInt32BE(40) !== 0 ||
      page[100] !== 13 ||
      page.readUInt16BE(103) !== 0
    )
      return false;
  } finally {
    closeSync(fd);
  }
  if (!hasWal) return false;
  const wal = openChecked(`${path}-wal`, false);
  try {
    const header = Buffer.alloc(32),
      frame = Buffer.alloc(24),
      page = Buffer.alloc(length);
    if (
      readSync(wal, header, 0, 32, 0) !== 32 ||
      ![0x377f0682, 0x377f0683].includes(header.readUInt32BE()) ||
      header.readUInt32BE(8) !== length
    )
      return false;
    const salt = header.subarray(16, 24);
    for (let i = 0; i < 128; i++) {
      const offset = 32 + i * (24 + length);
      if (
        readSync(wal, frame, 0, 24, offset) !== 24 ||
        !salt.equals(frame.subarray(8, 16))
      )
        return false;
      if (
        frame.readUInt32BE() === 1 &&
        readSync(wal, page, 0, length, offset + 24) === length &&
        schemaPage(page)
      )
        return true;
    }
    return false;
  } finally {
    closeSync(wal);
  }
}

function createFile(path: string): void {
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      if (!windows() && (fstatSync(fd).mode & 0o7777) !== 0o600) {
        fchmodSync(fd, 0o600);
        if ((fstatSync(fd).mode & 0o7777) !== 0o600) unsafe();
      }
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  inspect(lstatSync(path), false);
}

interface Entry {
  name: string;
  directory: boolean;
  info: Stats;
}

function access(directory: string, initialize: boolean, sealed = false): void {
  const root = lstatSync(directory, { throwIfNoEntry: false });
  if (root) inspect(root, true);
  else if (!initialize) unsafe();
  const entries: Entry[] = [];
  for (const name of root ? readdirSync(directory) : []) {
    const dir = directories.includes(name);
    if (!dir && !files.includes(name))
      unsafe(
        `Unexpected entry ${JSON.stringify(name)} in the state directory. Move backups or unrelated entries outside this directory; keep state.sqlite and the IPAB runtime directories in place. No files were moved or deleted.`,
      );
    const info = lstatSync(join(directory, name), { throwIfNoEntry: false });
    // SQLite may unlink a transient sidecar as another connection closes.
    if (!info) {
      if (
        name.startsWith(`${database}-`) ||
        name.startsWith(`${diagnosticsDatabase}-`)
      )
        continue;
      unsafe();
    }
    inspect(info, dir);
    entries.push({ name, directory: dir, info });
  }
  const markerInfo = lstatSync(join(directory, marker), {
    throwIfNoEntry: false,
  });
  if (markerInfo) {
    inspect(markerInfo, false);
    if (markerInfo.size !== 0) unsafe();
    if (!entries.some((e) => e.name === marker))
      entries.push({ name: marker, directory: false, info: markerInfo });
  }
  const marked = !!markerInfo;
  const hasDb = entries.some((e) => e.name === database);
  if (!initialize && (!marked || !hasDb)) unsafe();
  const names = entries.map((e) => e.name);
  if (windows() && !marked && hasDb) {
    windowsStateAccess(
      directory,
      names,
      "owners",
      false,
      undefined,
      STATE_STORAGE_DIRECTORIES,
    );
  }
  const managed =
    marked ||
    (hasDb &&
      legacyDatabase(
        join(directory, database),
        names.includes(`${database}-wal`),
      ));
  if (
    !managed &&
    entries.some((e) => e.name !== "kubo-bin" && e.name !== "swarm-daemon")
  )
    unsafe();

  if (windows()) {
    const verifiedSubdirs: string[] = [];
    if (
      windowsStateAccess(
        directory,
        names,
        initialize ? "prepare" : "verify",
        managed,
        (dirs) => {
          verifiedSubdirs.push(...dirs);
        },
        STATE_STORAGE_DIRECTORIES,
      )
    ) {
      if (sealed) unsafe();
      access(directory, initialize, true);
      return;
    }
    recordVerifiedPrivateDirectorySync(directory);
    for (const subdir of verifiedSubdirs) {
      if (directories.includes(subdir)) {
        recordVerifiedPrivateDirectorySync(join(directory, subdir));
      }
    }
  } else {
    if (!root || (!managed && (root.mode & 0o077) !== 0)) unsafe();
    for (const entry of [
      { name: "", directory: true, info: root },
      ...entries,
    ]) {
      if (entry.directory && !["", "runtime", "logs"].includes(entry.name))
        continue;
      const mode = entry.directory ? 0o700 : 0o600;
      if ((entry.info.mode & 0o7777) === mode) continue;
      if (!initialize) unsafe();
      const fd = openChecked(join(directory, entry.name), entry.directory);
      try {
        fchmodSync(fd, mode);
        if ((fstatSync(fd).mode & 0o7777) !== mode) unsafe();
      } finally {
        closeSync(fd);
      }
      if (!entry.name) {
        // Children might have changed while the old directory was writable.
        // Re-inspect its contents now before touching any existing child.
        if (sealed) unsafe();
        access(directory, initialize, true);
        return;
      }
    }
  }
}

export function prepareStateStorage(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  try {
    directory = resolve(directory);
    checkLocation(directory, env);
    mkdirSync(windows() ? dirname(directory) : directory, {
      recursive: true,
      mode: 0o700,
    });
    access(directory, true);
    createFile(join(directory, marker));
    const path = join(directory, database);
    createFile(path);
    return path;
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE")
      throw cause;
    unsafe();
  }
}

export function openStateStorage(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  directory = resolve(directory);
  const markerInfo = lstatSync(join(directory, marker), {
    throwIfNoEntry: false,
  });
  if (!markerInfo) return prepareStateStorage(directory, env);
  const root = lstatSync(directory);
  if (
    !root.isDirectory() ||
    !markerInfo.isFile() ||
    markerInfo.nlink !== 1 ||
    markerInfo.size !== 0
  )
    unsafe();
  const path = join(directory, database);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return prepareStateStorage(directory, env);
  if (!info.isFile() || info.nlink !== 1) unsafe();
  return path;
}

export function verifyStateStorage(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    checkLocation(resolve(directory), env);
    access(directory, false);
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE")
      throw cause;
    unsafe();
  }
}

export function verifyStateLocation(
  directory: string,
  env: NodeJS.ProcessEnv,
): void {
  checkLocation(resolve(directory), env);
}

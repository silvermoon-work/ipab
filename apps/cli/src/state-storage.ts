import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  opendirSync,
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
] as const;
export const STATE_STORAGE_DIRECTORIES = [
  "runtime",
  "logs",
  "swarm-daemon",
  "hub",
  "hub-cache",
] as const;
const directories: readonly string[] = STATE_STORAGE_DIRECTORIES;
const allowedFiles = new Set<string>(files);
const allowedDirectories = new Set<string>(directories);
const transientHubSwarmsTmp =
  /^hub-swarms\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/;
const transientHubSwarmsLock = "hub-swarms.json.lock";
const MAX_TRANSIENT_HUB_ENTRIES = 4;
const MAX_STATE_ROOT_SCAN_ENTRIES =
  files.length + directories.length + MAX_TRANSIENT_HUB_ENTRIES;
const DEFAULT_ASYNC_TRANSIENT_RETRY_DELAYS_MS = [
  15, 25, 40, 60, 100, 150, 200, 250,
] as const;
const DEFAULT_SYNC_TRANSIENT_RETRY_DELAYS_MS = [
  15, 25, 40, 60, 100, 150,
] as const;

export type StateRootEntryKind =
  "file" | "directory" | "transient-hub-write" | "unexpected";

export function classifyStateRootEntryName(name: string): StateRootEntryKind {
  if (allowedDirectories.has(name)) return "directory";
  if (allowedFiles.has(name)) return "file";
  if (name === transientHubSwarmsLock || transientHubSwarmsTmp.test(name)) {
    return "transient-hub-write";
  }
  return "unexpected";
}

function psSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function formatPosixMode(mode: number): string {
  return `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;
}

export function formatUnexpectedEntriesDiagnostic(
  directory: string,
  names: readonly string[],
  isWindows = windows(),
): { readonly message: string; readonly guidance: string } {
  const escaped = names.map((name) => JSON.stringify(name));
  const message =
    escaped.length === 1
      ? `Unexpected entry ${escaped[0]} in state directory ${JSON.stringify(directory)}. No files were moved or deleted.`
      : `Unexpected entries (${escaped.join(", ")}) in state directory ${JSON.stringify(directory)}. No files were moved or deleted.`;
  const baseGuidance =
    "Move backups or unrelated entries outside this directory after confirming provenance. Stop IPAB processes and any external writers first (if another tool writes into this directory, change its output directory first). Keep state.sqlite, its SQLite sidecars (-wal, -shm, -journal), .ipab-state-v1, console-diagnostics.sqlite, hub-swarms.json, and the IPAB runtime directories (runtime, logs, swarm-daemon, hub, hub-cache) in place. Move each unexpected item individually (no wildcards, no overwrite) to a verified same-volume, account-only directory outside the state root, keep a source-to-quarantine record, and re-run ipab doctor.";
  const first = names[0];
  const safeExampleName =
    first !== undefined &&
    ![...first].some((ch) => {
      const code = ch.charCodeAt(0);
      return code < 32 || code === 127;
    })
      ? first
      : undefined;
  if (!isWindows || !safeExampleName) {
    return { message, guidance: baseGuidance };
  }
  const quarantineDir = join(dirname(directory), "ipab-quarantine");
  const src = psSingleQuote(join(directory, safeExampleName));
  const dst = psSingleQuote(join(quarantineDir, safeExampleName));
  return {
    message,
    guidance:
      `${baseGuidance} Preview moving one confirmed item in PowerShell (verify non-reparse-point, missing destination, and post-move ACL; remove -WhatIf only after confirming): ` +
      `Move-Item -LiteralPath ${src} -Destination ${dst} -WhatIf`,
  };
}

function unexpectedEntryReason(directory: string, name: string): string {
  const diag = formatUnexpectedEntriesDiagnostic(directory, [name]);
  return `${diag.message} ${diag.guidance}`;
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

async function sleepAsyncMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolveTimer) => {
    setTimeout(resolveTimer, ms);
  });
}

function scanStateRootLayoutOnce(directory: string): string | undefined {
  let firstTransient: string | undefined;
  let transientCount = 0;
  let seen = 0;
  const handle = opendirSync(directory);
  try {
    for (;;) {
      const entry = handle.readSync();
      if (!entry) break;
      const name = entry.name;
      const kind = classifyStateRootEntryName(name);
      if (kind === "unexpected") {
        unsafe(unexpectedEntryReason(directory, name));
      }
      seen++;
      if (kind === "transient-hub-write") {
        transientCount++;
        firstTransient ??= name;
        if (transientCount > MAX_TRANSIENT_HUB_ENTRIES) {
          unsafe(unexpectedEntryReason(directory, name));
        }
      }
      if (seen > MAX_STATE_ROOT_SCAN_ENTRIES) {
        unsafe(unexpectedEntryReason(directory, name));
      }
    }
  } finally {
    handle.closeSync();
  }
  return firstTransient;
}

export interface StateRootAdmissionOptions {
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: (ms: number) => Promise<void>;
  readonly sleepSync?: (ms: number) => void;
}

function verifyStateRootLayoutSync(
  directory: string,
  options?: Pick<StateRootAdmissionOptions, "retryDelaysMs" | "sleepSync">,
): void {
  const delays =
    options?.retryDelaysMs ?? DEFAULT_SYNC_TRANSIENT_RETRY_DELAYS_MS;
  const sleep = options?.sleepSync ?? sleepSyncMs;
  for (let attempt = 0; ; attempt++) {
    const transient = scanStateRootLayoutOnce(directory);
    if (transient === undefined) return;
    if (attempt >= delays.length) {
      unsafe(unexpectedEntryReason(directory, transient));
    }
    sleep(delays[attempt]!);
  }
}

export async function admitStateStorageRoot(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: Pick<StateRootAdmissionOptions, "retryDelaysMs" | "sleep">,
): Promise<void> {
  try {
    const resolved = resolve(directory);
    const root = lstatSync(resolved, { throwIfNoEntry: false });
    if (!root) return;
    checkLocation(resolved, env);
    inspect(root, true);
    const delays =
      options?.retryDelaysMs ?? DEFAULT_ASYNC_TRANSIENT_RETRY_DELAYS_MS;
    const sleep = options?.sleep ?? sleepAsyncMs;
    for (let attempt = 0; ; attempt++) {
      const transient = scanStateRootLayoutOnce(resolved);
      if (transient === undefined) return;
      if (attempt >= delays.length) {
        unsafe(unexpectedEntryReason(resolved, transient));
      }
      await sleep(delays[attempt]!);
    }
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE")
      throw cause;
    unsafe();
  }
}
const windows = () => process.platform === "win32";
const windowsShortName = /^[^\\/:*?"<>|.]{1,8}(?:\.[^\\/:*?"<>|.]{1,3})?$/;
const windowsShortTilde = /~\d+(?:\.|$)/;
interface CachedStateRoot {
  rootIdentity: string;
  rootCtimeMs: number;
  rootMtimeMs: number;
  markerFingerprint: string;
  dbIdentity: string;
  dbCtimeMs: number;
  dbMtimeMs: number;
}

const verifiedStateRoots = new Map<string, CachedStateRoot>();

function stateCacheKey(directory: string): string {
  const resolved = resolve(directory);
  return windows() ? resolved.toLowerCase() : resolved;
}

function fileIdentity(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.uid}:${stat.birthtimeMs}`;
}

function markerFingerprint(stat: Stats): string {
  return `${fileIdentity(stat)}:${stat.ctimeMs}:${stat.mtimeMs}`;
}

function captureStateRoot(
  root: Stats,
  markerInfo: Stats,
  dbInfo: Stats,
): CachedStateRoot {
  return {
    rootIdentity: fileIdentity(root),
    rootCtimeMs: root.ctimeMs,
    rootMtimeMs: root.mtimeMs,
    markerFingerprint: markerFingerprint(markerInfo),
    dbIdentity: fileIdentity(dbInfo),
    dbCtimeMs: dbInfo.ctimeMs,
    dbMtimeMs: dbInfo.mtimeMs,
  };
}

function matchesCachedStateRoot(
  cached: CachedStateRoot,
  root: Stats,
  markerInfo: Stats,
  dbInfo: Stats,
): boolean {
  if (
    cached.rootIdentity !== fileIdentity(root) ||
    cached.markerFingerprint !== markerFingerprint(markerInfo) ||
    cached.dbIdentity !== fileIdentity(dbInfo)
  ) {
    return false;
  }
  // A ctimeMs change with unchanged mtimeMs (or ctimeMs significantly ahead of mtimeMs)
  // indicates a metadata/ACL change rather than an ordinary SQLite data write.
  if (
    root.ctimeMs !== cached.rootCtimeMs &&
    (root.mtimeMs === cached.rootMtimeMs || root.ctimeMs > root.mtimeMs + 50)
  ) {
    return false;
  }
  if (
    dbInfo.ctimeMs !== cached.dbCtimeMs &&
    (dbInfo.mtimeMs === cached.dbMtimeMs ||
      dbInfo.ctimeMs > dbInfo.mtimeMs + 50)
  ) {
    return false;
  }
  cached.rootCtimeMs = root.ctimeMs;
  cached.rootMtimeMs = root.mtimeMs;
  cached.dbCtimeMs = dbInfo.ctimeMs;
  cached.dbMtimeMs = dbInfo.mtimeMs;
  return true;
}

export function refreshVerifiedStateRoot(directory: string): void {
  if (!windows()) return;
  const key = stateCacheKey(directory);
  const cached = verifiedStateRoots.get(key);
  if (!cached) return;
  const root = lstatSync(directory, { throwIfNoEntry: false });
  const markerInfo = lstatSync(join(directory, marker), {
    throwIfNoEntry: false,
  });
  const dbInfo = lstatSync(join(directory, database), {
    throwIfNoEntry: false,
  });
  if (!root || !markerInfo || !dbInfo) return;
  if (
    cached.rootIdentity !== fileIdentity(root) ||
    cached.markerFingerprint !== markerFingerprint(markerInfo) ||
    cached.dbIdentity !== fileIdentity(dbInfo)
  ) {
    verifiedStateRoots.delete(key);
    return;
  }
  cached.rootCtimeMs = root.ctimeMs;
  cached.rootMtimeMs = root.mtimeMs;
  cached.dbCtimeMs = dbInfo.ctimeMs;
  cached.dbMtimeMs = dbInfo.mtimeMs;
}

function recordVerifiedStateRoot(directory: string): void {
  const root = lstatSync(directory, { throwIfNoEntry: false });
  const markerInfo = lstatSync(join(directory, marker), {
    throwIfNoEntry: false,
  });
  const dbInfo = lstatSync(join(directory, database), {
    throwIfNoEntry: false,
  });
  if (!root || !markerInfo || !dbInfo) return;
  verifiedStateRoots.set(
    stateCacheKey(directory),
    captureStateRoot(root, markerInfo, dbInfo),
  );
}

export function clearVerifiedStateStorageCache(): void {
  verifiedStateRoots.clear();
}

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

// Inspect the schema without opening SQLite: even a read-only WAL connection
// can write SHM. Large schemas have an interior root and multiple leaf pages.
function legacyDatabase(path: string, hasWal: boolean): boolean {
  const fd = openChecked(path, false);
  try {
    const header = Buffer.alloc(100);
    if (
      readSync(fd, header, 0, 100, 0) !== 100 ||
      header.toString("latin1", 0, 16) !== "SQLite format 3\0"
    )
      return false;
    let length = header.readUInt16BE(16);
    if (length === 1) length = 65536;
    if (length < 512 || (length & (length - 1)) !== 0) return false;
    const readPage = (number: number): Buffer | undefined => {
      const page = Buffer.alloc(length);
      return readSync(fd, page, 0, length, (number - 1) * length) === length
        ? page
        : undefined;
    };
    const first = readPage(1);
    if (!first) return false;
    const matches = (read: typeof readPage): boolean => {
      const pending = [1];
      const visited = new Set<number>();
      let identity = false;
      let holds = false;
      while (pending.length && visited.size < 64) {
        const number = pending.pop()!;
        if (visited.has(number)) continue;
        visited.add(number);
        const page = read(number);
        if (!page) return false;
        const start = number === 1 ? 100 : 0;
        if (
          number === 1 &&
          page.toString("latin1", 0, 16) !== "SQLite format 3\0"
        )
          return false;
        if (number === 1 && schemaPage(page)) return true;
        if (page[start] === 13) {
          const text = page.toString("latin1", start);
          identity ||= text.includes(
            "CREATE TABLE identity (id TEXT NOT NULL)",
          );
          holds ||= text.includes(
            "CREATE TABLE holds (owner TEXT PRIMARY KEY, value TEXT NOT NULL)",
          );
          if (identity && holds) return true;
        } else if (page[start] === 5) {
          const count = page.readUInt16BE(start + 3);
          if (start + 12 + count * 2 > length) return false;
          const children = [page.readUInt32BE(start + 8)];
          for (let cell = 0; cell < count; cell++) {
            const offset = page.readUInt16BE(start + 12 + cell * 2);
            if (offset < start + 12 + count * 2 || offset + 4 > length)
              return false;
            children.push(page.readUInt32BE(offset));
          }
          for (const child of children) {
            if (child < 2) return false;
            if (!visited.has(child) && !pending.includes(child)) {
              if (visited.size + pending.length >= 64) return false;
              pending.push(child);
            }
          }
        } else return false;
      }
      return false;
    };
    if (matches(readPage)) return true;
    const empty =
      header.readUInt32BE(28) === 1 &&
      header.readUInt32BE(40) === 0 &&
      first[100] === 13 &&
      first.readUInt16BE(103) === 0;
    if (!hasWal || (!empty && first[100] !== 5)) return false;
    const wal = openChecked(`${path}-wal`, false);
    const pages = new Map<number, Buffer>();
    try {
      const walHeader = Buffer.alloc(32);
      const frame = Buffer.alloc(24);
      if (
        readSync(wal, walHeader, 0, 32, 0) !== 32 ||
        ![0x377f0682, 0x377f0683].includes(walHeader.readUInt32BE()) ||
        walHeader.readUInt32BE(8) !== length
      )
        return false;
      for (let i = 0; i < 128; i++) {
        const offset = 32 + i * (24 + length);
        if (
          readSync(wal, frame, 0, 24, offset) !== 24 ||
          !walHeader.subarray(16, 24).equals(frame.subarray(8, 16))
        )
          break;
        const number = frame.readUInt32BE();
        const page = Buffer.alloc(length);
        if (
          number < 1 ||
          readSync(wal, page, 0, length, offset + 24) !== length
        )
          break;
        pages.set(number, page);
      }
    } finally {
      closeSync(wal);
    }
    return matches((number) => pages.get(number) ?? readPage(number));
  } finally {
    closeSync(fd);
  }
}

function createFile(path: string): boolean {
  let created = false;
  try {
    const fd = openSync(path, "wx", 0o600);
    created = true;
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
  return created;
}

interface Entry {
  name: string;
  directory: boolean;
  info: Stats;
}

type AccessMode = "prepare" | "verify-strict" | "verify-doctor";

export type DoctorStateStorageKind = "marked" | "unmarked-candidate";

function access(
  directory: string,
  mode: AccessMode,
  sealed = false,
): DoctorStateStorageKind {
  const initialize = mode === "prepare";
  const root = lstatSync(directory, { throwIfNoEntry: false });
  if (root) inspect(root, true);
  else if (!initialize) unsafe();
  const entries: Entry[] = [];
  for (const name of root ? readdirSync(directory) : []) {
    const kind = classifyStateRootEntryName(name);
    if (kind !== "directory" && kind !== "file") {
      unsafe(unexpectedEntryReason(directory, name));
    }
    const dir = kind === "directory";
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
  if (mode === "verify-strict" && (!marked || !hasDb)) unsafe();
  if (mode === "verify-doctor" && !hasDb) unsafe();
  const names = entries.map((e) => e.name);
  if (mode === "prepare" && windows() && !marked && hasDb) {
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
    (mode === "prepare" &&
      hasDb &&
      legacyDatabase(
        join(directory, database),
        names.includes(`${database}-wal`),
      ));
  if (
    mode === "prepare" &&
    !managed &&
    entries.some((e) => e.name !== "swarm-daemon")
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
        mode === "verify-doctor"
          ? undefined
          : (dirs) => {
              verifiedSubdirs.push(...dirs);
            },
        STATE_STORAGE_DIRECTORIES,
      )
    ) {
      if (!initialize || sealed) unsafe();
      return access(directory, mode, true);
    }
    if (mode !== "verify-doctor") {
      recordVerifiedPrivateDirectorySync(directory);
      for (const subdir of verifiedSubdirs) {
        if (allowedDirectories.has(subdir)) {
          recordVerifiedPrivateDirectorySync(join(directory, subdir));
        }
      }
    }
  } else {
    if (!root || (mode === "prepare" && !managed && (root.mode & 0o077) !== 0))
      unsafe();
    for (const entry of [
      { name: "", directory: true, info: root },
      ...entries,
    ]) {
      const expectedMode = entry.directory ? 0o700 : 0o600;
      if ((entry.info.mode & 0o7777) === expectedMode) continue;
      if (!initialize) unsafe();
      const fd = openChecked(join(directory, entry.name), entry.directory);
      try {
        fchmodSync(fd, expectedMode);
        if ((fstatSync(fd).mode & 0o7777) !== expectedMode) unsafe();
      } finally {
        closeSync(fd);
      }
      if (!entry.name) {
        // Children might have changed while the old directory was writable.
        // Re-inspect its contents now before touching any existing child.
        if (sealed) unsafe();
        return access(directory, mode, true);
      }
    }
  }
  return marked ? "marked" : "unmarked-candidate";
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
    access(directory, "prepare");
    const createdEntries: string[] = [];
    if (createFile(join(directory, marker))) createdEntries.push(marker);
    const path = join(directory, database);
    if (createFile(path)) createdEntries.push(database);
    if (windows() && createdEntries.length > 0) {
      windowsStateAccess(
        directory,
        createdEntries,
        "prepare",
        true,
        undefined,
        STATE_STORAGE_DIRECTORIES,
      );
    }
    recordVerifiedStateRoot(directory);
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
  options?: Pick<StateRootAdmissionOptions, "retryDelaysMs" | "sleepSync">,
): string {
  directory = resolve(directory);
  let markerInfo: Stats | undefined;
  try {
    markerInfo = lstatSync(join(directory, marker), {
      throwIfNoEntry: false,
    });
  } catch {
    unsafe();
  }
  if (!markerInfo) return prepareStateStorage(directory, env);
  const path = join(directory, database);
  let root: Stats;
  let info: Stats | undefined;
  try {
    checkLocation(directory, env);
    root = lstatSync(directory);
    inspect(root, true);
    inspect(markerInfo, false);
    if (markerInfo.size !== 0) unsafe();
    info = lstatSync(path, { throwIfNoEntry: false });
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE")
      throw cause;
    unsafe();
  }
  if (!info) return prepareStateStorage(directory, env);
  try {
    inspect(info, false);
    verifyStateRootLayoutSync(directory, options);
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE")
      throw cause;
    unsafe();
  }
  if (windows()) {
    const key = stateCacheKey(directory);
    const cached = verifiedStateRoots.get(key);
    if (!cached || !matchesCachedStateRoot(cached, root, markerInfo, info)) {
      try {
        windowsStateAccess(
          directory,
          [marker, database],
          "verify",
          true,
          undefined,
          STATE_STORAGE_DIRECTORIES,
        );
      } catch (cause) {
        if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE")
          throw cause;
        unsafe();
      }
      verifiedStateRoots.set(key, captureStateRoot(root, markerInfo, info));
    }
  } else if (
    (root.mode & 0o077) !== 0 ||
    (markerInfo.mode & 0o077) !== 0 ||
    (info.mode & 0o077) !== 0
  ) {
    unsafe();
  }
  return path;
}

export function verifyStateStorage(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    const resolved = resolve(directory);
    checkLocation(resolved, env);
    access(resolved, "verify-strict");
    recordVerifiedStateRoot(resolved);
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE")
      throw cause;
    unsafe();
  }
}

export function verifyStateStorageForDoctor(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): DoctorStateStorageKind {
  try {
    const resolved = resolve(directory);
    checkLocation(resolved, env);
    return access(resolved, "verify-doctor");
  } catch (cause) {
    if (cause instanceof HostError && cause.code === "UNSAFE_STATE_STORAGE")
      throw cause;
    unsafe();
  }
}

export interface PosixPermissionTightenItem {
  readonly name: string;
  readonly path: string;
  readonly directory: boolean;
  readonly currentMode: number;
  readonly targetMode: number;
  readonly dev: number;
  readonly ino: number;
}

export interface PosixPermissionTightenResult {
  readonly item: PosixPermissionTightenItem;
  readonly status: "completed" | "failed" | "skipped";
  readonly error?: string;
}

export type StateStorageDiagnosis =
  | {
      readonly kind: "ok";
      readonly storageKind: DoctorStateStorageKind;
    }
  | {
      readonly kind: "unexpected-entries";
      readonly root: string;
      readonly entries: readonly string[];
      readonly truncated: boolean;
      readonly message: string;
      readonly guidance: string;
    }
  | {
      readonly kind: "posix-permissions";
      readonly root: string;
      readonly marked: boolean;
      readonly items: readonly PosixPermissionTightenItem[];
      readonly message: string;
      readonly guidance: string;
    }
  | {
      readonly kind: "unsafe";
      readonly root: string;
      readonly reason: string;
    };

const MAX_DIAGNOSTIC_UNEXPECTED_ENTRIES = 64;

export function diagnoseStateStorageForDoctor(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): StateStorageDiagnosis {
  const resolved = resolve(directory);
  try {
    checkLocation(resolved, env);
  } catch {
    return {
      kind: "unsafe",
      root: resolved,
      reason:
        "State storage location is invalid, reserved, or below an unsafe ancestor directory.",
    };
  }
  const root = lstatSync(resolved, { throwIfNoEntry: false });
  if (!root) {
    return {
      kind: "unsafe",
      root: resolved,
      reason: "Local state directory is missing.",
    };
  }
  if (!root.isDirectory()) {
    return {
      kind: "unsafe",
      root: resolved,
      reason: "State storage root is not a regular directory.",
    };
  }
  if (!windows() && root.uid !== process.geteuid?.()) {
    return {
      kind: "unsafe",
      root: resolved,
      reason: "State storage root is not owned by the current user.",
    };
  }

  let rawNames: string[];
  try {
    rawNames = readdirSync(resolved).sort();
  } catch {
    return {
      kind: "unsafe",
      root: resolved,
      reason: "State storage root could not be read.",
    };
  }

  const unexpected: string[] = [];
  let truncated = false;
  const entries: Entry[] = [];
  for (const name of rawNames) {
    const kind = classifyStateRootEntryName(name);
    if (kind !== "directory" && kind !== "file") {
      if (unexpected.length < MAX_DIAGNOSTIC_UNEXPECTED_ENTRIES) {
        unexpected.push(name);
      } else {
        truncated = true;
      }
      continue;
    }
    const dir = kind === "directory";
    const info = lstatSync(join(resolved, name), { throwIfNoEntry: false });
    if (!info) {
      if (
        name.startsWith(`${database}-`) ||
        name.startsWith(`${diagnosticsDatabase}-`)
      )
        continue;
      return {
        kind: "unsafe",
        root: resolved,
        reason: `State storage entry ${JSON.stringify(name)} disappeared during inspection.`,
      };
    }
    entries.push({ name, directory: dir, info });
  }

  if (unexpected.length > 0) {
    const diag = formatUnexpectedEntriesDiagnostic(resolved, unexpected);
    return {
      kind: "unexpected-entries",
      root: resolved,
      entries: unexpected,
      truncated,
      message: truncated
        ? `${diag.message} (Additional unexpected entries were omitted.)`
        : diag.message,
      guidance: diag.guidance,
    };
  }

  for (const entry of entries) {
    if (entry.directory) {
      if (!entry.info.isDirectory()) {
        return {
          kind: "unsafe",
          root: resolved,
          reason: `State storage entry ${JSON.stringify(entry.name)} must be a regular directory (symlinks and non-directories are rejected).`,
        };
      }
    } else if (!entry.info.isFile() || entry.info.nlink !== 1) {
      return {
        kind: "unsafe",
        root: resolved,
        reason: `State storage entry ${JSON.stringify(entry.name)} must be a single-link regular file (symlinks and hard links are rejected).`,
      };
    }
    if (!windows() && entry.info.uid !== process.geteuid?.()) {
      return {
        kind: "unsafe",
        root: resolved,
        reason: `State storage entry ${JSON.stringify(entry.name)} is not owned by the current user.`,
      };
    }
  }

  const markerInfo = lstatSync(join(resolved, marker), {
    throwIfNoEntry: false,
  });
  if (markerInfo) {
    if (
      !markerInfo.isFile() ||
      markerInfo.nlink !== 1 ||
      (!windows() && markerInfo.uid !== process.geteuid?.()) ||
      markerInfo.size !== 0
    ) {
      return {
        kind: "unsafe",
        root: resolved,
        reason: `State storage marker ${marker} is invalid or unprotected.`,
      };
    }
    if (!entries.some((e) => e.name === marker)) {
      entries.push({ name: marker, directory: false, info: markerInfo });
    }
  }
  const marked = !!markerInfo;
  const hasDb = entries.some((e) => e.name === database);
  if (!hasDb) {
    return {
      kind: "unsafe",
      root: resolved,
      reason: `State storage database ${database} is missing.`,
    };
  }

  if (windows()) {
    try {
      windowsStateAccess(
        resolved,
        entries.map((e) => e.name),
        "verify",
        marked,
        undefined,
        STATE_STORAGE_DIRECTORIES,
      );
      return {
        kind: "ok",
        storageKind: marked ? "marked" : "unmarked-candidate",
      };
    } catch {
      return {
        kind: "unsafe",
        root: resolved,
        reason: "State storage Windows ACLs or ownership are not account-only.",
      };
    }
  }

  const tightenable: PosixPermissionTightenItem[] = [];
  const nonTightenable: string[] = [];
  for (const entry of [{ name: "", directory: true, info: root }, ...entries]) {
    const expectedMode = entry.directory ? 0o700 : 0o600;
    const actualMode = entry.info.mode & 0o7777;
    if (actualMode === expectedMode) continue;
    const label =
      entry.name === ""
        ? resolved
        : `${entry.name}${entry.directory ? "/" : ""}`;
    if ((actualMode & 0o7000) !== 0) {
      nonTightenable.push(
        `${label} (${formatPosixMode(actualMode)}, special mode bits present)`,
      );
    } else if ((actualMode & 0o0700) !== expectedMode) {
      nonTightenable.push(
        `${label} (${formatPosixMode(actualMode)}, owner bits differ from ${formatPosixMode(expectedMode)})`,
      );
    } else {
      tightenable.push({
        name: entry.name,
        path: entry.name === "" ? resolved : join(resolved, entry.name),
        directory: entry.directory,
        currentMode: actualMode,
        targetMode: expectedMode,
        dev: entry.info.dev,
        ino: entry.info.ino,
      });
    }
  }

  if (nonTightenable.length > 0) {
    return {
      kind: "unsafe",
      root: resolved,
      reason: `State storage has non-tightenable POSIX permissions in ${JSON.stringify(resolved)}: ${nonTightenable.join(", ")}.`,
    };
  }
  if (tightenable.length > 0) {
    const summary = tightenable
      .map(
        (item) =>
          `${item.name === "" ? resolved : `${item.name}${item.directory ? "/" : ""}`} (${formatPosixMode(item.currentMode)} -> ${formatPosixMode(item.targetMode)})`,
      )
      .join(", ");
    return {
      kind: "posix-permissions",
      root: resolved,
      marked,
      items: tightenable,
      message: marked
        ? `State storage has overly permissive POSIX permissions in ${JSON.stringify(resolved)}: ${summary}. Tightening permissions does not undo prior exposure.`
        : `Unmarked state storage has overly permissive POSIX permissions in ${JSON.stringify(resolved)}: ${summary}. Automatic permission tightening requires a verified ${marker} marker.`,
      guidance: marked
        ? "Run ipab doctor --fix to tighten these permissions after explicit confirmation. Tightening does not undo prior exposure."
        : "Back up and inspect the unmarked state directory before manually tightening permissions; no permissions or data were changed.",
    };
  }
  return {
    kind: "ok",
    storageKind: marked ? "marked" : "unmarked-candidate",
  };
}

export function tightenStateStoragePermissions(
  directory: string,
  plan: readonly PosixPermissionTightenItem[],
  env: NodeJS.ProcessEnv = process.env,
): PosixPermissionTightenResult[] {
  if (windows()) {
    unsafe("POSIX permission tightening is not supported on Windows.");
  }
  const resolved = resolve(directory);
  const initial = diagnoseStateStorageForDoctor(resolved, env);
  if (initial.kind === "ok") {
    return plan.map((item) => ({ item, status: "skipped" }));
  }
  if (initial.kind !== "posix-permissions" || !initial.marked) {
    unsafe(initial.kind === "unsafe" ? initial.reason : initial.message);
  }

  const ordered = [
    ...plan.filter((item) => item.name === ""),
    ...plan.filter((item) => item.name !== ""),
  ];
  const results: PosixPermissionTightenResult[] = [];
  let abortedReason: string | undefined;

  for (const item of ordered) {
    if (abortedReason !== undefined) {
      results.push({ item, status: "failed", error: abortedReason });
      continue;
    }
    const expectedPath =
      item.name === "" ? resolved : join(resolved, item.name);
    const expectedMode = item.directory ? 0o700 : 0o600;
    const expectedKind =
      item.name === "" ? "directory" : classifyStateRootEntryName(item.name);
    if (
      item.path !== expectedPath ||
      item.targetMode !== expectedMode ||
      (item.directory ? expectedKind !== "directory" : expectedKind !== "file")
    ) {
      results.push({
        item,
        status: "failed",
        error: "Permission repair item is outside the verified allowlist.",
      });
      continue;
    }

    let fd: number | undefined;
    try {
      fd = openChecked(expectedPath, item.directory);
      const before = fstatSync(fd);
      if (before.dev !== item.dev || before.ino !== item.ino) {
        results.push({
          item,
          status: "failed",
          error:
            "Target identity changed concurrently before tightening; aborted without chmod.",
        });
        continue;
      }
      const actualMode = before.mode & 0o7777;
      if (actualMode === expectedMode) {
        results.push({ item, status: "skipped" });
        continue;
      }
      if (
        (actualMode & 0o7000) !== 0 ||
        (actualMode & 0o0700) !== expectedMode
      ) {
        results.push({
          item,
          status: "failed",
          error: `Mode ${formatPosixMode(actualMode)} is no longer eligible for safe tightening.`,
        });
        continue;
      }
      fchmodSync(fd, expectedMode);
      const after = fstatSync(fd);
      if ((after.mode & 0o7777) !== expectedMode) {
        results.push({
          item,
          status: "failed",
          error: `Mode did not persist as ${formatPosixMode(expectedMode)} after fchmod.`,
        });
        continue;
      }
      results.push({ item, status: "completed" });
    } catch (cause) {
      results.push({
        item,
        status: "failed",
        error: cause instanceof Error ? cause.message : String(cause),
      });
      continue;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }

    if (item.name === "") {
      // Children could have changed while the root directory was writable.
      const recheck = diagnoseStateStorageForDoctor(resolved, env);
      if (
        recheck.kind !== "ok" &&
        (recheck.kind !== "posix-permissions" || !recheck.marked)
      ) {
        abortedReason =
          "State directory layout changed while tightening root permissions; aborted remaining items.";
      }
    }
  }
  return results;
}

export function verifyStateLocation(
  directory: string,
  env: NodeJS.ProcessEnv,
): void {
  checkLocation(resolve(directory), env);
}

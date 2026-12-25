import {
  defaultVerifyWindowsDirectoryAcl,
  ensureSecureDirectory,
} from "@ipab/host-client";
import { constants } from "node:fs";
import { access, lstat, open, realpath, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export const diagnosticLimit = 1024 * 1024;
const degradedCodes = [
  "LINUX_NO_GRAPHICS",
  "LINUX_MISSING_DEPENDENCIES",
  "LINUX_NO_SESSION_BUS",
  "LINUX_NO_TRAY",
  "LINUX_TRAY_LOST",
] as const;

export function isDegradedCode(code: string | undefined) {
  return degradedCodes.find((entry) => entry === code);
}

type DiagnosticEvent =
  | { event: "startup" }
  | { event: "desktop"; code: (typeof degradedCodes)[number] }
  | { event: "status"; host: string; generation?: number }
  | { event: "action"; action: string; result: string; code?: string };

async function logFile(path: string) {
  try {
    const stat = await lstat(path);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > diagnosticLimit ||
      (process.platform !== "win32" &&
        (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0))
    )
      throw new Error("UNSAFE_TRAY_LOG");
    return stat.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

export async function openDiagnostics(key: string, env = process.env) {
  const home = homedir();
  const base =
    process.platform === "win32"
      ? // LocalAppData/ipab is itself the default workbench on Windows.
        join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "IPAB Desktop")
      : process.platform === "darwin"
        ? join(env.HOME || home, "Library", "Application Support")
        : env.XDG_STATE_HOME || join(home, ".local", "state");
  if (!isAbsolute(base) || !/^[0-9a-f]{32}$/.test(key))
    throw new Error("INVALID_TRAY_LOG_LOCATION");
  const root = await ensureSecureDirectory(join(base, "ipab", "tray", key));
  if ((await realpath(root)) !== root)
    throw new Error("UNSAFE_TRAY_LOG_DIRECTORY");
  const directory = await ensureSecureDirectory(join(root, "logs"));
  const initial = await lstat(directory, { bigint: true });
  if ((await realpath(directory)) !== directory)
    throw new Error("UNSAFE_TRAY_LOG_DIRECTORY");

  async function verifyDirectory() {
    const current = await lstat(directory, { bigint: true });
    if (
      !current.isDirectory() ||
      current.dev !== initial.dev ||
      current.ino !== initial.ino ||
      current.birthtimeNs !== initial.birthtimeNs ||
      (process.platform !== "win32" &&
        (current.uid !== initial.uid || (current.mode & 0o077n) !== 0n)) ||
      (await realpath(directory)) !== directory
    )
      throw new Error("UNSAFE_TRAY_LOG_DIRECTORY");
  }

  const current = join(directory, "tray.log");
  const previous = join(directory, "tray.log.1");
  const lock = join(root, "write.lock");
  let queue: Promise<void> | undefined;
  async function lockWriter(writer: DatabaseSync) {
    const deadline = performance.now() + 250;
    for (;;) {
      try {
        writer.exec("BEGIN IMMEDIATE");
        return;
      } catch (error) {
        if (
          (error as { errcode?: number }).errcode !== 5 || // SQLITE_BUSY
          performance.now() >= deadline
        )
          throw error;
        await delay(10);
      }
    }
  }
  async function append(event: DiagnosticEvent) {
    const line =
      JSON.stringify({ time: new Date().toISOString(), ...event }) + "\n";
    await verifyDirectory();
    const lockInfo = await lstat(lock).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (lockInfo && (!lockInfo.isFile() || lockInfo.nlink !== 1))
      throw new Error("UNSAFE_TRAY_LOG_LOCK");
    // An empty legacy lock file is a valid SQLite database. With no SQL writes,
    // only the OS-backed transaction lock matters; process exit releases it.
    const writer = new DatabaseSync(lock);
    try {
      await lockWriter(writer);
      await verifyDirectory();
      if (
        (await logFile(current)) + Buffer.byteLength(line) >
        diagnosticLimit
      ) {
        await logFile(previous);
        await rename(current, previous);
      }
      const handle = await open(
        current,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_APPEND |
          (process.platform === "win32" ? 0 : constants.O_NOFOLLOW),
        0o600,
      );
      try {
        await handle.writeFile(line);
      } finally {
        await handle.close();
      }
    } finally {
      writer.close();
    }
  }
  return {
    directory,
    async reveal() {
      if (process.platform === "win32")
        await defaultVerifyWindowsDirectoryAcl(directory);
      await verifyDirectory();
      await access(directory, constants.R_OK | constants.X_OK);
      return directory;
    },
    write(event: DiagnosticEvent) {
      const next = (queue ?? Promise.resolve()).then(() => append(event));
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

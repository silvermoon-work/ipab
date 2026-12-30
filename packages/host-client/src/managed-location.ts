import { lstatSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";
import { HostError } from "./host-error.js";

export function managedLocations(account = userInfo().homedir) {
  const data =
    process.platform === "win32"
      ? path.join(account, "AppData", "Local")
      : path.join(account, ".local", "share");
  return {
    defaultStateDir: path.join(data, "ipab"),
    controlDir: path.join(data, "ipab-managed"),
    selection: path.join(data, "ipab-managed", "scope.json"),
  };
}

export function readManagedLocation(selection: string): string | undefined {
  try {
    const stat = lstatSync(selection);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.platform !== "win32" &&
        (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0))
    ) {
      throw new Error("Unsafe managed scope selection.");
    }
    const raw: unknown = JSON.parse(readFileSync(selection, "utf8"));
    if (
      typeof raw !== "object" ||
      raw === null ||
      !("stateDir" in raw) ||
      typeof raw.stateDir !== "string" ||
      !path.isAbsolute(raw.stateDir) ||
      raw.stateDir.includes("\0")
    ) {
      throw new Error("Invalid managed scope selection.");
    }
    return raw.stateDir;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new HostError(
      "Cannot verify the current user's managed Host scope.",
      1,
      "MANAGED_SCOPE_CONFLICT",
    );
  }
}

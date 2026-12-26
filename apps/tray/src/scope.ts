import {
  defaultVerifyWindowsDirectoryAcl,
  deriveL1Endpoint,
  stateLocation,
} from "@ipab/host-client";
import { constants } from "node:fs";
import { access, lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

export function selectStateDir(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) {
  const explicit = args[1];
  if (
    args.length !== 0 &&
    (args.length !== 2 || args[0] !== "--state-dir" || explicit === undefined)
  ) {
    throw new Error("INVALID_ARGUMENTS");
  }
  const selected = explicit ?? env.IPAB_STATE_DIR;
  if (
    selected !== undefined &&
    (!isAbsolute(selected) ||
      Array.from(selected).some((character) => character.charCodeAt(0) < 32))
  ) {
    throw new Error("INVALID_STATE_PATH");
  }
  return stateLocation(
    { json: false, ...(explicit === undefined ? {} : { stateDir: explicit }) },
    env,
  ).path;
}

async function inspect(dir: string) {
  const stat = await lstat(dir, { bigint: true });
  if (
    !stat.isDirectory() ||
    (process.platform !== "win32" &&
      (BigInt(process.geteuid?.() ?? -1) !== stat.uid ||
        (stat.mode & 0o077n) !== 0n))
  ) {
    throw new Error("INSECURE_DIRECTORY");
  }
  await access(dir, constants.R_OK | constants.X_OK);
  return {
    real: await realpath(dir),
    fileId: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
  };
}

export async function bindScope(dir: string) {
  const initial = await inspect(dir);
  if (process.platform === "win32") await defaultVerifyWindowsDirectoryAcl(dir);
  const endpoint = deriveL1Endpoint(dir);

  async function check(verifyAcl: boolean) {
    const current = await inspect(dir);
    if (initial.real !== current.real || initial.fileId !== current.fileId) {
      throw new Error("SCOPE_CHANGED");
    }
    if (verifyAcl && process.platform === "win32") {
      await defaultVerifyWindowsDirectoryAcl(dir);
      const verified = await inspect(dir);
      if (
        initial.real !== verified.real ||
        initial.fileId !== verified.fileId
      ) {
        throw new Error("SCOPE_CHANGED");
      }
    }
  }

  await check(false);
  return {
    identity: endpoint,
    canonicalDirectory: initial.real,
    check,
    async diagnostic(action: "state" | "logs", verifyAcl = true) {
      await check(verifyAcl);
      if (action === "state") return initial.real;
      const path = join(initial.real, "logs");
      if (
        !(await lstat(path)).isDirectory() ||
        (await realpath(path)) !== path
      ) {
        throw new Error("UNSAFE_LOG_DIRECTORY");
      }
      await access(path, constants.R_OK | constants.X_OK);
      await check(false);
      return path;
    },
  };
}

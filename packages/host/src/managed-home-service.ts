import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstat,
  open,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  canonicalizeStateDir,
  deriveL1Endpoint,
  ensureSecureDirectory,
  managedLocations,
  readManagedLocation,
} from "@ipab/host-client";
import { defaultIsProcessAlive, inspectWorkbenchLock } from "./l1-endpoint.js";
import {
  applyManaged,
  inspectManaged,
  managedHomeRegistrations,
  managedHomeRegistrationPaused,
} from "./l1-os-service-manager.js";
import { withLocalStartGate } from "./local-start-gate.js";
import {
  connectHomeEndpoint,
  connectVerifiedEndpoint,
  type ManagedHomeClient,
} from "./managed-home-client.js";
import { fields, ManagedHomeError, text } from "./managed-home-protocol.js";

type Locations = ReturnType<typeof managedLocations>;
interface Scope {
  locations: Locations;
  env: NodeJS.ProcessEnv;
}
interface StartupIntent {
  pid: number;
  launcherPid: number;
  workbenchRunId: string;
  stateHash: string;
}

function scopeConflict(): ManagedHomeError {
  return new ManagedHomeError(
    "MANAGED_SCOPE_CONFLICT",
    "The current user has conflicting managed Host locations or startup ownership.",
  );
}

function isCode(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string" &&
    codes.includes(error.code)
  );
}

function accountEnvironment(account: string): NodeJS.ProcessEnv {
  const env = {
    ...process.env,
    HOME: account,
    USERPROFILE: account,
    APPDATA: path.join(account, "AppData", "Roaming"),
    LOCALAPPDATA: path.join(account, "AppData", "Local"),
    XDG_CONFIG_HOME: path.join(account, ".config"),
    XDG_DATA_HOME: path.join(account, ".local", "share"),
    XDG_STATE_HOME: path.join(account, ".local", "state"),
  };
  for (const name of Object.keys(env)) {
    if (/^(?:NODE_OPTIONS|NODE_PATH|IPAB_.*)$/i.test(name))
      delete env[name as keyof typeof env];
  }
  return env;
}

function productionScope(): Scope {
  const account = userInfo().homedir;
  return {
    locations: managedLocations(account),
    env: accountEnvironment(account),
  };
}

async function writeRecord(file: string, value: unknown): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } finally {
    await unlink(temp).catch((error: unknown) => {
      if (!isCode(error, "ENOENT")) throw error;
    });
  }
}

async function resolveManagedScope(scope: Scope, choose: boolean) {
  const { controlDir, selection, defaultStateDir } = scope.locations;
  await ensureSecureDirectory(controlDir);
  const selected = readManagedLocation(selection);
  let stateDir = selected ?? defaultStateDir;
  let registered = false;
  if (choose || selected !== undefined) {
    const registrations = await managedHomeRegistrations(scope.env);
    if (registrations.length > 1) throw scopeConflict();
    if (registrations[0] !== undefined) {
      registered = true;
      if (
        selected !== undefined &&
        canonicalizeStateDir(registrations[0]) !==
          canonicalizeStateDir(selected)
      )
        throw scopeConflict();
      stateDir = registrations[0];
    }
    if (
      (selected !== undefined || registered) &&
      !(await lstat(stateDir).catch((error: unknown) => {
        if (isCode(error, "ENOENT")) return undefined;
        throw error;
      }))
    ) {
      throw scopeConflict();
    }
  }
  await ensureSecureDirectory(stateDir);
  const real = await realpath(stateDir);
  const stat = await lstat(real, { bigint: true });
  const directoryId = `${String(stat.dev)}:${String(stat.ino)}:${String(stat.birthtimeNs)}`;
  if (selected !== undefined) {
    const stored = fields(
      JSON.parse(await readFile(selection, "utf8")) as unknown,
      "stateDir",
      "directoryId",
    );
    if (stored.stateDir !== real || stored.directoryId !== directoryId)
      throw scopeConflict();
  } else if (choose) {
    await writeRecord(selection, { stateDir: real, directoryId });
  }
  return deriveL1Endpoint(real);
}

async function readIntent(file: string): Promise<StartupIntent | undefined> {
  try {
    const stat = await lstat(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (process.platform !== "win32" &&
        (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0))
    )
      throw scopeConflict();
    const { pid, launcherPid, workbenchRunId, stateHash } = fields(
      JSON.parse(await readFile(file, "utf8")) as unknown,
      "pid",
      "launcherPid",
      "workbenchRunId",
      "stateHash",
    );
    if (
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof launcherPid !== "number" ||
      !Number.isSafeInteger(launcherPid) ||
      launcherPid <= 0
    )
      throw scopeConflict();
    return {
      pid,
      launcherPid,
      workbenchRunId: text(workbenchRunId, "run ID"),
      stateHash: text(stateHash, "state hash"),
    };
  } catch (error) {
    if (isCode(error, "ENOENT")) return undefined;
    throw scopeConflict();
  }
}

async function launch(
  env: NodeJS.ProcessEnv,
  stateDir: string,
  stateHash: string,
  intentPath: string,
): Promise<void> {
  const workbenchRunId = randomUUID();
  const child = fork(
    new URL("./managed-home-daemon.js", import.meta.url),
    [stateDir, workbenchRunId],
    {
      cwd: stateDir,
      env,
      detached: true,
      windowsHide: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  let childError: Error | undefined;
  child.on("error", (error) => {
    childError = error;
  });
  try {
    if (child.pid === undefined)
      throw (
        childError ?? new Error("Could not start the managed Host process.")
      );
    await writeRecord(intentPath, {
      pid: child.pid,
      launcherPid: process.pid,
      workbenchRunId,
      stateHash,
    });
    await new Promise<void>((resolve, reject) => {
      child.send("start", (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

type Endpoint = ReturnType<typeof deriveL1Endpoint>;
type Probe = { client: ManagedHomeClient } | { starting: boolean };

async function probe({
  stateDir,
  stateHash,
  endpoint,
}: Endpoint): Promise<Probe> {
  const lock = await inspectWorkbenchLock(stateDir);
  if (lock.status === "malformed" || lock.status === "unreadable")
    throw scopeConflict();
  if (lock.status === "live") {
    try {
      return {
        client: await connectHomeEndpoint(endpoint, {
          stateHash,
          workbenchRunId: lock.metadata.workbenchRunId,
          pid: lock.metadata.pid,
        }),
      };
    } catch (error) {
      if (!isCode(error, "ENOENT", "ECONNREFUSED", "EBUSY", "HOST_NOT_READY"))
        throw error;
      return { starting: true };
    }
  }
  try {
    const socket = await connectVerifiedEndpoint(endpoint);
    socket.destroy();
  } catch (error) {
    if (isCode(error, "ENOENT", "ECONNREFUSED")) return { starting: false };
    throw error;
  }
  // A concurrent manual or registered startup might have acquired the lock since our first read.
  const refreshed = await inspectWorkbenchLock(stateDir);
  if (refreshed.status === "live") return { starting: true };
  throw scopeConflict();
}

async function ensureManagedHost(
  scope: Scope,
  signal: AbortSignal,
): Promise<ManagedHomeClient> {
  const { controlDir } = scope.locations;
  await ensureSecureDirectory(controlDir);
  if (readManagedLocation(scope.locations.selection) !== undefined) {
    const quick = await probe(await resolveManagedScope(scope, false));
    if ("client" in quick) return quick.client;
  }
  return withLocalStartGate(
    path.join(controlDir, "startup.sqlite"),
    async () => {
      const endpoint = await resolveManagedScope(scope, true);
      const serviceScope = { stateDir: endpoint.stateDir, env: scope.env };
      const intentPath = path.join(controlDir, "startup.json");
      let launchedPid: number | undefined;
      let launched = false;
      for (;;) {
        signal.throwIfAborted();
        const observed = await probe(endpoint);
        if ("client" in observed) return observed.client;
        const intent = await readIntent(intentPath);
        if (intent && intent.stateHash !== endpoint.stateHash)
          throw scopeConflict();
        const liveLaunch =
          intent !== undefined && defaultIsProcessAlive(intent.pid);
        if (
          launched &&
          launchedPid !== undefined &&
          !liveLaunch &&
          !observed.starting
        ) {
          throw new ManagedHomeError(
            "HOST_NOT_READY",
            "The elected Host exited before it became ready.",
            true,
          );
        }
        if (!observed.starting && !liveLaunch && !launched) {
          const { report, version, idle } = await inspectManaged(serviceScope);
          if (!idle) throw scopeConflict();
          if (report.registration === "absent") {
            await launch(
              scope.env,
              endpoint.stateDir,
              endpoint.stateHash,
              intentPath,
            );
            launchedPid = (await readIntent(intentPath))?.pid;
            launched = true;
          } else if (
            report.registration === "enabled" &&
            (report.phase === "stopped" || report.phase === "failed") &&
            report.key &&
            version
          ) {
            if (await managedHomeRegistrationPaused(serviceScope)) {
              throw new ManagedHomeError(
                "HOST_PAUSED",
                "Managed Host is paused for this login. Resume it explicitly.",
              );
            }
            await applyManaged(
              serviceScope,
              "start",
              report.key,
              version,
              signal,
              async () => {
                if (await managedHomeRegistrationPaused(serviceScope)) {
                  throw new ManagedHomeError(
                    "HOST_PAUSED",
                    "Managed Host is paused for this login. Resume it explicitly.",
                  );
                }
              },
            );
            launched = true;
          } else if (
            report.registration !== "enabled" ||
            !["starting", "recovering", "ready"].includes(report.phase)
          ) {
            throw scopeConflict();
          }
        }
        await sleep(100, undefined, { signal });
      }
    },
    signal,
  );
}

export async function connectManagedHome(): Promise<ManagedHomeClient> {
  try {
    return await ensureManagedHost(
      productionScope(),
      AbortSignal.timeout(60_000),
    );
  } catch (error) {
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new ManagedHomeError(
        "HOST_NOT_READY",
        "The managed Host did not become ready before the startup deadline.",
        true,
      );
    }
    throw error;
  }
}

// Internal test assembly, deliberately not exported from the package entry point.
export function connectIsolatedManagedHome(
  account: string,
): Promise<ManagedHomeClient> {
  return ensureManagedHost(
    {
      locations: managedLocations(account),
      env: accountEnvironment(account),
    },
    AbortSignal.timeout(30_000),
  );
}

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  defaultVerifyWindowsDirectoryAcl,
  deriveL1Endpoint,
  ensureSecureDirectory,
  HostError,
  isL1TransportUnavailableError,
  L1EndpointError,
  L1IpcClient,
  L1IpcError,
  managedLocations,
} from "@ipab/host-client";
import {
  acquireWorkbenchLock,
  getWorkbenchLockPath,
  inspectWorkbenchLock,
} from "./l1-endpoint.js";
import type { L1Host } from "./l1-host.js";
import {
  activateWindows,
  accountWindowsHostShortcuts,
  assertWindowsUser,
  compileWindowsSupervisor,
  executePosixCommands,
  findLegacyWindowsService,
  launchdPresence,
  linux,
  loginSession,
  mac,
  nativeArtifactPath,
  nativeCommand,
  posixServiceCommands,
  serviceFailure,
  SUPERVISOR_EXE,
  systemdPresence,
  windowsShortcut,
} from "./l1-os-service-native.js";
import {
  legacyOsServiceKey,
  escapeSystemdArg,
  renderOsServiceSpec,
  type OsServiceSpec,
} from "./l1-os-service.js";
import { withLocalStartGate } from "./local-start-gate.js";
import { validateTrustRootFile } from "./trust-root.js";

type JsonRecord = Record<string, unknown>;

interface Manifest {
  readonly v: 1;
  readonly generation: string;
  readonly key: string;
  readonly owner: string;
  readonly canonicalDir: string;
  readonly stateDir: string;
  readonly requestedDir: string;
  readonly node: string;
  readonly entry: string;
  readonly kernel: string;
  readonly nodeBin: string;
  readonly trustRoot?: string;
  readonly argv: readonly string[];
  readonly digest: string;
}

interface Intent {
  readonly generation: string;
  readonly desired: "enabled" | "removing";
  readonly pausedSession?: string;
  readonly stopTimedOut?: true;
  readonly startEpoch: string;
  readonly revision?: string;
}

interface Plan {
  readonly directory: string;
  readonly manifest: Manifest;
  readonly spec: OsServiceSpec;
  readonly artifact: string;
  readonly env: NodeJS.ProcessEnv;
}

export interface ServiceScope {
  readonly stateDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly managedAccount?: string;
}

export interface ServiceInputs extends ServiceScope {
  readonly entry: string;
  readonly nodeBin?: string;
  readonly kernelBin?: string;
  readonly trustRoot?: string;
}

export interface ServiceReport {
  readonly manager: OsServiceSpec["manager"];
  readonly key?: string;
  readonly registration:
    "absent" | "enabled" | "disabled" | "partial" | "unknown";
  readonly phase:
    | "not-installed"
    | "stopped"
    | "stopping"
    | "starting"
    | "recovering"
    | "ready"
    | "failed"
    | "removing";
  readonly ready: boolean;
  readonly workbenchRunId?: string;
  readonly attempt?: number;
  readonly lastExit?: number;
  readonly error?: {
    readonly code: string;
    readonly step: string;
    readonly remedy: string;
  };
}

export interface ManagedVersion {
  readonly generation: string;
  readonly revision: string;
  readonly startEpoch: string;
  readonly workbenchRunId?: string;
}

const KEY = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9-]{36}$/;
const START_MS = 60_000;
const STOP_MS = 30_000;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function digest(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function root(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || homedir();
  const base =
    process.platform === "win32"
      ? env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local")
      : process.platform === "darwin"
        ? path.join(home, "Library", "Application Support")
        : env.XDG_STATE_HOME || path.join(home, ".local", "state");
  if (!path.isAbsolute(base))
    throw serviceFailure(
      "INVALID_ARGUMENT",
      "Resolve management root",
      "Use an absolute user configuration root.",
    );
  return path.join(base, "ipab", "host-services");
}

async function file(name: string): Promise<Buffer | undefined> {
  try {
    const stat = await lstat(name);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw serviceFailure(
        "CONFLICT",
        "Inspect artifact",
        `Refusing non-regular or linked file: ${name}`,
      );
    }
    return await readFile(name);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
}

async function readJson(name: string): Promise<JsonRecord | undefined> {
  const bytes = await file(name);
  if (bytes === undefined) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw serviceFailure(
      "CONFLICT",
      "Read registration",
      `Invalid JSON registration record: ${name}`,
    );
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw serviceFailure(
      "CONFLICT",
      "Read registration",
      `Invalid registration record: ${name}`,
    );
  }
  return Object.fromEntries(Object.entries(raw));
}

async function atomic(
  name: string,
  value: string,
  exclusive = false,
): Promise<void> {
  const tmp = `${name}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(value, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (exclusive) {
      await link(tmp, name);
    } else {
      await rename(tmp, name);
    }
  } finally {
    await removeFile(tmp);
  }
  if (process.platform !== "win32") {
    const directory = await open(path.dirname(name), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
}

async function removeFile(name: string): Promise<void> {
  try {
    await unlink(name);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

async function existingPrivateDirectory(directory: string): Promise<boolean> {
  let stat;
  try {
    stat = await lstat(directory);
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
  if (
    !stat.isDirectory() ||
    (process.platform !== "win32" &&
      (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0))
  ) {
    throw serviceFailure(
      "INSECURE_DIRECTORY",
      "Verify directory ownership",
      `Expected a private workbench directory: ${directory}`,
    );
  }
  if (process.platform === "win32")
    await defaultVerifyWindowsDirectoryAcl(directory);
  return true;
}

async function owner(): Promise<string> {
  if (process.platform === "win32") return assertWindowsUser();
  const uid = process.getuid?.();
  if (uid === undefined || uid === 0 || process.geteuid?.() !== uid) {
    throw serviceFailure(
      "UNSUPPORTED",
      "Verify workbench user",
      "Run as the non-root workbench user.",
    );
  }
  return String(uid);
}

function buildPlan(
  directory: string,
  manifest: Manifest,
  env: NodeJS.ProcessEnv,
): Plan {
  const spec = renderOsServiceSpec(
    {
      stateDir: manifest.stateDir,
      execPath: manifest.node,
      cliEntryPath: manifest.entry,
      nodeBin: manifest.nodeBin,
      ...(manifest.trustRoot !== undefined
        ? { trustRoot: manifest.trustRoot }
        : {}),
    },
    {
      key: manifest.key,
      generation: manifest.generation,
      workingDirectory: directory,
    },
  );
  return {
    directory,
    manifest,
    spec,
    artifact: nativeArtifactPath(spec, env),
    env,
  };
}

async function readPlan(
  directory: string,
  env: NodeJS.ProcessEnv,
): Promise<Plan | undefined> {
  if (!(await existingPrivateDirectory(directory))) return undefined;
  const data = await readJson(path.join(directory, "manifest.json"));
  if (!data) return undefined;
  const {
    v,
    generation,
    key,
    owner: user,
    canonicalDir,
    stateDir,
    requestedDir,
    node,
    entry,
    kernel,
    nodeBin,
    trustRoot,
    argv,
    digest: hash,
  } = data;
  if (
    v !== 1 ||
    typeof key !== "string" ||
    !KEY.test(key) ||
    path.basename(directory) !== key ||
    typeof generation !== "string" ||
    !UUID.test(generation) ||
    typeof user !== "string" ||
    typeof canonicalDir !== "string" ||
    typeof stateDir !== "string" ||
    typeof requestedDir !== "string" ||
    typeof node !== "string" ||
    typeof entry !== "string" ||
    typeof kernel !== "string" ||
    typeof nodeBin !== "string" ||
    (trustRoot !== undefined && typeof trustRoot !== "string") ||
    ![
      canonicalDir,
      stateDir,
      requestedDir,
      node,
      entry,
      kernel,
      nodeBin,
      ...(typeof trustRoot === "string" ? [trustRoot] : []),
    ].every((p) => path.isAbsolute(p)) ||
    !Array.isArray(argv) ||
    !argv.every((arg): arg is string => typeof arg === "string") ||
    typeof hash !== "string" ||
    !/^[a-f0-9]{64}$/.test(hash)
  ) {
    throw serviceFailure(
      "CONFLICT",
      "Read manifest",
      `Refusing an invalid registration in ${directory}.`,
    );
  }
  const plan = buildPlan(
    directory,
    {
      v,
      generation,
      key,
      owner: user,
      canonicalDir,
      stateDir,
      requestedDir,
      node,
      entry,
      kernel,
      nodeBin,
      argv,
      digest: hash,
      ...(typeof trustRoot === "string" ? { trustRoot } : {}),
    },
    env,
  );
  if (
    JSON.stringify(argv) !== JSON.stringify(plan.spec.programArguments) ||
    (plan.spec.platform !== "win32" && hash !== digest(plan.spec.content))
  ) {
    throw serviceFailure(
      "CONFLICT",
      "Validate manifest",
      "Stored launch arguments or configuration do not match the registration.",
    );
  }
  return plan;
}

async function locate(
  input: ServiceScope,
  allowDisconnected = false,
): Promise<Plan | undefined> {
  input = await registeredScope(input);
  const base = root(input.env);
  if (!(await existingPrivateDirectory(base))) return undefined;
  const requested = path.resolve(input.stateDir);
  let endpoint: ReturnType<typeof deriveL1Endpoint> | undefined;
  try {
    await lstat(requested);
    endpoint = deriveL1Endpoint(requested);
  } catch (error) {
    if (!missing(error) && !allowDisconnected) throw error;
  }
  if (endpoint) {
    const plan = await readPlan(path.join(base, endpoint.stateHash), input.env);
    if (plan && plan.manifest.canonicalDir !== endpoint.canonicalDir) {
      throw serviceFailure(
        "CONFLICT",
        "Bind registration",
        "The registered canonical state path does not match.",
      );
    }
    if (plan || !allowDisconnected) return plan;
  }
  if (!allowDisconnected) return undefined;
  let match: Plan | undefined;
  for (const key of await readdir(base)) {
    if (!KEY.test(key)) continue;
    const plan = await readPlan(path.join(base, key), input.env);
    if (
      plan &&
      [plan.manifest.requestedDir, plan.manifest.stateDir].includes(requested)
    ) {
      if (match)
        throw serviceFailure(
          "CONFLICT",
          "Locate registration",
          "More than one registration matches the disconnected state directory.",
        );
      match = plan;
    }
  }
  return match;
}

function intentPath(plan: Plan): string {
  return path.join(plan.directory, "intent.json");
}

function stagedSupervisor(plan: Plan): string {
  return path.join(plan.directory, `${plan.manifest.generation}.exe`);
}

async function finalizeSupervisor(plan: Plan): Promise<void> {
  if (plan.spec.platform !== "win32") return;
  const installed = path.join(plan.directory, SUPERVISOR_EXE);
  if (await file(installed)) return;
  const staging = stagedSupervisor(plan);
  const bytes = await file(staging);
  if (!bytes || digest(bytes) !== plan.manifest.digest) {
    throw serviceFailure(
      "CONFLICT",
      "Complete GUI supervisor installation",
      "The compiler artifact is missing or changed; uninstall before reinstalling.",
    );
  }
  await rename(staging, installed);
}

async function readIntent(plan: Plan): Promise<Intent | undefined> {
  const raw = await readJson(intentPath(plan));
  if (!raw) return undefined;
  const {
    generation,
    desired,
    startEpoch,
    pausedSession,
    stopTimedOut,
    revision,
  } = raw;
  if (
    generation !== plan.manifest.generation ||
    (desired !== "enabled" && desired !== "removing") ||
    typeof startEpoch !== "string" ||
    !UUID.test(startEpoch) ||
    (revision !== undefined &&
      (typeof revision !== "string" || !UUID.test(revision))) ||
    (pausedSession !== undefined && typeof pausedSession !== "string") ||
    (stopTimedOut !== undefined &&
      (stopTimedOut !== true ||
        (desired === "enabled" && typeof pausedSession !== "string")))
  ) {
    throw serviceFailure(
      "CONFLICT",
      "Read intent",
      "Invalid intent; inspect the private registration before retrying.",
    );
  }
  return {
    generation,
    desired,
    startEpoch,
    ...(typeof revision === "string" ? { revision } : {}),
    ...(typeof pausedSession === "string" ? { pausedSession } : {}),
    ...(stopTimedOut === true ? { stopTimedOut } : {}),
  };
}

function writeIntent(plan: Plan, intent: Intent): Promise<void> {
  return atomic(
    intentPath(plan),
    JSON.stringify({ ...intent, revision: randomUUID() }),
  );
}

async function validateState(plan: Plan): Promise<string> {
  const dir = plan.manifest.stateDir;
  const endpoint = (await existingPrivateDirectory(dir))
    ? deriveL1Endpoint(dir)
    : undefined;
  if (
    endpoint?.canonicalDir !== plan.manifest.canonicalDir ||
    endpoint.stateHash !== plan.manifest.key
  ) {
    throw serviceFailure(
      "CONFLICT",
      "Verify state directory",
      "Restore the original private directory or uninstall and reinstall the registration.",
    );
  }
  return dir;
}

async function registration(
  plan: Plan,
): Promise<"absent" | "owned" | "disabled"> {
  const { spec, manifest, directory, artifact } = plan;
  if (spec.platform === "win32") {
    const status = await windowsShortcut(
      "inspect",
      spec.shortcutName,
      directory,
      manifest.key,
    );
    if (status !== "foreign") return status;
  } else {
    const bytes = await file(artifact);
    if (!bytes) return "absent";
    if (digest(bytes) === manifest.digest) return "owned";
  }
  throw serviceFailure(
    "CONFLICT",
    "Verify OS registration",
    "The registration is not owned by this plan; no OS artifact was replaced or removed.",
  );
}

async function verifyRuntime(plan: Plan): Promise<void> {
  await validateState(plan);
  await checkRuntimeAccess(plan);
  if (plan.spec.platform === "win32") {
    const binary = await file(path.join(plan.directory, SUPERVISOR_EXE));
    if (!binary || digest(binary) !== plan.manifest.digest) {
      throw serviceFailure(
        "CONFLICT",
        "Verify GUI supervisor",
        "The supervisor is missing or changed; uninstall before reinstalling.",
      );
    }
  }
}

async function checkRuntimeAccess(plan: Plan): Promise<void> {
  const executable =
    process.platform === "win32" ? constants.R_OK : constants.X_OK;
  await Promise.all([
    access(plan.manifest.entry, constants.R_OK),
    ...[plan.manifest.node, plan.manifest.kernel, plan.manifest.nodeBin].map(
      (p) => access(p, executable),
    ),
  ]);
  if (plan.manifest.trustRoot)
    await validateTrustRootFile(plan.manifest.trustRoot);
}

async function nativePresence(plan: Plan): Promise<{
  running: boolean;
  loaded: boolean;
  failed: boolean;
  enabled: boolean;
  restartLimited?: true;
  pid?: number;
}> {
  const { spec } = plan;
  if (spec.platform === "win32") {
    let running = false;
    try {
      await file(path.join(plan.directory, "supervisor.lock"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
      running = true;
    }
    const claim = running
      ? (await file(path.join(plan.directory, "windows-child.txt")))?.toString(
          "utf8",
        )
      : undefined;
    const pid = Number(claim?.split(":")[1]);
    return {
      running,
      loaded: running,
      failed: false,
      enabled: true,
      ...(Number.isSafeInteger(pid) && pid > 0 ? { pid } : {}),
    };
  }
  if (spec.platform === "darwin") {
    return launchdPresence(await mac(["list"]), spec.label);
  }
  return systemdPresence(
    await linux([
      "show",
      "--all",
      spec.unitName,
      "--property=ActiveState,LoadState,UnitFileState,Result,ControlGroup,MainPID,FragmentPath",
    ]),
    plan.artifact,
  );
}

async function probeIpc(plan: Plan): Promise<L1IpcClient | undefined> {
  try {
    await lstat(plan.manifest.stateDir);
  } catch (error) {
    if (missing(error)) return undefined;
    throw error;
  }
  return new L1IpcClient({ stateDir: plan.manifest.stateDir });
}

async function managedExitUnconfirmed(
  plan: Plan,
  nativeRunning: boolean,
): Promise<boolean> {
  if (nativeRunning) return true;
  const record = await readJson(path.join(plan.directory, "run.json"));
  if (record?.generation !== plan.manifest.generation) return false;
  const lock = await inspectWorkbenchLock(plan.manifest.stateDir);
  return (
    lock.status === "malformed" ||
    lock.status === "unreadable" ||
    (lock.status === "live" &&
      record.workbenchRunId === lock.metadata.workbenchRunId)
  );
}

async function inspectPlan(
  plan: Plan,
  knownSession?: string,
): Promise<ServiceReport> {
  const base = { manager: plan.spec.manager, key: plan.manifest.key };
  const intent = await readIntent(plan);
  if (intent?.desired === "removing") {
    const timedOut =
      intent.stopTimedOut &&
      (await managedExitUnconfirmed(
        plan,
        (await nativePresence(plan)).running,
      ));
    return {
      ...base,
      registration: "disabled",
      phase: "removing",
      ready: false,
      ...(timedOut ? { error: STOP_TIMEOUT } : {}),
    };
  }
  const registered = await registration(plan);
  if (registered === "disabled")
    return {
      ...base,
      registration: "disabled",
      phase: "failed",
      ready: false,
      error: {
        code: "POLICY_DENIED",
        step: "Inspect Startup settings",
        remedy:
          "Enable the IPAB entry in Windows Startup settings before starting.",
      },
    };
  if (!intent || registered === "absent")
    return {
      ...base,
      registration: "partial",
      phase: "failed",
      ready: false,
      error: {
        code: "PARTIAL_REGISTRATION",
        step: "Inspect registration",
        remedy: "Retry service-install or run service-uninstall.",
      },
    };
  const native = await nativePresence(plan);
  const session =
    knownSession ?? (await loginSession(plan.spec, plan.directory));
  if (intent.pausedSession === session) {
    const pending = await managedExitUnconfirmed(plan, native.running);
    return {
      ...base,
      registration: native.enabled ? "enabled" : "disabled",
      phase: pending
        ? intent.stopTimedOut
          ? "failed"
          : "stopping"
        : "stopped",
      ready: false,
      ...(pending && intent.stopTimedOut ? { error: STOP_TIMEOUT } : {}),
    };
  }
  if (!native.enabled && !native.running)
    return {
      ...base,
      registration: "disabled",
      phase: "stopped",
      ready: false,
    };
  const run = await readJson(path.join(plan.directory, "run.json"));
  const activeRegistration = native.enabled ? "enabled" : "disabled";
  const observed =
    run?.generation === plan.manifest.generation &&
    run.session === session &&
    run.startEpoch === intent.startEpoch;
  const ipc =
    observed && run.phase === "ready" ? await probeIpc(plan) : undefined;
  if (ipc) {
    try {
      const status = await ipc.hostStatus({
        signal: AbortSignal.timeout(1000),
      });
      if (
        status.stateHash === base.key &&
        status.workbenchRunId === run?.workbenchRunId &&
        status.watchdog.state === "healthy" &&
        !status.shutdownFence &&
        native.running
      ) {
        return {
          ...base,
          registration: activeRegistration,
          phase: "ready",
          ready: true,
          workbenchRunId: status.workbenchRunId,
        };
      }
    } catch (error) {
      if (
        !isL1TransportUnavailableError(error) &&
        !(error instanceof Error && error.name === "TimeoutError")
      )
        throw error;
    }
  }
  const supervisor = await readJson(
    path.join(plan.directory, "supervisor.json"),
  );
  const current =
    supervisor?.generation === plan.manifest.generation &&
    supervisor.session === session &&
    supervisor.startEpoch === intent.startEpoch
      ? supervisor
      : undefined;
  const lost =
    !native.running &&
    (current?.phase === "starting" ||
      current?.phase === "recovering" ||
      (observed && run.phase !== "stopped"));
  if (
    current?.phase === "failed" ||
    native.failed ||
    (observed && run.code === "RESTART_LIMIT") ||
    (lost && !knownSession)
  ) {
    return {
      ...base,
      registration: activeRegistration,
      phase: "failed",
      ready: false,
      ...(typeof current?.attempt === "number"
        ? { attempt: current.attempt }
        : {}),
      ...(typeof current?.lastExit === "number"
        ? { lastExit: current.lastExit }
        : {}),
      error: {
        code: native.restartLimited
          ? "RESTART_LIMIT"
          : observed &&
              typeof run.code === "string" &&
              run.code !== "HOST_START_FAILED"
            ? run.code
            : typeof current?.code === "string"
              ? current.code
              : "MANAGED_HOST_FAILED",
        step: "Start managed host",
        remedy:
          "Check host paths and OS manager diagnostics, then run service-start.",
      },
    };
  }
  return {
    ...base,
    registration: activeRegistration,
    ready: false,
    phase:
      current?.phase === "recovering" ||
      (native.running && observed && run.phase === "ready")
        ? "recovering"
        : native.running
          ? "starting"
          : "stopped",
  };
}

export async function inspectHostService(
  input: ServiceScope,
): Promise<ServiceReport> {
  const spec = renderOsServiceSpec({ stateDir: input.stateDir });
  const plan = await locate(input, true);
  if (!plan)
    return {
      manager: spec.manager,
      registration: "absent",
      phase: "not-installed",
      ready: false,
    };
  return inspectPlan(plan);
}

function managedVersion(
  intent: Intent,
  workbenchRunId?: string,
): ManagedVersion {
  return {
    generation: intent.generation,
    revision: intent.revision ?? digest(JSON.stringify(intent)),
    startEpoch: intent.startEpoch,
    ...(workbenchRunId === undefined ? {} : { workbenchRunId }),
  };
}

function sameVersion(a: ManagedVersion, b: ManagedVersion): boolean {
  return (
    a.generation === b.generation &&
    a.revision === b.revision &&
    a.startEpoch === b.startEpoch &&
    a.workbenchRunId === b.workbenchRunId
  );
}

async function inspectManagedPlan(plan: Plan) {
  const intent = await readIntent(plan);
  const report = await inspectPlan(plan);
  const lock = await inspectWorkbenchLock(plan.manifest.stateDir);
  const idle = lock.status === "missing" || lock.status === "stale";
  let version: ManagedVersion | undefined;
  if (intent?.desired === "enabled" && report.registration === "enabled") {
    const latest = await readIntent(plan);
    if (latest && sameVersion(managedVersion(intent), managedVersion(latest))) {
      if (idle && !report.ready) version = managedVersion(intent);
      if (lock.status === "live") {
        const run = await readJson(path.join(plan.directory, "run.json"));
        if (
          run?.generation === intent.generation &&
          run.startEpoch === intent.startEpoch &&
          run.workbenchRunId === lock.metadata.workbenchRunId &&
          (!report.ready ||
            report.workbenchRunId === lock.metadata.workbenchRunId)
        ) {
          version = managedVersion(intent, lock.metadata.workbenchRunId);
        }
      }
    }
  }
  return { report, idle, version };
}

export async function inspectManaged(input: ServiceScope) {
  const plan = await locate(input);
  if (plan) return inspectManagedPlan(plan);
  const lock = await inspectWorkbenchLock(input.stateDir);
  const report: ServiceReport = {
    manager: renderOsServiceSpec({ stateDir: input.stateDir }).manager,
    registration: "absent",
    phase: "not-installed",
    ready: false,
  };
  return {
    report,
    idle: lock.status === "missing" || lock.status === "stale",
    version: undefined,
  };
}

function registrationConflict(): HostError {
  return serviceFailure(
    "MANAGED_SCOPE_CONFLICT",
    "Resolve managed Host",
    "The account has conflicting or unverifiable Host registrations. Check the user login registration and scope selection.",
  );
}

function accountServiceEnv(
  account: string,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...env,
    HOME: account,
    XDG_CONFIG_HOME: path.join(account, ".config"),
    XDG_STATE_HOME: path.join(account, ".local", "state"),
    LOCALAPPDATA: path.join(account, "AppData", "Local"),
    APPDATA: path.join(account, "AppData", "Roaming"),
  };
}

function storedServiceEnv(
  env: NodeJS.ProcessEnv,
  stored: JsonRecord | undefined,
): NodeJS.ProcessEnv {
  const resolved = { ...env };
  for (const name of [
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "LOCALAPPDATA",
  ] as const) {
    const value = stored?.[name];
    if (value !== undefined) {
      if (
        typeof value !== "string" ||
        !path.isAbsolute(value) ||
        value.includes("\0")
      )
        throw registrationConflict();
      resolved[name] = value;
    }
  }
  return resolved;
}

async function readScopeSelection(
  selection: string,
): Promise<JsonRecord | undefined> {
  const stat = await lstat(selection).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!stat) return undefined;
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    (process.platform !== "win32" &&
      (stat.uid !== process.geteuid?.() || (stat.mode & 0o077) !== 0))
  )
    throw registrationConflict();
  return readJson(selection);
}

async function registeredScope<T extends ServiceScope>(input: T): Promise<T> {
  if (!input.managedAccount) return input;
  const { controlDir, selection } = managedLocations(input.managedAccount);
  if (!(await existingPrivateDirectory(controlDir))) return input;
  const stored = await readScopeSelection(selection);
  if (!stored || stored.stateDir !== path.resolve(input.stateDir)) return input;
  return {
    ...input,
    env: storedServiceEnv(
      accountServiceEnv(input.managedAccount, input.env),
      stored,
    ),
  };
}

async function directoryEntries(directory: string): Promise<string[]> {
  return readdir(directory).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
}

async function registrations(env: NodeJS.ProcessEnv): Promise<Plan[]> {
  const base = root(env);
  if (!(await existingPrivateDirectory(base))) return [];
  const plans: Plan[] = [];
  for (const key of await readdir(base)) {
    if (!KEY.test(key)) continue;
    const plan = await readPlan(path.join(base, key), env);
    if (plan) plans.push(plan);
  }
  return plans;
}

async function accountRegistration(
  stable: NodeJS.ProcessEnv,
  hints: NodeJS.ProcessEnv,
  pinned: NodeJS.ProcessEnv,
  inspectLogin: boolean,
): Promise<Plan | undefined> {
  const legacy = { ...stable };
  for (const name of [
    "XDG_STATE_HOME",
    "XDG_CONFIG_HOME",
    "LOCALAPPDATA",
  ] as const) {
    const hint = hints[name];
    if (hint && path.isAbsolute(hint)) legacy[name] = hint;
  }
  const plans = new Map<string, Plan>();
  const seen = new Set<string>();
  for (const env of [pinned, stable, legacy]) {
    const base = root(env);
    if (seen.has(base)) continue;
    seen.add(base);
    for (const plan of await registrations(env))
      plans.set(plan.directory, plan);
  }
  if (process.platform === "linux") {
    // The enabled user unit is discoverable even when its private manifest lives
    // under a legacy XDG_STATE_HOME that the attaching Home has never seen.
    const configs = new Set([
      stable.XDG_CONFIG_HOME!,
      pinned.XDG_CONFIG_HOME!,
      legacy.XDG_CONFIG_HOME!,
    ]);
    const units = new Set<string>();
    for (const config of configs) {
      const directory = path.join(config, "systemd", "user");
      for (const name of await directoryEntries(directory)) {
        const key = /^ipab-host-([0-9a-f]{12}|[0-9a-f]{32})\.service$/.exec(
          name,
        )?.[1];
        if (!key) continue;
        const bytes = await file(path.join(directory, name));
        if (!bytes) continue;
        const encoded = /^WorkingDirectory="((?:[^\r\n"\\]|\\[\\"])*)"$/m.exec(
          bytes.toString("utf8"),
        )?.[1];
        const workdir = encoded?.replace(
          /\\\\|\\"|%%|\$\$/g,
          (pair) => pair[1]!,
        );
        if (
          key.length !== 32 ||
          !workdir ||
          !path.isAbsolute(workdir) ||
          escapeSystemdArg(workdir) !== `"${encoded}"` ||
          path.basename(workdir) !== key
        )
          throw registrationConflict();
        const base = path.dirname(workdir);
        const candidate = {
          ...stable,
          XDG_STATE_HOME: path.dirname(path.dirname(base)),
          XDG_CONFIG_HOME: config,
        };
        if (root(candidate) !== base) throw registrationConflict();
        const plan = await readPlan(workdir, candidate);
        if (!plan || plan.manifest.digest !== digest(bytes))
          throw registrationConflict();
        plans.set(workdir, plan);
        units.add(name);
      }
    }
    const bus = `/run/user/${process.geteuid?.() ?? -1}/bus`;
    if (
      inspectLogin &&
      (
        await lstat(bus).catch((error: unknown) => {
          if (missing(error)) return undefined;
          throw error;
        })
      )?.isSocket()
    ) {
      const output = await nativeCommand(
        "/usr/bin/systemctl",
        ["--user", "list-unit-files", "--no-legend", "--no-pager"],
        "Discover current-user IPAB Host units",
        { ...stable, DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` },
      );
      for (const line of output.split(/\r?\n/)) {
        const unit = line.trim().split(/\s+/)[0]!;
        if (
          /^ipab-host-[0-9a-f]{12,32}\.service$/.test(unit) &&
          !units.has(unit)
        )
          throw registrationConflict();
      }
    }
  }
  if (process.platform === "win32" && inspectLogin) {
    for (const name of await accountWindowsHostShortcuts()) {
      if (
        ![...plans.values()].some(
          (plan) => plan.artifact.toLowerCase() === name.toLowerCase(),
        )
      )
        throw registrationConflict();
    }
  }
  if (plans.size > 1) throw registrationConflict();
  return plans.values().next().value;
}

export async function resolveManagedHomeScope(
  account: string,
  env: NodeJS.ProcessEnv,
  choose: boolean,
  requested?: string,
) {
  const { controlDir, selection, defaultStateDir } = managedLocations(account);
  await ensureSecureDirectory(controlDir);
  const stored = await readScopeSelection(selection);
  const selected = stored?.stateDir;
  if (
    stored &&
    (typeof selected !== "string" ||
      !path.isAbsolute(selected) ||
      typeof stored.directoryId !== "string")
  )
    throw registrationConflict();
  const stable = accountServiceEnv(account, env);
  const pinned = storedServiceEnv(stable, stored);
  const plan = await accountRegistration(
    stable,
    env,
    pinned,
    choose && account === userInfo().homedir,
  );
  const registered = plan?.manifest.stateDir;
  const stateDir =
    typeof selected === "string"
      ? selected
      : (registered ?? requested ?? defaultStateDir);
  if (
    (selected !== undefined || registered !== undefined) &&
    !(await lstat(stateDir).catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw error;
    }))
  )
    throw registrationConflict();
  await ensureSecureDirectory(stateDir);
  const real = await realpath(stateDir);
  const directoryId = await directoryIdentity(real);
  if (
    (stored && (selected !== real || directoryId !== stored.directoryId)) ||
    (registered && (await realpath(registered)) !== real) ||
    (requested && (await realpath(requested)) !== real)
  )
    throw registrationConflict();
  const serviceEnv = plan?.env ?? pinned;
  if (
    choose &&
    (!stored ||
      (plan &&
        ["XDG_STATE_HOME", "XDG_CONFIG_HOME", "LOCALAPPDATA"].some(
          (key) => serviceEnv[key] !== stored[key],
        )))
  ) {
    await atomic(
      selection,
      `${JSON.stringify({
        stateDir: real,
        directoryId,
        XDG_STATE_HOME: serviceEnv.XDG_STATE_HOME,
        XDG_CONFIG_HOME: serviceEnv.XDG_CONFIG_HOME,
        LOCALAPPDATA: serviceEnv.LOCALAPPDATA,
      })}\n`,
    );
  }
  return { endpoint: deriveL1Endpoint(real), serviceEnv };
}

export async function managedHomeRegistrationPaused(
  input: ServiceScope,
): Promise<boolean> {
  const plan = await locate(input);
  if (!plan) return false;
  const intent = await readIntent(plan);
  return Boolean(
    intent?.pausedSession &&
    intent.pausedSession === (await loginSession(plan.spec, plan.directory)),
  );
}

function managedConflict(): HostError {
  return serviceFailure(
    "MANAGED_CONFLICT",
    "Apply managed action",
    "The managed registration, intent, or Host changed. Refresh and try again.",
  );
}

type ScopeCheck = () => Promise<void>;

interface ManagedActionResult {
  readonly report: ServiceReport;
  readonly version?: ManagedVersion;
}

export async function applyManaged(
  input: ServiceScope,
  action: "start" | "stop",
  key: string,
  expected: ManagedVersion,
  signal?: AbortSignal,
  checkScope?: ScopeCheck,
): Promise<ManagedActionResult> {
  const plan = await locate(input);
  if (!plan || plan.manifest.key !== key) throw managedConflict();
  const result = await withPlan(plan, async () => {
    await validateState(plan);
    const { report, version, idle } = await inspectManagedPlan(plan);
    if (report.error?.code === "STOP_TIMEOUT") throw stopTimeout();
    if (!version || !sameVersion(version, expected)) throw managedConflict();
    if (action === "start") {
      if (!idle || (report.phase !== "stopped" && report.phase !== "failed"))
        throw managedConflict();
      return { start: await startLocked(plan, false, signal, checkScope) };
    }
    if (!["ready", "starting", "recovering"].includes(report.phase))
      throw managedConflict();
    const intent = await readIntent(plan);
    if (!intent) throw managedConflict();
    const session = await loginSession(plan.spec, plan.directory);
    await checkScope?.();
    signal?.throwIfAborted();
    await pauseManaged(plan, intent, session, expected);
    const stopped = await inspectManagedPlan(plan);
    if (stopped.report.phase !== "stopped" || !stopped.idle || !stopped.version)
      throw managedConflict();
    return { report: stopped.report, version: stopped.version };
  });
  if ("start" in result)
    return finishManagedStart(plan, result.start, signal, checkScope);
  return result;
}

function withPlan<T>(plan: Plan, operation: () => Promise<T>): Promise<T> {
  return withDirectoryLock(plan.directory, async () => {
    const current = await readPlan(plan.directory, plan.env);
    if (
      current?.manifest.generation !== plan.manifest.generation ||
      (await owner()) !== plan.manifest.owner
    ) {
      throw serviceFailure(
        "CONFLICT",
        "Lock registration",
        "The registration changed or belongs to a different user.",
      );
    }
    return operation();
  });
}

async function withDirectoryLock<T>(
  directory: string,
  operation: () => Promise<T>,
): Promise<T> {
  const lock = await acquireWorkbenchLock(directory, {
    verifyDirectory: false,
  });
  try {
    return await operation();
  } finally {
    await lock.release();
  }
}

async function ensureNoForeignHost(plan: Plan): Promise<void> {
  const lock = await inspectWorkbenchLock(plan.manifest.stateDir);
  if (lock.status !== "missing" && lock.status !== "stale") {
    throw serviceFailure(
      "CONFLICT",
      "Check existing host",
      "Stop the current host before starting a managed host.",
    );
  }
}

async function register(
  plan: Plan,
  signal?: AbortSignal,
  checkScope?: ScopeCheck,
  firstInstall = false,
): Promise<void> {
  const { spec, directory, artifact, manifest } = plan;
  const existing = await registration(plan);
  if (firstInstall && existing !== "absent") throw managedConflict();
  if (existing === "absent") {
    if (spec.platform === "win32") {
      await checkScope?.();
      signal?.throwIfAborted();
      if (
        (await windowsShortcut(
          "register",
          spec.shortcutName,
          directory,
          manifest.key,
          firstInstall,
        )) !== "owned"
      ) {
        throw serviceFailure(
          "CONFLICT",
          "Install Startup link",
          "The Startup link does not match the current registration.",
        );
      }
    } else {
      await checkScope?.();
      signal?.throwIfAborted();
      await mkdir(path.dirname(artifact), { recursive: true, mode: 0o700 });
      if ((await realpath(path.dirname(artifact))) !== path.dirname(artifact)) {
        throw serviceFailure(
          "CONFLICT",
          "Install configuration",
          "Refusing an aliased OS manager configuration directory.",
        );
      }
      await checkScope?.();
      signal?.throwIfAborted();
      await atomic(artifact, spec.content, true);
    }
  }
  if (spec.platform === "linux") {
    const commands = posixServiceCommands(spec, artifact);
    await checkScope?.();
    signal?.throwIfAborted();
    await executePosixCommands(spec, commands.prepare);
    await nativePresence(plan);
    await checkScope?.();
    signal?.throwIfAborted();
    await executePosixCommands(spec, commands.register);
    if (!(await nativePresence(plan)).enabled)
      throw serviceFailure(
        "MANAGER_ERROR",
        "Verify systemd registration",
        "The user manager did not report the unit enabled; retry service-install.",
      );
  }
  if ((await registration(plan)) !== "owned")
    throw serviceFailure(
      "MANAGER_ERROR",
      "Verify registration",
      "OS registration did not persist.",
    );
}

interface PendingStart {
  readonly plan: Plan;
  readonly session: string;
  readonly startEpoch: string;
}

async function waitReady(
  { plan, session, startEpoch }: PendingStart,
  signal?: AbortSignal,
): Promise<ServiceReport> {
  const end = performance.now() + START_MS;
  do {
    signal?.throwIfAborted();
    const report = await inspectPlan(plan, session);
    const intent = await readIntent(plan);
    if (
      intent?.desired !== "enabled" ||
      intent.startEpoch !== startEpoch ||
      intent.pausedSession === session
    ) {
      throw serviceFailure(
        "START_CANCELLED",
        "Wait for managed IPC",
        "Another command stopped, removed, or replaced this start.",
      );
    }
    if (report.ready || report.phase === "failed") return report;
    if (signal) await delay(500, undefined, { signal });
    else await delay(500);
  } while (performance.now() < end);
  throw serviceFailure(
    "START_TIMEOUT",
    "Wait for managed IPC",
    "Host did not become ready; run service-status and inspect the OS manager.",
  );
}

async function startLocked(
  plan: Plan,
  install: boolean,
  signal?: AbortSignal,
  checkScope?: ScopeCheck,
  firstInstall = false,
): Promise<ServiceReport | PendingStart> {
  signal?.throwIfAborted();
  await verifyRuntime(plan);
  const session = await loginSession(plan.spec, plan.directory);
  if ((await registration(plan)) === "disabled") {
    throw serviceFailure(
      "POLICY_DENIED",
      "Inspect Startup settings",
      "Enable the IPAB entry in Windows Startup settings before starting.",
    );
  }
  const intent = await readIntent(plan);
  if (firstInstall && intent) throw managedConflict();
  if (intent?.desired === "removing") {
    throw serviceFailure(
      "CONFLICT",
      "Start managed host",
      "Complete service-uninstall before reinstalling.",
    );
  }
  if (intent) {
    const report = await inspectPlan(plan, session);
    if (report.ready) return report;
    if (report.phase === "stopping" || report.error?.code === "STOP_TIMEOUT")
      throw stopTimeout();
    if (report.phase === "starting" || report.phase === "recovering")
      return { plan, session, startEpoch: intent.startEpoch };
  }
  await ensureNoForeignHost(plan);
  if (install) await register(plan, signal, checkScope, firstInstall);
  else if (!intent || (await registration(plan)) !== "owned") {
    throw serviceFailure(
      "NOT_INSTALLED",
      "Start managed host",
      "Complete service-install first.",
    );
  }
  const { spec, manifest } = plan;
  const startEpoch = randomUUID();
  const nextIntent: Intent = {
    generation: manifest.generation,
    desired: "enabled",
    startEpoch,
  };
  if (spec.platform === "win32") {
    if (firstInstall) await ensureNoForeignHost(plan);
    await checkScope?.();
    signal?.throwIfAborted();
    await writeIntent(plan, nextIntent);
    await checkScope?.();
    signal?.throwIfAborted();
    await activateWindows(plan.directory, manifest.key);
  } else {
    const commands = posixServiceCommands(spec, plan.artifact);
    const native = await nativePresence(plan);
    if (firstInstall) await ensureNoForeignHost(plan);
    await checkScope?.();
    signal?.throwIfAborted();
    // systemd retains the start-limit counter even after a clean stop.
    if (spec.platform === "linux" && (intent || native.failed))
      await executePosixCommands(spec, commands.reset);
    await checkScope?.();
    signal?.throwIfAborted();
    await writeIntent(plan, nextIntent);
    await checkScope?.();
    signal?.throwIfAborted();
    await executePosixCommands(spec, commands.activate(native.loaded));
  }
  return { plan, session, startEpoch };
}

function finishStart(
  result: ServiceReport | PendingStart,
  signal?: AbortSignal,
): Promise<ServiceReport> {
  return "plan" in result ? waitReady(result, signal) : Promise.resolve(result);
}

async function finishManagedStart(
  plan: Plan,
  started: ServiceReport | PendingStart,
  signal?: AbortSignal,
  checkScope?: ScopeCheck,
): Promise<ManagedActionResult> {
  const report = await finishStart(started, signal);
  signal?.throwIfAborted();
  if (report.error?.code === "STOP_TIMEOUT") throw stopTimeout();
  if (!report.ready) return { report };
  await checkScope?.();
  const current = await readPlan(plan.directory, plan.env);
  if (current?.manifest.generation !== plan.manifest.generation)
    throw managedConflict();
  const verified = await inspectManagedPlan(current);
  await checkScope?.();
  signal?.throwIfAborted();
  if (verified.report.error?.code === "STOP_TIMEOUT") throw stopTimeout();
  if (
    !verified.report.ready ||
    !report.workbenchRunId ||
    verified.version?.workbenchRunId !== report.workbenchRunId ||
    ("startEpoch" in started &&
      verified.version.startEpoch !== started.startEpoch)
  )
    throw managedConflict();
  return { report: verified.report, version: verified.version };
}

async function installScope(input: ServiceInputs) {
  const currentOwner = await owner();
  const requestedDir = path.resolve(input.stateDir);
  if (!(await existingPrivateDirectory(requestedDir))) {
    throw serviceFailure(
      "NOT_INITIALIZED",
      "Check state directory",
      "Initialize the workbench explicitly before installing OS hosting.",
    );
  }
  const stateDir = await realpath(requestedDir);
  const endpoint = deriveL1Endpoint(stateDir);
  return { currentOwner, requestedDir, stateDir, endpoint };
}

type InstallScope = Awaited<ReturnType<typeof installScope>>;

async function discoverLocalTrustRoot(stateDir: string): Promise<string> {
  const directory = path.join(stateDir, "local-trust");
  const root = path.join(directory, "root.jwk.json");
  const invalid = () =>
    serviceFailure(
      "INVALID_TRUST_ROOT",
      "Check local Trust root",
      "Initialize local Trust for this workbench or restore its regular public root key before installing.",
    );
  if (!(await existingPrivateDirectory(directory))) throw invalid();
  try {
    const stat = await lstat(root);
    if (!stat.isFile() || stat.nlink !== 1) throw invalid();
  } catch (error) {
    if (missing(error)) throw invalid();
    throw error;
  }
  return root;
}

async function resolveInstallRuntime(input: ServiceInputs) {
  const node = await realpath(process.execPath);
  const entry = await realpath(input.entry);
  const kernel = await realpath(
    input.kernelBin ??
      (await import("@ipab/kernel")).resolveKernelBinaryPath({
        env: input.env,
      }),
  );
  const nodeBin =
    input.nodeBin !== undefined
      ? await realpath(path.resolve(input.nodeBin))
      : node;
  const trustRoot =
    input.trustRoot !== undefined
      ? await realpath(path.resolve(input.trustRoot))
      : undefined;
  if (trustRoot) await validateTrustRootFile(trustRoot);
  return { node, entry, kernel, nodeBin, trustRoot };
}

async function preliminaryPlan(
  input: ServiceInputs,
  directory: string,
  { currentOwner, requestedDir, stateDir, endpoint }: InstallScope,
  discoverTrust = false,
): Promise<Plan> {
  const { node, entry, kernel, nodeBin, trustRoot } =
    await resolveInstallRuntime(
      discoverTrust && input.trustRoot === undefined
        ? { ...input, trustRoot: await discoverLocalTrustRoot(stateDir) }
        : input,
    );
  return buildPlan(
    directory,
    {
      v: 1,
      generation: randomUUID(),
      key: endpoint.stateHash,
      owner: currentOwner,
      canonicalDir: endpoint.canonicalDir,
      stateDir,
      requestedDir,
      node,
      entry,
      kernel,
      nodeBin,
      argv: [],
      digest: "",
      ...(trustRoot !== undefined ? { trustRoot } : {}),
    },
    input.env,
  );
}

async function assertRegistrationAbsent(
  plan: Plan,
  firstInstall: boolean,
): Promise<void> {
  const { spec, manifest, directory, artifact } = plan;
  const legacy = legacyOsServiceKey(manifest.requestedDir);
  if (spec.platform === "win32") {
    const registered = await findLegacyWindowsService(
      manifest.stateDir,
      legacy,
    );
    if (registered)
      throw serviceFailure(
        "CONFLICT",
        "Detect legacy SCM registration",
        `Ask the original installer to retire ${registered} before enabling user hosting.`,
      );
    if ((await registration(plan)) !== "absent")
      throw serviceFailure(
        "CONFLICT",
        "Check Startup folder",
        "A same-name unmanaged link already exists.",
      );
    if (await file(path.join(directory, SUPERVISOR_EXE)))
      throw serviceFailure(
        "CONFLICT",
        "Compile supervisor",
        "An unclaimed supervisor artifact exists; inspect and remove it before retrying.",
      );
  } else {
    const oldName =
      spec.platform === "darwin"
        ? `work.silvermoon.ipab.host.${legacy}.plist`
        : `ipab-host-${legacy}.service`;
    if (await file(path.join(path.dirname(artifact), oldName)))
      throw serviceFailure(
        "CONFLICT",
        "Detect legacy registration",
        `Retire ${oldName} before enabling user hosting.`,
      );
    if (await file(artifact))
      throw serviceFailure(
        "CONFLICT",
        "Check manager directory",
        "A same-name unmanaged configuration already exists.",
      );
    await loginSession(spec, directory);
    if (spec.platform === "darwin" || firstInstall) {
      const native = await nativePresence(plan);
      if (
        native.loaded ||
        native.running ||
        (spec.platform === "linux" && native.enabled)
      )
        throw serviceFailure(
          "CONFLICT",
          spec.platform === "darwin"
            ? "Check launchd domain"
            : "Check user manager",
          spec.platform === "darwin"
            ? "A same-name unmanaged LaunchAgent is already loaded."
            : "A same-name unmanaged service is already registered.",
        );
    }
  }
}

async function prepareSupervisor(plan: Plan): Promise<string> {
  if (plan.spec.platform !== "win32") return digest(plan.spec.content);
  const staging = stagedSupervisor(plan);
  try {
    await compileWindowsSupervisor(staging);
    const bytes = await readFile(staging);
    const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : -1;
    if (
      pe < 64 ||
      pe + 94 > bytes.length ||
      bytes.toString("ascii", pe, pe + 4) !== "PE\0\0" ||
      bytes.readUInt16LE(pe + 92) !== 2
    )
      throw serviceFailure(
        "UNSUPPORTED",
        "Validate GUI supervisor",
        "Compiler output is not a GUI PE executable.",
      );
    return digest(bytes);
  } catch (error) {
    await removeFile(staging);
    throw error;
  }
}

async function persistPlan(
  preliminary: Plan,
  check?: ScopeCheck,
): Promise<Plan> {
  await check?.();
  const hash = await prepareSupervisor(preliminary);
  const plan: Plan = {
    ...preliminary,
    manifest: {
      ...preliminary.manifest,
      digest: hash,
      argv: preliminary.spec.programArguments,
    },
  };
  try {
    await check?.();
    await atomic(
      path.join(plan.directory, "manifest.json"),
      JSON.stringify(plan.manifest),
      true,
    );
  } catch (error) {
    if (check && plan.spec.platform === "win32")
      await removeFile(stagedSupervisor(plan));
    throw error;
  }
  await check?.();
  await finalizeSupervisor(plan);
  return plan;
}

async function directoryIdentity(directory: string): Promise<string> {
  try {
    const stat = await lstat(directory, { bigint: true });
    if (stat.isDirectory())
      return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
  } catch (error) {
    if (!missing(error)) throw error;
  }
  throw managedConflict();
}

async function guardedInstallScope(input: ServiceInputs, expectedKey: string) {
  const requestedDir = path.resolve(input.stateDir);
  const identity = await directoryIdentity(requestedDir);
  const scope = await installScope(input);
  if (
    scope.endpoint.stateHash !== expectedKey ||
    (await directoryIdentity(requestedDir)) !== identity
  )
    throw managedConflict();
  return { scope, identity };
}

async function assertFreshPlan(plan: Plan): Promise<void> {
  if (await existingPrivateDirectory(plan.directory)) {
    // The directory lock is the only file a fresh install is allowed to reuse.
    const lockName = path.basename(getWorkbenchLockPath(plan.directory));
    if ((await readdir(plan.directory)).some((name) => name !== lockName))
      throw managedConflict();
  }
  await ensureNoForeignHost(plan);
  try {
    await new L1IpcClient({ stateDir: plan.manifest.stateDir }).hostStatus({
      signal: AbortSignal.timeout(1000),
    });
  } catch (error) {
    if (!isL1TransportUnavailableError(error)) throw error;
    await assertRegistrationAbsent(plan, true);
    return;
  }
  throw managedConflict();
}

export async function preflightManagedInstall(
  input: ServiceInputs,
  expectedKey: string,
): Promise<void> {
  input = await registeredScope(input);
  const { scope, identity } = await guardedInstallScope(input, expectedKey);
  const base = root(input.env);
  const resolvedBase = (await existingPrivateDirectory(base))
    ? await realpath(base)
    : base;
  const plan = await preliminaryPlan(
    input,
    path.join(resolvedBase, expectedKey),
    scope,
    true,
  );
  await checkRuntimeAccess(plan);
  await assertFreshPlan(plan);
  if ((await directoryIdentity(scope.requestedDir)) !== identity)
    throw managedConflict();
}

async function withRegistrationScope<T>(
  input: ServiceInputs,
  operation: (bound: ServiceInputs) => Promise<T>,
  signal?: AbortSignal,
  authorize?: ScopeCheck,
): Promise<T> {
  const account = input.managedAccount;
  if (!account) return operation(input);
  const { controlDir } = managedLocations(account);
  await installScope(input);
  await ensureSecureDirectory(controlDir);
  return withLocalStartGate(
    path.join(controlDir, "startup.sqlite"),
    async () => {
      await authorize?.();
      signal?.throwIfAborted();
      const { serviceEnv } = await resolveManagedHomeScope(
        account,
        input.env,
        true,
        input.stateDir,
      );
      return operation({ ...input, env: serviceEnv });
    },
    signal ?? AbortSignal.timeout(START_MS),
  );
}

export function installManagedIfAbsent(
  input: ServiceInputs,
  expectedKey: string,
  signal: AbortSignal,
  checkScope?: ScopeCheck,
): Promise<ManagedActionResult> {
  return withRegistrationScope(
    input,
    (bound) => installSelectedIfAbsent(bound, expectedKey, signal, checkScope),
    signal,
    async () => {
      await guardedInstallScope(input, expectedKey);
      await checkScope?.();
    },
  );
}

async function installSelectedIfAbsent(
  input: ServiceInputs,
  expectedKey: string,
  signal: AbortSignal,
  checkScope?: ScopeCheck,
): Promise<ManagedActionResult> {
  signal.throwIfAborted();
  const { scope, identity } = await guardedInstallScope(input, expectedKey);
  const base = await ensureSecureDirectory(root(input.env));
  const directory = await ensureSecureDirectory(path.join(base, expectedKey));
  const check = async () => {
    await checkScope?.();
    if (
      (await directoryIdentity(scope.requestedDir)) !== identity ||
      (await realpath(scope.requestedDir)) !== scope.stateDir
    )
      throw managedConflict();
    signal.throwIfAborted();
  };
  const { plan, started } = await withDirectoryLock(directory, async () => {
    await check();
    const locked = await installScope(input);
    if (
      locked.currentOwner !== scope.currentOwner ||
      locked.endpoint.stateHash !== expectedKey ||
      locked.endpoint.canonicalDir !== scope.endpoint.canonicalDir
    )
      throw managedConflict();
    const preliminary = await preliminaryPlan(input, directory, locked, true);
    await checkRuntimeAccess(preliminary);
    await assertFreshPlan(preliminary);
    const plan = await persistPlan(preliminary, async () => {
      await ensureNoForeignHost(preliminary);
      await check();
    });
    const started = await startLocked(plan, true, signal, check, true);
    return { plan, started };
  }).catch((error: unknown) => {
    if (
      (error instanceof L1EndpointError && error.code === "LOCK_HELD") ||
      (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST"
    )
      throw managedConflict();
    throw error;
  });
  return finishManagedStart(plan, started, signal, check);
}

export function installHostService(
  input: ServiceInputs,
): Promise<ServiceReport> {
  return withRegistrationScope(input, installSelectedHostService);
}

async function installSelectedHostService(
  input: ServiceInputs,
): Promise<ServiceReport> {
  const scope = await installScope(input);
  const { currentOwner, endpoint } = scope;
  const base = await ensureSecureDirectory(root(input.env));
  const directory = await ensureSecureDirectory(
    path.join(base, endpoint.stateHash),
  );
  const result = await withDirectoryLock(directory, async () => {
    const preliminary = await preliminaryPlan(input, directory, scope);
    const { node, entry, kernel, nodeBin, trustRoot } = preliminary.manifest;
    const existing = await readPlan(directory, input.env);
    if (existing) {
      const m = existing.manifest;
      if (
        m.owner !== currentOwner ||
        m.canonicalDir !== endpoint.canonicalDir ||
        m.node !== node ||
        m.entry !== entry ||
        m.kernel !== kernel ||
        m.nodeBin !== nodeBin ||
        m.trustRoot !== trustRoot
      ) {
        throw serviceFailure(
          "CONFLICT",
          "Install registration",
          "The plan changed; uninstall the previous plan before installing.",
        );
      }
      if ((await readIntent(existing))?.desired !== "removing")
        await finalizeSupervisor(existing);
      return startLocked(existing, true);
    }
    await ensureNoForeignHost(preliminary);
    await assertRegistrationAbsent(preliminary, false);
    const plan = await persistPlan(preliminary);
    return startLocked(plan, true);
  });
  return finishStart(result);
}

export async function startHostService(
  input: ServiceInputs,
): Promise<ServiceReport> {
  const plan = await locate(input);
  if (!plan)
    throw serviceFailure(
      "NOT_INSTALLED",
      "Locate registration",
      "Run service-install first.",
    );
  return finishStart(await withPlan(plan, () => startLocked(plan, false)));
}

const STOP_TIMEOUT = {
  code: "STOP_TIMEOUT",
  step: "Wait for managed host exit",
  remedy: "Automatic starts remain blocked; inspect the OS manager and retry.",
};

function stopTimeout(): HostError {
  return serviceFailure(
    STOP_TIMEOUT.code,
    STOP_TIMEOUT.step,
    STOP_TIMEOUT.remedy,
  );
}

async function stopManaged(
  plan: Plan,
  intent: Intent,
  expected?: ManagedVersion,
): Promise<void> {
  const end = performance.now() + STOP_MS;
  const receiptPath = path.join(plan.directory, "run.json");
  const record = await readJson(receiptPath);
  const ipc =
    record?.generation === plan.manifest.generation &&
    typeof record.workbenchRunId === "string" &&
    (!expected || record.workbenchRunId === expected.workbenchRunId)
      ? await probeIpc(plan)
      : undefined;
  let reset: Error | undefined;
  if (ipc && typeof record?.workbenchRunId === "string") {
    try {
      const status = await ipc.hostStatus({
        signal: AbortSignal.timeout(1000),
      });
      if (
        status.workbenchRunId === record.workbenchRunId &&
        status.stateHash === plan.manifest.key &&
        status.capabilities?.shutdownExpectedWorkbenchRunId &&
        !status.shutdownFence
      ) {
        await ipc.hostShutdown({
          expectedWorkbenchRunId: record.workbenchRunId,
          signal: AbortSignal.timeout(2000),
        });
      }
    } catch (error) {
      if (
        error instanceof Error &&
        !(error instanceof L1IpcError) &&
        "code" in error &&
        error.code === "ECONNRESET"
      ) {
        // The monitor can observe the pause before status or shutdown reaches IPC.
        reset = error;
      } else if (
        !isL1TransportUnavailableError(error) &&
        !(error instanceof Error && error.name === "TimeoutError")
      ) {
        throw error;
      }
    }
  }
  const session = intent.pausedSession;
  do {
    if (
      !(await managedExitUnconfirmed(
        plan,
        (await nativePresence(plan)).running,
      ))
    ) {
      const current =
        session !== undefined || reset ? await readIntent(plan) : undefined;
      if (reset) {
        const exited = await readJson(receiptPath);
        if (
          current?.desired !== intent.desired ||
          current.startEpoch !== intent.startEpoch ||
          current.pausedSession !== session ||
          record?.startEpoch !== intent.startEpoch ||
          (session !== undefined && record.session !== session) ||
          exited?.phase !== "stopped" ||
          exited.generation !== intent.generation ||
          exited.startEpoch !== intent.startEpoch ||
          exited.session !== record.session ||
          exited.workbenchRunId !== record.workbenchRunId
        )
          throw reset;
      }
      if (session === undefined || current?.pausedSession === session) return;
    }
    await delay(250);
  } while (performance.now() < end);
  await writeIntent(plan, { ...intent, stopTimedOut: true });
  throw stopTimeout();
}

async function pauseManaged(
  plan: Plan,
  intent: Intent,
  session: string,
  expected?: ManagedVersion,
) {
  const paused: Intent = {
    generation: intent.generation,
    desired: intent.desired,
    startEpoch: intent.startEpoch,
    pausedSession: session,
  };
  await writeIntent(plan, paused);
  await stopManaged(plan, paused, expected);
}

export async function stopHostService(input: ServiceInputs): Promise<boolean> {
  const plan = await locate(input);
  if (!plan) return false;
  return withPlan(plan, async () => {
    const intent = await readIntent(plan);
    if (!intent || intent.desired !== "enabled") return false;
    const lock = await inspectWorkbenchLock(plan.manifest.stateDir);
    const run = await readJson(path.join(plan.directory, "run.json"));
    if (
      lock.status === "live" &&
      (run?.generation !== plan.manifest.generation ||
        run.workbenchRunId !== lock.metadata.workbenchRunId) &&
      (await nativePresence(plan)).pid !== lock.metadata.pid
    )
      return false;
    const session = await loginSession(plan.spec, plan.directory);
    await pauseManaged(plan, intent, session);
    return true;
  });
}

export async function uninstallHostService(
  input: ServiceInputs,
): Promise<ServiceReport> {
  const plan = await locate(input, true);
  if (!plan) return inspectHostService(input);
  return withPlan(plan, async () => {
    const { spec, manifest, directory } = plan;
    const present = await registration(plan);
    const intent = await readIntent(plan);
    const removing: Intent = {
      generation: manifest.generation,
      desired: "removing",
      startEpoch: intent?.startEpoch ?? randomUUID(),
    };
    await writeIntent(plan, removing);
    if (present !== "absent") {
      if (spec.platform === "win32") {
        if (
          (await windowsShortcut(
            "remove",
            spec.shortcutName,
            directory,
            manifest.key,
          )) !== "absent"
        ) {
          throw serviceFailure(
            "CONFLICT",
            "Remove Startup link",
            "Link ownership changed during uninstall.",
          );
        }
      } else {
        await executePosixCommands(
          spec,
          posixServiceCommands(spec, plan.artifact).disable,
        );
        await removeFile(plan.artifact);
      }
    }
    await stopManaged(plan, removing);
    if (spec.platform !== "win32") {
      const loaded =
        spec.platform === "darwin" && (await nativePresence(plan)).loaded;
      await executePosixCommands(
        spec,
        posixServiceCommands(spec, plan.artifact).unload(loaded),
      );
    }
    if ((await registration(plan)) !== "absent")
      throw serviceFailure(
        "MANAGER_ERROR",
        "Verify removal",
        "Registration still exists.",
      );
    const exe = path.join(directory, SUPERVISOR_EXE);
    if (spec.platform === "win32") {
      const binary = await file(exe);
      if (binary && digest(binary) !== manifest.digest) {
        throw serviceFailure(
          "CONFLICT",
          "Remove supervisor",
          "A modified supervisor was left in place for inspection.",
        );
      }
      await removeFile(exe);
      const staging = stagedSupervisor(plan);
      const staged = await file(staging);
      if (staged && digest(staged) !== manifest.digest) {
        throw serviceFailure(
          "CONFLICT",
          "Remove staged supervisor",
          "A modified compiler artifact was left in place for inspection.",
        );
      }
      await removeFile(staging);
    }
    for (const name of [
      "run.json",
      "supervisor.json",
      "supervisor.lock",
      "windows-child.txt",
      "job-drained.txt",
      "intent.json",
      "manifest.json",
    ]) {
      await removeFile(path.join(directory, name));
    }
    return {
      manager: spec.manager,
      registration: "absent",
      phase: "not-installed",
      ready: false,
    };
  });
}

export async function runManagedHost(
  input: ServiceInputs,
  generation: string,
): Promise<number> {
  input = await registeredScope(input);
  const plan = await readPlan(process.cwd(), input.env);
  if (
    !plan ||
    plan.manifest.generation !== generation ||
    (await owner()) !== plan.manifest.owner
  ) {
    throw serviceFailure(
      "CONFLICT",
      "Enter managed host",
      "This entry is restricted to the currently registered generation.",
    );
  }
  const { manifest, spec } = plan;
  if (
    spec.platform === "win32" &&
    (await file(path.join(plan.directory, "windows-child.txt")))?.toString(
      "utf8",
    ) !== `${generation}:${process.pid}`
  ) {
    throw serviceFailure(
      "CONFLICT",
      "Enter Windows Job",
      "The current process was not launched by the registered GUI supervisor.",
    );
  }
  const expectedArgv = [
    await realpath(process.execPath),
    ...process.argv.slice(1),
  ];
  if (JSON.stringify(expectedArgv) !== JSON.stringify(manifest.argv)) {
    throw serviceFailure(
      "CONFLICT",
      "Verify managed argv",
      "The registered runtime or arguments changed.",
    );
  }
  const session = await loginSession(spec, plan.directory);
  const intent = await readIntent(plan);
  if (intent?.desired !== "enabled" || intent.pausedSession === session)
    return 0;
  const startEpoch = intent.startEpoch;
  const receipt = path.join(plan.directory, "run.json");
  const abort = new AbortController();
  let host: L1Host | undefined;
  let running = false;
  let failure: Error | undefined;
  let monitor = Promise.resolve();
  const intentWithdrawn = async (): Promise<boolean> => {
    const next = await readIntent(plan);
    return (
      next?.desired !== "enabled" ||
      next.startEpoch !== startEpoch ||
      next.pausedSession === session
    );
  };
  const verifyIntent = async (): Promise<void> => {
    if (await intentWithdrawn()) {
      abort.abort(new Error("Managed start withdrawn."));
      if (running) await host?.stop();
    }
    abort.signal.throwIfAborted();
  };
  const runId = randomUUID();
  const observe = (phase: string, attempts: readonly number[], code?: string) =>
    atomic(
      receipt,
      JSON.stringify({
        generation,
        session,
        startEpoch,
        phase,
        attempts,
        workbenchRunId: runId,
        pid: process.pid,
        code,
        updatedAt: new Date().toISOString(),
      }),
    );
  const previous = await readJson(receipt);
  const now = Date.now();
  const attempts =
    previous?.generation === generation &&
    previous.session === session &&
    previous.startEpoch === startEpoch &&
    Array.isArray(previous.attempts)
      ? previous.attempts.filter(
          (entry): entry is number =>
            typeof entry === "number" && entry > now - 120_000 && entry <= now,
        )
      : [];
  if (spec.platform === "darwin" && attempts.length >= 5) {
    await observe("failed", attempts, "RESTART_LIMIT");
    return 0;
  }
  attempts.push(now);
  const recordExit = async (): Promise<number> => {
    if (await intentWithdrawn()) {
      await observe("stopped", attempts);
      return 0;
    }
    await observe("failed", attempts, "UNEXPECTED_EXIT");
    return 1;
  };
  const requestShutdown = () => {
    abort.abort(new Error("Managed host received an OS stop signal."));
    if (running) {
      monitor = monitor.then(() => host?.stop()).catch(recordMonitorFailure);
    }
  };
  const recordMonitorFailure = (error: unknown) => {
    if (error !== abort.signal.reason) {
      failure =
        error instanceof Error
          ? error
          : new Error("Managed host monitor failed.", { cause: error });
      if (!abort.signal.aborted) requestShutdown();
    }
  };
  process.on("SIGTERM", requestShutdown);
  process.on("SIGINT", requestShutdown);
  const timer = setInterval(() => {
    monitor = monitor.then(verifyIntent).catch(recordMonitorFailure);
  }, 250);
  timer.unref();
  try {
    await verifyIntent();
    try {
      await verifyRuntime(plan);
    } catch (error) {
      await observe(
        "failed",
        attempts,
        error instanceof HostError ? error.code : "RUNTIME_UNAVAILABLE",
      );
      return spec.platform === "darwin" ? 0 : 2;
    }
    const { L1Host } = await import("./l1-host.js");
    host = new L1Host({
      stateDir: manifest.stateDir,
      env: input.env,
      binaryPath: manifest.kernel,
      nodeBin: manifest.nodeBin,
      ...(manifest.trustRoot !== undefined
        ? { trustRoot: manifest.trustRoot }
        : {}),
      watchdogOptions: { supervised: true },
      managedStart: {
        runId,
        afterLock: async () => {
          await verifyIntent();
          await observe("starting", attempts);
        },
        beforeKernel: verifyIntent,
        beforeShutdown: async () => {
          const current = await readIntent(plan);
          if (
            current?.desired !== "enabled" ||
            current.pausedSession === session
          )
            return;
          await withPlan(plan, async () => {
            const latest = await readIntent(plan);
            if (
              latest?.desired === "enabled" &&
              latest.startEpoch === startEpoch
            ) {
              await writeIntent(plan, { ...latest, pausedSession: session });
            }
          });
        },
      },
    });
    await host.start(abort.signal);
    running = true;
    await verifyIntent();
    abort.signal.throwIfAborted();
    await observe("ready", attempts);
    await host.waitForStop();
    if (failure) throw failure;
    return await recordExit();
  } catch (error) {
    await host?.stop();
    if (abort.signal.aborted && failure === undefined)
      return await recordExit();
    const permanent =
      (error instanceof L1EndpointError && error.code === "LOCK_HELD") ||
      (error instanceof HostError && error.code === "CONFLICT");
    await observe(
      "failed",
      attempts,
      permanent ? "WORKBENCH_CONFLICT" : "HOST_START_FAILED",
    );
    if (permanent) return spec.platform === "darwin" ? 0 : 3;
    throw error;
  } finally {
    clearInterval(timer);
    await monitor;
    process.off("SIGTERM", requestShutdown);
    process.off("SIGINT", requestShutdown);
  }
}

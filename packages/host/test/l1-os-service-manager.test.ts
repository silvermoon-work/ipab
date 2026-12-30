import { generateKeyPairSync, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type * as Fs from "node:fs/promises";
import {
  mkdir,
  link,
  lstat,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import type * as Os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type * as Timers from "node:timers/promises";
import type * as HostClient from "@ipab/host-client";
import {
  HostError,
  managedLocations,
  L1EndpointError,
  L1IpcError,
  type L1IpcClient,
} from "@ipab/host-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { L1HostOptions } from "../src/l1-host.js";
import {
  applyManaged,
  inspectHostService,
  inspectManaged,
  installHostService,
  installManagedIfAbsent,
  preflightManagedInstall,
  runManagedHost,
  startHostService,
  stopHostService,
  uninstallHostService,
  type ServiceInputs,
} from "../src/l1-os-service-manager.js";
import { SUPERVISOR_EXE } from "../src/l1-os-service-native.js";
import { legacyOsServiceKey } from "../src/l1-os-service.js";
import { connectIsolatedManagedHome } from "../src/managed-home-service.js";

type Status = Awaited<ReturnType<L1IpcClient["hostStatus"]>>;

const system = vi.hoisted(() => ({
  exec: vi.fn<
    (
      command: string,
      args: string[],
      options: { env?: NodeJS.ProcessEnv; windowsHide: boolean },
    ) => Promise<{ stdout: string }>
  >(),
  spawn: vi.fn(),
  fork: vi.fn(),
  acl: vi.fn<(directory: string) => Promise<void>>(),
  status: vi.fn<() => Promise<Partial<Status>>>(),
  shutdown:
    vi.fn<(request: { expectedWorkbenchRunId: string }) => Promise<void>>(),
  lock: vi.fn(),
  inspectLock: vi.fn(),
  start:
    vi.fn<(options: L1HostOptions, signal: AbortSignal) => Promise<void>>(),
  stop: vi.fn<() => Promise<void>>(),
  waitForStop: vi.fn<() => Promise<void>>(),
  delay: vi.fn<(ms: number) => Promise<void>>(),
  kernel: "",
  home: "",
}));

vi.mock("node:child_process", async () => {
  const { promisify } = await import("node:util");
  return {
    execFile: Object.assign(() => {}, { [promisify.custom]: system.exec }),
    spawn: system.spawn,
    fork: system.fork,
  };
});

vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof Os>()),
  homedir: () => system.home,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof Fs>();
  const nativePlatform = process.platform;
  return {
    ...fs,
    async lstat(file: string, options?: { bigint: true }) {
      if (options) return fs.lstat(file, options);
      if (
        process.platform === "win32" &&
        running &&
        file.endsWith("supervisor.lock")
      )
        throw Object.assign(new Error("Supervisor holds the file handle"), {
          code: "EBUSY",
        });
      const stat = await fs.lstat(file);
      if (process.platform !== "win32")
        Object.assign(stat, {
          uid: 501,
          mode:
            (stat.mode & ~0o777) | (file === unsafeDirectory ? 0o755 : 0o700),
        });
      return stat;
    },
    async open(file: string, flags: string, mode?: number) {
      if (
        nativePlatform === "win32" &&
        flags === "r" &&
        (await fs.stat(file)).isDirectory()
      )
        return { sync: async () => {}, close: async () => {} };
      return fs.open(file, flags, mode);
    },
  };
});

vi.mock("node:timers/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof Timers>()),
  setTimeout: system.delay,
}));

vi.mock("@ipab/kernel", () => ({
  resolveKernelBinaryPath: () => system.kernel,
}));

vi.mock("@ipab/host-client", async (importOriginal) => ({
  ...(await importOriginal<typeof HostClient>()),
  defaultVerifyWindowsDirectoryAcl: system.acl,
  deriveL1Endpoint: (dir: string) => ({
    stateHash: key,
    canonicalDir: dir,
    stateDir: dir,
    endpoint: "isolated",
  }),
  async ensureSecureDirectory(dir: string) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return dir;
  },
  L1IpcClient: class {
    hostStatus = system.status;
    hostShutdown = system.shutdown;
  },
}));

vi.mock("../src/l1-endpoint.js", () => ({
  acquireWorkbenchLock: system.lock,
  getWorkbenchLockPath: (dir: string) => path.join(dir, "l1-host.lock"),
  inspectWorkbenchLock: system.inspectLock,
}));

vi.mock("../src/l1-host.js", () => ({
  L1Host: class {
    constructor(private readonly options: L1HostOptions) {}
    start = (signal: AbortSignal) => system.start(this.options, signal);
    stop = system.stop;
    waitForStop = system.waitForStop;
  },
}));

vi.mock("../src/managed-home-client.js", () => ({
  connectVerifiedEndpoint: () =>
    Promise.reject(Object.assign(new Error("No listener"), { code: "ENOENT" })),
}));

const key = "a".repeat(32);
const healthy = { state: "healthy" } as Status["watchdog"];
const exampleRunId = "test-run";
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

function platform(value: "linux" | "darwin" | "win32", uid = 501, euid = uid) {
  Object.defineProperty(process, "platform", { ...originalPlatform, value });
  Object.defineProperty(process, "getuid", {
    configurable: true,
    value: () => uid,
  });
  Object.defineProperty(process, "geteuid", {
    configurable: true,
    value: () => euid,
  });
}

const uidDescriptor = Object.getOwnPropertyDescriptor(process, "getuid");
const euidDescriptor = Object.getOwnPropertyDescriptor(process, "geteuid");
let home: string;
let input: ServiceInputs;
let directory: string;
let artifact: string;
let session: string;
let loaded: boolean;
let running: boolean;
let enabled: boolean;
let failed: boolean;
let linuxStartAttempts: number;
let mode: "active" | "activating" | "deactivating" | "inactive" | undefined;
let failStep: string | undefined;
let fakeReady: boolean;
let startup: "absent" | "owned" | "foreign" | "disabled";
let legacy: string;
let version: number;
let fragment: string | undefined;
let argv: string[];
let cwd: string;
let held = false;
let unsafeDirectory: string | undefined;
let managerOutput: string | undefined;
let shellAction: string | undefined;
let shellReadback: string | undefined;
let shellOverride:
  { action: "inspect" | "register" | "remove"; output: string } | undefined;
let malformedPe: boolean;
let publishLock: boolean;

const file = (name: string) => path.join(directory, name);
const put = (name: string, value: unknown) =>
  writeFile(file(name), JSON.stringify(value));
async function get(name: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(file(name), "utf8")) as Record<
    string,
    unknown
  >;
}

async function ready() {
  const { generation, startEpoch } = await get("intent.json");
  await put("run.json", {
    generation,
    session,
    startEpoch,
    phase: "ready",
    workbenchRunId: exampleRunId,
  });
  running = true;
  if (publishLock)
    system.inspectLock.mockResolvedValue({
      status: "live",
      metadata: { pid: 42, workbenchRunId: exampleRunId },
    });
}

function absentEndpoint() {
  system.status.mockRejectedValueOnce(
    Object.assign(new Error("No listener"), { code: "ECONNREFUSED" }),
  );
}

function configure(target: "linux" | "darwin" | "win32") {
  platform(target);
  session = target === "linux" ? "b".repeat(32) : "501";
  directory = path.join(
    target === "darwin"
      ? path.join(home, "Library", "Application Support")
      : home,
    "ipab",
    "host-services",
    key,
  );
  artifact =
    target === "linux"
      ? path.join(home, "systemd", "user", `ipab-host-${key}.service`)
      : path.join(
          home,
          "Library",
          "LaunchAgents",
          `work.silvermoon.ipab.host.${key}.plist`,
        );
}

function commands() {
  return system.exec.mock.calls.flatMap(([command, args]) =>
    command.endsWith("systemctl") &&
    args[1] !== "show" &&
    args[1] !== "--version"
      ? [args.slice(1)]
      : command.endsWith("launchctl") &&
          args[0] !== "list" &&
          args[0] !== "print"
        ? [args]
        : [],
  );
}

async function managed() {
  const manifest = await get("manifest.json");
  const args = manifest.argv;
  if (
    !Array.isArray(args) ||
    !args.every((value): value is string => typeof value === "string")
  )
    throw new Error("Missing registered argv");
  process.argv = args;
  vi.spyOn(process, "cwd").mockReturnValue(directory);
  return String(manifest.generation);
}

function localTrustRoot() {
  return path.join(input.stateDir, "local-trust", "root.jwk.json");
}

describe(
  "user service manager with isolated workbench and native adapters",
  { tags: ["mock"] },
  () => {
    beforeEach(async () => {
      argv = process.argv;
      cwd = process.cwd();
      const fixture = `.ipab-login-contract-${randomUUID()}`;
      await mkdir(fixture, { mode: 0o700 });
      home = await realpath(fixture);
      system.home = home;
      const stateDir = path.join(home, "workbench");
      await mkdir(stateDir, { mode: 0o700 });
      input = {
        stateDir,
        entry: path.join(home, "ipab.js"),
        env: {
          HOME: home,
          LOCALAPPDATA: home,
          XDG_STATE_HOME: home,
          XDG_CONFIG_HOME: home,
        },
      };
      system.kernel = path.join(home, "kernel");
      await writeFile(input.entry, "", { mode: 0o700 });
      await writeFile(system.kernel, "", { mode: 0o700 });
      await mkdir(path.dirname(localTrustRoot()), { mode: 0o700 });
      await writeFile(
        localTrustRoot(),
        JSON.stringify(
          generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }),
        ),
      );
      configure("linux");
      loaded = running = enabled = failed = held = false;
      linuxStartAttempts = 0;
      mode = failStep = fragment = undefined;
      unsafeDirectory = undefined;
      managerOutput = shellAction = shellReadback = undefined;
      shellOverride = undefined;
      malformedPe = false;
      publishLock = false;
      startup = "absent";
      legacy = "";
      version = 252;
      fakeReady = true;
      system.acl.mockResolvedValue(undefined);
      system.inspectLock.mockResolvedValue({ status: "missing" });
      system.lock.mockImplementation(() => {
        expect(held).toBe(false);
        held = true;
        return {
          release: () => {
            held = false;
          },
        };
      });

      system.status.mockResolvedValue({
        stateHash: key,
        workbenchRunId: exampleRunId,
        watchdog: healthy,
        capabilities: {
          activityExpectedSessionId: true,
          shutdownExpectedWorkbenchRunId: true,
        },
      });
      system.shutdown.mockImplementation(() => {
        running = false;
        return Promise.resolve();
      });
      system.start.mockImplementation(async (options) => {
        await options.managedStart?.afterLock();
        await options.managedStart?.beforeKernel();
      });
      system.stop.mockResolvedValue(undefined);
      system.waitForStop.mockResolvedValue(undefined);
      system.delay.mockImplementation(async () => {
        await setImmediate();
      });
      system.spawn.mockImplementation(() => {
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
        void ready().then(
          () => child.emit("spawn"),
          (error: unknown) => child.emit("error", error),
        );
        return child;
      });
      system.exec.mockImplementation(async (command, args, options) => {
        expect(options.windowsHide).toBe(true);
        let output = "";
        const step = command.endsWith("systemctl") ? args[1] : args[0];
        if (step === failStep)
          throw Object.assign(new Error("injected manager failure"), {
            code: 1,
          });
        if (command.endsWith("systemctl")) {
          expect(args[0]).toBe("--user");
          switch (step) {
            case "--version":
              output = `systemd ${version}`;
              break;
            case "show":
              output = args.includes("graphical-session.target")
                ? `InvocationID=${session}\nActiveState=${session ? "active" : "inactive"}`
                : (managerOutput ??
                  [
                    `LoadState=${loaded ? "loaded" : "not-found"}`,
                    `ActiveState=${mode ?? (running ? "active" : failed ? "failed" : "inactive")}`,
                    `UnitFileState=${enabled ? "enabled" : "disabled"}`,
                    `Result=${failed ? "start-limit-hit" : "success"}`,
                    `ControlGroup=${running ? "/user.slice/ipab.service" : ""}`,
                    `MainPID=${running ? 42 : 0}`,
                    `FragmentPath=${fragment ?? (loaded ? artifact : "")}`,
                  ].join("\n"));
              break;
            case "daemon-reload":
              loaded = await readFile(artifact).then(
                () => true,
                () => false,
              );
              break;
            case "enable":
              enabled = true;
              break;
            case "disable":
              enabled = false;
              break;
            case "reset-failed":
              failed = false;
              linuxStartAttempts = 0;
              break;
            case "start":
              if (++linuxStartAttempts > 5) {
                failed = true;
                throw Object.assign(new Error("start-limit-hit"), { code: 1 });
              }
              if (fakeReady) await ready();
              break;
            default:
              throw new Error(`Unexpected systemctl command: ${String(step)}`);
          }
        } else if (command.endsWith("launchctl")) {
          switch (step) {
            case "print":
              output = session
                ? `gui/501 = {\n asid = ${session}\n}`
                : "no audit session";
              break;
            case "list":
              output =
                managerOutput ??
                "PID\tStatus\tLabel" +
                  (loaded
                    ? `\n${running ? "42" : "-"}\t${failed ? "1" : "0"}\twork.silvermoon.ipab.host.${key}`
                    : "");
              break;
            case "bootstrap":
              loaded = true;
              if (fakeReady) await ready();
              break;
            case "kickstart":
              if (fakeReady) await ready();
              break;
            case "bootout":
              loaded = false;
              break;
            default:
              throw new Error(`Unexpected launchctl command: ${String(step)}`);
          }
        } else if (command.endsWith("powershell.exe")) {
          const script = args.at(-1)!;
          if (script.includes("WindowsIdentity")) output = "S-1-5-21-99";
          else if (options.env?.IPAB_LEGACY_NAME) output = legacy;
          else {
            if (options.env?.IPAB_NATIVE_ACTION === shellAction)
              throw Object.assign(new Error("Shell Link access denied"), {
                code: 5,
              });
            if (shellReadback !== undefined) return { stdout: shellReadback };
            if (
              shellOverride &&
              shellOverride.action === options.env?.IPAB_NATIVE_ACTION
            )
              return { stdout: shellOverride.output };
            switch (options.env?.IPAB_NATIVE_ACTION) {
              case "inspect":
                output = startup;
                break;
              case "register":
                if (startup === "absent") startup = "owned";
                output = startup;
                break;
              case "remove":
                startup = "absent";
                output = startup;
                break;
              default:
                throw new Error("Unexpected PowerShell command");
            }
          }
        } else if (command.endsWith("csc.exe")) {
          const bytes = Buffer.alloc(malformedPe ? 10 : 160);
          if (!malformedPe) {
            bytes.writeUInt32LE(64, 60);
            bytes.write("PE\0\0", 64);
            bytes.writeUInt16LE(2, 156);
          }
          await writeFile(
            args.find((arg) => arg.startsWith("/out:"))!.slice(5),
            bytes,
          );
        } else if (command.endsWith(SUPERVISOR_EXE) && step === "--identity") {
          output = "S-1-5-21-99 " + session;
        } else throw new Error(`Unexpected executable: ${command}`);
        return { stdout: output };
      });
    });

    afterEach(async () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      Object.defineProperty(process, "platform", originalPlatform);
      for (const [name, descriptor] of [
        ["getuid", uidDescriptor],
        ["geteuid", euidDescriptor],
      ] as const) {
        if (descriptor) Object.defineProperty(process, name, descriptor);
        else Reflect.deleteProperty(process, name);
      }
      process.argv = argv;
      expect(process.cwd()).toBe(cwd);
      vi.resetAllMocks();
      await rm(home, { recursive: true, force: true });
    });

    it.each(["linux", "darwin"] as const)(
      "installs, pauses, resumes and removes on %s without touching business state",
      async (target) => {
        configure(target);
        const data = path.join(input.stateDir, "trust.json");
        await writeFile(data, "keep");
        expect(await inspectHostService(input)).toMatchObject({
          registration: "absent",
        });
        expect(await stopHostService(input)).toBe(false);
        await expect(startHostService(input)).rejects.toMatchObject({
          code: "NOT_INSTALLED",
        });
        expect(await installHostService(input)).toMatchObject({ ready: true });
        expect(await installHostService(input)).toMatchObject({
          workbenchRunId: exampleRunId,
        });
        const original = await get("intent.json");
        expect(await stopHostService(input)).toBe(true);
        expect(system.shutdown).toHaveBeenCalledWith(
          expect.objectContaining({ expectedWorkbenchRunId: exampleRunId }),
        );
        expect(await inspectHostService(input)).toMatchObject({
          phase: "stopped",
          registration: "enabled",
        });
        const generation = await managed();
        expect(await runManagedHost(input, generation)).toBe(0);
        expect(system.start).not.toHaveBeenCalled();
        if (target === "linux") linuxStartAttempts = 5;
        expect(await startHostService(input)).toMatchObject({ ready: true });
        expect(await get("intent.json")).not.toMatchObject({
          startEpoch: original.startEpoch,
        });
        const resumed = await get("intent.json");
        expect(await startHostService(input)).toMatchObject({ ready: true });
        expect(await get("intent.json")).toEqual(resumed);
        expect(await uninstallHostService(input)).toMatchObject({
          registration: "absent",
        });
        expect(await uninstallHostService(input)).toMatchObject({
          registration: "absent",
        });
        await expect(readFile(artifact)).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await readFile(data, "utf8")).toBe("keep");
        expect(commands()).toEqual(
          target === "linux"
            ? [
                ["daemon-reload"],
                ["enable", `ipab-host-${key}.service`],
                ["start", `ipab-host-${key}.service`],
                ["reset-failed", `ipab-host-${key}.service`],
                ["start", `ipab-host-${key}.service`],
                ["disable", `ipab-host-${key}.service`],
                ["daemon-reload"],
              ]
            : [
                ["bootstrap", "gui/501", artifact],
                ["kickstart", `gui/501/work.silvermoon.ipab.host.${key}`],
                ["bootout", `gui/501/work.silvermoon.ipab.host.${key}`],
              ],
        );
      },
    );

    it.each(["linux", "darwin", "win32"] as const)(
      "preflights without writes and installs/activates only once on %s",
      async (target) => {
        configure(target);
        publishLock = true;
        const kernelBin = system.kernel;
        system.kernel = path.join(home, "wrong-kernel");
        const scoped = { ...input, kernelBin };
        absentEndpoint();
        await preflightManagedInstall(scoped, key);
        expect(system.lock).not.toHaveBeenCalled();
        expect(commands()).toEqual([]);
        expect(system.spawn).not.toHaveBeenCalled();
        expect(startup).toBe("absent");
        await expect(readFile(file("manifest.json"))).rejects.toMatchObject({
          code: "ENOENT",
        });

        absentEndpoint();
        const checkScope = vi.fn(async () => {
          await Promise.resolve();
        });
        const installed = await installManagedIfAbsent(
          scoped,
          key,
          new AbortController().signal,
          checkScope,
        );
        expect(installed).toMatchObject({
          report: { ready: true, workbenchRunId: exampleRunId },
          version: {
            generation: (await get("manifest.json")).generation,
            startEpoch: (await get("intent.json")).startEpoch,
            workbenchRunId: exampleRunId,
          },
        });
        const root = await realpath(localTrustRoot());
        const manifest = await get("manifest.json");
        expect(manifest).toMatchObject({
          kernel: kernelBin,
          trustRoot: root,
        });
        expect(manifest.argv).toEqual(
          expect.arrayContaining(["--trust-root", root]),
        );
        expect(system.lock).toHaveBeenCalledTimes(1);
        expect(checkScope).toHaveBeenCalled();
        await expect(
          installManagedIfAbsent(scoped, key, new AbortController().signal),
        ).rejects.toMatchObject({ code: "MANAGED_CONFLICT" });
        if (target === "win32") {
          expect(
            system.exec.mock.calls.filter(
              ([, , { env }]) => env?.IPAB_NATIVE_ACTION === "register",
            ),
          ).toHaveLength(1);
          expect(system.spawn).toHaveBeenCalledTimes(1);
        } else if (target === "linux") {
          expect(commands()).toEqual([
            ["daemon-reload"],
            ["enable", `ipab-host-${key}.service`],
            ["start", `ipab-host-${key}.service`],
          ]);
        } else {
          expect(commands()).toEqual([["bootstrap", "gui/501", artifact]]);
        }
      },
    );

    it("finds a paused legacy XDG-state registration from the account unit, never starting a replacement", async () => {
      const config = path.join(home, ".config");
      artifact = path.join(
        config,
        "systemd",
        "user",
        `ipab-host-${key}.service`,
      );
      const legacyInput = {
        ...input,
        env: { ...input.env, XDG_CONFIG_HOME: config },
      };
      await installHostService(legacyInput);
      await stopHostService(legacyInput);
      const priorStarts = linuxStartAttempts;
      const homes = ["one", "two"].map((name) => ({
        HOME: path.join(home, name),
        XDG_CONFIG_HOME: path.join(home, name, "config"),
        XDG_STATE_HOME: path.join(home, name, "state"),
      }));
      const locations = managedLocations(home);
      for (const env of homes) {
        await expect(
          connectIsolatedManagedHome(home, env),
        ).rejects.toMatchObject({
          code: "HOST_PAUSED",
        });
      }
      await expect(readFile(locations.selection, "utf8")).resolves.toContain(
        JSON.stringify(input.stateDir),
      );
      await expect(
        inspectManaged({
          stateDir: input.stateDir,
          env: homes[0]!,
          managedAccount: home,
        }),
      ).resolves.toMatchObject({
        report: { registration: "enabled", phase: "stopped" },
      });
      const unknownUnit = path.join(
        path.dirname(artifact),
        `ipab-host-${"b".repeat(32)}.service`,
      );
      await writeFile(unknownUnit, "[Service]\nExecStart=/unresolved\n");
      await expect(
        connectIsolatedManagedHome(home, homes[1]),
      ).rejects.toMatchObject({
        code: "MANAGED_SCOPE_CONFLICT",
      });
      await expect(
        readFile(path.join(locations.controlDir, "startup.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(lstat(locations.defaultStateDir)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(system.fork).not.toHaveBeenCalled();
      expect(linuxStartAttempts).toBe(priorStarts);
    });

    it("publishes an account selection before the first login registration and rejects a different workspace", async () => {
      const stateHome = path.join(home, ".local", "state");
      directory = path.join(stateHome, "ipab", "host-services", key);
      artifact = path.join(
        home,
        ".config",
        "systemd",
        "user",
        `ipab-host-${key}.service`,
      );
      const selected = { ...input, managedAccount: home };
      const { selection } = managedLocations(home);
      await expect(installHostService(selected)).resolves.toMatchObject({
        ready: true,
      });
      expect(JSON.parse(await readFile(selection, "utf8"))).toMatchObject({
        stateDir: input.stateDir,
        XDG_STATE_HOME: stateHome,
      });
      await expect(
        readFile(file("manifest.json"), "utf8"),
      ).resolves.toBeTruthy();
      const other = path.join(home, "other");
      await mkdir(other, { mode: 0o700 });
      const previous = linuxStartAttempts;
      await expect(
        installHostService({ ...selected, stateDir: other }),
      ).rejects.toMatchObject({
        code: "MANAGED_SCOPE_CONFLICT",
      });
      expect(linuxStartAttempts).toBe(previous);
    });

    it("passes the discovered root to L1 at managed startup", async () => {
      absentEndpoint();
      publishLock = true;
      await installManagedIfAbsent(input, key, new AbortController().signal);
      await runManagedHost(input, await managed());
      expect(system.start).toHaveBeenCalledWith(
        expect.objectContaining({
          trustRoot: await realpath(localTrustRoot()),
        }),
        expect.any(AbortSignal),
      );
    });

    it.each(["missing", "invalid", "linked"])(
      "refuses to register if the local public root becomes %s after preflight",
      async (change) => {
        absentEndpoint();
        await preflightManagedInstall(input, key);
        if (change === "invalid") {
          await writeFile(localTrustRoot(), "{}");
        } else if (change === "linked") {
          const otherRoot = path.join(home, "other-root.jwk.json");
          await rename(localTrustRoot(), otherRoot);
          await link(otherRoot, localTrustRoot());
        } else {
          await unlink(localTrustRoot());
        }
        await expect(
          installManagedIfAbsent(input, key, new AbortController().signal),
        ).rejects.toMatchObject({ code: "INVALID_TRUST_ROOT" });
        await expect(preflightManagedInstall(input, key)).rejects.toMatchObject(
          {
            code: "INVALID_TRUST_ROOT",
          },
        );
        await expect(readFile(file("manifest.json"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(commands()).toEqual([]);
      },
    );

    it("does not change the CLI's explicit Trust configuration", async () => {
      await installHostService(input);
      expect(await get("manifest.json")).not.toHaveProperty("trustRoot");
    });

    it.each(["plan", "same-name", "legacy", "other Host", "scope"] as const)(
      "rejects a competing %s introduced while acquiring the install lock",
      async (change) => {
        absentEndpoint();
        await preflightManagedInstall(input, key);
        absentEndpoint();
        const acquire = system.lock.getMockImplementation()!;
        system.lock.mockImplementationOnce(async () => {
          if (change === "plan")
            await put("manifest.json", { competitor: true });
          if (change === "same-name" || change === "legacy") {
            await mkdir(path.dirname(artifact), { recursive: true });
            await writeFile(
              change === "same-name"
                ? artifact
                : path.join(
                    path.dirname(artifact),
                    `ipab-host-${legacyOsServiceKey(input.stateDir)}.service`,
                  ),
              "do not replace",
            );
          }
          if (change === "other Host")
            system.inspectLock.mockResolvedValue({ status: "live" });
          if (change === "scope") {
            await rename(input.stateDir, path.join(home, "original-workbench"));
            await mkdir(input.stateDir, { mode: 0o700 });
          }
          return acquire() as { release: () => void };
        });
        await expect(
          installManagedIfAbsent(input, key, new AbortController().signal),
        ).rejects.toMatchObject({
          code:
            change === "same-name" || change === "legacy"
              ? "CONFLICT"
              : change === "other Host"
                ? "CONFLICT"
                : "MANAGED_CONFLICT",
        });
        expect(commands()).toEqual([]);
        if (change === "plan")
          expect(await get("manifest.json")).toEqual({ competitor: true });
        else
          await expect(readFile(file("manifest.json"))).rejects.toMatchObject({
            code: "ENOENT",
          });
      },
    );

    it("rejects a reachable Host even without a live lock", async () => {
      await expect(preflightManagedInstall(input, key)).rejects.toMatchObject({
        code: "MANAGED_CONFLICT",
      });
      expect(system.lock).not.toHaveBeenCalled();
      expect(commands()).toEqual([]);
    });

    it("rejects a second install while the first holds the management lock", async () => {
      absentEndpoint();
      publishLock = true;
      let enter!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      let resume!: () => void;
      const resumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const acquire = system.lock.getMockImplementation()!;
      system.lock.mockImplementation(() => {
        if (held) throw new L1EndpointError("LOCK_HELD", "Already held");
        return acquire() as { release: () => void };
      });
      const checkScope = vi
        .fn<() => Promise<void>>()
        .mockImplementationOnce(() => {
          enter();
          return resumed;
        })
        .mockResolvedValue(undefined);
      const first = installManagedIfAbsent(
        input,
        key,
        new AbortController().signal,
        checkScope,
      );
      await entered;
      try {
        await expect(
          installManagedIfAbsent(input, key, new AbortController().signal),
        ).rejects.toMatchObject({ code: "MANAGED_CONFLICT" });
      } finally {
        resume();
        await expect(first).resolves.toMatchObject({
          report: { ready: true },
        });
      }
      expect(linuxStartAttempts).toBe(1);
    });

    it.each(["manifest.json", "intent.json"])(
      "stops before the next write when cancelled after %s",
      async (milestone) => {
        absentEndpoint();
        const abort = new AbortController();
        const checkScope = async () => {
          expect(held).toBe(true);
          const written = await readFile(file(milestone)).then(
            () => true,
            () => false,
          );
          if (written) abort.abort();
        };
        await expect(
          installManagedIfAbsent(input, key, abort.signal, checkScope),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(commands()).toEqual(
          milestone === "manifest.json"
            ? []
            : [["daemon-reload"], ["enable", `ipab-host-${key}.service`]],
        );
        expect(held).toBe(false);
      },
    );

    it("checks managed intent and run under the lock and returns a stop continuation", async () => {
      await installHostService(input);
      system.inspectLock.mockResolvedValue({
        status: "live",
        metadata: { pid: 42, workbenchRunId: exampleRunId },
      });
      const current = await inspectManaged(input);
      expect(current.version?.workbenchRunId).toBe(exampleRunId);
      expect(current.report.ready).toBe(true);
      if (!current.version) throw new Error("Expected a management version");
      const version = current.version;
      const before = await get("intent.json");
      await expect(
        applyManaged(input, "stop", key, {
          ...version,
          workbenchRunId: "replaced-run",
        }),
      ).rejects.toMatchObject({ code: "MANAGED_CONFLICT" });
      expect(await get("intent.json")).toEqual(before);
      expect(system.shutdown).not.toHaveBeenCalled();

      system.shutdown.mockImplementationOnce((request) => {
        expect(held).toBe(true);
        expect(request.expectedWorkbenchRunId).toBe(exampleRunId);
        running = false;
        system.inspectLock.mockResolvedValue({ status: "missing" });
        return Promise.resolve();
      });
      const stopped = await applyManaged(input, "stop", key, version);
      expect(stopped.report.phase).toBe("stopped");
      expect(stopped.version).toMatchObject({ startEpoch: version.startEpoch });
      expect(stopped.version?.revision).not.toBe(version.revision);
      await expect(
        applyManaged(input, "start", key, version),
      ).rejects.toMatchObject({ code: "MANAGED_CONFLICT" });
      if (!stopped.version) throw new Error("Expected a stop continuation");
      await expect(
        applyManaged(input, "start", key, stopped.version, AbortSignal.abort()),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(await inspectManaged(input)).toMatchObject({
        version: stopped.version,
      });
      publishLock = true;
      await expect(
        applyManaged(input, "start", key, stopped.version),
      ).resolves.toMatchObject({
        report: { ready: true, workbenchRunId: exampleRunId },
        version: {
          generation: version.generation,
          workbenchRunId: exampleRunId,
        },
      });
    });

    it("rejects a replacement Host and a stale continuation after another stop", async () => {
      await installHostService(input);
      await stopHostService(input);
      const { version } = await inspectManaged(input);
      if (!version) throw new Error("Expected a stop continuation");
      system.inspectLock.mockResolvedValue({
        status: "live",
        metadata: { pid: 99, workbenchRunId: "foreground" },
      });
      await expect(
        applyManaged(input, "start", key, version),
      ).rejects.toMatchObject({ code: "MANAGED_CONFLICT" });
      system.inspectLock.mockResolvedValue({ status: "missing" });
      await stopHostService(input);
      await expect(
        applyManaged(input, "start", key, version),
      ).rejects.toMatchObject({ code: "MANAGED_CONFLICT" });
    });

    it("keeps Linux paused and does not start when resetting the native budget fails", async () => {
      await installHostService(input);
      expect(await stopHostService(input)).toBe(true);
      linuxStartAttempts = 5;
      const paused = await get("intent.json");
      const beforeResume = commands().length;
      const unit = `ipab-host-${key}.service`;

      failStep = "reset-failed";
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      expect(commands().slice(beforeResume)).toEqual([["reset-failed", unit]]);
      expect(await get("intent.json")).toEqual(paused);
      expect(await inspectHostService(input)).toMatchObject({
        phase: "stopped",
        ready: false,
      });

      failStep = undefined;
      expect(await startHostService(input)).toMatchObject({ ready: true });
      expect(commands().slice(beforeResume + 1)).toEqual([
        ["reset-failed", unit],
        ["start", unit],
      ]);
    });

    it.each(["linux", "win32"] as const)(
      "finds a %s registration in the platform default user directories",
      async (target) => {
        configure(target);
        input = { ...input, env: {} };
        const root =
          target === "linux"
            ? path.join(home, ".local", "state")
            : path.join(home, "AppData", "Local");
        directory = path.join(root, "ipab", "host-services", key);
        if (target === "linux") {
          artifact = path.join(
            home,
            ".config",
            "systemd",
            "user",
            path.basename(artifact),
          );
        } else {
          vi.stubEnv("SystemRoot", undefined);
        }
        await expect(installHostService(input)).resolves.toMatchObject({
          ready: true,
        });
        await expect(get("manifest.json")).resolves.toMatchObject({
          stateDir: input.stateDir,
        });
        await expect(inspectHostService(input)).resolves.toMatchObject({
          ready: true,
        });
        await expect(uninstallHostService(input)).resolves.toMatchObject({
          registration: "absent",
        });
      },
    );

    it("rejects disconnected ambiguous registrations instead of removing either", async () => {
      configure("win32");
      await installHostService(input);
      const manifest = await get("manifest.json");
      const otherKey = "b".repeat(32);
      const other = path.join(path.dirname(directory), otherKey);
      await mkdir(other, { mode: 0o700 });
      await writeFile(
        path.join(other, "manifest.json"),
        JSON.stringify({ ...manifest, key: otherKey }),
      );
      await mkdir(path.join(path.dirname(directory), "unrelated"));
      await rename(input.stateDir, path.join(home, "moved-workbench"));
      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Locate registration" },
      });
      expect(startup).toBe("owned");
      expect(system.shutdown).not.toHaveBeenCalled();
      await expect(get("intent.json")).resolves.toMatchObject({
        desired: "enabled",
      });
    });

    it("checks the Startup link again after each ownership-sensitive mutation", async () => {
      configure("win32");
      shellOverride = { action: "register", output: "foreign" };
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Install Startup link" },
      });
      expect(system.spawn).not.toHaveBeenCalled();
      shellOverride = undefined;
      await expect(installHostService(input)).resolves.toMatchObject({
        ready: true,
      });
      shellOverride = { action: "remove", output: "foreign" };
      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Remove Startup link" },
      });
      expect(system.shutdown).not.toHaveBeenCalled();
      expect(startup).toBe("owned");
      shellOverride = undefined;
      await expect(uninstallHostService(input)).resolves.toMatchObject({
        registration: "absent",
      });
    });

    it("retains a modified staged Windows compiler output for explicit inspection", async () => {
      configure("win32");
      shellAction = "register";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      const { generation } = await get("manifest.json");
      const staging = file(`${String(generation)}.exe`);
      const binary = file(SUPERVISOR_EXE);
      await rename(binary, staging);
      const original = await readFile(staging);
      await writeFile(staging, "changed");
      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Remove staged supervisor" },
      });
      expect(await readFile(staging, "utf8")).toBe("changed");
      await writeFile(staging, original);
      await expect(uninstallHostService(input)).resolves.toMatchObject({
        registration: "absent",
      });
      await expect(readFile(staging)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("uses the recorded Windows child PID to stop a managed generation during startup", async () => {
      configure("win32");
      await installHostService(input);
      const { generation } = await get("manifest.json");
      await unlink(file("run.json"));
      await writeFile(file("windows-child.txt"), `${String(generation)}:54`);
      system.inspectLock.mockResolvedValue({
        status: "live",
        metadata: { pid: 54, workbenchRunId: "not-yet-published" },
      });
      system.delay.mockImplementationOnce(() => {
        running = false;
        system.inspectLock.mockResolvedValue({ status: "missing" });
        return Promise.resolve();
      });
      await expect(stopHostService(input)).resolves.toBe(true);
      expect(system.shutdown).not.toHaveBeenCalled();
      await expect(get("intent.json")).resolves.toMatchObject({
        pausedSession: session,
      });
    });

    it.each(["linux", "darwin"] as const)(
      "keeps the pause during a slow %s shutdown, records timeout, then confirms exit",
      async (target) => {
        configure(target);
        await installHostService(input);
        let finish!: () => void;
        system.shutdown.mockImplementation(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
        let now = 0;
        vi.spyOn(performance, "now").mockImplementation(() => now);
        system.delay.mockImplementation((ms) => {
          now += ms;
          return Promise.resolve();
        });
        const stop = stopHostService(input);
        const rejected = expect(stop).rejects.toMatchObject({
          code: "STOP_TIMEOUT",
        });
        await vi.waitFor(() => {
          expect(system.shutdown).toHaveBeenCalled();
        });
        mode = "deactivating";
        expect(await inspectHostService(input)).toMatchObject({
          phase: "stopping",
          ready: false,
        });
        finish();
        await rejected;
        expect(await get("intent.json")).toMatchObject({
          pausedSession: session,
          stopTimedOut: true,
        });
        expect(await inspectHostService(input)).toMatchObject({
          phase: "failed",
          error: { code: "STOP_TIMEOUT" },
        });
        await expect(startHostService(input)).rejects.toMatchObject({
          code: "STOP_TIMEOUT",
        });
        const { version: current } = await inspectManaged(input);
        if (!current) throw new Error("Expected timed-out management version");
        await expect(
          applyManaged(input, "start", key, current),
        ).rejects.toMatchObject({
          code: "STOP_TIMEOUT",
        });
        running = false;
        mode = "inactive";
        system.inspectLock.mockResolvedValue({
          status: "live",
          metadata: { pid: 123, workbenchRunId: exampleRunId },
        });
        expect(await inspectHostService(input)).toMatchObject({
          phase: "failed",
          ready: false,
          error: { code: "STOP_TIMEOUT" },
        });
        for (const status of ["unreadable", "malformed"]) {
          system.inspectLock.mockResolvedValue({
            status,
            reason: "Injected lock inspection failure",
          });
          expect(await inspectHostService(input)).toMatchObject({
            phase: "failed",
            ready: false,
            error: { code: "STOP_TIMEOUT" },
          });
        }
        system.inspectLock.mockResolvedValue({
          status: "live",
          metadata: { pid: 124, workbenchRunId: "independent-foreground" },
        });
        expect(await inspectHostService(input)).toMatchObject({
          phase: "stopped",
          ready: false,
        });
        const generation = await managed();
        expect(await runManagedHost(input, generation)).toBe(0);
        expect(system.start).not.toHaveBeenCalled();
      },
    );

    it("keeps an uninstall tombstone and diagnoses a live managed lock until retry", async () => {
      await installHostService(input);
      system.shutdown.mockImplementationOnce(() => {
        running = false;
        mode = "inactive";
        return Promise.resolve();
      });
      system.inspectLock.mockResolvedValue({
        status: "live",
        metadata: { pid: 123, workbenchRunId: exampleRunId },
      });
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      system.delay.mockImplementation((ms) => {
        now += ms;
        return Promise.resolve();
      });

      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "STOP_TIMEOUT",
      });
      await expect(readFile(artifact)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(await get("intent.json")).toMatchObject({
        desired: "removing",
        stopTimedOut: true,
      });
      expect(await inspectHostService(input)).toMatchObject({
        phase: "removing",
        ready: false,
        error: { code: "STOP_TIMEOUT" },
      });
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });

      system.inspectLock.mockResolvedValue({ status: "missing" });
      const report = await inspectHostService(input);
      expect(report.phase).toBe("removing");
      expect(report.error).toBeUndefined();
      expect(await uninstallHostService(input)).toMatchObject({
        registration: "absent",
        phase: "not-installed",
      });
    });

    it.each([
      ["linux", "SIGTERM", "starting"],
      ["linux", "SIGINT", "ready"],
      ["darwin", "SIGTERM", "ready"],
      ["darwin", "SIGINT", "starting"],
    ] as const)(
      "treats unexpected %s %s while %s as a failed exit and permits the next start",
      async (target, signal, phase) => {
        configure(target);
        await installHostService(input);
        const nativeCommands = commands();
        const generation = await managed();
        const trigger = () => {
          Reflect.apply(process.listeners(signal).at(-1)!, process, []);
        };
        if (phase === "starting") {
          system.start.mockImplementationOnce(async (options, abort) => {
            await options.managedStart?.afterLock();
            trigger();
            await options.managedStart?.beforeKernel();
            abort.throwIfAborted();
          });
        } else {
          let finish!: () => void;
          const stopped = new Promise<void>((resolve) => {
            finish = resolve;
          });
          system.waitForStop.mockImplementationOnce(() => {
            trigger();
            return stopped;
          });
          system.stop.mockImplementationOnce(() => {
            finish();
            return Promise.resolve();
          });
        }
        expect(await runManagedHost(input, generation)).toBe(1);
        const first = await get("run.json");
        expect(first).toMatchObject({
          phase: "failed",
          code: "UNEXPECTED_EXIT",
        });
        system.waitForStop.mockImplementationOnce(async () => {
          await put("intent.json", {
            ...(await get("intent.json")),
            pausedSession: session,
          });
        });
        expect(await runManagedHost(input, generation)).toBe(0);
        expect(await get("run.json")).toMatchObject({
          phase: "stopped",
          attempts: [expect.any(Number), expect.any(Number)],
        });
        expect((await get("run.json")).workbenchRunId).not.toBe(
          first.workbenchRunId,
        );
        expect(commands()).toEqual(nativeCommands);
      },
    );

    it("cancels the launched generation before L0 and lets a new desktop session start", async () => {
      await installHostService(input);
      const generation = await managed();
      system.start.mockImplementationOnce(async (options) => {
        await options.managedStart?.afterLock();
        await put("intent.json", {
          ...(await get("intent.json")),
          pausedSession: session,
        });
        await options.managedStart?.beforeKernel();
        throw new Error("Must not launch L0 after pause");
      });
      expect(await runManagedHost(input, generation)).toBe(0);
      expect(await runManagedHost(input, generation)).toBe(0);
      expect(system.start).toHaveBeenCalledTimes(1);
      session = "c".repeat(32);
      system.waitForStop.mockImplementationOnce(async () => {
        await put("intent.json", {
          ...(await get("intent.json")),
          desired: "removing",
        });
      });
      expect(await runManagedHost(input, generation)).toBe(0);
      expect(system.start).toHaveBeenCalledTimes(2);
      expect(await runManagedHost(input, generation)).toBe(0);
    });

    it("reports macOS restart exhaustion until an explicit new epoch", async () => {
      configure("darwin");
      await installHostService(input);
      const generation = await managed();
      for (let attempt = 0; attempt < 5; attempt++)
        expect(await runManagedHost(input, generation)).toBe(1);
      expect(await runManagedHost(input, generation)).toBe(0);
      expect(system.start).toHaveBeenCalledTimes(5);
      running = false;
      expect(await inspectHostService(input)).toMatchObject({
        phase: "failed",
        error: { code: "RESTART_LIMIT" },
      });
      expect(await startHostService(input)).toMatchObject({ ready: true });
      expect(await runManagedHost(input, generation)).toBe(1);
      expect(await get("run.json")).toMatchObject({
        attempts: [expect.any(Number)],
      });
    });

    it.each(["daemon-reload", "enable", "start"])(
      "retries interrupted systemd registration at %s",
      async (step) => {
        failStep = step;
        await expect(installHostService(input)).rejects.toMatchObject({
          code: "MANAGER_ERROR",
        });
        const { generation } = await get("manifest.json");
        const before = await readFile(artifact);
        failStep = undefined;
        expect(await installHostService(input)).toMatchObject({ ready: true });
        expect(await get("manifest.json")).toMatchObject({ generation });
        expect(await readFile(artifact)).toEqual(before);
      },
    );

    it.each(["disable", "daemon-reload"])(
      "resumes systemd removal after %s fails without allowing a stale start",
      async (step) => {
        await installHostService(input);
        failStep = step;
        await expect(uninstallHostService(input)).rejects.toMatchObject({
          code: "MANAGER_ERROR",
        });
        expect(await inspectHostService(input)).toMatchObject({
          phase: "removing",
        });
        await expect(runManagedHost(input, await managed())).resolves.toBe(0);
        await expect(startHostService(input)).rejects.toMatchObject({
          code: "CONFLICT",
        });
        failStep = undefined;
        expect(await uninstallHostService(input)).toMatchObject({
          phase: "not-installed",
        });
        expect(system.start).not.toHaveBeenCalled();
      },
    );

    it("fails closed for missing session, old manager, root, and mismatched effective identity", async () => {
      platform("linux", 0);
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      platform("linux", 501, 999);
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      configure("linux");
      session = "";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      session = "b".repeat(32);
      version = 251;
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      version = 252;
      failStep = "show";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      failStep = undefined;
      expect(commands()).toEqual([]);
      expect(await installHostService(input)).toMatchObject({ ready: true });
    });

    it("does not mutate foreign launchd registrations or stop a different workbench run", async () => {
      configure("darwin");
      await mkdir(path.dirname(artifact), { recursive: true });
      const old = path.join(
        path.dirname(artifact),
        `work.silvermoon.ipab.host.${legacyOsServiceKey(input.stateDir)}.plist`,
      );
      await writeFile(old, "old");
      await expect(installHostService(input)).rejects.toThrow(
        /Detect legacy registration/,
      );
      expect(commands()).toEqual([]);
      await unlink(old);
      await writeFile(artifact, "foreign");
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await readFile(artifact, "utf8")).toBe("foreign");
      await unlink(artifact);
      await installHostService(input);
      system.inspectLock.mockResolvedValue({
        status: "live",
        metadata: { pid: 123, workbenchRunId: "foreign" },
      });
      expect(await stopHostService(input)).toBe(false);
      expect(system.shutdown).not.toHaveBeenCalled();
      await writeFile(artifact, "now foreign");
      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await readFile(artifact, "utf8")).toBe("now foreign");
    });

    it("refuses an aliased systemd fragment and can remove a disconnected registration", async () => {
      await installHostService(input);
      fragment = path.join(home, "another.service");
      await expect(inspectHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      fragment = undefined;
      running = false;
      await rm(input.stateDir, { recursive: true });
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "NOT_INSTALLED",
      });
      const report = await uninstallHostService(input);
      expect(report.phase).toBe("not-installed");
      expect(system.shutdown).not.toHaveBeenCalled();
    });

    it("reports an unavailable macOS GUI domain and private directory failures without writing registration", async () => {
      configure("darwin");
      unsafeDirectory = input.stateDir;
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "INSECURE_DIRECTORY",
      });
      unsafeDirectory = undefined;
      session = "";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      failStep = "print";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      expect(commands()).toEqual([]);
      failStep = undefined;
      session = "501";
      expect(await installHostService(input)).toMatchObject({ ready: true });
    });

    it("validates Windows identity and GUI registration and preserves a disabled Startup policy", async () => {
      configure("win32");
      system.acl.mockRejectedValueOnce(
        new HostError("ACL rejected", 1, "INSECURE_DIRECTORY"),
      );
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "INSECURE_DIRECTORY",
      });
      legacy = "IpabHost-legacy";
      await expect(installHostService(input)).rejects.toThrow(
        /IpabHost-legacy/,
      );
      legacy = "";
      startup = "foreign";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      startup = "absent";
      expect(await installHostService(input)).toMatchObject({
        manager: "windows-startup",
        ready: true,
      });
      expect(
        system.exec.mock.calls.find(([binary]) =>
          binary.endsWith("csc.exe"),
        )?.[1],
      ).toContain("/target:winexe");
      expect(system.spawn).toHaveBeenCalledWith(
        path.join(directory, SUPERVISOR_EXE),
        [key],
        expect.objectContaining({ windowsHide: true }),
      );
      startup = "disabled";
      expect(await inspectHostService(input)).toMatchObject({
        registration: "disabled",
        error: { code: "POLICY_DENIED" },
      });
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "POLICY_DENIED",
      });
      const generation = await managed();
      await expect(runManagedHost(input, generation)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await writeFile(
        file("windows-child.txt"),
        `${generation}:${process.pid}`,
      );
      expect(await runManagedHost(input, generation)).toBe(1);
      running = false;
      expect(await uninstallHostService(input)).toMatchObject({
        phase: "not-installed",
      });
      await expect(readFile(file(SUPERVISOR_EXE))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("maps permanent managed lock and runtime errors without starting another kernel", async () => {
      await installHostService(input);
      const generation = await managed();
      await expect(runManagedHost(input, "stale")).rejects.toMatchObject({
        code: "CONFLICT",
      });
      system.start.mockRejectedValueOnce(
        new L1EndpointError("LOCK_HELD", "another host owns the lock"),
      );
      expect(await runManagedHost(input, generation)).toBe(3);
      expect(await get("run.json")).toMatchObject({
        phase: "failed",
        code: "WORKBENCH_CONFLICT",
      });
      await unlink(system.kernel);
      expect(await runManagedHost(input, generation)).toBe(2);
      expect(await get("run.json")).toMatchObject({
        phase: "failed",
        code: "RUNTIME_UNAVAILABLE",
      });
      expect(system.start).toHaveBeenCalledTimes(1);
    });

    it("keeps phase truthful during Linux backoff, stoppage and start-limit recovery", async () => {
      await installHostService(input);
      const intent = await get("intent.json");
      const report = {
        generation: intent.generation,
        session,
        startEpoch: intent.startEpoch,
      };
      await put("supervisor.json", {
        ...report,
        phase: "recovering",
        attempt: 2,
      });
      mode = "activating";
      running = false;
      system.status.mockRejectedValue(
        new DOMException("Not ready", "TimeoutError"),
      );
      expect(await inspectHostService(input)).toMatchObject({
        phase: "recovering",
        ready: false,
      });
      vi.spyOn(performance, "now").mockReturnValue(0);
      system.delay.mockImplementationOnce(() => {
        mode = "inactive";
        return Promise.resolve();
      });
      expect(await stopHostService(input)).toBe(true);
      expect(await inspectHostService(input)).toMatchObject({
        phase: "stopped",
      });
      const generation = await managed();
      expect(await runManagedHost(input, generation)).toBe(0);
      expect(system.start).not.toHaveBeenCalled();
      failed = true;
      system.status.mockResolvedValue({
        stateHash: key,
        watchdog: healthy,
        workbenchRunId: exampleRunId,
      });
      expect(await startHostService(input)).toMatchObject({ phase: "ready" });
      expect(commands()).toContainEqual([
        "reset-failed",
        `ipab-host-${key}.service`,
      ]);
    });

    it("distinguishes starting, lost, stale and failed receipts without claiming mismatched IPC", async () => {
      await installHostService(input);
      const { generation, startEpoch } = await get("intent.json");
      const run = await get("run.json");
      for (const mismatch of [
        { stateHash: "foreign" },
        { workbenchRunId: "foreign" },
        { watchdog: { state: "starting" } as Status["watchdog"] },
        { shutdownFence: true },
      ]) {
        system.status.mockResolvedValueOnce({
          stateHash: key,
          workbenchRunId: exampleRunId,
          watchdog: healthy,
          ...mismatch,
        });
        expect(await inspectHostService(input)).toMatchObject({
          phase: "recovering",
          ready: false,
        });
      }
      system.status.mockRejectedValueOnce(
        new L1IpcError("TRANSPORT", "unexpected IPC error"),
      );
      await expect(inspectHostService(input)).rejects.toThrow(
        "unexpected IPC error",
      );
      await put("run.json", { ...run, startEpoch: "old" });
      expect(await inspectHostService(input)).toMatchObject({
        phase: "starting",
      });
      await put("run.json", { ...run, session: "past-login" });
      expect(await inspectHostService(input)).toMatchObject({
        phase: "starting",
      });
      await put("run.json", { ...run, generation: "old" });
      expect(await inspectHostService(input)).toMatchObject({
        phase: "starting",
      });
      running = false;
      await put("supervisor.json", {
        generation,
        startEpoch,
        session,
        phase: "failed",
        code: "RESTART_LIMIT",
        attempt: 5,
        lastExit: 1,
      });
      expect(await inspectHostService(input)).toMatchObject({
        phase: "failed",
        attempt: 5,
        lastExit: 1,
        error: { code: "RESTART_LIMIT" },
      });
      await unlink(file("supervisor.json"));
      await put("run.json", { ...run, phase: "starting" });
      expect(await inspectHostService(input)).toMatchObject({
        phase: "failed",
        error: { code: "MANAGED_HOST_FAILED" },
      });
    });

    it.each(["identity", "capability", "state hash", "fence"])(
      "never sends unconditional IPC shutdown on %s mismatch",
      async (reason) => {
        await installHostService(input);
        system.status.mockResolvedValue({
          stateHash: reason === "state hash" ? "another" : key,
          workbenchRunId: reason === "identity" ? "another" : exampleRunId,
          ...(reason !== "capability"
            ? {
                capabilities: {
                  activityExpectedSessionId: true,
                  shutdownExpectedWorkbenchRunId: true,
                },
              }
            : {}),
          shutdownFence: reason === "fence",
        });
        system.delay.mockImplementationOnce(() => {
          running = false;
          return Promise.resolve();
        });
        expect(await stopHostService(input)).toBe(true);
        expect(system.shutdown).not.toHaveBeenCalled();
      },
    );

    it("does not mistake a timed-out IPC request for completed shutdown", async () => {
      await installHostService(input);
      system.shutdown.mockRejectedValueOnce(
        new DOMException("No reply", "TimeoutError"),
      );
      system.delay.mockImplementationOnce(() => {
        running = false;
        return Promise.resolve();
      });
      expect(await stopHostService(input)).toBe(true);
      expect(system.delay).toHaveBeenCalledWith(250);
    });

    it("deactivates without reviving an old process after Windows publishing is interrupted", async () => {
      configure("win32");
      malformedPe = true;
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "UNSUPPORTED",
      });
      malformedPe = false;
      shellAction = "register";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      const { generation } = await get("manifest.json");
      const staged = file(`${String(generation)}.exe`);
      const compiled = file(SUPERVISOR_EXE);
      await rename(compiled, staged);
      await writeFile(staged, "corrupt staging");
      shellAction = undefined;
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await unlink(staged);
      expect(await uninstallHostService(input)).toMatchObject({
        registration: "absent",
      });
      expect(await installHostService(input)).toMatchObject({ phase: "ready" });
      shellAction = "remove";
      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      expect(await inspectHostService(input)).toMatchObject({
        phase: "removing",
      });
      shellAction = undefined;
      await writeFile(compiled, "unexpected artifact");
      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await readFile(compiled, "utf8")).toBe("unexpected artifact");
    });

    it("resumes a successfully compiled staged Windows binary without recompilation", async () => {
      configure("win32");
      shellAction = "register";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      const { generation } = await get("manifest.json");
      await rename(file(SUPERVISOR_EXE), file(`${String(generation)}.exe`));
      shellAction = undefined;
      expect(await installHostService(input)).toMatchObject({ phase: "ready" });
      expect(
        system.exec.mock.calls.filter(([binary]) => binary.endsWith("csc.exe")),
      ).toHaveLength(1);
    });

    it.each(["manifest.json", "intent.json"])(
      "does not operate on a malformed %s",
      async (record) => {
        await installHostService(input);
        const original = await get(record);
        for (const value of [[], { ...original, generation: "old" }]) {
          await put(record, value);
          await expect(uninstallHostService(input)).rejects.toMatchObject({
            code: "CONFLICT",
          });
          expect(system.shutdown).not.toHaveBeenCalled();
        }
        await put(record, original);
        expect(await uninstallHostService(input)).toMatchObject({
          registration: "absent",
        });
      },
    );

    it("does not alter a bound plan when owner, argv or runtime selection changes", async () => {
      await installHostService(input);
      const manifest = await get("manifest.json");
      await put("manifest.json", { ...manifest, owner: "502" });
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await put("manifest.json", { ...manifest, argv: ["changed"] });
      await expect(inspectHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await put("manifest.json", manifest);
      const newEntry = path.join(home, "new.js");
      await writeFile(newEntry, "");
      await expect(
        installHostService({ ...input, entry: newEntry }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("waits for healthy managed IPC rather than treating successful activation as ready", async () => {
      fakeReady = false;
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      system.delay.mockImplementation((ms) => {
        now += ms;
        return Promise.resolve();
      });
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "START_TIMEOUT",
      });
      expect(system.delay).toHaveBeenCalledWith(500);
      fakeReady = true;
      expect(await startHostService(input)).toMatchObject({ phase: "ready" });
    });

    it("cancels the installer waiting outside the registration lock when stop wins", async () => {
      fakeReady = false;
      system.delay.mockImplementationOnce(async () => {
        expect(held).toBe(false);
        expect(await stopHostService(input)).toBe(true);
      });
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "START_CANCELLED",
      });
      expect(await inspectHostService(input)).toMatchObject({
        phase: "stopped",
      });
    });

    it("does not satisfy an older start with readiness from an explicit resume", async () => {
      fakeReady = false;
      system.delay.mockImplementationOnce(async () => {
        expect(await stopHostService(input)).toBe(true);
        fakeReady = true;
        expect(await startHostService(input)).toMatchObject({ ready: true });
      });

      await expect(installHostService(input)).rejects.toMatchObject({
        code: "START_CANCELLED",
      });
      expect(await inspectHostService(input)).toMatchObject({ ready: true });
    });

    it("validates the argv bound to a managed launch before touching the kernel", async () => {
      await installHostService(input);
      const generation = await managed();
      process.argv.push("--unregistered");
      await expect(runManagedHost(input, generation)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(system.start).not.toHaveBeenCalled();
    });

    it("persists pause for a direct, generation-checked managed IPC shutdown", async () => {
      await installHostService(input);
      const generation = await managed();
      let shutdown: (() => Promise<void>) | undefined;
      system.start.mockImplementationOnce(async (options) => {
        shutdown = options.managedStart?.beforeShutdown;
        await options.managedStart?.afterLock();
        await options.managedStart?.beforeKernel();
      });
      system.waitForStop.mockImplementationOnce(async () => {
        await shutdown?.();
      });
      expect(await runManagedHost(input, generation)).toBe(0);
      expect(await get("intent.json")).toMatchObject({
        pausedSession: session,
      });
      expect(await runManagedHost(input, generation)).toBe(0);
      expect(system.start).toHaveBeenCalledTimes(1);
    });

    it("blocks malformed paths, versions, identities and launch details before native mutation", async () => {
      await installHostService(input);
      const manifest = await get("manifest.json");
      for (const change of [
        { v: 2 },
        { key: 12 },
        { key: "short" },
        { key: "b".repeat(32) },
        { generation: 1 },
        { owner: false },
        { canonicalDir: {} },
        { stateDir: null },
        { requestedDir: [] },
        { node: 58 },
        { entry: [] },
        { kernel: null },
        { nodeBin: 1 },
        { trustRoot: {} },
        { node: "relative" },
        { argv: "command" },
        { argv: [55] },
        { digest: false },
        { digest: "not-sha256" },
        { digest: "0".repeat(64) },
      ]) {
        await put("manifest.json", { ...manifest, ...change });
        await expect(inspectHostService(input)).rejects.toMatchObject({
          code: "CONFLICT",
        });
      }
      await put("manifest.json", { ...manifest, canonicalDir: home });
      await expect(inspectHostService(input)).rejects.toThrow(
        /canonical state path/,
      );
      await put("manifest.json", manifest);
      const intent = await get("intent.json");
      for (const change of [
        { desired: "disabled" },
        { startEpoch: 123 },
        { startEpoch: "old" },
        { pausedSession: 42 },
        { stopTimedOut: false },
        { stopTimedOut: true },
      ]) {
        await put("intent.json", { ...intent, ...change });
        await expect(inspectHostService(input)).rejects.toMatchObject({
          code: "CONFLICT",
        });
      }
      await writeFile(file("intent.json"), "{truncated");
      await expect(inspectHostService(input)).rejects.toThrow(
        /Invalid JSON registration record/,
      );
      await put("intent.json", intent);
      const duplicate = file("intent.backup");
      await link(file("intent.json"), duplicate);
      await expect(stopHostService(input)).rejects.toThrow(/linked file/);
      await unlink(duplicate);
      expect(await inspectHostService(input)).toMatchObject({ phase: "ready" });
      expect(system.shutdown).not.toHaveBeenCalled();
    });

    it("rechecks the generation while publishing intent under the lock", async () => {
      await installHostService(input);
      const manifest = await get("manifest.json");
      system.lock.mockImplementationOnce(async () => {
        await put("manifest.json", { ...manifest, generation: "1".repeat(36) });
        await unlink(file("manifest.json"));
        return { release: () => {} };
      });
      await expect(stopHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(system.shutdown).not.toHaveBeenCalled();
    });

    it("diagnoses absent initialization, invalid management roots, and content path substitution", async () => {
      await expect(
        installHostService({ ...input, stateDir: path.join(home, "absent") }),
      ).rejects.toMatchObject({ code: "NOT_INITIALIZED" });
      await expect(
        installHostService({
          ...input,
          env: { ...input.env, XDG_STATE_HOME: "relative" },
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await installHostService(input);
      await rm(input.stateDir, { recursive: true });
      await writeFile(input.stateDir, "not a directory");
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "INSECURE_DIRECTORY",
      });
      expect(system.spawn).not.toHaveBeenCalled();
    });

    it("rejects a loaded unmanaged LaunchAgent even without a plist on disk", async () => {
      configure("darwin");
      loaded = true;
      await expect(installHostService(input)).rejects.toThrow(/already loaded/);
      expect(commands()).toEqual([]);
      await expect(readFile(artifact)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("stops a ready host when the periodic intent check sees a newer epoch", async () => {
      await installHostService(input);
      const generation = await managed();
      let finish!: () => void;
      const stopped = new Promise<void>((resolve) => {
        finish = resolve;
      });
      system.stop.mockImplementation(() => {
        finish();
        return Promise.resolve();
      });
      system.waitForStop.mockImplementationOnce(async () => {
        await put("intent.json", {
          ...(await get("intent.json")),
          startEpoch: "1".repeat(36),
        });
        return stopped;
      });
      expect(await runManagedHost(input, generation)).toBe(0);
      expect(system.stop).toHaveBeenCalled();
    });

    it("quiesces the host and reports an invalid intent instead of silently exiting on read failure", async () => {
      await installHostService(input);
      const generation = await managed();
      let finish!: () => void;
      const stopped = new Promise<void>((resolve) => {
        finish = resolve;
      });
      system.stop.mockImplementation(() => {
        finish();
        return Promise.resolve();
      });
      system.waitForStop.mockImplementationOnce(async () => {
        await writeFile(file("intent.json"), "invalid json");
        return stopped;
      });
      expect(await runManagedHost(input, generation)).toBe(3);
      expect(system.stop).toHaveBeenCalled();
      expect(await get("run.json")).toMatchObject({ phase: "failed" });
    });

    it("uses the bound Node and Trust roots and detects losing the original state", async () => {
      const trustRoot = path.join(home, "trust.jwk");
      await writeFile(
        trustRoot,
        JSON.stringify({
          kty: "OKP",
          crv: "Ed25519",
          x: Buffer.alloc(32, 47).toString("base64url"),
        }),
      );
      input = { ...input, trustRoot, nodeBin: process.execPath };
      await installHostService(input);
      const generation = await managed();
      expect(await runManagedHost(input, generation)).toBe(1);
      expect(system.start.mock.calls[0]?.[0]).toMatchObject({
        trustRoot,
        nodeBin: await realpath(process.execPath),
      });
      await unlink(trustRoot);
      expect(await runManagedHost(input, generation)).toBe(2);
      expect(await get("run.json")).toMatchObject({
        code: "INVALID_TRUST_ROOT",
      });
      await rm(input.stateDir, { recursive: true });
      expect(await runManagedHost(input, generation)).toBe(2);
      expect(await get("run.json")).toMatchObject({ code: "CONFLICT" });
    });

    it("does not mistake malformed adapter status for process exit", async () => {
      await installHostService(input);
      managerOutput = "status unavailable";
      await expect(inspectHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      await expect(stopHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      expect(await get("intent.json")).toMatchObject({
        pausedSession: session,
      });
      managerOutput = undefined;
      expect(await inspectHostService(input)).toMatchObject({
        phase: "stopped",
      });
    });

    it("reports native Linux restart exhaustion and resets failed state on explicit resume", async () => {
      await installHostService(input);
      running = false;
      failed = true;
      expect(await inspectHostService(input)).toMatchObject({
        phase: "failed",
        error: { code: "RESTART_LIMIT" },
      });
      expect(await startHostService(input)).toMatchObject({ phase: "ready" });
      expect(commands()).toContainEqual([
        "reset-failed",
        `ipab-host-${key}.service`,
      ]);
    });

    it("does not overwrite a new start epoch when an old managed IPC shutdown is in flight", async () => {
      await installHostService(input);
      const generation = await managed();
      let shutdown: (() => Promise<void>) | undefined;
      system.start.mockImplementationOnce(async (options) => {
        shutdown = options.managedStart?.beforeShutdown;
        await options.managedStart?.afterLock();
        await options.managedStart?.beforeKernel();
      });
      const laterEpoch = "2".repeat(36);
      system.waitForStop.mockImplementationOnce(async () => {
        const intent = await get("intent.json");
        system.lock.mockImplementationOnce(async () => {
          await put("intent.json", { ...intent, startEpoch: laterEpoch });
          return { release: () => {} };
        });
        await shutdown?.();
      });
      await expect(runManagedHost(input, generation)).resolves.toBe(0);
      const intent = await get("intent.json");
      expect(intent.startEpoch).toBe(laterEpoch);
      expect(intent).not.toHaveProperty("pausedSession");
    });

    it("records unexpected startup errors while preserving the original failure", async () => {
      await installHostService(input);
      const generation = await managed();
      const startupFailure = new Error("kernel creation failed");
      system.start.mockRejectedValueOnce(startupFailure);
      await expect(runManagedHost(input, generation)).rejects.toBe(
        startupFailure,
      );
      expect(system.stop).toHaveBeenCalledOnce();
      await expect(get("run.json")).resolves.toMatchObject({
        phase: "failed",
        code: "HOST_START_FAILED",
      });
      running = false;
      await expect(inspectHostService(input)).resolves.toMatchObject({
        phase: "failed",
        error: { code: "MANAGED_HOST_FAILED" },
      });
    });

    it.each(["status", "shutdown"] as const)(
      "accepts a %s connection reset after the recovered run records an orderly exit",
      async (request) => {
        configure("win32");
        await installHostService(input);
        const recoveredRunId = "recovered-run";
        await put("run.json", {
          ...(await get("run.json")),
          workbenchRunId: recoveredRunId,
        });
        const disconnect = async (): Promise<never> => {
          expect(await get("intent.json")).toMatchObject({
            pausedSession: session,
          });
          system.delay.mockImplementationOnce(async () => {
            await put("run.json", {
              ...(await get("run.json")),
              phase: "stopped",
            });
            running = false;
          });
          throw Object.assign(new Error("socket hang up"), {
            code: "ECONNRESET",
          });
        };
        if (request === "status") {
          system.status.mockImplementationOnce(disconnect);
        } else {
          system.status.mockResolvedValueOnce({
            ...(await system.status()),
            workbenchRunId: recoveredRunId,
          });
          system.shutdown.mockImplementationOnce(disconnect);
        }
        await expect(stopHostService(input)).resolves.toBe(true);
        if (request === "shutdown") {
          expect(system.shutdown).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ expectedWorkbenchRunId: recoveredRunId }),
          );
        } else {
          expect(system.shutdown).not.toHaveBeenCalled();
        }
        expect(await inspectHostService(input)).toMatchObject({
          phase: "stopped",
        });
      },
    );

    it.each([
      { phase: "failed" },
      { phase: "stopped", workbenchRunId: "different-run" },
      { phase: "stopped", startEpoch: "different-epoch" },
    ])(
      "preserves a connection reset on unrelated or failed exit: %j",
      async (patch) => {
        await installHostService(input);
        const reset = Object.assign(new Error("socket hang up"), {
          code: "ECONNRESET",
        });
        system.shutdown.mockImplementationOnce(async () => {
          await put("run.json", { ...(await get("run.json")), ...patch });
          running = false;
          throw reset;
        });
        await expect(stopHostService(input)).rejects.toBe(reset);
      },
    );

    it("does not accept a reset after the pause has been replaced", async () => {
      await installHostService(input);
      const reset = Object.assign(new Error("socket hang up"), {
        code: "ECONNRESET",
      });
      system.shutdown.mockImplementationOnce(async () => {
        await put("run.json", { ...(await get("run.json")), phase: "stopped" });
        const intent = await get("intent.json");
        delete intent.pausedSession;
        await put("intent.json", intent);
        running = false;
        throw reset;
      });
      await expect(stopHostService(input)).rejects.toBe(reset);
    });

    it("times out if a reset leaves the managed supervisor running", async () => {
      await installHostService(input);
      let now = 0;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      system.delay.mockImplementation((ms) => {
        now += ms;
        return Promise.resolve();
      });
      system.shutdown.mockRejectedValueOnce(
        Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      );
      await expect(stopHostService(input)).rejects.toMatchObject({
        code: "STOP_TIMEOUT",
      });
      expect(await get("intent.json")).toMatchObject({
        pausedSession: session,
        stopTimedOut: true,
      });
    });

    it("records unexpected IPC shutdown errors without claiming a stopped host", async () => {
      await installHostService(input);
      const denied = new L1IpcError("ECONNRESET", "business error", 409);
      system.shutdown.mockRejectedValueOnce(denied);
      await expect(stopHostService(input)).rejects.toBe(denied);
      await expect(inspectHostService(input)).resolves.toMatchObject({
        phase: "stopping",
        ready: false,
      });
      await expect(stopHostService(input)).resolves.toBe(true);
      await expect(inspectHostService(input)).resolves.toMatchObject({
        phase: "stopped",
      });
    });

    it("does not publish Linux configuration through an aliased manager directory", async () => {
      const realDirectory = path.join(home, "other-services");
      const unitDirectory = path.dirname(artifact);
      await mkdir(realDirectory);
      await mkdir(path.dirname(unitDirectory), { recursive: true });
      await symlink(realDirectory, unitDirectory, "junction");
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Install configuration" },
      });
      await expect(
        readFile(path.join(realDirectory, path.basename(artifact))),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(commands()).toEqual([]);
      await unlink(unitDirectory);
      await expect(installHostService(input)).resolves.toMatchObject({
        ready: true,
      });
    });

    it("does not enter a generation when the managed working directory has no manifest", async () => {
      await mkdir(directory, { recursive: true });
      vi.spyOn(process, "cwd").mockReturnValue(directory);
      await expect(runManagedHost(input, "1".repeat(36))).rejects.toMatchObject(
        {
          code: "CONFLICT",
          details: { step: "Enter managed host" },
        },
      );
      expect(system.start).not.toHaveBeenCalled();
      expect(system.exec).not.toHaveBeenCalled();
    });

    it("refuses an existing Windows shortcut or executable before claiming it", async () => {
      configure("win32");
      startup = "owned";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Check Startup folder" },
      });
      startup = "absent";
      await writeFile(file(SUPERVISOR_EXE), "unclaimed executable");
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Compile supervisor" },
      });
      expect(await readFile(file(SUPERVISOR_EXE), "utf8")).toBe(
        "unclaimed executable",
      );
      expect(
        system.exec.mock.calls.some(([command]) => command.endsWith("csc.exe")),
      ).toBe(false);
      expect(system.spawn).not.toHaveBeenCalled();
    });

    it("retains the uninstall tombstone when Windows still reports an owned shortcut", async () => {
      configure("win32");
      await installHostService(input);
      shellOverride = { action: "inspect", output: "owned" };
      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
        details: { step: "Verify removal" },
      });
      await expect(get("intent.json")).resolves.toMatchObject({
        desired: "removing",
      });
      await expect(readFile(file(SUPERVISOR_EXE))).resolves.toBeInstanceOf(
        Buffer,
      );
      shellOverride = undefined;
      await expect(uninstallHostService(input)).resolves.toMatchObject({
        registration: "absent",
      });
    });

    it("rejects disabled Linux registration readback and retries without replacing the unit", async () => {
      managerOutput = [
        "LoadState=loaded",
        "ActiveState=inactive",
        "UnitFileState=disabled",
        "Result=success",
        "ControlGroup=",
        "MainPID=0",
        `FragmentPath=${artifact}`,
      ].join("\n");
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
        details: { step: "Verify systemd registration" },
      });
      const unit = await readFile(artifact, "utf8");
      expect(commands()).not.toContainEqual([
        "start",
        `ipab-host-${key}.service`,
      ]);
      managerOutput = undefined;
      await expect(installHostService(input)).resolves.toMatchObject({
        ready: true,
      });
      expect(await readFile(artifact, "utf8")).toBe(unit);
    });

    it("does not join or start a foreign workbench host even when the managed plan is only partial", async () => {
      failStep = "enable";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
      });
      system.inspectLock.mockResolvedValue({
        status: "live",
        metadata: { pid: 904, workbenchRunId: "foreground" },
      });
      failStep = undefined;
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Check existing host" },
      });
      await expect(stopHostService(input)).resolves.toBe(false);
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(commands()).not.toContainEqual([
        "start",
        `ipab-host-${key}.service`,
      ]);
      expect(system.shutdown).not.toHaveBeenCalled();
      system.inspectLock.mockResolvedValue({ status: "stale" });
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "NOT_INSTALLED",
      });
      await expect(installHostService(input)).resolves.toMatchObject({
        ready: true,
      });
    });

    it("leaves a modified Windows executable alone and completes removal after it is restored", async () => {
      configure("win32");
      await installHostService(input);
      const binary = file(SUPERVISOR_EXE);
      const original = await readFile(binary);
      await writeFile(binary, "replacement");
      await expect(startHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Verify GUI supervisor" },
      });
      await expect(uninstallHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Remove supervisor" },
      });
      expect(await readFile(binary, "utf8")).toBe("replacement");
      expect(await inspectHostService(input)).toMatchObject({
        phase: "removing",
      });
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await writeFile(binary, original);
      await expect(uninstallHostService(input)).resolves.toMatchObject({
        registration: "absent",
      });
    });

    it("distinguishes Windows Shell Link and process-launch failure from a ready host", async () => {
      configure("win32");
      shellReadback = "unexpected output";
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
        details: {
          step: "Windows Startup",
          remedy: "Unexpected Shell Link readback.",
        },
      });
      expect(system.spawn).not.toHaveBeenCalled();
      shellReadback = undefined;
      system.spawn.mockImplementationOnce(() => {
        const child = new EventEmitter();
        queueMicrotask(() =>
          child.emit(
            "error",
            Object.assign(new Error("denied"), { code: "EACCES" }),
          ),
        );
        return child;
      });
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "MANAGER_ERROR",
        details: { step: "Start GUI supervisor", nativeCode: "EACCES" },
      });
      await expect(inspectHostService(input)).resolves.toMatchObject({
        registration: "enabled",
        phase: "stopped",
      });
      await expect(startHostService(input)).resolves.toMatchObject({
        ready: true,
      });
    });

    it("does not enter the Windows managed Host without the matching supervisor claim", async () => {
      configure("win32");
      await installHostService(input);
      const generation = await managed();
      await expect(runManagedHost(input, generation)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { step: "Enter Windows Job" },
      });
      await writeFile(
        file("windows-child.txt"),
        `${generation}:${process.pid + 1}`,
      );
      await expect(runManagedHost(input, generation)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(system.start).not.toHaveBeenCalled();
      await writeFile(
        file("windows-child.txt"),
        `${generation}:${process.pid}`,
      );
      await expect(runManagedHost(input, generation)).resolves.toBe(1);
      expect(system.start).toHaveBeenCalledOnce();
      await expect(get("run.json")).resolves.toMatchObject({
        code: "UNEXPECTED_EXIT",
      });
    });

    it("rejects a non-supported Windows architecture before compiling or registering", async () => {
      configure("win32");
      vi.spyOn(process, "arch", "get").mockReturnValue("arm64");
      await expect(installHostService(input)).rejects.toMatchObject({
        code: "UNSUPPORTED",
        details: { step: "Windows compiler" },
      });
      expect(
        system.exec.mock.calls.some(([command]) => command.endsWith("csc.exe")),
      ).toBe(false);
      expect(startup).toBe("absent");
    });

    it("requires trusted Linux login metadata before writing a service configuration", async () => {
      for (const invalid of ["0".repeat(32), "B".repeat(32), "malformed"]) {
        session = invalid;
        await expect(installHostService(input)).rejects.toMatchObject({
          code: "UNSUPPORTED",
          details: { step: "Identify login session" },
        });
      }
      expect(commands()).toEqual([]);
      await expect(readFile(artifact)).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it.each(["linux", "darwin"] as const)(
      "reports a vanished %s runtime without starting an unmanaged replacement",
      async (target) => {
        configure(target);
        await installHostService(input);
        const generation = await managed();
        await unlink(system.kernel);
        await expect(runManagedHost(input, generation)).resolves.toBe(
          target === "darwin" ? 0 : 2,
        );
        expect(system.start).not.toHaveBeenCalled();
        await expect(get("run.json")).resolves.toMatchObject({
          phase: "failed",
          code: "RUNTIME_UNAVAILABLE",
        });
      },
    );
  },
);

import { lstat, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CID } from "multiformats/cid";
import { requireAccountOnlyMany } from "@ipab/bundle/pointer/protected-files";
import { nodeError } from "./authoring.js";
import { accountIdentity, protectedPath, secureNew } from "./identity.js";
import {
  LOCAL_SWARM_ALIAS,
  effectiveConfig,
  isLocalSwarm,
  isReservedLocalHost,
  storeConfiguration,
  swarmUrl,
  validateUserConfig,
  type ConfigKey,
  type ConfigValue,
} from "./config.js";
import { listHubSwarms } from "./hub-store.js";
import { swarmAlias } from "./state.js";
import {
  prepareStateStorage,
  verifyStateLocation,
  verifyStateStorage,
} from "./state-storage.js";
import { HostError, message } from "./errors.js";
import {
  inspectBundledSkills,
  installBundledSkills,
} from "./bundled-skills.js";
import type { SkillsPort } from "./skills.js";

export type CheckStatus =
  | "ok"
  | "missing"
  | "invalid"
  | "blocked"
  | "not-checked"
  | "update-available"
  | "warning";
export interface DoctorCheck {
  id: string;
  capability: "base" | "swarm";
  required: boolean;
  status: CheckStatus;
  message: string;
  repairable: boolean;
  guidance: string;
}
export interface DoctorReport {
  ready: boolean;
  checks: DoctorCheck[];
  repairs: {
    id: string;
    action: string;
    status: "completed" | "failed" | "skipped";
  }[];
}
export interface DoctorOptions {
  signal?: AbortSignal;
  diagnostic?: (text: string, progress?: boolean) => void;
  fetch?: typeof fetch;
  skillsPort?: SkillsPort;
  fix?: boolean;
  yes?: boolean;
  tty: boolean;
  confirm(text: string, signal?: AbortSignal): Promise<boolean>;
}
async function authorize(
  options: DoctorOptions,
  actions: readonly string[],
): Promise<boolean> {
  const text = `${actions.join("\n")}\nApply these safe repairs? Existing credentials/repos will not be replaced or migrated.`;
  const signal = options.signal;
  if (!signal) return options.confirm(text);
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new HostError("Doctor cancelled."),
      );
    };
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([options.confirm(text, signal), cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
async function present(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (cause) {
    if (nodeError(cause, "ENOENT")) return false;
    throw cause;
  }
}
function check(
  id: string,
  status: CheckStatus,
  message: string,
  repairable = false,
  guidance = "",
): DoctorCheck {
  return {
    id,
    capability:
      id === "state" || id === "ipab-skill" || id === "system-console"
        ? "base"
        : "swarm",
    required: id === "state",
    status,
    message,
    repairable,
    guidance,
  };
}
function ready(report: DoctorReport): boolean {
  return (
    !report.checks.some(
      (item) =>
        item.status === "invalid" ||
        item.status === "blocked" ||
        (item.required && item.status !== "ok"),
    ) && !report.repairs.some((item) => item.status === "failed")
  );
}
async function stateSnapshot(file: string, signal?: AbortSignal) {
  const read = async () => {
    if (
      (await present(`${file}-journal`)) &&
      (await lstat(`${file}-journal`)).size > 0
    )
      throw new HostError(
        "A rollback transaction appeared during snapshot capture; preserve its journal and retry.",
        1,
        "STATE_SNAPSHOT_BUSY",
      );
    for (const path of [file, `${file}-wal`]) {
      if (!(await present(path))) continue;
      if ((await lstat(path)).size > 256 * 1024 * 1024)
        throw new HostError(
          "State exceeds the 256 MiB per-file diagnostic snapshot budget.",
          1,
          "STATE_SNAPSHOT_BUSY",
        );
    }
    const main = await readFile(file, { signal });
    const wal = (await present(`${file}-wal`))
      ? await readFile(`${file}-wal`, { signal })
      : undefined;
    return { main, wal };
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    let first: Awaited<ReturnType<typeof read>>,
      second: Awaited<ReturnType<typeof read>>;
    try {
      first = await read();
      second = await read();
    } catch (cause) {
      if (nodeError(cause, "ENOENT")) continue;
      throw cause;
    }
    if (
      !first.main.equals(second.main) ||
      (first.wal === undefined
        ? second.wal !== undefined
        : second.wal === undefined || !first.wal.equals(second.wal))
    )
      continue;
    const directory = await mkdtemp(join(tmpdir(), "ipab-doctor-state-"));
    let db: DatabaseSync | undefined;
    try {
      await secureNew(directory, true);
      const copy = join(directory, "state.sqlite");
      await writeFile(copy, first.main, { mode: 0o600 });
      if (first.wal) await writeFile(`${copy}-wal`, first.wal, { mode: 0o600 });
      // Only the disposable copy may create SHM or checkpoint committed WAL.
      db = new DatabaseSync(copy);
      if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok")
        throw new Error("Invalid database snapshot.");
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all();
      if (
        !tables.some((row) => row.name === "config") ||
        !tables.some((row) => row.name === "swarms")
      )
        throw new Error("Invalid state schema.");
      return {
        config: db.prepare("SELECT key,value FROM config").all(),
        swarms: db.prepare("SELECT cid,alias FROM swarms").all(),
      };
    } finally {
      try {
        db?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  }
  throw new HostError(
    "State changed during snapshot capture; retry when writes have settled.",
    1,
    "STATE_SNAPSHOT_BUSY",
  );
}
async function inspect(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  options: Pick<
    DoctorOptions,
    "signal" | "diagnostic" | "skillsPort" | "fetch"
  >,
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const report: DoctorReport = { ready: false, checks, repairs: [] };
  let registry: Awaited<ReturnType<typeof stateSnapshot>>["swarms"] | undefined;
  let user: Partial<Record<ConfigKey, ConfigValue>> = {};
  try {
    verifyStateLocation(stateDir, env);
    if (!(await present(stateDir))) {
      checks.push(
        check(
          "state",
          "missing",
          "Local state directory is missing.",
          true,
          "Run ipab doctor --fix.",
        ),
      );
    } else {
      verifyStateStorage(stateDir, env);
      const file = join(stateDir, "state.sqlite");
      // An active rollback transaction cannot be safely recovered from a copy.
      if (
        (await present(`${file}-journal`)) &&
        (await lstat(`${file}-journal`)).size > 0
      ) {
        checks.push(
          check(
            "state",
            "blocked",
            "State has a nonempty rollback journal; its transaction state cannot be safely verified.",
            false,
            "A journal alone does not prove another process is running. Preserve the sidecars and recover the database through normal SQLite operations before retrying.",
          ),
        );
      } else {
        if ((await lstat(file)).size > 0) {
          const snapshot = await stateSnapshot(file, options.signal);
          registry = snapshot.swarms;
          const raw = Object.fromEntries(
            snapshot.config.map((row) => {
              if (typeof row.key !== "string" || typeof row.value !== "string")
                throw new Error("Invalid configuration.");
              return [row.key, JSON.parse(row.value) as unknown];
            }),
          );
          user = validateUserConfig(raw);
        }
        effectiveConfig(user, { json: false, stateDir }, env);
        checks.push(
          check("state", "ok", "Local state and configuration are valid."),
        );
      }
    }
  } catch (cause) {
    options.signal?.throwIfAborted();
    checks.push(
      check(
        "state",
        cause instanceof HostError && cause.code === "STATE_SNAPSHOT_BUSY"
          ? "blocked"
          : "invalid",
        cause instanceof HostError && cause.code === "STATE_SNAPSHOT_BUSY"
          ? cause.message
          : "Local state or configuration is invalid or unprotected.",
        false,
        "Back up and inspect the existing state/configuration; no permissions or data were changed.",
      ),
    );
  }
  const home = resolve(env.HOME ?? env.USERPROFILE ?? homedir());
  const parent = join(home, ".ipab"),
    identity = join(parent, "identity");
  try {
    if (!(await present(identity))) {
      if (await present(parent)) {
        await protectedPath(parent, true);
        await requireAccountOnlyMany([parent]);
      }
      if (!(await present(home))) throw new Error("HOME missing.");
      await protectedPath(home, true);
      checks.push(
        check(
          "identity",
          "missing",
          "HOME account identity is missing (optional Swarm component).",
          true,
          "Run ipab doctor --fix.",
        ),
      );
    } else {
      await accountIdentity(env, false, true);
      checks.push(
        check("identity", "ok", "HOME identity is consistent and protected."),
      );
    }
  } catch {
    checks.push(
      check(
        "identity",
        "invalid",
        "Existing HOME identity or its parent path is invalid or unprotected.",
        false,
        "Restore the existing protected key file; do not create a replacement.",
      ),
    );
  }
  try {
    const urls = new Set<string>(),
      aliases = new Set<string>();
    if (registry) {
      for (const row of registry) {
        if (
          typeof row.cid !== "string" ||
          (row.alias !== null && typeof row.alias !== "string")
        )
          throw new Error("Invalid registry.");
        const url = swarmUrl(row.cid);
        if (
          url !== row.cid ||
          urls.has(url) ||
          isLocalSwarm(url) ||
          isReservedLocalHost(url)
        )
          throw new Error("Invalid registry.");
        urls.add(url);
        if (row.alias !== null) {
          swarmAlias(row.alias);
          if (row.alias === LOCAL_SWARM_ALIAS || aliases.has(row.alias))
            throw new Error("Duplicate alias.");
          aliases.add(row.alias);
        }
      }
      if (
        typeof user["swarm.default"] === "string" &&
        !isLocalSwarm(user["swarm.default"]) &&
        !urls.has(user["swarm.default"])
      )
        throw new Error("Unregistered default.");
    }
    const hubSwarms =
      checks[0]?.status === "ok" ? await listHubSwarms(stateDir) : [];
    const totalSwarms = urls.size + hubSwarms.length;
    if (registry || checks[0]?.status === "ok") {
      checks.push(
        check(
          "swarm-registry",
          totalSwarms ? "ok" : "missing",
          totalSwarms
            ? "Local Swarm registry is consistent."
            : "No Swarms are registered (optional).",
          false,
          totalSwarms
            ? ""
            : "Use ipab swarm join or ipab swarm connect to prepare sharing.",
        ),
      );
    } else
      checks.push(
        check(
          "swarm-registry",
          checks[0]?.status === "missing" ? "missing" : "not-checked",
          "Local Swarm registry is absent or cannot be checked.",
          false,
          "Resolve local state issues first; no registry was created.",
        ),
      );
  } catch {
    checks.push(
      check(
        "swarm-registry",
        "invalid",
        "Existing local Swarm registry is inconsistent.",
        false,
        "Inspect the saved URLs, aliases and default; no registrations were removed.",
      ),
    );
  }
  try {
    const skill = await inspectBundledSkills(options.skillsPort, env);
    checks.push(
      check(
        "ipab-skill",
        skill.status,
        skill.message,
        skill.repairable,
        skill.guidance,
      ),
    );
  } catch (cause) {
    options.signal?.throwIfAborted();
    checks.push(
      check(
        "ipab-skill",
        "invalid",
        `Could not inspect bundled IPAB Skill: ${message(cause)}`,
        false,
        "Inspect Agent directories and the protected Skills ledger; no Skill files were changed.",
      ),
    );
  }
  if (checks[0]?.status === "ok" || checks[0]?.status === "missing") {
    try {
      const items = effectiveConfig(user, { json: false, stateDir }, env);
      const consoleCid = items.find(
        (item) => item.key === "console.cid",
      )?.value;
      if (typeof consoleCid !== "string" || !consoleCid) {
        checks.push(
          check(
            "system-console",
            "warning",
            "System Console is not configured (optional; installed separately from @ipab/cli).",
            false,
            "Download app.console.car from https://github.com/silvermoon-work/ipab-apps/releases, import or publish it (e.g. ipab bundle import ./app.console.car), then run ipab config set console.cid <CID>.",
          ),
        );
      } else {
        const gateway =
          items.find((item) => item.key === "store.gateway")?.value ?? null;
        const storeConfig = await storeConfiguration(gateway, env);
        const blockPath = join(
          storeConfig.dataDir,
          "blocks",
          CID.parse(consoleCid).toV1().toString(),
        );
        const hasBlock =
          (await present(blockPath)) && (await lstat(blockPath)).isFile();
        checks.push(
          hasBlock
            ? check(
                "system-console",
                "ok",
                `System Console (${consoleCid}) is configured and present in the local store.`,
              )
            : check(
                "system-console",
                "warning",
                `System Console (${consoleCid}) is configured, but its root block is missing from the local store.`,
                false,
                "Re-import app.console.car from https://github.com/silvermoon-work/ipab-apps/releases (e.g. ipab bundle import ./app.console.car) or update console.cid with ipab config set console.cid <CID>.",
              ),
        );
      }
    } catch (cause) {
      options.signal?.throwIfAborted();
      checks.push(
        check(
          "system-console",
          "warning",
          `Could not verify System Console configuration: ${message(cause)}`,
          false,
          "Inspect console.cid and local store settings, or re-import app.console.car from https://github.com/silvermoon-work/ipab-apps/releases.",
        ),
      );
    }
  } else {
    checks.push(
      check(
        "system-console",
        "not-checked",
        "System Console configuration cannot be checked while local state is unavailable.",
        false,
        "Resolve local state issues first.",
      ),
    );
  }
  report.ready = ready(report);
  options.signal?.throwIfAborted();
  return report;
}
function formatSkillRepairAction(detail: string): string {
  const trimmed = detail.trim().replace(/\.+$/, "");
  const stripped = trimmed.replace(/^Bundled IPAB Skill\b[:\s]*/i, "");
  return stripped
    ? `Install/update bundled IPAB Skill: ${stripped}`
    : "Install/update bundled IPAB Skill";
}
export async function doctorDevice(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  options: DoctorOptions,
): Promise<DoctorReport> {
  options.signal?.throwIfAborted();
  let report = await inspect(stateDir, env, options);
  if (!options.fix) return report;
  const state = report.checks.find((item) => item.id === "state")!;
  const actions = report.checks
    .filter((item) => item.repairable)
    .filter(
      (item) =>
        item.id === "state" || state.status === "ok" || state.repairable,
    )
    .map((item) => ({
      id: item.id,
      action:
        item.id === "identity"
          ? "Create missing protected HOME account identity"
          : item.id === "ipab-skill"
            ? formatSkillRepairAction(item.message)
            : "Create missing protected local state",
    }));
  if (!actions.length) return report;
  for (const item of actions)
    options.diagnostic?.(`Planned repair: ${item.action}.`);
  if (
    !options.yes &&
    (!options.tty ||
      !(await authorize(
        options,
        actions.map((item) => item.action),
      )))
  ) {
    options.diagnostic?.(
      "Repairs were not authorized; use ipab doctor --fix --yes outside an interactive terminal.",
    );
    report.repairs = actions.map((item) => ({
      ...item,
      status: "skipped" as const,
    }));
    report.ready = false;
    return report;
  }
  const repairs: DoctorReport["repairs"] = [];
  for (const action of actions) {
    options.signal?.throwIfAborted();
    try {
      // Inspect again immediately before each action; concurrent actors may
      // have filled a missing resource or made its path unsafe.
      const current = await inspect(stateDir, env, options);
      const item = current.checks.find((entry) => entry.id === action.id)!;
      if (item.status === "ok") {
        repairs.push({ ...action, status: "skipped" });
        continue;
      }
      if (!item.repairable) throw new Error("Repair is no longer safe.");
      if (
        action.id !== "state" &&
        current.checks.find((entry) => entry.id === "state")?.status !== "ok"
      )
        throw new Error("State dependency is invalid.");
      if (action.id === "state") prepareStateStorage(stateDir, env);
      else if (action.id === "identity") await accountIdentity(env, true, true);
      else if (action.id === "ipab-skill") {
        await installBundledSkills(
          env,
          (text) => options.diagnostic?.(text),
          options.skillsPort,
        );
      }
      repairs.push({ ...action, status: "completed" });
    } catch (cause) {
      options.signal?.throwIfAborted();
      options.diagnostic?.(
        `Repair failed: ${action.action}. ${message(cause)} Existing resources were not replaced; inspect the protected installation/cache and retry.`,
      );
      repairs.push({ ...action, status: "failed" });
    }
  }
  report = await inspect(stateDir, env, options);
  report.repairs = repairs;
  report.ready = ready(report);
  options.signal?.throwIfAborted();
  return report;
}
export function doctorText(report: DoctorReport): string {
  return [
    ...report.checks.map(
      (item) =>
        `${item.status.toUpperCase().padEnd(17)} ${item.message}${item.guidance ? `\n  ${item.guidance}` : ""}`,
    ),
    ...report.repairs.map(
      (item) => `${item.status.toUpperCase()} ${item.action}`,
    ),
    report.ready
      ? "Local operations are ready. Optional Swarm and System Console readiness is shown above."
      : "Not ready; resolve the reported issues.",
  ].join("\n");
}

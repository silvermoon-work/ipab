import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { requireAccountOnlyMany } from "@ipab/bundle/pointer/protected-files";
import { RESOURCE_ID_PATTERN, ScopeClient } from "@ipab/bundle/pointer/scope";
import { nodeError } from "./authoring.js";
import { accountIdentity, protectedPath, secureNew } from "./identity.js";
import {
  LOCAL_SWARM_ALIAS,
  effectiveConfig,
  isLocalSwarm,
  isReservedLocalHost,
  swarmUrl,
  validateUserConfig,
  type ConfigKey,
  type ConfigValue,
} from "./config.js";
import { swarmAlias } from "./state.js";
import {
  prepareStateStorage,
  verifyStateLocation,
  verifyStateStorage,
} from "./state-storage.js";
import {
  inspectKubo,
  inspectKuboCache,
  kuboBinary,
  verifyExistingKuboArchive,
  recoverableInstallation,
  runningManagedNodes,
  type InstallOptions,
} from "./kubo-install.js";
import {
  KUBO_RANGE,
  compareKuboVersions,
  latestKuboRelease,
  sameVersionKuboArchive,
  type KuboArchive,
  type KuboRelease,
} from "./kubo-release.js";
import { HostError, message } from "./errors.js";
import {
  inspectBundledSkills,
  installBundledSkills,
} from "./bundled-skills.js";
import type { SkillsPort } from "./skills.js";
import { inspectLocalMembership } from "./swarm.js";
import { nodeRecord } from "./kubo.js";
import { readPrivate } from "./swarm-files.js";
import { KUBO_REPO_VERSION } from "./kubo-release.js";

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
export interface DoctorOptions extends InstallOptions {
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
async function inspectRegistryResources(
  stateDir: string,
  account: string | undefined,
): Promise<void> {
  const credentials = join(stateDir, "swarm-credentials");
  const peers = new Map<string, string>();
  if (await present(credentials)) {
    await protectedPath(credentials, true);
    await requireAccountOnlyMany([credentials]);
    for (const name of await readdir(credentials)) {
      const file = join(credentials, name);
      const publicationLock = /^state-pin-[a-f0-9]{64}$/.test(name);
      await protectedPath(file, publicationLock);
      await requireAccountOnlyMany([file]);
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const membership = await inspectLocalMembership(
        await readPrivate(credentials, name),
        account,
      );
      if (
        `${createHash("sha256").update(membership.configUrl).digest("hex")}.json` !==
        name
      )
        throw new Error("Membership filename mismatch.");
      if (membership.peer) {
        const previous = peers.get(membership.scope);
        if (previous && previous !== membership.peer)
          throw new Error("Conflicting node identity bindings.");
        peers.set(membership.scope, membership.peer);
      }
    }
  }
  const nodes = join(stateDir, "swarm-nodes");
  if (!(await present(nodes))) return;
  await protectedPath(nodes, true);
  await requireAccountOnlyMany([nodes]);
  for (const scope of await readdir(nodes)) {
    if (!/^[a-f0-9]{64}$/.test(scope))
      throw new Error("Invalid managed node scope.");
    const directory = join(nodes, scope),
      repo = join(directory, "repo");
    await protectedPath(directory, true);
    await protectedPath(repo, true);
    await requireAccountOnlyMany([
      directory,
      repo,
      join(directory, "node.json"),
      join(repo, "config"),
      join(repo, "version"),
    ]);
    const node = nodeRecord(await readPrivate(directory, "node.json"), scope);
    const config = await readPrivate<{ Identity?: { PeerID?: unknown } }>(
      repo,
      "config",
    );
    if (
      config?.Identity?.PeerID !== node.peerId ||
      (peers.has(scope) && peers.get(scope) !== node.peerId) ||
      (await readFile(join(repo, "version"), "utf8")).trim() !==
        KUBO_REPO_VERSION
    )
      throw new Error("Managed node identity/repo mismatch.");
    const key = join(repo, "swarm.key");
    if (await present(key)) {
      await requireAccountOnlyMany([key]);
      if (
        (await lstat(key)).size > 128 ||
        !/^\/key\/swarm\/psk\/1\.0\.0\/\n\/base16\/\n[a-f0-9]{64}\n$/.test(
          await readFile(key, "utf8"),
        )
      )
        throw new Error("Invalid managed swarm key.");
    } else if (node.epoch !== undefined)
      throw new Error("Managed node key is missing.");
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
    capability: id === "state" || id === "ipab-skill" ? "base" : "swarm",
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
        (item.status === "blocked" && item.id !== "kubo-update") ||
        (item.required && item.status !== "ok"),
    ) && !report.repairs.some((item) => item.status === "failed")
  );
}
function publicObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid public declaration.");
  return value as Record<string, unknown>;
}
async function declaredPivot(
  configUrl: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<boolean> {
  const url = new URL(configUrl);
  const [, , scopeId, configId] = url.pathname.split("/");
  const api = new ScopeClient({ service: url.origin, fetch: fetcher });
  const options = { signal };
  const config = publicObject(
    (await api.read(scopeId!, configId!, options)).value,
  );
  const scope = await api.send<{ owner: string }>(
    "GET",
    scopeId,
    "",
    undefined,
    options,
  );
  if (
    typeof config.owner !== "string" ||
    config.owner !== scope.owner ||
    (config.v !== 1 && config.v !== 2 && config.v !== 3) ||
    !Array.isArray(config.members) ||
    config.members.length < 1 ||
    config.members.length > 256
  )
    throw new Error("Invalid public member directory.");
  for (const entry of config.members) {
    let member = publicObject(entry);
    if (config.v === 3) {
      const isOwner = member.publicKey === config.owner;
      if (
        Object.keys(member).sort().join() !==
          "approvalId,profileId,publicKey,role" ||
        typeof member.publicKey !== "string" ||
        (member.role !== "ordinary" && member.role !== "pivot") ||
        typeof member.profileId !== "string" ||
        !RESOURCE_ID_PATTERN.test(member.profileId) ||
        (isOwner
          ? member.approvalId !== null
          : typeof member.approvalId !== "string" ||
            !RESOURCE_ID_PATTERN.test(member.approvalId))
      )
        throw new Error("Invalid public member binding.");
    } else if (config.v === 2) {
      if (
        typeof member.memberId !== "string" ||
        !RESOURCE_ID_PATTERN.test(member.memberId) ||
        typeof member.publicKey !== "string"
      )
        throw new Error("Invalid public member binding.");
      const record = publicObject(
        (await api.read(scopeId!, member.memberId, options)).value,
      );
      if (record.publicKey !== member.publicKey)
        throw new Error("Public member identity mismatch.");
      member = record;
    }
    if (
      typeof member.profileId !== "string" ||
      !RESOURCE_ID_PATTERN.test(member.profileId)
    )
      throw new Error("Invalid public profile binding.");
    const profile = publicObject(
      (await api.read(scopeId!, member.profileId, options)).value,
    );
    if (profile.pivot !== undefined && typeof profile.pivot !== "boolean")
      throw new Error("Invalid Pivot declaration.");
    if (
      config.v === 3
        ? member.role === "pivot" && profile.pivot !== false
        : profile.pivot === true
    )
      return true;
  }
  return false;
}
async function inspectPivotMembers(
  swarms: readonly { url: string; name: string }[],
  options: Pick<DoctorOptions, "fetch" | "signal">,
): Promise<DoctorCheck[]> {
  if (!swarms.length) return [];
  const deadline = AbortSignal.timeout(5_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
  const checks: DoctorCheck[] = [];
  for (const { url, name } of swarms) {
    try {
      const pivot = await declaredPivot(url, options.fetch ?? fetch, signal);
      checks.push(
        check(
          `swarm-pivots:${url}`,
          pivot ? "ok" : "warning",
          pivot
            ? `Swarm ${url} has an approved member declaring Pivot mode for durable published-content replication; availability was not checked.`
            : `Swarm ${url} has no approved Pivot member. Published content may become unavailable when ordinary members are offline.`,
          false,
          pivot
            ? ""
            : `On an approved member intended to retain published Swarm content, explicitly declare Pivot mode with ipab --swarm ${name} swarm profile --pivot true, then run ipab daemon. Doctor does not enable Pivot mode or start a daemon.`,
        ),
      );
    } catch {
      options.signal?.throwIfAborted();
      checks.push(
        check(
          `swarm-pivots:${url}`,
          "not-checked",
          `Pivot declarations for Swarm ${url} could not be checked; public lookup failed or exceeded the diagnostic budget. This does not mean there are no approved Pivot members or nodes.`,
          false,
          "Retry when the public Swarm configuration and member profiles are reachable. No local resources were initialized.",
        ),
      );
    }
  }
  return checks;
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
  options: InstallOptions & Pick<DoctorOptions, "skillsPort" | "fetch">,
  verificationFact?: KuboArchive,
): Promise<{
  report: DoctorReport;
  release?: KuboRelease;
  verification?: KuboArchive;
}> {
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
  let release: KuboRelease | undefined;
  if (!options.release)
    options.diagnostic?.(
      "Checking official compatible Kubo release metadata...",
    );
  try {
    release = options.release ?? (await latestKuboRelease(options.signal));
  } catch {
    options.signal?.throwIfAborted();
    options.diagnostic?.(
      "Could not check Kubo updates; no claim about the latest compatible release.",
    );
  }
  let installed: Awaited<ReturnType<typeof inspectKubo>>;
  let verification: KuboArchive | undefined;
  let cacheInvalid = false;
  try {
    installed = await inspectKubo(stateDir, release, options.signal);
    if (installed?.provenance === false) {
      try {
        verification =
          verificationFact?.version === installed.version
            ? verificationFact
            : await sameVersionKuboArchive(
                installed.version,
                release,
                options.signal,
              );
      } catch {
        options.signal?.throwIfAborted();
        options.diagnostic?.(
          "Trusted same-version archive metadata is unavailable; no verification archive was downloaded.",
        );
      }
      if (verification && (await inspectKuboCache(stateDir, verification)))
        installed = await inspectKubo(
          stateDir,
          release,
          options.signal,
          verification,
        );
    }
    checks.push(
      installed
        ? installed.provenance === false
          ? check(
              "kubo",
              "not-checked",
              `Managed Kubo ${installed.version} matches its protected receipt, but official archive provenance is unverified.`,
              Boolean(verification),
              verification
                ? `Run ipab doctor --fix to download/cache the official ${installed.version} archive for verification only, without reinstall or node stopping.`
                : "Trusted same-version official metadata/digest is unavailable; verification and dependent repairs remain blocked. No archive was downloaded.",
            )
          : check(
              "kubo",
              "ok",
              `Managed Kubo ${installed.version} is verified.`,
            )
        : check(
            "kubo",
            "missing",
            "Managed Kubo is missing (optional Swarm component).",
            true,
            "Run ipab doctor --fix.",
          ),
    );
  } catch (cause) {
    verification = undefined;
    let recoverable = false;
    try {
      recoverable = await recoverableInstallation(stateDir);
    } catch {
      /* Unsafe or unrecognized journals remain manual-only. */
    }
    checks.push(
      recoverable
        ? check(
            "kubo",
            "blocked",
            "Managed Kubo has a verified recoverable installation journal.",
            true,
            "Run ipab doctor --fix to recover only the journaled installation.",
          )
        : cause instanceof HostError && cause.code === "KUBO_CACHE_INVALID"
          ? check(
              "kubo",
              "invalid",
              cause.message,
              false,
              "Restore the vetted protected archive cache; it was not overwritten or redownloaded.",
            )
          : check(
              "kubo",
              "invalid",
              "Existing managed Kubo is invalid, unprotected or interrupted.",
              false,
              "Inspect the protected installation and journal manually; damaged installations are never replaced.",
            ),
    );
  }
  if (
    release &&
    (!installed ||
      compareKuboVersions(release.version, installed.version) > 0) &&
    checks[0]?.status === "ok"
  ) {
    try {
      await inspectKuboCache(stateDir, release);
    } catch {
      cacheInvalid = true;
      if (
        !installed &&
        checks.find((item) => item.id === "kubo")?.status === "missing"
      ) {
        const item = checks.find((item) => item.id === "kubo")!;
        item.status = "blocked";
        item.repairable = false;
        item.message =
          "Managed Kubo is unavailable and the target official archive cache is invalid or unprotected.";
        item.guidance =
          "Inspect the archive cache manually. It was not deleted, adopted or redownloaded.";
      }
    }
  }
  const home = resolve(env.HOME ?? env.USERPROFILE ?? homedir());
  const parent = join(home, ".ipab"),
    identity = join(parent, "identity");
  let account: string | undefined;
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
      account = (await accountIdentity(env, false, true)).publicKey;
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
  let pivotSwarms: { url: string; name: string }[] | undefined;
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
      if (checks[0]?.status === "ok")
        pivotSwarms = registry.map((row) => ({
          url: row.cid as string,
          name: (row.alias ?? row.cid) as string,
        }));
    }
    if (checks[0]?.status === "ok")
      await inspectRegistryResources(stateDir, account);
    if (registry) {
      checks.push(
        check(
          "swarm-registry",
          urls.size ? "ok" : "missing",
          urls.size
            ? "Local Swarm registry is consistent."
            : "No Swarms are registered (optional).",
          false,
          urls.size
            ? ""
            : "Use ipab swarm create or ipab swarm request to prepare sharing.",
        ),
      );
    } else
      checks.push(
        check(
          "swarm-registry",
          checks[0]?.status === "missing" || checks[0]?.status === "ok"
            ? "missing"
            : "not-checked",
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
  if (pivotSwarms)
    checks.push(...(await inspectPivotMembers(pivotSwarms, options)));
  if (!release)
    checks.push(
      check(
        "kubo-update",
        "not-checked",
        `Compatible Kubo updates (${KUBO_RANGE}) were not checked.`,
        false,
        "Retry when official release metadata is available.",
      ),
    );
  else if (
    installed &&
    compareKuboVersions(release.version, installed.version) > 0
  ) {
    try {
      if (installed.provenance === false && !verification)
        checks.push(
          check(
            "kubo-update",
            "blocked",
            "A compatible Kubo update exists, but the existing installation's official provenance is unverified.",
            false,
            "Restore a vetted official archive cache before authorizing an upgrade; the existing installation was retained.",
          ),
        );
      else if (cacheInvalid)
        checks.push(
          check(
            "kubo-update",
            "blocked",
            "The target official Kubo archive cache is invalid or unprotected; upgrade is blocked.",
            false,
            "Inspect the cache manually; it was not deleted or redownloaded.",
          ),
        );
      else if (await runningManagedNodes(stateDir))
        checks.push(
          check(
            "kubo-update",
            "blocked",
            `Kubo ${installed.version} → ${release.version} is blocked by running or uncertain managed nodes.`,
            false,
            "Stop your managed nodes explicitly before upgrading; doctor never stops or contacts daemons.",
          ),
        );
      else
        checks.push(
          check(
            "kubo-update",
            "update-available",
            `Managed Kubo ${installed.version}; latest compatible stable ${release.version} (${KUBO_RANGE})${installed.provenance === false ? "; upgrade depends on successful same-version archive verification" : ""}.`,
            true,
            "Run ipab doctor --fix to authorize the upgrade.",
          ),
        );
    } catch {
      checks.push(
        check(
          "kubo-update",
          "blocked",
          "Managed node state cannot be verified for a safe upgrade.",
          false,
          "Inspect local managed node records; no daemon was contacted.",
        ),
      );
    }
  } else if (installed?.provenance === false)
    checks.push(
      check(
        "kubo-update",
        "not-checked",
        `Latest verified compatible stable Kubo is ${release.version} (${KUBO_RANGE}); installed receipt version ${installed.version} has unverified provenance, so its update state is unconfirmed.`,
        false,
        "Restore vetted archive provenance before confirming the installed version or authorizing an upgrade.",
      ),
    );
  else
    checks.push(
      check(
        "kubo-update",
        "ok",
        `Latest verified compatible stable Kubo is ${release.version} (${KUBO_RANGE}); installed ${installed?.version ?? "none"}.`,
      ),
    );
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
  report.ready = ready(report);
  options.signal?.throwIfAborted();
  return {
    report,
    ...(release ? { release } : {}),
    ...(verification ? { verification } : {}),
  };
}
export async function doctorDevice(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  options: DoctorOptions,
): Promise<DoctorReport> {
  options.signal?.throwIfAborted();
  const initial = await inspect(stateDir, env, options);
  let report = initial.report;
  const release = initial.release;
  const verification = initial.verification;
  if (!options.fix) return report;
  const state = report.checks.find((item) => item.id === "state")!;
  const kubo = report.checks.find((item) => item.id === "kubo")!;
  const unverifiedInstall = kubo.repairable && !verification && !release;
  if (unverifiedInstall) {
    options.diagnostic?.(
      "Kubo repair is blocked: no verified latest compatible target. Retry doctor when official metadata is available.",
    );
    kubo.status = "blocked";
    kubo.repairable = false;
    kubo.message =
      "Managed Kubo repair is blocked because the latest compatible official target is unverified.";
    kubo.guidance =
      "Retry when official release metadata is available; no installation was attempted.";
  }
  const blockedRepairs: DoctorReport["repairs"] = [];
  const update = report.checks.find((item) => item.id === "kubo-update")!;
  if (update.status === "blocked") {
    blockedRepairs.push({
      id: "kubo-update",
      action: `Upgrade managed Kubo blocked: ${update.message}`,
      status: "skipped",
    });
    options.diagnostic?.(`Repair blocked: ${update.message}`);
  }
  const identity = report.checks.find((item) => item.id === "identity")!;
  const blockedIdentity =
    identity.status === "missing" &&
    kubo.status === "not-checked" &&
    !verification;
  if (blockedIdentity) {
    identity.status = "blocked";
    identity.repairable = false;
    identity.message =
      "Missing HOME identity repair is blocked by unverified managed Kubo provenance.";
    identity.guidance =
      "Restore verified Kubo provenance before creating the dependent identity; no identity was created.";
    blockedRepairs.push({
      id: "identity",
      action: identity.message,
      status: "skipped",
    });
    options.diagnostic?.(`Repair blocked: ${identity.message}`);
  }
  const actions = report.checks
    .filter((item) => item.repairable)
    .filter(
      (item) =>
        (item.id === "state" || state.status === "ok" || state.repairable) &&
        (item.id !== "kubo" || verification || release) &&
        (item.id !== "identity" ||
          kubo.status === "ok" ||
          (kubo.repairable && (verification || release))),
    )
    .map((item) => ({
      id: item.id,
      action:
        item.id === "kubo-update"
          ? `Upgrade managed Kubo to ${release!.version}`
          : item.id === "kubo"
            ? kubo.status === "not-checked" && verification
              ? `Download/cache the official Kubo ${verification.version} archive to verify the existing executable (no reinstall or node stopping)`
              : `${kubo.status === "blocked" ? "Recover journaled installation using verified managed Kubo" : "Install verified managed Kubo"} ${release!.version}`
            : item.id === "identity"
              ? "Create missing protected HOME account identity"
              : item.id === "ipab-skill"
                ? `Install/update bundled IPAB Skill: ${item.message}`
                : "Create missing protected local state",
    }));
  if (!actions.length) {
    report.repairs = blockedRepairs;
    if (unverifiedInstall || blockedRepairs.length) report.ready = false;
    return report;
  }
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
    report.repairs = [
      ...blockedRepairs,
      ...actions.map((item) => ({ ...item, status: "skipped" as const })),
    ];
    report.ready = false;
    return report;
  }
  const repairs: DoctorReport["repairs"] = [];
  let installationFailed = false;
  for (const action of actions) {
    options.signal?.throwIfAborted();
    if (
      (action.id === "identity" || action.id === "kubo-update") &&
      installationFailed
    ) {
      repairs.push({ ...action, status: "skipped" });
      continue;
    }
    try {
      // Inspect again immediately before each action; concurrent actors may
      // have filled a missing resource or made its path unsafe.
      const current = await inspect(
        stateDir,
        env,
        {
          ...options,
          ...(release ? { release } : {}),
        },
        verification,
      );
      const item = current.report.checks.find((item) => item.id === action.id)!;
      if (item.status === "ok") {
        repairs.push({ ...action, status: "skipped" });
        continue;
      }
      if (!item.repairable) throw new Error("Repair is no longer safe.");
      if (
        action.id !== "state" &&
        current.report.checks.find((item) => item.id === "state")?.status !==
          "ok"
      )
        throw new Error("State dependency is invalid.");
      if (action.id === "state") prepareStateStorage(stateDir, env);
      else if (action.id === "identity") {
        if (
          current.report.checks.find((item) => item.id === "kubo")?.status !==
          "ok"
        )
          throw new Error("Kubo dependency is unavailable.");
        await accountIdentity(env, true, true);
      } else if (action.id === "ipab-skill") {
        await installBundledSkills(
          env,
          (text) => options.diagnostic?.(text),
          options.skillsPort,
        );
      } else if (action.id === "kubo" && verification)
        await verifyExistingKuboArchive(stateDir, verification, {
          ...options,
          ...(release ? { release } : {}),
        });
      else
        await kuboBinary(stateDir, {
          ...options,
          ...(release ? { release } : {}),
          upgrade: action.id === "kubo-update",
        });
      repairs.push({ ...action, status: "completed" });
    } catch (cause) {
      options.signal?.throwIfAborted();
      options.diagnostic?.(
        `Repair failed: ${action.action}. ${message(cause)} Existing resources were not replaced; inspect the protected installation/cache and retry.`,
      );
      repairs.push({ ...action, status: "failed" });
      if (action.id === "kubo" || action.id === "kubo-update")
        installationFailed = true;
    }
  }
  ({ report } = await inspect(
    stateDir,
    env,
    {
      ...options,
      ...(release ? { release } : {}),
    },
    verification,
  ));
  report.repairs = [...blockedRepairs, ...repairs];
  if (unverifiedInstall) {
    const item = report.checks.find((item) => item.id === "kubo")!;
    item.status = kubo.status;
    item.repairable = false;
    item.message = kubo.message;
    item.guidance = kubo.guidance;
  }
  if (blockedIdentity) {
    const item = report.checks.find((item) => item.id === "identity")!;
    if (item.status === "missing") Object.assign(item, identity);
  }
  report.ready =
    ready(report) &&
    !unverifiedInstall &&
    blockedRepairs.length === 0 &&
    !report.checks.some(
      (item) => item.id === "kubo-update" && item.status === "blocked",
    );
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
      ? "Local operations are ready. Optional Swarm readiness is shown above."
      : "Not ready; resolve the reported issues.",
  ].join("\n");
}

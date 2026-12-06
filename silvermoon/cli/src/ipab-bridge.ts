import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { IpfsStore, type StoreConfiguration } from "@ipab/ipfs-store";
import { readContentConfiguration } from "@ipab/ipfs-store/node";
import { CID } from "multiformats/cid";
import {
  BUILTIN_EVENT_SCHEMA_OWNER,
  BUILTIN_KEYS,
  builtinCarPath,
  builtinEventSchemaPath,
  type BuiltinAsset,
  type BuiltinEventSchemaAsset,
  type BuiltinKey,
  type BuiltinManifest,
} from "./builtins.js";

const RAW_CODEC = 0x55;

export interface IpabExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface IpabRunner {
  run(
    args: readonly string[],
    options?: {
      readonly stdin?: string;
      readonly stateDir?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly cwd?: string;
    },
  ): Promise<IpabExecResult>;
}

export function defaultIpabStateDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.IPAB_STATE_DIR;
  if (fromEnv?.trim()) return resolve(fromEnv);
  return resolve(
    process.platform === "win32"
      ? join(env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ipab")
      : join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "ipab"),
  );
}

export function resolveBundledIpabMain(): string {
  const require = createRequire(import.meta.url);
  return join(
    dirname(require.resolve("@ipab/cli/package.json")),
    "dist",
    "main.js",
  );
}

export function createProcessIpabRunner(
  ipabMain: string = resolveBundledIpabMain(),
): IpabRunner {
  return {
    run(args, options = {}) {
      return new Promise<IpabExecResult>((resolvePromise, rejectPromise) => {
        const finalArgs = [
          ipabMain,
          ...(options.stateDir ? ["--state-dir", options.stateDir] : []),
          ...args,
        ];
        const child = spawn(process.execPath, finalArgs, {
          cwd: options.cwd,
          env: options.env ?? process.env,
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.once("error", rejectPromise);
        child.once("close", (code) => {
          resolvePromise({ code: code ?? 1, stdout, stderr });
        });
        if (options.stdin !== undefined) child.stdin.end(options.stdin);
        else child.stdin.end();
      });
    },
  };
}

export interface BuiltinConflict {
  readonly key: string;
  readonly localName: string;
  readonly existingCid: string;
  readonly expectedCid: string;
}

export interface EnsureBuiltinsOutcome {
  readonly injected: readonly BuiltinKey[];
  readonly updated: readonly BuiltinKey[];
  readonly unchanged: readonly BuiltinKey[];
  readonly eventSchemas: {
    readonly injected: readonly string[];
    readonly updated: readonly string[];
    readonly unchanged: readonly string[];
  };
  readonly skippedConflicts: readonly BuiltinConflict[];
}

function failureDetail(res: IpabExecResult): string {
  return res.stderr || res.stdout || `exit code ${res.code}`;
}

interface InjectionState {
  readonly injected: Partial<Record<BuiltinKey, string>>;
  readonly eventSchemas?: Record<string, string>;
}

async function readInjectionState(statePath: string): Promise<InjectionState> {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<InjectionState>;
    const eventSchemas: Record<string, string> = {};
    if (
      parsed.eventSchemas &&
      typeof parsed.eventSchemas === "object" &&
      !Array.isArray(parsed.eventSchemas)
    ) {
      for (const [k, v] of Object.entries(parsed.eventSchemas)) {
        if (typeof v === "string") eventSchemas[k] = v;
      }
    }
    return {
      injected:
        parsed.injected && typeof parsed.injected === "object"
          ? parsed.injected
          : {},
      eventSchemas,
    };
  } catch {
    return { injected: {}, eventSchemas: {} };
  }
}

async function writeInjectionState(
  statePath: string,
  state: InjectionState,
): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

interface LocalEntry {
  readonly cid: string;
  readonly expectCid: string;
}

async function currentLocalEntry(
  runner: IpabRunner,
  localName: string,
  stateDir: string,
  knownDirect: readonly string[] = [],
): Promise<LocalEntry | undefined> {
  const expectCid = await currentLocalFsCid(runner, localName, stateDir);
  if (expectCid === undefined) return undefined;
  if (knownDirect.includes(expectCid)) return { cid: expectCid, expectCid };
  const destination = await mkdtemp(join(stateDir, "silvermoon-read-"));
  try {
    const res = await runner.run(
      [
        "--swarm",
        "local",
        "--json",
        "get",
        `ipab://local/${localName}`,
        "--output",
        destination,
      ],
      { stateDir },
    );
    if (res.code !== 0) return { cid: expectCid, expectCid };
    try {
      const parsed = JSON.parse(res.stdout) as { cid?: unknown };
      if (typeof parsed.cid !== "string") return { cid: expectCid, expectCid };
      return { cid: parsed.cid, expectCid };
    } catch {
      return { cid: expectCid, expectCid };
    }
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
}

async function currentLocalFsCid(
  runner: IpabRunner,
  localName: string,
  stateDir: string,
): Promise<string | undefined> {
  const res = await runner.run(
    ["--swarm", "local", "--json", "fs", "stat", localName],
    { stateDir },
  );
  if (res.code !== 0) return undefined;
  try {
    const parsed = JSON.parse(res.stdout) as { cid?: unknown };
    return typeof parsed.cid === "string" ? parsed.cid : undefined;
  } catch {
    return undefined;
  }
}

export async function ensureBuiltinEventSchemaBlocks(options: {
  readonly manifest: Pick<BuiltinManifest, "eventSchemas">;
  readonly schemaPathOf?: (asset: BuiltinEventSchemaAsset) => string;
  readonly storeConfig?: StoreConfiguration;
}): Promise<void> {
  const { manifest } = options;
  if (manifest.eventSchemas.length === 0) return;
  const schemaPathOf = options.schemaPathOf ?? builtinEventSchemaPath;
  const store = new IpfsStore(
    options.storeConfig ?? (await readContentConfiguration()),
  );
  try {
    const allCids: string[] = [];
    for (const entry of manifest.eventSchemas) {
      const cid = CID.parse(entry.cid);
      if (cid.code !== RAW_CODEC) {
        throw new Error(
          `Built-in event schema ${entry.version} CID ${entry.cid} must use raw codec 0x55.`,
        );
      }
      const bytes = await readFile(schemaPathOf(entry));
      await store.put(cid, bytes);
      allCids.push(cid.toString());
    }
    await store.retainDirect(BUILTIN_EVENT_SCHEMA_OWNER, allCids);
    await store.confirmDirectRetained(BUILTIN_EVENT_SCHEMA_OWNER, allCids);
  } finally {
    await store.close();
  }
}

export async function ensureBuiltins(options: {
  readonly manifest: BuiltinManifest;
  readonly runner: IpabRunner;
  readonly stateDir: string;
  readonly carPathOf?: (asset: BuiltinAsset) => string;
  readonly schemaPathOf?: (asset: BuiltinEventSchemaAsset) => string;
  readonly storeConfig?: StoreConfiguration;
  readonly ensureSchemaBlocks?: () => Promise<void>;
}): Promise<EnsureBuiltinsOutcome> {
  const { manifest, runner, stateDir } = options;
  const carPathOf = options.carPathOf ?? builtinCarPath;
  const statePath = join(stateDir, "silvermoon-injected.json");
  const prior = await readInjectionState(statePath);
  const nextInjected: Partial<Record<BuiltinKey, string>> = {
    ...prior.injected,
  };
  const nextEventSchemas: Record<string, string> = {
    ...(prior.eventSchemas ?? {}),
  };

  const injected: BuiltinKey[] = [];
  const updated: BuiltinKey[] = [];
  const unchanged: BuiltinKey[] = [];
  const eventSchemasInjected: string[] = [];
  const eventSchemasUpdated: string[] = [];
  const eventSchemasUnchanged: string[] = [];
  const skippedConflicts: BuiltinConflict[] = [];

  for (const key of BUILTIN_KEYS) {
    const asset = manifest[key];
    const ownedCid = prior.injected[key];
    const existing = await currentLocalEntry(
      runner,
      asset.localName,
      stateDir,
      [asset.cid, ...(ownedCid ? [ownedCid] : [])],
    );
    if (existing?.cid === asset.cid) {
      nextInjected[key] = asset.cid;
      unchanged.push(key);
      continue;
    }

    if (existing === undefined) {
      const pubRes = await runner.run(
        [
          "--swarm",
          "local",
          "--json",
          "fs",
          "set",
          asset.localName,
          "--source",
          carPathOf(asset),
        ],
        { stateDir },
      );
      if (pubRes.code !== 0) {
        throw new Error(
          `Failed to bind built-in ${key} to ipab://local/${asset.localName}: ${failureDetail(pubRes)}`,
        );
      }
      nextInjected[key] = asset.cid;
      injected.push(key);
      continue;
    }

    const lastOwned = prior.injected[key];
    if (lastOwned && existing.cid === lastOwned) {
      const pubRes = await runner.run(
        [
          "--swarm",
          "local",
          "--json",
          "fs",
          "set",
          asset.localName,
          "--source",
          carPathOf(asset),
          "--expect",
          existing.expectCid,
        ],
        { stateDir },
      );
      if (pubRes.code !== 0) {
        throw new Error(
          `Failed to update built-in ${key} at ipab://local/${asset.localName}: ${failureDetail(pubRes)}`,
        );
      }
      nextInjected[key] = asset.cid;
      updated.push(key);
    } else {
      // Fixed-CID execution remains available without overwriting a user's Name.
      const importRes = await runner.run(
        ["bundle", "import", carPathOf(asset)],
        { stateDir },
      );
      if (importRes.code !== 0)
        throw new Error(
          `Failed to import built-in ${key} (${asset.file}): ${failureDetail(importRes)}`,
        );
      skippedConflicts.push({
        key,
        localName: asset.localName,
        existingCid: existing.cid,
        expectedCid: asset.cid,
      });
    }
  }

  if (manifest.eventSchemas.length > 0) {
    const ensureSchemas =
      options.ensureSchemaBlocks ??
      (() =>
        ensureBuiltinEventSchemaBlocks({
          manifest,
          ...(options.schemaPathOf
            ? { schemaPathOf: options.schemaPathOf }
            : {}),
          ...(options.storeConfig ? { storeConfig: options.storeConfig } : {}),
        }));
    await ensureSchemas();

    const latestSchema =
      manifest.eventSchemas[manifest.eventSchemas.length - 1]!;
    const schemaBindings: readonly { localName: string; cid: string }[] = [
      ...manifest.eventSchemas.map((entry) => ({
        localName: entry.localName,
        cid: entry.cid,
      })),
      {
        localName: manifest.currentEventSchemaLocalName,
        cid: latestSchema.cid,
      },
    ];

    for (const binding of schemaBindings) {
      const existingCid = await currentLocalFsCid(
        runner,
        binding.localName,
        stateDir,
      );
      if (existingCid === binding.cid) {
        nextEventSchemas[binding.localName] = binding.cid;
        eventSchemasUnchanged.push(binding.localName);
        continue;
      }

      if (existingCid === undefined) {
        const setRes = await runner.run(
          ["--swarm", "local", "fs", "set", binding.localName, binding.cid],
          { stateDir },
        );
        if (setRes.code !== 0) {
          throw new Error(
            `Failed to bind built-in event schema at ipab://local/${binding.localName}: ${failureDetail(setRes)}`,
          );
        }
        nextEventSchemas[binding.localName] = binding.cid;
        eventSchemasInjected.push(binding.localName);
        continue;
      }

      const priorOwnedCid = prior.eventSchemas?.[binding.localName];
      if (priorOwnedCid && existingCid === priorOwnedCid) {
        const setRes = await runner.run(
          [
            "--swarm",
            "local",
            "fs",
            "set",
            binding.localName,
            binding.cid,
            "--expect",
            existingCid,
          ],
          { stateDir },
        );
        if (setRes.code !== 0) {
          throw new Error(
            `Failed to update built-in event schema at ipab://local/${binding.localName}: ${failureDetail(setRes)}`,
          );
        }
        nextEventSchemas[binding.localName] = binding.cid;
        eventSchemasUpdated.push(binding.localName);
      } else {
        skippedConflicts.push({
          key: binding.localName,
          localName: binding.localName,
          existingCid,
          expectedCid: binding.cid,
        });
      }
    }
  }

  await writeInjectionState(statePath, {
    injected: nextInjected,
    ...(Object.keys(nextEventSchemas).length > 0
      ? { eventSchemas: nextEventSchemas }
      : {}),
  });
  return {
    injected,
    updated,
    unchanged,
    eventSchemas: {
      injected: eventSchemasInjected,
      updated: eventSchemasUpdated,
      unchanged: eventSchemasUnchanged,
    },
    skippedConflicts,
  };
}

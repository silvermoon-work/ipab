import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  BUILTIN_KEYS,
  builtinCarPath,
  type BuiltinAsset,
  type BuiltinKey,
  type BuiltinManifest,
} from "./builtins.js";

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

export interface EnsureBuiltinsOutcome {
  readonly injected: readonly BuiltinKey[];
  readonly updated: readonly BuiltinKey[];
  readonly unchanged: readonly BuiltinKey[];
  readonly skippedConflicts: readonly {
    readonly key: BuiltinKey;
    readonly localName: string;
    readonly existingCid: string;
    readonly expectedCid: string;
  }[];
}

function failureDetail(res: IpabExecResult): string {
  return res.stderr || res.stdout || `exit code ${res.code}`;
}

interface InjectionState {
  readonly injected: Partial<Record<BuiltinKey, string>>;
}

async function readInjectionState(statePath: string): Promise<InjectionState> {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<InjectionState>;
    return {
      injected:
        parsed.injected && typeof parsed.injected === "object"
          ? parsed.injected
          : {},
    };
  } catch {
    return { injected: {} };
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
): Promise<LocalEntry | undefined> {
  const res = await runner.run(
    ["--swarm", "local", "--json", "get", `ipab://local/${localName}`],
    { stateDir },
  );
  if (res.code !== 0) return undefined;
  try {
    const parsed = JSON.parse(res.stdout) as {
      cid?: unknown;
      targetCid?: unknown;
    };
    if (typeof parsed.cid !== "string") return undefined;
    const expectCid =
      typeof parsed.targetCid === "string" ? parsed.targetCid : parsed.cid;
    return { cid: parsed.cid, expectCid };
  } catch {
    return undefined;
  }
}

export async function ensureBuiltins(options: {
  readonly manifest: BuiltinManifest;
  readonly runner: IpabRunner;
  readonly stateDir: string;
  readonly carPathOf?: (asset: BuiltinAsset) => string;
}): Promise<EnsureBuiltinsOutcome> {
  const { manifest, runner, stateDir } = options;
  const carPathOf = options.carPathOf ?? builtinCarPath;
  const statePath = join(stateDir, "silvermoon-injected.json");
  const prior = await readInjectionState(statePath);
  const nextInjected: Partial<Record<BuiltinKey, string>> = {
    ...prior.injected,
  };

  const injected: BuiltinKey[] = [];
  const updated: BuiltinKey[] = [];
  const unchanged: BuiltinKey[] = [];
  const skippedConflicts: {
    key: BuiltinKey;
    localName: string;
    existingCid: string;
    expectedCid: string;
  }[] = [];

  for (const key of BUILTIN_KEYS) {
    const asset = manifest[key];
    const existing = await currentLocalEntry(runner, asset.localName, stateDir);
    if (existing?.cid === asset.cid) {
      nextInjected[key] = asset.cid;
      unchanged.push(key);
      continue;
    }

    // Always import the built-in CAR into the local Store so execution can
    // anchor directly to asset.cid even if the mutable local Name was modified.
    const importRes = await runner.run(["bundle", "import", carPathOf(asset)], {
      stateDir,
    });
    if (importRes.code !== 0) {
      throw new Error(
        `Failed to import built-in ${key} (${asset.file}): ${failureDetail(importRes)}`,
      );
    }

    if (existing === undefined) {
      const pubRes = await runner.run(
        ["--swarm", "local", "publish", asset.localName, asset.cid],
        { stateDir },
      );
      if (pubRes.code !== 0) {
        throw new Error(
          `Failed to publish built-in ${key} to ipab://local/${asset.localName}: ${failureDetail(pubRes)}`,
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
          "publish",
          asset.localName,
          asset.cid,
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
      skippedConflicts.push({
        key,
        localName: asset.localName,
        existingCid: existing.cid,
        expectedCid: asset.cid,
      });
    }
  }

  await writeInjectionState(statePath, { injected: nextInjected });
  return { injected, updated, unchanged, skippedConflicts };
}

import { accessSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  DEFAULT_PHASE_BUDGETS,
  executeScenarioLifecycle,
  type PhaseBudgets,
} from "./harness/diagnostics.mjs";
import {
  CLI_BIN_PATH,
  createScenarioEnvironment,
  type ScenarioEnvironment,
} from "./harness/env-isolation.mjs";
import {
  createProcessOwnership,
  type ProcessOwnership,
} from "./harness/process-ownership.mjs";

const SCENARIOS_ROOT = path.dirname(fileURLToPath(import.meta.url));

interface ScenarioManifest {
  readonly id: string;
  readonly suites: readonly string[];
  readonly mode: "dual" | "e2e-only";
  readonly evalSeries?: string;
  readonly platforms?: readonly string[];
  readonly budgets?: PhaseBudgets;
}

interface DiscoveredScenario {
  readonly dir: string;
  readonly manifest: ScenarioManifest;
}

interface ScenarioContext extends ScenarioEnvironment {
  readonly scenarioDir: string;
  readonly ownership: ProcessOwnership;
  readonly state: Record<string, unknown>;
  readonly signal?: AbortSignal;
}

interface RunModule {
  run: (ctx: ScenarioContext) => Promise<void>;
}

interface ObserveModule {
  observe: (ctx: ScenarioContext) => Promise<unknown>;
}

interface InvariantsModule {
  invariants: (
    observation: unknown,
    ctx: ScenarioContext,
  ) => Promise<void> | void;
}

function discoverScenarios(): DiscoveredScenario[] {
  const entries = readdirSync(SCENARIOS_ROOT, { withFileTypes: true });
  const discovered: DiscoveredScenario[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === "harness" || entry.name.startsWith(".")) continue;

    const dir = path.join(SCENARIOS_ROOT, entry.name);
    const yamlPath = path.join(dir, "scenario.yaml");
    try {
      accessSync(yamlPath);
    } catch {
      continue;
    }

    const raw = readFileSync(yamlPath, "utf8");
    const parsed = parseYaml(raw) as Partial<ScenarioManifest> | null;
    if (!parsed || typeof parsed.id !== "string" || parsed.id.length === 0) {
      throw new Error(`Invalid scenario.yaml at ${yamlPath}: missing "id".`);
    }
    if (!Array.isArray(parsed.suites) || parsed.suites.length === 0) {
      throw new Error(
        `Invalid scenario.yaml at ${yamlPath}: "suites" must be a non-empty array.`,
      );
    }
    if (parsed.mode !== "dual" && parsed.mode !== "e2e-only") {
      throw new Error(
        `Invalid scenario.yaml at ${yamlPath}: "mode" must be "dual" or "e2e-only".`,
      );
    }

    const manifest: ScenarioManifest = {
      id: parsed.id,
      suites: parsed.suites,
      mode: parsed.mode,
      ...(parsed.evalSeries !== undefined
        ? { evalSeries: parsed.evalSeries }
        : {}),
      ...(parsed.platforms !== undefined
        ? { platforms: parsed.platforms }
        : {}),
      ...(parsed.budgets !== undefined ? { budgets: parsed.budgets } : {}),
    };

    discovered.push({ dir, manifest });
  }

  discovered.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  return discovered;
}

function selectScenarios(all: DiscoveredScenario[]): DiscoveredScenario[] {
  const requestedSuite = process.env.IPAB_SCENARIO_SUITE?.trim() ?? "";
  const requestedId = process.env.IPAB_SCENARIO_ID?.trim() ?? "";

  let selected = all;

  if (requestedId.length > 0) {
    selected = selected.filter((s) => s.manifest.id === requestedId);
    if (selected.length === 0) {
      const available = all.map((s) => s.manifest.id).join(", ") || "(none)";
      throw new Error(
        `Unknown IPAB_SCENARIO_ID "${requestedId}". Available scenarios: ${available}`,
      );
    }
  }

  if (requestedSuite.length > 0) {
    selected = selected.filter((s) =>
      s.manifest.suites.includes(requestedSuite),
    );
    if (selected.length === 0) {
      const availableSuites = [
        ...new Set(all.flatMap((s) => s.manifest.suites)),
      ].sort();
      throw new Error(
        `Scenario suite "${requestedSuite}" matched 0 scenarios (empty suite is a hard error). Available suites: ${availableSuites.join(", ") || "(none)"}`,
      );
    }
  }

  if (selected.length === 0) {
    throw new Error(
      "No scenarios discovered under scenarios/*/scenario.yaml (empty run is a hard error).",
    );
  }

  const platformFiltered = selected.filter(
    (s) =>
      !s.manifest.platforms || s.manifest.platforms.includes(process.platform),
  );
  if (platformFiltered.length === 0) {
    throw new Error(
      `No selected scenarios support current platform "${process.platform}".`,
    );
  }

  return platformFiltered;
}

function assertCliBuilt(): void {
  try {
    accessSync(CLI_BIN_PATH);
  } catch {
    throw new Error(
      `Built CLI binary not found at ${CLI_BIN_PATH}. Run "pnpm build" before running scenarios.`,
    );
  }
}

assertCliBuilt();
const allScenarios = discoverScenarios();
const selectedScenarios = selectScenarios(allScenarios);

describe("IPAB Black-box Scenarios", () => {
  for (const scenario of selectedScenarios) {
    const budgets: PhaseBudgets = {
      prepare:
        scenario.manifest.budgets?.prepare ?? DEFAULT_PHASE_BUDGETS.prepare,
      run: scenario.manifest.budgets?.run ?? DEFAULT_PHASE_BUDGETS.run,
      verify: scenario.manifest.budgets?.verify ?? DEFAULT_PHASE_BUDGETS.verify,
      cleanup:
        scenario.manifest.budgets?.cleanup ?? DEFAULT_PHASE_BUDGETS.cleanup,
    };
    const totalTimeoutMs =
      (budgets.prepare ?? DEFAULT_PHASE_BUDGETS.prepare) +
      (budgets.run ?? DEFAULT_PHASE_BUDGETS.run) +
      (budgets.verify ?? DEFAULT_PHASE_BUDGETS.verify) +
      (budgets.cleanup ?? DEFAULT_PHASE_BUDGETS.cleanup) +
      10_000;

    it(scenario.manifest.id, { timeout: totalTimeoutMs }, async () => {
      let createdRootDir: string | null = null;
      let ownershipRef: ProcessOwnership | null = null;

      await executeScenarioLifecycle<ScenarioContext, unknown>({
        scenarioId: scenario.manifest.id,
        budgets,
        prepare: async ({ signal }) => {
          const fixturesDir = path.join(scenario.dir, "fixtures");
          const envObj = await createScenarioEnvironment({
            scenarioId: scenario.manifest.id,
            fixturesDir,
            signal,
            onRootCreated: (rootDir) => {
              createdRootDir = rootDir;
            },
            trackChild: (child, label) => {
              ownershipRef?.trackChild(child, label);
            },
          });
          const ownership = createProcessOwnership({
            stateDir: envObj.stateDir,
            rootDir: envObj.rootDir,
            env: envObj.env,
            cliBinPath: envObj.cliBinPath,
          });
          ownershipRef = ownership;

          return {
            ...envObj,
            scenarioDir: scenario.dir,
            ownership,
            state: {},
            signal,
          };
        },
        run: async (ctx, { signal, recorder }) => {
          const mod = (await import(
            pathToFileURL(path.join(scenario.dir, "run.mjs")).href
          )) as RunModule;
          const wrappedCtx: ScenarioContext = {
            ...ctx,
            signal,
            execIpab: async (args, opts) => {
              const combinedSignal = opts?.signal
                ? AbortSignal.any([signal, opts.signal])
                : signal;
              recorder.setLastAction(`ipab ${args.join(" ")}`);
              const res = await ctx.execIpab(args, {
                ...opts,
                signal: combinedSignal,
              });
              recorder.recordCommandOutput(res);
              return res;
            },
          };
          await mod.run(wrappedCtx);
        },
        observe: async (ctx, { signal, recorder }) => {
          const mod = (await import(
            pathToFileURL(path.join(scenario.dir, "observe.mjs")).href
          )) as ObserveModule;
          const wrappedCtx: ScenarioContext = {
            ...ctx,
            signal,
            execIpab: async (args, opts) => {
              const combinedSignal = opts?.signal
                ? AbortSignal.any([signal, opts.signal])
                : signal;
              recorder.setLastAction(`observe: ipab ${args.join(" ")}`);
              const res = await ctx.execIpab(args, {
                ...opts,
                signal: combinedSignal,
              });
              recorder.recordCommandOutput(res);
              return res;
            },
          };
          return mod.observe(wrappedCtx);
        },
        invariants: async (observation, ctx, { signal }) => {
          const mod = (await import(
            pathToFileURL(path.join(scenario.dir, "invariants.mjs")).href
          )) as InvariantsModule;
          await mod.invariants(observation, { ...ctx, signal });
        },
        cleanup: async (ctx) => {
          const cleanupTimeoutMs =
            budgets.cleanup ?? DEFAULT_PHASE_BUDGETS.cleanup;
          const owner = ctx?.ownership ?? ownershipRef;
          if (owner) {
            return owner.cleanup({ timeoutMs: cleanupTimeoutMs });
          }
          if (createdRootDir) {
            const fallbackOwnership = createProcessOwnership({
              rootDir: createdRootDir,
            });
            return fallbackOwnership.cleanup({ timeoutMs: cleanupTimeoutMs });
          }
          return null;
        },
      });
    });
  }
});

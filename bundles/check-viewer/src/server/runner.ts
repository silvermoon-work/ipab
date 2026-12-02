import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  canonicalJson,
  encodeSchema,
  inspectSchema,
  safePath,
  validateSchemaValue,
} from "@ipab/bundle/data";
import type {
  CheckBundleSpec,
  CheckpointDefinition,
  CheckpointHandler,
  CheckpointHandlerContext,
  CheckpointProblem,
} from "@ipab/check-spec/bundle";
import type {
  CheckExecutionOutcome,
  CheckResultBundleData,
  CheckStepRecord,
} from "../shared/types.js";
import { resultDefinition } from "./result-definition.js";
import {
  bytesStream,
  loadCheckBundle,
  readStreamBytes,
  type CheckAppHostContext,
  type CheckBundleSource,
  type LoadedCheckBundle,
} from "./source.js";

const MAX_IMPL_FILE_BYTES = 8 * 1024 * 1024;
const MAX_IMPL_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;

// App CAR packaging treats dynamic `import(expr)` as a bundle error; invoke Node's
// native ESM loader indirectly with a verified file:// URL from pathToFileURL.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const dynamicImport = new Function(
  "specifier",
  "return import(specifier);",
) as (specifier: string) => Promise<unknown>;

async function loadEsmModule(url: string): Promise<unknown> {
  try {
    return await dynamicImport(url);
  } catch (error) {
    if (
      error instanceof TypeError &&
      error.message.includes("dynamic import callback")
    ) {
      const vm = await import("node:vm");
      const loader = vm.runInThisContext("(specifier) => import(specifier)", {
        importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
      }) as (specifier: string) => Promise<unknown>;
      return await loader(url);
    }
    throw error;
  }
}

function validationBudget() {
  let remaining = 100_000;
  return {
    depth: 64,
    charge() {
      if (--remaining < 0)
        throw new Error("Check validation exceeds its work budget.");
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const own = Reflect.ownKeys(value);
  return (
    own.length === keys.length && keys.every((key) => Object.hasOwn(value, key))
  );
}

function allowedKeys(value: object, keys: readonly string[]): boolean {
  const allowed = new Set<string | symbol>(keys);
  return Reflect.ownKeys(value).every((key) => allowed.has(key));
}

export function validateCheckInput(
  spec: CheckBundleSpec,
  input: unknown,
): Record<string, unknown> {
  const definitions = inspectSchema(spec.parameter.schema);
  try {
    validateSchemaValue(definitions, input, validationBudget());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid Check input: ${detail}`, { cause: error });
  }
  return input as Record<string, unknown>;
}

export function assertRunnableSpec(spec: CheckBundleSpec): {
  readonly entry: string;
  readonly handlers: ReadonlyMap<string, string>;
} {
  const entry = spec.implementation?.entry;
  if (!entry)
    throw new Error(
      "Check has no executable implementation (missing implementation.entry).",
    );
  safePath(entry);
  if (!entry.endsWith(".mjs"))
    throw new Error(
      `Check implementation.entry must be a relative .mjs path: ${entry}`,
    );
  const missing: string[] = [];
  const handlers = new Map<string, string>();
  for (const checkpoint of spec.checkpoints) {
    if (!checkpoint.handler || !checkpoint.handler.trim()) {
      missing.push(checkpoint.id);
    } else {
      handlers.set(checkpoint.id, checkpoint.handler);
    }
  }
  if (missing.length > 0)
    throw new Error(
      `Check cannot run because checkpoint(s) do not declare a handler: ${missing.join(", ")}`,
    );
  return { entry, handlers };
}

function validateOutcome(
  outcome: unknown,
  step: CheckpointDefinition,
):
  | { readonly pass: true; readonly output: unknown }
  | {
      readonly pass: false;
      readonly problems: readonly [CheckpointProblem, ...CheckpointProblem[]];
    } {
  if (!isPlainObject(outcome) || typeof outcome.pass !== "boolean")
    throw new Error(
      `Checkpoint "${step.id}" returned an invalid outcome (expected { pass: boolean }).`,
    );
  if (outcome.pass) {
    if (!allowedKeys(outcome, ["pass", "output"]))
      throw new Error(
        `Checkpoint "${step.id}" passed outcome contains unexpected properties.`,
      );
    return { pass: true, output: outcome.output };
  }
  if (
    !exactKeys(outcome, ["pass", "problems"]) ||
    !Array.isArray(outcome.problems) ||
    outcome.problems.length === 0
  )
    throw new Error(
      `Checkpoint "${step.id}" failed outcome must contain a non-empty problems array.`,
    );
  const validCodes = new Set(step.rules.map((rule) => rule.code));
  const problems: CheckpointProblem[] = [];
  for (const item of outcome.problems) {
    const raw: unknown = item;
    if (
      !isPlainObject(raw) ||
      !exactKeys(raw, ["code", "context"]) ||
      typeof raw.code !== "string"
    )
      throw new Error(
        `Checkpoint "${step.id}" returned a malformed problem entry.`,
      );
    if (!validCodes.has(raw.code))
      throw new Error(
        `Checkpoint "${step.id}" reported undeclared rule code "${raw.code}".`,
      );
    try {
      canonicalJson(raw.context);
    } catch (cause) {
      throw new Error(
        `Checkpoint "${step.id}" problem "${raw.code}" has non-JSON or cyclic context.`,
        { cause },
      );
    }
    problems.push({ code: raw.code, context: raw.context });
  }
  return {
    pass: false,
    problems: problems as unknown as readonly [
      CheckpointProblem,
      ...CheckpointProblem[],
    ],
  };
}

function isModuleSupportFile(path: string): boolean {
  return (
    path.endsWith(".mjs") ||
    path.endsWith(".js") ||
    path.endsWith(".cjs") ||
    path.endsWith(".json")
  );
}

async function importImplementationModule(
  loaded: LoadedCheckBundle,
  entry: string,
  context: CheckAppHostContext | undefined,
  signal: AbortSignal,
): Promise<{
  readonly module: Record<string, unknown>;
  cleanup(): Promise<void>;
}> {
  signal.throwIfAborted();
  if (loaded.source.kind === "folder") {
    if (!loaded.snapshot)
      throw new Error("Missing folder snapshot for local Check execution.");
    const entryPath = await loaded.snapshot.resolveSafeFilePath(entry);
    const cacheBust = `${String(Date.now())}-${randomBytes(6).toString("hex")}`;
    const url = `${pathToFileURL(entryPath).href}?ipab=${cacheBust}`;
    const imported: unknown = await loadEsmModule(url);
    if (typeof imported !== "object" || imported === null)
      throw new Error(
        `Implementation module "${entry}" did not export an object.`,
      );
    return {
      module: imported as Record<string, unknown>,
      async cleanup() {},
    };
  }

  const tempDir = await mkdtemp(join(tmpdir(), "ipab-check-run-"));
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await rm(tempDir, { recursive: true, force: true });
  };
  try {
    const filesToCopy = new Set<string>([entry]);
    if (context?.inspectBundle) {
      const inspection = await context.inspectBundle(loaded.source.contentCid, {
        signal,
      });
      for (const file of inspection.files) {
        if (isModuleSupportFile(file)) {
          safePath(file);
          filesToCopy.add(file);
        }
      }
    }
    let totalBytes = 0;
    for (const filePath of filesToCopy) {
      signal.throwIfAborted();
      safePath(filePath);
      const bytes = await readStreamBytes(
        await loaded.readFile(filePath),
        signal,
        MAX_IMPL_FILE_BYTES,
      );
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_IMPL_TOTAL_BYTES)
        throw new Error(
          `Check implementation files exceed ${String(MAX_IMPL_TOTAL_BYTES)} bytes.`,
        );
      const dest = join(tempDir, ...filePath.split("/"));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, bytes, { flag: "wx" });
    }
    const entryFile = join(tempDir, ...entry.split("/"));
    const imported: unknown = await loadEsmModule(
      pathToFileURL(entryFile).href,
    );
    if (typeof imported !== "object" || imported === null)
      throw new Error(
        `Implementation module "${entry}" did not export an object.`,
      );
    return {
      module: imported as Record<string, unknown>,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function executeLoadedCheck(
  loaded: LoadedCheckBundle,
  rawInput: unknown,
  options: {
    readonly context?: CheckAppHostContext;
    readonly signal?: AbortSignal;
  } = {},
): Promise<CheckExecutionOutcome> {
  const signal = options.signal ?? new AbortController().signal;
  signal.throwIfAborted();

  const { entry, handlers: declaredHandlers } = assertRunnableSpec(loaded.spec);
  const input = validateCheckInput(loaded.spec, rawInput);

  const imported = await importImplementationModule(
    loaded,
    entry,
    options.context,
    signal,
  );
  try {
    const resolvedHandlers = new Map<string, CheckpointHandler>();
    const missingExports: string[] = [];
    for (const step of loaded.spec.checkpoints) {
      const handlerName = declaredHandlers.get(step.id)!;
      const candidate = Object.hasOwn(imported.module, handlerName)
        ? imported.module[handlerName]
        : undefined;
      if (typeof candidate !== "function") {
        missingExports.push(`${step.id} -> ${handlerName}`);
      } else {
        resolvedHandlers.set(step.id, candidate as CheckpointHandler);
      }
    }
    if (missingExports.length > 0)
      throw new Error(
        `Implementation module "${entry}" is missing exported handler function(s): ${missingExports.join(", ")}`,
      );

    const outputs = new Map<string, unknown>();
    const passedCheckpoints: string[] = [];
    const steps: CheckStepRecord[] = [];
    try {
      for (const step of loaded.spec.checkpoints) {
        signal.throwIfAborted();
        const handler = resolvedHandlers.get(step.id)!;
        const handlerContext: CheckpointHandlerContext = Object.freeze({
          signal,
          checkpoint: Object.freeze({ id: step.id }),
          outputOf<Output = unknown>(checkpointId: string): Output {
            signal.throwIfAborted();
            if (!outputs.has(checkpointId))
              throw new Error(
                `Checkpoint output "${checkpointId}" is not available at checkpoint "${step.id}".`,
              );
            return outputs.get(checkpointId) as Output;
          },
        });
        const rawOutcome: unknown = await handler(input, handlerContext);
        signal.throwIfAborted();
        const validated = validateOutcome(rawOutcome, step);
        if (!validated.pass) {
          steps.push({
            id: step.id,
            title: step.title,
            pass: false,
            problems: validated.problems,
          });
          return {
            pass: false,
            checkpoint: step.id,
            passedCheckpoints,
            problems: validated.problems,
            steps,
          };
        }
        outputs.set(step.id, validated.output);
        passedCheckpoints.push(step.id);
        steps.push({ id: step.id, title: step.title, pass: true });
      }
      const last = loaded.spec.checkpoints[loaded.spec.checkpoints.length - 1]!;
      return {
        pass: true,
        checkpoint: last.id,
        passedCheckpoints,
        steps,
      };
    } finally {
      outputs.clear();
    }
  } finally {
    await imported.cleanup();
  }
}

export async function executeCheckFromSource(
  source: CheckBundleSource,
  rawInput: unknown,
  options: {
    readonly context?: CheckAppHostContext;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{
  readonly spec: CheckBundleSpec;
  readonly outcome: CheckExecutionOutcome;
}> {
  const signal = options.signal ?? new AbortController().signal;
  const loaded = await loadCheckBundle(source, options.context, signal);
  const outcome = await executeLoadedCheck(loaded, rawInput, {
    ...(options.context ? { context: options.context } : {}),
    signal,
  });
  return { spec: loaded.spec, outcome };
}

export function toResultBundleData(
  outcome: CheckExecutionOutcome,
): CheckResultBundleData {
  if (outcome.pass) {
    return {
      check: "check",
      checkpoint: outcome.checkpoint,
      pass: true,
    };
  }
  return {
    check: "check",
    checkpoint: outcome.checkpoint,
    pass: false,
    problems: outcome.problems,
  };
}

export async function writeResultBundle(
  context: CheckAppHostContext,
  outcome: CheckExecutionOutcome,
  source: CheckBundleSource,
  signal: AbortSignal,
): Promise<CheckResultBundleData> {
  const result = toResultBundleData(outcome);
  if (!context.output) return result;
  const resultBytes = canonicalJson(result);
  if (resultBytes.byteLength > MAX_RESULT_BYTES)
    throw new Error("Check result exceeds the Bundle entry limit of 8 MiB.");
  const schema = await encodeSchema(resultDefinition);
  validateSchemaValue(schema, result, validationBudget());
  if (source.kind === "cid" && context.output.link) {
    await context.output.link("check", source.contentCid, { signal });
  }
  await context.output.writeFile(
    ".bundle.yaml",
    bytesStream(
      canonicalJson({
        title: "IPAB Check Result",
        entry: "result.json",
        type: ".bundle-type.yaml",
      }),
    ),
    { signal },
  );
  await context.output.writeFile(
    ".bundle-type.yaml",
    bytesStream(canonicalJson(resultDefinition)),
    { signal },
  );
  await context.output.writeFile("result.json", bytesStream(resultBytes), {
    signal,
  });
  signal.throwIfAborted();
  return result;
}

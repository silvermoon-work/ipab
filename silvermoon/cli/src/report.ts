import { parse as parseYaml } from "yaml";
import { inspectCidPath, type InspectResult } from "./inspect.js";

export interface CheckResultData {
  readonly check: string;
  readonly checkpoint: string;
  readonly pass: boolean;
  readonly problems?: readonly {
    readonly code: string;
    readonly context?: Record<string, unknown>;
  }[];
}

interface CheckSpecSummary {
  readonly name?: string;
  readonly checkpoints?: readonly {
    readonly id: string;
    readonly title?: string;
    readonly instructions?: string | { readonly path?: string };
    readonly rules?: readonly {
      readonly code: string;
      readonly description?: string;
    }[];
  }[];
}

export interface ProgressiveReport {
  readonly outputCid: string;
  readonly checkName: string;
  readonly checkpoint: string;
  readonly checkpointTitle?: string;
  readonly pass: boolean;
  readonly problems: readonly {
    readonly code: string;
    readonly ruleDescription?: string;
    readonly context?: Record<string, unknown>;
  }[];
  readonly inspectPaths: readonly string[];
}

const decoder = new TextDecoder("utf-8", { fatal: true });

export async function buildProgressiveReport(
  outputCid: string,
  options: {
    readonly stateDir: string;
    readonly reader?: (
      cid: string,
      path: string | undefined,
    ) => Promise<InspectResult>;
  },
): Promise<ProgressiveReport> {
  const read =
    options.reader ??
    ((cid: string, path: string | undefined) =>
      inspectCidPath(cid, path, { stateDir: options.stateDir }));

  const resultNode = await read(outputCid, "result.json");
  if (resultNode.kind !== "file") {
    throw new Error(`Expected result.json file in output bundle ${outputCid}.`);
  }
  const result = JSON.parse(
    decoder.decode(resultNode.bytes),
  ) as CheckResultData;

  let spec: CheckSpecSummary | undefined;
  try {
    const specNode = await read(outputCid, `${result.check}/check.yaml`);
    if (specNode.kind === "file") {
      spec = parseYaml(decoder.decode(specNode.bytes)) as CheckSpecSummary;
    }
  } catch {
    // Result bundle without linked check/ still produces a valid report.
  }

  const checkpointMeta = spec?.checkpoints?.find(
    (cp) => cp.id === result.checkpoint,
  );
  const ruleMap = new Map<string, string>();
  for (const rule of checkpointMeta?.rules ?? []) {
    if (rule.description) ruleMap.set(rule.code, rule.description);
  }

  const problems = (result.problems ?? []).map((problem) => {
    const ruleDescription = ruleMap.get(problem.code);
    return {
      code: problem.code,
      ...(ruleDescription ? { ruleDescription } : {}),
      ...(problem.context ? { context: problem.context } : {}),
    };
  });

  const inspectPaths: string[] = [];
  if (
    checkpointMeta?.instructions &&
    typeof checkpointMeta.instructions === "object" &&
    checkpointMeta.instructions.path
  ) {
    inspectPaths.push(`${result.check}/${checkpointMeta.instructions.path}`);
  }
  if (spec) {
    inspectPaths.push(`${result.check}/check.yaml`);
  }
  inspectPaths.push("result.json");

  return {
    outputCid,
    checkName: spec?.name ?? result.check,
    checkpoint: result.checkpoint,
    ...(checkpointMeta?.title ? { checkpointTitle: checkpointMeta.title } : {}),
    pass: result.pass,
    problems,
    inspectPaths,
  };
}

function formatPolicyLine(
  stage: string,
  context?: Record<string, unknown>,
): string | undefined {
  if (!context) return undefined;
  const modes = context.acceptanceModes;
  const sources = context.acceptanceSources;
  if (
    !modes ||
    typeof modes !== "object" ||
    Array.isArray(modes) ||
    !sources ||
    typeof sources !== "object" ||
    Array.isArray(sources)
  ) {
    return undefined;
  }
  const mode = (modes as Record<string, unknown>)[stage];
  const source = (sources as Record<string, unknown>)[stage];
  if (typeof mode !== "string" || typeof source !== "string") {
    return undefined;
  }
  return `  Policy: ${stage} = ${mode} (source: ${source})`;
}

export function formatProgressiveReport(report: ProgressiveReport): string {
  const lines: string[] = [];
  const status = report.pass ? "PASS" : "FAIL";
  lines.push(`${report.checkName} [${status}]`);
  lines.push(
    `Checkpoint: ${report.checkpoint}${report.checkpointTitle ? ` (${report.checkpointTitle})` : ""}`,
  );
  if (!report.pass && report.problems.length > 0) {
    lines.push("");
    lines.push("Problems:");
    for (const problem of report.problems) {
      const msg =
        problem.context && typeof problem.context.message === "string"
          ? problem.context.message
          : problem.context
            ? JSON.stringify(problem.context)
            : undefined;
      lines.push(`- ${problem.code}${msg ? `: ${msg}` : ""}`);
      const policyLine = formatPolicyLine(report.checkpoint, problem.context);
      if (policyLine) {
        lines.push(policyLine);
      }
      if (problem.ruleDescription) {
        lines.push(`  Rule: ${problem.ruleDescription}`);
      }
    }
  }
  lines.push("");
  lines.push(`Output CID: ${report.outputCid}`);
  lines.push("Inspect details:");
  for (const relPath of report.inspectPaths) {
    lines.push(`  silvermoon inspect ${report.outputCid} ${relPath}`);
  }
  return `${lines.join("\n")}\n`;
}

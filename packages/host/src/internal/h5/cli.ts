import path from "node:path";
import { parseArgs } from "node:util";
import { MigrationError } from "./protocol.js";
import type { Request } from "./operations.js";

const help = `H5：旧双库离线迁移演练。只操作隔离副本，不开放写入。

h5 export  --plan PLAN --out EVIDENCE
h5 migrate --plan PLAN --evidence EVIDENCE --target CANDIDATE
h5 verify  --plan PLAN --evidence EVIDENCE --target CANDIDATE --manifest MANIFEST
h5 restore --plan PLAN --evidence EVIDENCE --out RESTORED --confirm-before-writes

路径参数以当前目录为基准；计划内使用规范绝对路径。操作前停用所有写者。
详情、独立摘要和已开放写入后的处置见 docs/h5-offline-migration.md。`;

const operations = {
  export: ["plan", "out"],
  migrate: ["plan", "evidence", "target"],
  verify: ["plan", "evidence", "target", "manifest"],
  restore: ["plan", "evidence", "out", "confirm-before-writes"],
} as const;

function argumentsFor(argv: string[]): Request | null {
  const [command, ...args] = argv;
  const helpRequest = (value: string | undefined) =>
    value === "-h" || value === "--help" || value === "help";
  if (
    (helpRequest(command) && args.length === 0) ||
    (command !== undefined &&
      Object.hasOwn(operations, command) &&
      args.length === 1 &&
      helpRequest(args[0]))
  ) {
    return null;
  }
  if (
    command !== "export" &&
    command !== "migrate" &&
    command !== "verify" &&
    command !== "restore"
  )
    throw new MigrationError(
      "USAGE",
      "请选择 export、migrate、verify 或 restore",
    );
  const parsed = parseArgs({
    args,
    tokens: true,
    options: {
      plan: { type: "string" },
      out: { type: "string" },
      evidence: { type: "string" },
      target: { type: "string" },
      manifest: { type: "string" },
      "confirm-before-writes": { type: "boolean" },
    },
  });
  const expected: readonly string[] = operations[command];
  const used: string[] = parsed.tokens.flatMap((token) =>
    token.kind === "option" ? [token.name] : [],
  );
  if (
    new Set(used).size !== used.length ||
    used.some((name) => !expected.includes(name))
  )
    throw new MigrationError("USAGE", "重复或不适用于该操作的选项");
  for (const name of expected) {
    if (!used.includes(name))
      throw new MigrationError("USAGE", `缺少 --${name}`);
  }
  const absolute = (value: string | undefined) => {
    if (!value || value.includes("\0"))
      throw new MigrationError("USAGE", "路径不能为空");
    return path.resolve(value);
  };
  const { plan, evidence, out, target, manifest } = parsed.values;
  const planFile = absolute(plan);
  switch (command) {
    case "export":
      return { operation: command, planFile, out: absolute(out) };
    case "migrate":
      return {
        operation: command,
        planFile,
        evidence: absolute(evidence),
        target: absolute(target),
      };
    case "verify":
      return {
        operation: command,
        planFile,
        evidence: absolute(evidence),
        target: absolute(target),
        manifest: absolute(manifest),
      };
    case "restore":
      return {
        operation: command,
        planFile,
        evidence: absolute(evidence),
        out: absolute(out),
      };
  }
}

async function main() {
  let request: Request | null;
  try {
    request = argumentsFor(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `${error instanceof MigrationError ? error.message : "USAGE: 无效选项"}\n\n${help}\n`,
    );
    process.exitCode = 2;
    return;
  }
  if (!request) {
    process.stdout.write(`${help}\n`);
    return;
  }
  const controller = new AbortController();
  const cancel = () => {
    controller.abort();
  };
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(2 * 60 * 60 * 1000),
  ]);
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const { execute } = await import("./operations.js");
    process.stderr.write(`H5 ${request.operation}：开始离线校验。\n`);
    const artifacts = await execute(request, signal);
    process.stdout.write(
      `${JSON.stringify({ operation: request.operation, status: "ok", artifacts })}\n`,
    );
  } catch (error) {
    const errno =
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      typeof error.code === "string" &&
      /^E[A-Z0-9_]+$/u.test(error.code)
        ? error.code
        : "OPERATION_FAILED";
    const diagnostic =
      error instanceof MigrationError
        ? error.message
        : signal.aborted
          ? "INTERRUPTED"
          : errno;
    process.stderr.write(
      `H5 ${request.operation}: ${diagnostic}。保持停写；核对步骤和输入，不要续用半成品。\n`,
    );
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

await main();

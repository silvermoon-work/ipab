import { encodeSchema, safePath, validateSchemaValue } from "@ipab/bundle/data";
import { testcaseType } from "./case-schema.js";
import { parseTopology, type Topology } from "./topology.js";

export { testcaseType } from "./case-schema.js";

interface BaseStep {
  id: string;
  expected: string;
  assert: string[];
}
export interface StepRetry {
  timeout: number;
  interval?: number;
}
export interface RunStep extends BaseStep {
  client: string;
  run: string;
  timeout?: number;
  retry?: StepRetry;
}
export interface CopyStep extends BaseStep {
  copy: {
    fromClient: string;
    source: string;
    toClient: string;
    destination: string;
  };
}
export type CaseStep = RunStep | CopyStep;
export interface TestCase {
  version: 1;
  title: string;
  topology: Topology;
  assertions: string;
  timeout?: number;
  assertionTimeout?: number;
  maxOutput?: number;
  steps: CaseStep[];
}

export async function parseTestCase(value: unknown): Promise<TestCase> {
  const schema = await encodeSchema(testcaseType);
  let budget = 1_000_000;
  validateSchemaValue(schema, value, {
    depth: 64,
    charge: () => {
      if (--budget < 0)
        throw new Error("Test case validation budget exceeded.");
    },
  });
  const testcase = value as TestCase;
  const topology = parseTopology(testcase.topology);
  const ids = new Set<string>();
  const client = (name: string) => {
    if (!topology.clients.includes(name))
      throw new Error(`Unknown client "${name}" in test case.`);
  };
  for (const step of testcase.steps) {
    if (ids.has(step.id)) throw new Error(`Duplicate step ID "${step.id}".`);
    ids.add(step.id);
    if ("run" in step) {
      client(step.client);
      if (step.run.includes("\0"))
        throw new Error("Shell scripts cannot contain NUL.");
    } else {
      client(step.copy.fromClient);
      client(step.copy.toClient);
      for (const path of [step.copy.source, step.copy.destination])
        if (
          !path.startsWith("/home/lab/") ||
          path.split("/").includes("..") ||
          /[\0:]/.test(path)
        )
          throw new Error(
            "Copy paths must be below /home/lab/ without '..', ':' or NUL.",
          );
    }
  }
  safePath(testcase.assertions);
  if (!testcase.assertions.endsWith(".mjs"))
    throw new Error("Assertions must reference a local .mjs ESM module.");
  return { ...testcase, topology };
}

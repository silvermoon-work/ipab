import { encodeSchema, safePath, validateSchemaValue } from "@ipab/bundle/data";
import { testcaseType } from "./case-schema.js";
import { parseTopology, type Topology } from "./topology.js";

export { testcaseType } from "./case-schema.js";

const CLIENT_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const HOME_LAB_PREFIX = "/home/lab/";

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
    from: string;
    to: string;
  };
}
export type BundleCopyEndpoint = {
  kind: "bundle";
  path: string;
};
export type ClientCopyEndpoint = {
  kind: "client";
  client: string;
  path: string;
};
export type CopyEndpoint = BundleCopyEndpoint | ClientCopyEndpoint;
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

export function parseCopyUri(uri: string): CopyEndpoint {
  if (uri.startsWith("bundle:///")) {
    const relpath = uri.slice("bundle:///".length);
    if (
      !relpath ||
      relpath.startsWith("/") ||
      relpath.includes("\\") ||
      /[\0:]/.test(relpath)
    )
      throw new Error(
        `Invalid bundle copy URI "${uri}": expected bundle:///<relpath>.`,
      );
    let checkedPath: string;
    try {
      checkedPath = safePath(relpath);
    } catch {
      throw new Error(
        `Invalid bundle copy URI "${uri}": expected a safe relative path without '..', '\\', ':' or NUL.`,
      );
    }
    return { kind: "bundle", path: checkedPath };
  }
  if (uri.startsWith("client://")) {
    const rest = uri.slice("client://".length);
    const slash = rest.indexOf("/");
    if (slash <= 0)
      throw new Error(
        `Invalid client copy URI "${uri}": expected client://<clientId>/home/lab/<path>.`,
      );
    const client = rest.slice(0, slash);
    const path = rest.slice(slash);
    if (!CLIENT_ID_RE.test(client))
      throw new Error(`Invalid client ID "${client}" in copy URI "${uri}".`);
    if (
      !path.startsWith(HOME_LAB_PREFIX) ||
      path.length === HOME_LAB_PREFIX.length ||
      path
        .slice(HOME_LAB_PREFIX.length)
        .split("/")
        .some((part) => !part || part === "." || part === "..") ||
      /[\0:]/.test(path)
    )
      throw new Error(
        `Copy paths must be below /home/lab/ without '..', ':' or NUL.`,
      );
    return { kind: "client", client, path };
  }
  throw new Error(
    `Unsupported copy URI "${uri}": expected bundle:///<relpath> or client://<clientId>/home/lab/<path>.`,
  );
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
      const from = parseCopyUri(step.copy.from);
      if (from.kind === "client") client(from.client);
      const to = parseCopyUri(step.copy.to);
      if (to.kind !== "client")
        throw new Error(
          `Copy destination "${step.copy.to}" must be a client:// URI; bundle:/// is read-only.`,
        );
      client(to.client);
    }
  }
  safePath(testcase.assertions);
  if (!testcase.assertions.endsWith(".mjs"))
    throw new Error("Assertions must reference a local .mjs ESM module.");
  return { ...testcase, topology };
}

import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
  canonicalJson,
  parseBundleManifest,
  parseBundleType,
  parseData,
  safePath,
} from "@ipab/bundle/data";
import { testcaseType } from "./case-schema.js";
import { parseTestCase, type TestCase } from "./case-contract.js";
export type {
  TestCase,
  CaseStep,
  RunStep,
  CopyStep,
  StepRetry,
} from "./case-contract.js";
export interface LoadedCase {
  directory: string;
  module: string;
  testcase: TestCase;
}

async function confined(root: string, name: string): Promise<string> {
  const path = resolve(root, safePath(name));
  const actual = await realpath(path);
  const rel = relative(root, actual);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`))
    throw new Error(`Bundle path escapes its directory: ${name}`);
  const stat = await lstat(actual);
  if (!stat.isFile() || stat.size > 1024 * 1024)
    throw new Error(`Bundle file must be regular and at most 1 MiB: ${name}`);
  return actual;
}

export async function loadCase(directory: string): Promise<LoadedCase> {
  const root = await realpath(resolve(directory));
  if (!(await lstat(root)).isDirectory())
    throw new Error("Test case source must be a local Bundle directory.");
  const read = async (name: string) => readFile(await confined(root, name));
  const manifest = parseBundleManifest(await read(".bundle.yaml"));
  if (manifest.type !== ".bundle-type.yaml")
    throw new Error("Test case type must be .bundle-type.yaml.");
  const type = parseBundleType(await read(manifest.type));
  if (!Buffer.from(canonicalJson(type)).equals(canonicalJson(testcaseType)))
    throw new Error(
      "Unsupported test case Bundle type; use the v1 example schema.",
    );
  const value = parseData(await read(manifest.entry), type.contentType);
  const testcase = await parseTestCase(value);
  const module = await confined(root, testcase.assertions);
  return { directory: root, module, testcase };
}

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { assertionWorker } from "../src/assertions.js";

let dir: string;

beforeEach(async () => {
  await mkdir(".test-work", { recursive: true });
  dir = await mkdtemp(resolve(".test-work", "assertions-unit-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("assertion worker context", { tags: ["unit"] }, () => {
  test("passes step and prior steps to assertion functions", async () => {
    const module = join(dir, "assertions.mjs");
    await writeFile(
      module,
      `
import assert from "node:assert/strict";
export function usesPriorSteps(actual, { step, steps }) {
  assert.equal(step.id, "second");
  assert.equal(steps.first.stdout, "token-123");
  assert.equal(actual.stdout, "token-123");
}
export function defaultsToEmptySteps(_actual, { steps }) {
  assert.deepEqual(steps, {});
}
`,
    );
    const step = {
      id: "second",
      client: "a",
      run: "echo token-123",
      expected: "matches prior step",
      assert: ["usesPriorSteps"],
    };
    const actual = { exitCode: 0, stdout: "token-123", stderr: "" };
    expect(
      await assertionWorker(
        module,
        ["usesPriorSteps"],
        2000,
        undefined,
        actual,
        step,
        {
          first: { exitCode: 0, stdout: "token-123", stderr: "" },
        },
      ),
    ).toBeUndefined();
    expect(
      await assertionWorker(
        module,
        ["defaultsToEmptySteps"],
        2000,
        undefined,
        actual,
        step,
      ),
    ).toBeUndefined();
  });
});

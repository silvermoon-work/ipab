import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createBoundIsolatedGitRunner,
  createCleanGitEnv,
} from "./git-test-env.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("the retired embedded ledger is absent from the checkout and Git index", () => {
  const git = createBoundIsolatedGitRunner(root);
  assert.ok(
    !git("ls-files", "--", ":(glob)[.]silvermoon/**"),
    "the Git index still tracks legacy ledger files",
  );
  assert.ok(
    !readdirSync(root).some((name) => /^[.]silvermoon$/.test(name)),
    "the repository root still contains the legacy ledger",
  );
});

test("tracked content outside the archive does not reference the retired ledger or command", () => {
  const result = spawnSync(
    "git",
    [
      "grep",
      "-inIE",
      "[.]silvermoon/|silvermoon[[:space:]]+check[-]changes",
      "--",
      ".",
      ":(exclude,glob)[.]silvermoon/**",
      ":(exclude)docs/archive",
    ],
    { cwd: root, env: createCleanGitEnv(), encoding: "utf8", timeout: 15_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout || result.stderr);
});

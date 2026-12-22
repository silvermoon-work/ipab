import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseWorkflowYaml } from "yaml";
import {
  checkPublishContext,
  isReleaseBranch,
  isReleaseRef,
  main,
  parsePackageIdentity,
  parseTagRef,
  parseYaml,
  REGISTRY,
  requestJson,
  resolveDistTag,
  selectPublishTarget,
  semverSatisfies,
  semverValid,
  semverValidRange,
  successfulWorkflowRun,
  unchangedWorkflowRun,
  verifyReleaseBranchAncestry,
  verifyUnpublished,
  verifyWorkflowBranchAndEvent,
  verifyWorkflowRun,
  workflowFilenames,
} from "../lib/publish-gate.mjs";
import { createCleanGitEnv, createIsolatedGitRunner } from "./git-test-env.mjs";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const GATE_SCRIPT = join(REPO_ROOT, "scripts", "lib", "publish-gate.mjs");

async function withTempDir(fn) {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "ipab-publish-gate-test-")),
  );
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

function createResponse(body, { status = 200, headers = {} } = {}) {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  const bytes = new TextEncoder().encode(payload);
  const headerMap = new Map(
    Object.entries({
      date: new Date().toUTCString(),
      ...headers,
    }).map(([k, v]) => [k.toLowerCase(), String(v)]),
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headerMap.get(name.toLowerCase()) ?? null;
      },
    },
    body: {
      getReader() {
        let done = false;
        return {
          async read() {
            if (done) return { done: true, value: undefined };
            done = true;
            return { done: false, value: bytes };
          },
          async cancel() {},
        };
      },
    },
  };
}

async function createMockRepo(dir, options = {}) {
  const pkgName = options.name ?? "@ipab/sample";
  const pkgVersion = options.version ?? "0.1.1";
  const pkgDir = join(dir, "packages", "sample");
  const depDir = join(dir, "packages", "core");
  await mkdir(pkgDir, { recursive: true });
  await mkdir(depDir, { recursive: true });

  await writeFile(
    join(dir, "pnpm-workspace.yaml"),
    ["packages:", "  - packages/*", "catalog:", '  "zod": 4.6.7', ""].join(
      "\n",
    ),
    "utf8",
  );
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({ name: "@silvermoon-work/root", private: true }, null, 2),
    "utf8",
  );
  await writeFile(
    join(depDir, "package.json"),
    JSON.stringify(
      {
        name: "@ipab/core",
        version: "0.1.1",
        private: false,
        publishConfig: { registry: REGISTRY, access: "public" },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(join(depDir, "deliverable.yaml"), "type: npm\n", "utf8");
  await writeFile(
    join(pkgDir, "package.json"),
    JSON.stringify(
      {
        name: pkgName,
        version: pkgVersion,
        private: false,
        publishConfig: { registry: REGISTRY, access: "public" },
        dependencies: options.dependencies ?? {
          "@ipab/core": "workspace:*",
          zod: "catalog:",
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  await writeFile(join(pkgDir, "deliverable.yaml"), "type: npm\n", "utf8");

  const git = createIsolatedGitRunner(dirname(dir));
  git(dir, "init", "--quiet", "-b", "main");
  git(dir, "config", "user.name", "Test User");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "init on main");
  const mainSha = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", "refs/remotes/origin/main", mainSha);

  let releaseSha = mainSha;
  if (options.createReleaseBranch !== false) {
    const branch = options.releaseBranch ?? "release/0.1.1";
    git(dir, "checkout", "--quiet", "-b", branch);
    await writeFile(join(pkgDir, "release.txt"), "release commit\n", "utf8");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "release branch commit");
    releaseSha = git(dir, "rev-parse", "HEAD");
    git(dir, "update-ref", `refs/remotes/origin/${branch}`, releaseSha);
    if (options.createTag !== false) {
      git(dir, "tag", `${pkgName}@${pkgVersion}`, releaseSha);
    }
  } else if (options.createTag !== false) {
    git(dir, "tag", `${pkgName}@${pkgVersion}`, mainSha);
  }

  return { dir, pkgDir, depDir, mainSha, releaseSha, pkgName, pkgVersion, git };
}

function createWorkspacePmMock(repo) {
  return (_cwd, _env, ...args) => {
    if (args[0] === "list") {
      return JSON.stringify([
        { name: "@silvermoon-work/root", version: "0.0.0", path: repo.dir },
        { name: "@ipab/core", version: "0.1.1", path: repo.depDir },
        { name: repo.pkgName, version: repo.pkgVersion, path: repo.pkgDir },
      ]);
    }
    if (args[0] === "config" && args[1] === "get") {
      return "undefined";
    }
    throw new Error(`Unexpected pm invocation: ${args.join(" ")}`);
  };
}

function createGitHubAndRegistryFetch({
  repo = "silvermoon-work/ipab",
  sha,
  pkgName = "@ipab/sample",
  ciRunOverrides = {},
  rvRunOverrides = {},
  targetRegistryResponse,
  coreRegistryResponse,
  zodRegistryResponse,
  onCall,
}) {
  const ciRunBase = {
    id: 1001,
    run_attempt: 1,
    workflow_id: 10,
    path: ".github/workflows/ci.yaml",
    head_sha: sha,
    head_branch: "release/0.1.1",
    event: "push",
    status: "completed",
    conclusion: "success",
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    ...ciRunOverrides,
  };
  const rvRunBase = {
    id: 2001,
    run_attempt: 1,
    workflow_id: 20,
    path: ".github/workflows/release-validation.yaml",
    head_sha: sha,
    head_branch: "release/0.1.1",
    event: "workflow_dispatch",
    status: "completed",
    conclusion: "success",
    repository: { full_name: repo },
    head_repository: { full_name: repo },
    ...rvRunOverrides,
  };
  const counts = new Map();
  return async (url) => {
    const count = (counts.get(url) ?? 0) + 1;
    counts.set(url, count);
    if (onCall) {
      const override = onCall(url, count);
      if (override) return override;
    }
    const api = `https://api.github.com/repos/${repo}/actions`;
    if (url === `${api}/workflows/ci.yaml`) {
      return createResponse({ id: 10, path: ".github/workflows/ci.yaml" });
    }
    if (url === `${api}/workflows/release-validation.yaml`) {
      return createResponse({
        id: 20,
        path: ".github/workflows/release-validation.yaml",
      });
    }
    if (url === `${api}/workflows/10/runs?head_sha=${sha}&per_page=100`) {
      return createResponse({ total_count: 1, workflow_runs: [ciRunBase] });
    }
    if (url === `${api}/runs/${ciRunBase.id}`) {
      return createResponse(ciRunBase);
    }
    if (url === `${api}/workflows/20/runs?head_sha=${sha}&per_page=100`) {
      return createResponse({ total_count: 1, workflow_runs: [rvRunBase] });
    }
    if (url === `${api}/runs/${rvRunBase.id}`) {
      return createResponse(rvRunBase);
    }
    if (url === `${REGISTRY}${encodeURIComponent(pkgName)}`) {
      return (
        targetRegistryResponse ??
        createResponse({ error: "Not found" }, { status: 404 })
      );
    }
    if (url === `${REGISTRY}${encodeURIComponent("@ipab/core")}`) {
      return (
        coreRegistryResponse ??
        createResponse({
          name: "@ipab/core",
          versions: { "0.1.1": {} },
          time: {
            created: "2026-12-01T00:00:00.000Z",
            modified: "2026-12-17T00:00:00.000Z",
            "0.1.1": "2026-12-17T00:00:00.000Z",
          },
        })
      );
    }
    if (url === `${REGISTRY}zod`) {
      return (
        zodRegistryResponse ??
        createResponse({
          name: "zod",
          versions: { "4.6.7": {} },
          time: {
            created: "2026-12-01T00:00:00.000Z",
            modified: "2026-12-17T00:00:00.000Z",
            "4.6.7": "2026-12-17T00:00:00.000Z",
          },
        })
      );
    }
    throw new Error(`Unexpected fetch URL: ${url}`);
  };
}

function createBasePublishEnv({
  sha,
  eventName = "push",
  ref,
  refType = "tag",
  pkgName = "@ipab/sample",
  channel = "latest",
  dryRun = false,
  extra = {},
}) {
  const repo = "silvermoon-work/ipab";
  const effectiveRef =
    ref ??
    (eventName === "push"
      ? `refs/tags/${pkgName}@0.1.1`
      : "refs/heads/release/0.1.1");
  return {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: eventName,
    GITHUB_REF: effectiveRef,
    GITHUB_REF_TYPE: refType,
    GITHUB_SHA: sha,
    GITHUB_REPOSITORY: repo,
    GITHUB_TOKEN: "ghs_test_token",
    GITHUB_WORKFLOW_REF: `${repo}/.github/workflows/publish-npm.yaml@${effectiveRef}`,
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc_test_token",
    npm_command: "publish",
    npm_lifecycle_event: "prepublishOnly",
    npm_config_user_agent: "pnpm/12.29.0 npm/? node/v26.15.0 linux x64",
    npm_execpath: "/usr/local/bin/pnpm",
    PNPM_CONFIG_REGISTRY: REGISTRY,
    PNPM_CONFIG_ACCESS: "public",
    PNPM_CONFIG_TAG: channel,
    PNPM_CONFIG_PROVENANCE: "true",
    ...(dryRun ? { PNPM_CONFIG_DRY_RUN: "true" } : {}),
    ...(eventName === "workflow_dispatch" ? { PACKAGE_INPUT: pkgName } : {}),
    ...extra,
  };
}

describe("publish-gate pure helpers", () => {
  test("validates release/* branch names and refs while rejecting main and others", () => {
    assert.equal(isReleaseBranch("release/0.1.1"), true);
    assert.equal(isReleaseBranch("release/0.2.0-rc"), true);
    assert.equal(isReleaseBranch("main"), false);
    assert.equal(isReleaseBranch("release/"), false);
    assert.equal(isReleaseBranch("feat/release/0.1.1"), false);
    assert.equal(isReleaseBranch("releases/0.1.1"), false);

    assert.equal(isReleaseRef("refs/heads/release/0.1.1"), true);
    assert.equal(isReleaseRef("refs/heads/main"), false);
    assert.equal(isReleaseRef("refs/heads/release/"), false);
    assert.equal(isReleaseRef("refs/tags/@ipab/cli@0.1.1"), false);
  });

  test("parses package identity, tag refs, and dist-tag channel rules", () => {
    assert.equal(resolveDistTag("0.1.1"), "latest");
    assert.equal(resolveDistTag("0.1.1-rc.0"), "rc");
    assert.throws(() => resolveDistTag("0.1.1-alpha.0"));
    assert.throws(() => resolveDistTag("0.1.1-rc.01"));
    assert.throws(() => resolveDistTag("v0.1.1"));

    const tag = parseTagRef("refs/tags/@ipab/cli@0.1.1");
    assert.deepEqual(tag, {
      tag: "@ipab/cli@0.1.1",
      name: "@ipab/cli",
      version: "0.1.1",
      channel: "latest",
    });
    const rcTag = parseTagRef("refs/tags/@ipab/cli@0.1.1-rc.0");
    assert.equal(rcTag?.channel, "rc");
    assert.equal(parseTagRef("refs/heads/release/0.1.1"), null);
    assert.equal(parseTagRef("refs/tags/@ipab/cli@0.1.1-beta.1"), null);

    assert.equal(
      parsePackageIdentity({ name: "@ipab/cli", version: "0.1.1" }).channel,
      "latest",
    );
    assert.throws(() =>
      parsePackageIdentity({
        name: "@ipab/cli",
        version: "0.1.1",
        private: true,
      }),
    );
    assert.throws(() =>
      parsePackageIdentity({ name: "example-pkg", version: "0.1.1" }),
    );
    assert.throws(() =>
      parsePackageIdentity({ name: "@workspace/pkg", version: "0.1.1" }),
    );
  });

  test("evaluates SemVer validation and range satisfaction accurately", () => {
    assert.equal(semverValid("0.1.1"), "0.1.1");
    assert.equal(semverValid("0.1.1-rc.0"), "0.1.1-rc.0");
    assert.equal(semverValid("01.1.1"), null);
    assert.equal(semverValidRange("^1.2.3"), "^1.2.3");
    assert.equal(semverValidRange("workspace:*"), null);
    assert.equal(semverValidRange(""), null);

    assert.equal(semverSatisfies("4.6.7", "4.6.7"), true);
    assert.equal(semverSatisfies("4.6.8", "4.6.7"), false);
    assert.equal(semverSatisfies("1.5.0", "^1.2.3"), true);
    assert.equal(semverSatisfies("2.0.0", "^1.2.3"), false);
    assert.equal(semverSatisfies("0.2.5", "^0.2.3"), true);
    assert.equal(semverSatisfies("0.3.0", "^0.2.3"), false);
    assert.equal(semverSatisfies("1.2.9", "~1.2.3"), true);
    assert.equal(semverSatisfies("1.3.0", "~1.2.3"), false);
    assert.equal(semverSatisfies("22.20.0", ">=22.20.0"), true);
    assert.equal(semverSatisfies("22.19.9", ">=22.20.0"), false);
    assert.equal(semverSatisfies("0.1.0-rc.1", "0.1.0-rc.1"), true);
    assert.equal(semverSatisfies("0.1.0-rc.2", "^0.1.0-rc.1"), true);
    assert.equal(semverSatisfies("0.2.0-rc.0", "^0.1.0-rc.1"), false);
    assert.equal(semverSatisfies("1.5.0", "1.0.0 - 2.0.0"), true);
    assert.equal(semverSatisfies("2.1.0", "1.x || >=2.1.0"), true);
  });

  test("parses repository YAML files strictly and rejects duplicate keys", async () => {
    const workspace = parseYaml(
      await readFile(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8"),
      "pnpm-workspace.yaml",
    );
    assert.equal(workspace.catalog.zod, "4.6.7");
    assert.equal(workspace.catalog["@ipab/app-sdk"], "0.1.0-rc.1");

    const deliverable = parseYaml(
      await readFile(
        join(REPO_ROOT, "packages", "app-protocol", "deliverable.yaml"),
        "utf8",
      ),
      "deliverable.yaml",
    );
    assert.equal(deliverable.type, "npm");

    const ciWorkflow = parseYaml(
      await readFile(
        join(REPO_ROOT, ".github", "workflows", "ci.yaml"),
        "utf8",
      ),
      "ci.yaml",
    );
    assert.deepEqual(ciWorkflow.on.push.branches, ["main", "release/*"]);
    assert.deepEqual(
      ciWorkflow.jobs.compatibility.strategy.matrix["node-version"],
      ["22.20.0", "24.11.1"],
    );

    assert.throws(() => parseYaml("type: npm\ntype: car\n"), /duplicate key/i);
    assert.throws(() => parseYaml("\ttype: npm\n"), /tab indentation/i);
    assert.throws(() => parseYaml("a: &ref 1\nb: *ref\n"), /anchors/i);

    const publishWorkflow = parseYaml(
      await readFile(
        join(REPO_ROOT, ".github", "workflows", "publish-npm.yaml"),
        "utf8",
      ),
      "publish-npm.yaml",
    );
    const publishStep = publishWorkflow.jobs.publish.steps.find(
      (step) => step.name === "Publish through the installed lifecycle gate",
    );
    assert.ok(publishStep, "publish step must exist in publish-npm.yaml");
    assert.equal(publishStep.env.PNPM_CONFIG_REGISTRY, REGISTRY);
    assert.equal(publishStep.env.PNPM_CONFIG_ACCESS, "public");
    assert.equal(
      publishStep.env.PNPM_CONFIG_TAG,
      "${{ steps.target.outputs.channel }}",
    );
    assert.equal(publishStep.env.PNPM_CONFIG_PROVENANCE, "true");
    assert.equal(
      publishStep.env.PNPM_CONFIG_DRY_RUN,
      "${{ github.event_name == 'workflow_dispatch' && 'true' || 'false' }}",
    );
    assert.match(publishStep.run, /--dry-run/);
  });
});

describe("publish-gate registry and workflow helpers", () => {
  test("requestJson distinguishes confirmed 404 from HTTP 500 and stale responses", async () => {
    const absent = await requestJson(
      `${REGISTRY}missing-pkg`,
      undefined,
      true,
      {
        fetch: async () =>
          createResponse({ error: "Not found" }, { status: 404 }),
      },
    );
    assert.equal(absent, null);

    await assert.rejects(
      () =>
        requestJson(`${REGISTRY}missing-pkg`, undefined, true, {
          fetch: async () =>
            createResponse({ error: "Upstream unavailable" }, { status: 404 }),
        }),
      /Unconfirmed registry absence/,
    );

    await assert.rejects(
      () =>
        requestJson(`${REGISTRY}missing-pkg`, undefined, true, {
          fetch: async () =>
            createResponse({ error: "Internal error" }, { status: 500 }),
        }),
      /Registry\/API HTTP 500/,
    );

    await assert.rejects(
      () =>
        requestJson(`${REGISTRY}stale-pkg`, undefined, true, {
          fetch: async () =>
            createResponse(
              { name: "stale-pkg" },
              {
                status: 200,
                headers: {
                  date: new Date(Date.now() - 7_200_000).toUTCString(),
                },
              },
            ),
        }),
      /freshness/i,
    );

    await assert.rejects(
      () =>
        requestJson(
          "https://api.github.com/repos/o/r/actions/runs",
          "tok",
          false,
          {
            fetch: async () =>
              createResponse(
                { workflow_runs: [] },
                {
                  status: 200,
                  headers: {
                    link: '<https://api.github.com/page=2>; rel="next"',
                  },
                },
              ),
          },
        ),
      /pagination is incomplete/i,
    );
  });

  test("verifyUnpublished enforces absence and contiguous RC history", () => {
    verifyUnpublished("0.1.0", null);
    verifyUnpublished("0.1.0-rc.0", null);
    assert.throws(
      () => verifyUnpublished("0.1.0-rc.1", null),
      /First RC must be rc\.0/,
    );

    const meta = {
      versions: { "0.1.0-rc.0": {}, "0.1.0-rc.1": {} },
      time: {
        created: "2026-12-01T00:00:00.000Z",
        modified: "2026-12-02T00:00:00.000Z",
        "0.1.0-rc.0": "2026-12-01T00:00:00.000Z",
        "0.1.0-rc.1": "2026-12-02T00:00:00.000Z",
      },
    };
    verifyUnpublished("0.1.0-rc.2", meta);
    verifyUnpublished("0.1.0", meta);
    assert.throws(
      () => verifyUnpublished("0.1.0-rc.1", meta),
      /Version already exists/,
    );
    assert.throws(
      () => verifyUnpublished("0.1.0-rc.3", meta),
      /contiguous from zero/,
    );
  });

  test("workflow helpers enforce release/* branch, ci.yaml push event, and TOCTOU identity", () => {
    assert.deepEqual(
      workflowFilenames([
        "ci.yaml",
        ".github/workflows/release-validation.yaml",
      ]),
      ["ci.yaml", "release-validation.yaml"],
    );
    assert.throws(
      () => workflowFilenames(["ci.yaml", "ci.yaml"]),
      /Duplicate required workflow/,
    );

    const wf = { id: 10, path: ".github/workflows/ci.yaml" };
    const sha = "a".repeat(40);
    const run = {
      id: 500,
      run_attempt: 1,
      workflow_id: 10,
      path: ".github/workflows/ci.yaml",
      head_sha: sha,
      head_branch: "release/0.1.1",
      event: "push",
      status: "completed",
      conclusion: "success",
      repository: { full_name: "silvermoon-work/ipab" },
      head_repository: { full_name: "silvermoon-work/ipab" },
    };
    verifyWorkflowRun(run, wf, sha, "silvermoon-work/ipab");
    successfulWorkflowRun(run, wf);
    verifyWorkflowBranchAndEvent(run, "ci.yaml", wf);
    unchangedWorkflowRun(run, { ...run }, wf);

    assert.throws(
      () =>
        verifyWorkflowBranchAndEvent(
          { ...run, head_branch: "main" },
          "ci.yaml",
          wf,
        ),
      /release\/\* branch/,
    );
    assert.throws(
      () =>
        verifyWorkflowBranchAndEvent(
          { ...run, event: "pull_request" },
          "ci.yaml",
          wf,
        ),
      /push event/,
    );
    assert.throws(
      () =>
        verifyWorkflowBranchAndEvent(
          { ...run, head_branch: "main" },
          "release-validation.yaml",
          { id: 20, path: ".github/workflows/release-validation.yaml" },
        ),
      /release\/\* branch/,
    );
    assert.throws(
      () => unchangedWorkflowRun(run, { ...run, run_attempt: 2 }, wf),
      /changed during verification/,
    );
  });
});

describe("publish-gate end-to-end target selection and release/* gate checks", () => {
  test("selectPublishTarget accepts release/* dispatch and tag push, rejects main dispatch", async () => {
    await withTempDir(async (dir) => {
      const repo = await createMockRepo(dir);
      const pm = createWorkspacePmMock(repo);

      const dispatchTarget = selectPublishTarget(
        repo.dir,
        {
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: "refs/heads/release/0.1.1",
          GITHUB_SHA: repo.releaseSha,
          TARGET_SHA: repo.releaseSha,
          PACKAGE_INPUT: "@ipab/sample",
        },
        { packageManager: pm, git: repo.git },
      );
      assert.deepEqual(dispatchTarget, {
        directory: "packages/sample",
        name: "@ipab/sample",
        version: "0.1.1",
        channel: "latest",
      });

      assert.throws(
        () =>
          selectPublishTarget(
            repo.dir,
            {
              GITHUB_ACTIONS: "true",
              GITHUB_EVENT_NAME: "workflow_dispatch",
              GITHUB_REF: "refs/heads/main",
              GITHUB_SHA: repo.releaseSha,
              PACKAGE_INPUT: "@ipab/sample",
            },
            { packageManager: pm, git: repo.git },
          ),
        /release\/\* branch/,
      );

      assert.throws(
        () =>
          selectPublishTarget(
            repo.dir,
            {
              GITHUB_ACTIONS: "true",
              GITHUB_EVENT_NAME: "workflow_dispatch",
              GITHUB_REF: "refs/heads/release/0.1.1",
              GITHUB_SHA: repo.releaseSha,
              TARGET_SHA: "0".repeat(40),
              PACKAGE_INPUT: "@ipab/sample",
            },
            { packageManager: pm, git: repo.git },
          ),
        /input SHA must match/,
      );

      const tagTarget = selectPublishTarget(
        repo.dir,
        {
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF_TYPE: "tag",
          GITHUB_REF: "refs/tags/@ipab/sample@0.1.1",
        },
        { packageManager: pm, git: repo.git },
      );
      assert.equal(tagTarget.name, "@ipab/sample");
      assert.equal(tagTarget.version, "0.1.1");
    });
  });

  test("checkPublishContext passes for tag push on origin/release/0.1.1 with valid release/* workflow evidence", async () => {
    await withTempDir(async (dir) => {
      const repo = await createMockRepo(dir);
      const pm = createWorkspacePmMock(repo);
      const fetchImpl = createGitHubAndRegistryFetch({ sha: repo.releaseSha });
      const env = createBasePublishEnv({
        sha: repo.releaseSha,
        eventName: "push",
      });

      const result = await checkPublishContext(
        repo.pkgDir,
        env,
        ["ci.yaml", "release-validation.yaml"],
        {
          fetch: fetchImpl,
          packageManager: pm,
          git: repo.git,
          autoFetchReleaseRefs: false,
        },
      );
      assert.equal(result.name, "@ipab/sample");
      assert.equal(result.version, "0.1.1");
      assert.equal(result.channel, "latest");
      assert.equal(result.sha, repo.releaseSha);
      assert.equal(result.dryRun, false);
      assert.deepEqual(result.releaseBranches, [
        "refs/remotes/origin/release/0.1.1",
      ]);
    });
  });

  test("checkPublishContext passes for dry-run workflow_dispatch from release/0.1.1 and rejects main dispatch", async () => {
    await withTempDir(async (dir) => {
      const repo = await createMockRepo(dir);
      const pm = createWorkspacePmMock(repo);
      const fetchImpl = createGitHubAndRegistryFetch({ sha: repo.releaseSha });

      const okEnv = createBasePublishEnv({
        sha: repo.releaseSha,
        eventName: "workflow_dispatch",
        ref: "refs/heads/release/0.1.1",
        refType: "branch",
        dryRun: true,
        extra: {
          TARGET_SHA: repo.releaseSha,
          TARGET_VERSION: "0.1.1",
        },
      });
      const result = await checkPublishContext(
        repo.pkgDir,
        okEnv,
        ["ci.yaml", "release-validation.yaml"],
        {
          fetch: fetchImpl,
          packageManager: pm,
          git: repo.git,
          autoFetchReleaseRefs: false,
        },
      );
      assert.equal(result.dryRun, true);

      const mainEnv = createBasePublishEnv({
        sha: repo.releaseSha,
        eventName: "workflow_dispatch",
        ref: "refs/heads/main",
        refType: "branch",
        dryRun: true,
      });
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            mainEnv,
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: fetchImpl,
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /release\/\* branch/,
      );

      const nonDryRunEnv = createBasePublishEnv({
        sha: repo.releaseSha,
        eventName: "workflow_dispatch",
        ref: "refs/heads/release/0.1.1",
        refType: "branch",
        dryRun: false,
      });
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            nonDryRunEnv,
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: fetchImpl,
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /dry-run only/,
      );

      // PNPM_CONFIG_DRY_RUN="false" also rejected on workflow_dispatch,
      // and accepted as non-dry-run on tag push
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({
              sha: repo.releaseSha,
              eventName: "workflow_dispatch",
              ref: "refs/heads/release/0.1.1",
              refType: "branch",
              dryRun: false,
              extra: { PNPM_CONFIG_DRY_RUN: "false" },
            }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: fetchImpl,
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /dry-run only/,
      );

      const pushExplicitFalseDryRun = await checkPublishContext(
        repo.pkgDir,
        createBasePublishEnv({
          sha: repo.releaseSha,
          eventName: "push",
          extra: { PNPM_CONFIG_DRY_RUN: "false" },
        }),
        ["ci.yaml", "release-validation.yaml"],
        {
          fetch: fetchImpl,
          packageManager: pm,
          git: repo.git,
          autoFetchReleaseRefs: false,
        },
      );
      assert.equal(pushExplicitFalseDryRun.dryRun, false);

      // Missing/invalid PNPM_CONFIG_* options rejected fail-closed
      for (const badExtra of [
        { PNPM_CONFIG_FORCE: "true" },
        { PNPM_CONFIG_PROVENANCE: undefined },
        { PNPM_CONFIG_TAG: "rc" },
        { PNPM_CONFIG_ACCESS: "restricted" },
        { PNPM_CONFIG_REGISTRY: "https://evil.registry.example/" },
      ]) {
        await assert.rejects(
          () =>
            checkPublishContext(
              repo.pkgDir,
              createBasePublishEnv({
                sha: repo.releaseSha,
                eventName: "push",
                extra: badExtra,
              }),
              ["ci.yaml", "release-validation.yaml"],
              {
                fetch: fetchImpl,
                packageManager: pm,
                git: repo.git,
                autoFetchReleaseRefs: false,
              },
            ),
          /PNPM_CONFIG_\* publishing options/,
        );
      }
    });
  });

  test("checkPublishContext rejects tag SHA not on any origin/release/* branch (main-only commit)", async () => {
    await withTempDir(async (dir) => {
      const repo = await createMockRepo(dir, { createReleaseBranch: false });
      const pm = createWorkspacePmMock(repo);
      const fetchImpl = createGitHubAndRegistryFetch({ sha: repo.mainSha });
      const env = createBasePublishEnv({
        sha: repo.mainSha,
        eventName: "push",
      });

      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            env,
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: fetchImpl,
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /not an ancestor of any origin\/release\/\* branch/,
      );

      assert.throws(
        () =>
          verifyReleaseBranchAncestry(
            repo.dir,
            repo.mainSha,
            {},
            { git: repo.git, autoFetchReleaseRefs: false },
          ),
        /never directly from main/,
      );
    });
  });

  test("checkPublishContext rejects stored npm tokens, missing OIDC, dirty tree, and wrong-branch/failed workflows", async () => {
    await withTempDir(async (dir) => {
      const repo = await createMockRepo(dir);
      const pm = createWorkspacePmMock(repo);
      const fetchImpl = createGitHubAndRegistryFetch({ sha: repo.releaseSha });

      // Stored NPM_TOKEN rejected
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({
              sha: repo.releaseSha,
              extra: { NPM_TOKEN: "npm_secret" },
            }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: fetchImpl,
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /stored npm tokens are forbidden/,
      );

      // ci.yaml on main rejected
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: createGitHubAndRegistryFetch({
                sha: repo.releaseSha,
                ciRunOverrides: { head_branch: "main" },
              }),
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /release\/\* branch/,
      );

      // ci.yaml pull_request event rejected
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: createGitHubAndRegistryFetch({
                sha: repo.releaseSha,
                ciRunOverrides: { event: "pull_request" },
              }),
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /push event/,
      );

      // release-validation.yaml on main rejected
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: createGitHubAndRegistryFetch({
                sha: repo.releaseSha,
                rvRunOverrides: { head_branch: "main" },
              }),
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /release\/\* branch/,
      );

      // Failed workflow rejected
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: createGitHubAndRegistryFetch({
                sha: repo.releaseSha,
                rvRunOverrides: { conclusion: "failure" },
              }),
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /must have succeeded/,
      );

      // Registry 500 fail-closed
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: createGitHubAndRegistryFetch({
                sha: repo.releaseSha,
                targetRegistryResponse: createResponse(
                  { error: "Server error" },
                  { status: 500 },
                ),
              }),
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /Registry\/API HTTP 500/,
      );

      // Missing internal dependency fails closed
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: createGitHubAndRegistryFetch({
                sha: repo.releaseSha,
                coreRegistryResponse: createResponse(
                  { error: "Not found" },
                  { status: 404 },
                ),
              }),
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /@ipab\/core must already be published separately/,
      );

      // Scoped registry redirect rejected
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: fetchImpl,
              packageManager: (cwd, env, ...args) =>
                args[0] === "config"
                  ? "https://evil.registry.example/"
                  : pm(cwd, env, ...args),
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /scope-specific registry must not redirect/,
      );

      // TOCTOU run_attempt mutation during verification rejected
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: createGitHubAndRegistryFetch({
                sha: repo.releaseSha,
                onCall: (url, count) => {
                  if (url.endsWith("/runs/1001") && count >= 2) {
                    return createResponse({
                      id: 1001,
                      run_attempt: 2,
                      workflow_id: 10,
                      path: ".github/workflows/ci.yaml",
                      head_sha: repo.releaseSha,
                      head_branch: "release/0.1.1",
                      event: "push",
                      status: "completed",
                      conclusion: "success",
                      repository: { full_name: "silvermoon-work/ipab" },
                      head_repository: { full_name: "silvermoon-work/ipab" },
                    });
                  }
                  return undefined;
                },
              }),
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /changed during verification/,
      );

      // Dirty worktree rejected
      await writeFile(join(repo.pkgDir, "untracked.txt"), "dirty\n", "utf8");
      await assert.rejects(
        () =>
          checkPublishContext(
            repo.pkgDir,
            createBasePublishEnv({ sha: repo.releaseSha }),
            ["ci.yaml", "release-validation.yaml"],
            {
              fetch: fetchImpl,
              packageManager: pm,
              git: repo.git,
              autoFetchReleaseRefs: false,
            },
          ),
        /Commit or remove tracked changes and untracked files/,
      );
    });
  });

  test("CLI entrypoint handles --help and fails closed outside GitHub Actions", async () => {
    const helpRes = spawnSync(process.execPath, [GATE_SCRIPT, "--help"], {
      encoding: "utf8",
      shell: false,
      env: createCleanGitEnv(),
    });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /release-branch-only npm publish gate/i);

    let stderr = "";
    const code = await main(
      [
        "check",
        "--workflow",
        "ci.yaml",
        "--workflow",
        "release-validation.yaml",
      ],
      {
        env: {},
        stderr: {
          write(chunk) {
            stderr += String(chunk);
          },
        },
      },
    );
    assert.equal(code, 1);
    assert.match(stderr, /prepublishOnly hook in GitHub Actions/);

    let badArgErr = "";
    const badArgCode = await main(["check", "--workflow", "--bad"], {
      stderr: {
        write(chunk) {
          badArgErr += String(chunk);
        },
      },
    });
    assert.equal(badArgCode, 1);
    assert.match(badArgErr, /Expected a workflow filename/);
  });

  test("Counterexample 9: ci.yaml and release-validation.yaml satisfy workflow structural contracts", async () => {
    function escapeRegExp(str) {
      return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }

    function stripShellComments(runText) {
      if (typeof runText !== "string") return "";
      return runText
        .split(/\r?\n/)
        .map((line) => line.replace(/(^|\s)#.*$/, "$1"))
        .join("\n");
    }

    function hasExactPnpmScript(runText, scriptName) {
      if (typeof runText !== "string") return false;
      const activeRun = stripShellComments(runText);
      return new RegExp(
        `(?:^|[\\s;&|])pnpm\\s+${escapeRegExp(scriptName)}(?=$|[\\s;&|])`,
        "m",
      ).test(activeRun);
    }

    function collectStepRuns(job) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      return steps
        .map((step) => (typeof step?.run === "string" ? step.run : ""))
        .join("\n");
    }

    function normalizeNeeds(needs) {
      if (Array.isArray(needs)) return needs;
      if (typeof needs === "string") return [needs];
      return [];
    }

    function suiteStepExecutesScript(job, suiteName, scriptName) {
      const matrixSuites = job?.strategy?.matrix?.suite;
      if (!Array.isArray(matrixSuites) || !matrixSuites.includes(suiteName)) {
        return false;
      }
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const eqRe = new RegExp(`matrix\\.suite\\s*==\\s*['"]${suiteName}['"]`);
      const neqStaticRe = /matrix\.suite\s*!=\s*['"]static['"]/;
      const caseBranchRe = new RegExp(
        `(?:^|\\n)\\s*${escapeRegExp(suiteName)}\\)\\s*([\\s\\S]*?);;`,
      );
      return steps.some((step) => {
        if (typeof step?.run !== "string") return false;
        const cond = typeof step.if === "string" ? step.if : "";
        if (eqRe.test(cond)) {
          return hasExactPnpmScript(step.run, scriptName);
        }
        if (suiteName !== "static" && (cond === "" || neqStaticRe.test(cond))) {
          const match = caseBranchRe.exec(stripShellComments(step.run));
          if (match) {
            return hasExactPnpmScript(match[1], scriptName);
          }
        }
        return false;
      });
    }

    function assertAggregateFailurePropagation(
      workflowName,
      jobName,
      job,
      requiredJobs,
    ) {
      assert.ok(job, `${workflowName} missing aggregate job: ${jobName}`);
      const jobIf = typeof job.if === "string" ? job.if.trim() : "";
      assert.ok(
        /^(?:\$\{\{\s*always\(\)\s*\}\}|always\(\))$/.test(jobIf),
        `${workflowName} ${jobName} must declare if: always()`,
      );
      const declaredNeeds = normalizeNeeds(job.needs);
      for (const jobId of requiredJobs) {
        assert.ok(
          declaredNeeds.includes(jobId),
          `${workflowName} ${jobName}.needs must include ${jobId}`,
        );
      }

      const steps = Array.isArray(job.steps) ? job.steps : [];
      const gateStep = steps.find(
        (step) =>
          typeof step?.run === "string" &&
          /(?:^|[\s;&|])exit\s+1(?=$|[\s;&|])/m.test(
            stripShellComments(step.run),
          ),
      );
      assert.ok(
        gateStep,
        `${workflowName} ${jobName} must contain a step that exits 1 on failure`,
      );

      const env =
        gateStep.env && typeof gateStep.env === "object" ? gateStep.env : {};
      const runText = stripShellComments(gateStep.run);

      for (const jobId of requiredJobs) {
        const needsExprRe = new RegExp(
          `\\$\\{\\{\\s*needs\\.${escapeRegExp(jobId)}\\.result\\s*\\}\\}`,
        );
        const mappedEnvVars = Object.entries(env)
          .filter(([, val]) => typeof val === "string" && needsExprRe.test(val))
          .map(([key]) => key);

        const checkedViaEnv = mappedEnvVars.some((envVar) =>
          new RegExp(
            `["']?\\$(?:${escapeRegExp(envVar)}|\\{${escapeRegExp(envVar)}\\})["']?\\s*!=\\s*["']?success["']?`,
          ).test(runText),
        );
        const checkedDirectly = new RegExp(
          `\\$\\{\\{\\s*needs\\.${escapeRegExp(jobId)}\\.result\\s*\\}\\}["']?\\s*!=\\s*["']?success["']?`,
        ).test(runText);

        assert.ok(
          checkedViaEnv || checkedDirectly,
          `${workflowName} ${jobName} must check needs.${jobId}.result != success and exit 1`,
        );
      }
    }

    function assertWorkflowContracts({ ci, releaseValidation }) {
      const ciJobs = ci?.jobs ?? {};
      const requiredCiJobs = [
        "check",
        "check-windows",
        "compatibility",
        "e2e-core",
      ];
      for (const jobId of requiredCiJobs) {
        assert.ok(ciJobs[jobId], `ci.yaml missing required job: ${jobId}`);
      }
      assert.ok(
        hasExactPnpmScript(
          collectStepRuns(ciJobs["e2e-core"]),
          "test-e2e-core",
        ),
        "ci.yaml e2e-core job must execute `pnpm test-e2e-core`",
      );
      assertAggregateFailurePropagation(
        "ci.yaml",
        "ci-verification",
        ciJobs["ci-verification"],
        requiredCiJobs,
      );

      const rvJobs = releaseValidation?.jobs ?? {};
      const requiredRvJobs = [
        "evidence",
        "full",
        "native-windows",
        "native-macos",
      ];
      for (const jobId of requiredRvJobs) {
        assert.ok(
          rvJobs[jobId],
          `release-validation.yaml missing required job: ${jobId}`,
        );
      }
      assert.ok(
        suiteStepExecutesScript(rvJobs.full, "static", "test-scripts"),
        "release-validation.yaml full job static suite must execute pnpm test-scripts",
      );
      assert.ok(
        suiteStepExecutesScript(rvJobs.full, "cli", "test-e2e"),
        "release-validation.yaml full job cli suite must execute exact pnpm test-e2e (not test-e2e-core)",
      );
      assert.ok(
        suiteStepExecutesScript(rvJobs.full, "workspace", "test-package-smoke"),
        "release-validation.yaml full job workspace suite must execute pnpm test-package-smoke",
      );

      for (const [jobId, expectedOs] of [
        ["native-windows", "windows-latest"],
        ["native-macos", "macos-15-intel"],
      ]) {
        const job = rvJobs[jobId];
        assert.equal(
          job["runs-on"],
          expectedOs,
          `release-validation.yaml ${jobId} must run on ${expectedOs}`,
        );
        const runs = collectStepRuns(job);
        assert.ok(
          hasExactPnpmScript(runs, "test-e2e"),
          `release-validation.yaml ${jobId} must execute exact pnpm test-e2e (not test-e2e-core)`,
        );
        assert.ok(
          hasExactPnpmScript(runs, "test-package-smoke"),
          `release-validation.yaml ${jobId} must execute pnpm test-package-smoke`,
        );
      }
      assertAggregateFailurePropagation(
        "release-validation.yaml",
        "release-verification",
        rvJobs["release-verification"],
        requiredRvJobs,
      );
    }

    const ciRaw = await readFile(
      join(REPO_ROOT, ".github", "workflows", "ci.yaml"),
      "utf8",
    );
    const rvRaw = await readFile(
      join(REPO_ROOT, ".github", "workflows", "release-validation.yaml"),
      "utf8",
    );
    const ci = parseWorkflowYaml(ciRaw);
    const releaseValidation = parseWorkflowYaml(rvRaw);

    // Real workflows must pass
    assertWorkflowContracts({ ci, releaseValidation });

    // Counterexample A: dropping native-windows job must fail
    const missingNativeWin = structuredClone(releaseValidation);
    delete missingNativeWin.jobs["native-windows"];
    assert.throws(
      () =>
        assertWorkflowContracts({ ci, releaseValidation: missingNativeWin }),
      /missing required job: native-windows/,
    );

    // Counterexample B: omitting native-macos from release-verification.needs must fail
    const omittedNeed = structuredClone(releaseValidation);
    omittedNeed.jobs["release-verification"].needs = [
      "evidence",
      "full",
      "native-windows",
    ];
    assert.throws(
      () => assertWorkflowContracts({ ci, releaseValidation: omittedNeed }),
      /release-verification\.needs must include native-macos/,
    );

    // Counterexample C: removing test-scripts from release-validation.yaml full job must fail
    const missingTestScripts = structuredClone(releaseValidation);
    missingTestScripts.jobs.full.steps = missingTestScripts.jobs.full.steps.map(
      (s) =>
        typeof s.run === "string"
          ? { ...s, run: s.run.replaceAll("pnpm test-scripts", "") }
          : s,
    );
    assert.throws(
      () =>
        assertWorkflowContracts({ ci, releaseValidation: missingTestScripts }),
      /must execute pnpm test-scripts/,
    );

    // Counterexample D: omitting e2e-core from ci.yaml ci-verification.needs must fail
    const omittedCiE2e = structuredClone(ci);
    omittedCiE2e.jobs["ci-verification"].needs = [
      "check",
      "check-windows",
      "compatibility",
    ];
    assert.throws(
      () => assertWorkflowContracts({ ci: omittedCiE2e, releaseValidation }),
      /ci-verification\.needs must include e2e-core/,
    );

    // Counterexample E: mutating `pnpm test-e2e` to `pnpm test-e2e-core` in full job (cli suite) must fail
    const downgradedFullE2e = structuredClone(releaseValidation);
    downgradedFullE2e.jobs.full.steps = downgradedFullE2e.jobs.full.steps.map(
      (s) =>
        typeof s.run === "string"
          ? {
              ...s,
              run: s.run.replaceAll("pnpm test-e2e", "pnpm test-e2e-core"),
            }
          : s,
    );
    assert.throws(
      () =>
        assertWorkflowContracts({ ci, releaseValidation: downgradedFullE2e }),
      /full job cli suite must execute exact pnpm test-e2e/,
    );

    // Counterexample F: mutating `pnpm test-e2e` to `pnpm test-e2e-core` in native-windows must fail
    const downgradedNativeE2e = structuredClone(releaseValidation);
    downgradedNativeE2e.jobs["native-windows"].steps = downgradedNativeE2e.jobs[
      "native-windows"
    ].steps.map((s) =>
      typeof s.run === "string"
        ? { ...s, run: s.run.replaceAll("pnpm test-e2e", "pnpm test-e2e-core") }
        : s,
    );
    assert.throws(
      () =>
        assertWorkflowContracts({ ci, releaseValidation: downgradedNativeE2e }),
      /native-windows must execute exact pnpm test-e2e/,
    );

    // Counterexample G: keeping needs in ci-verification but dropping needs.e2e-core.result failure check must fail
    const droppedCiPropagation = structuredClone(ci);
    droppedCiPropagation.jobs["ci-verification"].steps =
      droppedCiPropagation.jobs["ci-verification"].steps.map((s) =>
        typeof s.run === "string"
          ? {
              ...s,
              run: s.run.replace(
                /\s*\|\|\s*\[\s*"\$E2E_CORE_RESULT"\s*!=\s*success\s*\]/,
                "",
              ),
            }
          : s,
      );
    assert.throws(
      () =>
        assertWorkflowContracts({
          ci: droppedCiPropagation,
          releaseValidation,
        }),
      /ci-verification must check needs\.e2e-core\.result != success/,
    );

    // Counterexample H: keeping needs in release-verification but dropping needs.native-macos.result check must fail
    const droppedRvPropagation = structuredClone(releaseValidation);
    droppedRvPropagation.jobs["release-verification"].steps =
      droppedRvPropagation.jobs["release-verification"].steps.map((s) =>
        typeof s.run === "string"
          ? {
              ...s,
              run: s.run.replace(
                /\s*\|\|\s*\[\s*"\$NATIVE_MACOS_RESULT"\s*!=\s*success\s*\]/,
                "",
              ),
            }
          : s,
      );
    assert.throws(
      () =>
        assertWorkflowContracts({
          ci,
          releaseValidation: droppedRvPropagation,
        }),
      /release-verification must check needs\.native-macos\.result != success/,
    );

    // Counterexample I: removing `cli` from full job's strategy.matrix.suite must fail
    const missingCliSuite = structuredClone(releaseValidation);
    missingCliSuite.jobs.full.strategy.matrix.suite =
      missingCliSuite.jobs.full.strategy.matrix.suite.filter(
        (suite) => suite !== "cli",
      );
    assert.throws(
      () => assertWorkflowContracts({ ci, releaseValidation: missingCliSuite }),
      /full job cli suite must execute exact pnpm test-e2e/,
    );

    // Counterexample J: removing `if: always()` from ci-verification must fail
    const missingCiAlways = structuredClone(ci);
    delete missingCiAlways.jobs["ci-verification"].if;
    assert.throws(
      () => assertWorkflowContracts({ ci: missingCiAlways, releaseValidation }),
      /ci-verification must declare if: always\(\)/,
    );

    // Counterexample K: commenting out `pnpm test-e2e` as `# pnpm test-e2e` must fail
    const commentedFullE2e = structuredClone(releaseValidation);
    commentedFullE2e.jobs.full.steps = commentedFullE2e.jobs.full.steps.map(
      (s) =>
        typeof s.run === "string"
          ? {
              ...s,
              run: s.run.replaceAll("pnpm test-e2e", "# pnpm test-e2e"),
            }
          : s,
    );
    assert.throws(
      () =>
        assertWorkflowContracts({ ci, releaseValidation: commentedFullE2e }),
      /full job cli suite must execute exact pnpm test-e2e/,
    );
  });
});

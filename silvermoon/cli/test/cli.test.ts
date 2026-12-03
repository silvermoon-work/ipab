import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BuiltinManifest } from "../src/builtins.js";
import { parseArgs, runCli } from "../src/cli.js";
import { normalizeInspectPath, type InspectResult } from "../src/inspect.js";
import { ensureBuiltins, type IpabRunner } from "../src/ipab-bridge.js";
import {
  buildProgressiveReport,
  formatProgressiveReport,
} from "../src/report.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "silvermoon-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

function fakeManifest(suffix = "v1"): BuiltinManifest {
  return {
    checkRunner: {
      file: "app.check-runner.car",
      cid: `bafyrunner${suffix}`,
      localName: ".silvermoon/apps/check",
    },
    projectCheck: {
      file: "check.project.car",
      cid: `bafyproject${suffix}`,
      localName: ".silvermoon/checks/project",
    },
    ideaCheck: {
      file: "check.idea.car",
      cid: `bafyidea${suffix}`,
      localName: ".silvermoon/checks/idea",
    },
    commitCheck: {
      file: "check.commit.car",
      cid: `bafycommit${suffix}`,
      localName: ".silvermoon/checks/commit",
    },
    ideaTemplate: {
      file: "template.idea.car",
      cid: `bafytemplate${suffix}`,
      localName: ".silvermoon/templates/idea",
    },
    silvermoonSkill: {
      file: "skill.silvermoon.car",
      cid: `bafyskill${suffix}`,
      localName: ".silvermoon/skills/silvermoon",
    },
  };
}

function createFakeIpabRunner(localNames: Map<string, string>): {
  runner: IpabRunner;
  calls: readonly string[][];
} {
  const calls: string[][] = [];
  const runner: IpabRunner = {
    run(args) {
      calls.push([...args]);
      if (args[0] === "--swarm" && args[2] === "--json" && args[3] === "get") {
        const uri = args[4]!;
        const name = uri.replace(/^ipab:\/\/local\//, "");
        const cid = localNames.get(name);
        if (!cid)
          return Promise.resolve({ code: 1, stdout: "", stderr: "Not found" });
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({ cid }),
          stderr: "",
        });
      }
      if (args[0] === "bundle" && args[1] === "import") {
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (args[0] === "--swarm" && args[2] === "publish") {
        const name = args[3]!;
        const cid = args[4]!;
        const expectIdx = args.indexOf("--expect");
        if (expectIdx !== -1) {
          const expected = args[expectIdx + 1]!;
          if (localNames.get(name) !== expected) {
            return Promise.resolve({
              code: 1,
              stdout: "",
              stderr: "CAS mismatch",
            });
          }
        }
        localNames.set(name, cid);
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (args[0] === "exec") {
        return Promise.resolve({
          code: 0,
          stdout: "",
          stderr: "",
        });
      }
      if (args[0] === "--json" && args[1] === "history" && args[2] === "list") {
        return Promise.resolve({
          code: 0,
          stdout: JSON.stringify({
            items: [{ outputCid: "bafyoutput123" }],
          }),
          stderr: "",
        });
      }
      return Promise.resolve({ code: 0, stdout: "", stderr: "" });
    },
  };
  return { runner, calls };
}

describe("silvermoon CLI shell", { tags: ["unit"] }, () => {
  it("injects built-ins lazily, stays idempotent, upgrades owned names, and never overwrites user conflicts", async () => {
    const stateDir = await makeTempDir();
    const localNames = new Map<string, string>();
    const { runner } = createFakeIpabRunner(localNames);

    const v1 = fakeManifest("v1");
    const first = await ensureBuiltins({
      manifest: v1,
      runner,
      stateDir,
      carPathOf: (asset) => `/cars/${asset.file}`,
    });
    expect(first.injected).toHaveLength(6);
    expect(first.skippedConflicts).toHaveLength(0);
    expect(localNames.get(".silvermoon/checks/project")).toBe("bafyprojectv1");

    // Second run is a pure no-op
    const second = await ensureBuiltins({
      manifest: v1,
      runner,
      stateDir,
      carPathOf: (asset) => `/cars/${asset.file}`,
    });
    expect(second.unchanged).toHaveLength(6);
    expect(second.injected).toHaveLength(0);

    // User modifies one local Name manually; upgrade must preserve it while updating owned ones
    localNames.set(".silvermoon/checks/project", "bafyusercustom");
    const v2 = fakeManifest("v2");
    const upgraded = await ensureBuiltins({
      manifest: v2,
      runner,
      stateDir,
      carPathOf: (asset) => `/cars/${asset.file}`,
    });
    expect(upgraded.updated).toHaveLength(5);
    expect(upgraded.skippedConflicts).toEqual([
      {
        key: "projectCheck",
        localName: ".silvermoon/checks/project",
        existingCid: "bafyusercustom",
        expectedCid: "bafyprojectv2",
      },
    ]);
    expect(localNames.get(".silvermoon/checks/project")).toBe("bafyusercustom");
    expect(localNames.get(".silvermoon/checks/commit")).toBe("bafycommitv2");
  });

  it("renders a compact progressive report and returns exit code 1 on business failure", async () => {
    const stateDir = await makeTempDir();
    const localNames = new Map<string, string>();
    const { runner } = createFakeIpabRunner(localNames);
    const enc = new TextEncoder();

    const fakeReader = (
      cid: string,
      path: string | undefined,
    ): Promise<InspectResult> => {
      if (path === "result.json") {
        return Promise.resolve({
          kind: "file",
          cid,
          path,
          bytes: enc.encode(
            JSON.stringify({
              check: "check",
              checkpoint: "pre-commit",
              pass: false,
              problems: [
                {
                  code: "pre-commit-hook-configured",
                  context: { message: "Missing pre-commit hook." },
                },
              ],
            }),
          ),
        });
      }
      if (path === "check/check.yaml") {
        return Promise.resolve({
          kind: "file",
          cid,
          path,
          bytes: enc.encode(
            [
              "name: Silvermoon Project Check",
              "checkpoints:",
              "  - id: pre-commit",
              "    title: Pre-commit Hook",
              "    instructions:",
              "      path: instructions/pre-commit.md",
              "    rules:",
              "      - code: pre-commit-hook-configured",
              "        description: Must invoke silvermoon check-changes --staged.",
            ].join("\n"),
          ),
        });
      }
      return Promise.resolve({
        kind: "directory",
        cid,
        path: path ?? "",
        entries: [{ name: "result.json", type: "file", cid: "bafyres" }],
      });
    };

    const report = await buildProgressiveReport("bafyoutput123", {
      stateDir,
      reader: fakeReader,
    });
    expect(report.checkName).toBe("Silvermoon Project Check");
    expect(report.pass).toBe(false);
    expect(report.inspectPaths).toEqual([
      "check/instructions/pre-commit.md",
      "check/check.yaml",
      "result.json",
    ]);

    const rendered = formatProgressiveReport(report);
    expect(rendered).toContain("Silvermoon Project Check [FAIL]");
    expect(rendered).toContain("pre-commit-hook-configured");
    expect(rendered).toContain(
      "silvermoon inspect bafyoutput123 check/instructions/pre-commit.md",
    );

    let out = "";
    let err = "";
    const exitCode = await runCli(
      ["check-changes", "--staged", "--state-dir", stateDir],
      {
        io: {
          out: (t) => {
            out += t;
          },
          err: (t) => {
            err += t;
          },
        },
        manifest: fakeManifest("v1"),
        runner,
        carPathOf: (asset) => `/cars/${asset.file}`,
        inspectReader: fakeReader,
      },
    );
    expect(exitCode).toBe(1);
    expect(err).toBe("");
    expect(out).toContain("Silvermoon Project Check [FAIL]");

    // inspect subcommand reads relative path cleanly
    let inspectOut = "";
    const inspectCode = await runCli(
      ["inspect", "bafyoutput123", "result.json", "--state-dir", stateDir],
      {
        io: {
          out: (t) => {
            inspectOut += t;
          },
          err: () => {},
        },
        inspectReader: fakeReader,
      },
    );
    expect(inspectCode).toBe(0);
    expect(JSON.parse(inspectOut)).toMatchObject({
      checkpoint: "pre-commit",
      pass: false,
    });
  });

  it("validates CLI arguments and inspect relative paths", () => {
    expect(parseArgs(["check-project", "--json"]).command).toBe(
      "check-project",
    );
    expect(() => parseArgs(["check-project", "--unknown"])).toThrow(/Unknown/);
    expect(normalizeInspectPath("/check/instructions/branch.md/")).toBe(
      "check/instructions/branch.md",
    );
    expect(() => normalizeInspectPath("../secret")).toThrow();
  });
});

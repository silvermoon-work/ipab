import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  builtinCarPath,
  builtinsDirectory,
  loadBuiltinManifest,
  type BuiltinManifest,
} from "../src/builtins.js";
import { parseArgs, runCli } from "../src/cli.js";
import {
  inspectCidPath,
  normalizeInspectPath,
  type InspectResult,
} from "../src/inspect.js";
import {
  createProcessIpabRunner,
  defaultIpabStateDir,
  ensureBuiltins,
  resolveBundledIpabMain,
  type IpabRunner,
} from "../src/ipab-bridge.js";
import {
  buildProgressiveReport,
  formatProgressiveReport,
} from "../src/report.js";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  delete process.env.TASK_CONTENT_CONFIG;
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(
    join(await realpath(tmpdir()), "silvermoon-cli-test-"),
  );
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
          stdout: JSON.stringify({
            cid,
            ...(name.includes("commit") ? { targetCid: `art-${cid}` } : {}),
          }),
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
          const prev = localNames.get(name);
          const expectedPrev =
            prev && name.includes("commit") ? `art-${prev}` : prev;
          if (expectedPrev !== expected) {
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

describe("silvermoon CLI shell", { tags: ["unit"], timeout: 30_000 }, () => {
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
    expect(parseArgs(["--help"]).flags.get("--help")).toBe(true);
    expect(parseArgs(["-h"]).flags.get("--help")).toBe(true);
    expect(parseArgs(["-v"]).flags.get("--version")).toBe(true);
    expect(parseArgs(["check-changes", "--commit", "--worktree"]).command).toBe(
      "check-changes",
    );
    expect(() => parseArgs(["check-project", "--repo"])).toThrow(/requires/);
    expect(() => parseArgs(["check-project", "--unknown"])).toThrow(/Unknown/);
    expect(normalizeInspectPath(undefined)).toBe("");
    expect(normalizeInspectPath("  /  ")).toBe("");
    expect(normalizeInspectPath("/check/instructions/branch.md/")).toBe(
      "check/instructions/branch.md",
    );
    expect(() => normalizeInspectPath("../secret")).toThrow();
  });

  it("loads built-in manifest, resolves paths, and handles bridge error paths", async () => {
    const dir = await makeTempDir();
    const manifest = fakeManifest("v1");
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
    expect(await loadBuiltinManifest(dir)).toEqual(manifest);
    expect(builtinsDirectory()).toContain("builtins");
    expect(builtinCarPath(manifest.checkRunner)).toContain(
      "app.check-runner.car",
    );

    expect(defaultIpabStateDir({ IPAB_STATE_DIR: dir })).toBe(dir);
    expect(defaultIpabStateDir({})).toContain("ipab");
    expect(resolveBundledIpabMain()).toContain("main.js");

    const script = join(dir, "echo.mjs");
    await writeFile(
      script,
      "process.stdout.write(process.argv.slice(2).join(','));\n",
    );
    const procRunner = createProcessIpabRunner(script);
    const procRes = await procRunner.run(["a", "b"], {
      stateDir: dir,
      stdin: "hi",
    });
    expect(procRes.code).toBe(0);
    expect(procRes.stdout).toContain("--state-dir");

    // Import failure
    await expect(
      ensureBuiltins({
        manifest,
        stateDir: dir,
        carPathOf: (a) => a.file,
        runner: {
          run: (args) =>
            Promise.resolve(
              args[0] === "bundle"
                ? { code: 1, stdout: "", stderr: "import boom" }
                : { code: 1, stdout: "", stderr: "missing" },
            ),
        },
      }),
    ).rejects.toThrow(/import boom/);

    // Publish failure on new entry
    await expect(
      ensureBuiltins({
        manifest,
        stateDir: dir,
        carPathOf: (a) => a.file,
        runner: {
          run: (args) =>
            Promise.resolve(
              args[0] === "bundle"
                ? { code: 0, stdout: "", stderr: "" }
                : args[2] === "publish"
                  ? { code: 1, stdout: "", stderr: "publish boom" }
                  : { code: 1, stdout: "", stderr: "missing" },
            ),
        },
      }),
    ).rejects.toThrow(/publish boom/);

    // Update failure on owned entry
    const localNames = new Map<string, string>();
    const { runner: okRunner } = createFakeIpabRunner(localNames);
    await ensureBuiltins({
      manifest,
      stateDir: dir,
      carPathOf: (a) => a.file,
      runner: okRunner,
    });
    await expect(
      ensureBuiltins({
        manifest: fakeManifest("v2"),
        stateDir: dir,
        carPathOf: (a) => a.file,
        runner: {
          run: (args) => {
            if (args[2] === "publish")
              return Promise.resolve({
                code: 1,
                stdout: "",
                stderr: "cas boom",
              });
            return okRunner.run(args);
          },
        },
      }),
    ).rejects.toThrow(/cas boom/);
  });

  it("inspects real UnixFS directory and file entries from local IpfsStore", async () => {
    const dir = await makeTempDir();
    const storeDir = join(dir, "store");
    const stateDir = join(dir, "state");
    const cfgPath = join(dir, "content.json");
    await writeFile(
      cfgPath,
      JSON.stringify({ backend: "local", dataDir: storeDir }),
    );
    process.env.TASK_CONTENT_CONFIG = cfgPath;

    const manifest = await loadBuiltinManifest(
      fileURLToPath(new URL("../dist/builtins", import.meta.url)),
    );
    const carPath = join(
      fileURLToPath(new URL("../dist/builtins", import.meta.url)),
      manifest.projectCheck.file,
    );
    const procRunner = createProcessIpabRunner();
    const imported = await procRunner.run(["bundle", "import", carPath], {
      stateDir,
    });
    expect(imported.code, imported.stderr).toBe(0);

    const rootDir = await inspectCidPath(manifest.projectCheck.cid, undefined, {
      stateDir,
    });
    expect(rootDir.kind).toBe("directory");
    if (rootDir.kind === "directory") {
      expect(rootDir.entries.some((e) => e.name === "check.yaml")).toBe(true);
      expect(
        rootDir.entries.some(
          (e) => e.name === "instructions" && e.type === "directory",
        ),
      ).toBe(true);
    }

    const fileNode = await inspectCidPath(
      manifest.projectCheck.cid,
      "instructions/pre-commit.md",
      { stateDir, signal: new AbortController().signal },
    );
    expect(fileNode.kind).toBe("file");
    if (fileNode.kind === "file") {
      expect(new TextDecoder().decode(fileNode.bytes)).toContain(
        "silvermoon check-changes --staged",
      );
    }
  });

  it("handles all CLI commands, flags, error paths, and report fallbacks", async () => {
    const stateDir = await makeTempDir();
    const localNames = new Map<string, string>();
    const { runner } = createFakeIpabRunner(localNames);
    const enc = new TextEncoder();

    const run = (
      argv: readonly string[],
      extra: Partial<Parameters<typeof runCli>[1]> = {},
    ) => {
      let out = "";
      let err = "";
      return runCli(argv, {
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
        carPathOf: (a) => a.file,
        ...extra,
      }).then((code) => ({ code, out, err }));
    };

    expect((await run(["--help"])).code).toBe(0);
    expect((await run(["--version"])).out.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect((await run(["--bad"])).code).toBe(2);
    expect((await run(["unknown-cmd"])).code).toBe(2);
    expect((await run(["inspect"])).code).toBe(2);
    expect((await run(["check-idea"])).code).toBe(2);

    // Directory inspect plain and --json
    const dirReader = (): Promise<InspectResult> =>
      Promise.resolve({
        kind: "directory",
        cid: "bafydir",
        path: "",
        entries: [
          { name: "check", type: "directory", cid: "bafyc" },
          { name: "result.json", type: "file", cid: "bafyr" },
        ],
      });
    const dirPlain = await run(["inspect", "bafydir"], {
      inspectReader: dirReader,
    });
    expect(dirPlain.code).toBe(0);
    expect(dirPlain.out).toContain("check/\nresult.json\n");
    const dirJson = await run(["inspect", "bafydir", "--json"], {
      inspectReader: dirReader,
    });
    expect(dirJson.code).toBe(0);
    expect(JSON.parse(dirJson.out)).toMatchObject({ kind: "directory" });

    // Passing check-project with --json, check-idea, check-changes (--allow-delete, --snapshot)
    const passReader = (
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
              checkpoint: "branch",
              pass: true,
            }),
          ),
        });
      }
      return Promise.reject(new Error("no spec"));
    };
    const projRes = await run(
      ["check-project", "--repo", stateDir, "--state-dir", stateDir, "--json"],
      { inspectReader: passReader },
    );
    expect(projRes.code).toBe(0);
    expect(JSON.parse(projRes.out)).toMatchObject({
      pass: true,
      checkpoint: "branch",
    });

    // Conflict warning on stderr when local name is user-owned
    localNames.set(".silvermoon/checks/idea", "bafycustom");
    const ideaRes = await run(
      ["check-idea", "202612031200abcd", "--state-dir", stateDir],
      {
        manifest: fakeManifest("v2"),
        inspectReader: passReader,
      },
    );
    expect(ideaRes.code).toBe(0);
    expect(ideaRes.err).toContain("Warning:");

    const changesRes = await run(
      [
        "check-changes",
        "--snapshot",
        "HEAD",
        "--allow-delete",
        "202612031200abcd",
        "--state-dir",
        stateDir,
      ],
      { inspectReader: passReader },
    );
    expect(changesRes.code).toBe(0);

    // create-idea success and failure
    const createOk = await run(
      [
        "create-idea",
        "202612031200abcd",
        "--repo",
        stateDir,
        "--language",
        "zh-CN",
        "--at",
        "2026-12-03T12:00:00.000Z",
        "--state-dir",
        stateDir,
      ],
      {},
    );
    expect(createOk.code).toBe(0);
    expect(createOk.out).toContain("Created Idea 202612031200abcd");

    const createFail = await run(["create-idea", "--state-dir", stateDir], {
      runner: {
        run: (args) =>
          args.includes("templates")
            ? Promise.resolve({ code: 1, stdout: "", stderr: "render fail" })
            : runner.run(args),
      },
    });
    expect(createFail.code).toBe(1);
    expect(createFail.err).toContain("render fail");

    // exec failure, history failure, and missing outputCid
    const execFail = await run(["check-project", "--state-dir", stateDir], {
      runner: {
        run: (args) =>
          args[0] === "exec"
            ? Promise.resolve({ code: 1, stdout: "", stderr: "exec fail" })
            : runner.run(args),
      },
    });
    expect(execFail.code).toBe(1);

    const histFail = await run(["check-project", "--state-dir", stateDir], {
      runner: {
        run: (args) =>
          args[1] === "history"
            ? Promise.resolve({ code: 1, stdout: "", stderr: "hist fail" })
            : runner.run(args),
      },
    });
    expect(histFail.code).toBe(1);

    const noOutput = await run(["check-project", "--state-dir", stateDir], {
      runner: {
        run: (args) =>
          args[1] === "history"
            ? Promise.resolve({
                code: 0,
                stdout: JSON.stringify({ items: [{}] }),
                stderr: "",
              })
            : runner.run(args),
      },
    });
    expect(noOutput.code).toBe(1);

    // Report error when result.json is not a file + context without message
    await expect(
      buildProgressiveReport("bafydir", { stateDir, reader: dirReader }),
    ).rejects.toThrow(/Expected result\.json file/);
    const jsonCtx = formatProgressiveReport({
      outputCid: "bafy1",
      checkName: "Check",
      checkpoint: "cp",
      pass: false,
      problems: [{ code: "err", context: { count: 2 } }],
      inspectPaths: ["result.json"],
    });
    expect(jsonCtx).toContain('{"count":2}');

    // Built main.js --version smoke
    const mainJs = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    const binRes = await execFileAsync(process.execPath, [mainJs, "--version"]);
    expect(binRes.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);

    // Additional branch coverage: default worktree/commit snapshots, caught runtime error, malformed get JSON
    expect(
      (
        await run(["check-changes", "--state-dir", stateDir], {
          inspectReader: passReader,
        })
      ).code,
    ).toBe(0);
    expect(
      (
        await run(["check-changes", "--commit", "--state-dir", stateDir], {
          inspectReader: passReader,
        })
      ).code,
    ).toBe(0);
    expect(
      (
        await run(["inspect", "bafyerr"], {
          inspectReader: () => Promise.reject(new Error("boom")),
        })
      ).code,
    ).toBe(1);
    expect(
      (
        await run(["inspect", "bafyerr"], {
          inspectReader: () => Promise.reject(new Error("")),
        })
      ).code,
    ).toBe(1);
    expect(
      (
        await run(["check-project", "--state-dir", stateDir], {
          runner: {
            run: (args) =>
              args[0] === "exec"
                ? Promise.resolve({ code: 1, stdout: "", stderr: "" })
                : runner.run(args),
          },
        })
      ).code,
    ).toBe(1);
    expect(
      (
        await run(["check-project", "--state-dir", stateDir], {
          runner: {
            run: (args) =>
              args[0] === "exec"
                ? Promise.resolve({ code: 1, stdout: "out err", stderr: "" })
                : runner.run(args),
          },
        })
      ).code,
    ).toBe(1);
    const noCtx = formatProgressiveReport({
      outputCid: "bafy2",
      checkName: "Check",
      checkpoint: "cp",
      pass: false,
      problems: [{ code: "bare-err" }],
      inspectPaths: ["result.json"],
    });
    expect(noCtx).toContain("- bare-err\n");

    // Malformed JSON from `ipab get`, empty state file, and empty stderr failureDetail
    const emptyStateDir = await makeTempDir();
    await writeFile(join(emptyStateDir, "silvermoon-injected.json"), "{}");
    const badJsonRes = await ensureBuiltins({
      manifest: fakeManifest("v3"),
      stateDir: emptyStateDir,
      runner: {
        run: (args) => {
          if (args[3] === "get")
            return Promise.resolve({
              code: 0,
              stdout: args[4]?.includes("project") ? "{}" : "not-json",
              stderr: "",
            });
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      },
    });
    expect(badJsonRes.injected).toHaveLength(6);

    await expect(
      ensureBuiltins({
        manifest: fakeManifest("v4"),
        stateDir: await makeTempDir(),
        carPathOf: (a) => a.file,
        runner: {
          run: (args) =>
            Promise.resolve(
              args[0] === "bundle"
                ? { code: 1, stdout: "", stderr: "" }
                : { code: 1, stdout: "", stderr: "" },
            ),
        },
      }),
    ).rejects.toThrow(/exit code 1/);

    await expect(
      ensureBuiltins({
        manifest: fakeManifest("v5"),
        stateDir: await makeTempDir(),
        carPathOf: (a) => a.file,
        runner: {
          run: (args) =>
            Promise.resolve(
              args[0] === "bundle"
                ? { code: 1, stdout: "stdout detail", stderr: "" }
                : { code: 1, stdout: "", stderr: "" },
            ),
        },
      }),
    ).rejects.toThrow(/stdout detail/);

    expect(
      defaultIpabStateDir({
        LOCALAPPDATA: emptyStateDir,
        XDG_DATA_HOME: emptyStateDir,
      }),
    ).toContain(emptyStateDir);

    const noStdinRunner = createProcessIpabRunner(mainJs);
    expect((await noStdinRunner.run(["--version"])).code).toBe(0);
  });
});

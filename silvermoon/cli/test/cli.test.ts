import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  computeRawCidV1,
  eventSchemaCid,
  legacyEventSchemaCid,
  trustedEventSchemas,
} from "@silvermoon-work/silvermoon-core";
import { CID } from "multiformats/cid";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DaemonClient } from "../../../apps/cli/src/daemon-client.js";
import { daemonClientEndpoint } from "../../../apps/cli/src/daemon.js";
import {
  builtinCarPath,
  builtinEventSchemaPath,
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
  ensureBuiltinEventSchemaBlocks,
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
let pendingSmoke: Promise<void> | undefined;

afterEach(async () => {
  if (pendingSmoke) {
    await Promise.allSettled([pendingSmoke]);
    pendingSmoke = undefined;
  }
  delete process.env.TASK_CONTENT_CONFIG;
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  await mkdir(resolve(".test-work"), { recursive: true });
  const dir = await mkdtemp(
    join(resolve(".test-work"), "silvermoon-cli-test-"),
  );
  tempDirs.push(dir);
  return dir;
}

function fakeManifest(suffix = "v1"): BuiltinManifest {
  return {
    checkRunner: {
      file: `app.check-runner.${suffix}.car`,
      cid: `bafyrunner${suffix}`,
      localName: ".silvermoon/apps/check",
    },
    projectCheck: {
      file: `check.project.${suffix}.car`,
      cid: `bafyproject${suffix}`,
      localName: ".silvermoon/checks/project",
    },
    ideaCheck: {
      file: `check.idea.${suffix}.car`,
      cid: `bafyidea${suffix}`,
      localName: ".silvermoon/checks/idea",
    },
    commitCheck: {
      file: `check.commit.${suffix}.car`,
      cid: `bafycommit${suffix}`,
      localName: ".silvermoon/checks/commit",
    },
    ideaTemplate: {
      file: `template.idea.${suffix}.car`,
      cid: `bafytemplate${suffix}`,
      localName: ".silvermoon/templates/idea",
    },
    silvermoonSkill: {
      file: `skill.silvermoon.${suffix}.car`,
      cid: `bafyskill${suffix}`,
      localName: ".silvermoon/skills/silvermoon",
    },
    eventSchemas: [],
    currentEventSchemaLocalName: ".silvermoon/schemas/events/current",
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
            cid: cid.startsWith("art-") ? cid.slice(4) : cid,
            targetCid: cid,
          }),
          stderr: "",
        });
      }
      if (args[0] === "bundle" && args[1] === "import") {
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      }
      if (args[3] === "fs" && args[4] === "stat") {
        const cid = localNames.get(args[5]!);
        return Promise.resolve(
          cid
            ? { code: 0, stdout: JSON.stringify({ cid }), stderr: "" }
            : { code: 1, stdout: "", stderr: "Not found" },
        );
      }
      if (args[3] === "fs" && args[4] === "set") {
        const name = args[5]!;
        const source = args[7]!;
        const suffix = /\.(v\d+)\.car$/.exec(source)?.[1] ?? "v1";
        const manifest = fakeManifest(suffix);
        const asset = [
          manifest.checkRunner,
          manifest.projectCheck,
          manifest.ideaCheck,
          manifest.commitCheck,
          manifest.ideaTemplate,
          manifest.silvermoonSkill,
        ].find((item) => source.endsWith(item.file));
        if (!asset)
          return Promise.resolve({
            code: 1,
            stdout: "",
            stderr: "Unknown mock source",
          });
        const cid = asset.cid;
        const expectIdx = args.indexOf("--expect");
        if (expectIdx !== -1) {
          const expected = args[expectIdx + 1]!;
          const prev = localNames.get(name);
          if (prev !== expected) {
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

describe(
  "built Silvermoon offline asset injection",
  { tags: ["release-e2e"], timeout: 90_000 },
  () => {
    it("D02: injects exact direct assets, preserves old raw baselines and user changes, and runs a real offline Check", () => {
      pendingSmoke = (async () => {
        const root = await makeTempDir(),
          stateDir = join(root, "state"),
          home = join(root, "home"),
          repo = join(root, "repo"),
          config = join(root, "content.json");
        await mkdir(join(repo, ".silvermoon"), { recursive: true });
        await mkdir(home);
        await writeFile(
          config,
          JSON.stringify({ backend: "local", dataDir: join(root, "blocks") }),
        );
        const env = {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          IPAB_STATE_DIR: stateDir,
          TASK_CONTENT_CONFIG: config,
        };
        await execFileAsync("git", ["init", "-q", "-b", "main"], {
          cwd: repo,
          env,
        });
        const hooks = join(root, "hooks");
        await mkdir(hooks);
        await execFileAsync(
          "git",
          [
            "-c",
            `core.hooksPath=${hooks}`,
            "-c",
            "user.name=Smoke",
            "-c",
            "user.email=smoke@example.invalid",
            "commit",
            "-q",
            "--allow-empty",
            "-m",
            "Offline fixture\n\nCo-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>",
          ],
          { cwd: repo, env },
        );
        const builtinDir = resolve("dist/builtins");
        const manifest = await loadBuiltinManifest(builtinDir);
        const silvermoon = createProcessIpabRunner(resolve("dist/main.js"));
        const ipab = createProcessIpabRunner(resolveBundledIpabMain());
        const run = async (
          runner: IpabRunner,
          args: string[],
          expected = 0,
        ) => {
          const result = await runner.run(args, { stateDir, env });
          expect(result.code, result.stderr).toBe(expected);
          return result;
        };
        const check = async (verifyOutput = false) => {
          const outcome = await run(
            silvermoon,
            ["check-project", "--repo", repo, "--json"],
            1,
          );
          const report = JSON.parse(outcome.stdout) as {
            outputCid: string;
            problems: Array<{ code: string }>;
          };
          expect(report.problems.map((problem) => problem.code)).toContain(
            "silvermoon-folder-config-file-valid",
          );
          if (!verifyOutput) return;
          const result = JSON.parse(
            (
              await run(silvermoon, [
                "inspect",
                report.outputCid,
                "result.json",
              ])
            ).stdout,
          ) as { pass: boolean };
          expect(result.pass).toBe(false);
          const rootEntry = JSON.parse(
            (await run(silvermoon, ["inspect", report.outputCid, "--json"]))
              .stdout,
          ) as { entries: Array<{ name: string; cid: string }> };
          expect(
            rootEntry.entries.find((entry) => entry.name === "check")?.cid,
          ).toBe(manifest.projectCheck.cid);
          const history = JSON.parse(
            (await run(ipab, ["--json", "history", "list", "--limit", "1"]))
              .stdout,
          ) as { items: Array<{ appCid: string; argv: string[] }> };
          expect(history.items[0]).toMatchObject({
            appCid: manifest.checkRunner.cid,
            argv: ["run", manifest.projectCheck.cid],
          });
        };
        try {
          for (const schema of manifest.eventSchemas) {
            const actual = await run(silvermoon, ["inspect", schema.cid]);
            expect(Buffer.from(actual.stdout)).toEqual(
              await readFile(builtinEventSchemaPath(schema, builtinDir)),
            );
          }
          await check(true);
          const assets = [
            manifest.checkRunner,
            manifest.projectCheck,
            manifest.ideaCheck,
            manifest.commitCheck,
            manifest.ideaTemplate,
            manifest.silvermoonSkill,
          ];
          for (const asset of assets) {
            const raw = JSON.parse(
              (
                await run(ipab, [
                  "--swarm",
                  "local",
                  "--json",
                  "fs",
                  "stat",
                  asset.localName,
                ])
              ).stdout,
            ) as { cid: string };
            expect(raw.cid).toBe(asset.cid);
          }
          const ledgerPath = join(stateDir, "silvermoon-injected.json");
          const originalLedger = await readFile(ledgerPath, "utf8");
          await check();
          expect(await readFile(ledgerPath, "utf8")).toBe(originalLedger);
          const setPrior = async () => {
            const ledger = JSON.parse(await readFile(ledgerPath, "utf8")) as {
              injected: Record<string, string>;
            };
            ledger.injected.projectCheck = manifest.ideaCheck.cid;
            await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
          };
          await run(ipab, [
            "--swarm",
            "local",
            "--json",
            "fs",
            "set",
            manifest.projectCheck.localName,
            "--source",
            join(builtinDir, manifest.ideaCheck.file),
            "--expect",
            manifest.projectCheck.cid,
          ]);
          await setPrior();
          await check();
          const direct = JSON.parse(
            (
              await run(ipab, [
                "--swarm",
                "local",
                "--json",
                "fs",
                "stat",
                manifest.projectCheck.localName,
              ])
            ).stdout,
          ) as { cid: string };
          expect(direct.cid).toBe(manifest.projectCheck.cid);
          await run(ipab, [
            "--swarm",
            "local",
            "--json",
            "publish",
            manifest.projectCheck.localName,
            join(builtinDir, manifest.ideaCheck.file),
            "--expect",
            manifest.projectCheck.cid,
          ]);
          await setPrior();
          await check();
          const adopted = JSON.parse(
            (
              await run(ipab, [
                "--swarm",
                "local",
                "--json",
                "fs",
                "stat",
                manifest.projectCheck.localName,
              ])
            ).stdout,
          ) as { cid: string };
          expect(adopted.cid).toBe(manifest.projectCheck.cid);
          await run(ipab, [
            "--swarm",
            "local",
            "--json",
            "fs",
            "set",
            manifest.projectCheck.localName,
            "--source",
            join(builtinDir, manifest.commitCheck.file),
            "--expect",
            manifest.projectCheck.cid,
          ]);
          await setPrior();
          await check(true);
          const user = JSON.parse(
            (
              await run(ipab, [
                "--swarm",
                "local",
                "--json",
                "fs",
                "stat",
                manifest.projectCheck.localName,
              ])
            ).stdout,
          ) as { cid: string };
          expect(user.cid).toBe(manifest.commitCheck.cid);
          const ledger = JSON.parse(await readFile(ledgerPath, "utf8")) as {
            injected: Record<string, string>;
          };
          expect(ledger.injected.projectCheck).toBe(manifest.ideaCheck.cid);
        } finally {
          const endpoint = await daemonClientEndpoint(stateDir);
          if (endpoint) {
            const owned = new DaemonClient({
              stateDir,
              endpoint,
              autoStart: false,
            });
            expect(await owned.request("GET", "/health")).toMatchObject({
              pid: endpoint.pid,
              stateDir,
              api: "v1",
            });
            expect(
              await owned.request("POST", "/v1/daemon/shutdown", {}),
            ).toEqual({ ok: true });
            await vi.waitFor(async () => {
              expect(await daemonClientEndpoint(stateDir)).toBeNull();
              try {
                process.kill(endpoint.pid, 0);
                throw new Error("Owned daemon is still running.");
              } catch (cause) {
                expect(cause).toMatchObject({ code: "ESRCH" });
              }
            });
          }
        }
      })();
      return pendingSmoke;
    });
  },
);

describe("silvermoon CLI shell", { tags: ["unit"], timeout: 30_000 }, () => {
  it(
    "I24: injects source FS lazily, upgrades exact raw/Artifact targets and preserves user conflicts",
    { tags: ["mock"] },
    async () => {
      const stateDir = await makeTempDir();
      const localNames = new Map<string, string>();
      const { runner, calls } = createFakeIpabRunner(localNames);

      const v1 = fakeManifest("v1");
      const first = await ensureBuiltins({
        manifest: v1,
        runner,
        stateDir,
        carPathOf: (asset) => `/cars/${asset.file}`,
      });
      expect(first.injected).toHaveLength(6);
      expect(first.skippedConflicts).toHaveLength(0);
      expect(localNames.get(".silvermoon/checks/project")).toBe(
        "bafyprojectv1",
      );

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
      localNames.set(".silvermoon/checks/commit", "art-bafycommitv1");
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
      expect(localNames.get(".silvermoon/checks/project")).toBe(
        "bafyusercustom",
      );
      expect(localNames.get(".silvermoon/checks/commit")).toBe("bafycommitv2");
      expect(calls.some((args) => args.includes("publish"))).toBe(false);
      expect(
        calls.some(
          (args) =>
            args.includes("--expect") && args.includes("art-bafycommitv1"),
        ),
      ).toBe(true);
      expect(calls.filter((args) => args[0] === "bundle")).toHaveLength(1);
      expect(
        (await readdir(stateDir)).some((name) =>
          name.startsWith("silvermoon-read-"),
        ),
      ).toBe(false);
    },
  );

  it(
    "I24: rejects a raw target changed after ownership preview without replace or a false ledger update",
    { tags: ["mock"] },
    async () => {
      const stateDir = await makeTempDir(),
        names = new Map<string, string>();
      const { runner, calls } = createFakeIpabRunner(names);
      await ensureBuiltins({
        manifest: fakeManifest("v1"),
        runner,
        stateDir,
        carPathOf: (asset) => asset.file,
      });
      const before = await readFile(
        join(stateDir, "silvermoon-injected.json"),
        "utf8",
      );
      const concurrent: IpabRunner = {
        run(args, options) {
          if (
            args[3] === "fs" &&
            args[4] === "set" &&
            args[5] === ".silvermoon/checks/project"
          )
            names.set(args[5], "bafy-user-race");
          return runner.run(args, options);
        },
      };
      await expect(
        ensureBuiltins({
          manifest: fakeManifest("v2"),
          runner: concurrent,
          stateDir,
          carPathOf: (asset) => asset.file,
        }),
      ).rejects.toThrow("CAS mismatch");
      expect(names.get(".silvermoon/checks/project")).toBe("bafy-user-race");
      expect(
        await readFile(join(stateDir, "silvermoon-injected.json"), "utf8"),
      ).toBe(before);
      expect(
        calls.some(
          (args) => args.includes("--replace") || args.includes("publish"),
        ),
      ).toBe(false);
    },
  );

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
      manifest.checkRunner.file,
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

    // Source import/binding failure
    await expect(
      ensureBuiltins({
        manifest,
        stateDir: dir,
        carPathOf: (a) => a.file,
        runner: {
          run: (args) =>
            Promise.resolve(
              args[3] === "fs" && args[4] === "set"
                ? { code: 1, stdout: "", stderr: "import boom" }
                : { code: 1, stdout: "", stderr: "missing" },
            ),
        },
      }),
    ).rejects.toThrow(/import boom/);

    // Binding failure on new entry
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
                : args[3] === "fs" && args[4] === "set"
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
            if (args[3] === "fs" && args[4] === "set")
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
              args[3] === "fs" && args[4] === "set"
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

  describe("builtin event schemas manifest & ensureBuiltins (TC-08)", () => {
    it("packages ordered v1/v2 event schema files and manifest entries matching core", async () => {
      const distBuiltins = fileURLToPath(
        new URL("../dist/builtins", import.meta.url),
      );
      const manifest = await loadBuiltinManifest(distBuiltins);
      const trusted = trustedEventSchemas();

      expect(manifest.eventSchemas).toHaveLength(trusted.length);
      expect(manifest.currentEventSchemaLocalName).toBe(
        ".silvermoon/schemas/events/current",
      );
      expect(manifest.eventSchemas.map((e) => e.version)).toEqual(["v1", "v2"]);

      for (let i = 0; i < trusted.length; i += 1) {
        const expected = trusted[i]!;
        const entry = manifest.eventSchemas[i]!;
        expect(entry.version).toBe(expected.version);
        expect(entry.cid).toBe(expected.cid);
        expect(entry.localName).toBe(expected.localName);
        expect(entry.file).toBe(`schema.events.${expected.version}.json`);

        const fileBytes = new Uint8Array(
          await readFile(builtinEventSchemaPath(entry, distBuiltins)),
        );
        expect(Buffer.from(fileBytes).equals(Buffer.from(expected.bytes))).toBe(
          true,
        );
        expect(computeRawCidV1(fileBytes)).toBe(entry.cid);
      }
      expect(manifest.eventSchemas[0]!.cid).toBe(legacyEventSchemaCid);
      expect(manifest.eventSchemas[1]!.cid).toBe(eventSchemaCid);
    });

    it("writes raw event schema blocks with retainDirect protection surviving store.gc()", async () => {
      const distBuiltins = fileURLToPath(
        new URL("../dist/builtins", import.meta.url),
      );
      const manifest = await loadBuiltinManifest(distBuiltins);
      const dir = await makeTempDir();
      const storeConfig = {
        backend: "local" as const,
        dataDir: join(dir, "blocks"),
      };

      // Empty eventSchemas is a no-op
      await ensureBuiltinEventSchemaBlocks({
        manifest: { eventSchemas: [] },
        storeConfig,
      });

      // Rejects non-raw codec CIDs
      await expect(
        ensureBuiltinEventSchemaBlocks({
          manifest: {
            eventSchemas: [
              {
                version: "v1",
                file: "schema.events.v1.json",
                cid: manifest.ideaCheck.cid,
                localName: ".silvermoon/schemas/events/v1",
              },
            ],
          },
          schemaPathOf: (asset) => builtinEventSchemaPath(asset, distBuiltins),
          storeConfig,
        }),
      ).rejects.toThrow(/raw codec 0x55/);

      // Stage A idempotent write + GC protection
      await ensureBuiltinEventSchemaBlocks({
        manifest,
        schemaPathOf: (asset) => builtinEventSchemaPath(asset, distBuiltins),
        storeConfig,
      });
      await ensureBuiltinEventSchemaBlocks({
        manifest,
        schemaPathOf: (asset) => builtinEventSchemaPath(asset, distBuiltins),
        storeConfig,
      });

      const store = new IpfsStore(storeConfig);
      try {
        await store.gc();
        for (const expected of trustedEventSchemas()) {
          const node = await store.read(CID.parse(expected.cid));
          expect(node.type).toBe("raw");
          if (node.type !== "raw") throw new Error("Expected raw node");
          const chunks: Uint8Array[] = [];
          for await (const chunk of node.content()) chunks.push(chunk);
          const actual = Buffer.concat(chunks);
          expect(actual.equals(Buffer.from(expected.bytes))).toBe(true);
        }
      } finally {
        await store.close();
      }
    });

    it("binds local Swarm schema paths idempotently, upgrades owned paths via CAS, and protects user overrides", async () => {
      const stateDir = await makeTempDir();
      const localNames = new Map<string, string>();
      const fsPaths = new Map<string, string>();

      const makeRunner = (failOn?: {
        fsSetPath?: string;
        badStat?: boolean;
      }): IpabRunner => ({
        run(args) {
          if (
            args[0] === "--swarm" &&
            args[2] === "--json" &&
            args[3] === "get"
          ) {
            const name = args[4]!.replace(/^ipab:\/\/local\//, "");
            const cid = localNames.get(name);
            return Promise.resolve(
              cid
                ? { code: 0, stdout: JSON.stringify({ cid }), stderr: "" }
                : { code: 1, stdout: "", stderr: "Not found" },
            );
          }
          if (args[0] === "bundle" && args[1] === "import") {
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          }
          if (args[0] === "--swarm" && args[2] === "publish") {
            localNames.set(args[3]!, args[4]!);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          }
          if (
            args[0] === "--swarm" &&
            args[2] === "--json" &&
            args[3] === "fs" &&
            args[4] === "stat"
          ) {
            if (failOn?.badStat) {
              return Promise.resolve({
                code: 0,
                stdout: "not-json",
                stderr: "",
              });
            }
            const path = args[5]!;
            const cid = fsPaths.get(path);
            return Promise.resolve(
              cid
                ? { code: 0, stdout: JSON.stringify({ cid }), stderr: "" }
                : { code: 1, stdout: "", stderr: "Not found" },
            );
          }
          if (args[0] === "--swarm" && args[2] === "fs" && args[3] === "set") {
            const path = args[4]!;
            const cid = args[5]!;
            if (failOn?.fsSetPath === path) {
              return Promise.resolve({
                code: 1,
                stdout: "",
                stderr: "fs set failed",
              });
            }
            const expectIdx = args.indexOf("--expect");
            if (expectIdx !== -1 && fsPaths.get(path) !== args[expectIdx + 1]) {
              return Promise.resolve({
                code: 1,
                stdout: "",
                stderr: "CAS mismatch",
              });
            }
            fsPaths.set(path, cid);
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          }
          return Promise.resolve({ code: 0, stdout: "", stderr: "" });
        },
      });

      const manifestV1: BuiltinManifest = {
        ...fakeManifest("s1"),
        eventSchemas: [
          {
            version: "v1",
            file: "schema.events.v1.json",
            cid: legacyEventSchemaCid,
            localName: ".silvermoon/schemas/events/v1",
          },
        ],
        currentEventSchemaLocalName: ".silvermoon/schemas/events/current",
      };

      const manifestV2: BuiltinManifest = {
        ...fakeManifest("s1"),
        eventSchemas: [
          {
            version: "v1",
            file: "schema.events.v1.json",
            cid: legacyEventSchemaCid,
            localName: ".silvermoon/schemas/events/v1",
          },
          {
            version: "v2",
            file: "schema.events.v2.json",
            cid: eventSchemaCid,
            localName: ".silvermoon/schemas/events/v2",
          },
        ],
        currentEventSchemaLocalName: ".silvermoon/schemas/events/current",
      };

      // 1. Initial injection (v1)
      const distBuiltins = fileURLToPath(
        new URL("../dist/builtins", import.meta.url),
      );
      const schemaStoreDir = await makeTempDir();
      const first = await ensureBuiltins({
        manifest: manifestV1,
        runner: makeRunner(),
        stateDir,
        schemaPathOf: (asset) => builtinEventSchemaPath(asset, distBuiltins),
        storeConfig: {
          backend: "local",
          dataDir: join(schemaStoreDir, "blocks"),
        },
      });
      expect(first.eventSchemas.injected).toEqual([
        ".silvermoon/schemas/events/v1",
        ".silvermoon/schemas/events/current",
      ]);
      expect(fsPaths.get(".silvermoon/schemas/events/current")).toBe(
        legacyEventSchemaCid,
      );

      // 2. Idempotent repeat
      const repeat = await ensureBuiltins({
        manifest: manifestV1,
        runner: makeRunner(),
        stateDir,
        ensureSchemaBlocks: () => Promise.resolve(),
      });
      expect(repeat.eventSchemas.unchanged).toEqual([
        ".silvermoon/schemas/events/v1",
        ".silvermoon/schemas/events/current",
      ]);

      // 3. CAS upgrade v1 -> v2 on current + inject v2
      const upgraded = await ensureBuiltins({
        manifest: manifestV2,
        runner: makeRunner(),
        stateDir,
        ensureSchemaBlocks: () => Promise.resolve(),
      });
      expect(upgraded.eventSchemas.unchanged).toEqual([
        ".silvermoon/schemas/events/v1",
      ]);
      expect(upgraded.eventSchemas.injected).toEqual([
        ".silvermoon/schemas/events/v2",
      ]);
      expect(upgraded.eventSchemas.updated).toEqual([
        ".silvermoon/schemas/events/current",
      ]);
      expect(fsPaths.get(".silvermoon/schemas/events/current")).toBe(
        eventSchemaCid,
      );

      // 4. User manually overrides current path -> conflict preserved, not overwritten
      fsPaths.set(".silvermoon/schemas/events/current", "bafkreiusercustom");
      const conflict = await ensureBuiltins({
        manifest: manifestV2,
        runner: makeRunner(),
        stateDir,
        ensureSchemaBlocks: () => Promise.resolve(),
      });
      expect(fsPaths.get(".silvermoon/schemas/events/current")).toBe(
        "bafkreiusercustom",
      );
      expect(conflict.skippedConflicts).toEqual([
        {
          key: ".silvermoon/schemas/events/current",
          localName: ".silvermoon/schemas/events/current",
          existingCid: "bafkreiusercustom",
          expectedCid: eventSchemaCid,
        },
      ]);

      // 5. Error paths: fs set failure on fresh inject & CAS update + malformed fs stat JSON
      await expect(
        ensureBuiltins({
          manifest: manifestV1,
          runner: makeRunner({
            fsSetPath: ".silvermoon/schemas/events/v1",
            badStat: true,
          }),
          stateDir: await makeTempDir(),
          ensureSchemaBlocks: () => Promise.resolve(),
        }),
      ).rejects.toThrow(/Failed to bind built-in event schema/);

      const casFailDir = await makeTempDir();
      fsPaths.clear();
      await ensureBuiltins({
        manifest: manifestV1,
        runner: makeRunner(),
        stateDir: casFailDir,
        ensureSchemaBlocks: () => Promise.resolve(),
      });
      await expect(
        ensureBuiltins({
          manifest: manifestV2,
          runner: makeRunner({
            fsSetPath: ".silvermoon/schemas/events/current",
          }),
          stateDir: casFailDir,
          ensureSchemaBlocks: () => Promise.resolve(),
        }),
      ).rejects.toThrow(/Failed to update built-in event schema/);
    });
  });

  describe("CLI inspect cold-start, policy report & docs consistency (TC-09)", () => {
    it("cold-starts silvermoon inspect <eventSchemaCid> offline for v1 and v2 schemas", async () => {
      const distBuiltins = fileURLToPath(
        new URL("../dist/builtins", import.meta.url),
      );
      const manifest = await loadBuiltinManifest(distBuiltins);
      const dir = await makeTempDir();
      const configPath = join(dir, "content-config.json");
      await writeFile(
        configPath,
        JSON.stringify({ backend: "local", dataDir: join(dir, "blocks") }),
        "utf8",
      );
      process.env.TASK_CONTENT_CONFIG = configPath;

      for (const expected of trustedEventSchemas()) {
        let stdout = "";
        let stderr = "";
        const code = await runCli(
          ["inspect", expected.cid, "--state-dir", dir],
          {
            manifest,
            schemaPathOf: (asset) =>
              builtinEventSchemaPath(asset, distBuiltins),
            io: {
              out: (t) => {
                stdout += t;
              },
              err: (t) => {
                stderr += t;
              },
            },
          },
        );
        expect(code).toBe(0);
        expect(stderr).toBe("");
        expect(stdout).toBe(Buffer.from(expected.bytes).toString("utf8"));
      }

      // Custom ensureSchemaBlocks hook on inspect and check-project
      let hookCalls = 0;
      const hookCode = await runCli(
        ["inspect", eventSchemaCid, "--state-dir", dir],
        {
          manifest,
          ensureSchemaBlocks: () => {
            hookCalls += 1;
            return Promise.resolve();
          },
          inspectReader: () =>
            Promise.resolve({
              kind: "file",
              cid: eventSchemaCid,
              path: "",
              bytes: new TextEncoder().encode("{}"),
            }),
          io: { out: () => {}, err: () => {} },
        },
      );
      expect(hookCode).toBe(0);
      expect(hookCalls).toBe(1);

      // check-project forwards schemaPathOf and ensureSchemaBlocks options
      let checkHookCalls = 0;
      const checkCode = await runCli(["check-project", "--state-dir", dir], {
        manifest,
        schemaPathOf: (asset) => builtinEventSchemaPath(asset, distBuiltins),
        ensureSchemaBlocks: () => {
          checkHookCalls += 1;
          return Promise.resolve();
        },
        runner: {
          run: (args) => {
            if (args.includes("history")) {
              return Promise.resolve({
                code: 0,
                stdout: JSON.stringify({ items: [{ outputCid: "bafypass" }] }),
                stderr: "",
              });
            }
            return Promise.resolve({ code: 0, stdout: "", stderr: "" });
          },
        },
        inspectReader: () =>
          Promise.resolve({
            kind: "file",
            cid: "bafypass",
            path: "result.json",
            bytes: new TextEncoder().encode(
              JSON.stringify({
                check: "check",
                checkpoint: "branch",
                pass: true,
              }),
            ),
          }),
        io: { out: () => {}, err: () => {} },
      });
      expect(checkCode).toBe(0);
      expect(checkHookCalls).toBe(1);

      // Malformed eventSchemas entries in silvermoon-injected.json are ignored cleanly
      const badStateDir = await makeTempDir();
      await writeFile(
        join(badStateDir, "silvermoon-injected.json"),
        JSON.stringify({
          injected: {},
          eventSchemas: { bad: 123, ok: legacyEventSchemaCid },
        }),
        "utf8",
      );
      const cleanOutcome = await ensureBuiltins({
        manifest: {
          ...fakeManifest("clean"),
          eventSchemas: [
            {
              version: "v1",
              file: "schema.events.v1.json",
              cid: legacyEventSchemaCid,
              localName: ".silvermoon/schemas/events/v1",
            },
          ],
          currentEventSchemaLocalName: ".silvermoon/schemas/events/current",
        },
        stateDir: badStateDir,
        schemaPathOf: (asset) => builtinEventSchemaPath(asset, distBuiltins),
        runner: {
          run: () => Promise.resolve({ code: 0, stdout: "{}", stderr: "" }),
        },
      });
      expect(cleanOutcome.eventSchemas.injected).toHaveLength(2);
    });

    it("formats progressive report with message summary, Policy line, and preserves JSON diagnostics", () => {
      const report = {
        outputCid: "bafyreport",
        checkName: "Silvermoon · Idea 推进检查",
        checkpoint: "technical-spec",
        checkpointTitle: "技术规格",
        pass: false,
        problems: [
          {
            code: "technical-spec-acceptance-valid",
            context: {
              message:
                'Stage "technical-spec" has no authorized acceptance: latest delegate acceptance was evaluated under consensus (source: default).',
              acceptanceModes: {
                requirements: "consensus",
                "research-scope": "consensus",
                "technical-spec": "delegated",
                "test-scope": "consensus",
                "test-spec": "delegated",
                implementation: "delegated",
                deployment: "consensus",
              },
              acceptanceSources: {
                requirements: "default",
                "research-scope": "default",
                "technical-spec": "idea",
                "test-scope": "default",
                "test-spec": "default",
                implementation: "default",
                deployment: "default",
              },
              diagnostic: {
                kind: "accept-insufficient-authority",
                currentMode: "delegated",
                currentSource: "idea",
              },
            },
          },
        ],
        inspectPaths: ["check/instructions/technical-spec.md", "result.json"],
      };

      const formatted = formatProgressiveReport(report);
      expect(formatted).toContain(
        'Stage "technical-spec" has no authorized acceptance',
      );
      expect(formatted).toContain(
        "  Policy: technical-spec = delegated (source: idea)",
      );
      const missingStagePolicy = formatProgressiveReport({
        ...report,
        checkpoint: "unknown-stage",
      });
      expect(missingStagePolicy).not.toContain("Policy:");
      const serialized = JSON.parse(JSON.stringify(report)) as typeof report;
      expect(serialized.problems[0]?.context.acceptanceSources).toMatchObject({
        "technical-spec": "idea",
      });
      expect(serialized.problems[0]?.context.diagnostic).toMatchObject({
        kind: "accept-insufficient-authority",
      });
    });

    it("keeps Skill, Check instructions, and READMEs aligned with D1/D2/D3 rules", async () => {
      const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
      const skillMd = await readFile(
        join(repoRoot, "silvermoon", "skill", "SKILL.md"),
        "utf8",
      );
      const deploymentInst = await readFile(
        join(
          repoRoot,
          "silvermoon",
          "check-idea",
          "instructions",
          "deployment.md",
        ),
        "utf8",
      );
      const ideaCheckYaml = await readFile(
        join(repoRoot, "silvermoon", "check-idea", "check.yaml"),
        "utf8",
      );
      const readmeEn = await readFile(
        join(repoRoot, "silvermoon", "cli", "README.md"),
        "utf8",
      );
      const readmeZh = await readFile(
        join(repoRoot, "silvermoon", "cli", "README.zh-CN.md"),
        "utf8",
      );

      expect(skillMd).toContain("setCheckpointAcceptance");
      expect(skillMd).toContain("upgradeEventSchema");
      expect(skillMd).not.toContain("收紧策略后旧的 `delegate` 接受自然失效");
      expect(deploymentInst).toContain("delegated");
      expect(ideaCheckYaml).toContain("acceptanceSources");
      expect(readmeEn).toContain("setCheckpointAcceptance");
      expect(readmeZh).toContain("setCheckpointAcceptance");
    });
  });
});

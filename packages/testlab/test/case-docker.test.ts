import { execFile } from "node:child_process";
import {
  cp,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { stringify } from "yaml";
import { describe, expect, test } from "vitest";
import { assertionWorker } from "../src/assertions.js";
import { loadCase } from "../src/case.js";
import { runCase, type CaseReport } from "../src/run-case.js";
import { Testlab, OWNER_LABEL } from "../src/lab.js";
import { docker } from "../src/process.js";

describe(
  "real isolated JavaScript assertions",
  { tags: ["release-e2e"] },
  () => {
    test("named ESM exports, thrown mismatch, missing exports, infinite loops, crashes and cancellation", async () => {
      const dir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-testlab-assertions-"),
      );
      try {
        const module = join(dir, "assertions.mjs");
        await writeFile(
          module,
          `
import assert from "node:assert/strict";
export function matches(actual, context) { assert.equal(actual.stdout, context.step.expected); }
export function hangs() { while (true) {} }
export function returnsFalse() { return false; }
export function crashes() { process.exit(3); }
export function noisy() { console.log("not JSON output"); console.error("diagnostic"); }
`,
        );
        const actual = { exitCode: 0, stdout: "actual", stderr: "" };
        const step = {
          id: "step",
          run: "echo",
          client: "a",
          assert: ["matches"],
          expected: "actual",
        };
        expect(
          await assertionWorker(
            module,
            ["matches"],
            2000,
            undefined,
            actual,
            step,
          ),
        ).toBeUndefined();
        expect(
          await assertionWorker(
            module,
            ["noisy"],
            2000,
            undefined,
            actual,
            step,
          ),
        ).toBeUndefined();
        expect(
          await assertionWorker(module, ["matches"], 2000, undefined, actual, {
            ...step,
            expected: "different",
          }),
        ).toContain("AssertionError");
        expect(await assertionWorker(module, ["missing"], 2000)).toContain(
          "Missing named",
        );
        expect(
          await assertionWorker(module, ["hangs"], 100, undefined, actual),
        ).toContain("timed out");
        expect(
          await assertionWorker(
            module,
            ["returnsFalse"],
            2000,
            undefined,
            actual,
          ),
        ).toContain("returned false");
        expect(
          await assertionWorker(module, ["crashes"], 2000, undefined, actual),
        ).toContain("without a result");
        const controller = new AbortController();
        const pending = assertionWorker(
          module,
          ["hangs"],
          2000,
          controller.signal,
          actual,
        );
        controller.abort();
        expect(await pending).toBe("Assertion cancelled.");
        expect(() =>
          assertionWorker(module, [], 2000, controller.signal),
        ).toThrow();
        await writeFile(module, "throw new Error('module import failed')");
        expect(await assertionWorker(module, [], 2000)).toContain(
          "module import failed",
        );
      } finally {
        await rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        });
      }
    });
  },
);

describe("offline Content Bundle execution", { tags: ["release-e2e"] }, () => {
  test(
    "CLI success, native shell state, failure reports, shell loss and process-group cleanup",
    { timeout: 240_000 },
    async () => {
      const dir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-testlab-case-docker-"),
      );
      const assertClean = async (report: CaseReport) => {
        expect(report.cleanup.status).toBe("passed");
        for (const kind of ["container", "network"]) {
          const remaining = await docker([
            kind,
            "ls",
            ...(kind === "container" ? ["--all"] : []),
            "--filter",
            `label=${OWNER_LABEL}=${report.lab!.runId}`,
            "--quiet",
          ]);
          expect(remaining.stdout).toBe("");
        }
      };
      try {
        const source = join(dir, "bundle");
        await cp("examples/shell-case", source, { recursive: true });
        const reportPath = join(dir, "success.json");
        const result = await promisify(execFile)(
          process.execPath,
          [
            "dist/bin.js",
            "run",
            source,
            "--trust",
            "--json",
            "--report",
            reportPath,
          ],
          { timeout: 90_000, windowsHide: true },
        );
        const report = JSON.parse(result.stdout) as CaseReport;
        expect(report.status, JSON.stringify(report)).toBe("passed");
        expect(JSON.parse(await readFile(reportPath, "utf8"))).toEqual(report);
        expect(report.steps.at(-1)?.actual.exitCode).toBe(1);
        await assertClean(report);

        const testcase = (await loadCase(source)).testcase;
        testcase.topology = { clients: ["a"], networks: {} };
        testcase.steps = [
          {
            id: "mismatch",
            client: "a",
            run: "printf 'actual'; printf 'detail' >&2",
            expected:
              "Natural-language intent remains independently reviewable.",
            assert: ["received"],
          },
          {
            id: "never",
            client: "a",
            run: "touch /home/lab/never",
            expected: "never runs",
            assert: ["succeeds"],
          },
        ];
        await writeFile(join(source, "testcase.yaml"), stringify(testcase));
        const failed = await runCase(source, {
          trust: true,
          report: join(dir, "failed.json"),
        });
        expect(failed.status).toBe("failed");
        expect(failed.steps).toHaveLength(1);
        expect(failed.steps[0]).toMatchObject({
          expected: testcase.steps[0]!.expected,
          actual: { exitCode: 0, stdout: "actual", stderr: "detail" },
          assertions: [{ name: "received", status: "failed" }],
        });
        expect(failed.steps[0]!.assertions[0]!.error).toContain(
          "AssertionError",
        );
        await assertClean(failed);

        testcase.steps = [
          {
            id: "timeout",
            client: "a",
            run: "printf 'partial'; sleep 60 & wait",
            timeout: 200,
            expected: "Time out with partial output",
            assert: ["succeeds"],
          },
        ];
        await writeFile(join(source, "testcase.yaml"), stringify(testcase));
        const timed = await runCase(source, { trust: true });
        expect(timed.steps[0]?.error).toContain("timed out");
        expect(timed.steps[0]?.actual.stdout).toBe("partial");
        await assertClean(timed);

        testcase.steps = [
          {
            id: "exited",
            client: "a",
            run: "printf 'before exit'; exit 0",
            expected: "Session loss cannot be a silent success",
            assert: ["succeeds"],
          },
        ];
        await writeFile(join(source, "testcase.yaml"), stringify(testcase));
        const died = await runCase(source, { trust: true });
        expect(died.steps[0]?.error).toContain("session lost");
        expect(died.steps[0]?.actual.stdout).toBe("before exit");
        await assertClean(died);
      } finally {
        await rm(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        });
      }
    },
  );

  test(
    "sessions preserve binary-like marker text and kill owned descendants on cancellation and timeout",
    { timeout: 90_000 },
    async () => {
      const lab = await Testlab.up({ clients: ["a"], networks: {} });
      try {
        const shell = await lab.shell("a");
        const result = await shell.run(
          "printf '你好\\000marker-like:0\\000'; printf '错误' >&2",
        );
        expect(result).toEqual({
          exitCode: 0,
          stdout: "你好\0marker-like:0\0",
          stderr: "错误",
        });
        const timed = await lab.shell("a");
        let pid = "";
        try {
          await timed.run("sleep 60 & printf '%s' \"$!\"; wait", {
            timeout: 200,
          });
          throw new Error("Expected timeout");
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
          const failure = error as Error & { cause: { stdout: string } };
          expect(failure.message).toContain("timed out");
          pid = failure.cause.stdout;
        }
        const check = await lab.exec("a", [
          "node",
          "-e",
          `const fs=require('node:fs');try{const stat=fs.readFileSync('/proc/'+process.argv[1]+'/stat','utf8');if(stat.split(' ')[2]!=='Z')process.exitCode=1}catch(e){if(e.code!=='ENOENT')throw e}`,
          pid,
        ]);
        expect(check.exitCode).toBe(0);
        await expect(timed.run("printf restarted")).rejects.toThrow(
          "timed out",
        );
        const cancelled = await lab.shell("a");
        await cancelled.run("printf ready");
        const controller = new AbortController();
        const pending = cancelled.run("printf cancelled; sleep 60", {
          signal: controller.signal,
        });
        setTimeout(() => {
          controller.abort();
        }, 200);
        await expect(pending).rejects.toMatchObject({
          cause: { stdout: "cancelled" },
        });
        const replaced = await lab.shell("a");
        await expect(
          replaced.run("exec printf replaced"),
        ).rejects.toMatchObject({ cause: { stdout: "replaced" } });
        const overflow = await lab.shell("a");
        await expect(
          overflow.run("printf too-much-output", { maxOutput: 4 }),
        ).rejects.toThrow("output limit");
        const stopped = await lab.shell("a");
        await stopped.run("value=retained");
        const stoppedStep = stopped.run("printf 'before restart'; sleep 60");
        const lost = expect(stoppedStep).rejects.toMatchObject({
          cause: { stdout: "before restart" },
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        const container = `ipab-tl-${lab.state.runId}-client-a`;
        expect((await docker(["restart", container])).exitCode).toBe(0);
        await lost;
        await expect(stopped.run('echo "$value"')).rejects.toThrow("lost");
      } finally {
        await lab.down();
      }
    },
  );
});

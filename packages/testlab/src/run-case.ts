import { protectAccountOnly } from "@ipab/bundle/pointer/protected-files";
import { mkdir, open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { assertionWorker, type AssertionResult } from "./assertions.js";
import {
  confinedCopySource,
  loadCase,
  parseCopyUri,
  type CaseStep,
} from "./case.js";
import { Testlab, type LabState } from "./lab.js";
import type { CommandResult } from "./process.js";
import type { ShellSession } from "./shell.js";

export interface StepReport {
  id: string;
  expected: string;
  client?: string;
  command?: string;
  copy?: Extract<CaseStep, { copy: unknown }>["copy"];
  status: "passed" | "failed";
  actual: CommandResult;
  assertions: AssertionResult[];
  error?: string;
}
export interface CaseReport {
  version: 1;
  title: string;
  source: string;
  status: "passed" | "failed";
  startedAt: string;
  finishedAt?: string;
  lab?: LabState;
  steps: StepReport[];
  error?: string;
  cleanup: {
    status: "not-created" | "pending" | "passed" | "failed";
    error?: string;
  };
}
export interface RunCaseOptions {
  trust?: boolean;
  image?: string;
  startupTimeout?: number;
  report?: string;
  signal?: AbortSignal;
}
const message = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error(String(signal?.reason ?? "Aborted")),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runCase(
  source: string,
  options: RunCaseOptions = {},
): Promise<CaseReport> {
  if (options.trust !== true)
    throw new Error(
      "Test cases execute trusted container shell and host JavaScript. Pass --trust (API: trust:true) only after reviewing the Bundle.",
    );
  const report: CaseReport = {
    version: 1,
    title: "",
    source: resolve(source),
    status: "failed",
    startedAt: new Date().toISOString(),
    steps: [],
    cleanup: { status: "not-created" },
  };
  let lab: Testlab | undefined;
  const sessions = new Map<string, ShellSession>();
  try {
    options.signal?.throwIfAborted();
    const { directory, testcase, module } = await loadCase(source);
    report.title = testcase.title;
    const names = [...new Set(testcase.steps.flatMap((step) => step.assert))];
    const invalid = await assertionWorker(
      module,
      names,
      testcase.assertionTimeout ?? 2000,
      options.signal,
    );
    if (invalid)
      throw new Error(`Assertion module validation failed: ${invalid}`);
    options.signal?.throwIfAborted();
    lab = await Testlab.up(testcase.topology, {
      ...(options.image ? { image: options.image } : {}),
      ...(options.startupTimeout === undefined
        ? {}
        : { startupTimeout: options.startupTimeout }),
      onCreate: (state) => {
        report.lab = state;
        report.cleanup.status = "pending";
        return Promise.resolve();
      },
    });
    const activeLab = lab;
    const completedSteps: Record<string, CommandResult> = {};
    for (const step of testcase.steps) {
      const item: StepReport = {
        id: step.id,
        expected: step.expected,
        ...("run" in step
          ? { client: step.client, command: step.run }
          : { copy: step.copy }),
        status: "failed",
        actual: { exitCode: -1, stdout: "", stderr: "" },
        assertions: [],
      };
      report.steps.push(item);
      const executeAttempt = async (timeout: number): Promise<void> => {
        item.actual = { exitCode: -1, stdout: "", stderr: "" };
        item.assertions = [];
        delete item.error;
        try {
          options.signal?.throwIfAborted();
          if ("run" in step) {
            let session = sessions.get(step.client);
            if (!session) {
              session = await activeLab.shell(step.client);
              sessions.set(step.client, session);
            }
            item.actual = await session.run(step.run, {
              timeout,
              maxOutput: testcase.maxOutput ?? 1024 * 1024,
              ...(options.signal ? { signal: options.signal } : {}),
            });
          } else {
            const from = parseCopyUri(step.copy.from);
            const to = parseCopyUri(step.copy.to);
            if (to.kind !== "client")
              throw new Error(
                `Copy destination "${step.copy.to}" must be a client:// URI; bundle:/// is read-only.`,
              );
            if (from.kind === "bundle") {
              const hostPath = await confinedCopySource(directory, from.path);
              await activeLab.copyFromHost(hostPath, to.client, to.path);
            } else {
              await activeLab.copy(from.client, from.path, to.client, to.path);
            }
            item.actual = { exitCode: 0, stdout: "", stderr: "" };
          }
          for (const name of step.assert) {
            const error = await assertionWorker(
              module,
              [name],
              testcase.assertionTimeout ?? 2000,
              options.signal,
              item.actual,
              step,
              completedSteps,
            );
            item.assertions.push({
              name,
              status: error ? "failed" : "passed",
              ...(error ? { error } : {}),
            });
          }
          item.status = item.assertions.every(
            (assertion) => assertion.status === "passed",
          )
            ? "passed"
            : "failed";
        } catch (error) {
          item.error = message(error);
          for (const name of step.assert)
            if (!item.assertions.some((assertion) => assertion.name === name))
              item.assertions.push({
                name,
                status: "skipped",
                error: item.error,
              });
          if (
            error instanceof Error &&
            error.cause &&
            typeof error.cause === "object"
          ) {
            const cause = error.cause as Partial<CommandResult>;
            if (
              typeof cause.stdout === "string" &&
              typeof cause.stderr === "string"
            )
              item.actual = {
                exitCode: cause.exitCode ?? -1,
                stdout: cause.stdout,
                stderr: cause.stderr,
              };
          }
        }
      };
      const stepTimeout =
        ("run" in step ? step.timeout : undefined) ??
        testcase.timeout ??
        30_000;
      if ("run" in step && step.retry) {
        const deadline = Date.now() + step.retry.timeout;
        const interval = step.retry.interval ?? 1000;
        for (;;) {
          const attemptTimeout = Math.min(
            stepTimeout,
            Math.max(1000, deadline - Date.now()),
          );
          await executeAttempt(attemptTimeout);
          if (item.status === "passed" || options.signal?.aborted) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          try {
            await sleep(Math.min(interval, remaining), options.signal);
          } catch (error) {
            item.error = message(error);
            break;
          }
        }
      } else {
        await executeAttempt(stepTimeout);
      }
      if (item.status === "failed") break;
      completedSteps[step.id] = item.actual;
    }
    if (
      report.steps.length === testcase.steps.length &&
      report.steps.every((step) => step.status === "passed")
    )
      report.status = "passed";
  } catch (error) {
    report.error = message(error);
  } finally {
    try {
      try {
        await Promise.all(
          [...sessions.values()].map((session) => session.close()),
        );
      } finally {
        if (lab) await lab.down();
        // Startup already rolls back; reattach its receipt if startup itself failed.
        else if (report.lab) await new Testlab(report.lab).down();
      }
      if (report.lab) report.cleanup.status = "passed";
    } catch (error) {
      report.status = "failed";
      report.cleanup = { status: "failed", error: message(error) };
    }
    report.finishedAt = new Date().toISOString();
    if (options.report) {
      try {
        const path = resolve(options.report);
        await mkdir(dirname(path), { recursive: true });
        const file = await open(path, "wx", 0o600);
        try {
          await protectAccountOnly(path);
          await file.writeFile(`${JSON.stringify(report, null, 2)}\n`);
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (error) {
        report.status = "failed";
        report.error = `${report.error ? `${report.error}; ` : ""}Could not save report: ${message(error)}`;
      }
    }
  }
  return report;
}

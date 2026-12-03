import { Worker } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import type { CommandResult } from "./process.js";
import type { CaseStep } from "./case.js";

export interface AssertionResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  error?: string;
}

export interface AssertionContext {
  step: CaseStep;
  steps: Readonly<Record<string, CommandResult>>;
}

const source = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  try {
    const module = await import(workerData.url);
    for (const name of workerData.names)
      if (!Object.hasOwn(module, name) || typeof module[name] !== "function")
        throw new Error("Missing named assertion function: " + name);
    if (workerData.result) {
      const value = await module[workerData.names[0]](workerData.result, workerData.context);
      if (value === false) throw new Error("Assertion returned false.");
    }
    parentPort.postMessage({});
  } catch (error) {
    parentPort.postMessage({error: String(error?.stack || error).slice(0, 8192)});
  }
})();`;

export function assertionWorker(
  module: string,
  names: string[],
  timeout: number,
  signal?: AbortSignal,
  result?: CommandResult,
  step?: CaseStep,
  steps?: Readonly<Record<string, CommandResult>>,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  return new Promise((resolve) => {
    const worker = new Worker(source, {
      eval: true,
      workerData: {
        url: pathToFileURL(module).href,
        names,
        result,
        context: { step, steps: steps ?? {} },
      },
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
    let settled = false;
    const finish = (error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      void worker.terminate().then(() => {
        resolve(error);
      });
    };
    const abort = () => {
      finish("Assertion cancelled.");
    };
    const timer = setTimeout(() => {
      finish(`Assertion timed out after ${timeout}ms.`);
    }, timeout);
    signal?.addEventListener("abort", abort, { once: true });
    // Assertion logs cannot corrupt the CLI JSON stream or grow unbounded buffers.
    worker.stdout.resume();
    worker.stderr.resume();
    worker.on("message", (value: { error?: string }) => {
      finish(value.error);
    });
    worker.once("error", (error: Error) => {
      finish(error.message);
    });
    worker.once("exit", (code) => {
      if (!settled)
        finish(`Assertion worker exited without a result (${code}).`);
    });
  });
}

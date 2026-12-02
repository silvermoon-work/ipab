import { spawn } from "node:child_process";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  timeout?: number;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  diagnostic?: (text: string) => void;
}

export type Runner = (
  argv: string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export function timeoutMs(value = 30_000): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 3_600_000)
    throw new Error(
      "Timeout must be an integer from 1 to 3600000 milliseconds.",
    );
  return value;
}

export const docker: Runner = (argv, options = {}) =>
  new Promise((resolve, reject) => {
    const timeout = timeoutMs(options.timeout);
    const child = spawn("docker", argv, {
      windowsHide: true,
      shell: false,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: { stdout: Buffer[]; stderr: Buffer[] } = {
      stdout: [],
      stderr: [],
    };
    let size = 0;
    let failure: Error | undefined;
    const stop = (error: Error) => {
      failure ??= error;
      child.kill();
    };
    const timer = setTimeout(() => {
      stop(new Error(`Docker operation timed out after ${timeout}ms.`));
    }, timeout);
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 32 * 1024 * 1024)
          stop(new Error("Docker output exceeded 32 MiB."));
        else chunks[stream].push(chunk);
        options.diagnostic?.(chunk.toString("utf8"));
      });
    }
    child.once("error", (error) => {
      failure = error;
    });
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") stop(error);
    });
    child.stdin.end(options.stdin);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code === null)
        reject(new Error("Docker command terminated without an exit code."));
      else
        resolve({
          exitCode: code,
          stdout: Buffer.concat(chunks.stdout).toString("utf8"),
          stderr: Buffer.concat(chunks.stderr).toString("utf8"),
        });
    });
  });

export async function checked(
  runner: Runner,
  argv: string[],
  options?: CommandOptions,
): Promise<CommandResult> {
  const result = await runner(argv, options);
  if (result.exitCode !== 0)
    throw new Error(
      `Docker ${argv[0] ?? "operation"} failed (${result.exitCode}): ${result.stderr.trim()}`,
      { cause: result },
    );
  return result;
}

export async function waitFor(
  condition: () => Promise<boolean>,
  options: { timeout?: number; interval?: number } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs(options.timeout);
  const interval = timeoutMs(options.interval ?? 200);
  for (;;) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const ready = await Promise.race([
        condition(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => {
              reject(new Error("Readiness condition timed out."));
            },
            Math.max(1, deadline - Date.now()),
          );
        }),
      ]);
      if (ready) return;
    } finally {
      clearTimeout(timer);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Readiness condition timed out.");
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(interval, remaining)),
    );
  }
}

import { spawn } from "node:child_process";

export interface SpawnFileResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function spawnFile(
  bin: string,
  args: readonly string[],
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly maxOutputBytes: number;
  },
): Promise<SpawnFileResult> {
  return new Promise<SpawnFileResult>((resolve, reject) => {
    const child = spawn(bin, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: options.env,
    });

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(
        new Error(
          `Command "${bin}" timed out after ${String(options.timeoutMs)}ms.`,
        ),
      );
    }, options.timeoutMs);
    timer.unref();

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > options.maxOutputBytes) {
        child.kill();
        finishError(
          new Error(
            `Command "${bin}" stdout exceeded ${String(options.maxOutputBytes)} bytes.`,
          ),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > options.maxOutputBytes) {
        child.kill();
        finishError(
          new Error(
            `Command "${bin}" stderr exceeded ${String(options.maxOutputBytes)} bytes.`,
          ),
        );
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      finishError(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString("utf8"),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString("utf8"),
      });
    });
  });
}

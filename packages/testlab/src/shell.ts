import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { timeoutMs, type CommandResult } from "./process.js";

export interface ShellOptions {
  timeout?: number;
  maxOutput?: number;
  signal?: AbortSignal;
}

export function outputLimit(value = 1024 * 1024): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 16 * 1024 * 1024)
    throw new Error("maxOutput must be an integer from 1 to 16777216 bytes.");
  return value;
}

export class ShellSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private lost: Error | undefined;
  private pending:
    | {
        resolve: (value: CommandResult) => void;
        reject: (error: Error) => void;
        token: string;
        maxOutput: number;
        captured: number;
        stdout: Buffer[];
        stderr: Buffer[];
      }
    | undefined;
  private ready: Promise<void>;
  private ending: Promise<void>;
  private closing: Promise<void> | undefined;

  constructor(container: string) {
    this.child = spawn(
      "docker",
      ["exec", "-i", container, "node", "/opt/testlab/session.mjs"],
      { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    let diagnostic = "";
    this.child.stderr.on("data", (chunk: Buffer) => {
      diagnostic = (diagnostic + chunk.toString("utf8")).slice(-8192);
    });
    const lines = createInterface({ input: this.child.stdout });
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new Error("Shell session readiness timed out.");
        reject(error);
        this.fail(error);
      }, 10_000);
      const onError = (error: Error) => {
        clearTimeout(timer);
        reject(error);
      };
      this.child.once("error", onError);
      this.child.once("close", () => {
        onError(
          new Error(`Shell session lost: ${diagnostic || "Docker exited."}`),
        );
      });
      lines.on("line", (line) => {
        try {
          const value = JSON.parse(line) as CommandResult & {
            ready?: boolean;
            failure?: string;
            stream?: "stdout" | "stderr";
            data?: string;
          };
          if (value.ready) {
            clearTimeout(timer);
            resolve();
          } else if (
            value.stream &&
            typeof value.data === "string" &&
            this.pending
          ) {
            const chunks = this.pending[value.stream];
            const remaining =
              this.pending.maxOutput + 1024 - this.pending.captured;
            if (remaining > 0) {
              const chunk = Buffer.from(value.data, "base64").subarray(
                0,
                remaining,
              );
              chunks.push(chunk);
              this.pending.captured += chunk.length;
            }
          } else if (this.pending) {
            const { resolve, reject } = this.pending;
            this.pending = undefined;
            if (value.failure) {
              this.lost = new Error(value.failure, { cause: value });
              reject(this.lost);
            } else resolve(value);
          }
        } catch {
          this.fail(new Error("Shell session returned invalid framing."));
        }
      });
    });
    // A caller may close an unused session without ever awaiting run().
    void this.ready.catch(() => {});
    this.ending = new Promise((resolve) => {
      this.child.once("close", () => {
        this.fail(
          new Error(`Shell session lost: ${diagnostic || "Docker exited."}`),
        );
        resolve();
      });
    });
    this.child.once("error", (error) => {
      this.fail(error);
    });
    this.child.stdin.on("error", (error) => {
      this.fail(error);
    });
  }

  private fail(error: Error): void {
    if (!this.lost) {
      const partial = (stream: "stdout" | "stderr") => {
        if (!this.pending) return Buffer.alloc(0);
        let bytes = Buffer.concat(this.pending[stream]);
        const marker = Buffer.from(`\0${this.pending.token}:`);
        const index = bytes.indexOf(marker);
        if (index >= 0) bytes = bytes.subarray(0, index);
        else
          for (
            let length = Math.min(marker.length - 1, bytes.length);
            length > 0;
            length--
          )
            if (bytes.subarray(-length).equals(marker.subarray(0, length))) {
              bytes = bytes.subarray(0, -length);
              break;
            }
        return bytes.subarray(0, this.pending.maxOutput);
      };
      const stdout = partial("stdout");
      const stderr = partial("stderr").subarray(
        0,
        (this.pending?.maxOutput ?? 0) - stdout.length,
      );
      this.lost = new Error(error.message, {
        cause: {
          exitCode: -1,
          stdout: stdout.toString("utf8"),
          stderr: stderr.toString("utf8"),
        },
      });
    }
    this.pending?.reject(this.lost);
    this.pending = undefined;
    this.child.stdin.end();
  }

  async run(
    script: string,
    options: ShellOptions = {},
  ): Promise<CommandResult> {
    const timeout = timeoutMs(options.timeout);
    const maxOutput = outputLimit(options.maxOutput);
    if (typeof script !== "string" || script.includes("\0"))
      throw new Error("Shell script must be a NUL-free string.");
    await this.ready;
    if (this.lost) throw this.lost;
    if (this.pending) throw new Error("Shell session is already executing.");
    options.signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.child.stdin.end('{"close":true}\n');
      };
      const timer = setTimeout(() => {
        this.fail(new Error("Shell session lost: supervisor did not respond."));
      }, timeout + 5000);
      const done = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", abort);
      };
      this.pending = {
        token: randomBytes(32).toString("hex"),
        maxOutput,
        captured: 0,
        stdout: [],
        stderr: [],
        resolve: (value) => {
          done();
          resolve(value);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      this.child.stdin.write(
        JSON.stringify({
          script,
          timeout,
          maxOutput,
          token: this.pending.token,
        }) + "\n",
      );
    });
  }

  close(): Promise<void> {
    this.closing ??= this.finish();
    return this.closing;
  }

  private async finish(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    this.child.stdin.end('{"close":true}\n');
    const timer = setTimeout(() => this.child.kill(), 2000);
    try {
      await this.ending;
    } finally {
      clearTimeout(timer);
    }
  }
}

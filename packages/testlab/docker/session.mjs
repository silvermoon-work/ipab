import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// This supervisor owns one real shell/process group, never one shell per step.
const shell = spawn("/bin/sh", [], {
  detached: true,
  stdio: ["pipe", "pipe", "pipe"],
});
let pending;
let closed = false;
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const kill = () => {
  try {
    process.kill(-shell.pid, "SIGKILL");
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
function finish(failure) {
  if (!pending) return;
  clearTimeout(pending.timer);
  const { chunks, exitCode } = pending;
  if (chunks.stdout.length + chunks.stderr.length > pending.maxOutput) {
    failure ??= "Shell session lost: step output limit exceeded.";
    closed = true;
    kill();
    chunks.stdout = chunks.stdout.subarray(0, pending.maxOutput);
    chunks.stderr = chunks.stderr.subarray(
      0,
      pending.maxOutput - chunks.stdout.length,
    );
  }
  pending = undefined;
  send({
    exitCode: exitCode ?? -1,
    stdout: chunks.stdout.toString("utf8"),
    stderr: chunks.stderr.toString("utf8"),
    ...(failure ? { failure } : {}),
  });
}
function stop(message) {
  closed = true;
  kill();
  finish(message);
  shell.stdin.destroy();
  process.stdin.destroy();
}
for (const stream of ["stdout", "stderr"]) {
  shell[stream].on("data", (chunk) => {
    if (!pending) return;
    send({ stream, data: chunk.toString("base64") });
    pending.size += chunk.length;
    if (pending.size > pending.maxOutput + 2 * (pending.mark.length + 32)) {
      const remaining = Math.max(
        0,
        pending.maxOutput -
          pending.chunks.stdout.length -
          pending.chunks.stderr.length,
      );
      pending.chunks[stream] = Buffer.concat([
        pending.chunks[stream],
        chunk.subarray(0, remaining),
      ]);
      stop("Shell session lost: step output limit exceeded.");
      return;
    }
    pending.chunks[stream] = Buffer.concat([pending.chunks[stream], chunk]);
    const bytes = pending.chunks[stream];
    const index = bytes.indexOf(pending.mark);
    if (index >= 0) {
      const end = bytes.indexOf(0, index + pending.mark.length);
      if (end >= 0) {
        if (stream === "stdout")
          pending.exitCode = Number(
            bytes.subarray(index + pending.mark.length, end).toString(),
          );
        pending.chunks[stream] = bytes.subarray(0, index);
        pending.done.add(stream);
      }
    }
    if (pending?.done.size === 2) finish();
  });
}
shell.on("error", (error) => stop(`Shell session lost: ${error.message}`));
shell.on("close", () => {
  closed = true;
  kill();
  finish("Shell session lost: shell exited or was replaced.");
  process.stdin.destroy();
});
shell.stdin.on("error", () => stop("Shell session lost: input closed."));
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const request = JSON.parse(line);
  if (request.close) {
    stop("Shell session closed.");
    return;
  }
  if (closed || pending) {
    stop("Shell session lost: invalid concurrent operation.");
    return;
  }
  const token = request.token;
  pending = {
    chunks: { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
    done: new Set(),
    mark: Buffer.from(`\0${token}:`),
    size: 0,
    maxOutput: request.maxOutput,
    timer: setTimeout(
      () =>
        stop(`Shell session lost: step timed out after ${request.timeout}ms.`),
      request.timeout,
    ),
  };
  // eval runs in the current shell: unexported variables, cwd/functions survive.
  const literal = `'${request.script.replaceAll("'", "'\\''")}'`;
  shell.stdin.write(
    `eval ${literal} </dev/null\ncommand printf '\\000${token}:%s\\000' "$?"\ncommand printf '\\000${token}:\\000' >&2\n`,
  );
});
lines.on("close", () => stop("Shell session lost: controller disconnected."));
process.on("SIGTERM", () => stop("Shell session cancelled."));
process.on("SIGINT", () => stop("Shell session cancelled."));
send({ ready: true });

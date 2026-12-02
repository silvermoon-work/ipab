import { spawn } from "node:child_process";

const { argv, timeout, cwd, env } = JSON.parse(process.argv[2]);
const child = spawn(argv[0], argv.slice(1), {
  cwd,
  env: {
    ...process.env,
    IPAB_POINTERS_API_KEY: process.env.TESTLAB_API_KEY,
    ...env,
  },
  shell: false,
  detached: true,
  stdio: ["pipe", "pipe", "pipe"],
});
let stdout = "",
  stderr = "",
  size = 0,
  failure;
let killTimer;
const killGroup = (signal) => {
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
};
const stop = (reason) => {
  failure ??= reason;
  killGroup("SIGTERM");
  killTimer ??= setTimeout(() => {
    killGroup("SIGKILL");
  }, 250);
};
const timer = setTimeout(
  () => stop(`Command timed out after ${timeout}ms.`),
  timeout,
);
for (const stream of ["stdout", "stderr"]) {
  child[stream].setEncoding("utf8");
  child[stream].on("data", (chunk) => {
    size += Buffer.byteLength(chunk);
    if (size > 16 * 1024 * 1024) stop("Command output exceeded 16 MiB.");
    else if (stream === "stdout") stdout += chunk;
    else stderr += chunk;
  });
}
child.once("error", (error) => {
  failure = error.message;
});
child.stdin.on("error", (error) => {
  if (error.code !== "EPIPE") stop(error.message);
});
process.stdin.pipe(child.stdin);
child.once("close", (code, signal) => {
  clearTimeout(timer);
  if (killTimer) {
    clearTimeout(killTimer);
    killGroup("SIGKILL");
  }
  process.stdout.write(
    JSON.stringify({
      exitCode: code ?? (signal === "SIGINT" ? 130 : 137),
      stdout,
      stderr,
      ...(failure ? { failure } : {}),
    }),
  );
});

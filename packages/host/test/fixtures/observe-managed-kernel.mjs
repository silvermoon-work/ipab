import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const auditFile = process.env.IPAB_TEST_KERNEL_AUDIT;
if (!auditFile) throw new Error("Missing isolated kernel audit path.");

const spawn = childProcess.spawn;
childProcess.spawn = function (command, args, options) {
  const child = spawn(command, args, options);
  if (/^ipab-kernel(?:\.exe)?$/i.test(path.basename(command))) {
    appendFileSync(
      auditFile,
      `${JSON.stringify({
        hostPid: process.pid,
        pid: child.pid,
        stateDir: args[args.indexOf("--state-dir") + 1],
      })}\n`,
    );
  }
  return child;
};
syncBuiltinESMExports();

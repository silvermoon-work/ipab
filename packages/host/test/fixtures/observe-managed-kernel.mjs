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

if (process.env.IPAB_TEST_LOSE_HOME_ACK) {
  const { L1Host } = await import("../../dist/l1-host.js");
  const getClient = L1Host.prototype.getKernelClient;
  const observed = new WeakSet();
  L1Host.prototype.getKernelClient = function () {
    const kernel = getClient.call(this);
    if (!observed.has(kernel)) {
      observed.add(kernel);
      const commit = kernel.content.commit.bind(kernel.content);
      kernel.content.commit = async (input) => {
        const result = await commit(input);
        if (input.changes.some((change) => change.path === "/lost-ack"))
          throw new Error("Injected loss of L0 commit acknowledgement.");
        return result;
      };
    }
    return kernel;
  };
}

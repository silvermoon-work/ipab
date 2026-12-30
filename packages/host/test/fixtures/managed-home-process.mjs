import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

const [account, homeId, interruption] = process.argv.slice(2);
if (!process.send) throw new Error("Missing managed Home fixture IPC.");
const auditFile = path.join(account, "kernel-spawns.ndjson");
process.env.IPAB_TEST_KERNEL_AUDIT = auditFile;
await import("./observe-managed-kernel.mjs");
const fork = childProcess.fork;
childProcess.fork = function (entry, args, options) {
  if (!String(entry).endsWith("/managed-home-daemon.js"))
    return fork(entry, args, options);
  const child = fork(entry, args, {
    ...options,
    env: {
      ...options.env,
      IPAB_TEST_KERNEL_AUDIT: auditFile,
    },
    execArgv: [
      ...options.execArgv,
      "--import",
      new URL("./observe-managed-kernel.mjs", import.meta.url).href,
    ],
  });
  if (interruption) {
    // Hold the real launcher at the IPC handoff, after it has persisted intent.
    const send = child.send.bind(child);
    child.send = function (value, callback) {
      if (value !== "start") return send(value, callback);
      const report = () => process.send({ interruption, hostPid: child.pid });
      if (interruption === "before") {
        report();
        return true;
      }
      return send(value, (error) => {
        if (error) callback(error);
        else report();
      });
    };
  }
  return child;
};
syncBuiltinESMExports();

const { connectIsolatedManagedHome } =
  await import("../../dist/managed-home-service.js");
const client = await connectIsolatedManagedHome(account);
const home = await client.initialize(homeId, randomUUID());
process.send({ identity: home.identity });
process.on("disconnect", () => client.close());
process.on("message", (message) => {
  void (async () => {
    if (message.operation === "close") {
      client.close();
      process.disconnect();
      return;
    }
    if (message.operation !== "write") {
      throw new Error("Unknown managed Home fixture command.");
    }
    const snapshot = await home.snapshot();
    await home.commit({
      expectedHead: snapshot.headCid,
      changes: [
        {
          kind: "bind",
          path: message.path,
          cid: message.cid,
          expect: { kind: "absent" },
        },
      ],
    });
    process.send({ inspection: await home.inspect(message.path) });
  })().catch((error) => {
    process.send({ error: String(error) });
    process.exitCode = 1;
    client.close();
    process.disconnect();
  });
});

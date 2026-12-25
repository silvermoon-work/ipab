import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import { writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

const attempts = [];
const kernels = [];
function blocked(api) {
  attempts.push(api);
  throw Object.assign(new Error(`Unexpected external I/O: ${api}`), {
    code: "ENETUNREACH",
  });
}
function local(path) {
  return (
    typeof path === "string" &&
    (process.platform === "win32"
      ? /^\\\\\.\\pipe\\[a-z0-9-]+$/iu.test(path)
      : path.startsWith("/") && path.endsWith(".sock"))
  );
}
function localSocket(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  return local(typeof first === "string" ? first : first?.path);
}
for (const [obj, method] of [
  [net, "connect"],
  [net, "createConnection"],
  [net.Socket.prototype, "connect"],
]) {
  const original = obj[method];
  obj[method] = function (...args) {
    return localSocket(args)
      ? original.apply(this, args)
      : blocked(`net.${method}`);
  };
}
for (const [protocol, obj] of [
  ["http", http],
  ["https", https],
]) {
  for (const method of ["request", "get"]) {
    const original = obj[method];
    obj[method] = function (...args) {
      return local(args[0]?.socketPath)
        ? original.apply(this, args)
        : blocked(`${protocol}.${method}`);
    };
  }
}
tls.connect = () => blocked("tls.connect");
dgram.createSocket = () => blocked("dgram.createSocket");
globalThis.fetch = () => blocked("fetch");
for (const obj of [dns, dns.promises]) {
  for (const name of Object.keys(obj)) {
    if (name === "lookup" || name.startsWith("resolve"))
      obj[name] = () => blocked(`dns.${name}`);
  }
}
const spawn = childProcess.spawn;
childProcess.spawn = function (file, args, options) {
  const child = spawn.call(this, file, args, options);
  if (/[\\/]ipab-kernel(?:\.exe)?$/iu.test(file)) {
    const record = {
      pid: child.pid,
      detached: options.detached === true,
      stateDir: args[args.indexOf("--state-dir") + 1],
      exited: false,
    };
    kernels.push(record);
    child.once("exit", () => {
      record.exited = true;
    });
  }
  return child;
};
syncBuiltinESMExports();
process.on("exit", () =>
  writeFileSync(
    process.env.IPAB_DIFF_PROBE,
    JSON.stringify({ kernels, attempts }),
  ),
);

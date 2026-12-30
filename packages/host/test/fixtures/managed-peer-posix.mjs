import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { connectVerifiedEndpoint } from "../../dist/managed-home-client.js";
import { verifyPeer } from "../../dist/managed-home-peer.js";

const root = await mkdtemp("/tmp/ipab-peer-");
const executable = path.join(root, "node");
const sockets = path.join(root, "sockets");
const endpoint = path.join(sockets, "peer.sock");
const signal = AbortSignal.timeout(10_000);
const children = [];
const foreignClient = `
  const c = require("node:net").createConnection(process.argv[1]);
  c.on("connect", () => { c.end(); });
`;
const foreignServer = `
  const s = require("node:net").createServer(c => {
    c.on("end", () => s.close());
    c.resume();
  });
  s.listen(process.argv[1], () => {
    require("node:fs").chmodSync(process.argv[1], 0o666);
    console.log("ready");
  });
  process.stdin.resume();
  process.stdin.on("end", () => s.close());
`;

function alien(code, socket) {
  const child = spawn(
    "sudo",
    ["-n", "-u", "nobody", "--", executable, "-e", code, socket],
    { stdio: ["pipe", "pipe", "inherit"], signal },
  );
  children.push(child);
  return child;
}

const sameUid = (error) => error?.code === "PEER_DENIED";
let server;
try {
  // The runner's Node tool cache may not be traversable by the second account.
  await copyFile(process.execPath, executable);
  await chmod(executable, 0o555);
  await mkdir(sockets);
  await chmod(sockets, 0o1777);
  await chmod(root, 0o711);
  server = createServer();
  server.listen(endpoint);
  await once(server, "listening", { signal });
  await chmod(endpoint, 0o666);
  const connection = once(server, "connection", { signal });
  const client = alien(foreignClient, endpoint);
  const clientExit = once(client, "exit", { signal });
  const [socket] = await connection;
  try {
    assert.throws(() => verifyPeer(socket), sameUid);
  } finally {
    socket.destroy();
  }
  assert.equal((await clientExit)[0], 0);
  server.close();
  await once(server, "close", { signal });

  const foreignEndpoint = path.join(sockets, "foreign.sock");
  const other = alien(foreignServer, foreignEndpoint);
  const otherExit = once(other, "exit", { signal });
  const [ready] = await once(other.stdout, "data", { signal });
  assert.match(String(ready), /ready/);
  await assert.rejects(connectVerifiedEndpoint(foreignEndpoint), sameUid);
  other.stdin.end();
  assert.equal((await otherExit)[0], 0);
  console.log(
    "Managed Home rejects both ends of a real different-UID connection.",
  );
} finally {
  server?.close();
  for (const child of children) child.stdin.end();
  await Promise.all(
    children
      .filter((child) => child.exitCode === null && child.signalCode === null)
      .map((child) => once(child, "exit")),
  );
  await rm(root, { force: true, recursive: true });
}

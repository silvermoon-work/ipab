import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { address, encode, load, sizeof, struct } from "koffi";
import {
  connectWindows,
  verifyWindowsPipePeer,
} from "../../dist/managed-home-windows.js";

const [serverName, clientName, sid] = process.argv.slice(2);
assert.match(serverName, /^ipab-host-[a-f0-9-]+$/);
assert.match(clientName, /^ipab-host-[a-f0-9-]+$/);
assert.match(sid, /^S-1-[0-9-]+$/);
assert.notEqual(sid, "S-1-5-18");
const pipe = (name) => `\\\\.\\pipe\\${name}`;
const kernel = load("kernel32.dll");
const advapi = load("advapi32.dll");
const sddl = advapi.func(
  "int ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32_t, _Out_ void **, void *)",
);
const makePipe = kernel.func(
  "void *CreateNamedPipeW(str16, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, void *)",
);
const accept = kernel.func("int ConnectNamedPipe(void *, void *)");
const lastError = kernel.func("uint32_t GetLastError()");
const close = kernel.func("int CloseHandle(void *)");
const free = kernel.func("void *LocalFree(void *)");
const descriptor = [null];
assert.ok(sddl(`O:${sid}D:P(A;;GA;;;${sid})(A;;GA;;;SY)`, 1, descriptor, null));
const sa = struct({
  length: "uint32_t",
  descriptor: "void *",
  inherit: "int",
});
const attributes = Buffer.alloc(sizeof(sa));
encode(attributes, sa, {
  length: attributes.length,
  descriptor: descriptor[0],
  inherit: 0,
});
const server = makePipe(
  pipe(serverName),
  0x80003,
  8,
  1,
  8192,
  8192,
  0,
  attributes,
);
free(descriptor[0]);
assert.notEqual(address(server), (1n << BigInt(sizeof("void *") * 8)) - 1n);

try {
  const result = accept(server, null);
  assert.ok(
    result || lastError() === 535,
    "foreign client connected through fixture DACL",
  );
  assert.throws(() => verifyWindowsPipePeer(server, "server"), {
    code: "PEER_DENIED",
  });
} finally {
  close(server);
}

const deadline = AbortSignal.timeout(10_000);
for (;;) {
  try {
    const socket = connectWindows(pipe(clientName));
    socket.destroy();
    assert.fail("Accepted a real pipe server running under LocalSystem");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "EBUSY") {
      await sleep(50, undefined, { signal: deadline });
      continue;
    }
    assert.equal(error?.code, "PEER_DENIED");
    // The native connection opened; denial came from the peer check, not the DACL.
    assert.equal(error?.cause?.code, "PEER_DENIED");
    break;
  }
}
console.log(
  "Managed Home rejects both ends of a real different-SID connection.",
);

import { closeSync } from "node:fs";
import { Socket } from "node:net";
import {
  address,
  alloc,
  decode,
  encode,
  free as freeAllocation,
  load,
  sizeof,
  struct,
} from "koffi";
import {
  denied,
  native,
  registerVerifiedWindowsPeer,
} from "./managed-home-peer.js";
import { ManagedHomeError } from "./managed-home-protocol.js";

type Handle = bigint | null;
const INVALID_HANDLE = (1n << BigInt(sizeof("void *") * 8)) - 1n;
const ioPending = 997;
const pipeConnected = 535;
const fileNotFound = 2;
const pipeBusy = 231;
const accessDenied = 5;

const kernel = load("kernel32.dll");
const advapi = load("advapi32.dll");
const node = load(null);
const close = native<(handle: Handle) => number>(
  kernel,
  "int CloseHandle(void *)",
);
const free = native<(handle: Handle) => Handle>(
  kernel,
  "void *LocalFree(void *)",
);
const lastError = native<() => number>(kernel, "uint32_t GetLastError()");
const current = native<() => Handle>(kernel, "void *GetCurrentProcess()");
const openProcess = native<
  (access: number, inherit: number, pid: number) => Handle
>(kernel, "void *OpenProcess(uint32_t, int, uint32_t)");
const openToken = native<
  (process: Handle, access: number, out: Handle[]) => number
>(advapi, "int OpenProcessToken(void *, uint32_t, _Out_ void **)");
const tokenInfo = native<
  (
    token: Handle,
    infoClass: number,
    data: Buffer | null,
    capacity: number,
    needed: Buffer,
  ) => number
>(
  advapi,
  "int GetTokenInformation(void *, uint32_t, void *, uint32_t, void *)",
);
const sidToString = native<(sid: Handle, out: Handle[]) => number>(
  advapi,
  "int ConvertSidToStringSidW(void *, _Out_ void **)",
);
const sddlToDescriptor = native<
  (sddl: string, version: number, out: Handle[], size: null) => number
>(
  advapi,
  "int ConvertStringSecurityDescriptorToSecurityDescriptorW(str16, uint32_t, _Out_ void **, void *)",
);
const serverPid = native<(pipe: Handle, pid: Buffer) => number>(
  kernel,
  "int GetNamedPipeServerProcessId(void *, void *)",
);
const clientPid = native<(pipe: Handle, pid: Buffer) => number>(
  kernel,
  "int GetNamedPipeClientProcessId(void *, void *)",
);
const pipeCreate = native<
  (
    name: string,
    mode: number,
    pipeMode: number,
    instances: number,
    out: number,
    input: number,
    timeout: number,
    security: Buffer,
  ) => Handle
>(
  kernel,
  "void *CreateNamedPipeW(str16, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t, void *)",
);
const pipeOpen = native<
  (
    name: string,
    access: number,
    share: number,
    security: null,
    disposition: number,
    flags: number,
    template: null,
  ) => Handle
>(
  kernel,
  "void *CreateFileW(str16, uint32_t, uint32_t, void *, uint32_t, uint32_t, void *)",
);
const pipeConnect = native<(pipe: Handle, overlapped: object) => number>(
  kernel,
  "int ConnectNamedPipe(void *, void *)",
);
const createEvent = native<
  (security: null, manualReset: number, initial: number, name: null) => Handle
>(kernel, "void *CreateEventW(void *, int, int, void *)");
const overlappedResult = native<
  (
    pipe: Handle,
    overlapped: object,
    transferred: number[],
    wait: number,
  ) => number
>(kernel, "int GetOverlappedResult(void *, void *, _Out_ uint32_t *, int)");
const cancel = native<(pipe: Handle, overlapped: object) => number>(
  kernel,
  "int CancelIoEx(void *, void *)",
);
const openFd = native<(pipe: Handle) => number>(
  node,
  "int uv_open_osfhandle(void *)",
);
const overlapType = struct({
  internal: "uintptr_t",
  internalHigh: "uintptr_t",
  offset: "uint32_t",
  offsetHigh: "uint32_t",
  event: "void *",
});
const securityType = struct({
  length: "uint32_t",
  descriptor: "void *",
  inherit: "int",
});

function socketFromHandle(handle: Handle, pid: number): Socket {
  const fd = openFd(handle);
  if (fd < 0) {
    close(handle);
    throw new ManagedHomeError(
      "HOST_NOT_READY",
      "Could not open the local named pipe descriptor.",
      true,
    );
  }
  try {
    const socket = new Socket({ fd, readable: true, writable: true });
    registerVerifiedWindowsPeer(socket, pid);
    return socket;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function sid(processHandle: Handle): string {
  const out: Handle[] = [null];
  if (!openToken(processHandle, 0x0008, out) || !out[0]) throw denied();
  const token = out[0];
  try {
    const needed = Buffer.alloc(4);
    tokenInfo(token, 1, null, 0, needed);
    const size = needed.readUInt32LE();
    if (size === 0 || size > 4096) throw denied();
    const data = Buffer.alloc(size);
    if (!tokenInfo(token, 1, data, size, needed)) throw denied();
    const userSid = decode(data, "void *") as Handle;
    if (!sidToString(userSid, out) || !out[0]) throw denied();
    try {
      return decode.string16(out[0]);
    } finally {
      free(out[0]);
    }
  } finally {
    close(token);
  }
}
const ownSid = sid(current());

export function verifyWindowsPipePeer(
  handle: Handle,
  side: "client" | "server",
): number {
  const peer = side === "client" ? serverPid : clientPid;
  const value = Buffer.alloc(4);
  if (!peer(handle, value)) throw denied();
  const pid = value.readUInt32LE();
  const processHandle = openProcess(0x1000, 0, pid);
  if (!processHandle) throw denied();
  try {
    if (
      sid(processHandle) !== ownSid ||
      !peer(handle, value) ||
      value.readUInt32LE() !== pid
    )
      throw denied();
    return pid;
  } finally {
    close(processHandle);
  }
}

function localName(endpoint: string): void {
  if (!/^\\\\\.\\pipe\\ipab-host-[\da-f-]+$/i.test(endpoint)) throw denied();
}

export function connectWindows(endpoint: string): Socket {
  localName(endpoint);
  // SQOS sets identification-only impersonation; only local pipe names are accepted.
  const handle = pipeOpen(endpoint, 0xc0000000, 0, null, 3, 0x40110000, null);
  if (handle === null || address(handle) === INVALID_HANDLE) {
    const error = lastError();
    if (error === accessDenied) throw denied();
    const code =
      error === fileNotFound
        ? "ENOENT"
        : error === pipeBusy
          ? "EBUSY"
          : "HOST_NOT_READY";
    throw new ManagedHomeError(
      code,
      `Could not connect to the local named pipe (${String(error)}).`,
      true,
    );
  }
  let pid: number;
  try {
    pid = verifyWindowsPipePeer(handle, "client");
  } catch (error) {
    close(handle);
    throw denied(error);
  }
  return socketFromHandle(handle, pid);
}

export function startWindowsPipe(
  endpoint: string,
  accept: (socket: Socket) => void,
  failed: (error: unknown) => void,
): { close: () => Promise<void> } {
  localName(endpoint);
  const sddl: Handle[] = [null];
  if (
    !sddlToDescriptor(`O:${ownSid}D:P(A;;GA;;;${ownSid})`, 1, sddl, null) ||
    !sddl[0]
  )
    throw denied();
  const descriptor = sddl[0];
  const security = Buffer.alloc(sizeof(securityType));
  encode(security, securityType, {
    length: security.length,
    descriptor,
    inherit: 0,
  });
  const state = { stopped: false };
  let waiting: { handle: Handle; overlapped: object } | undefined;
  const listener = (first: boolean) => {
    // FILE_FLAG_FIRST_PIPE_INSTANCE and PIPE_REJECT_REMOTE_CLIENTS.
    const mode = first ? 0x40080003 : 0x40000003;
    const pipe = pipeCreate(
      endpoint,
      mode,
      8,
      255,
      65_536,
      65_536,
      0,
      security,
    );
    if (pipe === null || address(pipe) === INVALID_HANDLE) {
      const code = lastError();
      throw new ManagedHomeError(
        code === accessDenied ? "PEER_DENIED" : "HOST_NOT_READY",
        `Could not open a local named pipe listener (${String(code)}).`,
      );
    }
    return pipe;
  };
  let first: Handle;
  try {
    first = listener(true);
  } catch (error) {
    free(descriptor);
    throw error;
  }
  const acceptConnection = async (pipe: Handle) => {
    const event = createEvent(null, 1, 0, null);
    if (!event) throw new Error("Could not allocate a pipe accept event.");
    let overlapped: object | undefined;
    try {
      // Windows retains OVERLAPPED until the accept finishes, even after cancellation.
      const request = alloc(overlapType, 1) as object;
      overlapped = request;
      encode(request, overlapType, {
        internal: 0,
        internalHigh: 0,
        offset: 0,
        offsetHigh: 0,
        event,
      });
      if (pipeConnect(pipe, request)) return true;
      const code = lastError();
      if (code === pipeConnected) return true;
      if (code !== ioPending) {
        throw new Error(
          `Could not accept a named pipe connection (${String(code)}).`,
        );
      }
      waiting = { handle: pipe, overlapped: request };
      return await new Promise<boolean>((resolve, reject) => {
        try {
          overlappedResult.async(
            pipe,
            request,
            [0],
            1,
            (error: unknown, result) => {
              if (error instanceof Error) reject(error);
              else if (error !== null && error !== undefined)
                reject(new Error("Named pipe wait failed.", { cause: error }));
              else resolve(result !== 0);
            },
          );
        } catch (error) {
          cancel(pipe, request);
          overlappedResult(pipe, request, [0], 1);
          reject(
            new Error("Could not schedule the named pipe wait.", {
              cause: error,
            }),
          );
        }
      });
    } finally {
      waiting = undefined;
      if (overlapped) freeAllocation(overlapped);
      close(event);
    }
  };
  const run = (async () => {
    let pipe = first;
    try {
      for (;;) {
        const accepted = await acceptConnection(pipe);
        if (state.stopped) return;
        if (!accepted)
          throw new Error(
            "The named pipe listener could not finish accepting a connection.",
          );
        // Keep one listening instance available while the accepted socket is handed to HTTP.
        const next = listener(false);
        let pid: number;
        try {
          pid = verifyWindowsPipePeer(pipe, "server");
        } catch (error) {
          if (
            !(error instanceof ManagedHomeError) ||
            error.code !== "PEER_DENIED"
          ) {
            close(next);
            throw error;
          }
          close(pipe);
          pipe = next;
          continue;
        }
        const owned = pipe;
        pipe = next;
        accept(socketFromHandle(owned, pid));
      }
    } finally {
      close(pipe);
    }
  })()
    .catch(failed)
    .finally(() => free(descriptor));
  return {
    close: async () => {
      state.stopped = true;
      if (waiting) cancel(waiting.handle, waiting.overlapped);
      await run;
    },
  };
}

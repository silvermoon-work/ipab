import type { Socket } from "node:net";
import { load, type LibraryHandle, type KoffiFunc } from "koffi";
import { ManagedHomeError } from "./managed-home-protocol.js";

export function native<T extends (...args: never[]) => unknown>(
  lib: LibraryHandle,
  signature: string,
): KoffiFunc<T> {
  return lib.func(signature) as KoffiFunc<T>;
}

export function denied(cause?: unknown): ManagedHomeError {
  return new ManagedHomeError(
    "PEER_DENIED",
    "Could not verify the local IPC peer as the current OS user.",
    false,
    { cause },
  );
}

let verifyUnix: ((fd: number, uid: number) => boolean) | undefined;

function unixCredentials(): typeof verifyUnix {
  const lib = load(null);
  if (process.platform === "linux") {
    const getsockopt = native<
      (
        fd: number,
        level: number,
        option: number,
        data: Buffer,
        size: Buffer,
      ) => number
    >(lib, "int getsockopt(int, int, int, void *, void *)");
    return (fd, uid) => {
      const peer = Buffer.alloc(12);
      const size = Buffer.alloc(4);
      if (process.arch === "ppc64" || process.arch === "s390x")
        size.writeUInt32BE(peer.length);
      else size.writeUInt32LE(peer.length);
      const view = new Uint32Array(peer.buffer, peer.byteOffset, 3);
      return (
        getsockopt(fd, 1, 17, peer, size) === 0 &&
        view[0] !== 0 &&
        view[1] === uid
      );
    };
  }
  if (process.platform === "darwin") {
    const getpeereid = native<(fd: number, uid: Buffer, gid: Buffer) => number>(
      lib,
      "int getpeereid(int, void *, void *)",
    );
    return (fd, uid) => {
      const peer = Buffer.alloc(4);
      return (
        getpeereid(fd, peer, Buffer.alloc(4)) === 0 &&
        peer.readUInt32LE() === uid
      );
    };
  }
  return undefined;
}

const windowsPeers = new WeakMap<Socket, number>();

export function registerVerifiedWindowsPeer(socket: Socket, pid: number): void {
  windowsPeers.set(socket, pid);
}

export function verifyPeer(socket: Socket): number | undefined {
  try {
    if (process.platform === "win32") {
      const pid = windowsPeers.get(socket);
      if (pid === undefined) throw denied();
      return pid;
    }
    const handle: unknown = "_handle" in socket ? socket._handle : null;
    const fd =
      handle && typeof handle === "object" && "fd" in handle ? handle.fd : null;
    const uid = process.geteuid?.();
    verifyUnix ??= unixCredentials();
    if (
      typeof fd !== "number" ||
      fd < 0 ||
      uid === undefined ||
      !verifyUnix?.(fd, uid)
    )
      throw denied();
    return undefined;
  } catch (error) {
    if (error instanceof ManagedHomeError) throw error;
    throw denied(error);
  }
}

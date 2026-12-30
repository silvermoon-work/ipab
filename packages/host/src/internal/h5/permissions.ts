import { chmod, chown, lstat } from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";
import { load } from "koffi";
import { native } from "../../managed-home-peer.js";
import { demand } from "./protocol.js";

type Permissions =
  | { kind: "posix"; mode: number; uid: number; gid: number }
  | { kind: "windows"; descriptor: string };

function windowsSecurity() {
  const lib = load("advapi32.dll");
  const get = native<
    (
      name: string,
      info: number,
      buf: Buffer | null,
      size: number,
      used: Buffer,
    ) => number
  >(
    lib,
    "int __stdcall GetFileSecurityW(str16, uint32_t, void *, uint32_t, void *)",
  );
  const set = native<(name: string, info: number, buf: Buffer) => number>(
    lib,
    "int __stdcall SetFileSecurityW(str16, uint32_t, void *)",
  );
  const ownerGroupDacl = 7;
  return {
    read(file: string): Buffer {
      const name = path.toNamespacedPath(file);
      const needed = Buffer.alloc(4);
      get(name, ownerGroupDacl, null, 0, needed);
      const size = needed.readUInt32LE();
      demand(size >= 20 && size <= 128 * 1024, "ACL_UNAVAILABLE", "backup ACL");
      const descriptor = Buffer.alloc(size);
      demand(
        get(name, ownerGroupDacl, descriptor, size, needed) !== 0,
        "ACL_UNAVAILABLE",
        "backup ACL",
      );
      return descriptor.subarray(0, needed.readUInt32LE());
    },
    apply(file: string, descriptor: Buffer): void {
      const protectedDacl = (descriptor.readUInt16LE(2) & 0x1000) !== 0;
      demand(
        set(
          path.toNamespacedPath(file),
          ownerGroupDacl + (protectedDacl ? 0x80000000 : 0x20000000),
          descriptor,
        ) !== 0,
        "ACL_RESTORE_FAILED",
        "backup ACL",
      );
    },
  };
}

let windows: ReturnType<typeof windowsSecurity> | undefined;

export function permissions(file: string, stat: Stats): Permissions {
  if (process.platform !== "win32") {
    return {
      kind: "posix",
      mode: stat.mode & 0o7777,
      uid: stat.uid,
      gid: stat.gid,
    };
  }
  windows ??= windowsSecurity();
  return { kind: "windows", descriptor: windows.read(file).toString("base64") };
}

export async function applyPermissions(file: string, source: Permissions) {
  if (source.kind === "windows") {
    windows ??= windowsSecurity();
    const descriptor = Buffer.from(source.descriptor, "base64");
    if (!descriptor.equals(windows.read(file))) windows.apply(file, descriptor);
    demand(
      descriptor.equals(windows.read(file)),
      "ACL_RESTORE_FAILED",
      "backup ACL",
    );
    return;
  }
  const { uid, gid, mode } = source;
  demand((mode & 0o6000) === 0, "UNSAFE_ENTRY", "setuid or setgid");
  const target = await lstat(file);
  if (target.gid !== gid || target.uid !== uid) await chown(file, uid, gid);
  if ((target.mode & 0o7777) !== mode) await chmod(file, mode);
}

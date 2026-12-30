import { parseStrictJson } from "@ipab/kernel-client";
import type { Change, Condition } from "@ipab/host-client";
import type { Socket } from "node:net";
import type { HomeIdentity } from "./managed-home-store.js";

export const HOME_PATH = "/v1/managed-home";
export const HOME_UPGRADE = "ipab-home-v1";
export const HOME_HANDSHAKE_MS = 3_000;
export const HOME_PENDING_LIMIT = 32;
const MAX_FRAME = 256 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class ManagedHomeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ManagedHomeError";
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export function invalid(message: string): never {
  throw new ManagedHomeError("INVALID_INPUT", message);
}

export function fields(
  value: unknown,
  ...keys: string[]
): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== keys.length ||
    !keys.every((key) => Object.hasOwn(value, key))
  ) {
    invalid("Unexpected managed Home fields.");
  }
  return value as Record<string, unknown>;
}

export function text(value: unknown, field: string, limit = 128): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > limit ||
    value.trim() !== value ||
    value.normalize() !== value ||
    /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
  ) {
    invalid(`Invalid managed Home ${field}.`);
  }
  return value;
}

export function identity(value: unknown): HomeIdentity {
  const { owner, homeId, deviceId, rootId } = fields(
    value,
    "owner",
    "homeId",
    "deviceId",
    "rootId",
  );
  if (owner !== "runtime" && owner !== "local") invalid("Unknown Home owner.");
  return {
    owner,
    homeId: text(homeId, "homeId"),
    deviceId: text(deviceId, "deviceId"),
    rootId: text(rootId, "rootId"),
  };
}

export function contentPath(value: unknown): string {
  const path = text(value, "path", 4096);
  if (!path.startsWith("/")) invalid("Home path must be absolute.");
  return path;
}

function condition(value: unknown): Condition {
  if (typeof value !== "object" || value === null || !("kind" in value)) {
    return invalid("Missing Home path condition.");
  }
  switch (value.kind) {
    case "any":
    case "absent":
      fields(value, "kind");
      return { kind: value.kind };
    case "equal":
      return {
        kind: "equal",
        cid: text(fields(value, "kind", "cid").cid, "CID"),
      };
    default:
      return invalid("Unknown Home path condition.");
  }
}

export interface HomeCommit {
  readonly expectedHead: string;
  readonly changes: readonly Change[];
}

export function commitInput(value: unknown): HomeCommit {
  const { expectedHead, changes } = fields(value, "expectedHead", "changes");
  if (!Array.isArray(changes) || changes.length === 0)
    invalid("Missing Home changes.");
  return {
    expectedHead: text(expectedHead, "expected head"),
    changes: changes.map((item: unknown): Change => {
      if (typeof item !== "object" || item === null || !("kind" in item)) {
        return invalid("Invalid Home change.");
      }
      if (item.kind === "bind") {
        const { path, cid, expect } = fields(
          item,
          "kind",
          "path",
          "cid",
          "expect",
        );
        return {
          kind: "bind",
          path: contentPath(path),
          cid: text(cid, "CID"),
          expect: condition(expect),
        };
      }
      if (item.kind === "remove") {
        const { path, expect } = fields(item, "kind", "path", "expect");
        return {
          kind: "remove",
          path: contentPath(path),
          expect: condition(expect),
        };
      }
      return invalid("Unknown Home change.");
    }),
  };
}

export function sendFrame(socket: Socket, value: unknown): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > MAX_FRAME) invalid("Managed Home frame too large.");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(bytes.length);
  return new Promise((resolve, reject) => {
    socket.write(Buffer.concat([header, bytes]), (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export function receiveFrames(
  socket: Socket,
  first: Buffer,
  onFrame: (frame: unknown) => void,
  disconnect: () => void,
): void {
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  const close = () => {
    disconnect();
    socket.destroy();
  };
  const receive = (chunk: Buffer) => {
    try {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 4) {
        const size = buffer.readUInt32BE();
        if (size === 0 || size > MAX_FRAME)
          invalid("Invalid managed Home frame length.");
        if (buffer.length < size + 4) break;
        const frame: unknown = parseStrictJson(
          utf8.decode(buffer.subarray(4, size + 4)),
        );
        buffer = buffer.subarray(size + 4);
        onFrame(frame);
      }
    } catch {
      close();
    }
  };
  socket.on("data", receive);
  socket.once("end", close);
  socket.once("error", close);
  socket.once("close", close);
  if (first.length) receive(first);
  socket.resume();
}

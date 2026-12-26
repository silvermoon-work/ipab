import { TextDecoder } from "node:util";

const maxFrame = 64 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function* readFrames(input: AsyncIterable<Buffer>) {
  const buffer = Buffer.alloc(maxFrame);
  let length = 0;
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const size = end - start;
      if (length + size > maxFrame) throw new Error("FRAME_TOO_LARGE");
      chunk.copy(buffer, length, start, end);
      length += size;
      if (newline < 0) break;
      const message: unknown = JSON.parse(
        decoder.decode(buffer.subarray(0, length)),
      );
      length = 0;
      start = end + 1;
      yield message;
    }
  }
  if (length !== 0) throw new Error("INCOMPLETE_FRAME");
}

export type Action =
  | "install"
  | "openConsole"
  | "state"
  | "logs"
  | "diagnostics"
  | "start"
  | "stop"
  | "restart";

export type Request =
  | { kind: "refresh" }
  | { kind: "poll" }
  | { kind: "ack"; id: number; launched: boolean }
  | {
      kind: "request";
      id: number;
      revision: number;
      action: Action;
      confirmed: boolean;
      validBefore: number;
    };

function isCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function decodeRequest(value: unknown, lastSeq: number) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("INVALID_REQUEST");
  }
  const fields: Record<string, unknown> = Object.fromEntries(
    Object.entries(value),
  );
  const {
    v,
    seq,
    kind,
    id,
    revision,
    action,
    confirmed,
    launched,
    validBefore,
  } = fields;
  const size = Object.keys(fields).length;
  if (v !== 2 || !isCounter(seq)) throw new Error("INVALID_REQUEST");
  if (seq <= lastSeq) return null;
  let request: Request;
  if ((kind === "refresh" || kind === "poll") && size === 3) {
    request = { kind };
  } else if (
    kind === "ack" &&
    size === 5 &&
    isCounter(id) &&
    typeof launched === "boolean"
  ) {
    request = { kind, id, launched };
  } else if (
    kind === "request" &&
    size === 8 &&
    isCounter(id) &&
    isCounter(revision) &&
    isCounter(validBefore) &&
    typeof confirmed === "boolean" &&
    (action === "install" ||
      action === "openConsole" ||
      action === "state" ||
      action === "logs" ||
      action === "diagnostics" ||
      action === "start" ||
      action === "stop" ||
      action === "restart")
  ) {
    request = { kind, id, revision, action, confirmed, validBefore };
  } else {
    throw new Error("INVALID_REQUEST");
  }
  return { seq, request };
}

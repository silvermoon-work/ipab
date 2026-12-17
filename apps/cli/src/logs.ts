import {
  lstat,
  mkdir,
  open,
  unlink,
  rmdir,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { HostError } from "./errors.js";

async function directory(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new HostError("Invalid execution log directory.");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function location(stateDirectory: string, id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id))
    throw new HostError("Invalid execution log identity.");
  return join(stateDirectory, "logs", id);
}

export async function logFiles(
  stateDirectory: string,
  id: string,
): Promise<{ stdout: string | null; stderr: string | null }> {
  const result: { stdout: string | null; stderr: string | null } = {
    stdout: null,
    stderr: null,
  };
  if (!(await directory(join(stateDirectory, "logs")))) return result;
  const path = location(stateDirectory, id);
  if (!(await directory(path))) return result;
  for (const stream of ["stdout", "stderr"] as const) {
    const file = join(path, `${stream}.log`);
    try {
      const stat = await lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink())
        throw new HostError("Invalid execution log file.");
      result[stream] = file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return result;
}

export async function removeLogs(
  stateDirectory: string,
  id: string,
): Promise<void> {
  const files = await logFiles(stateDirectory, id);
  for (const file of Object.values(files)) {
    if (file) {
      try {
        await unlink(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  if (!(await directory(join(stateDirectory, "logs")))) return;
  const path = location(stateDirectory, id);
  try {
    await rmdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export const DEFAULT_MAX_EXECUTION_LOG_BYTES = 16 * 1024 * 1024;
export const DEFAULT_LOG_HIGH_WATER_BYTES = 256 * 1024;

export interface ExecutionLogsOptions {
  readonly maxBytesPerStream?: number;
  readonly highWaterBytes?: number;
}

export class ExecutionLogs {
  private readonly maxBytesPerStream: number;
  private readonly highWaterBytes: number;
  private readonly writtenBytes = { stdout: 0, stderr: 0 };
  private readonly queuedBytes = { stdout: 0, stderr: 0 };
  private readonly truncated = { stdout: false, stderr: false };
  private readonly pausedSources = new Map<"stdout" | "stderr", Readable>();
  private readonly chains: Record<"stdout" | "stderr", Promise<void>> = {
    stdout: Promise.resolve(),
    stderr: Promise.resolve(),
  };
  private hasFailure = false;
  private closed = false;

  private constructor(
    private readonly stdout: FileHandle,
    private readonly stderr: FileHandle,
    options: ExecutionLogsOptions = {},
  ) {
    const rawMax = options.maxBytesPerStream ?? DEFAULT_MAX_EXECUTION_LOG_BYTES;
    this.maxBytesPerStream =
      Number.isFinite(rawMax) && rawMax >= 0
        ? Math.floor(rawMax)
        : DEFAULT_MAX_EXECUTION_LOG_BYTES;
    const rawHwm = options.highWaterBytes ?? DEFAULT_LOG_HIGH_WATER_BYTES;
    this.highWaterBytes =
      Number.isFinite(rawHwm) && rawHwm >= 1
        ? Math.floor(rawHwm)
        : DEFAULT_LOG_HIGH_WATER_BYTES;
  }

  static async create(
    stateDirectory: string,
    id: string,
    options?: ExecutionLogsOptions,
  ): Promise<ExecutionLogs> {
    const parent = join(stateDirectory, "logs");
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await directory(parent);
    const path = location(stateDirectory, id);
    await mkdir(path, { mode: 0o700 });
    const stdout = await open(join(path, "stdout.log"), "wx", 0o600);
    try {
      return new ExecutionLogs(
        stdout,
        await open(join(path, "stderr.log"), "wx", 0o600),
        options,
      );
    } catch (error) {
      await stdout.close();
      throw error;
    }
  }

  get failed(): boolean {
    return this.hasFailure;
  }

  isTruncated(stream: "stdout" | "stderr"): boolean {
    return this.truncated[stream];
  }

  private sliceWithinBudget(
    stream: "stdout" | "stderr",
    chunk: Buffer,
  ): Buffer | null {
    const remaining = this.maxBytesPerStream - this.writtenBytes[stream];
    if (remaining <= 0) {
      this.truncated[stream] = true;
      return null;
    }
    if (chunk.byteLength <= remaining) {
      this.writtenBytes[stream] += chunk.byteLength;
      return chunk;
    }
    this.writtenBytes[stream] += remaining;
    this.truncated[stream] = true;
    return chunk.subarray(0, remaining);
  }

  enqueue(
    stream: "stdout" | "stderr",
    chunk: Buffer,
    source?: Readable | null,
  ): void {
    if (this.closed || this.hasFailure || chunk.byteLength === 0) return;
    const toWrite = this.sliceWithinBudget(stream, chunk);
    if (!toWrite || toWrite.byteLength === 0) return;

    this.queuedBytes[stream] += toWrite.byteLength;
    if (
      source &&
      this.queuedBytes[stream] >= this.highWaterBytes &&
      !this.pausedSources.has(stream)
    ) {
      this.pausedSources.set(stream, source);
      source.pause();
    }

    const bytes = toWrite.byteLength;
    this.chains[stream] = this.chains[stream]
      .then(async () => {
        if (this.closed) return;
        await this[stream].write(toWrite);
      })
      .catch(() => {
        this.hasFailure = true;
      })
      .finally(() => {
        this.queuedBytes[stream] = Math.max(
          0,
          this.queuedBytes[stream] - bytes,
        );
        const paused = this.pausedSources.get(stream);
        if (
          paused &&
          (this.queuedBytes[stream] <= Math.floor(this.highWaterBytes / 2) ||
            this.closed ||
            this.hasFailure)
        ) {
          this.pausedSources.delete(stream);
          paused.resume();
        }
      });
  }

  async forward(
    source: Readable,
    destination: Writable,
    stream: "stdout" | "stderr",
  ): Promise<void> {
    for await (const chunk of source) {
      if (!Buffer.isBuffer(chunk))
        throw new HostError("Invalid execution output bytes.");
      const toWrite = this.sliceWithinBudget(stream, chunk);
      if (toWrite && toWrite.byteLength > 0) {
        await this[stream].write(toWrite);
      }
      await new Promise<void>((resolve, reject) => {
        destination.write(chunk, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.chains.stdout, this.chains.stderr]);
    this.closed = true;
    for (const [stream, paused] of this.pausedSources) {
      this.pausedSources.delete(stream);
      paused.resume();
    }
    const results = await Promise.allSettled([
      this.stdout.close(),
      this.stderr.close(),
    ]);
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
}

export const LOG_PAGE_MAX_BYTES = 16 * 1024;
export const LOG_SUMMARY_MAX_BYTES = 2 * 1024;
const LOG_OVERLAP_BYTES = 512;
const SENSITIVE_KEY_PATTERN =
  /((?:authorization|bearer|token|secret|password|passwd|api[_-]?key|private[_-]?key|x-ipab-web)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;
const BEARER_PATTERN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{4,}/gi;

export function redactSensitiveText(
  input: string,
  knownSecrets: readonly string[] = [],
): string {
  // Check ultra-long sensitive lines first before regex replacements shorten them.
  let output = input
    .split("\n")
    .map((line) => {
      if (
        line.length > 2048 &&
        /(?:bearer|token|secret|password|authorization|private[_-]?key)/i.test(
          line,
        )
      ) {
        return "[REDACTED_LONG_SENSITIVE_LINE]";
      }
      return line;
    })
    .join("\n");
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4 && output.includes(secret)) {
      output = output.split(secret).join("[REDACTED]");
    }
  }
  output = output.replace(BEARER_PATTERN, "$1[REDACTED]");
  output = output.replace(SENSITIVE_KEY_PATTERN, "$1[REDACTED]");
  return output;
}

function findSensitiveRanges(
  text: string,
  knownSecrets: readonly string[],
): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  for (const secret of knownSecrets) {
    if (!secret || secret.length < 4) continue;
    let from = 0;
    for (;;) {
      const idx = text.indexOf(secret, from);
      if (idx < 0) break;
      ranges.push({ start: idx, end: idx + secret.length });
      from = idx + secret.length;
    }
  }
  for (const pattern of [BEARER_PATTERN, SENSITIVE_KEY_PATTERN]) {
    const regex = new RegExp(pattern.source, pattern.flags);
    for (const match of text.matchAll(regex)) {
      const prefixLen = match[1]?.length ?? 0;
      const start = match.index + prefixLen;
      const end = match.index + match[0].length;
      if (end > start) ranges.push({ start, end });
    }
  }
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [ranges[0]!];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1]!;
    const cur = ranges[i]!;
    if (cur.start <= prev.end) {
      prev.end = Math.max(prev.end, cur.end);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function sliceRedactedWindow(
  fullText: string,
  coreStart: number,
  coreEnd: number,
  knownSecrets: readonly string[],
): string {
  const ranges = findSensitiveRanges(fullText, knownSecrets);
  let cursor = coreStart;
  let out = "";
  for (const range of ranges) {
    if (range.end <= coreStart) continue;
    if (range.start >= coreEnd) break;
    if (range.start > cursor) {
      out += fullText.slice(cursor, Math.min(range.start, coreEnd));
    }
    // Emit [REDACTED] once when the sensitive span starts inside this window,
    // or at window start if a boundary-spanning secret started in the overlap prefix.
    if (range.start >= coreStart || cursor === coreStart) {
      out += "[REDACTED]";
    }
    cursor = Math.min(coreEnd, range.end);
  }
  if (cursor < coreEnd) {
    out += fullText.slice(cursor, coreEnd);
  }
  return out;
}

function trimUtf8Boundaries(
  buf: Buffer,
  trimStart: boolean,
  trimEnd: boolean,
): Buffer {
  let start = 0;
  let end = buf.length;
  if (trimStart) {
    while (start < end && (buf[start]! & 0xc0) === 0x80) start++;
  }
  if (trimEnd && end > start) {
    // Walk back at most 3 bytes to see if an incomplete UTF-8 sequence sits at the end.
    let lead = end - 1;
    while (lead > start && end - lead < 4 && (buf[lead]! & 0xc0) === 0x80) {
      lead--;
    }
    const byte = buf[lead]!;
    let expected = 1;
    if ((byte & 0xe0) === 0xc0) expected = 2;
    else if ((byte & 0xf0) === 0xe0) expected = 3;
    else if ((byte & 0xf8) === 0xf0) expected = 4;
    if (lead + expected > end) end = lead;
  }
  return buf.subarray(start, end);
}

export interface RedactedLogPage {
  readonly state: "ok" | "disabled" | "missing" | "error";
  readonly text: string;
  readonly offsetBytes: number;
  readonly nextOffsetBytes: number | null;
  readonly totalBytes: number | null;
  readonly truncated: boolean;
  readonly error: string | null;
}

export async function readRedactedLogPage(
  stateDirectory: string,
  runId: string,
  stream: "stdout" | "stderr",
  options: {
    logEnabled: boolean;
    offsetBytes?: number;
    limitBytes?: number;
    knownSecrets?: readonly string[];
  },
): Promise<RedactedLogPage> {
  if (!options.logEnabled) {
    return {
      state: "disabled",
      text: "",
      offsetBytes: 0,
      nextOffsetBytes: null,
      totalBytes: null,
      truncated: false,
      error: null,
    };
  }
  const offset = Math.max(0, Math.trunc(options.offsetBytes ?? 0));
  const limit = Math.max(
    1,
    Math.min(
      LOG_PAGE_MAX_BYTES,
      Math.trunc(options.limitBytes ?? LOG_PAGE_MAX_BYTES),
    ),
  );
  let filePath: string;
  try {
    if (!(await directory(join(stateDirectory, "logs")))) {
      return {
        state: "missing",
        text: "",
        offsetBytes: offset,
        nextOffsetBytes: null,
        totalBytes: null,
        truncated: false,
        error: null,
      };
    }
    const runDir = location(stateDirectory, runId);
    if (!(await directory(runDir))) {
      return {
        state: "missing",
        text: "",
        offsetBytes: offset,
        nextOffsetBytes: null,
        totalBytes: null,
        truncated: false,
        error: null,
      };
    }
    filePath = join(runDir, `${stream}.log`);
    const preStat = await lstat(filePath);
    if (!preStat.isFile() || preStat.isSymbolicLink()) {
      return {
        state: "error",
        text: "",
        offsetBytes: offset,
        nextOffsetBytes: null,
        totalBytes: null,
        truncated: false,
        error: "Invalid execution log file.",
      };
    }
    const handle = await open(filePath, "r");
    try {
      const postStat = await handle.stat();
      if (
        !postStat.isFile() ||
        postStat.dev !== preStat.dev ||
        postStat.ino !== preStat.ino
      ) {
        return {
          state: "error",
          text: "",
          offsetBytes: offset,
          nextOffsetBytes: null,
          totalBytes: null,
          truncated: false,
          error: "Execution log file identity changed while opening.",
        };
      }
      const totalBytes = postStat.size;
      if (offset >= totalBytes) {
        return {
          state: "ok",
          text: "",
          offsetBytes: offset,
          nextOffsetBytes: null,
          totalBytes,
          truncated: false,
          error: null,
        };
      }
      // Read overlap context before/after window so secrets split across page boundaries are still redacted.
      const readStart = Math.max(0, offset - LOG_OVERLAP_BYTES);
      const windowEnd = Math.min(totalBytes, offset + limit);
      const readEnd = Math.min(totalBytes, windowEnd + LOG_OVERLAP_BYTES);
      const rawBuf = Buffer.alloc(readEnd - readStart);
      const { bytesRead } = await handle.read(
        rawBuf,
        0,
        rawBuf.length,
        readStart,
      );
      const actual = rawBuf.subarray(0, bytesRead);
      const prefixBytes = offset - readStart;
      const coreEndInBuf = Math.min(
        bytesRead,
        prefixBytes + (windowEnd - offset),
      );
      const prefixStr = trimUtf8Boundaries(
        actual.subarray(0, prefixBytes),
        readStart > 0,
        true,
      ).toString("utf8");
      const coreStr = trimUtf8Boundaries(
        actual.subarray(prefixBytes, coreEndInBuf),
        offset > 0,
        windowEnd < totalBytes,
      ).toString("utf8");
      const suffixStr = trimUtf8Boundaries(
        actual.subarray(coreEndInBuf),
        true,
        readEnd < totalBytes,
      ).toString("utf8");
      const combined = `${prefixStr}${coreStr}${suffixStr}`;
      let text = sliceRedactedWindow(
        combined,
        prefixStr.length,
        prefixStr.length + coreStr.length,
        options.knownSecrets ?? [],
      );
      if (Buffer.byteLength(text, "utf8") > limit) {
        text = trimUtf8Boundaries(
          Buffer.from(text, "utf8").subarray(0, limit),
          false,
          true,
        ).toString("utf8");
      }
      const truncated = windowEnd < totalBytes;
      return {
        state: "ok",
        text,
        offsetBytes: offset,
        nextOffsetBytes: truncated ? windowEnd : null,
        totalBytes,
        truncated,
        error: null,
      };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        state: "missing",
        text: "",
        offsetBytes: offset,
        nextOffsetBytes: null,
        totalBytes: null,
        truncated: false,
        error: null,
      };
    }
    return {
      state: "error",
      text: "",
      offsetBytes: offset,
      nextOffsetBytes: null,
      totalBytes: null,
      truncated: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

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
import { redactText, redactWindowSlice } from "./redaction.js";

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
const LOG_OVERLAP_BYTES = 2560;

export function redactSensitiveText(
  input: string,
  knownSecrets: readonly string[] = [],
): string {
  return redactText(input, knownSecrets, { placeholder: "[REDACTED]" });
}

function utf8LeadExpectedLength(byte: number): number {
  if ((byte & 0x80) === 0) return 1;
  if ((byte & 0xe0) === 0xc0) return 2;
  if ((byte & 0xf0) === 0xe0) return 3;
  if ((byte & 0xf8) === 0xf0) return 4;
  return 1;
}

function utf8BoundaryOffsets(
  buf: Buffer,
  trimStart: boolean,
  trimEnd: boolean,
): { start: number; end: number } {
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
    const expected = utf8LeadExpectedLength(buf[lead]!);
    if (lead + expected > end) end = lead;
  }
  return { start, end };
}

function trimUtf8Boundaries(
  buf: Buffer,
  trimStart: boolean,
  trimEnd: boolean,
): Buffer {
  const { start, end } = utf8BoundaryOffsets(buf, trimStart, trimEnd);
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
      const coreRaw = actual.subarray(prefixBytes, coreEndInBuf);
      const coreTrim = utf8BoundaryOffsets(
        coreRaw,
        offset > 0,
        windowEnd < totalBytes,
      );
      let coreStartInBuf = prefixBytes + coreTrim.start;
      let coreAlignedEndInBuf = prefixBytes + coreTrim.end;
      // Guarantee forward progress when limitBytes is smaller than a single multi-byte UTF-8 char.
      if (
        coreAlignedEndInBuf === coreStartInBuf &&
        coreStartInBuf < bytesRead
      ) {
        const expected = utf8LeadExpectedLength(actual[coreStartInBuf]!);
        coreAlignedEndInBuf = Math.min(bytesRead, coreStartInBuf + expected);
      }
      if (coreAlignedEndInBuf === coreStartInBuf) {
        coreStartInBuf = prefixBytes;
        coreAlignedEndInBuf = coreEndInBuf;
      }

      const prefixStr = trimUtf8Boundaries(
        actual.subarray(0, coreStartInBuf),
        readStart > 0,
        true,
      ).toString("utf8");
      const coreStr = actual
        .subarray(coreStartInBuf, coreAlignedEndInBuf)
        .toString("utf8");
      const suffixStr = trimUtf8Boundaries(
        actual.subarray(coreAlignedEndInBuf),
        false,
        readEnd < totalBytes,
      ).toString("utf8");
      const combined = `${prefixStr}${coreStr}${suffixStr}`;
      const text = redactWindowSlice(
        combined,
        prefixStr.length,
        prefixStr.length + coreStr.length,
        options.knownSecrets ?? [],
        "[REDACTED]",
      );
      const consumedEnd = Math.min(totalBytes, readStart + coreAlignedEndInBuf);
      const truncated = consumedEnd < totalBytes;
      return {
        state: "ok",
        text,
        offsetBytes: offset,
        nextOffsetBytes: truncated ? consumedEnd : null,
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

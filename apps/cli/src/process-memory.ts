import { spawn as nodeSpawn } from "node:child_process";
import { readdir as fsReaddir, readFile as fsReadFile } from "node:fs/promises";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";
import process from "node:process";

export type MemorySampleSource =
  "procfs" | "ps" | "windows-cim" | "injected" | "unavailable";

export type ProcessMemorySource = MemorySampleSource;

export interface SessionMemorySample {
  readonly memoryBytes: number | null;
  readonly processCount: number | null;
  readonly sampledAt: string;
  readonly source: MemorySampleSource;
}

export interface HostMemorySnapshot {
  readonly totalBytes: number | null;
  readonly availableBytes: number | null;
  readonly usedPercent: number | null;
  readonly sampledAt: string;
  readonly source: MemorySampleSource | "os";
}

export interface MemorySnapshotBatch {
  readonly sampledAt: string;
  readonly daemonRssBytes: number;
  readonly host: HostMemorySnapshot;
  readonly sessions: ReadonlyMap<number, SessionMemorySample>;
}

export interface ProcessMemorySampleOptions {
  readonly bypassCache?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ProcessMemorySampler {
  sample(
    pids: readonly number[],
    options?: ProcessMemorySampleOptions,
  ): Promise<MemorySnapshotBatch>;
}

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly memoryBytes: number;
}

export interface ProcessMemoryExecResult {
  readonly stdout: string;
}

export type ProcessMemoryExecFile = (
  file: string,
  args: readonly string[],
  options: {
    readonly timeoutMs: number;
    readonly signal?: AbortSignal | undefined;
    readonly maxBuffer?: number | undefined;
  },
) => Promise<ProcessMemoryExecResult>;

export interface ProcessMemoryFs {
  readonly readdir: (path: string) => Promise<readonly string[]>;
  readonly readFile: (path: string, encoding: "utf8") => Promise<string>;
}

export interface PlatformProcessMemorySamplerOptions {
  readonly platform?: NodeJS.Platform;
  readonly cacheTtlMs?: number;
  readonly commandTimeoutMs?: number;
  readonly now?: () => number;
  readonly daemonPid?: number;
  readonly daemonRssBytes?: () => number;
  readonly totalMemBytes?: () => number;
  readonly freeMemBytes?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  readonly execFile?: ProcessMemoryExecFile;
  readonly fs?: ProcessMemoryFs;
}

export const DEFAULT_MEMORY_SNAPSHOT_CACHE_TTL_MS = 5_000;
export const DEFAULT_MEMORY_PROBE_TIMEOUT_MS = 2_500;
const DEFAULT_EXEC_MAX_BUFFER = 16 * 1024 * 1024;
// Module-free .NET WMI query avoids PowerShell CimCmdlets/Utility module auto-loading stalls on Windows CI.
const WINDOWS_WMI_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$searcher = [wmisearcher]'SELECT ProcessId,ParentProcessId,WorkingSetSize FROM Win32_Process'",
  "foreach ($p in $searcher.Get()) {",
  "  [Console]::Out.WriteLine([string]$p['ProcessId'] + ',' + [string]$p['ParentProcessId'] + ',' + [string]$p['WorkingSetSize'])",
  "}",
].join("\n");
const WINDOWS_WMI_ENCODED_COMMAND = Buffer.from(
  WINDOWS_WMI_SCRIPT,
  "utf16le",
).toString("base64");
const LINUX_PROC_BATCH_SIZE = 32;

function parseSafeNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^(0|[1-9]\d*)$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseSafePositiveInt(raw: unknown): number | null {
  const value = parseSafeNonNegativeInt(raw);
  return value !== null && value > 0 ? value : null;
}

function computeUsedPercent(
  totalBytes: number,
  availableBytes: number,
): number {
  const clampedAvailable = Math.max(0, Math.min(totalBytes, availableBytes));
  const raw = ((totalBytes - clampedAvailable) / totalBytes) * 100;
  return Math.round(raw * 10) / 10;
}

function windowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  const candidate = (env.SystemRoot || env.WINDIR || env.windir || "").trim();
  return /^[A-Za-z]:\\/.test(candidate) ? candidate : "C:\\Windows";
}

export function windowsPowerShellPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(
    windowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
}

export function parseLinuxProcStat(
  content: string,
): { pid: number; ppid: number } | null {
  const firstParen = content.indexOf("(");
  const lastParen = content.lastIndexOf(")");
  if (firstParen <= 0 || lastParen <= firstParen) return null;

  const pid = parseSafePositiveInt(content.slice(0, firstParen));
  if (pid === null) return null;

  const after = content.slice(lastParen + 1).trim();
  if (!after) return null;
  const fields = after.split(/\s+/);
  if (fields.length < 2) return null;

  const ppid = parseSafeNonNegativeInt(fields[1]);
  if (ppid === null) return null;

  return { pid, ppid };
}

export function parseLinuxStatusVmRssBytes(content: string): number | null {
  const match = /^VmRSS:\s+(\d+)\s*(?:kB|KiB)?\b/im.exec(content);
  if (!match) return null;
  const kib = parseSafeNonNegativeInt(match[1]);
  if (kib === null) return null;
  const bytes = kib * 1024;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

export function parseLinuxMeminfoAvailableBytes(
  content: string,
): { totalBytes: number; availableBytes: number } | null {
  const totalMatch = /^MemTotal:\s+(\d+)\s*(?:kB|KiB)?\b/im.exec(content);
  const availableMatch = /^MemAvailable:\s+(\d+)\s*(?:kB|KiB)?\b/im.exec(
    content,
  );
  if (!totalMatch || !availableMatch) return null;

  const totalKib = parseSafePositiveInt(totalMatch[1]);
  const availableKib = parseSafeNonNegativeInt(availableMatch[1]);
  if (totalKib === null || availableKib === null) return null;

  const totalBytes = totalKib * 1024;
  const rawAvailable = availableKib * 1024;
  if (
    !Number.isSafeInteger(totalBytes) ||
    !Number.isSafeInteger(rawAvailable)
  ) {
    return null;
  }

  return {
    totalBytes,
    availableBytes: Math.min(totalBytes, rawAvailable),
  };
}

export function parseMacPsOutput(stdout: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(trimmed);
    if (!match) continue;
    const pid = parseSafePositiveInt(match[1]);
    const ppid = parseSafeNonNegativeInt(match[2]);
    const rssKib = parseSafeNonNegativeInt(match[3]);
    if (pid === null || ppid === null || rssKib === null) continue;
    const memoryBytes = rssKib * 1024;
    if (!Number.isSafeInteger(memoryBytes)) continue;
    rows.push({ pid, ppid, memoryBytes });
  }
  return rows;
}

export function parseMacVmStatOutput(
  stdout: string,
  totalBytes: number,
): { availableBytes: number } | null {
  const pageSizeMatch = /page size of (\d+) bytes/i.exec(stdout);
  if (!pageSizeMatch) return null;
  const pageSize = parseSafePositiveInt(pageSizeMatch[1]);
  if (pageSize === null) return null;

  const freeMatch = /^Pages free:\s+(\d+)\.?$/im.exec(stdout);
  const inactiveMatch = /^Pages inactive:\s+(\d+)\.?$/im.exec(stdout);
  const speculativeMatch = /^Pages speculative:\s+(\d+)\.?$/im.exec(stdout);
  if (!freeMatch && !inactiveMatch) return null;

  const freePages = freeMatch ? parseSafeNonNegativeInt(freeMatch[1]) : 0;
  const inactivePages = inactiveMatch
    ? parseSafeNonNegativeInt(inactiveMatch[1])
    : 0;
  const speculativePages = speculativeMatch
    ? parseSafeNonNegativeInt(speculativeMatch[1])
    : 0;
  if (
    freePages === null ||
    inactivePages === null ||
    speculativePages === null
  ) {
    return null;
  }

  const rawAvailable =
    (freePages + inactivePages + speculativePages) * pageSize;
  if (!Number.isSafeInteger(rawAvailable) || rawAvailable < 0) return null;

  const availableBytes =
    Number.isFinite(totalBytes) && totalBytes > 0
      ? Math.min(totalBytes, rawAvailable)
      : rawAvailable;
  return { availableBytes };
}

function extractWindowsCimRow(entry: unknown): ProcessRow | null {
  if (!entry || typeof entry !== "object") return null;
  const record = entry as Record<string, unknown>;
  const pid = parseSafePositiveInt(record.ProcessId);
  const ppid = parseSafeNonNegativeInt(record.ParentProcessId);
  const memoryBytes = parseSafeNonNegativeInt(record.WorkingSetSize);
  if (pid === null || ppid === null || memoryBytes === null) return null;
  return { pid, ppid, memoryBytes };
}

export function parseWindowsCimOutput(stdout: string): ProcessRow[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const rows: ProcessRow[] = [];
    for (const item of items) {
      const row = extractWindowsCimRow(item);
      if (row) rows.push(row);
    }
    return rows;
  }

  const rows: ProcessRow[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    const match = /^(\d+),(\d+),(\d+)$/.exec(clean);
    if (!match) continue;
    const pid = parseSafePositiveInt(match[1]);
    const ppid = parseSafeNonNegativeInt(match[2]);
    const memoryBytes = parseSafeNonNegativeInt(match[3]);
    if (pid === null || ppid === null || memoryBytes === null) continue;
    rows.push({ pid, ppid, memoryBytes });
  }
  return rows;
}

export function aggregateProcessTreeMemory(
  rootPids: readonly number[],
  rows: readonly ProcessRow[],
  sampledAt: string,
  source: MemorySampleSource,
  options?: { readonly excludePids?: ReadonlySet<number> },
): Map<number, SessionMemorySample> {
  const excludePids = options?.excludePids ?? new Set([process.pid]);
  const byPid = new Map<number, ProcessRow>();
  const childrenByPpid = new Map<number, number[]>();

  for (const row of rows) {
    if (
      !Number.isSafeInteger(row.pid) ||
      row.pid <= 0 ||
      !Number.isSafeInteger(row.ppid) ||
      row.ppid < 0 ||
      !Number.isSafeInteger(row.memoryBytes) ||
      row.memoryBytes < 0 ||
      excludePids.has(row.pid) ||
      byPid.has(row.pid)
    ) {
      continue;
    }
    byPid.set(row.pid, row);
    const siblings = childrenByPpid.get(row.ppid);
    if (siblings) {
      siblings.push(row.pid);
    } else {
      childrenByPpid.set(row.ppid, [row.pid]);
    }
  }

  const result = new Map<number, SessionMemorySample>();
  for (const rootPid of rootPids) {
    if (
      !Number.isSafeInteger(rootPid) ||
      rootPid <= 0 ||
      excludePids.has(rootPid) ||
      !byPid.has(rootPid)
    ) {
      result.set(rootPid, {
        memoryBytes: null,
        processCount: null,
        sampledAt,
        source: "unavailable",
      });
      continue;
    }

    const visited = new Set<number>([rootPid]);
    const queue: number[] = [rootPid];
    let totalBytes = 0;
    let processCount = 0;

    for (let index = 0; index < queue.length; index++) {
      const currentPid = queue[index]!;
      const row = byPid.get(currentPid);
      if (row) {
        totalBytes += row.memoryBytes;
        processCount += 1;
      }
      const children = childrenByPpid.get(currentPid);
      if (!children) continue;
      for (const childPid of children) {
        if (!visited.has(childPid) && !excludePids.has(childPid)) {
          visited.add(childPid);
          queue.push(childPid);
        }
      }
    }

    result.set(rootPid, {
      memoryBytes: totalBytes,
      processCount,
      sampledAt,
      source,
    });
  }

  return result;
}

const defaultExecFile: ProcessMemoryExecFile = (file, args, options) =>
  new Promise<ProcessMemoryExecResult>((resolve, reject) => {
    const isWinPs =
      process.platform === "win32" && /powershell\.exe$/i.test(file);
    const systemRoot = isWinPs ? windowsSystemRoot(process.env) : undefined;
    const strippedWinPsKeys = new Set([
      "psmodulepath",
      "home",
      "userprofile",
      "appdata",
      "localappdata",
    ]);
    const spawnEnv = isWinPs
      ? {
          ...Object.fromEntries(
            Object.entries(process.env).filter(
              ([key]) => !strippedWinPsKeys.has(key.toLowerCase()),
            ),
          ),
          HOME: "\\\\.\\NUL",
          USERPROFILE: "\\\\.\\NUL",
          APPDATA: "\\\\.\\NUL",
          LOCALAPPDATA: "\\\\.\\NUL",
        }
      : undefined;
    const maxBuffer = options.maxBuffer ?? DEFAULT_EXEC_MAX_BUFFER;
    const child = nodeSpawn(file, [...args], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...(systemRoot ? { cwd: systemRoot } : {}),
      ...(spawnEnv ? { env: spawnEnv } : {}),
    });

    let settled = false;
    let totalBytes = 0;
    const chunks: Buffer[] = [];
    const finish = (error: Error | null, stdout = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve({ stdout });
    };
    const killAndFail = (message: string) => {
      try {
        child.kill();
      } catch {
        // Ignore teardown errors when process already exited.
      }
      finish(new Error(message));
    };
    const onAbort = () => {
      killAndFail("Process memory probe aborted");
    };
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      killAndFail(
        `Process memory probe timed out after ${String(options.timeoutMs)}ms`,
      );
    }, options.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBuffer) {
        killAndFail("Process memory probe stdout exceeded maxBuffer");
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.resume();
    child.once("error", (error) => {
      finish(error);
    });
    child.once("close", (code) => {
      if (code !== 0) {
        finish(
          new Error(`Process memory probe exited with code ${String(code)}`),
        );
        return;
      }
      finish(null, Buffer.concat(chunks).toString("utf8"));
    });
  });

const defaultFs: ProcessMemoryFs = {
  readdir: (path) => fsReaddir(path),
  readFile: (path, encoding) => fsReadFile(path, encoding),
};

interface CachedSnapshot {
  readonly capturedAtMs: number;
  readonly sampledAt: string;
  readonly host: HostMemorySnapshot;
  readonly rows: readonly ProcessRow[] | null;
  readonly source: MemorySampleSource;
  readonly hasProcessRows: boolean;
}

function buildUnavailableHost(sampledAt: string): HostMemorySnapshot {
  return {
    totalBytes: null,
    availableBytes: null,
    usedPercent: null,
    sampledAt,
    source: "unavailable",
  };
}

function buildUnavailableSessions(
  pids: readonly number[],
  sampledAt: string,
): Map<number, SessionMemorySample> {
  const map = new Map<number, SessionMemorySample>();
  for (const pid of pids) {
    map.set(pid, {
      memoryBytes: null,
      processCount: null,
      sampledAt,
      source: "unavailable",
    });
  }
  return map;
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | null> {
  if (!signal) return promise;
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then((value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    });
  });
}

export function createPlatformProcessMemorySampler(
  options: PlatformProcessMemorySamplerOptions = {},
): ProcessMemorySampler {
  const platform = options.platform ?? process.platform;
  const cacheTtlMs = Math.max(
    0,
    options.cacheTtlMs ?? DEFAULT_MEMORY_SNAPSHOT_CACHE_TTL_MS,
  );
  const commandTimeoutMs = Math.max(
    1,
    options.commandTimeoutMs ?? DEFAULT_MEMORY_PROBE_TIMEOUT_MS,
  );
  const now = options.now ?? (() => Date.now());
  const daemonPid = options.daemonPid ?? process.pid;
  const getDaemonRss =
    options.daemonRssBytes ?? (() => process.memoryUsage().rss);
  const getTotalMem = options.totalMemBytes ?? (() => totalmem());
  const getFreeMem = options.freeMemBytes ?? (() => freemem());
  const env = options.env ?? process.env;
  const execFileFn = options.execFile ?? defaultExecFile;
  const fsApi = options.fs ?? defaultFs;

  let cachedSnapshot: CachedSnapshot | null = null;
  let inFlightFull: Promise<CachedSnapshot> | null = null;
  let inFlightHostOnly: Promise<CachedSnapshot> | null = null;

  function safeDaemonRss(): number {
    try {
      const value = getDaemonRss();
      return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  function buildOsHostMemory(sampledAt: string): HostMemorySnapshot {
    try {
      const totalBytes = getTotalMem();
      const freeBytes = getFreeMem();
      if (
        !Number.isFinite(totalBytes) ||
        totalBytes <= 0 ||
        !Number.isFinite(freeBytes) ||
        freeBytes < 0
      ) {
        return buildUnavailableHost(sampledAt);
      }
      const availableBytes = Math.min(totalBytes, freeBytes);
      return {
        totalBytes,
        availableBytes,
        usedPercent: computeUsedPercent(totalBytes, availableBytes),
        sampledAt,
        source: "os",
      };
    } catch {
      return buildUnavailableHost(sampledAt);
    }
  }

  async function sampleHostMemory(
    sampledAt: string,
    signal?: AbortSignal,
  ): Promise<HostMemorySnapshot> {
    if (platform === "linux") {
      try {
        const meminfo = await fsApi.readFile("/proc/meminfo", "utf8");
        const parsed = parseLinuxMeminfoAvailableBytes(meminfo);
        if (parsed) {
          return {
            totalBytes: parsed.totalBytes,
            availableBytes: parsed.availableBytes,
            usedPercent: computeUsedPercent(
              parsed.totalBytes,
              parsed.availableBytes,
            ),
            sampledAt,
            source: "procfs",
          };
        }
      } catch {
        // Fallback to os.totalmem() / os.freemem().
      }
      return buildOsHostMemory(sampledAt);
    }

    if (platform === "darwin") {
      let totalBytes: number;
      try {
        totalBytes = getTotalMem();
      } catch {
        return buildUnavailableHost(sampledAt);
      }
      if (!Number.isFinite(totalBytes) || totalBytes <= 0) {
        return buildUnavailableHost(sampledAt);
      }
      try {
        const { stdout } = await execFileFn("/usr/bin/vm_stat", [], {
          timeoutMs: commandTimeoutMs,
          signal,
        });
        const parsed = parseMacVmStatOutput(stdout, totalBytes);
        if (parsed) {
          return {
            totalBytes,
            availableBytes: parsed.availableBytes,
            usedPercent: computeUsedPercent(totalBytes, parsed.availableBytes),
            sampledAt,
            source: "os",
          };
        }
      } catch {
        // Fallback to os.freemem().
      }
      return buildOsHostMemory(sampledAt);
    }

    return buildOsHostMemory(sampledAt);
  }

  async function sampleLinuxProcesses(): Promise<{
    rows: ProcessRow[] | null;
    source: MemorySampleSource;
  }> {
    let entries: readonly string[];
    try {
      entries = await fsApi.readdir("/proc");
    } catch {
      return { rows: null, source: "unavailable" };
    }

    const pidDirs = entries.filter((entry) => /^[1-9]\d*$/.test(entry));
    const rows: ProcessRow[] = [];

    for (let i = 0; i < pidDirs.length; i += LINUX_PROC_BATCH_SIZE) {
      const batch = pidDirs.slice(i, i + LINUX_PROC_BATCH_SIZE);
      const batchRows = await Promise.all(
        batch.map(async (dir): Promise<ProcessRow | null> => {
          try {
            const [statText, statusText] = await Promise.all([
              fsApi.readFile(`/proc/${dir}/stat`, "utf8"),
              fsApi.readFile(`/proc/${dir}/status`, "utf8"),
            ]);
            const stat = parseLinuxProcStat(statText);
            const rssBytes = parseLinuxStatusVmRssBytes(statusText);
            if (!stat || rssBytes === null) return null;
            return { pid: stat.pid, ppid: stat.ppid, memoryBytes: rssBytes };
          } catch {
            return null;
          }
        }),
      );
      for (const row of batchRows) {
        if (row) rows.push(row);
      }
    }

    return { rows, source: "procfs" };
  }

  async function sampleProcesses(
    signal?: AbortSignal,
  ): Promise<{ rows: ProcessRow[] | null; source: MemorySampleSource }> {
    if (platform === "linux") {
      return sampleLinuxProcesses();
    }

    if (platform === "darwin") {
      try {
        const { stdout } = await execFileFn(
          "/bin/ps",
          ["-axo", "pid=,ppid=,rss="],
          {
            timeoutMs: commandTimeoutMs,
            signal,
            maxBuffer: DEFAULT_EXEC_MAX_BUFFER,
          },
        );
        return { rows: parseMacPsOutput(stdout), source: "ps" };
      } catch {
        return { rows: null, source: "unavailable" };
      }
    }

    if (platform === "win32") {
      try {
        const { stdout } = await execFileFn(
          windowsPowerShellPath(env),
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-InputFormat",
            "None",
            "-EncodedCommand",
            WINDOWS_WMI_ENCODED_COMMAND,
          ],
          {
            timeoutMs: commandTimeoutMs,
            signal,
            maxBuffer: DEFAULT_EXEC_MAX_BUFFER,
          },
        );
        return { rows: parseWindowsCimOutput(stdout), source: "windows-cim" };
      } catch {
        return { rows: null, source: "unavailable" };
      }
    }

    return { rows: null, source: "unavailable" };
  }

  async function captureSnapshot(
    includeProcesses: boolean,
    signal?: AbortSignal,
  ): Promise<CachedSnapshot> {
    const capturedAtMs = now();
    const sampledAt = new Date(capturedAtMs).toISOString();
    const skippedProcesses: {
      rows: ProcessRow[] | null;
      source: MemorySampleSource;
    } = { rows: null, source: "unavailable" };
    const [host, procResult] = await Promise.all([
      sampleHostMemory(sampledAt, signal),
      includeProcesses
        ? sampleProcesses(signal)
        : Promise.resolve(skippedProcesses),
    ]);

    const snapshot: CachedSnapshot = {
      capturedAtMs,
      sampledAt,
      host,
      rows: procResult.rows,
      source: procResult.source,
      hasProcessRows: includeProcesses && procResult.rows !== null,
    };

    if (!includeProcesses || procResult.rows !== null) {
      cachedSnapshot = snapshot;
    }

    return snapshot;
  }

  function buildBatch(
    pids: readonly number[],
    snapshot: CachedSnapshot,
  ): MemorySnapshotBatch {
    const daemonRssBytes = safeDaemonRss();
    const sessions =
      snapshot.rows === null || snapshot.source === "unavailable"
        ? buildUnavailableSessions(pids, snapshot.sampledAt)
        : aggregateProcessTreeMemory(
            pids,
            snapshot.rows,
            snapshot.sampledAt,
            snapshot.source,
            { excludePids: new Set([daemonPid]) },
          );
    return {
      sampledAt: snapshot.sampledAt,
      daemonRssBytes,
      host: snapshot.host,
      sessions,
    };
  }

  function buildAbortedBatch(pids: readonly number[]): MemorySnapshotBatch {
    const sampledAt = new Date(now()).toISOString();
    return {
      sampledAt,
      daemonRssBytes: safeDaemonRss(),
      host: buildUnavailableHost(sampledAt),
      sessions: buildUnavailableSessions(pids, sampledAt),
    };
  }

  return {
    async sample(
      pids: readonly number[],
      sampleOptions: ProcessMemorySampleOptions = {},
    ): Promise<MemorySnapshotBatch> {
      const { bypassCache = false, signal } = sampleOptions;
      if (signal?.aborted) {
        return buildAbortedBatch(pids);
      }

      const needProcesses = pids.length > 0;
      if (
        !bypassCache &&
        cachedSnapshot !== null &&
        cacheTtlMs > 0 &&
        now() - cachedSnapshot.capturedAtMs < cacheTtlMs &&
        (!needProcesses || cachedSnapshot.hasProcessRows)
      ) {
        return buildBatch(pids, cachedSnapshot);
      }

      if (bypassCache) {
        const snapshot = await raceWithAbort(
          captureSnapshot(needProcesses, signal),
          signal,
        );
        return snapshot ? buildBatch(pids, snapshot) : buildAbortedBatch(pids);
      }

      let pending: Promise<CachedSnapshot>;
      if (needProcesses) {
        if (!inFlightFull) {
          const started = captureSnapshot(true).finally(() => {
            if (inFlightFull === started) {
              inFlightFull = null;
            }
          });
          inFlightFull = started;
        }
        pending = inFlightFull;
      } else {
        if (inFlightFull) {
          pending = inFlightFull;
        } else {
          if (!inFlightHostOnly) {
            const started = captureSnapshot(false).finally(() => {
              if (inFlightHostOnly === started) {
                inFlightHostOnly = null;
              }
            });
            inFlightHostOnly = started;
          }
          pending = inFlightHostOnly;
        }
      }

      const snapshot = await raceWithAbort(pending, signal);
      return snapshot ? buildBatch(pids, snapshot) : buildAbortedBatch(pids);
    },
  };
}

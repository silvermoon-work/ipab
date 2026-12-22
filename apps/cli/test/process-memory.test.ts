import { spawn } from "node:child_process";
import process from "node:process";
import { describe, expect, it, vi } from "vitest";
import { killProcessTreeAsync } from "../src/process-kill.js";
import {
  DEFAULT_MEMORY_PROBE_TIMEOUT_MS,
  DEFAULT_MEMORY_SNAPSHOT_CACHE_TTL_MS,
  aggregateProcessTreeMemory,
  createPlatformProcessMemorySampler,
  parseLinuxMeminfoAvailableBytes,
  parseLinuxProcStat,
  parseLinuxStatusVmRssBytes,
  parseMacPsOutput,
  parseMacVmStatOutput,
  parseWindowsCimOutput,
  windowsPowerShellPath,
  type ProcessMemoryExecFile,
  type ProcessRow,
} from "../src/process-memory.js";

describe(
  "process-memory parsers and tree aggregation",
  { tags: ["unit"] },
  () => {
    it("parses Linux /proc/<pid>/stat including comm names with spaces and parentheses", () => {
      expect(
        parseLinuxProcStat(
          "1234 (node (worker) 1) S 100 100 100 0 -1 4194304 10 0 0 0",
        ),
      ).toEqual({ pid: 1234, ppid: 100 });
      expect(parseLinuxProcStat("1 (systemd) S 0 1 1")).toEqual({
        pid: 1,
        ppid: 0,
      });
      expect(parseLinuxProcStat("42 (weird\n(name)) R 7 7")).toEqual({
        pid: 42,
        ppid: 7,
      });

      for (const bad of [
        "",
        "1234 no-parens S 100",
        "(only-parens) S 100",
        "1234 )backwards( S 100",
        "0 (zero) S 1",
        "-5 (neg) S 1",
        "1234 (no-fields)",
        "1234 (missing-ppid) S",
        "1234 (bad-ppid) S -2",
        "1234 (nan-ppid) S abc",
      ]) {
        expect(parseLinuxProcStat(bad)).toBeNull();
      }
    });

    it("parses Linux /proc/<pid>/status VmRSS in KiB to bytes", () => {
      expect(
        parseLinuxStatusVmRssBytes(
          "Name:\tnode\nVmSize:\t50000 kB\nVmRSS:\t  12345 kB\n",
        ),
      ).toBe(12345 * 1024);
      expect(parseLinuxStatusVmRssBytes("VmRSS:\t0 KiB\n")).toBe(0);
      expect(
        parseLinuxStatusVmRssBytes("Name:\tkthread\nThreads:\t1\n"),
      ).toBeNull();
      expect(
        parseLinuxStatusVmRssBytes(`VmRSS:\t${Number.MAX_SAFE_INTEGER} kB\n`),
      ).toBeNull();
      expect(
        parseLinuxStatusVmRssBytes("VmRSS:\t999999999999999999999999 kB\n"),
      ).toBeNull();
    });

    it("parses Linux /proc/meminfo MemTotal and MemAvailable and clamps to total", () => {
      const sample = [
        "MemTotal:       16384000 kB",
        "MemFree:         1024000 kB",
        "MemAvailable:    8192000 kB",
      ].join("\n");
      expect(parseLinuxMeminfoAvailableBytes(sample)).toEqual({
        totalBytes: 16384000 * 1024,
        availableBytes: 8192000 * 1024,
      });

      expect(
        parseLinuxMeminfoAvailableBytes(
          "MemTotal: 1000 kB\nMemAvailable: 2000 kB\n",
        ),
      ).toEqual({
        totalBytes: 1000 * 1024,
        availableBytes: 1000 * 1024,
      });

      expect(
        parseLinuxMeminfoAvailableBytes(
          "MemTotal: 16384000 kB\nMemFree: 100 kB\n",
        ),
      ).toBeNull();
      expect(
        parseLinuxMeminfoAvailableBytes("MemTotal: 0 kB\nMemAvailable: 0 kB\n"),
      ).toBeNull();
      expect(
        parseLinuxMeminfoAvailableBytes(
          `MemTotal: ${Number.MAX_SAFE_INTEGER} kB\nMemAvailable: 100 kB\n`,
        ),
      ).toBeNull();
    });

    it("parses macOS ps -axo pid=,ppid=,rss= output", () => {
      const stdout = [
        "  PID  PPID    RSS",
        "    1     0   2048",
        "  100     1  10240",
        "  101   100   4096",
        "    0     0    512",
        `  102   100 ${Number.MAX_SAFE_INTEGER}`,
        "malformed line",
        "",
      ].join("\n");
      expect(parseMacPsOutput(stdout)).toEqual([
        { pid: 1, ppid: 0, memoryBytes: 2048 * 1024 },
        { pid: 100, ppid: 1, memoryBytes: 10240 * 1024 },
        { pid: 101, ppid: 100, memoryBytes: 4096 * 1024 },
      ]);
    });

    it("parses macOS vm_stat output and clamps to totalBytes", () => {
      const stdout = [
        "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
        "Pages free:                               100.",
        "Pages active:                             500.",
        "Pages inactive:                           200.",
        "Pages speculative:                         50.",
      ].join("\n");
      expect(parseMacVmStatOutput(stdout, 100 * 1024 * 1024)).toEqual({
        availableBytes: 350 * 16384,
      });
      expect(parseMacVmStatOutput(stdout, 1024 * 1024)).toEqual({
        availableBytes: 1024 * 1024,
      });
      expect(
        parseMacVmStatOutput(
          "Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 10.\n",
          0,
        ),
      ).toEqual({
        availableBytes: 40960,
      });
      expect(
        parseMacVmStatOutput(
          "Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages inactive: 20.\n",
          1000000,
        ),
      ).toEqual({
        availableBytes: 81920,
      });

      expect(parseMacVmStatOutput("no header here", 1024)).toBeNull();
      expect(
        parseMacVmStatOutput(
          "Mach Virtual Memory Statistics: (page size of 0 bytes)\nPages free: 10.\n",
          1024,
        ),
      ).toBeNull();
      expect(
        parseMacVmStatOutput(
          "Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages active: 10.\n",
          1024,
        ),
      ).toBeNull();
      expect(
        parseMacVmStatOutput(
          `Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: ${Number.MAX_SAFE_INTEGER}.\n`,
          1024,
        ),
      ).toBeNull();
      expect(
        parseMacVmStatOutput(
          "Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 999999999999999999999999.\n",
          1024,
        ),
      ).toBeNull();
    });

    it("parses Windows CIM JSON (array and single object) as well as CSV text lines", () => {
      expect(
        parseWindowsCimOutput(
          JSON.stringify([
            { ProcessId: 100, ParentProcessId: 4, WorkingSetSize: 1048576 },
            {
              ProcessId: "200",
              ParentProcessId: "100",
              WorkingSetSize: "524288",
            },
            { ProcessId: 0, ParentProcessId: 0, WorkingSetSize: 100 },
            { ProcessId: 300, ParentProcessId: 100, WorkingSetSize: null },
            null,
          ]),
        ),
      ).toEqual([
        { pid: 100, ppid: 4, memoryBytes: 1048576 },
        { pid: 200, ppid: 100, memoryBytes: 524288 },
      ]);

      expect(
        parseWindowsCimOutput(
          JSON.stringify({
            ProcessId: 555,
            ParentProcessId: 10,
            WorkingSetSize: 2097152,
          }),
        ),
      ).toEqual([{ pid: 555, ppid: 10, memoryBytes: 2097152 }]);

      expect(parseWindowsCimOutput("{not-valid-json")).toEqual([]);
      expect(parseWindowsCimOutput("   ")).toEqual([]);

      expect(
        parseWindowsCimOutput(
          [
            "100,4,1048576",
            "200,100,524288",
            "0,0,100",
            "bad,line,here",
            "",
          ].join("\r\n"),
        ),
      ).toEqual([
        { pid: 100, ppid: 4, memoryBytes: 1048576 },
        { pid: 200, ppid: 100, memoryBytes: 524288 },
      ]);
    });

    it("resolves Windows PowerShell path safely from environment", () => {
      expect(windowsPowerShellPath({ SystemRoot: "D:\\Windows" })).toContain(
        "D:\\Windows",
      );
      expect(windowsPowerShellPath({ WINDIR: "E:\\Win" })).toContain("E:\\Win");
      expect(windowsPowerShellPath({ windir: "F:\\Win" })).toContain("F:\\Win");
      expect(windowsPowerShellPath({ SystemRoot: "relative" })).toContain(
        "C:\\Windows",
      );
      expect(windowsPowerShellPath({})).toContain("C:\\Windows");
    });

    it("aggregates multi-level trees safely with cycle protection, missing PID degradation, and daemon PID exclusion", () => {
      const sampledAt = "2026-12-17T00:00:00.000Z";
      const daemonPid = process.pid;
      const rows: ProcessRow[] = [
        { pid: 100, ppid: 1, memoryBytes: 1000 },
        { pid: 101, ppid: 100, memoryBytes: 2000 },
        { pid: 102, ppid: 101, memoryBytes: 3000 },
        // Duplicate PID should not double-count
        { pid: 102, ppid: 101, memoryBytes: 999999 },
        // Daemon PID appears as child of 100 — must never be counted
        { pid: daemonPid, ppid: 100, memoryBytes: 500000 },
        // Cycle A <-> B and self-loop C -> C
        { pid: 200, ppid: 201, memoryBytes: 400 },
        { pid: 201, ppid: 200, memoryBytes: 600 },
        { pid: 300, ppid: 300, memoryBytes: 700 },
        // Invalid rows ignored
        { pid: 0, ppid: 0, memoryBytes: 100 },
        { pid: 400, ppid: -1, memoryBytes: 100 },
        { pid: 401, ppid: 1, memoryBytes: -5 },
      ];

      const aggregated = aggregateProcessTreeMemory(
        [100, 200, 300, 999999, daemonPid, 0, -5],
        rows,
        sampledAt,
        "procfs",
      );

      expect(aggregated.get(100)).toEqual({
        memoryBytes: 6000,
        processCount: 3,
        sampledAt,
        source: "procfs",
      });
      expect(aggregated.get(200)).toEqual({
        memoryBytes: 1000,
        processCount: 2,
        sampledAt,
        source: "procfs",
      });
      expect(aggregated.get(300)).toEqual({
        memoryBytes: 700,
        processCount: 1,
        sampledAt,
        source: "procfs",
      });
      for (const unavailablePid of [999999, daemonPid, 0, -5]) {
        expect(aggregated.get(unavailablePid)).toEqual({
          memoryBytes: null,
          processCount: null,
          sampledAt,
          source: "unavailable",
        });
      }
    });
  },
);

describe("createPlatformProcessMemorySampler", { tags: ["mock"] }, () => {
  it("samples Linux /proc and /proc/meminfo with fallback and failure degradation", async () => {
    const files: Record<string, string> = {
      "/proc/meminfo": "MemTotal: 10000 kB\nMemAvailable: 2500 kB\n",
      "/proc/100/stat": "100 (node app) S 1 100 100",
      "/proc/100/status": "Name:\tnode\nVmRSS:\t2000 kB\n",
      "/proc/101/stat": "101 (child (1)) S 100 100 100",
      "/proc/101/status": "Name:\tchild\nVmRSS:\t500 kB\n",
      "/proc/102/stat": "102 (kthread) S 100 100 100",
      "/proc/102/status": "Name:\tkthread\n",
      "/proc/999/stat": "999 (daemon) S 100 999 999",
      "/proc/999/status": "Name:\tdaemon\nVmRSS:\t8000 kB\n",
    };
    const readdir = vi.fn(() =>
      Promise.resolve([
        "100",
        "101",
        "102",
        "103", // simulates ENOENT race
        "999",
        "self",
        "meminfo",
      ]),
    );
    const readFile = vi.fn((path: string) => {
      const value = files[path];
      if (value === undefined) return Promise.reject(new Error("ENOENT"));
      return Promise.resolve(value);
    });

    const sampler = createPlatformProcessMemorySampler({
      platform: "linux",
      daemonPid: 999,
      daemonRssBytes: () => 12345678,
      totalMemBytes: () => 10_000 * 1024,
      freeMemBytes: () => 5_000 * 1024,
      now: () => Date.parse("2026-12-17T12:00:00.000Z"),
      fs: { readdir, readFile },
    });

    const batch = await sampler.sample([100, 777]);
    expect(batch.daemonRssBytes).toBe(12345678);
    expect(batch.host).toEqual({
      totalBytes: 10_000 * 1024,
      availableBytes: 2_500 * 1024,
      usedPercent: 75,
      sampledAt: "2026-12-17T12:00:00.000Z",
      source: "procfs",
    });
    expect(batch.sessions.get(100)).toEqual({
      memoryBytes: 2500 * 1024,
      processCount: 2,
      sampledAt: "2026-12-17T12:00:00.000Z",
      source: "procfs",
    });
    expect(batch.sessions.get(777)).toEqual({
      memoryBytes: null,
      processCount: null,
      sampledAt: "2026-12-17T12:00:00.000Z",
      source: "unavailable",
    });

    // Fallback to os.freemem when /proc/meminfo fails, and unavailable when /proc readdir fails
    delete files["/proc/meminfo"];
    readdir.mockRejectedValueOnce(new Error("EACCES"));
    const degraded = await sampler.sample([100], { bypassCache: true });
    expect(degraded.host).toEqual({
      totalBytes: 10_000 * 1024,
      availableBytes: 5_000 * 1024,
      usedPercent: 50,
      sampledAt: "2026-12-17T12:00:00.000Z",
      source: "os",
    });
    expect(degraded.sessions.get(100)).toEqual({
      memoryBytes: null,
      processCount: null,
      sampledAt: "2026-12-17T12:00:00.000Z",
      source: "unavailable",
    });
  });

  it("samples macOS ps and vm_stat with os.freemem fallback and error degradation", async () => {
    const execFile = vi.fn<ProcessMemoryExecFile>((file: string) => {
      if (file === "/bin/ps") {
        return Promise.resolve({ stdout: "  500 1 1024\n  501 500 512\n" });
      }
      if (file === "/usr/bin/vm_stat") {
        return Promise.resolve({
          stdout: [
            "Mach Virtual Memory Statistics: (page size of 4096 bytes)",
            "Pages free: 250.",
            "Pages inactive: 250.",
            "Pages speculative: 0.",
          ].join("\n"),
        });
      }
      return Promise.reject(new Error(`unexpected ${file}`));
    });

    const sampler = createPlatformProcessMemorySampler({
      platform: "darwin",
      daemonPid: 9999,
      daemonRssBytes: () => 4096,
      totalMemBytes: () => 10 * 1024 * 1024,
      freeMemBytes: () => 2 * 1024 * 1024,
      now: () => Date.parse("2026-12-17T12:05:00.000Z"),
      execFile,
    });

    const batch = await sampler.sample([500]);
    expect(batch.sessions.get(500)).toEqual({
      memoryBytes: 1536 * 1024,
      processCount: 2,
      sampledAt: "2026-12-17T12:05:00.000Z",
      source: "ps",
    });
    expect(batch.host).toEqual({
      totalBytes: 10 * 1024 * 1024,
      availableBytes: 500 * 4096,
      usedPercent: 80.5,
      sampledAt: "2026-12-17T12:05:00.000Z",
      source: "os",
    });

    // Both vm_stat and ps fail -> host falls back to os.freemem, sessions degrade cleanly
    execFile.mockRejectedValue(new Error("ETIMEDOUT"));
    const failed = await sampler.sample([500], { bypassCache: true });
    expect(failed.host.availableBytes).toBe(2 * 1024 * 1024);
    expect(failed.host.source).toBe("os");
    expect(failed.sessions.get(500)?.memoryBytes).toBeNull();
    expect(failed.sessions.get(500)?.source).toBe("unavailable");

    // macOS with invalid / throwing totalMemBytes
    const brokenHost = createPlatformProcessMemorySampler({
      platform: "darwin",
      totalMemBytes: () => {
        throw new Error("boom");
      },
      freeMemBytes: () => 0,
      execFile: vi.fn<ProcessMemoryExecFile>(() =>
        Promise.resolve({ stdout: "" }),
      ),
    });
    expect((await brokenHost.sample([])).host.source).toBe("unavailable");

    const zeroTotalHost = createPlatformProcessMemorySampler({
      platform: "darwin",
      totalMemBytes: () => 0,
      freeMemBytes: () => 0,
      execFile: vi.fn<ProcessMemoryExecFile>(() =>
        Promise.resolve({ stdout: "" }),
      ),
    });
    expect((await zeroTotalHost.sample([])).host.source).toBe("unavailable");
  });

  it("samples Windows via single batched PowerShell CIM query and never invokes wmic", async () => {
    const execFile = vi.fn<ProcessMemoryExecFile>(() =>
      Promise.resolve({
        stdout: JSON.stringify([
          { ProcessId: 1000, ParentProcessId: 4, WorkingSetSize: 10_000_000 },
          { ProcessId: 1001, ParentProcessId: 1000, WorkingSetSize: 5_000_000 },
        ]),
      }),
    );

    const sampler = createPlatformProcessMemorySampler({
      platform: "win32",
      daemonPid: 8888,
      daemonRssBytes: () => 32_000_000,
      totalMemBytes: () => 16_000_000_000,
      freeMemBytes: () => 4_000_000_000,
      env: { SystemRoot: "C:\\Windows" },
      now: () => Date.parse("2026-12-17T12:10:00.000Z"),
      execFile,
    });

    const batch = await sampler.sample([1000, 4040]);
    expect(execFile).toHaveBeenCalledTimes(1);
    const [file, args, opts] = execFile.mock.calls[0]!;
    expect(file).toContain("powershell.exe");
    expect(file.toLowerCase()).not.toContain("wmic");
    expect(args).toContain("-EncodedCommand");
    const encoded = args[args.indexOf("-EncodedCommand") + 1]!;
    const decoded = Buffer.from(encoded, "base64").toString("utf16le");
    expect(decoded).toContain(
      "SELECT ProcessId,ParentProcessId,WorkingSetSize FROM Win32_Process",
    );
    expect(opts.timeoutMs).toBe(DEFAULT_MEMORY_PROBE_TIMEOUT_MS);

    expect(batch.sessions.get(1000)).toEqual({
      memoryBytes: 15_000_000,
      processCount: 2,
      sampledAt: "2026-12-17T12:10:00.000Z",
      source: "windows-cim",
    });
    expect(batch.sessions.get(4040)).toEqual({
      memoryBytes: null,
      processCount: null,
      sampledAt: "2026-12-17T12:10:00.000Z",
      source: "unavailable",
    });
    expect(batch.host).toEqual({
      totalBytes: 16_000_000_000,
      availableBytes: 4_000_000_000,
      usedPercent: 75,
      sampledAt: "2026-12-17T12:10:00.000Z",
      source: "os",
    });

    // Timeout / failure degrades gracefully
    execFile.mockRejectedValueOnce(new Error("Command timed out"));
    const failed = await sampler.sample([1000], { bypassCache: true });
    expect(failed.sessions.get(1000)).toEqual({
      memoryBytes: null,
      processCount: null,
      sampledAt: "2026-12-17T12:10:00.000Z",
      source: "unavailable",
    });
  });

  it("caches within TTL, coalesces concurrent calls, handles host-only probes, unsupported platforms, and AbortSignal", async () => {
    let clock = 1_000_000;
    let resolveProbe!: (value: { stdout: string }) => void;
    const execFile = vi.fn(
      () =>
        new Promise<{ stdout: string }>((resolve) => {
          resolveProbe = resolve;
        }),
    );

    const sampler = createPlatformProcessMemorySampler({
      platform: "win32",
      cacheTtlMs: DEFAULT_MEMORY_SNAPSHOT_CACHE_TTL_MS,
      now: () => clock,
      daemonPid: 9999,
      daemonRssBytes: () => 1024,
      totalMemBytes: () => 1000,
      freeMemBytes: () => 500,
      execFile,
    });

    // Host-only probe skips process table exec, coalesces concurrent host-only calls, and subsequent PID sample still probes processes
    const [hostOnly, hostOnly2] = await Promise.all([
      sampler.sample([]),
      sampler.sample([]),
    ]);
    expect(execFile).toHaveBeenCalledTimes(0);
    expect(hostOnly.sessions.size).toBe(0);
    expect(hostOnly2.sessions.size).toBe(0);
    expect(hostOnly.host.usedPercent).toBe(50);

    // Concurrent calls coalesce into a single underlying probe
    const p1 = sampler.sample([10]);
    const p2 = sampler.sample([10, 20]);
    const p3 = sampler.sample([]); // shares active full probe
    expect(execFile).toHaveBeenCalledTimes(1);
    resolveProbe({
      stdout: JSON.stringify([
        { ProcessId: 10, ParentProcessId: 1, WorkingSetSize: 4096 },
      ]),
    });
    const [b1, b2, b3] = await Promise.all([p1, p2, p3]);
    expect(b1.sessions.get(10)?.memoryBytes).toBe(4096);
    expect(b2.sessions.get(10)?.memoryBytes).toBe(4096);
    expect(b2.sessions.get(20)?.memoryBytes).toBeNull();
    expect(b3.sessions.size).toBe(0);

    // Within 5s TTL -> hits cache without running execFile again
    clock += 4_000;
    const cached = await sampler.sample([10]);
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(cached.sessions.get(10)?.memoryBytes).toBe(4096);

    // Pre-aborted signal returns unavailable immediately without invoking execFile
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedBatch = await sampler.sample([10], {
      bypassCache: true,
      signal: preAborted.signal,
    });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(abortedBatch.host.source).toBe("unavailable");
    expect(abortedBatch.sessions.get(10)?.source).toBe("unavailable");

    // In-flight abort resolves cleanly to unavailable without throwing
    clock += 2_000; // past TTL
    const midAbort = new AbortController();
    const pAborted = sampler.sample([10], { signal: midAbort.signal });
    expect(execFile).toHaveBeenCalledTimes(2);
    midAbort.abort();
    const midAbortedResult = await pAborted;
    expect(midAbortedResult.host.source).toBe("unavailable");
    expect(midAbortedResult.sessions.get(10)?.source).toBe("unavailable");
    // Finish dangling mock probe so inFlight clears
    resolveProbe({
      stdout: JSON.stringify([
        { ProcessId: 10, ParentProcessId: 1, WorkingSetSize: 8192 },
      ]),
    });

    // Bypass cache triggers fresh probe even within TTL
    const freshPromise = sampler.sample([10], { bypassCache: true });
    expect(execFile).toHaveBeenCalledTimes(3);
    resolveProbe({
      stdout: JSON.stringify([
        { ProcessId: 10, ParentProcessId: 1, WorkingSetSize: 16384 },
      ]),
    });
    const fresh = await freshPromise;
    expect(fresh.sessions.get(10)?.memoryBytes).toBe(16384);

    // Unsupported platform + throwing daemonRssBytes / freeMemBytes degrade safely
    const unsupported = createPlatformProcessMemorySampler({
      platform: "freebsd",
      daemonRssBytes: () => {
        throw new Error("rss error");
      },
      totalMemBytes: () => 1000,
      freeMemBytes: () => {
        throw new Error("mem error");
      },
    });
    const unsupBatch = await unsupported.sample([42]);
    expect(unsupBatch.daemonRssBytes).toBe(0);
    expect(unsupBatch.host.source).toBe("unavailable");
    expect(unsupBatch.sessions.get(42)?.source).toBe("unavailable");

    // Non-positive/invalid daemonRssBytes and invalid totalMemBytes degrade safely
    const invalidRss = createPlatformProcessMemorySampler({
      platform: "freebsd",
      daemonRssBytes: () => -5,
      totalMemBytes: () => 0,
      freeMemBytes: () => 0,
    });
    const invalidRssBatch = await invalidRss.sample([]);
    expect(invalidRssBatch.daemonRssBytes).toBe(0);
    expect(invalidRssBatch.host.source).toBe("unavailable");

    // Default execFile error path degrades cleanly without throwing
    const missingExeSampler = createPlatformProcessMemorySampler({
      platform: "win32",
      env: { SystemRoot: "Z:\\IpabNonExistentSystemRoot" },
      commandTimeoutMs: 500,
    });
    const missingExeBatch = await missingExeSampler.sample([12345]);
    expect(missingExeBatch.sessions.get(12345)?.source).toBe("unavailable");

    // Default fs path degrades cleanly when /proc is absent (or succeeds on Linux)
    const defaultFsSampler = createPlatformProcessMemorySampler({
      platform: "linux",
    });
    const defaultFsBatch = await defaultFsSampler.sample([999999999]);
    expect(defaultFsBatch.sessions.get(999999999)?.memoryBytes).toBeNull();
  });
});

describe("process-memory live OS probe (TC-02)", { tags: ["unit"] }, () => {
  it("samples a real child + grandchild Node process tree on the host OS", async () => {
    const script = [
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });",
      "console.log(String(child.pid));",
      "setInterval(() => {}, 60000);",
    ].join(" ");

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });

    const rootPid = child.pid;
    expect(rootPid).toBeTypeOf("number");
    try {
      // Wait until grandchild PID is printed so both parent and grandchild are alive
      await new Promise<void>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => {
          reject(new Error("Timed out waiting for grandchild PID"));
        }, 10_000);
        child.stdout.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          if (/^\d+\r?\n/.test(buf.trim() + "\n")) {
            clearTimeout(timer);
            resolve();
          }
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Child exited early with code ${String(code)}`));
        });
      });

      const sampler = createPlatformProcessMemorySampler({
        commandTimeoutMs: 15_000,
      });
      const batch = await sampler.sample([rootPid!], { bypassCache: true });
      const sample = batch.sessions.get(rootPid!);

      expect(batch.daemonRssBytes).toBeGreaterThan(0);
      expect(batch.host.totalBytes).toBeGreaterThan(0);
      expect(batch.host.availableBytes).not.toBeNull();
      expect(batch.host.usedPercent).toBeGreaterThanOrEqual(0);
      expect(batch.host.usedPercent).toBeLessThanOrEqual(100);
      expect(sample).toBeDefined();
      expect(sample?.source).not.toBe("unavailable");
      expect(sample?.memoryBytes).toBeGreaterThan(0);
      expect(sample?.processCount).toBeGreaterThanOrEqual(2);
    } finally {
      if (rootPid !== undefined) {
        await killProcessTreeAsync(rootPid, child);
      }
    }
  }, 25_000);
});

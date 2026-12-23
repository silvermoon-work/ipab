import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { HostError } from "@ipab/host-client";
import { describe, expect, it, vi } from "vitest";
import { COMMAND_SPECS, renderHelp } from "../src/cli-spec.js";
import { parse, runCli, type IO } from "../src/cli.js";
import {
  alignedRows,
  help,
  printable,
  shortCid,
  storageBytes,
  table,
} from "../src/cli/format.js";
import type { WorkbenchClient } from "../src/workbench-client.js";

const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const SAMPLE_CID_2 =
  "bafybeihx23ygecz5n4nkyu7xaw5m7zsi32iiyefrgvau2ygvwknetn26pa";
const SAMPLE_SCHEMA_CID =
  "bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

function createTestIO(opts: { tty?: boolean; captureBytes?: boolean } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const rawBytes: Buffer[] = [];
  const io: IO = {
    out: (text) => out.push(text),
    ...(opts.captureBytes
      ? {
          outBytes: (chunk: Uint8Array) => {
            rawBytes.push(Buffer.from(chunk));
          },
        }
      : {}),
    err: (text) => err.push(text),
    tty: Boolean(opts.tty),
    stdoutIsTty: Boolean(opts.tty),
    confirm: () => Promise.resolve(true),
  };
  return { io, out, err, rawBytes };
}

function makeMockWorkbenchClient(): WorkbenchClient {
  return {
    hostStatus: vi.fn().mockResolvedValue({
      stateDir: "/tmp/s",
      stateHash: "abc123",
      endpoint: "mock://l1",
      workbenchRunId: "wb-1",
      deviceId: "dev-1",
      kernel: {
        boot: "boot-1",
        cursor: "boot-1:5",
        implementation: { name: "ipab-kernel", version: "0.3.0" },
        headCid: SAMPLE_CID,
        trustRoot: "root-1",
      },
      watchdog: {
        state: "healthy",
        restartCount: 0,
        lastError: null,
      },
      trustUnavailable: false,
      shutdownFence: false,
      gateway: {
        enabled: false,
        state: "disabled",
        reason: null,
        listening: false,
      },
    }),
    hostShutdown: vi.fn().mockResolvedValue({ stopping: true }),
    serviceRegister: vi.fn().mockResolvedValue({
      service: {
        serviceId: "svc-1",
        appCid: SAMPLE_CID,
        argvTemplate: [],
        restartPolicy: "on-failure",
        contractVersion: "1",
        enabled: false,
        desired: "stopped",
        configRevision: 1,
      },
      runtime: {
        serviceId: "svc-1",
        status: "stopped",
        runGeneration: 0,
        consecutiveFailures: 0,
        nextRetryAt: null,
        lastError: null,
      },
      activeRun: null,
      activeGrant: null,
    }),
    serviceList: vi.fn().mockResolvedValue({
      services: [
        {
          service: {
            serviceId: "svc-1",
            appCid: SAMPLE_CID,
            argvTemplate: [],
            restartPolicy: "on-failure",
            contractVersion: "1",
            enabled: true,
            desired: "running",
            configRevision: 1,
          },
          runtime: {
            serviceId: "svc-1",
            status: "running",
            runGeneration: 1,
            consecutiveFailures: 0,
            nextRetryAt: null,
            lastError: null,
          },
          activeRun: { runId: "run-1", sessionId: "sess-1", status: "running" },
          activeGrant: { grantId: "grant-1" },
        },
      ],
    }),
    serviceInspect: vi.fn().mockResolvedValue({
      service: {
        serviceId: "svc-1",
        appCid: SAMPLE_CID,
        argvTemplate: ["--flag"],
        restartPolicy: "always",
        contractVersion: "1",
        enabled: true,
        desired: "running",
        configRevision: 2,
      },
      runtime: {
        serviceId: "svc-1",
        status: "running",
        runGeneration: 1,
        consecutiveFailures: 0,
        nextRetryAt: null,
        lastError: "none",
      },
      activeRun: { runId: "run-1", sessionId: "sess-1", status: "running" },
      activeGrant: { grantId: "grant-1" },
    }),
    serviceEnable: vi.fn().mockResolvedValue({
      service: { serviceId: "svc-1", enabled: true },
      runtime: { status: "stopped" },
      activeRun: null,
      activeGrant: { grantId: "grant-1" },
    }),
    serviceAuthorize: vi.fn().mockResolvedValue({
      service: { serviceId: "svc-1", enabled: false },
      runtime: { status: "stopped" },
      activeRun: null,
      activeGrant: { grantId: "grant-1" },
    }),
    serviceDisable: vi.fn().mockResolvedValue({
      service: { serviceId: "svc-1", enabled: false },
      runtime: { status: "stopped" },
      activeRun: null,
      activeGrant: null,
    }),
    serviceStart: vi.fn().mockResolvedValue({
      service: { serviceId: "svc-1" },
      runtime: { status: "running" },
      activeRun: { runId: "r1", sessionId: "s1" },
      activeGrant: { grantId: "g1" },
    }),
    serviceStop: vi.fn().mockResolvedValue({
      service: { serviceId: "svc-1" },
      runtime: { status: "stopped" },
      activeRun: null,
      activeGrant: null,
    }),
    serviceRestart: vi.fn().mockResolvedValue({
      service: { serviceId: "svc-1" },
      runtime: { status: "running" },
      activeRun: { runId: "r2", sessionId: "s2" },
      activeGrant: { grantId: "g1" },
    }),
    serviceUpdate: vi.fn().mockResolvedValue({
      service: { serviceId: "svc-1", configRevision: 3 },
      runtime: { status: "stopped" },
      activeRun: null,
      activeGrant: null,
    }),
    serviceRemove: vi
      .fn()
      .mockResolvedValue({ serviceId: "svc-1", removed: true }),
    serviceResetFailed: vi.fn().mockResolvedValue({
      service: { serviceId: "svc-1" },
      runtime: { status: "stopped", consecutiveFailures: 0 },
      activeRun: null,
      activeGrant: null,
    }),
    activityOpen: vi.fn().mockResolvedValue({
      activityId: "act-1",
      sessionId: "sess-1",
      attachmentId: "att-1",
      disposition: "created",
    }),
    activityList: vi.fn().mockResolvedValue({
      activities: [
        {
          activity: {
            activityId: "act-1",
            appCid: SAMPLE_CID,
            targetId: "/docs/a.md",
            lifecycle: "active",
            processState: "running",
            linkState: "attached",
            operationState: "idle",
            singleton: false,
            updatedAt: "2026-01-01T00:00:00Z",
          },
          attachments: [{ attachmentId: "att-1", participantId: "p1" }],
          activeRun: { runId: "r1", sessionId: "sess-1", status: "running" },
        },
      ],
    }),
    activityInspect: vi.fn().mockResolvedValue({
      activity: {
        activityId: "act-1",
        appCid: SAMPLE_CID,
        targetId: "/docs/a.md",
        lifecycle: "active",
        processState: "running",
        linkState: "attached",
        operationState: "idle",
        singleton: true,
        updatedAt: "2026-01-01T00:00:00Z",
      },
      attachments: [
        {
          attachmentId: "att-1",
          participantId: "p1",
          expiresAt: "2026-01-01T00:05:00Z",
        },
      ],
      activeRun: { runId: "r1", sessionId: "sess-1", status: "running" },
    }),
    activityAttach: vi.fn().mockResolvedValue({
      attachmentId: "att-2",
      activityId: "act-1",
      participantId: "p2",
      expiresAt: "2026-01-01T00:05:00Z",
    }),
    activityHeartbeat: vi.fn().mockResolvedValue({
      attachmentId: "att-2",
      activityId: "act-1",
      participantId: "p2",
      expiresAt: "2026-01-01T00:10:00Z",
    }),
    activityDetach: vi.fn().mockResolvedValue({
      attachmentId: "att-2",
      activityId: "act-1",
      remainingAttachments: 0,
    }),
    activitySuspend: vi.fn().mockResolvedValue({
      activity: { activityId: "act-1", lifecycle: "suspended" },
      attachments: [],
      activeRun: null,
    }),
    activityKill: vi.fn().mockResolvedValue({
      activity: { activityId: "act-1", lifecycle: "stopped" },
      attachments: [],
      activeRun: null,
    }),
    activityRequest: vi.fn().mockResolvedValue({
      data: Buffer.from("pong", "utf8").toString("base64url"),
    }),
    activityNotify: vi.fn().mockResolvedValue({}),
    activityLogs: vi.fn().mockResolvedValue({
      data: Buffer.from("hello-log", "utf8").toString("base64url"),
      next: "2",
    }),
    activityWait: vi.fn().mockResolvedValue({
      activityId: "act-1",
      events: [],
      nextSeq: 0,
      snapshotTail: 0,
      hasMore: false,
      timedOut: true,
      terminated: false,
      reason: null,
      truncated: false,
    }),
    noteGet: vi.fn().mockResolvedValue({
      activityId: "act-1",
      version: 1,
      text: "handoff note",
      author: "agent-1",
      updatedAt: "2026-01-01T00:00:00Z",
    }),
    noteSet: vi.fn().mockResolvedValue({
      note: {
        activityId: "act-1",
        version: 2,
        text: "updated",
        author: "a1",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      idempotentReplay: false,
    }),
    noteHistory: vi.fn().mockResolvedValue({
      entries: [
        {
          version: 1,
          text: "handoff note",
          author: "agent-1",
          operationId: "op-1",
          createdAt: "2026-01-01T00:00:00Z",
        },
      ],
    }),
    trustInspect: vi.fn().mockResolvedValue({
      root: "root-1",
      generation: "1",
      epoch: "1",
      barrier: "bar-1",
      devices: [],
    }),
    trustEvaluate: vi.fn().mockResolvedValue({
      trusted: true,
      epoch: "1",
      barrier: "bar-1",
      reason: "approved",
    }),
    trustList: vi.fn().mockResolvedValue({ records: [], next: null }),
    trustInstall: vi.fn().mockResolvedValue({ root: "root-1" }),
    trustApply: vi.fn().mockResolvedValue({ changed: true }),
    content: {
      snapshot: vi
        .fn()
        .mockResolvedValue({ headCid: SAMPLE_CID, cursor: "b:1" }),
      inspect: vi
        .fn()
        .mockImplementation((req: { target: { path: string } }) => {
          if (req.target.path.endsWith("/.bundle.yaml")) {
            return Promise.resolve({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID_2,
              node: { kind: "file", size: "42", mediaType: "text/yaml" },
            });
          }
          if (req.target.path === "/hello.txt") {
            return Promise.resolve({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID_2,
              node: { kind: "file", size: "5", mediaType: "text/plain" },
            });
          }
          if (req.target.path.startsWith("/ipab/bindings/")) {
            return Promise.resolve({
              rootCid: SAMPLE_CID,
              cid: SAMPLE_CID_2,
              node: { kind: "directory", entries: "1", invalidManifest: false },
            });
          }
          return Promise.resolve({
            rootCid: SAMPLE_CID,
            cid: SAMPLE_CID_2,
            node: { kind: "directory", entries: "1", invalidManifest: false },
          });
        }),
      list: vi.fn().mockImplementation((req: { target: { path: string } }) => {
        if (req.target.path === "/ipab/apps") {
          return Promise.resolve({
            rootCid: SAMPLE_CID,
            cid: SAMPLE_CID,
            entries: [
              {
                name: "demo-app",
                cid: SAMPLE_CID_2,
                kind: "directory",
                size: null,
              },
            ],
            next: null,
          });
        }
        if (req.target.path === "/ipab/bindings") {
          return Promise.resolve({
            rootCid: SAMPLE_CID,
            cid: SAMPLE_CID,
            entries: [
              {
                name: SAMPLE_SCHEMA_CID,
                cid: SAMPLE_CID_2,
                kind: "directory",
                size: null,
              },
            ],
            next: null,
          });
        }
        return Promise.resolve({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID,
          entries: [
            {
              name: "hello.txt",
              cid: SAMPLE_CID_2,
              kind: "file",
              size: "5",
            },
          ],
          next: null,
        });
      }),
      probe: vi.fn().mockResolvedValue({
        items: [{ cid: SAMPLE_CID_2, status: "complete" }],
      }),
      commit: vi.fn().mockResolvedValue({
        previousHead: SAMPLE_CID,
        headCid: SAMPLE_CID_2,
        cursor: "b:2",
      }),
    },
    uploadFile: vi
      .fn()
      .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
    uploadCar: vi
      .fn()
      .mockResolvedValue({ cid: SAMPLE_CID_2, protectedUntil: "t" }),
    downloadFile: vi.fn().mockImplementation(() =>
      Promise.resolve({
        status: 200,
        rootCid: SAMPLE_CID,
        nodeCid: SAMPLE_CID_2,
        etag: '"e"',
        acceptRanges: "bytes",
        contentLength: 5,
        contentRange: null,
        stream: Readable.from([Buffer.from("hello")]),
      }),
    ),
    downloadCar: vi.fn().mockImplementation(() =>
      Promise.resolve({
        rootCid: SAMPLE_CID,
        nodeCid: SAMPLE_CID_2,
        stream: Readable.from([Buffer.from("car")]),
      }),
    ),
    openEvents: vi.fn(),
  };
}

describe(
  "CLI commands, help, format, and parser coverage",
  { tags: ["unit"] },
  () => {
    it("covers cli-spec renderHelp and format helpers", () => {
      expect(renderHelp("")).toContain("Usage: ipab");
      expect(renderHelp("fs")).toContain("Subcommands:");
      expect(renderHelp("session note")).toContain("Subcommands:");
      expect(renderHelp("fs cat")).toContain("Options:");
      expect(renderHelp("nonexistent-cmd")).toBeUndefined();
      expect(() => help("nonexistent-cmd")).toThrow(/Unknown command/);

      expect(printable("a\nb\x00c")).toBe("a\\nb\\u0000c");
      expect(storageBytes(512)).toBe("512 bytes");
      expect(storageBytes(2_500)).toContain("KB");
      expect(storageBytes(3_500_000)).toContain("MB");
      expect(shortCid("short")).toBe("short");
      expect(shortCid(SAMPLE_CID)).toContain("…");
      expect(
        alignedRows([
          ["a", "b"],
          ["longer", "c"],
        ]),
      ).toHaveLength(2);
      expect(table(["K", "V"], [], "Empty.")).toBe("Empty.");
      expect(table(["K", "V"], [["a", "1"]], "Empty.")).toContain("K");

      // Render help for every command spec
      for (const key of Object.keys(COMMAND_SPECS)) {
        expect(renderHelp(key)).toContain("Usage:");
      }
    });

    it("covers parse.ts error and edge cases", () => {
      expect(parse(["--help"]).help).toBe(true);
      expect(parse(["fs", "--help"]).help).toBe(true);
      expect(parse(["session", "note", "--help"]).help).toBe(true);
      expect(parse(["--version"]).version).toBe(true);
      expect(() => parse(["bogus", "--help"])).toThrow(/Unknown command/);
      expect(() => parse([])).toThrow(/Missing command/);
      expect(() => parse(["fs"])).toThrow(/Missing subcommand/);
      expect(() => parse(["session", "note"])).toThrow(/Missing subcommand/);
      expect(() => parse(["bogus-cmd"])).toThrow(/Unknown command/);
      expect(() => parse(["--json", "fs", "cat", "/a"])).toThrow(/--json/);
      expect(() => parse(["fs", "ls", "--all=1"])).toThrow(/Boolean option/);
      expect(() => parse(["fs", "cat", "/a", "--offset"])).toThrow(
        /requires a value/,
      );
      expect(() => parse(["fs", "ls", "--unknown"])).toThrow(/Unknown option/);
      expect(() => parse(["fs", "ls", "-z"])).toThrow(/Unknown option/);
      expect(() => parse(["fs", "cat"])).toThrow(/Invalid argument count/);
      expect(() =>
        parse(["fs", "set", "/a", "/b", "--replace", "--expect", SAMPLE_CID]),
      ).toThrow(/mutually exclusive/);
      expect(() => parse(["fs", "cat", "/a", "--offset", "-1"])).toThrow();
      expect(() =>
        parse(["fs", "cat", "/a", "--bytes", "999999999"]),
      ).toThrow();
      expect(() => parse(["--state-dir"])).toThrow();
      expect(() => parse(["--remote"])).toThrow();
      expect(() =>
        parse(["--remote", "a", "--remote", "b", "fs", "ls"]),
      ).toThrow();
      expect(() =>
        parse(["--state-dir", "/a", "--remote", "lab", "fs", "ls"]),
      ).toThrow();
    });

    it("covers fs-commands (ls, stat, cat, get, set, rm) including binary TTY guard", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-cli-fs-cov-"));
      try {
        const localFile = path.join(dir, "in.txt");
        const outFile = path.join(dir, "out.txt");
        await writeFile(localFile, "hello", "utf8");
        const client = makeMockWorkbenchClient();

        // fs ls (human & empty & recursive)
        const rLs = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "fs", "ls", "/"],
            rLs.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(0);
        expect(rLs.out.join("\n")).toContain("hello.txt");

        // fs stat
        const rStat = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "fs", "stat", "/hello.txt"],
            rStat.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(0);
        expect(rStat.out.join("\n")).toContain("Kind: file");

        // fs cat with outBytes and without outBytes
        const rCat1 = createTestIO({ captureBytes: true });
        expect(
          await runCli(
            [
              "--state-dir",
              dir,
              "fs",
              "cat",
              "/hello.txt",
              "--offset",
              "0",
              "--bytes",
              "5",
            ],
            rCat1.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(0);
        expect(Buffer.concat(rCat1.rawBytes).toString("utf8")).toBe("hello");

        const rCat2 = createTestIO({ captureBytes: false });
        expect(
          await runCli(
            ["--state-dir", dir, "fs", "cat", "/hello.txt"],
            rCat2.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(0);
        expect(rCat2.out.join("")).toContain("hello");

        // fs cat binary TTY guard
        (client.downloadFile as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
          {
            status: 200,
            rootCid: SAMPLE_CID,
            nodeCid: SAMPLE_CID_2,
            etag: '"e"',
            acceptRanges: "bytes",
            contentLength: 4,
            contentRange: null,
            stream: Readable.from([Buffer.from([0, 1, 2, 3])]),
          },
        );
        const rBin = createTestIO({ tty: true });
        expect(
          await runCli(
            ["--state-dir", dir, "fs", "cat", "/hello.txt"],
            rBin.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(1);
        expect(rBin.err.join("")).toContain("Binary content");

        // fs get
        const rGet = createTestIO();
        expect(
          await runCli(
            [
              "--state-dir",
              dir,
              "fs",
              "get",
              "/hello.txt",
              "--output",
              outFile,
            ],
            rGet.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(0);

        // fs set & fs rm
        const rSet = createTestIO();
        expect(
          await runCli(
            [
              "--state-dir",
              dir,
              "fs",
              "set",
              "/hello.txt",
              localFile,
              "--replace",
            ],
            rSet.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(0);
        const rRm = createTestIO();
        expect(
          await runCli(
            [
              "--state-dir",
              dir,
              "fs",
              "rm",
              "/hello.txt",
              "--expect",
              SAMPLE_CID_2,
            ],
            rRm.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers catalog-commands (app & binding list/inspect/set/rm/resolve)", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-cli-cat-cov-"));
      try {
        const client = makeMockWorkbenchClient();
        const cmds: string[][] = [
          ["app", "list"],
          ["app", "inspect", "demo-app"],
          ["app", "set", "demo-app", SAMPLE_CID_2, "--replace"],
          ["app", "rm", "demo-app", "--expect", SAMPLE_CID_2],
          ["binding", "list"],
          ["binding", "inspect", SAMPLE_SCHEMA_CID],
          ["binding", "set", SAMPLE_SCHEMA_CID, SAMPLE_CID_2, "--replace"],
          ["binding", "resolve", SAMPLE_SCHEMA_CID],
          ["binding", "rm", SAMPLE_SCHEMA_CID, "--expect", SAMPLE_CID_2],
        ];
        for (const cmd of cmds) {
          const io = createTestIO();
          const code = await runCli(
            ["--state-dir", dir, ...cmd],
            io.io,
            {},
            { workbenchClient: client },
          );
          expect(code, `cmd: ${cmd.join(" ")} err: ${io.err.join("")}`).toBe(0);
        }

        // Builtin app reference rejected in app set
        const badIo = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "set", "demo-app", "builtin://viewer"],
            badIo.io,
            {},
            { workbenchClient: client },
          ),
        ).toBe(2);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("app rm emits warning on stderr and JSON when referenced by bindings, and stays silent when unreferenced", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-cli-apprm-warn-"));
      try {
        const schemaA =
          "bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const schemaB =
          "bafyreibbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        const schemaOther =
          "bafyreicccccccccccccccccccccccccccccccccccccccccccccccccccc";

        // 1. Referenced by multiple bindings (unsorted + duplicate + unrelated)
        const refClient = makeMockWorkbenchClient();
        (
          refClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValue({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID_2,
          node: { kind: "bundle", entries: "2", invalidManifest: false },
        });
        (refClient.content.list as ReturnType<typeof vi.fn>).mockResolvedValue({
          rootCid: SAMPLE_CID_2,
          cid: SAMPLE_CID_2,
          entries: [
            { name: schemaB, cid: SAMPLE_CID_2, kind: "bundle", size: null },
            { name: schemaOther, cid: SAMPLE_CID, kind: "bundle", size: null },
            { name: schemaA, cid: SAMPLE_CID_2, kind: "bundle", size: null },
            { name: schemaB, cid: SAMPLE_CID_2, kind: "bundle", size: null },
          ],
          next: null,
        });

        const humanIo = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app"],
            humanIo.io,
            {},
            { workbenchClient: refClient },
          ),
        ).toBe(0);
        expect(humanIo.out.join("")).toContain("Removed /ipab/apps/demo-app");
        expect(humanIo.err.join("")).toContain(
          `Warning: App CID ${SAMPLE_CID_2} is still referenced by 2 default binding(s): ${schemaA}, ${schemaB}.`,
        );
        expect(humanIo.err.join("")).not.toContain(schemaOther);

        const jsonIo = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app", "--json"],
            jsonIo.io,
            {},
            { workbenchClient: refClient },
          ),
        ).toBe(0);
        const parsed = JSON.parse(jsonIo.out.join("")) as {
          path: string;
          removedCid: string | null;
          bindingCheckStatus: "checked" | "unknown";
          bindingCheckError: string | null;
          referencedByBindings: string[] | null;
          warning: string | null;
        };
        expect(parsed.path).toBe("/ipab/apps/demo-app");
        expect(parsed.removedCid).toBe(SAMPLE_CID_2);
        expect(parsed.bindingCheckStatus).toBe("checked");
        expect(parsed.bindingCheckError).toBeNull();
        expect(parsed.referencedByBindings).toEqual([schemaA, schemaB]);
        expect(parsed.warning).toContain(
          `App CID ${SAMPLE_CID_2} is still referenced by 2 default binding(s): ${schemaA}, ${schemaB}.`,
        );
        expect(jsonIo.err.join("")).toContain(`Warning: ${parsed.warning}`);

        // 2. Unreferenced (/ipab/bindings does not exist -> NOT_FOUND treated as empty)
        const unrefClient = makeMockWorkbenchClient();
        (
          unrefClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValue({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID_2,
          node: { kind: "bundle", entries: "2", invalidManifest: false },
        });
        (
          unrefClient.content.list as ReturnType<typeof vi.fn>
        ).mockRejectedValue(
          new HostError("bindings directory absent", 1, "NOT_FOUND"),
        );

        const unrefHuman = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app"],
            unrefHuman.io,
            {},
            { workbenchClient: unrefClient },
          ),
        ).toBe(0);
        expect(unrefHuman.out.join("")).toContain(
          "Removed /ipab/apps/demo-app",
        );
        expect(unrefHuman.err).toEqual([]);

        const unrefJson = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app", "--json"],
            unrefJson.io,
            {},
            { workbenchClient: unrefClient },
          ),
        ).toBe(0);
        const unrefParsed = JSON.parse(unrefJson.out.join("")) as {
          removedCid: string | null;
          bindingCheckStatus: "checked" | "unknown";
          bindingCheckError: string | null;
          referencedByBindings: string[] | null;
          warning: string | null;
        };
        expect(unrefParsed.removedCid).toBe(SAMPLE_CID_2);
        expect(unrefParsed.bindingCheckStatus).toBe("checked");
        expect(unrefParsed.bindingCheckError).toBeNull();
        expect(unrefParsed.referencedByBindings).toEqual([]);
        expect(unrefParsed.warning).toBeNull();
        expect(unrefJson.err).toEqual([]);

        // 3. Post-commit previousHead inspect failure still emits committed receipt + unknown reference status
        const errInspectClient = makeMockWorkbenchClient();
        (
          errInspectClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockRejectedValue(
          new HostError("snapshot unreadable", 1, "INTERNAL"),
        );
        const errInspectHuman = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app"],
            errInspectHuman.io,
            {},
            { workbenchClient: errInspectClient },
          ),
        ).toBe(0);
        expect(errInspectClient.content.commit).toHaveBeenCalledTimes(1);
        expect(errInspectClient.content.list).not.toHaveBeenCalled();
        expect(errInspectHuman.out.join("")).toContain(
          `Removed /ipab/apps/demo-app (head: ${SAMPLE_CID_2})`,
        );
        expect(errInspectHuman.err.join("")).toContain("Warning:");
        expect(errInspectHuman.err.join("")).toContain("/ipab/apps/demo-app");
        expect(errInspectHuman.err.join("")).toContain(SAMPLE_CID_2);
        expect(errInspectHuman.err.join("")).toContain(
          "reference status is unknown",
        );
        expect(errInspectHuman.err.join("")).toContain("snapshot unreadable");

        const errInspectJson = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app", "--json"],
            errInspectJson.io,
            {},
            { workbenchClient: errInspectClient },
          ),
        ).toBe(0);
        const errInspectParsed = JSON.parse(errInspectJson.out.join("")) as {
          path: string;
          headCid: string;
          previousHead: string;
          removedCid: string | null;
          bindingCheckStatus: "checked" | "unknown";
          bindingCheckError: string | null;
          referencedByBindings: string[] | null;
          warning: string | null;
        };
        expect(errInspectParsed.path).toBe("/ipab/apps/demo-app");
        expect(errInspectParsed.headCid).toBe(SAMPLE_CID_2);
        expect(errInspectParsed.previousHead).toBe(SAMPLE_CID);
        expect(errInspectParsed.removedCid).toBeNull();
        expect(errInspectParsed.bindingCheckStatus).toBe("unknown");
        expect(errInspectParsed.bindingCheckError).toBe("snapshot unreadable");
        expect(errInspectParsed.referencedByBindings).toBeNull();
        expect(errInspectParsed.warning).toContain(
          "reference status is unknown",
        );
        expect(errInspectParsed.warning).toContain("snapshot unreadable");
        expect(errInspectJson.err.join("")).toContain(
          `Warning: ${errInspectParsed.warning}`,
        );

        // 4. Post-commit /ipab/bindings list INTERNAL failure still emits committed receipt + unknown reference status
        const errListClient = makeMockWorkbenchClient();
        (
          errListClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValue({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID_2,
          node: { kind: "bundle", entries: "2", invalidManifest: false },
        });
        (
          errListClient.content.list as ReturnType<typeof vi.fn>
        ).mockRejectedValue(
          new HostError("storage unavailable", 1, "INTERNAL"),
        );
        const errListHuman = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app"],
            errListHuman.io,
            {},
            { workbenchClient: errListClient },
          ),
        ).toBe(0);
        expect(errListClient.content.commit).toHaveBeenCalledTimes(1);
        expect(errListHuman.out.join("")).toContain(
          `Removed /ipab/apps/demo-app (head: ${SAMPLE_CID_2})`,
        );
        expect(errListHuman.err.join("")).toContain("Warning:");
        expect(errListHuman.err.join("")).toContain(SAMPLE_CID_2);
        expect(errListHuman.err.join("")).toContain(
          "reference status is unknown",
        );
        expect(errListHuman.err.join("")).toContain("storage unavailable");

        const errListJson = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app", "--json"],
            errListJson.io,
            {},
            { workbenchClient: errListClient },
          ),
        ).toBe(0);
        const errListParsed = JSON.parse(errListJson.out.join("")) as {
          path: string;
          headCid: string;
          previousHead: string;
          removedCid: string | null;
          bindingCheckStatus: "checked" | "unknown";
          bindingCheckError: string | null;
          referencedByBindings: string[] | null;
          warning: string | null;
        };
        expect(errListParsed.path).toBe("/ipab/apps/demo-app");
        expect(errListParsed.headCid).toBe(SAMPLE_CID_2);
        expect(errListParsed.removedCid).toBe(SAMPLE_CID_2);
        expect(errListParsed.bindingCheckStatus).toBe("unknown");
        expect(errListParsed.bindingCheckError).toBe("storage unavailable");
        expect(errListParsed.referencedByBindings).toBeNull();
        expect(errListParsed.warning).toContain("reference status is unknown");
        expect(errListParsed.warning).toContain("storage unavailable");
        expect(errListJson.err.join("")).toContain(
          `Warning: ${errListParsed.warning}`,
        );

        // 5. Non-Error rejection in post-commit check is stringified cleanly
        const errNonErrorClient = makeMockWorkbenchClient();
        (
          errNonErrorClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockRejectedValue("plain-inspect-failure");
        const nonErrIo = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app", "--json"],
            nonErrIo.io,
            {},
            { workbenchClient: errNonErrorClient },
          ),
        ).toBe(0);
        expect(
          (
            JSON.parse(nonErrIo.out.join("")) as {
              bindingCheckError: string | null;
            }
          ).bindingCheckError,
        ).toBe("plain-inspect-failure");

        const errListNonErrorClient = makeMockWorkbenchClient();
        (
          errListNonErrorClient.content.inspect as ReturnType<typeof vi.fn>
        ).mockResolvedValue({
          rootCid: SAMPLE_CID,
          cid: SAMPLE_CID_2,
          node: { kind: "bundle", entries: "2", invalidManifest: false },
        });
        (
          errListNonErrorClient.content.list as ReturnType<typeof vi.fn>
        ).mockRejectedValue("plain-list-failure");
        const nonErrListIo = createTestIO();
        expect(
          await runCli(
            ["--state-dir", dir, "app", "rm", "demo-app", "--json"],
            nonErrListIo.io,
            {},
            { workbenchClient: errListNonErrorClient },
          ),
        ).toBe(0);
        expect(
          (
            JSON.parse(nonErrListIo.out.join("")) as {
              bindingCheckError: string | null;
            }
          ).bindingCheckError,
        ).toBe("plain-list-failure");

        // 6. Pre-commit CAS conflict still fails with exit code 3 without emitting a removal receipt
        const conflictClient = makeMockWorkbenchClient();
        (
          conflictClient.content.commit as ReturnType<typeof vi.fn>
        ).mockRejectedValue(new HostError("CAS conflict", 3, "CONFLICT"));
        const conflictIo = createTestIO();
        expect(
          await runCli(
            [
              "--state-dir",
              dir,
              "app",
              "rm",
              "demo-app",
              "--expect",
              SAMPLE_CID,
            ],
            conflictIo.io,
            {},
            { workbenchClient: conflictClient },
          ),
        ).toBe(3);
        expect(conflictIo.out.join("")).not.toContain("Removed ");
        expect(conflictClient.content.inspect).not.toHaveBeenCalled();
        expect(conflictClient.content.list).not.toHaveBeenCalled();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers direct-commands (config list/get/set/unset, doctor, host service-spec/status/stop)", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-cli-dir-cov-"));
      try {
        const client = makeMockWorkbenchClient();
        const cmds: string[][] = [
          ["config", "list"],
          ["config", "set", "gateway.port", "4123"],
          ["config", "get", "gateway.port"],
          ["config", "unset", "gateway.port"],
          ["host", "status"],
          ["host", "stop"],
          ["host", "service-spec"],
          ["host", "service-spec", "--platform", "linux"],
          ["host", "service-spec", "--platform", "darwin"],
          ["host", "service-spec", "--platform", "win32"],
        ];
        for (const cmd of cmds) {
          const io = createTestIO();
          const code = await runCli(
            ["--state-dir", dir, ...cmd],
            io.io,
            {},
            { workbenchClient: client },
          );
          expect(code, `cmd: ${cmd.join(" ")} err: ${io.err.join("")}`).toBe(0);
        }

        // doctor (may return 0 or 1 depending on env, just ensure it runs cleanly)
        const docIo = createTestIO();
        const docCode = await runCli(
          ["--state-dir", dir, "doctor"],
          docIo.io,
          process.env,
          { workbenchClient: client },
        );
        expect([0, 1]).toContain(docCode);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 120_000);

    it("covers session-commands (service *, session *, session note *, open, exec, trust *)", async () => {
      const dir = await mkdtemp(path.join(tmpdir(), "ipab-cli-sess-cov-"));
      try {
        const client = makeMockWorkbenchClient();
        const jwsFile = path.join(dir, "sample.jws");
        await writeFile(jwsFile, "eyJ.eyJ.sig", "utf8");

        const cmds: string[][] = [
          [
            "service",
            "register",
            "svc-1",
            SAMPLE_CID,
            "--restart-policy",
            "always",
            "--",
            "--flag",
          ],
          ["service", "list"],
          ["service", "inspect", "svc-1"],
          ["service", "authorize", "svc-1"],
          ["service", "enable", "svc-1"],
          ["service", "start", "svc-1"],
          ["service", "restart", "svc-1"],
          ["service", "stop", "svc-1"],
          [
            "service",
            "update",
            "svc-1",
            "--app-cid",
            SAMPLE_CID_2,
            "--restart-policy",
            "never",
          ],
          ["service", "reset-failed", "svc-1"],
          ["service", "disable", "svc-1"],
          ["service", "remove", "svc-1"],
          ["open", "/hello.txt", "--app", SAMPLE_CID],
          ["exec", SAMPLE_CID, "--", "--arg1"],
          ["session", "list"],
          ["session", "inspect", "act-1"],
          [
            "session",
            "attach",
            "act-1",
            "--participant",
            "p2",
            "--lease-ttl-ms",
            "60000",
          ],
          ["session", "heartbeat", "att-2", "--lease-ttl-ms", "60000"],
          ["session", "detach", "att-2"],
          ["session", "request", "act-1", "ping", "--timeout", "5000"],
          ["session", "notify", "act-1", "hello"],
          ["session", "logs", "act-1", "--offset", "0", "--limit", "10"],
          ["session", "note", "get", "act-1"],
          [
            "session",
            "note",
            "set",
            "act-1",
            "updated",
            "--expected-version",
            "1",
            "--operation-id",
            "op-2",
            "--author",
            "a1",
          ],
          [
            "session",
            "note",
            "set",
            "act-1",
            "--clear",
            "--expected-version",
            "2",
            "--operation-id",
            "op-3",
          ],
          ["session", "note", "history", "act-1"],
          ["session", "suspend", "act-1"],
          ["session", "kill", "act-1"],
          ["trust", "inspect"],
          ["trust", "evaluate", SAMPLE_CID, "--device-id", "dev-1"],
          ["trust", "list", SAMPLE_CID],
          ["trust", "install", jwsFile],
          ["trust", "apply", "eyJ.eyJ.sig"],
        ];
        for (const cmd of cmds) {
          const io = createTestIO();
          const code = await runCli(
            ["--state-dir", dir, ...cmd],
            io.io,
            {},
            { workbenchClient: client },
          );
          expect(code, `cmd: ${cmd.join(" ")} err: ${io.err.join("")}`).toBe(0);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);

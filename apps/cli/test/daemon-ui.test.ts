import { request as httpRequest } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { effectiveConfig, parseValue } from "../src/config.js";
import { daemonEndpoint, openLoopbackUrl, serveDaemon } from "../src/daemon.js";
import { DaemonTelemetry } from "../src/daemon-telemetry.js";
import {
  DaemonLogBuffer,
  emptySyncState,
  redactDaemonText,
  type DaemonStatusSnapshot,
} from "../src/daemon-ui.js";
import { recordHubHealthObservation } from "../src/diagnostics-journal.js";
import { saveHubSwarm } from "../src/hub-store.js";
import { buildHubSwarmStatuses } from "../src/swarm.js";
import { runCli } from "../src/cli.js";
import { DaemonClient } from "../src/daemon-client.js";
import { DaemonService, createDaemonApiHandler } from "../src/daemon-api.js";
import { DaemonMcpServer, createDaemonMcpHandler } from "../src/daemon-mcp.js";
import { readPrivate } from "../src/swarm-files.js";
import type * as Identity from "../src/identity.js";
import type * as ChildProcess from "node:child_process";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<typeof ChildProcess.spawn>(),
}));

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: mocks.spawn,
}));
vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof Identity>();
  return {
    ...identity,
    secureNew: identity.protectedPath,
    verifyAccountOnlyPaths: () => Promise.resolve(),
  };
});

function rawRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}> {
  return new Promise((accept, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          accept({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("daemon read-only status WebUI", { tags: ["unit"] }, () => {
  let workDir: string;
  let stateDir: string;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    // Keep cold Vitest module transforms outside the CLI behavior timeout.
    await Promise.all([
      import("../src/daemon-api.js"),
      import("../src/daemon-mcp.js"),
    ]);
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    workDir = resolve(".test-work", `daemon-ui-${randomUUID()}`);
    stateDir = join(workDir, "state");
    await mkdir(workDir, { recursive: true, mode: 0o700 });
  });

  afterEach(async () => {
    await close?.();
    close = undefined;
    vi.restoreAllMocks();
    await rm(workDir, { recursive: true, force: true });
  });

  it("redacts secrets and Bearer tokens and bounds the diagnostic log ring buffer", () => {
    expect(
      redactDaemonText(
        "failed with secret-key and Bearer tok_1234567890abcdef",
        ["secret-key"],
      ),
    ).toBe("failed with [redacted] and Bearer [redacted]");
    const runtimeRedacted = redactDaemonText(
      "joinCode=jc_secret_01 daemonToken=dt_secret_02 x-ipab-embed-token: emb_secret_03 http://127.0.0.1:9/ui/s/a?viewGrant=vg_secret_04&token=bt_secret_05",
    );
    for (const secret of [
      "jc_secret_01",
      "dt_secret_02",
      "emb_secret_03",
      "vg_secret_04",
      "bt_secret_05",
    ]) {
      expect(runtimeRedacted).not.toContain(secret);
    }

    const buffer = new DaemonLogBuffer(3);
    buffer.push(
      "[https://example.test/v1/0123456789abcdef/fedcba9876543210] dial error secret-1",
      ["secret-1"],
      1000,
    );
    buffer.push("general message", [], 2000);
    buffer.push("third", [], 3000);
    buffer.push("fourth", [], 4000);

    const entries = buffer.entries();
    expect(entries).toHaveLength(3);
    expect(entries.map((entry) => entry.seq)).toEqual([2, 3, 4]);
    expect(entries[0]).toEqual({
      seq: 2,
      time: new Date(2000).toISOString(),
      swarm: null,
      message: "general message",
    });

    const single = new DaemonLogBuffer(2);
    const tagged = single.push(
      "[https://example.test/v1/0123456789abcdef/fedcba9876543210] synced ok",
      [],
      5000,
    );
    expect(tagged.swarm).toBe(
      "https://example.test/v1/0123456789abcdef/fedcba9876543210",
    );
    expect(tagged.message).toBe("synced ok");
  });

  it("serves read-only JSON on 127.0.0.1 with strict Host/Origin validation, no HTML root, and no CORS", async () => {
    let listened: { port: number; url: string } | undefined;
    let secretToken = "";
    const telemetry = new DaemonTelemetry({ slowSqlMs: 0 });
    await telemetry.runWithContext(
      {
        source: "cli",
        operation: "GET /v1/config",
        requestId: "req-ui-01",
      },
      () => {
        telemetry.recordSql({
          db: "state",
          op: "get",
          sql: "SELECT value FROM config WHERE key = ?",
          durationMs: 4.5,
        });
      },
    );

    const snapshot = (): DaemonStatusSnapshot => ({
      v: 1,
      pid: process.pid,
      stateDir,
      startedAt: new Date(1000).toISOString(),
      updatedAt: new Date(2000).toISOString(),
      uiUrl: listened?.url ?? "",
      listen: "loopback",
      syncInterval: 30,
      swarms: [
        {
          transport: "hub",
          url: "https://hub.example.test",
          alias: "team",
          name: "Team Swarm",
          swarmId: "0123456789abcdef",
          owner: "ed25519:owner-pubkey",
          knownAuthorityEpoch: 2,
          lastSeq: 14,
          lastHeadCid: "bafyhead14",
          running: true,
          updatedAt: new Date(2000).toISOString(),
          verifiedAt: new Date(1900).toISOString(),
          error: secretToken ? `leaked ${secretToken}` : null,
          health: {
            observedAt: new Date(2000).toISOString(),
            reachability: "ok",
            trust: "ok",
            read: "ok",
            write: "ok",
            lastSeq: 14,
            lastHeadCid: "bafyhead14",
            lastSuccessAt: new Date(1900).toISOString(),
            lastFailureAt: null,
            errorCode: null,
            errorMessage: null,
          },
          sync: emptySyncState(),
        },
      ],
      logs: [],
      observability: telemetry.snapshot(secretToken ? [secretToken] : []),
    });

    close = await serveDaemon(stateDir, {
      status: snapshot,
      onListen: (info) => {
        listened = info;
      },
    });
    expect(listened).toBeDefined();
    const port = listened!.port;
    const saved = (await readPrivate<{ token: string }>(
      join(stateDir, "swarm-daemon"),
      "endpoint.json",
    ))!;
    secretToken = saved.token;

    const info = await daemonEndpoint(stateDir);
    expect(info).toEqual({
      pid: process.pid,
      port,
      url: `http://127.0.0.1:${port}/`,
      stateDir,
    });
    expect("token" in (info as unknown as Record<string, unknown>)).toBe(false);

    const rootResp = await rawRequest({
      port,
      path: "/",
      headers: { host: `127.0.0.1:${port}` },
    });
    expect(rootResp.status).toBe(403);
    expect(emptySyncState().typeSkills).toEqual({
      status: "skipped",
      count: 0,
      error: null,
    });

    const headRoot = await rawRequest({
      port,
      method: "HEAD",
      path: "/",
      headers: { host: `localhost:${port}` },
    });
    expect(headRoot.status).toBe(403);

    const unauthApi = await rawRequest({
      port,
      path: "/api/status",
      headers: {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
      },
    });
    expect(unauthApi.status).toBe(401);
    expect(unauthApi.headers["www-authenticate"]).toContain("Bearer");
    expect(unauthApi.body).not.toContain(stateDir);

    const badTokenApi = await rawRequest({
      port,
      path: "/api/status",
      headers: {
        host: `localhost:${port}`,
        authorization: `Bearer ${secretToken}x`,
      },
    });
    expect(badTokenApi.status).toBe(401);

    const api = await rawRequest({
      port,
      path: "/api/status",
      headers: {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
        authorization: `Bearer ${secretToken}`,
        "x-request-id": "req-status-arch058",
      },
    });
    expect(api.status).toBe(200);
    expect(api.headers["x-request-id"]).toBe("req-status-arch058");
    expect(api.headers["content-type"]).toContain("application/json");
    expect(api.headers["access-control-allow-origin"]).toBeUndefined();
    expect(api.body).not.toContain(secretToken);
    const parsed = JSON.parse(api.body) as DaemonStatusSnapshot;
    expect(parsed.v).toBe(1);
    expect(parsed.swarms[0]?.transport).toBe("hub");
    expect(parsed.swarms[0]?.health?.reachability).toBe("ok");
    expect(
      "pivots" in (parsed.swarms[0] as unknown as Record<string, unknown>),
    ).toBe(false);
    expect(
      "receiptRpc" in (parsed.swarms[0] as unknown as Record<string, unknown>),
    ).toBe(false);
    expect(parsed.swarms[0]?.error).toBe("leaked [redacted]");
    expect(parsed.observability).toBeDefined();
    expect(parsed.observability?.activeTasks).toEqual([]);
    expect(parsed.observability?.recentRequests[0]).toMatchObject({
      requestId: "req-ui-01",
      source: "cli",
      operation: "GET /v1/config",
      sqlCount: 1,
    });
    expect(parsed.observability?.slowEvents).toHaveLength(1);
    expect(parsed.observability?.sqlStats[0]).toMatchObject({
      db: "state",
      op: "get",
      fingerprint: "SELECT value FROM config WHERE key = ?",
      count: 1,
    });

    // Anti-DNS-rebinding & Origin checks
    const badHost = await rawRequest({
      port,
      path: "/api/status",
      headers: { host: `rebind.attacker.example:${port}` },
    });
    expect(badHost.status).toBe(403);

    const badPortHost = await rawRequest({
      port,
      path: "/",
      headers: { host: "127.0.0.1:1" },
    });
    expect(badPortHost.status).toBe(403);

    const badOrigin = await rawRequest({
      port,
      path: "/api/status",
      headers: {
        host: `127.0.0.1:${port}`,
        origin: "https://attacker.example",
      },
    });
    expect(badOrigin.status).toBe(403);

    // Read-only enforcement
    const postApi = await rawRequest({
      port,
      method: "POST",
      path: "/api/status",
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${secretToken}`,
      },
    });
    expect(postApi.status).toBe(405);
    expect(postApi.headers.allow).toBe("GET, HEAD");
  });

  it("supports fixed port configuration and reports clear error on port conflict or invalid port", async () => {
    let firstPort = 0;
    close = await serveDaemon(stateDir, {
      onListen: ({ port }) => {
        firstPort = port;
      },
    });

    const otherDir = resolve(
      ".test-work",
      `daemon-ui-conflict-${randomUUID()}`,
    );
    await mkdir(otherDir, { recursive: true });
    try {
      await expect(serveDaemon(otherDir, { port: firstPort })).rejects.toThrow(
        `Daemon UI port ${firstPort} on 127.0.0.1 is already in use`,
      );
      await expect(serveDaemon(otherDir, { port: 70000 })).rejects.toThrow(
        "Daemon UI port must be an integer from 0 to 65535.",
      );
    } finally {
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  it("validates daemon.uiPort config and IPAB_DAEMON_UI_PORT environment variable", () => {
    expect(parseValue("daemon.uiPort", "default", true)).toBe(0);
    expect(parseValue("daemon.uiPort", "0", true)).toBe(0);
    expect(parseValue("daemon.uiPort", "17777", true)).toBe(17777);
    expect(parseValue("daemon.uiPort", "65535", true)).toBe(65535);
    for (const invalid of ["-1", "65536", "abc", "1.5"])
      expect(() => parseValue("daemon.uiPort", invalid, true)).toThrow(
        "daemon.uiPort",
      );
    expect(
      effectiveConfig(
        { "daemon.uiPort": 18080 },
        { json: false },
        { IPAB_DAEMON_UI_PORT: "19090" },
      ).find((item) => item.key === "daemon.uiPort"),
    ).toEqual({ key: "daemon.uiPort", value: 19090, source: "env" });
  });

  it("rejects removed ipab daemon ui with exit 2 and rejects non-loopback browser URLs", async () => {
    expect(() => {
      openLoopbackUrl("https://evil.example/");
    }).toThrow("non-loopback");

    const out: string[] = [];
    const err: string[] = [];
    const io = {
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
      tty: false,
      confirm: () => Promise.resolve(false),
    };

    const removedCode = await runCli(
      ["--state-dir", stateDir, "daemon", "ui"],
      io,
      {},
    );
    expect(removedCode).toBe(2);
    expect(mocks.spawn).not.toHaveBeenCalled();

    mocks.spawn.mockReturnValue({
      unref: vi.fn(),
    } as unknown as ChildProcess.ChildProcess);
    openLoopbackUrl("http://127.0.0.1:18080/");
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({
      detached: true,
      shell: false,
    });
  });

  it("includes registered Hub Swarms and health snapshots in status model without Pivot fields or UTF-8 BOM (ARCH-058)", async () => {
    const rawUiSource = await readFile(resolve("src/daemon-ui.ts"), "utf8");
    expect(rawUiSource.charCodeAt(0)).not.toBe(0xfeff);

    await mkdir(stateDir, { recursive: true, mode: 0o700 });
    await saveHubSwarm(stateDir, {
      alias: "team",
      url: "https://hub.example.test",
      owner: "ed25519:owner-abc",
      swarmId: "swarm-team-1",
      knownAuthorityEpoch: 3,
      lastSeq: 41,
      lastHeadCid: "bafyhead41",
    });
    recordHubHealthObservation(stateDir, {
      key: "https://hub.example.test\ned25519:owner-abc",
      url: "https://hub.example.test",
      owner: "ed25519:owner-abc",
      swarmId: "swarm-team-1",
      observedAt: "2026-12-17T00:00:00.000Z",
      reachability: "ok",
      trust: "ok",
      read: "ok",
      write: "ok",
      lastSeq: 42,
      lastHeadCid: "bafyhead42",
      lastSuccessAt: "2026-12-17T00:00:00.000Z",
      lastFailureAt: null,
      errorCode: null,
      errorMessage: null,
    });

    const statuses = buildHubSwarmStatuses(stateDir);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({
      transport: "hub",
      alias: "team",
      url: "https://hub.example.test",
      owner: "ed25519:owner-abc",
      swarmId: "swarm-team-1",
      knownAuthorityEpoch: 3,
      lastSeq: 42,
      lastHeadCid: "bafyhead42",
      running: true,
      health: {
        reachability: "ok",
        trust: "ok",
        read: "ok",
        write: "ok",
      },
    });
    expect(
      "pivots" in (statuses[0] as unknown as Record<string, unknown>),
    ).toBe(false);
    expect(
      "receiptRpc" in (statuses[0] as unknown as Record<string, unknown>),
    ).toBe(false);
  });

  it("propagates X-Request-Id from CLI DaemonClient through Daemon API and records MCP tool telemetry (ARCH-058)", async () => {
    const traceBase = await mkdtemp(
      join(await realpath(tmpdir()), "ipab-ui-trace-"),
    );
    const traceStateDir = join(traceBase, "state");
    const telemetry = new DaemonTelemetry({ slowSqlMs: 0, slowOpMs: 5000 });
    const service = await DaemonService.create({
      stateDir: traceStateDir,
      env: {},
      telemetry,
    });
    const mcpServer = new DaemonMcpServer({
      backend: service.createMcpBackend(),
      telemetry,
    });
    try {
      let port = 0;
      close = await serveDaemon(traceStateDir, {
        apiHandler: createDaemonApiHandler(service),
        mcpHandler: createDaemonMcpHandler(mcpServer),
        onListen: (info) => {
          port = info.port;
        },
      });
      const saved = (await readPrivate<{ token: string }>(
        join(traceStateDir, "swarm-daemon"),
        "endpoint.json",
      ))!;

      const client = new DaemonClient({
        stateDir: traceStateDir,
        autoStart: false,
        endpoint: {
          pid: process.pid,
          port,
          url: `http://127.0.0.1:${port}/`,
          stateDir: traceStateDir,
          token: saved.token,
        },
      });

      const cliReqId = "req-e2e-cli-arch058";
      await client.request("GET", "/v1/swarms", undefined, {
        requestId: cliReqId,
      });

      // Also invoke an MCP tool over HTTP with an explicit X-Request-Id.
      const initReqId = "req-e2e-mcp-init";
      const initResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${saved.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-request-id": initReqId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "0.0.0" },
          },
        }),
      });
      expect(initResp.status).toBe(200);
      expect(initResp.headers.get("x-request-id")).toBe(initReqId);
      const mcpSessionId = initResp.headers.get("mcp-session-id");
      expect(mcpSessionId).toBeTruthy();

      const toolReqId = "req-e2e-mcp-tool";
      const callResp = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          host: `127.0.0.1:${port}`,
          authorization: `Bearer ${saved.token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": mcpSessionId!,
          "x-request-id": toolReqId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "swarm_list", arguments: {} },
        }),
      });
      expect(callResp.status).toBe(200);
      expect(callResp.headers.get("x-request-id")).toBe(toolReqId);

      const snap = telemetry.snapshot();
      expect(
        snap.recentRequests.some(
          (r) => r.source === "cli" && r.requestId === cliReqId,
        ),
      ).toBe(true);
      expect(
        snap.recentRequests.some(
          (r) =>
            r.source === "mcp" &&
            r.operation === "mcp.tool:swarm_list" &&
            r.requestId === toolReqId,
        ),
      ).toBe(true);
    } finally {
      await close?.();
      close = undefined;
      await mcpServer.close();
      await service.close();
      await rm(traceBase, { recursive: true, force: true });
    }
  });
});

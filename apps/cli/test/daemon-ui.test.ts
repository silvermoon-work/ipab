import { request as httpRequest } from "node:http";
import { mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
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
  renderDaemonUiHtml,
  type DaemonStatusSnapshot,
} from "../src/daemon-ui.js";
import { runCli } from "../src/cli.js";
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
  return { ...identity, secureNew: identity.protectedPath };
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
    expect(renderDaemonUiHtml()).toContain("/api/status");
  });

  it("serves read-only HTML and JSON on 127.0.0.1 with strict Host/Origin validation and no CORS", async () => {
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
          url: "https://example.test/v1/0123456789abcdef/fedcba9876543210",
          alias: "team",
          name: "Team Swarm",
          scopeId: "0123456789abcdef",
          epoch: 2,
          account: "acc",
          peerId: "12D3KooWTestPeerId12345678901234567890123456",
          role: "pivot",
          running: true,
          receiptRpc: {
            active: true,
            protocol: "/x/ipab-pivot/1.0.0",
            epoch: 2,
            headId: "fedcba9876543210",
          },
          updatedAt: new Date(2000).toISOString(),
          verifiedAt: new Date(1900).toISOString(),
          error: secretToken ? `leaked ${secretToken}` : null,
          pivots: [],
          connections: { observedAt: null, error: null, peers: [] },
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

    const html = await rawRequest({
      port,
      path: "/",
      headers: { host: `127.0.0.1:${port}` },
    });
    expect(html.status).toBe(200);
    expect(html.headers["content-type"]).toContain("text/html");
    expect(html.headers["cache-control"]).toBe("no-store");
    expect(html.headers["x-frame-options"]).toBe("DENY");
    expect(html.headers["x-content-type-options"]).toBe("nosniff");
    expect(html.headers["content-security-policy"]).toContain(
      "default-src 'none'",
    );
    expect(html.headers["access-control-allow-origin"]).toBeUndefined();
    expect(html.body).toContain("IPAB Daemon");
    expect(html.body).toContain("Overview & Observability");
    expect(html.body).toContain("Active Tasks");
    expect(html.body).toContain("Recent Requests");
    expect(html.body).toContain("Slow Events (SQL / Coordination / Errors)");
    expect(html.body).toContain("SQL Fingerprint Stats (Top)");
    expect(html.body).toContain("Slow / Errors only");
    expect(html.body).toContain(
      'renderSyncPill("Type Skills", s.sync.typeSkills)',
    );
    expect(emptySyncState().typeSkills).toEqual({
      status: "skipped",
      count: 0,
      error: null,
    });

    const headHtml = await rawRequest({
      port,
      method: "HEAD",
      path: "/",
      headers: { host: `localhost:${port}` },
    });
    expect(headHtml.status).toBe(200);
    expect(headHtml.body).toBe("");

    const api = await rawRequest({
      port,
      path: "/api/status",
      headers: {
        host: `localhost:${port}`,
        origin: `http://localhost:${port}`,
      },
    });
    expect(api.status).toBe(200);
    expect(api.headers["content-type"]).toContain("application/json");
    expect(api.headers["access-control-allow-origin"]).toBeUndefined();
    expect(api.body).not.toContain(secretToken);
    const parsed = JSON.parse(api.body) as DaemonStatusSnapshot;
    expect(parsed.v).toBe(1);
    expect(parsed.swarms[0]?.role).toBe("pivot");
    expect(parsed.swarms[0]?.receiptRpc.active).toBe(true);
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
      headers: { host: `127.0.0.1:${port}` },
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

  it("supports ipab daemon ui [--open] via on-demand daemon and rejects non-loopback browser URLs", async () => {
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

    const autoStartCode = await runCli(
      ["--state-dir", stateDir, "daemon", "ui"],
      io,
      {},
    );
    expect(autoStartCode, err.join("\n")).toBe(0);
    expect(out[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(mocks.spawn).not.toHaveBeenCalled();

    let port = 0;
    close = await serveDaemon(stateDir, {
      onListen: (info) => {
        port = info.port;
      },
    });

    out.length = 0;
    err.length = 0;
    const okCode = await runCli(
      ["--state-dir", stateDir, "daemon", "ui"],
      io,
      {},
    );
    expect(okCode).toBe(0);
    expect(out).toEqual([`http://127.0.0.1:${port}/`]);

    out.length = 0;
    const jsonCode = await runCli(
      ["--state-dir", stateDir, "--json", "daemon", "ui"],
      io,
      {},
    );
    expect(jsonCode).toBe(0);
    expect(JSON.parse(out[0]!)).toEqual({
      pid: process.pid,
      port,
      url: `http://127.0.0.1:${port}/`,
      stateDir,
      opened: false,
    });

    mocks.spawn.mockReturnValue({
      unref: vi.fn(),
    } as unknown as ChildProcess.ChildProcess);
    out.length = 0;
    const openCode = await runCli(
      ["--state-dir", stateDir, "daemon", "ui", "--open"],
      io,
      {},
    );
    expect(openCode).toBe(0);
    expect(out[0]).toContain(`http://127.0.0.1:${port}/`);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({
      detached: true,
      shell: false,
    });

    err.length = 0;
    const swarmReject = await runCli(
      ["--state-dir", stateDir, "daemon", "ui", "--swarm", "work"],
      io,
      {},
    );
    expect(swarmReject).toBe(2);
    expect(err.join("\n")).toContain("does not accept --swarm");
  });
});

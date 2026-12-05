import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { mkdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { encodeSchema } from "@ipab/bundle";
import { ScopeApiError } from "@ipab/bundle/pointer/scope";
import { IpfsStore } from "@ipab/ipfs-store";
import {
  daemonClientEndpoint,
  daemonEndpoint,
  serveDaemon,
} from "../src/daemon.js";
import {
  createDaemonApiHandler,
  DaemonService,
  KeyedMutex,
} from "../src/daemon-api.js";
import { DaemonClient } from "../src/daemon-client.js";
import { decodeIpcValue, encodeIpcValue } from "../src/daemon-protocol.js";
import { DaemonTelemetry } from "../src/daemon-telemetry.js";
import {
  openCliClient,
  resolveSwarmFromList,
  runPreparedApp,
} from "../src/cli-daemon.js";
import { HostError } from "../src/errors.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import * as swarmModule from "../src/swarm.js";
import * as skillsModule from "../src/skills.js";
import * as templatesModule from "../src/templates.js";
import { cli } from "./helpers.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import {
  app as makeAppBundle,
  content as makeContentBundle,
  schemaCar,
} from "./helpers.js";
import type * as Identity from "../src/identity.js";

vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof Identity>();
  return { ...identity, secureNew: identity.protectedPath };
});

function rawRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  omitHost?: boolean;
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
        setHost: !options.omitHost,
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
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

describe("daemon HTTP loopback API and client", { tags: ["unit"] }, () => {
  let workDir: string;
  let stateDir: string;
  let storeDir: string;
  let service: DaemonService | undefined;
  let store: IpfsStore | undefined;
  let telemetry: DaemonTelemetry | undefined;
  let closeServer: (() => Promise<void>) | undefined;

  async function mountDaemon(
    options: {
      env?: NodeJS.ProcessEnv;
      onShutdown?: () => void;
      fetch?: typeof fetch;
    } = {},
  ) {
    telemetry = new DaemonTelemetry({
      env: options.env ?? {},
      logPath: join(stateDir, "swarm-daemon", "telemetry.log"),
    });
    store = new IpfsStore({
      backend: "local",
      dataDir: storeDir,
      singleProcessCoordination: true,
      onCoordinationEvent: (event) => {
        telemetry!.recordCoordination(event);
      },
      onSqlEvent: (event) => {
        telemetry!.recordSql(event);
      },
    });
    service = await DaemonService.create({
      stateDir,
      env: options.env ?? {},
      store,
      telemetry,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    closeServer = await serveDaemon(stateDir, {
      port: 0,
      env: options.env ?? {},
      apiHandler: createDaemonApiHandler(service),
      ...(options.onShutdown ? { onShutdown: options.onShutdown } : {}),
      hasActiveWork: () => service!.hasActiveRuns(),
      status: () => ({
        v: 1,
        pid: process.pid,
        stateDir,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        uiUrl: "http://127.0.0.1/",
        listen: "loopback",
        syncInterval: 60,
        swarms: [],
        logs: [],
        observability: telemetry!.snapshot(),
      }),
    });
    const endpoint = await daemonClientEndpoint(stateDir);
    if (!endpoint) throw new Error("Expected live daemon client endpoint.");
    const client = new DaemonClient({
      stateDir,
      endpoint,
      autoStart: false,
    });
    return { endpoint, client };
  }

  beforeEach(async () => {
    workDir = resolve(".test-work", `daemon-api-${randomUUID()}`);
    stateDir = join(workDir, "state");
    storeDir = join(workDir, "blocks");
    await mkdir(storeDir, { recursive: true });
  });

  afterEach(async () => {
    await closeServer?.();
    closeServer = undefined;
    await service?.close();
    service = undefined;
    await store?.close();
    store = undefined;
    await telemetry?.flush();
    telemetry = undefined;
    await rm(workDir, { recursive: true, force: true });
  });

  it("enforces Bearer auth, Host/Origin validation, token isolation, and status redaction (TC-API-01)", async () => {
    const { endpoint } = await mountDaemon();

    // endpoint.json permissions on POSIX
    if (process.platform !== "win32") {
      const info = await stat(join(stateDir, "swarm-daemon", "endpoint.json"));
      expect(info.mode & 0o777).toBe(0o600);
    }

    // Public daemonEndpoint NEVER exposes token; internal daemonClientEndpoint does
    const publicInfo = await daemonEndpoint(stateDir);
    expect(publicInfo).not.toBeNull();
    expect("token" in (publicInfo as unknown as Record<string, unknown>)).toBe(
      false,
    );
    expect(endpoint.token).toMatch(/^[a-f0-9]{64}$/);
    expect(endpoint.pid).toBe(process.pid);

    // 1. Missing token -> 403, no CORS headers
    const noAuth = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: { host: `127.0.0.1:${endpoint.port}` },
    });
    expect(noAuth.status).toBe(403);
    expect(noAuth.headers["access-control-allow-origin"]).toBeUndefined();

    // 2. Wrong token -> 403
    const badToken = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${"0".repeat(64)}`,
      },
    });
    expect(badToken.status).toBe(403);

    // 3. Invalid Host -> 403
    const badHost = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: {
        host: "evil.example:80",
        authorization: `Bearer ${endpoint.token}`,
      },
    });
    expect(badHost.status).toBe(403);

    // 4. Invalid Origin -> 403
    const badOrigin = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        origin: "https://evil.example",
        authorization: `Bearer ${endpoint.token}`,
      },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers["access-control-allow-origin"]).toBeUndefined();

    // 5. Valid Bearer + Host -> 200
    const ok = await rawRequest({
      port: endpoint.port,
      path: "/v1/host/config",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${endpoint.token}`,
      },
    });
    expect(ok.status).toBe(200);

    // 6. /api/status never leaks token and records observability for the API request
    const statusRes = await rawRequest({
      port: endpoint.port,
      path: "/api/status",
      headers: { host: `127.0.0.1:${endpoint.port}` },
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.body).not.toContain(endpoint.token);
    const snapshot = JSON.parse(statusRes.body) as {
      observability?: { recentRequests: { operation: string }[] };
    };
    expect(
      snapshot.observability?.recentRequests.some(
        (req) => req.operation === "GET /v1/host/config",
      ),
    ).toBe(true);
  });

  it("handles /v1/host/*, /v1/store/*, NDJSON streaming, and rejects omitted swarm with 400 (TC-API-02)", async () => {
    const { endpoint, client } = await mountDaemon();

    // Host config set / get / delete
    const setItem = await client.host.setConfig("history.limit", 50);
    expect(setItem.value).toBe(50);
    const getItem = await client.host.getConfig("history.limit");
    expect("value" in getItem && getItem.value).toBe(50);
    const resetItem = await client.host.resetConfig("history.limit");
    expect(resetItem.value).toBe(20);

    // Set swarm.default in host config — daemon MUST STILL reject omitted swarm!
    await client.host.setConfig("swarm.default", "local");
    const missingSwarmRes = await rawRequest({
      port: endpoint.port,
      path: "/v1/swarms/fs/ls",
      method: "POST",
      headers: {
        host: `127.0.0.1:${endpoint.port}`,
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ path: "/" }),
    });
    expect(missingSwarmRes.status).toBe(400);
    const missingSwarmErr = JSON.parse(missingSwarmRes.body) as {
      code: string;
      message: string;
    };
    expect(missingSwarmErr.message).toMatch(/swarm/i);

    // Store: create content bundle, inspect, pin, list, get, export, unpin, usage, gc
    const fixtureContent = await makeContentBundle(store!, {
      greeting: "hello-daemon-api",
    });

    const diagnostics: string[] = [];
    const inspected = (await client.store.inspect(
      { ref: fixtureContent.root },
      {
        ndjson: true,
        onDiagnostic: (text) => diagnostics.push(text),
      },
    )) as { kind: string; cid: string };
    expect(inspected.kind).toBe("content-bundle");
    expect(inspected.cid).toBe(fixtureContent.root);

    const pinned = await client.store.addPin({ ref: fixtureContent.root });
    expect(pinned.cid).toBe(fixtureContent.root);
    expect(pinned.status).toBe("ready");

    const pins = await client.store.listPins();
    expect(pins.pins.some((p) => p.cid === fixtureContent.root)).toBe(true);

    const singlePin = await client.store.getPin(fixtureContent.root);
    expect("cid" in singlePin && singlePin.cid).toBe(fixtureContent.root);

    const exportDir = join(workDir, "exported");
    const exported = await client.store.export({
      ref: fixtureContent.root,
      destination: exportDir,
    });
    expect(exported.cid).toBe(fixtureContent.root);

    const unpinned = await client.store.removePin(fixtureContent.root);
    expect(unpinned.retentionClaimsReleased).toBe(true);

    const usage = await client.store.usage();
    expect(typeof usage.cachedBytes).toBe("number");
    expect(typeof usage.pinnedBytes).toBe("number");

    const gc = await client.store.gc();
    expect(typeof gc.removedBlocks).toBe("number");
  });

  it("supports /v1/swarms/fs/* with CAS conflict rejection and zero network on local Swarm (TC-API-03)", async () => {
    const fetchSpy = vi.fn<typeof fetch>(() => {
      throw new Error("Unexpected network fetch during local Swarm operation!");
    });
    const { client } = await mountDaemon({ fetch: fetchSpy });

    const bundleA = await makeContentBundle(store!, { v: 1 });
    const bundleB = await makeContentBundle(store!, { v: 2 });

    // Set path on local Swarm
    const setRes = await client.swarms.fsSet({
      swarm: "local",
      path: "/docs/note",
      cid: bundleA.root,
    });
    expect(setRes.cid).toBe(bundleA.root);
    expect(setRes.changed).toBe(true);

    // Stat & Ls
    const statRes = await client.swarms.fsStat({
      swarm: "local",
      path: "/docs/note",
    });
    expect(statRes.cid).toBe(bundleA.root);

    const lsRes = await client.swarms.fsLs({
      swarm: "local",
      path: "/docs",
    });
    expect(lsRes.entries.some((e) => e.name === "note")).toBe(true);

    // Meta on local Swarm
    const metaRes = (await client.swarms.meta("local")) as {
      swarm: string;
      stateCid: string;
    };
    expect(metaRes.stateCid).toBeTruthy();

    // Stale CAS expect on fs/set MUST fail atomically without corrupting HEAD
    await expect(
      client.swarms.fsSet({
        swarm: "local",
        path: "/docs/note",
        cid: bundleB.root,
        expect: bundleB.root,
      }),
    ).rejects.toThrow(HostError);

    // Verify HEAD still points to bundleA
    const statAfterConflict = await client.swarms.fsStat({
      swarm: "local",
      path: "/docs/note",
    });
    expect(statAfterConflict.cid).toBe(bundleA.root);

    // Stale CAS expect on fs/rm MUST also fail atomically
    await expect(
      client.swarms.fsRm({
        swarm: "local",
        path: "/docs/note",
        expect: bundleB.root,
      }),
    ).rejects.toThrow(HostError);

    // Correct CAS expect on fs/rm succeeds
    const rmRes = await client.swarms.fsRm({
      swarm: "local",
      path: "/docs/note",
      expect: bundleA.root,
    });
    expect(rmRes.removedCid).toBe(bundleA.root);
    expect(rmRes.changed).toBe(true);

    // Zero network calls throughout
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("manages /v1/runs/* prepare, IPC, finish, cancel, and history CRUD (TC-API-04)", async () => {
    const { client } = await mountDaemon();

    const fixtureContent = await makeContentBundle(store!, { value: 42 });
    const encodedSchema = await encodeSchema(fixtureContent.definition);
    const supportedCar = schemaCar([encodedSchema.cid], [encodedSchema]);
    const appCid = await makeAppBundle(
      store!,
      "module.exports = async () => {};",
      supportedCar,
    );

    // 1. Prepare + IPC (identity, readBlock, write/chunk/end) + Finish(0)
    const prepared = await client.runs.prepare({
      origin: "exec",
      appCid,
      argv: [fixtureContent.root],
      history: true,
      retain: true,
    });
    expect(prepared.runId).toBeTruthy();
    expect(prepared.appCid).toBe(appCid);
    expect((await stat(prepared.entryPath)).isFile()).toBe(true);

    const identity = await client.runs.ipc(prepared.runId, "identity");
    expect(identity).toBe(appCid);

    const block = (await client.runs.ipc(prepared.runId, "readBlock", {
      cid: fixtureContent.root,
      maxBytes: 65536,
    })) as Uint8Array;
    expect(block).toBeInstanceOf(Uint8Array);
    expect(block.byteLength).toBeGreaterThan(0);

    const writeId = (await client.runs.ipc(prepared.runId, "write", {
      path: "out.txt",
    })) as number;
    await client.runs.ipc(prepared.runId, "chunk", {
      id: writeId,
      bytes: new TextEncoder().encode("hello output"),
    });
    const fileCid = (await client.runs.ipc(
      prepared.runId,
      "end",
      writeId,
    )) as string;
    expect(typeof fileCid).toBe("string");

    const finished = await client.runs.finish(prepared.runId, { code: 0 });
    expect(finished.exitCode).toBe(0);
    expect(finished.record.status).toBe("succeeded");
    expect(finished.record.outputCid).toBeTruthy();
    await expect(stat(prepared.entryPath)).rejects.toThrow();

    // 2. Non-zero exit code preserved
    const preparedFail = await client.runs.prepare({
      origin: "exec",
      appCid,
      argv: [],
      history: true,
      retain: false,
    });
    const failed = await client.runs.finish(preparedFail.runId, { code: 7 });
    expect(failed.exitCode).toBe(7);
    expect(failed.record.status).toBe("failed");
    expect(failed.record.appExitCode).toBe(7);

    // 3. Cancel cleans up runtime/<id> and records cancelled
    const preparedCancel = await client.runs.prepare({
      origin: "exec",
      appCid,
      argv: [],
      history: true,
      retain: false,
    });
    const cancelled = await client.runs.cancel(preparedCancel.runId, {
      exitCode: 130,
      reason: "User aborted.",
    });
    expect(cancelled.exitCode).toBe(130);
    expect(cancelled.record.status).toBe("cancelled");
    await expect(stat(preparedCancel.entryPath)).rejects.toThrow();

    // 4. History list / show / remove
    const listed = await client.runs.list({ limit: 10 });
    expect(listed.items.length).toBe(3);

    const shown = await client.runs.show(prepared.runId);
    expect(shown.id).toBe(prepared.runId);
    expect(shown.outputCid).toBe(finished.record.outputCid);

    const removed = await client.runs.remove({ ids: [prepared.runId] });
    expect(removed.removed).toEqual([prepared.runId]);
    expect(removed.retentionClaimsReleased).toBe(true);

    const listedAfter = await client.runs.list({ limit: 10 });
    expect(listedAfter.items.length).toBe(2);
  });

  it("supports authenticated POST /v1/daemon/shutdown and IPAB_DAEMON_IDLE_TIMEOUT_MS", async () => {
    let shutdownCalls = 0;
    const { endpoint, client } = await mountDaemon({
      onShutdown: () => {
        shutdownCalls++;
      },
    });

    // Unauthenticated shutdown is rejected with 403
    const unauthShutdown = await rawRequest({
      port: endpoint.port,
      path: "/v1/daemon/shutdown",
      method: "POST",
      headers: { host: `127.0.0.1:${endpoint.port}` },
    });
    expect(unauthShutdown.status).toBe(403);
    expect(shutdownCalls).toBe(0);

    // Authenticated shutdown succeeds and invokes onShutdown
    const res = await client.daemon.shutdown();
    expect(res).toEqual({ ok: true });
    expect(shutdownCalls).toBe(1);

    // Closing removes endpoint.json
    await closeServer!();
    closeServer = undefined;
    expect(await daemonEndpoint(stateDir)).toBeNull();
  });

  it("triggers onShutdown after IPAB_DAEMON_IDLE_TIMEOUT_MS when idle", async () => {
    let resolveIdle!: () => void;
    const idleTriggered = new Promise<void>((resolveFn) => {
      resolveIdle = resolveFn;
    });
    await mountDaemon({
      env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "120" },
      onShutdown: () => {
        resolveIdle();
      },
    });

    await expect(
      Promise.race([
        idleTriggered.then(() => "idle"),
        new Promise<string>((r) => {
          setTimeout(() => {
            r("timeout");
          }, 1500);
        }),
      ]),
    ).resolves.toBe("idle");
  });

  it("throws DAEMON_VERSION_MISMATCH when an older daemon /health response omits api: v1", async () => {
    const token = "a".repeat(64);
    const resolvedDir = resolve(stateDir);
    const legacyServer = createServer((req, res) => {
      if (
        req.method === "GET" &&
        req.url === "/health" &&
        req.headers.authorization === `Bearer ${token}`
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ pid: process.pid, stateDir: resolvedDir }));
        return;
      }
      res.writeHead(403).end();
    });
    await new Promise<void>((accept) => {
      legacyServer.listen(0, "127.0.0.1", () => {
        accept();
      });
    });
    const addr = legacyServer.address();
    if (!addr || typeof addr === "string")
      throw new Error("Expected numeric port.");
    try {
      await mkdir(resolvedDir, { recursive: true, mode: 0o700 });
      const dir = await privateDirectory(resolvedDir, "swarm-daemon");
      await writePrivate(dir, "endpoint.json", {
        pid: process.pid,
        port: addr.port,
        token,
      });

      let mismatchError: unknown;
      try {
        await daemonClientEndpoint(stateDir);
      } catch (cause) {
        mismatchError = cause;
      }
      expect(mismatchError).toBeInstanceOf(HostError);
      expect(mismatchError).toMatchObject({
        code: "DAEMON_VERSION_MISMATCH",
        phase: "daemon",
        exitCode: 1,
      });
      expect((mismatchError as HostError).message).toContain(
        `pid ${process.pid}`,
      );
      await expect(daemonEndpoint(stateDir)).rejects.toMatchObject({
        name: "HostError",
        code: "DAEMON_VERSION_MISMATCH",
      });
    } finally {
      await new Promise<void>((accept) => {
        legacyServer.close(() => {
          accept();
        });
      });
    }
  });

  it("handles DaemonClient custom fetch, NDJSON streaming, protocol errors, and aborts", async () => {
    const endpoint = {
      pid: process.pid,
      port: 43210,
      url: "http://127.0.0.1:43210/",
      stateDir: resolve(stateDir),
      token: "b".repeat(64),
    };

    // Custom fetch JSON success, error payloads, non-JSON responses, and NDJSON frames
    const diagnostics: [string, boolean | undefined][] = [];
    let nextResponse!: () => Response;
    const customClient = new DaemonClient({
      stateDir,
      endpoint,
      autoStart: false,
      onDiagnostic: (text, progress) => {
        diagnostics.push([text, progress]);
      },
      fetch: () => Promise.resolve(nextResponse()),
    });

    // 1. JSON success
    nextResponse = () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    await expect(
      customClient.request(
        "POST",
        "/v1/test",
        { a: 1 },
        {
          signal: new AbortController().signal,
        },
      ),
    ).resolves.toEqual({ ok: true });

    // 2. JSON error payload with missing optional fields + non-object error payload
    nextResponse = () =>
      new Response(JSON.stringify({ message: "partial error" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        message: "partial error",
        code: "DAEMON_ERROR",
        exitCode: 1,
        phase: "daemon",
      },
    );

    nextResponse = () =>
      new Response(JSON.stringify("plain string"), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        message: "Daemon request failed with HTTP 502.",
        code: "DAEMON_ERROR",
      },
    );

    // 3. Non-JSON error with text, empty error body, and invalid JSON 200
    nextResponse = () => new Response("gateway text error", { status: 503 });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        message: "gateway text error",
        code: "DAEMON_ERROR",
      },
    );
    nextResponse = () => new Response("", { status: 500 });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        message: "Daemon request failed with HTTP 500.",
      },
    );
    nextResponse = () => new Response("not-json", { status: 200 });
    await expect(customClient.request("GET", "/v1/test")).rejects.toMatchObject(
      {
        code: "DAEMON_PROTOCOL_ERROR",
      },
    );

    // 4. NDJSON with diagnostics (including progress), blank lines, and trailing result without newline
    nextResponse = () =>
      new Response(
        `${JSON.stringify({ type: "diagnostic", text: "step 1", progress: true })}\n\n${JSON.stringify({ type: "result", data: { value: 42 } })}`,
        {
          status: 200,
          headers: { "content-type": "application/x-ndjson; charset=utf-8" },
        },
      );
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).resolves.toEqual({ value: 42 });
    expect(diagnostics).toEqual([["step 1", true]]);

    // 5. NDJSON error frame, invalid JSON frame, missing result, null body
    nextResponse = () =>
      new Response(
        `${JSON.stringify({ type: "error", code: "BAD", message: "boom", exitCode: 2, phase: "store" })}\n`,
        {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        },
      );
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).rejects.toMatchObject({ code: "BAD", message: "boom", exitCode: 2 });

    nextResponse = () =>
      new Response("{broken\n", {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

    nextResponse = () =>
      new Response(
        `${JSON.stringify({ type: "diagnostic", text: "only diag" })}\n`,
        {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        },
      );
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

    nextResponse = () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/x-ndjson" }),
        body: null,
      }) as unknown as Response;
    await expect(
      customClient.request("POST", "/v1/test", {}, { ndjson: true }),
    ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

    // 6. Loopback HTTP NDJSON edge cases and pre-aborted / in-flight abort signals
    let mode: "bad-json" | "no-result" | "trailing" | "hang" = "bad-json";
    const mockServer = createServer((_req, res) => {
      if (mode === "hang") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        return;
      }
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      if (mode === "bad-json") {
        res.end("{invalid\n");
      } else if (mode === "no-result") {
        res.end(`\n${JSON.stringify({ type: "diagnostic", text: "hi" })}\n`);
      } else {
        res.end(`${JSON.stringify({ type: "result", data: { done: true } })}`);
      }
    });
    await new Promise<void>((accept) => {
      mockServer.listen(0, "127.0.0.1", () => {
        accept();
      });
    });
    const mockAddr = mockServer.address();
    if (!mockAddr || typeof mockAddr === "string")
      throw new Error("Expected numeric port.");
    try {
      const loopbackClient = new DaemonClient({
        stateDir,
        endpoint: { ...endpoint, port: mockAddr.port },
        autoStart: false,
      });

      mode = "bad-json";
      await expect(
        loopbackClient.request("POST", "/v1/x", {}, { ndjson: true }),
      ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

      mode = "no-result";
      await expect(
        loopbackClient.request("POST", "/v1/x", {}, { ndjson: true }),
      ).rejects.toMatchObject({ code: "DAEMON_PROTOCOL_ERROR" });

      mode = "trailing";
      await expect(
        loopbackClient.request("POST", "/v1/x", {}, { ndjson: true }),
      ).resolves.toEqual({ done: true });

      // Pre-aborted with Error and non-Error reason
      const preError = new AbortController();
      preError.abort(new Error("already aborted"));
      await expect(
        loopbackClient.request("GET", "/v1/x", undefined, {
          signal: preError.signal,
        }),
      ).rejects.toThrow("already aborted");

      const preString = new AbortController();
      preString.abort("raw-reason");
      await expect(
        loopbackClient.request("GET", "/v1/x", undefined, {
          signal: preString.signal,
        }),
      ).rejects.toMatchObject({ code: "CANCELLED" });

      // In-flight abort with non-Error reason
      mode = "hang";
      const inFlight = new AbortController();
      const pending = loopbackClient.request("GET", "/v1/x", undefined, {
        signal: inFlight.signal,
      });
      setTimeout(() => {
        inFlight.abort("cancelled-string");
      }, 25);
      await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });

      // Unavailable daemon with autoStart: false
      const offlineClient = new DaemonClient({
        stateDir: join(workDir, "missing-daemon"),
        autoStart: false,
      });
      await expect(offlineClient.resolveEndpoint()).rejects.toMatchObject({
        code: "DAEMON_UNAVAILABLE",
      });
    } finally {
      mockServer.closeAllConnections();
      await new Promise<void>((accept) => {
        mockServer.close(() => {
          accept();
        });
      });
    }
  });

  it("enforces serveDaemon HTTP edge cases, redacts handler errors, and defers idle shutdown during active work", async () => {
    const dirA = join(workDir, "srv-a");
    let busy = true;
    let shutdownFired = 0;
    const closeA = await serveDaemon(dirA, {
      port: 0,
      env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "40" },
      hasActiveWork: () => busy,
      onShutdown: () => {
        shutdownFired++;
      },
      apiHandler: (req) => {
        if (req.url === "/v1/explode") {
          throw new Error(`secret leak ${epA!.token}`);
        }
        return false;
      },
    });
    const epA = await daemonClientEndpoint(dirA);
    expect(epA).not.toBeNull();
    try {
      // Wrong-length Bearer token -> 403
      const shortToken = await rawRequest({
        port: epA!.port,
        path: "/v1/host/config",
        headers: {
          host: `127.0.0.1:${epA!.port}`,
          authorization: "Bearer short",
        },
      });
      expect(shortToken.status).toBe(403);

      // Missing Host header -> rejected by HTTP/1.1 server (400)
      const noHost = await rawRequest({
        port: epA!.port,
        path: "/v1/host/config",
        omitHost: true,
        headers: {
          authorization: `Bearer ${epA!.token}`,
        },
      });
      expect(noHost.status).toBe(400);

      // GET /v1/daemon/shutdown -> 405
      const wrongMethod = await rawRequest({
        port: epA!.port,
        path: "/v1/daemon/shutdown",
        method: "GET",
        headers: {
          host: `127.0.0.1:${epA!.port}`,
          authorization: `Bearer ${epA!.token}`,
        },
      });
      expect(wrongMethod.status).toBe(405);

      // Unknown /v1 route -> 404
      const notFound = await rawRequest({
        port: epA!.port,
        path: "/v1/does-not-exist",
        headers: {
          host: `127.0.0.1:${epA!.port}`,
          authorization: `Bearer ${epA!.token}`,
        },
      });
      expect(notFound.status).toBe(404);

      // Handler exception -> 500 with token redacted
      const exploded = await rawRequest({
        port: epA!.port,
        path: "/v1/explode",
        headers: {
          host: `127.0.0.1:${epA!.port}`,
          authorization: `Bearer ${epA!.token}`,
        },
      });
      expect(exploded.status).toBe(500);
      expect(exploded.body).toContain("[redacted]");
      expect(exploded.body).not.toContain(epA!.token);

      // Busy work defers idle shutdown until work completes
      await new Promise((r) => setTimeout(r, 70));
      expect(shutdownFired).toBe(0);
      busy = false;
      await new Promise((r) => setTimeout(r, 120));
      expect(shutdownFired).toBe(1);

      // Fixed-port EADDRINUSE error
      await expect(
        serveDaemon(join(workDir, "srv-conflict"), {
          port: epA!.port,
          env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "invalid" },
        }),
      ).rejects.toThrow("already in use");
    } finally {
      await closeA();
    }

    // No apiHandler mounted -> 404 on /v1/*
    const dirB = join(workDir, "srv-b");
    const closeB = await serveDaemon(dirB, { port: 0, env: {} });
    const epB = await daemonClientEndpoint(dirB);
    try {
      const noHandler = await rawRequest({
        port: epB!.port,
        path: "/v1/host/config",
        headers: {
          host: `127.0.0.1:${epB!.port}`,
          authorization: `Bearer ${epB!.token}`,
        },
      });
      expect(noHandler.status).toBe(404);
    } finally {
      await closeB();
    }

    // Non-object JSON from /health -> daemonClientEndpoint returns null
    const dirC = join(workDir, "srv-c");
    const tokenC = "c".repeat(64);
    let healthBody = "[]";
    const healthSrv = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(healthBody);
    });
    await new Promise<void>((accept) => {
      healthSrv.listen(0, "127.0.0.1", () => {
        accept();
      });
    });
    const hAddr = healthSrv.address();
    if (!hAddr || typeof hAddr === "string")
      throw new Error("Expected numeric port.");
    try {
      await mkdir(resolve(dirC), { recursive: true, mode: 0o700 });
      const priv = await privateDirectory(resolve(dirC), "swarm-daemon");
      await writePrivate(priv, "endpoint.json", {
        pid: process.pid,
        port: hAddr.port,
        token: tokenC,
      });
      for (const payload of ["[]", "null", "not-json"]) {
        healthBody = payload;
        expect(await daemonClientEndpoint(dirC)).toBeNull();
      }
    } finally {
      await new Promise<void>((accept) => {
        healthSrv.close(() => {
          accept();
        });
      });
    }
  });

  it("validates DaemonService request payloads, error mapping, pins, store snapshot, and governance errors", async () => {
    const { endpoint, client } = await mountDaemon();
    const authHeaders = {
      host: `127.0.0.1:${endpoint.port}`,
      authorization: `Bearer ${endpoint.token}`,
      "content-type": "application/json",
    };

    // IPC encode/decode round-trip with nested arrays & Uint8Array
    const encoded = encodeIpcValue([
      new Uint8Array([1, 2, 3]),
      { nested: new Uint8Array([4, 5]), plain: "ok" },
    ]);
    const decoded = decodeIpcValue(encoded) as [
      Uint8Array,
      { nested: Uint8Array; plain: string },
    ];
    expect([...decoded[0]]).toEqual([1, 2, 3]);
    expect([...decoded[1].nested]).toEqual([4, 5]);
    expect(decoded[1].plain).toBe("ok");

    // KeyedMutex concurrency serializes same-key work
    const mutex = new KeyedMutex();
    const order: number[] = [];
    await Promise.all([
      mutex.run("k", async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push(1);
      }),
      mutex.run("k", () => {
        order.push(2);
        return Promise.resolve();
      }),
    ]);
    expect(order).toEqual([1, 2]);

    // Invalid JSON body & empty POST body & invalid percent encoding
    const badJson = await rawRequest({
      port: endpoint.port,
      path: "/v1/store/gc",
      method: "POST",
      headers: authHeaders,
      body: "{bad",
    });
    expect(badJson.status).toBe(400);

    const emptyPost = await rawRequest({
      port: endpoint.port,
      path: "/v1/store/gc",
      method: "POST",
      headers: authHeaders,
    });
    expect(emptyPost.status).toBe(200);

    const badEncoding = await rawRequest({
      port: endpoint.port,
      path: "/v1/store/pins/%E0%A4%A",
      headers: authHeaders,
    });
    expect(badEncoding.status).toBe(400);

    // Config: state-dir lookup, invalid value type, store.rpc reset
    const stateDirItem = await client.request<{
      key: string;
      value: string;
      source: string;
    }>("GET", "/v1/host/config?key=state-dir");
    expect(stateDirItem.key).toBe("state-dir");

    await expect(
      client.request("PUT", "/v1/host/config/history.limit", { value: {} }),
    ).rejects.toMatchObject({ exitCode: 2 });

    const legacyReset = await client.host.resetConfig("store.rpc");
    expect(legacyReset).toMatchObject({ key: "store.rpc", legacyReset: true });

    // Swarm set without expectedTarget & with invalid expectedTarget type
    const swarmUrl =
      "https://pointer.example/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
    await expect(
      client.swarms.set({ alias: "alpha", url: swarmUrl }),
    ).resolves.toMatchObject({ alias: "alpha", configUrl: swarmUrl });
    await expect(
      client.request("POST", "/v1/swarms/set", {
        alias: "alpha",
        url: swarmUrl,
        expectedTarget: 123,
      }),
    ).rejects.toMatchObject({ exitCode: 2 });

    // Field validation helpers (non-string, non-boolean, non-number, non-array)
    await expect(
      client.request("POST", "/v1/store/inspect", { ref: "" }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.request("POST", "/v1/store/inspect", { ref: "abc", swarm: 42 }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.request("POST", "/v1/swarms/fs/ls", {
        swarm: LOCAL_SWARM_URL,
        recursive: "yes",
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.request("POST", "/v1/runs/list", { limit: "ten" }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.request("POST", "/v1/swarms/search", {
        swarms: [123],
        q: "hi",
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.request("POST", "/v1/swarms/search", { q: "hi" }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.request("POST", "/v1/swarms/search", {
        swarm: LOCAL_SWARM_URL,
        q: "hi",
        limit: {},
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.request("POST", "/v1/swarms/search", {
        swarm: LOCAL_SWARM_URL,
        q: "hi",
        offset: {},
      }),
    ).rejects.toMatchObject({ exitCode: 2 });

    // Pins: missing pin 404 (details=false and details=true), add + get + remove pin
    const sample = await makeContentBundle(store!);
    await expect(client.store.getPin("nonexistent")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      client.store.getPin(sample.root, { details: true }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await client.store.addPin({ ref: sample.root });
    await expect(client.store.getPin(sample.root)).resolves.toMatchObject({
      reference: sample.root,
      cid: sample.root,
    });
    await expect(
      client.store.getPin(sample.root, { details: true }),
    ).resolves.toMatchObject({
      pin: { reference: sample.root },
    });
    await client.store.removePin(sample.root);

    // Store inspect / import / export / pin validation branches
    await expect(
      client.store.inspect({ ref: "ipab:///notes/a" }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.store.export({ ref: "ipab:///notes/a" }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.store.addPin({ ref: "ipab:///notes/a" }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.store.import({
        mode: "snapshot",
        path: sample.root,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Valid snapshot import of a small local bundle dir
    const snapDir = join(workDir, "snap-bundle");
    await mkdir(snapDir, { recursive: true });
    await writeFile(
      join(snapDir, ".bundle.yaml"),
      JSON.stringify({
        title: "Snap",
        entry: "data.json",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(snapDir, ".bundle-type.yaml"),
      JSON.stringify({ contentType: "application/json" }),
    );
    await writeFile(join(snapDir, "data.json"), JSON.stringify({ ok: true }));
    const snapped = (await client.store.import({
      mode: "snapshot",
      path: snapDir,
    })) as { cid: string };
    expect(snapped.cid).toMatch(/^bafy/);

    // Render-template selector without swarm -> error
    await expect(
      client.store.export({
        mode: "render-template",
        template: "node",
        name: "my-app",
        destination: join(workDir, "rendered"),
      }),
    ).rejects.toThrow("require a selected Swarm");

    // Swarm fs/set validator & mutually exclusive expect/replace errors
    await expect(
      client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "/a",
        cid: sample.root,
        expect: sample.root,
        replace: true,
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.request("POST", "/v1/swarms/fs/set", {
        swarm: LOCAL_SWARM_URL,
        path: "/a",
        cid: sample.root,
        validator: "invalid",
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "/a",
        cid: sample.root,
        validator: "app",
      }),
    ).rejects.toMatchObject({ code: "INVALID_APP_BUNDLE" });
    await expect(
      client.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "/valid-bundle",
        cid: sample.root,
        validator: "bundle",
        wrapArtifact: true,
      }),
    ).resolves.toMatchObject({ path: "valid-bundle" });

    // Governance validation errors + ScopeApiError / AbortError mapping
    await expect(
      client.request("POST", "/v1/swarms/governance/unknown", {}),
    ).rejects.toMatchObject({ code: "UNKNOWN_ACTION" });
    await expect(
      client.swarms.governance("request", {
        swarm: swarmUrl,
        role: "admin",
      }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(client.swarms.governance("approve", {})).rejects.toMatchObject(
      { exitCode: 2 },
    );

    const metaSpy = vi.spyOn(swarmModule, "swarmHeader");
    metaSpy.mockRejectedValueOnce(
      new ScopeApiError(412, "precondition_failed", "precondition", {}),
    );
    const casRes = await rawRequest({
      port: endpoint.port,
      path: `/v1/swarms/${encodeURIComponent(LOCAL_SWARM_URL)}/meta?refresh=true`,
      headers: authHeaders,
    });
    expect(casRes.status).toBe(409);
    expect(JSON.parse(casRes.body)).toMatchObject({ code: "CAS_CONFLICT" });

    metaSpy.mockRejectedValueOnce(
      new ScopeApiError(400, "bad_request", "bad req", {}),
    );
    const scopeBad = await rawRequest({
      port: endpoint.port,
      path: `/v1/swarms/${encodeURIComponent(LOCAL_SWARM_URL)}/meta`,
      headers: authHeaders,
    });
    expect(scopeBad.status).toBe(400);

    metaSpy.mockRejectedValueOnce(
      new ScopeApiError(200, "unexpected", "unexpected status", {}),
    );
    const scopeUnexpected = await rawRequest({
      port: endpoint.port,
      path: `/v1/swarms/${encodeURIComponent(LOCAL_SWARM_URL)}/meta`,
      headers: authHeaders,
    });
    expect(scopeUnexpected.status).toBe(500);

    const abortErr = new Error("aborted");
    abortErr.name = "AbortError";
    metaSpy.mockRejectedValueOnce(abortErr);
    const aborted = await rawRequest({
      port: endpoint.port,
      path: `/v1/swarms/${encodeURIComponent(LOCAL_SWARM_URL)}/meta`,
      headers: authHeaders,
    });
    expect(aborted.status).toBe(499);
    metaSpy.mockRestore();

    // Runs domain validation & finish/cancel edge cases
    await expect(
      client.request("POST", "/v1/runs/prepare", { origin: "invalid" }),
    ).rejects.toMatchObject({ exitCode: 2 });
    await expect(
      client.runs.prepare({
        origin: "exec",
        appCid: sample.root,
        history: false,
        log: true,
      }),
    ).rejects.toThrow("history.enabled=true");
    await expect(client.runs.prepare({ origin: "exec" })).rejects.toMatchObject(
      { exitCode: 2 },
    );
    await expect(
      client.runs.ipc("missing-run", "read", {}),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      client.runs.finish("missing-run", { code: 0 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(client.runs.cancel("missing-run")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // Prepare a real app run and exercise finish error branches & cancel defaults
    const testApp = await makeAppBundle(store!, "process.exitCode = 0;");
    const run1 = await client.runs.prepare({
      origin: "exec",
      appCid: testApp,
      log: true,
    });
    await expect(
      client.request("POST", `/v1/runs/${run1.runId}/finish`, { code: "bad" }),
    ).rejects.toMatchObject({ exitCode: 2 });
    const finLogFail = await client.runs.finish(run1.runId, {
      code: 0,
      logComplete: false,
      logFailure: "disk full",
    });
    expect(finLogFail.exitCode).toBe(1);
    expect(finLogFail.record.error?.code).toBe("LOG_FAILED");

    const run2 = await client.runs.prepare({ origin: "exec", appCid: testApp });
    const finSig = await client.runs.finish(run2.runId, {
      code: null,
      signal: "SIGINT",
    });
    expect(finSig.exitCode).toBe(130);
    expect(finSig.record.status).toBe("cancelled");

    const run3 = await client.runs.prepare({ origin: "exec", appCid: testApp });
    const finFatal = await client.runs.finish(run3.runId, {
      code: 0,
      fatalError: "ipc broke",
    });
    expect(finFatal.exitCode).toBe(1);

    const run4 = await client.runs.prepare({ origin: "exec", appCid: testApp });
    const cancelled = await client.runs.cancel(run4.runId);
    expect(cancelled.exitCode).toBe(130);

    // List and dry-run remove with filters
    const listed = await client.runs.list({
      app: testApp,
      status: "cancelled",
      since: "2020-01-01T00:00:00.000Z",
      until: "2099-01-01T00:00:00.000Z",
    });
    expect(listed.items.length).toBeGreaterThanOrEqual(2);
    const dryRemoved = await client.runs.remove({
      app: testApp,
      status: "cancelled",
      dryRun: true,
    });
    expect(dryRemoved.ids?.length).toBeGreaterThanOrEqual(2);

    // Prepare an active run and let service.close() cancel it cleanly
    await client.runs.prepare({ origin: "exec", appCid: testApp });
    expect(service!.hasActiveRuns()).toBe(true);

    // cli-daemon helper validation
    expect(() => resolveSwarmFromList([], "   ")).toThrow("cannot be empty");
    expect(
      resolveSwarmFromList([{ cid: swarmUrl, alias: "alpha" }], swarmUrl),
    ).toBe(swarmUrl);

    // runPreparedApp cancellation via SIGINT
    const slowApp = await makeAppBundle(store!, "setInterval(() => {}, 1000);");
    const preparedSlow = await client.runs.prepare({
      origin: "exec",
      appCid: slowApp,
    });
    const runPromise = runPreparedApp(client, preparedSlow, () => {});
    setTimeout(() => {
      process.emit("SIGINT");
    }, 120);
    expect(await runPromise).toBe(130);
  });

  it("covers replicate, skills sync modes, governance cwd resolution, search pagination, and runPreparedApp IPC edge cases", async () => {
    const { client } = await mountDaemon();
    const swarmUrl =
      "https://pointer.example/v1/1212121212121212/3434343434343434";
    await client.swarms.set({ alias: "beta", url: swarmUrl });

    // 1. /v1/swarms/replicate with and without pivot
    const repSpy = vi.spyOn(swarmModule, "replicateSwarm").mockResolvedValue({
      swarm: swarmUrl,
      headCid: "bafyhead",
      pivots: [],
    } as unknown as Awaited<ReturnType<typeof swarmModule.replicateSwarm>>);
    await client.swarms.replicate({ swarm: swarmUrl });
    await client.swarms.replicate({ swarm: swarmUrl, pivot: "peer-1" });
    expect(repSpy).toHaveBeenCalledTimes(2);
    expect(repSpy.mock.calls[1]?.[3]).toEqual({ pivot: "peer-1" });
    repSpy.mockRestore();

    // 2. /v1/host/skills/sync daemonSync & quietPreview modes
    const daemonSyncSpy = vi
      .spyOn(skillsModule, "syncDaemonSkills")
      .mockResolvedValue(2);
    await expect(
      client.host.syncSkills({ swarm: LOCAL_SWARM_URL, daemonSync: true }),
    ).resolves.toBe(2);
    daemonSyncSpy.mockRestore();

    const manageSpy = vi
      .spyOn(skillsModule, "manageSkills")
      .mockImplementation((_ctx, _url, opts) => {
        opts.preview("preview text");
        return Promise.resolve({
          swarm: LOCAL_SWARM_URL,
          installer: "npx",
          agents: [],
          dryRun: false,
          items: [],
          orphaned: [],
          results: [],
          ok: true,
        });
      });
    const diags: string[] = [];
    await client.host.syncSkills(
      { swarm: LOCAL_SWARM_URL, quietPreview: true },
      {
        ndjson: true,
        onDiagnostic: (text) => {
          diags.push(text);
        },
      },
    );
    expect(diags).toEqual([]);
    await client.host.syncSkills(
      { swarm: LOCAL_SWARM_URL, quietPreview: false },
      {
        ndjson: true,
        onDiagnostic: (text) => {
          diags.push(text);
        },
      },
    );
    expect(diags).toEqual(["preview text"]);
    manageSpy.mockRestore();

    // 3. Governance request with cwd differing from process.cwd()
    const reqSpy = vi
      .spyOn(swarmModule, "requestMembership")
      .mockResolvedValue({
        ownerFingerprint: "fp",
        request: {} as Awaited<
          ReturnType<typeof swarmModule.requestMembership>
        >["request"],
        file: join(workDir, "req.json"),
      });
    await client.swarms.governance("request", {
      swarm: swarmUrl,
      output: "req.json",
      cwd: workDir,
      role: "ordinary",
    });
    expect(reqSpy).toHaveBeenCalledWith(expect.anything(), swarmUrl, {
      output: resolve(workDir, "req.json"),
      role: "ordinary",
    });
    reqSpy.mockRestore();

    // 4. Search with numeric limit/offset and invalid string limit
    const searchSpy = vi
      .spyOn(swarmModule, "searchNames")
      .mockResolvedValue({ matches: [], swarms: [] });
    await client.swarms.search({
      swarm: LOCAL_SWARM_URL,
      q: "hello",
      limit: 5,
      offset: 2,
    });
    expect(searchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      "hello",
      [{ cid: LOCAL_SWARM_URL, alias: "local" }],
      { limit: 5, offset: 2 },
    );
    await client.swarms.search({
      swarm: LOCAL_SWARM_URL,
      q: "hello",
      limit: "bad",
      offset: "bad",
    });
    expect(searchSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      "hello",
      [{ cid: LOCAL_SWARM_URL, alias: "local" }],
      { limit: Number.NaN, offset: Number.NaN },
    );
    searchSpy.mockRestore();

    // 5. Open without swarm -> error; open with explicit appCid + argv; finish with SIGTERM, non-zero exit, logComplete
    const sample = await makeContentBundle(store!);
    const schema = await encodeSchema(sample.definition);
    const validApp = await makeAppBundle(
      store!,
      "process.exitCode = 0;",
      schemaCar([schema.cid], [schema]),
    );
    await expect(
      client.runs.prepare({ origin: "open", target: sample.root }),
    ).rejects.toThrow("Open requires a selected Swarm");

    const openPrepared = await client.runs.prepare({
      origin: "open",
      target: sample.root,
      appCid: validApp,
      argv: ["custom-arg"],
      log: true,
    });
    expect(openPrepared.argv).toEqual(["custom-arg"]);
    const openDone = await client.runs.finish(openPrepared.runId, {
      code: 0,
      logComplete: true,
    });
    expect(openDone.exitCode).toBe(0);
    expect(openDone.record.log).toBe("complete");

    const termRun = await client.runs.prepare({
      origin: "exec",
      appCid: validApp,
    });
    const termFin = await client.runs.finish(termRun.runId, {
      code: null,
      signal: "SIGTERM",
    });
    expect(termFin.exitCode).toBe(143);

    const failRun = await client.runs.prepare({
      origin: "exec",
      appCid: validApp,
    });
    const failFin = await client.runs.finish(failRun.runId, { code: 3 });
    expect(failFin.exitCode).toBe(3);

    // 6. fs/set with validator: "app" on a real App Bundle
    await client.swarms.fsSet({
      swarm: LOCAL_SWARM_URL,
      path: "/my-app",
      cid: validApp,
      validator: "app",
    });

    // 7. runPreparedApp handling invalid IPC frame, cancel IPC frame, and SIGTERM
    const badFrameApp = await makeAppBundle(
      store!,
      `process.send("not-a-valid-frame"); setInterval(() => {}, 1000);`,
    );
    const prepBad = await client.runs.prepare({
      origin: "exec",
      appCid: badFrameApp,
    });
    expect(await runPreparedApp(client, prepBad, () => {})).toBe(1);

    const cancelFrameApp = await makeAppBundle(
      store!,
      `process.send({ version: 1, id: 99, operation: "cancel", args: 1234 }); setTimeout(() => { process.exit(0); }, 40);`,
    );
    const prepCancel = await client.runs.prepare({
      origin: "exec",
      appCid: cancelFrameApp,
    });
    expect(await runPreparedApp(client, prepCancel, () => {})).toBe(0);

    const termApp = await makeAppBundle(store!, "setInterval(() => {}, 1000);");
    const prepTerm = await client.runs.prepare({
      origin: "exec",
      appCid: termApp,
    });
    const termPromise = runPreparedApp(client, prepTerm, () => {});
    setTimeout(() => {
      process.emit("SIGTERM");
    }, 120);
    expect(await termPromise).toBe(143);
  });

  it("covers interactive TTY skills sync, governance actions, template validator, openCliClient reuse, and IPC error paths", async () => {
    const { client } = await mountDaemon();
    const swarmUrl =
      "https://pointer.example/v1/5656565656565656/7878787878787878";
    await client.swarms.set({ alias: "gamma", url: swarmUrl });

    // 1. openCliClient reuses an already-running live daemon
    const reused = await openCliClient(stateDir, {}, { json: false }, () => {});
    expect((await reused.client.swarms.list()).swarms.length).toBeGreaterThan(
      1,
    );
    await reused.close();

    // 2. Governance actions: create, approve, pivot-grant, export, profile (swarm & account)
    const createSpy = vi
      .spyOn(swarmModule, "createSwarm")
      .mockImplementation(() => {
        service!.state.registerSwarm(swarmUrl, "gamma");
        return Promise.resolve(swarmUrl);
      });
    await expect(
      client.swarms.governance("create", {
        service: "https://pointer.example",
        alias: "gamma",
        addresses: ["/ip4/127.0.0.1/tcp/4001"],
        name: "Gamma",
        description: "Desc",
      }),
    ).resolves.toMatchObject({ configUrl: swarmUrl, alias: "gamma" });
    createSpy.mockRestore();

    const approveSpy = vi
      .spyOn(swarmModule, "approveMembership")
      .mockResolvedValue(swarmUrl);
    await expect(
      client.swarms.governance("approve", {
        input: "req.json",
        again: true,
        pivot: true,
      }),
    ).resolves.toEqual({ approved: swarmUrl });
    approveSpy.mockRestore();

    const grantSpy = vi
      .spyOn(swarmModule, "grantPivotAuthority")
      .mockResolvedValue({
        swarm: swarmUrl,
        member: "pub",
        granted: true,
      } as unknown as Awaited<
        ReturnType<typeof swarmModule.grantPivotAuthority>
      >);
    await client.swarms.governance("pivot-grant", {
      swarm: swarmUrl,
      member: "pub",
    });
    expect(grantSpy).toHaveBeenCalledOnce();
    grantSpy.mockRestore();

    const exportSpy = vi
      .spyOn(swarmModule, "exportRequest")
      .mockResolvedValue("exported-member");
    await expect(
      client.swarms.governance("export", { swarm: swarmUrl }),
    ).resolves.toEqual({ member: "exported-member", file: "exported-member" });
    exportSpy.mockRestore();

    const profSwarmSpy = vi
      .spyOn(swarmModule, "updateProfile")
      .mockResolvedValue({
        swarm: swarmUrl,
      } as unknown as Awaited<ReturnType<typeof swarmModule.updateProfile>>);
    await client.swarms.governance("profile", {
      swarm: swarmUrl,
      addresses: ["/ip4/127.0.0.1/tcp/4001"],
      pivot: true,
    });
    expect(profSwarmSpy).toHaveBeenCalledOnce();
    profSwarmSpy.mockRestore();

    const profAcctSpy = vi
      .spyOn(swarmModule, "updateAccountProfile")
      .mockResolvedValue({
        account: "acct",
        name: "Alice",
        description: "Dev",
        swarms: [],
      } as unknown as Awaited<
        ReturnType<typeof swarmModule.updateAccountProfile>
      >);
    await client.swarms.governance("profile", {
      name: "Alice",
      description: "Dev",
    });
    expect(profAcctSpy).toHaveBeenCalledOnce();
    profAcctSpy.mockRestore();

    // 3. fs/set with validator: "template" and fs/stat default path
    const sample = await makeContentBundle(store!);
    const inspectTplSpy = vi
      .spyOn(templatesModule, "inspectTemplate")
      .mockResolvedValue(
        {} as Awaited<ReturnType<typeof templatesModule.inspectTemplate>>,
      );
    await client.swarms.fsSet({
      swarm: LOCAL_SWARM_URL,
      path: "/tpl-node",
      cid: sample.root,
      validator: "template",
    });
    expect(inspectTplSpy).toHaveBeenCalledOnce();
    inspectTplSpy.mockRestore();

    const rootStat = await client.swarms.fsStat({ swarm: LOCAL_SWARM_URL });
    expect(rootStat.kind).toBe("directory");

    // 4. Interactive TTY skills sync (preview failed, empty selection, decline, confirm)
    const skillSpy = vi.spyOn(skillsModule, "manageSkills");
    const makeSkillResult = (
      ok: boolean,
      items: Awaited<ReturnType<typeof skillsModule.manageSkills>>["items"],
    ) => ({
      swarm: LOCAL_SWARM_URL,
      installer: "npx",
      agents: ["universal"],
      dryRun: false,
      items,
      orphaned: [],
      results: [],
      ok,
    });

    skillSpy.mockResolvedValueOnce(makeSkillResult(false, []));
    const failedSync = await cli(stateDir, ["skills", "sync"], { tty: true });
    expect(failedSync.code).toBe(1);

    skillSpy.mockResolvedValueOnce(makeSkillResult(true, []));
    const emptySync = await cli(stateDir, ["skills", "sync"], { tty: true });
    expect(emptySync.code, emptySync.err).toBe(0);

    const demoSkillPath = join(workDir, "demo-skill");
    const pendingItem = {
      name: "demo",
      identity: "demo",
      cid: sample.root,
      description: "Demo",
      status: "not installed",
      agents: [
        { id: "universal", path: demoSkillPath, status: "not installed" },
      ],
      problems: [],
    };
    skillSpy.mockResolvedValueOnce(makeSkillResult(true, [pendingItem]));
    const declined = await cli(stateDir, ["skills", "sync", "demo"], {
      tty: true,
      confirm: () => Promise.resolve(false),
    });
    expect(declined.code).toBe(1);
    expect(declined.err).toContain("Skill sync requires --yes");

    skillSpy
      .mockResolvedValueOnce(makeSkillResult(true, [pendingItem]))
      .mockResolvedValueOnce({
        ...makeSkillResult(true, [pendingItem]),
        results: [
          {
            name: "demo",
            agent: "universal",
            status: "installed",
            path: demoSkillPath,
          },
        ],
      });
    const confirmed = await cli(stateDir, ["skills", "sync", "demo"], {
      tty: true,
      confirm: () => Promise.resolve(true),
    });
    expect(confirmed.code, confirmed.err).toBe(0);
    expect(confirmed.out).toContain("demo / universal: installed");
    skillSpy.mockRestore();

    // 5. runPreparedApp duplicate IPC id violation & IPC error reply
    const origIpc = client.runs.ipc.bind(client.runs);
    const ipcSpy = vi
      .spyOn(client.runs, "ipc")
      .mockImplementation((runId, op, args, options) => {
        if (op === "hold") {
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => {
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
        }
        return origIpc(runId, op, args, options);
      });
    try {
      const dupIdApp = await makeAppBundle(
        store!,
        `process.send({ version: 1, id: 99, operation: "unknownOp", args: {} });
         process.send({ version: 1, id: 1, operation: "hold", args: {} });
         process.send({ version: 1, id: 1, operation: "hold", args: {} });
         setInterval(() => {}, 1000);`,
      );
      const prepDup = await client.runs.prepare({
        origin: "exec",
        appCid: dupIdApp,
      });
      expect(await runPreparedApp(client, prepDup, () => {})).toBe(1);
    } finally {
      ipcSpy.mockRestore();
    }
  });

  it("covers remaining daemon routing, builtin pins, assemble/build defaults, IPC aborts, and runPreparedApp failures", async () => {
    // 1. Named pins in State (builtin & ready pin for runs/list and store/pins/:ref)
    const { State } = await import("../src/state.js");
    const sample = await makeContentBundle(
      store ?? new IpfsStore({ dataDir: storeDir }),
    );
    const customStateDir = join(workDir, "pin-state");
    const seededPin = {
      name: "builtin:sample-bundle",
      owner: "builtin:sample-bundle",
      cid: sample.root,
      status: "ready" as const,
      builtin: true as const,
      metadata: {
        kind: "bundle" as const,
        schemaCid: sample.schema,
        title: "Sample",
        entry: "data.json",
        contentType: "application/json",
      },
    };
    const customState = new State(customStateDir, [seededPin], {});
    const customStore = new IpfsStore({
      backend: "local",
      dataDir: storeDir,
      coordinationDir: join(storeDir, "retention"),
      limits: { blocks: 16384 },
    });
    const customService = await DaemonService.create({
      stateDir: customStateDir,
      state: customState,
      store: customStore,
    });
    const closeCustom = await serveDaemon(customStateDir, {
      port: 0,
      apiHandler: createDaemonApiHandler(customService),
    });
    const customEp = (await daemonClientEndpoint(customStateDir))!;
    const customClient = new DaemonClient({
      stateDir: customStateDir,
      endpoint: customEp,
      autoStart: false,
    });
    try {
      const authHeaders = {
        host: `127.0.0.1:${customEp.port}`,
        authorization: `Bearer ${customEp.token}`,
        "content-type": "application/json",
      };

      // Named builtin pin lookup (details=false and details=true) & runs/list pinNames
      await expect(
        customClient.store.getPin("builtin:sample-bundle"),
      ).resolves.toMatchObject({ name: "builtin:sample-bundle" });
      await expect(
        customClient.store.getPin("builtin:sample-bundle", { details: true }),
      ).resolves.toMatchObject({
        name: "builtin:sample-bundle",
        builtin: true,
      });
      await expect(customClient.runs.list()).resolves.toMatchObject({
        pinNames: { [sample.root]: "builtin:sample-bundle" },
      });

      // Route 404 edge cases (empty segments & wrong methods)
      for (const [method, path] of [
        ["GET", "/v1/store/pins/"],
        ["PATCH", "/v1/store/pins/x"],
        ["GET", "/v1/swarms//meta"],
        ["GET", "/v1/swarms/a/b/meta"],
        ["POST", "/v1/swarms/governance/"],
        ["DELETE", "/v1/host/config/"],
        ["POST", "/v1/host/config/history.limit"],
        ["PUT", "/v1/runs/x/finish"],
        ["POST", "/v1/runs/x/unknown"],
      ] as const) {
        const res = await rawRequest({
          port: customEp.port,
          path,
          method,
          headers: authHeaders,
        });
        expect(res.status, `${method} ${path}`).toBe(404);
      }

      // Meta with and without refresh, members/status without refresh, search with omitted q & unregistered swarm
      await customClient.swarms.meta(LOCAL_SWARM_URL);
      await customClient.swarms.meta(LOCAL_SWARM_URL, { refresh: true });
      await customClient.swarms.members({ swarm: LOCAL_SWARM_URL });
      await customClient.swarms.status({ swarm: LOCAL_SWARM_URL });

      const searchSpy = vi
        .spyOn(swarmModule, "searchNames")
        .mockResolvedValue({ matches: [], swarms: [] });
      const unregistered =
        "https://pointer.example/v1/9999999999999999/8888888888888888";
      await customClient.request("POST", "/v1/swarms/search", {
        swarms: [unregistered],
      });
      expect(searchSpy).toHaveBeenLastCalledWith(expect.anything(), "", [
        { cid: unregistered, alias: null },
      ]);
      searchSpy.mockRestore();

      // Builtin schema CID inspect + named ref inspect
      const { builtinAppSchema } = await import("../src/app-definition.js");
      const appSchemaEncoded = await builtinAppSchema();
      await expect(
        customClient.store.inspect({ ref: appSchemaEncoded.cid.toString() }),
      ).resolves.toMatchObject({ kind: "bundle-schema" });

      await customClient.swarms.fsSet({
        swarm: LOCAL_SWARM_URL,
        path: "/sample",
        cid: sample.root,
      });
      await expect(
        customClient.store.inspect({
          ref: "ipab:///sample",
          swarm: LOCAL_SWARM_URL,
        }),
      ).resolves.toMatchObject({ kind: "content-bundle" });

      // Swarm defaults: fs/ls skills without names/agents, fs/set register batch failure, fs/set skill defaults, fs/rm skill defaults, governance create defaults
      const manageSpy = vi
        .spyOn(skillsModule, "manageSkills")
        .mockResolvedValue({
          swarm: LOCAL_SWARM_URL,
          installer: "npx",
          agents: [],
          dryRun: false,
          items: [],
          orphaned: [],
          results: [],
          ok: true,
        });
      await customClient.request("POST", "/v1/swarms/fs/ls", {
        swarm: LOCAL_SWARM_URL,
        kind: "skills",
      });
      manageSpy.mockRestore();

      const regSpy = vi
        .spyOn(swarmModule, "setSwarmAssociation")
        .mockResolvedValueOnce({
          schemaCid: sample.schema,
          appCid: sample.root,
          argv: ["%"],
        })
        .mockRejectedValueOnce(new Error("second swarm failed"));
      await expect(
        customClient.swarms.fsSet({
          swarm: LOCAL_SWARM_URL,
          swarms: [LOCAL_SWARM_URL, unregistered],
          kind: "register",
          schema: sample.schema,
          app: sample.root,
        }),
      ).rejects.toThrow("Completed Swarms:");
      regSpy.mockRestore();

      const setSkillSpy = vi
        .spyOn(swarmModule, "setSwarmSkill")
        .mockResolvedValue(
          {} as Awaited<ReturnType<typeof swarmModule.setSwarmSkill>>,
        );
      await customClient.request("POST", "/v1/swarms/fs/set", {
        swarm: LOCAL_SWARM_URL,
        kind: "skill",
        skill: sample.root,
      });
      setSkillSpy.mockRestore();

      const rmSkillSpy = vi
        .spyOn(swarmModule, "removeSwarmSkill")
        .mockResolvedValue(
          {} as Awaited<ReturnType<typeof swarmModule.removeSwarmSkill>>,
        );
      await customClient.request("POST", "/v1/swarms/fs/rm", {
        swarm: LOCAL_SWARM_URL,
        kind: "skill",
        globalName: "demo",
      });
      rmSkillSpy.mockRestore();

      const createSpy = vi
        .spyOn(swarmModule, "createSwarm")
        .mockImplementation(() => {
          customState.registerSwarm(unregistered, "unreg");
          return Promise.resolve(unregistered);
        });
      await customClient.swarms.governance("create", {});
      createSpy.mockRestore();

      // Store import: assemble with default outputDir & autoImport=false and autoImport failure
      const asmDir = join(workDir, "asm-bundle");
      await mkdir(asmDir, { recursive: true });
      await writeFile(
        join(asmDir, ".bundle.yaml"),
        JSON.stringify({
          title: "Asm",
          entry: "data.json",
          type: ".bundle-type.yaml",
        }),
      );
      await writeFile(
        join(asmDir, ".bundle-type.yaml"),
        JSON.stringify({ contentType: "application/json" }),
      );
      await writeFile(join(asmDir, "data.json"), JSON.stringify({ ok: true }));
      await writeFile(
        join(asmDir, "ipab.build.yaml"),
        JSON.stringify({
          version: 1,
          files: [
            { source: "data.json", target: "data.json" },
            { source: ".bundle-type.yaml", target: ".bundle-type.yaml" },
          ],
          imports: [],
        }),
      );
      const assembled = (await customClient.store.import({
        mode: "assemble",
        path: asmDir,
      })) as { imported: boolean; output: string };
      expect(assembled.imported).toBe(false);

      const putSpy = vi
        .spyOn(IpfsStore.prototype, "put")
        .mockRejectedValueOnce(new Error("store put fail"));
      await expect(
        customClient.store.import({
          mode: "assemble",
          path: asmDir,
          replace: true,
          autoImport: true,
        }),
      ).rejects.toMatchObject({ code: "IMPORT_FAILED" });
      putSpy.mockRestore();

      // Build with default outputDir/autoImport
      await customClient.store.import({
        mode: "build",
        path: asmDir,
        replace: true,
      });

      // Finish with code: null and no signal, and log: true with logComplete: false
      const testApp = await makeAppBundle(customStore, "process.exitCode = 0;");
      const r1 = await customClient.runs.prepare({
        origin: "exec",
        appCid: testApp,
        log: true,
      });
      const r1Fin = await customClient.runs.finish(r1.runId, {
        code: null,
        logComplete: false,
      });
      expect(r1Fin.exitCode).toBe(1);
      expect(r1Fin.record.log).toBe("incomplete");

      // Open with explicit appCid and empty argv -> auto-fills [resolvedTargetCid]
      const schema = await encodeSchema(sample.definition);
      const validOpenApp = await makeAppBundle(
        customStore,
        "process.exitCode = 0;",
        schemaCar([schema.cid], [schema]),
      );
      const rOpen = await customClient.runs.prepare({
        origin: "open",
        target: sample.root,
        appCid: validOpenApp,
      });
      expect(rOpen.argv).toEqual([]);
      await customClient.runs.finish(rOpen.runId, { code: 0 });

      // runPreparedApp when client.runs.finish rejects after spawn
      const prepFailFinish = await customClient.runs.prepare({
        origin: "exec",
        appCid: testApp,
      });
      const fakeFinishClient = Object.assign(
        Object.create(Object.getPrototypeOf(customClient) as object),
        customClient,
        {
          runs: {
            ...customClient.runs,
            finish: () => Promise.reject(new Error("finish failed")),
          },
        },
      ) as DaemonClient;
      const cancelExit = await runPreparedApp(
        fakeFinishClient,
        prepFailFinish,
        () => {},
      );
      expect(cancelExit).toBe(1);

      // runPreparedApp when ExecutionLogs.create throws before spawn
      const prepPreFail = await customClient.runs.prepare({
        origin: "exec",
        appCid: testApp,
        log: true,
      });
      const badLogPrep = {
        ...prepPreFail,
        logConfig: {
          enabled: true as const,
          stateDir: join(workDir, "nonexistent-file-as-dir"),
          runId: prepPreFail.runId,
        },
      };
      await writeFile(badLogPrep.logConfig.stateDir, "not a dir");
      await expect(
        runPreparedApp(customClient, badLogPrep, () => {}),
      ).rejects.toThrow();

      // DaemonClient custom fetch edge cases (empty object error, missing content-type header)
      const edgeClient = new DaemonClient({
        stateDir: customStateDir,
        endpoint: customEp,
        fetch: () => Promise.resolve(new Response("{}", { status: 400 })),
      });
      await expect(edgeClient.request("GET", "/v1/x")).rejects.toMatchObject({
        message: "Daemon request failed with HTTP 400.",
      });

      // abortActiveRequests with default reason
      customService.abortActiveRequests();
    } finally {
      await rm(join(customStateDir, "swarm-daemon", "endpoint.json"), {
        force: true,
      });
      await closeCustom();
      await customService.close();
      await customStore.close();
      customState.close();
    }

    // serveDaemon apiHandler throws after sending headers & throws non-Error value
    const dirErr = join(workDir, "srv-err");
    const closeErr = await serveDaemon(dirErr, {
      port: 0,
      apiHandler: (req, res) => {
        if (req.url === "/v1/after-headers") {
          res.writeHead(200);
          throw new Error("late error");
        }
        if (req.url === "/v1/non-error") {
          return Promise.reject(new Error("non-error wrapped"));
        }
        return false;
      },
    });
    const epErr = (await daemonClientEndpoint(dirErr))!;
    try {
      const late = await rawRequest({
        port: epErr.port,
        path: "/v1/after-headers",
        headers: {
          host: `127.0.0.1:${epErr.port}`,
          authorization: `Bearer ${epErr.token}`,
        },
      });
      expect(late.status).toBe(200);
    } finally {
      await closeErr();
    }
  });
});

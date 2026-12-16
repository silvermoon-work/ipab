import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import {
  readCapabilityDeclaration,
  resolveEmbedGrant,
  snapshotEmbedPolicy,
} from "../src/app-capabilities.js";
import { createContext, type Port } from "../src/context.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import {
  createEmbedKernelChannelHandler,
  EmbedSessionManager,
  IPAB_EMBED_CAPABILITY,
  IPAB_EMBED_CHANNEL_NAME,
  type EmbedHostSessionRecord,
  type EmbedRegistryHost,
} from "../src/daemon-embed-session.js";
import {
  SessionRegistry,
  type ManagedDaemonApp,
  type SessionBrowserSnapshot,
  type SessionStateEvent,
} from "../src/daemon-session-registry.js";
import { daemonClientEndpoint, serveDaemon } from "../src/daemon.js";
import { ContextServer } from "../src/ipc.js";
import { normalizeSessionNote } from "../src/session-note.js";
import { State } from "../src/state.js";
import { privateDirectory, writePrivate } from "../src/swarm-files.js";
import { fixture } from "./helpers.js";

const CANONICAL_CAPABILITY = '{"version":1,"capabilities":["session.embed"]}\n';

async function makeSyntheticCid(label: string): Promise<string> {
  const digest = await sha256.digest(Buffer.from(label, "utf8"));
  return CID.createV1(0x55, digest).toString();
}

function makeRawHttpRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string;
  },
): Promise<{
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: options.path,
        method: options.method ?? "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function createInMemoryIpcPorts(): {
  readonly serverChild: EventEmitter & {
    send: (frame: unknown, cb?: (err: Error | null) => void) => boolean;
    connected: boolean;
  };
  readonly clientPort: Port;
} {
  const clientEmitter = new EventEmitter();
  const serverChild = Object.assign(new EventEmitter(), {
    connected: true,
    send(frame: unknown, cb?: (err: Error | null) => void) {
      queueMicrotask(() => clientEmitter.emit("message", frame));
      cb?.(null);
      return true;
    },
  });
  const clientPort: Port = {
    send(frame, callback) {
      queueMicrotask(() => serverChild.emit("message", frame));
      callback(null);
    },
    on(event, listener) {
      clientEmitter.on(event, listener);
    },
    off(event, listener) {
      clientEmitter.off(event, listener);
    },
  };
  return { serverChild, clientPort };
}

function createEmbedFixture(
  sessionSpecs: Array<{ id: string; appCid: string }>,
) {
  const records = new Map<string, EmbedHostSessionRecord>();
  const listeners = new Map<string, (event: SessionStateEvent) => void>();
  const patch = (id: string, changes: Partial<EmbedHostSessionRecord>) => {
    records.set(id, { ...records.get(id)!, ...changes });
  };
  for (const spec of sessionSpecs) {
    records.set(spec.id, {
      sessionId: spec.id,
      appCid: spec.appCid,
      mode: "open",
      origin: "daemon",
      status: "active",
      webUrl: null,
      readOnly: false,
      supportsOpenSave: true,
      dirty: false,
      sdkDirty: false,
      views: [{ uri: "ui://main", name: "Main" }],
      allTools: [
        {
          name: "read_item",
          description: "Read",
          inputSchema: {},
          visibility: ["app"],
          annotations: { readOnlyHint: true },
        },
        {
          name: "save",
          description: "Save",
          inputSchema: {},
          visibility: ["app"],
        },
      ],
      embeddedViewports: new Map(),
      childEmbedIds: new Set(),
      ephemeralLifecycle: { kind: "managed" },
      eventSeq: 0,
    });
  }

  const host: EmbedRegistryHost = {
    getEmbedSessionRecord: (id) => records.get(id) ?? null,
    getDaemonPort: () => null,
    getBuiltinConsoleCid: () => null,
    isConsoleSession: () => false,
    hasActiveSessionClients: () => false,
    matchesEmbedScope: () => true,
    getSessionBrowserSnapshot: (id): SessionBrowserSnapshot | null => {
      const rec = records.get(id);
      if (!rec) return null;
      return {
        sessionId: id,
        mode: rec.mode,
        status: rec.status,
        target: null,
        bundleCid: null,
        appCid: rec.appCid,
        readOnly: rec.readOnly,
        confirmedCid: null,
        dirty: rec.dirty,
        pendingDraft: null,
        webUrl: rec.webUrl,
        viewUri: null,
        preferredViewUri: null,
        views: rec.views,
        updatedAt: "2026-12-16T00:00:00.000Z",
      };
    },
    getSessionBrowserHostPath: () => null,
    getPreferredViewUri: () => "ui://main",
    resolveViewFramePath: () => "/ui/r/app/index.html",
    registerInlineAssetHtml: () => Promise.resolve("/ui/r/app/index.html"),
    ensureSessionReady: () => Promise.resolve(),
    fetchViewHtml: (sessionId) =>
      Promise.resolve({
        sessionId,
        webUrl: null,
        viewUri: "ui://main",
        mimeType: "text/html",
        html: "<html>Main</html>",
      }),
    callTool: () => Promise.resolve({ result: { content: [] } }),
    readSessionResource: () => Promise.resolve({ contents: [] }),
    inspectSession: () => Promise.resolve({ tools: [], views: [] }),
    subscribeSessionEvents: (id, listener) => {
      listeners.set(id, listener);
      return () => {
        listeners.delete(id);
      };
    },
    activateSessionForEmbed: () => Promise.resolve(),
    onEmbeddedViewportDetached: () => Promise.resolve(),
    setSessionEphemeralLifecycle: (id, ephemeralLifecycle) => {
      patch(id, { ephemeralLifecycle });
    },
    resolveOpenTargetForEmbed: () =>
      Promise.resolve({
        reuseKey: "target-key",
        kind: "cid",
        targetLabel: "target",
        normalizedTarget: "target",
        bundleCid: "target-cid",
        appCid: sessionSpecs[1]?.appCid ?? "app-b",
        swarmUrl: null,
        openTarget: null,
      }),
    findReusableSessionForEmbed: () => null,
    getInFlightOpenForEmbed: () => null,
    spawnOpenTargetForEmbed: (_spec, _pre, parentSessionId) => {
      const childId = sessionSpecs[1]!.id;
      patch(childId, {
        ephemeralLifecycle: {
          kind: "ephemeral-active",
          ownerSessionId: parentSessionId,
        },
      });
      return Promise.resolve(childId);
    },
    closeSessionForEmbed: vi.fn((id: string) => {
      patch(id, { status: "finished" });
      return Promise.resolve();
    }),
    persistSessionState: () => Promise.resolve(),
  };

  return {
    records,
    patch,
    host,
    manager: new EmbedSessionManager(host),
  };
}

describe("Track 3 QA boundaries", { tags: ["unit"] }, () => {
  const tempDirs: string[] = [];
  const stoppers: Array<() => Promise<void>> = [];
  const states: State[] = [];

  afterEach(async () => {
    for (const stop of stoppers.splice(0)) {
      await stop().catch(() => {});
    }
    for (const st of states.splice(0)) {
      try {
        st.close();
      } catch {
        // Already closed.
      }
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  describe("1. session.embed permission gating, escalation & lifecycle", () => {
    it("denies ipab.embed/v1 channel without grant and blocks console escalation even when session.embed is granted", async () => {
      const { manager } = createEmbedFixture([
        { id: "parent", appCid: "app-parent" },
        { id: "child", appCid: "app-child" },
      ]);
      const embedHandler = createEmbedKernelChannelHandler({
        manager,
        callerSessionId: "parent",
        resolveTarget: () => Promise.reject(new Error("should not resolve")),
      });

      let nextRawId = 9000;
      const sendRawIpcRequest = (
        port: Port,
        operation: string,
        args: Record<string, unknown>,
      ): Promise<Record<string, unknown>> =>
        new Promise((resolve) => {
          const id = ++nextRawId;
          const onMsg = (frame: unknown) => {
            if (
              frame &&
              typeof frame === "object" &&
              (frame as { id?: unknown }).id === id
            ) {
              port.off("message", onMsg);
              resolve(frame as Record<string, unknown>);
            }
          };
          port.on("message", onMsg);
          port.send({ version: 1, id, operation, args }, () => {});
        });

      // Case A: Ordinary Open App WITHOUT session.embed grant
      const portsA = createInMemoryIpcPorts();
      const serverA = new ContextServer({
        child: portsA.serverChild as never,
        store: {} as never,
        owner: {} as never,
        output: {} as never,
        fatal: () => {},
        appCid: "app-parent",
        grantedCapabilities: new Set(),
        channels: new Map([[IPAB_EMBED_CHANNEL_NAME, embedHandler]]),
      });
      const { context: clientA, close: closeA } = createContext(
        portsA.clientPort,
      );
      try {
        await expect(
          clientA.openChannel(IPAB_EMBED_CHANNEL_NAME),
        ).rejects.toMatchObject({ code: "CHANNEL_FORBIDDEN" });
        const qRes = await sendRawIpcRequest(
          portsA.clientPort,
          "consoleQuery",
          { scope: "sessions" },
        );
        expect(qRes).toMatchObject({ errorCode: "CONSOLE_FORBIDDEN" });
        const embRes = await sendRawIpcRequest(
          portsA.clientPort,
          "consoleEmbedOpen",
          { kind: "session", sessionId: "child" },
        );
        expect(embRes).toMatchObject({ errorCode: "CONSOLE_FORBIDDEN" });
      } finally {
        closeA();
        await serverA.close();
      }

      // Case B: Ordinary Open App WITH session.embed grant still cannot escalate to console.*
      // and cannot attach by arbitrary sessionId on ipab.embed/v1
      const portsB = createInMemoryIpcPorts();
      const granted = new Set([IPAB_EMBED_CAPABILITY]);
      const serverB = new ContextServer({
        child: portsB.serverChild as never,
        store: {} as never,
        owner: {} as never,
        output: {} as never,
        fatal: () => {},
        appCid: "app-parent",
        grantedCapabilities: granted,
        channels: new Map([[IPAB_EMBED_CHANNEL_NAME, embedHandler]]),
      });
      const { context: clientB, close: closeB } = createContext(
        portsB.clientPort,
      );
      try {
        for (const [method, args] of [
          ["consoleQuery", { scope: "sessions" }],
          ["consoleEmbedOpen", { kind: "session", sessionId: "child" }],
          [
            "consoleSetSessionNote",
            { sessionId: "child", note: "hijack", expectedNoteVersion: 0 },
          ],
        ] as const) {
          const res = await sendRawIpcRequest(portsB.clientPort, method, args);
          expect(res).toMatchObject({ errorCode: "CONSOLE_FORBIDDEN" });
        }

        const ch = await clientB.openChannel(IPAB_EMBED_CHANNEL_NAME);
        const reply = new Promise<Record<string, unknown>>((resolve) => {
          ch.onMessage((msg) => {
            resolve(msg);
          });
        });
        await ch.send({
          jsonrpc: "2.0",
          id: 1,
          method: "open",
          params: { kind: "session", sessionId: "child" },
        });
        const response = await reply;
        expect(response).toMatchObject({
          jsonrpc: "2.0",
          id: 1,
          error: {
            data: { errorCode: "EMBED_FORBIDDEN" },
          },
        });
        await ch.close();
      } finally {
        closeB();
        await serverB.close();
      }
    });

    it("revokes session.embed when an allowlisted App is upgraded to a new CID and isolates snapshotted policy", async () => {
      const v1Cid = await makeSyntheticCid("ordinary-embed-app-v1");
      const v2Cid = await makeSyntheticCid("ordinary-embed-app-v2");
      const decl = await readCapabilityDeclaration({
        files: ["resources/ipab-capabilities.v1.json"],
        readFile: () =>
          Promise.resolve(new Response(CANONICAL_CAPABILITY).body!),
      });
      expect(decl.status).toBe("declared");

      const env: NodeJS.ProcessEnv = { IPAB_SESSION_EMBED_ALLOWLIST: v1Cid };
      const policy = snapshotEmbedPolicy(env);

      // v1 granted; upgraded v2 denied as not-listed
      expect(resolveEmbedGrant(policy, v1Cid, decl)).toEqual({
        granted: true,
        reason: "granted",
      });
      expect(resolveEmbedGrant(policy, v2Cid, decl)).toEqual({
        granted: false,
        reason: "not-listed",
      });

      // Mutating process env after startup snapshot must not grant v2
      env.IPAB_SESSION_EMBED_ALLOWLIST = `${v1Cid},${v2Cid}`;
      expect(resolveEmbedGrant(policy, v2Cid, decl)).toEqual({
        granted: false,
        reason: "not-listed",
      });
    });

    it("blocks multi-hop cycles and repeated App identity, and cleans up ephemeral children on parent teardown", async () => {
      const app1 = await makeSyntheticCid("nested-app-1");
      const app2 = await makeSyntheticCid("nested-app-2");
      const app3 = await makeSyntheticCid("nested-app-3");
      const { manager, host, records } = createEmbedFixture([
        { id: "s-a", appCid: app1 },
        { id: "s-b", appCid: app2 },
        { id: "s-c", appCid: app3 },
        { id: "s-d", appCid: app1 },
      ]);

      // s-a -> s-b (ephemeral spawn) -> s-c (attach)
      const handleB = await manager.openEmbed(
        "s-a",
        { kind: "target", target: "target" },
        { kind: "privileged-console" },
      );
      expect(handleB.uiKind).toBe("mcp-app");
      if (handleB.uiKind !== "mcp-app") throw new Error("expected mcp-app");
      const rawToken = new URL(
        handleB.embedShellUrl,
        "http://127.0.0.1",
      ).searchParams.get("embedToken");
      expect(manager.verifyEmbedToken("s-b", rawToken).ok).toBe(true);

      await manager.openEmbed(
        "s-b",
        { kind: "session", sessionId: "s-c" },
        { kind: "privileged-console" },
      );

      // Multi-hop cycle: s-c -> s-a must fail with EMBED_CYCLE_DETECTED
      await expect(
        manager.openEmbed(
          "s-c",
          { kind: "session", sessionId: "s-a" },
          { kind: "privileged-console" },
        ),
      ).rejects.toMatchObject({ code: "EMBED_CYCLE_DETECTED" });

      // Repeated App identity across hops: s-c -> s-d (same app1 as ancestor s-a)
      await expect(
        manager.openEmbed(
          "s-c",
          { kind: "session", sessionId: "s-d" },
          { kind: "privileged-console" },
        ),
      ).rejects.toMatchObject({ code: "EMBED_SELF_APP_FORBIDDEN" });

      // Parent close/crash cascades cleanup to ephemeral child s-b and revokes token
      const closeSpy = vi.spyOn(host, "closeSessionForEmbed");
      await manager.detachAllForParent("s-a", { graceMs: 0 });
      expect(closeSpy).toHaveBeenCalledWith("s-b", "embed_parent_cleanup");
      expect(records.get("s-b")?.status).toBe("finished");
      expect(manager.verifyEmbedToken("s-b", rawToken)).toMatchObject({
        ok: false,
        code: "EMBED_REVOKED",
      });
    });
  });

  describe("2. Legacy sN redirect hardening & session note boundaries", () => {
    it("enforces auth before legacy sN 302 redirect and blocks open-redirect / path-injection payloads", async () => {
      const dir = await makeTempDir("ipab-qa-legacy-ui-");
      const canonicalId = randomUUID();

      const sessionsDir = await privateDirectory(dir, "swarm-daemon");
      await writePrivate(sessionsDir, "sessions.json", {
        v: 3,
        sessions: [
          {
            sessionId: canonicalId,
            legacySessionId: "s1",
            runId: canonicalId,
            mode: "open",
            origin: "daemon",
            status: "finished",
            appCid: await makeSyntheticCid("legacy-app"),
            target: null,
            bundleCid: null,
            webUrl: null,
            mcpUrl: null,
            openedAt: "2026-12-16T00:00:00.000Z",
            updatedAt: "2026-12-16T00:00:00.000Z",
            endedAt: "2026-12-16T00:01:00.000Z",
            exitCode: 0,
            error: null,
          },
        ],
      });

      const registry = new SessionRegistry({ stateDir: dir });
      await registry.init();
      const uiToken = registry.getSessionUiToken("s1")!;
      expect(uiToken).toBeTruthy();
      let port = 0;
      const stop = await serveDaemon(dir, {
        publishEndpoint: false,
        browserHostHandler: createDaemonBrowserHostHandler(registry, {
          getPort: () => port,
        }),
        onListen: (info) => {
          port = info.port;
        },
      });
      stoppers.push(stop);

      const hostHeader = `127.0.0.1:${port}`;

      // 1. Unauthenticated legacy s1 must return 401, not 302
      const unauth = await makeRawHttpRequest(port, {
        path: "/ui/sessions/s1",
        headers: { host: hostHeader },
      });
      expect(unauth.status).toBe(401);
      expect(unauth.headers.location).toBeUndefined();

      // 2. Authenticated legacy s1 redirects strictly to relative canonical UUID path, stripping unknown params
      const redir = await makeRawHttpRequest(port, {
        path: `/ui/sessions/s1?token=${uiToken}&next=https://evil.com&redirect=//evil.com`,
        headers: { host: hostHeader },
      });
      expect(redir.status).toBe(302);
      expect(redir.headers.location).toBe(
        `/ui/sessions/${canonicalId}?token=${uiToken}`,
      );
      expect(redir.headers["set-cookie"]).toBeUndefined();

      // 3. Path traversal / protocol-relative / CRLF injection payloads return 404 without header injection
      for (const badPath of [
        `/ui/sessions/..%2F..%2Fapi%2Fstatus?token=${uiToken}`,
        `/ui/sessions/%2F%2Fevil.com?token=${uiToken}`,
        `/ui/sessions/s1%0d%0aX-Injected:%201?token=${uiToken}`,
      ]) {
        const res = await makeRawHttpRequest(port, {
          path: badPath,
          headers: { host: hostHeader },
        });
        expect(res.status).toBe(404);
        expect(res.headers.location).toBeUndefined();
        expect(res.headers["x-injected"]).toBeUndefined();
      }
    });

    it("enforces session note UTF-8/codepoint/control-char limits, CAS concurrency, and persistence across restart", async ({
      signal,
    }) => {
      const work = await fixture(signal);
      stoppers.push(() => work.cleanup());
      const stateDir = work.stateDir;
      const sessionId = randomUUID();

      // Exact boundary: 4096 4-byte emoji = 4096 code points & 16384 UTF-8 bytes
      const maxEmoji = "😀".repeat(4096);
      expect(normalizeSessionNote(maxEmoji)).toBe(maxEmoji);
      expect(() => normalizeSessionNote(`${maxEmoji}a`)).toThrow(
        expect.objectContaining({ code: "NOTE_TOO_LONG" }),
      );
      for (const ctrl of ["bad\u0000null", "bad\u001besc", "bad\u007fdel"]) {
        expect(() => normalizeSessionNote(ctrl)).toThrow(
          expect.objectContaining({ code: "VALIDATION_ERROR" }),
        );
      }

      const st1 = new State(stateDir);
      states.push(st1);

      // Special characters (tabs, CRLF, HTML/SQL payloads) persist verbatim with normalized LF
      const special =
        "\t<script>alert(1)</script>\r\n'; DROP TABLE session_notes; --";
      const first = st1.setSessionNote(sessionId, special, 0);
      expect(first.note).toBe(
        "<script>alert(1)</script>\n'; DROP TABLE session_notes; --",
      );
      expect(first.noteVersion).toBe(1);

      // Concurrent CAS race at expectedNoteVersion = 1: exactly one winner, all others conflict
      const attempts = await Promise.allSettled([
        Promise.resolve().then(() =>
          st1.setSessionNote(sessionId, "winner-a", 1),
        ),
        Promise.resolve().then(() =>
          st1.setSessionNote(sessionId, "winner-b", 1),
        ),
        Promise.resolve().then(() =>
          st1.setSessionNote(sessionId, "winner-c", 1),
        ),
      ]);
      const fulfilled = attempts.filter((r) => r.status === "fulfilled");
      const rejected = attempts.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(2);
      for (const rej of rejected) {
        expect(rej.reason).toMatchObject({ code: "NOTE_VERSION_CONFLICT" });
      }
      st1.close();

      // Reopen State (simulating daemon restart) -> note and history survive intact
      const st2 = new State(stateDir);
      states.push(st2);
      const persisted = st2.getSessionNote(sessionId);
      expect(persisted.noteVersion).toBe(2);
      expect(persisted.note).toMatch(/^winner-[abc]$/);
      const history = st2.listSessionNoteEvents(sessionId, { order: "asc" });
      expect(history.totalEvents).toBe(2);
      expect(history.events.map((e) => e.seq)).toEqual([1, 2]);
    });
  });

  describe("3. Loopback HTTP security, DAEMON_VERSION_MISMATCH & negotiated close draft isolation", () => {
    it("rejects DNS-rebinding Host, cross-origin/null Origin, and malformed Bearer tokens across loopback endpoints", async () => {
      const dir = await makeTempDir("ipab-qa-http-sec-");
      let port = 0;
      let token = "";
      const stop = await serveDaemon(dir, {
        publishEndpoint: false,
        apiHandler: (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return true;
        },
        mcpHandler: (_req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
          return true;
        },
        onEndpoint: (info) => {
          port = info.port;
          token = info.token;
        },
      });
      stoppers.push(stop);

      const goodHost = `127.0.0.1:${port}`;
      const goodAuth = `Bearer ${token}`;

      // Baseline valid requests succeed
      const okV1 = await makeRawHttpRequest(port, {
        path: "/v1/ping",
        headers: { host: goodHost, authorization: goodAuth },
      });
      expect(okV1.status).toBe(200);

      // DNS-rebinding Host headers rejected on /v1/*, /mcp, and /api/status
      for (const badHost of [
        `127.0.0.1.evil.com:${port}`,
        `evil.com:${port}`,
        `127.0.0.1:${port + 1}`,
      ]) {
        for (const path of ["/v1/ping", "/mcp", "/api/status"]) {
          const res = await makeRawHttpRequest(port, {
            path,
            headers: { host: badHost, authorization: goodAuth },
          });
          expect(res.status).toBe(403);
        }
      }

      // Cross-origin & opaque "null" Origin headers rejected
      for (const badOrigin of [
        `https://127.0.0.1:${port}`,
        `http://127.0.0.1:${port}.evil.com`,
        "http://evil.com",
        "null",
      ]) {
        for (const path of ["/v1/ping", "/mcp", "/api/status"]) {
          const res = await makeRawHttpRequest(port, {
            path,
            headers: {
              host: goodHost,
              origin: badOrigin,
              authorization: goodAuth,
            },
          });
          expect(res.status).toBe(403);
        }
      }

      // Invalid Bearer tokens rejected on /v1/*, /mcp, and /health
      for (const badAuth of [
        `Basic ${token}`,
        `Bearer ${token.slice(0, -1)}`,
        `Bearer  ${token}`,
        `Bearer ${token}x`,
        "",
      ]) {
        for (const path of ["/v1/ping", "/mcp", "/health"]) {
          const res = await makeRawHttpRequest(port, {
            path,
            headers: {
              host: goodHost,
              ...(badAuth ? { authorization: badAuth } : {}),
            },
          });
          expect(res.status).toBe(403);
        }
      }
    });

    it("throws DAEMON_VERSION_MISMATCH when /health returns an older api version", async () => {
      const dir = await makeTempDir("ipab-qa-version-");
      const token = randomBytes(32).toString("hex");
      const legacyServer = createHttpServer((req, res) => {
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              pid: process.pid,
              stateDir: dir,
              api: "v0",
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) =>
        legacyServer.listen(0, "127.0.0.1", resolve),
      );
      stoppers.push(
        () =>
          new Promise<void>((resolve) => {
            legacyServer.close(() => {
              resolve();
            });
            legacyServer.closeAllConnections();
          }),
      );
      const addr = legacyServer.address();
      if (!addr || typeof addr === "string") throw new Error("expected port");

      const daemonDir = await privateDirectory(dir, "swarm-daemon");
      await writePrivate(daemonDir, "endpoint.json", {
        pid: process.pid,
        port: addr.port,
        token,
      });

      await expect(daemonClientEndpoint(dir)).rejects.toMatchObject({
        code: "DAEMON_VERSION_MISMATCH",
      });
    });

    it("never leaks unsaved draftCid as outputCid or publishes draft on negotiated session close", async () => {
      const dir = await makeTempDir("ipab-qa-draft-close-");
      const baseCid = await makeSyntheticCid("open-base-v1");
      const draftCid = await makeSyntheticCid("open-unsaved-draft-v1");
      const appCid = await makeSyntheticCid("open-editor-app");
      const runId = randomUUID();

      let resolveExit!: (exit: {
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly exitCode: number;
        readonly outputCid: string | null;
        readonly cancelled: boolean;
      }) => void;
      const exited = new Promise<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
        readonly exitCode: number;
        readonly outputCid: string | null;
        readonly cancelled: boolean;
      }>((resolve) => {
        resolveExit = resolve;
      });

      const managed: ManagedDaemonApp = {
        pid: 424242,
        ready: Promise.resolve({
          protocol: "ipab-open-v1",
          version: 1,
          appCid,
          bundleCid: baseCid,
          interfaces: {
            mcp: {
              transport: "streamable-http",
              url: "http://127.0.0.1:0/mcp",
            },
          },
        }),
        exited,
        requestShutdown: () => {
          // App accepts shutdown after saving local draft; exits cleanly with NO outputCid
          queueMicrotask(() => {
            resolveExit({
              code: 0,
              signal: null,
              exitCode: 0,
              outputCid: null,
              cancelled: false,
            });
          });
          return Promise.resolve({
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: "req-1",
            decision: "accepted",
          });
        },
        close: () => {
          resolveExit({
            code: 0,
            signal: null,
            exitCode: 0,
            outputCid: null,
            cancelled: false,
          });
          return Promise.resolve();
        },
        kill: () => {
          resolveExit({
            code: 137,
            signal: "SIGKILL",
            exitCode: 137,
            outputCid: null,
            cancelled: true,
          });
          return Promise.resolve();
        },
      };

      const publishOutput = vi.fn(() =>
        Promise.resolve({ target: "ipab://remote/docs/note", cid: "never" }),
      );
      const registry = new SessionRegistry({
        stateDir: dir,
        startManagedApp: () => managed,
        createDownstreamClient: () =>
          Promise.resolve({
            listTools: () => Promise.resolve({ tools: [] }),
            listResources: () => Promise.resolve({ resources: [] }),
            callTool: () => Promise.resolve({ content: [] }),
            readResource: () => Promise.resolve({ contents: [] }),
            close: () => Promise.resolve(),
          } as never),
        runHost: {
          prepareRun: () =>
            Promise.resolve({
              runId,
              origin: "open",
              appCid,
              entryPath: "/fake/app.cjs",
              argv: [baseCid],
              localInput: false,
              targetCid: baseCid,
              supportedSchemas: [],
              logConfig: { enabled: false },
            }),
          runIpc: () => Promise.resolve(null),
          finishRun: () =>
            Promise.resolve({
              exitCode: 0,
              record: {
                id: runId,
                origin: "open",
                appCid,
                argv: [baseCid],
                startedAt: "2026-12-16T00:00:00.000Z",
                endedAt: "2026-12-16T00:01:00.000Z",
                status: "succeeded",
                outputCid: null,
                appExitCode: 0,
                error: null,
                retention: { owned: false, state: "none" },
              },
            }),
          cancelRun: () =>
            Promise.resolve({
              exitCode: 1,
              record: {
                id: runId,
                origin: "open",
                appCid,
                argv: [baseCid],
                startedAt: "2026-12-16T00:00:00.000Z",
                endedAt: "2026-12-16T00:01:00.000Z",
                status: "cancelled",
                outputCid: null,
                appExitCode: 1,
                error: null,
                retention: { owned: false, state: "none" },
              },
            }),
          publishOutput,
        },
      });
      await registry.init();

      const launched = await registry.openSession({
        target: "ipab://remote/docs/note",
        swarm: "https://hub.example.test",
      });
      const sessionId = launched.session.sessionId;
      expect(sessionId).toBe(runId);

      // Mark session dirty with a pending local draft (confirmedCid stays at baseCid)
      registry.reportOpenSessionMetadata(runId, {
        sequence: 1,
        revision: 1,
        status: "open",
        dirty: true,
        changedFromInput: false,
        confirmedCid: baseCid,
        inputCid: baseCid,
      });
      registry.notifyPendingDraft(runId, {
        baseCid,
        draftCid,
        remoteCid: baseCid,
        updatedAt: "2026-12-16T00:00:00.000Z",
      });

      const closed = await registry.requestGracefulShutdown(sessionId, {
        reason: "user_close",
        publishTarget: "ipab://remote/docs/note",
      });

      expect(closed.status).toBe("finished");
      expect(closed.outputCid).toBeNull();
      expect(closed.outputCid).not.toBe(draftCid);
      expect(publishOutput).not.toHaveBeenCalled();

      const snapshot = registry.getSessionBrowserSnapshot(sessionId);
      expect(snapshot?.confirmedCid).toBe(baseCid);
      expect(snapshot?.outputCid).toBeNull();
    });
  });
});

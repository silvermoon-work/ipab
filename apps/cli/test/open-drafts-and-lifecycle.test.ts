import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createContext,
  type Port,
  type Reply,
  type Request,
} from "../src/context.js";
import { recordDiagnosticEvent } from "../src/diagnostics-journal.js";
import { ContextHandler } from "../src/ipc.js";
import { State } from "../src/state.js";
import {
  SessionRegistry,
  type ManagedDaemonApp,
  type SessionRunHost,
  type SessionStateEvent,
} from "../src/daemon-session-registry.js";
import {
  createDaemonBrowserHostHandler,
  renderBrowserHostHtml,
  UI_RPC_HEADER_NAME,
  UI_SESSION_COOKIE_NAME,
} from "../src/daemon-browser-host.js";
import type { IpfsStore } from "@ipab/ipfs-store";
import type { Ownership } from "../src/history.js";
import type { OutputSpace } from "../src/space.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

const FAKE_APP_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const FAKE_INPUT_CID =
  "bafybeihkoviema7g3gxyt6la7vd5ho32ictqbilu3wnlo3rs7ewhnp7lly";
const FAKE_SAVED_CID =
  "bafybeibml5uieyxa5tufngvg7fgwbkwvlsuntwbxgtskoqynbt7wlchmfm";
const FAKE_DRAFT_CID =
  "bafybeidj2c4z5v5f4x2k5m7n6q2r3s4t5u6v7w8x9y0z1a2b3c4d5e6f7g";

function makeManagedApp(
  options: {
    outputCid?: string | null;
    autoExitOnCloseTool?: boolean;
  } = {},
): {
  app: ManagedDaemonApp;
  finish: (override?: { outputCid?: string | null; exitCode?: number }) => void;
  closeCalls: Array<{ cancel: boolean; reason: string }>;
} {
  let resolveExit!: (exit: {
    code: number | null;
    signal: NodeJS.Signals | null;
    exitCode: number;
    outputCid: string | null;
    cancelled: boolean;
  }) => void;
  const exited = new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    exitCode: number;
    outputCid: string | null;
    cancelled: boolean;
  }>((resolve) => {
    resolveExit = resolve;
  });
  let settled = false;
  const closeCalls: Array<{ cancel: boolean; reason: string }> = [];
  const finish = (override?: {
    outputCid?: string | null;
    exitCode?: number;
  }): void => {
    if (settled) return;
    settled = true;
    resolveExit({
      code: override?.exitCode ?? 0,
      signal: null,
      exitCode: override?.exitCode ?? 0,
      outputCid:
        override?.outputCid !== undefined
          ? override.outputCid
          : (options.outputCid ?? FAKE_INPUT_CID),
      cancelled: false,
    });
  };
  const app: ManagedDaemonApp = {
    pid: 424242,
    ready: Promise.resolve({
      protocol: "ipab-open-v1" as const,
      version: 1 as const,
      appCid: FAKE_APP_CID,
      bundleCid: FAKE_INPUT_CID,
      interfaces: {
        mcp: {
          transport: "streamable-http" as const,
          url: "http://127.0.0.1:0/mcp",
        },
      },
    }),
    exited,
    close: (closeOpts = {}) => {
      closeCalls.push({
        cancel: Boolean(closeOpts.cancel),
        reason: closeOpts.reason ?? "",
      });
      if (!settled) {
        settled = true;
        resolveExit({
          code: closeOpts.cancel ? 1 : 0,
          signal: null,
          exitCode: closeOpts.cancel ? 1 : 0,
          outputCid: closeOpts.cancel
            ? null
            : (options.outputCid ?? FAKE_INPUT_CID),
          cancelled: Boolean(closeOpts.cancel),
        });
      }
      return Promise.resolve();
    },
    kill: () => {
      if (!settled) {
        settled = true;
        resolveExit({
          code: null,
          signal: "SIGKILL",
          exitCode: 137,
          outputCid: null,
          cancelled: true,
        });
      }
      return Promise.resolve();
    },
  };
  return { app, finish, closeCalls };
}

function makeModernDownstreamClient(
  options: {
    onCall?: (name: string, args: Record<string, unknown>) => CallToolResult;
    extraTools?: Tool[];
  } = {},
) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const tools: Tool[] = [
    ...(options.extraTools ?? []),
    {
      name: "session_state",
      description: "Read state",
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "save",
      description: "Save checkpoint",
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { visibility: ["model", "app"] } },
    },
    {
      name: "close",
      description: "Gracefully close",
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { visibility: ["app"] } },
    },
    {
      name: "session_suspend",
      description: "Suspend dirty draft",
      inputSchema: { type: "object", properties: {} },
      _meta: { ui: { visibility: ["app"] } },
    },
  ];
  const client = {
    listTools: () => Promise.resolve({ tools }),
    listResources: () =>
      Promise.resolve({
        resources: [
          {
            uri: "ui://editor/main",
            name: "Main Editor",
            mimeType: "text/html;profile=mcp-app",
          },
        ],
      }),
    readResource: () =>
      Promise.resolve({
        contents: [
          {
            uri: "ui://editor/main",
            mimeType: "text/html;profile=mcp-app",
            text: "<!DOCTYPE html><html><body>Editor</body></html>",
          },
        ],
      }),
    callTool: (req: { name: string; arguments?: Record<string, unknown> }) => {
      const args = req.arguments ?? {};
      calls.push({ name: req.name, args });
      if (options.onCall) {
        return Promise.resolve(options.onCall(req.name, args));
      }
      return Promise.resolve<CallToolResult>({
        content: [{ type: "text" as const, text: "ok" }],
        structuredContent: {
          status: "closed",
          bundleCid: FAKE_INPUT_CID,
          revision: 0,
        },
      });
    },
    close: () => Promise.resolve(),
  };
  return { client, calls };
}

function makeFakeRunHost(
  clearedRunIds: string[],
  runId = "run-draft-test-1",
): SessionRunHost {
  return {
    prepareRun: () =>
      Promise.resolve({
        runId,
        origin: "open" as const,
        appCid: FAKE_APP_CID,
        entryPath: "/tmp/app.mjs",
        argv: [FAKE_INPUT_CID],
        localInput: false,
        targetCid: FAKE_INPUT_CID,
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
          appCid: FAKE_APP_CID,
          argv: [FAKE_INPUT_CID],
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          status: "succeeded",
          outputCid: FAKE_INPUT_CID,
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
          appCid: FAKE_APP_CID,
          argv: [FAKE_INPUT_CID],
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          status: "cancelled",
          outputCid: null,
          appExitCode: 1,
          error: null,
          retention: { owned: false, state: "none" },
        },
      }),
    clearOpenDraftForRun: (id) => {
      clearedRunIds.push(id);
      return Promise.resolve();
    },
  };
}

describe(
  "Open Drafts, Idle Reclaim, Unified Close & Browser Host UI",
  { tags: ["unit"] },
  () => {
    const tempDirs: string[] = [];
    const servers: Server[] = [];

    async function makeTempDir(): Promise<string> {
      const base = join(process.cwd(), ".test-tmp");
      await mkdir(base, { recursive: true });
      const dir = await mkdtemp(join(base, "ipab-draft-lifecycle-"));
      tempDirs.push(dir);
      return dir;
    }

    afterEach(async () => {
      for (const server of servers.splice(0)) {
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      }
      for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("TC-07: persists open_drafts records in State and forwards saveOpenDraft/getOpenDraft/clearOpenDraft over IPC", async () => {
      const baseDir = await makeTempDir();
      const stateDir = join(baseDir, "state");
      const state = new State(stateDir);
      try {
        expect(state.getOpenDraft("uri:ipab://local:docs/note")).toBeNull();
        expect(state.listOpenDrafts()).toEqual([]);

        state.upsertOpenDraft({
          targetKey: "uri:ipab://local:docs/note",
          draftPath: ".ipab/drafts/swarms/local/docs/note",
          targetUri: "ipab://local/docs/note",
          appCid: FAKE_APP_CID,
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          revision: 3,
          updatedAt: "2026-12-13T10:00:00.000Z",
        });

        const fetched = state.getOpenDraft("uri:ipab://local:docs/note");
        expect(fetched).toEqual({
          targetKey: "uri:ipab://local:docs/note",
          draftPath: ".ipab/drafts/swarms/local/docs/note",
          targetUri: "ipab://local/docs/note",
          appCid: FAKE_APP_CID,
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          revision: 3,
          updatedAt: "2026-12-13T10:00:00.000Z",
        });
        expect(state.listOpenDrafts()).toHaveLength(1);
        state.upsertOpenDraft({
          targetKey: "cid:null-uri",
          draftPath: ".ipab/drafts/cids/null-uri",
          targetUri: null,
          appCid: FAKE_APP_CID,
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          revision: 0,
          updatedAt: "2026-12-13T09:00:00.000Z",
        });
        expect(state.getOpenDraft("cid:null-uri")?.targetUri).toBeNull();
        expect(state.listOpenDrafts()).toHaveLength(2);
        expect(state.deleteOpenDraft("cid:null-uri")).toBe(true);
        expect(state.deleteOpenDraft("uri:ipab://local:docs/note")).toBe(true);
        expect(state.deleteOpenDraft("uri:ipab://local:docs/note")).toBe(false);
        expect(state.getOpenDraft("uri:ipab://local:docs/note")).toBeNull();
      } finally {
        state.close();
      }

      // IPC round-trip via createContext + ContextHandler
      let storedDraft: {
        baseCid: string;
        draftCid: string;
        remoteCid: string;
        updatedAt: string;
      } | null = null;
      const handler = new ContextHandler({
        store: {} as IpfsStore,
        owner: {} as Ownership,
        output: {} as OutputSpace,
        appCid: FAKE_APP_CID,
        saveOpenDraft: (params) => {
          storedDraft = {
            baseCid: params.baseCid,
            draftCid: params.draftCid,
            remoteCid: params.baseCid,
            updatedAt: "2026-12-13T10:05:00.000Z",
          };
          return Promise.resolve({
            status: "saved",
            draftPath: "ipab://local/.ipab/drafts/swarms/local/docs/note",
          });
        },
        getOpenDraft: () => Promise.resolve(storedDraft),
        clearOpenDraft: () => {
          storedDraft = null;
          return Promise.resolve();
        },
      });

      const emitter = new EventEmitter();
      const port: Port = {
        send(frame, cb) {
          cb(null);
          const req = frame as Request;
          void handler
            .handle(req.operation, req.args, new AbortController().signal)
            .then(
              (result) => {
                const reply: Reply = { version: 1, id: req.id, result };
                emitter.emit("message", reply);
              },
              (err: unknown) => {
                const reply: Reply = {
                  version: 1,
                  id: req.id,
                  error: err instanceof Error ? err.message : String(err),
                };
                emitter.emit("message", reply);
              },
            );
        },
        on(event, listener) {
          emitter.on(event, listener);
        },
        off(event, listener) {
          emitter.off(event, listener);
        },
      };

      const { context, initialize, close } = createContext(port);
      try {
        await initialize();
        expect(await context.getOpenDraft!()).toBeNull();
        const saved = await context.saveOpenDraft!({
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          revision: 2,
        });
        expect(saved).toEqual({
          status: "saved",
          draftPath: "ipab://local/.ipab/drafts/swarms/local/docs/note",
        });
        expect(await context.getOpenDraft!()).toEqual({
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          remoteCid: FAKE_INPUT_CID,
          updatedAt: "2026-12-13T10:05:00.000Z",
        });
        await context.clearOpenDraft!();
        expect(await context.getOpenDraft!()).toBeNull();
      } finally {
        close();
      }
    });

    it("TC-08: tracks browser clients alongside viewports and auto-reclaims detached dirty sessions via session_suspend after idleTimeoutMs", async () => {
      const stateDir = await makeTempDir();
      const clearedRunIds: string[] = [];
      const managed = makeManagedApp({ outputCid: FAKE_INPUT_CID });
      const downstream = makeModernDownstreamClient({
        onCall: (name) => {
          if (name === "session_suspend" || name === "close") {
            managed.finish({ outputCid: FAKE_INPUT_CID, exitCode: 0 });
          }
          return {
            content: [{ type: "text", text: "suspended" }],
            structuredContent: {
              status: "closed",
              bundleCid: FAKE_INPUT_CID,
              revision: 1,
            },
          };
        },
      });

      const registry = new SessionRegistry({
        stateDir,
        idleTimeoutMs: 60,
        graceMs: 300,
        runHost: makeFakeRunHost(clearedRunIds, "run-idle-1"),
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managed.app,
        createDownstreamClient: () => Promise.resolve(downstream.client),
      });

      const opened = await registry.openSession(
        { target: FAKE_INPUT_CID, swarm: "local" },
        "vp-1",
      );
      const sessionId = opened.session.sessionId;

      // Mark session dirty via SDK report
      expect(
        registry.reportOpenSessionMetadata("run-idle-1", {
          sequence: 1,
          revision: 1,
          status: "open",
          inputCid: FAKE_INPUT_CID,
          confirmedCid: FAKE_INPUT_CID,
          dirty: true,
          changedFromInput: true,
        }),
      ).toBe(true);

      // Attach a browser SSE client; disconnecting viewport alone must NOT detach
      registry.attachBrowserClient(sessionId, "browser-1");
      await registry.onViewportDisconnected("vp-1");
      expect(registry.getSessionBrowserSnapshot(sessionId)?.status).toBe(
        "active",
      );

      // Disconnecting the browser client transitions to detached and starts idle timer
      await registry.detachBrowserClient(sessionId, "browser-1");
      expect(registry.getSessionBrowserSnapshot(sessionId)?.status).toBe(
        "detached",
      );

      // Wait for idle timeout to trigger passive suspend
      await new Promise((resolve) => setTimeout(resolve, 180));

      const finalSnapshot = registry.getSessionBrowserSnapshot(sessionId);
      expect(finalSnapshot?.status).toBe("finished");
      expect(finalSnapshot?.reason?.code).toBe("idle_timeout");
      expect(downstream.calls.map((c) => c.name)).toEqual(["session_suspend"]);
      // Passive suspend must NOT clear the saved draft!
      expect(clearedRunIds).toEqual([]);
    });

    it("TC-09: daemon shutdown suspends dirty open sessions before process teardown", async () => {
      const stateDir = await makeTempDir();
      const clearedRunIds: string[] = [];
      const managed = makeManagedApp({ outputCid: FAKE_INPUT_CID });
      const downstream = makeModernDownstreamClient({
        onCall: (name) => {
          if (name === "session_suspend") {
            managed.finish({ outputCid: FAKE_INPUT_CID, exitCode: 0 });
          }
          return {
            content: [{ type: "text", text: "suspended" }],
            structuredContent: {
              status: "closed",
              bundleCid: FAKE_INPUT_CID,
              revision: 2,
            },
          };
        },
      });

      const registry = new SessionRegistry({
        stateDir,
        idleTimeoutMs: 0,
        graceMs: 300,
        runHost: makeFakeRunHost(clearedRunIds, "run-shutdown-1"),
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managed.app,
        createDownstreamClient: () => Promise.resolve(downstream.client),
      });

      await registry.openSession({ target: FAKE_INPUT_CID, swarm: "local" });
      registry.reportOpenSessionMetadata("run-shutdown-1", {
        sequence: 1,
        revision: 2,
        status: "open",
        inputCid: FAKE_INPUT_CID,
        confirmedCid: FAKE_INPUT_CID,
        dirty: true,
        changedFromInput: true,
      });

      await registry.shutdown();
      expect(downstream.calls.map((c) => c.name)).toEqual(["session_suspend"]);
      expect(clearedRunIds).toEqual([]);
    });

    it("TC-10: unified graceful closeSession submits confirmedCid without requiring save: boolean and cleans up drafts", async () => {
      const stateDir = await makeTempDir();
      const clearedRunIds: string[] = [];
      const managed = makeManagedApp({ outputCid: FAKE_SAVED_CID });
      const downstream = makeModernDownstreamClient({
        onCall: (name) => {
          if (name === "close") {
            managed.finish({ outputCid: FAKE_SAVED_CID, exitCode: 0 });
          }
          return {
            content: [{ type: "text", text: "closed" }],
            structuredContent: {
              status: "closed",
              bundleCid: FAKE_SAVED_CID,
              revision: 3,
            },
          };
        },
      });

      const registry = new SessionRegistry({
        stateDir,
        idleTimeoutMs: 0,
        graceMs: 300,
        runHost: makeFakeRunHost(clearedRunIds, "run-close-1"),
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managed.app,
        createDownstreamClient: () => Promise.resolve(downstream.client),
      });

      const opened = await registry.openSession({
        target: FAKE_INPUT_CID,
        swarm: "local",
      });
      const sessionId = opened.session.sessionId;
      const events: SessionStateEvent[] = [];
      registry.subscribeSessionEvents(sessionId, (ev) => events.push(ev));

      registry.reportOpenSessionMetadata("run-close-1", {
        sequence: 1,
        revision: 3,
        status: "open",
        inputCid: FAKE_INPUT_CID,
        confirmedCid: FAKE_SAVED_CID,
        dirty: false,
        changedFromInput: true,
      });
      expect(events.at(-1)?.confirmedCid).toBe(FAKE_SAVED_CID);
      expect(events.at(-1)?.dirty).toBe(false);

      // Close WITHOUT passing save: boolean
      const closed = await registry.closeSession({ sessionId });
      expect(closed).toEqual({
        sessionId,
        status: "finished",
        saved: true,
        outputCid: FAKE_SAVED_CID,
      });
      expect(downstream.calls.map((c) => c.name)).toEqual(["close"]);
      expect(clearedRunIds).toEqual(["run-close-1"]);
    });

    it("TC-11: Browser Host renders Close Session + Draft Banner and protects POST /ui/sessions/:id/close", async () => {
      const html = renderBrowserHostHtml({
        sessionId: "s1",
        nonce: "test-nonce",
        viewToken: "test-view-token",
        mode: "open",
        status: "active",
        target: "ipab://local/docs/note",
        views: [{ uri: "ui://editor/main", name: "Editor" }],
        activeViewUri: "ui://editor/main",
        readOnly: false,
        confirmedCid: FAKE_INPUT_CID,
        dirty: true,
        pendingDraft: {
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          remoteCid: FAKE_INPUT_CID,
          updatedAt: "2026-12-13T10:00:00.000Z",
        },
      });
      expect(html).toContain('id="close-session-btn"');
      expect(html).toContain("Close Session");
      expect(html).toContain('id="close-save-btn"');
      expect(html).toContain('id="close-discard-btn"');
      expect(html).toContain('id="close-cancel-btn"');
      expect(html).toContain('id="draft-banner"');
      expect(html).toContain('id="restore-draft-btn"');
      expect(html).toContain('id="discard-draft-btn"');
      expect(html).toContain("/ui/sessions/s1/close");

      // Live HTTP test for POST /ui/sessions/:id/close
      const stateDir = await makeTempDir();
      const clearedRunIds: string[] = [];
      const managed = makeManagedApp({ outputCid: FAKE_INPUT_CID });
      const downstream = makeModernDownstreamClient({
        onCall: (name) => {
          if (name === "close") {
            managed.finish({ outputCid: FAKE_INPUT_CID, exitCode: 0 });
          }
          return {
            content: [{ type: "text", text: "closed" }],
            structuredContent: {
              status: "closed",
              bundleCid: FAKE_INPUT_CID,
              revision: 0,
            },
          };
        },
      });

      const registry = new SessionRegistry({
        stateDir,
        idleTimeoutMs: 0,
        graceMs: 300,
        runHost: makeFakeRunHost(clearedRunIds, "run-ui-close-1"),
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managed.app,
        createDownstreamClient: () => Promise.resolve(downstream.client),
      });

      const opened = await registry.openSession({
        target: FAKE_INPUT_CID,
        swarm: "local",
      });
      const sessionId = opened.session.sessionId;
      const token = registry.getSessionUiToken(sessionId)!;

      let port = 0;
      const handler = createDaemonBrowserHostHandler(registry, {
        getPort: () => port,
      });
      const server = createServer((req, res) => {
        void Promise.resolve(handler(req, res)).then((handled: boolean) => {
          if (!handled && !res.writableEnded) {
            res.writeHead(404);
            res.end();
          }
        });
      });
      servers.push(server);
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => {
          resolve();
        });
      });
      port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${String(port)}`;

      // 1. Missing Origin & header -> 403
      const forbiddenRes = await fetch(
        `${baseUrl}/ui/sessions/${sessionId}/close`,
        {
          method: "POST",
          headers: { cookie: `${UI_SESSION_COOKIE_NAME}=${token}` },
        },
      );
      expect(forbiddenRes.status).toBe(403);

      // 2. Missing cookie -> 401
      const unauthRes = await fetch(
        `${baseUrl}/ui/sessions/${sessionId}/close`,
        {
          method: "POST",
          headers: { [UI_RPC_HEADER_NAME]: "1" },
        },
      );
      expect(unauthRes.status).toBe(401);

      // 3. Valid POST -> 200 graceful close
      const okRes = await fetch(`${baseUrl}/ui/sessions/${sessionId}/close`, {
        method: "POST",
        headers: {
          [UI_RPC_HEADER_NAME]: "1",
          cookie: `${UI_SESSION_COOKIE_NAME}=${token}`,
        },
      });
      expect(okRes.status).toBe(200);
      const body = (await okRes.json()) as {
        sessionId: string;
        status: string;
        saved: boolean;
        outputCid: string | null;
      };
      expect(body).toEqual({
        sessionId,
        status: "finished",
        saved: false,
        outputCid: FAKE_INPUT_CID,
      });
      expect(downstream.calls.map((c) => c.name)).toEqual(["close"]);
    });

    it("TC-12: auto-reclaims never-attached open sessions (no browser SSE or viewport) after callTool dirty edit + idleTimeoutMs and persists local symmetric draft", async () => {
      const baseDir = await makeTempDir();
      const stateDir = join(baseDir, "state");
      const state = new State(stateDir);
      const clearedRunIds: string[] = [];
      const managed = makeManagedApp({ outputCid: FAKE_INPUT_CID });
      let registry!: SessionRegistry;

      const downstream = makeModernDownstreamClient({
        extraTools: [
          {
            name: "edit",
            description: "Edit document content",
            inputSchema: {
              type: "object",
              properties: { content: { type: "string" } },
              required: ["content"],
            },
            _meta: { ui: { visibility: ["model", "app"] } },
          },
        ],
        onCall: (name) => {
          if (name === "edit") {
            registry.reportOpenSessionMetadata("run-never-attached-1", {
              sequence: 1,
              revision: 1,
              status: "open",
              inputCid: FAKE_INPUT_CID,
              confirmedCid: FAKE_INPUT_CID,
              dirty: true,
              changedFromInput: true,
            });
            return {
              content: [{ type: "text", text: "edited" }],
              structuredContent: {
                revision: 1,
                dirty: true,
              },
            };
          }
          if (name === "session_suspend") {
            state.upsertOpenDraft({
              targetKey: "uri:ipab://local:docs/note",
              draftPath: ".ipab/drafts/swarms/local/docs/note",
              targetUri: "ipab://local/docs/note",
              appCid: FAKE_APP_CID,
              baseCid: FAKE_INPUT_CID,
              draftCid: FAKE_DRAFT_CID,
              revision: 1,
              updatedAt: new Date().toISOString(),
            });
            managed.finish({ outputCid: FAKE_INPUT_CID, exitCode: 0 });
            return {
              content: [{ type: "text", text: "suspended" }],
              structuredContent: {
                status: "closed",
                bundleCid: FAKE_INPUT_CID,
                revision: 1,
              },
            };
          }
          return {
            content: [{ type: "text", text: "ok" }],
          };
        },
      });

      try {
        registry = new SessionRegistry({
          stateDir,
          idleTimeoutMs: 120,
          graceMs: 300,
          runHost: makeFakeRunHost(clearedRunIds, "run-never-attached-1"),
          resolveTarget: (x) => Promise.resolve(x),
          startManagedApp: () => managed.app,
          createDownstreamClient: () => Promise.resolve(downstream.client),
        });

        // Open without viewportId and without Browser SSE (simulating `ipab open --no-open`)
        const opened = await registry.openSession({
          target: FAKE_INPUT_CID,
          swarm: "local",
          openBrowser: false,
        });
        const sessionId = opened.session.sessionId;
        expect(registry.getSessionBrowserSnapshot(sessionId)?.status).toBe(
          "active",
        );

        // Wait half the idle window, then callTool to produce a dirty edit; this must refresh the timer
        await new Promise((resolve) => setTimeout(resolve, 60));
        await registry.callTool(sessionId, "edit", { content: "dirty draft" });
        expect(registry.getSessionBrowserSnapshot(sessionId)?.status).toBe(
          "active",
        );
        expect(registry.getSessionBrowserSnapshot(sessionId)?.dirty).toBe(true);

        // Wait past idleTimeoutMs with no further activity -> passive suspend & local draft persisted
        const exitResult = await Promise.race([
          registry.waitForSessionExit(sessionId),
          new Promise<never>((_, reject) => {
            setTimeout(() => {
              reject(new Error("Timed out waiting for idle reclaim"));
            }, 1000);
          }),
        ]);
        expect(exitResult.status).toBe("finished");

        const finalSnapshot = registry.getSessionBrowserSnapshot(sessionId);
        expect(finalSnapshot?.status).toBe("finished");
        expect(finalSnapshot?.reason?.code).toBe("idle_timeout");
        expect(downstream.calls.map((c) => c.name)).toEqual([
          "edit",
          "session_suspend",
        ]);
        expect(clearedRunIds).toEqual([]);

        const persistedDraft = state.getOpenDraft("uri:ipab://local:docs/note");
        expect(persistedDraft).not.toBeNull();
        expect(persistedDraft?.draftCid).toBe(FAKE_DRAFT_CID);
        expect(persistedDraft?.draftPath).toBe(
          ".ipab/drafts/swarms/local/docs/note",
        );
      } finally {
        state.close();
      }
    });

    it("TC-13: re-arms idle timer when a detached open session is reactivated by callTool without any attached viewport or browser client", async () => {
      const stateDir = await makeTempDir();
      const clearedRunIds: string[] = [];
      const managed = makeManagedApp({ outputCid: FAKE_INPUT_CID });

      const downstream = makeModernDownstreamClient({
        extraTools: [
          {
            name: "edit",
            description: "Edit document content",
            inputSchema: {
              type: "object",
              properties: { content: { type: "string" } },
              required: ["content"],
            },
            _meta: { ui: { visibility: ["model", "app"] } },
          },
        ],
        onCall: (name) => {
          if (name === "edit") {
            registry.reportOpenSessionMetadata("run-detached-calltool-1", {
              sequence: 1,
              revision: 1,
              status: "open",
              inputCid: FAKE_INPUT_CID,
              confirmedCid: FAKE_INPUT_CID,
              dirty: true,
              changedFromInput: true,
            });
            return { content: [{ type: "text", text: "edited" }] };
          }
          if (name === "session_suspend") {
            managed.finish({ outputCid: FAKE_INPUT_CID, exitCode: 0 });
            return {
              content: [{ type: "text", text: "suspended" }],
              structuredContent: {
                status: "closed",
                bundleCid: FAKE_INPUT_CID,
                revision: 1,
              },
            };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });

      const registry = new SessionRegistry({
        stateDir,
        idleTimeoutMs: 100,
        graceMs: 300,
        runHost: makeFakeRunHost(clearedRunIds, "run-detached-calltool-1"),
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => managed.app,
        createDownstreamClient: () => Promise.resolve(downstream.client),
      });

      const opened = await registry.openSession(
        { target: FAKE_INPUT_CID, swarm: "local" },
        "vp-detach-1",
      );
      const sessionId = opened.session.sessionId;
      await registry.onViewportDisconnected("vp-detach-1");
      expect(registry.getSessionBrowserSnapshot(sessionId)?.status).toBe(
        "detached",
      );

      // callTool without viewportId reactivates detached -> active, and must re-arm idle timer
      await registry.callTool(sessionId, "edit", { content: "after-detach" });
      expect(registry.getSessionBrowserSnapshot(sessionId)?.status).toBe(
        "active",
      );

      const exitResult = await Promise.race([
        registry.waitForSessionExit(sessionId),
        new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(
              new Error(
                "Timed out waiting for detached->active session idle reclaim",
              ),
            );
          }, 1000);
        }),
      ]);
      expect(exitResult.status).toBe("finished");
      expect(registry.getSessionBrowserSnapshot(sessionId)?.reason?.code).toBe(
        "idle_timeout",
      );
      expect(downstream.calls.map((c) => c.name)).toEqual([
        "edit",
        "session_suspend",
      ]);
      expect(clearedRunIds).toEqual([]);
    });

    it("covers daemon_shutdown close, clean/cancel suspend fallback, publishTarget error revert, and CLI-origin close guards", async () => {
      const workDir = await mkdtemp(join(tmpdir(), "ipab-close-variants-"));
      tempDirs.push(workDir);
      const stateDir = join(workDir, "state");
      await mkdir(stateDir, { recursive: true });

      // 1. Clean session with daemon_shutdown -> invokes "close" (not session_suspend)
      let activeManaged = makeManagedApp({ outputCid: FAKE_INPUT_CID });
      let activeClient = makeModernDownstreamClient({
        onCall: (name) => {
          if (name === "close") {
            activeManaged.finish({ outputCid: FAKE_INPUT_CID });
            return {
              content: [{ type: "text", text: "closed" }],
              structuredContent: {
                status: "closed",
                bundleCid: FAKE_INPUT_CID,
              },
            };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });
      let failPublish = false;
      const baseHost = makeFakeRunHost([], "run-close-variants");
      const runHost: SessionRunHost = {
        ...baseHost,
        publishOutput: () => {
          if (failPublish) {
            return Promise.reject(new Error("publish-conflict"));
          }
          return Promise.resolve({
            target: "ipab://local/notes/variant",
            cid: FAKE_SAVED_CID,
          });
        },
      };

      const reg = new SessionRegistry({
        stateDir,
        runHost,
        graceMs: 120,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => activeManaged.app,
        createDownstreamClient: () => Promise.resolve(activeClient.client),
      });

      const s1 = await reg.openSession({
        target: "ipab://local/notes/variant",
        openBrowser: false,
      });
      const r1 = await reg.closeSession({
        sessionId: s1.session.sessionId,
        reason: "daemon_shutdown",
      });
      expect(r1.status).toBe("finished");
      expect(activeClient.calls.map((c) => c.name)).toEqual(["close"]);

      // 2. Dirty session with publishTarget failure reverts status to detached
      activeManaged = makeManagedApp({ outputCid: FAKE_SAVED_CID });
      activeClient = makeModernDownstreamClient({
        onCall: (name) => {
          if (name === "close") {
            activeManaged.finish({ outputCid: FAKE_SAVED_CID });
            return {
              content: [{ type: "text", text: "closed" }],
              structuredContent: {
                status: "closed",
                bundleCid: FAKE_SAVED_CID,
              },
            };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });
      failPublish = true;
      const s2 = await reg.openSession({
        target: "ipab://local/notes/variant",
        openBrowser: false,
        newSession: true,
      });
      await expect(
        reg.closeSession({
          sessionId: s2.session.sessionId,
          publishTarget: "ipab://local/notes/variant",
        }),
      ).rejects.toThrow("publish-conflict");
      expect(reg.getSessionBrowserSnapshot(s2.session.sessionId)?.status).toBe(
        "detached",
      );

      // 3. CLI-origin session close: unconfirmed timeout -> SESSION_CLOSE_UNCONFIRMED
      const cliSession = await reg.registerCliSession({
        mode: "open",
        appCid: FAKE_APP_CID,
        bundleCid: FAKE_INPUT_CID,
      });
      await expect(
        reg.closeSession({
          sessionId: cliSession.sessionId,
          save: true,
        }),
      ).rejects.toMatchObject({ code: "SESSION_CLOSE_UNCONFIRMED" });

      // 4. CLI-origin session close with save=true exiting without saved output -> SESSION_SAVE_UNCONFIRMED
      const cliSession2 = await reg.registerCliSession({
        mode: "open",
        appCid: FAKE_APP_CID,
        bundleCid: FAKE_INPUT_CID,
      });
      const closing2 = expect(
        reg.closeSession({
          sessionId: cliSession2.sessionId,
          save: true,
        }),
      ).rejects.toMatchObject({
        code: "SESSION_SAVE_UNCONFIRMED",
      });
      await new Promise((r) => setTimeout(r, 15));
      await reg.unregisterCliSession(cliSession2.sessionId, {
        saved: false,
        outputCid: null,
      });
      await closing2;

      // 5. IPAB_SESSION_IDLE_TIMEOUT_MS env parsing & browser client attach/detach/touch
      const origEnv = process.env.IPAB_SESSION_IDLE_TIMEOUT_MS;
      try {
        process.env.IPAB_SESSION_IDLE_TIMEOUT_MS = "2500";
        const envRegValid = new SessionRegistry({ stateDir });
        await envRegValid.shutdown();
        process.env.IPAB_SESSION_IDLE_TIMEOUT_MS = "not-a-number";
        const envRegInvalid = new SessionRegistry({ stateDir });
        await envRegInvalid.shutdown();
      } finally {
        if (origEnv === undefined) {
          delete process.env.IPAB_SESSION_IDLE_TIMEOUT_MS;
        } else {
          process.env.IPAB_SESSION_IDLE_TIMEOUT_MS = origEnv;
        }
      }

      // attachBrowserClient / detachBrowserClient / touchSessionActivity edge cases
      reg.attachBrowserClient("missing-session", "c1");
      await reg.detachBrowserClient("missing-session", "c1");
      reg.touchSessionActivity("missing-session");

      activeManaged = makeManagedApp({ outputCid: FAKE_INPUT_CID });
      activeClient = makeModernDownstreamClient({
        onCall: (name) => {
          if (name === "cancel") {
            activeManaged.finish({ outputCid: null });
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });
      // Replace tools with only "cancel" (no close, no session_suspend) to exercise cancel fallback
      const cancelOnlyClient = {
        ...activeClient.client,
        listTools: () =>
          Promise.resolve({
            tools: [
              {
                name: "cancel",
                description: "Cancel legacy session",
                inputSchema: { type: "object" as const, properties: {} },
              },
            ],
          }),
      };
      const regCancel = new SessionRegistry({
        stateDir,
        runHost: makeFakeRunHost([], "run-cancel-only"),
        graceMs: 120,
        resolveTarget: (x) => Promise.resolve(x),
        startManagedApp: () => activeManaged.app,
        createDownstreamClient: () => Promise.resolve(cancelOnlyClient),
      });
      const sc = await regCancel.openSession({
        target: FAKE_INPUT_CID,
        swarm: "local",
        openBrowser: false,
      });
      const sid = sc.session.sessionId;
      // Attach and detach browser client -> transitions active -> detached -> active
      regCancel.attachBrowserClient(sid, "bc-1");
      await regCancel.detachBrowserClient(sid, "unknown-bc");
      await regCancel.detachBrowserClient(sid, "bc-1");
      expect(regCancel.getSessionBrowserSnapshot(sid)?.status).toBe("detached");
      regCancel.attachBrowserClient(sid, "bc-2");
      expect(regCancel.getSessionBrowserSnapshot(sid)?.status).toBe("active");
      regCancel.touchSessionActivity(sid);

      // reportOpenSessionMetadata variants: missing confirmedCid, duplicate checkpoint, closed outcome, stale seq/rev
      expect(
        regCancel.reportOpenSessionMetadata("run-cancel-only", {
          sequence: 1,
          revision: 1,
          status: "open",
          inputCid: FAKE_INPUT_CID,
          dirty: true,
          changedFromInput: true,
          targetBaseCid: FAKE_INPUT_CID,
          checkpoint: { bundleCid: FAKE_SAVED_CID, revision: 1 },
        }),
      ).toBe(true);
      // Duplicate checkpoint + finished outcome
      expect(
        regCancel.reportOpenSessionMetadata("run-cancel-only", {
          sequence: 2,
          revision: 2,
          status: "open",
          inputCid: FAKE_INPUT_CID,
          confirmedCid: FAKE_SAVED_CID,
          dirty: false,
          changedFromInput: true,
          checkpoint: { bundleCid: FAKE_SAVED_CID, revision: 1 },
          outcome: {
            status: "finished",
            bundleCid: FAKE_SAVED_CID,
            revision: 2,
          },
        }),
      ).toBe(true);
      // Stale sequence and regressed revision rejected
      expect(
        regCancel.reportOpenSessionMetadata("run-cancel-only", {
          sequence: 2,
          revision: 3,
          status: "open",
          inputCid: FAKE_INPUT_CID,
          dirty: false,
          changedFromInput: false,
        }),
      ).toBe(false);
      expect(
        regCancel.reportOpenSessionMetadata("run-cancel-only", {
          sequence: 3,
          revision: 1,
          status: "open",
          inputCid: FAKE_INPUT_CID,
          dirty: false,
          changedFromInput: false,
        }),
      ).toBe(false);

      // Close with idle_timeout on cancel-only app invokes cancel fallback
      const cancelRes = await regCancel.closeSession({
        sessionId: sid,
        reason: "idle_timeout",
      });
      expect(cancelRes.status).toBe("finished");
      await regCancel.shutdown();

      // Legacy save: true unconfirmed exit variants (failed, interrupted, missing outputCid)
      for (const variant of [
        {
          code: 1,
          signal: null,
          exitCode: 1,
          outputCid: null,
          cancelled: false,
        },
        {
          code: null,
          signal: "SIGTERM" as NodeJS.Signals,
          exitCode: 143,
          outputCid: null,
          cancelled: false,
        },
        {
          code: 0,
          signal: null,
          exitCode: 0,
          outputCid: null,
          cancelled: false,
        },
        {
          code: 1,
          signal: null,
          exitCode: 1,
          outputCid: null,
          cancelled: true,
        },
      ]) {
        let resolveLegacyExit!: (exit: typeof variant) => void;
        const legacyExited = new Promise<typeof variant>((r) => {
          resolveLegacyExit = r;
        });
        const legacyApp: ManagedDaemonApp = {
          pid: 424243,
          ready: Promise.resolve({
            protocol: "ipab-open-v1",
            version: 1,
            appCid: FAKE_APP_CID,
            bundleCid: FAKE_INPUT_CID,
            interfaces: {
              mcp: {
                transport: "streamable-http",
                url: "http://127.0.0.1:0/mcp",
              },
            },
          }),
          exited: legacyExited,
          close: () => {
            resolveLegacyExit(variant);
            return Promise.resolve();
          },
          kill: () => {
            resolveLegacyExit(variant);
            return Promise.resolve();
          },
        };
        const legacyClient = {
          ...activeClient.client,
          listTools: () =>
            Promise.resolve({
              tools: [
                {
                  name: "finish",
                  description: "Legacy finish",
                  inputSchema: { type: "object" as const, properties: {} },
                },
                {
                  name: "cancel",
                  description: "Legacy cancel",
                  inputSchema: { type: "object" as const, properties: {} },
                },
              ],
            }),
          callTool: () => {
            resolveLegacyExit(variant);
            return Promise.resolve({
              content: [{ type: "text" as const, text: "done" }],
            });
          },
        };
        const regLegacy = new SessionRegistry({
          stateDir,
          runHost: makeFakeRunHost([], "run-legacy-unconfirmed"),
          graceMs: 120,
          resolveTarget: (x) => Promise.resolve(x),
          startManagedApp: () => legacyApp,
          createDownstreamClient: () => Promise.resolve(legacyClient),
        });
        const sl = await regLegacy.openSession({
          target: FAKE_INPUT_CID,
          swarm: "local",
          openBrowser: false,
        });
        await expect(
          regLegacy.closeSession({
            sessionId: sl.session.sessionId,
            save: true,
          }),
        ).rejects.toMatchObject({ code: "SESSION_SAVE_UNCONFIRMED" });
        await regLegacy.shutdown();
      }

      // CLI-origin session with downstream close tool exits cleanly when unregistered
      let cliCloseToolCalled = false;
      const cliDownstream = {
        ...activeClient.client,
        callTool: () => {
          cliCloseToolCalled = true;
          return Promise.resolve({
            content: [{ type: "text" as const, text: "closed" }],
            structuredContent: { status: "closed", bundleCid: FAKE_SAVED_CID },
          });
        },
      };
      const regCli = new SessionRegistry({
        stateDir,
        graceMs: 200,
        createDownstreamClient: () => Promise.resolve(cliDownstream),
      });
      const cliSess = await regCli.registerCliSession({
        mode: "open",
        appCid: FAKE_APP_CID,
        bundleCid: FAKE_INPUT_CID,
        mcpUrl: "http://127.0.0.1:0/mcp",
      });
      await regCli.inspectSession(cliSess.sessionId);
      const cliClosing = regCli.closeSession({ sessionId: cliSess.sessionId });
      await new Promise((r) => setTimeout(r, 15));
      await regCli.unregisterCliSession(cliSess.sessionId, {
        saved: true,
        outputCid: FAKE_SAVED_CID,
      });
      const cliClosed = await cliClosing;
      expect(cliCloseToolCalled).toBe(true);
      expect(cliClosed.outputCid).toBe(FAKE_SAVED_CID);
      await regCli.shutdown();

      // 6. createContext saveOpenDraft/getOpenDraft/clearOpenDraft validation & malformed-response guards
      let nextResponse: { value?: unknown; error?: string } = {};
      const customEmitter = new EventEmitter();
      const customPort: Port = {
        send(frame, cb) {
          cb(null);
          const req = frame as Request;
          queueMicrotask(() => {
            let reply: Reply;
            if (req.operation === "handshake") {
              reply = {
                version: 1,
                id: req.id,
                result: {
                  abiVersion: 1,
                  appCid: FAKE_APP_CID,
                  capabilities: ["channels", "open-session"],
                },
              };
            } else if (nextResponse.error !== undefined) {
              reply = { version: 1, id: req.id, error: nextResponse.error };
            } else {
              reply = { version: 1, id: req.id, result: nextResponse.value };
            }
            customEmitter.emit("message", reply);
          });
        },
        on(event, listener) {
          customEmitter.on(event, listener);
        },
        off(event, listener) {
          customEmitter.off(event, listener);
        },
      };

      const customCtx = createContext(customPort);
      await customCtx.initialize();
      const ctx = customCtx.context;

      // saveOpenDraft argument guards
      await expect(
        ctx.saveOpenDraft!({
          baseCid: "",
          draftCid: FAKE_DRAFT_CID,
          revision: 0,
        }),
      ).rejects.toThrow("non-empty baseCid");
      await expect(
        ctx.saveOpenDraft!({
          baseCid: FAKE_INPUT_CID,
          draftCid: "",
          revision: 0,
        }),
      ).rejects.toThrow("non-empty baseCid");
      await expect(
        ctx.saveOpenDraft!({
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          revision: -1,
        }),
      ).rejects.toThrow("non-empty baseCid");
      await expect(
        ctx.saveOpenDraft!({
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          revision: 1.5,
        }),
      ).rejects.toThrow("non-empty baseCid");

      // saveOpenDraft RPC error & malformed response guards
      nextResponse = { error: "save-rpc-failed" };
      await expect(
        ctx.saveOpenDraft!({
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          revision: 1,
        }),
      ).rejects.toThrow("save-rpc-failed");
      for (const badVal of [
        null,
        [],
        { status: "bad" },
        { status: "saved", draftPath: "" },
      ]) {
        nextResponse = { value: badVal };
        await expect(
          ctx.saveOpenDraft!({
            baseCid: FAKE_INPUT_CID,
            draftCid: FAKE_DRAFT_CID,
            revision: 1,
          }),
        ).rejects.toThrow("Invalid saveOpenDraft response");
      }

      // getOpenDraft RPC error, undefined, and malformed response guards
      nextResponse = { error: "get-rpc-failed" };
      await expect(ctx.getOpenDraft!()).rejects.toThrow("get-rpc-failed");
      nextResponse = { value: undefined };
      expect(await ctx.getOpenDraft!()).toBeNull();
      for (const badVal of [
        "not-object",
        [],
        { baseCid: FAKE_INPUT_CID },
        { baseCid: FAKE_INPUT_CID, draftCid: FAKE_DRAFT_CID },
        {
          baseCid: FAKE_INPUT_CID,
          draftCid: FAKE_DRAFT_CID,
          remoteCid: FAKE_INPUT_CID,
        },
      ]) {
        nextResponse = { value: badVal };
        await expect(ctx.getOpenDraft!()).rejects.toThrow(
          "Invalid getOpenDraft response",
        );
      }

      // clearOpenDraft RPC error guard
      nextResponse = { error: "clear-rpc-failed" };
      await expect(ctx.clearOpenDraft!()).rejects.toThrow("clear-rpc-failed");
      customCtx.close();

      // ContextHandler open-draft guards when callbacks are absent or args are invalid
      const bareHandler = new ContextHandler({
        store: {} as IpfsStore,
        owner: {} as Ownership,
        output: {} as OutputSpace,
        appCid: FAKE_APP_CID,
      });
      const sig = new AbortController().signal;
      await expect(
        bareHandler.handle("saveOpenDraft", {}, sig),
      ).rejects.toThrow("does not support open draft persistence");
      expect(await bareHandler.handle("getOpenDraft", null, sig)).toBeNull();
      expect(await bareHandler.handle("clearOpenDraft", null, sig)).toBeNull();

      const validDraftHandler = new ContextHandler({
        store: {} as IpfsStore,
        owner: {} as Ownership,
        output: {} as OutputSpace,
        appCid: FAKE_APP_CID,
        saveOpenDraft: () =>
          Promise.resolve({
            status: "saved",
            draftPath: "ipab://local/.ipab/drafts/x",
          }),
      });
      for (const badArgs of [
        { baseCid: "", draftCid: FAKE_DRAFT_CID, revision: 0 },
        { baseCid: FAKE_INPUT_CID, draftCid: "", revision: 0 },
        { baseCid: FAKE_INPUT_CID, draftCid: FAKE_DRAFT_CID, revision: -1 },
        { baseCid: FAKE_INPUT_CID, draftCid: FAKE_DRAFT_CID, revision: 1.5 },
      ]) {
        await expect(
          validDraftHandler.handle("saveOpenDraft", badArgs, sig),
        ).rejects.toThrow("non-empty baseCid");
      }

      // createContext handshake response validation guards
      for (const badHandshake of [
        null,
        { abiVersion: 99, appCid: FAKE_APP_CID, capabilities: [] },
        { abiVersion: 1, appCid: "", capabilities: [] },
        { abiVersion: 1, appCid: FAKE_APP_CID, capabilities: "not-array" },
        { abiVersion: 1, appCid: FAKE_APP_CID, capabilities: [123] },
      ]) {
        const em = new EventEmitter();
        const p: Port = {
          send(frame, cb) {
            cb(null);
            const req = frame as Request;
            queueMicrotask(() => {
              em.emit("message", {
                version: 1,
                id: req.id,
                result: badHandshake,
              });
            });
          },
          on(e, l) {
            em.on(e, l);
          },
          off(e, l) {
            em.off(e, l);
          },
        };
        const badCtx = createContext(p);
        await expect(badCtx.initialize()).rejects.toThrow();
        badCtx.close();
      }

      // 7. diagnostics-journal oversized entry truncation and write failure diagnostics
      const longStr = "x".repeat(3000);
      const big1 = recordDiagnosticEvent(stateDir, {
        observedAt: new Date().toISOString(),
        source: "daemon-hub",
        swarm: {
          alias: "a",
          url: "http://127.0.0.1:8787",
          owner: "o",
          swarmId: "s",
        },
        operation: "fs.mutate",
        status: "failed",
        path: `dir/${longStr}`,
        expectedCid: null,
        actualCid: null,
        seq: 1,
        headCid: null,
        code: "ERR",
        message: longStr,
        mergeEvidence: "explicit",
      });
      expect(big1?.mergeEvidence).toBe("explicit");
      const big2 = recordDiagnosticEvent(stateDir, {
        observedAt: new Date().toISOString(),
        source: "daemon-hub",
        swarm: {
          alias: null,
          url: "http://127.0.0.1:8787",
          owner: "o",
          swarmId: null,
        },
        operation: "fs.mutate",
        status: "failed",
        path: null,
        expectedCid: null,
        actualCid: null,
        seq: null,
        headCid: null,
        code: null,
        message: "m".repeat(4000),
      });
      expect(big2?.path).toBeNull();
      const blockerFile = join(workDir, "not-a-dir");
      await writeFile(blockerFile, "file");
      const diagMessages: string[] = [];
      expect(
        recordDiagnosticEvent(
          blockerFile,
          {
            observedAt: new Date().toISOString(),
            source: "daemon-hub",
            swarm: { alias: null, url: null, owner: null, swarmId: null },
            operation: "fs.mutate",
            status: "failed",
            path: null,
            expectedCid: null,
            actualCid: null,
            seq: null,
            headCid: null,
            code: null,
            message: "fail",
          },
          { onDiagnostic: (m) => diagMessages.push(m) },
        ),
      ).toBeNull();
      expect(diagMessages.length).toBeGreaterThan(0);

      await reg.shutdown();
    });
  },
);

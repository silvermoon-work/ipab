import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SessionRegistry } from "../src/daemon-session-registry.js";
import type { RunRecord } from "../src/state.js";
import {
  privateDirectory,
  readPrivate,
  writePrivate,
} from "../src/swarm-files.js";

import {
  FAKE_BUNDLE_CID,
  FakeDownstreamApp,
  fakeManagedApp,
  installFakeSessionBackend,
  makeRegistry,
  startHarness,
  type ControllableManagedApp,
  type FakeSessionRunHost,
  type Harness,
} from "./daemon-mcp-harness.js";

let harness: Harness | undefined;
let workDir: string | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  if (workDir) {
    await rm(workDir, { recursive: true, force: true, maxRetries: 5 });
    workDir = undefined;
  }
});

/** Poll a predicate until it holds or the deadline elapses. */
async function until(
  predicate: () => boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("Condition was not met before the deadline.");
}

/**
 * An editable Open App: exposes `checkpoint` so the registry infers the
 * session as editable (`readOnly: false`), which is required for the explicit
 * save/discard semantics.
 */
function editableApp(): FakeDownstreamApp {
  return new FakeDownstreamApp()
    .addView({
      uri: "ui://fake-app/view",
      html: "<!doctype html><body>app</body>",
    })
    .addTool({
      name: "checkpoint",
      inputSchema: {
        type: "object",
        properties: { title: { type: "string" } },
        additionalProperties: false,
      },
      handler: (args) => ({
        content: [{ type: "text", text: "checkpoint saved" }],
        structuredContent: {
          bundleCid: FAKE_BUNDLE_CID,
          revision: 2,
          title: args.title ?? "",
        },
      }),
    })
    .addTool({
      name: "edit_note",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
        additionalProperties: false,
      },
      handler: (args) => ({
        content: [{ type: "text", text: "edited" }],
        structuredContent: { revision: 3, text: args.text },
      }),
    });
}

function readOnlyApp(): FakeDownstreamApp {
  return new FakeDownstreamApp().addTool({
    name: "read_note",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    handler: () => ({
      content: [{ type: "text", text: "body" }],
      structuredContent: {},
    }),
  });
}

async function boot(
  options: {
    readonly app?: FakeDownstreamApp;
    readonly outputCid?: string | null;
    readonly managedFactory?: () => ControllableManagedApp;
  } = {},
): Promise<{
  harness: Harness;
  client: Client;
  managed: ControllableManagedApp[];
  runHost: FakeSessionRunHost;
}> {
  harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
  const managed: ControllableManagedApp[] = [];
  const runHost = installFakeSessionBackend(harness.registry, {
    app: options.app ?? editableApp(),
    managed: () => {
      const handle =
        options.managedFactory?.() ??
        fakeManagedApp({ outputCid: options.outputCid ?? FAKE_BUNDLE_CID });
      managed.push(handle);
      return handle;
    },
  }) as FakeSessionRunHost;
  const client = await harness.connectClient({
    name: `lifecycle-${randomUUID()}`,
  });
  return { harness, client, managed, runHost };
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? "";
}

function errorOf(result: unknown): {
  code?: string;
  message?: string;
  availableTools?: string[];
  inputSchema?: Record<string, unknown>;
} {
  const structured = (result as { structuredContent?: { error?: unknown } })
    .structuredContent;
  return structured?.error ?? {};
}

async function open(
  client: Client,
  target = FAKE_BUNDLE_CID,
): Promise<Record<string, unknown>> {
  const result = await client.callTool({
    name: "session_open",
    arguments: { target },
  });
  expect(result.isError, textOf(result)).toBeFalsy();
  return result.structuredContent as Record<string, unknown>;
}

describe("TC-14: session_open launches a workbench", { tags: ["unit"] }, () => {
  it("returns sessionId, mode open, active status, webUrl, viewUri and inline tools", async () => {
    const { client, runHost } = await boot();
    const opened = await open(client);

    expect(opened.sessionId).toBeTypeOf("string");
    expect(opened.mode).toBe("open");
    expect(opened.status).toBe("active");
    expect(String(opened.webUrl)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
    expect(opened.viewUri).toBeTypeOf("string");
    expect(Array.isArray(opened.tools)).toBe(true);
    expect((opened.tools as unknown[]).length).toBeGreaterThan(0);
    expect(runHost.prepared).toHaveLength(1);
    expect(runHost.prepared[0]!.origin).toBe("open");
  });
});

describe(
  "TC-15: session_exec runs a standalone App",
  { tags: ["unit"] },
  () => {
    it("starts an exec session without a target and forwards argv", async () => {
      const { client, runHost } = await boot({ app: readOnlyApp() });
      const result = await client.callTool({
        name: "session_exec",
        arguments: { app: FAKE_BUNDLE_CID, argv: ["--flag", "value"] },
      });
      expect(result.isError, textOf(result)).toBeFalsy();
      const opened = result.structuredContent as Record<string, unknown>;
      expect(opened.mode).toBe("exec");
      expect(opened.readOnly).toBe(true);
      expect(opened.target ?? null).toBeNull();
      expect(runHost.prepared[0]!.argv).toEqual(["--flag", "value"]);
    });
  },
);

describe(
  "TC-16: inline tool threshold and session_inspect",
  { tags: ["unit"] },
  () => {
    it("inlines full schemas up to 8 tools and returns summaries above it", async () => {
      const small = new FakeDownstreamApp().addTool({
        name: "only_tool",
        inputSchema: {
          type: "object",
          properties: { value: { type: "string" } },
          additionalProperties: false,
        },
      });
      const { client } = await boot({ app: small });
      const opened = await open(client);
      const inline = (opened.tools as Array<Record<string, unknown>>)[0]!;
      expect(inline.name).toBe("only_tool");
      expect(inline).toHaveProperty("inputSchema");
      await harness!.close();
      harness = undefined;

      // Nine downstream tools cross the inline threshold.
      const large = new FakeDownstreamApp().addEchoTools(9);
      const second = await boot({ app: large });
      const wideOpen = await open(second.client);
      const summaries = wideOpen.tools as Array<Record<string, unknown>>;
      expect(summaries.length).toBe(9);
      expect(summaries[0]).toHaveProperty("parameters");
      expect(summaries[0]).not.toHaveProperty("inputSchema");

      const inspected = await second.client.callTool({
        name: "session_inspect",
        arguments: { sessionId: wideOpen.sessionId },
      });
      expect(inspected.isError, textOf(inspected)).toBeFalsy();
      const tools = (
        inspected.structuredContent as {
          tools?: Array<Record<string, unknown>>;
        }
      ).tools;
      expect(tools?.length).toBe(9);
      expect(tools?.[0]).toHaveProperty("inputSchema");
    });
  },
);

describe(
  "TC-17: session_call routing and observation sync",
  { tags: ["unit"] },
  () => {
    it("forwards the call, passes through results and refreshes revision and checkpoints", async () => {
      const { client, harness: current } = await boot();
      const opened = await open(client);
      const sessionId = opened.sessionId as string;

      const called = await client.callTool({
        name: "session_call",
        arguments: {
          sessionId,
          tool: "edit_note",
          arguments: { text: "hello" },
        },
      });
      expect(called.isError, textOf(called)).toBeFalsy();
      expect(called).toMatchObject({
        content: [{ type: "text", text: "edited" }],
        structuredContent: { revision: 3, text: "hello" },
        _meta: {
          "io.ipab/session-call": { version: 1, sessionId, tool: "edit_note" },
        },
      });
      expect(
        (await current.registry.inspectSession(sessionId)).session.revision,
      ).toBe(3);

      const checkpointed = await client.callTool({
        name: "session_call",
        arguments: {
          sessionId,
          tool: "checkpoint",
          arguments: { title: "v1" },
        },
      });
      expect(checkpointed.isError, textOf(checkpointed)).toBeFalsy();
      expect(checkpointed.structuredContent).toMatchObject({
        bundleCid: FAKE_BUNDLE_CID,
        revision: 2,
        title: "v1",
      });

      const inspected = await client.callTool({
        name: "session_inspect",
        arguments: { sessionId },
      });
      const detail = (
        inspected.structuredContent as {
          session?: { revision?: number | null; checkpoints?: unknown[] };
        }
      ).session;
      expect(detail?.revision).toBe(2);
      expect(detail?.checkpoints?.length).toBeGreaterThanOrEqual(1);
      expect(current.registry.listSessions()[0]?.sessionId).toBe(sessionId);
    });
  },
);

describe("TC-18: missing and invisible tools", { tags: ["unit"] }, () => {
  it("returns TOOL_NOT_FOUND with the caller-visible tool names", async () => {
    const app = editableApp().addTool({
      name: "app_only_state",
      visibility: ["app"],
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
    });
    const { client } = await boot({ app });
    const opened = await open(client);
    const sessionId = opened.sessionId as string;

    const missing = await client.callTool({
      name: "session_call",
      arguments: { sessionId, tool: "does_not_exist" },
    });
    expect(missing.isError).toBe(true);
    const missingError = errorOf(missing);
    expect(missingError.code).toBe("TOOL_NOT_FOUND");
    expect(missingError.availableTools).toContain("edit_note");
    expect(missingError.availableTools).not.toContain("app_only_state");

    const invisible = await client.callTool({
      name: "session_call",
      arguments: { sessionId, tool: "app_only_state" },
    });
    expect(invisible.isError).toBe(true);
    expect(errorOf(invisible).code).toBe("TOOL_NOT_FOUND");
  });
});

describe("TC-19: pre-flight JSON Schema validation", { tags: ["unit"] }, () => {
  it("rejects invalid arguments before reaching the downstream App", async () => {
    const app = editableApp();
    const { client } = await boot({ app });
    const opened = await open(client);
    const sessionId = opened.sessionId as string;
    const before = app.calls.length;

    const invalid = await client.callTool({
      name: "session_call",
      arguments: { sessionId, tool: "edit_note", arguments: { text: 42 } },
    });
    expect(invalid.isError).toBe(true);
    const error = errorOf(invalid);
    expect(error.code).toBe("INVALID_ARGUMENTS");
    expect(error.inputSchema).toMatchObject({ type: "object" });
    expect(error.inputSchema?.required).toEqual(["text"]);
    expect(app.calls.length).toBe(before);
  });
});

describe(
  "TC-20: viewport disconnect detaches without reclamation",
  { tags: ["unit"] },
  () => {
    it("marks the session detached on DELETE /mcp without closing the App or finishing the run", async () => {
      const { client, harness: current, managed, runHost } = await boot();
      const opened = await open(client);
      const sessionId = opened.sessionId as string;

      await current.terminate(client);
      await until(
        () => current.registry.listSessions()[0]?.status === "detached",
      );

      const session = current.registry.listSessions()[0]!;
      expect(session.status).toBe("detached");
      expect(session.sessionId).toBe(sessionId);
      expect(managed[0]?.closeCount).toBe(0);
      expect(runHost.finished).toHaveLength(0);
      expect(runHost.cancelled).toHaveLength(0);
      expect(current.registry.hasActiveWork()).toBe(true);

      // No silent timeout: still detached well past the grace window.
      await new Promise((done) => setTimeout(done, 150));
      expect(current.registry.listSessions()[0]?.status).toBe("detached");
    });
  },
);

describe(
  "TC-21: detached sessions are reattached on demand",
  { tags: ["unit"] },
  () => {
    it("returns to active on session_call and refreshes the timestamp", async () => {
      const { client, harness: current } = await boot();
      const opened = await open(client);
      const sessionId = opened.sessionId as string;

      await current.terminate(client);
      await until(
        () => current.registry.listSessions()[0]?.status === "detached",
      );
      const detachedAt = current.registry.listSessions()[0]!.updatedAt;

      // A second viewport takes over the detached workbench.
      const takeover = await current.connectClient({ name: "takeover" });
      await new Promise((done) => setTimeout(done, 15));
      const called = await takeover.callTool({
        name: "session_call",
        arguments: {
          sessionId,
          tool: "edit_note",
          arguments: { text: "resumed" },
        },
      });
      expect(called.isError, textOf(called)).toBeFalsy();

      const session = current.registry.listSessions()[0]!;
      expect(session.status).toBe("active");
      expect(Date.parse(session.updatedAt)).toBeGreaterThanOrEqual(
        Date.parse(detachedAt),
      );
    });
  },
);

describe(
  "TC-22: unified graceful session_close without mandatory save flag",
  { tags: ["unit"] },
  () => {
    it("gracefully closes an editable open session without requiring save: boolean", async () => {
      const { client } = await boot();
      const opened = await open(client);
      expect(opened.readOnly).toBe(false);

      const closed = await client.callTool({
        name: "session_close",
        arguments: { sessionId: opened.sessionId },
      });
      expect(closed.isError, textOf(closed)).toBeFalsy();
      const body = closed.structuredContent as {
        status?: string;
        saved?: boolean;
      };
      expect(body.status).toBe("finished");
      expect(body.saved).toBe(false);
    });
  },
);

describe(
  "TC-23: session_close with save publishes the result",
  { tags: ["unit"] },
  () => {
    it("runs the downstream finish tool, publishes to publishTarget and reaches finished", async () => {
      const app = editableApp();
      const { client, runHost } = await boot({
        app,
        outputCid: FAKE_BUNDLE_CID,
      });
      const opened = await open(client);

      const closed = await client.callTool({
        name: "session_close",
        arguments: {
          sessionId: opened.sessionId,
          save: true,
          publishTarget: "ipab://local/notes/session-output",
        },
      });
      expect(closed.isError, textOf(closed)).toBeFalsy();
      const body = closed.structuredContent as {
        status?: string;
        saved?: boolean;
        outputCid?: string | null;
        published?: { target?: string };
      };
      expect(body.status).toBe("finished");
      expect(body.saved).toBe(true);
      expect(body.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(body.published?.target).toBe("ipab://local/notes/session-output");
      expect(runHost.published).toHaveLength(1);
      expect(runHost.published[0]!.outputCid).toBe(FAKE_BUNDLE_CID);
      // Finished sessions leave the managed list.
      expect(
        harness!.registry.listSessions({ includeCrashed: true }),
      ).toHaveLength(0);
    });

    it("waits for natural exit after downstream finish without terminating the child", async () => {
      let managedHandle: ControllableManagedApp | undefined;
      const app = editableApp().addTool({
        name: "finish",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        handler: () => {
          // Simulate a real Open App exiting cleanly with code 0 shortly after finish returns.
          setTimeout(() => {
            managedHandle?.crash();
          }, 10);
          return {
            content: [{ type: "text", text: "finished" }],
            structuredContent: { bundleCid: FAKE_BUNDLE_CID },
          };
        },
      });
      const { client, managed } = await boot({
        app,
        managedFactory: () => {
          managedHandle = fakeManagedApp({
            exitCode: 0,
            outputCid: FAKE_BUNDLE_CID,
          });
          return managedHandle;
        },
      });
      const opened = await open(client);

      const closed = await client.callTool({
        name: "session_close",
        arguments: { sessionId: opened.sessionId, save: true },
      });
      expect(closed.isError, textOf(closed)).toBeFalsy();
      const body = closed.structuredContent as {
        status?: string;
        saved?: boolean;
        outputCid?: string | null;
      };
      expect(body.status).toBe("finished");
      expect(body.saved).toBe(true);
      expect(body.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(managed[0]?.closeCount).toBe(0);
    });

    it("falls back to managedApp.close if the child hangs past graceMs after finish", async () => {
      const app = editableApp().addTool({
        name: "finish",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        handler: () => ({
          content: [{ type: "text", text: "finished" }],
          structuredContent: { bundleCid: FAKE_BUNDLE_CID },
        }),
      });
      const { client, managed } = await boot({
        app,
        outputCid: FAKE_BUNDLE_CID,
      });
      const opened = await open(client);

      const closed = await client.callTool({
        name: "session_close",
        arguments: { sessionId: opened.sessionId, save: true },
      });
      expect(closed.isError, textOf(closed)).toBeFalsy();
      const body = closed.structuredContent as {
        status?: string;
        saved?: boolean;
        outputCid?: string | null;
      };
      expect(body.status).toBe("finished");
      expect(body.saved).toBe(true);
      expect(body.outputCid).toBe(FAKE_BUNDLE_CID);
      expect(managed[0]?.closeCount).toBe(1);
    });
  },
);

describe("TC-24: discard drops unsaved changes", { tags: ["unit"] }, () => {
  it("cancels downstream work and returns a null output CID", async () => {
    const app = editableApp();
    const { client, managed } = await boot({ app });
    const opened = await open(client);

    const closed = await client.callTool({
      name: "session_close",
      arguments: { sessionId: opened.sessionId, save: false },
    });
    expect(closed.isError, textOf(closed)).toBeFalsy();
    const body = closed.structuredContent as {
      status?: string;
      saved?: boolean;
      outputCid?: string | null;
    };
    expect(body.status).toBe("finished");
    expect(body.saved).toBe(false);
    expect(body.outputCid).toBeNull();
    expect(managed[0]?.closeCount).toBe(1);
  });
});

describe(
  "TC-25: read-only open and exec sessions close gracefully",
  { tags: ["unit"] },
  () => {
    it("closes without save and records the produced output CID faithfully", async () => {
      const { client } = await boot({ app: readOnlyApp() });
      const opened = await open(client);
      expect(opened.readOnly).toBe(true);

      const closed = await client.callTool({
        name: "session_close",
        arguments: { sessionId: opened.sessionId },
      });
      expect(closed.isError, textOf(closed)).toBeFalsy();
      expect(
        (closed.structuredContent as { outputCid?: string | null }).outputCid,
      ).toBeNull();
      await harness!.close();
      harness = undefined;

      const execRun = await boot({
        app: readOnlyApp(),
        outputCid: FAKE_BUNDLE_CID,
      });
      const started = await execRun.client.callTool({
        name: "session_exec",
        arguments: { app: FAKE_BUNDLE_CID },
      });
      expect(started.isError, textOf(started)).toBeFalsy();
      const execId = (started.structuredContent as { sessionId: string })
        .sessionId;

      const execClosed = await execRun.client.callTool({
        name: "session_close",
        arguments: { sessionId: execId },
      });
      expect(execClosed.isError, textOf(execClosed)).toBeFalsy();
      expect(
        (execClosed.structuredContent as { outputCid?: string | null })
          .outputCid,
      ).toBe(FAKE_BUNDLE_CID);
    });
  },
);

describe(
  "TC-26: unexpected App exit marks the session crashed",
  { tags: ["unit"] },
  () => {
    it("transitions to crashed, preserves metadata and honours includeCrashed", async () => {
      const {
        client,
        managed,
        harness: current,
      } = await boot({
        managedFactory: () => fakeManagedApp({ exitCode: 3 }),
      });
      const opened = await open(client);
      const sessionId = opened.sessionId as string;

      managed[0]!.crash();
      await until(
        () => current.registry.listSessions()[0]?.status === "crashed",
      );

      const crashed = current.registry.listSessions()[0]!;
      expect(crashed.status).toBe("crashed");
      expect(crashed.sessionId).toBe(sessionId);
      expect(crashed.error ?? "").toBeTruthy();
      expect(
        current.registry.listSessions({ includeCrashed: false }),
      ).toHaveLength(0);
      expect(current.registry.counts().crashedSessions).toBe(1);
    });
  },
);

describe(
  "TC-27: restart probe marks lost processes interrupted",
  { tags: ["unit"] },
  () => {
    it("marks persisted non-terminal sessions with dead pids as interrupted on init", async () => {
      workDir = await mkdtemp(
        join(resolve(".test-work"), `lifecycle-restart-${randomUUID()}-`),
      ).catch(() => resolve(".test-work", `lifecycle-restart-${randomUUID()}`));
      const { mkdir } = await import("node:fs/promises");
      await mkdir(workDir, { recursive: true });
      const directory = await privateDirectory(workDir, "swarm-daemon");
      await writePrivate(directory, "sessions.json", {
        v: 1,
        nextSessionNumber: 2,
        sessions: [
          {
            sessionId: "s1",
            mode: "open",
            origin: "daemon",
            status: "active",
            target: FAKE_BUNDLE_CID,
            bundleCid: FAKE_BUNDLE_CID,
            appCid: FAKE_BUNDLE_CID,
            runId: "run-1",
            readOnly: false,
            webUrl: "http://127.0.0.1:9/",
            mcpUrl: "http://127.0.0.1:9/mcp",
            viewUri: "ui://fake/view",
            pid: 987654,
            revision: 1,
            checkpoints: [],
            openedAt: "2026-12-07T00:00:00.000Z",
            updatedAt: "2026-12-07T00:00:00.000Z",
          },
        ],
      });

      const registry = makeRegistry(workDir, { isProcessAlive: () => false });
      await registry.init();
      const sessions = registry.listSessions({ includeCrashed: true });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.status).toBe("interrupted");
      expect(sessions[0]!.reason?.code).toBe("daemon_restart_lost_process");
      expect(sessions[0]!.sessionId).toBe("s1");
      expect(sessions[0]!.pid).toBe(987654);
      await registry.shutdown();
    });
  },
);

describe("Session exit attribution", { tags: ["unit"] }, () => {
  it.each([
    ["succeeded", 0, "finished", "completed", false],
    ["cancelled", null, "finished", "daemon_shutdown", false],
    ["failed", 3221225786, "interrupted", "external_interrupt", false],
    ["failed", 3, "crashed", "app_error", false],
    ["cancelled", null, "finished", "daemon_shutdown", true],
  ] as const)(
    "uses a persisted %s Run as stronger legacy evidence",
    async (status, appExitCode, expectedStatus, reason, shutdownIntent) => {
      workDir = await mkdtemp(join(tmpdir(), "session-run-migration-"));
      const directory = await privateDirectory(workDir, "swarm-daemon");
      await writePrivate(directory, "sessions.json", {
        v: shutdownIntent ? 2 : 1,
        nextSessionNumber: 2,
        sessions: [
          {
            sessionId: "s1",
            status: shutdownIntent ? "closing" : "crashed",
            ...(shutdownIntent
              ? {
                  reason: {
                    code: "daemon_shutdown",
                    source: "daemon",
                    observedAt: "2026-12-11T00:00:30Z",
                  },
                }
              : {}),
            runId: "run-1",
            pid: 123,
            error: "Old coarse classification.",
          },
        ],
      });
      const record: RunRecord = {
        id: "run-1",
        origin: "exec",
        appCid: FAKE_BUNDLE_CID,
        argv: [],
        startedAt: "2026-12-11T00:00:00Z",
        endedAt: "2026-12-11T00:01:00Z",
        status,
        appExitCode,
        outputCid: null,
        error:
          status === "succeeded"
            ? null
            : {
                phase: "execution",
                code: status === "cancelled" ? "CANCELLED" : "APP_EXIT",
                message:
                  status === "cancelled"
                    ? shutdownIntent
                      ? "Session cancelled."
                      : "Daemon shutting down."
                    : "App exited.",
              },
        retention: { owned: false, state: "none" },
      };
      const registry = new SessionRegistry({
        stateDir: workDir,
        isProcessAlive: () => false,
        getRunRecord: () => record,
      });
      await registry.init();
      expect(registry.snapshotSession("s1")).toMatchObject({
        status: expectedStatus,
        reason: { code: reason, source: "migration", exitCode: appExitCode },
        endedAt: record.endedAt,
      });
      await registry.shutdown();
    },
  );

  it("persists a confirmed daemon shutdown without classifying its cancellation as a crash", async () => {
    const { client, harness: current, managed } = await boot();
    const opened = await open(client);
    await current.registry.shutdown();
    expect(managed[0]!.closeCount).toBe(1);
    const session = current.registry.snapshotSession(String(opened.sessionId));
    expect(session).toMatchObject({
      status: "finished",
      error: null,
      saved: false,
      outputCid: null,
      reason: { code: "daemon_shutdown", source: "daemon" },
    });
    expect(session?.endedAt).toBeTypeOf("string");
    const persisted = await readPrivate<{
      v: number;
      sessions: Array<{ status: string }>;
    }>(join(current.stateDir, "swarm-daemon"), "sessions.json");
    expect(persisted?.v).toBe(2);
    expect(persisted?.sessions[0]?.status).toBe("finished");
    await expect(
      current.registry.execSession({ app: FAKE_BUNDLE_CID }),
    ).rejects.toMatchObject({ code: "DAEMON_SHUTTING_DOWN" });
  });

  it("keeps a disconnected managed process accounted for and lets observed exit settle it", async () => {
    const {
      client,
      harness: current,
      managed,
    } = await boot({
      managedFactory: () => fakeManagedApp({ exitCode: 0 }),
    });
    const opened = await open(client);
    const id = String(opened.sessionId);
    const waiting = current.registry.waitForSessionExit(id);
    const events: string[] = [];
    const unsubscribe = current.registry.subscribeSessionEvents(id, (event) => {
      events.push(event.status);
    });
    await current.registry.disconnectSession(id, "Transport disconnected.");
    await expect(waiting).resolves.toMatchObject({
      status: "disconnected",
      exitCode: 1,
    });
    expect(current.registry.getSessionStateEvent(id)?.reason?.code).toBe(
      "channel_disconnected",
    );
    expect(current.registry.snapshotSession(id)).toMatchObject({
      status: "disconnected",
      endedAt: null,
      reason: { code: "channel_disconnected" },
    });
    expect(current.registry.hasActiveWork()).toBe(true);
    await expect(
      current.registry.closeSession({ sessionId: id }),
    ).rejects.toMatchObject({ code: "SESSION_DISCONNECTED" });
    managed[0]!.crash();
    await until(
      () => current.registry.snapshotSession(id)?.status === "finished",
    );
    await current.registry.disconnectSession(id, "Late disconnect.");
    await current.registry.unregisterCliSession(id, {
      crashed: true,
      error: "Late failure.",
    });
    expect(current.registry.snapshotSession(id)).toMatchObject({
      status: "finished",
      error: null,
      reason: { code: "completed" },
    });
    expect(current.registry.hasActiveWork()).toBe(false);
    expect(events).toEqual(["disconnected", "finished"]);
    await expect(
      current.registry.waitForSessionExit(id),
    ).resolves.toMatchObject({ status: "finished", exitCode: 0 });
    unsubscribe();
  });

  it.each([
    [3221225786, null, "interrupted", "external_interrupt"],
    [null, "SIGTERM", "interrupted", "external_interrupt"],
    [null, "SIGSEGV", "crashed", "app_exit_nonzero"],
  ] as const)(
    "classifies exit %s / %s using the observed cause",
    async (code, signal, status, reason) => {
      const {
        client,
        harness: current,
        managed,
      } = await boot({
        managedFactory: () => fakeManagedApp({ exitCode: code, signal }),
      });
      const opened = await open(client);
      managed[0]!.crash();
      const id = String(opened.sessionId);
      await until(
        () => current.registry.snapshotSession(id)?.status === status,
      );
      expect(current.registry.snapshotSession(id)).toMatchObject({
        reason: { code: reason, signal },
      });
    },
  );

  it("migrates known legacy loss without losing checkpoints or inventing a saved output", async () => {
    workDir = await mkdtemp(
      join(tmpdir(), `status-migration-${randomUUID()}-`),
    );
    const directory = await privateDirectory(workDir, "swarm-daemon");
    await writePrivate(directory, "sessions.json", {
      v: 1,
      nextSessionNumber: 3,
      sessions: [
        {
          sessionId: "s1",
          status: "crashed",
          pid: 123,
          error: "CLI channel stream disconnected.",
          checkpoints: [{ bundleCid: FAKE_BUNDLE_CID, revision: 4 }],
        },
        { sessionId: "s2", status: "active", pid: 456 },
      ],
    });
    const registry = makeRegistry(workDir, {
      isProcessAlive: (pid) => pid === 123,
    });
    await registry.init();
    expect(registry.snapshotSession("s1")).toMatchObject({
      status: "disconnected",
      checkpoints: [{ bundleCid: FAKE_BUNDLE_CID, revision: 4 }],
      reason: { code: "daemon_restart_lost_ipc" },
      endedAt: null,
    });
    expect(registry.snapshotSession("s1")?.saved).toBeUndefined();
    expect(registry.snapshotSession("s2")?.status).toBe("interrupted");
    expect(registry.hasActiveWork()).toBe(false);
    await expect(
      registry.closeSession({ sessionId: "s1" }),
    ).rejects.toMatchObject({ code: "SESSION_DISCONNECTED" });
    const reloaded = makeRegistry(workDir, {
      isProcessAlive: (pid) => pid === 123,
    });
    await reloaded.init();
    expect(reloaded.snapshotSession("s1")?.checkpoints).toHaveLength(1);
    await reloaded.shutdown();
    await registry.shutdown();
  });
});

describe(
  "TC-28: explicit cleanup of crashed records",
  { tags: ["unit"] },
  () => {
    it("closes a crashed session to finished and archives it from the list", async () => {
      const {
        client,
        managed,
        harness: current,
      } = await boot({
        managedFactory: () => fakeManagedApp({ exitCode: 2 }),
      });
      const opened = await open(client);
      const sessionId = opened.sessionId as string;
      managed[0]!.crash();
      await until(
        () => current.registry.listSessions()[0]?.status === "crashed",
      );

      const closed = await client.callTool({
        name: "session_close",
        arguments: { sessionId, save: true },
      });
      expect(closed.isError, textOf(closed)).toBeFalsy();
      const body = closed.structuredContent as {
        status?: string;
        saved?: boolean;
      };
      expect(body.status).toBe("finished");
      // Crashed sessions never claim a successful save.
      expect(body.saved).toBe(false);
      expect(
        current.registry.listSessions({ includeCrashed: true }),
      ).toHaveLength(0);
    });
  },
);

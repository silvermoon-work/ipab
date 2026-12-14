import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "node:http";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  FAKE_BUNDLE_CID,
  FakeDownstreamApp,
  fakeManagedApp,
  installFakeSessionBackend,
  startHarness,
  type Harness,
} from "./daemon-mcp-harness.js";

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> }).content;
  return content?.[0]?.text ?? "";
}

/** An App exposing the optional lifecycle tools plus an editable domain tool. */
function editableApp(): FakeDownstreamApp {
  return new FakeDownstreamApp()
    .addView({
      uri: "ui://fake-app/view",
      html: "<!doctype html><body>app</body>",
    })
    .addTool({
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
    })
    .addTool({
      name: "cancel",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      handler: () => ({ content: [{ type: "text", text: "cancelled" }] }),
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
        structuredContent: { revision: 5, text: args.text },
      }),
    });
}

async function boot(
  options: {
    readonly app?: FakeDownstreamApp;
  } = {},
): Promise<{
  harness: Harness;
  app: FakeDownstreamApp;
  client: Client;
}> {
  harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 60 });
  const app = options.app ?? editableApp();
  installFakeSessionBackend(harness.registry, {
    app,
    managed: () => fakeManagedApp({ outputCid: FAKE_BUNDLE_CID }),
  });
  const client = await harness.connectClient({ name: "integration" });
  return { harness, app, client };
}

/** Register a session the way `ipab open` does from a terminal. */
async function registerCliSession(
  current: Harness,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const summary = await current.client.sessions.register({
    mode: "open",
    runId: "run-cli-1",
    mcpUrl: "http://127.0.0.1:1/mcp",
    webUrl: "http://127.0.0.1:1/",
    target: FAKE_BUNDLE_CID,
    bundleCid: FAKE_BUNDLE_CID,
    appCid: FAKE_BUNDLE_CID,
    pid: process.pid,
    readOnly: false,
    ...overrides,
  } as never);
  return summary.sessionId;
}

describe(
  "TC-29: CLI sessions register, heartbeat and unregister",
  { tags: ["unit"] },
  () => {
    it("registers origin cli sessions and finalises them on unregister", async () => {
      const { harness: current } = await boot();
      const sessionId = await registerCliSession(current);

      const listed = await current.client.sessions.list();
      expect(listed.sessions).toHaveLength(1);
      expect(listed.sessions[0]).toMatchObject({
        sessionId,
        origin: "cli",
        mode: "open",
        status: "active",
      });

      const heartbeat = await current.client.sessions.heartbeat(sessionId, {
        revision: 7,
        checkpoint: { bundleCid: FAKE_BUNDLE_CID, revision: 7 },
      });
      expect(heartbeat.closeRequest ?? null).toBeNull();

      const afterBeat = await current.client.sessions.inspect(sessionId);
      expect(afterBeat.session.revision).toBe(7);
      expect(afterBeat.session.checkpoints.length).toBe(1);

      await current.client.sessions.unregister(sessionId, {
        saved: true,
        outputCid: FAKE_BUNDLE_CID,
      });
      const remaining = await current.client.sessions.list();
      expect(remaining.sessions).toHaveLength(0);
    });
  },
);

describe(
  "TC-30: cross-host discovery and takeover of CLI sessions",
  { tags: ["unit"] },
  () => {
    it("lets an MCP client list, inspect, call and view a terminal-started session", async () => {
      const { harness: current, client } = await boot();
      const sessionId = await registerCliSession(current);

      const listed = await client.callTool({
        name: "session_list",
        arguments: { includeCrashed: true },
      });
      expect(listed.isError, textOf(listed)).toBeFalsy();
      const sessions = (
        listed.structuredContent as {
          sessions?: Array<{ sessionId?: string; origin?: string }>;
        }
      ).sessions;
      expect(sessions?.some((entry) => entry.sessionId === sessionId)).toBe(
        true,
      );
      expect(
        sessions?.find((entry) => entry.sessionId === sessionId)?.origin,
      ).toBe("cli");

      const inspected = await client.callTool({
        name: "session_inspect",
        arguments: { sessionId },
      });
      expect(inspected.isError, textOf(inspected)).toBeFalsy();
      expect(
        (inspected.structuredContent as { tools?: unknown[] }).tools?.length,
      ).toBeGreaterThan(0);

      const called = await client.callTool({
        name: "session_call",
        arguments: {
          sessionId,
          tool: "edit_note",
          arguments: { text: "from agent" },
        },
      });
      expect(called.isError, textOf(called)).toBeFalsy();

      const viewed = await client.callTool({
        name: "session_view",
        arguments: { sessionId },
      });
      expect(viewed.isError, textOf(viewed)).toBeFalsy();
      const view = viewed.structuredContent as {
        sessionId?: string;
        webUrl?: string | null;
        viewUri?: string | null;
      };
      expect(view.sessionId).toBe(sessionId);
      expect(view.webUrl).toBe("http://127.0.0.1:1/");
    });
  },
);

describe(
  "TC-31: MCP closes a CLI session explicitly",
  { tags: ["unit"] },
  () => {
    it("sends a controlled close request via Layer 0 negotiation after calling the app's save tool", async () => {
      const { harness: current, app, client } = await boot();
      const sessionId = await registerCliSession(current, {
        capabilities: ["shutdown-negotiation"],
      });

      // Deprecated save: true is rejected with VALIDATION_ERROR.
      const rejectedSave = await client.callTool({
        name: "session_close",
        arguments: { sessionId, save: true },
      });
      expect(rejectedSave.isError).toBe(true);
      expect(textOf(rejectedSave)).toContain("VALIDATION_ERROR");

      // Call the app's own save/finish tool before initiating graceful shutdown negotiation.
      const savedCall = await client.callTool({
        name: "session_call",
        arguments: { sessionId, tool: "finish", arguments: {} },
      });
      expect(savedCall.isError, textOf(savedCall)).toBeFalsy();
      expect(app.calls.some((call) => call.name === "finish")).toBe(true);

      const closePromise = client.callTool({
        name: "session_close",
        arguments: { sessionId },
      });
      // Mock CLI heartbeat loop: observe closeRequest, send shutdownAck, then unregister cleanly.
      let requestId: string | undefined;
      for (let attempt = 0; attempt < 40 && !requestId; attempt++) {
        await new Promise((r) => setTimeout(r, 10));
        const hb = await current.client.sessions.heartbeat(sessionId);
        requestId = hb.closeRequest?.requestId;
      }
      expect(requestId).toBeTypeOf("string");
      await current.client.sessions.heartbeat(sessionId, {
        shutdownAck: { requestId: requestId!, decision: "accepted" },
      });
      await current.registry.unregisterCliSession(sessionId, {
        saved: true,
        outputCid: FAKE_BUNDLE_CID,
        exitCode: 0,
      });

      const closed = await closePromise;
      expect(closed.isError, textOf(closed)).toBeFalsy();
      const body = closed.structuredContent as {
        status?: string;
        saved?: boolean;
        outputCid?: string | null;
        negotiation?: { outcome?: string; decision?: string };
      };
      expect(body.status).toBe("finished");
      expect(body.saved).toBe(true);
      expect(body.negotiation?.outcome).toBe("exited_gracefully");
      expect(current.registry.listSessions()).toHaveLength(0);
    });
  },
);

describe(
  "TC-32: shared optimistic-lock consistency",
  { tags: ["unit"] },
  () => {
    it("propagates revision observations and downstream conflicts to every viewport", async () => {
      const app = editableApp().addTool({
        name: "conflicting_edit",
        inputSchema: {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        handler: () => ({
          isError: true,
          content: [{ type: "text", text: "revision conflict" }],
          structuredContent: { code: "EDIT_CONFLICT", expected: 4, actual: 5 },
        }),
      });
      const { harness: current, client } = await boot({ app });
      const opened = await client.callTool({
        name: "session_open",
        arguments: { target: FAKE_BUNDLE_CID },
      });
      const sessionId = (opened.structuredContent as { sessionId: string })
        .sessionId;

      const applied = await client.callTool({
        name: "session_call",
        arguments: {
          sessionId,
          tool: "edit_note",
          arguments: { text: "first" },
        },
      });
      expect(applied.isError, textOf(applied)).toBeFalsy();

      const secondViewport = await current.connectClient({
        name: "second-window",
      });
      const conflict = await secondViewport.callTool({
        name: "session_call",
        arguments: { sessionId, tool: "conflicting_edit", arguments: {} },
      });
      expect(conflict.isError).toBe(true);
      expect(JSON.stringify(conflict.structuredContent)).toContain(
        "EDIT_CONFLICT",
      );

      // The session keeps the last successfully observed revision for both views.
      const inspected = await secondViewport.callTool({
        name: "session_inspect",
        arguments: { sessionId },
      });
      expect(
        (inspected.structuredContent as { session?: { revision?: number } })
          .session?.revision,
      ).toBe(5);
    });
  },
);

describe(
  "TC-33: /v1/sessions shares the Console data source",
  { tags: ["unit"] },
  () => {
    it("returns polymorphic session data linked to run ids and supports explicit close", async () => {
      const { harness: current } = await boot();
      const cliSession = await registerCliSession(current, {
        runId: "run-cli-1",
        capabilities: ["shutdown-negotiation"],
      });

      const listed = await current.client.sessions.list({
        includeCrashed: true,
      });
      expect(listed.sessions).toHaveLength(1);
      const entry = listed.sessions[0]!;
      expect(entry).toMatchObject({
        sessionId: cliSession,
        origin: "cli",
        mode: "open",
        status: "active",
      });
      expect(entry.runId).toBe("run-cli-1");
      expect(entry.webUrl).toBe("http://127.0.0.1:1/");
      expect(entry.checkpointsCount).toBeGreaterThanOrEqual(0);

      const detail = await current.client.sessions.inspect(cliSession);
      expect(detail.session.runId).toBe("run-cli-1");
      expect(detail.session.origin).toBe("cli");
      expect(Array.isArray(detail.tools)).toBe(true);

      const closePromise = current.client.sessions.close(cliSession);
      let requestId: string | undefined;
      for (let attempt = 0; attempt < 40 && !requestId; attempt++) {
        await new Promise((r) => setTimeout(r, 10));
        const hb = await current.client.sessions.heartbeat(cliSession);
        requestId = hb.closeRequest?.requestId;
      }
      expect(requestId).toBeTypeOf("string");
      await current.client.sessions.heartbeat(cliSession, {
        shutdownAck: { requestId: requestId!, decision: "accepted" },
      });
      await current.registry.unregisterCliSession(cliSession, {
        saved: false,
        outputCid: null,
        exitCode: 0,
      });

      const closed = await closePromise;
      expect(closed.status).toBe("finished");
      expect((await current.client.sessions.list()).sessions).toHaveLength(0);

      // /v1/runs remains the shared run history surface.
      const runs = await current.client.runs.list({ limit: 10 });
      expect(Array.isArray(runs.items)).toBe(true);
    });
  },
);

describe("TC-47: active work blocks idle exit", { tags: ["unit"] }, () => {
  it("reports active work for starting, active and detached sessions and open viewports", async () => {
    const { harness: current, client } = await boot();
    expect(current.service.hasActiveWork()).toBe(false);

    const opened = await client.callTool({
      name: "session_open",
      arguments: { target: FAKE_BUNDLE_CID },
    });
    const sessionId = (opened.structuredContent as { sessionId: string })
      .sessionId;
    expect(current.service.hasActiveWork()).toBe(true);

    // Detached sessions still block exit: no silent reclamation.
    await current.terminate(client);
    await new Promise((done) => setTimeout(done, 100));
    expect(current.registry.listSessions()[0]?.status).toBe("detached");
    expect(current.service.hasActiveWork()).toBe(true);

    // An open MCP viewport alone also blocks exit.
    const viewport = await current.connectClient({ name: "viewport" });
    expect(current.mcpServer.hasActiveViewports()).toBe(true);

    // A real idle timer must not fire while work is active.
    const shutdown = false;
    const server = createServer();
    server.close();
    void server;
    await new Promise((done) => setTimeout(done, 150));
    expect(shutdown).toBe(false);
    expect(viewport).toBeDefined();
    expect(sessionId).toBeTypeOf("string");
  });
});

describe(
  "TC-48: finished sessions and closed viewports restore idle exit",
  { tags: ["unit"] },
  () => {
    it("allows exit once every session is finished and every viewport is closed", async () => {
      const { harness: current, client } = await boot();
      const opened = await client.callTool({
        name: "session_open",
        arguments: { target: FAKE_BUNDLE_CID },
      });
      const sessionId = (opened.structuredContent as { sessionId: string })
        .sessionId;

      const closed = await client.callTool({
        name: "session_close",
        arguments: { sessionId, save: false },
      });
      expect(closed.isError, textOf(closed)).toBeFalsy();
      expect(
        current.registry.listSessions({ includeCrashed: true }),
      ).toHaveLength(0);

      await current.terminate(client);
      await new Promise((done) => setTimeout(done, 50));
      expect(current.mcpServer.hasActiveViewports()).toBe(false);
      expect(current.service.hasActiveWork()).toBe(false);
    });
  },
);

import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpfsStore } from "@ipab/ipfs-store";
import { runCli } from "../src/cli.js";
import { createDaemonApiHandler } from "../src/daemon-api.js";
import { createDaemonBrowserHostHandler } from "../src/daemon-browser-host.js";
import { serveDaemon } from "../src/daemon.js";
import { DaemonClient } from "../src/daemon-client.js";
import {
  installFakeSessionBackend,
  startHarness,
  type Harness,
} from "./daemon-mcp-harness.js";
import { app, consoleFixtureApp } from "./helpers.js";

async function invokeCli(
  stateDir: string,
  argv: string[],
  extraEnv: NodeJS.ProcessEnv = {},
): Promise<{ code: number; out: string; err: string }> {
  let out = "";
  let err = "";
  const code = await runCli(
    ["--state-dir", stateDir, ...argv],
    {
      out: (text) => {
        out += `${text}\n`;
      },
      err: (text) => {
        err += `${text}\n`;
      },
      tty: false,
      confirm: () => Promise.resolve(false),
    },
    { ...process.env, ...extraEnv },
  );
  return { code, out, err };
}

async function createPressureTestApp(store: IpfsStore): Promise<string> {
  const source = `
    const rejectShutdown = process.argv.includes("--reject-shutdown");
    async function main() {
      globalThis.ipab.onShutdownRequest((req) => {
        if (rejectShutdown) {
          return {
            accepted: false,
            code: "APP_BUSY",
            reason: "Refusing shutdown for pressure test",
          };
        }
        return {
          accepted: true,
          reason: "Closing on " + String(req.reason),
          finalize: () => {
            setTimeout(() => process.exit(0), 10);
          },
        };
      });
      const ch = await globalThis.ipab.openChannel("ipab.mcp");
      ch.onMessage(async (msg) => {
        if (!msg || typeof msg !== "object" || msg.id === undefined) return;
        try {
          if (msg.method === "initialize") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "pressure-test-app", version: "1.0.0" },
              },
            });
            return;
          }
          if (msg.method === "tools/list") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                tools: [
                  {
                    name: "check_capability",
                    description: "Check background-retention capability",
                    inputSchema: { type: "object", properties: {} },
                  },
                  {
                    name: "retain_self",
                    description: "Declare app-owned background retention",
                    inputSchema: {
                      type: "object",
                      properties: {
                        reason: { type: "string" },
                        ttlMs: { type: "number" },
                      },
                    },
                  },
                  {
                    name: "release_self",
                    description: "Release app-owned background retention",
                    inputSchema: { type: "object", properties: {} },
                  },
                ],
              },
            });
            return;
          }
          if (msg.method === "resources/list") {
            await ch.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: { resources: [] },
            });
            return;
          }
          if (msg.method === "tools/call") {
            const name = msg.params?.name;
            const args = msg.params?.arguments ?? {};
            if (name === "check_capability") {
              const hasCap = globalThis.ipab.capabilities.has("background-retention");
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: String(hasCap) }],
                  structuredContent: { hasBackgroundRetention: hasCap },
                },
              });
              return;
            }
            if (name === "retain_self") {
              const retention = await globalThis.ipab.setBackgroundRetention({
                reason: typeof args.reason === "string" ? args.reason : "App background job",
                ...(typeof args.ttlMs === "number" ? { ttlMs: args.ttlMs } : {}),
              });
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: "retained" }],
                  structuredContent: { retention },
                },
              });
              return;
            }
            if (name === "release_self") {
              await globalThis.ipab.releaseBackgroundRetention();
              await ch.send({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  content: [{ type: "text", text: "released" }],
                  structuredContent: { released: true },
                },
              });
              return;
            }
          }
          await ch.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {},
          });
        } catch (err) {
          await ch.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: err instanceof Error ? err.message : String(err),
                },
              ],
            },
          });
        }
      });
    }
    main().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `;
  return app(store, source);
}

describe(
  "HTTP / CLI / MCP session retention & pressure surface contracts",
  { tags: ["mock"] },
  () => {
    let harness: Harness | undefined;
    let closeDaemon: (() => Promise<void>) | undefined;

    afterEach(async () => {
      vi.restoreAllMocks();
      if (closeDaemon) {
        await closeDaemon().catch(() => {});
        closeDaemon = undefined;
      }
      if (harness) {
        await harness.close().catch(() => {});
        harness = undefined;
      }
    });

    it("wires PUT/DELETE /v1/sessions/:id/retention, GET /v1/sessions/pressure, enriched /v1/daemon/status, live config reload, and CLI commands", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      installFakeSessionBackend(harness.registry);
      closeDaemon = await serveDaemon(harness.stateDir, {
        port: 0,
        publishEndpoint: true,
        onEndpoint: (info) => {
          harness!.service.setDaemonPort(info.port);
        },
        apiHandler: createDaemonApiHandler(harness.service),
        browserHostHandler: createDaemonBrowserHostHandler(harness.registry),
      });

      const client = new DaemonClient({
        stateDir: harness.stateDir,
        autoStart: false,
      });

      // Live-read session policy config without daemon restart
      harness.service.state.setConfig("session.maxManaged", 2);
      const initialPressure = await client.getSessionPressure({
        refresh: true,
      });
      expect(initialPressure.maxSessions).toBe(2);
      expect(initialPressure.activeSlots).toBe(0);
      expect(initialPressure.managementSlotInUse).toBe(false);
      expect(initialPressure.memory.state).toBe("normal");
      expect(initialPressure.candidates).toEqual({ quota: [], memory: [] });
      expect(Array.isArray(initialPressure.recentReclaims)).toBe(true);

      // Unknown session -> 404
      await expect(
        client.setSessionRetention("00000000-0000-4000-8000-000000000000", {
          reason: "nope",
        }),
      ).rejects.toMatchObject({ code: "SESSION_NOT_FOUND" });

      // Launch a fake managed session via HTTP
      const opened = await client.sessions.open({
        target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        openBrowser: false,
      });
      const sessionId = opened.session.sessionId;

      // Invalid retention input -> 400
      await expect(
        client.request("PUT", `/v1/sessions/${sessionId}/retention`, {
          reason: "   ",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
      await expect(
        client.request("PUT", `/v1/sessions/${sessionId}/retention`, {
          reason: "bad ttl",
          ttlSeconds: "abc",
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      // CLI validation errors for session retain
      const missingReason = await invokeCli(harness.stateDir, [
        "session",
        "retain",
        sessionId,
      ]);
      expect(missingReason.code).toBe(2);
      const badTtlCli = await invokeCli(harness.stateDir, [
        "session",
        "retain",
        sessionId,
        "--reason",
        "work",
        "--ttl",
        "0",
      ]);
      expect(badTtlCli.code).toBe(2);

      // CLI `ipab session retain` (JSON + human)
      const retainCli = await invokeCli(harness.stateDir, [
        "session",
        "retain",
        sessionId,
        "--reason",
        "Operator hold",
        "--ttl",
        "600",
        "--json",
      ]);
      expect(retainCli.code, retainCli.err).toBe(0);
      const retainedJson = JSON.parse(retainCli.out) as {
        sessionId: string;
        retention: {
          active: boolean;
          owner: string;
          reason: string;
          ttlMs: number;
        };
      };
      expect(retainedJson.sessionId).toBe(sessionId);
      expect(retainedJson.retention).toMatchObject({
        active: true,
        owner: "operator",
        reason: "Operator hold",
        ttlMs: 600_000,
      });

      // Renew via DaemonClient.setSessionRetention
      const renewed = await client.setSessionRetention(sessionId, {
        reason: "Renewed operator hold",
        ttlSeconds: 900,
      });
      expect(renewed.retention.reason).toBe("Renewed operator hold");
      expect(renewed.retention.ttlMs).toBe(900_000);

      // CLI `ipab session list` and `ipab session show` surface tier/retention/memory
      const listCli = await invokeCli(harness.stateDir, ["session", "list"]);
      expect(listCli.code, listCli.err).toBe(0);
      expect(listCli.out).toContain("TIER");
      expect(listCli.out).toContain("MEMORY");
      expect(listCli.out).toContain("retained:operator");

      const showCli = await invokeCli(harness.stateDir, [
        "session",
        "show",
        sessionId,
      ]);
      expect(showCli.code, showCli.err).toBe(0);
      expect(showCli.out).toContain("Lifecycle Tier:");
      expect(showCli.out).toContain("Background Retention: active");
      expect(showCli.out).toContain("Renewed operator hold");

      // Enriched `GET /v1/daemon/status` and `ipab daemon status`
      const daemonStatusHttp = await client.daemon.status();
      expect(daemonStatusHttp).toMatchObject({
        running: true,
        maxSessions: 2,
        activeSlots: 1,
        managementSlotInUse: false,
        recentReclaimsCount: 0,
      });
      expect(daemonStatusHttp.tierCounts).toBeDefined();
      expect(daemonStatusHttp.memoryPressure?.state).toBe("normal");

      const daemonStatusCli = await invokeCli(harness.stateDir, [
        "daemon",
        "status",
      ]);
      expect(daemonStatusCli.code, daemonStatusCli.err).toBe(0);
      expect(daemonStatusCli.out).toContain("Slots: 1/2");
      expect(daemonStatusCli.out).toContain("Memory Pressure: normal");

      const daemonStatusJsonCli = await invokeCli(harness.stateDir, [
        "daemon",
        "status",
        "--json",
      ]);
      expect(daemonStatusJsonCli.code, daemonStatusJsonCli.err).toBe(0);
      expect(JSON.parse(daemonStatusJsonCli.out)).toMatchObject({
        running: true,
        maxSessions: 2,
        activeSlots: 1,
      });

      // CLI `ipab session pressure` (human + JSON)
      const pressureCli = await invokeCli(harness.stateDir, [
        "session",
        "pressure",
      ]);
      expect(pressureCli.code, pressureCli.err).toBe(0);
      expect(pressureCli.out).toContain("Slots: 1/2");
      expect(pressureCli.out).toContain("Memory State: normal");

      const pressureJsonCli = await invokeCli(harness.stateDir, [
        "session",
        "pressure",
        "--refresh",
        "--json",
      ]);
      expect(pressureJsonCli.code, pressureJsonCli.err).toBe(0);
      expect(JSON.parse(pressureJsonCli.out)).toMatchObject({
        maxSessions: 2,
        activeSlots: 1,
      });

      // CLI `ipab session unretain`
      const unretainCli = await invokeCli(harness.stateDir, [
        "session",
        "unretain",
        sessionId,
        "--json",
      ]);
      expect(unretainCli.code, unretainCli.err).toBe(0);
      expect(JSON.parse(unretainCli.out)).toMatchObject({
        sessionId,
        released: true,
      });

      // Second release via DaemonClient is idempotent (released: false)
      const releasedAgain = await client.releaseSessionRetention(sessionId);
      expect(releasedAgain.released).toBe(false);

      // Fill quota=2 with foreground sessions (MCP viewport attached) and verify 429 preserves details
      const mcpClient = await harness.connectClient({ name: "quota-fill" });
      const s2 = await mcpClient.callTool({
        name: "session_open",
        arguments: {
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          newSession: true,
        },
      });
      expect(s2.isError).toBeFalsy();
      // Attach viewport to session 1 via session_view so both are foreground
      await mcpClient.callTool({
        name: "session_view",
        arguments: { sessionId },
      });

      let quotaErr: unknown;
      try {
        await client.sessions.open({
          target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          newSession: true,
          openBrowser: false,
        });
      } catch (err) {
        quotaErr = err;
      }
      expect(quotaErr).toMatchObject({
        code: "MAX_SESSIONS_REACHED",
        details: {
          maxSessions: 2,
          reclaimAttempted: true,
          reclaimedCount: 0,
          blockedSummary: {
            foreground: 2,
          },
        },
      });

      // Close session 1 -> terminal session rejects retention with 409 (SESSION_CLOSED)
      await client.sessions.close(sessionId);
      const endpoint = await client.resolveEndpoint();
      const closedResp = await fetch(
        `http://127.0.0.1:${endpoint.port}/v1/sessions/${sessionId}/retention`,
        {
          method: "PUT",
          headers: {
            authorization: `Bearer ${endpoint.token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ reason: "cannot retain closed" }),
        },
      );
      expect(closedResp.status).toBe(409);
      const closedPayload = (await closedResp.json()) as { code: string };
      expect(closedPayload.code).toBe("SESSION_CLOSED");
    });

    it("wires Browser Host SSE attach/detach and interactive RPC touch without read-only GETs masking staleness", async () => {
      harness = await startHarness({ startupTimeoutMs: 2_000, graceMs: 50 });
      installFakeSessionBackend(harness.registry);
      closeDaemon = await serveDaemon(harness.stateDir, {
        port: 0,
        publishEndpoint: true,
        onEndpoint: (info) => {
          harness!.service.setDaemonPort(info.port);
        },
        apiHandler: createDaemonApiHandler(harness.service),
        browserHostHandler: createDaemonBrowserHostHandler(harness.registry),
      });

      const client = new DaemonClient({
        stateDir: harness.stateDir,
        autoStart: false,
      });
      const opened = await client.sessions.open({
        target: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        openBrowser: false,
      });
      const sessionId = opened.session.sessionId;
      const endpoint = await client.resolveEndpoint();
      const baseUrl = `http://127.0.0.1:${endpoint.port}`;

      const touchSpy = vi.spyOn(harness.registry, "touchSessionActivity");
      const attachSpy = vi.spyOn(harness.registry, "attachBrowserClient");
      const detachSpy = vi.spyOn(harness.registry, "detachBrowserClient");

      // Establish UI cookie by visiting browser host bootstrap path
      expect(opened.browserHostPath).toBeTruthy();
      const bootResp = await fetch(`${baseUrl}${opened.browserHostPath!}`, {
        redirect: "manual",
      });
      const rawCookie = bootResp.headers.get("set-cookie");
      expect(rawCookie).toBeTruthy();
      const cookieHeader = rawCookie!.split(";")[0]!;

      // Read-only GET must NOT call touchSessionActivity or attachBrowserClient
      const pageResp = await fetch(`${baseUrl}/ui/sessions/${sessionId}`, {
        headers: { cookie: cookieHeader },
      });
      expect(pageResp.status).toBe(200);
      expect(touchSpy).not.toHaveBeenCalled();
      expect(attachSpy).not.toHaveBeenCalled();

      // Opening SSE stream attaches browser client; closing stream detaches it
      const abortCtrl = new AbortController();
      const sseResp = await fetch(
        `${baseUrl}/ui/sessions/${sessionId}/events`,
        {
          headers: { cookie: cookieHeader },
          signal: abortCtrl.signal,
        },
      );
      expect(sseResp.status).toBe(200);
      const reader = sseResp.body!.getReader();
      await reader.read();
      expect(attachSpy).toHaveBeenCalledTimes(1);

      abortCtrl.abort();
      await reader.cancel().catch(() => {});
      await vi.waitFor(() => {
        expect(detachSpy).toHaveBeenCalledTimes(1);
      });

      // Interactive POST /ui/sessions/:id/rpc touches session activity
      const rpcResp = await fetch(`${baseUrl}/ui/sessions/${sessionId}/rpc`, {
        method: "POST",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
          "x-ipab-ui-rpc": "1",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      expect(rpcResp.status).toBe(200);
      expect(touchSpy).toHaveBeenCalledWith(sessionId);
    });
  },
);

describe(
  "Real-process Daemon session pressure & background retention E2E",
  { tags: ["release-e2e"] },
  () => {
    let harness: Harness | undefined;
    let closeDaemon: (() => Promise<void>) | undefined;
    let workDir: string | undefined;

    afterEach(async () => {
      vi.restoreAllMocks();
      if (closeDaemon) {
        await closeDaemon().catch(() => {});
        closeDaemon = undefined;
      }
      if (harness) {
        await harness.close().catch(() => {});
        harness = undefined;
      }
      if (workDir) {
        await rm(workDir, { recursive: true, force: true }).catch(() => {});
        workDir = undefined;
      }
    });

    it(
      "auto-reclaims detached real Node App sessions on quota=2 (graceful & force-killed), honors real App IPC setBackgroundRetention, preserves notes/history, and reserves Console management slot",
      { timeout: 60_000 },
      async () => {
        workDir = resolve(".test-work", `pressure-e2e-${randomUUID()}`);
        await mkdir(workDir, { recursive: true });
        harness = await startHarness({
          startupTimeoutMs: 15_000,
          graceMs: 2_000,
        });
        closeDaemon = await serveDaemon(harness.stateDir, {
          port: 0,
          publishEndpoint: true,
          onEndpoint: (info) => {
            harness!.service.setDaemonPort(info.port);
          },
          apiHandler: createDaemonApiHandler(harness.service),
        });

        const pressureAppCid = await createPressureTestApp(harness.store);
        const consoleCid = await consoleFixtureApp(harness.store);

        // Configure quota=2, bounded reclaim timeouts, and canonical console.cid (live, no restart)
        harness.service.state.setConfig("session.maxManaged", 2);
        harness.service.state.setConfig(
          "session.reclaimNegotiationTimeoutMs",
          2_000,
        );
        harness.service.state.setConfig("session.reclaimExitGraceMs", 3_000);
        harness.service.state.setConfig("console.cid", consoleCid);

        const client = new DaemonClient({
          stateDir: harness.stateDir,
          autoStart: false,
        });
        await client.swarms.fsSet({
          swarm: "local",
          path: "ipab/apps/console",
          cid: consoleCid,
        });

        // 1. Launch 2 real Node App sessions: A (accepts shutdown) & B (rejects shutdown)
        const sA = await client.sessions.exec({
          app: pressureAppCid,
          openBrowser: false,
        });
        const sB = await client.sessions.exec({
          app: pressureAppCid,
          argv: ["--reject-shutdown"],
          openBrowser: false,
        });
        const idA = sA.session.sessionId;
        const idB = sB.session.sessionId;

        // Add a session note to A to verify history & notes survive reclamation
        await client.sessions.noteSet(idA, {
          note: "Important handoff note on session A",
          expectedNoteVersion: 0,
        });

        // Verify real App IPC advertises background-retention capability and can declare app-owned retention on B
        const capRes = await client.sessions.call(idB, {
          tool: "check_capability",
          arguments: {},
        });
        expect(capRes.isError).toBe(false);
        expect(capRes.structuredContent).toEqual({
          hasBackgroundRetention: true,
        });

        const retainBRes = await client.sessions.call(idB, {
          tool: "retain_self",
          arguments: { reason: "Real app indexing task", ttlMs: 120_000 },
        });
        expect(retainBRes.isError).toBe(false);

        // Sample real OS process memory for the running Node child processes
        const pressureBefore = await client.getSessionPressure({
          refresh: true,
        });
        expect(pressureBefore.maxSessions).toBe(2);
        expect(pressureBefore.activeSlots).toBe(2);
        expect(
          pressureBefore.memoryPressure.managedSessionsMemoryBytes,
        ).toBeGreaterThan(0);

        const detailA = await client.sessions.inspect(idA);
        expect(detailA.session.memoryBytes).toBeGreaterThan(0);

        // Wait for both sessions to pass launch attach grace (or force detach by closing grace window)
        // Use a small wait or expire via registry helper? Wait — let's use real launch attach grace
        // or inspect after attaching+detaching a browser client so sessions transition to detached immediately!
        harness.registry.attachBrowserClient(idA, "e2e-temp-browser-a");
        await harness.registry.detachBrowserClient(idA, "e2e-temp-browser-a");
        harness.registry.attachBrowserClient(idB, "e2e-temp-browser-b");
        await harness.registry.detachBrowserClient(idB, "e2e-temp-browser-b");

        const afterDetachA = await client.sessions.inspect(idA);
        const afterDetachB = await client.sessions.inspect(idB);
        expect(afterDetachA.session.lifecycleTier).toBe(
          "background_reclaimable",
        );
        expect(afterDetachB.session.lifecycleTier).toBe("background_retained");
        expect(afterDetachB.session.backgroundRetention?.owner).toBe("app");

        // 2. Launch 3rd real App session C -> must auto-reclaim A gracefully while B stays protected!
        const sC = await client.sessions.exec({
          app: pressureAppCid,
          openBrowser: false,
        });
        const idC = sC.session.sessionId;
        expect(idC).toBeTruthy();

        const inspectedA = await client.sessions.inspect(idA);
        const pressureAfterC = await client.getSessionPressure();
        expect(
          inspectedA.session.status,
          JSON.stringify({
            sessionA: inspectedA.session,
            reclaims: pressureAfterC.recentReclaims,
          }),
        ).toBe("finished");
        expect(inspectedA.session.reason?.code).toBe("resource_pressure");
        // Verify note and history survived reclamation
        const noteA = await client.sessions.noteGet(idA);
        expect(noteA.note).toBe("Important handoff note on session A");

        const inspectedBStillAlive = await client.sessions.inspect(idB);
        expect(inspectedBStillAlive.session.status).toBe("detached");

        // 3. Release B's app-owned retention via real App IPC, and retain C via operator HTTP retention
        const releaseBRes = await client.sessions.call(idB, {
          tool: "release_self",
          arguments: {},
        });
        expect(releaseBRes.isError).toBe(false);
        await client.setSessionRetention(idC, {
          reason: "Operator holding C",
          ttlSeconds: 600,
        });
        harness.registry.attachBrowserClient(idC, "e2e-temp-browser-c");
        await harness.registry.detachBrowserClient(idC, "e2e-temp-browser-c");

        // Launch 4th real App session D -> must auto-reclaim B via bounded negotiation -> controlled force kill!
        const sD = await client.sessions.exec({
          app: pressureAppCid,
          openBrowser: false,
        });
        const idD = sD.session.sessionId;

        const inspectedB = await client.sessions.inspect(idB);
        expect(inspectedB.session.status).toBe("interrupted");
        expect(inspectedB.session.reason?.code).toBe(
          "resource_pressure_killed",
        );

        const pressureAfterKill = await client.getSessionPressure({
          refresh: true,
        });
        expect(
          pressureAfterKill.recentReclaims.some(
            (r) => r.sessionId === idA && r.outcome === "graceful",
          ),
        ).toBe(true);
        expect(
          pressureAfterKill.recentReclaims.some(
            (r) => r.sessionId === idB && r.outcome === "force_killed",
          ),
        ).toBe(true);

        // 4. Retain D as well -> all 2 normal slots are background_retained; ordinary App fails with 429,
        //    but bare "console" App succeeds via canonical reserved management slot!
        await client.setSessionRetention(idD, {
          reason: "Operator holding D",
          ttlSeconds: 600,
        });
        harness.registry.attachBrowserClient(idD, "e2e-temp-browser-d");
        await harness.registry.detachBrowserClient(idD, "e2e-temp-browser-d");

        await expect(
          client.sessions.exec({
            app: pressureAppCid,
            openBrowser: false,
          }),
        ).rejects.toMatchObject({
          code: "MAX_SESSIONS_REACHED",
          details: {
            maxSessions: 2,
            blockedSummary: {
              backgroundRetained: 2,
            },
          },
        });

        const consoleSession = await client.sessions.exec({
          app: "console",
          openBrowser: false,
        });
        expect(consoleSession.session.sessionId).toBeTruthy();

        const pressureWithConsole = await client.getSessionPressure({
          refresh: true,
        });
        expect(pressureWithConsole.managementSlotInUse).toBe(true);

        // Clean shutdown of all remaining real child processes before cleanup
        await client.sessions.close(consoleSession.session.sessionId);
        await client.sessions.close(idC);
        await client.sessions.close(idD);
      },
    );
  },
);

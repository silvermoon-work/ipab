// @vitest-environment jsdom
import { act } from "react";
import {
  connectMcpAppView,
  type McpAppViewClient,
} from "@ipab/mcp-apps-sdk/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@ipab/mcp-apps-sdk/view", () => ({
  connectMcpAppView: vi.fn(),
}));

describe("MCP Console viewport bootstrap (mock)", { tags: ["mock"] }, () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    document.body.innerHTML = '<div id="console"></div>';
    delete document.documentElement.dataset.theme;
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  });

  it("connects MCP view, applies theme updates, loads overview, and tears down without closing targets", async () => {
    let hostChangeCb: ((ctx: { theme?: string }) => void) | undefined;
    let teardownCb: ((params: Record<string, unknown>) => void) | undefined;
    const close = vi.fn();
    const callTool = vi.fn<McpAppViewClient["callTool"]>((name) => {
      if (name === "console_profile") {
        return Promise.resolve({
          content: [{ type: "text", text: "Profile: Wei" }],
          structuredContent: {
            snapshotVersion: 3,
            sampledAt: "2026-12-08T01:00:00.000Z",
            displayName: "Wei",
          },
        });
      }
      if (name === "console_fs_ls") {
        return Promise.resolve({
          content: [{ type: "text", text: "ls ok" }],
          structuredContent: {
            snapshotVersion: 4,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: "local:builtin",
            path: "",
            cid: "bafyroot",
            parentPath: null,
            isInsideBundle: false,
            entries: [],
            total: 0,
            truncated: false,
            nextCursor: null,
            source: "cache",
          },
        });
      }
      if (name === "console_swarms") {
        return Promise.resolve({
          content: [{ type: "text", text: "Swarms: 1 registered" }],
          structuredContent: {
            snapshotVersion: 2,
            sampledAt: "2026-12-08T01:00:00.000Z",
            observedAt: "2026-12-08T01:00:00.000Z",
            items: [
              {
                identityKey: "local:builtin",
                transport: "local",
                alias: "local",
                displayName: "local",
                disambiguator: "本机空间",
                url: null,
                owner: null,
                swarmId: "local",
                availability: "available",
                reachability: "not-applicable",
                trust: "not-applicable",
                read: "ok",
                write: "ok",
                lastSeq: null,
                lastHeadCid: null,
                observedAt: "2026-12-08T01:00:00.000Z",
                lastSuccessAt: null,
                lastFailureAt: null,
                stale: false,
                errorCode: null,
                errorMessage: null,
              },
            ],
            defaultResolution: {
              status: "resolved",
              source: "config",
              rawValue: "local",
              identityKey: "local:builtin",
              reason: null,
            },
          },
        });
      }
      return Promise.resolve({
        content: [{ type: "text", text: "ok" }],
        structuredContent: {
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          generation: "gen-1",
          callerRunId: "run-self",
          coverage: {
            activeRuns: "current-daemon-only",
            sessions: "session-registry-snapshot",
            history: "local-state-sqlite",
            externalProcesses: "not-enumerated",
          },
          runs: {
            value: {
              activeCount: 0,
              historySampleCount: 0,
              sessionsCount: 0,
              closeOperationsCount: 0,
            },
            source: "test",
            observedAt: "2026-12-08T01:00:00.000Z",
            sampledAt: "2026-12-08T01:00:00.000Z",
            completeness: "complete",
            stale: false,
            error: null,
          },
          connections: {
            value: { total: 1, stale: 0, unhealthy: 0 },
            source: "test",
            observedAt: "2026-12-08T01:00:00.000Z",
            sampledAt: "2026-12-08T01:00:00.000Z",
            completeness: "complete",
            stale: false,
            error: null,
          },
          storage: {
            value: {
              cachedBytes: 0,
              pinnedBytes: 0,
              protectedBytes: 0,
              reclaimableBytes: null,
              ownersCount: 0,
              complete: true,
            },
            source: "test",
            observedAt: "2026-12-08T01:00:00.000Z",
            sampledAt: "2026-12-08T01:00:00.000Z",
            completeness: "complete",
            stale: false,
            error: null,
          },
          diagnostics: {
            value: {
              totalRetained: 0,
              recentConflicts: 0,
              coverageStart: null,
            },
            source: "test",
            observedAt: null,
            sampledAt: "2026-12-08T01:00:00.000Z",
            completeness: "complete",
            stale: false,
            error: null,
          },
        },
      });
    });

    vi.mocked(connectMcpAppView).mockImplementation((opts) => {
      hostChangeCb = opts.onHostContextChanged;
      teardownCb = opts.onTeardown;
      return Promise.resolve({
        hostContext: { theme: "dark" },
        hostCapabilities: {},
        closed: false,
        callTool,
        readResource: vi.fn(),
        close,
        updateModelContext: vi.fn(),
        scheduleModelContext: vi.fn(),
        sendMessage: vi.fn(),
        notifySizeChanged: vi.fn(),
        startPolling: vi.fn(),
      });
    });

    await act(async () => {
      await import("../src/web/mcp-view.js");
    });

    await vi.waitFor(() => {
      expect(callTool).toHaveBeenCalledWith("console_overview", {});
    });
    expect(document.documentElement.dataset.theme).toBe("dark");
    act(() => {
      hostChangeCb?.({ theme: "light" });
    });
    expect(document.documentElement.dataset.theme).toBe("light");

    act(() => {
      teardownCb?.({});
    });
    expect(close).toHaveBeenCalled();
    // Never invokes close_preview or close_commit on teardown
    expect(callTool.mock.calls.some((c) => c[0].includes("close"))).toBe(false);
  }, 20_000);

  it("displays an error notice when MCP view handshake fails", async () => {
    vi.mocked(connectMcpAppView).mockRejectedValueOnce(
      new Error("host handshake failed"),
    );
    await act(async () => {
      await import("../src/web/mcp-view.js");
    });
    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("host handshake failed");
    });
  });

  it("closes late-connecting MCP view client if teardown occurs before handshake finishes", async () => {
    let resolveConnect!: (client: McpAppViewClient) => void;
    const lateClose = vi.fn();
    let teardownCb: ((params: Record<string, unknown>) => void) | undefined;
    vi.mocked(connectMcpAppView).mockImplementationOnce(
      (opts) =>
        new Promise<McpAppViewClient>((resolve) => {
          teardownCb = opts.onTeardown;
          resolveConnect = resolve;
        }),
    );
    await act(async () => {
      await import("../src/web/mcp-view.js");
    });
    act(() => {
      teardownCb?.({});
    });
    await act(async () => {
      resolveConnect({
        hostContext: { theme: "light" },
        hostCapabilities: {},
        closed: false,
        callTool: vi.fn(),
        readResource: vi.fn(),
        close: lateClose,
        updateModelContext: vi.fn(),
        scheduleModelContext: vi.fn(),
        sendMessage: vi.fn(),
        notifySizeChanged: vi.fn(),
        startPolling: vi.fn(),
      });
      await Promise.resolve();
    });
    expect(lateClose).toHaveBeenCalledTimes(1);
  });

  it.each(["resolve", "reject"] as const)(
    "ignores an overview that settles after viewport teardown: %s",
    async (outcome) => {
      let teardown: ((params: Record<string, unknown>) => void) | undefined;
      let settle!: () => void;
      const close = vi.fn();
      const callTool = vi.fn<McpAppViewClient["callTool"]>(
        () =>
          new Promise((resolve, reject) => {
            settle = () => {
              if (outcome === "reject")
                reject(new Error("Late overview failure"));
              else resolve({ content: [], structuredContent: {} });
            };
          }),
      );
      vi.mocked(connectMcpAppView).mockImplementationOnce((options) => {
        teardown = options.onTeardown;
        return Promise.resolve({
          hostContext: {},
          hostCapabilities: {},
          closed: false,
          callTool,
          readResource: vi.fn(),
          close,
          updateModelContext: vi.fn(),
          scheduleModelContext: vi.fn(),
          sendMessage: vi.fn(),
          notifySizeChanged: vi.fn(),
          startPolling: vi.fn(),
        });
      });
      await act(async () => {
        await import("../src/web/mcp-view.js");
      });
      expect(callTool).toHaveBeenCalledExactlyOnceWith("console_overview", {});
      await act(async () => {
        teardown?.({});
        settle();
        await Promise.resolve();
      });
      expect(close).toHaveBeenCalledExactlyOnceWith();
      expect(document.body.textContent).not.toContain("Late overview failure");
    },
  );

  it("forwards swarms() and refresh({ identityKeys }) via createMcpConsoleClient (TC-04)", async () => {
    const { createMcpConsoleClient } = await import("../src/web/mcp-view.js");
    const callTool = vi.fn<McpAppViewClient["callTool"]>((name, args = {}) => {
      if (name === "console_swarms") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 1,
            sampledAt: "2026-12-08T01:00:00.000Z",
            observedAt: null,
            items: [],
            defaultResolution: {
              status: "unset",
              source: "none",
              rawValue: null,
              identityKey: "local:builtin",
              reason: "unset",
            },
          },
        });
      }
      return Promise.resolve({
        content: [],
        structuredContent: {
          sampledAt: "2026-12-08T01:00:00.000Z",
          refreshed: 1,
          failed: 0,
          connections: [],
          echoArgs: args,
        },
      });
    });
    const client = createMcpConsoleClient(callTool);
    const swarmsRes = await client.swarms();
    expect(swarmsRes.defaultResolution.status).toBe("unset");
    expect(callTool).toHaveBeenCalledWith("console_swarms", {});

    await client.refresh({
      identityKeys: ["hub:https://hub.example:owner1:swarm1"],
    });
    expect(callTool).toHaveBeenCalledWith("console_refresh", {
      identityKeys: ["hub:https://hub.example:owner1:swarm1"],
    });
  });

  it("forwards profile, fsLs, fsStat, fsSearch and propagates isError failures (TC-07)", async () => {
    const { createMcpConsoleClient } = await import("../src/web/mcp-view.js");
    const callTool = vi.fn<McpAppViewClient["callTool"]>((name, args = {}) => {
      if (name === "console_profile") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 1,
            sampledAt: "2026-12-08T01:00:00.000Z",
            displayName: "Wei",
          },
        });
      }
      if (name === "console_fs_ls") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 2,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: args.identityKey,
            path: args.path ?? "",
            cid: "bafyroot",
            parentPath: null,
            isInsideBundle: false,
            entries: [],
            total: 0,
            truncated: false,
            nextCursor: null,
            source: "cache",
          },
        });
      }
      if (name === "console_fs_stat") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 3,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: args.identityKey,
            entry: {
              name: "kit",
              path: String(args.path),
              kind: "bundle",
              cid: "bafykit",
              contentLink: "ipfs://bafykit",
              title: "Kit",
              description: "Desc",
              schemaCid: null,
              size: null,
              entryCount: 1,
              available: true,
              unavailableReason: null,
            },
            source: "cache",
          },
        });
      }
      if (name === "console_fs_search") {
        if (args.q === "boom") {
          return Promise.resolve({
            isError: true,
            content: [{ type: "text", text: "HUB_UNAVAILABLE: offline" }],
          });
        }
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 4,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: args.identityKey,
            query: String(args.q),
            scope: "entire-swarm",
            indexedAt: "2026-12-08T01:00:00.000Z",
            offset: 0,
            limit: 30,
            total: 0,
            hasMore: false,
            nextOffset: null,
            matches: [],
          },
        });
      }
      return Promise.resolve({
        isError: true,
        content: [{ type: "text", text: "unexpected tool" }],
      });
    });

    const client = createMcpConsoleClient(callTool);
    const prof = await client.profile();
    expect(prof.displayName).toBe("Wei");
    expect(callTool).toHaveBeenCalledWith("console_profile", {});

    const ls = await client.fsLs({
      identityKey: "local:builtin",
      path: "docs",
      limit: 50,
    });
    expect(ls.path).toBe("docs");
    expect(callTool).toHaveBeenCalledWith("console_fs_ls", {
      identityKey: "local:builtin",
      path: "docs",
      limit: 50,
    });

    const st = await client.fsStat({
      identityKey: "local:builtin",
      path: "docs/kit",
    });
    expect(st.entry.cid).toBe("bafykit");
    expect(callTool).toHaveBeenCalledWith("console_fs_stat", {
      identityKey: "local:builtin",
      path: "docs/kit",
    });

    const search = await client.fsSearch({
      identityKey: "local:builtin",
      q: "kit",
      entryKind: "bundle",
    });
    expect(search.scope).toBe("entire-swarm");
    expect(callTool).toHaveBeenCalledWith("console_fs_search", {
      identityKey: "local:builtin",
      q: "kit",
      entryKind: "bundle",
    });

    await expect(
      client.fsSearch({ identityKey: "local:builtin", q: "boom" }),
    ).rejects.toThrow("HUB_UNAVAILABLE: offline");
  });

  it("forwards console_runs scope: all and preserves extended US-04 fields (TC-05)", async () => {
    const { createMcpConsoleClient } = await import("../src/web/mcp-view.js");
    const callTool = vi.fn<McpAppViewClient["callTool"]>((_name, args = {}) =>
      Promise.resolve({
        content: [],
        structuredContent: {
          snapshotVersion: 5,
          sampledAt: "2026-12-14T10:00:00.000Z",
          scope: args.scope ?? "active",
          items: [
            {
              key: "run:r-all",
              runId: "r-all",
              sessionId: "sess-all",
              origin: "daemon",
              appCid: "bafyapp1",
              appTitle: "Markdown 编辑器",
              contentTitle: "发布说明",
              sourceSwarm: "team-docs",
              sourcePath: "/notes/release.md",
              launchArgs: ["--mode", "edit", "--token", "[REDACTED]"],
              launchArgsText: "--mode edit --token [REDACTED]",
              inputCid: "bafyin1",
              outputCid: "bafyout1",
              outputTitle: "发布说明 v2",
              outputAvailable: true,
              candidateOutputCid: null,
              confirmedCid: "bafyconf1",
              lastSavedRevision: 4,
              hasPendingDraft: true,
              pendingDraft: {
                baseCid: "bafybase1",
                draftCid: "bafydraft1",
                updatedAt: "2026-12-14T09:55:00.000Z",
              },
              published: {
                target: "ipab://team-docs/notes/release.md",
                cid: "bafypub1",
              },
              phase: "running",
              sessionStatus: "active",
              readOnly: false,
              startedAt: "2026-12-14T09:00:00.000Z",
              endedAt: null,
              revision: 4,
              dirty: false,
              submitted: false,
              changedFromInput: true,
              checkpointsCount: 2,
              metadataSource: "sdk-report",
              metadataObservedAt: "2026-12-14T09:59:00.000Z",
              webUrl: null,
              viewUri: null,
              pid: 42,
              processAlive: true,
              historyEnabled: true,
              logState: "enabled",
              retentionState: "retained",
              error: null,
            },
          ],
          nextCursor: "cursor-2",
          counts: {
            all: 3,
            active: 1,
            attention: 1,
            history: 1,
            scope: "loaded-sample",
          },
          historyLimited: true,
        },
      }),
    );

    const client = createMcpConsoleClient(callTool);
    const allRes = await client.runs({ scope: "all", limit: 25 });
    expect(callTool).toHaveBeenCalledWith("console_runs", {
      scope: "all",
      limit: 25,
    });
    expect(allRes.scope).toBe("all");
    expect(allRes.counts).toEqual({
      all: 3,
      active: 1,
      attention: 1,
      history: 1,
      scope: "loaded-sample",
    });
    expect(allRes.historyLimited).toBe(true);
    expect(allRes.items[0]?.appTitle).toBe("Markdown 编辑器");
    expect(allRes.items[0]?.launchArgs).toEqual([
      "--mode",
      "edit",
      "--token",
      "[REDACTED]",
    ]);
    expect(allRes.items[0]?.confirmedCid).toBe("bafyconf1");
    expect(allRes.items[0]?.pendingDraft?.draftCid).toBe("bafydraft1");
    expect(allRes.items[0]?.published?.target).toBe(
      "ipab://team-docs/notes/release.md",
    );

    const activeRes = await client.runs({ scope: "active" });
    expect(callTool).toHaveBeenCalledWith("console_runs", { scope: "active" });
    expect(activeRes.scope).toBe("active");
  });

  it("forwards US-07 pure history runId, 7 close actions, outputGuard, recordRemoved, outputCleanup, and error codes (TC-08)", async () => {
    const { createMcpConsoleClient } = await import("../src/web/mcp-view.js");
    const callTool = vi.fn<McpAppViewClient["callTool"]>((name, args = {}) => {
      if (name === "console_session") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 10,
            sampledAt: "2026-12-14T10:00:00.000Z",
            session: {
              sessionId: String(args.sessionId),
              targetKind: "history",
              mode: "open",
              origin: "daemon",
              status: "finished",
              runId: String(args.sessionId),
              appCid: "bafyapp",
              bundleCid: "bafybundle",
              readOnly: true,
              webUrl: null,
              viewUri: null,
              pid: null,
              processAlive: false,
              revision: null,
              checkpoints: [],
              attachedViewports: [],
              metadataSource: "history",
              sdkMetadata: null,
              candidateOutputCid: null,
              outputPath: "/outputs/final.md",
              outputGuard: {
                eligible: false,
                status: "protected",
                path: "/outputs/final.md",
                expectedCid: "bafy1",
                actualCid: "bafy1",
                reason: "存在引用保护",
                blockingRefs: ["active-session:sess-99 (inputCid)"],
              },
              controlVersion: "cv-hist-1",
              isSelf: false,
              allowedCloseActions: [
                {
                  action: "remove",
                  label: "仅移除记录",
                  consequence: "保留 local Swarm 输出",
                },
                {
                  action: "remove-with-output",
                  label: "移除记录并删除输出",
                  consequence: "删除 local Swarm 输出并移除记录",
                },
              ],
            },
            recentOperations: [],
          },
        });
      }
      if (name === "console_close_preview") {
        if (args.sessionId === "sess-self") {
          return Promise.resolve({
            isError: true,
            content: [{ type: "text", text: "CONSOLE_FORBIDDEN: self-close" }],
          });
        }
        return Promise.resolve({
          content: [],
          structuredContent: {
            ticket: "t-us07",
            expiresAt: "2026-12-14T10:01:00.000Z",
            controlVersion: "cv-hist-1",
            target: {
              sessionId: String(args.sessionId),
              targetKind: "history",
              runId: String(args.sessionId),
              appCid: "bafyapp",
              origin: "daemon",
              mode: "open",
              status: "finished",
              readOnly: true,
              pid: null,
              processAlive: false,
              revision: null,
              dirty: false,
              submitted: null,
              isSelf: false,
              outputPath: "/outputs/final.md",
            },
            allowedActions: [],
            warnings: [],
            outputGuard:
              args.action === "remove-with-output"
                ? {
                    eligible: false,
                    status: "protected",
                    path: "/outputs/final.md",
                    expectedCid: "bafy1",
                    actualCid: "bafy1",
                    reason: "存在引用保护",
                    blockingRefs: ["active-session:sess-99 (inputCid)"],
                  }
                : null,
          },
        });
      }
      if (name === "console_close_commit") {
        if (args.ticket === "t-stale") {
          return Promise.resolve({
            isError: true,
            content: [
              { type: "text", text: "CONSOLE_STALE_TARGET: state drifted" },
            ],
          });
        }
        return Promise.resolve({
          content: [],
          structuredContent: {
            operationId: "op-us07-1",
            sessionId: "run-history-only",
            runId: "run-history-only",
            action: "remove-with-output",
            status: "completed",
            saveRequested: false,
            savedConfirmed: false,
            outputCid: null,
            candidateOutputCid: null,
            processExited: true,
            historyState: "removed",
            requestedAt: "2026-12-14T10:00:00.000Z",
            updatedAt: "2026-12-14T10:00:01.000Z",
            error: null,
            recordRemoved: true,
            outputCleanup: {
              requested: true,
              status: "deleted",
              path: "/outputs/final.md",
              reason: null,
            },
          },
        });
      }
      if (name === "console_close_status") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            operation: {
              operationId: String(args.operationId),
              sessionId: "run-history-only",
              runId: "run-history-only",
              action: "remove-with-output",
              status: "completed",
              saveRequested: false,
              savedConfirmed: false,
              outputCid: null,
              candidateOutputCid: null,
              processExited: true,
              historyState: "removed",
              requestedAt: "2026-12-14T10:00:00.000Z",
              updatedAt: "2026-12-14T10:00:01.000Z",
              error: null,
              recordRemoved: true,
              outputCleanup: {
                requested: true,
                status: "deleted",
                path: "/outputs/final.md",
                reason: null,
              },
            },
          },
        });
      }
      return Promise.resolve({
        isError: true,
        content: [{ type: "text", text: `unexpected tool ${name}` }],
      });
    });

    const client = createMcpConsoleClient(callTool);
    const detail = await client.session("run-history-only");
    expect(detail.session.targetKind).toBe("history");
    expect(detail.session.outputPath).toBe("/outputs/final.md");
    expect(detail.session.outputGuard?.status).toBe("protected");

    const preview = await client.closePreview({
      sessionId: "run-history-only",
      action: "remove-with-output",
    });
    expect(preview.outputGuard?.eligible).toBe(false);
    expect(preview.outputGuard?.blockingRefs).toContain(
      "active-session:sess-99 (inputCid)",
    );

    const commit = await client.closeCommit({
      ticket: "t-us07",
      expectedControlVersion: "cv-hist-1",
      confirmed: true,
    });
    expect(commit.recordRemoved).toBe(true);
    expect(commit.outputCleanup?.status).toBe("deleted");

    const status = await client.closeStatus("op-us07-1");
    expect(status.operation.recordRemoved).toBe(true);
    expect(status.operation.outputCleanup?.status).toBe("deleted");

    await expect(
      client.closePreview({ sessionId: "sess-self", action: "kill" }),
    ).rejects.toThrow("CONSOLE_FORBIDDEN");
    await expect(
      client.closeCommit({
        ticket: "t-stale",
        expectedControlVersion: "cv-old",
        confirmed: true,
      }),
    ).rejects.toThrow("CONSOLE_STALE_TARGET");
  });

  it("renders consistent US-07 guard switch and 3-dimension result panel inside MCP Apps ConsoleApp view (TC-12)", async () => {
    const { createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { ConsoleApp } = await import("../src/shared/ConsoleApp.js");
    const { createMcpConsoleClient } = await import("../src/web/mcp-view.js");

    const callTool = vi.fn<McpAppViewClient["callTool"]>((name, args = {}) => {
      if (name === "console_swarms") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 1,
            sampledAt: "2026-12-14T10:00:00.000Z",
            observedAt: "2026-12-14T10:00:00.000Z",
            items: [],
            defaultResolution: {
              status: "unset",
              source: "none",
              rawValue: null,
              identityKey: "local:builtin",
              reason: "unset",
            },
          },
        });
      }
      if (name === "console_profile") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 1,
            sampledAt: "2026-12-14T10:00:00.000Z",
            displayName: "Wei",
          },
        });
      }
      if (name === "console_runs") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 2,
            sampledAt: "2026-12-14T10:00:00.000Z",
            scope: "all",
            items: [
              {
                key: "run:hist-mcp",
                runId: "run-hist-mcp",
                sessionId: null,
                origin: "daemon",
                appCid: "bafyapp",
                appTitle: "历史报告生成",
                inputCid: "bafyin",
                outputCid: "bafyout",
                outputPath: "/outputs/mcp-report.md",
                candidateOutputCid: null,
                phase: "succeeded",
                sessionStatus: "finished",
                readOnly: true,
                startedAt: "2026-12-14T09:00:00.000Z",
                endedAt: "2026-12-14T09:10:00.000Z",
                revision: null,
                dirty: false,
                submitted: true,
                changedFromInput: true,
                checkpointsCount: 0,
                metadataSource: "history",
                metadataObservedAt: "2026-12-14T09:10:00.000Z",
                webUrl: null,
                viewUri: null,
                pid: null,
                processAlive: false,
                historyEnabled: true,
                logState: "enabled",
                retentionState: "retained",
                error: null,
              },
            ],
            nextCursor: null,
          },
        });
      }
      if (name === "console_session") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 3,
            sampledAt: "2026-12-14T10:00:00.000Z",
            session: {
              sessionId: "run-hist-mcp",
              targetKind: "history",
              mode: "open",
              origin: "daemon",
              status: "finished",
              runId: "run-hist-mcp",
              appCid: "bafyapp",
              bundleCid: null,
              readOnly: true,
              webUrl: null,
              viewUri: null,
              pid: null,
              processAlive: false,
              revision: null,
              checkpoints: [],
              attachedViewports: [],
              metadataSource: "history",
              sdkMetadata: null,
              candidateOutputCid: null,
              outputPath: "/outputs/mcp-report.md",
              controlVersion: "cv-mcp-1",
              isSelf: false,
              allowedCloseActions: [
                {
                  action: "remove",
                  label: "仅移除记录",
                  consequence: "保留 local Swarm 输出",
                },
                {
                  action: "remove-with-output",
                  label: "移除记录并删除输出",
                  consequence: "删除输出并移除记录",
                },
              ],
            },
            recentOperations: [],
          },
        });
      }
      if (name === "console_close_preview") {
        const isDelete = args.action === "remove-with-output";
        return Promise.resolve({
          content: [],
          structuredContent: {
            ticket: isDelete ? "t-mcp-del" : "t-mcp-rm",
            expiresAt: "2026-12-14T10:01:00.000Z",
            controlVersion: "cv-mcp-1",
            target: {
              sessionId: "run-hist-mcp",
              targetKind: "history",
              runId: "run-hist-mcp",
              appCid: "bafyapp",
              origin: "daemon",
              mode: "open",
              status: "finished",
              readOnly: true,
              pid: null,
              processAlive: false,
              revision: null,
              dirty: false,
              submitted: true,
              isSelf: false,
              outputPath: "/outputs/mcp-report.md",
            },
            allowedActions: [
              {
                action: "remove",
                label: "仅移除记录",
                consequence: "保留 local Swarm 输出",
              },
              {
                action: "remove-with-output",
                label: "移除记录并删除输出",
                consequence: "删除输出并移除记录",
              },
            ],
            warnings: [],
            outputGuard: isDelete
              ? {
                  eligible: false,
                  status: "protected",
                  path: "/outputs/mcp-report.md",
                  expectedCid: "bafyout",
                  actualCid: "bafyout",
                  reason: "仍被其他历史记录引用",
                  blockingRefs: ["history-run:run-88 (outputPath)"],
                }
              : null,
          },
        });
      }
      if (name === "console_close_commit") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            operationId: "op-mcp-rm",
            sessionId: "run-hist-mcp",
            runId: "run-hist-mcp",
            action: "remove",
            status: "completed",
            saveRequested: false,
            savedConfirmed: false,
            outputCid: null,
            candidateOutputCid: null,
            processExited: true,
            historyState: "removed",
            requestedAt: "2026-12-14T10:00:00.000Z",
            updatedAt: "2026-12-14T10:00:01.000Z",
            error: null,
            recordRemoved: true,
            outputCleanup: {
              requested: false,
              status: "not-requested",
              path: "/outputs/mcp-report.md",
              reason: null,
            },
          },
        });
      }
      if (name === "console_connections") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 1,
            sampledAt: "2026-12-14T00:00:00.000Z",
            observedAt: "2026-12-14T00:00:00.000Z",
            items: [],
            nextCursor: null,
          },
        });
      }
      if (name === "console_overview") {
        return Promise.reject(new Error("overview-unused-in-test"));
      }
      return Promise.resolve({ content: [], structuredContent: {} });
    });

    const client = createMcpConsoleClient(callTool);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(ConsoleApp, {
            initial: {
              config: {
                schemaVersion: 1,
                title: "IPAB System Console",
                defaultTab: "runs",
              },
              overview: null,
              error: null,
            },
            client,
            pollIntervalMs: 60_000,
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      // Click pure history run row -> loads console_session("run-hist-mcp")
      await vi.waitFor(() => {
        expect(
          host.querySelector<HTMLButtonElement>(
            '[data-session-key="run:hist-mcp"]',
          ),
        ).toBeTruthy();
      });
      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-session-key="run:hist-mcp"]',
          )!
          .click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(callTool).toHaveBeenCalledWith("console_session", {
        sessionId: "run-hist-mcp",
      });

      // Open remove-with-output -> guard blocks confirm -> switch to remove -> confirm
      const delBtn = [...host.querySelectorAll("button")].find(
        (b) => b.textContent === "移除记录并删除输出",
      )!;
      await act(async () => {
        delBtn.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      const submitBtn = host.querySelector<HTMLButtonElement>(
        '[data-testid="close-confirm-submit"]',
      )!;
      expect(submitBtn.disabled).toBe(true);
      expect(host.textContent).toContain("history-run:run-88 (outputPath)");

      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-switch-remove-only"]',
          )!
          .click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(callTool).toHaveBeenCalledWith("console_close_preview", {
        sessionId: "run-hist-mcp",
        action: "remove",
      });
      const submitAfterSwitch = host.querySelector<HTMLButtonElement>(
        '[data-testid="close-confirm-submit"]',
      )!;
      expect(submitAfterSwitch.disabled).toBe(false);

      await act(async () => {
        submitAfterSwitch.click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        host.querySelector('[data-testid="session-close-result-panel"]')
          ?.textContent,
      ).toContain("local Swarm 输出已保留");

      // UX-01 TC-13: MCP Apps entry shares identical TopBar segmented switching and System Settings nav
      expect(
        host.querySelector('[data-testid="global-system-view"]'),
      ).toBeNull();
      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-testid="workspace-tab-files"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(
        host
          .querySelector('[data-testid="workspace-tab-files"]')
          ?.getAttribute("aria-selected"),
      ).toBe("true");
      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-testid="swarm-profile-trigger"]',
          )!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        document
          .querySelector<HTMLElement>(
            '[data-testid="menu-open-system-settings"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(
        host.querySelector('[data-testid="global-system-view"]'),
      ).toBeTruthy();
      expect(
        host.querySelector('[data-testid="system-nav-connections"]'),
      ).toBeTruthy();
    } finally {
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
      host.remove();
    }
  });

  it("renders identical OS-level close confirmation and four-state negotiation results in MCP Apps View (TC-28)", async () => {
    const { createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { ConsoleApp } = await import("../src/shared/ConsoleApp.js");
    const { createMcpConsoleClient } = await import("../src/web/mcp-view.js");

    const callTool = vi.fn((name: string, args: Record<string, unknown>) => {
      if (name === "console_swarms") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 1,
            sampledAt: "2026-12-15T00:00:00.000Z",
            observedAt: "2026-12-15T00:00:00.000Z",
            items: [],
            defaultResolution: {
              status: "unset",
              source: "none",
              rawValue: null,
              identityKey: "local:builtin",
              reason: "unset",
            },
          },
        });
      }
      if (name === "console_profile") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 1,
            sampledAt: "2026-12-15T00:00:00.000Z",
            displayName: "Tester",
          },
        });
      }
      if (name === "console_runs") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 1,
            sampledAt: "2026-12-15T00:00:00.000Z",
            scope: "all",
            items: [
              {
                key: "run:mcp-neg",
                runId: "run-mcp-neg",
                sessionId: "sess-mcp-neg",
                origin: "open",
                appCid: "bafyapp",
                appTitle: "Open Note",
                inputCid: "bafyin",
                outputCid: null,
                candidateOutputCid: null,
                phase: "running",
                sessionStatus: "active",
                readOnly: false,
                startedAt: "2026-12-15T00:00:00.000Z",
                endedAt: null,
                revision: 2,
                dirty: true,
                submitted: false,
                changedFromInput: true,
                checkpointsCount: 0,
                metadataSource: "sdk-report",
                metadataObservedAt: "2026-12-15T00:00:00.000Z",
                webUrl: null,
                viewUri: null,
                pid: 888,
                processAlive: true,
                historyEnabled: true,
                logState: "enabled",
                retentionState: "active-execution",
                error: null,
              },
            ],
            nextCursor: null,
          },
        });
      }
      if (name === "console_session") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            snapshotVersion: 2,
            sampledAt: "2026-12-15T00:00:00.000Z",
            session: {
              sessionId: "sess-mcp-neg",
              targetKind: "session",
              mode: "open",
              origin: "daemon",
              status: "active",
              runId: "run-mcp-neg",
              appCid: "bafyapp",
              bundleCid: null,
              readOnly: false,
              webUrl: null,
              viewUri: null,
              pid: 888,
              processAlive: true,
              revision: 2,
              checkpoints: [],
              attachedViewports: [],
              metadataSource: "sdk-report",
              sdkMetadata: null,
              candidateOutputCid: null,
              controlVersion: "cv-mcp-neg",
              isSelf: false,
              allowedCloseActions: [
                {
                  action: "close",
                  label: "Close session",
                  consequence: "Negotiate graceful shutdown.",
                },
                {
                  action: "kill",
                  label: "Force Kill",
                  consequence: "Forcefully terminate.",
                },
              ],
            },
            recentOperations: [],
          },
        });
      }
      if (name === "console_close_preview") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            ticket: `ticket-${String(args["action"])}`,
            expiresAt: "2026-12-15T00:01:00.000Z",
            controlVersion: "cv-mcp-neg",
            target: {
              sessionId: "sess-mcp-neg",
              runId: "run-mcp-neg",
              appCid: "bafyapp",
              origin: "daemon",
              mode: "open",
              status: "active",
              readOnly: false,
              pid: 888,
              processAlive: true,
              revision: 2,
              dirty: true,
              submitted: false,
              isSelf: false,
            },
            allowedActions: [
              {
                action: "close",
                label: "Close session",
                consequence: "Negotiate graceful shutdown.",
              },
              {
                action: "kill",
                label: "Force Kill",
                consequence: "Forcefully terminate.",
              },
            ],
            warnings: [],
          },
        });
      }
      if (name === "console_close_commit") {
        return Promise.resolve({
          content: [],
          structuredContent: {
            operationId: "op-mcp-rejected",
            sessionId: "sess-mcp-neg",
            runId: "run-mcp-neg",
            action: "close",
            status: "rejected",
            negotiation: {
              outcome: "rejected",
              decision: "rejected",
              appReason: "MCP View 内嵌编辑暂不可关闭",
              appCode: "UNSAVED_CHANGES",
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: null,
              signal: null,
            },
            outputCid: null,
            candidateOutputCid: null,
            processExited: false,
            historyState: "unchanged",
            requestedAt: "2026-12-15T00:00:01.000Z",
            updatedAt: "2026-12-15T00:00:02.000Z",
            error: "MCP View 内嵌编辑暂不可关闭",
          },
        });
      }
      return Promise.resolve({ content: [], structuredContent: {} });
    });

    const client = createMcpConsoleClient(callTool);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(ConsoleApp, {
            initial: {
              config: {
                schemaVersion: 1,
                title: "IPAB System Console",
                defaultTab: "runs",
              },
              overview: null,
              error: null,
            },
            client,
            pollIntervalMs: 60_000,
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      await vi.waitFor(() => {
        expect(
          host.querySelector('[data-session-key="run:mcp-neg"]'),
        ).toBeTruthy();
      });
      await act(async () => {
        host
          .querySelector<HTMLButtonElement>('[data-session-key="run:mcp-neg"]')!
          .click();
        await Promise.resolve();
        await Promise.resolve();
      });

      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-testid="session-close-trigger"]',
          )!
          .click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(host.querySelector("#close-confirm-title")?.textContent).toBe(
        "确认：关闭会话（协商退出）",
      );
      expect(
        host.querySelector('[data-testid="close-dirty-three-way"]'),
      ).toBeNull();

      await act(async () => {
        host
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-confirm-submit"]',
          )!
          .click();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(callTool).toHaveBeenCalledWith("console_close_preview", {
        sessionId: "sess-mcp-neg",
        action: "close",
      });
      const panel = host.querySelector(
        '[data-testid="session-close-result-panel"]',
      )!;
      expect(panel.getAttribute("role")).toBe("status");
      expect(
        panel.querySelector('[data-testid="close-fact-negotiation"]')
          ?.textContent,
      ).toContain("MCP View 内嵌编辑暂不可关闭");
      expect(
        panel.querySelector('[data-testid="close-result-retry-close-btn"]'),
      ).toBeTruthy();
      expect(
        panel.querySelector('[data-testid="close-result-force-kill-btn"]'),
      ).toBeTruthy();
    } finally {
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
      host.remove();
    }
  });

  it("forwards setSessionNote and sessionNoteHistory and preserves ConsoleToolError code/details on conflict (auto-19 & auto-20)", async () => {
    const { ConsoleToolError } = await import("../src/shared/model.js");
    const { createMcpConsoleClient } = await import("../src/web/mcp-view.js");
    const callTool = vi.fn<McpAppViewClient["callTool"]>((name, args = {}) => {
      if (name === "console_session_note_set") {
        if (args.expectedNoteVersion === 0 && args.note === "stale-draft") {
          return Promise.resolve({
            isError: true,
            content: [
              {
                type: "text",
                text: "NOTE_VERSION_CONFLICT: Session note version conflict.",
              },
            ],
            structuredContent: {
              code: "NOTE_VERSION_CONFLICT",
              message: "Session note version conflict.",
              details: {
                sessionId: "sess-1",
                expectedNoteVersion: 0,
                currentNoteVersion: 2,
                currentNote: "远端最新便签",
                currentNoteUpdatedAt: "2026-12-15T01:20:00.000Z",
              },
            },
          });
        }
        return Promise.resolve({
          content: [{ type: "text", text: "updated" }],
          structuredContent: {
            sessionId: String(args.sessionId),
            note: (args.note as string | null) ?? null,
            noteUpdatedAt: "2026-12-15T01:25:00.000Z",
            noteVersion: Number(args.expectedNoteVersion) + 1,
            changed: true,
            event: {
              seq: Number(args.expectedNoteVersion) + 1,
              createdAt: "2026-12-15T01:25:00.000Z",
              previousNote: null,
              nextNote: (args.note as string | null) ?? null,
            },
          },
        });
      }
      if (name === "console_session_note_history") {
        return Promise.resolve({
          content: [{ type: "text", text: "history" }],
          structuredContent: {
            sessionId: String(args.sessionId),
            note: "当前便签",
            noteUpdatedAt: "2026-12-15T01:25:00.000Z",
            noteVersion: 2,
            totalEvents: 2,
            order: args.order ?? "desc",
            events: [
              {
                seq: 2,
                createdAt: "2026-12-15T01:25:00.000Z",
                previousNote: "旧便签",
                nextNote: "当前便签",
              },
            ],
            nextCursorSeq: 2,
          },
        });
      }
      return Promise.resolve({
        isError: true,
        content: [{ type: "text", text: `unexpected ${name}` }],
      });
    });

    const client = createMcpConsoleClient(callTool);
    const saved = await client.setSessionNote({
      sessionId: "sess-1",
      note: "新便签",
      expectedNoteVersion: 1,
    });
    expect(callTool).toHaveBeenCalledWith("console_session_note_set", {
      sessionId: "sess-1",
      note: "新便签",
      expectedNoteVersion: 1,
    });
    expect(saved.noteVersion).toBe(2);

    let caught: unknown;
    try {
      await client.setSessionNote({
        sessionId: "sess-1",
        note: "stale-draft",
        expectedNoteVersion: 0,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ConsoleToolError);
    expect((caught as InstanceType<typeof ConsoleToolError>).code).toBe(
      "NOTE_VERSION_CONFLICT",
    );
    expect((caught as InstanceType<typeof ConsoleToolError>).details).toEqual({
      sessionId: "sess-1",
      expectedNoteVersion: 0,
      currentNoteVersion: 2,
      currentNote: "远端最新便签",
      currentNoteUpdatedAt: "2026-12-15T01:20:00.000Z",
    });

    const hist = await client.sessionNoteHistory({
      sessionId: "sess-1",
      order: "desc",
      limit: 50,
    });
    expect(callTool).toHaveBeenCalledWith("console_session_note_history", {
      sessionId: "sess-1",
      order: "desc",
      limit: 50,
    });
    expect(hist.events).toHaveLength(1);
    expect(hist.nextCursorSeq).toBe(2);
  });
});

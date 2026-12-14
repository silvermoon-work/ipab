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
  });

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
});

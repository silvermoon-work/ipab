// @vitest-environment jsdom
import { act } from "react";
import {
  connectMcpAppView,
  type McpAppViewClient,
} from "@ipab/open-sdk/mcp-apps/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@ipab/open-sdk/mcp-apps/view", () => ({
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
    const callTool = vi.fn<McpAppViewClient["callTool"]>(() =>
      Promise.resolve({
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
      }),
    );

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
});

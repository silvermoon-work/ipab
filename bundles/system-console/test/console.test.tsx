// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ConsoleApp } from "../src/shared/ConsoleApp.js";
import { SessionInspector } from "../src/shared/SessionInspector.js";
import { copyTextWithFallback } from "../src/shared/clipboard.js";
import {
  closeActionConfirmButtonLabel,
  closeActionDefaultConsequence,
  closeActionDefaultLabel,
  closeActionModalTitle,
  closeOperationStatusLabel,
  deriveRuntimeStatus,
  deriveSaveOutputStatus,
  describeCleanupFact,
  describeNegotiationFact,
  describeProcessExitFact,
  extractConsoleErrorCode,
  extractNoteVersionConflict,
  formatExactTimestamp,
  formatLaunchCommand,
  formatRelativeTime,
  formatSessionDuration,
  matchesSessionQuery,
  outputGuardStatusLabel,
  retentionStateLabel,
  sessionNoteEventActionLabel,
  sessionPrimaryTitle,
  sessionSecondaryContext,
} from "../src/shared/sessions-model.js";
import { createMcpConsoleClient } from "../src/web/mcp-view.js";
import {
  ConsoleToolError,
  formatCidContentLink,
  parentDirPath,
  type ConnectionsResponse,
  type ConsoleClientPort,
  type ConsoleEmbedClientPort,
  type ConsoleFsEntry,
  type ConsoleFsListResponse,
  type ConsoleFsSearchResponse,
  type DiagnosticsResponse,
  type InitialConsoleBootstrap,
  type OverviewResponse,
  type RunEntry,
  type RunsResponse,
  type StorageResponse,
  type SwarmCatalogEntry,
  type SwarmsResponse,
} from "../src/shared/model.js";

function setReactInputValue(el: HTMLInputElement, val: string): void {
  Reflect.set(HTMLInputElement.prototype, "value", val, el);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

function buttonLabel(button: Element): string {
  return (button.getAttribute("aria-label") ?? button.textContent).trim();
}

function openSwarmProfileMenu(container: HTMLElement): void {
  const trigger = container.querySelector<HTMLButtonElement>(
    '[data-testid="swarm-profile-trigger"]',
  );
  if (!trigger) throw new Error("Missing swarm-profile-trigger");
  trigger.click();
}

function getSwarmProfileTriggerText(container: HTMLElement): string {
  const trigger = container.querySelector(
    '[data-testid="swarm-profile-trigger"]',
  );
  return trigger?.textContent ?? "";
}

async function selectSwarmViaMenu(
  container: HTMLElement,
  identityKey: string,
): Promise<void> {
  await act(async () => {
    openSwarmProfileMenu(container);
    await Promise.resolve();
  });
  const item = [
    ...document.querySelectorAll<HTMLElement>("[data-swarm-key]"),
  ].find((el) => el.getAttribute("data-swarm-key") === identityKey);
  if (!item) {
    throw new Error(`Missing swarm menu item for ${identityKey}`);
  }
  await act(async () => {
    item.click();
    await Promise.resolve();
  });
}

async function selectWorkspaceTab(
  container: HTMLElement,
  workspace: "files" | "runs",
): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>(
    `[data-testid="workspace-tab-${workspace}"]`,
  );
  if (!btn) {
    throw new Error(`Missing workspace tab button for ${workspace}`);
  }
  await act(async () => {
    btn.click();
    await Promise.resolve();
  });
}

async function openSystemSettingsViaMenu(
  container: HTMLElement,
  section?: "connections" | "storage" | "diagnostics" | "profile",
): Promise<void> {
  await act(async () => {
    openSwarmProfileMenu(container);
    await Promise.resolve();
  });
  if (section === "profile") {
    const profileItem = document.querySelector<HTMLElement>(
      '[data-testid="menu-open-profile"]',
    );
    if (!profileItem) {
      throw new Error("Missing menu-open-profile item");
    }
    await act(async () => {
      profileItem.click();
      await Promise.resolve();
    });
    return;
  }
  const settingsItem = document.querySelector<HTMLElement>(
    '[data-testid="menu-open-system-settings"]',
  );
  if (!settingsItem) {
    throw new Error("Missing menu-open-system-settings item");
  }
  await act(async () => {
    settingsItem.click();
    await Promise.resolve();
  });
  if (section) {
    const navBtn = container.querySelector<HTMLButtonElement>(
      `[data-testid="system-nav-${section}"]`,
    );
    if (!navBtn) {
      throw new Error(`Missing system-nav-${section} button`);
    }
    await act(async () => {
      navBtn.click();
      await Promise.resolve();
    });
  }
}

function sampleBootstrap(): InitialConsoleBootstrap {
  return {
    config: {
      schemaVersion: 1,
      title: "IPAB System Console",
      defaultTab: "overview",
    },
    overview: {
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
          activeCount: 1,
          historySampleCount: 2,
          sessionsCount: 1,
          closeOperationsCount: 0,
        },
        source: "daemon+registry+history",
        observedAt: "2026-12-08T01:00:00.000Z",
        sampledAt: "2026-12-08T01:00:00.000Z",
        completeness: "complete",
        stale: false,
        error: null,
      },
      connections: {
        value: { total: 2, stale: 1, unhealthy: 0 },
        source: "state+hub-registry",
        observedAt: "2026-12-08T01:00:00.000Z",
        sampledAt: "2026-12-08T01:00:00.000Z",
        completeness: "complete",
        stale: false,
        error: null,
      },
      storage: {
        value: {
          cachedBytes: 4096,
          pinnedBytes: 1024,
          protectedBytes: 2048,
          reclaimableBytes: null,
          ownersCount: 1,
          complete: true,
        },
        source: "ipfs-store-retention",
        observedAt: "2026-12-08T01:00:00.000Z",
        sampledAt: "2026-12-08T01:00:00.000Z",
        completeness: "complete",
        stale: false,
        error: null,
      },
      diagnostics: {
        value: {
          totalRetained: 1,
          recentConflicts: 1,
          coverageStart: "2026-12-08T00:00:00.000Z",
        },
        source: "console-diagnostics-journal",
        observedAt: "2026-12-08T01:00:00.000Z",
        sampledAt: "2026-12-08T01:00:00.000Z",
        completeness: "complete",
        stale: false,
        error: null,
      },
    },
    error: null,
  };
}

function makeSwarmEntry(
  overrides: Partial<SwarmCatalogEntry> & { identityKey: string },
): SwarmCatalogEntry {
  return {
    transport: "hub",
    alias: "team",
    displayName: "team",
    disambiguator: "https://hub.example.invalid (owner1)",
    url: "https://hub.example.invalid",
    owner: "ed25519:owner1",
    swarmId: "swarm-1",
    availability: "available",
    reachability: "ok",
    trust: "ok",
    read: "ok",
    write: "unknown",
    lastSeq: 10,
    lastHeadCid: "bafkreihead10",
    observedAt: "2026-12-08T01:00:00.000Z",
    lastSuccessAt: "2026-12-08T01:00:00.000Z",
    lastFailureAt: null,
    stale: false,
    errorCode: null,
    errorMessage: null,
    ...overrides,
  };
}

function sampleSwarmsResponse(
  overrides: Partial<SwarmsResponse> = {},
): SwarmsResponse {
  return {
    snapshotVersion: 1,
    sampledAt: "2026-12-08T01:00:00.000Z",
    observedAt: "2026-12-08T01:00:00.000Z",
    items: [
      makeSwarmEntry({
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
      }),
    ],
    defaultResolution: {
      status: "resolved",
      source: "config",
      rawValue: "local",
      identityKey: "local:builtin",
      reason: null,
    },
    ...overrides,
  };
}

function makeFakeClient(): ConsoleClientPort {
  return {
    overview: vi.fn<ConsoleClientPort["overview"]>(() =>
      Promise.resolve(sampleBootstrap().overview!),
    ),
    swarms: vi.fn<ConsoleClientPort["swarms"]>(() =>
      Promise.resolve(sampleSwarmsResponse()),
    ),
    profile: vi.fn<ConsoleClientPort["profile"]>(() =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        displayName: "Wei",
      }),
    ),
    fsLs: vi.fn<ConsoleClientPort["fsLs"]>(({ identityKey, path = "" }) =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey,
        path,
        cid: "bafyroot1",
        parentPath: path.includes("/")
          ? path.slice(0, path.lastIndexOf("/"))
          : path
            ? ""
            : null,
        isInsideBundle: false,
        entries: [],
        total: 0,
        truncated: false,
        nextCursor: null,
        source: "cache",
      }),
    ),
    fsStat: vi.fn<ConsoleClientPort["fsStat"]>(({ identityKey, path }) =>
      Promise.resolve({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey,
        entry: {
          name: path.split("/").pop() ?? path,
          path,
          kind: "file",
          cid: "bafystat1",
          contentLink: "ipfs://bafystat1",
          title: null,
          description: null,
          schemaCid: null,
          size: 128,
          entryCount: null,
          available: true,
          unavailableReason: null,
        },
        source: "cache",
      }),
    ),
    fsSearch: vi.fn<ConsoleClientPort["fsSearch"]>(
      ({ identityKey, q, limit = 30, offset = 0 }) =>
        Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey,
          query: q,
          scope: "entire-swarm",
          indexedAt: "2026-12-08T01:00:00.000Z",
          offset,
          limit,
          total: 0,
          hasMore: false,
          nextOffset: null,
          matches: [],
        }),
    ),
    runs: vi.fn<ConsoleClientPort["runs"]>(({ scope = "active" }) =>
      Promise.resolve({
        snapshotVersion: 2,
        sampledAt: "2026-12-08T01:00:05.000Z",
        scope,
        items: [
          {
            key: "run:r1",
            runId: "r1",
            sessionId: "sess-1",
            origin: "daemon",
            appCid: "bafkreiapp1",
            inputCid: "bafkreiinput1",
            outputCid: null,
            candidateOutputCid: "bafkreicand1",
            phase: "running",
            sessionStatus: "active",
            readOnly: false,
            startedAt: "2026-12-08T00:59:00.000Z",
            endedAt: null,
            revision: 3,
            dirty: true,
            submitted: false,
            changedFromInput: true,
            checkpointsCount: 1,
            metadataSource: "sdk-report",
            metadataObservedAt: "2026-12-08T01:00:00.000Z",
            webUrl: "http://127.0.0.1:41234/",
            viewUri: null,
            pid: 1234,
            processAlive: true,
            historyEnabled: true,
            logState: "enabled",
            retentionState: "active-execution",
            error: null,
            note: null,
            noteUpdatedAt: null,
            noteVersion: 0,
          },
        ],
        nextCursor: null,
      }),
    ),
    session: vi.fn<ConsoleClientPort["session"]>((sessionId: string) =>
      Promise.resolve({
        snapshotVersion: 3,
        sampledAt: "2026-12-08T01:00:05.000Z",
        session: {
          sessionId,
          mode: "open",
          origin: "daemon",
          status: "active",
          runId: "r1",
          appCid: "bafkreiapp1",
          bundleCid: "bafkreiinput1",
          readOnly: false,
          webUrl: "http://127.0.0.1:41234/",
          viewUri: null,
          pid: 1234,
          processAlive: true,
          revision: 3,
          checkpoints: [
            {
              bundleCid: "bafkreicp1",
              revision: 2,
              createdAt: "2026-12-08T00:59:30.000Z",
            },
          ],
          attachedViewports: ["vp-1"],
          metadataSource: "sdk-report",
          sdkMetadata: null,
          candidateOutputCid: "bafkreicand1",
          controlVersion: "cv-123",
          isSelf: false,
          allowedCloseActions: [
            {
              action: "close",
              label: "关闭",
              consequence: "协商关闭会话",
            },
            {
              action: "kill",
              label: "强制终止",
              consequence: "直接终止进程树",
            },
          ],
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
        },
        recentOperations: [],
      }),
    ),
    setSessionNote: vi.fn<ConsoleClientPort["setSessionNote"]>(
      ({ sessionId, note, expectedNoteVersion }) =>
        Promise.resolve({
          sessionId,
          note,
          noteUpdatedAt: "2026-12-15T01:15:00.000Z",
          noteVersion: expectedNoteVersion + 1,
          changed: true,
          event: {
            seq: expectedNoteVersion + 1,
            createdAt: "2026-12-15T01:15:00.000Z",
            previousNote: null,
            nextNote: note,
          },
        }),
    ),
    sessionNoteHistory: vi.fn<ConsoleClientPort["sessionNoteHistory"]>(
      ({ sessionId, order = "desc" }) =>
        Promise.resolve({
          sessionId,
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
          totalEvents: 0,
          order,
          events: [],
          nextCursorSeq: null,
        }),
    ),
    connections: vi.fn<ConsoleClientPort["connections"]>(() =>
      Promise.resolve({
        snapshotVersion: 4,
        sampledAt: "2026-12-08T01:00:05.000Z",
        observedAt: "2026-12-08T01:00:00.000Z",
        items: [
          {
            identityKey: "local:builtin",
            transport: "local",
            alias: "local",
            url: null,
            owner: null,
            swarmId: "local",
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
        nextCursor: null,
      }),
    ),
    storage: vi.fn<ConsoleClientPort["storage"]>(() =>
      Promise.resolve({
        snapshotVersion: 5,
        sampledAt: "2026-12-08T01:00:05.000Z",
        observedAt: "2026-12-08T01:00:05.000Z",
        completeness: "complete",
        storage: {
          cachedBytes: 4096,
          pinnedBytes: 1024,
          protectedBytes: 2048,
          reclaimableBytes: null,
          complete: true,
          incompleteReason: null,
          truncated: false,
          overlapNote: "Owners may share blocks.",
          reclaimableNote: "Reclaimable is null.",
          tempProtection: {
            intentRoots: 1,
            directIntentRoots: 0,
            stagedBlocks: 2,
            uniqueLocalBytes: 512,
          },
          hostBuiltin: {
            count: 2,
            names: ["swarm-explorer", "system-console"],
            totalBlockBytes: 8192,
            note: "Packaged with CLI.",
          },
          owners: [
            {
              ownerId: "run:r1",
              category: "active-run",
              lifecycle: "execution-scoped",
              recursiveRoots: ["cid-a"],
              directRoots: [],
              uniqueLocalBytes: 2048,
              complete: true,
              missingBlocks: [],
            },
          ],
          nextCursor: null,
        },
      }),
    ),
    diagnostics: vi.fn<ConsoleClientPort["diagnostics"]>(() =>
      Promise.resolve({
        snapshotVersion: 6,
        sampledAt: "2026-12-08T01:00:05.000Z",
        coverageStart: "2026-12-08T00:00:00.000Z",
        totalRetained: 1,
        items: [
          {
            schemaVersion: 1,
            eventId: "ev-1",
            observedAt: "2026-12-08T00:59:50.000Z",
            source: "cli-hub",
            swarm: {
              alias: "team",
              url: "https://hub.example.invalid",
              owner: "owner",
              swarmId: "0123456789abcdef",
            },
            operation: "fs.mutate",
            status: "conflict",
            path: "/docs/<script>bad</script>",
            expectedCid: "cid-exp",
            actualCid: "cid-act",
            seq: 9,
            headCid: "cid-head-9",
            code: "PATH_CONFLICT",
            message: "conflict",
            mergeEvidence: "unknown",
          },
        ],
        nextCursor: null,
      }),
    ),
    log: vi.fn<ConsoleClientPort["log"]>(({ runId, stream }) =>
      Promise.resolve({
        snapshotVersion: 7,
        sampledAt: "2026-12-08T01:00:05.000Z",
        runId,
        stream,
        page: {
          state: "ok",
          text: "safe log line [REDACTED]",
          offsetBytes: 0,
          nextOffsetBytes: null,
          totalBytes: 24,
          truncated: false,
          error: null,
        },
      }),
    ),
    refresh: vi.fn<ConsoleClientPort["refresh"]>(() =>
      Promise.resolve({
        sampledAt: "2026-12-08T01:00:06.000Z",
        refreshed: 1,
        failed: 0,
        connections: [],
      }),
    ),
    closePreview: vi.fn<ConsoleClientPort["closePreview"]>(({ sessionId }) =>
      Promise.resolve({
        ticket: "ticket-1",
        expiresAt: "2026-12-08T01:01:00.000Z",
        controlVersion: "cv-123",
        target: {
          sessionId,
          runId: "r1",
          appCid: "bafkreiapp1",
          origin: "daemon",
          mode: "open",
          status: "active",
          readOnly: false,
          pid: 1234,
          processAlive: true,
          revision: 3,
          dirty: true,
          submitted: false,
          isSelf: false,
        },
        allowedActions: [],
        warnings: ["Closing never publishes automatically."],
      }),
    ),
    closeCommit: vi.fn<ConsoleClientPort["closeCommit"]>(() =>
      Promise.resolve({
        operationId: "op-99",
        sessionId: "sess-1",
        runId: "r1",
        action: "close",
        status: "completed",
        negotiation: {
          outcome: "exited_gracefully",
          decision: "accepted",
          appReason: "已暂存本机草稿并优雅退出",
          appCode: "DRAFT_SUSPENDED",
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 0,
          signal: null,
        },
        outputCid: "bafkreifinal",
        candidateOutputCid: "bafkreifinal",
        processExited: true,
        historyState: "committed",
        requestedAt: "2026-12-08T01:00:06.000Z",
        updatedAt: "2026-12-08T01:00:07.000Z",
        error: null,
      }),
    ),
    closeStatus: vi.fn<ConsoleClientPort["closeStatus"]>(
      (operationId: string) =>
        Promise.resolve({
          operation: {
            operationId,
            sessionId: "sess-1",
            runId: "r1",
            action: "close",
            status: "completed",
            negotiation: {
              outcome: "exited_gracefully",
              decision: "accepted",
              appReason: "已暂存本机草稿并优雅退出",
              appCode: "DRAFT_SUSPENDED",
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: 0,
              signal: null,
            },
            outputCid: "bafkreifinal",
            candidateOutputCid: "bafkreifinal",
            processExited: true,
            historyState: "committed",
            requestedAt: "2026-12-08T01:00:06.000Z",
            updatedAt: "2026-12-08T01:00:07.000Z",
            error: null,
          },
        }),
    ),
  };
}

describe("System Console UI & dual adapters (mock)", { tags: ["mock"] }, () => {
  it("renders all 5 views, preserves last-known on failure, handles keyboard Escape cancel and verified close, and never closes targets on unmount (TC-11)", async () => {
    const client = makeFakeClient();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(ConsoleApp, {
            initial: sampleBootstrap(),
            client,
            pollIntervalMs: 60_000,
          }),
        );
        await Promise.resolve();
      });
      expect(container.textContent).toContain("IPAB Console");
      // defaultTab: "overview" automatically falls back to "空间与连接"
      expect(
        container.querySelector('[data-testid="global-system-view"]'),
      ).toBeTruthy();
      expect(
        container
          .querySelector('[data-testid="system-nav-connections"]')
          ?.getAttribute("aria-selected"),
      ).toBe("true");
      expect(container.textContent).toContain("空间与连接");

      // Switch to Sessions via top bar segmented control, select row, inspect log, preview close -> Escape cancel -> preview -> confirm
      const buttons = () => [...container.querySelectorAll("button")];
      await selectWorkspaceTab(container, "runs");
      expect(
        container.querySelector('[data-testid="global-system-view"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="sessions-view"]'),
      ).toBeTruthy();
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-session-key="run:r1"]')!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("关闭");

      await act(async () => {
        buttons()
          .find((b) => b.textContent.trim() === "Logs")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("safe log line [REDACTED]");

      await act(async () => {
        buttons()
          .find((b) => b.textContent === "关闭")!
          .click();
        await Promise.resolve();
      });
      expect(container.querySelector('[role="dialog"]')).toBeTruthy();

      // Escape cancels without calling closeCommit
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
        await Promise.resolve();
      });
      expect(container.querySelector('[role="dialog"]')).toBeNull();
      expect(client.closeCommit).toHaveBeenCalledTimes(0);

      // Confirm close invokes closeCommit with confirmed: true
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "关闭")!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "确认关闭会话")!
          .click();
        await Promise.resolve();
      });
      expect(client.closeCommit).toHaveBeenCalledWith(
        expect.objectContaining({ confirmed: true, ticket: "ticket-1" }),
      );
      expect(container.textContent).toContain("outcome=exited_gracefully");
      await act(async () => {
        buttons()
          .find((b) => buttonLabel(b) === "Dismiss")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain("outcome=exited_gracefully");

      // Connections (空间与连接) + Probe All
      await openSystemSettingsViaMenu(container, "connections");
      expect(container.textContent).toContain("空间与连接");
      expect(container.textContent).toContain("本机");
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="connections-probe-all"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(client.refresh).toHaveBeenCalledTimes(1);

      // Storage & Diagnostics (malicious path rendered as plain text, not executed)
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="system-nav-storage"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("未估算");
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="system-nav-diagnostics"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("/docs/<script>bad</script>");
      expect(container.querySelector("script")).toBeNull();

      // Refresh failure keeps last-known view and shows stale banner
      vi.mocked(client.diagnostics).mockRejectedValueOnce(
        new Error("daemon temporarily unavailable"),
      );
      await act(async () => {
        buttons()
          .find((b) => buttonLabel(b) === "刷新")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("daemon temporarily unavailable");
      expect(container.textContent).toContain("显示上次观测结果");
      expect(container.textContent).toContain("/docs/<script>bad</script>");

      // Unmount only tears down UI; never invokes closePreview/closeCommit
      const commitCallsBeforeUnmount = vi.mocked(client.closeCommit).mock.calls
        .length;
      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
      expect(client.closeCommit).toHaveBeenCalledTimes(
        commitCallsBeforeUnmount,
      );
    } finally {
      container.remove();
    }
  });

  it("covers history switching, stderr/next-page logs, partial storage, error paths, and visibility polling", async () => {
    vi.useFakeTimers();
    const client = makeFakeClient();
    vi.mocked(client.log).mockResolvedValueOnce({
      snapshotVersion: 7,
      sampledAt: "2026-12-08T01:00:05.000Z",
      runId: "r1",
      stream: "stdout",
      page: {
        state: "ok",
        text: "page-1",
        offsetBytes: 0,
        nextOffsetBytes: 64,
        totalBytes: 128,
        truncated: true,
        error: null,
      },
    });
    vi.mocked(client.log).mockResolvedValueOnce({
      snapshotVersion: 8,
      sampledAt: "2026-12-08T01:00:06.000Z",
      runId: "r1",
      stream: "stdout",
      page: {
        state: "disabled",
        text: "",
        offsetBytes: 64,
        nextOffsetBytes: null,
        totalBytes: null,
        truncated: false,
        error: "disabled",
      },
    });
    vi.mocked(client.storage).mockResolvedValueOnce({
      snapshotVersion: 5,
      sampledAt: "2026-12-08T01:00:05.000Z",
      observedAt: "2026-12-08T01:00:05.000Z",
      completeness: "partial",
      storage: {
        cachedBytes: 100,
        pinnedBytes: 50,
        protectedBytes: 80,
        reclaimableBytes: null,
        complete: false,
        incompleteReason: "missing_blocks",
        truncated: true,
        overlapNote: "overlap",
        reclaimableNote: "null",
        tempProtection: {
          intentRoots: 0,
          directIntentRoots: 0,
          stagedBlocks: 0,
          uniqueLocalBytes: 0,
        },
        hostBuiltin: {
          count: 1,
          names: ["system-console"],
          totalBlockBytes: 10,
          note: "separate",
        },
        owners: [
          {
            ownerId: "run:broken",
            category: "active-run",
            lifecycle: "execution-scoped",
            recursiveRoots: ["cid-x"],
            directRoots: [],
            uniqueLocalBytes: 50,
            complete: false,
            missingBlocks: ["cid-missing"],
          },
        ],
        nextCursor: null,
      },
    });

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(
          createElement(ConsoleApp, {
            initial: {
              config: {
                schemaVersion: 1,
                title: "IPAB System Console",
                defaultTab: "overview",
              },
              overview: null,
              error: null,
            },
            client,
            pollIntervalMs: 3000,
          }),
        );
        await Promise.resolve();
      });
      const buttons = () => [...container.querySelectorAll("button")];

      // Polling advances while visible, pauses while hidden, resumes on visible (defaultTab: "overview" -> "connections")
      const beforePoll = vi.mocked(client.connections).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(vi.mocked(client.connections).mock.calls.length).toBeGreaterThan(
        beforePoll,
      );
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      const hiddenCount = vi.mocked(client.connections).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6200);
      });
      expect(vi.mocked(client.connections).mock.calls.length).toBe(hiddenCount);
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });
      expect(vi.mocked(client.connections).mock.calls.length).toBeGreaterThan(
        hiddenCount,
      );

      // Runs: select row, inspect log pagination + stderr + close logs, switch scope tab
      await selectWorkspaceTab(container, "runs");
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-session-key="run:r1"]')!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent.trim() === "Logs")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("page-1");
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Next page")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("State: disabled");
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "stderr")!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "stdout")!
          .click();
        await Promise.resolve();
      });
      vi.mocked(client.log).mockRejectedValueOnce(new Error("log failed"));
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "stderr")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("log failed");
      await act(async () => {
        buttons()
          .find((b) => buttonLabel(b) === "Close logs")!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent.includes("已结束"))!
          .click();
        await Promise.resolve();
      });
      expect(client.runs).toHaveBeenCalledWith(
        { scope: "all" },
        expect.anything(),
      );

      // Partial storage warning + missing count
      await openSystemSettingsViaMenu(container, "storage");
      expect(container.textContent).toContain("部分观测");
      expect(container.textContent).toContain("missing_blocks");
      expect(container.textContent).toContain("缺失 1 块");

      // Inspect session error & close preview/commit errors handled gracefully
      await selectWorkspaceTab(container, "runs");
      await act(async () => {
        buttons()
          .find((b) => b.textContent.includes("全部"))!
          .click();
        await Promise.resolve();
      });
      vi.mocked(client.session).mockRejectedValueOnce(
        new Error("session gone"),
      );
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-session-key="run:r1"]')!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("session gone");

      // Retry inspect valid session -> discard preview/commit errors handled gracefully
      await act(async () => {
        buttons()
          .find((b) => buttonLabel(b) === "重试加载详情")!
          .click();
        await Promise.resolve();
      });
      vi.mocked(client.closePreview).mockRejectedValueOnce(
        new Error("preview denied"),
      );
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "关闭")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("preview denied");

      await act(async () => {
        buttons()
          .find((b) => b.textContent === "关闭")!
          .click();
        await Promise.resolve();
      });
      vi.mocked(client.closeCommit).mockRejectedValueOnce(
        new Error("ticket stale"),
      );
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-confirm-submit"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("ticket stale");

      // Empty runs view
      vi.mocked(client.runs).mockResolvedValueOnce({
        snapshotVersion: 9,
        sampledAt: "2026-12-08T01:00:08.000Z",
        scope: "all",
        items: [],
        nextCursor: null,
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="sessions-refresh-btn"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("本机暂无 Session 记录");

      vi.mocked(client.connections).mockResolvedValueOnce({
        snapshotVersion: 10,
        sampledAt: "2026-12-08T01:00:08.000Z",
        observedAt: null,
        items: [
          {
            identityKey: "hub:err",
            transport: "hub",
            alias: null,
            url: "https://hub.err.invalid",
            owner: "owner",
            swarmId: null,
            reachability: "error",
            trust: "unknown",
            read: "denied",
            write: "unknown",
            lastSeq: null,
            lastHeadCid: null,
            observedAt: null,
            lastSuccessAt: null,
            lastFailureAt: "2026-12-08T01:00:00.000Z",
            stale: true,
            errorCode: "HUB_UNAVAILABLE",
            errorMessage: "timeout",
          },
        ],
        nextCursor: null,
      });
      await openSystemSettingsViaMenu(container, "connections");
      expect(container.textContent).toContain("HUB_UNAVAILABLE");
      vi.mocked(client.refresh).mockRejectedValueOnce(
        new Error("probe failed"),
      );
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="connections-probe-all"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("probe failed");

      vi.mocked(client.diagnostics).mockResolvedValueOnce({
        snapshotVersion: 11,
        sampledAt: "2026-12-08T01:00:09.000Z",
        coverageStart: null,
        totalRetained: 0,
        items: [],
        nextCursor: null,
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>(
            '[data-testid="system-nav-diagnostics"]',
          )!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain(
        "观测起点以来暂无写入冲突或同步异常记录。",
      );

      // Inspect session with no allowedCloseActions + run with committed outputCid & no session
      vi.mocked(client.runs).mockResolvedValueOnce({
        snapshotVersion: 12,
        sampledAt: "2026-12-08T01:00:09.000Z",
        scope: "all",
        items: [
          {
            key: "history:h1",
            runId: "h1",
            sessionId: null,
            origin: "exec",
            appCid: "bafkreiapp1",
            inputCid: null,
            outputCid: "bafkreicommitted",
            candidateOutputCid: null,
            phase: "succeeded",
            sessionStatus: null,
            readOnly: true,
            startedAt: "2026-12-08T00:00:00.000Z",
            endedAt: "2026-12-08T00:01:00.000Z",
            revision: null,
            dirty: null,
            submitted: true,
            changedFromInput: null,
            checkpointsCount: 0,
            metadataSource: "none",
            metadataObservedAt: null,
            webUrl: null,
            viewUri: null,
            pid: null,
            processAlive: false,
            historyEnabled: true,
            logState: "disabled",
            retentionState: "retained",
            error: null,
            note: null,
            noteUpdatedAt: null,
            noteVersion: 0,
          },
          {
            key: "session:s2",
            runId: null,
            sessionId: "sess-ro",
            origin: "cli",
            appCid: null,
            inputCid: null,
            outputCid: null,
            candidateOutputCid: null,
            phase: "session-only",
            sessionStatus: "detached",
            readOnly: true,
            startedAt: "2026-12-08T00:00:00.000Z",
            endedAt: null,
            revision: null,
            dirty: null,
            submitted: null,
            changedFromInput: null,
            checkpointsCount: 0,
            metadataSource: "none",
            metadataObservedAt: null,
            webUrl: null,
            viewUri: null,
            pid: null,
            processAlive: null,
            historyEnabled: null,
            logState: "unknown",
            retentionState: "unknown",
            error: null,
            note: null,
            noteUpdatedAt: null,
            noteVersion: 0,
          },
        ],
        nextCursor: null,
      });
      await selectWorkspaceTab(container, "runs");
      vi.mocked(client.session).mockResolvedValueOnce({
        snapshotVersion: 13,
        sampledAt: "2026-12-08T01:00:10.000Z",
        session: {
          sessionId: "sess-ro",
          mode: "exec",
          origin: "cli",
          status: "finished",
          runId: null,
          appCid: null,
          bundleCid: null,
          readOnly: true,
          webUrl: null,
          viewUri: null,
          pid: null,
          processAlive: null,
          revision: null,
          checkpoints: [],
          attachedViewports: [],
          metadataSource: "none",
          sdkMetadata: null,
          candidateOutputCid: null,
          controlVersion: "cv-0",
          isSelf: false,
          allowedCloseActions: [],
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
        },
        recentOperations: [],
      });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('[data-session-key="session:s2"]')!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("当前状态无可用的受控关闭操作");

      // Empty connections list
      vi.mocked(client.connections).mockResolvedValueOnce({
        snapshotVersion: 14,
        sampledAt: "2026-12-08T01:00:10.000Z",
        observedAt: null,
        items: [],
        nextCursor: null,
      });
      await openSystemSettingsViaMenu(container, "connections");
      expect(container.textContent).toContain("暂未发现已登记的空间或连接。");

      await act(async () => {
        root.unmount();
        await Promise.resolve();
      });
    } finally {
      vi.useRealTimers();
      container.remove();
    }
  });

  it("maps MCP console client adapter to domain tool calls", async () => {
    const mcpCall = vi.fn(() =>
      Promise.resolve({ structuredContent: { ok: true } }),
    );
    const mcpClient = createMcpConsoleClient(mcpCall);
    await mcpClient.overview();
    await mcpClient.runs({ scope: "active" });
    await mcpClient.session("s1");
    await mcpClient.connections();
    await mcpClient.storage();
    await mcpClient.diagnostics();
    await mcpClient.log({ runId: "r1", stream: "stdout" });
    await mcpClient.refresh();
    await mcpClient.closePreview({ sessionId: "s1", action: "close" });
    await mcpClient.closeCommit({
      ticket: "t1",
      expectedControlVersion: "cv1",
      confirmed: true,
    });
    await mcpClient.closeStatus("op1");
    expect(mcpCall).toHaveBeenCalledTimes(11);

    // MCP error / invalid result rejects cleanly
    const errClient = createMcpConsoleClient(() =>
      Promise.resolve({
        isError: true,
        content: [{ type: "text", text: "CONSOLE_FORBIDDEN" }],
      }),
    );
    await expect(errClient.overview()).rejects.toThrow("CONSOLE_FORBIDDEN");
    await expect(
      createMcpConsoleClient(() => Promise.resolve(null)).overview(),
    ).rejects.toThrow(/Invalid MCP/);
    await expect(
      createMcpConsoleClient(() => Promise.resolve({ content: [] })).overview(),
    ).rejects.toThrow(/structuredContent/);
    await expect(
      createMcpConsoleClient(() =>
        Promise.resolve({ isError: true }),
      ).overview(),
    ).rejects.toThrow(/returned an error/);
  });

  it("renders session lifecycle reason details, nullable diagnostic fields, and close-preview cancel dismissal", async () => {
    const boot = sampleBootstrap();
    const client: ConsoleClientPort = {
      overview: vi.fn().mockResolvedValue(boot.overview!),
      swarms: vi.fn().mockResolvedValue(sampleSwarmsResponse()),
      profile: vi.fn().mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        displayName: "Wei",
      }),
      fsLs: vi.fn().mockResolvedValue({
        snapshotVersion: 1,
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
      }),
      fsStat: vi.fn(),
      fsSearch: vi.fn(),
      runs: vi.fn().mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        scope: "all",
        items: [
          {
            key: "session:s-attn",
            runId: null,
            sessionId: "s-attn",
            origin: "daemon",
            appCid: "bafy-app-attn",
            inputCid: null,
            outputCid: null,
            candidateOutputCid: null,
            phase: "session-only",
            sessionStatus: "crashed",
            sessionReason: {
              code: "app_crash",
              source: "daemon_exit",
              observedAt: "2026-12-08T00:05:00.000Z",
              exitCode: 1,
              signal: "SIGKILL",
            },
            startedAt: "2026-12-08T00:00:00.000Z",
            endedAt: "2026-12-08T00:05:00.000Z",
            pid: null,
            processAlive: null,
            readOnly: false,
            dirty: null,
            submitted: null,
            changedFromInput: null,
            checkpointsCount: 0,
            metadataSource: "registry",
            metadataObservedAt: "2026-12-08T00:05:00.000Z",
            webUrl: null,
            viewUri: null,
            revision: null,
            historyEnabled: true,
            logState: "disabled",
            retentionState: "none",
            error: null,
          },
        ],
        nextCursor: null,
      }),
      session: vi.fn().mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        session: {
          sessionId: "s-attn",
          runId: null,
          origin: "daemon",
          mode: "open",
          status: "crashed",
          readOnly: false,
          appCid: "bafy-app-attn",
          bundleCid: null,
          target: null,
          pid: null,
          processAlive: null,
          revision: null,
          dirty: null,
          candidateOutputCid: null,
          metadataSource: "registry",
          checkpoints: [],
          reason: {
            code: "app_crash",
            source: "daemon_exit",
            observedAt: "2026-12-08T00:05:00.000Z",
            exitCode: null,
            signal: null,
          },
          controlVersion: "cv-attn",
          allowedCloseActions: [
            {
              action: "cleanup",
              label: "Cleanup",
              destructive: false,
              enabled: true,
            },
          ],
          closeOperation: null,
        },
        run: null,
      }),
      connections: vi.fn().mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        items: [],
        nextCursor: null,
      }),
      storage: vi.fn().mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        summary: boot.overview!.storage.value,
        owners: [],
      }),
      diagnostics: vi.fn().mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        coverageStart: null,
        totalRetained: 1,
        items: [
          {
            eventId: "ev-nulls",
            observedAt: "2026-12-08T00:10:00.000Z",
            source: "daemon",
            swarm: { alias: null, url: null, owner: null, swarmId: null },
            operation: "fs.mutate",
            status: "conflict",
            code: "PATH_CONFLICT",
            path: null,
            expectedCid: null,
            actualCid: null,
            seq: null,
            headCid: null,
            mergeEvidence: "unknown",
            message: null,
          },
        ],
        nextCursor: null,
      }),
      log: vi.fn(),
      refresh: vi.fn().mockResolvedValue(boot.overview!),
      closePreview: vi.fn().mockResolvedValue({
        ticket: "t-attn",
        expiresAt: "2026-12-08T01:10:00.000Z",
        controlVersion: "cv-attn",
        warnings: ["Cleanup will archive this crashed session."],
        target: {
          sessionId: "s-attn",
          runId: null,
          appCid: "bafy-app-attn",
          revision: null,
          dirty: null,
        },
      }),
      closeCommit: vi.fn(),
      closeStatus: vi.fn(),
      setSessionNote: vi.fn(),
      sessionNoteHistory: vi.fn(),
    };

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(createElement(ConsoleApp, { initial: boot, client }));
        await flush();
      });
      // Switch to Sessions tab -> inspect session with reason -> open close preview -> click Cancel
      await selectWorkspaceTab(host, "runs");
      await act(async () => {
        await flush();
      });
      const sessionRow = host.querySelector<HTMLButtonElement>(
        '[data-session-key="session:s-attn"]',
      )!;
      await act(async () => {
        sessionRow.click();
        await flush();
      });
      expect(host.textContent).toContain("原因：app_crash");
      expect(host.textContent).toContain("daemon_exit");

      const cleanupBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent.includes("Cleanup"),
      )!;
      await act(async () => {
        cleanupBtn.click();
        await flush();
      });
      expect(host.textContent).toContain("确认：归档残留记录");
      const cancelModalBtn = Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent.trim() === "取消",
      )!;
      await act(async () => {
        cancelModalBtn.click();
        await flush();
      });
      expect(host.textContent).not.toContain("确认：归档残留记录");

      // Switch to Diagnostics tab to render nullable swarm/path/seq fields
      await openSystemSettingsViaMenu(host, "diagnostics");
      expect(host.textContent).toContain("PATH_CONFLICT");
      expect(host.textContent).toContain("（未记录路径）");
      expect(host.textContent).toContain("本机 / 未知空间");
      expect(
        host.querySelector('[data-testid="diagnostic-tech-details"]')
          ?.textContent,
      ).toContain("—");
    } finally {
      await act(async () => {
        root.unmount();
        await flush();
      });
      host.remove();
    }
  });
});

describe(
  "US-02 Swarm switcher UI, isolation, race guard, unavailable states, and reconciliation (mock)",
  { tags: ["mock"] },
  () => {
    function createDeferred<T>() {
      let resolve!: (val: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it("renders persistent switcher across all views, disambiguates options, shows scope badges, and highlights selected row in Connections without filtering (TC-05)", async () => {
      const localEntry = sampleSwarmsResponse().items[0]!;
      const hubTeam = makeSwarmEntry({
        identityKey: "hub:https://hub-team.example.invalid:ed25519:o1:s1",
        alias: "team",
        displayName: "team",
        disambiguator: "https://hub-team.example.invalid (ed25519:…:o1 · s1)",
        url: "https://hub-team.example.invalid",
        owner: "ed25519:o1",
        swarmId: "s1",
        lastSeq: 42,
        lastHeadCid: "bafkreihead42",
      });
      const legacyTeam = makeSwarmEntry({
        identityKey: "legacy:https://legacy-team.example.invalid",
        transport: "legacy",
        alias: "team",
        displayName: "team",
        disambiguator: "https://legacy-team.example.invalid",
        url: "https://legacy-team.example.invalid",
        owner: null,
        swarmId: null,
        availability: "unsupported",
        reachability: "unknown",
        trust: "unknown",
        read: "unknown",
        write: "unknown",
        lastSeq: null,
        lastHeadCid: null,
        observedAt: null,
      });
      const legacyUnnamed = makeSwarmEntry({
        identityKey: "legacy:https://legacy-unnamed.example.invalid",
        transport: "legacy",
        alias: null,
        displayName: "legacy-unnamed.example.invalid",
        disambiguator: "https://legacy-unnamed.example.invalid",
        url: "https://legacy-unnamed.example.invalid",
        owner: null,
        swarmId: null,
        availability: "unsupported",
        reachability: "unknown",
        trust: "unknown",
        read: "unknown",
        write: "unknown",
        lastSeq: null,
        lastHeadCid: null,
        observedAt: null,
      });

      const swarmsRes = sampleSwarmsResponse({
        items: [localEntry, hubTeam, legacyTeam, legacyUnnamed],
      });
      const client = makeFakeClient();
      vi.mocked(client.swarms).mockImplementation(() =>
        Promise.resolve(swarmsRes),
      );
      vi.mocked(client.connections).mockResolvedValue({
        snapshotVersion: 4,
        sampledAt: "2026-12-08T01:00:05.000Z",
        observedAt: "2026-12-08T01:00:00.000Z",
        items: [localEntry, hubTeam, legacyTeam, legacyUnnamed],
        nextCursor: null,
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: sampleBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await Promise.resolve();
        });

        const trigger = container.querySelector(
          '[data-testid="swarm-profile-trigger"]',
        ) as HTMLButtonElement;
        expect(trigger).toBeTruthy();
        expect(trigger.textContent).toContain("local");

        // Open menu and check disambiguated options
        await act(async () => {
          openSwarmProfileMenu(container);
          await Promise.resolve();
        });
        const menuItems = [...document.querySelectorAll("[data-swarm-key]")];
        const optionTexts = menuItems.map((o) => o.textContent);
        expect(optionTexts.some((t) => t.includes("local（本机空间）"))).toBe(
          true,
        );
        expect(
          optionTexts.some(
            (t) =>
              t.includes("team") &&
              t.includes("hub") &&
              t.includes("hub-team.example.invalid"),
          ),
        ).toBe(true);
        expect(
          optionTexts.some(
            (t) =>
              t.includes("team") &&
              t.includes("legacy") &&
              t.includes("legacy-team.example.invalid"),
          ),
        ).toBe(true);
        expect(
          optionTexts.some(
            (t) =>
              t.includes("(未命名)") &&
              t.includes("legacy-unnamed.example.invalid"),
          ),
        ).toBe(true);

        // Select hubTeam from open menu
        const hubItem = [...document.querySelectorAll("[data-swarm-key]")].find(
          (el) => el.getAttribute("data-swarm-key") === hubTeam.identityKey,
        ) as HTMLElement;
        await act(async () => {
          hubItem.click();
          await Promise.resolve();
        });

        // DefaultTab "overview" renders System Settings -> Connections; hubTeam is highlighted without filtering
        expect(getSwarmProfileTriggerText(container)).toContain("team");
        expect(container.textContent).toContain("本机全局设置");

        // Persist across Sessions + all 4 system settings sections and verify Connections highlight
        await selectWorkspaceTab(container, "runs");
        expect(getSwarmProfileTriggerText(container)).toContain("team");
        expect(
          container.querySelector('[data-testid="global-system-view"]'),
        ).toBeNull();

        for (const sectionId of [
          "connections",
          "storage",
          "diagnostics",
          "profile",
        ] as const) {
          await openSystemSettingsViaMenu(container, sectionId);
          expect(getSwarmProfileTriggerText(container)).toContain("team");
          expect(container.textContent).toContain("本机全局设置");
          if (sectionId === "connections") {
            const listItems = container.querySelectorAll(
              "[data-connection-key]",
            );
            expect(listItems.length).toBe(4);
            const selectedItem = container.querySelector(
              `[data-connection-key="${hubTeam.identityKey}"]`,
            );
            expect(selectedItem?.textContent).toContain("当前浏览");
            expect(container.textContent).toContain(
              "https://hub-team.example.invalid",
            );
          }
        }
      } finally {
        await act(async () => {
          root.unmount();
          await Promise.resolve();
        });
        container.remove();
      }
    });

    it("handles all 4 initial default states, keeps viewports isolated, and never mutates storage or closes sessions (TC-06)", async () => {
      const localEntry = sampleSwarmsResponse().items[0]!;
      const hubA = makeSwarmEntry({
        identityKey: "hub:https://a.example.invalid:o1:s1",
        alias: "hubA",
        displayName: "hubA",
      });
      const hubB = makeSwarmEntry({
        identityKey: "hub:https://b.example.invalid:o2:s2",
        alias: "hubB",
        displayName: "hubB",
      });
      const hubC = makeSwarmEntry({
        identityKey: "hub:https://c.example.invalid:o3:s3",
        alias: "hubC",
        displayName: "hubC",
      });

      const lsSpy = vi.spyOn(Storage.prototype, "setItem");
      try {
        // 1. unset -> defaults to local with dismissible status notice
        const unsetClient = makeFakeClient();
        vi.mocked(unsetClient.swarms).mockResolvedValue(
          sampleSwarmsResponse({
            items: [localEntry, hubA],
            defaultResolution: {
              status: "unset",
              source: "none",
              rawValue: null,
              identityKey: "local:builtin",
              reason: "CLI default Swarm is not set.",
            },
          }),
        );
        const c1 = document.createElement("div");
        document.body.appendChild(c1);
        const r1 = createRoot(c1);
        await act(async () => {
          r1.render(
            createElement(ConsoleApp, {
              initial: sampleBootstrap(),
              client: unsetClient,
              pollIntervalMs: 60_000,
            }),
          );
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(c1)).toContain("local");
        expect(c1.querySelector('[role="status"]')?.textContent).toContain(
          "CLI default Swarm is not set.",
        );
        const dismissNoticeBtn = [...c1.querySelectorAll("button")].find((b) =>
          buttonLabel(b).includes("关闭提示"),
        )!;
        await act(async () => {
          dismissNoticeBtn.click();
          await Promise.resolve();
        });
        expect(c1.querySelector('[role="status"]')).toBeNull();
        await act(async () => {
          r1.unmount();
          await Promise.resolve();
        });
        c1.remove();

        // 2. invalid -> no silent fallback to local, recovers on explicit pick
        const invalidClient = makeFakeClient();
        vi.mocked(invalidClient.swarms).mockResolvedValue(
          sampleSwarmsResponse({
            items: [localEntry, hubA],
            defaultResolution: {
              status: "invalid",
              source: "config",
              rawValue: "ghost",
              identityKey: null,
              reason:
                'Default Swarm "ghost" does not match any registered Swarm.',
            },
          }),
        );
        const c2 = document.createElement("div");
        document.body.appendChild(c2);
        const r2 = createRoot(c2);
        await act(async () => {
          r2.render(
            createElement(ConsoleApp, {
              initial: sampleBootstrap(),
              client: invalidClient,
              pollIntervalMs: 60_000,
            }),
          );
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(c2)).toContain("未选择空间");
        expect(c2.querySelector('[role="alert"]')?.textContent).toContain(
          'Default Swarm "ghost"',
        );
        const focusAltBtn = [...c2.querySelectorAll("button")].find((b) =>
          b.textContent.includes("另选空间"),
        )!;
        await act(async () => {
          focusAltBtn.click();
          await Promise.resolve();
        });
        await selectSwarmViaMenu(c2, hubA.identityKey);
        expect(getSwarmProfileTriggerText(c2)).toContain("hubA");
        await act(async () => {
          r2.unmount();
          await Promise.resolve();
        });
        c2.remove();

        // 3. catalog-error -> shows alert & retry button, never fabricates local-only list; recovers on retry
        const errClient = makeFakeClient();
        vi.mocked(errClient.swarms).mockRejectedValueOnce(
          new Error("CONSOLE_UNAVAILABLE: registry corrupt"),
        );
        vi.mocked(errClient.swarms).mockResolvedValueOnce(
          sampleSwarmsResponse({ items: [localEntry, hubA] }),
        );
        const c3 = document.createElement("div");
        document.body.appendChild(c3);
        const r3 = createRoot(c3);
        await act(async () => {
          r3.render(
            createElement(ConsoleApp, {
              initial: sampleBootstrap(),
              client: errClient,
              pollIntervalMs: 60_000,
            }),
          );
          await Promise.resolve();
        });
        expect(c3.textContent).toContain("registry corrupt");
        expect(getSwarmProfileTriggerText(c3)).toContain("未选择空间");
        const retryBtn = [...c3.querySelectorAll("button")].find((b) =>
          buttonLabel(b).includes("重试加载目录"),
        )!;
        await act(async () => {
          retryBtn.click();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(c3)).toContain("local");
        await act(async () => {
          r3.unmount();
          await Promise.resolve();
        });
        c3.remove();

        // 4. Two side-by-side viewports + external CLI default change does not steal focus + zero close/storage calls
        const client1 = makeFakeClient();
        const client2 = makeFakeClient();
        const initialRes = sampleSwarmsResponse({
          items: [localEntry, hubA, hubB, hubC],
          defaultResolution: {
            status: "resolved",
            source: "config",
            rawValue: "hubA",
            identityKey: hubA.identityKey,
            reason: null,
          },
        });
        vi.mocked(client1.swarms).mockResolvedValue(initialRes);
        vi.mocked(client2.swarms).mockResolvedValue(initialRes);

        const vp1 = document.createElement("div");
        const vp2 = document.createElement("div");
        document.body.appendChild(vp1);
        document.body.appendChild(vp2);
        const root1 = createRoot(vp1);
        const root2 = createRoot(vp2);
        try {
          await act(async () => {
            root1.render(
              createElement(ConsoleApp, {
                initial: sampleBootstrap(),
                client: client1,
                pollIntervalMs: 60_000,
              }),
            );
            root2.render(
              createElement(ConsoleApp, {
                initial: sampleBootstrap(),
                client: client2,
                pollIntervalMs: 60_000,
              }),
            );
            await Promise.resolve();
          });
          expect(getSwarmProfileTriggerText(vp1)).toContain("hubA");
          expect(getSwarmProfileTriggerText(vp2)).toContain("hubA");

          // Switch vp1 to hubB; vp2 stays on hubA
          await selectSwarmViaMenu(vp1, hubB.identityKey);
          expect(getSwarmProfileTriggerText(vp1)).toContain("hubB");
          expect(getSwarmProfileTriggerText(vp2)).toContain("hubA");

          // External CLI default changes to hubC; refreshing vp1 keeps hubB
          vi.mocked(client1.swarms).mockResolvedValueOnce(
            sampleSwarmsResponse({
              items: [localEntry, hubA, hubB, hubC],
              defaultResolution: {
                status: "resolved",
                source: "config",
                rawValue: "hubC",
                identityKey: hubC.identityKey,
                reason: null,
              },
            }),
          );
          const refreshBtn = vp1.querySelector<HTMLButtonElement>(
            '[data-testid="connections-probe-all"]',
          )!;
          await act(async () => {
            refreshBtn.click();
            await Promise.resolve();
          });
          expect(getSwarmProfileTriggerText(vp1)).toContain("hubB");
          expect(client1.closePreview).not.toHaveBeenCalled();
          expect(client1.closeCommit).not.toHaveBeenCalled();
          expect(lsSpy).not.toHaveBeenCalled();
        } finally {
          await act(async () => {
            root1.unmount();
            root2.unmount();
            await Promise.resolve();
          });
          vp1.remove();
          vp2.remove();
        }
      } finally {
        lsSpy.mockRestore();
      }
    });

    it("enforces monotonic generation guard without AbortSignal for A->B, A->B->A, stale finally, and background poll races (TC-07)", async () => {
      vi.useFakeTimers();
      const localEntry = sampleSwarmsResponse().items[0]!;
      const hubA = (seq: number) =>
        makeSwarmEntry({
          identityKey: "hub:https://a.example.invalid:o1:s1",
          alias: `hubA-s${seq}`,
          displayName: `hubA-s${seq}`,
          lastSeq: seq,
        });
      const hubB = makeSwarmEntry({
        identityKey: "hub:https://b.example.invalid:o2:s2",
        alias: "hubB",
        displayName: "hubB",
        lastSeq: 99,
      });

      const client = makeFakeClient();
      const initialRes = sampleSwarmsResponse({
        items: [localEntry, hubA(1), hubB],
      });
      vi.mocked(client.swarms).mockResolvedValue(initialRes);

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: sampleBootstrap(),
              client,
              pollIntervalMs: 3_000,
            }),
          );
          await Promise.resolve();
        });

        // Scenario 1 & 3: A -> B; stale req1 finally does not clear busy; stale req1 error/success ignored
        const reqA = createDeferred<SwarmsResponse>();
        const reqB = createDeferred<SwarmsResponse>();
        vi.mocked(client.swarms)
          .mockReturnValueOnce(reqA.promise)
          .mockReturnValueOnce(reqB.promise);

        await selectSwarmViaMenu(container, hubA(1).identityKey);
        await selectSwarmViaMenu(container, hubB.identityKey);
        expect(getSwarmProfileTriggerText(container)).toContain("hubB");

        // Stale reqA rejects while reqB is still pending -> no error banner shown
        await act(async () => {
          reqA.reject(new Error("stale A failure"));
          await Promise.resolve();
        });
        expect(container.textContent).not.toContain("stale A failure");

        // Resolve reqB -> shows hubB and auto-refreshes hubB in background
        await act(async () => {
          reqB.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(1), hubB] }),
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("hubB");
        expect(client.refresh).toHaveBeenCalledWith({
          identityKeys: [hubB.identityKey],
        });

        // Scenario 2: A -> B -> A; stale req1 (seq=10) arrives after req3 (seq=20)
        const r1 = createDeferred<SwarmsResponse>();
        const r2 = createDeferred<SwarmsResponse>();
        const r3 = createDeferred<SwarmsResponse>();
        vi.mocked(client.swarms).mockResolvedValue(
          sampleSwarmsResponse({ items: [localEntry, hubA(20), hubB] }),
        );
        vi.mocked(client.swarms)
          .mockReturnValueOnce(r1.promise)
          .mockReturnValueOnce(r2.promise)
          .mockReturnValueOnce(r3.promise);

        await selectSwarmViaMenu(container, hubA(10).identityKey);
        await selectSwarmViaMenu(container, hubB.identityKey);
        await selectSwarmViaMenu(container, hubA(20).identityKey);
        await act(async () => {
          r3.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(20), hubB] }),
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("hubA-s20");

        await act(async () => {
          r2.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(10), hubB] }),
          );
          r1.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(10), hubB] }),
          );
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("hubA-s20");
        expect(getSwarmProfileTriggerText(container)).not.toContain("hubA-s10");

        // Scenario 4: background poll starts, user switches to B before poll resolves, stale poll discarded
        const pollDef = createDeferred<SwarmsResponse>();
        const switchDef = createDeferred<SwarmsResponse>();
        vi.mocked(client.swarms)
          .mockReturnValueOnce(pollDef.promise)
          .mockReturnValueOnce(switchDef.promise);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
        await selectSwarmViaMenu(container, hubB.identityKey);
        await act(async () => {
          switchDef.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(20), hubB] }),
          );
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("hubB");

        await act(async () => {
          pollDef.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(5)] }),
          );
          await Promise.resolve();
        });
        // Even though stale poll omitted hubB, it was discarded so hubB remains selected!
        expect(getSwarmProfileTriggerText(container)).toContain("hubB");

        // Scenario 5: stale background auto-refresh on Hub A resolves/rejects after switching to local -> ignored
        const staleRefreshA = createDeferred<{
          sampledAt: string;
          refreshed: number;
          failed: number;
          connections: readonly [];
        }>();
        vi.mocked(client.refresh).mockReturnValueOnce(staleRefreshA.promise);
        await selectSwarmViaMenu(container, hubA(20).identityKey);
        await selectSwarmViaMenu(container, "local:builtin");
        await act(async () => {
          staleRefreshA.resolve({
            sampledAt: "2026-12-08T01:00:09.000Z",
            refreshed: 1,
            failed: 0,
            connections: [],
          });
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("local");

        const staleRefreshErr = createDeferred<{
          sampledAt: string;
          refreshed: number;
          failed: number;
          connections: readonly [];
        }>();
        vi.mocked(client.refresh).mockReturnValueOnce(staleRefreshErr.promise);
        await selectSwarmViaMenu(container, hubA(20).identityKey);
        await selectSwarmViaMenu(container, "local:builtin");
        await act(async () => {
          staleRefreshErr.reject(new Error("stale refresh boom"));
          await Promise.resolve();
          await Promise.resolve();
        });
        const stalePostRefreshSwarms = createDeferred<SwarmsResponse>();
        vi.mocked(client.swarms)
          .mockResolvedValueOnce(
            sampleSwarmsResponse({ items: [localEntry, hubA(20), hubB] }),
          )
          .mockReturnValueOnce(stalePostRefreshSwarms.promise)
          .mockResolvedValueOnce(
            sampleSwarmsResponse({ items: [localEntry, hubA(20), hubB] }),
          );
        await selectSwarmViaMenu(container, hubA(20).identityKey);
        await act(async () => {
          await Promise.resolve();
        });
        await selectSwarmViaMenu(container, "local:builtin");
        await act(async () => {
          stalePostRefreshSwarms.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(999), hubB] }),
          );
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("local");
      } finally {
        vi.useRealTimers();
        await act(async () => {
          root.unmount();
          await Promise.resolve();
        });
        container.remove();
      }
    });

    it("preserves selected target for offline/unauthorized/stale/unobserved/unsupported states and performs targeted retry (TC-08)", async () => {
      const localEntry = sampleSwarmsResponse().items[0]!;
      const hubOffline = makeSwarmEntry({
        identityKey: "hub:https://off.example.invalid:o1:s1",
        alias: "hubOffline",
        displayName: "hubOffline",
        availability: "offline",
        reachability: "error",
        trust: "unknown",
        read: "unknown",
        errorCode: "ECONNREFUSED",
        errorMessage: "Hub unreachable",
      });
      const hubRecovered = makeSwarmEntry({
        identityKey: hubOffline.identityKey,
        alias: "hubOffline",
        displayName: "hubOffline",
        availability: "available",
        reachability: "ok",
        trust: "ok",
        read: "ok",
        lastSeq: 77,
        errorCode: null,
        errorMessage: null,
      });
      const hubUnauth = makeSwarmEntry({
        identityKey: "hub:https://unauth.example.invalid:o2:s2",
        alias: "hubUnauth",
        displayName: "hubUnauth",
        availability: "unauthorized",
        trust: "denied",
        read: "denied",
        errorCode: "HUB_UNAUTHORIZED",
        errorMessage: "Permission denied",
      });
      const hubStale = makeSwarmEntry({
        identityKey: "hub:https://stale.example.invalid:o3:s3",
        alias: "hubStale",
        displayName: "hubStale",
        availability: "stale",
        stale: true,
        lastSeq: 33,
      });
      const hubUnobs = makeSwarmEntry({
        identityKey: "hub:https://unobs.example.invalid:o4:s4",
        alias: "hubUnobs",
        displayName: "hubUnobs",
        availability: "unobserved",
        observedAt: null,
        reachability: "unknown",
        trust: "unknown",
        read: "unknown",
      });
      const legacyOnly = makeSwarmEntry({
        identityKey: "legacy:https://leg.example.invalid",
        transport: "legacy",
        alias: "legacyOnly",
        displayName: "legacyOnly",
        disambiguator: "https://leg.example.invalid",
        url: "https://leg.example.invalid",
        owner: null,
        swarmId: null,
        availability: "unsupported",
        observedAt: null,
      });

      let currentItems = [
        localEntry,
        hubOffline,
        hubUnauth,
        hubStale,
        hubUnobs,
        legacyOnly,
      ];
      const client = makeFakeClient();
      vi.mocked(client.swarms).mockImplementation(() =>
        Promise.resolve(sampleSwarmsResponse({ items: currentItems })),
      );

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "files",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await Promise.resolve();
        });

        // Legacy does NOT call client.refresh on select or menu refresh
        await selectSwarmViaMenu(container, legacyOnly.identityKey);
        expect(getSwarmProfileTriggerText(container)).toContain(
          legacyOnly.displayName,
        );
        await act(async () => {
          openSwarmProfileMenu(container);
          await Promise.resolve();
        });
        const menuText =
          document.querySelector('[data-testid="swarm-profile-menu"]')
            ?.textContent ?? "";
        expect(menuText).toContain("暂不支持");
        expect(menuText).not.toContain("观测过期");
        const refreshDirItem = [
          ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ].find((el) => el.textContent.includes("刷新空间目录"));
        expect(refreshDirItem).toBeTruthy();
        await act(async () => {
          refreshDirItem!.click();
          await Promise.resolve();
        });
        expect(client.refresh).not.toHaveBeenCalled();

        // Check unauthorized, error, stale (no stale badge, auto-refreshes on click), unobserved
        const hubErr = makeSwarmEntry({
          identityKey: "hub:https://err.example.invalid:o5:s5",
          alias: "hubErr",
          displayName: "hubErr",
          availability: "error",
          reachability: "error",
          errorCode: "PROBE_ERROR",
          errorMessage: "unexpected probe error",
        });
        currentItems = [...currentItems, hubErr];
        for (const [entry, expectedText] of [
          [hubUnauth, "unauthorized"],
          [hubErr, "unexpected probe error"],
          [hubStale, "hubStale"],
          [hubUnobs, "hubUnobs"],
        ] as const) {
          await selectSwarmViaMenu(container, entry.identityKey);
          expect(getSwarmProfileTriggerText(container)).toContain(
            entry.displayName,
          );
          expect(container.textContent).toContain(expectedText);
          expect(container.textContent).not.toContain("观测过期");
          expect(container.textContent).not.toContain("已过期");
          expect(client.refresh).toHaveBeenCalledWith({
            identityKeys: [entry.identityKey],
          });
        }

        // Switch to hubOffline -> auto-refresh error is truthfully surfaced, then manual retry succeeds -> available
        vi.mocked(client.refresh).mockRejectedValueOnce(
          new Error("auto-refresh unreachable"),
        );
        await selectSwarmViaMenu(container, hubOffline.identityKey);
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("hubOffline");
        expect(container.textContent).toContain("offline");
        expect(container.textContent).toContain("auto-refresh unreachable");

        vi.mocked(client.refresh).mockRejectedValueOnce(
          new Error("still unreachable"),
        );
        const probeBtn = () =>
          [...container.querySelectorAll("button")].find((b) =>
            buttonLabel(b).includes("重试探测"),
          )!;
        await act(async () => {
          probeBtn().click();
          await Promise.resolve();
        });
        expect(client.refresh).toHaveBeenCalledWith({
          identityKeys: [hubOffline.identityKey],
        });
        expect(getSwarmProfileTriggerText(container)).toContain("hubOffline");
        expect(container.textContent).toContain("still unreachable");

        // Second retry succeeds and updates catalog to hubRecovered
        currentItems = [
          localEntry,
          hubRecovered,
          hubUnauth,
          hubStale,
          hubUnobs,
          legacyOnly,
        ];
        await act(async () => {
          probeBtn().click();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("hubOffline");
        expect(container.textContent).not.toContain("暂无法浏览目录");

        // Switch back to local:builtin cleanly
        await selectSwarmViaMenu(container, "local:builtin");
        expect(getSwarmProfileTriggerText(container)).toContain("local");
      } finally {
        await act(async () => {
          root.unmount();
          await Promise.resolve();
        });
        container.remove();
      }
    });

    it("reconciles alias-only updates, removed targets, and identity-changed replacements strictly by identityKey (TC-09)", async () => {
      const localEntry = sampleSwarmsResponse().items[0]!;
      const hubAKey = "hub:https://a.example.invalid:owner1:swarm1";
      const hubBKey = "hub:https://b.example.invalid:owner1:swarm1";
      const hubBReplacedKey = "hub:https://b.example.invalid:owner2:swarm2";

      const hubA = makeSwarmEntry({
        identityKey: hubAKey,
        alias: "alpha",
        displayName: "alpha",
        url: "https://a.example.invalid",
      });
      const hubARenamed = makeSwarmEntry({
        identityKey: hubAKey,
        alias: "alpha-renamed",
        displayName: "alpha-renamed",
        url: "https://a.example.invalid",
      });
      const hubB = makeSwarmEntry({
        identityKey: hubBKey,
        alias: "beta",
        displayName: "beta",
        url: "https://b.example.invalid",
      });
      const hubBReplaced = makeSwarmEntry({
        identityKey: hubBReplacedKey,
        alias: "beta",
        displayName: "beta",
        url: "https://b.example.invalid",
        owner: "ed25519:owner2",
        swarmId: "swarm2",
      });

      const client = makeFakeClient();
      vi.mocked(client.swarms).mockResolvedValueOnce(
        sampleSwarmsResponse({
          items: [localEntry, hubA, hubB],
          defaultResolution: {
            status: "resolved",
            source: "config",
            rawValue: "alpha",
            identityKey: hubAKey,
            reason: null,
          },
        }),
      );

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: sampleBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("alpha");

        // 1. Alias-only update keeps identityKey selected and updates displayName + notice
        vi.mocked(client.swarms).mockResolvedValueOnce(
          sampleSwarmsResponse({ items: [localEntry, hubARenamed, hubB] }),
        );
        const refreshBtn = () =>
          container.querySelector<HTMLButtonElement>(
            '[data-testid="connections-probe-all"]',
          )!;
        await act(async () => {
          refreshBtn().click();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain(
          "alpha-renamed",
        );
        expect(container.textContent).toContain(
          "空间别名已更新为 alpha-renamed",
        );

        // 2. Removed target enters "removed" alert without silent fallback to local
        vi.mocked(client.swarms).mockResolvedValueOnce(
          sampleSwarmsResponse({ items: [localEntry, hubB] }),
        );
        await act(async () => {
          refreshBtn().click();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("未选择空间");
        expect(container.textContent).toContain("已从本机登记中移除");

        // Recover by selecting hubB
        vi.mocked(client.swarms).mockResolvedValue(
          sampleSwarmsResponse({ items: [localEntry, hubB] }),
        );
        await selectSwarmViaMenu(container, hubBKey);
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("beta");

        // 3. Identity-changed (same alias "beta", new identityKey) MUST NOT bind silently
        vi.mocked(client.swarms).mockResolvedValue(
          sampleSwarmsResponse({ items: [localEntry, hubBReplaced] }),
        );
        await act(async () => {
          refreshBtn().click();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("未选择空间");
        expect(container.textContent).toContain("登记身份已变更");

        // Explicit user selection recovers cleanly
        await selectSwarmViaMenu(container, hubBReplacedKey);
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("beta");
        expect(container.textContent).not.toContain("登记身份已变更");
      } finally {
        await act(async () => {
          root.unmount();
          await Promise.resolve();
        });
        container.remove();
      }
    });
  },
);

describe(
  "US-01 File Explorer, Spotlight search, TopBar, boundaries, and race isolation (mock)",
  { tags: ["mock"] },
  () => {
    function filesBootstrap(
      overrides: Partial<InitialConsoleBootstrap> = {},
    ): InitialConsoleBootstrap {
      return {
        ...sampleBootstrap(),
        config: {
          schemaVersion: 1,
          title: "IPAB System Console",
          defaultTab: "files",
        },
        ...overrides,
      };
    }

    function makeFsEntry(
      overrides: Partial<ConsoleFsEntry> & {
        name: string;
        path: string;
        kind: ConsoleFsEntry["kind"];
      },
    ): ConsoleFsEntry {
      const cid =
        overrides.cid !== undefined ? overrides.cid : `bafy${overrides.name}`;
      return {
        cid,
        contentLink: cid ? `ipfs://${cid}` : null,
        title: null,
        description: null,
        schemaCid: null,
        size: null,
        entryCount: null,
        available: true,
        unavailableReason: null,
        ...overrides,
      };
    }

    function makeLsResponse(
      identityKey: string,
      path: string,
      entries: readonly ConsoleFsEntry[],
      extra: Partial<ConsoleFsListResponse> = {},
    ): ConsoleFsListResponse {
      const parentPath = path.includes("/")
        ? path.slice(0, path.lastIndexOf("/"))
        : path
          ? ""
          : null;
      return {
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey,
        path,
        cid: "bafydir1",
        parentPath,
        isInsideBundle: false,
        entries,
        total: entries.length,
        truncated: false,
        nextCursor: null,
        source: "cache",
        ...extra,
      };
    }

    function createDeferred<T>() {
      let resolve!: (val: T) => void;
      let reject!: (err: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    it("renders 3-column TopBar and unified Swarm & Profile menu with Wei and unnamed Profile fallback (TC-08)", async () => {
      const localEntry = sampleSwarmsResponse().items[0]!;
      const hubTeam = makeSwarmEntry({
        identityKey: "hub:https://team.example.invalid:o1:s1",
        alias: "team-work",
        displayName: "team-work",
      });
      const legacyEntry = makeSwarmEntry({
        identityKey: "legacy:https://legacy.example.invalid",
        transport: "legacy",
        alias: "legacy-space",
        displayName: "legacy-space",
        availability: "unsupported",
      });

      const client = makeFakeClient();
      vi.mocked(client.swarms).mockResolvedValue(
        sampleSwarmsResponse({ items: [localEntry, hubTeam, legacyEntry] }),
      );
      vi.mocked(client.profile).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        displayName: "Wei",
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Left: IPAB Console brand + primary workspace segmented control (文件 | 会话)
        const brandBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="topbar-brand"]',
        )!;
        expect(brandBtn.textContent).toContain("IPAB Console");
        const filesTab = container.querySelector<HTMLButtonElement>(
          '[data-testid="workspace-tab-files"]',
        )!;
        const runsTab = container.querySelector<HTMLButtonElement>(
          '[data-testid="workspace-tab-runs"]',
        )!;
        expect(filesTab.textContent).toBe("文件");
        expect(filesTab.getAttribute("aria-selected")).toBe("true");
        expect(runsTab.textContent).toContain("会话");
        expect(runsTab.getAttribute("aria-selected")).toBe("false");

        // Center: Spotlight trigger shows current Swarm
        const triggerSearch = container.querySelector(
          '[data-testid="spotlight-trigger"]',
        ) as HTMLButtonElement;
        expect(triggerSearch.textContent).toContain("在 local 中搜索…");
        expect(triggerSearch.disabled).toBe(false);

        // Right: collapsed trigger shows Swarm + Profile name
        expect(getSwarmProfileTriggerText(container)).toContain("local");
        expect(getSwarmProfileTriggerText(container)).toContain("Wei");

        // Expanded menu shows 3 slimmed sections: 当前身份, 切换空间, 系统管理… (no legacy [data-global-view])
        await act(async () => {
          openSwarmProfileMenu(container);
          await flush();
        });
        const menu = document.querySelector(
          '[data-testid="swarm-profile-menu"]',
        )!;
        expect(menu.textContent).toContain("当前身份");
        expect(menu.textContent).toContain("Wei");
        expect(menu.textContent).toContain("切换空间（仅当前视口）");
        expect(menu.textContent).toContain("team-work");
        expect(menu.textContent).toContain("系统管理…");
        expect(menu.querySelectorAll("[data-global-view]")).toHaveLength(0);
        expect(
          menu.querySelector('[data-testid="menu-open-profile"]'),
        ).toBeTruthy();
        expect(
          menu.querySelector('[data-testid="menu-open-system-settings"]'),
        ).toBeTruthy();

        // Select team-work updates collapsed trigger and Spotlight trigger
        const teamItem = [
          ...document.querySelectorAll("[data-swarm-key]"),
        ].find(
          (el) => el.getAttribute("data-swarm-key") === hubTeam.identityKey,
        ) as HTMLElement;
        await act(async () => {
          teamItem.click();
          await flush();
        });
        expect(getSwarmProfileTriggerText(container)).toContain("team-work");
        expect(triggerSearch.textContent).toContain("在 team-work 中搜索…");

        // Re-render with displayName: null -> fallback to "Profile" / "未配置名称"
        await act(async () => {
          root.unmount();
          await flush();
        });
        vi.mocked(client.profile).mockResolvedValue({
          snapshotVersion: 2,
          sampledAt: "2026-12-08T01:00:00.000Z",
          displayName: null,
        });
        const root2 = createRoot(container);
        try {
          await act(async () => {
            root2.render(
              createElement(ConsoleApp, {
                initial: filesBootstrap(),
                client,
                pollIntervalMs: 60_000,
              }),
            );
            await flush();
          });
          expect(getSwarmProfileTriggerText(container)).toContain("Profile");
          await act(async () => {
            openSwarmProfileMenu(container);
            await flush();
          });
          const menu2 = document.querySelector(
            '[data-testid="swarm-profile-menu"]',
          )!;
          expect(menu2.textContent).toContain("未配置名称");
        } finally {
          await act(async () => {
            root2.unmount();
            await flush();
          });
        }
      } finally {
        container.remove();
      }
    });

    it("replaces main view for Global Views and preserves Files path & selection on return (TC-09)", async () => {
      const designKit = makeFsEntry({
        name: "design-kit",
        path: "projects/alpha/design-kit",
        kind: "bundle",
        cid: "bafydesignkit1",
        title: "Design Kit",
        description: "UI tokens",
      });
      const client = makeFakeClient();
      vi.mocked(client.fsLs).mockImplementation(
        ({ identityKey, path = "" }) => {
          if (path === "") {
            return Promise.resolve(
              makeLsResponse(identityKey, "", [
                makeFsEntry({
                  name: "projects",
                  path: "projects",
                  kind: "dir",
                }),
              ]),
            );
          }
          if (path === "projects") {
            return Promise.resolve(
              makeLsResponse(identityKey, "projects", [
                makeFsEntry({
                  name: "alpha",
                  path: "projects/alpha",
                  kind: "dir",
                }),
              ]),
            );
          }
          return Promise.resolve(
            makeLsResponse(identityKey, "projects/alpha", [designKit]),
          );
        },
      );
      vi.mocked(client.fsStat).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey: "local:builtin",
        entry: designKit,
        source: "cache",
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Navigate to projects/alpha and select design-kit
        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="projects"]',
            ) as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="projects/alpha"]',
            ) as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="projects/alpha/design-kit"]',
            ) as HTMLElement
          ).click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="file-inspector"]')
            ?.textContent,
        ).toContain("bafydesignkit1");

        // Open System Settings via right menu -> replaces main view
        await openSystemSettingsViaMenu(container, "connections");
        expect(
          container.querySelector('[data-testid="global-system-view"]'),
        ).toBeTruthy();
        expect(container.textContent).toContain("本机全局设置");

        // Quick-switch through all 4 Chinese system settings sections
        for (const sectionId of [
          "storage",
          "diagnostics",
          "profile",
          "connections",
        ] as const) {
          await act(async () => {
            container
              .querySelector<HTMLButtonElement>(
                `[data-testid="system-nav-${sectionId}"]`,
              )!
              .click();
            await flush();
          });
          expect(container.textContent).toContain("本机全局设置");
        }

        // Return to Files via "← 返回工作区" -> preserves projects/alpha & design-kit selection
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="system-settings-back"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[aria-label="目录路径"]')?.textContent,
        ).toContain("alpha");
        expect(
          container.querySelector('[data-testid="file-inspector"]')
            ?.textContent,
        ).toContain("projects/alpha/design-kit");

        // Switch to Sessions via topbar segmented control and back to Files via TopBar brand click -> still preserved
        await selectWorkspaceTab(container, "runs");
        expect(
          container.querySelector('[data-session-key="run:r1"]'),
        ).toBeTruthy();
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-testid="topbar-brand"]')!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[aria-label="目录路径"]')?.textContent,
        ).toContain("alpha");
        expect(
          container.querySelector('[data-testid="file-inspector"]')
            ?.textContent,
        ).toContain("projects/alpha/design-kit");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("disables Spotlight and blocks fsLs when Swarm is invalid-default (TC-10)", async () => {
      const client = makeFakeClient();
      vi.mocked(client.swarms).mockResolvedValue(
        sampleSwarmsResponse({
          defaultResolution: {
            status: "invalid",
            source: "config",
            rawValue: "missing-swarm",
            identityKey: null,
            reason: 'Default Swarm "missing-swarm" is not registered.',
          },
        }),
      );

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });
        const searchBtn = container.querySelector(
          '[data-testid="spotlight-trigger"]',
        ) as HTMLButtonElement;
        expect(searchBtn.disabled).toBe(true);
        expect(container.textContent).toContain("当前空间不可浏览");
        expect(client.fsLs).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("browses directories on demand with up-navigation and breadcrumb jump (TC-11)", async () => {
      const client = makeFakeClient();
      vi.mocked(client.fsLs).mockImplementation(
        ({ identityKey, path = "" }) => {
          if (path === "") {
            return Promise.resolve(
              makeLsResponse(identityKey, "", [
                makeFsEntry({
                  name: "projects",
                  path: "projects",
                  kind: "dir",
                }),
              ]),
            );
          }
          if (path === "projects") {
            return Promise.resolve(
              makeLsResponse(identityKey, "projects", [
                makeFsEntry({
                  name: "alpha",
                  path: "projects/alpha",
                  kind: "dir",
                }),
              ]),
            );
          }
          return Promise.resolve(
            makeLsResponse(identityKey, "projects/alpha", [
              makeFsEntry({
                name: "spec.md",
                path: "projects/alpha/spec.md",
                kind: "file",
              }),
            ]),
          );
        },
      );

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Only root "" requested initially
        expect(client.fsLs).toHaveBeenCalledTimes(1);
        expect(client.fsLs).toHaveBeenLastCalledWith(
          { identityKey: "local:builtin", path: "" },
          expect.any(AbortSignal),
        );
        const upBtn = () =>
          container.querySelector(
            '[data-testid="explorer-up-btn"]',
          ) as HTMLButtonElement;
        expect(upBtn().disabled).toBe(true);

        // Enter projects -> alpha
        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="projects"]',
            ) as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        expect(upBtn().disabled).toBe(false);

        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="projects/alpha"]',
            ) as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        expect(container.textContent).toContain("spec.md");
        const nav = container.querySelector('[aria-label="目录路径"]')!;
        expect(nav.textContent).toContain("local");
        expect(nav.textContent).toContain("projects");
        expect(nav.textContent).toContain("alpha");

        // Go up to projects
        await act(async () => {
          upBtn().click();
          await flush();
        });
        expect(client.fsLs).toHaveBeenLastCalledWith(
          { identityKey: "local:builtin", path: "projects" },
          expect.any(AbortSignal),
        );

        // Enter alpha again, then click root breadcrumb "local"
        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="projects/alpha"]',
            ) as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        const rootCrumb = [...nav.querySelectorAll("button")].find(
          (b) => b.textContent === "local",
        )!;
        await act(async () => {
          rootCrumb.click();
          await flush();
        });
        expect(client.fsLs).toHaveBeenLastCalledWith(
          { identityKey: "local:builtin", path: "" },
          expect.any(AbortSignal),
        );
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("supports recognition-first list and Bundle single-click select vs enter internal files (TC-12)", async () => {
      const notesApp = makeFsEntry({
        name: "notes-app",
        path: "notes-app",
        kind: "bundle",
        cid: "bafynotesappcid1234567890",
        title: "Notes Workspace",
        description: "Personal markdown notes",
      });
      const rawBundle = makeFsEntry({
        name: "raw-bundle",
        path: "raw-bundle",
        kind: "bundle",
        cid: "bafyrawbundle1",
      });
      const unknownItem = makeFsEntry({
        name: "mystery",
        path: "mystery",
        kind: "unknown",
        cid: "bafymystery1",
      });
      const docsDir = makeFsEntry({
        name: "docs",
        path: "docs",
        kind: "dir",
        cid: "bafydocs1",
      });
      const readmeFile = makeFsEntry({
        name: "README.md",
        path: "README.md",
        kind: "file",
        cid: "bafyreadme1",
      });

      const client = makeFakeClient();
      vi.mocked(client.fsLs).mockImplementation(
        ({ identityKey, path = "" }) => {
          if (path === "") {
            return Promise.resolve(
              makeLsResponse(identityKey, "", [
                notesApp,
                rawBundle,
                docsDir,
                readmeFile,
                unknownItem,
              ]),
            );
          }
          return Promise.resolve(
            makeLsResponse(
              identityKey,
              "notes-app",
              [
                makeFsEntry({
                  name: "index.md",
                  path: "notes-app/index.md",
                  kind: "file",
                  cid: "bafyindex1",
                }),
              ],
              { isInsideBundle: true, parentPath: "" },
            ),
          );
        },
      );
      vi.mocked(client.fsStat).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey: "local:builtin",
        entry: notesApp,
        source: "cache",
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        const listText = container.querySelector(
          '[data-testid="finder-list"]',
        )!.textContent;
        expect(listText).toContain("Notes Workspace");
        expect(listText).toContain("raw-bundle");
        expect(listText).toContain("mystery");
        // Compact Finder list omits description, text action buttons, and full CID
        expect(listText).not.toContain("Personal markdown notes");
        expect(listText).not.toContain("进入内部");
        expect(listText).not.toContain("bafynotesappcid1234567890");

        // Single-click selects Bundle without entering it; description & full CID appear in Inspector
        const notesRow = container.querySelector(
          '[data-entry-path="notes-app"]',
        ) as HTMLElement;
        await act(async () => {
          notesRow.click();
          await flush();
        });
        expect(client.fsLs).toHaveBeenCalledTimes(1);
        const inspectorText = container.querySelector(
          '[data-testid="file-inspector"]',
        )?.textContent;
        expect(inspectorText).toContain("Personal markdown notes");
        expect(inspectorText).toContain("bafynotesappcid1234567890");

        // Enter via Inspector "进入内部文件" icon button
        const viewInternalBtn = [
          ...container.querySelectorAll<HTMLButtonElement>(
            '[data-testid="file-inspector"] button',
          ),
        ].find((b) => buttonLabel(b).includes("进入内部文件"))!;
        await act(async () => {
          viewInternalBtn.click();
          await flush();
        });
        expect(container.textContent).toContain("Bundle 内部");
        expect(container.textContent).toContain("index.md");

        // Return to root, then enter via row chevron button
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="explorer-up-btn"]',
            )!
            .click();
          await flush();
        });
        const inlineBtn = container.querySelector<HTMLButtonElement>(
          '[data-entry-path="notes-app"] [data-testid="finder-row-enter"]',
        )!;
        await act(async () => {
          inlineBtn.click();
          await flush();
        });
        expect(container.textContent).toContain("index.md");

        // Return to root, then enter via keyboard Enter on focused row
        await act(async () => {
          (
            container.querySelector(
              '[data-testid="explorer-up-btn"]',
            ) as HTMLButtonElement
          ).click();
          await flush();
        });
        const notesRowAgain = container.querySelector(
          '[data-entry-path="notes-app"]',
        ) as HTMLElement;
        await act(async () => {
          notesRowAgain.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
          );
          await flush();
        });
        expect(container.textContent).toContain("index.md");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("renders FileInspector metadata with restrained actions and narrow drawer close (TC-13)", async () => {
      const bundle = makeFsEntry({
        name: "guide",
        path: "docs/guide",
        kind: "bundle",
        cid: "bafyguide1",
        title: "User Guide",
        description: "Complete guide",
      });
      const plainFile = makeFsEntry({
        name: "notes.txt",
        path: "docs/notes.txt",
        kind: "file",
        cid: "bafynotes1",
      });
      const client = makeFakeClient();
      vi.mocked(client.fsLs).mockResolvedValue(
        makeLsResponse("local:builtin", "", [bundle, plainFile]),
      );
      vi.mocked(client.fsStat).mockImplementation(({ path }) =>
        Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: "local:builtin",
          entry: path === bundle.path ? bundle : plainFile,
          source: "cache",
        }),
      );

      const originalInnerWidth = window.innerWidth;
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          value: 1200,
        });
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        await act(async () => {
          (
            container.querySelector(
              `[data-entry-path="${bundle.path}"]`,
            ) as HTMLElement
          ).click();
          await flush();
        });
        const inspector = container.querySelector(
          '[data-testid="file-inspector"]',
        )!;
        expect(inspector.textContent).toContain("local");
        expect(inspector.textContent).toContain("User Guide");
        expect(inspector.textContent).toContain("Complete guide");
        expect(inspector.textContent).toContain("bafyguide1");
        expect(inspector.textContent).toContain("ipfs://bafyguide1");
        const inspectorBtnLabels = () =>
          [...inspector.querySelectorAll("button")].map((b) => buttonLabel(b));
        expect(inspectorBtnLabels()).toContain("复制 CID 内容链接");
        expect(inspectorBtnLabels()).toContain("进入内部文件");

        // Strictly no non-goal buttons
        for (const forbidden of ["打开应用", "编辑", "发布", "删除"]) {
          expect(inspectorBtnLabels().some((t) => t.includes(forbidden))).toBe(
            false,
          );
        }

        // Select plain file -> no "进入内部文件"
        await act(async () => {
          (
            container.querySelector(
              `[data-entry-path="${plainFile.path}"]`,
            ) as HTMLElement
          ).click();
          await flush();
        });
        expect(inspectorBtnLabels()).not.toContain("进入内部文件");

        // Narrow viewport <= 760px -> drawer with "返回列表" & Escape
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          value: 640,
        });
        await act(async () => {
          window.dispatchEvent(new Event("resize"));
          await flush();
        });
        expect(inspectorBtnLabels()).toContain("返回列表");
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          await flush();
        });
        expect(
          container.querySelector('[data-testid="file-inspector"]'),
        ).toBeNull();
      } finally {
        Object.defineProperty(window, "innerWidth", {
          configurable: true,
          value: originalInnerWidth,
        });
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("opens Spotlight via trigger & Cmd+K, searches entire Swarm, syncs keyboard preview, copies link, preserves path on Esc, and locates target (TC-14 & TC-15)", async () => {
      vi.useFakeTimers();
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      const matchBundle = makeFsEntry({
        name: "handbook",
        path: "docs/guides/handbook",
        kind: "bundle",
        cid: "bafyhandbook1",
        title: "UI Design Kit",
        description: "Reusable tokens",
      });
      const matchFile = makeFsEntry({
        name: "color.json",
        path: "docs/guides/handbook/tokens/color.json",
        kind: "file",
        cid: "bafycolor1",
      });
      const matchDir = makeFsEntry({
        name: "tokens",
        path: "archive/tokens",
        kind: "dir",
        cid: "bafyarchive1",
      });
      const noteFile = makeFsEntry({
        name: "note.md",
        path: "work/current/note.md",
        kind: "file",
        cid: "bafynote1",
      });

      const client = makeFakeClient();
      vi.mocked(client.fsLs).mockImplementation(
        ({ identityKey, path = "" }) => {
          if (path === "") {
            return Promise.resolve(
              makeLsResponse(identityKey, "", [
                makeFsEntry({ name: "work", path: "work", kind: "dir" }),
              ]),
            );
          }
          if (path === "work") {
            return Promise.resolve(
              makeLsResponse(identityKey, "work", [
                makeFsEntry({
                  name: "current",
                  path: "work/current",
                  kind: "dir",
                }),
              ]),
            );
          }
          if (path === "work/current") {
            return Promise.resolve(
              makeLsResponse(identityKey, "work/current", [noteFile]),
            );
          }
          return Promise.resolve(
            makeLsResponse(identityKey, "docs/guides", [matchBundle]),
          );
        },
      );
      vi.mocked(client.fsStat).mockImplementation(({ path }) =>
        Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: "local:builtin",
          entry: path === matchBundle.path ? matchBundle : noteFile,
          source: "cache",
        }),
      );
      vi.mocked(client.fsSearch).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey: "local:builtin",
        query: "tokens",
        scope: "entire-swarm",
        indexedAt: "2026-12-08T01:00:00.000Z",
        offset: 0,
        limit: 30,
        total: 3,
        hasMore: false,
        nextOffset: null,
        matches: [matchBundle, matchFile, matchDir],
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Navigate to work/current and select note.md
        await act(async () => {
          (
            container.querySelector('[data-entry-path="work"]') as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="work/current"]',
            ) as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="work/current/note.md"]',
            ) as HTMLElement
          ).click();
          await flush();
        });

        // Open Spotlight via Cmd+K
        await act(async () => {
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "k", metaKey: true }),
          );
          await flush();
        });
        const modal = document.querySelector(
          '[data-testid="spotlight-modal"]',
        )!;
        expect(modal).toBeTruthy();
        expect(modal.textContent).toContain("正在搜索整个当前 Swarm：local");
        expect(modal.textContent).toContain("不含正文全文");

        // Type "tokens" and advance debounce
        const input = modal.querySelector<HTMLInputElement>(
          'input[role="combobox"]',
        )!;
        await act(async () => {
          setReactInputValue(input, "tokens");
          await vi.advanceTimersByTimeAsync(200);
          await flush();
        });
        expect(client.fsSearch).toHaveBeenCalledWith(
          { identityKey: "local:builtin", q: "tokens", limit: 30, offset: 0 },
          expect.any(AbortSignal),
        );

        // Preview initially shows matchBundle; ArrowDown moves to matchFile; ArrowUp returns to matchBundle
        const preview = () =>
          document.querySelector('[data-testid="spotlight-preview"]')!;
        expect(preview().textContent).toContain("bafyhandbook1");
        await act(async () => {
          input.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
          );
          await flush();
        });
        expect(preview().textContent).toContain("bafycolor1");
        await act(async () => {
          input.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
          );
          await flush();
        });
        expect(preview().textContent).toContain("bafyhandbook1");

        // Copy CID link directly inside Spotlight
        const copyBtn = [
          ...preview().querySelectorAll<HTMLButtonElement>("button"),
        ].find((b) => buttonLabel(b).includes("复制 CID 内容链接"))!;
        await act(async () => {
          copyBtn.click();
          await flush();
        });
        expect(writeText).toHaveBeenCalledWith("ipfs://bafyhandbook1");
        expect(preview().textContent).toContain("已复制 CID 内容链接");
        // Rapid re-click, then navigate to next match while copy timer is still active (clears timer cleanly)
        await act(async () => {
          copyBtn.click();
          await flush();
          input.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
          );
          await flush();
          input.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
          );
          await flush();
          await vi.advanceTimersByTimeAsync(2600);
          await flush();
        });
        expect(preview().textContent).not.toContain("已复制 CID 内容链接");

        // Close via Esc -> underlying Files stays on work/current & note.md
        await act(async () => {
          document.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
          );
          await flush();
        });
        expect(
          container.querySelector('[aria-label="目录路径"]')?.textContent,
        ).toContain("current");
        expect(
          container.querySelector('[data-testid="file-inspector"]')
            ?.textContent,
        ).toContain("work/current/note.md");

        // Re-open via trigger button and click "定位到所在目录"
        await act(async () => {
          (
            container.querySelector(
              '[data-testid="spotlight-trigger"]',
            ) as HTMLButtonElement
          ).click();
          await flush();
        });
        const locateBtn = [
          ...document.querySelectorAll<HTMLButtonElement>(
            '[data-testid="spotlight-preview"] button',
          ),
        ].find((b) => buttonLabel(b).includes("定位到所在目录"))!;
        await act(async () => {
          locateBtn.click();
          await flush();
        });
        expect(client.fsLs).toHaveBeenLastCalledWith(
          { identityKey: "local:builtin", path: "docs/guides" },
          expect.any(AbortSignal),
        );
        expect(
          container.querySelector('[data-testid="file-inspector"]')
            ?.textContent,
        ).toContain("docs/guides/handbook");
      } finally {
        vi.useRealTimers();
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("implements 3-tier honest clipboard fallback and renders manual readOnly input on failure (TC-16)", async () => {
      // Env A: navigator.clipboard.writeText succeeds
      const writeTextA = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: writeTextA },
      });
      const resA = await copyTextWithFallback("ipfs://bafytestA");
      expect(resA).toEqual({ ok: true, method: "clipboard-api" });

      // Env B: writeText throws NotAllowedError, execCommand("copy") returns true
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: vi.fn(() =>
            Promise.reject(new DOMException("denied", "NotAllowedError")),
          ),
        },
      });
      const execSpy = vi.fn(() => true);
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: execSpy,
      });
      const textareasBefore = document.querySelectorAll("textarea").length;
      const resB = await copyTextWithFallback("ipfs://bafytestB");
      expect(resB).toEqual({ ok: true, method: "exec-command" });
      expect(execSpy).toHaveBeenCalledWith("copy");
      expect(document.querySelectorAll("textarea").length).toBe(
        textareasBefore,
      );

      // Env C: both fail -> UI renders explicit failure status + readOnly input
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: vi.fn(() => false),
      });
      const resC = await copyTextWithFallback("ipfs://bafytestC");
      expect(resC.ok).toBe(false);

      const file = makeFsEntry({
        name: "doc.md",
        path: "doc.md",
        kind: "file",
        cid: "bafymanual123",
      });
      const client = makeFakeClient();
      vi.mocked(client.fsLs).mockResolvedValue(
        makeLsResponse("local:builtin", "", [file]),
      );
      vi.mocked(client.fsStat).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey: "local:builtin",
        entry: file,
        source: "cache",
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });
        await act(async () => {
          (
            container.querySelector('[data-entry-path="doc.md"]') as HTMLElement
          ).click();
          await flush();
        });
        const copyBtn = [
          ...container.querySelectorAll<HTMLButtonElement>(
            '[data-testid="file-inspector"] button',
          ),
        ].find((b) => buttonLabel(b).includes("复制 CID 内容链接"))!;
        await act(async () => {
          copyBtn.click();
          await flush();
        });
        const status = container.querySelector(
          '[data-testid="file-inspector"] [role="status"]',
        );
        expect(status?.textContent).toContain("无法自动写入剪贴板");
        const manualInput = container.querySelector<HTMLInputElement>(
          'input[readonly][value="ipfs://bafymanual123"]',
        );
        expect(manualInput).toBeTruthy();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("distinguishes empty directory vs search no-match, explicit errors + retry, truncation + pagination, and unavailable content (TC-17, TC-18, TC-19, TC-20)", async () => {
      vi.useFakeTimers();
      const offlineEntry = makeFsEntry({
        name: "offline-bundle",
        path: "docs/offline-bundle",
        kind: "unknown",
        cid: "bafyoffline123",
        available: false,
        unavailableReason: "本地缓存缺少该内容块，当前无法读取详情",
      });

      const client = makeFakeClient();
      // 1. First fsLs fails -> retry succeeds with truncated page 1 -> load more returns page 2
      vi.mocked(client.fsLs)
        .mockRejectedValueOnce(new Error("HUB_UNAVAILABLE: timeout"))
        .mockResolvedValueOnce(
          makeLsResponse(
            "local:builtin",
            "",
            [
              makeFsEntry({
                name: "empty-folder",
                path: "empty-folder",
                kind: "dir",
              }),
              offlineEntry,
            ],
            { total: 3, truncated: true, nextCursor: "cursor-2" },
          ),
        )
        .mockResolvedValueOnce(
          makeLsResponse(
            "local:builtin",
            "",
            [makeFsEntry({ name: "extra.md", path: "extra.md", kind: "file" })],
            { total: 3, truncated: false, nextCursor: null },
          ),
        )
        .mockResolvedValueOnce(
          makeLsResponse("local:builtin", "empty-folder", [], {
            total: 0,
            truncated: false,
            nextCursor: null,
          }),
        );

      // fsStat fails once -> retry succeeds
      vi.mocked(client.fsStat)
        .mockRejectedValueOnce(new Error("CONSOLE_UNAVAILABLE: stat failed"))
        .mockResolvedValueOnce({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: "local:builtin",
          entry: offlineEntry,
          source: "offline-cache",
        });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // TC-18: fsLs failure never shows "此目录没有内容"
        expect(container.textContent).toContain("HUB_UNAVAILABLE: timeout");
        expect(container.textContent).not.toContain("此目录没有内容");

        // Retry fsLs -> loads truncated page 1 (TC-19)
        const retryLsBtn = [...container.querySelectorAll("button")].find(
          (b) => buttonLabel(b) === "重试",
        )!;
        await act(async () => {
          retryLsBtn.click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="explorer-truncation"]')
            ?.textContent,
        ).toContain("结果已截断");

        // Load more -> fetches cursor-2 and clears truncation
        const loadMoreBtn = [
          ...container.querySelectorAll(
            '[data-testid="explorer-truncation"] button',
          ),
        ].find((b) => b.textContent === "加载更多") as HTMLButtonElement;
        await act(async () => {
          loadMoreBtn.click();
          await flush();
        });
        expect(client.fsLs).toHaveBeenCalledWith(
          { identityKey: "local:builtin", path: "", cursor: "cursor-2" },
          expect.any(AbortSignal),
        );
        expect(container.textContent).toContain("extra.md");
        expect(
          container.querySelector('[data-testid="explorer-truncation"]'),
        ).toBeNull();

        // TC-20 & TC-18: select offlineEntry -> fsStat fails once -> retry shows unavailable status + CID
        await act(async () => {
          (
            container.querySelector(
              `[data-entry-path="${offlineEntry.path}"]`,
            ) as HTMLElement
          ).click();
          await flush();
        });
        const inspector = container.querySelector(
          '[data-testid="file-inspector"]',
        )!;
        expect(inspector.textContent).toContain("stat failed");
        expect(inspector.textContent).toContain("记录存在 · 内容暂不可用");
        const retryStatBtn = [...inspector.querySelectorAll("button")].find(
          (b) => buttonLabel(b) === "重试",
        )!;
        await act(async () => {
          retryStatBtn.click();
          await flush();
        });
        expect(inspector.textContent).not.toContain("stat failed");
        expect(inspector.textContent).toContain("bafyoffline123");
        expect(inspector.textContent).toContain(
          "本地缓存缺少该内容块，当前无法读取详情",
        );

        // TC-17: Enter empty-folder -> shows "此目录没有内容" and NOT "没有匹配结果"
        await act(async () => {
          (
            container.querySelector(
              '[data-entry-path="empty-folder"]',
            ) as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        expect(
          container.querySelector('[data-testid="explorer-empty"]')
            ?.textContent,
        ).toContain("此目录没有内容");
        expect(container.textContent).not.toContain("没有匹配结果");

        // Spotlight: error -> retry -> truncated -> load more -> no match -> clear keyword
        vi.mocked(client.fsSearch)
          .mockRejectedValueOnce(new Error("SEARCH_FAILED"))
          .mockResolvedValueOnce({
            snapshotVersion: 1,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: "local:builtin",
            query: "offline",
            scope: "entire-swarm",
            indexedAt: "2026-12-08T01:00:00.000Z",
            offset: 0,
            limit: 30,
            total: 2,
            hasMore: true,
            nextOffset: 1,
            matches: [offlineEntry],
          })
          .mockResolvedValueOnce({
            snapshotVersion: 2,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: "local:builtin",
            query: "offline",
            scope: "entire-swarm",
            indexedAt: "2026-12-08T01:00:00.000Z",
            offset: 1,
            limit: 30,
            total: 2,
            hasMore: false,
            nextOffset: null,
            matches: [
              makeFsEntry({
                name: "offline-2.md",
                path: "docs/offline-2.md",
                kind: "file",
              }),
            ],
          })
          .mockResolvedValueOnce({
            snapshotVersion: 3,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: "local:builtin",
            query: "nonexistent-xyz",
            scope: "entire-swarm",
            indexedAt: "2026-12-08T01:00:00.000Z",
            offset: 0,
            limit: 30,
            total: 0,
            hasMore: false,
            nextOffset: null,
            matches: [],
          });

        await act(async () => {
          (
            container.querySelector(
              '[data-testid="spotlight-trigger"]',
            ) as HTMLButtonElement
          ).click();
          await flush();
        });
        const modal = document.querySelector(
          '[data-testid="spotlight-modal"]',
        )!;
        const input = modal.querySelector(
          'input[role="combobox"]',
        ) as HTMLInputElement;
        const setQuery = async (val: string) => {
          await act(async () => {
            setReactInputValue(input, val);
            await vi.advanceTimersByTimeAsync(200);
            await flush();
          });
        };

        await setQuery("offline");
        expect(modal.textContent).toContain("SEARCH_FAILED");
        expect(modal.textContent).not.toContain("没有匹配结果");

        // Retry search -> truncated + unavailable preview (TC-19 & TC-20)
        const retrySearchBtn = [...modal.querySelectorAll("button")].find(
          (b) => buttonLabel(b) === "重试",
        )!;
        await act(async () => {
          retrySearchBtn.click();
          await flush();
        });
        expect(modal.textContent).toContain("记录存在 · 内容暂不可用");
        expect(
          modal.querySelector('[data-testid="spotlight-truncation"]')
            ?.textContent,
        ).toContain("结果已截断");

        // Load more in Spotlight
        const spotlightMore = [
          ...modal.querySelectorAll(
            '[data-testid="spotlight-truncation"] button',
          ),
        ].find((b) => b.textContent === "加载更多") as HTMLButtonElement;
        await act(async () => {
          spotlightMore.click();
          await flush();
        });
        expect(modal.textContent).toContain("offline-2.md");

        // Search no match -> "没有匹配结果" + "清空关键词" (TC-17)
        await setQuery("nonexistent-xyz");
        expect(
          modal.querySelector('[data-testid="spotlight-empty"]')?.textContent,
        ).toContain("没有匹配结果");
        expect(modal.textContent).not.toContain("此目录没有内容");
        const clearBtn = [...modal.querySelectorAll("button")].find(
          (b) => buttonLabel(b) === "清空关键词",
        )!;
        await act(async () => {
          clearBtn.click();
          await flush();
        });
        expect(input.value).toBe("");
      } finally {
        vi.useRealTimers();
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("isolates async races on Swarm switch, rapid directory navigation, and sequential search (TC-21)", async () => {
      vi.useFakeTimers();
      const localEntry = sampleSwarmsResponse().items[0]!;
      const hubTeam = makeSwarmEntry({
        identityKey: "hub:team",
        alias: "team",
        displayName: "team",
      });

      const lsSignals: AbortSignal[] = [];
      const searchSignals: AbortSignal[] = [];
      const staleSwarmALs = createDeferred<ConsoleFsListResponse>();
      const swarmBRootLs = createDeferred<ConsoleFsListResponse>();
      const dir1Ls = createDeferred<ConsoleFsListResponse>();
      const dir2Ls = createDeferred<ConsoleFsListResponse>();

      const client = makeFakeClient();
      vi.mocked(client.swarms).mockResolvedValue(
        sampleSwarmsResponse({ items: [localEntry, hubTeam] }),
      );
      vi.mocked(client.fsLs).mockImplementation(
        ({ identityKey, path = "" }, signal) => {
          if (signal) lsSignals.push(signal);
          if (identityKey === "local:builtin") {
            return staleSwarmALs.promise;
          }
          if (path === "") return swarmBRootLs.promise;
          if (path === "dir-1") return dir1Ls.promise;
          return dir2Ls.promise;
        },
      );

      const searchAlpha = createDeferred<ConsoleFsSearchResponse>();
      const searchBeta = createDeferred<ConsoleFsSearchResponse>();
      vi.mocked(client.fsSearch).mockImplementation(({ q }, signal) => {
        if (signal) searchSignals.push(signal);
        return q === "alpha" ? searchAlpha.promise : searchBeta.promise;
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // 1. Swarm A fsLs is in-flight; switch to Swarm B -> Swarm A signal aborted!
        expect(lsSignals.length).toBeGreaterThanOrEqual(1);
        const swarmASignal = lsSignals[0]!;
        expect(swarmASignal.aborted).toBe(false);

        await selectSwarmViaMenu(container, "hub:team");
        expect(swarmASignal.aborted).toBe(true);

        // Resolve Swarm B root, then resolve stale Swarm A -> Swarm A must NOT pollute Swarm B
        await act(async () => {
          swarmBRootLs.resolve(
            makeLsResponse("hub:team", "", [
              makeFsEntry({ name: "dir-1", path: "dir-1", kind: "dir" }),
              makeFsEntry({ name: "dir-2", path: "dir-2", kind: "dir" }),
            ]),
          );
          staleSwarmALs.resolve(
            makeLsResponse("local:builtin", "", [
              makeFsEntry({
                name: "stale-from-A",
                path: "stale-from-A",
                kind: "file",
              }),
            ]),
          );
          await flush();
        });
        expect(container.textContent).toContain("dir-1");
        expect(container.textContent).not.toContain("stale-from-A");

        // 2. Rapid directory navigation: dir-1 -> dir-2; dir-2 resolves first, late dir-1 discarded
        await act(async () => {
          (
            container.querySelector('[data-entry-path="dir-1"]') as HTMLElement
          ).dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          await flush();
        });
        const dir1Signal = lsSignals[lsSignals.length - 1]!;
        await act(async () => {
          // Click root crumb then dir-2, or directly navigate via double-click? Since entries cleared, click root crumb? Wait: test dir-1 -> root!
          const rootCrumb = [
            ...container.querySelectorAll('[aria-label="目录路径"] button'),
          ].find((b) => b.textContent === "team") as HTMLButtonElement;
          rootCrumb.click();
          await flush();
        });
        expect(dir1Signal.aborted).toBe(true);
        await act(async () => {
          dir1Ls.reject(new Error("late dir-1 error"));
          await flush();
        });
        expect(container.textContent).not.toContain("late dir-1 error");

        // 3. Rapid sequential search in Spotlight: "alpha" -> "beta"; beta resolves first, late alpha discarded
        await act(async () => {
          (
            container.querySelector(
              '[data-testid="spotlight-trigger"]',
            ) as HTMLButtonElement
          ).click();
          await flush();
        });
        const modal = document.querySelector(
          '[data-testid="spotlight-modal"]',
        )!;
        const input = modal.querySelector(
          'input[role="combobox"]',
        ) as HTMLInputElement;
        const typeQuery = async (val: string) => {
          await act(async () => {
            setReactInputValue(input, val);
            await vi.advanceTimersByTimeAsync(200);
            await flush();
          });
        };

        await typeQuery("alpha");
        const alphaSignal = searchSignals[0]!;
        // Typing while a debounce timer is still pending cancels previous timer cleanly
        await act(async () => {
          setReactInputValue(input, "be");
          await flush();
        });
        await typeQuery("beta");
        expect(alphaSignal.aborted).toBe(true);

        // Trigger a second stale search that resolves late after beta
        const searchGamma = createDeferred<ConsoleFsSearchResponse>();
        const searchDelta = createDeferred<ConsoleFsSearchResponse>();
        vi.mocked(client.fsSearch)
          .mockReturnValueOnce(searchGamma.promise)
          .mockReturnValueOnce(searchDelta.promise);
        await act(async () => {
          searchAlpha.reject(new Error("late alpha error"));
          searchBeta.resolve({
            snapshotVersion: 2,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: "hub:team",
            query: "beta",
            scope: "entire-swarm",
            indexedAt: "2026-12-08T01:00:00.000Z",
            offset: 0,
            limit: 30,
            total: 1,
            hasMore: false,
            nextOffset: null,
            matches: [
              makeFsEntry({
                name: "beta-result",
                path: "beta-result",
                kind: "bundle",
              }),
            ],
          });
          await flush();
        });
        expect(modal.textContent).toContain("beta-result");
        expect(modal.textContent).not.toContain("late alpha error");

        await typeQuery("gamma");
        await typeQuery("delta");
        await act(async () => {
          searchDelta.resolve({
            snapshotVersion: 3,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: "hub:team",
            query: "delta",
            scope: "entire-swarm",
            indexedAt: "2026-12-08T01:00:00.000Z",
            offset: 0,
            limit: 30,
            total: 1,
            hasMore: false,
            nextOffset: null,
            matches: [
              makeFsEntry({
                name: "delta-result",
                path: "delta-result",
                kind: "bundle",
              }),
            ],
          });
          searchGamma.resolve({
            snapshotVersion: 2,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: "hub:team",
            query: "gamma",
            scope: "entire-swarm",
            indexedAt: "2026-12-08T01:00:00.000Z",
            offset: 0,
            limit: 30,
            total: 1,
            hasMore: false,
            nextOffset: null,
            matches: [
              makeFsEntry({
                name: "stale-gamma",
                path: "stale-gamma",
                kind: "bundle",
              }),
            ],
          });
          await flush();
        });
        expect(modal.textContent).toContain("delta-result");
        expect(modal.textContent).not.toContain("stale-gamma");
      } finally {
        vi.useRealTimers();
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("covers keyboard navigation, cursorless truncation, blocked offline Hub Swarm, clipboard throw/missing, and Spotlight Enter/clear/close edge cases", async () => {
      vi.useFakeTimers();

      // model helpers edge cases
      expect(formatCidContentLink(null)).toBeNull();
      expect(formatCidContentLink("   ")).toBeNull();
      expect(formatCidContentLink(" bafy123 ")).toBe("ipfs://bafy123");
      expect(parentDirPath("")).toBe("");
      expect(parentDirPath("top")).toBe("");
      expect(parentDirPath("a/b/c")).toBe("a/b");

      // clipboard error paths: execCommand throws, and execCommand missing
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: vi.fn(() => {
          throw new Error("exec crashed");
        }),
      });
      expect(await copyTextWithFallback("ipfs://x")).toEqual({
        ok: false,
        reason: "exec crashed",
      });
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: undefined,
      });
      expect(await copyTextWithFallback("ipfs://x")).toEqual({
        ok: false,
        reason: "剪贴板 API 不可用",
      });

      const localEntry = sampleSwarmsResponse().items[0]!;
      const offlineHub = makeSwarmEntry({
        identityKey: "hub:offline",
        alias: "offline-hub",
        displayName: "offline-hub",
        availability: "offline",
        errorMessage: "connect refused",
      });

      const dirEntry = makeFsEntry({
        name: "docs",
        path: "docs",
        kind: "dir",
        cid: "bafydocs",
      });
      const fileEntry = makeFsEntry({
        name: "readme.md",
        path: "readme.md",
        kind: "file",
        cid: "bafyreadme",
        size: 512,
        entryCount: 1,
      });
      const subFile = makeFsEntry({
        name: "guide.md",
        path: "docs/guide.md",
        kind: "file",
        cid: "bafyguide",
      });

      const client = makeFakeClient();
      vi.mocked(client.profile).mockRejectedValueOnce(
        new Error("profile unavailable"),
      );
      vi.mocked(client.swarms).mockResolvedValue(
        sampleSwarmsResponse({ items: [localEntry, offlineHub] }),
      );
      vi.mocked(client.fsLs).mockImplementation(
        ({ identityKey, path = "" }) => {
          if (path === "") {
            return Promise.resolve(
              makeLsResponse(identityKey, "", [dirEntry, fileEntry], {
                total: 10,
                truncated: true,
                nextCursor: null,
              }),
            );
          }
          return Promise.resolve(
            makeLsResponse(identityKey, "docs", [subFile], {
              parentPath: "",
            }),
          );
        },
      );
      vi.mocked(client.fsStat).mockImplementation(({ path }) =>
        Promise.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-08T01:00:00.000Z",
          identityKey: "local:builtin",
          entry:
            path === dirEntry.path
              ? dirEntry
              : path === subFile.path
                ? subFile
                : fileEntry,
          source: "cache",
        }),
      );
      vi.mocked(client.fsSearch).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey: "local:builtin",
        query: "guide",
        scope: "entire-swarm",
        indexedAt: "2026-12-08T01:00:00.000Z",
        offset: 0,
        limit: 30,
        total: 1,
        hasMore: false,
        nextOffset: null,
        matches: [subFile],
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Profile error degrades gracefully to "Profile"
        expect(getSwarmProfileTriggerText(container)).toContain("Profile");

        // Cursorless truncation: shows truncation bar WITHOUT "加载更多" button
        const truncBar = container.querySelector(
          '[data-testid="explorer-truncation"]',
        )!;
        expect(truncBar.textContent).toContain("请缩小范围或逐层浏览");
        expect(truncBar.querySelector("button")).toBeNull();

        // Keyboard ArrowDown -> ArrowUp -> Enter on dirEntry -> Backspace returns to root
        const row0 = container.querySelector<HTMLElement>(
          '[data-entry-path="docs"]',
        )!;
        await act(async () => {
          row0.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
          );
          await flush();
        });
        expect(
          container.querySelector('[data-testid="file-inspector"]')
            ?.textContent,
        ).toContain("512 B");

        const row1 = container.querySelector<HTMLElement>(
          '[data-entry-path="readme.md"]',
        )!;
        await act(async () => {
          row1.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
          );
          await flush();
        });
        await act(async () => {
          row0.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
          );
          await flush();
        });
        expect(container.textContent).toContain("guide.md");

        const subRow = container.querySelector<HTMLElement>(
          '[data-entry-path="docs/guide.md"]',
        )!;
        await act(async () => {
          subRow.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }),
          );
          await flush();
        });
        expect(container.textContent).toContain("readme.md");

        // Inline dir chevron button
        const enterDirBtn = container.querySelector<HTMLButtonElement>(
          '[data-entry-path="docs"] [data-testid="finder-row-enter"]',
        )!;
        await act(async () => {
          enterDirBtn.click();
          await flush();
        });
        expect(container.textContent).toContain("guide.md");

        // Spotlight: type -> click "清空" -> type -> hover/click item -> press Enter to locate
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="spotlight-trigger"]',
            )!
            .click();
          await flush();
        });
        const modal = document.querySelector(
          '[data-testid="spotlight-modal"]',
        )!;
        const input = modal.querySelector<HTMLInputElement>(
          'input[role="combobox"]',
        )!;
        const setVal = (v: string) => {
          setReactInputValue(input, v);
        };
        await act(async () => {
          setVal("guide");
          await vi.advanceTimersByTimeAsync(200);
          await flush();
        });
        const inlineClear = [...modal.querySelectorAll("button")].find(
          (b) => buttonLabel(b) === "清空搜索词",
        )!;
        await act(async () => {
          inlineClear.click();
          await flush();
        });
        expect(input.value).toBe("");

        await act(async () => {
          setVal("guide");
          await vi.advanceTimersByTimeAsync(200);
          await flush();
        });
        const opt = modal.querySelector<HTMLElement>('[role="option"]')!;
        await act(async () => {
          opt.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
          opt.click();
          input.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
          );
          await flush();
        });
        expect(
          document.querySelector('[data-testid="spotlight-modal"]'),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="file-inspector"]')
            ?.textContent,
        ).toContain("docs/guide.md");

        // Switch to offline Hub Swarm -> Files blocked panel with "重试探测" button
        await selectSwarmViaMenu(container, "hub:offline");
        expect(container.textContent).toContain("connect refused");
        const retryProbeBtn = [...container.querySelectorAll("button")].find(
          (b) => buttonLabel(b).includes("重试探测"),
        )!;
        await act(async () => {
          retryProbeBtn.click();
          await flush();
        });
        expect(client.refresh).toHaveBeenCalledWith({
          identityKeys: ["hub:offline"],
        });

        // Also test Hub "探测连接 / 重试" inside SwarmProfileMenu + pointerDown path
        const triggerBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="swarm-profile-trigger"]',
        )!;
        await act(async () => {
          triggerBtn.dispatchEvent(
            new MouseEvent("pointerdown", { bubbles: true }),
          );
          triggerBtn.click();
          await flush();
        });
        await act(async () => {
          openSwarmProfileMenu(container);
          await flush();
        });
        const menuProbeItem = [
          ...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
        ].find((el) => el.textContent.includes("探测连接 / 重试"));
        if (menuProbeItem) {
          await act(async () => {
            menuProbeItem.click();
            await flush();
          });
        }
      } finally {
        vi.useRealTimers();
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("covers catalog-error recovery in Files, duplicate names, null-CID unavailable items, narrow Back button, and Spotlight close/Swarm-switch reset", async () => {
      vi.useFakeTimers();
      const localEntry = sampleSwarmsResponse().items[0]!;
      const hubTeam = makeSwarmEntry({
        identityKey: "hub:team2",
        alias: "team2",
        displayName: "team2",
      });

      const dupA = makeFsEntry({
        name: "dup",
        path: "a/dup",
        kind: "bundle",
        cid: "bafydupa",
        title: "Same Name",
      });
      const dupB = makeFsEntry({
        name: "dup",
        path: "b/dup",
        kind: "bundle",
        cid: null,
        contentLink: null,
        title: "Same Name",
        available: false,
        unavailableReason: null,
      });

      const client = makeFakeClient();
      // First swarms call fails -> catalog-error in Files -> retry succeeds
      vi.mocked(client.swarms)
        .mockRejectedValueOnce(new Error("catalog boom"))
        .mockResolvedValue(
          sampleSwarmsResponse({ items: [localEntry, hubTeam] }),
        );
      vi.mocked(client.fsLs)
        .mockResolvedValueOnce(
          makeLsResponse("local:builtin", "", [dupA, dupB], {
            total: null,
            truncated: true,
            nextCursor: "c2",
          }),
        )
        .mockResolvedValueOnce(
          makeLsResponse("local:builtin", "", [dupA], {
            total: null,
            truncated: false,
            nextCursor: null,
          }),
        )
        .mockResolvedValue(makeLsResponse("hub:team2", "", []));
      vi.mocked(client.fsStat).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey: "local:builtin",
        entry: dupB,
        source: "offline-cache",
      });
      vi.mocked(client.fsSearch).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        identityKey: "local:builtin",
        query: "dup",
        scope: "entire-swarm",
        indexedAt: null,
        offset: 0,
        limit: 30,
        total: 2,
        hasMore: true,
        nextOffset: 1,
        matches: [dupB],
      });

      const originalMatchMediaDesc = Object.getOwnPropertyDescriptor(
        window,
        "matchMedia",
      );
      const listeners: Array<() => void> = [];
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: vi.fn(() => ({
          matches: true,
          addEventListener: (_: string, cb: () => void) => {
            listeners.push(cb);
          },
          removeEventListener: vi.fn(),
        })),
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: filesBootstrap({
                profile: {
                  snapshotVersion: 1,
                  sampledAt: "2026-12-08T01:00:00.000Z",
                  displayName: "BootWei",
                },
              }),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        expect(getSwarmProfileTriggerText(container)).toContain("BootWei");
        expect(container.textContent).toContain("catalog boom");

        // Retry catalog from Files blocked view
        const retryCatBtn = [
          ...container.querySelectorAll<HTMLButtonElement>(
            ".explorer-blocked button",
          ),
        ].find((b) => buttonLabel(b).includes("重试加载目录"))!;
        await act(async () => {
          retryCatBtn.click();
          await flush();
        });

        // Duplicate name subpath hint + loadMore dedup
        expect(container.textContent).toContain("a/dup");
        expect(container.textContent).toContain("b/dup");
        const moreBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="explorer-truncation"] button',
        )!;
        await act(async () => {
          moreBtn.click();
          await flush();
        });

        // Click dupB in narrow mode -> opens inspector -> click "返回列表"
        await act(async () => {
          container
            .querySelector<HTMLElement>('[data-entry-path="b/dup"]')!
            .click();
          await flush();
        });
        const inspector = container.querySelector(
          '[data-testid="file-inspector"]',
        )!;
        expect(inspector.textContent).toContain("无可用 CID");
        const backBtn = [...inspector.querySelectorAll("button")].find((b) =>
          buttonLabel(b).includes("返回列表"),
        )!;
        await act(async () => {
          backBtn.click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="file-inspector"]'),
        ).toBeNull();

        // Spotlight: open -> search dup -> loadMore dedup -> close via X button
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="spotlight-trigger"]',
            )!
            .click();
          await flush();
        });
        const modal = document.querySelector(
          '[data-testid="spotlight-modal"]',
        )!;
        const input = modal.querySelector<HTMLInputElement>(
          'input[role="combobox"]',
        )!;
        const setVal = (v: string) => {
          setReactInputValue(input, v);
        };
        await act(async () => {
          setVal("   ");
          await flush();
        });
        await act(async () => {
          setVal("dup");
          await vi.advanceTimersByTimeAsync(200);
          await flush();
        });
        expect(modal.textContent).toContain("无可用 CID");
        const spotMore = modal.querySelector<HTMLButtonElement>(
          '[data-testid="spotlight-truncation"] button',
        )!;
        await act(async () => {
          spotMore.click();
          await flush();
        });
        const closeX = modal.querySelector<HTMLButtonElement>(
          'button[aria-label="关闭搜索"]',
        )!;
        await act(async () => {
          closeX.click();
          await flush();
        });
        expect(
          document.querySelector('[data-testid="spotlight-modal"]'),
        ).toBeNull();

        // Spotlight open while switching Swarm -> auto-closes & clears
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="spotlight-trigger"]',
            )!
            .click();
          await flush();
        });
        const modalAgain = document.querySelector(
          '[data-testid="spotlight-modal"]',
        )!;
        const inputAgain = modalAgain.querySelector<HTMLInputElement>(
          'input[role="combobox"]',
        )!;
        await act(async () => {
          inputAgain.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
          );
          inputAgain.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
          );
          inputAgain.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
          );
          await flush();
        });
        await selectSwarmViaMenu(container, "hub:team2");
        expect(
          document.querySelector('[data-testid="spotlight-modal"]'),
        ).toBeNull();

        // Stale fsStat resolve & reject discarded after Swarm switch
        const staleStat = createDeferred<{
          snapshotVersion: number;
          sampledAt: string;
          identityKey: string;
          entry: ConsoleFsEntry;
          source: "cache";
        }>();
        vi.mocked(client.fsLs).mockResolvedValueOnce(
          makeLsResponse("local:builtin", "", [dupA]),
        );
        vi.mocked(client.fsStat).mockReturnValueOnce(staleStat.promise);
        await selectSwarmViaMenu(container, "local:builtin");
        await act(async () => {
          const row = container.querySelector<HTMLElement>(
            '[data-entry-path="a/dup"]',
          )!;
          row.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
          );
          row.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
          );
          row.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }),
          );
          row.click();
          await flush();
        });
        await selectSwarmViaMenu(container, "hub:team2");
        await act(async () => {
          staleStat.reject(new Error("late stat err"));
          await flush();
        });
        expect(container.textContent).not.toContain("late stat err");

        // Also verify stale fsStat resolve discarded
        const staleStat2 = createDeferred<{
          snapshotVersion: number;
          sampledAt: string;
          identityKey: string;
          entry: ConsoleFsEntry;
          source: "cache";
        }>();
        vi.mocked(client.fsLs).mockResolvedValueOnce(
          makeLsResponse("local:builtin", "", [dupA]),
        );
        vi.mocked(client.fsStat).mockReturnValueOnce(staleStat2.promise);
        await selectSwarmViaMenu(container, "local:builtin");
        await act(async () => {
          container
            .querySelector<HTMLElement>('[data-entry-path="a/dup"]')!
            .click();
          await flush();
        });
        await selectSwarmViaMenu(container, "hub:team2");
        await act(async () => {
          staleStat2.resolve({
            snapshotVersion: 9,
            sampledAt: "2026-12-08T01:00:00.000Z",
            identityKey: "local:builtin",
            entry: dupA,
            source: "cache",
          });
          await flush();
        });

        // Switch to Sessions -> click "需关注" scope
        await selectWorkspaceTab(container, "runs");
        const attnBtn = [...container.querySelectorAll("button")].find((b) =>
          b.textContent.includes("需关注"),
        )!;
        await act(async () => {
          attnBtn.click();
          await flush();
        });
        expect(client.runs).toHaveBeenCalledWith(
          { scope: "all" },
          expect.anything(),
        );
      } finally {
        vi.useRealTimers();
        if (originalMatchMediaDesc) {
          Object.defineProperty(window, "matchMedia", originalMatchMediaDesc);
        } else {
          delete (window as { matchMedia?: unknown }).matchMedia;
        }
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });
  },
);

describe(
  "US-04 Sessions overview, dual status axes, redaction, isolation, and narrow viewport (TC-06..TC-12)",
  { tags: ["mock"] },
  () => {
    function makeRunEntry(overrides: Partial<RunEntry> = {}): RunEntry {
      return {
        key: "run:r-default",
        runId: "r-default",
        sessionId: "sess-default",
        origin: "daemon",
        appCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        appTitle: "Markdown 编辑器",
        contentTitle: null,
        sourceTarget: null,
        sourceSwarm: null,
        sourcePath: null,
        launchArgs: [],
        launchArgsText: "",
        inputCid: null,
        outputCid: null,
        outputTitle: null,
        outputSchemaCid: null,
        outputAvailable: null,
        candidateOutputCid: null,
        candidateOutputTitle: null,
        candidateOutputAvailable: null,
        confirmedCid: null,
        lastSavedRevision: null,
        hasPendingDraft: false,
        pendingDraft: null,
        published: null,
        phase: "running",
        sessionStatus: "active",
        readOnly: false,
        startedAt: "2026-12-14T09:00:00.000Z",
        endedAt: null,
        revision: 1,
        dirty: false,
        submitted: false,
        changedFromInput: false,
        checkpointsCount: 0,
        metadataSource: "sdk-report",
        metadataObservedAt: "2026-12-14T09:05:00.000Z",
        webUrl: null,
        viewUri: null,
        pid: 1001,
        processAlive: true,
        historyEnabled: true,
        logState: "enabled",
        retentionState: "active-execution",
        error: null,
        note: null,
        noteUpdatedAt: null,
        noteVersion: 0,
        ...overrides,
      };
    }

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    it("maps dual status axes honestly without conflating runtime, dirty, saved, writeback, or publish (TC-06)", () => {
      // Runtime axis
      expect(
        deriveRuntimeStatus(
          makeRunEntry({ sessionStatus: "closing", phase: "finalizing" }),
        ),
      ).toMatchObject({ kind: "closing", label: "关闭中" });

      const disconnected = deriveRuntimeStatus(
        makeRunEntry({ sessionStatus: "disconnected" }),
      );
      expect(disconnected).toMatchObject({
        kind: "disconnected",
        label: "连接中断",
      });
      expect(disconnected.sublabel).toContain("不直接代表进程已退出");

      const crashed = deriveRuntimeStatus(
        makeRunEntry({
          sessionStatus: "crashed",
          phase: "failed",
          sessionReason: {
            code: "app_crash",
            source: "daemon",
            observedAt: "2026-12-14T09:10:00.000Z",
          },
        }),
      );
      expect(crashed).toMatchObject({
        kind: "failed",
        label: "失败 / 崩溃",
      });
      expect(crashed.sublabel).toContain("app_crash");

      expect(
        deriveRuntimeStatus(
          makeRunEntry({
            sessionStatus: null,
            phase: "failed",
            error: "oom killed",
          }),
        ),
      ).toMatchObject({
        kind: "failed",
        sublabel: "oom killed",
      });

      expect(
        deriveRuntimeStatus(
          makeRunEntry({ sessionStatus: "interrupted", phase: "cancelled" }),
        ),
      ).toMatchObject({ kind: "interrupted", label: "被中断" });

      const detached = deriveRuntimeStatus(
        makeRunEntry({ sessionStatus: "detached" }),
      );
      expect(detached).toMatchObject({
        kind: "detached",
        label: "无人附着",
      });
      expect(detached.sublabel).toContain("不等于已结束");

      expect(
        deriveRuntimeStatus(
          makeRunEntry({ sessionStatus: "active", phase: "running" }),
        ),
      ).toMatchObject({ kind: "running", label: "运行中" });

      const completedNoHistory = deriveRuntimeStatus(
        makeRunEntry({
          sessionStatus: "finished",
          phase: "succeeded",
          historyEnabled: false,
        }),
      );
      expect(completedNoHistory).toMatchObject({
        kind: "completed",
        label: "正常结束",
      });
      expect(completedNoHistory.sublabel).toContain("未启用历史");

      expect(
        deriveRuntimeStatus(
          makeRunEntry({
            sessionStatus: null,
            phase: "session-only",
            processAlive: false,
          }),
        ),
      ).toMatchObject({ kind: "ended-no-history", label: "已结束（无历史）" });

      expect(
        deriveRuntimeStatus(
          makeRunEntry({
            sessionStatus: null,
            phase: "unknown-phase",
            processAlive: null,
          }),
        ),
      ).toMatchObject({ kind: "unknown", label: "状态未知" });

      // Save/output axis
      const dirtyConfirmed = deriveSaveOutputStatus(
        makeRunEntry({ dirty: true, confirmedCid: "bafyconf" }),
      );
      expect(dirtyConfirmed).toMatchObject({
        kind: "dirty",
        label: "有未保存修改",
      });
      expect(dirtyConfirmed.sublabel).toContain("确认保存");

      expect(
        deriveSaveOutputStatus(
          makeRunEntry({
            dirty: false,
            hasPendingDraft: true,
            confirmedCid: "bafyconf",
          }),
        ),
      ).toMatchObject({
        kind: "confirmed-with-draft",
        label: "已确认保存 · 含本机草稿",
      });

      expect(
        deriveSaveOutputStatus(
          makeRunEntry({
            dirty: false,
            hasPendingDraft: true,
            confirmedCid: null,
            outputCid: null,
          }),
        ),
      ).toMatchObject({ kind: "draft-only", label: "仅有本机恢复草稿" });

      const finishedSameInput = deriveSaveOutputStatus(
        makeRunEntry({
          phase: "succeeded",
          sessionStatus: "finished",
          dirty: false,
          outputCid: "bafyout1",
          changedFromInput: false,
        }),
      );
      expect(finishedSameInput).toMatchObject({
        kind: "confirmed-local",
        label: "已确认输出（本机）",
      });
      expect(finishedSameInput.sublabel).toContain("与原输入一致");
      expect(finishedSameInput.label).not.toContain("已发布");

      const finishedMissingBlock = deriveSaveOutputStatus(
        makeRunEntry({
          phase: "succeeded",
          sessionStatus: "finished",
          dirty: false,
          outputCid: "bafyout-missing",
          outputAvailable: false,
        }),
      );
      expect(finishedMissingBlock.sublabel).toContain(
        "记录存在，但本机内容块当前不可取",
      );

      expect(
        deriveSaveOutputStatus(
          makeRunEntry({
            sessionStatus: "crashed",
            phase: "failed",
            dirty: false,
            confirmedCid: "bafyconf-prev",
            outputCid: null,
          }),
        ),
      ).toMatchObject({
        kind: "confirmed-local",
        label: "已有确认保存（本机）",
      });

      expect(
        deriveSaveOutputStatus(
          makeRunEntry({
            phase: "succeeded",
            sessionStatus: "finished",
            dirty: false,
            outputCid: null,
            confirmedCid: null,
          }),
        ),
      ).toMatchObject({ kind: "no-confirmed-output", label: "无确认输出" });

      const cleanUnsaved = deriveSaveOutputStatus(
        makeRunEntry({
          dirty: false,
          confirmedCid: null,
          lastSavedRevision: null,
          outputCid: null,
        }),
      );
      expect(cleanUnsaved).toMatchObject({
        kind: "never-saved",
        label: "暂无未保存修改",
      });
      expect(cleanUnsaved.label).not.toContain("已保存");

      const unknownDirty = deriveSaveOutputStatus(
        makeRunEntry({
          dirty: null,
          confirmedCid: null,
          lastSavedRevision: null,
          outputCid: null,
          hasPendingDraft: false,
        }),
      );
      expect(unknownDirty).toMatchObject({
        kind: "unknown",
        label: "保存状态未知",
      });
      expect(unknownDirty.label).not.toContain("已保存");

      // Pure helpers: time, duration, retention, title, query
      expect(formatRelativeTime(null)).toBe("时间未知");
      expect(formatRelativeTime("not-a-date")).toBe("时间未知");
      const baseNow = Date.parse("2026-12-14T10:00:00.000Z");
      expect(formatRelativeTime("2026-12-14T09:59:40.000Z", baseNow)).toBe(
        "刚刚",
      );
      expect(formatRelativeTime("2026-12-14T09:40:00.000Z", baseNow)).toBe(
        "20 分钟前",
      );
      expect(formatRelativeTime("2026-12-14T07:00:00.000Z", baseNow)).toBe(
        "3 小时前",
      );
      expect(formatRelativeTime("2026-12-10T10:00:00.000Z", baseNow)).toBe(
        "4 天前",
      );
      expect(formatExactTimestamp(null)).toBe("未记录");
      expect(
        formatSessionDuration("2026-12-14T10:00:00.000Z", null),
      ).toBeNull();
      expect(
        formatSessionDuration(
          "2026-12-14T10:00:00.000Z",
          "2026-12-14T10:25:00.000Z",
        ),
      ).toBe("25 分钟");
      expect(
        formatSessionDuration(
          "2026-12-14T10:00:00.000Z",
          "2026-12-14T11:15:00.000Z",
        ),
      ).toBe("1 小时 15 分钟");
      expect(
        formatSessionDuration(
          "2026-12-14T10:00:00.000Z",
          "2026-12-14T10:00:30.000Z",
        ),
      ).toBe("30 秒");
      expect(
        formatSessionDuration(
          "2026-12-14T10:00:00.000Z",
          "2026-12-14T11:00:00.000Z",
        ),
      ).toBe("1 小时");
      expect(formatRelativeTime("2026-12-15T10:00:00.000Z", baseNow)).not.toBe(
        "时间未知",
      );
      expect(formatRelativeTime("2026-10-01T10:00:00.000Z", baseNow)).not.toBe(
        "时间未知",
      );
      expect(retentionStateLabel("retained")).toBe("已在本机保留");
      expect(retentionStateLabel("releasing")).toBe("正在释放本机保留");
      expect(retentionStateLabel("pending")).toBe("保留状态待确认");
      expect(retentionStateLabel("none")).toBe("无本机长期保留");
      expect(retentionStateLabel("unknown")).toBe("保留状态未知");
      expect(sessionPrimaryTitle(makeRunEntry({ appTitle: null }))).toBe(
        "应用名称未提供",
      );
      expect(
        sessionSecondaryContext(
          makeRunEntry({
            contentTitle: null,
            sourceSwarm: null,
            sourcePath: null,
            inputCid: null,
          }),
        ),
      ).toBeNull();
      expect(
        sessionSecondaryContext(
          makeRunEntry({
            contentTitle: null,
            sourceSwarm: null,
            sourcePath: null,
            inputCid: "bafyin",
          }),
        ),
      ).toBe("来源未知");

      // formatLaunchCommand coverage: open vs exec, builtin://console, CID shortening, [] vs null
      expect(
        formatLaunchCommand(
          makeRunEntry({
            origin: "open",
            sourceTarget: "ipab://local/diagrams/order-checkout",
            launchArgs: ["--readonly"],
            launchArgsText: "--readonly",
          }),
        ),
      ).toEqual({
        preview: "ipab open ipab://local/diagrams/order-checkout --readonly",
        full: "ipab open ipab://local/diagrams/order-checkout --readonly",
        argsRecorded: true,
      });
      expect(
        formatLaunchCommand(
          makeRunEntry({
            origin: "open",
            sourceSwarm: "team-docs",
            sourcePath: "/notes/release.md",
            launchArgs: [],
          }),
        ),
      ).toEqual({
        preview: "ipab open team-docs/notes/release.md",
        full: "ipab open team-docs/notes/release.md",
        argsRecorded: true,
      });
      expect(
        formatLaunchCommand(
          makeRunEntry({
            origin: "open",
            sourcePath: "/solo.md",
            launchArgs: [],
          }),
        ).preview,
      ).toBe("ipab open /solo.md");
      const openCidCmd = formatLaunchCommand(
        makeRunEntry({
          origin: "open",
          inputCid:
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          launchArgs: [],
        }),
      );
      expect(openCidCmd.preview).toContain("ipab open bafybeigdy…y55fbzdi");
      expect(openCidCmd.full).toContain(
        "ipab open bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
      );
      expect(
        formatLaunchCommand(makeRunEntry({ origin: "open", launchArgs: null })),
      ).toEqual({
        preview: "ipab open <target>",
        full: "ipab open <target>",
        argsRecorded: false,
      });
      expect(
        formatLaunchCommand(
          makeRunEntry({
            appTitle: "@ipab/system-console",
            launchArgs: [],
          }),
        ),
      ).toEqual({
        preview: "ipab exec builtin://console",
        full: "ipab exec builtin://console",
        argsRecorded: true,
      });
      expect(
        formatLaunchCommand(
          makeRunEntry({
            appTitle: null,
            appCid: null,
            launchArgs: null,
          }),
        ),
      ).toEqual({
        preview: "ipab exec <app>",
        full: "ipab exec <app>",
        argsRecorded: false,
      });

      expect(
        matchesSessionQuery(
          makeRunEntry({ sourceSwarm: "team-docs" }),
          "team-docs",
        ),
      ).toBe(true);
    });

    it("identifies sessions by App title, degrades missing title honestly, disambiguates duplicates, and hides CID/revision from primary columns (TC-07 & TC-08)", async () => {
      const longUnbroken =
        "/very/long/unbroken/path/without/any/spaces/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.md";
      const items: RunEntry[] = [
        makeRunEntry({
          key: "run:e1",
          runId: "run-e1",
          sessionId: "sess-e1",
          appTitle: "Markdown 编辑器",
          contentTitle: "发布说明",
          sourceSwarm: "team-docs",
          sourcePath: "/notes/release.md",
          appCid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          revision: 7,
          checkpointsCount: 3,
          launchArgs: ["--input", longUnbroken, "--token", "[REDACTED]"],
          launchArgsText: `--input ${longUnbroken} --token [REDACTED]`,
        }),
        makeRunEntry({
          key: "run:e2",
          runId: "run-e2",
          sessionId: "sess-abcdef1234",
          appTitle: "Markdown 编辑器",
          contentTitle: null,
          launchArgs: [],
          launchArgsText: "",
          startedAt: "2026-12-14T09:00:00.000Z",
        }),
        makeRunEntry({
          key: "run:e3",
          runId: "run-e3",
          sessionId: "sess-9876543210",
          appTitle: "Markdown 编辑器",
          contentTitle: null,
          launchArgs: [],
          launchArgsText: "",
          startedAt: "2026-12-14T08:00:00.000Z",
        }),
        makeRunEntry({
          key: "run:e4",
          runId: "run-e4",
          sessionId: null,
          appTitle: null,
          contentTitle: null,
          appCid: "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
          launchArgs: null,
          launchArgsText: null,
        }),
      ];

      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValue({
        snapshotVersion: 10,
        sampledAt: new Date().toISOString(),
        scope: "all",
        items,
        nextCursor: null,
        counts: {
          all: 4,
          active: 4,
          attention: 0,
          history: 0,
          scope: "loaded-sample",
        },
        historyLimited: false,
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "runs",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        const listPane = container.querySelector(".sessions-list-pane")!;
        const listText = listPane.textContent;
        expect(listText).toContain("Markdown 编辑器");
        expect(listText).toContain("发布说明 · team-docs · /notes/release.md");
        expect(listText).toContain("应用名称未提供");
        // No "直接运行应用" placeholder in exec rows
        expect(listText).not.toContain("直接运行应用");
        expect(
          listPane.querySelector(
            '[data-session-key="run:e2"] .session-row-context',
          ),
        ).toBeNull();
        // Disambiguator shown for identical rows e2 & e3
        expect(listText).toContain("…ef1234");
        expect(listText).toContain("…543210");
        // No full CID or revision noise in primary list columns
        expect(listText).not.toContain("bafybeigdy");
        expect(listText).not.toContain(
          "bafybeihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
        );
        expect(listText).not.toContain("rev=7");

        // TC-08: Single-line redacted ipab open / ipab exec command, no raw title leak, keyboard-expandable <details>
        const argsEls = [
          ...listPane.querySelectorAll<HTMLElement>(".session-row-args"),
        ];
        expect(argsEls.length).toBe(4);
        expect(argsEls[0]?.classList.contains("session-launch-args")).toBe(
          true,
        );
        expect(argsEls[0]?.getAttribute("title")).toBeNull();
        expect(argsEls[0]?.textContent).toContain(
          "ipab open team-docs/notes/release.md",
        );
        expect(argsEls[0]?.textContent).toContain("[REDACTED]");
        expect(argsEls[1]?.textContent).toBe("ipab exec Markdown 编辑器");
        expect(argsEls[3]?.textContent).toContain("ipab exec bafybeihdw");

        // Select e1 -> expand <details class="session-args-disclosure">
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-session-key="run:e1"]')!
            .click();
          await flush();
        });
        const argsDetails = container.querySelector<HTMLDetailsElement>(
          "details.session-args-disclosure",
        )!;
        expect(argsDetails).toBeTruthy();
        argsDetails.open = true;
        expect(argsDetails.textContent).toContain(longUnbroken);
        expect(argsDetails.textContent).toContain("[REDACTED]");

        // ArrowDown -> End -> ArrowUp -> Home keyboard navigation
        const row1 = container.querySelector<HTMLButtonElement>(
          '[data-session-key="run:e1"]',
        )!;
        await act(async () => {
          row1.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
          );
          await flush();
        });
        expect(
          container.querySelector("details.session-args-disclosure")
            ?.textContent,
        ).toContain("无附加启动参数");

        const row2 = container.querySelector<HTMLButtonElement>(
          '[data-session-key="run:e2"]',
        )!;
        await act(async () => {
          row2.dispatchEvent(
            new KeyboardEvent("keydown", { key: "End", bubbles: true }),
          );
          await flush();
        });
        expect(
          container.querySelector("details.session-args-disclosure")
            ?.textContent,
        ).toContain("启动参数未记录，仅展示已知入口");

        const row4 = container.querySelector<HTMLButtonElement>(
          '[data-session-key="run:e4"]',
        )!;
        await act(async () => {
          row4.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
          );
          await flush();
        });
        await act(async () => {
          row4.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
          );
          await flush();
        });
        expect(
          container.querySelector("details.session-args-disclosure")
            ?.textContent,
        ).toContain("[REDACTED]");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("isolates local Sessions filter from TopBar Swarm switching & Spotlight, shows honest loaded-sample counts, and deduplicates loadMore pagination (TC-09)", async () => {
      const localSwarm = makeSwarmEntry({
        identityKey: "local:builtin",
        transport: "local",
        alias: "local",
        displayName: "local",
        disambiguator: "本机空间",
        url: null,
        owner: null,
        swarmId: "local",
      });
      const teamSwarm = makeSwarmEntry({
        identityKey: "hub:team-notes",
        transport: "hub",
        alias: "team-notes",
        displayName: "team-notes",
        disambiguator: "https://hub.example.invalid",
      });

      const page1Items: RunEntry[] = [
        makeRunEntry({
          key: "run:p1-active",
          runId: "p1-active",
          sessionId: "s-p1-1",
          appTitle: "文档校对",
          sourceSwarm: "local",
          phase: "running",
          sessionStatus: "active",
        }),
        makeRunEntry({
          key: "run:p1-attn",
          runId: "p1-attn",
          sessionId: "s-p1-2",
          appTitle: "演示文稿",
          sourceSwarm: "team-notes",
          phase: "running",
          sessionStatus: "disconnected",
        }),
        makeRunEntry({
          key: "history:p1-hist",
          runId: "p1-hist",
          sessionId: null,
          appTitle: "数据转换",
          sourceSwarm: null,
          phase: "succeeded",
          sessionStatus: "finished",
          endedAt: "2026-12-14T08:30:00.000Z",
        }),
      ];
      const page2Items: RunEntry[] = [
        // Duplicate key should be deduplicated
        page1Items[2]!,
        makeRunEntry({
          key: "history:p2-hist",
          runId: "p2-hist",
          sessionId: null,
          appTitle: "归档脚本",
          sourceSwarm: null,
          phase: "succeeded",
          sessionStatus: "finished",
          endedAt: "2026-12-14T07:00:00.000Z",
        }),
      ];

      const client = makeFakeClient();
      vi.mocked(client.swarms).mockResolvedValue(
        sampleSwarmsResponse({ items: [localSwarm, teamSwarm] }),
      );
      vi.mocked(client.runs).mockImplementation(({ cursor }) => {
        if (cursor === "cursor-page-2") {
          return Promise.resolve({
            snapshotVersion: 11,
            sampledAt: new Date().toISOString(),
            scope: "all",
            items: page2Items,
            nextCursor: null,
            historyLimited: false,
          });
        }
        return Promise.resolve({
          snapshotVersion: 10,
          sampledAt: new Date().toISOString(),
          scope: "all",
          items: page1Items,
          nextCursor: "cursor-page-2",
          counts: {
            all: 3,
            active: 1,
            attention: 1,
            history: 1,
            scope: "loaded-sample",
          },
          historyLimited: true,
        });
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "runs",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        expect(container.textContent).toContain("本机全部空间");
        expect(container.textContent).toContain("已载入样本");
        expect(
          container.querySelector('[data-testid="sessions-history-limited"]'),
        ).toBeTruthy();

        const tabButtons = () => [
          ...container.querySelectorAll<HTMLButtonElement>(
            '.sessions-scope-tabs button[role="tab"]',
          ),
        ];

        // Scope tab filtering
        await act(async () => {
          tabButtons()
            .find((b) => b.textContent.includes("进行中"))!
            .click();
          await flush();
        });
        expect(container.querySelectorAll(".session-row").length).toBe(1);
        expect(container.textContent).toContain("文档校对");

        await act(async () => {
          tabButtons()
            .find((b) => b.textContent.includes("需关注"))!
            .click();
          await flush();
        });
        expect(container.querySelectorAll(".session-row").length).toBe(1);
        expect(container.textContent).toContain("演示文稿");

        await act(async () => {
          tabButtons()
            .find((b) => b.textContent.includes("已结束"))!
            .click();
          await flush();
        });
        expect(container.querySelectorAll(".session-row").length).toBe(1);
        expect(container.textContent).toContain("数据转换");

        await act(async () => {
          tabButtons()
            .find((b) => b.textContent.includes("全部"))!
            .click();
          await flush();
        });
        expect(container.querySelectorAll(".session-row").length).toBe(3);

        // Local search filters loaded sessions without invoking console_fs_search
        const searchInput = container.querySelector<HTMLInputElement>(
          '[data-testid="sessions-local-search"]',
        )!;
        await act(async () => {
          setReactInputValue(searchInput, "team-notes");
          await flush();
        });
        expect(container.querySelectorAll(".session-row").length).toBe(1);
        expect(container.textContent).toContain("演示文稿");
        expect(client.fsSearch).not.toHaveBeenCalled();

        // No-match shows honest sample message + clear button
        await act(async () => {
          setReactInputValue(searchInput, "不存在的关键词");
          await flush();
        });
        expect(
          container.querySelector('[data-testid="sessions-no-match"]')
            ?.textContent,
        ).toContain("当前已载入样本中无匹配项");
        expect(
          container.querySelector('[data-testid="sessions-no-match"]')
            ?.textContent,
        ).toContain("加载更多历史");

        // Clear via input X button, then re-test no-match "清空筛选" button
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              'button[aria-label="清空本地筛选"]',
            )!
            .click();
          await flush();
        });
        expect(container.querySelectorAll(".session-row").length).toBe(3);

        await act(async () => {
          setReactInputValue(searchInput, "不存在的关键词");
          await flush();
        });
        await act(async () => {
          [
            ...container.querySelectorAll<HTMLButtonElement>(
              '[data-testid="sessions-no-match"] button',
            ),
          ]
            .find((b) => b.textContent.includes("清空筛选"))!
            .click();
          await flush();
        });
        expect(container.querySelectorAll(".session-row").length).toBe(3);

        // Switching TopBar Swarm does NOT filter Sessions list
        const runsCallsBefore = vi.mocked(client.runs).mock.calls.length;
        await selectSwarmViaMenu(container, "hub:team-notes");
        expect(container.querySelectorAll(".session-row").length).toBe(3);
        expect(vi.mocked(client.runs).mock.calls.length).toBe(runsCallsBefore);

        // Load more failure surfaces error cleanly, then retry succeeds and deduplicates by key
        vi.mocked(client.runs).mockRejectedValueOnce(
          new Error("history page failed"),
        );
        const loadMoreBtn = [
          ...container.querySelectorAll<HTMLButtonElement>(
            '[data-testid="sessions-history-limited"] button',
          ),
        ].find((b) => b.textContent.includes("加载更多历史"))!;
        await act(async () => {
          loadMoreBtn.click();
          await flush();
        });
        expect(container.textContent).toContain("history page failed");

        await act(async () => {
          loadMoreBtn.click();
          await flush();
        });
        expect(client.runs).toHaveBeenCalledWith({
          scope: "all",
          cursor: "cursor-page-2",
        });
        expect(container.querySelectorAll(".session-row").length).toBe(4);
        expect(container.textContent).toContain("归档脚本");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("renders layered artifacts, honest clipboard copy feedback, missing-block warning, exact duration, and technical disclosure (TC-10)", async () => {
      const fullItem = makeRunEntry({
        key: "history:art1",
        runId: "run-001",
        sessionId: "sess-001",
        appTitle: "文档工具",
        phase: "succeeded",
        sessionStatus: "finished",
        outputCid: "bafyoutput001",
        outputTitle: "年终总结 v2",
        outputSchemaCid: "bafyschema001",
        outputAvailable: true,
        retentionState: "retained",
        candidateOutputCid: "bafycand001",
        candidateOutputTitle: "候选草稿",
        candidateOutputAvailable: false,
        confirmedCid: "bafyconf001",
        lastSavedRevision: 4,
        hasPendingDraft: true,
        pendingDraft: {
          baseCid: "bafybase001",
          draftCid: "bafydraft001",
          updatedAt: "2026-12-14T10:20:00.000Z",
        },
        published: {
          target: "ipab://team/reports/2026",
          cid: "bafypub001",
        },
        startedAt: "2026-12-14T10:00:00.000Z",
        endedAt: "2026-12-14T10:25:00.000Z",
        revision: 5,
        checkpointsCount: 2,
      });

      const missingBlockItem = makeRunEntry({
        key: "history:art2",
        runId: "run-002",
        sessionId: null,
        appTitle: "缺块工具",
        phase: "succeeded",
        sessionStatus: "finished",
        outputCid: "bafymissing002",
        outputTitle: null,
        outputAvailable: false,
        startedAt: "2026-12-14T10:00:00.000Z",
        endedAt: null,
      });

      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValue({
        snapshotVersion: 20,
        sampledAt: new Date().toISOString(),
        scope: "all",
        items: [fullItem, missingBlockItem],
        nextCursor: null,
      });

      const writeText = vi.fn().mockResolvedValue(undefined);
      const origClipboard = Object.getOwnPropertyDescriptor(
        navigator,
        "clipboard",
      );
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "runs",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Select fullItem
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="history:art1"]',
            )!
            .click();
          await flush();
        });

        const inspector = container.querySelector(
          '[data-testid="session-inspector"]',
        )!;
        expect(inspector.textContent).toContain("年终总结 v2");
        expect(inspector.textContent).toContain("ipfs://bafyoutput001");
        expect(inspector.textContent).toContain(
          "候选输出（尚未作为最终成果确认）",
        );
        expect(inspector.textContent).toContain(
          "仅存在本机恢复草稿，本轮不提供恢复或继续编辑操作",
        );
        expect(inspector.textContent).toContain("ipab://team/reports/2026");
        expect(inspector.textContent).toContain(
          "复制 CID 引用仅提供内容地址，不保证其他设备可获取或本机永久保留",
        );
        expect(inspector.textContent).toContain("25 分钟");

        // Clipboard success
        const copyBtns = [
          ...inspector.querySelectorAll<HTMLButtonElement>(
            'button[aria-label="复制 CID 内容链接"]',
          ),
        ];
        await act(async () => {
          copyBtns[0]!.click();
          await flush();
        });
        expect(writeText).toHaveBeenCalledWith("ipfs://bafyoutput001");
        expect(inspector.textContent).toContain("已复制 CID 内容链接");

        // Clipboard failure degrades to manual readOnly input
        writeText.mockRejectedValueOnce(new Error("permission denied"));
        await act(async () => {
          copyBtns[0]!.click();
          await flush();
        });
        expect(
          inspector.querySelector(
            'input[readonly][value="ipfs://bafyoutput001"]',
          ),
        ).toBeTruthy();

        // Technical disclosure contains full IDs & CIDs
        const techDetails = inspector.querySelector<HTMLDetailsElement>(
          "details.session-tech-disclosure",
        )!;
        techDetails.open = true;
        expect(techDetails.textContent).toContain("run-001");
        expect(techDetails.textContent).toContain("sess-001");
        expect(techDetails.textContent).toContain("bafyoutput001");
        expect(techDetails.textContent).toContain("rev=5");
        expect(techDetails.textContent).toContain("cp=2");

        // Select missingBlockItem: warns missing block & omits fake duration
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="history:art2"]',
            )!
            .click();
          await flush();
        });
        expect(inspector.textContent).toContain(
          "记录存在，但本机内容块当前不可取",
        );
        expect(inspector.textContent).not.toContain("持续时长");
      } finally {
        if (origClipboard) {
          Object.defineProperty(navigator, "clipboard", origClipboard);
        } else {
          delete (navigator as { clipboard?: unknown }).clipboard;
        }
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("enforces self-close guard, polls close_status after close_commit, and omits all non-goal actions (TC-11)", async () => {
      const targetItem = makeRunEntry({
        key: "run:target",
        runId: "run-target",
        sessionId: "sess-target",
        appTitle: "目标应用",
        dirty: true,
      });
      const selfItem = makeRunEntry({
        key: "run:self",
        runId: "run-self",
        sessionId: "sess-self",
        appTitle: "IPAB System Console",
      });

      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValue({
        snapshotVersion: 30,
        sampledAt: new Date().toISOString(),
        scope: "all",
        items: [targetItem, selfItem],
        nextCursor: null,
      });
      vi.mocked(client.session).mockImplementation((sessionId) =>
        Promise.resolve({
          snapshotVersion: 31,
          sampledAt: new Date().toISOString(),
          session: {
            sessionId,
            mode: "open",
            origin: "daemon",
            status: "active",
            runId: sessionId === "sess-self" ? "run-self" : "run-target",
            appCid: "bafyapp",
            bundleCid: null,
            readOnly: false,
            webUrl: null,
            viewUri: null,
            pid: 99,
            processAlive: true,
            revision: 2,
            checkpoints: [],
            attachedViewports: [],
            metadataSource: "sdk-report",
            sdkMetadata: null,
            candidateOutputCid: null,
            controlVersion: "4",
            isSelf: sessionId === "sess-self",
            allowedCloseActions:
              sessionId === "sess-self"
                ? []
                : [
                    {
                      action: "close",
                      label: "关闭",
                      consequence: "Negotiate graceful shutdown",
                    },
                  ],
            note: null,
            noteUpdatedAt: null,
            noteVersion: 0,
          },
          recentOperations: [],
        }),
      );
      vi.mocked(client.closePreview).mockResolvedValue({
        ticket: "ticket-4",
        expiresAt: "2026-12-14T11:00:00.000Z",
        controlVersion: "4",
        target: {
          sessionId: "sess-target",
          runId: "run-target",
          appCid: "bafyapp",
          origin: "daemon",
          mode: "open",
          status: "active",
          readOnly: false,
          pid: 99,
          processAlive: true,
          revision: 2,
          dirty: true,
          submitted: false,
          isSelf: false,
        },
        allowedActions: [],
        warnings: ["Closing never publishes automatically."],
      });
      vi.mocked(client.closeCommit).mockResolvedValue({
        operationId: "op-poll-1",
        sessionId: "sess-target",
        runId: "run-target",
        action: "close",
        status: "closing",
        negotiation: null,
        outputCid: null,
        candidateOutputCid: null,
        processExited: false,
        historyState: "pending",
        requestedAt: "2026-12-14T10:00:00.000Z",
        updatedAt: "2026-12-14T10:00:01.000Z",
        error: null,
      });
      vi.mocked(client.closeStatus)
        .mockResolvedValueOnce({
          operation: {
            operationId: "op-poll-1",
            sessionId: "sess-target",
            runId: "run-target",
            action: "close",
            status: "closing",
            negotiation: null,
            outputCid: null,
            candidateOutputCid: null,
            processExited: false,
            historyState: "pending",
            requestedAt: "2026-12-14T10:00:00.000Z",
            updatedAt: "2026-12-14T10:00:02.000Z",
            error: null,
          },
        })
        .mockResolvedValueOnce({
          operation: {
            operationId: "op-poll-1",
            sessionId: "sess-target",
            runId: "run-target",
            action: "close",
            status: "completed",
            negotiation: {
              outcome: "exited_gracefully",
              decision: "accepted",
              appReason: "Clean close",
              appCode: "CLEAN_CLOSE",
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: 0,
              signal: null,
            },
            outputCid: "bafyfinal4",
            candidateOutputCid: "bafyfinal4",
            processExited: true,
            historyState: "committed",
            requestedAt: "2026-12-14T10:00:00.000Z",
            updatedAt: "2026-12-14T10:00:03.000Z",
            error: null,
          },
        });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "runs",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Select targetItem -> preview -> confirm -> closeStatus polled to completed
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:target"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          [...container.querySelectorAll("button")]
            .find((b) => b.textContent === "关闭")!
            .click();
          await flush();
        });
        expect(client.closeCommit).not.toHaveBeenCalled();
        await act(async () => {
          [...container.querySelectorAll("button")]
            .find((b) => b.textContent === "确认关闭会话")!
            .click();
          await flush();
        });
        expect(client.closeCommit).toHaveBeenCalledWith({
          ticket: "ticket-4",
          expectedControlVersion: "4",
          confirmed: true,
        });
        expect(client.closeStatus).toHaveBeenCalledTimes(2);
        expect(container.textContent).toContain("Close close: completed");

        // Select selfItem -> self-close guard active
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-session-key="run:self"]')!
            .click();
          await flush();
        });
        expect(container.textContent).toContain("已禁用关闭操作以防止自关");

        // Strict non-goal redline: none of the forbidden buttons exist
        const allActionTexts = [...container.querySelectorAll("button, a")].map(
          (el) => el.textContent.trim(),
        );
        for (const forbidden of [
          "继续工作",
          "在此打开 App",
          "嵌入 App",
          "强杀",
          "删除历史",
          "删除输出",
          "发布到 Swarm",
        ]) {
          expect(allActionTexts.some((t) => t.includes(forbidden))).toBe(false);
        }
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("handles loading, error retry, stale observation, and narrow single-column list/detail switching without losing selection (TC-12)", async () => {
      const originalMatchMedia = Object.getOwnPropertyDescriptor(
        window,
        "matchMedia",
      );
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: vi.fn((query: string) => ({
          matches: query.includes("760px"),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      });

      let resolvePending!: (val: unknown) => void;
      const pendingRuns = new Promise((resolve) => {
        resolvePending = resolve;
      });
      const client = makeFakeClient();
      vi.mocked(client.runs).mockReturnValueOnce(
        pendingRuns as ReturnType<ConsoleClientPort["runs"]>,
      );

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "runs",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // 1. Loading state (never flashes empty)
        expect(container.textContent).toContain("正在加载本机 Sessions");
        expect(
          container.querySelector('[data-testid="sessions-empty"]'),
        ).toBeNull();

        // 2. Resolve empty
        await act(async () => {
          resolvePending({
            snapshotVersion: 1,
            sampledAt: new Date().toISOString(),
            scope: "all",
            items: [],
            nextCursor: null,
            counts: {
              all: 0,
              active: 0,
              attention: 0,
              history: 0,
              scope: "loaded-sample",
            },
            historyLimited: false,
          });
          await flush();
        });
        expect(container.textContent).toContain("本机暂无 Session 记录");

        // 3. Fresh mount with error -> retry recovers with stale timestamp item
        await act(async () => {
          root.unmount();
          await flush();
        });
        const root2 = createRoot(container);
        vi.mocked(client.runs)
          .mockRejectedValueOnce(new Error("daemon rpc timeout"))
          .mockResolvedValueOnce({
            snapshotVersion: 2,
            sampledAt: "2020-01-01T00:00:00.000Z",
            scope: "all",
            items: [
              makeRunEntry({
                key: "run:narrow1",
                runId: "run-narrow1",
                sessionId: "sess-narrow1",
                appTitle: "窄屏测试应用",
                launchArgs: [
                  "--file",
                  "/unbroken/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ],
                launchArgsText:
                  "--file /unbroken/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              }),
            ],
            nextCursor: null,
          });

        await act(async () => {
          root2.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "runs",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Error never masked as empty
        expect(
          container.querySelector('[data-testid="sessions-error-state"]')
            ?.textContent,
        ).toContain("daemon rpc timeout");

        // Click retry
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="sessions-error-state"] button',
            )!
            .click();
          await flush();
        });

        // Stale observation banner visible for old sampledAt
        expect(
          container.querySelector('[data-testid="sessions-stale-banner"]'),
        ).toBeTruthy();

        // Narrow mode: click row -> opens single-column inspector -> click "返回列表" -> selection preserved
        expect(container.querySelector(".sessions-body-narrow")).toBeTruthy();
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:narrow1"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-inspector"]'),
        ).toBeTruthy();
        expect(container.querySelector(".sessions-list-pane")).toBeNull();

        await act(async () => {
          [...container.querySelectorAll("button")]
            .find((b) => b.textContent.includes("返回列表"))!
            .click();
          await flush();
        });
        const preservedRow = container.querySelector<HTMLButtonElement>(
          '[data-session-key="run:narrow1"]',
        )!;
        expect(preservedRow.getAttribute("aria-current")).toBe("true");
        expect(
          preservedRow.querySelector(".session-row-args.session-launch-args"),
        ).toBeTruthy();

        // Escape in narrow inspector also returns to list
        await act(async () => {
          preservedRow.click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-inspector"]'),
        ).toBeTruthy();
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          await flush();
        });
        expect(container.querySelector(".sessions-list-pane")).toBeTruthy();

        await act(async () => {
          root2.unmount();
          await flush();
        });
      } finally {
        if (originalMatchMedia) {
          Object.defineProperty(window, "matchMedia", originalMatchMedia);
        } else {
          delete (window as { matchMedia?: unknown }).matchMedia;
        }
        container.remove();
      }
    });
  },
);

describe(
  "US-07 Safe Close, Force Kill & History Cleanup (TC-09 ~ TC-12)",
  { tags: ["mock"] },
  () => {
    async function flush(): Promise<void> {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    function makeUs07RunEntry(overrides: Partial<RunEntry> = {}): RunEntry {
      return {
        key: "run:us07",
        runId: "run-us07",
        sessionId: "sess-us07",
        origin: "daemon",
        appCid: "bafyappus07",
        appTitle: "文档编辑器",
        contentTitle: "草稿文档",
        sourceTarget: null,
        sourceSwarm: "local",
        sourcePath: "/docs/draft.md",
        launchArgs: [],
        launchArgsText: "",
        inputCid: "bafyinus07",
        outputCid: null,
        outputPath: null,
        candidateOutputCid: null,
        phase: "running",
        sessionStatus: "active",
        readOnly: false,
        startedAt: "2026-12-14T10:00:00.000Z",
        endedAt: null,
        revision: 3,
        dirty: false,
        submitted: false,
        changedFromInput: false,
        checkpointsCount: 0,
        metadataSource: "sdk-report",
        metadataObservedAt: "2026-12-14T10:01:00.000Z",
        webUrl: null,
        viewUri: null,
        pid: 1234,
        processAlive: true,
        historyEnabled: true,
        logState: "enabled",
        retentionState: "active-execution",
        error: null,
        note: null,
        noteUpdatedAt: null,
        noteVersion: 0,
        ...overrides,
      };
    }

    function runsBootstrap(): InitialConsoleBootstrap {
      return {
        ...sampleBootstrap(),
        config: {
          schemaVersion: 1,
          title: "IPAB System Console",
          defaultTab: "runs",
        },
      };
    }

    it("converges running actions to OS-level close & kill without dirty 3-way dialog, shows kill danger warning, and keeps self-close guard (TC-25)", async () => {
      const dirtyItem = makeUs07RunEntry({
        key: "run:dirty",
        runId: "run-dirty",
        sessionId: "sess-dirty",
        appTitle: "脏态编辑器",
        dirty: true,
        hasPendingDraft: true,
      });
      const viewerItem = makeUs07RunEntry({
        key: "run:viewer",
        runId: "run-viewer",
        sessionId: "sess-viewer",
        appTitle: "只读查看器",
        readOnly: true,
        dirty: false,
      });
      const execItem = makeUs07RunEntry({
        key: "run:exec",
        runId: "run-exec",
        sessionId: "sess-exec",
        origin: "exec",
        appTitle: "独立工具进程",
        dirty: null,
      });
      const selfItem = makeUs07RunEntry({
        key: "run:self",
        runId: "run-self",
        sessionId: "sess-self",
        appTitle: "@ipab/system-console",
      });

      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: new Date().toISOString(),
        scope: "all",
        items: [dirtyItem, viewerItem, execItem, selfItem],
        nextCursor: null,
      });
      vi.mocked(client.session).mockImplementation((sessionId) => {
        if (sessionId === "sess-self") {
          return Promise.resolve({
            snapshotVersion: 4,
            sampledAt: new Date().toISOString(),
            session: {
              sessionId: "sess-self",
              targetKind: "session",
              mode: "exec",
              origin: "daemon",
              status: "active",
              runId: "run-self",
              appCid: "bafyself",
              bundleCid: null,
              readOnly: true,
              webUrl: null,
              viewUri: null,
              pid: 103,
              processAlive: true,
              revision: 1,
              checkpoints: [],
              attachedViewports: [],
              metadataSource: "sdk-report",
              sdkMetadata: null,
              candidateOutputCid: null,
              controlVersion: "cv-self-1",
              isSelf: true,
              allowedCloseActions: [],
              note: null,
              noteUpdatedAt: null,
              noteVersion: 0,
            },
            recentOperations: [],
          });
        }
        const isExec = sessionId === "sess-exec";
        const isViewer = sessionId === "sess-viewer";
        return Promise.resolve({
          snapshotVersion: 2,
          sampledAt: new Date().toISOString(),
          session: {
            sessionId,
            targetKind: "session",
            mode: isExec ? "exec" : "open",
            origin: "daemon",
            status: "active",
            runId: sessionId.replace("sess-", "run-"),
            appCid: "bafyapp",
            bundleCid: null,
            readOnly: isViewer,
            webUrl: null,
            viewUri: null,
            pid: 101,
            processAlive: true,
            revision: 4,
            checkpoints: [],
            attachedViewports: [],
            metadataSource: "sdk-report",
            sdkMetadata: null,
            candidateOutputCid: null,
            controlVersion: `cv-${sessionId}`,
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
                consequence: "Forcefully terminate process tree.",
              },
            ],
            note: null,
            noteUpdatedAt: null,
            noteVersion: 0,
          },
          recentOperations: [],
        });
      });

      vi.mocked(client.closePreview).mockImplementation(
        ({ sessionId, action }) =>
          Promise.resolve({
            ticket: `ticket-${action}`,
            expiresAt: "2026-12-14T10:05:00.000Z",
            controlVersion: `cv-${sessionId}`,
            target: {
              sessionId,
              targetKind: "session",
              runId: sessionId.replace("sess-", "run-"),
              appCid: "bafyapp",
              origin: "daemon",
              mode: "open",
              status: "active",
              readOnly: false,
              pid: 101,
              processAlive: true,
              revision: 4,
              dirty: sessionId === "sess-dirty",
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
                consequence: "Forcefully terminate process tree.",
              },
            ],
            warnings: [],
          }),
      );

      vi.mocked(client.closeCommit).mockResolvedValue({
        operationId: "op-rejected-1",
        sessionId: "sess-dirty",
        runId: "run-dirty",
        action: "close",
        status: "rejected",
        negotiation: {
          outcome: "rejected",
          decision: "rejected",
          appReason: "存在未保存修改且草稿暂存失败",
          appCode: "DRAFT_SAVE_FAILED",
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: null,
          signal: null,
        },
        outputCid: null,
        candidateOutputCid: null,
        processExited: false,
        historyState: "unchanged",
        requestedAt: "2026-12-14T10:01:00.000Z",
        updatedAt: "2026-12-14T10:01:01.000Z",
        error: "存在未保存修改且草稿暂存失败",
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: runsBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Step 1: Verify dirty Open Editor, Viewer, and Exec running sessions all expose only Logs + 关闭 and 强制终止
        for (const key of ["run:dirty", "run:viewer", "run:exec"]) {
          await act(async () => {
            container
              .querySelector<HTMLButtonElement>(`[data-session-key="${key}"]`)!
              .click();
            await flush();
          });
          const normalGroup = container.querySelector(
            '[data-testid="session-actions-normal"]',
          )!;
          const normalButtons = [...normalGroup.querySelectorAll("button")].map(
            (b) => b.textContent.trim(),
          );
          expect(normalButtons).toEqual(["Logs", "关闭"]);
          const forceGroup = container.querySelector(
            '[data-testid="session-actions-force-cleanup"]',
          )!;
          const forceButtons = [...forceGroup.querySelectorAll("button")].map(
            (b) => b.textContent.trim(),
          );
          expect(forceButtons).toEqual(["强制终止"]);
          expect(container.textContent).not.toContain("先保存再关闭");
          expect(container.textContent).not.toContain("放弃草稿关闭");
          expect(
            container.querySelector('[data-testid="close-dirty-three-way"]'),
          ).toBeNull();
          expect(
            container.querySelector('[data-testid="close-confirm-save"]'),
          ).toBeNull();
          expect(
            container.querySelector('[data-testid="close-confirm-discard"]'),
          ).toBeNull();
        }

        // Step 2: Select dirty session -> click 关闭 -> OS-level confirmation dialog (no 3-way bar)
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-session-key="run:dirty"]')!
            .click();
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-close-trigger"]',
            )!
            .click();
          await flush();
        });
        const closeDialog = container.querySelector(
          '[data-testid="close-confirm-dialog"]',
        )!;
        expect(closeDialog).toBeTruthy();
        expect(
          closeDialog.querySelector("#close-confirm-title")?.textContent,
        ).toBe("确认：关闭会话（协商退出）");
        expect(closeDialog.textContent).toContain("由应用自行决定如何安全收尾");
        expect(closeDialog.textContent).toContain("绝不自动发布");
        expect(closeDialog.textContent).toContain("自动强杀");
        expect(
          closeDialog.querySelector('[data-testid="close-dirty-three-way"]'),
        ).toBeNull();
        expect(
          closeDialog.querySelector('[data-testid="close-confirm-save"]'),
        ).toBeNull();
        expect(
          closeDialog.querySelector('[data-testid="close-confirm-discard"]'),
        ).toBeNull();

        // Cancel has zero side effects
        await act(async () => {
          closeDialog
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-cancel"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeNull();
        expect(client.closeCommit).toHaveBeenCalledTimes(0);

        // Step 3: Click 强制终止 -> danger warning dialog without old "改用先保存再关闭" copy
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-actions-force-cleanup"] button',
            )!
            .click();
          await flush();
        });
        const killDialog = container.querySelector(
          '[data-testid="close-confirm-dialog"]',
        )!;
        expect(
          killDialog.querySelector("#close-confirm-title")?.textContent,
        ).toBe("确认：强制终止会话");
        expect(
          killDialog.querySelector('[data-testid="close-kill-warning"]'),
        ).toBeTruthy();
        expect(killDialog.textContent).toContain("直接终止底层进程树");
        expect(killDialog.textContent).toContain("未保存改动可能丢失");
        expect(killDialog.textContent).not.toContain("改用先保存再关闭");
        await act(async () => {
          killDialog
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-cancel"]',
            )!
            .click();
          await flush();
        });

        // Commit close -> rejected outcome rendered honestly in close-fact-negotiation
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-close-trigger"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!
            .click();
          await flush();
        });
        const resultPanel = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(resultPanel.textContent).toContain("应用拒绝退出");
        expect(
          resultPanel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("存在未保存修改且草稿暂存失败");
        expect(
          resultPanel.querySelector('[data-testid="close-fact-process"]')
            ?.textContent,
        ).toContain("进程仍在运行");
        expect(
          resultPanel.querySelector('[data-testid="close-fact-save"]'),
        ).toBeNull();

        // Step 4: Self session shows self-close guard and zero destructive actions
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-session-key="run:self"]')!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-self-guard"]')
            ?.textContent,
        ).toContain("不可在当前 Console 中关闭");
        expect(
          container.querySelector('[data-testid="session-close-trigger"]'),
        ).toBeNull();
        expect(
          container.querySelector(
            '[data-testid="session-actions-force-cleanup"]',
          ),
        ).toBeNull();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("groups 4 action categories, handles stale/expired re-preview, and blocks guarded remove-with-output with one-click switch to remove (TC-10)", async () => {
      const runningItem = makeUs07RunEntry({
        key: "run:running",
        runId: "run-running",
        sessionId: "sess-running",
        appTitle: "运行中服务",
      });
      const crashedDeadItem = makeUs07RunEntry({
        key: "run:crashed",
        runId: "run-crashed",
        sessionId: "sess-crashed-dead",
        appTitle: "异常残留会话",
        phase: "failed",
        sessionStatus: "crashed",
        processAlive: false,
      });
      const historyGuardedItem = makeUs07RunEntry({
        key: "run:hist-guarded",
        runId: "run-history-guarded",
        sessionId: null,
        appTitle: "纯历史构建记录",
        phase: "succeeded",
        sessionStatus: "finished",
        processAlive: false,
        pid: null,
        outputCid: "bafyout1",
        outputPath: "/outputs/final.md",
      });

      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: new Date().toISOString(),
        scope: "all",
        items: [runningItem, crashedDeadItem, historyGuardedItem],
        nextCursor: null,
      });
      vi.mocked(client.session).mockImplementation((targetId) => {
        if (targetId === "sess-running") {
          return Promise.resolve({
            snapshotVersion: 2,
            sampledAt: new Date().toISOString(),
            session: {
              sessionId: "sess-running",
              targetKind: "session",
              mode: "open",
              origin: "daemon",
              status: "active",
              runId: "run-running",
              appCid: "bafyapp",
              bundleCid: null,
              readOnly: false,
              webUrl: null,
              viewUri: null,
              pid: 201,
              processAlive: true,
              revision: 1,
              checkpoints: [],
              attachedViewports: [],
              metadataSource: "sdk-report",
              sdkMetadata: null,
              candidateOutputCid: null,
              controlVersion: "cv-run-1",
              isSelf: false,
              allowedCloseActions: [
                {
                  action: "close",
                  label: "正常关闭",
                  consequence: "正常关闭会话",
                },
                {
                  action: "kill",
                  label: "强制终止",
                  consequence:
                    "不保存草稿、不产出正常确认输出、状态变为 interrupted",
                },
              ],
              note: null,
              noteUpdatedAt: null,
              noteVersion: 0,
            },
            recentOperations: [],
          });
        }
        if (targetId === "sess-crashed-dead") {
          return Promise.resolve({
            snapshotVersion: 3,
            sampledAt: new Date().toISOString(),
            session: {
              sessionId: "sess-crashed-dead",
              targetKind: "session",
              mode: "open",
              origin: "daemon",
              status: "crashed",
              runId: "run-crashed",
              appCid: "bafyapp",
              bundleCid: null,
              readOnly: false,
              webUrl: null,
              viewUri: null,
              pid: null,
              processAlive: false,
              revision: 1,
              checkpoints: [],
              attachedViewports: [],
              metadataSource: "sdk-report",
              sdkMetadata: null,
              candidateOutputCid: null,
              controlVersion: "cv-crash-1",
              isSelf: false,
              allowedCloseActions: [
                {
                  action: "cleanup",
                  label: "归档残留记录",
                  consequence: "归档异常残留记录",
                },
                {
                  action: "remove",
                  label: "仅移除记录",
                  consequence: "保留 local Swarm 输出",
                },
              ],
              note: null,
              noteUpdatedAt: null,
              noteVersion: 0,
            },
            recentOperations: [],
          });
        }
        return Promise.resolve({
          snapshotVersion: 4,
          sampledAt: new Date().toISOString(),
          session: {
            sessionId: "run-history-guarded",
            targetKind: "history",
            mode: "open",
            origin: "daemon",
            status: "finished",
            runId: "run-history-guarded",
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
            outputPath: "/outputs/final.md",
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
                consequence: "删除输出并移除记录",
              },
            ],
            note: null,
            noteUpdatedAt: null,
            noteVersion: 0,
          },
          recentOperations: [],
        });
      });

      let guardVariant: "protected" | "modified" | "missing" = "protected";
      vi.mocked(client.closePreview).mockImplementation(
        ({ sessionId, action }) => {
          if (action === "kill") {
            return Promise.resolve({
              ticket: "t-kill",
              expiresAt: "2026-12-14T10:10:00.000Z",
              controlVersion: "cv-run-2",
              target: {
                sessionId,
                runId: "run-running",
                appCid: "bafyapp",
                origin: "daemon",
                mode: "open",
                status: "active",
                readOnly: false,
                pid: 201,
                processAlive: true,
                revision: 1,
                dirty: false,
                submitted: false,
                isSelf: false,
              },
              allowedActions: [
                {
                  action: "kill",
                  label: "强制终止",
                  consequence:
                    "不保存草稿、不产出正常确认输出、状态变为 interrupted",
                },
              ],
              warnings: ["强制终止不保存草稿，状态将变为 interrupted"],
            });
          }
          if (action === "remove-with-output") {
            return Promise.resolve({
              ticket: `t-del-${guardVariant}`,
              expiresAt: "2026-12-14T10:10:00.000Z",
              controlVersion: "cv-hist-1",
              target: {
                sessionId,
                targetKind: "history",
                runId: "run-history-guarded",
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
                outputPath: "/outputs/final.md",
              },
              allowedActions: [
                {
                  action: "remove-with-output",
                  label: "移除记录并删除输出",
                  consequence: "删除 local Swarm 输出并移除记录",
                },
              ],
              warnings: [],
              outputGuard: {
                eligible: false,
                status: guardVariant,
                path: "/outputs/final.md",
                expectedCid: "bafyout1",
                actualCid: guardVariant === "missing" ? null : "bafyout2",
                reason:
                  guardVariant === "protected"
                    ? "该输出路径或内容仍被其他活跃会话或未删除历史记录引用，已拒绝静默删除。建议改用「仅移除记录」。"
                    : guardVariant === "modified"
                      ? "输出内容 CID 已变更"
                      : "输出路径不存在",
                blockingRefs:
                  guardVariant === "protected"
                    ? [
                        "active-session:sess-99 (inputCid)",
                        "history-run:run-88 (outputPath)",
                      ]
                    : [],
              },
            });
          }
          return Promise.resolve({
            ticket: "t-rm-only",
            expiresAt: "2026-12-14T10:10:00.000Z",
            controlVersion: "cv-hist-1",
            target: {
              sessionId,
              targetKind: "history",
              runId: "run-history-guarded",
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
              outputPath: "/outputs/final.md",
            },
            allowedActions: [
              {
                action: "remove",
                label: "仅移除记录",
                consequence: "保留 local Swarm 输出",
              },
            ],
            warnings: [],
            outputGuard: null,
          });
        },
      );

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: runsBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:running"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-actions-normal"]')
            ?.textContent,
        ).toContain("关闭");
        const forceGroup = container.querySelector(
          '[data-testid="session-actions-force-cleanup"]',
        )!;
        expect(forceGroup.textContent).toContain("强制终止");
        expect(forceGroup.textContent).not.toContain("仅移除记录");

        await act(async () => {
          [...forceGroup.querySelectorAll("button")]
            .find((b) => b.textContent === "强制终止")!
            .click();
          await flush();
        });
        expect(container.textContent).toContain("cv-run-2");
        expect(container.textContent).toContain("interrupted");

        vi.mocked(client.closeCommit).mockRejectedValueOnce(
          new Error("CONSOLE_STALE_TARGET: session status drifted"),
        );
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="close-commit-error-alert"]')
            ?.textContent,
        ).toContain("CONSOLE_STALE_TARGET");
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-repreview-btn"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="close-commit-error-alert"]'),
        ).toBeNull();

        vi.mocked(client.closeCommit).mockRejectedValueOnce(
          new Error("CONSOLE_CONFIRMATION_EXPIRED: ticket expired"),
        );
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="close-commit-error-alert"]')
            ?.textContent,
        ).toContain("CONSOLE_CONFIRMATION_EXPIRED");
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-cancel"]',
            )!
            .click();
          await flush();
        });

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:crashed"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-actions-normal"]')
            ?.textContent,
        ).toContain("归档残留记录");
        expect(
          container.querySelector(
            '[data-testid="session-actions-force-cleanup"]',
          )?.textContent,
        ).toContain("仅移除记录");
        expect(
          container.querySelector(
            '[data-testid="session-actions-force-cleanup"]',
          )?.textContent,
        ).not.toContain("强制终止");

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:hist-guarded"]',
            )!
            .click();
          await flush();
        });
        expect(client.session).toHaveBeenCalledWith("run-history-guarded");

        for (const variant of ["protected", "modified", "missing"] as const) {
          guardVariant = variant;
          await act(async () => {
            [...container.querySelectorAll("button")]
              .find((b) => b.textContent === "移除记录并删除输出")!
              .click();
            await flush();
          });
          const alertEl = container.querySelector(
            '[data-testid="close-output-guard-alert"]',
          )!;
          expect(alertEl).toBeTruthy();
          if (variant === "protected") {
            expect(alertEl.textContent).toContain(
              "active-session:sess-99 (inputCid)",
            );
            expect(alertEl.textContent).toContain(
              "history-run:run-88 (outputPath)",
            );
          }
          expect(
            container.querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!.disabled,
          ).toBe(true);

          if (variant !== "missing") {
            await act(async () => {
              container
                .querySelector<HTMLButtonElement>(
                  '[data-testid="close-confirm-cancel"]',
                )!
                .click();
              await flush();
            });
          }
        }

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-switch-remove-only"]',
            )!
            .click();
          await flush();
        });
        expect(client.closePreview).toHaveBeenCalledWith({
          sessionId: "run-history-guarded",
          action: "remove",
        });
        expect(
          container.querySelector('[data-testid="close-output-guard-alert"]'),
        ).toBeNull();
        expect(
          container.querySelector<HTMLButtonElement>(
            '[data-testid="close-confirm-submit"]',
          )!.disabled,
        ).toBe(false);
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("renders 3-dimension honest result facts for completed, guard-blocked, uncertain, and network-interrupted commits without silent replay (TC-11)", async () => {
      const item = makeUs07RunEntry({
        key: "run:facts",
        runId: "run-facts",
        sessionId: "sess-facts",
        appTitle: "结果核验应用",
        outputPath: "/outputs/a.md",
      });

      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: new Date().toISOString(),
        scope: "all",
        items: [item],
        nextCursor: null,
      });
      vi.mocked(client.session).mockResolvedValue({
        snapshotVersion: 2,
        sampledAt: new Date().toISOString(),
        session: {
          sessionId: "sess-facts",
          targetKind: "session",
          mode: "open",
          origin: "daemon",
          status: "active",
          runId: "run-facts",
          appCid: "bafyapp",
          bundleCid: null,
          readOnly: false,
          webUrl: null,
          viewUri: null,
          pid: 301,
          processAlive: true,
          revision: 2,
          checkpoints: [],
          attachedViewports: [],
          metadataSource: "sdk-report",
          sdkMetadata: null,
          candidateOutputCid: null,
          outputPath: "/outputs/a.md",
          controlVersion: "cv-facts-1",
          isSelf: false,
          allowedCloseActions: [
            { action: "close", label: "关闭", consequence: "close" },
            { action: "remove", label: "仅移除记录", consequence: "remove" },
            {
              action: "remove-with-output",
              label: "移除记录并删除输出",
              consequence: "remove-with-output",
            },
          ],
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
        },
        recentOperations: [],
      });
      vi.mocked(client.closePreview).mockImplementation(
        ({ sessionId, action }) =>
          Promise.resolve({
            ticket: `t-${action}`,
            expiresAt: "2026-12-14T10:10:00.000Z",
            controlVersion: "cv-facts-1",
            target: {
              sessionId,
              runId: "run-facts",
              appCid: "bafyapp",
              origin: "daemon",
              mode: "open",
              status: "active",
              readOnly: false,
              pid: 301,
              processAlive: true,
              revision: 2,
              dirty: true,
              submitted: false,
              isSelf: false,
              outputPath: "/outputs/a.md",
            },
            allowedActions: [],
            warnings: [],
          }),
      );

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: runsBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-session-key="run:facts"]')!
            .click();
          await flush();
        });

        const triggerAndCommit = async (buttonText: string) => {
          await act(async () => {
            [...container.querySelectorAll("button")]
              .find((b) => b.textContent === buttonText)!
              .click();
            await flush();
          });
          await act(async () => {
            container
              .querySelector<HTMLButtonElement>(
                '[data-testid="close-confirm-submit"]',
              )!
              .click();
            await flush();
          });
        };

        vi.mocked(client.closeCommit).mockResolvedValueOnce({
          operationId: "op-1",
          sessionId: "sess-facts",
          runId: "run-facts",
          action: "close",
          status: "completed",
          negotiation: {
            outcome: "exited_gracefully",
            decision: "accepted",
            appReason: "已暂存本机恢复草稿并安全退出",
            appCode: "DRAFT_SUSPENDED",
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: 0,
            signal: null,
          },
          outputCid:
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          candidateOutputCid: null,
          processExited: true,
          historyState: "committed",
          requestedAt: "2026-12-14T10:01:00.000Z",
          updatedAt: "2026-12-14T10:01:01.000Z",
          error: null,
        });
        await triggerAndCommit("关闭");
        const panel1 = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(
          panel1.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("已优雅退出");
        expect(
          panel1.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("bafybeigdy…y55fbzdi");
        expect(
          panel1.querySelector('[data-testid="close-fact-process"]')
            ?.textContent,
        ).toContain("已确认进程退出");

        vi.mocked(client.closeCommit).mockResolvedValueOnce({
          operationId: "op-2",
          sessionId: "sess-facts",
          runId: "run-facts",
          action: "remove",
          status: "completed",
          negotiation: null,
          outputCid: null,
          candidateOutputCid: null,
          processExited: true,
          historyState: "removed",
          requestedAt: "2026-12-14T10:02:00.000Z",
          updatedAt: "2026-12-14T10:02:01.000Z",
          error: null,
          recordRemoved: true,
          outputCleanup: {
            requested: false,
            status: "not-requested",
            path: "/outputs/a.md",
            reason: null,
          },
        });
        await triggerAndCommit("仅移除记录");
        const panel2 = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(
          panel2.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("无需协商");
        expect(
          panel2.querySelector('[data-testid="close-fact-process"]')
            ?.textContent,
        ).toContain("目标已是终态（无存活进程）");
        expect(
          panel2.querySelector('[data-testid="close-fact-cleanup"]')
            ?.textContent,
        ).toContain("local Swarm 输出已保留");
        expect(
          panel2.querySelector('[data-testid="close-fact-cleanup"]')
            ?.textContent,
        ).toContain("/outputs/a.md");

        vi.mocked(client.closeCommit).mockResolvedValueOnce({
          operationId: "op-3a",
          sessionId: "sess-facts",
          runId: "run-facts",
          action: "remove-with-output",
          status: "completed",
          negotiation: null,
          outputCid: null,
          candidateOutputCid: null,
          processExited: true,
          historyState: "removed",
          requestedAt: "2026-12-14T10:03:00.000Z",
          updatedAt: "2026-12-14T10:03:01.000Z",
          error: null,
          recordRemoved: true,
          outputCleanup: {
            requested: true,
            status: "deleted",
            path: "/outputs/a.md",
            reason: null,
          },
        });
        await triggerAndCommit("移除记录并删除输出");
        expect(
          container.querySelector('[data-testid="close-fact-cleanup"]')
            ?.textContent,
        ).toContain("本机记录与 local Swarm 输出均已删除");

        vi.mocked(client.closeCommit).mockResolvedValueOnce({
          operationId: "op-3b",
          sessionId: "sess-facts",
          runId: "run-facts",
          action: "remove-with-output",
          status: "failed",
          negotiation: null,
          outputCid: null,
          candidateOutputCid: null,
          processExited: true,
          historyState: "retained",
          requestedAt: "2026-12-14T10:03:02.000Z",
          updatedAt: "2026-12-14T10:03:03.000Z",
          error: "输出内容已被覆盖",
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "modified",
            path: "/outputs/a.md",
            reason: "输出内容 CID 与历史记录不一致",
            blockingRefs: ["history-run:run-99 (outputCid)"],
          },
        });
        await triggerAndCommit("移除记录并删除输出");
        const cleanupFact3b = container.querySelector(
          '[data-testid="close-fact-cleanup"]',
        )!;
        expect(cleanupFact3b.textContent).toContain("守卫已拦截（modified）");
        expect(cleanupFact3b.textContent).toContain("本机记录未移除");
        expect(cleanupFact3b.textContent).toContain("改用「仅移除记录」");

        vi.mocked(client.closeCommit).mockResolvedValueOnce({
          operationId: "op-4",
          sessionId: "sess-facts",
          runId: "run-facts",
          action: "close",
          status: "uncertain",
          negotiation: null,
          outputCid: null,
          candidateOutputCid: null,
          processExited: false,
          historyState: "unknown",
          requestedAt: "2026-12-14T10:04:00.000Z",
          updatedAt: "2026-12-14T10:04:30.000Z",
          error:
            "等待协商确认或进程退出超时，未强制终止进程，请刷新核验会话状态。",
        });
        await triggerAndCommit("关闭");
        const panel4 = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(panel4.querySelector(".badge-warn")?.textContent).toContain(
          "结果未确认",
        );
        const commitsBeforeVerify = vi.mocked(client.closeCommit).mock.calls
          .length;
        const runsBeforeVerify = vi.mocked(client.runs).mock.calls.length;
        const sessionBeforeVerify = vi.mocked(client.session).mock.calls.length;
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-result-verify-btn"]',
            )!
            .click();
          await flush();
        });
        expect(vi.mocked(client.runs).mock.calls.length).toBeGreaterThan(
          runsBeforeVerify,
        );
        expect(vi.mocked(client.session).mock.calls.length).toBeGreaterThan(
          sessionBeforeVerify,
        );
        expect(vi.mocked(client.closeCommit).mock.calls.length).toBe(
          commitsBeforeVerify,
        );

        const commitsBeforeNet = vi.mocked(client.closeCommit).mock.calls
          .length;
        vi.mocked(client.closeCommit).mockRejectedValueOnce(
          new Error("Network connection lost"),
        );
        await triggerAndCommit("关闭");
        expect(vi.mocked(client.closeCommit).mock.calls.length).toBe(
          commitsBeforeNet + 1,
        );
        const panel5 = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(panel5.querySelector(".badge-warn")?.textContent).toContain(
          "结果未确认",
        );
        expect(panel5.textContent).toContain("Network connection lost");
        expect(
          panel5.querySelector('[data-testid="close-result-verify-btn"]'),
        ).toBeTruthy();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("manages default safe focus, isolates Escape on narrow detail drawer, and falls back focus after record removal (TC-12)", async () => {
      const originalMatchMedia = Object.getOwnPropertyDescriptor(
        window,
        "matchMedia",
      );
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: vi.fn(() => ({
          matches: true,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      });

      const dirtyItem = makeUs07RunEntry({
        key: "run:narrow-dirty",
        runId: "run-narrow-dirty",
        sessionId: "sess-narrow-dirty",
        appTitle: "窄屏脏态应用",
        dirty: true,
      });
      const histLongItem = makeUs07RunEntry({
        key: "run:narrow-hist",
        runId: "run-hist-long",
        sessionId: null,
        appTitle: "超长路径历史记录",
        phase: "succeeded",
        sessionStatus: "finished",
        processAlive: false,
        pid: null,
        outputCid:
          "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
        outputPath:
          "/outputs/2026/very-long-nested-folder-name/report-final-v2.md",
      });

      let currentRuns = [dirtyItem, histLongItem];
      const client = makeFakeClient();
      vi.mocked(client.runs).mockImplementation(() =>
        Promise.resolve({
          snapshotVersion: 1,
          sampledAt: new Date().toISOString(),
          scope: "all",
          items: currentRuns,
          nextCursor: null,
        }),
      );
      vi.mocked(client.session).mockImplementation((targetId) =>
        Promise.resolve({
          snapshotVersion: 2,
          sampledAt: new Date().toISOString(),
          session: {
            sessionId: targetId,
            targetKind: targetId === "run-hist-long" ? "history" : "session",
            mode: "open",
            origin: "daemon",
            status: targetId === "run-hist-long" ? "finished" : "active",
            runId: targetId,
            appCid: "bafyapp",
            bundleCid: null,
            readOnly: targetId === "run-hist-long",
            webUrl: null,
            viewUri: null,
            pid: targetId === "run-hist-long" ? null : 401,
            processAlive: targetId !== "run-hist-long",
            revision: targetId === "run-hist-long" ? null : 2,
            checkpoints: [],
            attachedViewports: [],
            metadataSource: "sdk-report",
            sdkMetadata: null,
            candidateOutputCid: null,
            outputPath:
              targetId === "run-hist-long"
                ? "/outputs/2026/very-long-nested-folder-name/report-final-v2.md"
                : null,
            controlVersion: "cv-n-1",
            isSelf: false,
            allowedCloseActions:
              targetId === "run-hist-long"
                ? [
                    {
                      action: "remove",
                      label: "仅移除记录",
                      consequence: "保留输出",
                    },
                  ]
                : [
                    {
                      action: "close",
                      label: "关闭",
                      consequence: "协商关闭",
                    },
                    {
                      action: "kill",
                      label: "强制终止",
                      consequence: "强制终止",
                    },
                  ],
            note: null,
            noteUpdatedAt: null,
            noteVersion: 0,
          },
          recentOperations: [],
        }),
      );
      vi.mocked(client.closePreview).mockImplementation(
        ({ sessionId, action }) =>
          Promise.resolve({
            ticket: `t-${action}`,
            expiresAt: "2026-12-14T10:15:00.000Z",
            controlVersion: "cv-n-1",
            target: {
              sessionId,
              runId: sessionId,
              appCid: "bafyapp",
              origin: "daemon",
              mode: "open",
              status: action === "remove" ? "finished" : "active",
              readOnly: action === "remove",
              pid: null,
              processAlive: action !== "remove",
              revision: null,
              dirty: action !== "remove",
              submitted: null,
              isSelf: false,
              outputPath:
                sessionId === "run-hist-long"
                  ? "/outputs/2026/very-long-nested-folder-name/report-final-v2.md"
                  : null,
            },
            allowedActions: [],
            warnings: [],
          }),
      );
      vi.mocked(client.closeCommit).mockImplementation(() => {
        currentRuns = [dirtyItem];
        return Promise.resolve({
          operationId: "op-rm-narrow",
          sessionId: "run-hist-long",
          runId: "run-hist-long",
          action: "remove",
          status: "completed",
          saveRequested: false,
          savedConfirmed: false,
          outputCid: null,
          candidateOutputCid: null,
          processExited: true,
          historyState: "removed",
          requestedAt: "2026-12-14T10:15:00.000Z",
          updatedAt: "2026-12-14T10:15:01.000Z",
          error: null,
          recordRemoved: true,
          outputCleanup: {
            requested: false,
            status: "not-requested",
            path: "/outputs/2026/very-long-nested-folder-name/report-final-v2.md",
            reason: null,
          },
        });
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: runsBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:narrow-dirty"]',
            )!
            .click();
          await flush();
        });
        const saveTrigger = [...container.querySelectorAll("button")].find(
          (b) => b.textContent === "关闭",
        )!;
        await act(async () => {
          saveTrigger.click();
          await flush();
        });
        const cancelBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="close-confirm-cancel"]',
        )!;
        expect(document.activeElement).toBe(cancelBtn);

        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          await new Promise((r) => setTimeout(r, 20));
          await flush();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="session-inspector"]'),
        ).toBeTruthy();
        expect(document.activeElement).toBe(saveTrigger);

        await act(async () => {
          [...container.querySelectorAll("button")]
            .find((b) => b.textContent.includes("返回列表"))!
            .click();
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:narrow-hist"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          [...container.querySelectorAll("button")]
            .find((b) => b.textContent === "仅移除记录")!
            .click();
          await flush();
        });
        expect(container.textContent).toContain(
          "/outputs/2026/very-long-nested-folder-name/report-final-v2.md",
        );
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!
            .click();
          await new Promise((r) => setTimeout(r, 20));
          await flush();
        });
        expect(document.activeElement).not.toBe(document.body);
      } finally {
        if (originalMatchMedia) {
          Object.defineProperty(window, "matchMedia", originalMatchMedia);
        } else {
          delete (window as { matchMedia?: unknown }).matchMedia;
        }
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("covers US-07 action copy helpers, error-code extraction, cleanup fact edge cases, and CONSOLE_FORBIDDEN commit dismissal", async () => {
      const actions = [
        "close",
        "cleanup",
        "kill",
        "remove",
        "remove-with-output",
      ] as const;
      for (const action of actions) {
        expect(closeActionDefaultLabel(action).length).toBeGreaterThan(0);
        expect(closeActionModalTitle(action)).toContain("确认：");
        expect(closeActionConfirmButtonLabel(action)).toContain("确认");
        expect(closeActionDefaultConsequence(action).length).toBeGreaterThan(0);
      }

      expect(outputGuardStatusLabel("safe")).toContain("通过");
      expect(outputGuardStatusLabel("protected")).toContain("保护");
      expect(outputGuardStatusLabel("modified")).toContain("变更");
      expect(outputGuardStatusLabel("missing")).toContain("不存在");

      expect(extractConsoleErrorCode({ code: "CONSOLE_FORBIDDEN" })).toBe(
        "CONSOLE_FORBIDDEN",
      );
      expect(
        extractConsoleErrorCode(new Error("CONSOLE_FORBIDDEN: self")),
      ).toBe("CONSOLE_FORBIDDEN");
      expect(extractConsoleErrorCode(new Error("other"))).toBeNull();

      expect(closeOperationStatusLabel("closing")).toEqual({
        label: "执行中",
        tone: "info",
      });
      expect(closeOperationStatusLabel("rejected")).toEqual({
        label: "应用拒绝退出",
        tone: "warning",
      });
      expect(closeOperationStatusLabel("timed_out")).toEqual({
        label: "等待退出超时",
        tone: "warning",
      });
      expect(
        closeOperationStatusLabel("failed", {
          outcome: "exited_abnormally",
          decision: "accepted",
          appReason: null,
          appCode: null,
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 1,
          signal: null,
        }),
      ).toEqual({
        label: "进程异常退出",
        tone: "danger",
      });

      const baseOp = {
        operationId: "op-x",
        sessionId: "s-x",
        runId: "r-x",
        action: "close" as const,
        status: "completed" as const,
        negotiation: {
          outcome: "exited_gracefully" as const,
          decision: "accepted" as const,
          appReason: null,
          appCode: "CLEAN_CLOSE",
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: 0,
          signal: null,
        },
        outputCid: null,
        candidateOutputCid: null,
        processExited: true,
        historyState: "committed",
        requestedAt: "2026-12-14T10:00:00.000Z",
        updatedAt: "2026-12-14T10:00:01.000Z",
        error: null,
      };
      expect(describeNegotiationFact(baseOp).label).toBe("已优雅退出");
      expect(
        describeNegotiationFact({
          ...baseOp,
          status: "uncertain",
          negotiation: null,
          processExited: false,
          error: null,
        }).tone,
      ).toBe("warning");
      expect(
        describeNegotiationFact({
          ...baseOp,
          status: "failed",
          negotiation: {
            outcome: "exited_abnormally",
            decision: "accepted",
            appReason: null,
            appCode: null,
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: 2,
            signal: "SIGABRT",
          },
          error: null,
        }).tone,
      ).toBe("danger");
      expect(
        describeNegotiationFact({
          ...baseOp,
          action: "kill",
          negotiation: null,
        }).label,
      ).toContain("强制终止");
      expect(
        describeNegotiationFact({
          ...baseOp,
          action: "cleanup",
          negotiation: null,
        }).label,
      ).toBe("无需协商");
      expect(
        describeNegotiationFact({
          ...baseOp,
          status: "closing",
          negotiation: null,
          processExited: false,
        }).label,
      ).toBe("协商进行中");
      expect(
        describeNegotiationFact({
          ...baseOp,
          status: "rejected",
          negotiation: null,
          processExited: false,
          error: null,
        }).label,
      ).toBe("应用拒绝退出");
      expect(
        describeNegotiationFact({
          ...baseOp,
          status: "timed_out",
          negotiation: null,
          processExited: false,
          error: null,
        }).label,
      ).toBe("等待退出超时（未强杀）");
      expect(
        describeProcessExitFact({
          ...baseOp,
          status: "closing",
          negotiation: null,
          processExited: false,
        }).label,
      ).toBe("等待进程退出");

      expect(
        describeProcessExitFact({
          ...baseOp,
          action: "kill",
          processExited: true,
        }).label,
      ).toBe("进程已强制终止");

      // describeCleanupFact edge cases
      expect(
        describeCleanupFact({
          ...baseOp,
          action: "remove",
          status: "uncertain",
        }).tone,
      ).toBe("warning");
      expect(
        describeCleanupFact({
          ...baseOp,
          action: "remove",
          status: "completed",
          recordRemoved: true,
        }).tone,
      ).toBe("success");
      expect(
        describeCleanupFact({
          ...baseOp,
          action: "remove",
          status: "failed",
          recordRemoved: false,
        }).tone,
      ).toBe("danger");
      expect(
        describeCleanupFact({
          ...baseOp,
          action: "remove",
          status: "failed",
          recordRemoved: false,
          outputCleanup: {
            requested: false,
            status: "not-requested",
            path: null,
            reason: null,
          },
        }).tone,
      ).toBe("warning");
      expect(
        describeCleanupFact({
          ...baseOp,
          action: "remove-with-output",
          status: "failed",
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "deleted",
            path: "/outputs/x.md",
            reason: null,
          },
        }).label,
      ).toContain("但本机记录未移除");
      expect(
        describeCleanupFact({
          ...baseOp,
          action: "remove-with-output",
          status: "failed",
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "missing",
            path: "/outputs/x.md",
            reason: null,
          },
        }).suggestRemoveOnly,
      ).toBe(true);
      expect(
        describeCleanupFact({
          ...baseOp,
          action: "remove-with-output",
          status: "failed",
          recordRemoved: false,
          outputCleanup: {
            requested: true,
            status: "failed",
            path: "/outputs/x.md",
            reason: null,
          },
        }).label,
      ).toContain("输出删除失败");

      // CONSOLE_FORBIDDEN during closeCommit closes modal and shows error
      const item = makeUs07RunEntry({
        key: "run:forb",
        runId: "run-forb",
        sessionId: "sess-forb",
      });
      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: new Date().toISOString(),
        scope: "all",
        items: [item],
        nextCursor: null,
      });
      vi.mocked(client.session).mockResolvedValue({
        snapshotVersion: 2,
        sampledAt: new Date().toISOString(),
        session: {
          sessionId: "sess-forb",
          mode: "open",
          origin: "daemon",
          status: "active",
          runId: "run-forb",
          appCid: "bafyapp",
          bundleCid: null,
          readOnly: false,
          webUrl: null,
          viewUri: null,
          pid: 500,
          processAlive: true,
          revision: 1,
          checkpoints: [],
          attachedViewports: [],
          metadataSource: "sdk-report",
          sdkMetadata: null,
          candidateOutputCid: null,
          controlVersion: "cv-f-1",
          isSelf: false,
          allowedCloseActions: [
            { action: "close", label: "正常关闭", consequence: "close" },
          ],
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
        },
        recentOperations: [],
      });
      vi.mocked(client.closePreview).mockResolvedValue({
        ticket: "t-forb",
        expiresAt: "2026-12-14T10:20:00.000Z",
        controlVersion: "cv-f-1",
        target: {
          sessionId: "sess-forb",
          runId: "run-forb",
          appCid: "bafyapp",
          origin: "daemon",
          mode: "open",
          status: "active",
          readOnly: false,
          pid: 500,
          processAlive: true,
          revision: 1,
          dirty: false,
          submitted: false,
          isSelf: false,
        },
        allowedActions: [],
        warnings: [],
      });
      vi.mocked(client.closeCommit).mockRejectedValueOnce(
        new Error("CONSOLE_FORBIDDEN: self-close blocked"),
      );

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: runsBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-session-key="run:forb"]')!
            .click();
          await flush();
        });
        await act(async () => {
          [...container.querySelectorAll("button")]
            .find((b) => b.textContent === "关闭")!
            .click();
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeNull();
        expect(container.textContent).toContain("CONSOLE_FORBIDDEN");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("restores focus only once after closing modal and never steals focus on subsequent runs polling or unfocused document", async () => {
      vi.useFakeTimers();
      let snapshotVersion = 1;
      const entry = makeUs07RunEntry({
        key: "run:poll-focus",
        runId: "run-poll-focus",
        sessionId: "sess-poll-focus",
        appTitle: "焦点轮询测试应用",
        dirty: false,
      });
      const client = makeFakeClient();
      vi.mocked(client.runs).mockImplementation(() =>
        Promise.resolve({
          snapshotVersion: snapshotVersion++,
          sampledAt: new Date().toISOString(),
          scope: "all",
          items: [entry],
          nextCursor: null,
        }),
      );
      vi.mocked(client.session).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: new Date().toISOString(),
        session: {
          sessionId: "sess-poll-focus",
          targetKind: "session",
          mode: "open",
          origin: "daemon",
          status: "active",
          runId: "run-poll-focus",
          appCid: "bafyapp",
          bundleCid: null,
          readOnly: false,
          webUrl: null,
          viewUri: null,
          pid: 510,
          processAlive: true,
          revision: 1,
          checkpoints: [],
          attachedViewports: [],
          metadataSource: "sdk-report",
          sdkMetadata: null,
          candidateOutputCid: null,
          outputPath: null,
          controlVersion: "cv-poll-1",
          isSelf: false,
          allowedCloseActions: [
            { action: "close", label: "正常关闭", consequence: "关闭会话" },
          ],
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
        },
        recentOperations: [],
      });
      vi.mocked(client.closePreview).mockResolvedValue({
        ticket: "t-poll-focus",
        expiresAt: "2026-12-14T10:15:00.000Z",
        controlVersion: "cv-poll-1",
        target: {
          sessionId: "sess-poll-focus",
          runId: "run-poll-focus",
          appCid: "bafyapp",
          origin: "daemon",
          mode: "open",
          status: "active",
          readOnly: false,
          pid: 510,
          processAlive: true,
          revision: 1,
          dirty: false,
          submitted: false,
          isSelf: false,
        },
        allowedActions: [],
        warnings: [],
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      const focusSpy = vi.spyOn(HTMLElement.prototype, "focus");
      const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true);

      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: runsBootstrap(),
              client,
              pollIntervalMs: 3_000,
            }),
          );
          await Promise.resolve();
          await Promise.resolve();
        });

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:poll-focus"]',
            )!
            .click();
          await Promise.resolve();
          await Promise.resolve();
        });

        const closeTrigger = [...container.querySelectorAll("button")].find(
          (b) => b.textContent === "关闭",
        )!;
        await act(async () => {
          closeTrigger.click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeTruthy();

        focusSpy.mockClear();
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeNull();
        expect(document.activeElement).toBe(closeTrigger);
        expect(focusSpy).toHaveBeenCalledTimes(1);

        // Simulate user moving focus elsewhere; subsequent 3s runs polls must NOT call .focus()
        closeTrigger.blur();
        focusSpy.mockClear();
        const runsCallsBeforePoll = vi.mocked(client.runs).mock.calls.length;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_100);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_100);
        });
        expect(vi.mocked(client.runs).mock.calls.length).toBeGreaterThanOrEqual(
          runsCallsBeforePoll + 2,
        );
        expect(focusSpy).not.toHaveBeenCalled();
        expect(document.activeElement).not.toBe(closeTrigger);

        // When document loses focus before modal dismiss, do not steal focus from host
        await act(async () => {
          closeTrigger.click();
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeTruthy();

        hasFocusSpy.mockReturnValue(false);
        window.dispatchEvent(new Event("blur"));
        focusSpy.mockClear();
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          await Promise.resolve();
          await Promise.resolve();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeNull();
        expect(focusSpy).not.toHaveBeenCalled();

        // Even after document regains focus and another poll runs, consumed restore must not replay
        hasFocusSpy.mockReturnValue(true);
        window.dispatchEvent(new Event("focus"));
        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_100);
        });
        expect(focusSpy).not.toHaveBeenCalled();
      } finally {
        focusSpy.mockRestore();
        hasFocusSpy.mockRestore();
        vi.useRealTimers();
        await act(async () => {
          root.unmount();
          await Promise.resolve();
        });
        container.remove();
      }
    });

    it("renders four-state SessionInspector result panel with exact badges, roles, facts, and follow-up actions (TC-26)", async () => {
      const entry = makeUs07RunEntry({
        key: "run:tc26",
        runId: "run-1",
        sessionId: "sess-tc26",
        appTitle: "协商测试应用",
      });

      const makeDetail = (
        status: string,
        actions: readonly ("close" | "kill")[],
      ) => ({
        snapshotVersion: 1,
        sampledAt: "2026-12-15T00:00:00.000Z",
        session: {
          sessionId: "sess-tc26",
          targetKind: "session" as const,
          mode: "open",
          origin: "daemon",
          status,
          runId: "run-1",
          appCid: "bafyapp",
          bundleCid: null,
          readOnly: false,
          webUrl: null,
          viewUri: null,
          pid: 601,
          processAlive: status !== "finished" && status !== "crashed",
          revision: 3,
          checkpoints: [],
          attachedViewports: [],
          metadataSource: "sdk-report",
          sdkMetadata: null,
          candidateOutputCid: null,
          controlVersion: "cv-tc26",
          isSelf: false,
          allowedCloseActions: actions.map((action) => ({
            action,
            label: action === "close" ? "关闭" : "强制终止",
            consequence: action,
          })),
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
        },
        recentOperations: [],
      });

      const onFocusLiveView = vi.fn();
      const onRequestClose = vi.fn();
      const onVerifyStatus = vi.fn();
      const onOpenLogs = vi.fn();
      const mockEmbedClient: ConsoleEmbedClientPort = {
        embedOpen: vi.fn(
          () =>
            new Promise<never>(() => {
              // keep in opening phase for inspector button assertions
            }),
        ),
        embedDetach: vi.fn(() =>
          Promise.resolve({
            embedId: "emb_tc26",
            childSessionId: "sess-tc26",
            outcome: { kind: "detached" as const },
          }),
        ),
        embedRpc: vi.fn(),
        embedEvents: vi.fn(),
      };
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      const renderOp = async (
        lastCloseOp: Parameters<typeof describeNegotiationFact>[0],
        detailStatus = "active",
        actions: readonly ("close" | "kill")[] = ["close", "kill"],
      ) => {
        await act(async () => {
          root.render(
            createElement(SessionInspector, {
              entry,
              detail: makeDetail(detailStatus, actions),
              detailLoading: false,
              detailError: null,
              busy: false,
              isNarrow: false,
              lastCloseOp,
              onRetryDetail: vi.fn(),
              onVerifyStatus,
              onOpenLogs,
              onRequestClose,
              onFocusLiveView,
              embedClient: mockEmbedClient,
              embedExpanded: false,
            }),
          );
          await flush();
        });
      };

      try {
        // State 1: exited_gracefully with appReason, outputCid, exit=0
        await renderOp(
          {
            operationId: "op-graceful",
            sessionId: "sess-tc26",
            runId: "run-1",
            action: "close",
            status: "completed",
            negotiation: {
              outcome: "exited_gracefully",
              decision: "accepted",
              appReason: "已暂存本机恢复草稿并安全退出",
              appCode: "DRAFT_SUSPENDED",
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: 0,
              signal: null,
            },
            outputCid:
              "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
            candidateOutputCid: null,
            processExited: true,
            historyState: "committed",
            requestedAt: "2026-12-15T00:00:00.000Z",
            updatedAt: "2026-12-15T00:00:01.000Z",
            error: null,
          },
          "finished",
          [],
        );
        let panel = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(panel.getAttribute("role")).toBe("status");
        expect(
          panel.querySelector('[data-testid="close-fact-save"]'),
        ).toBeNull();
        expect(
          panel.querySelector(".close-result-head .badge-ok")?.textContent,
        ).toBe("已完成");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("已优雅退出");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("已暂存本机恢复草稿并安全退出");
        expect(
          panel.querySelector('[data-testid="close-fact-output-cid"]')
            ?.textContent,
        ).toContain("bafybeigdy…y55fbzdi");
        expect(
          panel.querySelector('[data-testid="close-fact-process"]')
            ?.textContent,
        ).toContain("exit=0");
        expect(panel.querySelector(".close-result-actions")).toBeNull();

        // State 1b: exited_gracefully via legacy fallback
        await renderOp(
          {
            operationId: "op-legacy",
            sessionId: "sess-tc26",
            runId: "run-1",
            action: "close",
            status: "completed",
            negotiation: {
              outcome: "exited_gracefully",
              decision: "unhandled",
              appReason: null,
              appCode: null,
              timeoutPhase: null,
              usedLegacyFallback: true,
              exitCode: 0,
              signal: null,
            },
            outputCid: null,
            candidateOutputCid: null,
            processExited: true,
            historyState: "committed",
            requestedAt: "2026-12-15T00:00:00.000Z",
            updatedAt: "2026-12-15T00:00:01.000Z",
            error: null,
          },
          "finished",
          [],
        );
        expect(
          container.querySelector('[data-testid="close-fact-legacy-fallback"]')
            ?.textContent,
        ).toContain("兼容模式关闭");

        // State 2: rejected
        await renderOp({
          operationId: "op-rejected",
          sessionId: "sess-tc26",
          runId: "run-1",
          action: "close",
          status: "rejected",
          negotiation: {
            outcome: "rejected",
            decision: "rejected",
            appReason: "存在未保存修改且草稿暂存失败",
            appCode: "DRAFT_SAVE_FAILED",
            timeoutPhase: null,
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
          outputCid: null,
          candidateOutputCid: null,
          processExited: false,
          historyState: "unchanged",
          requestedAt: "2026-12-15T00:00:00.000Z",
          updatedAt: "2026-12-15T00:00:01.000Z",
          error: "存在未保存修改且草稿暂存失败",
        });
        panel = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(panel.getAttribute("role")).toBe("status");
        expect(
          panel.querySelector(".close-result-head .badge-warn")?.textContent,
        ).toBe("应用拒绝退出");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("存在未保存修改且草稿暂存失败");
        expect(
          panel.querySelector('[data-testid="close-fact-app-code"]')
            ?.textContent,
        ).toBe("DRAFT_SAVE_FAILED");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("会话仍在运行，未丢失数据、未强杀");
        expect(
          panel.querySelector('[data-testid="close-fact-process"]')
            ?.textContent,
        ).toContain("进程仍在运行");

        panel
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-result-return-app-btn"]',
          )!
          .click();
        expect(onFocusLiveView).toHaveBeenCalledTimes(1);
        panel
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-result-retry-close-btn"]',
          )!
          .click();
        expect(onRequestClose).toHaveBeenCalledWith(
          "sess-tc26",
          "close",
          expect.any(HTMLButtonElement),
        );
        panel
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-result-force-kill-btn"]',
          )!
          .click();
        expect(onRequestClose).toHaveBeenCalledWith(
          "sess-tc26",
          "kill",
          expect.any(HTMLButtonElement),
        );

        // State 3A: timed_out (negotiation_response, recovered active, close + kill allowed)
        onFocusLiveView.mockClear();
        onRequestClose.mockClear();
        onVerifyStatus.mockClear();
        await renderOp(
          {
            operationId: "op-timeout-resp",
            sessionId: "sess-tc26",
            runId: "run-1",
            action: "close",
            status: "timed_out",
            negotiation: {
              outcome: "timed_out",
              decision: "no_response",
              appReason: null,
              appCode: null,
              timeoutPhase: "negotiation_response",
              usedLegacyFallback: false,
              exitCode: null,
              signal: null,
            },
            outputCid: null,
            candidateOutputCid: null,
            processExited: false,
            historyState: "unknown",
            requestedAt: "2026-12-15T00:00:00.000Z",
            updatedAt: "2026-12-15T00:00:05.000Z",
            error: null,
          },
          "active",
          ["close", "kill"],
        );
        panel = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(panel.getAttribute("role")).toBe("alert");
        expect(
          panel.querySelector(".close-result-head .badge-warn")?.textContent,
        ).toBe("等待退出超时");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("未在宽限期内响应协商请求");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("未自动升级为强制终止");
        panel
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-result-verify-btn"]',
          )!
          .click();
        expect(onVerifyStatus).toHaveBeenCalledTimes(1);
        panel
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-result-return-app-btn"]',
          )!
          .click();
        expect(onFocusLiveView).toHaveBeenCalledTimes(1);
        panel
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-result-retry-close-btn"]',
          )!
          .click();
        expect(onRequestClose).toHaveBeenCalledWith(
          "sess-tc26",
          "close",
          expect.any(HTMLButtonElement),
        );
        panel
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-result-force-kill-btn"]',
          )!
          .click();
        expect(onRequestClose).toHaveBeenCalledWith(
          "sess-tc26",
          "kill",
          expect.any(HTMLButtonElement),
        );

        // State 3B: timed_out (process_exit, closing, only kill allowed)
        await renderOp(
          {
            operationId: "op-timeout-exit",
            sessionId: "sess-tc26",
            runId: "run-1",
            action: "close",
            status: "timed_out",
            negotiation: {
              outcome: "timed_out",
              decision: "accepted",
              appReason: null,
              appCode: null,
              timeoutPhase: "process_exit",
              usedLegacyFallback: false,
              exitCode: null,
              signal: null,
            },
            outputCid: null,
            candidateOutputCid: null,
            processExited: false,
            historyState: "unknown",
            requestedAt: "2026-12-15T00:00:00.000Z",
            updatedAt: "2026-12-15T00:00:08.000Z",
            error: null,
          },
          "closing",
          ["kill"],
        );
        panel = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(panel.getAttribute("role")).toBe("alert");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("已接受关闭，但进程未在宽限期内退出");
        expect(
          panel.querySelector('[data-testid="close-result-verify-btn"]'),
        ).toBeTruthy();
        expect(
          panel.querySelector('[data-testid="close-result-force-kill-btn"]'),
        ).toBeTruthy();
        expect(
          panel.querySelector('[data-testid="close-result-return-app-btn"]'),
        ).toBeNull();
        expect(
          panel.querySelector('[data-testid="close-result-retry-close-btn"]'),
        ).toBeNull();

        // State 4: exited_abnormally
        await renderOp(
          {
            operationId: "op-abnormal",
            sessionId: "sess-tc26",
            runId: "run-1",
            action: "close",
            status: "failed",
            negotiation: {
              outcome: "exited_abnormally",
              decision: "accepted",
              appReason: null,
              appCode: null,
              timeoutPhase: null,
              usedLegacyFallback: false,
              exitCode: 137,
              signal: "SIGABRT",
            },
            outputCid: null,
            candidateOutputCid: null,
            processExited: true,
            historyState: "committed",
            requestedAt: "2026-12-15T00:00:00.000Z",
            updatedAt: "2026-12-15T00:00:02.000Z",
            error: "Process terminated abnormally",
          },
          "crashed",
          [],
        );
        panel = container.querySelector(
          '[data-testid="session-close-result-panel"]',
        )!;
        expect(panel.getAttribute("role")).toBe("alert");
        expect(
          panel.querySelector(".close-result-head .badge-danger")?.textContent,
        ).toBe("进程异常退出");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("exit=137");
        expect(
          panel.querySelector('[data-testid="close-fact-negotiation"]')
            ?.textContent,
        ).toContain("signal=SIGABRT");
        expect(
          panel.querySelector('[data-testid="close-fact-process"]')
            ?.textContent,
        ).toContain("进程异常终止");
        panel
          .querySelector<HTMLButtonElement>(
            '[data-testid="close-result-logs-btn"]',
          )!
          .click();
        expect(onOpenLogs).toHaveBeenCalledWith("run-1");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("enforces narrow-viewport (<=480px) wrapping & container constraints for 1024-char appReason and long CID (TC-28)", async () => {
      const stylePath = resolve(process.cwd(), "src/web/style.css");
      const css = readFileSync(stylePath, "utf-8");
      expect(css).toContain("max-height: calc(100vh - 32px);");
      expect(css).toContain("overflow-y: auto;");
      expect(css).toContain("min-height: 32px;");
      expect(css).toMatch(/\.close-modal-actions[\s\S]*?flex-wrap:\s*wrap;/);
      expect(css).toMatch(
        /\.close-result-fact-detail[\s\S]*?overflow-wrap:\s*anywhere;[\s\S]*?word-break:\s*break-word;/,
      );

      const longReason = "A".repeat(1024);
      const longCid =
        "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
      const entry = makeUs07RunEntry({
        key: "run:tc28-narrow",
        runId: "run-narrow",
        sessionId: "sess-narrow",
        appTitle: "窄屏折行测试",
      });
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(SessionInspector, {
              entry,
              detail: null,
              detailLoading: false,
              detailError: null,
              busy: false,
              isNarrow: true,
              lastCloseOp: {
                operationId: "op-long-reason",
                sessionId: "sess-narrow",
                runId: "run-narrow",
                action: "close",
                status: "rejected",
                negotiation: {
                  outcome: "rejected",
                  decision: "rejected",
                  appReason: longReason,
                  appCode: "LONG_REASON_CODE",
                  timeoutPhase: null,
                  usedLegacyFallback: false,
                  exitCode: null,
                  signal: null,
                },
                outputCid: longCid,
                candidateOutputCid: null,
                processExited: false,
                historyState: "unchanged",
                requestedAt: "2026-12-15T00:00:00.000Z",
                updatedAt: "2026-12-15T00:00:01.000Z",
                error: longReason,
              },
              onRetryDetail: vi.fn(),
              onOpenLogs: vi.fn(),
              onRequestClose: vi.fn(),
              onFocusLiveView: vi.fn(),
            }),
          );
          await flush();
        });
        const negRow = container.querySelector(
          '[data-testid="close-fact-negotiation"]',
        )!;
        expect(negRow.textContent).toContain(longReason);
        expect(negRow.querySelector(".close-result-fact-detail")).toBeTruthy();
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("omits 回到应用 button for non-embeddable sessions on rejected/timed_out close while keeping 重试关闭 and 强制终止, and renders it when embeddable", async () => {
      const entry = makeUs07RunEntry({
        key: "run:non-embed",
        runId: "run-non-embed",
        sessionId: "sess-non-embed",
        appTitle: "非嵌入 exec 会话",
      });
      const detail = {
        snapshotVersion: 1,
        sampledAt: "2026-12-15T00:00:00.000Z",
        session: {
          sessionId: "sess-non-embed",
          targetKind: "session" as const,
          mode: "exec",
          origin: "daemon",
          status: "active",
          runId: "run-non-embed",
          appCid: "bafyapp",
          bundleCid: null,
          readOnly: false,
          webUrl: null,
          viewUri: null,
          pid: 702,
          processAlive: true,
          revision: 1,
          checkpoints: [],
          attachedViewports: [],
          metadataSource: "sdk-report",
          sdkMetadata: null,
          candidateOutputCid: null,
          controlVersion: "cv-non-embed",
          isSelf: false,
          allowedCloseActions: [
            { action: "close" as const, label: "关闭", consequence: "close" },
            { action: "kill" as const, label: "强制终止", consequence: "kill" },
          ],
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
        },
        recentOperations: [],
      };
      const rejectedOp: Parameters<typeof describeNegotiationFact>[0] = {
        operationId: "op-non-embed-rej",
        sessionId: "sess-non-embed",
        runId: "run-non-embed",
        action: "close",
        status: "rejected",
        negotiation: {
          outcome: "rejected",
          decision: "rejected",
          appReason: "后台任务正在执行",
          appCode: "TASK_BUSY",
          timeoutPhase: null,
          usedLegacyFallback: false,
          exitCode: null,
          signal: null,
        },
        outputCid: null,
        candidateOutputCid: null,
        processExited: false,
        historyState: "unchanged",
        requestedAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:01.000Z",
        error: "后台任务正在执行",
      };
      const timedOutOp: Parameters<typeof describeNegotiationFact>[0] = {
        operationId: "op-non-embed-timeout",
        sessionId: "sess-non-embed",
        runId: "run-non-embed",
        action: "close",
        status: "timed_out",
        negotiation: {
          outcome: "timed_out",
          decision: "no_response",
          appReason: null,
          appCode: null,
          timeoutPhase: "negotiation_response",
          usedLegacyFallback: false,
          exitCode: null,
          signal: null,
        },
        outputCid: null,
        candidateOutputCid: null,
        processExited: false,
        historyState: "unknown",
        requestedAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:05.000Z",
        error: null,
      };
      const mockEmbedClient: ConsoleEmbedClientPort = {
        embedOpen: vi.fn(
          () =>
            new Promise<never>(() => {
              // stay in opening phase
            }),
        ),
        embedDetach: vi.fn(() =>
          Promise.resolve({
            embedId: "emb_1",
            childSessionId: "sess-non-embed",
            outcome: { kind: "detached" as const },
          }),
        ),
        embedRpc: vi.fn(),
        embedEvents: vi.fn(),
      };

      const onFocusLiveView = vi.fn();
      const onToggleEmbedExpanded = vi.fn();
      const onRequestClose = vi.fn();
      const onVerifyStatus = vi.fn();
      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        // 1. Non-embeddable (no embedClient) + rejected even when onFocusLiveView is passed
        await act(async () => {
          root.render(
            createElement(SessionInspector, {
              entry,
              detail,
              detailLoading: false,
              detailError: null,
              busy: false,
              isNarrow: false,
              lastCloseOp: rejectedOp,
              onRetryDetail: vi.fn(),
              onVerifyStatus,
              onOpenLogs: vi.fn(),
              onRequestClose,
              onFocusLiveView,
              embedClient: null,
            }),
          );
          await flush();
        });
        expect(
          container.querySelector(
            '[data-testid="close-result-return-app-btn"]',
          ),
        ).toBeNull();
        expect(
          container.querySelector(
            '[data-testid="close-result-retry-close-btn"]',
          ),
        ).toBeTruthy();
        expect(
          container.querySelector(
            '[data-testid="close-result-force-kill-btn"]',
          ),
        ).toBeTruthy();

        // 2. Non-embeddable (no embedClient) + recoverable timed_out
        await act(async () => {
          root.render(
            createElement(SessionInspector, {
              entry,
              detail,
              detailLoading: false,
              detailError: null,
              busy: false,
              isNarrow: false,
              lastCloseOp: timedOutOp,
              onRetryDetail: vi.fn(),
              onVerifyStatus,
              onOpenLogs: vi.fn(),
              onRequestClose,
              onFocusLiveView,
              embedClient: null,
            }),
          );
          await flush();
        });
        expect(
          container.querySelector(
            '[data-testid="close-result-return-app-btn"]',
          ),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="close-result-verify-btn"]'),
        ).toBeTruthy();
        expect(
          container.querySelector(
            '[data-testid="close-result-retry-close-btn"]',
          ),
        ).toBeTruthy();
        expect(
          container.querySelector(
            '[data-testid="close-result-force-kill-btn"]',
          ),
        ).toBeTruthy();

        // 3. embedClient present but detail null (canEmbedSession false) + rejected -> still no 回到应用
        await act(async () => {
          root.render(
            createElement(SessionInspector, {
              entry,
              detail: null,
              detailLoading: false,
              detailError: null,
              busy: false,
              isNarrow: false,
              lastCloseOp: rejectedOp,
              onRetryDetail: vi.fn(),
              onOpenLogs: vi.fn(),
              onRequestClose,
              onFocusLiveView,
              embedClient: mockEmbedClient,
            }),
          );
          await flush();
        });
        expect(
          container.querySelector(
            '[data-testid="close-result-return-app-btn"]',
          ),
        ).toBeNull();
        expect(
          container.querySelector(
            '[data-testid="close-result-retry-close-btn"]',
          ),
        ).toBeTruthy();
        expect(
          container.querySelector(
            '[data-testid="close-result-force-kill-btn"]',
          ),
        ).toBeTruthy();

        // 4. Embeddable session WITH embedClient renders 回到应用; without onFocusLiveView expands collapsed embed
        await act(async () => {
          root.render(
            createElement(SessionInspector, {
              entry,
              detail,
              detailLoading: false,
              detailError: null,
              busy: false,
              isNarrow: false,
              lastCloseOp: rejectedOp,
              onRetryDetail: vi.fn(),
              onOpenLogs: vi.fn(),
              onRequestClose,
              embedClient: mockEmbedClient,
              embedExpanded: false,
              onToggleEmbedExpanded,
            }),
          );
          await flush();
        });
        const returnBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="close-result-return-app-btn"]',
        );
        expect(returnBtn).toBeTruthy();
        expect(returnBtn?.textContent).toBe("回到应用");
        await act(async () => {
          returnBtn!.click();
          await flush();
        });
        expect(onToggleEmbedExpanded).toHaveBeenCalledTimes(1);

        // 5. When embedExpanded is true and live view section is mounted, 回到应用 scrolls it into view
        await act(async () => {
          root.render(
            createElement(SessionInspector, {
              entry,
              detail,
              detailLoading: false,
              detailError: null,
              busy: false,
              isNarrow: false,
              lastCloseOp: rejectedOp,
              onRetryDetail: vi.fn(),
              onOpenLogs: vi.fn(),
              onRequestClose,
              onFocusLiveView,
              embedClient: mockEmbedClient,
              embedExpanded: true,
            }),
          );
          await flush();
        });
        const embedSection = container.querySelector<HTMLDivElement>(
          ".session-embed-section",
        )!;
        const scrollIntoView = vi.fn();
        embedSection.scrollIntoView = scrollIntoView;
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-result-return-app-btn"]',
            )!
            .click();
          await flush();
        });
        expect(onFocusLiveView).toHaveBeenCalledTimes(1);
        expect(scrollIntoView).toHaveBeenCalledWith({
          behavior: "smooth",
          block: "nearest",
        });
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("handles ConsoleApp profile fallback, Ctrl+K Spotlight, runs pagination/errors, log paging, close status polling, commit error codes, and connections refresh", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      const entry1 = makeUs07RunEntry({
        key: "run:flow-1",
        runId: "run-flow-1",
        sessionId: "sess-flow-1",
        appTitle: "主流程会话",
        dirty: false,
      });
      const entry2 = makeUs07RunEntry({
        key: "run:flow-2",
        runId: "run-flow-2",
        sessionId: "sess-flow-2",
        appTitle: "第二页会话",
        phase: "finished",
        sessionStatus: "finished",
        processAlive: false,
        endedAt: "2026-12-15T00:05:00.000Z",
      });
      const entryOrphan = makeUs07RunEntry({
        key: "run:orphan",
        runId: null,
        sessionId: null,
        appTitle: "无 ID 记录",
        phase: "finished",
        sessionStatus: null,
        processAlive: false,
      });

      const client = makeFakeClient();
      vi.mocked(client.profile).mockRejectedValueOnce("profile unavailable");
      vi.mocked(client.runs)
        .mockRejectedValueOnce("runs network down")
        .mockResolvedValueOnce({
          snapshotVersion: 2,
          sampledAt: "2026-12-15T00:01:00.000Z",
          scope: "all",
          items: [entry1, entryOrphan],
          nextCursor: "cursor-page-2",
          historyLimited: true,
        })
        .mockResolvedValueOnce({
          snapshotVersion: 3,
          sampledAt: "2026-12-15T00:02:00.000Z",
          scope: "all",
          items: [entry1, entry2],
          nextCursor: "cursor-page-3",
          historyLimited: true,
        })
        .mockRejectedValueOnce(new Error("load more failed"))
        .mockResolvedValue({
          snapshotVersion: 4,
          sampledAt: "2026-12-15T00:03:00.000Z",
          scope: "all",
          items: [entry1, entry2, entryOrphan],
          nextCursor: null,
        });

      const sessionDetail = {
        snapshotVersion: 1,
        sampledAt: "2026-12-15T00:01:00.000Z",
        session: {
          sessionId: "sess-flow-1",
          targetKind: "session" as const,
          mode: "open",
          origin: "daemon",
          status: "active",
          runId: "run-flow-1",
          appCid: "bafyapp",
          bundleCid: null,
          readOnly: false,
          webUrl: null,
          viewUri: null,
          pid: 801,
          processAlive: true,
          revision: 2,
          checkpoints: [],
          attachedViewports: [],
          metadataSource: "sdk-report",
          sdkMetadata: null,
          candidateOutputCid: null,
          outputPath: null,
          controlVersion: "cv-flow-1",
          isSelf: false,
          allowedCloseActions: [
            {
              action: "close" as const,
              label: "正常关闭",
              consequence: "关闭",
            },
            { action: "kill" as const, label: "强制终止", consequence: "强杀" },
          ],
          note: null,
          noteUpdatedAt: null,
          noteVersion: 0,
        },
        recentOperations: [],
      };
      vi.mocked(client.session)
        .mockRejectedValueOnce(new Error("detail fetch timeout"))
        .mockResolvedValue(sessionDetail);

      vi.mocked(client.log)
        .mockResolvedValueOnce({
          snapshotVersion: 1,
          sampledAt: "2026-12-15T00:01:00.000Z",
          runId: "run-flow-1",
          stream: "stdout",
          page: {
            state: "ok",
            text: "",
            offsetBytes: 0,
            nextOffsetBytes: 128,
            totalBytes: 256,
            truncated: false,
            error: null,
          },
        })
        .mockResolvedValueOnce({
          snapshotVersion: 2,
          sampledAt: "2026-12-15T00:01:02.000Z",
          runId: "run-flow-1",
          stream: "stdout",
          page: {
            state: "error",
            text: "",
            offsetBytes: 128,
            nextOffsetBytes: null,
            totalBytes: 256,
            truncated: false,
            error: "rotated",
          },
        })
        .mockRejectedValueOnce(new Error("stderr failed"));

      const makePreview = (action: "close" | "kill", ticket: string) => ({
        ticket,
        expiresAt: "2026-12-15T00:15:00.000Z",
        controlVersion: "cv-flow-1",
        target: {
          sessionId: "sess-flow-1",
          runId: "run-flow-1",
          appCid: "bafyapp",
          origin: "daemon",
          mode: "open",
          status: "active",
          readOnly: false,
          pid: 801,
          processAlive: true,
          revision: 2,
          dirty: false,
          submitted: false,
          isSelf: false,
        },
        allowedActions: [
          { action: "close" as const, label: "正常关闭", consequence: "关闭" },
          { action: "kill" as const, label: "强制终止", consequence: "强杀" },
        ],
        warnings: [],
      });

      vi.mocked(client.closePreview)
        .mockResolvedValueOnce(makePreview("close", "t-close-1"))
        .mockResolvedValueOnce(makePreview("close", "t-close-2"))
        .mockResolvedValueOnce(makePreview("close", "t-close-3"))
        .mockResolvedValueOnce(makePreview("kill", "t-kill-4"));

      const staleErr = Object.assign(new Error("stale target"), {
        code: "CONSOLE_STALE_TARGET",
      });
      const forbiddenErr = Object.assign(new Error("forbidden"), {
        code: "CONSOLE_FORBIDDEN",
      });

      vi.mocked(client.closeCommit)
        .mockRejectedValueOnce(staleErr)
        .mockRejectedValueOnce(forbiddenErr)
        .mockResolvedValueOnce({
          operationId: "op-poll-1",
          sessionId: "sess-flow-1",
          runId: "run-flow-1",
          action: "kill",
          status: "closing",
          negotiation: null,
          outputCid: null,
          candidateOutputCid: null,
          processExited: false,
          historyState: "unknown",
          requestedAt: "2026-12-15T00:02:00.000Z",
          updatedAt: "2026-12-15T00:02:00.000Z",
          error: null,
        });

      vi.mocked(client.closeStatus).mockResolvedValueOnce({
        operation: {
          operationId: "op-poll-1",
          sessionId: "sess-flow-1",
          runId: "run-flow-1",
          action: "kill",
          status: "timed_out",
          negotiation: {
            outcome: "timed_out",
            decision: "no_response",
            appReason: "忙于保存",
            appCode: "SAVE_BUSY",
            timeoutPhase: "negotiation_response",
            usedLegacyFallback: false,
            exitCode: null,
            signal: null,
          },
          outputCid:
            "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
          candidateOutputCid: null,
          processExited: false,
          historyState: "unknown",
          requestedAt: "2026-12-15T00:02:00.000Z",
          updatedAt: "2026-12-15T00:02:05.000Z",
          error: "grace elapsed",
        },
      });

      vi.mocked(client.refresh)
        .mockResolvedValueOnce({
          sampledAt: "2026-12-15T00:04:00.000Z",
          refreshed: 1,
          failed: 0,
          connections: [],
        })
        .mockRejectedValueOnce(new Error("refresh exploded"));

      const initialWithoutProfile: InitialConsoleBootstrap = {
        ...runsBootstrap(),
      };
      delete (initialWithoutProfile as { profile?: unknown }).profile;

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: initialWithoutProfile,
              client,
            }),
          );
          await flush();
        });
        expect(client.profile).toHaveBeenCalledTimes(1);
        expect(container.textContent).toContain("runs network down");

        // Ctrl+K opens and closes Spotlight
        await act(async () => {
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "k", ctrlKey: true }),
          );
          await flush();
        });
        expect(
          document.body.querySelector('[data-testid="spotlight-modal"]'),
        ).toBeTruthy();
        await act(async () => {
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "k", ctrlKey: true }),
          );
          await flush();
        });
        expect(
          document.body.querySelector('[data-testid="spotlight-modal"]'),
        ).toBeNull();

        // Retry failed runs load
        const retryRunsBtn = [...container.querySelectorAll("button")].find(
          (b) => b.textContent.includes("重试"),
        )!;
        await act(async () => {
          retryRunsBtn.click();
          await flush();
        });
        expect(
          container.querySelector('[data-session-key="run:flow-1"]'),
        ).toBeTruthy();

        // Load more runs (merges + deduplicates), then trigger load-more error
        const loadMoreBtn = [...container.querySelectorAll("button")].find(
          (b) => b.textContent.includes("加载更多历史"),
        )!;
        await act(async () => {
          loadMoreBtn.click();
          await flush();
        });
        expect(
          container.querySelector('[data-session-key="run:flow-2"]'),
        ).toBeTruthy();
        const loadMoreBtn2 = [...container.querySelectorAll("button")].find(
          (b) => b.textContent.includes("加载更多历史"),
        )!;
        await act(async () => {
          loadMoreBtn2.click();
          await flush();
        });
        expect(container.textContent).toContain("load more failed");

        // Select orphan entry (null sessionId and runId)
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:orphan"]',
            )!
            .click();
          await flush();
        });

        // Select flow-1: first session() fails -> click retry detail button
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:flow-1"]',
            )!
            .click();
          await flush();
        });
        expect(container.textContent).toContain("detail fetch timeout");
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[aria-label="重试加载详情"]')!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-close-trigger"]'),
        ).toBeTruthy();

        // Logs drawer: open -> empty text -> Next page (unavailable + error) -> stderr rejects -> close logs
        const logsBtn = [...container.querySelectorAll("button")].find((b) =>
          b.textContent.includes("Logs"),
        )!;
        await act(async () => {
          logsBtn.click();
          await flush();
        });
        expect(container.querySelector(".log-box")?.textContent).toBe(
          "(empty)",
        );
        const nextLogBtn = [...container.querySelectorAll("button")].find((b) =>
          b.textContent.includes("Next page"),
        )!;
        await act(async () => {
          nextLogBtn.click();
          await flush();
        });
        expect(container.querySelector(".log-box")?.textContent).toContain(
          "rotated",
        );
        const stderrBtn = [...container.querySelectorAll("button")].find(
          (b) => b.textContent.trim() === "stderr",
        )!;
        await act(async () => {
          stderrBtn.click();
          await flush();
        });
        expect(container.textContent).toContain("stderr failed");
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[aria-label="Close logs"]')!
            .click();
          await flush();
        });
        expect(container.querySelector(".log-box")).toBeNull();

        // Close commit: CONSOLE_STALE_TARGET keeps dialog open with error
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-close-trigger"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeTruthy();
        expect(container.textContent).toContain("stale target");

        // Close dialog then re-open -> CONSOLE_FORBIDDEN closes dialog
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-close-trigger"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="close-confirm-dialog"]'),
        ).toBeNull();
        expect(container.textContent).toContain("forbidden");

        // Re-open close modal, switch action to "kill" inside modal, poll closeStatus -> timed_out banner + verify + dismiss
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-close-trigger"]',
            )!
            .click();
          await flush();
        });
        const killRadio = container.querySelector<HTMLInputElement>(
          'input[type="radio"][value="kill"]',
        );
        if (killRadio) {
          await act(async () => {
            killRadio.click();
            await flush();
          });
        }
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="close-confirm-submit"]',
            )!
            .click();
          await flush();
        });
        expect(client.closeStatus).toHaveBeenCalledWith("op-poll-1");
        const opBanner = container.querySelector(".operation-banner")!;
        expect(opBanner.textContent).toContain(
          "timeoutPhase=negotiation_response",
        );
        expect(opBanner.textContent).toContain("appCode=SAVE_BUSY");
        expect(opBanner.textContent).toContain("appReason=忙于保存");
        expect(opBanner.textContent).toContain("error=grace elapsed");

        // Click verify status button in SessionInspector
        const verifyBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="close-result-verify-btn"]',
        )!;
        const sessionCallsBeforeVerify = vi.mocked(client.session).mock.calls
          .length;
        await act(async () => {
          verifyBtn.click();
          await flush();
        });
        expect(vi.mocked(client.session).mock.calls.length).toBeGreaterThan(
          sessionCallsBeforeVerify,
        );

        // Dismiss operation banner
        await act(async () => {
          opBanner
            .querySelector<HTMLButtonElement>('[aria-label="Dismiss"]')!
            .click();
          await flush();
        });
        expect(container.querySelector(".operation-banner")).toBeNull();

        // Switch to System Settings -> Connections and trigger manual refresh (success + error)
        await openSystemSettingsViaMenu(container, "connections");
        const refreshBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="connections-probe-all"]',
        )!;
        await act(async () => {
          refreshBtn.click();
          await flush();
        });
        expect(client.refresh).toHaveBeenCalledTimes(1);
        await act(async () => {
          refreshBtn.click();
          await flush();
        });
        expect(container.textContent).toContain("refresh exploded");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
        vi.unstubAllGlobals();
      }
    });
  },
);

describe(
  "UX-01 TopBar navigation, unshelled SessionsView, and System Settings UI (TC-01 ~ TC-13)",
  { tags: ["mock"] },
  () => {
    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    const makeActiveRun = (id: string): RunEntry => ({
      key: `run:${id}`,
      runId: id,
      sessionId: `s-${id}`,
      origin: "daemon",
      appCid: "bafyapp",
      appTitle: `App ${id}`,
      contentTitle: null,
      inputCid: null,
      outputCid: null,
      candidateOutputCid: null,
      phase: "running",
      sessionStatus: "active",
      readOnly: false,
      startedAt: "2026-12-14T02:00:00.000Z",
      endedAt: null,
      revision: 1,
      dirty: false,
      submitted: false,
      changedFromInput: false,
      checkpointsCount: 0,
      metadataSource: "sdk-report",
      metadataObservedAt: "2026-12-14T02:00:00.000Z",
      webUrl: null,
      viewUri: null,
      pid: 100,
      processAlive: true,
      historyEnabled: true,
      logState: "ok",
      retentionState: "protected",
      error: null,
      note: null,
      noteUpdatedAt: null,
      noteVersion: 0,
    });

    it("supports TopBar segmented switching, keyboard ArrowLeft/ArrowRight, brand return, and active sessions badge (TC-01, TC-02, TC-05)", async () => {
      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValueOnce({
        snapshotVersion: 2,
        sampledAt: "2026-12-14T02:00:00.000Z",
        scope: "all",
        items: [],
        nextCursor: null,
      });

      const zeroOverview = sampleBootstrap().overview!;
      const initial: InitialConsoleBootstrap = {
        ...sampleBootstrap(),
        config: {
          schemaVersion: 1,
          title: "IPAB System Console",
          defaultTab: "files",
        },
        overview: {
          ...zeroOverview,
          runs: {
            ...zeroOverview.runs,
            value: {
              ...zeroOverview.runs.value!,
              activeCount: 0,
            },
          },
        },
      };

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial,
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // activeSessionsCount === 0 -> no badge rendered
        expect(
          container.querySelector('[data-testid="workspace-runs-badge"]'),
        ).toBeNull();

        const filesTab = container.querySelector<HTMLButtonElement>(
          '[data-testid="workspace-tab-files"]',
        )!;
        const runsTab = container.querySelector<HTMLButtonElement>(
          '[data-testid="workspace-tab-runs"]',
        )!;

        // Non-arrow key is ignored
        await act(async () => {
          filesTab.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
          );
          await flush();
        });
        expect(filesTab.getAttribute("aria-selected")).toBe("true");

        // ArrowRight switches from 文件 -> 会话 and focuses runsTab; unshelled SessionsView renders without global-system-view
        await act(async () => {
          filesTab.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
          );
          await flush();
        });
        expect(runsTab.getAttribute("aria-selected")).toBe("true");
        expect(document.activeElement).toBe(runsTab);
        expect(
          container.querySelector('[data-testid="sessions-view"]'),
        ).toBeTruthy();
        expect(
          container.querySelector('[data-testid="global-system-view"]'),
        ).toBeNull();
        expect(
          container.querySelector('[data-testid="workspace-runs-badge"]'),
        ).toBeNull();

        // Refresh button loads 2 active runs -> badge appears with "2"
        vi.mocked(client.runs).mockResolvedValueOnce({
          snapshotVersion: 3,
          sampledAt: "2026-12-14T02:01:00.000Z",
          scope: "all",
          items: [makeActiveRun("a1"), makeActiveRun("a2")],
          nextCursor: null,
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="sessions-refresh-btn"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="workspace-runs-badge"]')
            ?.textContent,
        ).toBe("2");

        // ArrowLeft switches back to 文件 and focuses filesTab
        await act(async () => {
          runsTab.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
          );
          await flush();
        });
        expect(filesTab.getAttribute("aria-selected")).toBe("true");
        expect(document.activeElement).toBe(filesTab);

        // Clicking workspace-tab-files directly also keeps files active
        await selectWorkspaceTab(container, "runs");
        await selectWorkspaceTab(container, "files");
        expect(filesTab.getAttribute("aria-selected")).toBe("true");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }

      // Overview fallback when runs not yet loaded: activeCount: 3 renders badge "3"
      const container2 = document.createElement("div");
      document.body.appendChild(container2);
      const root2 = createRoot(container2);
      try {
        await act(async () => {
          root2.render(
            createElement(ConsoleApp, {
              initial: {
                ...initial,
                overview: {
                  ...zeroOverview,
                  runs: {
                    ...zeroOverview.runs,
                    value: {
                      ...zeroOverview.runs.value!,
                      activeCount: 3,
                    },
                  },
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });
        expect(
          container2.querySelector('[data-testid="workspace-runs-badge"]')
            ?.textContent,
        ).toBe("3");
      } finally {
        await act(async () => {
          root2.unmount();
          await flush();
        });
        container2.remove();
      }
    });

    it("preserves lastWorkspace on ← 返回工作区, remembers lastSystemSection, supports keyboard nav, and renders sidebar overview badges (TC-04, TC-07, TC-08)", async () => {
      const client = makeFakeClient();
      const baseOv = sampleBootstrap().overview!;
      const initial: InitialConsoleBootstrap = {
        ...sampleBootstrap(),
        config: {
          schemaVersion: 1,
          title: "IPAB System Console",
          defaultTab: "runs",
        },
        overview: {
          ...baseOv,
          connections: {
            ...baseOv.connections,
            value: { total: 4, stale: 1, unhealthy: 1 },
          },
          diagnostics: {
            ...baseOv.diagnostics,
            value: {
              totalRetained: 3,
              recentConflicts: 2,
              coverageStart: "2026-12-14T00:00:00.000Z",
            },
          },
        },
      };

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial,
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Enter System Settings from 会话 -> ← 返回工作区 returns to 会话
        await openSystemSettingsViaMenu(container, "storage");
        const backBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="system-settings-back"]',
        )!;
        expect(backBtn.getAttribute("aria-label")).toBe("返回会话工作区");
        expect(
          container.querySelector('[data-testid="system-nav-diagnostics"]')
            ?.textContent,
        ).toContain("2");

        // Keyboard navigation in System Settings sidebar: ArrowDown, ArrowUp, ArrowRight, ArrowLeft, ignored key
        const storageNav = container.querySelector<HTMLButtonElement>(
          '[data-testid="system-nav-storage"]',
        )!;
        await act(async () => {
          storageNav.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
          );
          await flush();
        });
        expect(storageNav.getAttribute("aria-selected")).toBe("true");

        await act(async () => {
          storageNav.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
          );
          await flush();
        });
        const diagNav = container.querySelector<HTMLButtonElement>(
          '[data-testid="system-nav-diagnostics"]',
        )!;
        expect(diagNav.getAttribute("aria-selected")).toBe("true");
        expect(document.activeElement).toBe(diagNav);

        await act(async () => {
          diagNav.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
          );
          await flush();
        });
        const profileNav = container.querySelector<HTMLButtonElement>(
          '[data-testid="system-nav-profile"]',
        )!;
        expect(profileNav.getAttribute("aria-selected")).toBe("true");

        await act(async () => {
          profileNav.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
          );
          await flush();
        });
        expect(diagNav.getAttribute("aria-selected")).toBe("true");

        await act(async () => {
          diagNav.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }),
          );
          await flush();
        });
        expect(storageNav.getAttribute("aria-selected")).toBe("true");

        // Click ← 返回工作区 -> returns to 会话
        await act(async () => {
          backBtn.click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="sessions-view"]'),
        ).toBeTruthy();

        // Reopen System Settings via menu-open-system-settings (no explicit section) -> restores lastSystemSection ("storage")
        await openSystemSettingsViaMenu(container);
        expect(
          container
            .querySelector('[data-testid="system-nav-storage"]')
            ?.getAttribute("aria-selected"),
        ).toBe("true");

        // Switch to 文件 via brand click, enter System Settings via menu-open-profile, and return to 文件
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>('[data-testid="topbar-brand"]')!
            .click();
          await flush();
        });
        await openSystemSettingsViaMenu(container, "profile");
        expect(
          container.querySelector('[data-testid="profile-section"]'),
        ).toBeTruthy();
        expect(
          container
            .querySelector('[data-testid="system-settings-back"]')
            ?.getAttribute("aria-label"),
        ).toBe("返回文件工作区");
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="system-settings-back"]',
            )!
            .click();
          await flush();
        });
        expect(
          container
            .querySelector('[data-testid="workspace-tab-files"]')
            ?.getAttribute("aria-selected"),
        ).toBe("true");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("covers ConnectionsSection multi-type list, single-connection probe, error handling, and technical details (TC-09)", async () => {
      const client = makeFakeClient();
      const pendingConn = new Promise<never>(() => {});
      vi.mocked(client.connections).mockReturnValueOnce(pendingConn);

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        // Loading state when connections is null
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "connections",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });
        expect(container.textContent).toContain("正在加载空间与连接…");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
      }

      // Rich multi-type connections + single-connection probe + error
      const hubOkKey = "hub:https://ok.example:o1:s1";
      const hubUnobsKey = "hub:https://unobs.example:o2:s2";
      const hubOfflineKey = "hub:https://off.example:o3:s3";
      const hubDeniedKey = "hub:https://denied.example:o4:s4";
      const legacyKey = "legacy:https://leg.example";
      vi.mocked(client.connections).mockResolvedValue({
        snapshotVersion: 2,
        sampledAt: "2026-12-14T03:00:00.000Z",
        observedAt: "2026-12-14T03:00:00.000Z",
        items: [
          {
            identityKey: "local:builtin",
            transport: "local",
            alias: "local",
            url: null,
            owner: null,
            swarmId: "local",
            reachability: "ok",
            trust: "ok",
            read: "ok",
            write: "ok",
            lastSeq: 1,
            lastHeadCid: "bafylocal",
            observedAt: "2026-12-14T03:00:00.000Z",
            lastSuccessAt: "2026-12-14T03:00:00.000Z",
            lastFailureAt: null,
            stale: false,
            errorCode: null,
            errorMessage: null,
          },
          {
            identityKey: hubOkKey,
            transport: "hub",
            alias: "prod-hub",
            url: "https://ok.example",
            owner: "ed25519:o1",
            swarmId: "s1",
            reachability: "ok",
            trust: "ok",
            read: "ok",
            write: "ok",
            lastSeq: 42,
            lastHeadCid: "bafyhead42",
            observedAt: "2026-12-14T03:00:00.000Z",
            lastSuccessAt: "2026-12-14T03:00:00.000Z",
            lastFailureAt: null,
            stale: true,
            errorCode: null,
            errorMessage: null,
          },
          {
            identityKey: hubUnobsKey,
            transport: "hub",
            alias: null,
            url: "https://unobs.example",
            owner: "ed25519:o2",
            swarmId: "s2",
            reachability: "unobserved",
            trust: "unobserved",
            read: "unobserved",
            write: "unobserved",
            lastSeq: null,
            lastHeadCid: null,
            observedAt: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            stale: false,
            errorCode: null,
            errorMessage: null,
          },
          {
            identityKey: hubOfflineKey,
            transport: "hub",
            alias: "offline-hub",
            url: "https://off.example",
            owner: "ed25519:o3",
            swarmId: "s3",
            reachability: "offline",
            trust: "unobserved",
            read: "unobserved",
            write: "unobserved",
            lastSeq: null,
            lastHeadCid: null,
            observedAt: "2026-12-14T02:50:00.000Z",
            lastSuccessAt: null,
            lastFailureAt: "2026-12-14T02:50:00.000Z",
            stale: true,
            errorCode: "ECONNREFUSED",
            errorMessage: "dial refused",
          },
          {
            identityKey: hubDeniedKey,
            transport: "hub",
            alias: "denied-hub",
            url: "https://denied.example",
            owner: "ed25519:o4",
            swarmId: "s4",
            reachability: "ok",
            trust: "ok",
            read: "denied",
            write: "denied",
            lastSeq: null,
            lastHeadCid: null,
            observedAt: "2026-12-14T02:55:00.000Z",
            lastSuccessAt: null,
            lastFailureAt: "2026-12-14T02:55:00.000Z",
            stale: false,
            errorCode: null,
            errorMessage: "forbidden",
          },
          {
            identityKey: legacyKey,
            transport: "legacy",
            alias: "old-space",
            url: "https://leg.example",
            owner: null,
            swarmId: null,
            reachability: "unsupported",
            trust: "unsupported",
            read: "unsupported",
            write: "unsupported",
            lastSeq: null,
            lastHeadCid: null,
            observedAt: null,
            lastSuccessAt: null,
            lastFailureAt: null,
            stale: false,
            errorCode: null,
            errorMessage: null,
          },
        ],
        nextCursor: null,
      });

      const root2 = createRoot(container);
      try {
        await act(async () => {
          root2.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "connections",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // local has 当前浏览 badge; unnamed hub renders (未命名)
        expect(container.textContent).toContain("当前浏览");
        expect(container.textContent).toContain("(未命名)");
        expect(container.textContent).toContain("Legacy");

        // Select offline-hub -> shows 离线, ECONNREFUSED, dial refused, 重试 button
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              `[data-connection-key="${hubOfflineKey}"]`,
            )!
            .click();
          await flush();
        });
        expect(container.textContent).toContain("ECONNREFUSED");
        expect(container.textContent).toContain("dial refused");
        expect(container.textContent).toContain("缓存可能过期");

        // Single-connection probe succeeds and updates item + appends newly discovered connection
        const newKey = "hub:https://new.example:o5:s5";
        vi.mocked(client.refresh).mockResolvedValueOnce({
          sampledAt: "2026-12-14T03:05:00.000Z",
          refreshed: 1,
          failed: 0,
          connections: [
            {
              identityKey: hubOfflineKey,
              transport: "hub",
              alias: "offline-hub",
              url: "https://off.example",
              owner: "ed25519:o3",
              swarmId: "s3",
              reachability: "ok",
              trust: "ok",
              read: "ok",
              write: "ok",
              lastSeq: 12,
              lastHeadCid: "bafyrecovered",
              observedAt: "2026-12-14T03:05:00.000Z",
              lastSuccessAt: "2026-12-14T03:05:00.000Z",
              lastFailureAt: null,
              stale: false,
              errorCode: null,
              errorMessage: null,
            },
            {
              identityKey: newKey,
              transport: "hub",
              alias: "new-hub",
              url: "https://new.example",
              owner: "ed25519:o5",
              swarmId: "s5",
              reachability: "ok",
              trust: "ok",
              read: "ok",
              write: "ok",
              lastSeq: 1,
              lastHeadCid: "bafynew",
              observedAt: "2026-12-14T03:05:00.000Z",
              lastSuccessAt: "2026-12-14T03:05:00.000Z",
              lastFailureAt: null,
              stale: false,
              errorCode: null,
              errorMessage: null,
            },
          ],
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="connection-probe-one"]',
            )!
            .click();
          await flush();
        });
        expect(client.refresh).toHaveBeenCalledWith({
          identityKeys: [hubOfflineKey],
        });
        expect(container.textContent).toContain("bafyrecovered");
        expect(container.textContent).toContain("new-hub");

        // Single-connection probe failure surfaces error banner
        vi.mocked(client.refresh).mockRejectedValueOnce(
          new Error("single probe timeout"),
        );
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="connection-probe-one"]',
            )!
            .click();
          await flush();
        });
        expect(container.textContent).toContain("single probe timeout");

        // Select denied-hub -> error fallback PROBE_FAILED & 无权限
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              `[data-connection-key="${hubDeniedKey}"]`,
            )!
            .click();
          await flush();
        });
        expect(container.textContent).toContain("PROBE_FAILED");
        expect(container.textContent).toContain("无权限");
      } finally {
        await act(async () => {
          root2.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("covers StorageSection zero-cache vs non-zero ratio bar, category labels, partial observation, and tech details (TC-10)", async () => {
      const client = makeFakeClient();
      vi.mocked(client.storage)
        .mockResolvedValueOnce({
          snapshotVersion: 1,
          sampledAt: "2026-12-14T04:00:00.000Z",
          observedAt: "2026-12-14T04:00:00.000Z",
          completeness: "complete",
          storage: {
            cachedBytes: 0,
            pinnedBytes: 0,
            protectedBytes: 0,
            reclaimableBytes: null,
            reclaimableNote: "not estimated",
            overlapNote: "dedup note",
            complete: true,
            incompleteReason: null,
            tempProtection: {
              intentRoots: 0,
              directIntentRoots: 0,
              stagedBlocks: 0,
              uniqueLocalBytes: 0,
            },
            hostBuiltin: {
              count: 1,
              names: ["console"],
              totalBlockBytes: 512,
              note: "builtin car note",
            },
            owners: [],
            truncated: false,
            nextCursor: null,
          },
        })
        .mockResolvedValueOnce({
          snapshotVersion: 2,
          sampledAt: "2026-12-14T04:01:00.000Z",
          observedAt: "2026-12-14T04:01:00.000Z",
          completeness: "partial",
          storage: {
            cachedBytes: 1000,
            pinnedBytes: 400,
            protectedBytes: 600,
            reclaimableBytes: null,
            reclaimableNote: "reclaimable policy",
            overlapNote: "overlap policy",
            complete: false,
            incompleteReason: null,
            tempProtection: {
              intentRoots: 2,
              directIntentRoots: 0,
              stagedBlocks: 3,
              uniqueLocalBytes: 200,
            },
            hostBuiltin: {
              count: 2,
              names: ["console", "notes"],
              totalBlockBytes: 2048,
              note: "separate accounting",
            },
            owners: [
              {
                ownerId: "pin:1",
                category: "pin",
                lifecycle: "permanent",
                recursiveRoots: ["bafypin1"],
                directRoots: [],
                uniqueLocalBytes: 300,
                complete: true,
                missingBlocks: [],
              },
              {
                ownerId: "hist:1",
                category: "history",
                lifecycle: "retained",
                recursiveRoots: [],
                directRoots: ["bafyhist1"],
                uniqueLocalBytes: 150,
                complete: true,
                missingBlocks: [],
              },
              {
                ownerId: "sess:1",
                category: "session",
                lifecycle: "active",
                recursiveRoots: ["bafysess1"],
                directRoots: [],
                uniqueLocalBytes: 100,
                complete: false,
                missingBlocks: ["bafymiss1"],
              },
              {
                ownerId: "sync:1",
                category: "sync",
                lifecycle: "cached",
                recursiveRoots: [],
                directRoots: [],
                uniqueLocalBytes: 50,
                complete: true,
                missingBlocks: [],
              },
              {
                ownerId: "other:1",
                category: "custom-cat",
                lifecycle: "ephemeral",
                recursiveRoots: [],
                directRoots: [],
                uniqueLocalBytes: 25,
                complete: true,
                missingBlocks: [],
              },
            ],
            truncated: false,
            nextCursor: null,
          },
        });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "storage",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // cachedBytes === 0 branch
        expect(
          container.querySelector('[data-testid="storage-ratio-bar"]')
            ?.textContent,
        ).toContain("当前无本地缓存块");
        expect(container.textContent).toContain("完整观测");
        expect(container.textContent).toContain("未估算");

        // Refresh -> cachedBytes > 0, partial observation, all category mappings, tech details
        const refreshBtn = [...container.querySelectorAll("button")].find(
          (b) => buttonLabel(b) === "刷新",
        )!;
        await act(async () => {
          refreshBtn.click();
          await flush();
        });

        const ratioBar = container.querySelector(
          '[data-testid="storage-ratio-bar"]',
        )!;
        expect(ratioBar.textContent).toContain("60.0%");
        expect(ratioBar.textContent).toContain("20.0%");
        expect(container.textContent).toContain("未提供详细原因");
        expect(container.textContent).toContain("固定 Pin");
        expect(container.textContent).toContain("运行历史");
        expect(container.textContent).toContain("活跃会话");
        expect(container.textContent).toContain("同步缓存");
        expect(container.textContent).toContain("custom-cat");
        expect(container.textContent).toContain("缺失 1 块");

        const details = container.querySelector<HTMLDetailsElement>(
          '[data-testid="storage-tech-details"]',
        )!;
        details.open = true;
        expect(details.textContent).toContain("overlap policy");
        expect(details.textContent).toContain("reclaimable policy");
        expect(details.textContent).toContain("bafypin1");
        expect(details.textContent).toContain("bafyhist1");
        expect(details.textContent).toContain("bafymiss1");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("covers DiagnosticsSection status variants, swarm fallback chain, and mergeEvidence (TC-11)", async () => {
      const client = makeFakeClient();
      vi.mocked(client.diagnostics).mockResolvedValue({
        snapshotVersion: 3,
        sampledAt: "2026-12-14T05:00:00.000Z",
        coverageStart: "2026-12-14T00:00:00.000Z",
        totalRetained: 3,
        items: [
          {
            schemaVersion: 1,
            eventId: "ev-conflict",
            observedAt: "2026-12-14T04:50:00.000Z",
            source: "cli",
            operation: "fs.set",
            status: "conflict",
            code: "PATH_CONFLICT",
            swarm: {
              alias: null,
              url: "https://hub-url.example",
              owner: null,
              swarmId: "sw-1",
            },
            path: "/a.md",
            expectedCid: "bafyexp",
            actualCid: "bafyact",
            seq: 9,
            headCid: "bafyhead",
            mergeEvidence: "explicit",
            message: null,
          },
          {
            schemaVersion: 1,
            eventId: "ev-failed",
            observedAt: "2026-12-14T04:55:00.000Z",
            source: "mcp",
            operation: "swarm.sync",
            status: "failed",
            code: "SYNC_ERR",
            swarm: {
              alias: null,
              url: null,
              owner: null,
              swarmId: "sw-only-id",
            },
            path: "/b.md",
            expectedCid: null,
            actualCid: null,
            seq: null,
            headCid: null,
            mergeEvidence: "unknown",
            message: null,
          },
          {
            schemaVersion: 1,
            eventId: "ev-ok",
            observedAt: "2026-12-14T04:59:00.000Z",
            source: "daemon",
            operation: "fs.set",
            status: "succeeded",
            code: null,
            swarm: {
              alias: "team-alias",
              url: null,
              owner: null,
              swarmId: null,
            },
            path: "/c.md",
            expectedCid: null,
            actualCid: null,
            seq: 10,
            headCid: "bafyok",
            mergeEvidence: "unknown",
            message: null,
          },
        ],
        nextCursor: null,
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "diagnostics",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        expect(container.textContent).toContain("冲突");
        expect(container.textContent).toContain("失败");
        expect(container.textContent).toContain("已同步");
        expect(container.textContent).toContain("https://hub-url.example");
        expect(container.textContent).toContain("sw-only-id");
        expect(container.textContent).toContain("team-alias");
        expect(container.textContent).toContain("未发生静默覆盖");
        expect(container.textContent).toContain("未能完成");
        expect(container.textContent).toContain("已确认完成");

        const detailsList = container.querySelectorAll<HTMLDetailsElement>(
          '[data-testid="diagnostic-tech-details"]',
        );
        expect(detailsList).toHaveLength(3);
        expect(detailsList[0]!.textContent).toContain("已明确记录");
        expect(detailsList[1]!.textContent).toContain("未知");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("covers ProfileSection 4 states (loading, ready named, ready unnamed, error + retry) and narrow <= 760px layout without fake forms (TC-12, TC-13)", async () => {
      const originalMatchMedia = Object.getOwnPropertyDescriptor(
        window,
        "matchMedia",
      );
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: vi.fn((query: string) => ({
          matches: query.includes("760px"),
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      });

      let resolveFirst!: (val: {
        snapshotVersion: number;
        sampledAt: string;
        displayName: string | null;
      }) => void;
      const firstPromise = new Promise<{
        snapshotVersion: number;
        sampledAt: string;
        displayName: string | null;
      }>((resolve) => {
        resolveFirst = resolve;
      });

      const client = makeFakeClient();
      vi.mocked(client.profile)
        .mockReturnValueOnce(firstPromise)
        .mockRejectedValueOnce(new Error("profile store unreadable"))
        .mockResolvedValueOnce({
          snapshotVersion: 3,
          sampledAt: "2026-12-14T06:02:00.000Z",
          displayName: "   ",
        });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "profile",
                },
                overview: sampleBootstrap().overview,
                error: null,
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        const profileSection = () =>
          container.querySelector('[data-testid="profile-section"]')!;

        // 1. loading state
        expect(profileSection().textContent).toContain("读取中…");
        expect(
          profileSection().querySelectorAll("input, textarea"),
        ).toHaveLength(0);
        expect(profileSection().textContent).not.toContain("保存");

        // 2. ready (configured name)
        await act(async () => {
          resolveFirst({
            snapshotVersion: 1,
            sampledAt: "2026-12-14T06:00:00.000Z",
            displayName: "Wei",
          });
          await flush();
        });
        expect(profileSection().textContent).toContain("Wei");
        expect(profileSection().textContent).toContain("已配置");
        expect(profileSection().textContent).toContain(
          "2026-12-14T06:00:00.000Z",
        );

        // 3. error state via 重新读取 -> then retry recovers to ready (unnamed)
        const reloadBtn = [...profileSection().querySelectorAll("button")].find(
          (b) => buttonLabel(b) === "重新读取",
        )!;
        await act(async () => {
          reloadBtn.click();
          await flush();
        });
        expect(profileSection().textContent).toContain("读取失败");
        expect(profileSection().textContent).toContain(
          "profile store unreadable",
        );

        const retryBtn = [...profileSection().querySelectorAll("button")].find(
          (b) => buttonLabel(b) === "重试",
        )!;
        await act(async () => {
          retryBtn.click();
          await flush();
        });
        expect(profileSection().textContent).toContain("未配置名称");
        expect(profileSection().textContent).toContain("未配置");

        // Narrow viewport (<= 760px): all 4 system-nav-* items remain interactive
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="system-nav-connections"]',
            )!
            .click();
          await flush();
        });
        expect(container.textContent).toContain("空间与连接");
      } finally {
        if (originalMatchMedia) {
          Object.defineProperty(window, "matchMedia", originalMatchMedia);
        } else {
          delete (window as { matchMedia?: unknown }).matchMedia;
        }
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });

    it("covers read-only no-client bootstrap, overview null fetch, connection error-only/unknown layer status, and stale SessionsView timestamp", async () => {
      // 1. No-client bootstrap with profile: null and initial error
      const host1 = document.createElement("div");
      document.body.appendChild(host1);
      const root1 = createRoot(host1);
      try {
        await act(async () => {
          root1.render(
            createElement(ConsoleApp, {
              initial: {
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "profile",
                },
                overview: null,
                profile: null,
                error: "bootstrap notice",
              },
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });
        expect(host1.textContent).toContain("bootstrap notice");
        expect(host1.textContent).toContain("未配置名称");
        // Cmd+K with no valid swarm is safely ignored
        await act(async () => {
          window.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "k",
              metaKey: true,
              bubbles: true,
            }),
          );
          await flush();
        });
        expect(
          document.querySelector('[data-testid="spotlight-modal"]'),
        ).toBeNull();
      } finally {
        await act(async () => {
          root1.unmount();
          await flush();
        });
        host1.remove();
      }

      // 2. Client bootstrap with overview: null -> fetches overview for badge, non-Error throw, connection error/unknown layer, stale runs
      const client = makeFakeClient();
      const baseOv = sampleBootstrap().overview!;
      vi.mocked(client.overview).mockResolvedValueOnce({
        ...baseOv,
        runs: {
          ...baseOv.runs,
          value: { ...baseOv.runs.value!, activeCount: 4 },
        },
      });
      vi.mocked(client.connections).mockResolvedValueOnce({
        snapshotVersion: 5,
        sampledAt: "2026-12-14T07:00:00.000Z",
        observedAt: "2026-12-14T07:00:00.000Z",
        items: [
          {
            identityKey: "hub:https://err-only.example:o9:s9",
            transport: "hub",
            alias: "err-hub",
            url: "https://err-only.example",
            owner: "ed25519:o9",
            swarmId: "s9",
            reachability: "error",
            trust: "custom-layer-state",
            read: "error",
            write: "error",
            lastSeq: null,
            lastHeadCid: null,
            observedAt: "2026-12-14T07:00:00.000Z",
            lastSuccessAt: null,
            lastFailureAt: "2026-12-14T07:00:00.000Z",
            stale: false,
            errorCode: "TLS_HANDSHAKE_FAILED",
            errorMessage: null,
          },
        ],
        nextCursor: null,
      });
      vi.mocked(client.runs).mockResolvedValueOnce({
        snapshotVersion: 5,
        sampledAt: "2020-01-01T00:00:00.000Z",
        scope: "active",
        items: [
          {
            ...makeActiveRun("no-id"),
            key: "run:no-id",
            runId: null,
            sessionId: null,
          },
        ],
        nextCursor: null,
      });

      const host2 = document.createElement("div");
      document.body.appendChild(host2);
      const root2 = createRoot(host2);
      try {
        await act(async () => {
          root2.render(
            createElement(ConsoleApp, {
              initial: {
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "connections",
                },
                overview: null,
                profile: {
                  snapshotVersion: 1,
                  sampledAt: "",
                  displayName: "Alice",
                },
                error: null,
              },
              client,
              pollIntervalMs: 60_000,
              embedLimits: { maxEmbedsPerParent: 2 },
            }),
          );
          await flush();
        });

        // Overview fetched asynchronously -> badge shows 4
        expect(
          host2.querySelector('[data-testid="workspace-runs-badge"]')
            ?.textContent,
        ).toBe("4");
        // Connection with reachability: "error", unknown trust state, and errorCode without errorMessage
        expect(host2.textContent).toContain("异常");
        expect(host2.textContent).toContain("custom-layer-state");
        expect(host2.textContent).toContain("TLS_HANDSHAKE_FAILED");

        // Non-Error string rejection in refresh exercises errorText(String(cause))
        vi.mocked(client.refresh).mockRejectedValueOnce("plain string failure");
        await act(async () => {
          host2
            .querySelector<HTMLButtonElement>(
              '[data-testid="connections-probe-all"]',
            )!
            .click();
          await flush();
        });
        expect(host2.textContent).toContain("plain string failure");

        // Switch to profile with empty sampledAt -> renders without sampledAt suffix
        await act(async () => {
          host2
            .querySelector<HTMLButtonElement>(
              '[data-testid="system-nav-profile"]',
            )!
            .click();
          await flush();
        });
        expect(host2.textContent).toContain("Alice");

        // Switch to runs -> stale sampledAt shows stale banner, selecting entry with null sessionId & runId clears detail
        await selectWorkspaceTab(host2, "runs");
        expect(
          host2.querySelector('[data-testid="sessions-stale-banner"]'),
        ).toBeTruthy();
        await act(async () => {
          host2
            .querySelector<HTMLButtonElement>('[data-session-key="run:no-id"]')!
            .click();
          await flush();
        });
        // Dispatch resize to exercise SessionsView viewport listener
        await act(async () => {
          window.dispatchEvent(new Event("resize"));
          await flush();
        });
      } finally {
        await act(async () => {
          root2.unmount();
          await flush();
        });
        host2.remove();
      }
    });

    it("guards state updates when unmounting while profile, overview, tab loads, or probes are in-flight", async () => {
      const defer = <T,>() => {
        let resolve!: (v: T) => void;
        let reject!: (e: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };

      // Case A: unmount while overview, profile, connections, and probe-all are in-flight, then resolve/reject them
      const ovDef = defer<OverviewResponse>();
      const profDef = defer<{
        snapshotVersion: number;
        sampledAt: string;
        displayName: string | null;
      }>();
      const connDef = defer<ConnectionsResponse>();
      const refreshDef = defer<{
        sampledAt: string;
        refreshed: number;
        failed: number;
        connections: readonly [];
      }>();
      const clientA = makeFakeClient();
      vi.mocked(clientA.overview).mockReturnValueOnce(ovDef.promise);
      vi.mocked(clientA.profile).mockReturnValueOnce(profDef.promise);
      vi.mocked(clientA.connections).mockReturnValueOnce(connDef.promise);
      vi.mocked(clientA.refresh).mockReturnValueOnce(refreshDef.promise);

      const hostA = document.createElement("div");
      document.body.appendChild(hostA);
      const rootA = createRoot(hostA);
      try {
        await act(async () => {
          rootA.render(
            createElement(ConsoleApp, {
              initial: {
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "connections",
                },
                overview: null,
                error: null,
              },
              client: clientA,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });
        // Trigger visibilitychange while hidden (no-op branch)
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "hidden",
        });
        await act(async () => {
          document.dispatchEvent(new Event("visibilitychange"));
          await flush();
        });
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        // Click probe-all while connections is still null, then unmount before it settles
        act(() => {
          hostA
            .querySelector<HTMLButtonElement>(
              '[data-testid="connections-probe-all"]',
            )!
            .click();
        });
        await act(async () => {
          rootA.unmount();
          await flush();
        });
        // Settle all in-flight promises after unmount -> must not throw or warn
        await act(async () => {
          ovDef.resolve(sampleBootstrap().overview!);
          profDef.resolve({
            snapshotVersion: 1,
            sampledAt: "2026-12-14T08:00:00.000Z",
            displayName: "Late",
          });
          connDef.resolve({
            snapshotVersion: 1,
            sampledAt: "2026-12-14T08:00:00.000Z",
            observedAt: null,
            items: [],
            nextCursor: null,
          });
          refreshDef.resolve({
            sampledAt: "2026-12-14T08:00:00.000Z",
            refreshed: 0,
            failed: 0,
            connections: [],
          });
          await flush();
        });
      } finally {
        hostA.remove();
      }

      // Case B: unmount while profile, storage, diagnostics, runs, and probe-all reject after unmount
      const profErr = defer<{
        snapshotVersion: number;
        sampledAt: string;
        displayName: string | null;
      }>();
      const runsDef = defer<RunsResponse>();
      const storageDef = defer<StorageResponse>();
      const diagDef = defer<DiagnosticsResponse>();
      const refreshErr = defer<{
        sampledAt: string;
        refreshed: number;
        failed: number;
        connections: readonly [];
      }>();

      for (const [defaultTab, setup] of [
        [
          "runs" as const,
          (c: ConsoleClientPort) => {
            vi.mocked(c.profile).mockReturnValueOnce(profErr.promise);
            vi.mocked(c.runs).mockReturnValueOnce(runsDef.promise);
          },
        ],
        [
          "storage" as const,
          (c: ConsoleClientPort) => {
            vi.mocked(c.storage).mockReturnValueOnce(storageDef.promise);
          },
        ],
        [
          "diagnostics" as const,
          (c: ConsoleClientPort) => {
            vi.mocked(c.diagnostics).mockReturnValueOnce(diagDef.promise);
          },
        ],
        [
          "connections" as const,
          (c: ConsoleClientPort) => {
            vi.mocked(c.refresh).mockReturnValueOnce(refreshErr.promise);
          },
        ],
      ] as const) {
        const c = makeFakeClient();
        setup(c);
        const h = document.createElement("div");
        document.body.appendChild(h);
        const r = createRoot(h);
        try {
          await act(async () => {
            r.render(
              createElement(ConsoleApp, {
                initial: {
                  config: {
                    schemaVersion: 1,
                    title: "IPAB System Console",
                    defaultTab,
                  },
                  overview: sampleBootstrap().overview,
                  ...(defaultTab === "storage" ? { profile: null } : {}),
                  error: null,
                },
                client: c,
                pollIntervalMs: 60_000,
              }),
            );
            await flush();
          });
          if (defaultTab === "connections") {
            act(() => {
              h.querySelector<HTMLButtonElement>(
                '[data-testid="connections-probe-all"]',
              )!.click();
            });
          }
          await act(async () => {
            r.unmount();
            await flush();
          });
        } finally {
          h.remove();
        }
      }

      await act(async () => {
        profErr.reject(new Error("late profile err"));
        runsDef.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-14T08:00:00.000Z",
          scope: "all",
          items: [],
          nextCursor: null,
        });
        storageDef.reject(new Error("late storage err"));
        diagDef.resolve({
          snapshotVersion: 1,
          sampledAt: "2026-12-14T08:00:00.000Z",
          coverageStart: null,
          totalRetained: 0,
          items: [],
          nextCursor: null,
        });
        refreshErr.reject(new Error("late refresh err"));
        await flush();
      });

      // Case C: unmount while single-connection probe is in-flight (resolve & reject)
      for (const shouldReject of [false, true]) {
        const oneDef = defer<{
          sampledAt: string;
          refreshed: number;
          failed: number;
          connections: readonly [];
        }>();
        const c = makeFakeClient();
        vi.mocked(c.connections).mockResolvedValueOnce({
          snapshotVersion: 1,
          sampledAt: "2026-12-14T08:00:00.000Z",
          observedAt: "2026-12-14T08:00:00.000Z",
          items: [
            {
              identityKey: "hub:https://u.example:o1:s1",
              transport: "hub",
              alias: "u-hub",
              url: "https://u.example",
              owner: "o1",
              swarmId: "s1",
              reachability: "ok",
              trust: "ok",
              read: "ok",
              write: "ok",
              lastSeq: 1,
              lastHeadCid: null,
              observedAt: "2026-12-14T08:00:00.000Z",
              lastSuccessAt: null,
              lastFailureAt: null,
              stale: false,
              errorCode: null,
              errorMessage: null,
            },
          ],
          nextCursor: null,
        });
        vi.mocked(c.refresh).mockReturnValueOnce(oneDef.promise);
        const h = document.createElement("div");
        document.body.appendChild(h);
        const r = createRoot(h);
        try {
          await act(async () => {
            r.render(
              createElement(ConsoleApp, {
                initial: {
                  config: {
                    schemaVersion: 1,
                    title: "IPAB System Console",
                    defaultTab: "connections",
                  },
                  overview: sampleBootstrap().overview,
                  error: null,
                },
                client: c,
                pollIntervalMs: 60_000,
              }),
            );
            await flush();
          });
          act(() => {
            h.querySelector<HTMLButtonElement>(
              '[data-testid="connection-probe-one"]',
            )!.click();
          });
          await act(async () => {
            r.unmount();
            await flush();
          });
          await act(async () => {
            if (shouldReject) {
              oneDef.reject(new Error("late single probe err"));
            } else {
              oneDef.resolve({
                sampledAt: "2026-12-14T08:01:00.000Z",
                refreshed: 0,
                failed: 0,
                connections: [],
              });
            }
            await flush();
          });
        } finally {
          h.remove();
        }
      }
    });
  },
);

describe(
  "Session notes list snippet, search, inspector editing, conflict recovery, and history pagination (auto-20)",
  { tags: ["mock"] },
  () => {
    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    };

    function setTextareaValue(el: HTMLTextAreaElement, val: string): void {
      Reflect.set(HTMLTextAreaElement.prototype, "value", val, el);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }

    function makeNoteRunEntry(overrides: Partial<RunEntry> = {}): RunEntry {
      return {
        key: "run:note-default",
        runId: "11111111-1111-4111-8111-111111111111",
        sessionId: "11111111-1111-4111-8111-111111111111",
        origin: "open",
        appCid: "bafyappnote",
        appTitle: "构建诊断助手",
        contentTitle: "CI 排查任务",
        sourceTarget: null,
        sourceSwarm: "local",
        sourcePath: "/tasks/ci.md",
        launchArgs: [],
        launchArgsText: "",
        inputCid: "bafyinnote",
        outputCid: null,
        candidateOutputCid: null,
        phase: "running",
        sessionStatus: "active",
        readOnly: false,
        startedAt: "2026-12-15T00:00:00.000Z",
        endedAt: null,
        revision: 2,
        dirty: false,
        submitted: false,
        changedFromInput: false,
        checkpointsCount: 0,
        metadataSource: "sdk-report",
        metadataObservedAt: "2026-12-15T01:00:00.000Z",
        webUrl: null,
        viewUri: null,
        pid: 4100,
        processAlive: true,
        historyEnabled: true,
        logState: "enabled",
        retentionState: "active-execution",
        error: null,
        note: null,
        noteUpdatedAt: null,
        noteVersion: 0,
        ...overrides,
      };
    }

    it("covers session note helpers (matchesSessionQuery, sessionNoteEventActionLabel, extractNoteVersionConflict)", () => {
      const withNote = makeNoteRunEntry({ note: "排查依赖超时" });
      const withoutNote = makeNoteRunEntry({ note: null });
      expect(matchesSessionQuery(withNote, "依赖超时")).toBe(true);
      expect(matchesSessionQuery(withoutNote, "依赖超时")).toBe(false);

      expect(
        sessionNoteEventActionLabel({
          seq: 1,
          createdAt: "2026-12-15T01:00:00.000Z",
          previousNote: null,
          nextNote: "首次设置",
        }),
      ).toBe("设置");
      expect(
        sessionNoteEventActionLabel({
          seq: 2,
          createdAt: "2026-12-15T01:05:00.000Z",
          previousNote: "首次设置",
          nextNote: "二次修改",
        }),
      ).toBe("修改");
      expect(
        sessionNoteEventActionLabel({
          seq: 3,
          createdAt: "2026-12-15T01:10:00.000Z",
          previousNote: "二次修改",
          nextNote: null,
        }),
      ).toBe("清空");

      expect(extractNoteVersionConflict(null)).toBeNull();
      expect(extractNoteVersionConflict(new Error("other"))).toBeNull();
      expect(
        extractNoteVersionConflict(
          new ConsoleToolError("bad", {
            code: "NOTE_VERSION_CONFLICT",
            details: { currentNoteVersion: -1 },
          }),
        ),
      ).toBeNull();
      expect(
        extractNoteVersionConflict(
          new ConsoleToolError("conflict", {
            code: "NOTE_VERSION_CONFLICT",
            details: {
              currentNoteVersion: 2,
              currentNote: "远端最新便签",
              currentNoteUpdatedAt: "2026-12-15T01:20:00.000Z",
            },
          }),
        ),
      ).toEqual({
        currentNoteVersion: 2,
        currentNote: "远端最新便签",
        currentNoteUpdatedAt: "2026-12-15T01:20:00.000Z",
      });
    });

    it("renders list note snippet without empty-note noise, filters by note, edits ended session with fact separation, recovers conflicts, preserves draft on failure, and paginates history", async () => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

      const eActiveWithNote = makeNoteRunEntry({
        key: "run:active-with-note",
        runId: "11111111-1111-4111-8111-111111111111",
        sessionId: "11111111-1111-4111-8111-111111111111",
        appTitle: "活跃应用 A",
        note: "排查依赖超时",
        noteUpdatedAt: "2026-12-15T01:10:00.000Z",
        noteVersion: 1,
      });
      const eActiveNoNote = makeNoteRunEntry({
        key: "run:active-no-note",
        runId: "22222222-2222-4222-8222-222222222222",
        sessionId: "22222222-2222-4222-8222-222222222222",
        appTitle: "活跃应用 B",
        note: null,
        noteUpdatedAt: null,
        noteVersion: 0,
      });
      const eEndedPostNote = makeNoteRunEntry({
        key: "run:ended-post-note",
        runId: "33333333-3333-4333-8333-333333333333",
        sessionId: "33333333-3333-4333-8333-333333333333",
        legacySessionId: "s7",
        appTitle: "历史应用 C",
        phase: "succeeded",
        sessionStatus: "finished",
        endedAt: "2026-12-15T00:30:00.000Z",
        dirty: false,
        processAlive: false,
        pid: null,
        retentionState: "retained",
        note: "已确认可以安全关闭",
        noteUpdatedAt: "2026-12-15T01:45:00.000Z",
        noteVersion: 3,
      });

      const entriesById = new Map<string, RunEntry>([
        [eActiveWithNote.sessionId!, eActiveWithNote],
        [eActiveNoNote.sessionId!, eActiveNoNote],
        [eEndedPostNote.sessionId!, eEndedPostNote],
      ]);

      const client = makeFakeClient();
      vi.mocked(client.runs).mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: new Date().toISOString(),
        scope: "all",
        items: [eActiveWithNote, eActiveNoNote, eEndedPostNote],
        nextCursor: null,
      });
      vi.mocked(client.session).mockImplementation((sessionId) => {
        const entry = entriesById.get(sessionId) ?? eActiveWithNote;
        return Promise.resolve({
          snapshotVersion: 2,
          sampledAt: new Date().toISOString(),
          session: {
            sessionId,
            ...(entry.legacySessionId
              ? { legacySessionId: entry.legacySessionId }
              : {}),
            targetKind:
              entry.sessionStatus === "finished" ? "history" : "session",
            mode: "open",
            origin: "open",
            status: entry.sessionStatus ?? "active",
            endedAt: entry.endedAt,
            runId: entry.runId,
            appCid: entry.appCid,
            bundleCid: entry.inputCid,
            readOnly: false,
            webUrl: null,
            viewUri: null,
            pid: entry.pid,
            processAlive: entry.processAlive,
            revision: entry.revision,
            checkpoints: [],
            attachedViewports: [],
            metadataSource: "sdk-report",
            sdkMetadata: null,
            candidateOutputCid: null,
            controlVersion: `cv-${sessionId}`,
            isSelf: false,
            allowedCloseActions: [],
            note: entry.note,
            noteUpdatedAt: entry.noteUpdatedAt,
            noteVersion: entry.noteVersion,
          },
          recentOperations: [],
        });
      });

      const container = document.createElement("div");
      document.body.appendChild(container);
      const root = createRoot(container);

      try {
        await act(async () => {
          root.render(
            createElement(ConsoleApp, {
              initial: {
                ...sampleBootstrap(),
                config: {
                  schemaVersion: 1,
                  title: "IPAB System Console",
                  defaultTab: "runs",
                },
              },
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await flush();
        });

        // Step 1: List snippet & zero-noise empty note & local search by note
        const rowWithNote = container.querySelector<HTMLButtonElement>(
          '[data-session-key="run:active-with-note"]',
        )!;
        const rowNoNote = container.querySelector<HTMLButtonElement>(
          '[data-session-key="run:active-no-note"]',
        )!;
        const snippet = rowWithNote.querySelector(
          '[data-testid="session-row-note"]',
        );
        expect(snippet?.textContent).toBe("便签：排查依赖超时");
        expect(snippet?.getAttribute("title")).toContain(
          "2026-12-15T01:10:00.000Z",
        );
        expect(
          rowNoNote.querySelector('[data-testid="session-row-note"]'),
        ).toBeNull();
        expect(rowNoNote.textContent).not.toContain("无便签");

        const searchInput = container.querySelector<HTMLInputElement>(
          '[data-testid="sessions-local-search"]',
        )!;
        await act(async () => {
          setReactInputValue(searchInput, "依赖超时");
          await flush();
        });
        const visibleRows = container.querySelectorAll("[data-session-key]");
        expect(visibleRows).toHaveLength(1);
        expect(visibleRows[0]?.getAttribute("data-session-key")).toBe(
          "run:active-with-note",
        );

        await act(async () => {
          setReactInputValue(searchInput, "");
          await flush();
        });

        // Step 2: Ended session independent note section, fact separation, edit/cancel/save/clear
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:ended-post-note"]',
            )!
            .click();
          await flush();
        });
        const noteSection = container.querySelector(
          '[data-testid="session-note-section"]',
        )!;
        expect(
          noteSection.querySelector('[data-testid="session-note-subtitle"]')
            ?.textContent,
        ).toContain("人工 / Agent 注释 · 非系统运行状态");
        expect(
          noteSection.querySelector('[data-testid="session-note-content"]')
            ?.textContent,
        ).toBe("已确认可以安全关闭");
        expect(
          noteSection.querySelector('[data-testid="session-note-updated-at"]')
            ?.textContent,
        ).toContain("便签更新于");
        // Never renders green safe-to-close badge inside note section
        expect(noteSection.querySelector(".badge-ok")).toBeNull();
        // Fact separation: 运行结束时间, 运行状态, 保存与成果 remain distinct
        expect(container.textContent).toContain("运行结束时间");
        expect(container.textContent).toContain("运行状态：");
        expect(container.textContent).toContain("保存与成果：");
        expect(container.textContent).toContain("Legacy Session ID");
        expect(container.textContent).toContain("s7");

        // Edit -> modify -> Cancel (no write request, original text preserved)
        await act(async () => {
          noteSection
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-edit-btn"]',
            )!
            .click();
          await flush();
        });
        const editTextarea = noteSection.querySelector<HTMLTextAreaElement>(
          '[data-testid="session-note-textarea"]',
        )!;
        await act(async () => {
          setTextareaValue(editTextarea, "临时草稿不应提交");
          await flush();
        });
        await act(async () => {
          noteSection
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-cancel-btn"]',
            )!
            .click();
          await flush();
        });
        expect(client.setSessionNote).not.toHaveBeenCalled();
        expect(
          noteSection.querySelector('[data-testid="session-note-content"]')
            ?.textContent,
        ).toBe("已确认可以安全关闭");

        // Edit -> enter new text -> Save (updates inspector & list immediately)
        vi.mocked(client.setSessionNote).mockResolvedValueOnce({
          sessionId: eEndedPostNote.sessionId!,
          note: "事后复核完成：可用于周报",
          noteUpdatedAt: "2026-12-15T01:50:00.000Z",
          noteVersion: 4,
          changed: true,
          event: {
            seq: 4,
            createdAt: "2026-12-15T01:50:00.000Z",
            previousNote: "已确认可以安全关闭",
            nextNote: "事后复核完成：可用于周报",
          },
        });
        await act(async () => {
          noteSection
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-edit-btn"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          setTextareaValue(
            noteSection.querySelector<HTMLTextAreaElement>(
              '[data-testid="session-note-textarea"]',
            )!,
            "事后复核完成：可用于周报",
          );
          await flush();
        });
        await act(async () => {
          noteSection
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-save-btn"]',
            )!
            .click();
          await flush();
        });
        expect(client.setSessionNote).toHaveBeenLastCalledWith({
          sessionId: eEndedPostNote.sessionId!,
          note: "事后复核完成：可用于周报",
          expectedNoteVersion: 3,
        });
        expect(
          noteSection.querySelector('[data-testid="session-note-content"]')
            ?.textContent,
        ).toBe("事后复核完成：可用于周报");
        expect(
          container
            .querySelector('[data-session-key="run:ended-post-note"]')
            ?.querySelector('[data-testid="session-row-note"]')?.textContent,
        ).toBe("便签：事后复核完成：可用于周报");

        // Clear -> sends note: null with version 4 -> removes list snippet
        vi.mocked(client.setSessionNote).mockResolvedValueOnce({
          sessionId: eEndedPostNote.sessionId!,
          note: null,
          noteUpdatedAt: "2026-12-15T01:55:00.000Z",
          noteVersion: 5,
          changed: true,
          event: {
            seq: 5,
            createdAt: "2026-12-15T01:55:00.000Z",
            previousNote: "事后复核完成：可用于周报",
            nextNote: null,
          },
        });
        await act(async () => {
          noteSection
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-clear-btn"]',
            )!
            .click();
          await flush();
        });
        expect(client.setSessionNote).toHaveBeenLastCalledWith({
          sessionId: eEndedPostNote.sessionId!,
          note: null,
          expectedNoteVersion: 4,
        });
        expect(
          noteSection.querySelector('[data-testid="session-note-empty"]'),
        ).toBeTruthy();
        expect(
          container
            .querySelector('[data-session-key="run:ended-post-note"]')
            ?.querySelector('[data-testid="session-row-note"]'),
        ).toBeNull();

        // Step 3: Conflict draft preservation + 加载最新 + 覆盖保存
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:active-with-note"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-edit-btn"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          setTextareaValue(
            container.querySelector<HTMLTextAreaElement>(
              '[data-testid="session-note-textarea"]',
            )!,
            "本地新草稿",
          );
          await flush();
        });
        vi.mocked(client.setSessionNote).mockRejectedValueOnce(
          new ConsoleToolError("Version conflict", {
            code: "NOTE_VERSION_CONFLICT",
            details: {
              sessionId: eActiveWithNote.sessionId!,
              expectedNoteVersion: 1,
              currentNoteVersion: 2,
              currentNote: "远端最新便签",
              currentNoteUpdatedAt: "2026-12-15T01:20:00.000Z",
            },
          }),
        );
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-save-btn"]',
            )!
            .click();
          await flush();
        });
        // Draft preserved & conflict banner visible
        expect(
          container.querySelector<HTMLTextAreaElement>(
            '[data-testid="session-note-textarea"]',
          )?.value,
        ).toBe("本地新草稿");
        const conflictBanner = container.querySelector(
          '[data-testid="session-note-conflict-banner"]',
        )!;
        expect(conflictBanner.textContent).toContain("远端最新便签");
        expect(
          conflictBanner.querySelector(
            '[data-testid="session-note-load-latest-btn"]',
          )?.textContent,
        ).toBe("加载最新");
        expect(
          conflictBanner.querySelector(
            '[data-testid="session-note-overwrite-btn"]',
          )?.textContent,
        ).toBe("覆盖保存");

        // Click 加载最新 -> loads remote note into textarea, syncs version to 2, clears banner
        await act(async () => {
          conflictBanner
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-load-latest-btn"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector<HTMLTextAreaElement>(
            '[data-testid="session-note-textarea"]',
          )?.value,
        ).toBe("远端最新便签");
        expect(
          container.querySelector(
            '[data-testid="session-note-conflict-banner"]',
          ),
        ).toBeNull();
        expect(
          container
            .querySelector('[data-session-key="run:active-with-note"]')
            ?.querySelector('[data-testid="session-row-note"]')?.textContent,
        ).toBe("便签：远端最新便签");

        // Re-edit with draft, trigger conflict again, then click 覆盖保存
        await act(async () => {
          setTextareaValue(
            container.querySelector<HTMLTextAreaElement>(
              '[data-testid="session-note-textarea"]',
            )!,
            "需强制保留的草稿",
          );
          await flush();
        });
        vi.mocked(client.setSessionNote)
          .mockRejectedValueOnce(
            new ConsoleToolError("Version conflict", {
              code: "NOTE_VERSION_CONFLICT",
              details: {
                sessionId: eActiveWithNote.sessionId!,
                expectedNoteVersion: 2,
                currentNoteVersion: 2,
                currentNote: "远端最新便签",
                currentNoteUpdatedAt: "2026-12-15T01:20:00.000Z",
              },
            }),
          )
          .mockResolvedValueOnce({
            sessionId: eActiveWithNote.sessionId!,
            note: "需强制保留的草稿",
            noteUpdatedAt: "2026-12-15T01:25:00.000Z",
            noteVersion: 3,
            changed: true,
            event: {
              seq: 3,
              createdAt: "2026-12-15T01:25:00.000Z",
              previousNote: "远端最新便签",
              nextNote: "需强制保留的草稿",
            },
          });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-save-btn"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-overwrite-btn"]',
            )!
            .click();
          await flush();
        });
        expect(client.setSessionNote).toHaveBeenLastCalledWith({
          sessionId: eActiveWithNote.sessionId!,
          note: "需强制保留的草稿",
          expectedNoteVersion: 2,
        });
        expect(
          container.querySelector('[data-testid="session-note-content"]')
            ?.textContent,
        ).toBe("需强制保留的草稿");

        // Step 4: Persistence failure preserves draft for retry
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-edit-btn"]',
            )!
            .click();
          await flush();
        });
        await act(async () => {
          setTextareaValue(
            container.querySelector<HTMLTextAreaElement>(
              '[data-testid="session-note-textarea"]',
            )!,
            "持久化失败需保留的草稿",
          );
          await flush();
        });
        vi.mocked(client.setSessionNote).mockRejectedValueOnce(
          new ConsoleToolError("SQLite 写入失败：磁盘已满", {
            code: "NOTE_PERSIST_FAILED",
          }),
        );
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-save-btn"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-note-error"]')
            ?.textContent,
        ).toContain("SQLite 写入失败：磁盘已满");
        expect(
          container.querySelector<HTMLTextAreaElement>(
            '[data-testid="session-note-textarea"]',
          )?.value,
        ).toBe("持久化失败需保留的草稿");

        // Cancel back to display mode, then test clear conflict branch
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-cancel-btn"]',
            )!
            .click();
          await flush();
        });
        vi.mocked(client.setSessionNote).mockRejectedValueOnce(
          new ConsoleToolError("Version conflict on clear", {
            code: "NOTE_VERSION_CONFLICT",
            details: {
              sessionId: eActiveWithNote.sessionId!,
              expectedNoteVersion: 3,
              currentNoteVersion: 4,
              currentNote: "清空前被他人修改",
              currentNoteUpdatedAt: "2026-12-15T01:28:00.000Z",
            },
          }),
        );
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-clear-btn"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector(
            '[data-testid="session-note-conflict-banner"]',
          )?.textContent,
        ).toContain("清空前被他人修改");
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-cancel-btn"]',
            )!
            .click();
          await flush();
        });

        // Step 5: Change history expand + 加载更多 pagination + collapse
        vi.mocked(client.sessionNoteHistory)
          .mockResolvedValueOnce({
            sessionId: eActiveWithNote.sessionId!,
            note: null,
            noteUpdatedAt: "2026-12-15T01:30:00.000Z",
            noteVersion: 3,
            totalEvents: 3,
            order: "desc",
            events: [
              {
                seq: 3,
                createdAt: "2026-12-15T01:30:00.000Z",
                previousNote: "第二次修改",
                nextNote: null,
              },
              {
                seq: 2,
                createdAt: "2026-12-15T01:20:00.000Z",
                previousNote: "首次设置",
                nextNote: "第二次修改",
              },
            ],
            nextCursorSeq: 2,
          })
          .mockResolvedValueOnce({
            sessionId: eActiveWithNote.sessionId!,
            note: null,
            noteUpdatedAt: "2026-12-15T01:30:00.000Z",
            noteVersion: 3,
            totalEvents: 3,
            order: "desc",
            events: [
              {
                seq: 1,
                createdAt: "2026-12-15T01:10:00.000Z",
                previousNote: null,
                nextNote: "首次设置",
              },
            ],
            nextCursorSeq: null,
          });

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-history-toggle"]',
            )!
            .click();
          await flush();
        });
        expect(client.sessionNoteHistory).toHaveBeenCalledWith({
          sessionId: eActiveWithNote.sessionId!,
          order: "desc",
          limit: 50,
        });
        const histBox = container.querySelector(
          '[data-testid="session-note-history"]',
        )!;
        expect(
          histBox.querySelector('[data-testid="session-note-history-item-3"]')
            ?.textContent,
        ).toContain("清空");
        expect(
          histBox.querySelector('[data-testid="session-note-history-item-2"]')
            ?.textContent,
        ).toContain("修改");
        const loadMoreBtn = histBox.querySelector<HTMLButtonElement>(
          '[data-testid="session-note-history-load-more"]',
        )!;
        expect(loadMoreBtn.textContent).toBe("加载更多");

        await act(async () => {
          loadMoreBtn.click();
          await flush();
        });
        expect(client.sessionNoteHistory).toHaveBeenLastCalledWith({
          sessionId: eActiveWithNote.sessionId!,
          order: "desc",
          limit: 50,
          beforeSeq: 2,
        });
        expect(
          histBox.querySelector('[data-testid="session-note-history-item-1"]')
            ?.textContent,
        ).toContain("设置");
        expect(
          histBox.querySelector(
            '[data-testid="session-note-history-load-more"]',
          ),
        ).toBeNull();

        // Collapse and test history error & empty state on another session
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-history-toggle"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-note-history"]'),
        ).toBeNull();

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-session-key="run:active-no-note"]',
            )!
            .click();
          await flush();
        });
        vi.mocked(client.sessionNoteHistory).mockRejectedValueOnce(
          new Error("history query failed"),
        );
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="session-note-history-toggle"]',
            )!
            .click();
          await flush();
        });
        expect(
          container.querySelector('[data-testid="session-note-history"]')
            ?.textContent,
        ).toContain("history query failed");
      } finally {
        await act(async () => {
          root.unmount();
          await flush();
        });
        container.remove();
      }
    });
  },
);

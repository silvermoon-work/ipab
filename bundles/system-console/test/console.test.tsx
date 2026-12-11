// @vitest-environment jsdom
import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ConsoleApp } from "../src/shared/ConsoleApp.js";
import { createMcpConsoleClient } from "../src/web/mcp-view.js";
import type {
  ConsoleClientPort,
  InitialConsoleBootstrap,
} from "../src/shared/model.js";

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

function makeFakeClient(): ConsoleClientPort {
  return {
    overview: vi.fn<ConsoleClientPort["overview"]>(() =>
      Promise.resolve(sampleBootstrap().overview!),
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
              action: "save",
              label: "Finish & Save",
              consequence: "Saves and exits.",
            },
            {
              action: "discard",
              label: "Discard & Close",
              consequence: "Discards edits.",
            },
          ],
        },
        recentOperations: [],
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
        action: "save",
        status: "completed",
        saveRequested: true,
        savedConfirmed: true,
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
            action: "save",
            status: "completed",
            saveRequested: true,
            savedConfirmed: true,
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
      expect(container.textContent).toContain("IPAB System Console");
      expect(container.textContent).toContain("unknown (not estimated)");

      // Switch to Runs & Sessions, inspect session, inspect log, preview close -> Escape cancel -> preview -> confirm
      const buttons = () => [...container.querySelectorAll("button")];
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Runs & Sessions")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("sess-1");

      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Logs")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("safe log line [REDACTED]");

      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Inspect")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("Finish & Save");

      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Finish & Save")!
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
          .find((b) => b.textContent === "Finish & Save")!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Confirm save")!
          .click();
        await Promise.resolve();
      });
      expect(client.closeCommit).toHaveBeenCalledWith(
        expect.objectContaining({ confirmed: true, ticket: "ticket-1" }),
      );
      expect(container.textContent).toContain("savedConfirmed=true");
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Dismiss")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).not.toContain("savedConfirmed=true");

      // Connections + Probe Hubs
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Connections")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("reach:not-applicable");
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Probe Hubs")!
          .click();
        await Promise.resolve();
      });
      expect(client.refresh).toHaveBeenCalledTimes(1);

      // Storage & Diagnostics (malicious path rendered as plain text, not executed)
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Storage & Retention")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("unknown (null)");
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Diagnostics")!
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
          .find((b) => b.textContent === "Refresh")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("daemon temporarily unavailable");
      expect(container.textContent).toContain("Showing last known (stale)");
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

      // Polling advances while visible, pauses while hidden, resumes on visible
      const beforePoll = vi.mocked(client.overview).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(vi.mocked(client.overview).mock.calls.length).toBeGreaterThan(
        beforePoll,
      );
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "hidden",
      });
      const hiddenCount = vi.mocked(client.overview).mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6200);
      });
      expect(vi.mocked(client.overview).mock.calls.length).toBe(hiddenCount);
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: "visible",
      });
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
        await Promise.resolve();
      });
      expect(vi.mocked(client.overview).mock.calls.length).toBeGreaterThan(
        hiddenCount,
      );

      // Runs: switch to History, inspect log pagination + stderr + close logs, dismiss error/panels
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Runs & Sessions")!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Logs")!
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
          .find((b) => b.textContent === "Close logs")!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "History")!
          .click();
        await Promise.resolve();
      });
      expect(client.runs).toHaveBeenCalledWith(
        { scope: "history" },
        expect.anything(),
      );

      // Partial storage warning + missing count
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Storage & Retention")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain(
        "Partial observation (missing_blocks)",
      );
      expect(container.textContent).toContain("missing (1)");

      // Inspect session error & close preview/commit errors handled gracefully
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Runs & Sessions")!
          .click();
        await Promise.resolve();
      });
      vi.mocked(client.session).mockRejectedValueOnce(
        new Error("session gone"),
      );
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Inspect")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("session gone");

      // Inspect valid session -> close panel -> discard cancel via Cancel button
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Inspect")!
          .click();
        await Promise.resolve();
      });
      vi.mocked(client.closePreview).mockRejectedValueOnce(
        new Error("preview denied"),
      );
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Discard & Close")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("preview denied");

      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Discard & Close")!
          .click();
        await Promise.resolve();
      });
      vi.mocked(client.closeCommit).mockRejectedValueOnce(
        new Error("ticket stale"),
      );
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Confirm discard")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("ticket stale");

      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Close panel")!
          .click();
        await Promise.resolve();
      });

      // Empty connections / diagnostics / runs views + refresh failure
      vi.mocked(client.runs).mockResolvedValueOnce({
        snapshotVersion: 9,
        sampledAt: "2026-12-08T01:00:08.000Z",
        scope: "active",
        items: [],
        nextCursor: null,
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Active")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("No active entries recorded");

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
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Connections")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("HUB_UNAVAILABLE");
      vi.mocked(client.refresh).mockRejectedValueOnce(
        new Error("probe failed"),
      );
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Probe Hubs")!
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
        buttons()
          .find((b) => b.textContent === "Diagnostics")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("No write or conflict events");

      // Inspect session with no allowedCloseActions + run with committed outputCid & no session
      vi.mocked(client.runs).mockResolvedValueOnce({
        snapshotVersion: 12,
        sampledAt: "2026-12-08T01:00:09.000Z",
        scope: "history",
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
          },
        ],
        nextCursor: null,
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Runs & Sessions")!
          .click();
        await Promise.resolve();
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "History")!
          .click();
        await Promise.resolve();
      });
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
        },
        recentOperations: [],
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Inspect")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("No controlled close actions");

      // Empty connections list
      vi.mocked(client.connections).mockResolvedValueOnce({
        snapshotVersion: 14,
        sampledAt: "2026-12-08T01:00:10.000Z",
        observedAt: null,
        items: [],
        nextCursor: null,
      });
      await act(async () => {
        buttons()
          .find((b) => b.textContent === "Connections")!
          .click();
        await Promise.resolve();
      });
      expect(container.textContent).toContain("No Swarm or Hub registrations");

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
    await mcpClient.closePreview({ sessionId: "s1", action: "discard" });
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
      runs: vi.fn().mockResolvedValue({
        snapshotVersion: 1,
        sampledAt: "2026-12-08T01:00:00.000Z",
        scope: "attention",
        items: [
          {
            itemId: "session:s-attn",
            kind: "session",
            runId: null,
            sessionId: "s-attn",
            origin: "daemon",
            appCid: "bafy-app-attn",
            inputCid: null,
            outputCid: null,
            candidateOutputCid: null,
            status: "crashed",
            startedAt: "2026-12-08T00:00:00.000Z",
            endedAt: "2026-12-08T00:05:00.000Z",
            pid: null,
            processAlive: null,
            mode: "open",
            readOnly: false,
            dirty: null,
            revision: null,
            reason: {
              code: "app_crash",
              source: "daemon_exit",
              observedAt: "2026-12-08T00:05:00.000Z",
              exitCode: 1,
              signal: "SIGKILL",
            },
            controlVersion: "cv-attn",
            logAvailable: false,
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
      // Switch to Runs tab -> inspect session with reason -> open close preview -> click Cancel
      const runsBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent.includes("Runs"),
      )!;
      await act(async () => {
        runsBtn.click();
        await flush();
      });
      const inspectBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent.includes("Inspect"),
      )!;
      await act(async () => {
        inspectBtn.click();
        await flush();
      });
      expect(host.textContent).toContain("reason=app_crash");
      expect(host.textContent).toContain("exit=unknown");
      expect(host.textContent).toContain("signal=none");

      const cleanupBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent.includes("Cleanup"),
      )!;
      await act(async () => {
        cleanupBtn.click();
        await flush();
      });
      expect(host.textContent).toContain("Confirm Session Action: cleanup");
      const cancelModalBtn = Array.from(host.querySelectorAll("button")).find(
        (b) => b.textContent.trim() === "Cancel",
      )!;
      await act(async () => {
        cancelModalBtn.click();
        await flush();
      });
      expect(host.textContent).not.toContain("Confirm Session Action: cleanup");

      // Switch to Diagnostics tab to render nullable swarm/path/seq fields
      const diagBtn = Array.from(host.querySelectorAll("button")).find((b) =>
        b.textContent.includes("Diagnostics"),
      )!;
      await act(async () => {
        diagBtn.click();
        await flush();
      });
      expect(host.textContent).toContain("PATH_CONFLICT");
      expect(host.textContent).toContain("seq=—");
    } finally {
      await act(async () => {
        root.unmount();
        await flush();
      });
      host.remove();
    }
  });
});

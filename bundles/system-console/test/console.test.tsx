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
  SwarmCatalogEntry,
  SwarmsResponse,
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
      swarms: vi.fn().mockResolvedValue(sampleSwarmsResponse()),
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

describe(
  "US-02 Swarm switcher UI, isolation, race guard, unavailable states, and reconciliation (mock)",
  { tags: ["mock"] },
  () => {
    function changeSelect(select: HTMLSelectElement, value: string): void {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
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

    it("renders persistent switcher across all 5 tabs, disambiguates options, shows scope badges, and highlights selected row in Connections without filtering (TC-05)", async () => {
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

        const label = container.querySelector(
          'label[for="console-swarm-select"]',
        );
        const select = container.querySelector(
          "#console-swarm-select",
        ) as HTMLSelectElement;
        expect(label?.textContent).toContain("当前 Swarm");
        expect(select).toBeTruthy();

        const optionTexts = [...select.options].map((o) => o.textContent);
        expect(optionTexts).toContain("local（本机空间）");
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

        // Keyboard focus and switch to hubTeam
        select.focus();
        expect(document.activeElement).toBe(select);
        await act(async () => {
          changeSelect(select, hubTeam.identityKey);
          await Promise.resolve();
        });

        const scopePanel = container.querySelector(
          '[aria-label="Current Swarm Scope"]',
        );
        expect(scopePanel?.textContent).toContain("当前 Swarm 作用域");
        expect(scopePanel?.textContent).toContain("seq=42");
        expect(scopePanel?.textContent).toContain(
          "https://hub-team.example.invalid",
        );

        // Overview global cards have 本机全局范围 badges
        expect(
          container.querySelectorAll(".global-scope-badge").length,
        ).toBeGreaterThanOrEqual(4);

        // Persist across all 5 tabs and verify global scope badges + Connections highlight
        const buttons = () => [...container.querySelectorAll("button")];
        for (const tabName of [
          "Runs & Sessions",
          "Connections",
          "Storage & Retention",
          "Diagnostics",
          "Overview",
        ]) {
          await act(async () => {
            buttons()
              .find((b) => b.textContent === tabName)!
              .click();
            await Promise.resolve();
          });
          const activeSelect = container.querySelector(
            "#console-swarm-select",
          ) as HTMLSelectElement;
          expect(activeSelect.value).toBe(hubTeam.identityKey);
          expect(container.textContent).toContain("本机全局范围");
          if (tabName === "Connections") {
            const rows = container.querySelectorAll("tbody tr");
            expect(rows.length).toBe(4);
            const selectedRow = container.querySelector(
              "tbody tr.row-selected",
            );
            expect(selectedRow?.textContent).toContain("当前选中");
            expect(selectedRow?.textContent).toContain(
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
        expect(
          (c1.querySelector("#console-swarm-select") as HTMLSelectElement)
            .value,
        ).toBe("local:builtin");
        expect(c1.querySelector('[role="status"]')?.textContent).toContain(
          "CLI default Swarm is not set.",
        );
        await act(async () => {
          r1.unmount();
          await Promise.resolve();
        });
        c1.remove();

        // 2. invalid -> placeholder option, no silent fallback to local, recovers on explicit pick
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
        const sel2 = c2.querySelector(
          "#console-swarm-select",
        ) as HTMLSelectElement;
        expect(sel2.value).toBe("");
        expect(sel2.options[0]?.textContent).toContain("请选择 Swarm");
        expect(c2.querySelector('[role="alert"]')?.textContent).toContain(
          'Default Swarm "ghost"',
        );
        await act(async () => {
          changeSelect(sel2, hubA.identityKey);
          await Promise.resolve();
        });
        expect(sel2.value).toBe(hubA.identityKey);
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
        expect(
          (c3.querySelector("#console-swarm-select") as HTMLSelectElement)
            .options.length,
        ).toBe(1); // Only placeholder, no fabricated local
        const retryBtn = [...c3.querySelectorAll("button")].find((b) =>
          b.textContent.includes("重试加载目录"),
        )!;
        await act(async () => {
          retryBtn.click();
          await Promise.resolve();
        });
        expect(
          (c3.querySelector("#console-swarm-select") as HTMLSelectElement)
            .value,
        ).toBe("local:builtin");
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
          const s1 = vp1.querySelector(
            "#console-swarm-select",
          ) as HTMLSelectElement;
          const s2 = vp2.querySelector(
            "#console-swarm-select",
          ) as HTMLSelectElement;
          expect(s1.value).toBe(hubA.identityKey);
          expect(s2.value).toBe(hubA.identityKey);

          // Switch vp1 to hubB; vp2 stays on hubA
          await act(async () => {
            changeSelect(s1, hubB.identityKey);
            await Promise.resolve();
          });
          expect(s1.value).toBe(hubB.identityKey);
          expect(s2.value).toBe(hubA.identityKey);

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
          const refreshBtn = [...vp1.querySelectorAll("button")].find(
            (b) => b.textContent === "Refresh",
          )!;
          await act(async () => {
            refreshBtn.click();
            await Promise.resolve();
          });
          expect(s1.value).toBe(hubB.identityKey);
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
          alias: "hubA",
          displayName: "hubA",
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
      vi.mocked(client.swarms).mockResolvedValueOnce(initialRes);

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
        const select = container.querySelector(
          "#console-swarm-select",
        ) as HTMLSelectElement;

        // Scenario 1 & 3: A -> B; stale req1 finally does not clear busy; stale req1 error/success ignored
        const reqA = createDeferred<SwarmsResponse>();
        const reqB = createDeferred<SwarmsResponse>();
        vi.mocked(client.swarms)
          .mockReturnValueOnce(reqA.promise)
          .mockReturnValueOnce(reqB.promise);

        await act(async () => {
          changeSelect(select, hubA(1).identityKey);
          changeSelect(select, hubB.identityKey);
          await Promise.resolve();
        });
        expect(select.value).toBe(hubB.identityKey);
        expect(container.textContent).toContain("加载状态中…");

        // Stale reqA rejects while reqB is still pending -> busy/loading must stay active and no error banner shown
        await act(async () => {
          reqA.reject(new Error("stale A failure"));
          await Promise.resolve();
        });
        expect(container.textContent).toContain("加载状态中…");
        expect(container.textContent).not.toContain("stale A failure");

        // Resolve reqB -> shows hubB seq=99
        await act(async () => {
          reqB.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(1), hubB] }),
          );
          await Promise.resolve();
        });
        expect(container.textContent).toContain("seq=99");

        // Scenario 2: A -> B -> A; stale req1 (seq=10) arrives after req3 (seq=20)
        const r1 = createDeferred<SwarmsResponse>();
        const r2 = createDeferred<SwarmsResponse>();
        const r3 = createDeferred<SwarmsResponse>();
        vi.mocked(client.swarms)
          .mockReturnValueOnce(r1.promise)
          .mockReturnValueOnce(r2.promise)
          .mockReturnValueOnce(r3.promise);

        await act(async () => {
          changeSelect(select, hubA(10).identityKey);
          changeSelect(select, hubB.identityKey);
          changeSelect(select, hubA(20).identityKey);
          await Promise.resolve();
        });
        await act(async () => {
          r3.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(20), hubB] }),
          );
          await Promise.resolve();
        });
        expect(container.textContent).toContain("seq=20");

        await act(async () => {
          r2.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(10), hubB] }),
          );
          r1.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(10), hubB] }),
          );
          await Promise.resolve();
        });
        expect(select.value).toBe(hubA(20).identityKey);
        expect(container.textContent).toContain("seq=20");
        expect(container.textContent).not.toContain("seq=10");

        // Scenario 4: background poll starts, user switches to B before poll resolves, stale poll discarded
        const pollDef = createDeferred<SwarmsResponse>();
        const switchDef = createDeferred<SwarmsResponse>();
        vi.mocked(client.swarms)
          .mockReturnValueOnce(pollDef.promise)
          .mockReturnValueOnce(switchDef.promise);

        await act(async () => {
          await vi.advanceTimersByTimeAsync(3_000);
        });
        await act(async () => {
          changeSelect(select, hubB.identityKey);
          switchDef.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(20), hubB] }),
          );
          await Promise.resolve();
        });
        expect(select.value).toBe(hubB.identityKey);

        await act(async () => {
          pollDef.resolve(
            sampleSwarmsResponse({ items: [localEntry, hubA(5)] }),
          );
          await Promise.resolve();
        });
        // Even though stale poll omitted hubB, it was discarded so hubB remains selected!
        expect(select.value).toBe(hubB.identityKey);
        expect(container.textContent).toContain("seq=99");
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
              initial: sampleBootstrap(),
              client,
              pollIntervalMs: 60_000,
            }),
          );
          await Promise.resolve();
        });
        const select = container.querySelector(
          "#console-swarm-select",
        ) as HTMLSelectElement;

        // Check unauthorized, stale, unobserved, unsupported (legacy)
        for (const [entry, expectedText] of [
          [hubUnauth, "HUB_UNAUTHORIZED"],
          [hubStale, "已过期"],
          [hubUnobs, "被动视图不会自动连网"],
          [legacyOnly, "Legacy"],
        ] as const) {
          await act(async () => {
            changeSelect(select, entry.identityKey);
            await Promise.resolve();
          });
          expect(select.value).toBe(entry.identityKey);
          expect(container.textContent).toContain(expectedText);
        }

        // Legacy refresh button does NOT call client.refresh
        const refreshDirBtn = [...container.querySelectorAll("button")].find(
          (b) => b.textContent === "刷新目录",
        )!;
        await act(async () => {
          refreshDirBtn.click();
          await Promise.resolve();
        });
        expect(client.refresh).not.toHaveBeenCalled();

        // Switch to hubOffline -> retry fails once (keeps target), then succeeds -> available
        await act(async () => {
          changeSelect(select, hubOffline.identityKey);
          await Promise.resolve();
        });
        expect(select.value).toBe(hubOffline.identityKey);
        expect(container.textContent).toContain("ECONNREFUSED");

        vi.mocked(client.refresh).mockRejectedValueOnce(
          new Error("still unreachable"),
        );
        const probeBtn = () =>
          [...container.querySelectorAll("button")].find((b) =>
            b.textContent.includes("探测连接 / 重试"),
          )!;
        await act(async () => {
          probeBtn().click();
          await Promise.resolve();
        });
        expect(client.refresh).toHaveBeenCalledWith({
          identityKeys: [hubOffline.identityKey],
        });
        expect(select.value).toBe(hubOffline.identityKey);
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
        expect(select.value).toBe(hubOffline.identityKey);
        expect(container.textContent).toContain("seq=77");

        // Switch back to local:builtin cleanly
        await act(async () => {
          changeSelect(select, "local:builtin");
          await Promise.resolve();
        });
        expect(select.value).toBe("local:builtin");
        expect(container.textContent).toContain("本机空间 · 可用");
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
        const select = container.querySelector(
          "#console-swarm-select",
        ) as HTMLSelectElement;
        expect(select.value).toBe(hubAKey);

        // 1. Alias-only update keeps identityKey selected and updates displayName + notice
        vi.mocked(client.swarms).mockResolvedValueOnce(
          sampleSwarmsResponse({ items: [localEntry, hubARenamed, hubB] }),
        );
        const refreshBtn = () =>
          [...container.querySelectorAll("button")].find(
            (b) => b.textContent === "Refresh",
          )!;
        await act(async () => {
          refreshBtn().click();
          await Promise.resolve();
        });
        expect(select.value).toBe(hubAKey);
        expect(container.textContent).toContain("alpha-renamed");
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
        expect(select.value).toBe("");
        expect(container.textContent).toContain("已从本机登记中移除");

        // Recover by selecting hubB
        vi.mocked(client.swarms).mockResolvedValueOnce(
          sampleSwarmsResponse({ items: [localEntry, hubB] }),
        );
        await act(async () => {
          changeSelect(select, hubBKey);
          await Promise.resolve();
        });
        expect(select.value).toBe(hubBKey);

        // 3. Identity-changed (same alias "beta", new identityKey) MUST NOT bind silently
        vi.mocked(client.swarms).mockResolvedValueOnce(
          sampleSwarmsResponse({ items: [localEntry, hubBReplaced] }),
        );
        await act(async () => {
          refreshBtn().click();
          await Promise.resolve();
        });
        expect(select.value).toBe("");
        expect(container.textContent).toContain("登记身份已变更");

        // Explicit user selection recovers cleanly
        vi.mocked(client.swarms).mockResolvedValueOnce(
          sampleSwarmsResponse({ items: [localEntry, hubBReplaced] }),
        );
        await act(async () => {
          changeSelect(select, hubBReplacedKey);
          await Promise.resolve();
        });
        expect(select.value).toBe(hubBReplacedKey);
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

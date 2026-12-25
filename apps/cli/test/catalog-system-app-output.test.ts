import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import {
  installSystemApps,
  rollbackSystemApp,
  upgradeSystemApps,
  type SystemAppOperationItemResult,
  type SystemAppOperationResult,
} from "../src/system-app-lifecycle.js";
import type { WorkbenchClient } from "../src/workbench-client.js";

vi.mock("../src/system-app-lifecycle.js");

const state = resolve("isolated-system-app-state");
const client = {} as WorkbenchClient;
const fallback = { kind: "fallback" } as const;
const schema = { kind: "schema", schemaCid: "example-schema" } as const;
const previous = "previous-root";
const target = "target-root";
const item: SystemAppOperationItemResult = {
  name: "test-app",
  operation: "upgrade",
  status: "check",
  workbenchScope: "workbench:device:state",
  receiptId: null,
  receiptPath: null,
  previousVersion: "1.0.0",
  previousCid: previous,
  previousSha256: null,
  targetVersion: "2.0.0",
  targetCid: target,
  observedCid: previous,
  sha256: "a".repeat(64),
  compatibility: { compatible: true, reasons: [] },
  rereadStatus: "ok",
  bindingsPlan: [
    {
      binding: fallback,
      route: "fallback",
      action: "switch-same-app",
      currentAppCid: previous,
      targetAppCid: target,
      willApply: true,
    },
    {
      binding: schema,
      route: "example-schema",
      action: "conflict-other-app",
      currentAppCid: "other-root",
      targetAppCid: target,
      willApply: false,
      reason: "owned by another app",
    },
  ],
  bindingsApplied: [],
  effectiveRoutes: [
    {
      binding: fallback,
      route: "fallback",
      exactAppCid: null,
      fallbackAppCid: null,
      effectiveAppCid: null,
      effectiveVia: "none",
      matchesRegistered: false,
      note: "not yet configured",
    },
  ],
  trust: null,
  previousTrust: { status: "evaluated", trusted: false },
  targetTrust: { status: "unavailable", reason: "not downloaded" },
  trustByCid: {
    [previous]: { status: "evaluated", trusted: false },
    [target]: { status: "unavailable", reason: "not downloaded" },
    "other-root": { status: "unavailable" },
  },
  nextCommands: ["ipab app upgrade test-app"],
};

function result(
  operation: SystemAppOperationResult["operation"],
  items: SystemAppOperationResult["items"],
): SystemAppOperationResult {
  return {
    kind: "system-app-lifecycle",
    operation,
    dryRun: false,
    checkOnly: operation === "upgrade",
    manifestSource: null,
    items,
  };
}

async function cli(args: string[]) {
  const io = {
    tty: true,
    stdoutIsTty: true,
    out: vi.fn<IO["out"]>(),
    err: vi.fn<IO["err"]>(),
    confirm: vi.fn<IO["confirm"]>().mockResolvedValue(false),
  } satisfies IO;
  expect(
    await runCli(
      ["--state-dir", state, "app", ...args],
      io,
      {},
      {
        workbenchClient: client,
      },
    ),
  ).toBe(0);
  expect(io.err).not.toHaveBeenCalled();
  return io;
}

describe("System App CLI reporting", { tags: ["mock"] }, () => {
  beforeEach(() => vi.resetAllMocks());

  it("reports planned and skipped routes, independent trust and the next command in a check", async () => {
    vi.mocked(upgradeSystemApps).mockResolvedValue(result("upgrade", [item]));
    const url = "https://example.invalid/release-manifest.json";
    const io = await cli([
      "upgrade",
      "test-app",
      "--check",
      "--manifest-url",
      url,
      "--version",
      "2.0.0",
    ]);
    expect(upgradeSystemApps).toHaveBeenCalledWith(
      client,
      state,
      expect.objectContaining({
        names: ["test-app"],
        check: true,
        manifestUrl: url,
        version: "2.0.0",
      }),
      expect.objectContaining({ interactive: true }),
    );
    const output = io.out.mock.calls[0]?.[0];
    for (const line of [
      "test-app [check] 1.0.0 → 2.0.0",
      "registered: previous-root",
      "binding fallback: switch-same-app (would-apply)",
      "binding example-schema: conflict-other-app (skip) — owned by another app",
      "open fallback: unbound (none) — not yet configured",
      "trust (previous-root): untrusted",
      "trust (target-root): unavailable (not downloaded)",
      "trust (other-root): unavailable (unknown)",
      "    ipab app upgrade test-app",
    ])
      expect(output).toContain(line);
    expect(output?.match(/trust \(target-root\)/gu)).toHaveLength(1);
  });

  it("distinguishes partial rollback, unknown reread and unchanged routes", async () => {
    vi.mocked(rollbackSystemApp).mockImplementation(
      async (_client, _state, _options, deps) => {
        expect(await deps?.confirmBindings?.("bindings")).toBe(false);
        expect(await deps?.confirmCleanupAddedBindings?.("cleanup")).toBe(
          false,
        );
        return result("rollback", [
          {
            ...item,
            operation: "rollback",
            status: "partial",
            receiptId: "receipt-1",
            rereadStatus: "unknown",
            bindingsApplied: [
              {
                binding: fallback,
                route: "fallback",
                action: "switch-same-app",
                outcome: "failed",
                applied: false,
                expectedAppCid: previous,
                observedAppCid: null,
                reason: "write failed",
              },
            ],
            effectiveRoutes: [],
            nextCommands: [],
          },
        ]);
      },
    );
    const io = await cli(["rollback", "test-app", "--receipt", "receipt-1"]);
    expect(io.confirm.mock.calls.map(([text]) => text)).toEqual([
      "bindings",
      "cleanup",
    ]);
    const output = io.out.mock.calls[0]?.[0];
    expect(output).toContain("receipt: receipt-1");
    expect(output).toContain("reread: unknown (post-write reread failed)");
    expect(output).not.toContain("registered:");
    expect(output).toContain(
      "binding fallback: switch-same-app (failed) — write failed",
    );
    expect(output).toContain(
      "binding example-schema: conflict-other-app (skipped)",
    );
  });

  it("keeps an empty selection structured and suppresses interaction for JSON", async () => {
    const empty = result("install", []);
    vi.mocked(installSystemApps).mockResolvedValue(empty);
    const file = resolve("release-manifest.json");
    const args = ["install", "--all", "--manifest-file", file];
    const human = await cli(args);
    expect(human.out).toHaveBeenCalledExactlyOnceWith(
      "No System Apps matched for install.",
    );
    const json = await cli([...args, "--json"]);
    expect(json.out).toHaveBeenCalledExactlyOnceWith(JSON.stringify(empty));
    expect(installSystemApps).toHaveBeenLastCalledWith(
      client,
      state,
      expect.objectContaining({ all: true, manifestFile: file }),
      expect.objectContaining({ interactive: false }),
    );
    expect(json.confirm).not.toHaveBeenCalled();
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  initialMachine,
  projectMenu,
  reduceHost,
  type HostState,
  type Sample,
} from "../src/menu.js";

const key = "scope";
const version = {
  generation: "installed",
  revision: "revision",
  startEpoch: "epoch",
};
const offline: Sample["observation"] = {
  kind: "fault",
  reason: "endpoint-unavailable",
};
const online: Sample["observation"] = {
  kind: "sample",
  runId: "run",
  running: 3,
  health: { host: "online", kernel: "healthy" },
};
const absent: Sample = {
  observation: offline,
  install: "ready",
  management: {
    kind: "ok",
    value: {
      report: {
        manager: "windows-startup",
        registration: "absent",
        phase: "not-installed",
        ready: false,
      },
      idle: true,
      version: undefined,
    },
  },
};
type Management = Extract<Sample["management"], { kind: "ok" }>["value"];
function managed(
  phase: Management["report"]["phase"],
  extra: Partial<Management["report"]> = {},
  installed = version,
): Sample["management"] {
  return {
    kind: "ok",
    value: {
      report: {
        manager: "windows-startup",
        registration: "enabled",
        phase,
        key,
        ready: phase === "ready",
        ...extra,
      },
      idle: phase !== "ready",
      version: installed,
    },
  };
}
const startOnly = { mode: "startOnly", key, version } as const;
const stopThenStart = { mode: "stopThenStart", key, version } as const;
const sample = (
  observation: Sample["observation"],
  management: Sample["management"],
  now = 0,
  from = initialMachine,
) =>
  reduceHost(from, {
    kind: "sample",
    now,
    sample: { observation, management },
  });

describe("shared tray state machine", { tags: ["unit"] }, () => {
  it("requires consecutive verified absences and resets on any counterevidence", () => {
    const observe = (input: Sample, from = initialMachine) =>
      reduceHost(from, { kind: "sample", now: 0, sample: input });
    const first = observe(absent);
    expect(first.state).toEqual({ kind: "Error", reason: "Checking" });
    expect(observe(absent, first).state).toEqual({ kind: "Unregistered" });
    const failure = observe(
      { ...absent, management: { kind: "error", reason: "Check timed out" } },
      first,
    );
    expect(failure.state).toEqual({ kind: "Error", reason: "Check timed out" });
    expect(observe(absent, failure)).toEqual(first);
    expect(
      observe({ ...absent, install: "Runtime unavailable" }, first).state,
    ).toEqual({
      kind: "Error",
      reason: "Runtime unavailable",
    });
  });

  it("distinguishes stopped, verified recovery and conflicts without adopting a foreground Host", () => {
    expect(sample(offline, managed("stopped")).state).toEqual({
      kind: "Stopped",
      recovery: startOnly,
    });
    expect(sample(offline, managed("failed")).state).toEqual({
      kind: "Error",
      reason: "Restart limit",
      recovery: startOnly,
    });
    expect(
      sample(
        offline,
        managed("failed", {
          error: { code: "STOP_TIMEOUT", step: "", remedy: "" },
        }),
      ).state,
    ).toEqual({
      kind: "Error",
      reason: "Stop unconfirmed",
    });
    expect(
      sample(offline, managed("stopped", { registration: "partial" })).state,
    ).toEqual({ kind: "Error", reason: "Incomplete setup" });
    expect(
      sample(online, managed("ready", { workbenchRunId: "run" })).state,
    ).toEqual({ kind: "Error", reason: "Conflict" });
    expect(
      sample(online, { kind: "error", reason: "Access denied" }).state,
    ).toEqual({ kind: "Error", reason: "Access denied" });
    if (absent.management.kind !== "ok") throw new Error("fixture");
    const foreground = {
      kind: "ok",
      value: { ...absent.management.value, idle: false },
    } as const;
    expect(sample(online, foreground).state).toEqual({
      kind: "Running",
      runId: "run",
      running: 3,
    });
    const liveVersion = { ...version, workbenchRunId: "run" };
    const ready = managed("ready", { workbenchRunId: "run" }, liveVersion);
    expect(
      sample(
        {
          ...online,
          health: { host: "fault", kernel: "unhealthy", reason: "kernel" },
        },
        ready,
      ).state,
    ).toEqual({
      kind: "Error",
      reason: "Host unhealthy",
      recovery: { ...stopThenStart, version: liveVersion },
    });
  });

  it("does not extend an external operation on repeated polls", () => {
    const first = sample(offline, managed("starting"), 1);
    expect(first.state).toEqual({
      kind: "Transitioning",
      direction: "starting",
      deadline: 90_001,
    });
    const repeated = sample(offline, managed("recovering"), 89_999, first);
    expect(repeated).toEqual(first);
    const interrupted = sample(
      offline,
      { kind: "error", reason: "Check timed out" },
      90_000,
      repeated,
    );
    expect(interrupted.state).toEqual({
      kind: "Error",
      reason: "Check timed out",
    });
    const expired = sample(offline, managed("starting"), 90_001, interrupted);
    expect(expired.state).toEqual({
      kind: "Error",
      reason: "Action timed out",
    });
    expect(sample(offline, managed("starting"), 95_000, expired)).toEqual(
      expired,
    );
    expect(
      sample(
        offline,
        managed("starting", {}, { ...version, startEpoch: "new" }),
        95_000,
        expired,
      ).state.kind,
    ).toBe("Transitioning");
  });
});

describe("shared tray menu", { tags: ["unit"] }, () => {
  const states: HostState[] = [
    { kind: "Unregistered" },
    { kind: "Transitioning", direction: "starting", deadline: 90_000 },
    { kind: "Running", runId: "run", running: 3, recovery: stopThenStart },
    { kind: "Transitioning", direction: "stopping", deadline: 90_000 },
    { kind: "Stopped", recovery: startOnly },
    { kind: "Error", reason: "Restart limit", recovery: startOnly },
    { kind: "Error", reason: "Scope unavailable" },
  ];

  it("matches the native replay frames and keeps every action usable", () => {
    const fixtures: unknown = JSON.parse(
      readFileSync(
        new URL("../native/menu-replay.json", import.meta.url),
        "utf8",
      ),
    );
    expect(fixtures).toEqual(
      states.map((state, i) => ({
        v: 2,
        seq: i + 1,
        revision: i + 1,
        kind: "snapshot",
        sampledAt: 0,
        scopeLabel: "C:\\Workbench",
        diagnosticDirectory: "C:\\Diagnostics",
        ...(i < 6 ? { scopeDirectory: "C:\\Workbench" } : {}),
        state: state.kind,
        menu: projectMenu(state, { console: "cid", state: i < 6, logs: i < 6 })
          .menu,
      })),
    );
    for (const state of states)
      for (const logs of [true, false])
        for (const console of [undefined, "cid"])
          for (const canState of [true, false]) {
            const { menu, available } = projectMenu(state, {
              ...(console ? { console } : {}),
              state: canState,
              logs,
            });
            const first = menu[0];
            expect(first?.type === "info" && first.text).toMatch(/^Host: /u);
            expect(
              menu.slice(-3).map((node) => "id" in node && node.id),
            ).toEqual(["diagnostics-menu", "login", "quit"]);
            const primary = menu.slice(1, -3);
            expect(primary.length).toBeGreaterThanOrEqual(1);
            expect(primary.length).toBeLessThanOrEqual(3);
            const commands = primary.filter((node) => node.type === "command");
            if (commands.length === 0)
              expect(primary).toEqual([{ type: "separator" }]);
            else expect(primary).toEqual(commands);
            expect(JSON.stringify(menu)).not.toMatch(
              /enabled|ipab host|kernel|\\\\/iu,
            );
            expect(available.includes("state")).toBe(canState);
            expect(available.includes("logs")).toBe(logs);
          }
  });

  it.each([
    [0, "0 services"],
    [1, "1 service"],
    [3, "3 services"],
    [null, "Services: Unknown"],
  ])(
    "shows read-only running count %s without offering write actions",
    (running, label) => {
      const { menu, available } = projectMenu(
        { kind: "Running", runId: "run", running },
        { state: false, logs: false },
      );
      expect(menu[0]).toEqual({
        type: "info",
        text: `Host: Running · ${label}`,
      });
      expect(available).toEqual(["diagnostics"]);
    },
  );

  it("maps removing phase, STOP_TIMEOUT error, and unknown registration", () => {
    const base = {
      manager: "windows-startup" as const,
      registration: "enabled" as const,
      phase: "removing" as const,
      ready: false,
    };
    const removing = reduceHost(initialMachine, {
      kind: "sample",
      now: 1000,
      sample: {
        observation: offline,
        management: {
          kind: "ok",
          value: { report: base, idle: true, version: undefined },
        },
      },
    });
    expect(removing.state).toEqual({ kind: "Error", reason: "Conflict" });

    const stopTimeout = reduceHost(initialMachine, {
      kind: "sample",
      now: 1000,
      sample: {
        observation: offline,
        management: {
          kind: "ok",
          value: {
            report: {
              ...base,
              phase: "stopped",
              error: { code: "STOP_TIMEOUT", step: "stop", remedy: "retry" },
            },
            idle: true,
            version: undefined,
          },
        },
      },
    });
    expect(stopTimeout.state).toEqual({
      kind: "Error",
      reason: "Stop unconfirmed",
    });

    const unknownReg = reduceHost(initialMachine, {
      kind: "sample",
      now: 1000,
      sample: {
        observation: offline,
        management: {
          kind: "ok",
          value: {
            report: { ...base, registration: "unknown", phase: "stopped" },
            idle: true,
            version: undefined,
          },
        },
      },
    });
    expect(unknownReg.state).toEqual({
      kind: "Error",
      reason: "Status unavailable",
    });

    const partial = reduceHost(initialMachine, {
      kind: "sample",
      now: 1000,
      sample: {
        observation: offline,
        management: {
          kind: "ok",
          value: {
            report: { ...base, registration: "partial", phase: "stopped" },
            idle: true,
            version: undefined,
          },
        },
      },
    });
    expect(partial.state).toEqual({
      kind: "Error",
      reason: "Incomplete setup",
    });

    const unhealthy = reduceHost(initialMachine, {
      kind: "sample",
      now: 1000,
      sample: {
        observation: {
          kind: "sample",
          runId: "run",
          running: 0,
          health: { host: "fault", kernel: "unhealthy", reason: "kernel" },
        },
        management: {
          kind: "ok",
          value: {
            report: {
              ...base,
              phase: "ready",
              ready: true,
              key,
              workbenchRunId: "run",
            },
            idle: false,
            version: { ...version, workbenchRunId: "run" },
          },
        },
      },
    });
    expect(unhealthy.state).toMatchObject({
      kind: "Error",
      reason: "Host unhealthy",
    });

    const restartLimit = reduceHost(initialMachine, {
      kind: "sample",
      now: 1000,
      sample: {
        observation: offline,
        management: {
          kind: "ok",
          value: {
            report: { ...base, phase: "failed", key },
            idle: true,
            version,
          },
        },
      },
    });
    expect(restartLimit.state).toMatchObject({
      kind: "Error",
      reason: "Restart limit",
    });
  });
});

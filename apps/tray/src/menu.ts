import type { ManagedVersion } from "@ipab/host/managed-service";
import type { Management, ManagementResult } from "./control.js";
import type { Observation } from "./observe.js";
import type { Action } from "./protocol.js";

type Direction = "starting" | "stopping";
type Recovery = {
  mode: "startOnly" | "stopThenStart";
  key: string;
  version: ManagedVersion;
};

export type HostState =
  | { kind: "Unregistered" }
  | { kind: "Stopped"; recovery: Recovery }
  | { kind: "Transitioning"; direction: Direction; deadline: number }
  | {
      kind: "Running";
      runId: string;
      running: number | null;
      recovery?: Recovery;
    }
  | { kind: "Error"; reason: Reason; recovery?: Recovery };

type Reason =
  | "Checking"
  | "Conflict"
  | "Incomplete setup"
  | "Access denied"
  | "Check timed out"
  | "Restart limit"
  | "Stop unconfirmed"
  | "Action timed out"
  | "Scope unavailable"
  | "Runtime unavailable"
  | "Check Trust setup"
  | "Host unhealthy"
  | "Status unavailable";

export type Machine = {
  state: HostState;
  absent: number;
  external?: { key: string; deadline: number };
};

export type Sample = {
  observation: Observation;
  management: ManagementResult;
  install?: Reason | "ready";
};

type Event =
  | {
      kind: "sample";
      sample: Sample;
      now: number;
      active?: { direction: Direction; deadline: number; expired?: boolean };
    }
  | { kind: "control"; direction: Direction; deadline: number }
  | { kind: "expired" }
  | { kind: "scopeLost" };

export const initialMachine: Machine = {
  state: { kind: "Error", reason: "Checking" },
  absent: 0,
};

function managedRunEvidence(
  observation: Observation,
  { report, version, idle }: Management,
) {
  const { phase, registration } = report;
  const run = observation.kind === "sample" ? observation.runId : undefined;
  const sameRun =
    run !== undefined &&
    report.workbenchRunId === run &&
    version?.workbenchRunId === run &&
    registration === "enabled" &&
    !idle;
  const conflict =
    (phase === "ready" &&
      ((observation.kind === "fault" &&
        observation.reason === "endpoint-unavailable") ||
        (run !== undefined && !sameRun))) ||
    (run !== undefined &&
      ((!!version?.workbenchRunId && version.workbenchRunId !== run) ||
        (!!report.workbenchRunId && report.workbenchRunId !== run) ||
        (registration === "enabled" &&
          (phase === "failed" || phase === "stopped"))));
  return { sameRun, conflict };
}

export function shouldVerifyRestartSample(
  observation: Observation,
  management: ManagementResult,
): boolean {
  return (
    management.kind === "ok" &&
    management.value.report.registration === "enabled" &&
    !management.value.report.error &&
    managedRunEvidence(observation, management.value).conflict
  );
}

export function reduceHost(previous: Machine, event: Event): Machine {
  const error = (reason: Reason, recovery?: Recovery): Machine => ({
    absent: 0,
    state: { kind: "Error", reason, ...(recovery ? { recovery } : {}) },
  });
  const uncertain = (reason: Reason): Machine => ({
    ...error(reason),
    ...(previous.external ? { external: previous.external } : {}),
  });
  if (event.kind === "scopeLost") return error("Scope unavailable");
  if (event.kind === "expired") return error("Action timed out");
  if (event.kind === "control") {
    const { direction, deadline } = event;
    return { absent: 0, state: { kind: "Transitioning", direction, deadline } };
  }
  const { observation, management, install } = event.sample;
  const active = ({
    direction,
    deadline,
    expired,
  }: NonNullable<typeof event.active>) => {
    return expired || event.now >= deadline
      ? error("Action timed out")
      : ({
          absent: 0,
          state: { kind: "Transitioning", direction, deadline },
        } as const);
  };
  const item = observation.kind === "sample" ? observation : undefined;
  if (observation.kind === "fault" && observation.reason === "scope-mismatch")
    return error("Scope unavailable");
  if (management.kind === "error") {
    const reason = management.reason;
    if (reason === "Access denied" || reason === "Conflict")
      return error(reason);
    return event.active ? active(event.active) : uncertain(reason);
  }
  const { report, version, idle } = management.value;
  const { phase, registration, key } = report;
  const absent =
    observation.kind === "fault" &&
    observation.reason === "endpoint-unavailable";
  const offline = absent && idle;
  const { sameRun, conflict } = managedRunEvidence(
    observation,
    management.value,
  );
  if (phase === "removing" || report.error?.code === "STOP_TIMEOUT")
    return error(phase === "removing" ? "Conflict" : "Stop unconfirmed");
  if (conflict) return error("Conflict");
  if (registration === "partial" || registration === "disabled")
    return error("Incomplete setup");
  if (event.active) return active(event.active);
  if (registration === "unknown") return uncertain("Status unavailable");
  if (
    (registration === "enabled" &&
      (phase === "starting" ||
        phase === "recovering" ||
        phase === "stopping")) ||
    item?.health.host === "stopping"
  ) {
    const direction =
      phase === "stopping" || item?.health.host === "stopping"
        ? "stopping"
        : "starting";
    // Renew only when the provider supplies evidence of a different operation.
    const transitionKey = JSON.stringify([
      direction,
      key,
      version?.generation,
      version?.startEpoch,
      item?.runId ?? report.workbenchRunId,
    ]);
    const deadline =
      previous.external?.key === transitionKey
        ? previous.external.deadline
        : event.now + 90_000;
    return {
      absent: 0,
      external: { key: transitionKey, deadline },
      state:
        event.now < deadline
          ? { kind: "Transitioning", direction, deadline }
          : { kind: "Error", reason: "Action timed out" },
    };
  }
  const recovery = (mode: Recovery["mode"]): Recovery | undefined =>
    key && version ? { mode, key, version } : undefined;
  if (item) {
    const managedRecovery =
      sameRun && phase === "ready" ? recovery("stopThenStart") : undefined;
    if (item.health.host !== "online")
      return error("Host unhealthy", managedRecovery);
    if (
      !managedRecovery &&
      !(registration === "absent" && phase === "not-installed" && !idle)
    )
      return error("Conflict");
    return {
      absent: 0,
      state: {
        kind: "Running",
        runId: item.runId,
        running: item.running,
        ...(managedRecovery ? { recovery: managedRecovery } : {}),
      },
    };
  }
  const start =
    offline && registration === "enabled" ? recovery("startOnly") : undefined;
  if (phase === "failed") return error("Restart limit", start);
  if (phase === "stopped" && start)
    return { absent: 0, state: { kind: "Stopped", recovery: start } };
  if (offline && registration === "absent" && phase === "not-installed") {
    if (install !== "ready") return error(install ?? "Checking");
    const count = Math.min(previous.absent + 1, 2);
    return {
      absent: count,
      state:
        count >= 2
          ? { kind: "Unregistered" }
          : { kind: "Error", reason: "Checking" },
    };
  }
  return uncertain(
    observation.kind === "fault" && observation.reason === "timed-out"
      ? "Check timed out"
      : "Status unavailable",
  );
}

type Command = {
  type: "command";
  id: string;
  label: string;
  action: Action | "workbench" | "copy" | "quit";
};
type MenuNode =
  | { type: "info"; text: string }
  | { type: "separator" }
  | Command
  | {
      type: "submenu";
      id: "diagnostics-menu";
      label: "Diagnostics";
      children: Command[];
    }
  | { type: "check"; id: "login"; label: "Start at Login" };

function command(
  action: Command["action"],
  label: string,
  id: string = action,
): Command {
  return { type: "command", id, label, action };
}

export function projectMenu(
  state: HostState,
  capabilities: { console?: string; state: boolean; logs: boolean },
) {
  const primary: Command[] = [];
  let status: string;
  switch (state.kind) {
    case "Unregistered":
      status = "Not installed";
      primary.push(command("install", "Install Host"));
      break;
    case "Stopped":
      status = "Stopped";
      primary.push(command("start", "Start Host"));
      break;
    case "Transitioning":
      status = state.direction === "starting" ? "Starting…" : "Stopping…";
      break;
    case "Running":
      status = `Running · ${state.running === null ? "Services: Unknown" : `${state.running} ${state.running === 1 ? "service" : "services"}`}`;
      if (capabilities.console)
        primary.push(command("openConsole", "Open Console"));
      if (state.recovery)
        primary.push(
          command("restart", "Restart Host"),
          command("stop", "Stop Host"),
        );
      break;
    case "Error":
      status = `Error · ${state.reason}`;
      if (state.recovery) primary.push(command("restart", "Restart Host"));
      if (capabilities.logs)
        primary.push(command("logs", "Open Logs", "open-logs"));
  }
  const children = [
    command("workbench", "Workbench"),
    command("copy", "Copy Path"),
  ];
  if (capabilities.state) children.push(command("state", "State Directory"));
  if (capabilities.logs) children.push(command("logs", "Host Logs"));
  children.push(command("diagnostics", "Tray Diagnostics"));
  const menu: MenuNode[] = [
    { type: "info", text: `Host: ${status}` },
    ...(primary.length ? primary : [{ type: "separator" } as const]),
    { type: "submenu", id: "diagnostics-menu", label: "Diagnostics", children },
    { type: "check", id: "login", label: "Start at Login" },
    command("quit", "Quit"),
  ];
  const available = [...primary, ...children].flatMap(({ action }) =>
    action === "workbench" || action === "copy" || action === "quit"
      ? []
      : [action],
  );
  return { menu, available };
}

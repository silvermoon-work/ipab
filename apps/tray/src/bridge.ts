import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import type { Readable, Writable } from "node:stream";
import {
  installManagedIfAbsent,
  preflightManagedInstall,
} from "@ipab/host/managed-service";
import { L1IpcClient } from "@ipab/host-client";
import { openSystemConsole, probeConsole } from "./console.js";
import {
  confirmStarted,
  controlHost,
  managementFailure,
  managementReader,
  type ControlAction,
} from "./control.js";
import { isDegradedCode, openDiagnostics } from "./diagnostics.js";
import {
  initialMachine,
  projectMenu,
  reduceHost,
  shouldVerifyRestartSample,
  type Sample,
} from "./menu.js";
import { observeWorkbench } from "./observe.js";
import {
  decodeRequest,
  readFrames,
  type Action,
  type Request,
} from "./protocol.js";
import { runtimeInputs } from "./runtime.js";
import { bindScope, selectStateDir } from "./scope.js";

type Frame = Record<string, unknown> & { kind: string };
type Pending = { id: number; acknowledge?: (launched: boolean) => void };
type Control = Pending & {
  operation: ControlAction | "install";
  direction: "starting" | "stopping";
  deadline: number;
  expired: boolean;
};
const duration = {
  install: 90_000,
  restart: 90_000,
  start: 60_000,
  stop: 30_000,
} as const;
const actionAuthorityMs = 7000;

function hostAction(action: Action): ControlAction | "install" | undefined {
  if (
    action === "install" ||
    action === "restart" ||
    action === "start" ||
    action === "stop"
  )
    return action;
  return undefined;
}

export async function serveTray(
  dir: string,
  input: Readable,
  output: Writable,
) {
  const lifetime = new AbortController();
  const scopeLifetime = new AbortController();
  const { signal } = lifetime;
  let seq = 0;
  function disconnect() {
    lifetime.abort();
    input.destroy();
  }
  output.on("error", disconnect);
  function send(frame: Frame) {
    const line = JSON.stringify({ ...frame, v: 2, seq: ++seq }) + "\n";
    if (Buffer.byteLength(line) > 65536 || output.writableLength > 65536) {
      disconnect();
      return;
    }
    if (!signal.aborted) output.write(line);
  }

  let diagnostics: Awaited<ReturnType<typeof openDiagnostics>> | undefined;
  let diagnosticWrites: Promise<void> | undefined;
  let warned = false;
  function warnDiagnostics() {
    if (warned) return;
    warned = true;
    process.stderr.write(
      "IPAB Tray: private diagnostic storage unavailable.\n",
    );
  }
  function record(
    event: Parameters<NonNullable<typeof diagnostics>["write"]>[0],
  ) {
    diagnosticWrites = diagnostics?.write(event).catch(warnDiagnostics);
  }
  const scope = await bindScope(dir).catch(() => undefined);
  if (scope) {
    try {
      diagnostics = await openDiagnostics(scope.identity.stateHash);
      record({ event: "startup" });
    } catch {
      warnDiagnostics();
    }
  }

  const client =
    scope && new L1IpcClient({ endpoint: scope.identity.endpoint });
  const serviceInput = {
    stateDir: dir,
    env: process.env,
    managedAccount: userInfo().homedir,
  };
  const readManagement = managementReader(serviceInput);
  const participant = `ipab-tray-${randomUUID()}`;
  let machine = initialMachine;
  let management: Sample["management"] | undefined;
  let control: Control | undefined;
  let desktop: Pending | undefined;
  let requestId = 0;
  let revision = 0;
  let previous = "";
  let lastRun: string | undefined;
  let generation = 0;
  let scopeLost = !scope;
  let checking = false;
  let trailing = false;
  let epoch = 0;
  let sampleId = 0;
  let wakeGeneration = 0;
  let sampledGeneration = 0;
  let sampledAt = Date.now();
  let consoleCid: string | undefined;
  let probing = false;
  let needsProbe = false;
  let paths = { state: false, logs: false };
  let available: Action[] = [];

  function publish() {
    if (sampledGeneration !== wakeGeneration) return;
    const state = machine.state;
    const runId = state.kind === "Running" ? state.runId : undefined;
    const { menu, available: actions } = projectMenu(state, {
      ...paths,
      ...(consoleCid !== undefined ? { console: consoleCid } : {}),
    });
    available = actions;
    const signature = JSON.stringify([
      sampledGeneration,
      menu,
      state,
      consoleCid,
      scopeLost,
      state.kind === "Unregistered" && management?.kind === "ok"
        ? management.value.report.key
        : undefined,
    ]);
    if (signature !== previous) {
      revision++;
      previous = signature;
      if (runId !== undefined && runId !== lastRun) {
        lastRun = runId;
        generation++;
      }
      record({
        event: "status",
        host: state.kind,
        ...(runId ? { generation } : {}),
      });
    }
    send({
      kind: "snapshot",
      revision,
      sampledAt,
      scopeLabel: dir,
      scopeDirectory: scopeLost ? undefined : scope?.canonicalDirectory,
      diagnosticDirectory: diagnostics?.directory,
      state: state.kind,
      menu,
    });
  }

  function loseScope() {
    scopeLost = true;
    scopeLifetime.abort();
    paths = { state: false, logs: false };
    consoleCid = undefined;
    machine = reduceHost(machine, { kind: "scopeLost" });
    publish();
  }

  function probe() {
    if (
      !scope ||
      !client ||
      scopeLost ||
      signal.aborted ||
      machine.state.kind !== "Running"
    )
      return;
    if (probing) {
      needsProbe = true;
      return;
    }
    probing = true;
    const observed = sampleId;
    const { runId } = machine.state;
    void probeConsole(
      client,
      { ...scope.identity, workbenchRunId: runId },
      signal,
    )
      .then((cid) => {
        if (
          observed === sampleId &&
          machine.state.kind === "Running" &&
          machine.state.runId === runId &&
          !signal.aborted &&
          consoleCid !== cid
        ) {
          consoleCid = cid;
          publish();
        }
      })
      .finally(() => {
        probing = false;
        if (needsProbe) {
          needsProbe = false;
          probe();
        }
      });
  }

  async function installReadiness(): Promise<Sample["install"]> {
    if (!scope) return "Scope unavailable";
    let runtime: Awaited<ReturnType<typeof runtimeInputs>>;
    try {
      runtime = await runtimeInputs();
    } catch {
      return "Runtime unavailable";
    }
    try {
      await preflightManagedInstall(
        { ...serviceInput, ...runtime },
        scope.identity.stateHash,
      );
      return "ready";
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "INVALID_TRUST_ROOT"
      )
        return "Check Trust setup";
      return managementFailure(error);
    }
  }

  async function refresh() {
    if (signal.aborted) return;
    if (!scope || !client || scopeLost) {
      sampledGeneration = wakeGeneration;
      sampledAt = Date.now();
      publish();
      return;
    }
    if (checking) {
      trailing = true;
      return;
    }
    checking = true;
    const started = epoch;
    const roundGeneration = wakeGeneration;
    const roundStarted = Date.now();
    const expiresAt = performance.now() + 2500;
    const deadline = new AbortController();
    const round = AbortSignal.any([
      signal,
      scopeLifetime.signal,
      deadline.signal,
    ]);
    const isCurrent = () =>
      started === epoch &&
      roundGeneration === wakeGeneration &&
      !signal.aborted;
    function timeOut() {
      if (round.aborted) return;
      deadline.abort();
      if (!isCurrent()) return;
      sampledGeneration = roundGeneration;
      sampledAt = roundStarted;
      sampleId++;
      consoleCid = undefined;
      paths = { state: false, logs: false };
      management = undefined;
      machine = reduceHost(machine, {
        kind: "sample",
        sample: {
          observation: { kind: "fault", reason: "timed-out" },
          management: { kind: "error", reason: "Check timed out" },
        },
        now: performance.now(),
        ...(control ? { active: control } : {}),
      });
      publish();
    }
    function canSample() {
      // A promise continuation can run before an overdue timer callback.
      if (performance.now() >= expiresAt) timeOut();
      return isCurrent() && !round.aborted;
    }
    const roundTimer = setTimeout(timeOut, 2500).unref();
    try {
      await scope.check(true);
      if (!canSample()) return;
      const read = () =>
        Promise.all([
          observeWorkbench(client, scope.identity, round),
          readManagement(round),
          scope.diagnostic("state", false).then(
            () => true,
            () => false,
          ),
          scope.diagnostic("logs", false).then(
            () => true,
            () => false,
          ),
        ]);
      let [observation, managed, canState, canLogs] = await read();
      if (!canSample()) return;
      // IPC and the manager can sample opposite sides of a restart. Confirm
      // inferred conflicts once, within the same round and freshness budget.
      if (
        observation.kind === "resample" ||
        (control?.operation === "restart" &&
          !control.expired &&
          shouldVerifyRestartSample(observation, managed))
      )
        [observation, managed, canState, canLogs] = await read();
      if (!canSample()) return;
      if (
        observation.kind === "fault" &&
        observation.reason === "scope-mismatch"
      ) {
        sampledGeneration = roundGeneration;
        sampledAt = roundStarted;
        loseScope();
        return;
      }
      const install =
        !control &&
        observation.kind === "fault" &&
        observation.reason === "endpoint-unavailable" &&
        managed.kind === "ok" &&
        managed.value.idle &&
        managed.value.report.registration === "absent" &&
        managed.value.report.phase === "not-installed"
          ? await installReadiness()
          : undefined;
      if (!canSample()) return;
      await scope.check(false);
      if (!canSample()) return;
      sampledGeneration = roundGeneration;
      sampledAt = roundStarted;
      management = managed;
      paths = { state: canState, logs: canLogs };
      sampleId++;
      const before = machine.state;
      machine = reduceHost(machine, {
        kind: "sample",
        sample: {
          observation,
          management: managed,
          ...(install ? { install } : {}),
        },
        now: performance.now(),
        ...(control ? { active: control } : {}),
      });
      if (
        machine.state.kind !== "Running" ||
        before.kind !== "Running" ||
        machine.state.runId !== before.runId
      )
        consoleCid = undefined;
      publish();
      probe();
      if (machine.absent === 1) trailing = true;
    } catch {
      if (canSample()) {
        sampledGeneration = roundGeneration;
        sampledAt = roundStarted;
        loseScope();
      }
    } finally {
      clearTimeout(roundTimer);
      // Non-abortable directory or preflight checks must settle before resampling.
      checking = false;
      if (trailing) {
        trailing = false;
        void refresh();
      }
    }
  }

  async function action(request: Extract<Request, { kind: "request" }>) {
    const { id, action: selected } = request;
    if (id <= requestId) return;
    requestId = id;
    function reply(result: string, code?: string) {
      send({ kind: "reply", id, result, code });
      record({
        event: "action",
        action: selected,
        result,
        ...(code ? { code } : {}),
      });
    }
    const operation = hostAction(selected);
    if (operation ? control : desktop) {
      reply("busy", "ACTION_IN_PROGRESS");
      return;
    }
    const actionGeneration = wakeGeneration;
    const actionSampledAt = sampledAt;
    function selectionIsFresh() {
      const now = Date.now();
      return (
        actionGeneration === wakeGeneration &&
        now < request.validBefore &&
        now >= actionSampledAt &&
        now < actionSampledAt + actionAuthorityMs
      );
    }
    const selectionIsCurrent = () =>
      sampledGeneration === wakeGeneration &&
      request.revision === revision &&
      selectionIsFresh();
    if (
      !selectionIsCurrent() ||
      !available.includes(selected) ||
      ((operation === "restart" || operation === "stop") && !request.confirmed)
    ) {
      reply("denied", "ACTION_UNAVAILABLE");
      return;
    }
    const accepted = machine.state;
    const cid = consoleCid;
    const limit = operation
      ? duration[operation]
      : selected === "openConsole"
        ? 10_000
        : 5000;
    const deadline = AbortSignal.timeout(limit);
    const expires = AbortSignal.any(
      operation ? [signal, deadline, scopeLifetime.signal] : [signal, deadline],
    );
    if (operation) {
      if (!scope || !client || scopeLost) {
        reply("denied", "ACTION_UNAVAILABLE");
        return;
      }
      const recovery = "recovery" in accepted ? accepted.recovery : undefined;
      const slot: Control = {
        id,
        operation,
        expired: false,
        deadline: performance.now() + limit,
        direction:
          operation === "stop" ||
          (operation === "restart" && recovery?.mode === "stopThenStart")
            ? "stopping"
            : "starting",
      };
      control = slot;
      epoch++;
      consoleCid = undefined;
      const transition = () => {
        machine = reduceHost(machine, {
          kind: "control",
          direction: slot.direction,
          deadline: slot.deadline,
        });
        publish();
      };
      const timeout = () => {
        if (signal.aborted || slot.expired) return;
        slot.expired = true;
        machine = reduceHost(machine, { kind: "expired" });
        publish();
        reply("timeout", "ACTION_TIMEOUT");
      };
      deadline.addEventListener("abort", timeout, { once: true });
      transition();
      let result: Awaited<ReturnType<typeof controlHost>>;
      try {
        const check = async (verifyAcl: boolean) => {
          if (scopeLost) throw new Error("SCOPE_CHANGED");
          await scope.check(verifyAcl).catch((error: unknown) => {
            if (actionGeneration === wakeGeneration) loseScope();
            throw error;
          });
          expires.throwIfAborted();
          if (performance.now() >= slot.deadline) {
            timeout();
            throw new Error("ACTION_TIMEOUT");
          }
          if (actionGeneration !== wakeGeneration)
            throw new Error("MANAGED_CONFLICT");
        };
        await check(true);
        if (!selectionIsFresh()) throw new Error("MANAGED_CONFLICT");
        if (operation === "install" && accepted.kind === "Unregistered") {
          const runtime = await runtimeInputs().catch(() => undefined);
          if (!runtime) {
            result = { result: "failed", code: "RUNTIME_UNAVAILABLE" };
          } else {
            const observed = await observeWorkbench(
              client,
              scope.identity,
              expires,
            );
            if (
              observed.kind !== "fault" ||
              observed.reason !== "endpoint-unavailable"
            )
              throw new Error("MANAGED_CONFLICT");
            await check(true);
            if (!selectionIsFresh()) throw new Error("MANAGED_CONFLICT");
            const installed = await installManagedIfAbsent(
              { ...serviceInput, ...runtime },
              scope.identity.stateHash,
              expires,
              () => check(true),
            );
            result = await confirmStarted(
              client,
              scope.identity,
              installed,
              undefined,
              check,
              expires,
            );
          }
        } else if (operation !== "install" && recovery) {
          result = await controlHost(
            serviceInput,
            client,
            scope.identity,
            operation,
            recovery.key,
            recovery.version,
            check,
            expires,
            recovery.mode,
            () => {
              slot.direction = "starting";
              epoch++;
              transition();
            },
          );
        } else {
          result = { result: "denied", code: "ACTION_UNAVAILABLE" };
        }
      } catch (error) {
        const code =
          error instanceof Error && error.message === "MANAGED_CONFLICT"
            ? "MANAGED_CONFLICT"
            : managementFailure(error) === "Conflict"
              ? "MANAGED_CONFLICT"
              : managementFailure(error) === "Access denied"
                ? "ACCESS_DENIED"
                : operation === "install"
                  ? "INSTALL_FAILED"
                  : "MANAGED_FAILED";
        result = { result: "failed", code };
      } finally {
        deadline.removeEventListener("abort", timeout);
        if (performance.now() >= slot.deadline) timeout();
        control = undefined;
        epoch++;
      }
      if (!slot.expired && !signal.aborted) {
        if (scopeLifetime.signal.aborted || actionGeneration !== wakeGeneration)
          reply("denied", "ACTION_UNAVAILABLE");
        else reply(result.result, result.code);
      }
      void refresh();
      return;
    }

    const pending: Pending = { id };
    desktop = pending;
    try {
      let payload: { target: "browser" | "directory"; value: string };
      if (selected === "diagnostics" && diagnostics) {
        payload = { target: "directory", value: await diagnostics.reveal() };
      } else if (
        (selected === "state" || selected === "logs") &&
        scope &&
        !scopeLost
      ) {
        payload = {
          target: "directory",
          value: await scope.diagnostic(selected),
        };
      } else if (
        selected === "openConsole" &&
        scope &&
        client &&
        !scopeLost &&
        accepted.kind === "Running" &&
        cid
      ) {
        await scope.check(true);
        expires.throwIfAborted();
        if (!selectionIsCurrent()) {
          reply("denied", "ACTION_UNAVAILABLE");
          return;
        }
        const opened = await openSystemConsole(
          client,
          { ...scope.identity, workbenchRunId: accepted.runId },
          participant,
          expires,
          cid,
        );
        if (opened.kind === "failed") {
          reply("failed", opened.code);
          return;
        }
        await scope.check(false);
        payload = { target: "browser", value: opened.url };
      } else {
        reply("denied", "DIAGNOSTICS_UNAVAILABLE");
        return;
      }
      expires.throwIfAborted();
      if (
        actionGeneration !== wakeGeneration ||
        (selected !== "diagnostics" && scopeLost) ||
        (selected === "openConsole" && !selectionIsCurrent())
      ) {
        reply("denied", "ACTION_UNAVAILABLE");
        return;
      }
      const launched = await new Promise<boolean>((resolve, reject) => {
        const abort = () => {
          reject(new Error("DISPATCH_TIMEOUT"));
        };
        expires.addEventListener("abort", abort, { once: true });
        pending.acknowledge = (success) => {
          expires.removeEventListener("abort", abort);
          resolve(success);
        };
        send({ kind: "launch", id, ...payload });
      });
      reply(
        launched ? "done" : "failed",
        launched ? undefined : "DISPATCH_FAILED",
      );
    } catch {
      if (!signal.aborted)
        reply(
          expires.aborted ? "timeout" : "failed",
          expires.aborted
            ? "ACTION_TIMEOUT"
            : selected === "logs"
              ? "LOGS_UNAVAILABLE"
              : selected === "diagnostics"
                ? "DIAGNOSTICS_UNAVAILABLE"
                : selected === "openConsole"
                  ? "OPEN_FAILED"
                  : "STATE_UNAVAILABLE",
        );
    } finally {
      desktop = undefined;
    }
  }

  let lastSeq = 0;
  if (scopeLost) loseScope();
  else publish();
  const timer = setInterval(() => void refresh(), 10_000);
  void refresh();
  try {
    for await (const frame of readFrames(input)) {
      const decoded = decodeRequest(frame, lastSeq);
      if (!decoded) continue;
      lastSeq = decoded.seq;
      const { request } = decoded;
      if (request.kind === "request") void action(request);
      else if (request.kind === "poll") void refresh();
      else if (request.kind === "refresh") {
        wakeGeneration++;
        sampleId++;
        consoleCid = undefined;
        paths = { state: false, logs: false };
        machine = { ...machine, absent: 0 };
        void refresh();
      } else if (desktop?.id === request.id)
        desktop.acknowledge?.(request.launched);
    }
  } finally {
    lifetime.abort();
    clearInterval(timer);
    output.off("error", disconnect);
    await diagnosticWrites;
  }
}

if (import.meta.main) {
  async function main() {
    const args = process.argv.slice(2);
    if (args[0] === "--record-diagnostic") {
      const code = isDegradedCode(args[1]);
      if (process.platform !== "linux" || !code)
        throw new Error("INVALID_DESKTOP_DIAGNOSTIC");
      const scope = await bindScope(selectStateDir(args.slice(2), process.env));
      const diagnostic = await openDiagnostics(scope.identity.stateHash);
      await diagnostic.write({ event: "desktop", code });
      return;
    }
    await serveTray(
      selectStateDir(args, process.env),
      process.stdin,
      process.stdout,
    );
  }
  void main().catch(() => {
    process.stderr.write(
      "IPAB Tray: bridge closed (invalid configuration or private protocol).\n",
    );
    process.stdin.destroy();
    process.exitCode = 1;
  });
}
